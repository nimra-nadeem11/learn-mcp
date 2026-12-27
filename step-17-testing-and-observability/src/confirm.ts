import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { toolError } from "./tool-errors";

// Step 16: confirmations for destructive or irreversible tools (book: field guide F8).
//
// The server is stateless, so it can't remember "this user was asked". Instead it
// hands the question's context to the client as `requestState`, sealed with an HMAC,
// and checks the seal when the client retries with the user's answer:
//
//   1st call   -> input_required: a form (elicitation) that says exactly what will
//                 happen and asks the user to type a word, plus the sealed state.
//   2nd call   -> the same call, with the user's answer and the state echoed back.
//                 The SDK checks the seal BEFORE the tool runs (requestState.verify
//                 below); the tool then checks the state names this tool and these
//                 arguments, and that the typed word matches.
//
// Clients without elicitation get the two-call fallback: the 1st call returns a
// summary and a sealed confirmationToken (no change made); the 2nd call must send it
// back. The same seal and the same checks apply.
//
// What is sealed, and where:
//   in the payload (signed, readable by the client, never secret):
//     tool       the tool name
//     args       SHA-256 of the call's arguments (without confirmationToken)
//   in the bind (an HMAC tag of it, never the raw values):
//     "stockroom.confirm", the company ID and the user ID
//   added by the codec: the expiry (5 minutes) and the MAC over all of it.
// So a state from another company or user fails the bind; a changed tool or argument
// fails our payload check; an old one fails the expiry; an edited one fails the MAC.

/** How long a confirmation stays valid. Short: a person answers within minutes. */
export const CONFIRM_TTL_SECONDS = 300;

export interface ConfirmationState {
  tool: string;
  args: string;
}

/**
 * The codec for this request's caller. Built per request (createServer runs per
 * request) so the bind can close over the verified company and user. The key is the
 * REQUEST_STATE_SECRET Worker secret, at least 32 bytes.
 */
export function confirmationCodec(tenant: Pick<TenantContext, "orgId" | "userId">, key: string): RequestStateCodec<ConfirmationState> {
  return createRequestStateCodec<ConfirmationState>({
    key,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    // EXACTLY what is bound. "\0" separates the parts so no two different
    // (company, user) pairs can make the same string.
    bind: () => ["stockroom.confirm", tenant.orgId, tenant.userId].join("\0"),
  });
}

/** Arguments with their keys sorted, so the same call always hashes the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

export async function argumentsHash(args: Record<string, unknown>): Promise<string> {
  const { confirmationToken: _, ...rest } = args;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(rest))));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Does the client say it can show a form? (Its per-request capabilities, 2026-07-28.) */
export function clientCanElicit(ctx: ServerContext, mcp: McpServer): boolean {
  const envelope = (ctx.mcpReq as { envelope?: Record<string, unknown> }).envelope;
  const perRequest = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown } } | undefined;
  // An older (2025) client declared its capabilities once, when it connected.
  const elicitation = perRequest ? perRequest.elicitation : mcp.server.getClientCapabilities()?.elicitation;
  if (!elicitation) return false;
  // { } on its own means form mode; { url: {} } alone means links only.
  const modes = elicitation as { form?: unknown; url?: unknown };
  return modes.form !== undefined || modes.url === undefined;
}

/** The input every confirmed tool adds to its schema, for the two-call fallback. */
export const confirmationTokenInput = z
  .string()
  .min(10)
  .max(2000)
  .optional()
  .describe(
    "Only for apps that can't show a confirmation form: the confirmationToken a first call of this same tool returned. First show the user what will happen and get their clear yes; never fill this in on your own. Leave out on the first call.",
  );

const answerSchema = z.object({
  confirmText: z.string().max(254).describe("Type the word shown above, exactly, to confirm."),
});

/** What createServer gives every tool module that has destructive tools. */
export interface ConfirmDeps {
  codec: RequestStateCodec<ConfirmationState>;
  mcp: McpServer;
}

export interface Confirmation {
  tenant: TenantContext;
  ctx: ServerContext;
  mcp: McpServer;
  codec: RequestStateCodec<ConfirmationState>;
  tool: string;
  args: Record<string, unknown>;
  /** What will happen, in one or two plain sentences, for the user. */
  summary: string;
  /** What the user must type: a word such as CLEAR, or a name such as an email. */
  typeToConfirm: string;
}

