import { bindings, defineConfig, exports, triggers } from "cf/config";
import type { EventsMessage } from "./src/events.ts";
import type { ImportMessage } from "./src/imports.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Steps 19 and 20: one deployed Worker. Step 18's staging environment stays with step 18,
// because the free plans have no room for a second copy.
// `cf dev` runs "development" (this laptop, local simulations of the names below), and
// `cf deploy` runs "production". The queue routing still matches names by their ending
// (src/index.ts), so a staging mode could be added back later without changing the code.
// None of these IDs is a secret: an ID only names a resource in this Cloudflare account.
const r = {
  /** The Worker, and the start of every queue and Workflow name. */
  worker: "learn-mcp-step-20",
  /** This server's own origin: Better Auth's issuer and the /mcp address tokens are issued for. */
  origin: "https://learn-mcp-step-20.nimra-mcp.workers.dev",
  d1: { name: "learn-mcp-step-20-auth", id: "e3a7c52b-a4ff-4522-80f8-268a8e17b002" },
  settingsKv: "a74c7542988f4475bc329caec600560b",
  // Neon through Hyperdrive: shared with steps 13 to 19 (the free plans' Neon branches and
  // Hyperdrive configs are all in use), so migrations only ever add tables, columns and statuses.
  hyperdrive: "d99a78311e5944f28cb0d32a968ce18f",
  hyperdriveDedicated1: "e49e5fff8e554ec6ba48c4c347acab19",
  /** The account-wide rate-limit counters. */
  callLimit: "20001",
  searchLimit: "20002",
  // Step 20: the Stripe prices (TEST mode) for the paid plans. Not secrets: a price ID
  // only names a price in this Stripe account. Filled in from scripts/stripe-setup.ts.
  stripePricePro: "price_1UrgH7Hfivbr5509v0MvtfzU",
  stripePriceTeam: "price_1UrgH8Hfivbr5509fDZvXYDh",
};

// No custom domain: the free workers.dev URL above. To add one later, put
// domains: ["mcp.example.com"] in the worker block and reconnect every client,
// because tokens are issued for one URL.

