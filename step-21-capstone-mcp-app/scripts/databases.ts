// The tenant databases a script may touch, from the env file it was started with:
//
//   DATABASE_URL               the shared database          (binding HYPERDRIVE)
//   DATABASE_URL_DEDICATED_1   the first enterprise company (binding HYPERDRIVE_DEDICATED_1)
//   DATABASE_URL_DEDICATED_2   and so on
//
// Each is the OWNER's string for that database. Scripts print only `name` and `host`.

export interface TenantDatabase {
  /** "shared", "dedicated-1", ... */
  name: string;
  /** The Hyperdrive binding the Worker uses for the same database. */
  binding: string;
  /** Host and database name: safe to print. */
  host: string;
  /** The owner's connection string: never print it. */
  url: string;
}

const VARIABLE = /^DATABASE_URL(?:_(DEDICATED_\d+))?$/;

/** Every database in the env file, the shared one first. Placeholders are skipped, except the shared one, which must be there. */
export function tenantDatabases(env: Record<string, string | undefined> = process.env): TenantDatabase[] {
  const found: TenantDatabase[] = [];
  for (const variable of Object.keys(env).sort()) {
    const match = VARIABLE.exec(variable);
    const url = env[variable];
    if (!match || !url || url.includes("replace-me")) continue;
    const { hostname, pathname } = new URL(url);
    const suffix = match[1];
    found.push({
      name: suffix ? suffix.toLowerCase().replace("_", "-") : "shared",
      binding: suffix ? `HYPERDRIVE_${suffix}` : "HYPERDRIVE",
      host: `${hostname}${pathname}`,
      url,
    });
  }
  if (found[0]?.name !== "shared") {
    throw new Error("DATABASE_URL is not set. Put the branch owner's connection string in .env.step-21-dev (or .env.step-21-staging, .env.step-21).");
  }
  if (new Set(found.map((d) => d.host)).size !== found.length) {
    throw new Error("Two variables in the env file point at the same database. Each tenant database needs its own.");
  }
  return found;
}
