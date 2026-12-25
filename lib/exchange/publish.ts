import { and, eq, sql } from "drizzle-orm";
import { recordAudit } from "@/lib/auth";
import { DEFAULT_ORG_SLUG } from "@/lib/db/pg/bootstrap";
import type { Db } from "@/lib/db/pg/client";
import { auditLog } from "@/lib/db/pg/schema";
import { packChanges } from "@/lib/experiments/pack";
import { loadPackData, pendingCitedPages, type PackData } from "./data";
import { leakProblems } from "./leak";
import { buildCampaignPack } from "./pack";
import type { ExchangeTransport } from "./transport";

export const PUBLISH_ACTION = "exchange.publish";

export class PublishRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishRefused";
  }
}

/** Only real, finished UNC Charlotte data may leave the laptop. */
export function assertPublishable(d: PackData): void {
  if (d.org.isDemo) throw new PublishRefused("Demo organizations are never published");
  if (d.org.archivedAt) throw new PublishRefused("Archived organizations are never published");
  if (d.org.slug !== DEFAULT_ORG_SLUG) throw new PublishRefused("Only the UNC Charlotte organization is published");
  if (d.scan.status !== "complete" && d.scan.status !== "partial") throw new PublishRefused(`Scan is ${d.scan.status}, not finished`);
  if (d.seeded) throw new PublishRefused("Scan contains demo or test fixture answers");
  if (!d.loaded.draws.length) throw new PublishRefused("Scan has no judged answers yet");
}

export type PublishResult = { archive: string; latest: boolean; files: string[]; citedPagesPending: number };

/**
 * Writes one campaign scan's pack to outbox/archive, and to outbox/latest unless a newer scan is already there.
 * Everything is built and checked for leaks before the first byte is written.
 */
export async function publishScan(db: Db, transport: ExchangeTransport, opts: { scanId: string; userId?: string | null; now?: Date }): Promise<PublishResult> {
  const now = opts.now ?? new Date();
  const d = await loadPackData(db, opts.scanId, now);
  assertPublishable(d);
  if (d.scan.kind !== "scan") throw new PublishRefused(`Scan kind "${d.scan.kind}" is not a campaign scan`);

  const files = buildCampaignPack(d, now, await packChanges(db, d));
  const leaks = leakProblems(files);
  if (leaks.length) throw new PublishRefused(`Leak check failed: ${leaks.join("; ")}`);

  const [newest] = await db
    .select({ at: sql<string | null>`max(${auditLog.after}->>'scan_created_at')` })
    .from(auditLog)
    .where(and(eq(auditLog.orgId, d.org.id), eq(auditLog.action, PUBLISH_ACTION)));
  const createdAt = d.scan.createdAt.toISOString();
  const latest = !newest?.at || createdAt >= newest.at;
  const archive = `${d.scan.date}_${d.scan.id}`;
  await transport.writeAtomic({ area: "archive", name: archive }, files);
  if (latest) await transport.writeAtomic({ area: "latest" }, files);
  await recordAudit(db, {
    orgId: d.org.id,
    userId: opts.userId ?? null,
    action: PUBLISH_ACTION,
    entityType: "scan",
    entityId: d.scan.id,
    after: { scan_created_at: createdAt, latest, cited_pages_pending: d.citedPagesPending },
  });
  return { archive, latest, files: files.map((f) => f.name), citedPagesPending: d.citedPagesPending };
}

/**
 * Cited pages are fetched after judging, so the first pack can lack titles and headings. Once they are all in,
 * the newest pack is written again. Returns the scan id when it did.
 */
export async function republishWhenPagesReady(db: Db, transport: ExchangeTransport, orgId: string): Promise<string | null> {
  const [last] = await db
    .select({ scanId: auditLog.entityId, after: auditLog.after })
    .from(auditLog)
    .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, PUBLISH_ACTION)))
    .orderBy(sql`${auditLog.at} desc`)
    .limit(1);
  const pending = Number((last?.after as { cited_pages_pending?: number } | null)?.cited_pages_pending ?? 0);
  if (!last?.scanId || pending === 0 || (await pendingCitedPages(db, last.scanId)) > 0) return null;
  await publishScan(db, transport, { scanId: last.scanId });
  return last.scanId;
}
