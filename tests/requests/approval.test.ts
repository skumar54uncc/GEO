import fs from "fs";
import os from "os";
import path from "path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as decide } from "@/app/api/requests/[id]/route";
import { GET as list } from "@/app/api/requests/route";
import { runScan } from "@/lib/capture/batch";
import { citationAggregates } from "@/lib/citations/aggregates";
import { citedPages, competitorAliases, competitors, draws, exchangeRequests, organizations, providerAccounts, scans } from "@/lib/db/pg/schema";
import { LocalFolderTransport } from "@/lib/exchange/localFolder";
import { afterRollup, beforeScanRun } from "@/lib/exchange/worker";
import { loadAliases } from "@/lib/judge/aliases";
import { judgeDraw } from "@/lib/judge/v2";
import { intakeRequests } from "@/lib/requests/intake";
import { syncStatusFiles } from "@/lib/requests/lifecycle";
import { advanceRequests } from "@/lib/requests/results";
import { cookieFor, req, resetDatabase } from "../helpers";
import { readCsv } from "../exchange/fixture";
import { adaptersOf, energyCampaign, fakeProvider, REQUESTER, requestRow, validRequest } from "./helpers";

const jobs = vi.hoisted(() => [] as Array<{ queue: string; data: Record<string, string> }>);
vi.mock("@/lib/jobs", () => ({
  sendJob: async (queue: string, data: Record<string, string>) => {
    jobs.push({ queue, data });
    return `job-${jobs.length}`;
  },
}));

