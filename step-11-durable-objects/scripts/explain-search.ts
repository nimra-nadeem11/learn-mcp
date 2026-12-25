// Shows how Postgres runs the policy search, with EXPLAIN (book: chapter 19),
// and how big the vectors are. Read-only: it changes nothing.
//
//   npm run db:explain -- <org-id>            -> the dev branch (.env.step-11-dev)
//
// It prints three plans for one company's search:
//   1. the query search_sales_policy runs, as the planner chooses;
//   2. the same with sequential scans discouraged, to see whether an index COULD serve it;
//   3. the bare nearest-neighbour form (ORDER BY distance only), which is what
//      an HNSW index can serve.
// The question vector is a stored passage's own embedding, so no Workers AI call.

import pg from "pg";
import { tenantDatabases } from "./databases.ts";
import { actAs } from "./seed-my-company.ts";
import { POLICY_SEARCH_SQL, TOP_K } from "../src/policies.ts";

const orgId = process.argv[2];
if (!orgId) throw new Error("Say which company: npm run db:explain -- <org-id>");

const shared = tenantDatabases()[0]!;
const client = new pg.Client({ connectionString: shared.url });
await client.connect();
try {
  await client.query("BEGIN READ ONLY");
  await actAs(client, orgId);

  const sizes = await client.query<{ passages: string; bytes: string; indexes: string }>(
    `SELECT (SELECT count(*) FROM policy_passages)::text AS passages,
            pg_total_relation_size('policy_passages')::text AS bytes,
            (SELECT string_agg(indexname || ' (' || split_part(indexdef, ' USING ', 2) || ')', '; ') FROM pg_indexes WHERE tablename = 'policy_passages') AS indexes`,
  );
  const { passages, bytes, indexes } = sizes.rows[0]!;
  console.log(`${shared.host}, company ${orgId}: ${passages} passages, policy_passages table ${Math.round(Number(bytes) / 1024)} KB on disk in all (every company's rows)`);
  console.log(`Indexes on policy_passages: ${indexes ?? "none"}\n`);

  const sample = await client.query<{ embedding: string }>("SELECT embedding::text FROM policy_passages WHERE org_id = $1 LIMIT 1", [orgId]);
  if (!sample.rows[0]) throw new Error("This company has no passages yet. Run npm run embed first.");
  const vector = sample.rows[0].embedding;

  const explain = async (label: string, sql: string) => {
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, [orgId, vector]);
    // The vector is 1,024 numbers long: shorten it so the plan can be read.
    const plan = rows.map((r) => "  " + r["QUERY PLAN"].replace(/'\[[^\]]{40,}\]'/g, "'[…vector…]'"));
    console.log(`${label}\n${plan.join("\n")}\n`);
  };

  await explain("1. search_sales_policy's query, as the planner chooses:", POLICY_SEARCH_SQL);
  await client.query("SET LOCAL enable_seqscan = off");
  await explain("2. The same, with sequential scans discouraged:", POLICY_SEARCH_SQL);
  await explain(
    "3. Bare nearest-neighbour form (ORDER BY distance only), sequential scans discouraged:",
    `SELECT document_id, line FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT ${TOP_K}`,
  );
  await client.query("ROLLBACK");
} finally {
  await client.end();
}
