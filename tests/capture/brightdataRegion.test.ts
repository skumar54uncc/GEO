import { beforeEach, describe, expect, it } from "vitest";
import { parseBrightDataRecords } from "@/lib/capture/adapters/brightdata";
import { leadershipPdfBlocks } from "@/lib/exports/leadershipPdf";
import { leadershipPdfInputFromCells, type PdfCell } from "@/lib/exports/leadershipPdfInput";
import { rollupCampaignDashboard, rollupScan } from "@/lib/metrics/rollup";
import { listOverviewQuestions } from "@/lib/overview/questions";
import { buildOverview } from "@/lib/overview/summary";
import { chartCaptionText } from "@/lib/ui/chartCaption";
import { charlotteSeries, regionCaveat, seriesPlain, US_LEVEL_LABEL } from "@/lib/ui/regionCaveat";
import { resetDatabase } from "../helpers";
import { addDraw, newScan, seed } from "../metrics/dbFixtures";
import { answer, bdReq, CLT } from "./brightdataHelpers";

const cell = (runner: string, won: number): PdfCell => ({ engine: "perplexity", runner, won, prompts: 30, rate: won / 30, ciLow: 0.1, ciHigh: 0.9, draws: 90 });

describe("B4: the Perplexity app series is US-level, never a Charlotte number", () => {
  beforeEach(resetDatabase);

  it("a Charlotte or North Carolina request is recorded as not honored; a US request is honored", () => {
    const honored = (region: typeof CLT) => parseBrightDataRecords(bdReq({ region }), [answer()], { latencyMs: 1, raw: null, perRecordUsd: null }).regionHonored;
    expect(honored(CLT)).toBe("no");
    expect(honored({ ...CLT, city: null })).toBe("no");
    expect(honored({ ...CLT, city: null, state: null })).toBe("yes");
  });

  it("only that series carries the label, in captions and series names", () => {
    expect(US_LEVEL_LABEL).toBe("US-level, not Charlotte");
    expect(regionCaveat("perplexity", "ui_provider")).toBe(US_LEVEL_LABEL);
    expect(regionCaveat("perplexity", "api_search")).toBeNull();
    expect(seriesPlain("perplexity", "ui_provider")).toContain(US_LEVEL_LABEL);
    const caption = (runner: string) => chartCaptionText({ engine: "perplexity", runner, n: 90 });
    expect(caption("ui_provider")).toContain(US_LEVEL_LABEL);
    expect(caption("api_search")).not.toContain(US_LEVEL_LABEL);
    expect(charlotteSeries([cell("ui_provider", 30), cell("api_search", 3)]).map((c) => c.runner)).toEqual(["api_search"]);
  });

  it("PDF: listed apart with the label; the headline stays on the primary series even when the app series wins more", () => {
    const input = leadershipPdfInputFromCells({
      organization: { name: "UNC Charlotte", isDemo: false }, campaign: { name: "Energy", topic: "" },
      cells: [cell("ui_provider", 29), cell("api_search", 12)],
      target: { metric: "prompts_won", engine: "perplexity", value: 0.5, date: "2027-01-01" } as never,
      trendLabel: null, analystNote: null, baselineDate: null, latestScan: null,
    });
    expect(input.headline).toMatchObject({ runner: "api_search", won: 12 });
    expect(input.engines.map((e) => e.runner)).toEqual(["api_search"]);
    const blocks = leadershipPdfBlocks(input);
    expect(blocks.find((b) => b.title === "Headline")!.lines.join(" ")).not.toContain("29 of 30");
    const apart = blocks.find((b) => b.title?.includes(US_LEVEL_LABEL))!;
    expect(apart.lines.join(" ")).toContain("29 of 30");
    // Scans without the series produce exactly the blocks they did before.
    expect(leadershipPdfBlocks({ ...input, usLevelEngines: [] }).length).toBe(blocks.length - 1);
  });

  it("stored draws: left out of the Charlotte cell and out of overview headlines, listed apart", async () => {
    const c = await seed(10);
    const scan = await newScan(c);
    for (const p of c.promptIds) for (const drawIndex of [1, 2, 3]) {
      await addDraw(c, scan, p, { engine: "perplexity", runner: "ui_provider", provider: "brightdata", regionHonored: "no", brand: true, drawIndex });
      await addDraw(c, scan, p, { engine: "perplexity", runner: "api_search", regionHonored: "yes", searchUsed: true, brand: false, drawIndex });
    }
    const { cells } = await rollupScan(c.db, { orgId: c.orgId, scanId: scan });
    const charlotte = cells.find((x) => x.key.runner === "ui_provider" && x.key.regionId === c.regionId)!;
    expect(charlotte).toMatchObject({ draws: 0, regionExcluded: 30 });
    const card = (await buildOverview(c.db, c.orgId)).campaigns.find((x) => x.campaignId === c.campaignId)!;
    expect(card.headlines.map((h) => h.runner)).toEqual(["api_search"]);
    expect(card.usLevel).toMatchObject([{ engine: "perplexity", runner: "ui_provider", won: 10, prompts: 10 }]);
  });

  it("adding the app series changes no number that combines engines: competitor shares, question counts", async () => {
    const c = await seed(10);
    const run = async (withApp: boolean) => {
      const scan = await newScan(c);
      for (const p of c.promptIds) for (const drawIndex of [1, 2, 3]) {
        await addDraw(c, scan, p, { engine: "chatgpt", brand: drawIndex === 1, drawIndex });
        await addDraw(c, scan, p, { engine: "perplexity", runner: "api_search", searchUsed: true, brand: false, drawIndex });
        if (withApp) await addDraw(c, scan, p, { engine: "perplexity", runner: "ui_provider", provider: "brightdata", regionHonored: "no", brand: true, drawIndex });
      }
      const dash = await rollupCampaignDashboard(c.db, { orgId: c.orgId, campaignId: c.campaignId });
      const q = await listOverviewQuestions(c.db, { orgId: c.orgId, scanId: scan, engine: "perplexity" });
      const last = dash.competitorsByIndex.find((x) => x.index === "chat")!.trend.at(-1)!;
      return { institutions: dash.institutions, ranks: last.ranks, tabs: q.tabCounts, named: q.rows.map((r) => r.namedByEngines) };
    };
    const without = await run(false);
    expect(without.institutions[0].mentions).toBe(10);
    expect(await run(true)).toEqual(without);
  });
});
