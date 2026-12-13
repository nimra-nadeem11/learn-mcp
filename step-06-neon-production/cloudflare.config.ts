import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Everything Cloudflare needs to know about this Worker. `cf dev`, `cf deploy`,
// the generated types and the tests all read this one file.
// `cf dev` runs in mode "development"; `cf build` and `cf deploy` in "production".
export default defineConfig((ctx) => ({
  worker: {
    // Each step deploys as its own Worker so earlier steps stay live.
    name: "learn-mcp-step-06",
    entrypoint,
    // The day this step was created, in UTC. Node.js compatibility is on by
    // default from 2026-08-04, so no nodejs_compat flag is needed.
    compatibilityDate: "2026-12-13",
    observability: { enabled: true },
    env: {
      // This server's own origin: Better Auth's issuer, and the /mcp address
      // tokens are issued for. Not a secret. The local port is in vite.config.ts.
      BETTER_AUTH_URL: bindings.text(
        ctx.mode === "development" ? "http://localhost:8790" : "https://learn-mcp-step-06.nimra-mcp.workers.dev",
      ),
      // Secrets: only their names are here. Values come from .dev.vars locally,
      // and from `npx cf workers secrets update <NAME>` when deployed.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Business data in Neon, through Hyperdrive, which keeps warm connections to
      // the step-06 branch. Query caching is off in that config: the cache goes by
      // the query and can't see which company the transaction is for.
      // The Worker holds no connection string. `npm run dev` skips Hyperdrive and
      // uses the string in .env (git-ignored): see .env.example.
      HYPERDRIVE: bindings.hyperdrive({
        id: "313921a5eaef4a22be3820717a34785a",
      }),
      // Sign-in data only (users, sessions, companies, OAuth clients); business
      // data is in Neon. These tables come from Better Auth's CLI, in ./migrations:
      //   npx cf d1 migrations apply <database-id> --dir migrations [--local]
      // (without --local it writes to the deployed database).
      DB: bindings.d1({
        name: "learn-mcp-step-06-auth",
        id: "b8ce4aa5-ca75-4c3f-9ebb-17e996abfdcb",
      }),
    },
  },
}));
