// Loads a company's policies and product descriptions, embedded with bge-m3.
//
//   npm run embed -- <org-id> <distributor|retailer>           -> the dev databases
//   npm run embed:step-14 -- <org-id> <distributor|retailer>   -> the deployed ones
//
// The second argument picks the folder in policies/: two sample companies with
// different rules (the retailer's discount limit is lower). It finds the company's
// database through the tenants table, like the Worker's router, so a company with
// its own database gets its passages there. Safe to run again: each document is
// replaced, and the product embeddings are made again.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { tenantDatabases } from "./databases.ts";
import { loadCompany, toDocument, type PolicyDocument } from "./load-company.ts";
import { actAs } from "./seed-my-company.ts";
import { workersAiEmbedder } from "./workers-ai.ts";

export const POLICIES_DIR = path.join(import.meta.dirname, "..", "policies");
export const POLICY_SETS = ["distributor", "retailer"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

export async function readPolicySet(set: PolicySet): Promise<PolicyDocument[]> {
  const dir = path.join(POLICIES_DIR, set);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  return Promise.all(files.map(async (f) => toDocument(f.replace(/\.md$/, ""), await readFile(path.join(dir, f), "utf8"))));
}

if (import.meta.main) {
  const [orgId, set] = process.argv.slice(2);
  if (!orgId || !POLICY_SETS.includes(set as PolicySet)) {
    console.error(`Give the company's ID and which policies to load: npm run embed -- <org-id> <${POLICY_SETS.join("|")}>`);
    process.exit(1);
  }
  const embed = workersAiEmbedder();
  const databases = tenantDatabases();

  // Where does this company live? The tenants table, in the shared database, says.
  const shared = new pg.Client({ connectionString: databases[0]!.url });
  await shared.connect();
  let binding = "HYPERDRIVE";
  try {
    await shared.query("BEGIN");
    await actAs(shared, orgId);
    const { rows } = await shared.query<{ database_binding: string }>("SELECT database_binding FROM tenants WHERE org_id = $1", [orgId]);
    binding = rows[0]?.database_binding ?? "HYPERDRIVE";
    await shared.query("COMMIT");
  } finally {
    await shared.end();
  }
  const target = databases.find((d) => d.binding === binding);
  if (!target) {
    console.error(`Company ${orgId} uses ${binding}, but the env file has no connection string for it. Nothing was changed.`);
    process.exit(1);
  }

  console.log(`Loading the ${set} policies for company ${orgId} into ${target.name} (${target.host})`);
  const documents = await readPolicySet(set as PolicySet);
  const client = new pg.Client({ connectionString: target.url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    // One transaction: either every document and product is loaded, or nothing is.
    await client.query("BEGIN");
    const done = await loadCompany(client, orgId, documents, embed);
    await client.query("COMMIT");
    console.log(`Done: ${documents.length} documents, ${done.rules} rules and ${done.products} product descriptions embedded with bge-m3.`);
  } finally {
    await client.end(); // closing without COMMIT rolls everything back
  }
}
