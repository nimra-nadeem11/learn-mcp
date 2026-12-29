/// <reference types="vite/types/importMeta.d.ts" />
import type { D1Migration } from "cloudflare:test";

// Bindings only the tests have (see vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** The approval Workflow, as a binding, for the test introspectors. */
      PO_WORKFLOW: Workflow;
      CALL_LIMIT_FOR_TESTS: number;
      WRITE_LIMIT_FOR_TESTS: number;
    }
  }
}
