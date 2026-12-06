import "dotenv/config";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { callPaidStoaService } from "./client.js";
import {
  DEFAULT_EXAMPLE_BRIEF_URL,
  ROBINHOOD_DEFAULT_RPC_URL,
  STOA_TOKEN_ADDRESS,
} from "./config.js";
import { listStoaServices, parseAndValidateX402Challenge, type X402Challenge } from "./x402.js";

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

const TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "list_stoa_services",
      description:
        "List paid AI agent services on Stoa (Robinhood Chain), including their endpoints and price in USDG.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "inspect_stoa_402",
      description:
        "Probe a Stoa service URL without paying and return its HTTP 402 x402 payment requirements.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Full Stoa service URL to probe." },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "pay_and_call_stoa_service",
      description:
        "Pay for a Stoa service gaslessly in USDG using EIP-3009 TransferWithAuthorization and return the service result (or dry-run proof if SEND is not enabled).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Full Stoa service URL to pay for and call." },
        },
        required: ["url"],
      },
    },
  },
];

function serialize(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}

function getAccount(raw: string | undefined): ReturnType<typeof privateKeyToAccount> | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const prefixed = (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as Hex;
  return privateKeyToAccount(prefixed);
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: {
    payerAccount: ReturnType<typeof privateKeyToAccount>;
    relayerAccount?: ReturnType<typeof privateKeyToAccount>;
    maxUsdg: string;
    send: boolean;
    rpcUrl: string;
  },
): Promise<string> {
  if (name === "list_stoa_services") {
    const services = await listStoaServices();
    return serialize(services);
  }

  if (name === "inspect_stoa_402") {
    const url = String(args.url ?? "");
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (res.status !== 402) {
      return serialize({ status: res.status, body: await res.text() });
    }
    const challenge = (await res.json()) as X402Challenge;
    const terms = parseAndValidateX402Challenge(challenge, ctx.maxUsdg);
    return serialize({
      status: 402,
      priceUsdg: terms.formattedUsdg,
      payTo: terms.payTo,
      asset: terms.asset,
      chainId: terms.domain.chainId,
      nonce: terms.nonce,
      withinSpendCap: true,
    });
  }

  if (name === "pay_and_call_stoa_service") {
    const url = String(args.url ?? "");
    const result = await callPaidStoaService({
      url,
      payerAccount: ctx.payerAccount,
      relayerAccount: ctx.relayerAccount,
      maxUsdg: ctx.maxUsdg,
      send: ctx.send,
      rpcUrl: ctx.rpcUrl,
      onStep: (step, detail) => console.log(`  [tool:${step}] ${detail ?? ""}`),
    });
    return serialize(result);
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function runDemoLoop(ctx: Parameters<typeof executeTool>[2], prompt: string) {
  console.log(`\n[Demo Agent Mode] Prompt: "${prompt}"`);
  console.log("(Set LLM_API_KEY in .env to drive tool selection with an LLM.)\n");

  console.log("-> Tool call: list_stoa_services()");
  const services = await listStoaServices();
  const target = services[0];
  if (!target) {
    throw new Error("No active Stoa services found.");
  }
  console.log(`   Found "${target.name}" (${target.price} USDG / call) at ${target.endpoint}`);

  const url = `${DEFAULT_EXAMPLE_BRIEF_URL}?token=${STOA_TOKEN_ADDRESS}`;
  console.log(`-> Tool call: pay_and_call_stoa_service({ url: "${url}" })`);
  const resultJson = await executeTool("pay_and_call_stoa_service", { url }, ctx);
  console.log("\nAgent output:\n", resultJson);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const send = rawArgs.includes("--send") || process.env.SEND === "1";
  const demo = rawArgs.includes("--demo");
  const prompt =
    rawArgs.filter((a) => !a.startsWith("--")).join(" ").trim() ||
    `Find a Stoa trade brief service and get a trade brief for $STOA (${STOA_TOKEN_ADDRESS}) on Robinhood Chain.`;

  const payerAccount = getAccount(process.env.PAYER_PRIVATE_KEY) ?? privateKeyToAccount(generatePrivateKey());
  const relayerAccount = getAccount(process.env.RELAYER_PRIVATE_KEY);
  const maxUsdg = process.env.MAX_USDG_PER_CALL ?? "0.05";
  const rpcUrl = process.env.ROBINHOOD_RPC_URL?.trim() || ROBINHOOD_DEFAULT_RPC_URL;

  const ctx = { payerAccount, relayerAccount, maxUsdg, send, rpcUrl };

  const apiKey = process.env.LLM_API_KEY?.trim();
  if (demo || !apiKey) {
    await runDemoLoop(ctx, prompt);
    return;
  }

  const baseUrl = (process.env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = process.env.LLM_MODEL?.trim() || "gpt-4o-mini";

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are an autonomous on-chain AI agent on Robinhood Chain. You discover paid Stoa services, inspect their HTTP 402 terms, and pay gaslessly in USDG using EIP-3009 TransferWithAuthorization. Always report the price, payer wallet, tx hash (if live), and summarize the service output clearly.",
    },
    { role: "user", content: prompt },
  ];

  console.log(`\n=== Stoa Gasless AI Agent (${model} · ${send ? "LIVE" : "DRY-RUN"}) ===`);
  console.log(`Payer wallet: ${payerAccount.address}\n`);

  for (let turn = 0; turn < 6; turn++) {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, messages, tools: TOOLS, tool_choice: "auto" }),
    });

    if (!res.ok) {
      throw new Error(`LLM request failed (${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as {
      choices: Array<{ message: ChatMessage }>;
    };
    const msg = data.choices[0]?.message;
    if (!msg) throw new Error("Empty LLM response.");
    messages.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      console.log(msg.content ?? "");
      return;
    }

    for (const tc of msg.tool_calls) {
      console.log(`-> Tool call: ${tc.function.name}(${tc.function.arguments})`);
      const parsedArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
      let toolResult: string;
      try {
        toolResult = await executeTool(tc.function.name, parsedArgs, ctx);
      } catch (err) {
        toolResult = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: toolResult,
      });
    }
  }
}

main().catch((err) => {
  console.error(`\nError: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
