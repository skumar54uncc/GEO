import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureCaptureProviders } from "@/lib/capture/accounts";
import { createBrightDataAdapter } from "@/lib/capture/adapters/brightdata";
import { createDataForSeoAdapter } from "@/lib/capture/adapters/dataforseo";
import { approveScan, planScan } from "@/lib/capture/batch";
import { BRIGHTDATA_PER_RECORD_USD } from "@/lib/capture/pricing";
import { CHARLOTTE_REGION, ensureNamedRegion } from "@/lib/capture/regions";
import { ROUTES } from "@/lib/capture/registry";
import { captureDraw } from "@/lib/capture/run";
import type { ProviderAdapter } from "@/lib/capture/types";
import { legacyContext } from "@/lib/db/pg/bootstrap";
import { getDb } from "@/lib/db/pg/client";
import { costLedger, draws, prompts, providerAccounts } from "@/lib/db/pg/schema";
import { resetDatabase } from "../helpers";
import { bdEnv, bdFetch, clock } from "./brightdataHelpers";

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

describe("B7: Bright Data price", () => {
  beforeEach(resetDatabase);

  const plan = async (creditUnitUsd: string | null) => {
    const c = await setup();
    await c.db.update(providerAccounts).set({ creditUnitUsd }).where(and(eq(providerAccounts.orgId, c.orgId), eq(providerAccounts.provider, "brightdata")));
    const m = bd({});
    const res = await planScan(c.db, { orgId: c.orgId, campaignId: c.campaignId, kind: "scan", name: "t", spec: c.spec, adapters: { dataforseo: primary, brightdata: m.adapter } });
    return { ...c, ...res, m, cell: res.estimate.cells.find((x) => x.provider === "brightdata")! };
  };

  it("is unconfirmed, so it is not a number in the code", () => {
    expect(BRIGHTDATA_PER_RECORD_USD).toBeNull();
  });

  it.each([null, "0", "0.000"])("unit price %s: the estimate says PRICE NEEDED, never zero dollars, and approval is refused", async (unit) => {
    const p = await plan(unit);
    expect(p.cell).toMatchObject({ usdEach: null, usd: null });
    expect(p.cell.note).toMatch(/^PRICE NEEDED/);
    expect(p.estimate.totalUsd).toBeNull();
    expect(p.estimate.refusals.join(" ")).toMatch(/PRICE NEEDED/);
    expect(await approveScan(p.db, p.scanId, { userId: null, via: "test" })).toMatchObject({ ok: false });

    const out = await captureDraw(p.db, { orgId: p.orgId, scanId: p.scanId, promptId: p.spec.promptIds[0], promptSetId: null, promptText: "p", ...UI, region: p.region, drawIndex: 1 }, { adapter: p.m.adapter });
    expect(out.status).toBe("blocked");
    expect(p.m.f.calls).toHaveLength(0);
    expect(await p.db.select().from(costLedger)).toHaveLength(0);
  });

  it("a price an admin confirms in Settings is used for the estimate", async () => {
    const p = await plan("0.02");
    expect(p.cell).toMatchObject({ usdEach: 0.02, draws: 7, usd: 0.14 });
    expect(p.estimate.refusals).toEqual([]);
  });
});
