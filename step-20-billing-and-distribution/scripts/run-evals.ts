// Step 17: the tool-choice evals (evals/prompts.json), run against a real model.
//
//   npm run evals                 both parts below
//   npm run evals -- --choice     part 1 only
//   npm run evals -- --connector  part 2 only
//
// Part 1, choice only: reads the tool definitions from the server's tools/list, sends
// each of the 30 prompts to the Claude API with those definitions, and records which
// tool and arguments the model chose. Nothing runs: the model's tool_use is only read.
// Part 2, connector run: sends the read-only prompts with the server attached through
// the Claude API's MCP connector, which really calls the tools. Write prompts are kept
// out of it, and it returns no widgets, so widgets are checked in the manual pass.
//
// It needs, in .dev.vars (git-ignored, never committed):
//   ANTHROPIC_API_KEY  a Claude API key with credits (each run costs a little)
//   EVAL_MCP_URL       the server's /mcp address, for example the step-20 Worker's
//   EVAL_MCP_TOKEN     an access token for a TEST user of that server (copy it from the
//                      MCP Inspector after signing in there as the test user)
// Optional: EVAL_MODEL (default claude-sonnet-5-6), EVAL_MCP_BETA (the MCP connector's
// beta header, default mcp-client-2026-11-21).
//
// Step 18, the release gate: with --gate, the run fails (exit 2) when the pass rate falls
// below EVAL_MIN_PASS_RATE (default 1.0, step 17's final 30 of 30), so CI blocks the
// production deploy. In CI the three values above come from repository secrets.
//
// It writes evals/results/automated-<date>.md. The script never prints a key or token.
// Without credits, the manual pass in evals/manual-pass.md replaces its run (NOTES.md).

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

interface EvalPrompt {
  id: string;
  persona: "manager" | "staff";
  prompt: string;
  expectedTool: string;
  acceptAlso?: string[];
  expectedArgs: Record<string, unknown>;
  widget: string | null;
  readOnly: boolean;
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

const root = path.join(import.meta.dirname, "..");
const API = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

/** Reads KEY=value lines from .dev.vars, without printing anything. */
function readDevVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  let text = "";
  try {
    text = readFileSync(path.join(root, ".dev.vars"), "utf8");
  } catch {
    return vars;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) vars[match[1]!] = match[2]!;
  }
  return vars;
}

function need(vars: Record<string, string>, name: string): string {
  const value = process.env[name] ?? vars[name];
  if (!value) throw new Error(`${name} is not set. Add it to .dev.vars (see the top of scripts/run-evals.ts).`);
  return value;
}

/** The server's tools, exactly as a client sees them. */
async function listTools(url: string, token: string): Promise<McpTool[]> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  if (!response.ok) throw new Error(`tools/list answered HTTP ${response.status}. Is EVAL_MCP_TOKEN still valid?`);
  const body = await response.text();
  // The reply can come as plain JSON or as one server-sent event.
  const json = body.trim().startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] ?? "{}");
  return (JSON.parse(json) as { result: { tools: McpTool[] } }).result.tools;
}

const SYSTEM =
  "You are the AI assistant inside Stockroom, back-office software for a small distributor. Today is 2026-12-27. Use the Stockroom tools to answer. The user's role is given before each request.";

