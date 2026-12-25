import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureCaptureProviders } from "@/lib/capture/accounts";
import { createBrightDataAdapter } from "@/lib/capture/adapters/brightdata";
import { createDataForSeoAdapter } from "@/lib/capture/adapters/dataforseo";
import { approveScan, planScan, runScan } from "@/lib/capture/batch";
import { CHARLOTTE_REGION, ensureNamedRegion } from "@/lib/capture/regions";
import { ROUTES } from "@/lib/capture/registry";
import type { ProviderAdapter } from "@/lib/capture/types";
import { legacyContext } from "@/lib/db/pg/bootstrap";
import { getDb } from "@/lib/db/pg/client";
import { alerts, draws, prompts, scans } from "@/lib/db/pg/schema";
import { resetDatabase } from "../helpers";
import { bdEnv, bdFetch, clock, json } from "./brightdataHelpers";

const UI = { engine: "perplexity" as const, runner: "ui_provider" as const, provider: "brightdata" as const };

async function setup() {
  const db = getDb();
  const { orgId, campaignId } = await legacyContext(db);
  await ensureCaptureProviders(db, orgId);
  const region = await ensureNamedRegion(db, CHARLOTTE_REGION);
  const rows = await db.insert(prompts).values([1, 2].map((i) => ({ campaignId, text: `p${i}`, provenance: "custom" as const, status: "approved" as const }))).returning();
  const spec = { promptIds: rows.map((r) => r.id), routes: [ROUTES.perplexity.primary, UI], regionIds: [region.id], draws: 3, canary: true };
  return { db, orgId, campaignId, region, spec };
}
const bd = (script: Parameters<typeof bdFetch>[0], perRecordUsd?: number) => {
  const f = bdFetch(script);
  const c = clock();
  return { f, adapter: createBrightDataAdapter({ env: bdEnv, fetch: f.fetch, sleep: c.sleep, now: c.now, perRecordUsd }) };
};
/** The primary series, answered by a stub. */
const primary: ProviderAdapter = {
  ...createDataForSeoAdapter({ env: { DATAFORSEO_LOGIN: "l", DATAFORSEO_PASSWORD: "p", DATAFORSEO_PERPLEXITY_MODEL: "sonar" } }),
  capture: async () => ({ status: "ok", answerText: "a", citations: [], fanoutQueries: [], modelBuild: "m", regionHonored: "yes", raw: {}, costUnits: 1, costUsd: 0.001, latencyMs: 1, searchUsed: true }),
};

describe("B6: Bright Data canary", () => {
  beforeEach(resetDatabase);

  it.each([
    ["the job fails", { progress: [json({ status: "failed" })] }],
    ["the service returns no result, as its docs say it does now", { snapshot: [json([])] }],
    ["the answer field is missing", { snapshot: [json([{ something_else: "x" }])] }],
  ])("%s: one canary draw, the series is dropped, the primary series still completes", async (_n, script) => {
    const c = await setup();
    const m = bd(script, 0.01);
    const adapters = { dataforseo: primary, brightdata: m.adapter };
    const { scanId } = await planScan(c.db, { orgId: c.orgId, campaignId: c.campaignId, kind: "dry_run", name: "t", spec: c.spec, adapters });
    expect((await approveScan(c.db, scanId, { userId: null, via: "test" })).ok).toBe(true);
    const run = await runScan(c.db, scanId, { orgId: c.orgId, adapters });
    expect(m.f.posts()).toHaveLength(1);
    expect(run.canaries.map((x) => [x.route.provider, x.ok])).toEqual([["dataforseo", true], ["brightdata", false]]);
    const rows = await c.db.select().from(draws).where(eq(draws.scanId, scanId));
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.provider === "dataforseo" && r.status === "ok")).toBe(true);
    expect((await c.db.select().from(alerts)).map((a) => a.kind)).toEqual(["canary_failed"]);
    const [scan] = await c.db.select().from(scans).where(eq(scans.id, scanId));
    expect(scan.status).toBe("partial");
  });
});
