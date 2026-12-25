import fs from "fs";
import os from "os";
import path from "path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db/pg/client";
import { auditLog, costLedger, draws, exchangeRequests, prompts, promptSets, providerAccounts, scans } from "@/lib/db/pg/schema";
import { LocalFolderTransport } from "@/lib/exchange/localFolder";
import { pollExchange } from "@/lib/exchange/worker";
import { __setPreflightForTests, FIREWORKS_MODELS_URL } from "@/lib/fireworks/preflight";
import { freezePromptSet } from "@/lib/promptSets";
import { buildOverview } from "@/lib/overview/summary";
import { rollupCampaignDashboard } from "@/lib/metrics/rollup";
import { intakeRequests, type IntakeDeps } from "@/lib/requests/intake";
import { registerJobs } from "../../worker/jobs";
import { resetDatabase } from "../helpers";
import { adaptersOf, energyCampaign, fakeProvider, REQUESTER, requestRow, validRequest } from "./helpers";

let dir: string;
let t: LocalFolderTransport;
let provider: ReturnType<typeof fakeProvider>;
let c: Awaited<ReturnType<typeof energyCampaign>>;
const p = (...x: string[]) => path.join(dir, ...x);

beforeEach(async () => {
  await resetDatabase();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-rq-"));
  t = new LocalFolderTransport(dir);
  provider = fakeProvider();
  c = await energyCampaign();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ["SCOUT_EXCHANGE_ENABLED", "SCOUT_EXCHANGE_DIR", "FIREWORKS_API_KEY"]) delete process.env[k];
  fs.rmSync(dir, { recursive: true, force: true });
});

const drop = (body: Record<string, unknown> | string, name?: string) => {
  const file = name ?? `${typeof body === "string" ? "bad" : body.request_id}.json`;
  fs.writeFileSync(p("requests/inbox", file), typeof body === "string" ? body : JSON.stringify(body));
  return file;
};
const run = (deps: IntakeDeps = {}) => intakeRequests(c.db, t, c.orgId, { allowlist: new Set([REQUESTER]), adapters: adaptersOf(provider), ...deps });
const status = (id: unknown) => JSON.parse(fs.readFileSync(p("outbox/requests", String(id), "status.json"), "utf8"));
const submit = async (over: Record<string, unknown> = {}, deps: IntakeDeps = {}) => {
  const r = { ...validRequest(), ...over };
  drop(r);
  await run(deps);
  return requestRow(r.request_id as string);
};

describe("G2 inbox handling", () => {
  it("moves a valid request to processed and an invalid one to rejected with its reason", async () => {
    const good = validRequest();
    drop(good);
    drop({ ...validRequest(), draws: 9 }, "bad.json");
    const res = await run();
    expect(res.map((r) => r.outcome).sort()).toEqual(["awaiting_approval", "invalid"]);
    expect(fs.readdirSync(p("requests/inbox"))).toEqual([]);
    expect(fs.readdirSync(p("requests/processed"))).toEqual([`${good.request_id}.json`]);
    expect(JSON.parse(fs.readFileSync(p("requests/rejected/bad.json.reason.json"), "utf8"))).toMatchObject({ reason_code: "invalid_request", reason: "draws: must be at most 3" });
  });

  it("a repeated id never creates a second scan, even with other contents", async () => {
    const r = validRequest();
    drop(r);
    await run();
    drop(r);
    await run();
    drop({ ...r, prompts: ["Something else entirely?"] }, "again.json");
    await run();
    expect(await c.db.select().from(scans).where(eq(scans.kind, "request"))).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(p(`requests/rejected/${r.request_id}.json.reason.json`), "utf8")).reason).toBe("duplicate");
    expect(status(r.request_id).status).toBe("awaiting_approval"); // the first request is untouched
  });

  it("resumes after a crash between saving the request and moving its file", async () => {
    const r = validRequest();
    drop(r);
    const move = vi.spyOn(t, "moveRequest").mockRejectedValueOnce(new Error("crash"));
    await run();
    expect(fs.readdirSync(p("requests/inbox"))).toHaveLength(1);
    move.mockRestore();
    expect((await run())[0].outcome).toBe("awaiting_approval");
    expect(fs.readdirSync(p("requests/processed"))).toHaveLength(1);
    expect(await c.db.select().from(scans).where(eq(scans.kind, "request"))).toHaveLength(1);
  });

  it("leaves a file that may still be syncing for the next poll", async () => {
    drop(validRequest());
    expect(await run({ minAgeMs: 60_000 })).toEqual([]);
    expect(fs.readdirSync(p("requests/inbox"))).toHaveLength(1);
  });

  it("never logs what a file or its name says", async () => {
    const lines: string[] = [];
    drop("SECRET-CONTENT", "SECRET-NAME.json");
    drop({ ...validRequest(), note: "SECRET-NOTE", campaign: "SECRET-CAMPAIGN" });
    await run({ log: (m) => lines.push(m) });
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toMatch(/SECRET|@/);
  });
});

