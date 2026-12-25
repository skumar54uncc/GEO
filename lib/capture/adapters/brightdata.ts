import { safeHref } from "@/lib/url/safeHref";
import { asArray, asRecord, httpJson, num, sleep, str, type HttpResult } from "../http";
import { BRIGHTDATA_PER_RECORD_USD } from "../pricing";
import { regionHonored } from "../regions";
import { errorResult, type CaptureCitation, type CaptureRequest, type CaptureResult, type ProviderAdapter } from "../types";
import { depsOf, httpFailure, missingVars, type AdapterDeps, type Env } from "./common";

/**
 * Perplexity app answers through Bright Data's dataset API. Bright Data runs the browser; Scout only calls the API.
 * Endpoints and statuses: docs.brightdata.com/api-reference (checked 2026-12-25, docs/WAVE_9_REPORT.md table B2).
 *
 * NEEDS CONFIRMATION: the dataset id, the input fields and the response fields below are not in the public docs.
 * The docs also list the Perplexity scraper as unavailable since 2026-11-10. Run scripts/brightdata-smoke.ts first.
 */
const BASE = "https://api.brightdata.com/datasets/v3";
export const PERPLEXITY_DATASET_ID = "gd_m7dhdot1vw9a7gc1n";

/** Polling and downloading are GETs, never a new trigger. Bounded, so a stuck job ends as an error draw. */
export const POLL_MAX_MS = 8 * 60_000;
const POLL_EVERY_MS = 10_000;
/** The docs block an IP for an hour after repeated 429s, so back off further than the normal interval. */
const RATE_LIMITED_WAIT_MS = 30_000;
/** The id goes into a URL path, and it comes from an untrusted response. */
const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function perplexityUiEnabled(env: Env): boolean {
  return env.PERPLEXITY_UI_PROVIDER?.trim() === "brightdata";
}

type Deps = AdapterDeps & { sleep?: (ms: number) => Promise<void>; now?: () => number; perRecordUsd?: number | null };
type ParseOpts = { latencyMs: number; raw: unknown; perRecordUsd: number | null };

const usdFor = (units: number, perRecordUsd: number | null) => (units === 0 ? 0 : perRecordUsd === null ? null : units * perRecordUsd);

/** The response is untrusted and may echo our request. Nothing that leaves this file may contain the key. */
function withoutKey(result: CaptureResult, key: string | undefined): CaptureResult {
  if (!key || key.length < 8) return result;
  const text = JSON.stringify(result);
  const escaped = JSON.stringify(key).slice(1, -1);
  return text.includes(escaped) ? (JSON.parse(text.split(escaped).join("[REDACTED]")) as CaptureResult) : result;
}

