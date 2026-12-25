import { eq, max } from "drizzle-orm";
import { computeScanEstimate, planScan, type ScanEstimate } from "@/lib/capture/batch";
import { ensureNamedRegion, REGION_CATALOG } from "@/lib/capture/regions";
import { batchSpec } from "@/lib/capture/service";
import type { Db } from "@/lib/db/pg/client";
import { campaigns, prompts, promptSetItems, promptSets, scans } from "@/lib/db/pg/schema";
import { FIREWORKS_MODELS_URL, modelsForScanPreflight, preflightFireworksModels } from "@/lib/fireworks/preflight";
import { loadAliases } from "@/lib/judge/aliases";
import { promptSetHash } from "@/lib/promptSets";
import { isLocationBiasedPrompt } from "@/lib/prompts/branded";
import { providerCapCrossed } from "@/lib/schedules";
import type { Reason, RequestRow } from "./lifecycle";
import type { PromptRequest } from "./schema";

/** Kind of every scan that came from a request. Core screens and comparisons read kind "scan" only. */
export const REQUEST_SCAN_KIND = "request";
export const REQUEST_PROMPT_TAG = "exchange_request";

class Refused extends Error {
  constructor(readonly why: Reason) {
    super(why.reason);
  }
}

/** Lets the free model list through and nothing else. The preflight's fallback is a paid completion, so it is cut off here. */
const listOnlyFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url !== FIREWORKS_MODELS_URL || (init?.method ?? "GET") !== "GET") throw new Error("Paid model check is not allowed before approval");
  return fetch(input, init);
};

/** Null when the models are served, or when that cannot be told for free: approval runs the full check again. */
async function modelProblem(db: Db, orgId: string): Promise<Reason | null> {
  const refuse = (detail: string): Reason => ({ code: "not_ready", reason: "Scout is not set up to run this right now", detail });
  let modelIds: string[];
  try {
    modelIds = modelsForScanPreflight();
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  try {
    const res = await preflightFireworksModels(db, { orgId, modelIds, fetchImpl: listOnlyFetch });
    return res.ok ? null : refuse(res.reason);
  } catch {
    return null;
  }
}

/** Public words for an estimate Scout will not offer. Amounts and settings stay in the detail. */
export async function estimateProblem(db: Db, orgId: string, estimate: ScanEstimate): Promise<Reason | null> {
  const caps = await providerCapCrossed(db, orgId, estimate);
  if (caps.crossed) return { code: "over_cap", reason: "The estimate would cross a spending cap", detail: caps.detail ?? undefined };
  if (!estimate.refusals.length) return null;
  const detail = estimate.refusals.join("; ");
  const cap = /cap|budget|balance/i.test(detail);
  return cap
    ? { code: "over_cap", reason: "The estimate would cross a spending cap", detail }
    : { code: "not_ready", reason: "Scout is not set up to run this right now", detail };
}

export type PlanDeps = { adapters?: Parameters<typeof planScan>[1]["adapters"] };

/**
 * Plans the scan and prices it. Nothing is called and nothing is approved. The prompts are stored as rejected for the
 * core set and their prompt set is never frozen, so no freeze, schedule or comparison can pick them up. When the
 * estimate is refused, everything written here is rolled back.
 */
export async function planRequest(db: Db, row: RequestRow, campaignId: string, deps: PlanDeps = {}): Promise<{ ok: true; scanId: string } | { ok: false; why: Reason }> {
  const problem = await modelProblem(db, row.orgId);
  if (problem) return { ok: false, why: problem };
  const p = row.payload as PromptRequest;
  try {
    const scanId = await db.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const [campaign] = await tx.select({ brandId: campaigns.brandId }).from(campaigns).where(eq(campaigns.id, campaignId));
      const aliases = await loadAliases(tx, row.orgId, campaign.brandId);
      const inserted = await tx
        .insert(prompts)
        .values(
          p.prompts.map((text) => ({
            campaignId,
            text,
            branded: isLocationBiasedPrompt(text, aliases),
            provenance: "custom" as const,
            status: "rejected" as const,
            tags: [REQUEST_PROMPT_TAG],
            note: `Asked for in request ${row.id}. Kept out of the core set.`,
          })),
        )
        .returning({ id: prompts.id, text: prompts.text });
      const [{ v }] = await tx.select({ v: max(promptSets.version) }).from(promptSets).where(eq(promptSets.campaignId, campaignId));
      const [set] = await tx
        .insert(promptSets)
        .values({ campaignId, version: (v ?? 0) + 1, label: `Request ${row.id} from ${row.requestedBy}`, sha256: promptSetHash(p.prompts) })
        .returning({ id: promptSets.id });
      await tx.insert(promptSetItems).values(inserted.map((x) => ({ promptSetId: set.id, promptId: x.id, promptTextSnapshot: x.text })));

      const region = await ensureNamedRegion(tx, REGION_CATALOG.find((r) => r.key === p.region)!);
      const { spec } = await batchSpec(tx, row.orgId, { campaign_id: campaignId, prompt_ids: inserted.map((x) => x.id), engines: p.engines, region_ids: [region.id], draws: p.draws });
      const planned = await planScan(tx, { orgId: row.orgId, campaignId, promptSetId: set.id, kind: "dry_run", name: `Request ${row.id}`, spec, adapters: deps.adapters });
      const why = await estimateProblem(tx, row.orgId, planned.estimate);
      if (why) throw new Refused(why);
      await tx.update(scans).set({ kind: REQUEST_SCAN_KIND }).where(eq(scans.id, planned.scanId));
      return planned.scanId;
    });
    return { ok: true, scanId };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, why: err.why };
    throw err;
  }
}

/** The same plan at today's prices. */
export async function reestimate(db: Db, scan: typeof scans.$inferSelect, orgId: string, deps: PlanDeps = {}): Promise<ScanEstimate> {
  return computeScanEstimate(db, { orgId, promptSetId: scan.promptSetId, spec: (scan.estimate as ScanEstimate).spec, adapters: deps.adapters });
}
