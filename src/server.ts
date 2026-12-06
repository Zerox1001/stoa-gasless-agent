import "dotenv/config";
import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  formatUnits,
  getAddress,
  http as viemHttp,
  isAddress,
  isHex,
  verifyTypedData,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { callPaidStoaService } from "./client.js";
import {
  createRobinhoodChain,
  DEFAULT_EXAMPLE_BRIEF_URL,
  EIP3009_TYPED_DATA_TYPES,
  ROBINHOOD_CHAIN_ID,
  ROBINHOOD_DEFAULT_RPC_URL,
  ROBINHOOD_EXPLORER_URL,
  STOA_TOKEN_ADDRESS,
  USDG_ADDRESS,
  USDG_DECIMALS,
  USDG_EIP3009_ABI,
  USDG_EIP712_NAME,
  USDG_EIP712_VERSION,
} from "./config.js";
import { submitUsdgAuthorization, type SignedUsdgAuthorization } from "./eip3009.js";
import { listStoaServices } from "./x402.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(__dirname, "..", "public", "index.html");

function normalizeKey(raw: string | undefined): Hex | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const prefixed = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  return /^0x[0-9a-fA-F]{64}$/.test(prefixed) ? (prefixed as Hex) : undefined;
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(
    payload,
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
    2,
  );
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 128 * 1024) {
      throw new Error("Request body too large.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export interface RelayPayload {
  from: Address;
  to: Address;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
  signature: Hex;
  v: number;
  r: Hex;
  s: Hex;
}

/**
 * Validates an incoming EIP-3009 relay request and verifies the EIP-712 signature
 * before touching the relayer wallet.
 */
export async function validateRelayPayload(body: Record<string, unknown>): Promise<SignedUsdgAuthorization> {
  const fromRaw = String(body.from ?? "");
  const toRaw = String(body.to ?? "");
  const nonce = String(body.nonce ?? "");
  const signature = String(body.signature ?? "");
  const r = String(body.r ?? "");
  const s = String(body.s ?? "");
  const v = Number(body.v);

  if (!isAddress(fromRaw) || !isAddress(toRaw)) {
    throw new Error("Invalid `from` or `to` address.");
  }
  if (!isHex(nonce) || nonce.length !== 66) {
    throw new Error("Invalid bytes32 `nonce`.");
  }
  if (!isHex(signature) || !isHex(r) || !isHex(s) || (v !== 27 && v !== 28)) {
    throw new Error("Invalid EIP-3009 signature parameters (signature, v, r, s).");
  }

  const message = {
    from: getAddress(fromRaw),
    to: getAddress(toRaw),
    value: BigInt(String(body.value ?? "0")),
    validAfter: BigInt(String(body.validAfter ?? "0")),
    validBefore: BigInt(String(body.validBefore ?? "0")),
    nonce: nonce as Hex,
  };

  if (message.value <= 0n) {
    throw new Error("Transfer `value` must be greater than zero.");
  }

  const domain = {
    name: USDG_EIP712_NAME,
    version: USDG_EIP712_VERSION,
    chainId: ROBINHOOD_CHAIN_ID,
    verifyingContract: USDG_ADDRESS,
  };

  const ok = await verifyTypedData({
    address: message.from,
    domain,
    types: EIP3009_TYPED_DATA_TYPES,
    primaryType: "TransferWithAuthorization",
    message,
    signature: signature as Hex,
  });

  if (!ok) {
    throw new Error("Invalid EIP-712 TransferWithAuthorization signature.");
  }

  return {
    domain,
    message,
    signature: signature as Hex,
    v,
    r: r as Hex,
    s: s as Hex,
    verifiedLocally: true,
  };
}

export function createInspectorServer(options?: {
  rpcUrl?: string;
  payerAccount?: LocalAccount;
  relayerAccount?: LocalAccount;
  ephemeralPayer?: boolean;
  maxUsdg?: string;
}) {
  const rpcUrl = options?.rpcUrl ?? (process.env.ROBINHOOD_RPC_URL?.trim() || ROBINHOOD_DEFAULT_RPC_URL);
  const payerKey = normalizeKey(process.env.PAYER_PRIVATE_KEY);
  const relayerKey = normalizeKey(process.env.RELAYER_PRIVATE_KEY);

  const ephemeralPayer = options?.ephemeralPayer ?? !payerKey;
  const payerAccount = options?.payerAccount ?? privateKeyToAccount(payerKey ?? generatePrivateKey());
  const relayerAccount = options?.relayerAccount ?? (relayerKey ? privateKeyToAccount(relayerKey) : undefined);
  const maxUsdg = options?.maxUsdg ?? (process.env.MAX_USDG_PER_CALL ?? "0.05");

  const chain = createRobinhoodChain(rpcUrl);
  const publicClient = createPublicClient({ chain, transport: viemHttp(rpcUrl) });
  const relayerWalletClient = relayerAccount
    ? createWalletClient({ account: relayerAccount, chain, transport: viemHttp(rpcUrl) })
    : undefined;

  return http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = urlObj.pathname;

      if (req.method === "GET" && pathname === "/") {
        const html = readFileSync(UI_HTML_PATH, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/status") {
        const [services, payerEth, payerUsdg, relayerEth] = await Promise.all([
          listStoaServices().catch(() => []),
          publicClient.getBalance({ address: payerAccount.address }).catch(() => null),
          publicClient
            .readContract({
              address: USDG_ADDRESS,
              abi: USDG_EIP3009_ABI,
              functionName: "balanceOf",
              args: [payerAccount.address],
            })
            .catch(() => null),
          relayerAccount
            ? publicClient.getBalance({ address: relayerAccount.address }).catch(() => null)
            : Promise.resolve(null),
        ]);

        sendJson(res, 200, {
          chain: {
            id: ROBINHOOD_CHAIN_ID,
            name: "Robinhood Chain",
            explorerUrl: ROBINHOOD_EXPLORER_URL,
            usdgAddress: USDG_ADDRESS,
          },
          payer: {
            address: payerAccount.address,
            ephemeral: ephemeralPayer,
            ethBalance: payerEth !== null ? formatEther(payerEth) : null,
            usdgBalance: payerUsdg !== null ? formatUnits(payerUsdg, USDG_DECIMALS) : null,
          },
          relayer: relayerAccount
            ? {
                address: relayerAccount.address,
                ethBalance: relayerEth !== null ? formatEther(relayerEth) : null,
              }
            : null,
          canSendLive: Boolean(!ephemeralPayer && relayerAccount),
          maxUsdg,
          defaultToken: STOA_TOKEN_ADDRESS,
          defaultEndpoint: DEFAULT_EXAMPLE_BRIEF_URL,
          services,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/run") {
        const body = await readJsonBody(req);
        const send = Boolean(body.send);
        const token = typeof body.token === "string" && body.token.trim() ? body.token.trim() : STOA_TOKEN_ADDRESS;
        const customUrl = typeof body.url === "string" && body.url.trim() ? body.url.trim() : undefined;
        const targetUrl = customUrl ?? `${DEFAULT_EXAMPLE_BRIEF_URL}?token=${encodeURIComponent(token)}`;
        const cap = typeof body.maxUsdg === "string" && body.maxUsdg.trim() ? body.maxUsdg.trim() : maxUsdg;

        if (send && ephemeralPayer) {
          sendJson(res, 400, {
            error: "Cannot send live tx with an ephemeral payer wallet. Set PAYER_PRIVATE_KEY and RELAYER_PRIVATE_KEY in .env.",
          });
          return;
        }

        const logs: Array<{ step: string; detail: string; ts: number }> = [];
        const result = await callPaidStoaService({
          url: targetUrl,
          payerAccount,
          relayerAccount,
          maxUsdg: cap,
          send,
          rpcUrl,
          onStep: (step, detail) => {
            logs.push({ step, detail: detail ?? "", ts: Date.now() });
          },
        });

        sendJson(res, 200, { logs, result });
        return;
      }

      if (req.method === "POST" && pathname === "/api/relay") {
        const body = await readJsonBody(req);
        const signed = await validateRelayPayload(body);

        if (!relayerAccount || !relayerWalletClient) {
          sendJson(res, 503, {
            error: "Relayer is not configured. Set RELAYER_PRIVATE_KEY in .env to enable live relaying.",
            verifiedSignature: true,
          });
          return;
        }

        const receipt = await submitUsdgAuthorization({
          publicClient,
          relayerWalletClient,
          relayerAccount,
          signed,
        });

        sendJson(res, 200, { relayed: true, receipt });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4020);
  const server = createInspectorServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`\nStoa Gasless Agent Inspector & Relayer running at http://127.0.0.1:${port}`);
    console.log("  GET  /            Interactive 402 + EIP-3009 Inspector UI");
    console.log("  GET  /api/status  Live Robinhood Chain wallet balances & Stoa services");
    console.log("  POST /api/run     Run 3-step gasless payment flow (dry-run or live)");
    console.log("  POST /api/relay   Standalone EIP-3009 USDG relayer endpoint\n");
  });
}