export function parseBrightDataRecords(req: CaptureRequest, records: unknown, opts: ParseOpts): CaptureResult {
  const { raw, latencyMs, perRecordUsd } = opts;
  if (!Array.isArray(records)) return errorResult("Bright Data returned an unexpected body, not a list of records", { raw, latencyMs, costUnits: 1, costUsd: usdFor(1, perRecordUsd) });
  const rec = asRecord(records[0]);
  if (!rec) return errorResult("Bright Data returned no records", { raw, latencyMs, costUsd: 0 });
  // Failed records are not charged (docs.brightdata.com/products/scrapers/error-codes.md).
  const recError = str(rec.error) ?? str(rec.error_code);
  if (recError) return errorResult(`Bright Data record error: ${recError.slice(0, 300)}`, { raw, latencyMs, costUsd: 0 });

  const text = str(rec.answer_text_markdown) ?? str(rec.answer_text) ?? "";
  const citations: CaptureCitation[] = [];
  for (const s of asArray(rec.sources)) {
    const r = asRecord(s);
    const url = safeHref(str(r?.url));
    if (!url || !/^https?:\/\//i.test(url)) continue;
    citations.push({ url, position: num(r?.position) ?? citations.length + 1, linked: true, title: str(r?.title) });
  }
  return {
    status: text.trim() ? "ok" : "empty",
    answerText: text,
    citations,
    fanoutQueries: [],
    modelBuild: "unknown",
    // Only a country can be sent, so any state or city region is not honored.
    regionHonored: regionHonored(req.region, req.region.country ? "country" : "none", "native"),
    raw,
    costUnits: records.length,
    costUsd: usdFor(records.length, perRecordUsd),
    latencyMs,
  };
}

export function createBrightDataAdapter(deps: Deps = {}): ProviderAdapter {
  const { env, fetch: fetchImpl } = depsOf(deps);
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const perRecordUsd = deps.perRecordUsd === undefined ? BRIGHTDATA_PER_RECORD_USD : deps.perRecordUsd;
  // The flag is checked here too, so an old scan or a retry cannot call the API after it is switched off.
  const missingConfig = () => [...(perplexityUiEnabled(env()) ? [] : ["PERPLEXITY_UI_PROVIDER=brightdata"]), ...missingVars(env(), ["BRIGHTDATA_API_KEY"])];

  return {
    id: "brightdata",
    triggersJobs: true,
    supports: (engine, runner) => engine === "perplexity" && runner === "ui_provider",
    missingConfig,
    estimate: () =>
      perRecordUsd !== null && perRecordUsd > 0
        ? { units: 1, usd: perRecordUsd, note: "one record per draw" }
        : { units: 1, usd: null, priceNeeded: true, note: "PRICE NEEDED: Bright Data's price per Perplexity record is not confirmed" },
    capture: async (req) => withoutKey(await run(req), env().BRIGHTDATA_API_KEY),
  };

  async function run(req: CaptureRequest): Promise<CaptureResult> {
    if (req.engine !== "perplexity" || req.runner !== "ui_provider") return errorResult(`brightdata does not support ${req.engine} via ${req.runner}`);
    const missing = missingConfig();
    if (missing.length) return errorResult(`Missing ${missing.join(", ")}`, { status: "blocked" });
    // Without the journal a crash could pay twice, so there is no unjournaled path.
    if (!req.trigger) return errorResult("Refused: no trigger journal, so a repeat charge could not be prevented", { status: "blocked" });

    const headers = { Authorization: `Bearer ${env().BRIGHTDATA_API_KEY}`, "Content-Type": "application/json" };
    const started = now();
    const elapsed = () => now() - started;
    /** The job may have been billed: count one record rather than none. */
    const maybeBilled = (error: string, raw: unknown) => errorResult(error, { raw, latencyMs: elapsed(), costUnits: 1, costUsd: usdFor(1, perRecordUsd) });

    const prior = await req.trigger.begin();
    let jobId = prior.jobId;
    if (!prior.fresh && !jobId) return maybeBilled("This draw was already triggered and its job id was lost. Not triggered again.", null);
    if (!jobId) {
      const input = { url: "https://www.perplexity.ai", prompt: req.prompt, country: req.region.country ?? "US", index: req.drawIndex };
      const res = await httpJson(fetchImpl, `${BASE}/trigger?dataset_id=${PERPLEXITY_DATASET_ID}&format=json&include_errors=true`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: [input] }),
        timeoutMs: 60_000,
      });
      const failed = httpFailure(res);
      // Status 0 is a timeout or dropped connection: the job may exist.
      if (failed) return res.status === 0 ? maybeBilled(failed.error ?? "Trigger failed", failed.raw) : failed;
      jobId = str(asRecord(res.json)?.snapshot_id);
      if (!jobId || !JOB_ID.test(jobId)) return maybeBilled("Bright Data trigger returned no usable snapshot_id", res.json);
      // A failed save must not lose a paid answer: keep polling. A later redelivery then refuses to trigger again.
      await req.trigger.record(jobId).catch(() => {});
    }

    let last: unknown = null;
    let delay = POLL_EVERY_MS;
    const get = (path: string): Promise<HttpResult> =>
      httpJson(fetchImpl, `${BASE}/${path}`, { headers, timeoutMs: Math.max(1_000, Math.min(60_000, POLL_MAX_MS - elapsed())) });
    while (elapsed() + delay < POLL_MAX_MS) {
      await wait(delay);
      const p = await get(`progress/${jobId}`);
      delay = p.status === 429 ? RATE_LIMITED_WAIT_MS : POLL_EVERY_MS;
      last = p.json ?? p.text;
      if (p.status === 401 || p.status === 403 || p.status === 404) return maybeBilled(`Bright Data job ${jobId}: progress check returned HTTP ${p.status}`, { snapshot_id: jobId, progress: last });
      const state = str(asRecord(p.json)?.status);
      if (state === "failed" || state === "canceled") {
        return errorResult(`Bright Data job ${jobId} ${state}`, { raw: { snapshot_id: jobId, progress: last }, latencyMs: elapsed(), costUsd: 0 });
      }
      if (state !== "ready") continue;

      const dl = await get(`snapshot/${jobId}?format=json`);
      delay = dl.status === 429 ? RATE_LIMITED_WAIT_MS : POLL_EVERY_MS;
      last = dl.json ?? dl.text;
      // 202 is "building" and 409 is "not ready": neither body is an answer. 0, 429 and 5xx can clear.
      if (dl.status === 202 || dl.status === 409 || dl.status === 429 || dl.status === 0 || dl.status >= 500) continue;
      if (!dl.ok) return maybeBilled(`Bright Data job ${jobId}: download failed (${dl.error ?? `HTTP ${dl.status}`})`, { snapshot_id: jobId, download: last });
      return parseBrightDataRecords(req, dl.json, { latencyMs: elapsed(), raw: { snapshot_id: jobId, records: dl.json }, perRecordUsd });
    }
    return maybeBilled(`Bright Data job ${jobId} not ready after ${POLL_MAX_MS / 60_000} min`, { snapshot_id: jobId, progress: last });
  }
}
