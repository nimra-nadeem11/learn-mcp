import { DurableObject, exports } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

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
