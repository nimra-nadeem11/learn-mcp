// Checks that a database can't be talked out of keeping companies apart. It only
// reads Postgres's own catalog, never a business row, and lists every gap.
//
//   npm run db:check           -> the dev branch (.env.step-06-dev)
//   npm run db:check:step-06   -> the deployed branch (.env.step-06)
//
// The tests run the same check on their own database, so a new table without a
// policy fails `npm test` before it reaches Neon.

import pg from "pg";

type SqlClient = Pick<pg.Client, "query">;

const CONNECTOR = "stockroom_app";
const POLICY = "(org_id = current_setting('app.tenant_id'::text, true))";

/** Every way this database could leak that row-level security alone doesn't stop. Empty means safe. */
export async function findSecurityGaps(client: SqlClient): Promise<string[]> {
  const gaps: string[] = [];

  // 1. The connector role can't skip the policies, itself or through another role.
  const role = (await client.query("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1", [CONNECTOR])).rows[0];
  if (!role) return [`The role ${CONNECTOR} doesn't exist.`];
  for (const right of ["rolsuper", "rolbypassrls", "rolcreaterole", "rolcreatedb"]) {
    if (role[right]) gaps.push(`${CONNECTOR} has ${right}.`);
  }
  const memberships = await client.query("SELECT roleid::regrole::text AS name FROM pg_auth_members WHERE member = $1::regrole", [CONNECTOR]);
  for (const m of memberships.rows) gaps.push(`${CONNECTOR} is a member of ${m.name} and could use its rights.`);

  // 2. It can't change the schema: no CREATE anywhere, and it owns nothing.
  const schemas = await client.query(
    `SELECT nspname FROM pg_namespace
     WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' AND has_schema_privilege($1, oid, 'CREATE')`,
    [CONNECTOR],
  );
  for (const s of schemas.rows) gaps.push(`${CONNECTOR} can create objects in schema ${s.nspname}.`);

  // 3. Every table, view and materialized view in our schemas.
  const relations = await client.query(
    `SELECT c.oid::regclass::text AS name, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
            c.relowner::regrole::text AS owner,
            COALESCE(c.reloptions::text, '') AS options,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org,
            has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS reachable,
            has_table_privilege($1, c.oid, 'TRUNCATE') AS connector_truncate,
            has_table_privilege(c.relowner, c.oid, 'TRUNCATE') AS owner_truncate
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     ORDER BY 1`,
    [CONNECTOR],
  );
  const policies = await client.query(
    `SELECT p.polrelid::regclass::text AS name, p.polname, p.polcmd, p.polpermissive, p.polroles::text AS roles,
            pg_get_expr(p.polqual, p.polrelid) AS using_expr, pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
     FROM pg_policy p`,
  );
  for (const r of relations.rows) {
    if (r.owner === CONNECTOR) gaps.push(`${CONNECTOR} owns ${r.name}.`);
    if (r.connector_truncate) gaps.push(`${CONNECTOR} may TRUNCATE ${r.name}, which row-level security can't stop.`);
    if (r.relkind === "v") {
      if (r.reachable && !/security_invoker=(true|on|1)/.test(r.options)) gaps.push(`${CONNECTOR} can read the view ${r.name}, which runs with its owner's rights.`);
      continue;
    }
    if (r.relkind === "m" || r.relkind === "f") {
      if (r.reachable) gaps.push(`${CONNECTOR} can read ${r.name}, which can't have policies.`);
      continue;
    }
    if (!r.has_org) {
      // The migration runner's own record is the only table without company rows.
      if (r.reachable) gaps.push(`${CONNECTOR} can reach ${r.name}, which has no org_id.`);
      continue;
    }
    if (r.owner_truncate) gaps.push(`The owner may TRUNCATE ${r.name}.`);
    if (!r.relrowsecurity) gaps.push(`${r.name} has no row-level security.`);
    if (!r.relforcerowsecurity) gaps.push(`${r.name} doesn't force row-level security on its owner.`);
    // Policies are OR-ed together, so a second one can only let MORE rows through.
    const own = policies.rows.filter((p) => p.name === r.name);
    if (own.length !== 1) gaps.push(`${r.name} has ${own.length} policies instead of one.`);
    for (const p of own) {
      if (p.polcmd !== "*" || p.roles !== "{0}") gaps.push(`${r.name}: the policy ${p.polname} doesn't cover every command and every role.`);
      if (p.using_expr !== POLICY) gaps.push(`${r.name}: the policy ${p.polname} has a wrong USING.`);
      if (p.check_expr !== POLICY) gaps.push(`${r.name}: the policy ${p.polname} has a wrong WITH CHECK.`);
    }
  }

  // 4. A SECURITY DEFINER function runs with its OWNER's rights, around the policies.
  const functions = await client.query(
    `SELECT p.oid::regprocedure::text AS name
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.prosecdef AND n.nspname <> 'pg_catalog' AND n.nspname <> 'information_schema'
       AND has_schema_privilege($1, n.oid, 'USAGE') AND has_function_privilege($1, p.oid, 'EXECUTE')`,
    [CONNECTOR],
  );
  for (const f of functions.rows) gaps.push(`${CONNECTOR} can call ${f.name}, a SECURITY DEFINER function.`);
  return gaps;
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url || url.includes("replace-me")) {
    console.error("DATABASE_URL is not set. Put the branch owner's connection string in .env.step-06-dev (or .env.step-06).");
    process.exit(1);
  }
  console.log(`Checking ${new URL(url).hostname}`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const gaps = await findSecurityGaps(client);
    console.log(gaps.length === 0 ? "No gaps: every company table is forced, and the connector can't go around it." : `Gaps:\n${gaps.map((g) => `  ${g}`).join("\n")}`);
    if (gaps.length > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}