describe("G3 lifecycle", () => {
  it("writes every step to status.json and to the audit log", async () => {
    const row = await submit();
    const s = status(row.id);
    expect(s.history.map((h: { status: string }) => h.status)).toEqual(["received", "estimated", "awaiting_approval"]);
    expect(s).toMatchObject({ schema_version: 1, request_id: row.id, status: "awaiting_approval", requested_by: REQUESTER, campaign: "Energy", prompt_count: 1, draws: 3, region: "charlotte_metro", reason: null, files: [], scan_date: null });
    const audit = await c.db.select({ a: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, row.id));
    expect(audit.map((a) => a.a).sort()).toEqual(["request.awaiting_approval", "request.estimated", "request.received"]);
  });

  it("tells the bot nothing about money, providers or settings", async () => {
    await c.db.update(providerAccounts).set({ perScanCapUsd: "0.01" }).where(eq(providerAccounts.provider, "dataforseo"));
    const row = await submit();
    const text = fs.readFileSync(p("outbox/requests", row.id, "status.json"), "utf8");
    expect(status(row.id)).toMatchObject({ status: "rejected", reason_code: "over_cap", reason: "The estimate would cross a spending cap" });
    expect(text).not.toMatch(/\$|dataforseo|usd|cost/i);
    expect(row.reasonDetail).toContain("per-scan cap $0.01");
  });
});

describe("G4 estimate, never run", () => {
  it("prices the plan with zero provider calls, zero model calls and zero spend", async () => {
    const net = vi.fn(async (input: unknown) => {
      if (String(input) !== FIREWORKS_MODELS_URL) throw new Error("network");
      return new Response("down", { status: 500 }); // the case where the preflight would fall back to a paid call
    });
    vi.stubGlobal("fetch", net);
    process.env.FIREWORKS_API_KEY = "fw-test-key";
    __setPreflightForTests(null);
    const row = await submit();
    expect(row.status).toBe("awaiting_approval");
    expect(provider.calls).toBe(0);
    expect(net.mock.calls.map((x) => String(x[0]))).toEqual([FIREWORKS_MODELS_URL]);
    expect(await c.db.select().from(draws)).toEqual([]);
    expect(await c.db.select().from(costLedger)).toEqual([]);
    const [scan] = await c.db.select().from(scans).where(eq(scans.id, row.scanId!));
    expect(scan).toMatchObject({ kind: "request", status: "awaiting_approval", approvedAt: null, approvedBy: null });
    // 1 prompt x 6 engines x 3 answers, plus the existing one check question per engine.
    expect((scan.estimate as { totalDraws: number }).totalDraws).toBe(24);
  });

  it("stays out of the core set, the dashboard and the overview", async () => {
    const [core] = await c.db.insert(prompts).values({ campaignId: c.campaignId, text: "core prompt", provenance: "custom", status: "approved" }).returning();
    const row = await submit();
    const [set] = await c.db.select().from(promptSets).where(eq(promptSets.label, `Request ${row.id} from ${REQUESTER}`));
    expect(set.frozenAt).toBeNull();
    await c.db.update(scans).set({ status: "complete" }).where(eq(scans.id, row.scanId!));
    const frozen = await freezePromptSet(c.db, c.orgId, c.campaignId);
    expect(frozen.itemCount).toBe(1);
    expect((await c.db.select().from(prompts).where(and(eq(prompts.campaignId, c.campaignId), eq(prompts.status, "approved")))).map((x) => x.id)).toEqual([core.id]);
    expect(JSON.stringify(await rollupCampaignDashboard(c.db, { orgId: c.orgId, campaignId: c.campaignId }))).not.toContain(row.scanId!);
    expect(JSON.stringify(await buildOverview(c.db, c.orgId))).not.toContain(row.scanId!);
  });

  it.each([
    ["an unknown price", async () => { provider = fakeProvider(null); }, "not_ready"],
    ["a month budget that would be passed", async () => { await c.db.update(providerAccounts).set({ monthlyBudgetUsd: "0.10" }).where(eq(providerAccounts.provider, "dataforseo")); }, "over_cap"],
    ["a retired model", async () => { __setPreflightForTests(async () => ({ ok: false, method: "list", reason: "Model retired" })); }, "not_ready"],
  ])("rejects %s and leaves nothing behind", async (_name, arrange, code) => {
    await arrange();
    const row = await submit();
    expect(row).toMatchObject({ status: "rejected", reasonCode: code, scanId: null });
    expect(await c.db.select().from(prompts).where(eq(prompts.campaignId, c.campaignId))).toEqual([]);
    expect(await c.db.select().from(promptSets).where(eq(promptSets.campaignId, c.campaignId))).toEqual([]);
    expect(fs.readdirSync(p("requests/rejected")).sort()).toEqual([`${row.id}.json`, `${row.id}.json.reason.json`]);
  });

  it("flags a prompt that names the city or us", async () => {
    await submit({ prompts: ["Is UNC Charlotte good for energy engineering?", "Which NC schools teach energy?"] });
    const rows = await c.db.select().from(prompts).where(eq(prompts.campaignId, c.campaignId));
    expect(rows.map((r) => [r.text.slice(0, 8), r.branded]).sort()).toEqual([["Is UNC C", true], ["Which NC", false]]);
  });
});

