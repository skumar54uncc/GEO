import { eq } from "drizzle-orm";
import { ensureCaptureProviders } from "../lib/capture/accounts";
import { CANARY_PROMPT, ensureCanaryPrompt } from "../lib/capture/canary";
import { createAdapter } from "../lib/capture/registry";
import { CHARLOTTE_REGION, ensureNamedRegion } from "../lib/capture/regions";
import { captureDraw, estimateUsd, type DrawPlan } from "../lib/capture/run";
import { drawDetail } from "../lib/capture/service";
import type { ProviderAdapter } from "../lib/capture/types";
import { legacyContext } from "../lib/db/pg/bootstrap";
import { closeDb, getDb, type Db } from "../lib/db/pg/client";
import { scans } from "../lib/db/pg/schema";
import { regionCaveat } from "../lib/ui/regionCaveat";
import { loadEnv } from "./env";

/**
 * One prompt, one draw, Charlotte requested, through the same path a scan uses. This is a paid call.
 *   npm run brightdata:smoke                 prints the estimate, calls nothing
 *   npm run brightdata:smoke -- --approve    makes the one call
 */
export async function smoke(db: Db, opts: { argv: string[]; adapter?: ProviderAdapter; log?: (m: string) => void }): Promise<number> {
  const log = opts.log ?? console.log;
  const adapter = opts.adapter ?? createAdapter("brightdata");
  const { orgId, campaignId } = await legacyContext(db);
  await ensureCaptureProviders(db, orgId);
  const region = await ensureNamedRegion(db, CHARLOTTE_REGION);
  const route = { engine: "perplexity", runner: "ui_provider", provider: "brightdata" } as const;
  const base: Omit<DrawPlan, "scanId" | "promptId"> = { orgId, promptSetId: null, promptText: CANARY_PROMPT, ...route, region, drawIndex: 1 };

  const est = await estimateUsd(db, { ...base, scanId: "estimate", promptId: "" }, adapter);
  log(`Prompt: ${CANARY_PROMPT}`);
  log(`Region requested: ${region.label}. Only the country is sent, so the answer is ${regionCaveat(route.engine, route.runner)}.`);
  log(`Estimate: 1 draw, ${est.usd === null ? "price unknown" : `$${est.usd.toFixed(4)}`} (${est.note ?? "no note"})`);
  log("Bright Data's docs listed its Perplexity scraper as unavailable when this was written (2026-12-25). Check that first.");

  const blockers = [...adapter.missingConfig().map((m) => `Missing ${m}`), ...(est.usd === null ? [est.note ?? "Price unknown"] : [])];
  for (const b of blockers) log(`Cannot run: ${b}`);
  if (!opts.argv.includes("--approve")) {
    log("Nothing was called. Add --approve to make this one paid call.");
    return 0;
  }
  if (blockers.length) return 1;

  const promptId = await ensureCanaryPrompt(db, campaignId);
  const [scan] = await db
    .insert(scans)
    .values({ campaignId, name: "Bright Data smoke test", kind: "capture_test", status: "running", estimate: est, approvedAt: new Date() })
    .returning({ id: scans.id });
  const out = await captureDraw(db, { ...base, scanId: scan.id, promptId }, { adapter });
  const ok = out.status === "ok";
  await db.update(scans).set({ status: ok ? "complete" : "failed" }).where(eq(scans.id, scan.id));
  const d = await drawDetail(db, out.drawId, orgId);
  log(`Result: ${out.status}${out.error ? ` (${out.error})` : ""}. Cost recorded: ${out.costUsd === null ? "unknown" : `$${out.costUsd.toFixed(4)}`}.`);
  log(`Answer: ${d?.answerText.length ?? 0} characters, ${d?.citations.length ?? 0} citations, region_honored = ${d?.regionHonored}.`);
  log(`Draw ${out.drawId}. Compare its raw payload with the field names in lib/capture/adapters/brightdata.ts.`);
  return ok ? 0 : 1;
}

if (/brightdata-smoke\.ts$/.test(process.argv[1] ?? "")) {
  loadEnv();
  smoke(getDb(), { argv: process.argv.slice(2) })
    .then(async (code) => {
      await closeDb();
      process.exit(code);
    })
    .catch(async (err) => {
      console.error(err instanceof Error ? err.message : err);
      await closeDb();
      process.exit(1);
    });
}
