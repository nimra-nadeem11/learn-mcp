import { describe, expect, it } from "vitest";
import { forTenant } from "../src/router";
import { asRole } from "./admin";

// These run inside workerd and reach the test Postgres through the HYPERDRIVE
// binding, the pg driver and forTenant, exactly as the tools reach Neon.
const org = { orgId: "org_demo_stockroom", database: "HYPERDRIVE" } as const;

describe("forTenant", () => {
  it("runs the work as the connector role, with the company and a time limit set", async () => {
    const row = await forTenant(org, async (tx) =>
      (await tx.query("SELECT current_user AS role, current_setting('app.tenant_id') AS company, current_setting('statement_timeout') AS time_limit")).rows[0],
    );
    expect(row).toEqual({ role: "stockroom_app", company: "org_demo_stockroom", time_limit: "5s" });
  });

  it("treats the company as data, never as SQL", async () => {
    const strange = "x'; RESET ROLE; --";
    const row = await forTenant({ ...org, orgId: strange }, async (tx) => (await tx.query("SELECT current_setting('app.tenant_id') AS company, (SELECT count(*)::int FROM orders) AS orders")).rows[0]);
    expect(row).toEqual({ company: strange, orders: 0 });
  });

  it("closes the connection even when the work fails", async () => {
    await expect(forTenant(org, (tx) => tx.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
    const ok = await forTenant(org, (tx) => tx.query("SELECT 1"));
    expect(ok.rowCount).toBe(1);
  });
});

describe("migrations", () => {
  it("are recorded by the runner", async () => {
    const files = await asRole("postgres", async (c) => (await c.query<{ filename: string }>("SELECT filename FROM schema_migrations ORDER BY filename")).rows.map((r) => r.filename));
    expect(files.slice(-2)).toEqual(["0010_policy_vector_index.sql", "0011_company_playbook.sql"]);
  });
});
