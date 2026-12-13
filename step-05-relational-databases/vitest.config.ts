import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_DATABASE_URL } from "./test/test-database.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `npm run dev` and `npm run deploy`. Each test file gets its
// own empty KV and D1; test/apply-migrations.ts creates Better Auth's tables.
// Business data goes to a throwaway Postgres that test/global-setup.ts starts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // The tests call the Worker at http://localhost.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000",
            // The test run's own Postgres, never Neon.
            DATABASE_URL: TEST_DATABASE_URL,
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: { globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/apply-migrations.ts"] },
  };
});
