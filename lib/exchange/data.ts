import { and, desc, eq, inArray } from "drizzle-orm";
import { strategyReportOutputSchema, type StrategyReportOutput } from "@/lib/contracts/strategy";
import { isForbiddenSeedMarker } from "@/lib/contracts/demoSeed";
import type { Db } from "@/lib/db/pg/client";
import {
  brands,
  campaigns,
  citations,
  citedPages,
  competitorDomains,
  competitors,
  draws,
  judgeRuns,
  organizations,
  promptSetItems,
  promptSets,
  prompts,
  regions,
  scans,
  strategyReports,
} from "@/lib/db/pg/schema";
import { listCampaignGaps, type GapRecommendationRow } from "@/lib/gaps/list";
import { compareScans, previousComparableScan, type SeriesComparison } from "@/lib/metrics/compare";
import { loadScanDraws, type LoadedScan, type MetricDraw } from "@/lib/metrics/load";
import { headlineCells, loadPersonaMetaForDraws, rollupLoaded } from "@/lib/metrics/rollup";
import type { PromptsWon } from "@/lib/metrics/types";
import { SCHEDULE_TZ } from "@/lib/schedules";

export type SeriesHonored = "yes" | "no" | "unknown" | "mixed";
export type PackSeries = {
  engine: string;
  runner: string;
  regions: string[];
  regionHonored: SeriesHonored;
  /** From the existing rollup's headline cell. Null when the series has no headline cell. */
  won: PromptsWon | null;
};

export type PackPrompt = { id: string; text: string; branded: boolean };
export type PackAnswer = { metric: MetricDraw; text: string; urls: string[] };
export type PackCitation = { url: string; domain: string; owned: boolean; engine: string; title: string | null; h1: string | null; h2s: string[] };

export type PackData = {
  org: { id: string; name: string; slug: string; isDemo: boolean; archivedAt: Date | null };
  brand: { id: string; name: string };
  campaign: { id: string; name: string };
  scan: { id: string; kind: string; status: string; date: string; createdAt: Date };
  promptSet: { label: string; sha256: string | null } | null;
  judgeModels: string[];
  loaded: LoadedScan;
  series: PackSeries[];
  prompts: PackPrompt[];
  regionNames: Map<string, string>;
  answers: PackAnswer[];
  citations: PackCitation[];
  competitors: Map<string, { name: string; domains: string[] }>;
  previous: { date: string; comparisons: SeriesComparison[] } | null;
  gaps: GapRecommendationRow[];
  strategy: { output: StrategyReportOutput; date: string } | null;
  /** Cited pages whose title and headings are not fetched yet. The poller republishes once this reaches zero. */
  citedPagesPending: number;
  /** True when any answer in the scan carries a demo or fixture marker. */
  seeded: boolean;
};

/** Calendar date on campus, so an evening scan is not dated tomorrow. */
export function localDate(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: SCHEDULE_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

const CHUNK = 5000;
async function inChunks<T>(ids: string[], fn: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await fn(ids.slice(i, i + CHUNK))));
  return out;
}

function honoredOf(values: Set<string>): SeriesHonored {
  if (values.size === 1) return [...values][0] as SeriesHonored;
  return values.size === 0 ? "unknown" : "mixed";
}

