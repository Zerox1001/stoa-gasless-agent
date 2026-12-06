import "dotenv/config";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { callPaidStoaService } from "./client.js";
import {
  DEFAULT_EXAMPLE_BRIEF_URL,
  ROBINHOOD_DEFAULT_RPC_URL,
  STOA_TOKEN_ADDRESS,
} from "./config.js";
import { listStoaServices } from "./x402.js";

function parseArgs(argv: string[]) {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args.set(key, true);
      } else {
        args.set(key, next);
        i++;
      }
    }
  }
  return args;
}

function normalizePrivateKey(raw: string | undefined, label: string): Hex | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const prefixed = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error(`${label} must be a valid 32-byte hex private key.`);
  }
  return prefixed as Hex;
}

function serializeBigInts(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.has("help") || args.has("h")) {
    console.log(`
Stoa Gasless Agent CLI (HTTP 402 + EIP-3009 USDG on Robinhood Chain)

Usage:
  npm run pay -- [options]

Options:
  --list                List all active Stoa agent services and exit
  --url <url>           Full URL of the paid Stoa service endpoint
  --token <0x...>       Token address for the default Stoa trade brief (default: $STOA)
  --max-usdg <amount>   Maximum USDG allowed per call (default: MAX_USDG_PER_CALL or 0.05)
  --send                Broadcast live USDG.transferWithAuthorization via relayer (default: dry-run)
  --json                Output machine-readable JSON
  --help                Show this help message
`);
    return;
  }

  if (args.has("list")) {
    const services = await listStoaServices();
    if (args.has("json")) {
      console.log(JSON.stringify(services, null, 2));
      return;
    }
    console.log(`\nActive Stoa Agent Services (${services.length}):\n`);
    for (const s of services) {
      console.log(`  • ${s.name} [${s.id}]`);
      console.log(`    Price:    ${s.price} USDG / call (${s.calls} paid calls)`);
      console.log(`    Endpoint: ${s.endpoint}`);
      console.log(`    Summary:  ${s.summary}\n`);
    }
    return;
  }

  const send = args.has("send") || process.env.SEND === "1";
  const jsonOutput = args.has("json");
  const maxUsdg =
    (typeof args.get("max-usdg") === "string" ? (args.get("max-usdg") as string) : undefined) ??
    process.env.MAX_USDG_PER_CALL ??
    "0.05";
  const rpcUrl = process.env.ROBINHOOD_RPC_URL?.trim() || ROBINHOOD_DEFAULT_RPC_URL;

  const token =
    (typeof args.get("token") === "string" ? (args.get("token") as string) : undefined) ??
    STOA_TOKEN_ADDRESS;
  const url =
    (typeof args.get("url") === "string" ? (args.get("url") as string) : undefined) ??
    `${DEFAULT_EXAMPLE_BRIEF_URL}?token=${encodeURIComponent(token)}`;

  const payerKey = normalizePrivateKey(process.env.PAYER_PRIVATE_KEY, "PAYER_PRIVATE_KEY");
  const relayerKey = normalizePrivateKey(process.env.RELAYER_PRIVATE_KEY, "RELAYER_PRIVATE_KEY");

  if (send && !payerKey) {
    throw new Error("PAYER_PRIVATE_KEY is required in .env when running with --send / SEND=1.");
  }
  if (send && !relayerKey) {
    throw new Error("RELAYER_PRIVATE_KEY is required in .env when running with --send / SEND=1.");
  }

  const ephemeral = !payerKey;
  const payerAccount = privateKeyToAccount(payerKey ?? generatePrivateKey());
  const relayerAccount = relayerKey ? privateKeyToAccount(relayerKey) : undefined;

  if (!jsonOutput) {
    console.log(`\n=== Stoa Gasless Agent (${send ? "LIVE MAINNET" : "DRY-RUN"}) ===`);
    console.log(`Payer wallet:   ${payerAccount.address}${ephemeral ? " (ephemeral dry-run key)" : ""}`);
    if (relayerAccount) {
      console.log(`Relayer wallet: ${relayerAccount.address}`);
    }
    console.log(`Spend cap:      ${maxUsdg} USDG\n`);
  }

  const result = await callPaidStoaService({
    url,
    payerAccount,
    relayerAccount,
    maxUsdg,
    send,
    rpcUrl,
    onStep: (step, detail) => {
      if (!jsonOutput) {
        console.log(`[${step}] ${detail ?? ""}`);
      }
    },
  });

  if (jsonOutput) {
    console.log(JSON.stringify(serializeBigInts(result), null, 2));
    return;
  }

  console.log("");
  if (result.mode === "dry-run" && result.terms && result.signed) {
    console.log("Dry-run summary:");
    console.log(`  Price:            ${result.terms.formattedUsdg} USDG`);
    console.log(`  PayTo:            ${result.terms.payTo}`);
    console.log(`  Nonce:            ${result.terms.nonce}`);
    console.log(`  ValidBefore:      ${result.signed.message.validBefore.toString()}`);
    console.log(`  Signature valid:  ${result.signed.verifiedLocally}`);
    console.log(`  X-Stoa-Pay:       ${result.proofHeader}`);
    console.log("\nTo execute live on Robinhood Chain mainnet:");
    console.log("  1. Set PAYER_PRIVATE_KEY (holds >= 0.01 USDG, 0 ETH needed)");
    console.log("  2. Set RELAYER_PRIVATE_KEY (holds small ETH for gas)");
    console.log("  3. Run: npm run pay -- --send");
  } else if (result.mode === "live" && result.receipt) {
    console.log("Live gasless payment succeeded!");
    console.log(`  Tx Hash:          ${result.receipt.txHash}`);
    console.log(`  Explorer:         ${result.receipt.explorerUrl}`);
    console.log(`  Block:            ${result.receipt.blockNumber.toString()}`);
    console.log(`  Relayer (gas):    ${result.receipt.relayerAddress}`);
    console.log(`  Payer ETH:        ${result.receipt.payerEthBefore} -> ${result.receipt.payerEthAfter} ETH (0 gas spent!)`);
    console.log(`  Payer USDG:       ${result.receipt.payerUsdgBefore} -> ${result.receipt.payerUsdgAfter} USDG`);
    console.log(`  X-Stoa-Pay:       ${result.proofHeader}`);
    console.log("\nService result:");
    console.log(JSON.stringify(result.serviceResponse, null, 2));
  } else {
    console.log("Service result:");
    console.log(JSON.stringify(result.serviceResponse, null, 2));
  }
}

main().catch((err) => {
  console.error(`\nError: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
