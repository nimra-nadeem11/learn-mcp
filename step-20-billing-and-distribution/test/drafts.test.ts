import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { userState, type UserState } from "../src/user-state";
import { asRole } from "./admin";
import { addMember, callConfirmed as callTool, connect, signUp, type User } from "./helpers";
// Step 16: destructive tools ask first; callConfirmed answers yes the way a client
// without elicitation does (test/confirm.test.ts tests the asking itself).

// Step 11.4: a draft order built over several tool calls, kept in the user's own
// UserState Durable Object, and recorded in Neon by submit_draft. Every test here
// signs up its own users, so no other test file shares their objects.

async function seededUser(name: string): Promise<{ user: User; token: string }> {
  const user = await signUp(name);
  await asRole("stockroom_owner", (client) => seedCompany(client, user.personalOrgId));
  return { user, token: await connect(user) };
}

async function ok(token: string, tool: string, args: Record<string, unknown> = {}) {
  const reply = await callTool(token, tool, args);
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent;
}

async function fails(token: string, tool: string, args: Record<string, unknown> = {}): Promise<string> {
  const reply = await callTool(token, tool, args);
  expect(reply.result?.isError ?? Boolean(reply.error), JSON.stringify(reply)).toBe(true);
  return reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
}

async function ordersForDraft(orgId: string, draftId: string): Promise<number> {
  return asRole("postgres", async (c) => Number((await c.query("SELECT count(*) AS n FROM orders WHERE org_id = $1 AND draft_id = $2", [orgId, draftId])).rows[0].n));
}

describe("draft order over several messages", () => {
  // These tests share one user, who makes 19 write calls in all: under the limit of
  // 20 a minute (step 11.5). A new test here that writes needs its own user.
  let rep: { user: User; token: string };
  beforeAll(async () => {
    rep = await seededUser("Draft Builder");
  });

  it("starts with no draft", async () => {
    expect(await ok(rep.token, "view_draft")).toEqual({ draft: null });
  });

  it("builds a draft in three calls, then records it once and clears it", async () => {
    await ok(rep.token, "add_to_draft", { customer: "rehman traders" });
    await ok(rep.token, "add_to_draft", { items: [{ product: "black tea 950g", quantity: 3 }] });
    const third = await ok(rep.token, "add_to_draft", { items: [{ product: "Black Tea 950g", quantity: 2 }, { product: "Basmati Rice 5kg", quantity: 1 }] });

    // Names come back as the catalog spells them, and the same product is one line.
    expect(third.draft.customer).toBe("Rehman Traders");
    expect(third.draft.items).toEqual([
      { product: "Black Tea 950g", quantity: 5 },
      { product: "Basmati Rice 5kg", quantity: 1 },
    ]);
    expect((await ok(rep.token, "view_draft")).draft).toEqual(third.draft);

    const order = await ok(rep.token, "submit_draft");
    expect(order.alreadyRecorded).toBe(false);
    expect(order.draftKept).toBe(false);
    expect(order.customer).toBe("Rehman Traders");
    expect(order.items.map((i: { product: string; quantity: number }) => [i.product, i.quantity]).sort()).toEqual([
      ["Basmati Rice 5kg", 1],
      ["Black Tea 950g", 5],
    ]);
    expect(order.totalPkr).toBe(order.items.reduce((sum: number, i: { lineTotalPkr: number }) => sum + i.lineTotalPkr, 0));
    expect(await ordersForDraft(rep.user.personalOrgId, third.draft.draftId)).toBe(1);

    expect(await ok(rep.token, "view_draft")).toEqual({ draft: null });
  });

  it("takes a product off, and refuses to remove one that isn't there", async () => {
    await ok(rep.token, "add_to_draft", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }, { product: "Canola Oil 5L", quantity: 2 }] });
    const after = await ok(rep.token, "add_to_draft", { remove: ["canola oil 5l"] });
    expect(after.draft.items).toEqual([{ product: "Black Tea 950g", quantity: 1 }]);
    expect(await fails(rep.token, "add_to_draft", { remove: ["Mango Juice 1L"] })).toMatch(/isn't on the draft/);
    expect(await ok(rep.token, "clear_draft")).toEqual({ cleared: true });
    expect(await ok(rep.token, "clear_draft")).toEqual({ cleared: false });
  });

  it("adds nothing when a name isn't in the company's lists", async () => {
    await ok(rep.token, "add_to_draft", { items: [{ product: "Black Tea 950g", quantity: 1 }] });
    const message = await fails(rep.token, "add_to_draft", { items: [{ product: "Mango Juice 1L", quantity: 1 }, { product: "No Such Product", quantity: 1 }] });
    expect(message).toMatch(/No product called "No Such Product".*nothing was added to the draft/);
    expect((await ok(rep.token, "view_draft")).draft.items).toEqual([{ product: "Black Tea 950g", quantity: 1 }]);
    await ok(rep.token, "clear_draft");
  });

  it("won't submit a draft with no customer or no draft at all, and keeps the draft", async () => {
    expect(await fails(rep.token, "submit_draft")).toMatch(/no draft order/);
    await ok(rep.token, "add_to_draft", { items: [{ product: "Black Tea 950g", quantity: 1 }] });
    expect(await fails(rep.token, "submit_draft")).toMatch(/no customer/);
    expect((await ok(rep.token, "view_draft")).draft.items).toHaveLength(1);
    await ok(rep.token, "clear_draft");
  });

  it("keeps the draft when the order can't be saved", async () => {
    await ok(rep.token, "add_to_draft", { customer: "Rehman Traders", date: "2099-01-01", items: [{ product: "Black Tea 950g", quantity: 1 }] });
    expect(await fails(rep.token, "submit_draft")).toMatch(/in the future.*draft is still there/);
    expect((await ok(rep.token, "view_draft")).draft.date).toBe("2099-01-01");
    await ok(rep.token, "clear_draft");
  });

  it("rejects input it doesn't know, such as a price or a user", async () => {
    await fails(rep.token, "add_to_draft", { items: [{ product: "Black Tea 950g", quantity: 1, unitPricePkr: 1 }] });
    await fails(rep.token, "add_to_draft", { userId: "someone-else", items: [{ product: "Black Tea 950g", quantity: 1 }] });
    await fails(rep.token, "add_to_draft", {});
  });
});

