import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables in this test file's empty D1 database, from the
// same migration files `wrangler d1 migrations apply` uses.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
