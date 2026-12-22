import { Client } from "pg";

/** What a tool's queries may use: run SQL inside the open transaction, nothing else. */
export type Tx = Pick<Client, "query">;

/** No query may run longer than this, so one slow query can't hold a pooled connection. */
const STATEMENT_TIMEOUT_MS = 5_000;

/**
 * One transaction for one company, in the database it is given (book lesson 19.9).
 * Only src/router.ts calls this: tools use its forTenant(), which picks the database.
 *
 * It opens one transaction, tells Postgres which company this call is for, runs
 * the tool's queries and commits. If anything fails, everything is rolled back.
 *
 * - The company comes from the verified token (the tenant context), never from
 *   tool input, and is passed as a parameter, never pasted into the SQL.
 * - The `true` in set_config means "for this transaction only". Hyperdrive hands
 *   the same database connection to the next request, perhaps for another
 *   company. A setting that outlived the transaction would go with it.
 * - Row-level security (0006_row_level_security.sql) compares every row's org_id
 *   with this setting. A query that forgets its company filter still sees only
 *   this company's rows, and a query with no company set sees none.
 *
 * A new Client per call is cheap: it connects to Hyperdrive, next to this
 * Worker, and Hyperdrive keeps the slow connections to Neon open between
 * requests. The Worker signs in as stockroom_app, which can't change the schema.
 */
export async function inCompanyTransaction<T>(connectionString: string, orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  let closing = false;
  // Without a listener, a connection that drops while idle is an unhandled error
  // that crashes the request. Log the code only: a message can hold a host name.
  // Once WE close it, the driver reports the closed socket as an error: ignore that.
  client.on("error", (error: Error & { code?: string }) => {
    if (!closing) console.error("Postgres connection error:", error.code ?? error.name);
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true)", [
        orgId,
        String(STATEMENT_TIMEOUT_MS),
      ]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    // Always close, even when the work failed, so connections never pile up.
    closing = true;
    await client.end().catch(() => {});
  }
}