let dir: string;
let t: LocalFolderTransport;
let provider: ReturnType<typeof fakeProvider>;
let c: Awaited<ReturnType<typeof energyCampaign>>;
const p = (...x: string[]) => path.join(dir, ...x);
const ENV = { SCOUT_EXCHANGE_ENABLED: "true", DATAFORSEO_LOGIN: "l", DATAFORSEO_PASSWORD: "p", DATAFORSEO_PERPLEXITY_MODEL: "sonar", DATAFORSEO_CLAUDE_MODEL: "claude-sonnet-5-5" };
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  await resetDatabase();
  jobs.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-ap-"));
  for (const [k, v] of Object.entries({ ...ENV, SCOUT_EXCHANGE_DIR: dir })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  t = new LocalFolderTransport(dir);
  provider = fakeProvider(0.001); // under the real estimate, so the stop-loss stays quiet
  c = await energyCampaign();
  await c.db.insert(providerAccounts).values({ orgId: c.orgId, provider: "fireworks" }).onConflictDoNothing();
  vi.stubGlobal("fetch", async () => {
    throw new Error("no network in this test");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waiting(over: Record<string, unknown> = {}): Promise<string> {
  const r: Record<string, unknown> = { ...validRequest(), engines: ["chatgpt", "gemini"], ...over };
  fs.writeFileSync(p("requests/inbox", `${r.request_id}.json`), JSON.stringify(r));
  await intakeRequests(c.db, t, c.orgId, { allowlist: new Set([REQUESTER]) });
  expect((await requestRow(r.request_id as string)).status).toBe("awaiting_approval");
  return r.request_id as string;
}
const post = (id: string, cookie: string, body: unknown = { action: "approve" }) => decide(req(`/api/requests/${id}`, { method: "POST", cookie, body }), { params: { id } });
const status = (id: string) => JSON.parse(fs.readFileSync(p("outbox/requests", id, "status.json"), "utf8"));
const editor = () => cookieFor("editor@example.edu", "editor");

/** What the worker does after an approval, with a fake provider and a fake judge. */
async function runApproved(id: string) {
  const row = await requestRow(id);
  await beforeScanRun(c.db, { scanId: row.scanId!, log: () => {} });
  expect(status(id).status).toBe("running");
  await runScan(c.db, row.scanId!, { orgId: c.orgId, log: () => {}, adapters: adaptersOf(provider) } as Parameters<typeof runScan>[2]);
  const aliases = await loadAliases(c.db, c.orgId, c.brandId);
  for (const d of await c.db.select().from(draws).where(eq(draws.scanId, row.scanId!)))
    await judgeDraw(c.db, d.id, { orgId: c.orgId, aliases, chat: async () => ({ ok: true, text: "{}", promptTokens: 1, completionTokens: 1, error: null, hitTokenCeiling: false }) } as Parameters<typeof judgeDraw>[2]);
  await afterRollup(c.db, { scanId: row.scanId!, log: () => {} });
  return row;
}

describe("G5 who can approve", () => {
  it("viewers can neither see nor decide requests", async () => {
    const id = await waiting();
    const viewer = await cookieFor("viewer@example.edu", "viewer");
    expect((await list(req("/api/requests", { cookie: viewer }))).status).toBe(403);
    expect((await post(id, viewer)).status).toBe(403);
    expect((await post(id, viewer, { action: "decline" })).status).toBe(403);
    expect((await requestRow(id)).status).toBe("awaiting_approval");
    expect(jobs).toEqual([]);
  });

  it("another organization's request cannot be seen or approved", async () => {
    const id = await waiting();
    const [other] = await c.db.insert(organizations).values({ name: "Other", slug: "other" }).returning();
    await c.db.update(exchangeRequests).set({ orgId: other.id }).where(eq(exchangeRequests.id, id));
    const cookie = await editor();
    expect((await post(id, cookie)).status).toBe(404);
    expect((await (await list(req("/api/requests", { cookie }))).json()).requests).toEqual([]);
    expect(jobs).toEqual([]);
  });

  it("shows the estimate and what is left under the caps, and the badge count", async () => {
    await c.db.update(providerAccounts).set({ monthlyBudgetUsd: "50", perScanCapUsd: "20" }).where(eq(providerAccounts.provider, "dataforseo"));
    const id = await waiting();
    const cookie = await editor();
    const { requests, exchange } = await (await list(req("/api/requests", { cookie }))).json();
    expect(exchange).toEqual({ enabled: true, reason: null });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ id, requested_by: REQUESTER, estimate: { answers: 8 }, caps: [{ provider: "DataForSEO", month_left_usd: 50, per_scan_cap_usd: 20 }] });
    expect(requests[0].estimate.usd).toBeGreaterThan(0);
    expect(await (await list(req("/api/requests?count=1", { cookie }))).json()).toEqual({ pending: 1 });
  });

  it("approving twice, one after the other or at once, runs once", async () => {
    const id = await waiting();
    const cookie = await editor();
    const codes = (await Promise.all([post(id, cookie), post(id, cookie)])).map((r) => r.status).sort();
    expect(codes).toEqual([200, 409]);
    expect((await post(id, cookie)).status).toBe(409);
    const row = await requestRow(id);
    expect(jobs).toEqual([{ queue: "scan.run", data: { scan_id: row.scanId, org_id: c.orgId } }]);
    expect(row).toMatchObject({ status: "approved" });
    expect(row.decidedBy).toBeTruthy();
    expect(status(id).status).toBe("approved");
  });

  it("asks again when the price went up by more than 20%", async () => {
    const id = await waiting();
    const row = await requestRow(id);
    const [scan] = await c.db.select().from(scans).where(eq(scans.id, row.scanId!));
    const real = (scan.estimate as { totalUsd: number }).totalUsd;
    await c.db.update(scans).set({ estimate: { ...(scan.estimate as object), totalUsd: real / 2 } }).where(eq(scans.id, scan.id));
    const cookie = await editor();
    const first = await post(id, cookie);
    expect(first.status).toBe(409);
    expect((await first.json()).error).toContain("Check it and approve again");
    expect(jobs).toEqual([]);
    expect((await post(id, cookie)).status).toBe(200);
    expect(jobs).toHaveLength(1);
  });

  it("refuses when a cap would be crossed by now", async () => {
    const id = await waiting();
    await c.db.update(providerAccounts).set({ perScanCapUsd: "0.001" }).where(eq(providerAccounts.provider, "dataforseo"));
    expect((await post(id, await editor())).status).toBe(409);
    expect(jobs).toEqual([]);
  });

  it("a declined request is closed for good, on every path", async () => {
    const id = await waiting();
    const cookie = await editor();
    expect((await post(id, cookie, { action: "decline", reason: "Already in the core set" })).status).toBe(200);
    expect(status(id)).toMatchObject({ status: "declined", reason: "Already in the core set" });
    expect((await post(id, cookie)).status).toBe(409);
    const [scan] = await c.db.select().from(scans).where(eq(scans.id, (await requestRow(id)).scanId!));
    expect(scan).toMatchObject({ status: "failed", approvedAt: null });
    expect(jobs).toEqual([]);
  });

  it("still takes the decision when the folder is offline, and the poller writes the status later", async () => {
    const id = await waiting();
    process.env.SCOUT_EXCHANGE_DIR = p("gone");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post(id, await editor())).status).toBe(200);
    expect(status(id).status).toBe("awaiting_approval");
    await syncStatusFiles(c.db, t, c.orgId);
    expect(status(id).status).toBe("approved");
  });
});

