import { beforeAll, describe, expect, it } from "vitest";
import { findSecurityGaps } from "../scripts/check-database.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { asRole, setCompany } from "./admin";
import { checkQueryAlone, checkRoute, checkTables, seedBrightline, type Route } from "./data-matrix";

// A check that has never failed proves nothing. So each test here plants a bug on
// purpose, inside a transaction that is rolled back, and shows which check
// catches it and which one can't. The real code never holds these bugs.

const A = "org_planted_company_a";
const B = "org_planted_company_b";

beforeAll(async () => {
  await asRole("stockroom_owner", (client) => seedCompany(client, A));
  await asRole("stockroom_owner", (client) => seedBrightline(client, B));
});

describe("planted bug 1: a policy whose WITH CHECK is true", () => {
  it("is caught by the data matrix: a row for another company gets in", async () => {
    await asRole(
      "postgres",
      async (client) => {
        await client.query("ALTER POLICY tenant_isolation ON customers WITH CHECK (true)");
        await client.query("SET LOCAL ROLE stockroom_app");
        // Moving an existing row away (UPDATE ... SET org_id) is still refused: an UPDATE
        // that reads the table must also leave a row its company can see (USING).
        expect(await checkTables(client, A, B)).toEqual(["customers: the policy didn't refuse a row for another company"]);
        await client.query("SET LOCAL ROLE postgres");
        expect(await findSecurityGaps(client)).toEqual(["customers: the policy tenant_isolation has a wrong WITH CHECK."]);
      },
      { keep: false },
    );
  });

  it("would not leak with NO WITH CHECK: Postgres then uses USING for new rows too", async () => {
    await asRole(
      "postgres",
      async (client) => {
        await client.query("DROP POLICY tenant_isolation ON customers");
        await client.query("CREATE POLICY tenant_isolation ON customers USING (org_id = current_setting('app.tenant_id', true))");
        await client.query("SET LOCAL ROLE stockroom_app");
        expect(await checkTables(client, A, B)).toEqual([]);
      },
      { keep: false },
    );
  });
});

describe("planted bug 2: a query outside forTenant", () => {
  const listed: Route = {
    name: "planted query",
    run: async (tx, orgId) => ({ orders: (await tx.query("SELECT order_no FROM orders WHERE org_id = $1 LIMIT 5", [orgId])).rows }),
  };

  it("is caught by the data matrix: with no company set, the query fails closed and finds nothing", async () => {
    // A connection used directly, so nobody called set_config.
    const problems = await asRole("stockroom_app", (client) => checkRoute(listed, client, A), { keep: false });
    expect(problems).toEqual(["planted query: the company's own data is missing"]);
  });

  it("passes once the company is set, as forTenant does", async () => {
    const problems = await asRole("stockroom_app", async (client) => (await setCompany(client, A), checkRoute(listed, client, A)), { keep: false });
    expect(problems).toEqual([]);
  });
});

describe("planted bug 3: a tool query with no org_id in its WHERE clause", () => {
  const forgetful: Route = {
    name: "planted query",
    run: async (tx) => ({ orders: (await tx.query("SELECT o.order_no, c.name FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id ORDER BY o.order_date, o.order_no, c.name")).rows }),
  };

  it("is NOT caught by the data matrix: row-level security still hides the other company's rows", async () => {
    const problems = await asRole("stockroom_app", async (client) => (await setCompany(client, A), checkRoute(forgetful, client, A)), { keep: false });
    expect(problems).toEqual([]);
  });

  it("is caught by the check of the query itself, run as a role that skips row-level security", async () => {
    const problems = await asRole("postgres", (client) => checkQueryAlone(forgetful, client, A), { keep: false });
    expect(problems).toEqual(["planted query: the query has no company filter of its own"]);
  });
});

describe("other bugs the database check catches", () => {
  it.each([
    ["a table that isn't forced", "ALTER TABLE orders NO FORCE ROW LEVEL SECURITY", /orders doesn't force/],
    ["a new company table with no policy", "CREATE TABLE returns (org_id text, reason text)", /returns has no row-level security/],
    ["a view with its owner's rights", "CREATE VIEW totals AS SELECT * FROM orders; GRANT SELECT ON totals TO stockroom_app", /view totals/],
    ["a materialized view", "CREATE MATERIALIZED VIEW totals AS SELECT * FROM orders; GRANT SELECT ON totals TO stockroom_app", /can read totals/],
    ["a SECURITY DEFINER function", "CREATE FUNCTION peek() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM orders'", /peek\(\), a SECURITY DEFINER/],
    ["the right to TRUNCATE", "GRANT TRUNCATE ON orders TO stockroom_app", /may TRUNCATE orders/],
    ["a connector that can skip the policies", "ALTER ROLE stockroom_app BYPASSRLS", /has rolbypassrls/],
  ])("%s", async (_name, sql, expected) => {
    const gaps = await asRole("postgres", async (client) => (await client.query(sql), findSecurityGaps(client)), { keep: false });
    expect(gaps.join("\n")).toMatch(expected);
  });

  it("allows a security_invoker view, which keeps the caller's policies", async () => {
    const sql = "CREATE VIEW totals WITH (security_invoker = true) AS SELECT * FROM orders; GRANT SELECT ON totals TO stockroom_app";
    expect(await asRole("postgres", async (client) => (await client.query(sql), findSecurityGaps(client)), { keep: false })).toEqual([]);
  });
});
