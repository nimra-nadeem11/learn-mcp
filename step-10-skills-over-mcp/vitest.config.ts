import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_DATABASE_URL, TEST_DEDICATED_URL } from "./test/test-database.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `npm run dev` and `npm run deploy`. Each test file gets its
// own empty D1; test/apply-migrations.ts creates Better Auth's tables.
// Business data goes to two throwaway Postgres databases that test/global-setup.ts starts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        config: true,
        // No Cloudflare login or network in tests: the AI binding is never called,
        // because EMBEDDER is "test" below (src/embedding.ts has the test embedder).
        remoteBindings: false,
        miniflare: {
          // The test run's own two Postgres databases, never Neon or the real Hyperdrive.
          hyperdrives: { HYPERDRIVE: TEST_DATABASE_URL, HYPERDRIVE_DEDICATED_1: TEST_DEDICATED_URL },
          bindings: {
            // The tests call the Worker at http://localhost.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000",
            EMBEDDER: "test",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: { globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/apply-migrations.ts"] },
  };
});