describe("G1, G7 who may ask, and how much", () => {
  it("rejects someone who is not on the allowlist, and an unknown campaign", async () => {
    expect(await submit({ requested_by: "stranger@example.org" })).toMatchObject({ status: "rejected", reasonCode: "not_allowed" });
    expect(await submit({ campaign: "Basket weaving" })).toMatchObject({ status: "rejected", reasonCode: "unknown_campaign" });
  });

  it("allows 3 open requests per person", async () => {
    for (let i = 0; i < 3; i++) expect((await submit()).status).toBe("awaiting_approval");
    expect(await submit()).toMatchObject({ status: "rejected", reasonCode: "too_many_open" });
    expect((await submit({ requested_by: "b@example.edu" }, { allowlist: new Set(["b@example.edu"]) })).status).toBe("awaiting_approval");
  });

  it("allows 5 pending requests in total", async () => {
    const people = Array.from({ length: 6 }, (_, i) => `p${i}@example.edu`);
    const rows = [];
    for (const requested_by of people) rows.push(await submit({ requested_by }, { allowlist: new Set(people) }));
    expect(rows.map((r) => r.status)).toEqual([...Array(5).fill("awaiting_approval"), "rejected"]);
    expect(rows[5].reasonCode).toBe("too_many_pending");
  });

  it("allows 90 prompts in 30 rolling days on Scout's clock; rejected ones are free", async () => {
    const many = (n: number) => ({ prompts: Array.from({ length: n }, (_, i) => `Which school is number ${i}?`) });
    const limits = { openPerRequester: 99, promptsPer30Days: 90, pendingTotal: 99 };
    const day = (d: number) => new Date(Date.UTC(2026, 0, 1 + d));
    for (const d of [0, 10, 20]) expect((await submit(many(30), { limits, now: day(d) })).status).toBe("awaiting_approval");
    expect(await submit(many(1), { limits, now: day(29) })).toMatchObject({ status: "rejected", reasonCode: "too_many_prompts" });
    expect((await submit(many(30), { limits, now: day(31) })).status).toBe("awaiting_approval");
    expect(await submit(many(1), { limits, now: day(31) })).toMatchObject({ status: "rejected" });
  });
});

describe("G2 poll in the worker", () => {
  it("does nothing at all while the exchange is off", async () => {
    process.env.SCOUT_EXCHANGE_DIR = dir;
    drop(validRequest());
    expect(await pollExchange(getDb(), () => {})).toEqual({ enabled: false });
    expect(fs.existsSync(p("heartbeat.json"))).toBe(false);
    expect(await c.db.select().from(exchangeRequests)).toEqual([]);
  });

  it("reads the inbox, notifies once, repairs a lost status file and writes the heartbeat", async () => {
    Object.assign(process.env, { SCOUT_EXCHANGE_ENABLED: "true", SCOUT_EXCHANGE_DIR: dir });
    const r = validRequest();
    drop(r);
    const notify = vi.fn();
    const deps = { allowlist: new Set([REQUESTER]), adapters: adaptersOf(provider), minAgeMs: 0, notify };
    await pollExchange(getDb(), () => {}, deps);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(p("heartbeat.json"), "utf8"))).toMatchObject({ worker_up: true, pending_requests: 1 });
    fs.rmSync(p("outbox/requests", String(r.request_id)), { recursive: true });
    await c.db.update(exchangeRequests).set({ syncedAt: null });
    await pollExchange(getDb(), () => {}, deps);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(status(r.request_id).status).toBe("awaiting_approval");
  });
});

describe("G2 poll timing", () => {
  const register = async () => {
    const calls: string[] = [];
    const boss = new Proxy({}, { get: (_t, fn: string) => async (queue: string, cron?: unknown) => void calls.push(`${fn} ${queue}${typeof cron === "string" ? ` ${cron}` : ""}`) });
    await registerJobs(boss as unknown as Parameters<typeof registerJobs>[0], () => {});
    return calls.filter((x) => x.includes("exchange.poll") && !x.startsWith("createQueue") && !x.startsWith("work"));
  };

  it("runs every five minutes, and starts by itself when Drive is mounted after the worker", async () => {
    Object.assign(process.env, { SCOUT_EXCHANGE_ENABLED: "true", SCOUT_EXCHANGE_DIR: p("not-mounted-yet") });
    expect(await register()).toEqual(["schedule exchange.poll */5 * * * *", "send exchange.poll"]);
    expect(await pollExchange(getDb(), () => {})).toEqual({ enabled: false });
    fs.mkdirSync(p("not-mounted-yet"));
    expect(await pollExchange(getDb(), () => {})).toEqual({ enabled: true });
  });

  it("is not scheduled while the exchange is off", async () => {
    expect(await register()).toEqual(["unschedule exchange.poll"]);
  });
});