/** Words compare without case or outer spaces; an email is case-insensitive too. */
function sameWord(typed: string, expected: string): boolean {
  return typed.trim().toLowerCase() === expected.trim().toLowerCase();
}

function refused(tool: string, tenant: TenantContext, reason: string, text: string): CallToolResult {
  console.warn(JSON.stringify({ event: "confirmation_refused", requestId: tenant.requestId, tool, orgId: tenant.orgId, userId: tenant.userId, reason }));
  return toolError(`${text} Nothing was changed.`);
}

/**
 * Call at the top of a destructive tool, after the rate limit and role checks.
 * Returns undefined when the user has confirmed this exact call: go ahead.
 * Otherwise returns what the tool must answer: a form (input_required), the
 * fallback's confirmation token, or a refusal.
 */
export async function confirmFirst(c: Confirmation): Promise<CallToolResult | InputRequiredResult | undefined> {
  const argsHash = await argumentsHash(c.args);
  const stateMatches = (s: ConfirmationState | undefined) => s?.tool === c.tool && s.args === argsHash;

  // A retry after the form. The SDK has already checked the seal, the bind and the
  // expiry (requestState.verify); a bad one never reaches this line.
  const state = c.ctx.mcpReq.requestState<ConfirmationState>();
  if (state !== undefined) {
    if (typeof state !== "object" || !stateMatches(state)) {
      return refused(c.tool, c.tenant, "state_mismatch", `This confirmation was given for a different ${c.tool} call. Ask again with the call you want to make.`);
    }
    const answer = inputResponse(c.ctx.mcpReq.inputResponses, "confirm");
    if (answer.kind !== "elicit") return askWithForm(c, argsHash);
    if (answer.action !== "accept") {
      return refused(c.tool, c.tenant, `user_${answer.action}`, "The user did not confirm, so the action was stopped.");
    }
    const parsed = answerSchema.safeParse(answer.content ?? {});
    if (!parsed.success || !sameWord(parsed.data.confirmText, c.typeToConfirm)) {
      return refused(c.tool, c.tenant, "wrong_text", `The confirmation text didn't match "${c.typeToConfirm}".`);
    }
    return undefined;
  }

  // The fallback's second call: the token is checked the same way, by hand.
  const token = c.args.confirmationToken;
  if (typeof token === "string") {
    let verified: ConfirmationState;
    try {
      verified = await c.codec.verify(token, c.ctx);
    } catch (error) {
      // The codec's reason: malformed, mac, expired or bind (another company or user).
      const reason = (error as Error).message;
      const text =
        reason === "expired"
          ? `That confirmationToken has expired (they last ${CONFIRM_TTL_SECONDS / 60} minutes). Call ${c.tool} again without it to get a new one, and confirm with the user again.`
          : `That confirmationToken is not valid for you and this call. Call ${c.tool} again without it to get a new one.`;
      return refused(c.tool, c.tenant, reason, text);
    }
    if (!stateMatches(verified)) {
      return refused(c.tool, c.tenant, "state_mismatch", `That confirmationToken was given for a different ${c.tool} call. Call ${c.tool} again without it, with the arguments you want.`);
    }
    return undefined;
  }

  // First call.
  if (clientCanElicit(c.ctx, c.mcp)) return askWithForm(c, argsHash);
  const sealed = await c.codec.mint({ tool: c.tool, args: argsHash }, c.ctx);
  return {
    // Not an error in the user's terms, but nothing has happened yet, and the tool's
    // normal result shape doesn't apply, so it is sent as a tool message the model reads.
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Confirmation needed, nothing has been changed yet. ${c.summary} ` +
          `Show the user exactly that and ask them to confirm. Only if they clearly say yes, call ${c.tool} again with the same arguments and confirmationToken "${sealed}". ` +
          `The token works only for this user, this call and these arguments, for ${CONFIRM_TTL_SECONDS / 60} minutes.`,
      },
    ],
  };
}

async function askWithForm(c: Confirmation, argsHash: string): Promise<InputRequiredResult> {
  return inputRequired({
    inputRequests: {
      confirm: inputRequired.elicit({
        mode: "form",
        message: `${c.summary} To confirm, type ${c.typeToConfirm} below.`,
        requestedSchema: answerSchema,
      }),
    },
    requestState: await c.codec.mint({ tool: c.tool, args: argsHash }, c.ctx),
  });
}
