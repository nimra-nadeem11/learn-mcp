// Gives the connector role (stockroom_app) a new random password and writes it to
// ONE git-ignored file. It prints the file's name, never the password.
//
//   npm run db:connector-password
//       every dev database: writes .env, which `npm run dev` reads
//   npm run db:connector-password:step-15 -- shared        (or: dedicated-1)
//       one deployed database: writes hyperdrive.json, for `cf hyperdrive create`
//
// Every database has its own stockroom_app with its own password. Run this in your
// own terminal, after `npm run db:migrate` has made the role. Running it again
// replaces the password, so the old one stops working.

import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { tenantDatabases, type TenantDatabase } from "./databases.ts";

const CONNECTOR_ROLE = "stockroom_app";
const STEP_DIR = path.join(import.meta.dirname, "..");

/** Sets a new password for the connector in one database, and returns how to sign in with it. */
async function newPassword(target: TenantDatabase): Promise<{ host: string; database: string; password: string }> {
  const owner = new URL(target.url);
  const client = new pg.Client({ connectionString: target.url });
  await client.connect();
  try {
    const role = (await client.query<{ unsafe: boolean }>("SELECT rolsuper OR rolbypassrls AS unsafe FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE])).rows[0];
    if (!role) throw new Error(`${target.name}: the role ${CONNECTOR_ROLE} doesn't exist yet. Run the migrations first.`);
    if (role.unsafe) throw new Error(`${target.name}: ${CONNECTOR_ROLE} can skip row-level security, so it must not be used. Nothing was changed.`);
    // ALTER ROLE takes no parameters. base64url has only letters, digits, - and _,
    // so this value is safe inside the quotes.
    const password = randomBytes(30).toString("base64url");
    await client.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD '${password}'`);
    // Neon's "-pooler" address is a pool of its own. Hyperdrive IS the pool, so it
    // connects to the direct address: two pools in a row only add delay and limits.
    return { host: owner.hostname.replace("-pooler.", "."), database: owner.pathname.slice(1), password };
  } finally {
    await client.end();
  }
}

try {
  const databases = tenantDatabases();
  if (process.argv[2] === "dev") {
    const lines = ["# Written by npm run db:connector-password. Git-ignored: never commit it."];
    for (const target of databases) {
      const { host, database, password } = await newPassword(target);
      lines.push(`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${target.binding}=postgresql://${CONNECTOR_ROLE}:${password}@${host}:5432/${database}?sslmode=require`);
    }
    await writeFile(path.join(STEP_DIR, ".env"), lines.join("\n") + "\n");
    console.log(`Done: ${CONNECTOR_ROLE} has a new password in ${databases.map((d) => d.name).join(" and ")}. It is only in .env (git-ignored).`);
  } else {
    const target = databases.find((d) => d.name === process.argv[3]);
    if (!target) throw new Error(`Say which database: npm run db:connector-password:step-15 -- <${databases.map((d) => d.name).join(" or ")}>`);
    const { host, database, password } = await newPassword(target);
    const request = {
      name: target.name === "shared" ? "learn-mcp-step-15" : `learn-mcp-step-15-${target.name}`,
      origin: { scheme: "postgres", host, port: 5432, database, user: CONNECTOR_ROLE, password },
      // Off on purpose: the cache goes by the query and its parameters, and
      // can't see app.tenant_id, so it could hand one company another's rows.
      caching: { disabled: true },
    };
    await writeFile(path.join(STEP_DIR, "hyperdrive.json"), JSON.stringify(request, null, 2) + "\n");
    console.log(`Done on ${host}: ${CONNECTOR_ROLE} has a new password. It is only in hyperdrive.json (git-ignored).`);
  }
} catch (error) {
  // The message only: the full error could show the statement.
  console.error((error as Error).message);
  process.exitCode = 1;
}
