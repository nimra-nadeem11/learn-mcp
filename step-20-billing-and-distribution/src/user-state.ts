import { DurableObject, exports } from "cloudflare:workers";
import type { EventName, EventOccurrence } from "./events";
import { companyObjectName, tenantObjectName, type TenantContext } from "./tenant";
import { postSigned } from "./webhook";
import type { CompanyMeter } from "./company-meter";

/** At most this many products on one draft, the same limit as create_order. */
export const DRAFT_MAX_LINES = 20;
/** At most this many units of one product, the same limit as create_order. */
export const DRAFT_MAX_QUANTITY = 10_000;

/** At most this many write-tool calls per user, per company, in any WRITE_WINDOW_MS. */
export const WRITE_LIMIT = 20;
/** The rate limit's window: one minute, sliding (the last 60 seconds, not "this minute"). */
export const WRITE_WINDOW_MS = 60_000;

/** The answer to "may this user make one more write call now?". */
export type WriteCheck = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number; retryAt: string };

/** A draft untouched for this long is thrown away by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** One line of a draft order. Names are as the company's catalog spells them. */
export interface DraftLine {
  product: string;
  quantity: number;
}

/** What a draft looks like to a tool. */
export interface Draft {
  /** A random ID, made when the draft starts. The saved order keeps it (migration 0012). */
  draftId: string;
  customer: string | null;
  /** YYYY-MM-DD, or null for "today" when it is submitted. */
  date: string | null;
  items: DraftLine[];
  /** When the draft last changed, as an ISO time. */
  updatedAt: string;
}

/** A change to the draft, from add_to_draft. Every name has already been checked against the catalog. */
export interface DraftChange {
  customer?: string | undefined;
  date?: string | undefined;
  add?: DraftLine[] | undefined;
  remove?: string[] | undefined;
}

/** One webhook subscription, as this object keeps it. The secret never leaves the object. */
export interface WebhookSubscription {
  /** sub_ and a hash of (company, user, URL, event, arguments): the same subscription always gets the same ID. */
  id: string;
  name: EventName;
  url: string;
  secret: string;
  /** Milliseconds since 1970. */
  expiresAt: number;
  /** The company's newest outbox position when it subscribed: only later events are sent. */
  fromSeq: number;
}

/** What a client may see of a subscription: never the secret. */
export interface SubscriptionStatus {
  id: string;
  name: EventName;
  url: string;
  expiresAt: string;
  lastDeliveryAt: string | null;
  lastError: string | null;
  failedSince: string | null;
}

/** At most this many webhook subscriptions per user per company. */
export const SUBSCRIPTIONS_MAX = 10;
/** A delivery is tried this many times (one first try and three retries), then given up. */
export const DELIVERY_ATTEMPTS = 4;
/** What was delivered is remembered this long, to drop copies a retried queue message brings again. */
export const DELIVERED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** A delivery marked "sending" for longer than this was interrupted, and may be tried again. */
const SENDING_STALE_MS = 60_000;

/** Either the new draft, or a message the model can act on. Errors don't keep their class over RPC, so this is a plain value. */
export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };

