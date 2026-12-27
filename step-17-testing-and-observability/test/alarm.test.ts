import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, userState, type UserState } from "../src/user-state";

// Step 11.6: an alarm the UserState object sets for itself throws away a draft left
// untouched for 24 hours. The tests can't wait a day, so they move the draft's
// "last changed" time back, then make the alarm ring now with runDurableObjectAlarm.

const line = { product: "Black Tea 950g", quantity: 1 };

describe("the draft alarm", () => {
  it("is set 24 hours after each change, and pushed back by the next change", async () => {
    const stub = userState({ orgId: "orgAlarmSet", userId: "user1" });
    await runInDurableObject(stub, async (object: UserState, state) => {
      const first = await object.changeDraft({ customer: "Rehman Traders" });
      if (!first.ok) throw new Error(first.message);
      expect(await state.storage.getAlarm()).toBe(Date.parse(first.draft.updatedAt) + DRAFT_TTL_MS);

      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await object.changeDraft({ add: [line] });
      if (!second.ok) throw new Error(second.message);
      expect(await state.storage.getAlarm()).toBe(Date.parse(second.draft.updatedAt) + DRAFT_TTL_MS);
    });
  });

  it("throws away a draft untouched for 24 hours", async () => {
    const stub = userState({ orgId: "orgAlarmExpire", userId: "user1" });
    await runInDurableObject(stub, async (object: UserState, state) => {
      await object.changeDraft({ customer: "Rehman Traders", add: [line] });
      state.storage.sql.exec("UPDATE draft SET updated_at = ?", Date.now() - DRAFT_TTL_MS - 1000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true); // an alarm was due, and it ran
    await runInDurableObject(stub, async (object: UserState, state) => {
      expect(object.viewDraft()).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull(); // no draft, so no alarm left
    });
  });

  it("keeps a draft changed less than 24 hours ago, and rings again later", async () => {
    const stub = userState({ orgId: "orgAlarmKeep", userId: "user1" });
    const changedAt = Date.now() - 60 * 60 * 1000; // an hour ago
    await runInDurableObject(stub, async (object: UserState, state) => {
      await object.changeDraft({ customer: "Rehman Traders", add: [line] });
      state.storage.sql.exec("UPDATE draft SET updated_at = ?", changedAt);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (object: UserState, state) => {
      expect(object.viewDraft()?.items).toEqual([line]);
      expect(await state.storage.getAlarm()).toBe(changedAt + DRAFT_TTL_MS);
    });
  });

  it("is removed when the draft is cleared or submitted", async () => {
    const stub = userState({ orgId: "orgAlarmClear", userId: "user1" });
    await runInDurableObject(stub, async (object: UserState, state) => {
      await object.changeDraft({ add: [line] });
      expect(await state.storage.getAlarm()).not.toBeNull();
      await object.clearDraft();
      expect(await state.storage.getAlarm()).toBeNull();

      const draft = await object.changeDraft({ customer: "Rehman Traders", add: [line] });
      if (!draft.ok) throw new Error(draft.message);
      expect(await object.finishSubmit(draft.draft)).toBe("cleared");
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await runDurableObjectAlarm(stub)).toBe(false); // nothing left to ring
  });
});
