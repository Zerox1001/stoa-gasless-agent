import "dotenv/config";
import { pathToFileURL } from "node:url";
import {
  createPublicClient,
  decodeEventLog,
  formatEther,
  formatUnits,
  getAddress,
  http,
  type Address,
  type Hex,
  type Log,
} from "viem";
import {
  createRobinhoodChain,
  ROBINHOOD_DEFAULT_RPC_URL,
  ROBINHOOD_EXPLORER_URL,
  USDG_ADDRESS,
  USDG_DECIMALS,
} from "./config.js";

export const DEFAULT_VERIFIED_TX_HASH: Hex =
  "0x538d963a61fe1a786f54ce4f0e151b514a81712c6e6ba18fc824973457314c33";

const VERIFY_EVENT_ABI = [
  {
    type: "event",
    name: "AuthorizationUsed",
    inputs: [
      { name: "authorizer", type: "address", indexed: true },
      { name: "nonce", type: "bytes32", indexed: true },
    ],
  },
  {
    type: "event",
    name: "Transfer",
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
] as const;

export interface ParsedGaslessTx {
  payer: Address;
  recipient: Address;
  relayer: Address;
  value: bigint;
  formattedUsdg: string;
  nonce: Hex;
  isGasless: boolean;
}

export function parseGaslessTxLogs(
  logs: Pick<Log, "address" | "data" | "topics">[],
  txFrom: Address,
  usdgAddress: Address = USDG_ADDRESS,
): ParsedGaslessTx {
  const expectedUsdg = getAddress(usdgAddress).toLowerCase();
  const relayer = getAddress(txFrom);

  let authorizer: Address | undefined;
  let nonce: Hex | undefined;
  let transferFrom: Address | undefined;
  let transferTo: Address | undefined;
  let transferValue: bigint | undefined;

  for (const log of logs) {
    if (log.address.toLowerCase() !== expectedUsdg) continue;
    try {
      const decoded = decodeEventLog({
        abi: VERIFY_EVENT_ABI,
        data: log.data,
        topics: log.topics,
      });
      if (decoded.eventName === "AuthorizationUsed") {
        authorizer = getAddress(decoded.args.authorizer);
        nonce = decoded.args.nonce;
      } else if (decoded.eventName === "Transfer") {
        transferFrom = getAddress(decoded.args.from);
        transferTo = getAddress(decoded.args.to);
        transferValue = decoded.args.value;
      }
    } catch {
      // Ignore unrelated logs on the contract
    }
  }

  if (!authorizer || !nonce) {
    throw new Error("No USDG AuthorizationUsed (EIP-3009) event found in transaction logs.");
  }
  if (!transferFrom || !transferTo || transferValue === undefined) {
    throw new Error("No USDG Transfer event found in transaction logs.");
  }
  if (transferFrom.toLowerCase() !== authorizer.toLowerCase()) {
    throw new Error(`Transfer sender (${transferFrom}) does not match EIP-3009 authorizer (${authorizer}).`);
  }

  return {
    payer: authorizer,
    recipient: transferTo,
    relayer,
    value: transferValue,
    formattedUsdg: formatUnits(transferValue, USDG_DECIMALS),
    nonce,
    isGasless: relayer.toLowerCase() !== authorizer.toLowerCase(),
  };
}

export async function verifyGaslessPaymentTx(
  txHash: Hex,
  rpcUrl: string = process.env.ROBINHOOD_RPC_URL?.trim() || ROBINHOOD_DEFAULT_RPC_URL,
) {
  const chain = createRobinhoodChain(rpcUrl);
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });

  const receipt = await publicClient.getTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    throw new Error(`Transaction ${txHash} reverted (status: ${receipt.status}).`);
  }

  const parsed = parseGaslessTxLogs(receipt.logs, receipt.from);
  let payerEth: bigint;
  let balanceScope: string;
  try {
    payerEth = await publicClient.getBalance({
      address: parsed.payer,
      blockNumber: receipt.blockNumber,
    });
    balanceScope = `at block ${receipt.blockNumber}`;
  } catch {
    payerEth = await publicClient.getBalance({ address: parsed.payer });
    balanceScope = "current (RPC pruned historical state)";
  }

  return {
    txHash,
    blockNumber: receipt.blockNumber,
    explorerUrl: `${ROBINHOOD_EXPLORER_URL}/tx/${txHash}`,
    payerEth,
    formattedPayerEth: formatEther(payerEth),
    balanceScope,
    ...parsed,
  };
}

async function main() {
  const arg = process.argv[2]?.trim();
  if (arg === "--help" || arg === "-h") {
    console.log(`
Stoa Gasless Payment On-Chain Verifier

Usage:
  npm run verify -- [0x<txHash>]

Defaults to the verified mainnet proof tx (${DEFAULT_VERIFIED_TX_HASH}).
`);
    return;
  }

  const txHash = (arg || DEFAULT_VERIFIED_TX_HASH) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error(`Invalid transaction hash: "${txHash}"`);
  }

  const res = await verifyGaslessPaymentTx(txHash);
  console.log(`
=== Robinhood Chain Gasless Payment Verification ===
Tx Hash:      ${res.txHash}
Explorer:     ${res.explorerUrl}
Block:        ${res.blockNumber}
Status:       CONFIRMED (EIP-3009 AuthorizationUsed + USDG Transfer)
Payer:        ${res.payer}
Relayer:      ${res.relayer}
Recipient:    ${res.recipient}
Amount:       ${res.formattedUsdg} USDG
Nonce:        ${res.nonce}
Gasless:      ${res.isGasless ? "YES (relayer != payer)" : "NO (payer submitted own tx)"}
Payer ETH:    ${res.formattedPayerEth} ETH (${res.balanceScope})
`);

  if (!res.isGasless) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
