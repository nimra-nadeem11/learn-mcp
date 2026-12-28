import { describe, expect, it } from "vitest";
import { connect, mcpRaw, rpc, signUp } from "./helpers";

// Step 17: the tool set is a contract with every AI app that uses it. A model picks a
// tool by its name, description and annotations, so renaming a tool, rewording its
// description or dropping a hint can silently break a customer's workflow without a
// single other test failing (Stockroom's ask). These tests pin that contract.
//
// The snapshot in __snapshots__/contract.test.ts.snap is the reviewed tool set. When a
// change to a name, description or annotation is on purpose, run `npx vitest -u
// test/contract.test.ts`, read the snapshot diff in GitHub Desktop, and rerun the
// evals (evals/README.md) before committing it.

const READ_ONLY_TOKEN_SCOPES = "openid profile email offline_access stockroom:read";

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

async function listTools(token: string): Promise<ListedTool[]> {
  const reply = await rpc(token, "tools/list", {});
  return reply.result.tools as ListedTool[];
}

describe("tool contract", () => {
  it("matches the reviewed tool set: names, descriptions, annotations and widgets", async () => {
    const token = await connect(await signUp("Contract Reader"));
    const tools = await listTools(token);
    const shape = tools
      .map((t) => ({ name: t.name, description: t.description, annotations: t.annotations ?? {}, widget: t._meta?.ui?.resourceUri ?? null, inputs: Object.keys(t.inputSchema.properties ?? {}).sort() }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(shape).toMatchSnapshot();
  });

  it("gives every tool a description long enough to choose by, and a readOnlyHint", async () => {
    const token = await connect(await signUp("Contract Describer"));
    for (const tool of await listTools(token)) {
      expect(tool.description?.length ?? 0, `${tool.name} needs a real description`).toBeGreaterThanOrEqual(40);
      expect(typeof tool.annotations?.readOnlyHint, `${tool.name} must say whether it is read-only`).toBe("boolean");
    }
  });

  it("never takes a company or user ID as input (the company comes from the token)", async () => {
    const token = await connect(await signUp("Contract Tenant"));
    for (const tool of await listTools(token)) {
      for (const field of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(field, `${tool.name} has a tenant field`).not.toMatch(/^(org|organization|company|tenant|user)_?id$/i);
      }
    }
  });

  it("refuses every tool that changes something to a read-only token, and lets every read-only tool through", async () => {
    const user = await signUp("Contract Scopes");
    const full = await connect(user);
    const readOnly = await connect(user, undefined, READ_ONLY_TOKEN_SCOPES);
    const tools = await listTools(full);
    expect(tools.length).toBeGreaterThan(20);
    for (const tool of tools) {
      const response = await mcpRaw(readOnly, "tools/call", { name: tool.name, arguments: {} }, tool.name);
      if (tool.annotations?.readOnlyHint === true) {
        expect(response.status, `${tool.name} is read-only, so stockroom:read must be enough`).toBe(200);
      } else {
        expect(response.status, `${tool.name} changes something, so it must need stockroom:write`).toBe(403);
        expect(response.headers.get("www-authenticate") ?? "").toContain("stockroom:write");
      }
    }
  });
});
