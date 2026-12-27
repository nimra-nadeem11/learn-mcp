import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { ALL_SCOPES } from "./scopes";

// Better Auth is this server's sign-in (OAuth) server. Its data (users,
// sessions, companies, members, OAuth clients and consents) lives in the D1
// database; business data never does.
//
// This file has NO Cloudflare imports on purpose: the Worker passes in its D1
// database (src/index.ts), and Better Auth's CLI passes an in-memory SQLite
// database (auth.cli.ts) so `npx auth generate` can write the D1 migrations.

export interface AuthConfig {
  /** D1 in the Worker, an in-memory SQLite database for the CLI. */
  database: BetterAuthOptions["database"];
  /** The Worker's origin, such as https://learn-mcp-step-16.<you>.workers.dev */
  baseURL: string;
  /** BETTER_AUTH_SECRET: signs cookies and the OAuth query. Never commit it. */
  secret: string;
}

/** The roles a member of a company can have in this server. */
export const ROLES = ["admin", "member"] as const;

/** The MCP endpoint's address: tokens are issued for exactly this resource. */
export function mcpResourceUrl(baseURL: string): string {
  return `${baseURL.replace(/\/$/, "")}/mcp`;
}

type Membership = { organizationId: string; role: string };

// The few pieces of the auth instance the hooks below need. They run after the
// instance exists, so they reach it through `getAuth` instead of importing it.
interface AuthHandle {
  api: { createOrganization(input: { body: { name: string; slug: string; userId: string } }): Promise<unknown> };
  $context: Promise<{
    adapter: {
      findMany<T>(input: { model: string; where?: { field: string; value: string }[] }): Promise<T[]>;
    };
  }>;
}

async function membershipsOf(auth: AuthHandle, userId: string): Promise<Membership[]> {
  const { adapter } = await auth.$context;
  return adapter.findMany<Membership>({ model: "member", where: [{ field: "userId", value: userId }] });
}

/**
 * The company a connection is for: the user's active company if they belong to
 * it, otherwise their only company. Returns null when that is not clear (no
 * company, or several and none chosen yet).
 */
function chosenCompany(memberships: Membership[], activeOrganizationId: unknown): string | null {
  const active = memberships.find((m) => m.organizationId === activeOrganizationId);
  if (active) return active.organizationId;
  return memberships.length === 1 ? memberships[0]!.organizationId : null;
}

/** The longest display name we keep. */
export const NAME_MAX = 100;

/**
 * A display name, trimmed, or a 400 error. Control characters (new lines, tabs,
 * escape codes) are refused: they let a name pretend to be several lines of a tool
 * result. The name is still only data (src/untrusted.ts quotes it).
 */
export function checkedName(name: unknown): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.length < 1 || trimmed.length > NAME_MAX || /\p{Cc}/u.test(trimmed)) {
    throw new APIError("BAD_REQUEST", { message: `A name must be 1 to ${NAME_MAX} characters, on one line.` });
  }
  return trimmed;
}

export function createAuth(config: AuthConfig) {
  let handle: AuthHandle | undefined;
  const getAuth = (): AuthHandle => {
    if (!handle) throw new Error("Better Auth is not ready yet");
    return handle;
  };

  const options = {
    appName: "Stockroom",
    baseURL: config.baseURL,
    secret: config.secret,
    database: config.database,
    // Sign-in with email and password (choice 1A). Company SSO comes later.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // Rate limits are counted in D1, not in this Worker copy's memory, so they
    // hold across every copy of the Worker.
    rateLimit: { enabled: true, storage: "database" },
    // Count limits per visitor. Cloudflare puts the visitor's IP address in
    // cf-connecting-ip; without this, every visitor shares one counter, so one
    // noisy client could lock everyone else out of signing in.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    telemetry: { enabled: false },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys (JWKS), so
      // /mcp can check a token's signature without a database lookup.
      jwt(),

      // Companies (tenants), their members and roles. A user's first sign-in
      // creates a personal company where they are admin (see databaseHooks).
      // Users can't create more companies themselves in this step. They join another
      // one by accepting an invitation on /invitations (src/pages.ts).
      organization({
        creatorRole: "admin",
        allowUserToCreateOrganization: false,
        // Closing a company has to reach Neon and KV too, so it is the operator's job.
        disableOrganizationDeletion: true,
        // Anyone can sign up with anyone's address, so an unverified one proves nothing.
        // This server sends no email: see "Invitation limit" in TENANCY.md.
        requireEmailVerificationOnInvitation: true,
      }),

      // The OAuth 2.1 server for MCP. It serves the discovery documents, the
      // /oauth2/authorize, /oauth2/token and /oauth2/consent endpoints, and
      // binds every token to our /mcp address (its audience).
      mcp({
        resource: mcpResourceUrl(config.baseURL),
        // Step 16: the scopes a token can carry (src/scopes.ts). A client asks for them
        // at sign-in; the consent page shows them; /mcp and each tool check them.
        scopes: [...ALL_SCOPES],
        // Our own small HTML pages (src/pages.ts).
        loginPage: "/login",
        consentPage: "/consent",
        // Dynamic Client Registration: deprecated in the 2026-07-28 spec but
        // still allowed, as a fallback for clients that don't use CIMD yet.
        // Open registration is safe enough here because a registered client
        // still needs a signed-in user to approve it on the consent page.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // After sign-in, decide which company this connection is for.
        postLogin: {
          page: "/select-company",
          // Show the company picker only to someone in several companies.
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await membershipsOf(getAuth(), user.id);
            if (memberships.length <= 1) return false;
            // Coming back from the picker: accept only a company they belong to.
            if (isContinuation && chosenCompany(memberships, session.activeOrganizationId)) return false;
            return true;
          },
          // The consent (and so the token) is tied to the chosen company.
          consentReferenceId: async ({ user, session }) => {
            const orgId = chosenCompany(await membershipsOf(getAuth(), user.id), session.activeOrganizationId);
            if (!orgId) throw new Error("No company chosen for this connection");
            return orgId;
          },
        },
        // Put that company in the access token. /mcp reads it from the
        // verified token, never from anything the model sends.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the client's ID is a URL to a JSON file
      // that describes it (ChatGPT: https://chatgpt.com/oauth/client.json).
      // The 2026-07-28 spec prefers this to Dynamic Client Registration.
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],

    databaseHooks: {
      user: {
        create: {
          // Step 16: a display name is text anyone can choose, and it is shown to the
          // model (list_company_members) and on pages. Keep it short and printable.
          before: async (user) => ({ data: { ...user, name: checkedName(user.name) } }),
          // Every user belongs to a company: their first sign-up creates a
          // personal company with them as its admin.
          after: async (user) => {
            await getAuth().api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
        update: {
          before: async (user) => (typeof user.name === "string" ? { data: { ...user, name: checkedName(user.name) } } : { data: user }),
        },
      },
      session: {
        create: {
          // Start each new session in the user's company, if they have one.
          before: async (session) => {
            if (session.activeOrganizationId) return;
            const memberships = await membershipsOf(getAuth(), session.userId);
            const first = memberships[0];
            if (first) return { data: { ...session, activeOrganizationId: first.organizationId } };
          },
        },
      },
    },
  } satisfies BetterAuthOptions;

  const auth = betterAuth(options);
  handle = auth;
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
