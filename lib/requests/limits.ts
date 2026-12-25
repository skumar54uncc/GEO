import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/pg/client";
import { exchangeRequests } from "@/lib/db/pg/schema";
import { OPEN_STATUSES, type Reason, type RequestRow } from "./lifecycle";

export type RequestLimits = { openPerRequester: number; promptsPer30Days: number; pendingTotal: number };
export const DEFAULT_LIMITS: RequestLimits = { openPerRequester: 3, promptsPer30Days: 90, pendingTotal: 5 };

const whole = (value: string | undefined, fallback: number) => (value && /^\d+$/.test(value.trim()) ? Number(value) : fallback);

export function requestLimits(env: Record<string, string | undefined> = process.env): RequestLimits {
  return {
    openPerRequester: whole(env.SCOUT_EXCHANGE_MAX_OPEN_PER_PERSON, DEFAULT_LIMITS.openPerRequester),
    promptsPer30Days: whole(env.SCOUT_EXCHANGE_MAX_PROMPTS_30_DAYS, DEFAULT_LIMITS.promptsPer30Days),
    pendingTotal: whole(env.SCOUT_EXCHANGE_MAX_PENDING, DEFAULT_LIMITS.pendingTotal),
  };
}

/** Counted on Scout's own clock, never on the date the request claims. Rejected requests do not use up an allowance. */
export async function limitProblem(db: Db, row: RequestRow, limits: RequestLimits, now: Date): Promise<Reason | null> {
  const others = and(eq(exchangeRequests.orgId, row.orgId), ne(exchangeRequests.id, row.id));
  const mine = and(others, eq(exchangeRequests.requestedBy, row.requestedBy));
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const n = sql<number>`count(*)::int`;
  const [[open], [used], [pending]] = await Promise.all([
    db.select({ n }).from(exchangeRequests).where(and(mine, inArray(exchangeRequests.status, [...OPEN_STATUSES]))),
    db
      .select({ n: sql<number>`coalesce(sum(${exchangeRequests.promptCount}), 0)::int` })
      .from(exchangeRequests)
      .where(and(mine, ne(exchangeRequests.status, "rejected"), gt(exchangeRequests.createdAt, since))),
    db.select({ n }).from(exchangeRequests).where(and(others, inArray(exchangeRequests.status, ["received", "estimated", "awaiting_approval"]))),
  ]);
  if (open.n >= limits.openPerRequester) return { code: "too_many_open", reason: `This person already has ${limits.openPerRequester} open requests` };
  if (used.n + row.promptCount > limits.promptsPer30Days)
    return { code: "too_many_prompts", reason: `This would pass ${limits.promptsPer30Days} prompts in 30 days for this person (${used.n} used)` };
  if (pending.n >= limits.pendingTotal) return { code: "too_many_pending", reason: `${limits.pendingTotal} requests are already waiting for approval` };
  return null;
}
