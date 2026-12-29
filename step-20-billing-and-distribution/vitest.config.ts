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
          // A test-only binding to the report Workflow, which the Worker itself reaches
          // through exports: the test introspectors need a binding from env.
          workflows: { REPORT_WORKFLOW: { name: "learn-mcp-step-20-generate-sales-report", className: "GenerateSalesReport" } },
          // Step 15: webhooks and DNS lookups go to a stand-in receiver, never the internet
          // (test/support/webhook-sink.js). Deployed, there is no such binding.
          // Step 20: Stripe's API is a stand-in too (test/support/stripe-stub.js).
          serviceBindings: { WEBHOOK_SINK: "webhook-sink", STRIPE_API: "stripe-stub" },
          workers: [{ name: "webhook-sink", modules: true, scriptPath: path.join(import.meta.dirname, "test", "support", "webhook-sink.js"), compatibilityDate: "2026-12-21" },
            { name: "stripe-stub", modules: true, scriptPath: path.join(import.meta.dirname, "test", "support", "stripe-stub.js"), compatibilityDate: "2026-12-21" }],
          // Step 16: the per-user call limit is 120 a minute deployed (cloudflare.config.ts).
          // The cross-tenant suite makes more calls than that as one user, so tests get a
          // higher one; test/security.test.ts reads CALL_LIMIT_FOR_TESTS to find the edge.
          ratelimits: { CALL_LIMIT: { namespace_id: "20001", simple: { limit: 400, period: 60 } } },
          bindings: {
            CALL_LIMIT_FOR_TESTS: 400,
            // The tests call the Worker at http://localhost.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000",
            REQUEST_STATE_SECRET: "test-only-confirmation-key-not-used-anywhere-else-0000",
            EMBEDDER: "test",
            // Step 20: Stripe in test mode against the stand-in, never a real key. The webhook
            // tests sign their events with this secret. Free gets room for every other test
            // company; test/billing.test.ts fills a company's meter to reach its limit.
            STRIPE_SECRET_KEY: "sk_test_only_for_the_stub",
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_not_used_anywhere_else",
            STRIPE_PRICE_PRO: "price_test_pro",
            STRIPE_PRICE_TEAM: "price_test_team",
            FREE_PLAN_UNITS: "100000",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // At most 4 test files at once. With one worker per CPU thread, the step 14
      // Workflow tests and the two Postgres databases slowed everything down so much
      // on a laptop that random tests passed their 5-second limit.
      maxWorkers: 4,
    },
  };
});
