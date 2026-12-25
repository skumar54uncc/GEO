import { and, eq, inArray, max } from "drizzle-orm";
import type { Db } from "@/lib/db/pg/client";
import { draws, exchangeRequests, scans } from "@/lib/db/pg/schema";
import { loadPackData } from "@/lib/exchange/data";
import { leakProblems } from "@/lib/exchange/leak";
import { buildRequestPack } from "@/lib/exchange/pack";
import { assertPublishable, PublishRefused } from "@/lib/exchange/publish";
import type { ExchangeTransport } from "@/lib/exchange/transport";
import { moveTo, requestForScan, type Reason, type RequestRow } from "./lifecycle";

const HOUR = 3_600_000;
/** How long results wait for page titles, and for judging, before they go out without the missing part. */
const PAGES_WAIT_MS = HOUR;
const JUDGE_WAIT_MS = 24 * HOUR;

/** A capture run began. Called by the worker, so "running" means running and not just approved. */
export async function requestScanStarted(db: Db, transport: ExchangeTransport | null, scanId: string): Promise<void> {
  const row = await requestForScan(db, scanId);
  if (row?.status === "approved") await moveTo(db, transport, row, "running");
}

/**
 * Follows the scan of one request: running, then done with its pack, or failed. `judged` is true right after the
 * metrics rollup, when a few answers without a judge result are final and not just late.
 */
export async function advanceRequest(db: Db, transport: ExchangeTransport, start: RequestRow, opts: { judged?: boolean; now?: Date } = {}): Promise<RequestRow> {
  let row = start;
  if (!row.scanId || (row.status !== "approved" && row.status !== "running" && row.status !== "awaiting_approval")) return row;
  const now = opts.now ?? new Date();
  const [scan] = await db.select().from(scans).where(eq(scans.id, row.scanId));
  const fail = async (why: Reason) => moveTo(db, transport, row, "failed", { why, now });
  const run = async () => {
    if (row.status === "approved") row = await moveTo(db, transport, row, "running", { now });
  };

  if (row.status === "awaiting_approval") {
    // A decline that was cut off after it closed the scan.
    if (scan.status === "failed" && !scan.approvedAt) return moveTo(db, transport, row, "declined", { why: { code: "declined", reason: "Declined in Scout" }, now });
    // Approved through the scan's own approve button instead of the Requests page.
    if (scan.status === "awaiting_approval" || !scan.approvedAt) return row;
    row = await moveTo(db, transport, row, "approved", { userId: scan.approvedBy, set: { decidedBy: scan.approvedBy, decidedAt: scan.approvedAt }, now });
  }
  if (scan.status === "failed") return fail({ code: "scan_failed", reason: "The run failed. Nothing was measured.", detail: scan.pausedReason ?? undefined });
  // Scout has no resume for a run the stop-loss paused, so waiting for one would hold the request open for good.
  if (scan.status === "paused") return fail({ code: "stopped", reason: "A safety limit stopped the run before it finished", detail: scan.pausedReason ?? undefined });
  if (scan.status !== "complete" && scan.status !== "partial") {
    const [{ last }] = await db.select({ last: max(draws.capturedAt) }).from(draws).where(eq(draws.scanId, scan.id));
    if (last) await run();
    return row;
  }

  await run();
  const d = await loadPackData(db, scan.id, now);
  const [{ last }] = await db.select({ last: max(draws.capturedAt) }).from(draws).where(eq(draws.scanId, scan.id));
  const age = last ? now.getTime() - last.getTime() : Infinity;
  const unjudged = d.loaded.excluded.unjudged;
  const none = d.loaded.draws.length === 0;
  // With no judge result at all something is wrong on our side. Judging can be run again, so this is not the end yet.
  if (unjudged > 0 && (none || !opts.judged) && age < JUDGE_WAIT_MS) return row;
  if (none) return fail(unjudged > 0 ? { code: "not_judged", reason: "The answers were collected but could not be scored" } : { code: "no_answers", reason: "No engine returned a usable answer" });
  if (d.citedPagesPending > 0 && age < PAGES_WAIT_MS) return row;

  try {
    assertPublishable(d);
    const files = buildRequestPack(d);
    const leaks = leakProblems(files);
    if (leaks.length) throw new PublishRefused(`Leak check failed: ${leaks.join("; ")}`);
    await transport.writeAtomic({ area: "request", requestId: row.id }, files);
    // The status goes last: once it says done, every file is there.
    return moveTo(db, transport, row, "done", { set: { files: files.map((f) => f.name) }, now });
  } catch (err) {
    if (err instanceof PublishRefused) return fail({ code: "not_published", reason: "The run finished, but Scout could not share the results", detail: err.message });
    throw err;
  }
}

/** Every request that is still moving. One that cannot be handled now is tried again on the next poll. */
export async function advanceRequests(db: Db, transport: ExchangeTransport, orgId: string, log: (m: string) => void, now?: Date): Promise<void> {
  const rows = await db
    .select()
    .from(exchangeRequests)
    .where(and(eq(exchangeRequests.orgId, orgId), inArray(exchangeRequests.status, ["awaiting_approval", "approved", "running"])));
  for (const row of rows) {
    try {
      const next = await advanceRequest(db, transport, row, { now });
      if (next.status !== row.status) log(`[exchange] request ${row.id}: ${next.status}`);
    } catch (err) {
      log(`[exchange] request ${row.id} not advanced: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
