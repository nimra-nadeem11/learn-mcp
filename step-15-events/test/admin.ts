import { Client } from "pg";
import { TEST_DATABASE_URL, TEST_DEDICATED_URL } from "./test-database.ts";

// Ways into the test database that the Worker does NOT have (see global-setup.ts).

export type Role = "postgres" | "stockroom_owner" | "stockroom_app";

/**
 * Runs `work` in one transaction as a chosen role:
 *   postgres         the superuser, who skips row-level security;
 *   stockroom_owner  owns the tables, and is held by FORCE;
 *   stockroom_app    the connector the Worker signs in as.
 * With `keep: false` everything is rolled back, so a test can break the database
 * on purpose without any other test noticing. `database` picks the shared Postgres or
 * the enterprise company's own one.
 */
export async function asRole<T>(role: Role, work: (client: Client) => Promise<T>, { keep = true, database = "shared" as "shared" | "dedicated" } = {}): Promise<T> {
  const client = new Client({ connectionString: database === "shared" ? TEST_DATABASE_URL : TEST_DEDICATED_URL });
  client.on("error", () => {}); // the driver reports our own closing of the socket as an error
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = await work(client);
    await client.query(keep ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

/** Sets the company for the rest of the transaction, as forTenant() does. */
export async function setCompany(client: Pick<Client, "query">, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}
