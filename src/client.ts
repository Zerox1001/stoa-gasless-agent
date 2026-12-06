import {
  createPublicClient,
  createWalletClient,
  http,
  type LocalAccount,
} from "viem";
import { createRobinhoodChain, ROBINHOOD_DEFAULT_RPC_URL } from "./config.js";
import {
  signUsdgAuthorization,
  submitUsdgAuthorization,
  type RelayedPaymentReceipt,
  type SignedUsdgAuthorization,
} from "./eip3009.js";
import {
  buildStoaPayHeader,
  parseAndValidateX402Challenge,
  type ValidatedPaymentTerms,
  type X402Challenge,
} from "./x402.js";

export interface PaidCallOptions {
  url: string;
  payerAccount: LocalAccount;
  relayerAccount?: LocalAccount;
  maxUsdg?: string;
  send?: boolean;
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  onStep?: (step: string, detail?: string) => void;
}

export interface PaidCallResult {
  mode: "dry-run" | "live" | "free";
  url: string;
  initialStatus: number;
  terms?: ValidatedPaymentTerms;
  signed?: SignedUsdgAuthorization;
  proofHeader?: string;
  receipt?: RelayedPaymentReceipt;
  finalStatus?: number;
  serviceResponse?: unknown;
}

/**
 * Executes the complete 3-step Stoa gasless payment flow:
 * 1. Call paid Stoa service -> read HTTP 402 x402 terms
 * 2. Sign EIP-3009 TransferWithAuthorization off-chain with payer (0 ETH gas)
 * 3. (When `send: true`) Relayer submits on-chain & agent retries with `X-Stoa-Pay`
 */
export async function callPaidStoaService(options: PaidCallOptions): Promise<PaidCallResult> {
  const {
    url,
    payerAccount,
    relayerAccount,
    maxUsdg = "0.05",
    send = false,
    rpcUrl = ROBINHOOD_DEFAULT_RPC_URL,
    fetchImpl = fetch,
    onStep = () => {},
  } = options;

  // Step 1: Call the service and inspect the HTTP 402 terms
  onStep("1/3", `Calling Stoa service: ${url}`);
  const initialRes = await fetchImpl(url, {
    headers: { Accept: "application/json" },
  });

  if (initialRes.ok) {
    const data = await safeReadJson(initialRes);
    onStep("done", "Service responded HTTP 200 without requiring payment.");
    return {
      mode: "free",
      url,
      initialStatus: initialRes.status,
      finalStatus: initialRes.status,
      serviceResponse: data,
    };
  }

  if (initialRes.status !== 402) {
    const body = await initialRes.text();
    throw new Error(`Expected HTTP 402 from Stoa service, got HTTP ${initialRes.status}: ${body}`);
  }

  const challenge = (await initialRes.json()) as X402Challenge;
  const terms = parseAndValidateX402Challenge(challenge, maxUsdg);
  onStep(
    "1/3",
    `Received 402 terms: ${terms.formattedUsdg} USDG -> ${terms.payTo} (chain ${terms.domain.chainId})`,
  );

  // Step 2: Sign EIP-3009 TransferWithAuthorization off-chain with payer (0 ETH needed)
  onStep("2/3", `Signing EIP-3009 TransferWithAuthorization as ${payerAccount.address} (0 gas)`);
  const signed = await signUsdgAuthorization(payerAccount, terms);
  const proofHeader = buildStoaPayHeader(terms.headerTemplate, payerAccount.address);

  if (!send) {
    onStep("dry-run", "Dry-run complete. Signature verified locally; no on-chain tx sent.");
    return {
      mode: "dry-run",
      url,
      initialStatus: 402,
      terms,
      signed,
      proofHeader,
    };
  }

  if (!relayerAccount) {
    throw new Error("RELAYER_PRIVATE_KEY is required when `send` is enabled.");
  }

  // Step 3a: Separate relayer submits USDG.transferWithAuthorization on Robinhood Chain
  const chain = createRobinhoodChain(rpcUrl);
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
  const relayerWalletClient = createWalletClient({
    account: relayerAccount,
    chain,
    transport: http(rpcUrl),
  });

  onStep("3/3", `Relayer ${relayerAccount.address} submitting USDG.transferWithAuthorization...`);
  const receipt = await submitUsdgAuthorization({
    publicClient,
    relayerWalletClient,
    relayerAccount,
    signed,
  });
  onStep(
    "3/3",
    `Confirmed in block ${receipt.blockNumber} (tx: ${receipt.txHash}). Payer ETH: ${receipt.payerEthBefore} -> ${receipt.payerEthAfter}`,
  );

  // Step 3b: Retry the Stoa service with X-Stoa-Pay proof header
  // (Retries briefly on 402 in case the RPC log index lags a second behind the new block.)
  onStep("3/3", `Calling service again with X-Stoa-Pay: ${proofHeader}`);
  let paidRes!: Response;
  let serviceResponse: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    paidRes = await fetchImpl(url, {
      headers: {
        Accept: "application/json",
        "X-Stoa-Pay": proofHeader,
      },
    });
    serviceResponse = await safeReadJson(paidRes);
    if (paidRes.ok || paidRes.status !== 402 || attempt === 4) {
      break;
    }
    onStep("3/3", `Indexing lag (attempt ${attempt}/4), retrying in 2s...`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  if (!paidRes.ok) {
    throw new Error(
      `Paid retry failed with HTTP ${paidRes.status} (tx ${receipt.txHash}): ${JSON.stringify(serviceResponse)}`,
    );
  }

  onStep("done", `Received HTTP ${paidRes.status} service result!`);
  return {
    mode: "live",
    url,
    initialStatus: 402,
    terms,
    signed,
    proofHeader,
    receipt,
    finalStatus: paidRes.status,
    serviceResponse,
  };
}

async function safeReadJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