async function claude(apiKey: string, body: Record<string, unknown>, beta?: string): Promise<any> {
  const response = await fetch(API, {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": API_VERSION, "content-type": "application/json", ...(beta ? { "anthropic-beta": beta } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Claude API answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
}

/** True when every expected argument is there (and equal, unless the expected value is `true`). */
function argsMatch(expected: Record<string, unknown>, actual: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([key, want]) => {
    if (!(key in actual)) return false;
    if (want === true) return true;
    return String(actual[key]).toLowerCase() === String(want).toLowerCase();
  });
}

interface Row {
  id: string;
  expected: string;
  chosen: string;
  argsOk: boolean;
  pass: boolean;
  note: string;
}

async function choiceOnly(apiKey: string, model: string, tools: McpTool[], prompts: EvalPrompt[]): Promise<Row[]> {
  const definitions = tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
  const rows: Row[] = [];
  for (const p of prompts) {
    const reply = await claude(apiKey, {
      model,
      max_tokens: 1024,
      system: SYSTEM,
      tools: definitions,
      messages: [{ role: "user", content: `(I am a ${p.persona === "manager" ? "company admin" : "staff member"}.) ${p.prompt}` }],
    });
    const use = (reply.content as Array<{ type: string; name?: string; input?: Record<string, unknown> }>).find((b) => b.type === "tool_use");
    const chosen = use?.name ?? "(no tool)";
    const accepted = [p.expectedTool, ...(p.acceptAlso ?? [])];
    const toolOk = accepted.includes(chosen);
    // Arguments are only checked when the model picked the expected tool itself.
    const argsOk = chosen === p.expectedTool ? argsMatch(p.expectedArgs, use?.input ?? {}) : toolOk;
    rows.push({ id: p.id, expected: p.expectedTool, chosen, argsOk, pass: toolOk && argsOk, note: use ? JSON.stringify(use.input).slice(0, 120) : "" });
  }
  return rows;
}

async function connectorRun(apiKey: string, model: string, url: string, token: string, beta: string, prompts: EvalPrompt[], readOnlyTools: string[]): Promise<Row[]> {
  const rows: Row[] = [];
  // Only read-only tools are enabled, so even a wrong choice can't change anything.
  const configs = Object.fromEntries(readOnlyTools.map((name) => [name, { enabled: true }]));
  for (const p of prompts.filter((x) => x.readOnly)) {
    const reply = await claude(
      apiKey,
      {
        model,
        max_tokens: 2048,
        system: SYSTEM,
        messages: [{ role: "user", content: `(I am a ${p.persona === "manager" ? "company admin" : "staff member"}.) ${p.prompt}` }],
        mcp_servers: [{ type: "url", url, name: "stockroom", authorization_token: token }],
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs }],
      },
      beta,
    );
    const blocks = reply.content as Array<{ type: string; name?: string; is_error?: boolean }>;
    const use = blocks.find((b) => b.type === "mcp_tool_use");
    const result = blocks.find((b) => b.type === "mcp_tool_result");
    const chosen = use?.name ?? "(no tool)";
    const toolOk = [p.expectedTool, ...(p.acceptAlso ?? [])].includes(chosen);
    const ranOk = result ? result.is_error !== true : false;
    rows.push({ id: p.id, expected: p.expectedTool, chosen, argsOk: ranOk, pass: toolOk && ranOk, note: ranOk ? "tool ran" : "no result or error" });
  }
  return rows;
}

function table(title: string, rows: Row[]): string {
  const passed = rows.filter((r) => r.pass).length;
  const lines = [`## ${title}: ${passed}/${rows.length} passed`, "", "| ID | Expected | Chosen | Args/ran | Result | Note |", "| --- | --- | --- | --- | --- | --- |"];
  for (const r of rows) lines.push(`| ${r.id} | ${r.expected} | ${r.chosen} | ${r.argsOk ? "ok" : "no"} | ${r.pass ? "PASS" : "FAIL"} | ${r.note.replace(/\|/g, "/")} |`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const vars = readDevVars();
  const apiKey = need(vars, "ANTHROPIC_API_KEY");
  const url = need(vars, "EVAL_MCP_URL");
  const token = need(vars, "EVAL_MCP_TOKEN");
  const model = process.env.EVAL_MODEL ?? vars.EVAL_MODEL ?? "claude-sonnet-5-6";
  const beta = process.env.EVAL_MCP_BETA ?? vars.EVAL_MCP_BETA ?? "mcp-client-2026-11-21";
  const onlyChoice = process.argv.includes("--choice");
  const onlyConnector = process.argv.includes("--connector");

  const prompts = (JSON.parse(readFileSync(path.join(root, "evals", "prompts.json"), "utf8")) as { prompts: EvalPrompt[] }).prompts;
  const tools = await listTools(url, token);
  const readOnlyTools = tools.filter((t) => (t as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint === true).map((t) => t.name);

  const sections = [`# Automated eval run, ${new Date().toISOString().slice(0, 10)}`, "", `Model: ${model}. Server: ${new URL(url).host}. Tools listed: ${tools.length}.`, ""];
  const all: Row[] = [];
  if (!onlyConnector) {
    const rows = await choiceOnly(apiKey, model, tools, prompts);
    all.push(...rows);
    sections.push(table("Part 1, choice only (30 prompts, nothing runs)", rows), "");
  }
  if (!onlyChoice) {
    const rows = await connectorRun(apiKey, model, url, token, beta, prompts, readOnlyTools);
    all.push(...rows);
    sections.push(table("Part 2, MCP connector (read-only prompts, tools really run)", rows), "");
  }
  const rate = all.length ? all.filter((r) => r.pass).length / all.length : 0;
  const minimum = Number(process.env.EVAL_MIN_PASS_RATE ?? vars.EVAL_MIN_PASS_RATE ?? "1");
  sections.push(`Pass rate: ${(rate * 100).toFixed(1)}% (release gate minimum ${(minimum * 100).toFixed(1)}%).`, "");

  mkdirSync(path.join(root, "evals", "results"), { recursive: true });
  const out = path.join(root, "evals", "results", `automated-${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(out, sections.join("\n"));
  console.log(`Wrote ${path.relative(root, out)}`);
  console.log(`Pass rate ${(rate * 100).toFixed(1)}%, minimum ${(minimum * 100).toFixed(1)}%.`);
  if (process.argv.includes("--gate") && rate < minimum) {
    console.error("Release gate FAILED: the eval pass rate dropped. Do not deploy to production.");
    process.exit(2);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
