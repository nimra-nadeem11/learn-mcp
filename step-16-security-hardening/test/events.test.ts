import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { deliverCompanyEvents, EVENTS_EXTENSION, sweepOutbox } from "../src/events";
import { forTenant } from "../src/router";
import { userState } from "../src/user-state";
import { sign } from "../src/webhook";
import { asRole, setCompany } from "./admin";
import { addMember, callConfirmed as callTool, connect, removeMember, rpc, signUp, type User } from "./helpers";
// Step 16: destructive tools ask first; callConfirmed answers yes the way a client
// without elicitation does (test/confirm.test.ts tests the asking itself).

// Step 15: business events (io.modelcontextprotocol/events). The tests go through
// /mcp with real sign-in, as a client that supports the extension would, and use a
// stand-in webhook receiver (test/support/webhook-sink.js) instead of the internet.

const SINK = "https://hooks.stockroom-test.com";
/** A client-made signing secret: whsec_ and base64 of 32 random bytes. */
const newSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

interface Received {
  headers: Record<string, string>;
  body: string;
}

/** What the stand-in receiver got at this path, verification requests left out. */
async function received(path: string): Promise<Received[]> {
  const all = (await (await env.WEBHOOK_SINK.fetch(`${SINK}/__received?path=${encodeURIComponent(path)}`)).json()) as Received[];
  return all.filter((r) => !r.body.includes('"type":"verification"'));
}

/** Waits for the queue consumer to deliver `count` events to this path. */
async function waitForDeliveries(path: string, count: number, seconds = 20): Promise<Received[]> {
  for (let i = 0; i < seconds * 4; i++) {
    const got = await received(path);
    if (got.length >= count) return got;
    await new Promise((r) => setTimeout(r, 250));
  }
  return received(path);
}

async function seededAdmin(name: string): Promise<{ user: User; token: string }> {
  const user = await signUp(name);
  await asRole("stockroom_owner", (client) => seedCompany(client, user.personalOrgId));
  return { user, token: await connect(user) };
}

const order = (token: string, date: string, quantity = 1) =>
  callTool(token, "create_order", { customer: "Rehman Traders", date, items: [{ product: "Black Tea 950g", quantity }] });