// Everything Cloudflare needs to know about this Worker. `cf dev`, `cf deploy`,
// the generated types and the tests all read this one file.
export default defineConfig((ctx) => {
  return {
  worker: {
    // Each step deploys as its own Worker so earlier steps stay live.
    name: r.worker,
    entrypoint,
    // The day this step was created, in UTC (2026-12-28), capped at the newest date
    // the pinned workerd supports (2026-12-21). Node.js compatibility is on by
    // default from 2026-08-04, so no nodejs_compat flag is needed.
    compatibilityDate: "2026-12-21",
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true }, traces: { enabled: true } },
    // Served at learn-mcp-step-20.<subdomain>.workers.dev. That is already the default
    // (a queue trigger isn't a fetch route), but it is written out so nobody wonders.
    workersDev: true,
    // The Worker's queue() handler (src/index.ts) consumes both queues. The step
    // number in each name keeps a later step, which copies this file, from taking
    // this step's messages: a queue has only one consumer.
    triggers: [
      triggers.queue({
        name: `${r.worker}-order-imports`,
        // Up to 10 messages (10 x 50 = 500 rows) per call of queue(), or whatever
        // has arrived after 5 seconds. Fewer, bigger calls mean fewer database trips.
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        // A message whose handler fails (Neon or Hyperdrive unreachable, say) is
        // tried again 30 seconds later, up to 3 more times. Then it goes to the
        // dead-letter queue below instead of being lost.
        maxRetries: 3,
        retryDelay: 30,
        deadLetterQueue: `${r.worker}-order-imports-dlq`,
        // At most 2 batches at once, so a big import can't use up Neon's connections.
        maxConcurrency: 2,
      }),
      // Messages that ran out of retries. The consumer marks their rows failed, so
      // the import still finishes (unconsumed, they would vanish after a day).
      triggers.queue({
        name: `${r.worker}-order-imports-dlq`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 30,
      }),
      // Step 15: event delivery (src/events.ts). A message says "this company has
      // events to send"; the consumer delivers them to subscribers' webhooks. A
      // failed webhook is tried again 30 seconds later, three times at most.
      triggers.queue({
        name: `${r.worker}-events`,
        maxBatchSize: 10,
        maxBatchTimeout: 2,
        maxRetries: 3,
        retryDelay: 30,
        deadLetterQueue: `${r.worker}-events-dlq`,
        maxConcurrency: 2,
      }),
      // Messages that ran out of retries. Their events stay unpublished in the outbox,
      // so the sweeper below sends them again later; this only logs.
      triggers.queue({
        name: `${r.worker}-events-dlq`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 1,
        retryDelay: 30,
      }),
      // The outbox sweeper: every 5 minutes, events left unpublished (a queue send that
      // failed after the commit) are queued again. No event is lost.
      triggers.scheduled({ schedule: "*/5 * * * *" }),
    ],
    // Classes this Worker exports that Cloudflare must know about. UserState is a
    // Durable Object: one per signed-in user per company (src/user-state.ts), holding
    // the draft order and the write rate limit. "sqlite" is the storage backend for
    // new classes, and this entry replaces Wrangler's old migrations list. The Worker
    // reaches its own class through exports.UserState (src/user-state.ts), so it
    // needs no env binding: bindings.durableObject() is for another Worker's class.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      // The year-end report job (src/reports.ts): a Workflow, one durable run per
      // report. The name is account-wide, so it carries the step number like the
      // Worker and the queues. The Worker starts runs through exports.GenerateSalesReport
      // (ctx.exports), so it needs no bindings.workflow entry: Cloudflare's docs keep
      // that for calling another Worker's Workflow.
      GenerateSalesReport: exports.workflow({ name: `${r.worker}-generate-sales-report` }),
      // Step 20: one per company (org:<orgId>), counting its monthly usage in units
      // (src/company-meter.ts). One request at a time, so concurrent calls can't pass the limit.
      CompanyMeter: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      // This server's own origin: Better Auth's issuer, and the /mcp address
      // tokens are issued for. Not a secret. The local port is in vite.config.ts.
      BETTER_AUTH_URL: bindings.text(
        ctx.mode === "development" ? "http://localhost:9000" : r.origin,
      ),
      // Secrets: only their names are here. Values come from .dev.vars locally,
      // and from `npx cf workers secrets update <NAME>` when deployed.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Step 16: the HMAC key that seals confirmations (src/confirm.ts), 32 bytes or more.
      // Rotating it only voids confirmations still waiting (5 minutes at most).
      REQUEST_STATE_SECRET: bindings.secret(),
      // Step 20: Stripe, TEST MODE only (src/billing.ts refuses a live key). The secret key
      // (sk_test_ or rk_test_) and the webhook's signing secret (whsec_). The learner types
      // both herself: into .dev.vars, or at the prompt of npx cf workers secrets update.
      STRIPE_SECRET_KEY: bindings.secret(),
      STRIPE_WEBHOOK_SECRET: bindings.secret(),
      STRIPE_PRICE_PRO: bindings.text(r.stripePricePro),
      STRIPE_PRICE_TEAM: bindings.text(r.stripePriceTeam),
      // Units a month on the Free plan (BILLING.md). The tests raise it, so the other
      // test companies can work; the billing tests count against it directly.
      FREE_PLAN_UNITS: bindings.text("30"),
      // "off" for a ChatGPT-listed build: no upgrade links or upgrade_plan, limits kept (DISTRIBUTION.md).
      UPGRADE_LINKS: bindings.text("on"),
      // Business data in Neon, through Hyperdrive, which keeps warm connections to
      // the step-13 branch. Query caching is off in that config: the cache goes by
      // the query and can't see which company the transaction is for.
      // Steps 14 and 15 share step 13's Neon branches and these two Hyperdrive configs
      // on purpose: the free plans' 10 Neon branches and 10 Hyperdrive configs are all
      // in use. A new config would need a new stockroom_app password, and rotating
      // it would break step 13's live Worker. Their migrations only add tables,
      // columns and statuses, so steps 13 and 14 keep working on the same tables (NOTES.md).
      // The Worker holds no connection string. `npm run dev` skips Hyperdrive and
      // uses the string in .env (git-ignored): see .env.example.
      HYPERDRIVE: bindings.hyperdrive({
        id: r.hyperdrive,
      }),
      // The first enterprise company's own Neon project. src/router.ts decides which
      // company goes there, from the tenants table. Caching is off here too.
      HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
        id: r.hyperdriveDedicated1,
      }),
      // A short-lived copy of each company's settings, under org:<orgId>:settings
      // (src/settings.ts). Neon holds the real ones, so this can always be emptied.
      SETTINGS_CACHE: bindings.kv({
        id: r.settingsKv,
      }),
      // Workers AI, for embeddings: @cf/baai/bge-m3 turns a question or a policy rule
      // into 1,024 numbers (src/ai.ts). The binding is the permission: no API key.
      // Workers AI has no local simulation, so `cf dev` calls the real model on
      // Cloudflare (it uses a little of the free daily allowance). The tests set
      // remoteBindings: false and the test embedder, so they never reach it.
      AI: bindings.ai({ dev: { remote: true } }),
      // Which embedder src/ai.ts uses: the real model here; the tests set "test".
      EMBEDDER: bindings.text("bge-m3"),
      // The producer side of the import queue: bulk_import_orders sends batches of
      // rows here (src/imports.ts). The type is the message shape, checked again
      // with Zod when it is consumed, because a queue holds whatever was sent.
      ORDER_IMPORTS: bindings.queue<ImportMessage>({
        name: `${r.worker}-order-imports`,
      }),
      // Step 15: the producer side of the events queue. A tool sends one message after
      // its transaction commits; the consumer above delivers the outbox's events.
      EVENTS: bindings.queue<EventsMessage>({
        name: `${r.worker}-events`,
      }),
      // Step 16: per-user limits on every call, counted by Cloudflare at the edge, keyed
      // by org:<orgId>:user:<userId> (src/index.ts). The write limit in UserState (step
      // 11) still counts changes exactly; these stop a runaway script from running up
      // Neon and Workers AI with reads. The namespace IDs are this account's own numbers,
      // with the step number in them so no other step shares a counter.
      CALL_LIMIT: bindings.rateLimit({ namespace: r.callLimit, simple: { limit: 120, period: 60 } }),
      // Searches embed the question with Workers AI first, so they get a tighter limit.
      SEARCH_LIMIT: bindings.rateLimit({ namespace: r.searchLimit, simple: { limit: 20, period: 60 } }),
      // Sign-in data only (users, sessions, companies, OAuth clients); business
      // data is in Neon. These tables come from Better Auth's CLI, in ./migrations:
      //   npx cf d1 migrations apply <database-id> --dir migrations [--local]
      // (without --local it writes to the deployed database).
      DB: bindings.d1({
        name: r.d1.name,
        id: r.d1.id,
      }),
    },
  },
  };
});
