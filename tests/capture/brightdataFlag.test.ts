import fs from "fs";
import path from "path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildFundingPage } from "@/lib/budget/funding";
import { createBrightDataAdapter } from "@/lib/capture/adapters/brightdata";
import { planScan } from "@/lib/capture/batch";
import { ROUTES, allRoutes, optionalRoutes } from "@/lib/capture/registry";
import { batchSpec } from "@/lib/capture/service";
import { legacyContext } from "@/lib/db/pg/bootstrap";
import { getDb } from "@/lib/db/pg/client";
import { prompts, scans } from "@/lib/db/pg/schema";
import { resetDatabase } from "../helpers";
import { bdEnv, bdFetch, bdReq, memoryJournal } from "./brightdataHelpers";
import { rc3Snapshot, SNAPSHOT_ENV } from "./rc3Snapshot";

const FLAG = "PERPLEXITY_UI_PROVIDER";
/** Written by running tests/capture/rc3Snapshot.ts inside a checkout of the v1.0-rc3 tag. */
const RC3 = JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/capture/rc3_routes_and_estimates.json"), "utf8"));
const UI_ROUTE = { engine: "perplexity", runner: "ui_provider", provider: "brightdata" };

describe("PERPLEXITY_UI_PROVIDER", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    for (const k of [FLAG, "BRIGHTDATA_API_KEY", ...Object.keys(SNAPSHOT_ENV)]) saved[k] = process.env[k];
    Object.assign(process.env, SNAPSHOT_ENV);
    delete process.env[FLAG];
    await resetDatabase();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });

  it.each([undefined, "", "off", "true", "Bright Data"])("flag %s: routes and estimates are byte-identical to v1.0-rc3", async (value) => {
    if (value !== undefined) process.env[FLAG] = value;
    const { perDraw, pilotShares, ...plan } = (await rc3Snapshot()) as typeof RC3;
    const { perDraw: rcPerDraw, pilotShares: rcShares, ...rcPlan } = RC3;
    expect(JSON.stringify(plan)).toBe(JSON.stringify(rcPlan));
    // The budget tables gain one row for the unrouted provider; every existing number is unchanged.
    expect(perDraw).toEqual({ ...rcPerDraw, brightdata: 0 });
    expect(pilotShares).toEqual({ ...rcShares, brightdata: 0 });
  });

  it("flag off: the adapter itself refuses, even with a key present, and calls nothing", async () => {
    const f = bdFetch({});
    const a = createBrightDataAdapter({ env: { ...bdEnv, [FLAG]: "off" }, fetch: f.fetch, perRecordUsd: 0.5 });
    expect(a.missingConfig()).toEqual([`${FLAG}=brightdata`]);
    expect((await a.capture({ ...bdReq(), trigger: memoryJournal() })).status).toBe("blocked");
    expect(f.calls).toHaveLength(0);
  });

  async function plan() {
    const db = getDb();
    const { orgId, campaignId } = await legacyContext(db);
    const rows = await db.insert(prompts).values([1, 2].map((i) => ({ campaignId, text: `p${i}`, provenance: "custom" as const, status: "approved" as const }))).returning();
    const spec = await batchSpec(db, orgId, { campaign_id: campaignId, prompt_ids: rows.map((r) => r.id), name: "t" });
    const adapters = { brightdata: createBrightDataAdapter({ env: bdEnv, fetch: bdFetch({}).fetch, perRecordUsd: 0.5 }) };
    return { db, orgId, ...(await planScan(db, { orgId, ...spec, adapters })) };
  }

  it("flag on: the scan plans both Perplexity series and the estimate includes the Bright Data cost", async () => {
    process.env[FLAG] = "brightdata";
    expect(ROUTES.perplexity.primary).toEqual({ engine: "perplexity", runner: "api_search", provider: "dataforseo" });
    expect(optionalRoutes()).toEqual([UI_ROUTE]);
    expect(allRoutes()).toEqual([...RC3.allRoutes, UI_ROUTE]);
    const { db, scanId, estimate } = await plan();
    const px = estimate.cells.filter((c) => c.engine === "perplexity");
    expect(px.map((c) => `${c.runner}|${c.provider}`).sort()).toEqual(["api_search|dataforseo", "ui_provider|brightdata"]);
    // 2 prompts x 3 draws + 1 canary, at the injected test price of $0.50.
    expect(px.find((c) => c.provider === "brightdata")).toMatchObject({ draws: 7, usd: 3.5 });
    expect(estimate.totalUsd).toBeCloseTo(estimate.cells.reduce((s, c) => s + c.usd!, 0), 6);
    const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
    expect(scan.status).toBe("awaiting_approval");
  });

  it("flag on: choosing other engines does not add it", async () => {
    process.env[FLAG] = "brightdata";
    const db = getDb();
    const { orgId, campaignId } = await legacyContext(db);
    const [p] = await db.insert(prompts).values({ campaignId, text: "p", provenance: "custom", status: "approved" }).returning();
    const s = await batchSpec(db, orgId, { campaign_id: campaignId, prompt_ids: [p.id], engines: ["chatgpt"] });
    expect(s.spec.routes).toEqual([ROUTES.chatgpt.primary]);
  });

  it("budget page: $0 while off; unknown with a warning while on, never $0", async () => {
    const { orgId } = await legacyContext(getDb());
    const row = async () => {
      const page = await buildFundingPage(getDb(), orgId);
      return { ...page.providers.find((p) => p.provider === "brightdata")!, warnings: page.capWarnings.join(" ") };
    };
    expect(await row()).toMatchObject({ role: "optional", pilotShareUsd: 0, monthlyShareUsd: 0, monthlyBudgetUsd: 10, perScanCapUsd: 5 });
    process.env[FLAG] = "brightdata";
    const on = await row();
    expect(on).toMatchObject({ pilotShareUsd: null, monthlyShareUsd: null });
    expect(on.warnings).toMatch(/PRICE NEEDED/);
  });
});
