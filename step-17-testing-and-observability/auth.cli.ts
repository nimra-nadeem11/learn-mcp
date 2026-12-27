import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth";

// Used ONLY by Better Auth's CLI (`npx auth generate`), which runs in Node.js
// and can't reach the Worker's D1 binding. It builds the same Better Auth
// setup on an empty in-memory SQLite database (D1 is SQLite too), so the CLI
// writes the full schema as a D1 migration. Nothing here is deployed.
export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  secret: "cli-only-placeholder-not-a-real-secret-0000",
});