/** Everything a pack is built from. Read only: stored answers and the existing metric functions, nothing computed anew. */
export async function loadPackData(db: Db, scanId: string, now: Date = new Date()): Promise<PackData> {
  const [row] = await db
    .select({ scan: scans, campaign: campaigns, org: organizations, brand: brands, set: promptSets })
    .from(scans)
    .innerJoin(campaigns, eq(campaigns.id, scans.campaignId))
    .innerJoin(organizations, eq(organizations.id, campaigns.orgId))
    .innerJoin(brands, eq(brands.id, campaigns.brandId))
    .leftJoin(promptSets, eq(promptSets.id, scans.promptSetId))
    .where(eq(scans.id, scanId));
  if (!row) throw new Error("Scan not found");
  const orgId = row.org.id;
  const campaignId = row.campaign.id;

  const loaded = await loadScanDraws(db, { scanId, orgId });
  const rollup = rollupLoaded(loaded, { now, personaMeta: await loadPersonaMetaForDraws(db, loaded.draws) });
  const headline = headlineCells(rollup.cells);

  const allDraws = await db
    .select({ id: draws.id, promptId: draws.promptId, engine: draws.engine, runner: draws.runner, regionId: draws.regionId, honored: draws.regionHonored, experimental: draws.experimental, seedMarker: draws.seedMarker, text: draws.answerText })
    .from(draws)
    .where(eq(draws.scanId, scanId));
  const regionIds = [...new Set(allDraws.map((d) => d.regionId))];
  const regionRows = regionIds.length ? await db.select().from(regions).where(inArray(regions.id, regionIds)) : [];
  const regionNames = new Map(regionRows.map((r) => [r.id, r.city ?? r.state ?? r.label]));

  const bySeries = new Map<string, { engine: string; runner: string; regions: Set<string>; honored: Set<string> }>();
  const validIds = new Set(loaded.draws.map((d) => d.drawId));
  for (const d of allDraws) {
    if (d.experimental) continue;
    const key = `${d.engine}|${d.runner}`;
    const s = bySeries.get(key) ?? { engine: d.engine, runner: d.runner, regions: new Set<string>(), honored: new Set<string>() };
    s.regions.add(regionNames.get(d.regionId) ?? "unknown");
    if (validIds.has(d.id)) s.honored.add(d.honored);
    bySeries.set(key, s);
  }
  const series = [...bySeries.keys()].sort().map((key) => {
    const s = bySeries.get(key)!;
    const cell = headline.find((c) => c.key.engine === s.engine && c.key.runner === s.runner);
    return { engine: s.engine, runner: s.runner, regions: [...s.regions].sort(), regionHonored: honoredOf(s.honored), won: cell?.promptsWon ?? null };
  });

  const items = row.set
    ? await db
        .select({ id: prompts.id, text: promptSetItems.promptTextSnapshot, branded: prompts.branded, seq: prompts.seq })
        .from(promptSetItems)
        .innerJoin(prompts, eq(prompts.id, promptSetItems.promptId))
        .where(eq(promptSetItems.promptSetId, row.set.id))
    : await inChunks([...new Set(allDraws.map((d) => d.promptId))], (chunk) =>
        db.select({ id: prompts.id, text: prompts.text, branded: prompts.branded, seq: prompts.seq }).from(prompts).where(inArray(prompts.id, chunk)),
      );
  const asked = new Set(allDraws.map((d) => d.promptId));
  const packPrompts = items
    .filter((p) => asked.has(p.id))
    .sort((a, b) => a.seq - b.seq)
    .map(({ id, text, branded }) => ({ id, text, branded }));

  const drawIds = loaded.draws.map((d) => d.drawId);
  const engineOf = new Map(loaded.draws.map((d) => [d.drawId, d.engine]));
  const citationRows = await inChunks(drawIds, (chunk) => db.select().from(citations).where(inArray(citations.drawId, chunk)));
  citationRows.sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9) || (a.id < b.id ? -1 : 1));
  const urls = [...new Set(citationRows.map((c) => c.canonicalUrl ?? c.url))];
  const pages = new Map((await inChunks(urls, (chunk) => db.select().from(citedPages).where(inArray(citedPages.canonicalUrl, chunk)))).map((p) => [p.canonicalUrl, p]));
  const urlsByDraw = new Map<string, string[]>();
  for (const c of citationRows) urlsByDraw.set(c.drawId, [...(urlsByDraw.get(c.drawId) ?? []), c.canonicalUrl ?? c.url]);

  const textById = new Map(allDraws.map((d) => [d.id, d.text ?? ""]));
  const judges = await inChunks(drawIds, (chunk) => db.selectDistinct({ model: judgeRuns.judgeModel }).from(judgeRuns).where(inArray(judgeRuns.drawId, chunk)));

  const compRows = await db.select().from(competitors).where(eq(competitors.orgId, orgId));
  const compDomains = compRows.length
    ? await db.select().from(competitorDomains).where(inArray(competitorDomains.competitorId, compRows.map((c) => c.id)))
    : [];

  const prev = row.scan.kind === "scan" ? await previousComparableScan(db, scanId) : null;
  const [report] = await db.select().from(strategyReports).where(eq(strategyReports.campaignId, campaignId)).orderBy(desc(strategyReports.createdAt)).limit(1);
  const strategyOutput = report ? strategyReportOutputSchema.safeParse(report.output) : null;
  const gaps = (await listCampaignGaps(db, { orgId, campaignId })).recommendations.filter((g) => g.kind === "gap" && (g.status === "open" || g.status === "in_progress"));

  return {
    org: { id: orgId, name: row.org.name, slug: row.org.slug, isDemo: row.org.isDemo, archivedAt: row.org.archivedAt },
    brand: { id: row.brand.id, name: row.brand.name },
    campaign: { id: campaignId, name: row.campaign.name },
    scan: { id: scanId, kind: row.scan.kind, status: row.scan.status, date: localDate(row.scan.createdAt), createdAt: row.scan.createdAt },
    promptSet: row.set ? { label: row.set.label ?? `v${row.set.version}`, sha256: row.set.sha256 } : null,
    judgeModels: [...new Set(judges.map((j) => j.model))].sort(),
    loaded,
    series,
    prompts: packPrompts,
    regionNames,
    answers: loaded.draws.map((metric) => ({ metric, text: textById.get(metric.drawId) ?? "", urls: urlsByDraw.get(metric.drawId) ?? [] })),
    citations: citationRows.map((c) => {
      const url = c.canonicalUrl ?? c.url;
      const page = pages.get(url);
      return { url, domain: c.domain, owned: c.sourceClass === "owned", engine: engineOf.get(c.drawId)!, title: page?.title ?? c.title, h1: page?.h1 ?? null, h2s: page?.h2s ?? [] };
    }),
    competitors: new Map(compRows.map((c) => [c.id, { name: c.name, domains: compDomains.filter((d) => d.competitorId === c.id).map((d) => d.domain) }])),
    previous: prev ? { date: localDate(prev.createdAt), comparisons: await compareScans(db, prev.id, scanId, { orgId }) } : null,
    gaps,
    strategy: report && strategyOutput?.success ? { output: strategyOutput.data, date: localDate(report.createdAt) } : null,
    citedPagesPending: urls.filter((u) => pages.get(u)?.fetchStatus === "pending").length,
    seeded: allDraws.some((d) => isForbiddenSeedMarker(d.seedMarker)),
  };
}

/** Cited pages of a scan that are still waiting to be fetched. */
export async function pendingCitedPages(db: Db, scanId: string): Promise<number> {
  const rows = await db
    .selectDistinct({ url: citedPages.canonicalUrl })
    .from(citations)
    .innerJoin(draws, eq(draws.id, citations.drawId))
    .innerJoin(citedPages, eq(citedPages.canonicalUrl, citations.canonicalUrl))
    .where(and(eq(draws.scanId, scanId), eq(citedPages.fetchStatus, "pending")));
  return rows.length;
}
