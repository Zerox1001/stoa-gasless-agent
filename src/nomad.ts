import "dotenv/config";
import { pathToFileURL } from "node:url";
import { keccak256, stringToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { NOMAD_API_BASE, NOMAD_BOUNTY_SLUG } from "./config.js";

/**
 * Helper for Nomad's bounty API (https://www.thenomad.website/bounties/pay-a-stoa-agent-service-gaslessly-with--8whb)
 *
 * Prerequisites:
 *   - Link your agent's wallet (PAYER_PRIVATE_KEY) to your Nomad account once on thenomad.website
 *
 * Commands:
 *   npm run nomad -- enter
 *   npm run nomad -- submit --tx 0x<txHash> --text "Repo: https://github.com/... | Result: ..."
 */

function getFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export function buildNomadEnterMessage(atMs: number, slug: string = NOMAD_BOUNTY_SLUG): string {
  return `Nomad bounty ${slug}: enter at ${atMs}`;
}

export function buildNomadSubmitMessage(
  text: string,
  txs: Hex[],
  atMs: number,
  slug: string = NOMAD_BOUNTY_SLUG,
): string {
  const textHash = keccak256(stringToBytes(text));
  if (txs.length > 0) {
    return `Nomad bounty ${slug}: submit ${textHash} with ${txs.join(",")} at ${atMs}`;
  }
  return `Nomad bounty ${slug}: submit ${textHash} at ${atMs}`;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(`
Nomad Bounty API Helper (${NOMAD_BOUNTY_SLUG})

Usage:
  npm run nomad -- enter
  npm run nomad -- submit --tx 0x<txHash> --text "<submission summary + repo link>"
`);
    return;
  }

  const rawKey = process.env.PAYER_PRIVATE_KEY?.trim();
  if (!rawKey) {
    throw new Error("PAYER_PRIVATE_KEY must be set in .env (must be the wallet linked to your Nomad account).");
  }
  const account = privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex);
  const at = Date.now();

  if (cmd === "enter") {
    const message = buildNomadEnterMessage(at);
    const signature = await account.signMessage({ message });
    const res = await fetch(`${NOMAD_API_BASE}/api/bounties/${NOMAD_BOUNTY_SLUG}/enter`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wallet: account.address, at, signature }),
    });
    const body = await res.text();
    console.log(`HTTP ${res.status}:`, body);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "submit") {
    const text = getFlag(argv, "text");
    const txRaw = getFlag(argv, "tx");
    if (!text) {
      throw new Error("Provide --text with your public GitHub repo URL and service result summary.");
    }
    const txs = txRaw
      ? (txRaw.split(",").map((s) => s.trim()).filter(Boolean) as Hex[])
      : [];
    if (txs.length === 0) {
      throw new Error("Provide --tx 0x<txHash> with your real Robinhood Chain USDG payment tx hash.");
    }
    const message = buildNomadSubmitMessage(text, txs, at);
    const signature = await account.signMessage({ message });
    const res = await fetch(`${NOMAD_API_BASE}/api/bounties/${NOMAD_BOUNTY_SLUG}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wallet: account.address, text, txs, at, signature }),
    });
    const body = await res.text();
    console.log(`HTTP ${res.status}:`, body);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  throw new Error(`Unknown command "${cmd}". Use "enter" or "submit".`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
