/**
 * Anonymous user identity and credit tracking for Pranko.
 *
 * Credits are persisted in Supabase so they survive server restarts,
 * cold starts, and deployments. The anonymous user id (pranko_uid) is
 * stored in an httpOnly cookie.
 *
 * Fallback: if Supabase env vars are missing, we fall back to an
 * in-memory store (useful for local dev without a Supabase project).
 */
import { cookies } from "next/headers";
import { nanoid } from "nanoid";
import { getSupabase, CREDITS_TABLE } from "@/lib/supabase/server";

export const USER_COOKIE = "pranko_uid";
export const WEEKLY_CREDITS = 10;

/** Per-user subscription state. */
export interface UserCredits {
  userId: string;
  credits: number;
  /** Polar subscription id, if any. */
  subscriptionId?: string;
  /** ISO timestamp when credits were last refreshed (for renewals). */
  lastRefilledAt?: number;
  /** ISO timestamp of current period end (for renewals). */
  currentPeriodEnd?: number;
  /** Customer email captured by Polar. */
  email?: string;
  /** True if subscription is canceled (won't auto-renew). */
  canceled?: boolean;
}

/**
 * Database row shape — maps to the `user_credits` table
 * defined in supabase/schema.sql.
 */
interface CreditsRow {
  user_id: string;
  credits: number;
  subscription_id: string | null;
  last_refilled_at: number | null;
  current_period_end: number | null;
  email: string | null;
  canceled: boolean;
}

function rowToCredits(row: CreditsRow): UserCredits {
  return {
    userId: row.user_id,
    credits: row.credits,
    subscriptionId: row.subscription_id ?? undefined,
    lastRefilledAt: row.last_refilled_at ?? undefined,
    currentPeriodEnd: row.current_period_end ?? undefined,
    email: row.email ?? undefined,
    canceled: row.canceled ?? false,
  };
}

// ── In-memory fallback (used when Supabase is not configured) ────────

class InMemoryCreditsStore {
  private byId: Map<string, UserCredits> = new Map();

  get(userId: string): UserCredits | undefined {
    return this.byId.get(userId);
  }

  ensure(userId: string): UserCredits {
    let rec = this.byId.get(userId);
    if (!rec) {
      rec = { userId, credits: 0 };
      this.byId.set(userId, rec);
    }
    return rec;
  }

  set(userId: string, patch: Partial<UserCredits>): UserCredits {
    const rec = this.ensure(userId);
    const updated = { ...rec, ...patch };
    this.byId.set(userId, updated);
    return updated;
  }

  refill(
    userId: string,
    opts: {
      subscriptionId?: string;
      email?: string;
      periodEnd?: number;
    } = {}
  ): UserCredits {
    return this.set(userId, {
      credits: WEEKLY_CREDITS,
      subscriptionId: opts.subscriptionId,
      email: opts.email,
      currentPeriodEnd: opts.periodEnd,
      lastRefilledAt: Date.now(),
      canceled: false,
    });
  }

  consume(userId: string): number | null {
    const rec = this.get(userId);
    if (!rec) return null;
    if (rec.credits <= 0) return null;
    const next = rec.credits - 1;
    this.byId.set(userId, { ...rec, credits: next });
    return next;
  }

  cancel(userId: string): void {
    const rec = this.get(userId);
    if (!rec) return;
    this.byId.set(userId, { ...rec, canceled: true });
  }
}

// ── Supabase-backed store ────────────────────────────────────────────

