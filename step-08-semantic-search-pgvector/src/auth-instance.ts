import { env } from "cloudflare:workers";
import { createAuth, type Auth } from "./auth";

// Built ONCE per Worker copy, on its first request (not at startup: Better Auth
// reads D1 when it starts, and a Worker may not do I/O outside a request).
// It holds no request or user data; Better Auth keeps everything in D1.
let instance: Auth | undefined;

export function getAuth(): Auth {
  instance ??= createAuth({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET });
  return instance;
}
