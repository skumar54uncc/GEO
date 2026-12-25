import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { highlightAnswerHtml } from "@/lib/analysis/answerExplorer";
import { ensureCaptureProviders } from "@/lib/capture/accounts";
import { createBrightDataAdapter, POLL_MAX_MS } from "@/lib/capture/adapters/brightdata";
import { approveScan, planScan, runScan } from "@/lib/capture/batch";
import { CHARLOTTE_REGION, ensureNamedRegion } from "@/lib/capture/regions";
import { captureDraw, type DrawPlan } from "@/lib/capture/run";
import { drawDetail, providerStatus } from "@/lib/capture/service";
import { fetchCitationDocument } from "@/lib/citations/fetch";
import { recordCall } from "@/lib/cost/guard";
import { legacyContext } from "@/lib/db/pg/bootstrap";
import { getDb } from "@/lib/db/pg/client";
import { alerts, citations, costLedger, draws, prompts, providerAccounts, providerTriggers, rawPayloads, scans } from "@/lib/db/pg/schema";
import { getRawText } from "@/lib/rawstore";
import { resetDatabase } from "../helpers";
import { answer, bdEnv, bdFetch, clock, FAKE_VALUE, json } from "./brightdataHelpers";

async function setup() {
  const db = getDb();
  const { orgId, campaignId } = await legacyContext(db);
  await ensureCaptureProviders(db, orgId);
  const region = await ensureNamedRegion(db, CHARLOTTE_REGION);
  const [p] = await db.insert(prompts).values({ campaignId, text: "best engineering schools", provenance: "custom", status: "approved" }).returning();
  const [s] = await db.insert(scans).values({ campaignId, name: "t", kind: "capture_test", status: "running", approvedAt: new Date() }).returning();
  const plan = (over: Partial<DrawPlan> = {}): DrawPlan => ({
    orgId, scanId: s.id, promptId: p.id, promptSetId: null, promptText: p.text, engine: "perplexity", runner: "ui_provider", provider: "brightdata", region, drawIndex: 1, ...over,
  });
  return { db, orgId, campaignId, region, promptId: p.id, scanId: s.id, plan };
}
function make(script: Parameters<typeof bdFetch>[0] = {}, perRecordUsd = 0.5) {
  const f = bdFetch(script);
  const c = clock();
  return { f, adapter: createBrightDataAdapter({ env: bdEnv, fetch: f.fetch, sleep: c.sleep, now: c.now, perRecordUsd }) };
}

