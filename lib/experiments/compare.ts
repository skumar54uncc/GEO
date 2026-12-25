import { and, asc, eq, inArray, isNotNull, lte } from "drizzle-orm";
import type { Db } from "@/lib/db/pg/client";
import { campaignAnnotations, promptSets, regions, scans } from "@/lib/db/pg/schema";
import { localDate } from "@/lib/exchange/data";
import { compareOutcomes, wonByPromptFromDraws } from "@/lib/metrics/compare";
import { loadScanDraws, type MetricDraw } from "@/lib/metrics/load";

/** Answers need time to pick up a changed page, so the scan after a change is at least this many days later. */
export const SETTLE_DAYS = 7;
export const NOT_ENOUGH_SCANS = "Not enough scans yet";

type ScanRef = { id: string; date: string };
export type ChangeRow = {
  engine: string;
  runner: string;
  region: string;
  branded: boolean;
  /** Target prompts with a valid, scored answer in both scans. */
  pairs: number;
  wonBefore: number;
  wonAfter: number;
  gained: number;
  lost: number;
  pValue: number;
  /** What was measured. It never says why. */
  result: "within noise" | "changed";
};
export type ChangeResult = {
  id: string;
  changedOn: string;
  url: string;
  description: string;
  targetPrompts: number;
  beforeScan: ScanRef | null;
  afterScan: ScanRef | null;
  /** Empty means not enough scans yet. */
  rows: ChangeRow[];
};

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * For each recorded change: the last scan before it and the first scan at least 7 days after it, on the same frozen
 * prompt set. Series are compared like with like (engine, runner, provider, region) by the existing scan comparison,
 * on the target prompts only. `asOf` keeps a pack from reporting on scans newer than itself.
 */
export async function changeResults(db: Db, opts: { orgId: string; campaignId: string; asOf: Date }): Promise<ChangeResult[]> {
  const changes = await db
    .select({ id: campaignAnnotations.id, change: campaignAnnotations.change })
    .from(campaignAnnotations)
    .where(and(eq(campaignAnnotations.campaignId, opts.campaignId), isNotNull(campaignAnnotations.change)));
  if (!changes.length) return [];

  const scanRows = await db
    .select({ id: scans.id, createdAt: scans.createdAt, promptSetId: scans.promptSetId })
    .from(scans)
    .innerJoin(promptSets, eq(promptSets.id, scans.promptSetId))
    .where(and(eq(scans.campaignId, opts.campaignId), eq(scans.kind, "scan"), inArray(scans.status, ["complete", "partial"]), isNotNull(promptSets.frozenAt), lte(scans.createdAt, opts.asOf)))
    .orderBy(asc(scans.createdAt));
  const timeline = scanRows.map((s) => ({ ...s, date: localDate(s.createdAt) }));
  const regionNames = new Map((await db.select().from(regions)).map((r) => [r.id, r.city ?? r.state ?? r.label]));

  const loaded = new Map<string, MetricDraw[]>();
  const drawsOf = async (scanId: string) => {
    if (!loaded.has(scanId)) loaded.set(scanId, (await loadScanDraws(db, { scanId, orgId: opts.orgId })).draws);
    return loaded.get(scanId)!;
  };

  const out: ChangeResult[] = [];
  for (const { id, change } of changes) {
    if (!change) continue;
    const before = timeline.filter((s) => s.date < change.changed_on).at(-1);
    const after = before && timeline.find((s) => s.date >= addDays(change.changed_on, SETTLE_DAYS) && s.promptSetId === before.promptSetId);
    let rows: ChangeRow[] = [];
    if (before && after) {
      const targets = new Set(change.target_prompt_ids);
      const outcomes = async (scanId: string) => wonByPromptFromDraws((await drawsOf(scanId)).filter((d) => targets.has(d.promptId)));
      rows = compareOutcomes(await outcomes(before.id), await outcomes(after.id)).map((c) => ({
        engine: c.series.engine,
        runner: c.series.runner,
        region: regionNames.get(c.series.regionId) ?? "",
        branded: c.series.branded,
        pairs: c.pairs,
        wonBefore: c.wonBefore,
        wonAfter: c.wonAfter,
        gained: c.c,
        lost: c.b,
        pValue: c.pValue,
        result: c.label === "within noise" ? "within noise" : "changed",
      }));
    }
    out.push({
      id,
      changedOn: change.changed_on,
      url: change.url,
      description: change.description,
      targetPrompts: change.target_prompt_ids.length,
      beforeScan: before ? { id: before.id, date: before.date } : null,
      afterScan: after ? { id: after.id, date: after.date } : null,
      rows,
    });
  }
  return out.sort((a, b) => (a.changedOn < b.changedOn ? 1 : a.changedOn > b.changedOn ? -1 : a.id < b.id ? -1 : 1));
}
