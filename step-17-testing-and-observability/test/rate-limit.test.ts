import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { WRITE_LIMIT, WRITE_WINDOW_MS, userState, type UserState } from "../src/user-state";
import { callConfirmed, callTool, connect, signUp } from "./helpers";

// Step 11.5: at most 20 write-tool calls per user per company per minute, kept in
// the user's UserState object. Each test uses its own user, so no other test's
// calls count against it.

describe("the write rate limit", () => {
  it("lets exactly 20 of 25 truly simultaneous calls through", async () => {
    const stub = userState({ orgId: "orgLimitBurst", userId: "user1" });
    // All 25 are sent before any answer comes back. The object still takes them
    // one at a time, so the count can't be read stale by two of them.
    const answers = await Promise.all(Array.from({ length: 25 }, () => stub.takeWriteCall()));
    expect(answers.filter((a) => a.allowed)).toHaveLength(WRITE_LIMIT);
    expect(answers.filter((a) => !a.allowed)).toHaveLength(5);
  });

  it("frees a slot when the oldest call is a minute old (a sliding window)", async () => {
    const stub = userState({ orgId: "orgLimitWindow", userId: "user1" });
    await runInDurableObject(stub, (object: UserState) => {
      const start = 1_000_000;
      // One call at the start, then 19 more ten seconds later: 20 in the window.
      expect(object.takeWriteCall(start)).toEqual({ allowed: true, remaining: 19 });
      for (let i = 0; i < 19; i++) expect(object.takeWriteCall(start + 10_000).allowed).toBe(true);

      // The 21st, 30 seconds in, is refused until the first call turns a minute old.
      const refused = object.takeWriteCall(start + 30_000);
      expect(refused).toEqual({ allowed: false, retryAfterSeconds: 30, retryAt: new Date(start + WRITE_WINDOW_MS).toISOString() });

      // Just after that, exactly one slot is free; the other 19 are still in the window.
      expect(object.takeWriteCall(start + WRITE_WINDOW_MS + 1).allowed).toBe(true);
      expect(object.takeWriteCall(start + WRITE_WINDOW_MS + 2).allowed).toBe(false);

      // Refused calls aren't counted, so waiting is enough: a minute after the 19, all clear.
      expect(object.takeWriteCall(start + 10_000 + WRITE_WINDOW_MS + 1)).toEqual({ allowed: true, remaining: 18 });
    });
  });

  it("counts each user in each company on their own", async () => {
    const a = userState({ orgId: "orgLimitA", userId: "sameUser" });
    const b = userState({ orgId: "orgLimitB", userId: "sameUser" });
    await Promise.all(Array.from({ length: WRITE_LIMIT }, () => a.takeWriteCall()));
    expect((await a.takeWriteCall()).allowed).toBe(false);
    expect((await b.takeWriteCall()).allowed).toBe(true);
  });

  it("stops the 21st write tool call with an error that says when to try again, and keeps reads working", async () => {
    const user = await signUp("Busy Script");
    const token = await connect(user);
    // submit_draft is a write tool that, with no draft, never reaches Neon, so the test
    // stays fast. (Step 16: clear_draft now asks for confirmation first, and with no
    // draft it answers at once, so it no longer counts as a change.) Each allowed call
    // answers "no draft"; each refused one says the limit was reached.
    const replies = await Promise.all(Array.from({ length: 25 }, () => callTool(token, "submit_draft", {})));
    const refused = replies.filter((r) => /Rate limit reached/.test(r.result.content[0].text));
    expect(replies.length - refused.length).toBe(WRITE_LIMIT);
    expect(refused).toHaveLength(5);
    const text = refused[0].result.content[0].text as string;
    expect(text).toMatch(/Rate limit reached: you have made 20 changes in the last minute/);
    expect(text).toMatch(/Nothing was changed by this submit_draft call/);
    expect(text).toMatch(/Wait \d+ seconds \(until \d\d:\d\d:\d\d UTC\), then try it again; calls before then will be refused/);

    // Every other write tool is refused too, before it does anything...
    const order = await callTool(token, "create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }] });
    expect(order.result.content[0].text).toMatch(/Rate limit reached.*create_order/);
    // Step 16: a confirmed tool asks first (asking isn't counted), then the confirmed call is limited.
    const admin = await callConfirmed(token, "update_company_settings", { fiscalYearStartMonth: 7 });
    expect(admin.result.content[0].text).toMatch(/Rate limit reached.*update_company_settings/);
    // ...while tools that only read are not limited.
    const read = await callTool(token, "view_draft", {});
    expect(read.result.isError).toBeFalsy();
    // 25 calls at once plus three more: past 5 seconds on a busy laptop.
  }, 20_000);
});
