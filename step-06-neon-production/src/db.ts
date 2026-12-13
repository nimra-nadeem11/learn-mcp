import { Client } from "pg";

/**
 * Opens ONE connection to Neon for one piece of work, then closes it.
 *
 * Why a new connection every time: a Worker may not keep a connection (or any
 * other state) in memory between requests (book lesson 17.4), and a copy of
 * the Worker can be stopped at any moment. Step 6 puts Hyperdrive in front of
 * Neon, which keeps warm connections for us, so this stays cheap.
 *
 * The connection string is a secret: DATABASE_URL, from .dev.vars locally and
 * from `wrangler secret put DATABASE_URL` when deployed. It never appears in
 * code, logs or tool results.
 */
export async function withDb<T>(databaseUrl: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  // Without a listener, a connection that drops while idle (Neon scales to zero,
  // networks hiccup) is an unhandled error that crashes the request. With one,
  // it is logged, and the query that was running fails with a normal error.
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    // Always close, even when the work failed, so connections never pile up.
    await client.end().catch(() => {});
  }
}
