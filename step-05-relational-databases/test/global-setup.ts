import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { applyMigrations } from "../scripts/migrate.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { TEST_DATABASE_PORT, TEST_DATABASE_URL, TEST_SEEDED_ORG_ID } from "./test-database.ts";

// Runs ONCE in Node before any test file, and its returned function after the
// last one. The test run owns a REAL Postgres, never a mock (a mock can't catch
// a wrong SQL statement). PGlite is Postgres compiled to WebAssembly: it runs
// here in memory, and pglite-socket lets the Worker's pg driver connect to it
// over TCP exactly as it connects to Neon. It starts empty, gets the same
// migrations as Neon, and is gone when the run ends, so tests need no Neon password.
export default async function setup(): Promise<() => Promise<void>> {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: TEST_DATABASE_PORT, maxConnections: 10 });
  await server.start();

  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  await applyMigrations(client);
  // A second company with its own copy of the demo data, for the seed and
  // cross-tenant tests.
  await seedCompany(client, TEST_SEEDED_ORG_ID);
  await client.end();

  return async () => {
    await server.stop();
    await db.close();
  };
}
