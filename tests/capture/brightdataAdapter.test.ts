import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { createBrightDataAdapter, parseBrightDataRecords, PERPLEXITY_DATASET_ID, POLL_MAX_MS } from "@/lib/capture/adapters/brightdata";
import { CAPTURE_PROVIDER_DEFAULTS } from "@/lib/capture/accounts";
import { createAdapter, isProviderId } from "@/lib/capture/registry";
import { ENGINES, RUNNERS } from "@/lib/capture/types";
import { answer, bdEnv, bdFetch, bdReq, clock, json, memoryJournal } from "./brightdataHelpers";

/** SAMPLE data from a product page, not a live capture. It exercises the parser; it proves nothing about the live API. */
const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/capture/brightdata_perplexity_SAMPLE_not_live.json"), "utf8"));

const make = (script: Parameters<typeof bdFetch>[0], over: Record<string, unknown> = {}) => {
  const f = bdFetch(script);
  const c = clock();
  return { f, c, a: createBrightDataAdapter({ env: bdEnv, fetch: f.fetch, sleep: c.sleep, now: c.now, perRecordUsd: 0.5, ...over }) };
};
const run = (a: ReturnType<typeof createBrightDataAdapter>) => a.capture({ ...bdReq(), trigger: memoryJournal() });

describe("Bright Data adapter: parsing", () => {
  it("SAMPLE (not live) record: markdown answer, citations, unknown model", () => {
    const records = SAMPLE.response.slice(0, 1);
    const r = parseBrightDataRecords(bdReq(), records, { latencyMs: 10, raw: records, perRecordUsd: 0.5 });
    expect(r.status).toBe("ok");
    expect(r.answerText).toBe(records[0].answer_text_markdown);
    expect(r.citations.length).toBeGreaterThan(0);
    expect(r).toMatchObject({ costUnits: 1, costUsd: 0.5, modelBuild: "unknown" });
  });

  it("no records, a record error, and a non-list body are error draws, never answers", () => {
    const o = { latencyMs: 1, raw: null, perRecordUsd: 0.5 };
    expect(parseBrightDataRecords(bdReq(), [], o)).toMatchObject({ status: "error", costUsd: 0 });
    expect(parseBrightDataRecords(bdReq(), [{ error: "x", error_code: "dead_page" }], o)).toMatchObject({ status: "error", costUsd: 0 });
    expect(parseBrightDataRecords(bdReq(), { hello: "world" }, o).status).toBe("error");
  });
});

describe("Bright Data adapter: trigger, poll, download", () => {
  it("one POST to /trigger, then progress until ready, then the snapshot", async () => {
    const { f, a } = make({ progress: [json({ status: "running" }), json({ status: "ready" })], snapshot: [json([answer()])] });
    const r = await run(a);
    expect(r).toMatchObject({ status: "ok", costUnits: 1, costUsd: 0.5 });
    expect(f.posts()).toHaveLength(1);
    expect(f.posts()[0].url).toContain(`/trigger?dataset_id=${PERPLEXITY_DATASET_ID}`);
    expect(JSON.parse(String(f.posts()[0].init.body)).input).toHaveLength(1);
    expect(f.calls.map((c) => c.init.method ?? "GET")).toEqual(["POST", "GET", "GET", "GET"]);
  });

  it("a snapshot still building (HTTP 202 or 409) is waited for, not read as an answer", async () => {
    const { f, a } = make({ progress: [json({ status: "ready" })], snapshot: [json({ status: "building" }, 202), json({}, 409), json([answer()])] });
    expect((await run(a)).status).toBe("ok");
    expect(f.posts()).toHaveLength(1);
  });

  it("failed and canceled jobs are error draws at no cost", async () => {
    for (const status of ["failed", "canceled"]) {
      const { a } = make({ progress: [json({ status, error_message: "nope" })] });
      expect(await run(a)).toMatchObject({ status: "error", costUsd: 0, costUnits: 0 });
    }
  });

  it("a stuck job stops at the hard limit as an error draw that still counts one record", async () => {
    const { f, c, a } = make({ progress: [json({ status: "running" })] });
    const r = await run(a);
    expect(POLL_MAX_MS).toBe(8 * 60_000);
    expect(r).toMatchObject({ status: "error", costUnits: 1, costUsd: 0.5 });
    expect(r.error).toMatch(/not ready after 8 min/);
    expect(c.now()).toBeLessThanOrEqual(POLL_MAX_MS);
    expect(f.posts()).toHaveLength(1);
  });

  it("refused triggers are blocked, a bad snapshot id is never put in a URL", async () => {
    for (const s of [401, 402, 403, 429]) expect((await run(make({ trigger: [json({ error: "no" }, s)] }).a)).status).toBe("blocked");
    const bad = make({ trigger: [json({ snapshot_id: "../../evil?x=" })] });
    expect((await run(bad.a)).status).toBe("error");
    expect(bad.f.calls).toHaveLength(1);
  });
});

describe("Bright Data wiring", () => {
  it("supports perplexity ui_provider and nothing else", () => {
    const a = createAdapter("brightdata");
    const pairs = ENGINES.flatMap((e) => RUNNERS.filter((r) => a.supports(e, r)).map((r) => `${e}|${r}`));
    expect(pairs).toEqual(["perplexity|ui_provider"]);
    expect(isProviderId("brightdata")).toBe(true);
  });

  it("starts at $10 a month and $5 a scan", () => {
    expect(CAPTURE_PROVIDER_DEFAULTS.brightdata).toMatchObject({ monthlyBudgetUsd: "10", perScanCapUsd: "5", creditUnitUsd: null });
  });
});
