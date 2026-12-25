import fs from "fs";
import os from "os";
import path from "path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyContext } from "@/lib/db/pg/bootstrap";
import { getDb } from "@/lib/db/pg/client";
import { auditLog, citedPages, organizations, scans } from "@/lib/db/pg/schema";
import { seedFullDemoOrg } from "@/lib/demo/seedMarked";
import { LocalFolderTransport } from "@/lib/exchange/localFolder";
import { publishScan, republishWhenPagesReady } from "@/lib/exchange/publish";
import { README_FOR_BOT } from "@/lib/exchange/readme";
import { afterRollup } from "@/lib/exchange/worker";
import { resetDatabase } from "../helpers";
import { newScan } from "../metrics/dbFixtures";
import { answer, twoScans } from "./fixture";

let dir: string;
let t: LocalFolderTransport;
beforeEach(async () => {
  await resetDatabase();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-ex-"));
  t = new LocalFolderTransport(dir);
});
afterEach(() => {
  delete process.env.SCOUT_EXCHANGE_ENABLED;
  delete process.env.SCOUT_EXCHANGE_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});
const p = (...x: string[]) => path.join(dir, ...x);
const FILES = ["answers.csv", "brief.md", "citations.csv", "gaps.csv", "manifest.json", "prompts.csv", "recommendations.csv"];
const latestScan = () => JSON.parse(fs.readFileSync(p("outbox/latest/manifest.json"), "utf8")).scan.id;

describe("F publisher", () => {
  it("writes the archive and latest, and records it", async () => {
    const c = await twoScans();
    const res = await publishScan(c.db, t, { scanId: c.after });
    expect(res).toMatchObject({ archive: `2026-12-01_${c.after}`, latest: true });
    expect(fs.readdirSync(p("outbox/latest")).sort()).toEqual(expect.arrayContaining(FILES));
    expect(fs.readFileSync(p("outbox/archive", res.archive, "brief.md"))).toEqual(fs.readFileSync(p("outbox/latest/brief.md")));
    expect(await c.db.select().from(auditLog).where(eq(auditLog.action, "exchange.publish"))).toHaveLength(1);
  });

  it("publishing an older scan again does not push the newest one out of latest", async () => {
    const c = await twoScans();
    await publishScan(c.db, t, { scanId: c.after });
    expect((await publishScan(c.db, t, { scanId: c.before })).latest).toBe(false);
    expect(latestScan()).toBe(c.after);
    expect(fs.readdirSync(p("outbox/archive"))).toHaveLength(2);
  });

  it("never publishes a demo or archived organization", async () => {
    const db = getDb();
    const demo = await seedFullDemoOrg(db);
    const [demoScan] = await db.select({ id: scans.id }).from(scans).where(eq(scans.campaignId, demo.campaignIds[0]));
    await expect(publishScan(db, t, { scanId: demoScan.id })).rejects.toThrow(/Demo/);
    const c = await twoScans();
    await db.update(organizations).set({ archivedAt: new Date() }).where(eq(organizations.id, c.orgId));
    await expect(publishScan(db, t, { scanId: c.after })).rejects.toThrow(/Archived/);
    expect(fs.readdirSync(p("outbox/latest"))).toEqual([]);
    expect(fs.readdirSync(p("outbox/archive"))).toEqual([]);
  });

  it("refuses other organizations, unfinished scans, fixture answers and leaks, and writes nothing", async () => {
    const c = await twoScans();
    const running = await newScan(c, c.promptSetId, "running");
    await answer(c, running, c.promptIds[0], { us: 1 });
    await expect(publishScan(c.db, t, { scanId: running })).rejects.toThrow(/not finished/);
    const seeded = await newScan(c);
    await answer(c, seeded, c.promptIds[0], { us: 1, seedMarker: "test_fixture:v1" });
    await expect(publishScan(c.db, t, { scanId: seeded })).rejects.toThrow(/fixture/);
    const leaky = await newScan(c);
    await answer(c, leaky, c.promptIds[0], { us: 1, text: "token sk-a1b2c3d4e5f6a7b8c9d0a1b2c3d4" });
    await expect(publishScan(c.db, t, { scanId: leaky })).rejects.toThrow("Leak check failed: answers.csv: API key or credential");
    await c.db.update(organizations).set({ slug: "someone-else" }).where(eq(organizations.id, c.orgId));
    await expect(publishScan(c.db, t, { scanId: c.after })).rejects.toThrow(/Only the UNC Charlotte/);
    expect(fs.readdirSync(p("outbox/archive"))).toEqual([]);
  });

  it("writes the pack again once cited pages have been fetched", async () => {
    const c = await twoScans();
    await c.db.insert(citedPages).values({ canonicalUrl: "https://charlotte.edu/energy" });
    await publishScan(c.db, t, { scanId: c.after });
    expect(await republishWhenPagesReady(c.db, t, c.orgId)).toBeNull();
    await c.db.update(citedPages).set({ fetchStatus: "fetched", title: "Our energy page" }).where(eq(citedPages.canonicalUrl, "https://charlotte.edu/energy"));
    expect(await republishWhenPagesReady(c.db, t, c.orgId)).toBe(c.after);
    expect(fs.readFileSync(p("outbox/latest/citations.csv"), "utf8")).toContain("Our energy page");
    expect(await republishWhenPagesReady(c.db, t, c.orgId)).toBeNull();
  });
});

describe("F worker hook after the metrics rollup", () => {
  it("does nothing while the exchange is off", async () => {
    const c = await twoScans();
    process.env.SCOUT_EXCHANGE_DIR = dir;
    await afterRollup(c.db, { scanId: c.after, log: () => {} });
    expect(fs.readdirSync(p("outbox/archive"))).toEqual([]);
  });

  it("publishes when on, and a refusal is logged, never thrown", async () => {
    const c = await twoScans();
    Object.assign(process.env, { SCOUT_EXCHANGE_ENABLED: "true", SCOUT_EXCHANGE_DIR: dir });
    const log = vi.fn();
    await afterRollup(c.db, { scanId: c.after, log });
    expect(latestScan()).toBe(c.after);
    const { campaignId } = await legacyContext(c.db);
    const [test] = await c.db.insert(scans).values({ campaignId, kind: "capture_test", status: "complete" }).returning();
    await afterRollup(c.db, { scanId: test.id, log });
    await c.db.update(organizations).set({ archivedAt: new Date() }).where(eq(organizations.id, c.orgId));
    await expect(afterRollup(c.db, { scanId: c.after, log })).resolves.toBeUndefined();
    expect(log.mock.calls.flat().join("\n")).toContain("not published: Archived");
  });
});

describe("F5 bot readme", () => {
  it.each([
    "Answer only from files in `outbox/`",
    "Always name the scan date",
    "Scout has no data on that yet",
    "Never claim a page change caused a ranking change",
    "`requests/inbox/`",
    "docs/SCOUT_EXCHANGE_CONTRACT.md",
    "needs SK's approval, usually the next working day",
    "Never promise results, dates or costs",
  ])("says: %s", (rule) => {
    expect(README_FOR_BOT.replace(/\s+/g, " ")).toContain(rule);
    expect(fs.readFileSync(p("README_FOR_BOT.md"), "utf8")).toBe(README_FOR_BOT);
  });
});
