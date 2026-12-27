import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { catalogNames, createOrder, createOrderOutput } from "./orders";
import { publishAfterCommit } from "./events";
import { forTenant } from "./router";
import type { TenantContext } from "./tenant";
import { RecoverableError, toolError, toolFailure } from "./tool-errors";
import { NEEDS_WRITE } from "./scopes";
import { confirmFirst, confirmationTokenInput, type ConfirmDeps } from "./confirm";
import { overWriteLimit } from "./rate-limit";
import { DRAFT_MAX_LINES, DRAFT_MAX_QUANTITY, userState, type Draft } from "./user-state";

// Step 11: a draft order built over several messages. The draft lives in the
// user's own UserState Durable Object (src/user-state.ts), found by the verified
// company and user, so it survives between messages, whichever copy of the Worker
// answers, and in any chat or client the same user signs in from. Nothing here
// takes a user or company ID. submit_draft is the only tool that writes to Neon,
// through the same createOrder as create_order.

const productName = z.string().trim().min(1).max(100);

const addToDraftInput = z
  .strictObject({
    customer: z.string().trim().min(1).max(100).optional().describe("The customer's full name, as in the company's customer list. Sets or changes the draft's customer."),
    date: z.iso.date().optional().describe("The order date, YYYY-MM-DD, today or earlier. Leave out for today."),
    items: z
      .array(
        z.strictObject({
          product: productName.describe("The product's full name, as in the catalog, for example Black Tea 950g."),
          quantity: z.number().int().min(1).max(DRAFT_MAX_QUANTITY).describe(`Units to ADD, 1 to ${DRAFT_MAX_QUANTITY}. A product already on the draft gets these added to its quantity.`),
        }),
      )
      .min(1)
      .max(DRAFT_MAX_LINES)
      .optional()
      .describe("Products to add to the draft."),
    remove: z.array(productName).min(1).max(DRAFT_MAX_LINES).optional().describe("Products to take off the draft completely, by name."),
  })
  .refine((v) => v.customer !== undefined || v.date !== undefined || v.items !== undefined || v.remove !== undefined, {
    message: "Give at least one of customer, date, items or remove.",
  });

const noInput = z.strictObject({});
const clearInput = z.strictObject({ confirmationToken: confirmationTokenInput });

const draftSchema = z.object({
  draftId: z.string().describe("The draft's ID. The order saved from it keeps this ID, so it is never saved twice."),
  // z.union with z.null(), not .nullable(): some clients refuse a JSON Schema "type" list.
  customer: z.union([z.string().describe("The customer's name"), z.null().describe("Not chosen yet")]),
  date: z.union([z.string().describe("The order date, YYYY-MM-DD"), z.null().describe("Today, when submitted")]),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  updatedAt: z.string().describe("When the draft last changed, as an ISO time."),
});
const draftOutput = z.object({ draft: z.union([draftSchema.describe("The user's draft order"), z.null().describe("The user has no draft order")]) });
const clearOutput = z.object({ cleared: z.boolean().describe("True if there was a draft and it was thrown away.") });
const submitOutput = createOrderOutput.extend({
  alreadyRecorded: z.boolean().describe("True if this draft had already been saved by an earlier call: this is that order, and no second one was made."),
  draftKept: z.boolean().describe("True if the draft changed while it was being saved, so it was kept, with a new ID, for the user to review."),
});

// add_to_draft changes only the user's own draft, never business data, and adding
// twice adds twice, so it is not idempotent. clear_draft throws the draft away
// (destructive) and a second call changes nothing (idempotent). submit_draft adds an
// order but never twice for one draft, so it is idempotent and not destructive.
const CHANGES_DRAFT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const CLEARS_DRAFT = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
const SUBMITS_DRAFT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** The draft as a few lines of text, for the summary next to the structured result. */
function describeDraft(draft: Draft): string {
  const lines = draft.items.length === 0 ? ["(no products yet)"] : draft.items.map((i) => `- ${i.quantity} x ${i.product}`);
  return [`Customer: ${draft.customer ?? "(not chosen yet)"}`, `Date: ${draft.date ?? "today"}`, ...lines].join("\n");
}