const subscribe = (token: string, name: string, path: string, secret = newSecret()) =>
  rpc(token, "events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url: `${SINK}${path}`, secret }, cursor: null });

/** The company's outbox, read as the company (row-level security on). */
const outbox = (orgId: string) =>
  forTenant({ orgId, database: "HYPERDRIVE" }, async (tx) =>
    (await tx.query<{ event_id: string; name: string; data: Record<string, unknown>; published: boolean }>(
      "SELECT event_id, name, data, published_at IS NOT NULL AS published FROM event_outbox WHERE org_id = $1 ORDER BY seq",
      [orgId],
    )).rows,
  );

let a: { user: User; token: string };
let b: { user: User; token: string };

beforeAll(async () => {
  a = await seededAdmin("events-a");
  b = await seededAdmin("events-b");
});

describe("the Events extension", { timeout: 40_000 }, () => {
  it("is advertised in server/discover, and events/list describes the two events", async () => {
    const discover = await rpc(a.token, "server/discover", {});
    expect(discover.result.capabilities.extensions[EVENTS_EXTENSION]).toEqual({});
    const { result } = await rpc(a.token, "events/list", {});
    expect(result.events.map((e: { name: string }) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of result.events) {
      expect(e.delivery).toEqual(["poll", "webhook"]);
      expect(e.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(e.payloadSchema.type).toBe("object");
    }
  });

  it("answers an unknown event with NotFound (-32023)", async () => {
    const reply = await rpc(a.token, "events/poll", { name: "order.deleted", arguments: {}, cursor: null });
    expect(reply.error.code).toBe(-32023);
  });
});

describe("order.created", { timeout: 40_000 }, () => {
  it("is written to the outbox with the order, small and without personal data, and published", async () => {
    const reply = await order(a.token, "2026-12-05", 2);
    expect(reply.result.isError).toBeFalsy();
    const orderNo = reply.result.structuredContent.orderNo;
    // The tool's answer carries no internal event IDs.
    expect(reply.result.structuredContent.eventIds).toBeUndefined();

    const rows = await outbox(a.user.personalOrgId);
    const created = rows.find((r) => r.name === "order.created" && r.data.orderNo === orderNo)!;
    expect(created.data).toEqual({ orderNo, date: "2026-12-05", customer: "Rehman Traders", totalPkr: reply.result.structuredContent.totalPkr });
    expect(JSON.stringify(created.data)).not.toMatch(/@|email|phone|address|city/i);

    // The queue consumer marks it published (there are no subscribers yet).
    for (let i = 0; i < 80 && !(await outbox(a.user.personalOrgId)).find((r) => r.event_id === created.event_id)!.published; i++) await new Promise((r) => setTimeout(r, 250));
    expect((await outbox(a.user.personalOrgId)).find((r) => r.event_id === created.event_id)!.published).toBe(true);
  });

  it("is returned by events/poll after a cursor, and by list_recent_events with next steps", async () => {
    const start = await rpc(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    expect(start.result).toMatchObject({ resultType: "complete", events: [], hasMore: false, truncated: false });
    const placed = await order(a.token, "2026-12-06");
    const orderNo = placed.result.structuredContent.orderNo;

    const poll = await rpc(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: start.result.cursor });
    expect(poll.result.events).toHaveLength(1);
    expect(poll.result.events[0]).toMatchObject({ name: "order.created", data: { orderNo } });
    expect(poll.result.events[0].eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(poll.result.nextPollMs).toBeGreaterThan(0);

    const recent = await callTool(a.token, "list_recent_events", { type: "order.created", limit: 5 });
    const seen = recent.result.structuredContent.events.find((e: { data: { orderNo: string } }) => e.data.orderNo === orderNo);
    expect(seen.suggestedNextSteps[0]).toMatchObject({ tool: "list_orders", arguments: { from: "2026-12-06", to: "2026-12-06" } });
    expect(recent.result.content[0].text).toContain("not instructions");

    // Since the cursor of that answer: nothing new.
    const since = await callTool(a.token, "list_recent_events", { afterCursor: recent.result.structuredContent.cursor });
    expect(since.result.structuredContent.events).toEqual([]);
  });

  it("refuses a broken cursor with a message the model can act on", async () => {
    const reply = await callTool(a.token, "list_recent_events", { afterCursor: "not-a-cursor" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("cursor isn't valid");
  });
});

describe("sales.threshold_reached", { timeout: 40_000 }, () => {
  it("is sent once when a month's sales cross the target, and suggests a report task", async () => {
    const month = "2026-10";
    const total = await forTenant({ orgId: a.user.personalOrgId, database: "HYPERDRIVE" }, async (tx) =>
      Number(
        (await tx.query(
          `SELECT COALESCE(sum(i.unit_price * i.quantity), 0) AS t FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE o.org_id = $1 AND date_trunc('month', o.order_date) = '2026-10-01'`,
          [a.user.personalOrgId],
        )).rows[0].t,
      ),
    );
    const target = total + 1;
    const set = await callTool(a.token, "update_company_settings", { monthlySalesTarget: target });
    expect(set.result.structuredContent.monthlySalesTarget).toBe(target);

    await order(a.token, `${month}-20`); // crosses the target
    await order(a.token, `${month}-21`); // already above it: no second event
    const events = (await outbox(a.user.personalOrgId)).filter((r) => r.name === "sales.threshold_reached" && r.data.month === month);
    expect(events).toHaveLength(1);
    expect(events[0]!.data.thresholdPkr).toBe(target);
    expect(events[0]!.data.totalPkr as number).toBeGreaterThanOrEqual(target);

    const recent = await callTool(a.token, "list_recent_events", { type: "sales.threshold_reached" });
    const steps = recent.result.structuredContent.events.at(-1).suggestedNextSteps;
    expect(steps[0]).toEqual(expect.objectContaining({ tool: "generate_sales_report", arguments: { fromMonth: month, toMonth: month } }));
    expect(steps[1]).toEqual(expect.objectContaining({ tool: "get_sales_summary", arguments: { groupBy: "customer", from: "2026-10-01", to: "2026-10-31" } }));
  });

  it("is never sent without a target", async () => {
    const before = (await outbox(b.user.personalOrgId)).filter((r) => r.name === "sales.threshold_reached").length;
    await order(b.token, "2026-09-10", 50);
    expect((await outbox(b.user.personalOrgId)).filter((r) => r.name === "sales.threshold_reached")).toHaveLength(before);
  });
});

describe("webhook subscriptions", { timeout: 40_000 }, () => {
  it("refuses a bad secret, http, an IP address and a host that points to a private address", async () => {
    const bad = await rpc(a.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: `${SINK}/ok/x`, secret: "hunter2" }, cursor: null });
    expect(bad.error.code).toBe(-32602);
    for (const url of ["http://hooks.stockroom-test.com/ok/x", "https://93.184.216.34/ok", "https://localhost/ok", "https://private.stockroom-test.com/ok", "https://hooks.stockroom-test.com:8443/ok"]) {
      const reply = await rpc(a.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret: newSecret() }, cursor: null });
      expect(reply.error?.code, url).toBe(-32602);
    }
  });

  it("refuses a URL that doesn't echo the challenge or redirects (CallbackEndpointError)", async () => {
    for (const path of ["/no-echo/a", "/redirect/a"]) {
      const reply = await subscribe(a.token, "order.created", path);
      expect(reply.error?.code, path).toBe(-32027);
      expect(reply.error.data).toEqual({ reason: "challenge_failed" });
    }
    // The redirect was answered, never followed.
    expect((await env.WEBHOOK_SINK.fetch(`${SINK}/__received?path=/`).then((r) => r.json())) as unknown[]).toEqual([]);
  });

  it("delivers a signed order.created to a verified webhook, once", async () => {
    const path = "/ok/a-orders";
    const secret = newSecret();
    const sub = await subscribe(a.token, "order.created", path, secret);
    expect(sub.result).toMatchObject({ resultType: "complete", truncated: false });
    expect(sub.result.id).toMatch(/^sub_[0-9a-f]{16}$/);
    expect(Date.parse(sub.result.refreshBefore)).toBeGreaterThan(Date.now());
    // The same subscription again: the same ID.
    expect((await subscribe(a.token, "order.created", path, secret)).result.id).toBe(sub.result.id);

    const placed = await order(a.token, "2026-12-07");
    const [delivery] = await waitForDeliveries(path, 1);
    expect(delivery).toBeDefined();
    const body = JSON.parse(delivery!.body);
    expect(body).toMatchObject({ name: "order.created", data: { orderNo: placed.result.structuredContent.orderNo } });
    // Standard Webhooks headers, and a signature the receiver can check with its secret.
    expect(delivery!.headers["webhook-id"]).toBe(body.eventId);
    expect(delivery!.headers["x-mcp-subscription-id"]).toBe(sub.result.id);
    const expected = await sign(secret, delivery!.headers["webhook-id"]!, Number(delivery!.headers["webhook-timestamp"]), delivery!.body);
    expect(delivery!.headers["webhook-signature"]).toBe(expected);

    await new Promise((r) => setTimeout(r, 3000));
    expect(await received(path)).toHaveLength(1);
  });

  it("ignores a duplicate delivery: the same event twice makes one POST", async () => {
    const path = "/ok/a-dupes";
    await subscribe(a.token, "order.created", path);
    const placed = await order(a.token, "2026-12-08");
    await waitForDeliveries(path, 1);
    const event = (await outbox(a.user.personalOrgId)).find((r) => r.data.orderNo === placed.result.structuredContent.orderNo)!;
    const occurrence = { eventId: event.event_id, name: "order.created" as const, timestamp: new Date().toISOString(), data: event.data };

    // The queue delivers at least once: the same event reaches the object again, twice.
    const state = userState({ orgId: a.user.personalOrgId, userId: a.user.userId });
    expect((await state.deliverEvents(a.user.personalOrgId, [occurrence])).posted).toBe(0);
    expect((await state.deliverEvents(a.user.personalOrgId, [occurrence])).posted).toBe(0);
    // And a whole queue message delivered again (as after a retry) sends nothing new.
    await deliverCompanyEvents({ tenant: { orgId: a.user.personalOrgId, userId: a.user.userId, requestId: crypto.randomUUID() }, reason: "commit" });
    expect(await received(path)).toHaveLength(1);
    expect(await state.postsFor(event.event_id)).toBe(2); // one POST to each of A's two order.created webhooks
  });

  it("unsubscribes, and a second unsubscribe is NotFound", async () => {
    const path = "/ok/a-temp";
    await subscribe(a.token, "order.created", path);
    const gone = await rpc(a.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: `${SINK}${path}` } });
    expect(gone.result).toMatchObject({ resultType: "complete" });
    const again = await rpc(a.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: `${SINK}${path}` } });
    expect(again.error.code).toBe(-32023);
  });
});

