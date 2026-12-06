import { formatUnits, getAddress, isAddress, isHex, parseUnits, type Address, type Hex } from "viem";
import {
  ROBINHOOD_CHAIN_ID,
  STOA_API_BASE,
  USDG_ADDRESS,
  USDG_DECIMALS,
} from "./config.js";

export interface StoaServiceListing {
  id: string;
  name: string;
  summary: string;
  category: string;
  endpoint: string;
  docs?: string;
  price: string;
  calls: number;
  lockedStoa: number;
  active: boolean;
  wallet: Address;
  page: string;
  buy: string;
}

export interface X402Accept {
  x402Version: number;
  scheme: string;
  network: string;
  asset: Address;
  payTo: Address;
  maxAmountRequired: string;
  resource: string;
  maxTimeoutSeconds: number;
  extra?: {
    name?: string;
    version?: string;
  };
  nonce: Hex;
  sign: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: Address;
    };
    primaryType: "TransferWithAuthorization";
    message: {
      from: string;
      to: Address;
      value: string;
      validAfter: string;
      validBefore: string;
      nonce: Hex;
    };
  };
  submit?: string;
  header: {
    "X-Stoa-Pay": string;
  };
}

export interface X402Challenge {
  x402Version?: number;
  error?: string;
  accepts: X402Accept[];
  price?: string;
  buy?: string;
  header?: string;
}

export interface ValidatedPaymentTerms {
  accept: X402Accept;
  payTo: Address;
  asset: Address;
  value: bigint;
  formattedUsdg: string;
  nonce: Hex;
  maxTimeoutSeconds: number;
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: Address;
  };
  headerTemplate: string;
}

export async function listStoaServices(
  fetchImpl: typeof fetch = fetch,
  baseUrl: string = STOA_API_BASE,
): Promise<StoaServiceListing[]> {
  const res = await fetchImpl(`${baseUrl}/api/v1/services`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Failed to list Stoa services: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { services?: StoaServiceListing[] };
  return body.services ?? [];
}

/**
 * Parses and strictly validates an HTTP 402 x402 challenge from a Stoa service.
 * Rejects unknown chains, non-USDG assets, invalid nonces, or amounts above `maxUsdg`.
 */
export function parseAndValidateX402Challenge(
  challenge: X402Challenge,
  maxUsdg: string = "0.05",
): ValidatedPaymentTerms {
  if (!challenge || !Array.isArray(challenge.accepts) || challenge.accepts.length === 0) {
    throw new Error("Invalid 402 response: missing x402 `accepts` array.");
  }

  const accept = challenge.accepts.find(
    (entry) =>
      entry.scheme === "exact" &&
      entry.network === `eip155:${ROBINHOOD_CHAIN_ID}` &&
      entry.sign?.primaryType === "TransferWithAuthorization",
  );

  if (!accept) {
    throw new Error(
      `No compatible EIP-3009 payment option found for Robinhood Chain (eip155:${ROBINHOOD_CHAIN_ID}).`,
    );
  }

  if (!isAddress(accept.asset)) {
    throw new Error(`Invalid asset address in 402 challenge: ${accept.asset}`);
  }
  const asset = getAddress(accept.asset);
  if (asset !== getAddress(USDG_ADDRESS)) {
    throw new Error(
      `Unexpected payment asset ${asset}; expected USDG (${USDG_ADDRESS}) on Robinhood Chain.`,
    );
  }

  if (!isAddress(accept.payTo)) {
    throw new Error(`Invalid payTo address in 402 challenge: ${accept.payTo}`);
  }
  const payTo = getAddress(accept.payTo);

  if (!accept.sign?.domain) {
    throw new Error("402 challenge is missing EIP-712 `sign.domain`.");
  }
  const domain = accept.sign.domain;
  if (domain.chainId !== ROBINHOOD_CHAIN_ID) {
    throw new Error(
      `Unexpected EIP-712 chainId ${domain.chainId}; expected ${ROBINHOOD_CHAIN_ID}.`,
    );
  }
  if (!isAddress(domain.verifyingContract) || getAddress(domain.verifyingContract) !== asset) {
    throw new Error(
      `EIP-712 verifyingContract (${domain.verifyingContract}) does not match USDG (${asset}).`,
    );
  }

  if (!isHex(accept.nonce) || accept.nonce.length !== 66) {
    throw new Error(`Invalid EIP-3009 bytes32 nonce: ${accept.nonce}`);
  }

  const value = BigInt(accept.maxAmountRequired);
  if (value <= 0n) {
    throw new Error(`Invalid payment amount: ${accept.maxAmountRequired}`);
  }

  const maxAllowed = parseUnits(maxUsdg, USDG_DECIMALS);
  const formattedUsdg = formatUnits(value, USDG_DECIMALS);
  if (value > maxAllowed) {
    throw new Error(
      `Payment amount ${formattedUsdg} USDG exceeds configured safety cap of ${maxUsdg} USDG.`,
    );
  }

  const headerTemplate = accept.header?.["X-Stoa-Pay"];
  if (!headerTemplate || !headerTemplate.startsWith("stoa3009:")) {
    throw new Error(`Invalid or missing X-Stoa-Pay template in 402 challenge.`);
  }

  const maxTimeoutSeconds = Math.min(Math.max(accept.maxTimeoutSeconds || 3600, 60), 3600);

  return {
    accept,
    payTo,
    asset,
    value,
    formattedUsdg,
    nonce: accept.nonce,
    maxTimeoutSeconds,
    domain: {
      name: domain.name,
      version: domain.version,
      chainId: domain.chainId,
      verifyingContract: getAddress(domain.verifyingContract),
    },
    headerTemplate,
  };
}

/**
 * Replaces the `<payer address>` placeholder in Stoa's `stoa3009:...` header template.
 */
export function buildStoaPayHeader(headerTemplate: string, payerAddress: Address): string {
  const checksummed = getAddress(payerAddress);
  if (headerTemplate.includes("<payer address>")) {
    return headerTemplate.replace("<payer address>", checksummed);
  }
  if (headerTemplate.includes("<payer>")) {
    return headerTemplate.replace("<payer>", checksummed);
  }
  return headerTemplate;
}