describe("G6 results", () => {
  it("end to end: valid and invalid file in, zero calls before approval, one approval, small pack out", async () => {
    fs.writeFileSync(p("requests/inbox/invalid.json"), JSON.stringify({ ...validRequest(), draws: 99 }));
    const [rival] = await c.db.insert(competitors).values({ orgId: c.orgId, name: "Rival State" }).returning();
    await c.db.insert(competitorAliases).values({ competitorId: rival.id, alias: "Rival State" });
    const id = await waiting();
    expect(fs.readdirSync(p("requests/rejected")).sort()).toEqual(["invalid.json", "invalid.json.reason.json"]);
    expect(provider.calls).toBe(0);
    expect(await c.db.select().from(draws)).toEqual([]);

    expect((await post(id, await editor())).status).toBe(200);
    expect(provider.calls).toBe(0); // approval only queues the run
    const row = await runApproved(id);
    expect(provider.calls).toBeGreaterThanOrEqual(6);

    const s = status(id);
    expect(s).toMatchObject({ status: "done", files: ["brief.md", "prompts.csv", "answers.csv", "citations.csv"] });
    expect(s.history.map((h: { status: string }) => h.status)).toEqual(["received", "estimated", "awaiting_approval", "approved", "running", "done"]);
    expect(fs.readdirSync(p("outbox/requests", id)).sort()).toEqual(["answers.csv", "brief.md", "citations.csv", "prompts.csv", "status.json"]);
    const brief = fs.readFileSync(p("outbox/requests", id, "brief.md"), "utf8");
    expect(brief).toContain("Per-prompt results only");
    expect(brief).toContain("ChatGPT 3 of 3, Gemini 3 of 3");
    expect(brief).not.toMatch(/Won \d|%/);
    expect(readCsv(fs.readFileSync(p("outbox/requests", id, "prompts.csv"), "utf8"))).toHaveLength(2);
    // A request never becomes the tracked result.
    expect(fs.readdirSync(p("outbox/latest"))).toEqual([]);
    expect(fs.readdirSync(p("outbox/archive"))).toEqual([]);

    const series = { orgId: c.orgId, campaignId: c.campaignId, engine: "chatgpt", runner: "ui_provider", fidelity: "high", index: "chat" } as Parameters<typeof citationAggregates>[1];
    expect((await citationAggregates(c.db, series)).n.citations).toBe(0);
    expect((await citationAggregates(c.db, { ...series, scanId: row.scanId! })).n.citations).toBe(3);
    // Check questions of an ordinary scan are counted as before.
    await c.db.update(scans).set({ kind: "scan" }).where(eq(scans.id, row.scanId!));
    expect((await citationAggregates(c.db, series)).n.citations).toBe(4);
  });

  it("ten prompts or more get a headline per engine", async () => {
    const id = await waiting({ prompts: Array.from({ length: 10 }, (_, i) => `Which school is number ${i} for energy?`) });
    await post(id, await editor());
    await runApproved(id);
    const brief = fs.readFileSync(p("outbox/requests", id, "brief.md"), "utf8");
    expect(brief).toMatch(/- ChatGPT: Won 10 of 10 prompts \(likely range \d+% to 100%\)/);
  });

  it("waits up to an hour for page titles, then goes out anyway", async () => {
    const id = await waiting();
    await post(id, await editor());
    await c.db.insert(citedPages).values({ canonicalUrl: "https://rival.example.org/energy" });
    await runApproved(id);
    expect(status(id).status).toBe("running");
    await advanceRequests(c.db, t, c.orgId, () => {});
    expect(status(id).status).toBe("running");
    await advanceRequests(c.db, t, c.orgId, () => {}, new Date(Date.now() + 2 * 3_600_000));
    expect(status(id).status).toBe("done");
  });

  it("answers that could not be scored are not called a failure until a day has passed", async () => {
    const id = await waiting();
    await post(id, await editor());
    await c.db.delete(providerAccounts).where(eq(providerAccounts.provider, "fireworks")); // the cost guard now refuses the judge
    await runApproved(id);
    expect(status(id).status).toBe("running");
    await advanceRequests(c.db, t, c.orgId, () => {}, new Date(Date.now() + 25 * 3_600_000));
    expect(status(id)).toMatchObject({ status: "failed", reason_code: "not_judged" });
  });

  it("a run the stop-loss paused is failed, without the amounts", async () => {
    provider = fakeProvider(1);
    const id = await waiting();
    const cookie = await editor();
    await post(id, cookie);
    await runApproved(id);
    expect(status(id)).toMatchObject({ status: "failed", reason_code: "stopped", files: [] });
    expect(JSON.stringify(status(id))).not.toMatch(/\$|cost/i);
    expect((await (await list(req("/api/requests", { cookie }))).json()).requests[0].reason).toBeTruthy();
  });

  it("a failed run, and a run approved from the scan screen, are both followed", async () => {
    const a = await waiting();
    await post(a, await editor());
    await c.db.update(scans).set({ status: "failed" }).where(eq(scans.id, (await requestRow(a)).scanId!));
    const b = await waiting();
    await c.db.update(scans).set({ status: "running", approvedAt: new Date() }).where(eq(scans.id, (await requestRow(b)).scanId!));
    await advanceRequests(c.db, t, c.orgId, () => {});
    expect(status(a)).toMatchObject({ status: "failed", reason_code: "scan_failed", files: [] });
    expect(status(b).status).toBe("approved");
  });
});
