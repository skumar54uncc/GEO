import { and, desc, eq, inArray } from "drizzle-orm";
import { providerDisplayName } from "@/lib/budget/providers";
import { approveScan, type ScanEstimate } from "@/lib/capture/batch";
import { scanOwned } from "@/lib/capture/service";
import { spentThisMonth } from "@/lib/cost/guard";
import type { Db } from "@/lib/db/pg/client";
import { exchangeRequests, providerAccounts, scans } from "@/lib/db/pg/schema";
import type { ExchangeTransport } from "@/lib/exchange/transport";
import { sendJob } from "@/lib/jobs";
import { QUEUES } from "@/lib/queues";
import { estimateExceedsApproved, REESTIMATE_OVERAGE_RATIO } from "@/lib/schedules";
import { moveTo, pendingCount, RequestStateError, type RequestRow } from "./lifecycle";
import { estimateProblem, reestimate, type PlanDeps } from "./plan";
import { cleanText, type PromptRequest } from "./schema";

export class RequestNotFoundError extends Error {
  constructor() {
    super("Request not found");
  }
}

async function requestOwned(db: Db, orgId: string, id: string): Promise<RequestRow> {
  const [row] = await db.select().from(exchangeRequests).where(and(eq(exchangeRequests.id, id), eq(exchangeRequests.orgId, orgId)));
  if (!row) throw new RequestNotFoundError();
  return row;
}

/**
 * A person's click in Scout. Prices the plan again first, then takes the same approval path as every other scan.
 * approveScan starts a scan at most once, so a double click cannot run it twice.
 */
export async function approveRequest(
  db: Db,
  transport: ExchangeTransport | null,
  opts: { orgId: string; userId: string; requestId: string } & PlanDeps,
): Promise<{ request: RequestRow; jobId: string | null }> {
  const row = await requestOwned(db, opts.orgId, opts.requestId);
  if (row.status !== "awaiting_approval" || !row.scanId) throw new RequestStateError(`Request is ${row.status}, not awaiting approval`);
  const scanId = await scanOwned(db, opts.orgId, row.scanId);
  const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
  const shown = (scan.estimate as ScanEstimate).totalUsd;
  const fresh = await reestimate(db, scan, opts.orgId, opts);
  const problem = await estimateProblem(db, opts.orgId, fresh);
  if (problem) throw new RequestStateError(`Not approved: ${problem.detail ?? problem.reason}`);
  if (estimateExceedsApproved(fresh.totalUsd, shown)) {
    await db.update(scans).set({ estimate: fresh }).where(and(eq(scans.id, scanId), eq(scans.status, "awaiting_approval")));
    throw new RequestStateError(`The estimate went from $${shown} to $${fresh.totalUsd}, more than ${REESTIMATE_OVERAGE_RATIO * 100}% up. Check it and approve again.`);
  }
  const ok = await approveScan(db, scanId, { userId: opts.userId, via: "ui" });
  if (!ok.ok) throw new RequestStateError(ok.reason ?? "Not approved");
  const request = await moveTo(db, transport, row, "approved", { userId: opts.userId, set: { decidedBy: opts.userId, decidedAt: new Date() } });
  const jobId = await sendJob(QUEUES.scanRun, { scan_id: scanId, org_id: opts.orgId });
  return { request, jobId };
}

export async function declineRequest(
  db: Db,
  transport: ExchangeTransport | null,
  opts: { orgId: string; userId: string; requestId: string; reason?: string },
): Promise<RequestRow> {
  const row = await requestOwned(db, opts.orgId, opts.requestId);
  if (row.status !== "awaiting_approval" || !row.scanId) throw new RequestStateError(`Request is ${row.status}, not awaiting approval`);
  // Closing the scan first means a declined plan can no longer be approved from anywhere else.
  const closed = await db
    .update(scans)
    .set({ status: "failed", pausedReason: "Request declined" })
    .where(and(eq(scans.id, row.scanId), eq(scans.status, "awaiting_approval")))
    .returning({ id: scans.id });
  if (!closed.length) throw new RequestStateError("This scan was already started");
  const said = cleanText(opts.reason ?? "").slice(0, 300);
  return moveTo(db, transport, row, "declined", {
    userId: opts.userId,
    why: { code: "declined", reason: said || "Declined in Scout" },
    set: { decidedBy: opts.userId, decidedAt: new Date() },
  });
}

export type RequestView = Awaited<ReturnType<typeof listRequestViews>>[number];

/** For the Requests page: newest first, with the estimate and what is left under each provider's caps. */
export async function listRequestViews(db: Db, orgId: string) {
  const rows = await db.select().from(exchangeRequests).where(eq(exchangeRequests.orgId, orgId)).orderBy(desc(exchangeRequests.createdAt)).limit(100);
  const scanIds = rows.flatMap((r) => (r.scanId ? [r.scanId] : []));
  const scanRows = scanIds.length ? await db.select({ id: scans.id, status: scans.status, estimate: scans.estimate }).from(scans).where(inArray(scans.id, scanIds)) : [];
  const accounts = await db.select().from(providerAccounts).where(eq(providerAccounts.orgId, orgId));
  const spent = new Map<string, number>();
  for (const a of accounts) spent.set(a.provider, await spentThisMonth(db, orgId, a.provider));
  return rows.map((r) => {
    const p = r.payload as PromptRequest;
    const scan = scanRows.find((s) => s.id === r.scanId);
    const est = (scan?.estimate ?? null) as ScanEstimate | null;
    const providers = [...new Set(est?.cells.map((c) => c.provider) ?? [])];
    return {
      id: r.id,
      status: r.status,
      requested_by: r.requestedBy,
      campaign: p.campaign,
      prompts: p.prompts,
      engines: p.engines,
      draws: p.draws,
      region: p.region,
      note: p.note ?? null,
      reason: r.reasonDetail ?? r.reason,
      created_at: r.createdAt.toISOString(),
      scan_id: r.scanId,
      scan_status: scan?.status ?? null,
      estimate: est ? { usd: est.totalUsd, answers: est.totalDraws } : null,
      caps: providers.map((provider) => {
        const a = accounts.find((x) => x.provider === provider);
        const month = a?.monthlyBudgetUsd == null ? null : Number(a.monthlyBudgetUsd);
        return {
          provider: providerDisplayName(provider),
          this_request_usd: est!.cells.filter((c) => c.provider === provider).reduce((s, c) => s + (c.usd ?? 0), 0),
          month_left_usd: month === null ? null : Math.max(0, month - (spent.get(provider) ?? 0)),
          per_scan_cap_usd: a?.perScanCapUsd == null ? null : Number(a.perScanCapUsd),
        };
      }),
    };
  });
}

export { pendingCount };
