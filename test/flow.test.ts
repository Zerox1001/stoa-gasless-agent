import assert from "node:assert/strict";
import test from "node:test";
import { verifyTypedData, encodeEventTopics, encodeAbiParameters, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { callPaidStoaService } from "../src/client.js";
import {
  EIP3009_TYPED_DATA_TYPES,
  ROBINHOOD_CHAIN_ID,
  USDG_ADDRESS,
} from "../src/config.js";
import { signUsdgAuthorization } from "../src/eip3009.js";
import { buildNomadEnterMessage, buildNomadSubmitMessage } from "../src/nomad.js";
import { validateRelayPayload } from "../src/server.js";
import { parseGaslessTxLogs } from "../src/verify.js";
import {
  buildStoaPayHeader,
  parseAndValidateX402Challenge,
  type X402Challenge,
} from "../src/x402.js";

function makeSampleChallenge(overrides?: Partial<X402Challenge["accepts"][0]>): X402Challenge {
  return {
    x402Version: 1,
    error: "payment required",
    accepts: [
      {
        x402Version: 1,
        scheme: "exact",
        network: `eip155:${ROBINHOOD_CHAIN_ID}`,
        asset: USDG_ADDRESS,
        payTo: "0x198c5C93259BEacd55862B8bEA0474a78441f995",
        maxAmountRequired: "10000", // 0.01 USDG
        resource: "https://stoadex.com/api/v1/services/example/brief",
        maxTimeoutSeconds: 3600,
        extra: { name: "Global Dollar", version: "1" },
        nonce: "0x93f9d6ee6b46f6c3cb6c6ef7e030269a1f3bc04f49ce7ffba4992b402cf39348",
        sign: {
          domain: {
            name: "Global Dollar",
            version: "1",
            chainId: ROBINHOOD_CHAIN_ID,
            verifyingContract: USDG_ADDRESS,
          },
          primaryType: "TransferWithAuthorization",
          message: {
            from: "<payer>",
            to: "0x198c5C93259BEacd55862B8bEA0474a78441f995",
            value: "10000",
            validAfter: "0",
            validBefore: "<unix time, at most 1 hour ahead>",
            nonce: "0x93f9d6ee6b46f6c3cb6c6ef7e030269a1f3bc04f49ce7ffba4992b402cf39348",
          },
        },
        header: {
          "X-Stoa-Pay": "stoa3009:ed1bd215:465abf56e906d089:130933127:<payer address>",
        },
        ...overrides,
      },
    ],
    price: "0.01 USDG",
    buy: "https://stoadex.com/api/v1/services/ed1bd215/call",
    header: "X-Stoa-Pay",
  };
}

test("parseAndValidateX402Challenge accepts valid Stoa 402 response", () => {
  const terms = parseAndValidateX402Challenge(makeSampleChallenge(), "0.05");
  assert.equal(terms.formattedUsdg, "0.01");
  assert.equal(terms.value, 10000n);
  assert.equal(terms.domain.chainId, ROBINHOOD_CHAIN_ID);
  assert.equal(terms.domain.name, "Global Dollar");
});

test("parseAndValidateX402Challenge enforces maxUsdg safety cap", () => {
  assert.throws(
    () => parseAndValidateX402Challenge(makeSampleChallenge({ maxAmountRequired: "100000" }), "0.05"),
    /exceeds configured safety cap/,
  );
});

test("parseAndValidateX402Challenge rejects non-USDG assets", () => {
  assert.throws(
    () =>
      parseAndValidateX402Challenge(
        makeSampleChallenge({ asset: "0x000000000000000000000000000000000000dEaD" }),
        "0.05",
      ),
    /Unexpected payment asset/,
  );
});

test("signUsdgAuthorization produces a cryptographically valid EIP-712 signature off-chain", async () => {
  const payer = privateKeyToAccount(generatePrivateKey());
  const terms = parseAndValidateX402Challenge(makeSampleChallenge(), "0.05");

  const signed = await signUsdgAuthorization(payer, terms, {
    nowUnixSeconds: 1800000000,
    validityWindowSeconds: 600,
  });

  assert.equal(signed.verifiedLocally, true);
  assert.equal(signed.message.from, payer.address);
  assert.equal(signed.message.validAfter, 0n);
  assert.equal(signed.message.validBefore, 1800000600n);
  assert.ok(signed.v === 27 || signed.v === 28);

  const recoveredOk = await verifyTypedData({
    address: payer.address,
    domain: terms.domain,
    types: EIP3009_TYPED_DATA_TYPES,
    primaryType: "TransferWithAuthorization",
    message: signed.message,
    signature: signed.signature,
  });
  assert.equal(recoveredOk, true);
});

test("buildStoaPayHeader formats stoa3009 proof header with checksummed address", () => {
  const payer = privateKeyToAccount(generatePrivateKey());
  const header = buildStoaPayHeader(
    "stoa3009:ed1bd215:465abf56e906d089:130933127:<payer address>",
    payer.address,
  );
  assert.equal(header, `stoa3009:ed1bd215:465abf56e906d089:130933127:${payer.address}`);
});

test("callPaidStoaService runs full 402 -> EIP-3009 dry-run flow", async () => {
  const payer = privateKeyToAccount(generatePrivateKey());
  const mockFetch: typeof fetch = async () =>
    new Response(JSON.stringify(makeSampleChallenge()), {
      status: 402,
      headers: { "Content-Type": "application/json" },
    });

  const result = await callPaidStoaService({
    url: "https://stoadex.com/api/v1/services/example/brief?token=0x13E6993417616De724F2b337D65063f229e96718",
    payerAccount: payer,
    maxUsdg: "0.05",
    send: false,
    fetchImpl: mockFetch,
  });

  assert.equal(result.mode, "dry-run");
  assert.equal(result.initialStatus, 402);
  assert.equal(result.signed?.verifiedLocally, true);
  assert.ok(result.proofHeader?.startsWith("stoa3009:ed1bd215:"));
});

test("Nomad bounty signature messages match official spec", () => {
  assert.equal(
    buildNomadEnterMessage(1700000000000),
    "Nomad bounty pay-a-stoa-agent-service-gaslessly-with--8whb: enter at 1700000000000",
  );
  const submitMsg = buildNomadSubmitMessage(
    "https://github.com/example/stoa-gasless-agent",
    ["0x1111111111111111111111111111111111111111111111111111111111111111" as Hex],
    1700000000000,
  );
  assert.match(
    submitMsg,
    /^Nomad bounty pay-a-stoa-agent-service-gaslessly-with--8whb: submit 0x[0-9a-f]{64} with 0x1{64} at 1700000000000$/,
  );
});

test("validateRelayPayload accepts valid EIP-3009 payload and rejects forged signer", async () => {
  const payer = privateKeyToAccount(generatePrivateKey());
  const attacker = privateKeyToAccount(generatePrivateKey());
  const terms = parseAndValidateX402Challenge(makeSampleChallenge(), "0.05");
  const signed = await signUsdgAuthorization(payer, terms, {
    nowUnixSeconds: 1800000000,
    validityWindowSeconds: 600,
  });

  const validated = await validateRelayPayload({
    from: signed.message.from,
    to: signed.message.to,
    value: signed.message.value.toString(),
    validAfter: signed.message.validAfter.toString(),
    validBefore: signed.message.validBefore.toString(),
    nonce: signed.message.nonce,
    signature: signed.signature,
    v: signed.v,
    r: signed.r,
    s: signed.s,
  });
  assert.equal(validated.verifiedLocally, true);
  assert.equal(validated.message.from, payer.address);

  await assert.rejects(
    () =>
      validateRelayPayload({
        from: attacker.address,
        to: signed.message.to,
        value: signed.message.value.toString(),
        validAfter: signed.message.validAfter.toString(),
        validBefore: signed.message.validBefore.toString(),
        nonce: signed.message.nonce,
        signature: signed.signature,
        v: signed.v,
        r: signed.r,
        s: signed.s,
      }),
    /Invalid EIP-712 TransferWithAuthorization signature/,
  );
});

test("parseGaslessTxLogs decodes EIP-3009 AuthorizationUsed + Transfer and verifies gasless relayer", () => {
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const relayer = privateKeyToAccount(generatePrivateKey()).address;
  const recipient = "0x198c5C93259BEacd55862B8bEA0474a78441f995";
  const nonce = "0x93f9d6ee6b46f6c3cb6c6ef7e030269a1f3bc04f49ce7ffba4992b402cf39348" as Hex;

  const authTopics = encodeEventTopics({
    abi: [
      {
        type: "event",
        name: "AuthorizationUsed",
        inputs: [
          { name: "authorizer", type: "address", indexed: true },
          { name: "nonce", type: "bytes32", indexed: true },
        ],
      },
    ],
    eventName: "AuthorizationUsed",
    args: { authorizer: payer, nonce },
  });

  const transferTopics = encodeEventTopics({
    abi: [
      {
        type: "event",
        name: "Transfer",
        inputs: [
          { name: "from", type: "address", indexed: true },
          { name: "to", type: "address", indexed: true },
          { name: "value", type: "uint256", indexed: false },
        ],
      },
    ],
    eventName: "Transfer",
    args: { from: payer, to: recipient },
  });

  const transferData = encodeAbiParameters([{ type: "uint256" }], [10000n]);

  const parsed = parseGaslessTxLogs(
    [
      { address: USDG_ADDRESS, topics: authTopics, data: "0x" },
      { address: USDG_ADDRESS, topics: transferTopics, data: transferData },
    ],
    relayer,
  );

  assert.equal(parsed.payer, payer);
  assert.equal(parsed.relayer, relayer);
  assert.equal(parsed.recipient, recipient);
  assert.equal(parsed.formattedUsdg, "0.01");
  assert.equal(parsed.nonce, nonce);
  assert.equal(parsed.isGasless, true);
});