export function registerDraftTools(server: McpServer, tenant: TenantContext, deps: ConfirmDeps): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Builds the user's draft order over several messages: sets or changes the customer or date, adds units of products, or removes products. Use this when the user is putting an order together step by step, or says 'add', 'also', 'take off'. Nothing is recorded until submit_draft. Names are checked against the company's lists; use find_products first if you aren't sure of a product's exact name. Each call adds units again, so don't repeat a call that succeeded. If the user gives the whole order at once, create_order is simpler.",
      inputSchema: addToDraftInput,
      outputSchema: draftOutput,
      annotations: CHANGES_DRAFT,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ customer, date, items, remove }) => {
      const limited = await overWriteLimit(tenant, "add_to_draft");
      if (limited) return limited;
      try {
        // Check every name in Neon first, so the draft only ever holds names the company has.
        const named = await forTenant(tenant, (tx) => catalogNames(tx, tenant.orgId, customer ?? null, (items ?? []).map((i) => i.product)));
        const add = items?.map((item, i) => ({ product: named.products[i]!, quantity: item.quantity }));
        const result = await userState(tenant).changeDraft({ customer: named.customer ?? undefined, date, add, remove });
        if (!result.ok) return toolError(result.message);
        return { content: [{ type: "text", text: `Draft updated. Nothing is recorded until submit_draft.\n${describeDraft(result.draft)}` }], structuredContent: { draft: result.draft } };
      } catch (error) {
        return toolFailure("add_to_draft", tenant, error);
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "Show the draft order",
      description: "Shows the user's draft order: its customer, date and products. Use this before submitting, or when the user asks what is on their order so far. It changes nothing. Call it every time the user asks; don't answer from earlier messages, because the draft may have changed since.",
      inputSchema: noInput,
      outputSchema: draftOutput,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const draft = await userState(tenant).viewDraft();
        const text = draft ? describeDraft(draft) : "There is no draft order. Use add_to_draft to start one.";
        return { content: [{ type: "text", text }], structuredContent: { draft } };
      } catch (error) {
        return toolFailure("view_draft", tenant, error);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Throw away the draft order",
      description: "Throws away the user's whole draft order without recording it. Use this only when the user clearly asks to cancel or start over. To take off one product, use add_to_draft with remove instead.",
      inputSchema: clearInput,
      outputSchema: clearOutput,
      annotations: CLEARS_DRAFT,
      scopeChallenge: NEEDS_WRITE,
    },
    async (input, ctx) => {
      // Step 16: the draft can't be brought back, so the user confirms (only if there is one).
      const draft = await userState(tenant).viewDraft();
      if (!draft) return { content: [{ type: "text", text: "There was no draft order to throw away." }], structuredContent: { cleared: false } };
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "clear_draft", args: input,
        summary: `This throws away your whole draft order (${draft.customer ?? "no customer yet"}, ${draft.items.length} product line(s)) without recording it. It can't be brought back.`,
        typeToConfirm: "CLEAR",
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "clear_draft");
      if (limited) return limited;
      try {
        const cleared = await userState(tenant).clearDraft();
        return { content: [{ type: "text", text: cleared ? "The draft order was thrown away. Nothing was recorded." : "There was no draft order to throw away." }], structuredContent: { cleared } };
      } catch (error) {
        return toolFailure("clear_draft", tenant, error);
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Record the draft order",
      description:
        "Records the user's draft order as a real order, with prices from the company's catalog, then clears the draft. Use this when the user confirms the draft is ready; show it with view_draft first if they haven't seen it. A draft is never recorded twice: if a call's answer was lost, calling again returns the same order.",
      inputSchema: noInput,
      outputSchema: submitOutput,
      annotations: SUBMITS_DRAFT,
      scopeChallenge: NEEDS_WRITE,
    },
    async () => {
      const limited = await overWriteLimit(tenant, "submit_draft");
      if (limited) return limited;
      try {
        const state = userState(tenant);
        const draft = await state.viewDraft();
        if (!draft) return toolError("There is no draft order to submit. Use add_to_draft to build one first.");
        if (!draft.customer) return toolError("The draft has no customer yet, so nothing was recorded. Ask the user which customer it is for, then use add_to_draft with customer.");
        if (draft.items.length === 0) return toolError("The draft has no products yet, so nothing was recorded. Use add_to_draft with items first.");

        const { eventIds, ...order } = await forTenant(tenant, (tx) =>
          createOrder(tx, tenant.orgId, { customer: draft.customer!, date: draft.date, items: draft.items, draftId: draft.draftId, cause: tenant }),
        );
        // Step 15: committed, so its events can go out (through the queue, never inline).
        if (eventIds.length > 0) await publishAfterCommit(tenant);
        // Only now, with the order saved, is the draft cleared.
        const finished = await state.finishSubmit(draft);
        const draftKept = finished === "kept-changed";

        const lines = order.items.map((i) => `- ${i.quantity} x ${i.product} at ${i.unitPricePkr.toLocaleString("en-US")} PKR`);
        const head = order.alreadyRecorded ? `This draft was already recorded as order ${order.orderNo}; no second order was made.` : `Order ${order.orderNo} recorded for ${order.customer} on ${order.date}.`;
        const tail = draftKept ? "The draft changed while it was being saved, so those changes were kept as a new draft. Show it with view_draft." : "The draft is cleared.";
        const text = [head, ...lines, `Total: ${order.totalPkr.toLocaleString("en-US")} PKR`, tail].join("\n");
        return { content: [{ type: "text", text }], structuredContent: { ...order, draftKept } };
      } catch (error) {
        if (error instanceof RecoverableError) return toolError(`${error.message} The draft is still there; fix it with add_to_draft and submit again.`);
        return toolFailure("submit_draft", tenant, error);
      }
    },
  );
}
