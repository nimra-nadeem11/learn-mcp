// Level 4 of docs/agentic-app-verification.md: calls the deployed server's tools over
// MCP as my two test users and compares each structured result with the oracle answers
// I worked out myself (verification/oracle.json, from verification/oracle.md).
//
//   npm run verify:oracle
//
// It needs, in .dev.vars (git-ignored, never committed):
//   VERIFY_TOKEN_A   an access token for distributor@example.com (company A)
//   VERIFY_TOKEN_B   an access token for retailer@example.com (company B)
//   (copy each from the MCP Inspector after signing in there as that test user)
// Optional: VERIFY_MCP_URL (default: the step-20 Worker's /mcp).
//
// It writes verification/oracle-results.md and exits 1 on any mismatch. It never prints
// a token. It only reads: every oracle tool is read-only, so it changes no data.
// It cannot catch: a wrong oracle answer (it trusts oracle.json), or what a widget shows
// on screen (that is level 3, verification/browser/).

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const STEP = path.join(import.meta.dirname, "..");
const PROTOCOL = "2026-07-28";

// planted: a case written to be wrong on purpose; it passes only if the comparison catches it.
type Case = { id: string; as: "A" | "B"; tool: string; args: Record<string, unknown>; expect: Record<string, any>; planted?: boolean };
type Check = { id: string; as: string; tool: string; ok: boolean; planted: boolean; notes: string[] };

async function devVars(): Promise<Record<string, string>> {
  const vars: Record<string, string> = {};
  const text = await readFile(path.join(STEP, ".dev.vars"), "utf8").catch(() => "");
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/.exec(line);
    if (m) vars[m[1]!] = m[2]!;
  }
  return vars;
}

let nextId = 1;
/** One tools/call over Streamable HTTP; returns the tool's structuredContent. */
async function callTool(url: string, token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  if (response.status === 401) throw new Error("HTTP 401: the token is missing, wrong or expired. Copy a new one from the MCP Inspector.");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.text();
  const json = body.trim().startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] ?? "{}");
  const reply = JSON.parse(json);
  if (reply.error) throw new Error(`JSON-RPC error: ${reply.error.message}`);
  if (reply.result?.isError) throw new Error(`tool error: ${reply.result.content?.[0]?.text ?? "no text"}`);
  return reply.result?.structuredContent;
}

// The match rule in oracle.md: money equal to the paisa, counts exactly equal,
// top N the same names in the same order, empty means no rows.
const money = (a: unknown, b: number) => Math.round(Number(a) * 100) === Math.round(b * 100);

function compare(c: Case, got: any): string[] {
  const e = c.expect, bad: string[] = [];
  const want = (cond: boolean, what: string) => { if (!cond) bad.push(what); };
  if ("totalOrders" in e) want(got.totalOrders === e.totalOrders, `totalOrders ${got.totalOrders}, oracle ${e.totalOrders}`);
  if ("totalRevenuePkr" in e) want(money(got.totalRevenuePkr, e.totalRevenuePkr), `totalRevenuePkr ${got.totalRevenuePkr}, oracle ${e.totalRevenuePkr}`);
  if (e.months) {
    for (const [month, orders, revenue] of e.months as [string, number, number][]) {
      const row = (got.rows ?? []).find((r: any) => String(r.month).startsWith(month));
      if (!row) { bad.push(`${month} missing`); continue; }
      want(Number(row.orders) === orders, `${month} orders ${row.orders}, oracle ${orders}`);
      want(money(row.revenue_pkr, revenue), `${month} revenue ${row.revenue_pkr}, oracle ${revenue}`);
    }
  }
  if (e.top) {
    (e.top as [string, number][]).forEach(([name, revenue], i) => {
      const row = got.rows?.[i];
      const gotName = row?.customer ?? row?.product;
      want(gotName === name, `#${i + 1} ${gotName}, oracle ${name}`);
      want(row && money(row.revenue_pkr, revenue), `#${i + 1} revenue ${row?.revenue_pkr}, oracle ${revenue}`);
    });
  }
  if ("matchingOrders" in e) want(got.matchingOrders === e.matchingOrders, `matchingOrders ${got.matchingOrders}, oracle ${e.matchingOrders}`);
  if ("matchingTotalPkr" in e) want(money(got.matchingTotalPkr, e.matchingTotalPkr), `matchingTotalPkr ${got.matchingTotalPkr}, oracle ${e.matchingTotalPkr}`);
  if (e.orders) {
    want((got.orders ?? []).length === e.orders.length, `${(got.orders ?? []).length} orders listed, oracle ${e.orders.length}`);
    (e.orders as [string, string, number][]).forEach(([no, customer, total], i) => {
      const o = got.orders?.[i];
      want(o?.orderNo === no && o?.customer === customer && money(o?.totalPkr, total), `order ${i + 1}: ${o?.orderNo} ${o?.customer} ${o?.totalPkr}, oracle ${no} ${customer} ${total}`);
    });
  }
  if (e.citesLine) {
    const [doc, line] = e.citesLine as [string, number];
    const hit = (got.passages ?? []).find((p: any) => p.document === doc && p.line === line);
    want(!got.abstained && !!hit, `no passage (${doc}, ${line}); got ${(got.passages ?? []).map((p: any) => `(${p.document}, ${p.line})`).join(" ") || "none"}`);
    if (hit && e.textIncludes) want(hit.text.includes(e.textIncludes), `(${doc}, ${line}) text does not say "${e.textIncludes}"`);
    for (const leak of e.mustNotInclude ?? []) {
      want(!(got.passages ?? []).some((p: any) => p.text.includes(leak)), `CROSS-TENANT: a passage says "${leak}", which is the other company's rule`);
    }
  }
  return bad;
}

