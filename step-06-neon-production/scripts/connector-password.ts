// Gives the connector role (stockroom_app) a new random password and writes the
// result to ONE git-ignored file. It prints the file's name, never the password.
//
//   npm run db:connector-password           -> dev branch:     writes .env, which `npm run dev` reads
//   npm run db:connector-password:step-06   -> step-06 branch: writes hyperdrive.json, for `cf hyperdrive create`
//
// Run it in your own terminal, after `npm run db:migrate` has made the role.
// Running it again replaces the password, so the old one stops working.

import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

export const CONNECTOR_ROLE = "stockroom_app";
const STEP_DIR = path.join(import.meta.dirname, "..");

const target = process.argv[2];
const url = process.env.DATABASE_URL;
if (target !== "dev" && target !== "hyperdrive") {
  console.error("Run this through npm: npm run db:connector-password, or npm run db:connector-password:step-06");
  process.exit(1);
}
if (!url || url.includes("replace-me")) {
  console.error("DATABASE_URL is not set. Put the branch owner's connection string in .env.step-06-dev (or .env.step-06).");
  process.exit(1);
}

const owner = new URL(url);
// Neon's "-pooler" address is a pool of its own. Hyperdrive IS the pool, so it
// connects to the direct address: two pools in a row only add delay and limits.
const host = owner.hostname.replace("-pooler.", ".");
const database = owner.pathname.slice(1);

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const role = (await client.query<{ unsafe: boolean }>("SELECT rolsuper OR rolbypassrls AS unsafe FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE])).rows[0];
  if (!role) throw new Error(`The role ${CONNECTOR_ROLE} doesn't exist on this branch yet. Run the migrations first.`);
  if (role.unsafe) throw new Error(`${CONNECTOR_ROLE} can skip row-level security, so it must not be used. Nothing was changed.`);

  // ALTER ROLE takes no parameters. base64url has only letters, digits, - and _,
  // so this value is safe inside the quotes.
  const password = randomBytes(30).toString("base64url");
  await client.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD '${password}'`);

  if (target === "dev") {
    const local = `postgresql://${CONNECTOR_ROLE}:${password}@${host}:5432/${database}?sslmode=require`;
    await writeFile(
      path.join(STEP_DIR, ".env"),
      `# Written by npm run db:connector-password. Git-ignored: never commit it.\nCLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=${local}\n`,
    );
  } else {
    const request = {
      name: "learn-mcp-step-06",
      origin: { scheme: "postgres", host, port: 5432, database, user: CONNECTOR_ROLE, password },
      // Off on purpose: the cache goes by the query and its parameters, and
      // can't see app.tenant_id, so it could hand one company another's rows.
      caching: { disabled: true },
    };
    await writeFile(path.join(STEP_DIR, "hyperdrive.json"), JSON.stringify(request, null, 2) + "\n");
  }
  console.log(`Done on ${host}: ${CONNECTOR_ROLE} has a new password. It is only in ${target === "dev" ? ".env" : "hyperdrive.json"} (git-ignored).`);
} catch (error) {
  // The message only: the full error could show the statement.
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
