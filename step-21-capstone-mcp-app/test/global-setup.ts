import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { applyMigrations } from "../scripts/migrate.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { TEST_DATABASE_PORT, TEST_DATABASE_URL, TEST_SEEDED_ORG_ID } from "./test-database.ts";

// Runs ONCE in Node before any test file, and its returned function after the
// last one. The test run owns a REAL Postgres, never a mock (a mock can't catch
// a wrong SQL statement or a wrong policy). PGlite is Postgres compiled to
// WebAssembly: it runs here in memory, and pglite-socket lets the Worker's pg
// driver connect to it over TCP. It starts empty, gets the same migrations as
// Neon, and is gone when the run ends, so tests need no Neon password.
//
// Two things differ from Neon, and the tests allow for both:
// - PGlite has ONE session, shared by every connection, and whoever connects is
//   its superuser, who skips row-level security. So the session is switched to
//   the connector role below. Every connection the Worker opens then has exactly
//   stockroom_app's rights, and test/admin.ts steps up for one transaction.
//   (One shared session is also the strictest pool there is: a company left set
//   by one request WOULD be seen by the next.)
// - On Neon the owner is neondb_owner. Here stockroom_owner plays that part: it
//   owns the tables, and can't skip the policies, so FORCE is really tested.
async function startDatabase(port: number, url: string, seed?: string): Promise<() => Promise<void>> {
  const db = await PGlite.create();
  // Test files run side by side, and one test opens 20 connections at once. Over the
  // limit the server refuses a connection, which looks like a database that is down.
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port, maxConnections: 200 });
  await server.start();

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await applyMigrations(client);

  await client.query(`
    CREATE ROLE stockroom_owner NOLOGIN NOBYPASSRLS;
    GRANT USAGE ON SCHEMA public TO stockroom_owner;
    DO $$
    DECLARE t regclass;
    BEGIN
      FOR t IN SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind = 'r' LOOP
        EXECUTE format('ALTER TABLE %s OWNER TO stockroom_owner', t);
      END LOOP;
    END $$;`);

  // A company with the distributor sample data, seeded by the owner through RLS.
  if (seed) {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE stockroom_owner");
    await seedCompany(client, seed, "distributor");
    await client.query("COMMIT");
  }

  await client.query("SET ROLE stockroom_app");
  await client.end();

  return async () => {
    await server.stop();
    await db.close();
  };
}

// One shared database, as on Neon: every company in the same tables, kept apart by
// forced row-level security.
export default async function setup(): Promise<() => Promise<void>> {
  return startDatabase(TEST_DATABASE_PORT, TEST_DATABASE_URL, TEST_SEEDED_ORG_ID);
}
