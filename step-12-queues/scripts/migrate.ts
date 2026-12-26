// Applies the numbered SQL files in db/migrations/ to EVERY tenant database, in
// order, each file once per database. Run it with Node (which runs TypeScript directly):
//
//   npm run db:migrate           -> the dev databases, in .env.step-12-dev
//   npm run db:migrate:step-12   -> the deployed databases, in .env.step-12
//
// One command for all of them, so no company's database is ever left behind. Both
// files are git-ignored: they hold connection strings, which are secrets.
// The tests call applyMigrations() too, on their own throwaway databases.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { tenantDatabases } from "./databases.ts";

/** The smallest part of pg.Client this runner needs (the tests pass the same). */
type SqlClient = Pick<pg.Client, "query">;

export const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

// File names like 0001_flat_sales.sql: a 4-digit number keeps them in order.
const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;

/** Applies every migration not yet recorded in schema_migrations. Returns the files it applied. */
export async function applyMigrations(client: SqlClient, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  // The runner's own record of what ran: one row per file, with a checksum so
  // an edited, already-applied file is caught instead of silently skipped.
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename   text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => MIGRATION_FILE.test(f)).sort();
  const done = new Map<string, string>();
  for (const row of (await client.query<{ filename: string; checksum: string }>("SELECT filename, checksum FROM public.schema_migrations")).rows) {
    done.set(row.filename, row.checksum);
  }

  const applied: string[] = [];
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    // Git on Windows may rewrite line endings. That changes no SQL, so it must not count as an edit.
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    const previous = done.get(file);
    if (previous !== undefined) {
      if (previous !== checksum) {
        throw new Error(`${file} was already applied, and it has changed since. Never edit an applied migration: put the change in a new, higher-numbered file.`);
      }
      continue;
    }
    // One transaction per file: if any statement fails, the whole file is
    // rolled back and nothing is recorded, so the database is never half-changed.
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)", [file, checksum]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error(`${file} failed and was rolled back: ${(error as Error).message}`);
    }
    applied.push(file);
  }
  return applied;
}

/**
 * The database bindings that companies are routed to, from the shared database. The
 * owner of a Neon branch can read every row, so this sees every company.
 */
async function bindingsInUse(shared: SqlClient): Promise<string[]> {
  return (await shared.query<{ database_binding: string }>("SELECT DISTINCT database_binding FROM public.tenants")).rows.map((r) => r.database_binding);
}

// Run from the command line (not when the tests import this file).
if (import.meta.main) {
  const databases = tenantDatabases();
  const needed = new Set<string>();
  for (const database of databases) {
    // Say WHERE it is about to write, without the password, so a wrong branch is noticed.
    console.log(`${database.name}: migrating ${database.host}`);
    const client = new pg.Client({ connectionString: database.url });
    client.on("error", (error) => console.error("Postgres connection error:", error.message));
    await client.connect();
    try {
      const applied = await applyMigrations(client);
      console.log(applied.length === 0 ? "  Nothing to apply: up to date." : applied.map((f) => `  applied ${f}`).join("\n"));
      if (database.name === "shared") for (const binding of await bindingsInUse(client)) needed.add(binding);
    } finally {
      await client.end();
    }
  }
  const missed = [...needed].filter((binding) => binding !== "HYPERDRIVE" && !databases.some((d) => d.binding === binding));
  if (missed.length > 0) {
    console.error(`NOT migrated: a company uses ${missed.join(", ")}, but the env file has no connection string for it.`);
    process.exitCode = 1;
  }
}
