import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_DATABASE_URL } from "./test/test-database.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `npm run dev` and `npm run deploy`. Each test file gets its
// own empty D1; test/apply-migrations.ts creates Better Auth's tables. Business data
// goes to a throwaway Postgres that test/global-setup.ts starts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        config: true,
        // No Cloudflare login or network in tests.
        remoteBindings: false,
        miniflare: {
          // The test run's own Postgres, never Neon or the real Hyperdrive.
          hyperdrives: { HYPERDRIVE: TEST_DATABASE_URL },
          // A test-only binding to the approval Workflow, which the Worker itself reaches
          // through exports: the test introspectors need a binding from env.
          workflows: { PO_WORKFLOW: { name: "learn-mcp-step-21-po-approval", className: "PurchaseOrderApproval" } },
          // Deployed, one user gets 120 calls and 30 changes a minute (cloudflare.config.ts).
          // The cross-tenant suite makes more than that as one user, so tests get higher
          // limits; test/security.test.ts and test/rate-limit.test.ts read the *_FOR_TESTS values.
          ratelimits: {
            CALL_LIMIT: { namespace_id: "21001", simple: { limit: 400, period: 60 } },
            WRITE_LIMIT: { namespace_id: "21002", simple: { limit: 200, period: 60 } },
          },
          bindings: {
            CALL_LIMIT_FOR_TESTS: 400,
            WRITE_LIMIT_FOR_TESTS: 200,
            // The tests call the Worker at http://localhost.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000",
            REQUEST_STATE_SECRET: "test-only-confirmation-key-not-used-anywhere-else-0000",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // At most 4 test files at once, so the Workflow tests and Postgres keep up on a laptop.
      maxWorkers: 4,
    },
  };
});
