import type { PolicyDoc } from "../evals/evaluate.ts";
import { toDocument } from "../scripts/load-company.ts";

// The files in policies/, read at build time (the tests run in the Workers
// runtime, which has no file system), as the embed script reads them from disk.
const files = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

export function policySet(set: "distributor" | "retailer"): PolicyDoc[] {
  return Object.entries(files)
    .filter(([file]) => file.startsWith(`../policies/${set}/`))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, text]) => toDocument(file.split("/").pop()!.replace(/\.md$/, ""), text));
}

// The migration that holds the sample product descriptions, read the same way.
const migrations = import.meta.glob("../db/migrations/0009_policy_search.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
export const productMigration: string = Object.values(migrations)[0]!;