describe("submitting the same draft twice", () => {
  it("returns the order already saved instead of recording a second one", async () => {
    const { user, token } = await seededUser("Retry Submitter");
    const built = await ok(token, "add_to_draft", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 4 }] });
    const first = await ok(token, "submit_draft");

    // The reply was "lost" and the draft is back exactly as it was (same draft ID),
    // as if the object had saved the order but never heard back: submit again.
    const stub = userState({ orgId: user.personalOrgId, userId: user.userId });
    await runInDurableObject(stub, async (object: UserState) => {
      await object.changeDraft({ customer: "Rehman Traders", add: [{ product: "Black Tea 950g", quantity: 4 }] });
    });
    await runInDurableObject(stub, (_object: UserState, state) => {
      state.storage.sql.exec("UPDATE draft SET draft_id = ? WHERE id = 1", built.draft.draftId);
    });

    const again = await ok(token, "submit_draft");
    expect(again.alreadyRecorded).toBe(true);
    expect(again.orderNo).toBe(first.orderNo);
    expect(again.totalPkr).toBe(first.totalPkr);
    expect(await ordersForDraft(user.personalOrgId, built.draft.draftId)).toBe(1);
    expect(await ok(token, "view_draft")).toEqual({ draft: null });
  });
});

describe("a draft that changes while it is being saved", () => {
  it("is kept with a new ID, so its new lines aren't lost or merged into the saved order", async () => {
    const stub = userState({ orgId: "orgDraftRace", userId: "user1" });
    await runInDurableObject(stub, async (object: UserState) => {
      const read = await object.changeDraft({ customer: "Rehman Traders", add: [{ product: "Black Tea 950g", quantity: 1 }] });
      if (!read.ok) throw new Error(read.message);
      await new Promise((resolve) => setTimeout(resolve, 5)); // so updatedAt moves on
      await object.changeDraft({ add: [{ product: "Canola Oil 5L", quantity: 2 }] });

      expect(await object.finishSubmit(read.draft)).toBe("kept-changed");
      const kept = object.viewDraft()!;
      expect(kept.draftId).not.toBe(read.draft.draftId);
      expect(kept.items).toHaveLength(2);

      expect(await object.finishSubmit(kept)).toBe("cleared");
      expect(object.viewDraft()).toBeNull();
      expect(await object.finishSubmit(kept)).toBe("gone");
    });
  });
});

describe("drafts belong to one user in one company", () => {
  it("keeps two users' drafts apart in the same company, and one user's drafts apart in two companies", async () => {
    const owner = await seededUser("Draft Owner");
    const colleague = await signUp("Draft Colleague");
    await addMember(colleague, owner.user.personalOrgId, "member");
    const colleagueInOwnersCompany = await connect(colleague, owner.user.personalOrgId);
    const colleagueAtHome = await connect(colleague, colleague.personalOrgId);
    await asRole("stockroom_owner", (client) => seedCompany(client, colleague.personalOrgId));

    await ok(owner.token, "add_to_draft", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 7 }] });
    expect(await ok(colleagueInOwnersCompany, "view_draft")).toEqual({ draft: null });

    await ok(colleagueInOwnersCompany, "add_to_draft", { items: [{ product: "Canola Oil 5L", quantity: 1 }] });
    expect(await ok(colleagueAtHome, "view_draft")).toEqual({ draft: null });
    expect((await ok(owner.token, "view_draft")).draft.items).toEqual([{ product: "Black Tea 950g", quantity: 7 }]);
  }, 20_000); // three sign-ups and three connections: slower than one test usually takes
});