function hasSupabaseConfig(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
      process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

/**
 * Supabase health tracking.
 *
 * If Supabase is unreachable (paused project, bad key, network timeout), we
 * must not silently lose credit writes or make every user look like they have
 * 0 credits. After a failure we skip Supabase for a short window and fall back
 * to the shared in-memory store instead of paying the timeout on every call.
 */
const SUPABASE_RETRY_MS = 60_000;

function supabaseSuspended(): boolean {
  return Date.now() < ((globalThis as any).__prankoSupabaseDownUntil || 0);
}

function markSupabaseDown(err?: any): void {
  const until = (globalThis as any).__prankoSupabaseDownUntil || 0;
  if (Date.now() >= until) {
    console.warn(
      "[credits] Supabase unavailable — falling back to in-memory credits:",
      err?.message || err || "unknown error"
    );
  }
  (globalThis as any).__prankoSupabaseDownUntil = Date.now() + SUPABASE_RETRY_MS;
}

function markSupabaseUp(): void {
  (globalThis as any).__prankoSupabaseDownUntil = 0;
}

class SupabaseCreditsStore {
  async get(userId: string): Promise<UserCredits | undefined> {
    try {
      const sb = getSupabase();
      const { data, error } = await sb
        .from(CREDITS_TABLE)
        .select("*")
        .eq("user_id", userId)
        .maybeSingle();
      if (error) {
        markSupabaseDown(error);
        return undefined;
      }
      markSupabaseUp();
      if (!data) return undefined;
      return rowToCredits(data as CreditsRow);
    } catch (e) {
      markSupabaseDown(e);
      return undefined;
    }
  }

  async ensure(userId: string): Promise<UserCredits> {
    const existing = await this.get(userId);
    if (existing) return existing;
    const rec: UserCredits = { userId, credits: 0 };
    if (supabaseSuspended()) return rec;
    try {
      const sb = getSupabase();
      const { error } = await sb.from(CREDITS_TABLE).upsert({
        user_id: userId,
        credits: 0,
        canceled: false,
      });
      if (error) markSupabaseDown(error);
    } catch (e) {
      markSupabaseDown(e);
    }
    return rec;
  }

  async set(
    userId: string,
    patch: Partial<UserCredits>
  ): Promise<UserCredits> {
    const existing = await this.ensure(userId);
    const updated: UserCredits = { ...existing, ...patch };
    if (supabaseSuspended()) return updated;
    try {
      const sb = getSupabase();
      const row: CreditsRow = {
        user_id: userId,
        credits: updated.credits,
        subscription_id: updated.subscriptionId ?? null,
        last_refilled_at: updated.lastRefilledAt ?? null,
        current_period_end: updated.currentPeriodEnd ?? null,
        email: updated.email ?? null,
        canceled: updated.canceled ?? false,
      };
      const { error } = await sb.from(CREDITS_TABLE).upsert(row);
      if (error) markSupabaseDown(error);
      else markSupabaseUp();
    } catch (e) {
      markSupabaseDown(e);
    }
    return updated;
  }

  async refill(
    userId: string,
    opts: {
      subscriptionId?: string;
      email?: string;
      periodEnd?: number;
    } = {}
  ): Promise<UserCredits> {
    return this.set(userId, {
      credits: WEEKLY_CREDITS,
      subscriptionId: opts.subscriptionId,
      email: opts.email,
      currentPeriodEnd: opts.periodEnd,
      lastRefilledAt: Date.now(),
      canceled: false,
    });
  }

  async consume(userId: string): Promise<number | null> {
    // Use an atomic decrement to avoid race conditions.
    try {
      const sb = getSupabase();
      const { data, error } = await sb
        .rpc("consume_credit", { p_user_id: userId });
      if (!error) {
        markSupabaseUp();
        // consume_credit returns { new_balance, error } — null means no credits.
        const row = data as any;
        if (row?.error === "no_credits" || row?.error === "user_not_found") return null;
        return row?.new_balance ?? null;
      }
      markSupabaseDown(error);
      if (supabaseSuspended()) return null;
      // RPC may not exist (first deploy). Fall back to read-then-write.
      const rec = await this.get(userId);
      if (!rec || rec.credits <= 0) return null;
      const next = rec.credits - 1;
      await this.set(userId, { credits: next });
      return next;
    } catch (e) {
      markSupabaseDown(e);
      return null;
    }
  }

  async cancel(userId: string): Promise<void> {
    await this.set(userId, { canceled: true });
  }
}

// ── Unified public API ───────────────────────────────────────────────

// Next.js compiles each route handler into its own bundle, so a module-level
// instance would NOT be shared between /api/credits, /api/create-job, etc.
// Store it on globalThis (same pattern as lib/store.ts).
const inMemory: InMemoryCreditsStore =
  (globalThis as any).__prankoMemCredits ??
  ((globalThis as any).__prankoMemCredits = new InMemoryCreditsStore());
const supabaseStore = new SupabaseCreditsStore();

function useSupabase(): boolean {
  return hasSupabaseConfig() && !supabaseSuspended();
}

export const credits = {
  async get(userId: string): Promise<UserCredits | undefined> {
    if (useSupabase()) {
      const rec = await supabaseStore.get(userId);
      if (rec) return rec;
      if (!supabaseSuspended()) return undefined; // Supabase is healthy — no row.
    }
    return inMemory.get(userId);
  },

  async ensure(userId: string): Promise<UserCredits> {
    if (useSupabase()) {
      const rec = await supabaseStore.ensure(userId);
      if (!supabaseSuspended()) return rec;
    }
    return inMemory.ensure(userId);
  },

  async set(
    userId: string,
    patch: Partial<UserCredits>
  ): Promise<UserCredits> {
    if (useSupabase()) {
      const rec = await supabaseStore.set(userId, patch);
      if (!supabaseSuspended()) return rec;
      return inMemory.set(userId, rec);
    }
    return inMemory.set(userId, patch);
  },

  async refill(
    userId: string,
    opts?: {
      subscriptionId?: string;
      email?: string;
      periodEnd?: number;
    }
  ): Promise<UserCredits> {
    if (useSupabase()) {
      const rec = await supabaseStore.refill(userId, opts);
      if (!supabaseSuspended()) return rec;
      return inMemory.set(userId, rec);
    }
    return inMemory.refill(userId, opts);
  },

  async consume(userId: string): Promise<number | null> {
    if (useSupabase()) {
      const remaining = await supabaseStore.consume(userId);
      if (remaining !== null) return remaining;
      if (!supabaseSuspended()) return null; // Healthy Supabase — truly out of credits.
    }
    return inMemory.consume(userId);
  },

  async cancel(userId: string): Promise<void> {
    if (useSupabase()) {
      await supabaseStore.cancel(userId);
      if (!supabaseSuspended()) return;
    }
    inMemory.cancel(userId);
  },
};

// ── Cookie helpers ───────────────────────────────────────────────────

/** Read or create an anonymous user id from the request cookies. */
export function getOrCreateUserId(): string {
  const jar = cookies();
  const existing = jar.get(USER_COOKIE)?.value;
  if (existing && existing.length >= 8) return existing;
  const fresh = nanoid(24);
  jar.set(USER_COOKIE, fresh, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 365, // 1 year
  });
  return fresh;
}

/** Read an existing user id (or null) without creating one. */
export function getUserId(): string | null {
  return cookies().get(USER_COOKIE)?.value || null;
}