import { beforeEach, describe, expect, it } from "vitest";
import { citedPages } from "@/lib/db/pg/schema";
import { BRIEF_WORD_LIMIT, wordCount } from "@/lib/exchange/brief";
import { ANSWER_CHAR_CAP, CSV_COLUMNS } from "@/lib/exchange/csv";
import { loadPackData } from "@/lib/exchange/data";
import { leakProblems } from "@/lib/exchange/leak";
import { buildCampaignPack, sha256 } from "@/lib/exchange/pack";
import { headlineCells, rollupScan } from "@/lib/metrics/rollup";
import { promptSetHash } from "@/lib/promptSets";
import { newScan, seed } from "../metrics/dbFixtures";
import { resetDatabase } from "../helpers";
import { addGap, answer, file, readCsv, twoScans } from "./fixture";

const now = new Date("2026-12-25T06:00:00Z");
const DIRECTION = /\b(up|down|improved|declined|rose|fell|better|worse|higher|lower)\b/i;
beforeEach(resetDatabase);

describe("F1 manifest", () => {
  it("names the scan, the prompt set, the models and every series, and hashes every other file", async () => {
    process.env.CONTENT_MODEL = "content-x";
    const c = await twoScans();
    const files = buildCampaignPack(await loadPackData(c.db, c.after, now), now);
    const m = JSON.parse(file(files, "manifest.json"));
    expect(m).toMatchObject({
      schema_version: 1, data_kind: "real", org: "UNC Charlotte", campaign: "Energy (legacy captures)",
      // 03:00 UTC is still the evening before in Charlotte.
      scan: { id: c.after, date: "2026-12-01", status: "complete" },
      prompt_set: { label: "v1", sha256: promptSetHash(c.promptIds.map((_, i) => `prompt ${i}`)) },
      judge_model: "judge-x", content_model: "content-x", generated_at: now.toISOString(),
    });
    expect(m.freeze_tag).toMatch(/^(v\d|unknown$)/);
    expect(m.series.map((s: Record<string, string>) => [s.engine, s.runner, s.fidelity, s.region_honored])).toEqual([
      ["chatgpt", "ui_provider", "Captured from the consumer app", "yes"],
      ["claude", "api_search", "API with web search (medium fidelity)", "no"],
    ]);
    expect(m.files.map((f: { name: string }) => f.name)).toEqual(files.map((f) => f.name).filter((n) => n !== "manifest.json"));
    for (const f of m.files) expect(f.sha256).toBe(sha256(file(files, f.name)));
  });
});

describe("F2 brief", () => {
  it("gives each series its own headline, equal to the existing rollup", async () => {
    const c = await twoScans();
    const brief = file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "brief.md");
    const cells = headlineCells((await rollupScan(c.db, { orgId: c.orgId, scanId: c.after })).cells);
    for (const [engine, name] of [["chatgpt", "ChatGPT"], ["claude", "Claude"]]) {
      const w = cells.find((x) => x.key.engine === engine)!.promptsWon!;
      expect(brief).toContain(`- ${name}: Won ${w.won} of ${w.prompts} prompts (likely range ${Math.round(w.ciLow! * 100)}% to ${Math.round(w.ciHigh! * 100)}%). `);
      expect(w.prompts).toBe(11); // the flagged prompt is left out
    }
    expect(brief).toContain("asked for Charlotte, but the engine did not use the location");
    expect(brief).toContain("medium fidelity");
    expect(brief).toContain("Provisional until the 20-answer hand check is complete.");
    expect(brief).toContain("Scan date: 2026-12-01.");
  });

  it("says within noise and never a direction when the change is noise", async () => {
    const c = await twoScans({ wonThen: 3, wonNow: 5 });
    const brief = file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "brief.md");
    const change = brief.split("## Change since the last scan")[1].split("## ")[0];
    expect(change).toContain("(2026-11-01)");
    expect(change).toContain("Within noise: ChatGPT");
    expect(change).not.toMatch(DIRECTION);
    expect(change).toContain("No comparison possible: Claude"); // its location was not honored, so the comparison skips it
  });

  it("states a direction only when the existing test calls it significant", async () => {
    const c = await twoScans({ wonThen: 0, wonNow: 9 });
    const brief = file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "brief.md");
    expect(brief).toContain("- ChatGPT: up, more than chance explains (won 0, now 9, of 11 prompts in both scans)");
  });

  it("names rivals per engine without adding engines together, and gaps with an example and a link", async () => {
    const c = await twoScans();
    await addGap(c);
    const brief = file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "brief.md");
    expect(brief).toContain("- Rival State (rival.example.org): top three on 2 of 2 engines");
    expect(brief).toContain("- Other Tech (own site not cited): top three on 1 of 2 engines");
    expect(brief).toContain("## Content gaps (correlation, not cause)");
    expect(brief).toContain('1. Add an outcomes table to the energy page Example prompt: "prompt 4" Evidence: https://rival.example.org/energy');
  });

  it("stays under 400 words with long gaps and many changes", async () => {
    const c = await twoScans();
    for (let i = 0; i < 5; i++) await addGap(c, { action: "word ".repeat(40) });
    const changes = Array.from({ length: 20 }, () => `- ${"change ".repeat(30)}`);
    const files = buildCampaignPack(await loadPackData(c.db, c.after, now), now, { lines: changes, csv: "" });
    expect(wordCount(file(files, "brief.md"))).toBeLessThan(BRIEF_WORD_LIMIT);
  });

  it("says No data instead of guessing when there is nothing", async () => {
    const c = await seed(12);
    const scan = await newScan(c);
    const brief = file(buildCampaignPack(await loadPackData(c.db, scan, now), now), "brief.md");
    expect(brief.match(/No data/g)!.length).toBeGreaterThanOrEqual(3);
    expect(brief).toContain("No earlier scan of the same prompts to compare with.");
    expect(brief).not.toMatch(/Won \d/);
  });
});

