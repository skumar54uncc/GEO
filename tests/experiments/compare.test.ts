import fs from "fs";
import os from "os";
import path from "path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { GET, POST } from "@/app/api/campaigns/[id]/annotations/route";
import { campaignAnnotations, prompts, scans } from "@/lib/db/pg/schema";
import { BRIEF_WORD_LIMIT, wordCount } from "@/lib/exchange/brief";
import { CSV_COLUMNS } from "@/lib/exchange/csv";
import { LocalFolderTransport } from "@/lib/exchange/localFolder";
import { publishScan } from "@/lib/exchange/publish";
import { changeResults, NOT_ENOUGH_SCANS } from "@/lib/experiments/compare";
import { freezePromptSet } from "@/lib/promptSets";
import { answer, readCsv, twoScans } from "../exchange/fixture";
import { cookieFor, req, resetDatabase } from "../helpers";
import { newScan, type Ctx } from "../metrics/dbFixtures";

type Two = Awaited<ReturnType<typeof twoScans>>;
beforeEach(resetDatabase);

/** scans on 1 November and (Charlotte time) 1 December 2026 */
async function change(c: Ctx, o: { on?: string; targets?: string[]; description?: string } = {}) {
  const on = o.on ?? "2026-11-10";
  const [row] = await c.db
    .insert(campaignAnnotations)
    .values({ campaignId: c.campaignId, kind: "content_launch", occurredOn: on, note: "n", change: { url: "https://charlotte.edu/energy", changed_on: on, description: o.description ?? "Added an outcomes table", target_prompt_ids: o.targets ?? c.promptIds.slice(0, 11) } })
    .returning();
  return row;
}
const results = (c: Two, asOf = new Date("2027-06-01")) => changeResults(c.db, { orgId: c.orgId, campaignId: c.campaignId, asOf });
const chatgpt = (r: Awaited<ReturnType<typeof results>>[number]) => r.rows.find((x) => x.engine === "chatgpt" && !x.branded);

describe("H1 change record on an annotation", () => {
  const body = (c: Ctx, over: object = {}) => ({
    kind: "content_launch", occurred_on: "2026-11-10", note: "Energy page",
    change: { url: "https://charlotte.edu/energy", changed_on: "2026-11-09", description: "Added an outcomes table", target_prompt_ids: c.promptIds.slice(0, 2), ...over },
  });
  const post = async (c: Ctx, b: unknown) => POST(req("/x", { method: "POST", cookie: await cookieFor("e@example.edu", "editor"), body: b }), { params: { id: c.campaignId } });

  it("saves it, returns it and still takes an annotation without one", async () => {
    const c = await twoScans();
    expect((await post(c, body(c))).status).toBe(201);
    expect((await post(c, { kind: "press_release", occurred_on: "2026-11-01", note: "Plain" })).status).toBe(201);
    const { annotations } = await (await GET(req("/x", { cookie: await cookieFor("v@example.edu", "viewer") }), { params: { id: c.campaignId } })).json();
    expect(annotations.map((a: { change: unknown }) => a.change)).toEqual([body(c).change, null]);
  });

  it.each([
    ["a script link", { url: "javascript:alert(1)" }],
    ["a date that does not exist", { changed_on: "2026-02-31" }],
    ["no target prompts", { target_prompt_ids: [] }],
    ["an unknown field", { effect: "+20%" }],
  ])("refuses %s", async (_n, over) => {
    const c = await twoScans();
    expect((await post(c, body(c, over))).status).toBe(400);
  });

  it("refuses a target prompt of another campaign", async () => {
    const c = await twoScans();
    expect((await post(c, body(c, { target_prompt_ids: [crypto.randomUUID()] }))).status).toBe(400);
  });
});