async function main() {
  const vars = await devVars();
  const url = process.env.VERIFY_MCP_URL ?? vars.VERIFY_MCP_URL ?? "https://learn-mcp-step-20.nimra-mcp.workers.dev/mcp";
  const tokens = { A: process.env.VERIFY_TOKEN_A ?? vars.VERIFY_TOKEN_A, B: process.env.VERIFY_TOKEN_B ?? vars.VERIFY_TOKEN_B };

  const { cases } = JSON.parse(await readFile(path.join(STEP, "verification", "oracle.json"), "utf8")) as { cases: Case[] };
  const only = process.argv[2];
  const chosen = cases.filter((c) => !only || c.id === only);
  for (const who of new Set(chosen.map((c) => c.as))) {
    if (!tokens[who]) throw new Error(`VERIFY_TOKEN_${who} is not set. Add it to .dev.vars (see the top of this script).`);
  }
  const checks: Check[] = [];
  for (const c of chosen) {
    let notes: string[];
    try { notes = compare(c, await callTool(url, tokens[c.as]!, c.tool, c.args)); }
    catch (err) { notes = [(err as Error).message]; }
    const ok = c.planted ? notes.length > 0 : notes.length === 0;
    checks.push({ id: c.id, as: c.as, tool: c.tool, ok, planted: !!c.planted, notes });
    const label = c.planted ? (ok ? "caught" : "MISSED") : ok ? "pass" : "FAIL";
    console.log(`${label} ${c.id} (${c.as}, ${c.tool})${c.planted ? " [planted wrong on purpose]" : ""}${notes.length ? ": " + notes.join("; ") : ""}`);
  }

  const passed = checks.filter((c) => c.ok).length;
  const when = new Date().toISOString().slice(0, 16).replace("T", " ");
  const md = [
    `# Oracle comparison, ${when} UTC`, "",
    `Server: ${url}. Match rule: money equal to the paisa, counts equal, top N same names in the same order (verification/oracle.md).`, "",
    `**${passed} of ${checks.length} as expected** (real cases match the oracle; planted cases are caught).`, "",
    "| Case | As | Tool | Result | Mismatch |", "| --- | --- | --- | --- | --- |",
    ...checks.map((c) => `| ${c.id} | ${c.as} | ${c.tool} | ${c.planted ? (c.ok ? "caught (planted wrong on purpose)" : "MISSED (planted)") : c.ok ? "pass" : "FAIL"} | ${c.notes.join("; ").replaceAll("|", "/")} |`), "",
  ].join("\n");
  if (!only) await writeFile(path.join(STEP, "verification", "oracle-results.md"), md);
  console.log(`\n${passed} of ${checks.length} as expected.${only ? "" : " Written to verification/oracle-results.md."}`);
  process.exitCode = passed === checks.length ? 0 : 1;
}

main().catch((err) => { console.error((err as Error).message); process.exitCode = 1; });