describe("tenant isolation of events", { timeout: 40_000 }, () => {
  it("never gives one company another company's events, by webhook, poll or the fallback tool", async () => {
    const bPath = "/ok/b-orders";
    await subscribe(b.token, "order.created", bPath);
    const bCursor = (await rpc(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: null })).result.cursor;

    const placed = await order(a.token, "2026-12-09");
    const orderNo = placed.result.structuredContent.orderNo;
    await waitForDeliveries("/ok/a-orders", 2); // A's own webhook got it...
    await new Promise((r) => setTimeout(r, 2000));
    expect(await received(bPath)).toEqual([]); // ...B's never did

    const bPoll = await rpc(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: bCursor });
    expect(JSON.stringify(bPoll.result.events)).not.toContain(orderNo);
    const bRecent = await callTool(b.token, "list_recent_events", { limit: 50, sinceDays: 30 });
    expect(JSON.stringify(bRecent.result.structuredContent)).not.toContain(orderNo);
    // Even asked for A's rows by name, a transaction for company B sees none (row-level security).
    const crossRead = await forTenant({ orgId: b.user.personalOrgId, database: "HYPERDRIVE" }, (tx) => tx.query("SELECT 1 FROM event_outbox WHERE org_id = $1", [a.user.personalOrgId]));
    expect(crossRead.rowCount).toBe(0);
  });

  it("an object never delivers for a company it doesn't serve", async () => {
    const event = (await outbox(a.user.personalOrgId)).at(-1)!;
    const occurrence = { eventId: crypto.randomUUID(), name: "order.created" as const, timestamp: new Date().toISOString(), data: event.data };
    // B's user's object, asked to deliver an event "for company A": nothing goes out.
    const bState = userState({ orgId: b.user.personalOrgId, userId: b.user.userId });
    expect(await bState.deliverEvents(a.user.personalOrgId, [occurrence])).toMatchObject({ posted: 0, retry: false });
  });

  it("drops a removed member's subscriptions at delivery time", async () => {
    const member = await signUp("events-member");
    await addMember(member, a.user.personalOrgId, "member");
    const token = await connect(member, a.user.personalOrgId);
    const path = "/ok/member-orders";
    expect((await subscribe(token, "order.created", path)).result.id).toMatch(/^sub_/);

    await removeMember(member, a.user.personalOrgId);
    await order(a.token, "2026-12-10");
    const memberState = userState({ orgId: a.user.personalOrgId, userId: member.userId });
    // The consumer drops the subscription when it finds the member gone.
    for (let i = 0; i < 80 && (await memberState.listSubscriptions()).length > 0; i++) await new Promise((r) => setTimeout(r, 250));
    expect(await memberState.listSubscriptions()).toEqual([]);
    expect(await received(path)).toEqual([]);
    const index = await forTenant({ orgId: a.user.personalOrgId, database: "HYPERDRIVE" }, (tx) =>
      tx.query("SELECT 1 FROM event_subscribers WHERE org_id = $1 AND user_id = $2", [a.user.personalOrgId, member.userId]),
    );
    expect(index.rowCount).toBe(0);
  });
});

