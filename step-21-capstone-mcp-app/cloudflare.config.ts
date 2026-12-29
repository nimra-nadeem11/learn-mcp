import { bindings, defineConfig, exports, triggers } from "cf/config";
import type { ImportMessage } from "./src/imports.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Stockroom Inventory: one config, three modes. `cf dev` runs "development" (this
// laptop, local simulations), `cf deploy --mode staging` the staging Worker and
// `cf deploy --mode production` the live one. Each deployed mode has its own D1,
// queues, Workflow runs, rate-limit counters, secrets and Neon branch, so a staging
// test can never touch a client's data.
// None of these IDs is a secret: an ID only names a resource in this Cloudflare account.
interface ModeResources {
  /** The Worker, and the start of every queue and Workflow name. */
  worker: string;
  /** This server's own origin: Better Auth's issuer and the /mcp address tokens are issued for. */
  origin: string;
  d1: { name: string; id: string };
  /** Neon (project stockroom-inventory) through Hyperdrive, query caching off. */
  hyperdrive: string;
  /** The account-wide rate-limit counters. */
  callLimit: string;
  writeLimit: string;
}

// Each mode has its own D1, Hyperdrive, Neon branch and queues: nothing is shared.
const PRODUCTION: ModeResources = {
  worker: "learn-mcp-step-21",
  origin: "https://learn-mcp-step-21.nimra-mcp.workers.dev",
  d1: { name: "learn-mcp-step-21-auth", id: "8fcc89c8-efcc-49ab-a06d-0248230424cf" },
  hyperdrive: "1021a72fb60849b9a03982b631343c38",
  callLimit: "21001",
  writeLimit: "21002",
};

const STAGING: ModeResources = {
  worker: "learn-mcp-step-21-staging",
  origin: "https://learn-mcp-step-21-staging.nimra-mcp.workers.dev",
  d1: { name: "learn-mcp-step-21-staging-auth", id: "9e969d08-fd25-47b1-9595-dc5cca13841b" },
  hyperdrive: "dfaee8a7bb704a16b689e159fe185cf1",
  callLimit: "21101",
  writeLimit: "21102",
};

// No custom domain: the free workers.dev URLs above. To add one later, put
// domains: ["inventory.example.com"] in the worker block and reconnect every client,
// because tokens are issued for one URL.

// Everything Cloudflare needs to know about this Worker. `cf dev`, `cf deploy`,
// the generated types and the tests all read this one file.
export default defineConfig((ctx) => {
  // Development and the tests use production's names, but only local simulations of them.
  const r = ctx.mode === "staging" ? STAGING : PRODUCTION;
  return {
    worker: {
      name: r.worker,
      entrypoint,
      // The day this step was created, in UTC (2026-12-28), capped at the newest date
      // the pinned workerd supports (2026-12-21). Node.js compatibility is on by
      // default from 2026-08-04, so no nodejs_compat flag is needed.
      compatibilityDate: "2026-12-21",
      observability: { enabled: true, logs: { enabled: true, invocationLogs: true }, traces: { enabled: true } },
      workersDev: true,
      // The Worker's queue() handler (src/index.ts) consumes both queues. The step
      // number (and -staging) in each name keeps any other Worker from taking these
      // messages: a queue has only one consumer.
      triggers: [
        triggers.queue({
          name: `${r.worker}-stock-imports`,
          // Up to 10 messages (10 x 50 = 500 rows) per call of queue(), or whatever
          // has arrived after 5 seconds. Fewer, bigger calls mean fewer database trips.
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          // A message whose handler fails (Neon or Hyperdrive unreachable, say) is
          // tried again 30 seconds later, up to 3 more times, then goes to the
          // dead-letter queue below instead of being lost.
          maxRetries: 3,
          retryDelay: 30,
          deadLetterQueue: `${r.worker}-stock-imports-dlq`,
          // At most 2 batches at once, so a big import can't use up Neon's connections.
          maxConcurrency: 2,
        }),
        // Messages that ran out of retries. The consumer marks their rows failed, so
        // the import still finishes (unconsumed, they would vanish after a day).
        triggers.queue({
          name: `${r.worker}-stock-imports-dlq`,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 30,
        }),
      ],
      exports: {
        // The purchase order approval job (src/po-workflow.ts): one durable run per
        // submitted order. The name is account-wide, so it carries the Worker's name.
        // The Worker starts runs through exports.PurchaseOrderApproval (its own class),
        // so it needs no bindings.workflow entry.
        PurchaseOrderApproval: exports.workflow({ name: `${r.worker}-po-approval` }),
      },
      env: {
        // This server's own origin: Better Auth's issuer, and the /mcp address tokens
        // are issued for. Not a secret. The local port is in vite.config.ts.
        BETTER_AUTH_URL: bindings.text(ctx.mode === "development" ? "http://localhost:9000" : r.origin),
        // Secrets: only their names are here. Values come from .dev.vars locally, and
        // from `cf deploy --secrets-file` or `npx cf workers secrets update <NAME>`.
        BETTER_AUTH_SECRET: bindings.secret(),
        // The HMAC key that seals confirmations (src/confirm.ts), 32 bytes or more.
        REQUEST_STATE_SECRET: bindings.secret(),
        // Business data in Neon, through Hyperdrive, as stockroom_app (no BYPASSRLS).
        // Query caching is off: the cache goes by the query and can't see which company
        // the transaction is for. The Worker holds no connection string; `npm run dev`
        // uses the string in .env (git-ignored): see .env.example.
        HYPERDRIVE: bindings.hyperdrive({ id: r.hyperdrive }),
        // The producer side of the import queue: import_stock_csv sends batches of
        // rows here (src/imports.ts). Checked again with Zod when consumed.
        STOCK_IMPORTS: bindings.queue<ImportMessage>({ name: `${r.worker}-stock-imports` }),
        // Per-user limits, counted by Cloudflare at the edge, keyed by
        // org:<orgId>:user:<userId>. Every call (src/index.ts), and every change
        // (src/rate-limit.ts). The namespace IDs carry the step number so no other
        // step shares a counter.
        CALL_LIMIT: bindings.rateLimit({ namespace: r.callLimit, simple: { limit: 120, period: 60 } }),
        WRITE_LIMIT: bindings.rateLimit({ namespace: r.writeLimit, simple: { limit: 30, period: 60 } }),
        // Sign-in data only (users, sessions, companies, OAuth clients); business data
        // is in Neon. Tables from Better Auth's CLI, in ./migrations:
        //   npx cf d1 migrations apply <database-id> --dir migrations [--local]
        DB: bindings.d1({ name: r.d1.name, id: r.d1.id }),
      },
    },
  };
});
