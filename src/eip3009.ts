import {
  formatEther,
  formatUnits,
  parseSignature,
  verifyTypedData,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  EIP3009_TYPED_DATA_TYPES,
  ROBINHOOD_EXPLORER_URL,
  USDG_DECIMALS,
  USDG_EIP3009_ABI,
} from "./config.js";
import type { ValidatedPaymentTerms } from "./x402.js";

export interface TransferWithAuthorizationMessage {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

export interface SignedUsdgAuthorization {
  domain: ValidatedPaymentTerms["domain"];
  message: TransferWithAuthorizationMessage;
  signature: Hex;
  v: number;
  r: Hex;
  s: Hex;
  verifiedLocally: boolean;
}

export interface RelayedPaymentReceipt {
  txHash: Hex;
  blockNumber: bigint;
  explorerUrl: string;
  relayerAddress: Address;
  payerAddress: Address;
  payerEthBefore: string;
  payerEthAfter: string;
  payerUsdgBefore: string;
  payerUsdgAfter: string;
  gasUsed: bigint;
}

/**
 * Signs an EIP-3009 `TransferWithAuthorization` off-chain using the payer wallet.
 * Requires ZERO ETH and ZERO RPC calls — completely gasless for the payer.
 */
export async function signUsdgAuthorization(
  payerAccount: LocalAccount,
  terms: ValidatedPaymentTerms,
  options?: {
    nowUnixSeconds?: number;
    validityWindowSeconds?: number;
  },
): Promise<SignedUsdgAuthorization> {
  const now = options?.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  // Stoa requires validBefore <= 1 hour ahead; default to min(600s, maxTimeoutSeconds).
  const windowSeconds = Math.min(
    options?.validityWindowSeconds ?? 600,
    terms.maxTimeoutSeconds,
    3600,
  );

  const message: TransferWithAuthorizationMessage = {
    from: payerAccount.address,
    to: terms.payTo,
    value: terms.value,
    validAfter: 0n,
    validBefore: BigInt(now + windowSeconds),
    nonce: terms.nonce,
  };

  const signature = await payerAccount.signTypedData({
    domain: terms.domain,
    types: EIP3009_TYPED_DATA_TYPES,
    primaryType: "TransferWithAuthorization",
    message,
  });

  const parsed = parseSignature(signature);
  const v = Number(parsed.v ?? (parsed.yParity === 0 ? 27 : 28));

  const verifiedLocally = await verifyTypedData({
    address: payerAccount.address,
    domain: terms.domain,
    types: EIP3009_TYPED_DATA_TYPES,
    primaryType: "TransferWithAuthorization",
    message,
    signature,
  });

  if (!verifiedLocally) {
    throw new Error("Local EIP-712 signature verification failed.");
  }

  return {
    domain: terms.domain,
    message,
    signature,
    v,
    r: parsed.r,
    s: parsed.s,
    verifiedLocally,
  };
}

/**
 * Submits the payer's signed EIP-3009 authorization on Robinhood Chain using a
 * separate relayer wallet so the payer spends 0 ETH for gas.
 */
export async function submitUsdgAuthorization(params: {
  publicClient: PublicClient;
  relayerWalletClient: WalletClient;
  relayerAccount: LocalAccount;
  signed: SignedUsdgAuthorization;
}): Promise<RelayedPaymentReceipt> {
  const { publicClient, relayerWalletClient, relayerAccount, signed } = params;
  const { from, to, value, validAfter, validBefore, nonce } = signed.message;
  const usdgAddress = signed.domain.verifyingContract;

  if (relayerAccount.address.toLowerCase() === from.toLowerCase()) {
    throw new Error(
      "RELAYER_PRIVATE_KEY must be a different wallet from PAYER_PRIVATE_KEY to demonstrate truly gasless execution.",
    );
  }

  // Pre-flight on-chain checks
  const [payerEthBeforeWei, payerUsdgBeforeUnits, relayerEthWei, alreadyUsed] = await Promise.all([
    publicClient.getBalance({ address: from }),
    publicClient.readContract({
      address: usdgAddress,
      abi: USDG_EIP3009_ABI,
      functionName: "balanceOf",
      args: [from],
    }),
    publicClient.getBalance({ address: relayerAccount.address }),
    publicClient.readContract({
      address: usdgAddress,
      abi: USDG_EIP3009_ABI,
      functionName: "authorizationState",
      args: [from, nonce],
    }),
  ]);

  if (alreadyUsed) {
    throw new Error(`EIP-3009 nonce ${nonce} was already used by ${from}. Request a fresh 402 challenge.`);
  }
  if (payerUsdgBeforeUnits < value) {
    throw new Error(
      `Insufficient USDG balance on payer ${from}: has ${formatUnits(payerUsdgBeforeUnits, USDG_DECIMALS)} USDG, needs ${formatUnits(value, USDG_DECIMALS)} USDG.`,
    );
  }
  if (relayerEthWei === 0n) {
    throw new Error(
      `Relayer wallet ${relayerAccount.address} has 0 ETH on Robinhood Chain and cannot pay gas.`,
    );
  }

  // Simulate first so we never waste gas on a reverting tx
  const { request } = await publicClient.simulateContract({
    account: relayerAccount,
    address: usdgAddress,
    abi: USDG_EIP3009_ABI,
    functionName: "transferWithAuthorization",
    args: [from, to, value, validAfter, validBefore, nonce, signed.v, signed.r, signed.s],
  });

  const txHash = await relayerWalletClient.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });

  if (receipt.status !== "success") {
    throw new Error(`USDG.transferWithAuthorization reverted on-chain (tx: ${txHash}).`);
  }

  const [payerEthAfterWei, payerUsdgAfterUnits] = await Promise.all([
    publicClient.getBalance({ address: from }),
    publicClient.readContract({
      address: usdgAddress,
      abi: USDG_EIP3009_ABI,
      functionName: "balanceOf",
      args: [from],
    }),
  ]);

  return {
    txHash,
    blockNumber: receipt.blockNumber,
    explorerUrl: `${ROBINHOOD_EXPLORER_URL}/tx/${txHash}`,
    relayerAddress: relayerAccount.address,
    payerAddress: from,
    payerEthBefore: formatEther(payerEthBeforeWei),
    payerEthAfter: formatEther(payerEthAfterWei),
    payerUsdgBefore: formatUnits(payerUsdgBeforeUnits, USDG_DECIMALS),
    payerUsdgAfter: formatUnits(payerUsdgAfterUnits, USDG_DECIMALS),
    gasUsed: receipt.gasUsed,
  };
}