describe("H2, H4 before and after a change", () => {
  it("matches McNemar worked out by hand", async () => {
    // Won 3 before and 10 after: 7 prompts gained, none lost. Exact two-sided p = 2 x 0.5^7 = 0.015625.
    const c = await twoScans({ wonThen: 3, wonNow: 10 });
    await change(c);
    const [r] = await results(c);
    expect(r).toMatchObject({ beforeScan: { id: c.before, date: "2026-11-01" }, afterScan: { id: c.after, date: "2026-12-01" }, targetPrompts: 11 });
    expect(chatgpt(r)).toMatchObject({ runner: "ui_provider", pairs: 11, wonBefore: 3, wonAfter: 10, lost: 0, gained: 7, result: "changed" });
    expect(chatgpt(r)!.pValue).toBeCloseTo(0.015625, 10);
  });

  it("calls a small move noise: 5 gained and none lost is p = 0.0625", async () => {
    const c = await twoScans({ wonThen: 3, wonNow: 8 });
    await change(c);
    const row = chatgpt((await results(c))[0])!;
    expect(row).toMatchObject({ gained: 5, lost: 0, result: "within noise" });
    expect(row.pValue).toBeCloseTo(0.0625, 10);
  });

  it("looks at the target prompts only", async () => {
    const c = await twoScans({ wonThen: 3, wonNow: 10 });
    await change(c, { targets: c.promptIds.slice(0, 5) });
    expect(chatgpt((await results(c))[0])).toMatchObject({ pairs: 5, wonBefore: 3, wonAfter: 5 });
  });

  it.each([
    ["before the first scan", "2026-11-01"],
    ["less than 7 days before the last scan", "2026-11-25"],
    ["after the last scan", "2026-12-20"],
  ])("a change %s has not enough scans yet", async (_n, on) => {
    const c = await twoScans();
    await change(c, { on });
    expect((await results(c))[0].rows).toEqual([]);
  });

  it("7 days to the day is enough", async () => {
    const c = await twoScans();
    await change(c, { on: "2026-11-24" });
    expect((await results(c))[0].afterScan?.id).toBe(c.after);
  });

  it("takes the closest scans on each side and never a newer one than the pack", async () => {
    const c = await twoScans();
    await change(c);
    const between = await newScan(c, c.promptSetId, "complete", new Date("2026-11-20T15:00:00Z"));
    await answer(c, between, c.promptIds[0], { us: 1 });
    expect((await results(c))[0].afterScan?.id).toBe(between);
    expect((await results(c, new Date("2026-11-15")))[0].afterScan).toBeNull();
  });

  it("never compares different runners", async () => {
    const c = await twoScans();
    const old = await newScan(c, c.promptSetId, "complete", new Date("2027-01-05T15:00:00Z"));
    const now = await newScan(c, c.promptSetId, "complete", new Date("2027-02-05T15:00:00Z"));
    await answer(c, old, c.promptIds[0], { engine: "gemini", runner: "ui_provider" });
    await answer(c, now, c.promptIds[0], { engine: "gemini", runner: "api_search", us: 1 });
    await change(c, { on: "2027-01-10" });
    const [r] = await results(c);
    expect([r.beforeScan?.id, r.afterScan?.id]).toEqual([old, now]);
    expect(r.rows).toEqual([]);
  });

  it("never compares two prompt set versions, or a request with a scan", async () => {
    const c = await twoScans();
    await c.db.insert(prompts).values({ campaignId: c.campaignId, text: "one more", provenance: "custom", status: "approved" });
    const { set } = await freezePromptSet(c.db, c.orgId, c.campaignId);
    await c.db.update(scans).set({ promptSetId: set.id }).where(eq(scans.id, c.after));
    await change(c);
    expect((await results(c))[0]).toMatchObject({ afterScan: null, rows: [] });
    await c.db.update(scans).set({ promptSetId: c.promptSetId, kind: "request" }).where(eq(scans.id, c.after));
    expect((await results(c))[0]).toMatchObject({ afterScan: null, rows: [] });
  });
});

describe("H3 changes in the pack", () => {
  const publish = async (c: Two) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-ch-"));
    await publishScan(c.db, new LocalFolderTransport(dir), { scanId: c.after });
    const read = (f: string) => fs.readFileSync(path.join(dir, "outbox/latest", f), "utf8");
    return { brief: read("brief.md"), csv: readCsv(read("changes.csv")), raw: read("changes.csv"), manifest: JSON.parse(read("manifest.json")) };
  };

  it("lists each change with its result and never says it was the cause", async () => {
    const c = await twoScans({ wonThen: 3, wonNow: 10 });
    await change(c, { description: "Added a table. Ask jo@example.org" });
    await change(c, { on: "2026-11-28", description: "New headline" });
    const { brief, csv, manifest } = await publish(c);
    expect(brief).toContain("## Changes we made");
    expect(brief).toContain("won 3 of 11 target prompts before, 10 of 11 after (changed)");
    expect(brief).toContain(NOT_ENOUGH_SCANS);
    const section = brief.split("## Changes we made")[1].split("\n## ")[0];
    expect(section).not.toMatch(/caus|because|thanks to|jo@/i);
    expect(wordCount(brief)).toBeLessThan(BRIEF_WORD_LIMIT);
    expect(Object.keys(csv[0])).toEqual([...CSV_COLUMNS["changes.csv"]]);
    expect(csv.find((r) => r.engine === "chatgpt" && r.branded === "n")).toMatchObject({ change_date: "2026-11-10", before_scan: "2026-11-01", after_scan: "2026-12-01", won_before: "3", won_after: "10", gained: "7", lost: "0", p_value: "0.0156", result: "changed" });
    expect(csv[0]).toMatchObject({ change_date: "2026-11-28", engine: "", won_before: "", result: NOT_ENOUGH_SCANS });
    expect(manifest.files.map((f: { name: string }) => f.name)).toContain("changes.csv");
  });

  it("with no changes the file has only its header and the brief has no section", async () => {
    const { brief, raw } = await publish(await twoScans());
    expect(raw).toBe(`${CSV_COLUMNS["changes.csv"].join(",")}\n`);
    expect(brief).not.toContain("Changes we made");
  });
});
