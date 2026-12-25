import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { recordAudit } from "@/lib/auth";
import type { Db } from "@/lib/db/pg/client";
import { campaigns, exchangeRequests, scans } from "@/lib/db/pg/schema";
import { localDate } from "@/lib/exchange/data";
import { leakProblems } from "@/lib/exchange/leak";
import type { ExchangeTransport } from "@/lib/exchange/transport";
import type { PromptRequest } from "./schema";

export const REQUEST_STATUSES = ["received", "rejected", "estimated", "awaiting_approval", "approved", "declined", "running", "done", "failed"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export type RequestRow = typeof exchangeRequests.$inferSelect;
export type HistoryStep = { status: RequestStatus; at: string };

const NEXT: Record<RequestStatus, readonly RequestStatus[]> = {
  received: ["rejected", "estimated"],
  estimated: ["awaiting_approval"],
  awaiting_approval: ["approved", "declined"],
  approved: ["running", "failed"],
  running: ["done", "failed"],
  rejected: [],
  declined: [],
  done: [],
  failed: [],
};
export const OPEN_STATUSES = ["received", "estimated", "awaiting_approval", "approved", "running"] as const satisfies readonly RequestStatus[];

export class RequestStateError extends Error {}

export type Reason = { code: string; reason: string; detail?: string };

/**
 * Moves a request one step, writes the audit row, then the status file. The status in the WHERE clause makes each
 * step happen once, whoever asks. A failed file write is picked up again by syncStatusFiles.
 */
export async function moveTo(
  db: Db,
  transport: ExchangeTransport | null,
  row: RequestRow,
  status: RequestStatus,
  opts: { userId?: string | null; why?: Reason; set?: Partial<typeof exchangeRequests.$inferInsert>; now?: Date } = {},
): Promise<RequestRow> {
  const from = row.status as RequestStatus;
  if (!NEXT[from].includes(status)) throw new RequestStateError(`Request is ${from}; it cannot become ${status}`);
  const now = opts.now ?? new Date();
  const [updated] = await db
    .update(exchangeRequests)
    .set({
      ...opts.set,
      status,
      reasonCode: opts.why?.code ?? null,
      reason: opts.why?.reason ?? null,
      reasonDetail: opts.why?.detail ?? null,
      history: [...(row.history as HistoryStep[]), { status, at: now.toISOString() }],
      updatedAt: now,
      syncedAt: null,
    })
    .where(and(eq(exchangeRequests.id, row.id), eq(exchangeRequests.status, from)))
    .returning();
  if (!updated) throw new RequestStateError("Request was changed by someone else");
  await auditStep(db, updated, opts.userId ?? null);
  await writeStatus(db, transport, updated);
  return updated;
}

export async function auditStep(db: Db, row: RequestRow, userId: string | null): Promise<void> {
  await recordAudit(db, {
    orgId: row.orgId,
    userId,
    action: `request.${row.status}`,
    entityType: "exchange_request",
    entityId: row.id,
    after: { status: row.status, reason_code: row.reasonCode, scan_id: row.scanId },
  });
}

/** What the bot may know about a request. No cost, no provider and no internal detail. */
export async function statusRecord(db: Db, row: RequestRow) {
  const p = row.payload as PromptRequest;
  const [scan] = row.scanId ? await db.select({ createdAt: scans.createdAt }).from(scans).where(eq(scans.id, row.scanId)) : [];
  return {
    schema_version: 1,
    request_id: row.id,
    status: row.status,
    reason_code: row.reasonCode,
    reason: row.reason,
    requested_by: row.requestedBy,
    campaign: p.campaign,
    prompt_count: row.promptCount,
    engines: p.engines,
    draws: p.draws,
    region: p.region,
    received_at: row.receivedAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    scan_date: row.status === "done" && scan ? localDate(scan.createdAt) : null,
    files: row.files,
    history: row.history as HistoryStep[],
  };
}

async function writeStatus(db: Db, transport: ExchangeTransport | null, row: RequestRow): Promise<void> {
  if (!transport) return;
  const file = { name: "status.json", content: `${JSON.stringify(await statusRecord(db, row), null, 2)}\n` };
  try {
    const leaks = leakProblems([file], { allowEmails: [row.requestedBy] });
    if (leaks.length) throw new Error(leaks.join("; "));
    await transport.writeAtomic({ area: "request", requestId: row.id }, [file]);
    await db.update(exchangeRequests).set({ syncedAt: row.updatedAt }).where(eq(exchangeRequests.id, row.id));
  } catch (err) {
    console.error(`[exchange] status of request ${row.id} not written: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Status files that are missing or behind, for example after an approval while the folder was offline. */
export async function syncStatusFiles(db: Db, transport: ExchangeTransport, orgId: string): Promise<number> {
  const rows = await db
    .select()
    .from(exchangeRequests)
    .where(and(eq(exchangeRequests.orgId, orgId), or(isNull(exchangeRequests.syncedAt), lt(exchangeRequests.syncedAt, exchangeRequests.updatedAt))))
    .limit(50);
  for (const row of rows) await writeStatus(db, transport, row);
  return rows.length;
}

export async function requestForScan(db: Db, scanId: string): Promise<RequestRow | null> {
  const [row] = await db.select().from(exchangeRequests).where(eq(exchangeRequests.scanId, scanId));
  return row ?? null;
}

export async function pendingCount(db: Db, orgId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(exchangeRequests)
    .where(and(eq(exchangeRequests.orgId, orgId), eq(exchangeRequests.status, "awaiting_approval")));
  return row?.n ?? 0;
}

export async function campaignNamed(db: Db, orgId: string, name: string) {
  const rows = await db.select().from(campaigns).where(and(eq(campaigns.orgId, orgId), sql`lower(${campaigns.name}) = ${name.toLowerCase()}`));
  return rows.find((c) => c.status !== "archived" && !(c.settings as { legacy?: boolean } | null)?.legacy) ?? null;
}
