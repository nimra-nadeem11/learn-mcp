import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Everything Cloudflare needs to know about this Worker. `cf dev`, `cf deploy`,
// the generated types and the tests all read this one file.
// `cf dev` runs in mode "development"; `cf build` and `cf deploy` in "production".
export default defineConfig((ctx) => ({
  worker: {
    // Each step deploys as its own Worker so earlier steps stay live.
    name: "learn-mcp-step-10",
    entrypoint,
    // The day this step was created, in UTC (2026-12-24), capped at the newest date
    // the pinned workerd supports (2026-12-21). Node.js compatibility is on by
    // default from 2026-08-04, so no nodejs_compat flag is needed.
    compatibilityDate: "2026-12-21",
    observability: { enabled: true },
    env: {
      // This server's own origin: Better Auth's issuer, and the /mcp address
      // tokens are issued for. Not a secret. The local port is in vite.config.ts.
      BETTER_AUTH_URL: bindings.text(
        ctx.mode === "development" ? "http://localhost:8794" : "https://learn-mcp-step-10.nimra-mcp.workers.dev",
      ),
      // Secrets: only their names are here. Values come from .dev.vars locally,
      // and from `npx cf workers secrets update <NAME>` when deployed.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Business data in Neon, through Hyperdrive, which keeps warm connections to
      // the step-10 branch. Query caching is off in that config: the cache goes by
      // the query and can't see which company the transaction is for.
      // The Worker holds no connection string. `npm run dev` skips Hyperdrive and
      // uses the string in .env (git-ignored): see .env.example.
      HYPERDRIVE: bindings.hyperdrive({
        id: "6db48cc523454615a66008689861584d",
      }),
      // The first enterprise company's own Neon project. src/router.ts decides which
      // company goes there, from the tenants table. Caching is off here too.
      HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
        id: "5e4fc798617042c3a0365f7e3abf58fd",
      }),
      // A short-lived copy of each company's settings, under org:<orgId>:settings
      // (src/settings.ts). Neon holds the real ones, so this can always be emptied.
      SETTINGS_CACHE: bindings.kv({
        id: "06d083381d844e708988fab597f69723",
      }),
      // Workers AI, for embeddings: @cf/baai/bge-m3 turns a question or a policy rule
      // into 1,024 numbers (src/ai.ts). The binding is the permission: no API key.
      // Workers AI has no local simulation, so `cf dev` calls the real model on
      // Cloudflare (it uses a little of the free daily allowance). The tests set
      // remoteBindings: false and the test embedder, so they never reach it.
      AI: bindings.ai({ dev: { remote: true } }),
      // Which embedder src/ai.ts uses: the real model here; the tests set "test".
      EMBEDDER: bindings.text("bge-m3"),
      // Sign-in data only (users, sessions, companies, OAuth clients); business
      // data is in Neon. These tables come from Better Auth's CLI, in ./migrations:
      //   npx cf d1 migrations apply <database-id> --dir migrations [--local]
      // (without --local it writes to the deployed database).
      DB: bindings.d1({
        name: "learn-mcp-step-10-auth",
        id: "b4b73c0b-1ad4-44cb-b3cf-25968516d01c",
      }),
    },
  },
}));