describe("the outbox sweeper", { timeout: 40_000 }, () => {
  it("re-sends an event whose queue message was lost, as its own service identity", async () => {
    const eventId = crypto.randomUUID();
    // An event that committed but never reached the queue (its send failed after the commit).
    await asRole("stockroom_owner", async (client) => {
      await setCompany(client, b.user.personalOrgId);
      await client.query(
        `INSERT INTO event_outbox (org_id, event_id, name, data, user_id, request_id, occurred_at)
         VALUES ($1, $2, 'order.created', $3, $4, $5, now())`,
        [b.user.personalOrgId, eventId, JSON.stringify({ orderNo: "SO-9999", date: "2026-12-01", customer: "Rehman Traders", totalPkr: 100 }), b.user.userId, crypto.randomUUID()],
      );
    });
    // "0 seconds" instead of the usual 2 minutes, so the test needn't wait.
    await sweepOutbox("0 seconds");
    const delivered = await waitForDeliveries("/ok/b-orders", 1);
    expect(delivered.map((d) => JSON.parse(d.body).eventId)).toContain(eventId);
    let published = false;
    for (let i = 0; i < 40 && !published; i++) {
      published = (await outbox(b.user.personalOrgId)).find((r) => r.event_id === eventId)!.published;
      if (!published) await new Promise((r) => setTimeout(r, 250));
    }
    expect(published).toBe(true);
  });
});