describe("F3 CSV files", () => {
  it("prompts.csv has one row per prompt and series", async () => {
    const c = await twoScans();
    const rows = readCsv(file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "prompts.csv"));
    expect(rows).toHaveLength(24);
    expect(Object.keys(rows[0])).toEqual(CSV_COLUMNS["prompts.csv"]);
    expect(rows[0]).toMatchObject({ prompt: "prompt 0", engine: "chatgpt", runner: "ui_provider", region: "Charlotte", won: "y", answers_naming_us: "3 of 3", our_best_position: "1", cited_domains: "charlotte.edu", branded: "n" });
    expect(rows.find((r) => r.prompt === "prompt 5" && r.engine === "chatgpt")).toMatchObject({ won: "n", answers_naming_us: "0 of 3", our_best_position: "No data", competitors_named: "Rival State" });
    expect(rows.filter((r) => r.branded === "y").map((r) => r.prompt)).toEqual(["prompt 11", "prompt 11"]);
  });

  it("citations.csv counts each page once per citation and is safe to open in a spreadsheet", async () => {
    const c = await twoScans();
    const rows = readCsv(file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "citations.csv"));
    expect(rows[0]).toEqual({ url: "https://rival.example.org/energy", domain: "rival.example.org", owned: "n", title: "'=Energy degrees, compared", h1: "Energy degrees", h2s: "Costs | Jobs", times_cited: "48", engines: "chatgpt; claude" });
    expect(rows[1]).toMatchObject({ domain: "charlotte.edu", owned: "y", title: "No data", times_cited: "12" });
  });

  it("gaps.csv lists the share table, labeled, and hides it under three pages", async () => {
    const c = await twoScans();
    await addGap(c);
    await addGap(c, { n: 2, action: "Thin gap" });
    const rows = readCsv(file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "gaps.csv"));
    expect(rows.every((r) => r.label === "correlation, not cause")).toBe(true);
    expect(rows.filter((r) => r.gap.startsWith("Add")).map((r) => [r.trait, r.value, r.pages_with_it, r.pages_compared])).toEqual([["headline term", "energy", "5", "6"], ["page type", "ranking list", "4", "6"]]);
    expect(rows.filter((r) => r.gap === "Thin gap")).toMatchObject([{ trait: "Too few cited pages", value: "", pages_with_it: "", pages_compared: "" }]);
  });

  it("answers.csv caps text at 4,000 characters and removes emails before the cut", async () => {
    const c = await twoScans();
    const text = `${"x".repeat(ANSWER_CHAR_CAP - 8)} jane.doe@rival.example.org ${"y".repeat(500)}`;
    const id = await answer(c, c.after, c.promptIds[0], { drawIndex: 4, us: 1, text });
    const files = buildCampaignPack(await loadPackData(c.db, c.after, now), now);
    const row = readCsv(file(files, "answers.csv")).find((r) => r.draw_id === id)!;
    expect(row.answer_text).toHaveLength(ANSWER_CHAR_CAP);
    expect(row.answer_text).not.toContain("jane");
    expect(row.names_us).toBe("y");
    expect(leakProblems(files)).toEqual([]);
  });

  it("recommendations.csv has only its header when no strategy was generated", async () => {
    const c = await twoScans();
    expect(file(buildCampaignPack(await loadPackData(c.db, c.after, now), now), "recommendations.csv")).toBe(`${CSV_COLUMNS["recommendations.csv"].join(",")}\n`);
  });
});

describe("F4 display rules", () => {
  async function headline(promptCount: number, drawsEach: number) {
    const c = await seed(promptCount);
    const scan = await newScan(c);
    for (const id of c.promptIds) for (let i = 1; i <= drawsEach; i++) await answer(c, scan, id, { drawIndex: i, us: 1 });
    const files = buildCampaignPack(await loadPackData(c.db, scan, now), now);
    return { brief: file(files, "brief.md"), manifest: JSON.parse(file(files, "manifest.json")) };
  }

  it("under 10 prompts reads Too few prompts, with no number", async () => {
    const { brief, manifest } = await headline(9, 3);
    expect(manifest.series[0].headline).toBe("Too few prompts");
    expect(brief).not.toMatch(/Won \d|%/);
  });

  it("under 30 answers reads Too few answers, with no number", async () => {
    const { brief, manifest } = await headline(12, 2);
    expect(manifest.series[0].headline).toBe("Too few answers");
    expect(brief).not.toMatch(/Won \d|%/);
  });

  it("two series of one engine stay two lines", async () => {
    const c = await seed(12);
    const scan = await newScan(c);
    for (const id of c.promptIds) for (const drawIndex of [1, 2, 3]) {
      await answer(c, scan, id, { engine: "perplexity", runner: "api_search", drawIndex, us: 1 });
      await answer(c, scan, id, { engine: "perplexity", runner: "ui_provider", drawIndex });
    }
    const brief = file(buildCampaignPack(await loadPackData(c.db, scan, now), now), "brief.md");
    expect(brief).toMatch(/Perplexity \(API with web search \(medium fidelity\)\): Won 12 of 12/);
    expect(brief).toMatch(/Perplexity \(Captured from the consumer app\): Won 0 of 12 .*US-level, not Charlotte/);
  });
});

it("pending cited pages are counted, so the pack can be written again when they arrive", async () => {
  const c = await twoScans();
  await c.db.insert(citedPages).values({ canonicalUrl: "https://charlotte.edu/energy" });
  expect((await loadPackData(c.db, c.after, now)).citedPagesPending).toBe(1);
});
