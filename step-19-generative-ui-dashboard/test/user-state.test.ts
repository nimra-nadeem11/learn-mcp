import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { userState } from "../src/user-state";

// Step 11.3: each signed-in user gets their own UserState object, named from the
// verified company and user (org:<orgId>:user:<userId>), never from tool input.
// These tests use their own made-up IDs, so no other test file shares an object.

describe("UserState naming", () => {
  it("names the object from the company and the user", () => {
    expect(tenantObjectName({ orgId: "orgNamingA", userId: "user1" })).toBe("org:orgNamingA:user:user1");
  });

  it("gives the same user in two companies two different objects", async () => {
    const inA = userState({ orgId: "orgNamingA", userId: "sameUser" });
    const inB = userState({ orgId: "orgNamingB", userId: "sameUser" });
    expect(inA.id.equals(inB.id)).toBe(false);

    // Write in A's object, then look in B's: B must not see it.
    await runInDurableObject(inA, async (_object, state) => {
      state.storage.sql.exec("CREATE TABLE IF NOT EXISTS probe (v TEXT)");
      state.storage.sql.exec("INSERT INTO probe (v) VALUES ('written in company A')");
    });
    const seenInB = await runInDurableObject(inB, async (_object, state) => {
      const exists = state.storage.sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE name = 'probe'").one().n;
      return exists === 0 ? [] : state.storage.sql.exec("SELECT v FROM probe").toArray();
    });
    expect(seenInB).toEqual([]);
  });

  it("reaches the same object again for the same company and user", async () => {
    const first = userState({ orgId: "orgNamingC", userId: "user1" });
    const again = userState({ orgId: "orgNamingC", userId: "user1" });
    expect(first.id.equals(again.id)).toBe(true);
    expect(first.id.equals(exports.UserState.idFromName("org:orgNamingC:user:user1"))).toBe(true);
  });

  it("refuses IDs that could make two different names look the same", () => {
    // Company "a" with user "b:user:c" must not collide with company "a:b".
    expect(() => userState({ orgId: "a", userId: "b:user:c" })).toThrow();
    expect(() => userState({ orgId: "a:b", userId: "c" })).toThrow();
  });
});
