import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db";

// These run inside workerd and reach the test Postgres through the same pg
// driver and withDb helper the tools use against Neon.
describe("withDb", () => {
  it("connects, runs a query and closes", async () => {
    const result = await withDb(env.DATABASE_URL, (client) => client.query<{ answer: number }>("SELECT 1 + 1 AS answer"));
    expect(result.rows[0]?.answer).toBe(2);
  });

  it("sees that the migration runner recorded its work", async () => {
    const result = await withDb(env.DATABASE_URL, (client) =>
      client.query<{ exists: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists"),
    );
    expect(result.rows[0]?.exists).toBe(true);
  });

  it("closes the connection even when the work fails", async () => {
    await expect(withDb(env.DATABASE_URL, (client) => client.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
    // A fresh connection still works afterwards.
    const ok = await withDb(env.DATABASE_URL, (client) => client.query("SELECT 1"));
    expect(ok.rowCount).toBe(1);
  });
});
