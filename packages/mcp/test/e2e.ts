/**
 * End-to-end: a real MCP client spawns the server over stdio (as Claude Code
 * does) and exercises every tool against testnet. `pnpm --filter @bestex/mcp e2e`
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, join } from "node:path";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "../../..");
const client = new Client({ name: "bestex-e2e", version: "0.1.0" });
await client.connect(new StdioClientTransport({ command: "node", args: ["--import", "tsx", "packages/mcp/src/server.ts"], cwd: ROOT, stderr: "ignore" }));

const say = (title: string, r: any) => console.log(`\n── ${title}\n${r.content?.[0]?.text ?? JSON.stringify(r)}`);
const ok = (cond: boolean, msg: string) => {
  if (!cond) throw new Error(`E2E FAILED: ${msg}`);
};

const tools = (await client.listTools()).tools.map((t) => t.name).sort();
console.log("tools:", tools.join(", "));
ok(JSON.stringify(tools) === JSON.stringify(["bestex_convert", "bestex_explain", "bestex_quote", "bestex_statement"]), "tool list");

const q: any = await client.callTool({ name: "bestex_quote", arguments: { sell: "tUSDC", buy: "tBTC", amount: "50" } });
say("bestex_quote 50 tUSDC → tBTC", q);
ok(q.structuredContent?.fair?.freshSources >= 2, "quote has ≥2 fresh sources");

const fill: any = await client.callTool({ name: "bestex_convert", arguments: { sell: "tUSDC", buy: "tBTC", amount: "50" } });
say("bestex_convert 50 tUSDC → tBTC (recommended min_out)", fill);
ok(typeof fill.structuredContent?.hash === "string", "honest convert filled");

const zero: any = await client.callTool({ name: "bestex_convert", arguments: { sell: "tUSDC", buy: "tBTC", amount: "50", min_out: "0" } });
say("bestex_convert with min_out 0 (poisoned)", zero);
ok(zero.structuredContent?.reason?.name === "E_BELOW_FLOOR", "zero floor refused with E_BELOW_FLOOR");

const fake: any = await client.callTool({ name: "bestex_convert", arguments: { sell: "tUSDC", buy: process.env.FAKE_BTC ?? "CBYYVIYSLFTRYHUNYNKCRHBRJONQELHQXEVYD7HZZXDGTJW6EHIWDBHO", amount: "50", min_out: "1" } });
say("bestex_convert to a lookalike 'tBTC' contract", fake);
ok(fake.structuredContent?.reason?.name === "E_PAIR", "lookalike refused with E_PAIR");

const ex: any = await client.callTool({ name: "bestex_explain", arguments: { tx_hash: fill.structuredContent.hash } });
say("bestex_explain <fill>", ex);
ok(ex.structuredContent?.status === "filled", "explain decodes the receipt");

const st: any = await client.callTool({ name: "bestex_statement", arguments: {} });
say("bestex_statement", st);
ok(st.structuredContent?.fills >= 1, "statement has on-chain fills");

await client.close();
console.log("\nMCP E2E PASS");