describe("B5: Bright Data safety", () => {
  beforeEach(resetDatabase);
  afterEach(() => vi.restoreAllMocks());

  it("key: only from env, sent only as the auth header, and never kept in errors, payloads, logs or status, even if echoed back", async () => {
    const c = await setup();
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const echo = { error: `bad token ${FAKE_VALUE}`, headers: { Authorization: `Bearer ${FAKE_VALUE}` } };
    const cases = [
      make({ trigger: [json(echo, 401)] }),
      make({ trigger: [() => Promise.reject(new Error(`connect failed ${FAKE_VALUE}`))] }),
      make({ progress: [json({ status: "failed", error_message: FAKE_VALUE })] }),
      make({ snapshot: [json([{ error: `x ${FAKE_VALUE}` }])] }),
      make({ snapshot: [json([answer({ answer_text_markdown: `hi ${FAKE_VALUE}`, extra: FAKE_VALUE })])] }),
    ];
    for (const [i, m] of cases.entries()) {
      const out = await captureDraw(c.db, c.plan({ drawIndex: i + 1 }), { adapter: m.adapter });
      expect(JSON.stringify(await drawDetail(c.db, out.drawId, c.orgId))).not.toContain(FAKE_VALUE);
      for (const call of m.f.calls) {
        expect(call.url).not.toContain(FAKE_VALUE);
        expect(String(call.init.body ?? "")).not.toContain(FAKE_VALUE);
        expect((call.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_VALUE}`);
      }
    }
    const raws = await c.db.select({ id: rawPayloads.sha256 }).from(rawPayloads);
    expect(raws.length).toBeGreaterThan(0);
    for (const r of raws) expect(await getRawText(c.db, r.id)).not.toContain(FAKE_VALUE);
    expect(JSON.stringify(await c.db.select().from(costLedger))).not.toContain(FAKE_VALUE);
    expect(JSON.stringify(await providerStatus(c.db, c.orgId))).not.toContain(FAKE_VALUE);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(FAKE_VALUE);
  });

  it("a finished draw is never triggered again on redelivery", async () => {
    const c = await setup();
    const m = make();
    await captureDraw(c.db, c.plan(), { adapter: m.adapter });
    expect((await captureDraw(c.db, c.plan(), { adapter: m.adapter })).reused).toBe(true);
    expect(m.f.posts()).toHaveLength(1);
  });

  it("a crash while polling: the redelivered job resumes the same job id and does not trigger again", async () => {
    const c = await setup();
    let polls = 0;
    const crash = { fetch: async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST") return json({ snapshot_id: "sd_crash" })();
      polls++;
      return new Promise<Response>(() => url);
    } };
    void captureDraw(c.db, c.plan(), { adapter: createBrightDataAdapter({ env: bdEnv, fetch: crash.fetch, sleep: async () => {}, perRecordUsd: 0.5 }) });
    await vi.waitFor(() => expect(polls).toBe(1));
    expect(await c.db.select().from(draws).where(eq(draws.scanId, c.scanId))).toHaveLength(0);

    const m = make();
    const out = await captureDraw(c.db, c.plan(), { adapter: m.adapter });
    expect(out.status).toBe("ok");
    expect(m.f.posts()).toHaveLength(0);
    expect(m.f.calls[0].url).toContain("/progress/sd_crash");
    expect(await c.db.select().from(costLedger)).toHaveLength(1);
  });

  it("a crash before the job id was saved: error draw, one record assumed billed, no second trigger", async () => {
    const c = await setup();
    let posts = 0;
    void captureDraw(c.db, c.plan(), { adapter: createBrightDataAdapter({ env: bdEnv, fetch: async () => { posts++; return new Promise<Response>(() => {}); }, perRecordUsd: 0.5 }) });
    await vi.waitFor(() => expect(posts).toBe(1));
    const m = make();
    const out = await captureDraw(c.db, c.plan(), { adapter: m.adapter });
    expect(out).toMatchObject({ status: "error", costUsd: 0.5 });
    expect(out.error).toMatch(/Not triggered again/);
    expect(m.f.calls).toHaveLength(0);
  });

  it("two workers with the same draw trigger once", async () => {
    const c = await setup();
    const m = make();
    await Promise.allSettled([captureDraw(c.db, c.plan(), { adapter: m.adapter }), captureDraw(c.db, c.plan(), { adapter: m.adapter })]);
    expect(m.f.posts()).toHaveLength(1);
    expect(await c.db.select().from(providerTriggers)).toHaveLength(1);
  });

  it("each draw, attempt and prompt has its own trigger; a manual retry is a new attempt", async () => {
    const c = await setup();
    const m = make();
    await captureDraw(c.db, c.plan(), { adapter: m.adapter });
    await captureDraw(c.db, c.plan({ drawIndex: 2 }), { adapter: m.adapter });
    await captureDraw(c.db, c.plan({ attempt: 2 }), { adapter: m.adapter });
    expect(m.f.posts()).toHaveLength(3);
  });

  it("a stuck job ends as an error draw at the time limit", async () => {
    const c = await setup();
    const out = await captureDraw(c.db, c.plan(), { adapter: make({ progress: [json({ status: "running" })] }).adapter });
    expect(out.status).toBe("error");
    expect(out.error).toContain(`${POLL_MAX_MS / 60_000} min`);
  });

  it("every fetch sets cache: no-store", async () => {
    const c = await setup();
    const m = make({ progress: [json({ status: "running" }), json({ status: "ready" })] });
    await captureDraw(c.db, c.plan(), { adapter: m.adapter });
    expect(m.f.calls.length).toBe(4);
    expect(m.f.calls.every((x) => x.init.cache === "no-store")).toBe(true);
  });

  it("untrusted answer: markup is escaped per segment, unsafe links are dropped, private addresses are never fetched", async () => {
    const c = await setup();
    const text = '<script>alert(1)</script> UNC Charlotte <img src=x onerror=alert(1)>';
    const sources = ["javascript:alert(1)", "data:text/html,x", "//evil.example/x", "/relative", "https://ok.example/a", "http://169.254.169.254/latest/meta-data/"].map((url) => ({ url }));
    const out = await captureDraw(c.db, c.plan(), { adapter: make({ snapshot: [json([answer({ answer_text_markdown: text, sources })])] }).adapter });
    const [d] = await c.db.select().from(draws).where(eq(draws.id, out.drawId));
    const start = text.indexOf("UNC");
    const html = JSON.stringify(highlightAnswerHtml(d.answerText, [{ start, end: start + 13, kind: "brand", label: "<b>x" }] as never));
    expect(html).not.toMatch(/<script|<img|<b>/);
    const urls = (await c.db.select().from(citations).where(eq(citations.drawId, out.drawId))).map((x) => x.url);
    expect(urls).toEqual(["https://ok.example/a", "http://169.254.169.254/latest/meta-data/"]);
    const page = await fetchCitationDocument(urls[1], { userAgent: "test-agent" });
    expect(page.status).toBe("blocked");
  });

  it("budget is checked before the trigger: monthly budget and per-scan cap both stop the call", async () => {
    const c = await setup();
    const m = make();
    await recordCall(c.db, { orgId: c.orgId, provider: "brightdata", units: 1, ok: true, usd: 9.9 });
    expect((await captureDraw(c.db, c.plan(), { adapter: m.adapter })).refused).toMatch(/monthly budget/);
    await c.db.update(providerAccounts).set({ monthlyBudgetUsd: "100", perScanCapUsd: "0.4" }).where(and(eq(providerAccounts.orgId, c.orgId), eq(providerAccounts.provider, "brightdata")));
    expect((await captureDraw(c.db, c.plan({ drawIndex: 2 }), { adapter: m.adapter })).refused).toMatch(/per-scan cap/);
    expect(m.f.calls).toHaveLength(0);
    expect(await c.db.select().from(providerTriggers)).toHaveLength(0);
  });

  it("stop-loss pauses the scan when Bright Data costs more than estimated", async () => {
    const c = await setup();
    // Two billed records come back for each one requested.
    const m = make({ snapshot: [json([answer(), answer()])] }, 0.1);
    const spec = { promptIds: [c.promptId], routes: [{ engine: "perplexity" as const, runner: "ui_provider" as const, provider: "brightdata" as const }], regionIds: [c.region.id], draws: 10, canary: false };
    const { scanId } = await planScan(c.db, { orgId: c.orgId, campaignId: c.campaignId, kind: "dry_run", name: "t", spec, adapters: { brightdata: m.adapter } });
    expect((await approveScan(c.db, scanId, { userId: null, via: "test" })).ok).toBe(true);
    await runScan(c.db, scanId, { orgId: c.orgId, adapters: { brightdata: m.adapter }, concurrencyPerProvider: 1 });
    const [scan] = await c.db.select().from(scans).where(eq(scans.id, scanId));
    expect(scan).toMatchObject({ status: "paused", pausedReason: "estimate_cost_overrun" });
    expect(m.f.posts().length).toBeLessThan(10);
    expect(await c.db.select().from(alerts)).toHaveLength(1);
  });

  it("one ledger row per triggered record, with the units the response reports", async () => {
    const c = await setup();
    await captureDraw(c.db, c.plan(), { adapter: make({ snapshot: [json([answer(), answer()])] }).adapter });
    await captureDraw(c.db, c.plan({ drawIndex: 2 }), { adapter: make({ snapshot: [json([{ error: "dead" }])] }).adapter });
    const rows = (await c.db.select().from(costLedger).where(eq(costLedger.provider, "brightdata"))).map((r) => [Number(r.units), Number(r.usd), r.ok]);
    expect(rows).toEqual([[2, 1, true], [0, 0, false]]);
  });
});
