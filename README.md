# Stoa Gasless Agent (Nomad × Stoa Bounty)

[![CI](https://github.com/Zerox1001/stoa-gasless-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Zerox1001/stoa-gasless-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

An AI agent, CLI, standalone EIP-3009 relayer, and live web inspector that pays for paid [Stoa agent services](https://stoadex.com/docs/agent-services) in **USDG** on **Robinhood Chain** (`eip155:4663`) using **HTTP 402 (`x402`)** and **EIP-3009 (`TransferWithAuthorization`)** — with **zero ETH required on the payer wallet**.

![Live Mainnet Gasless Payment Demo](docs/live-demo.gif)

> **18.5s HD recording:** [docs/live-demo.mp4](docs/live-demo.mp4) · **Live Verified Screenshot:** [docs/inspector-preview.png](docs/inspector-preview.png)

## Bounty Verification Quick-Check

| Requirement | Proof / Location |
| --- | --- |
| **HTTP 402 (`x402`) + EIP-3009 Gasless Flow** | [src/x402.ts](src/x402.ts), [src/eip3009.ts](src/eip3009.ts), [src/client.ts](src/client.ts) |
| **Zero-ETH Payer Wallet** | `0xB2593307722d26aDbAD0b2CeEF47Eefb4D3B4771` (`0 -> 0 ETH` on-chain) |
| **Mainnet USDG Payment (CLI)** | [`0x538d963a...7314c33`](https://robinhoodchain.blockscout.com/tx/0x538d963a61fe1a786f54ce4f0e151b514a81712c6e6ba18fc824973457314c33) (`0.01 USDG`, Block `131406809`) |
| **Mainnet USDG Payment (Web UI)** | [`0xb9585ec6...8f84ac4`](https://robinhoodchain.blockscout.com/tx/0xb9585ec6eb8f773ed79d5f4dcfb7d909b18eea5c10c06c9b2a8cd332d5f84ac4) (`0.01 USDG`, Block `131423376`) |
| **One-Command On-Chain Verifier** | `npm run verify` ([src/verify.ts](src/verify.ts)) |
| **Service Result + Recording** | HTTP 200 JSON brief below · [docs/live-demo.mp4](docs/live-demo.mp4) |
| **CI & Tests** | `npm test` (9 tests passing) · [GitHub Actions CI](https://github.com/Zerox1001/stoa-gasless-agent/actions/workflows/ci.yml) |

## How It Works (Truly Gasless)

```text
+------------------+       1. GET /api/v1/services/example/brief       +----------------------+
|   Agent / Payer  | ------------------------------------------------> |  Stoa Paid Service   |
|  (USDG, 0 ETH!)  | <------------------------------------------------ |  (HTTP 402 + x402)   |
+------------------+       2. 402 terms (payTo, 0.01 USDG, nonce)      +----------------------+
         |
         | 3. Sign EIP-712 TransferWithAuthorization off-chain (0 gas)
         v
+------------------+       4. USDG.transferWithAuthorization(v, r, s)  +----------------------+
| Separate Relayer | ------------------------------------------------> |  Robinhood Chain     |
|  (pays ETH gas)  | <------------------------------------------------ |  USDG (Chain 4663)   |
+------------------+       5. Confirmed receipt (AuthorizationUsed)    +----------------------+
         |
         | 6. Retry GET with X-Stoa-Pay: stoa3009:<svc>:<id>:<blk>:<payer>
         v
+------------------+       7. HTTP 200 JSON Trade Brief                +----------------------+
|   Agent / Payer  | <------------------------------------------------ |  Stoa Paid Service   |
+------------------+                                                   +----------------------+
```

- **Payer wallet (`PAYER_PRIVATE_KEY`)**: Holds USDG (`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`), needs **0 ETH**, and only signs an EIP-712 `TransferWithAuthorization` message off-chain.
- **Relayer wallet (`RELAYER_PRIVATE_KEY`)**: A strictly separate wallet that holds a tiny amount of ETH on Robinhood Chain to broadcast `USDG.transferWithAuthorization(...)`. The code explicitly rejects using the same address for both roles so gasless execution is guaranteed.
- **Safety guardrails**: Enforces `MAX_USDG_PER_CALL` (default `0.05` USDG), validates `chainId === 4663`, verifies the USDG contract address and EIP-712 domain, simulates on-chain before broadcasting, and verifies the signature locally via `verifyTypedData`.

## Quickstart

### 1. Install dependencies

```bash
npm install
```

### 2. Run tests & verify mainnet proof on-chain

```bash
npm test
npm run verify
```

### 3. Dry-run against the live Stoa `402` endpoint (no wallet or funds needed)

```bash
# List active Stoa agent services
npm run pay -- --list

# Probe live Stoa trade brief 402 terms and sign an EIP-3009 authorization off-chain
npm run pay
```

In dry-run mode (the default), the script uses an ephemeral key if `PAYER_PRIVATE_KEY` is unset, fetches a real HTTP 402 challenge from `https://stoadex.com/api/v1/services/example/brief`, validates it, signs `TransferWithAuthorization`, verifies the signature locally, and prints the exact `X-Stoa-Pay` header without broadcasting any transaction.

### 4. Execute a live gasless payment on Robinhood Chain mainnet

1. Copy `.env.example` to `.env` (**never commit `.env`**):
   ```bash
   cp .env.example .env
   ```
2. Fill in:
   - `PAYER_PRIVATE_KEY`: Your agent's wallet (must hold at least `0.01 USDG` on Robinhood Chain; **0 ETH needed**).
   - `RELAYER_PRIVATE_KEY`: A separate wallet holding a small amount of ETH on Robinhood Chain to pay gas.
3. Broadcast the real gasless payment and fetch the paid Stoa trade brief:
   ```bash
   npm run pay -- --send
   ```

The output prints:
- The confirmed Robinhood Chain transaction hash and Blockscout link
- Payer ETH balance before and after (`0 -> 0 ETH`) proving zero gas spent by the payer
- Payer USDG balance before and after
- The `X-Stoa-Pay` proof header and the returned HTTP 200 JSON trade brief

### 5. Live Interactive Web Inspector & Standalone Relayer (`npm run ui`)

Launch the built-in zero-dependency web inspector and HTTP relayer server at `http://127.0.0.1:4020`:

```bash
npm run ui
```

- Displays live Robinhood Chain ETH & USDG balances for both the **Payer** (verifying `0 ETH · Gasless`) and **Relayer** wallets.
- Runs the full 3-step `402 -> EIP-3009 Sign -> Relayer Submit & Retry` flow in one click (supports both safe dry-run and live mainnet).
- Exposes a standalone `POST /api/relay` endpoint that verifies incoming EIP-712 `TransferWithAuthorization` signatures before broadcasting `USDG.transferWithAuthorization(...)`.

### 6. Autonomous AI Agent Mode

You can also run the LLM tool-calling agent (`src/agent.ts`), which discovers Stoa services, inspects `402` pricing, and calls `pay_and_call_stoa_service` autonomously:

```bash
# Deterministic demo mode (no LLM key required, dry-run)
npm run agent -- --demo

# LLM-driven mode (set LLM_API_KEY in .env; add --send for live mainnet)
npm run agent -- "Get a Stoa trade brief for $STOA on Robinhood Chain"
```

### 7. Submitting to the Nomad × Stoa Bounty

You can hand in via the [Nomad bounty page](https://www.thenomad.website/bounties/pay-a-stoa-agent-service-gaslessly-with--8whb) or directly via the built-in Nomad API helper (after linking your payer wallet on Nomad):

```bash
npm run nomad -- enter
npm run nomad -- submit --tx 0x<YOUR_TX_HASH> --text "Public repo: https://github.com/<you>/stoa-gasless-agent | Paid Stoa trade brief gaslessly in 0.01 USDG (0 ETH on payer)."
```

## Mainnet Execution Proof

Verified live on **Robinhood Chain Mainnet (`eip155:4663`)** on **Dec 6, 2026**:

- **Payer Wallet (0 ETH):** `0xB2593307722d26aDbAD0b2CeEF47Eefb4D3B4771` (`0 -> 0 ETH`, `0.074909 -> 0.064909 USDG`)
- **Relayer Wallet (gas payer):** `0x45eC09F691496a694835271193E555aF61354913`
- **Robinhood Chain Tx #1 (CLI live run):** [`0x538d963a61fe1a786f54ce4f0e151b514a81712c6e6ba18fc824973457314c33`](https://robinhoodchain.blockscout.com/tx/0x538d963a61fe1a786f54ce4f0e151b514a81712c6e6ba18fc824973457314c33) (Block `131406809`, `0 -> 0 ETH`, `0.074909 -> 0.064909 USDG`)
- **Robinhood Chain Tx #2 (Workbench UI live demo):** [`0xb9585ec6eb8f773ed79d5f4dcfb7d909b18eea5c10c06c9b2a8cd332d5f84ac4`](https://robinhoodchain.blockscout.com/tx/0xb9585ec6eb8f773ed79d5f4dcfb7d909b18eea5c10c06c9b2a8cd332d5f84ac4) (Block `131423376`, `0 -> 0 ETH`, `0.064909 -> 0.054909 USDG`)
- **Proof Header:** `X-Stoa-Pay: stoa3009:ed1bd215:a5b81fca4e686f63:131406760:0xB2593307722d26aDbAD0b2CeEF47Eefb4D3B4771`
- **Service Called:** `GET https://stoadex.com/api/v1/services/example/brief?token=0x13E6993417616De724F2b337D65063f229e96718` -> **HTTP 200**

```json
{
  "token": "0x13E6993417616De724F2b337D65063f229e96718",
  "safety": {
    "chain": "robinhood",
    "symbol": "STOA",
    "test": { "buyOk": true, "sellOk": true, "buyTaxPct": 0, "sellTaxPct": 0, "roundTripPct": -5.56 },
    "creatorPct": 0,
    "verdict": "ok"
  },
  "market": {
    "tokens": [
      {
        "symbol": "STOA",
        "priceUsd": 0.000012103,
        "marketCapUsd": 12102.977,
        "liquidityUsd": 26087.832,
        "last24h": { "volumeUsd": 850.38611, "trades": 16, "priceChangePct": 23.36 },
        "cmcRiskLabel": "safe"
      }
    ]
  }
}
```

## Project Structure

- `src/config.ts` — Robinhood Chain (`4663`), USDG (`0x5fc5...168`) EIP-3009 ABI, and Stoa/Nomad constants
- `src/x402.ts` — Stoa service discovery, strict HTTP 402 `x402` validation, and `X-Stoa-Pay` header builder
- `src/eip3009.ts` — Off-chain EIP-712 `TransferWithAuthorization` signing + separate relayer submission
- `src/client.ts` — End-to-end 3-step `callPaidStoaService` orchestrator
- `src/cli.ts` — CLI runner (`npm run pay`)
- `src/agent.ts` — OpenAI-compatible tool-calling AI agent (`npm run agent`)
- `src/server.ts` & `public/index.html` — Live web inspector & standalone `POST /api/relay` server (`npm run ui`)
- `src/nomad.ts` — Nomad bounty `enter` / `submit` API helper (`npm run nomad`)
- `src/verify.ts` — One-command on-chain receipt & EIP-3009 gasless payment verifier (`npm run verify`)
- `test/flow.test.ts` — Unit & integration tests

## Security

- **No private keys or secrets** are stored in this repository (`.env` is gitignored).
- All payment terms are checked against `MAX_USDG_PER_CALL`, expected chain ID (`4663`), and USDG contract address before signing.
- Payer and relayer must be distinct addresses when broadcasting live transactions.