/**
 * One signed-in user's small, exact state, in one company: their draft order and
 * their write rate limit.
 *
 * Why a Durable Object: every request for the same name reaches this one object,
 * and it handles them one at a time, so two calls at the same moment can't both
 * read an old count or an old draft. The /mcp handler stays stateless; it only
 * finds this object by name and calls its methods.
 *
 * What it is NOT: a business database. Orders are saved in Neon, under row-level
 * security. Only the half-built draft lives here.
 *
 * Everything is kept in the object's own SQLite storage (this.ctx.storage.sql),
 * never in class fields: the object can be evicted when idle, and its memory goes
 * with it, while its storage stays.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // SQLite calls are synchronous, so the tables exist before any method runs.
    // "IF NOT EXISTS" makes this safe every time the object wakes up.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (
        id         INTEGER PRIMARY KEY CHECK (id = 1),  -- one draft per user per company
        draft_id   TEXT    NOT NULL,
        customer   TEXT,
        order_date TEXT,
        updated_at INTEGER NOT NULL                     -- milliseconds since 1970
      );
      CREATE TABLE IF NOT EXISTS draft_items (
        product_key TEXT    PRIMARY KEY,                -- lower-case name, so "black tea" and "Black Tea" are one line
        product     TEXT    NOT NULL,
        quantity    INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND ${DRAFT_MAX_QUANTITY}),
        position    INTEGER NOT NULL                    -- the order lines were added in
      );
      CREATE TABLE IF NOT EXISTS write_calls (
        at INTEGER NOT NULL                             -- when an allowed write call started, in milliseconds
      );

      -- Step 15: this user's event subscriptions in this company, and what was sent.
      CREATE TABLE IF NOT EXISTS owner (
        id      INTEGER PRIMARY KEY CHECK (id = 1),
        org_id  TEXT    NOT NULL                        -- the company this object serves, set on first subscribe
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        id               TEXT    PRIMARY KEY,
        name             TEXT    NOT NULL,
        url              TEXT    NOT NULL,
        secret           TEXT    NOT NULL,
        expires_at       INTEGER NOT NULL,
        from_seq         INTEGER NOT NULL,              -- the outbox position at subscribe time: older events are not sent (no replay)
        last_delivery_at INTEGER,
        last_error       TEXT,
        failed_since     INTEGER,
        UNIQUE (name, url)
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        event_id        TEXT    NOT NULL,
        subscription_id TEXT    NOT NULL,
        state           TEXT    NOT NULL CHECK (state IN ('sending', 'pending', 'delivered', 'gave_up', 'skipped')),
        attempts        INTEGER NOT NULL DEFAULT 0,
        posts           INTEGER NOT NULL DEFAULT 0,     -- how many POSTs went out: the duplicate test reads it
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (event_id, subscription_id)
      );
      -- The highest monthly target announced to this user, per month, so a threshold
      -- event that reaches the object twice is not sent again.
      CREATE TABLE IF NOT EXISTS threshold_sent (
        month  TEXT PRIMARY KEY,                        -- YYYY-MM
        target REAL NOT NULL
      );
    `);
  }

  /**
   * The rate limit: counts this call if the user has made fewer than WRITE_LIMIT
   * write calls in the last minute, and refuses it otherwise.
   *
   * It is exact because the object runs one call at a time and this method never
   * awaits: the count, the check and the insert happen together, so 25 calls that
   * arrive at the same moment let exactly 20 through. (KV, or a counter read and
   * written by the Worker, could let two calls read the same old count.)
   * `now` is only for tests, which can't wait a real minute.
   */
  takeWriteCall(now: number = Date.now()): WriteCheck {
    const sql = this.ctx.storage.sql;
    // Forget calls older than the window: this keeps the table at most 20 rows.
    sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const inWindow = sql.exec<{ at: number }>("SELECT at FROM write_calls ORDER BY at").toArray();
    if (inWindow.length >= WRITE_LIMIT) {
      // A slot frees up when the oldest call in the window turns a minute old.
      const freeAt = inWindow[0]!.at + WRITE_WINDOW_MS;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)), retryAt: new Date(freeAt).toISOString() };
    }
    sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    return { allowed: true, remaining: WRITE_LIMIT - inWindow.length - 1 };
  }

  /** The current draft, or null if there is none. */
  viewDraft(): Draft | null {
    const head = this.ctx.storage.sql
      .exec<{ draft_id: string; customer: string | null; order_date: string | null; updated_at: number }>("SELECT draft_id, customer, order_date, updated_at FROM draft WHERE id = 1")
      .toArray()[0];
    if (!head) return null;
    const items = this.ctx.storage.sql.exec<{ product: string; quantity: number }>("SELECT product, quantity FROM draft_items ORDER BY position").toArray();
    return {
      draftId: head.draft_id,
      customer: head.customer,
      date: head.order_date,
      items: items.map((i) => ({ product: i.product, quantity: i.quantity })),
      updatedAt: new Date(head.updated_at).toISOString(),
    };
  }

  /**
   * Starts a draft if there is none, then applies the change: set the customer or
   * date, add units to lines (adding to a product already there), remove lines.
   * All of it is checked first, so a change is applied whole or not at all.
   */
  async changeDraft(change: DraftChange): Promise<DraftResult> {
    const current = this.viewDraft();
    const lines = new Map((current?.items ?? []).map((l) => [l.product.toLowerCase(), { ...l }]));

    for (const name of change.remove ?? []) {
      if (!lines.delete(name.toLowerCase())) {
        return { ok: false, message: `"${name}" isn't on the draft, so nothing was changed. Use view_draft to see the lines.` };
      }
    }
    for (const item of change.add ?? []) {
      const key = item.product.toLowerCase();
      const quantity = (lines.get(key)?.quantity ?? 0) + item.quantity;
      if (quantity > DRAFT_MAX_QUANTITY) {
        return { ok: false, message: `That would make ${quantity} units of ${item.product}, more than ${DRAFT_MAX_QUANTITY} on one line, so nothing was changed.` };
      }
      lines.set(key, { product: lines.get(key)?.product ?? item.product, quantity });
    }
    if (lines.size > DRAFT_MAX_LINES) {
      return { ok: false, message: `A draft can hold at most ${DRAFT_MAX_LINES} products, and this would make ${lines.size}, so nothing was changed. Submit this draft first, then start another.` };
    }

    // Every check passed: write it all in one storage transaction.
    const draft = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const sql = this.ctx.storage.sql;
      sql.exec(
        `INSERT INTO draft (id, draft_id, customer, order_date, updated_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET customer = excluded.customer, order_date = excluded.order_date, updated_at = excluded.updated_at`,
        current?.draftId ?? crypto.randomUUID(),
        change.customer ?? current?.customer ?? null,
        change.date ?? current?.date ?? null,
        now,
      );
      sql.exec("DELETE FROM draft_items");
      let position = 0;
      for (const [key, line] of lines) {
        sql.exec("INSERT INTO draft_items (product_key, product, quantity, position) VALUES (?, ?, ?, ?)", key, line.product, line.quantity, position++);
      }
      return this.viewDraft()!;
    });
    // Ring 24 hours after this change. setAlarm replaces any earlier alarm, so a
    // draft that keeps being worked on keeps being pushed back.
    await this.ctx.storage.setAlarm(Date.parse(draft.updatedAt) + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Throws the draft away. Returns whether there was one. */
  async clearDraft(): Promise<boolean> {
    const had = this.viewDraft() !== null;
    await this.deleteDraft();
    return had;
  }

  /**
   * Called by submit_draft once the order is saved in Neon, with the draft it
   * read. If the draft is unchanged, it is cleared. If it changed while the order
   * was being saved (another add_to_draft got in between), those changes are not
   * thrown away: the draft stays and gets a new ID, so submitting it again records
   * a new order instead of returning the one just saved.
   */
  async finishSubmit(saved: Pick<Draft, "draftId" | "updatedAt">): Promise<"cleared" | "kept-changed" | "gone"> {
    const current = this.viewDraft();
    if (current?.draftId !== saved.draftId) return "gone";
    if (current.updatedAt === saved.updatedAt) {
      await this.deleteDraft();
      return "cleared";
    }
    this.ctx.storage.sql.exec("UPDATE draft SET draft_id = ? WHERE id = 1", crypto.randomUUID());
    return "kept-changed";
  }

  // ------------------------------------------------------------ step 15: events

  /** Which company this object serves; recorded on first subscribe, checked on every delivery. */
  private ownerOrg(): string | null {
    return this.ctx.storage.sql.exec<{ org_id: string }>("SELECT org_id FROM owner WHERE id = 1").toArray()[0]?.org_id ?? null;
  }

  /**
   * Adds or refreshes a webhook subscription (events/subscribe). The same event and
   * URL is the same subscription: subscribing again renews it and takes the new secret.
   */
  subscribe(orgId: string, sub: WebhookSubscription): { ok: true; created: boolean } | { ok: false; message: string } {
    const owner = this.ownerOrg();
    if (owner !== null && owner !== orgId) return { ok: false, message: "This subscription store belongs to another company." };
    const sql = this.ctx.storage.sql;
    const existing = sql.exec<{ id: string }>("SELECT id FROM subscriptions WHERE name = ? AND url = ?", sub.name, sub.url).toArray()[0];
    if (!existing) {
      const count = sql.exec<{ n: number }>("SELECT count(*) AS n FROM subscriptions").one().n;
      if (count >= SUBSCRIPTIONS_MAX) return { ok: false, message: `You already have ${SUBSCRIPTIONS_MAX} event subscriptions. Remove one with events/unsubscribe first.` };
    }
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT INTO owner (id, org_id) VALUES (1, ?) ON CONFLICT (id) DO NOTHING", orgId);
      sql.exec(
        `INSERT INTO subscriptions (id, name, url, secret, expires_at, from_seq) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (name, url) DO UPDATE SET secret = excluded.secret, expires_at = excluded.expires_at`,
        sub.id,
        sub.name,
        sub.url,
        sub.secret,
        sub.expiresAt,
        sub.fromSeq,
      );
    });
    return { ok: true, created: !existing };
  }

  /** Removes the subscription for this event and URL. Returns whether there was one, and the event names still subscribed. */
  unsubscribe(name: EventName, url: string): { removed: boolean; namesLeft: EventName[] } {
    const removed = this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE name = ? AND url = ?", name, url).rowsWritten > 0;
    return { removed, namesLeft: this.namesLeft() };
  }

  /** Every subscription, without its secret. */
  listSubscriptions(): SubscriptionStatus[] {
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    return this.ctx.storage.sql
      .exec<{ id: string; name: EventName; url: string; expires_at: number; last_delivery_at: number | null; last_error: string | null; failed_since: number | null }>(
        "SELECT id, name, url, expires_at, last_delivery_at, last_error, failed_since FROM subscriptions ORDER BY name, url",
      )
      .toArray()
      .map((s) => ({
        id: s.id,
        name: s.name,
        url: s.url,
        expiresAt: new Date(s.expires_at).toISOString(),
        lastDeliveryAt: iso(s.last_delivery_at),
        lastError: s.last_error,
        failedSince: iso(s.failed_since),
      }));
  }

  /** The user was removed from the company: forget every subscription. */
  dropSubscriptions(): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM subscriptions");
      this.ctx.storage.sql.exec("DELETE FROM deliveries");
    });
  }

  private namesLeft(now: number = Date.now()): EventName[] {
    return this.ctx.storage.sql
      .exec<{ name: EventName }>("SELECT DISTINCT name FROM subscriptions WHERE expires_at > ?", now)
      .toArray()
      .map((r) => r.name);
  }

  /**
   * Delivers events to this user's webhooks, once each. Called by the events queue
   * consumer after it re-checked that the user is still a member.
   *
   * Every (event, subscription) pair gets a row BEFORE its POST, so a copy of the
   * same event (a queue message delivered twice, or the sweeper sending again) finds
   * it and is dropped: one event, one POST. The row says "sending" first, because the
   * object can take another call while it waits for a webhook to answer.
   *
   * Returns retry: true when a delivery failed in a way worth trying again (the
   * consumer then lets the queue retry the message), and the names still subscribed.
   */
  async deliverEvents(orgId: string, events: EventOccurrence[], now: number = Date.now()): Promise<{ retry: boolean; namesLeft: EventName[]; posted: number }> {
    const sql = this.ctx.storage.sql;
    // Defence in depth: an object that serves another company sends nothing.
    const owner = this.ownerOrg();
    if (owner !== orgId) return { retry: false, namesLeft: owner === null ? this.namesLeft(now) : [], posted: 0 };

    sql.exec("DELETE FROM subscriptions WHERE expires_at <= ?", now);
    sql.exec("DELETE FROM deliveries WHERE updated_at <= ? AND state <> 'sending'", now - DELIVERED_KEEP_MS);
    const subs = sql.exec<{ id: string; name: EventName; url: string; secret: string; from_seq: number }>("SELECT id, name, url, secret, from_seq FROM subscriptions").toArray();

    let retry = false;
    let posted = 0;
    for (const event of events) {
      // A subscription hears about what happens after it was made, not before (no replay).
      for (const sub of subs.filter((s) => s.name === event.name && (event.seq === undefined || event.seq > s.from_seq))) {
        // Claim the pair, or skip it when it is done or another call is sending it.
        const row = sql
          .exec<{ state: string; attempts: number; updated_at: number }>("SELECT state, attempts, updated_at FROM deliveries WHERE event_id = ? AND subscription_id = ?", event.eventId, sub.id)
          .toArray()[0];
        if (row && (row.state === "delivered" || row.state === "gave_up" || row.state === "skipped")) continue;
        if (row && row.state === "sending" && row.updated_at > now - SENDING_STALE_MS) continue;

        if (event.name === "sales.threshold_reached") {
          const sent = sql.exec<{ target: number }>("SELECT target FROM threshold_sent WHERE month = ?", String(event.data.month)).toArray()[0];
          if (sent && sent.target >= Number(event.data.thresholdPkr)) {
            this.setDelivery(event.eventId, sub.id, "skipped", row?.attempts ?? 0, now);
            continue;
          }
        }
        const attempts = (row?.attempts ?? 0) + 1;
        this.setDelivery(event.eventId, sub.id, "sending", attempts - 1, now);
        sql.exec("UPDATE deliveries SET posts = posts + 1 WHERE event_id = ? AND subscription_id = ?", event.eventId, sub.id);
        posted++;
        // webhook-id is the event ID, the same on every retry, so the receiver can drop copies too.
        const outcome = await postSigned(sub.url, sub.secret, sub.id, event.eventId, {
          eventId: event.eventId,
          name: event.name,
          timestamp: event.timestamp,
          data: event.data,
          cursor: null,
        });
        const at = Date.now();
        if (outcome.ok) {
          this.setDelivery(event.eventId, sub.id, "delivered", attempts, at);
          sql.exec("UPDATE subscriptions SET last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?", at, sub.id);
          if (event.name === "sales.threshold_reached") {
            sql.exec(
              "INSERT INTO threshold_sent (month, target) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET target = max(target, excluded.target)",
              String(event.data.month),
              Number(event.data.thresholdPkr),
            );
          }
        } else {
          const tryAgain = outcome.retry && attempts < DELIVERY_ATTEMPTS;
          this.setDelivery(event.eventId, sub.id, tryAgain ? "pending" : "gave_up", attempts, at);
          sql.exec("UPDATE subscriptions SET last_error = ?, failed_since = COALESCE(failed_since, ?) WHERE id = ?", outcome.error, at, sub.id);
          if (tryAgain) retry = true;
          console.warn(JSON.stringify({ event: "webhook_delivery_failed", eventId: event.eventId, subscriptionId: sub.id, error: outcome.error, attempts, willRetry: tryAgain }));
        }
      }
    }
    return { retry, namesLeft: this.namesLeft(now), posted };
  }

  /** How many POSTs went out for an event, over all this user's subscriptions (for the duplicate test). */
  postsFor(eventId: string): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COALESCE(sum(posts), 0) AS n FROM deliveries WHERE event_id = ?", eventId).one().n;
  }

  private setDelivery(eventId: string, subscriptionId: string, state: string, attempts: number, at: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO deliveries (event_id, subscription_id, state, attempts, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (event_id, subscription_id) DO UPDATE SET state = excluded.state, attempts = excluded.attempts, updated_at = excluded.updated_at`,
      eventId,
      subscriptionId,
      state,
      attempts,
      at,
    );
  }

  /**
   * The alarm (step 11.6). Cloudflare calls this when the time set with setAlarm
   * comes, waking the object if it was evicted. A draft untouched for 24 hours is
   * thrown away. If it was changed since the alarm was set, it rings again 24
   * hours after that change instead. Old rate-limit entries go too.
   *
   * With no requests and no alarm due, the object does nothing and costs nothing:
   * Cloudflare evicts it from memory after a short idle time, its storage stays,
   * and the next request or alarm starts it again with an empty memory.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const draft = this.viewDraft();
    if (!draft) return;
    const expiresAt = Date.parse(draft.updatedAt) + DRAFT_TTL_MS;
    if (expiresAt <= now) {
      await this.deleteDraft();
      console.log(JSON.stringify({ event: "draft_expired", draftId: draft.draftId, lines: draft.items.length }));
    } else {
      await this.ctx.storage.setAlarm(expiresAt);
    }
  }

  /** Deletes the draft and its alarm: with no draft, there is nothing to expire. */
  private async deleteDraft(): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM draft_items");
      this.ctx.storage.sql.exec("DELETE FROM draft");
    });
    await this.ctx.storage.deleteAlarm();
  }
}

/**
 * The signed-in user's own UserState object.
 *
 * The name comes ONLY from the verified tenant context (company and user from
 * the access token, re-checked against the database on every request), through
 * the step 7 helper: org:<orgId>:user:<userId>. No tool takes a user or company
 * ID, so the model can't point a call at someone else's draft. The company is in
 * the name because a user can belong to two companies: their drafts and limits
 * there must stay apart.
 */
export function userState(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  const namespace = exports.UserState;
  return namespace.get(namespace.idFromName(tenantObjectName(tenant)));
}

/**
 * Step 20: the company's own CompanyMeter object (src/company-meter.ts), which counts
 * its monthly usage. Named org:<orgId> from the verified company only, through the
 * tenant helper, so no tool input can point a call at another company's count.
 * Its name lives here, beside userState(), so one file names every Durable Object.
 */
export function companyMeter(tenant: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyMeter> {
  const namespace = exports.CompanyMeter;
  return namespace.get(namespace.idFromName(companyObjectName(tenant)));
}
