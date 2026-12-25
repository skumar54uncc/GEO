/** Mocks for the Bright Data API. Nothing here touches the network. */
import type { CaptureRequest, Region, TriggerJournal } from "@/lib/capture/types";

export const CLT: Region = {
  id: "r1", label: "Charlotte, North Carolina, United States", country: "US", state: "North Carolina", city: "Charlotte", language: "en",
  serpLocation: "Charlotte,North Carolina,United States", latitude: 35.2271, longitude: -80.8431, timezone: "America/New_York",
};
export const FAKE_VALUE = "fake-value-for-tests";
export const bdEnv = { BRIGHTDATA_API_KEY: FAKE_VALUE, PERPLEXITY_UI_PROVIDER: "brightdata" };
export const bdReq = (over: Partial<CaptureRequest> = {}): CaptureRequest => ({ drawId: "d1", engine: "perplexity", runner: "ui_provider", prompt: "best engineering schools", region: CLT, drawIndex: 1, ...over });
export const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });
export const answer = (over: Record<string, unknown> = {}) => ({ answer_text_markdown: "UNC Charlotte is one.", sources: [{ url: "https://www.charlotte.edu/x", title: "UNC Charlotte", position: 1 }], ...over });

type Step = () => Response | Promise<Response>;
/** Scripted responses per endpoint. The last step of each list repeats. */
export function bdFetch(script: { trigger?: Step[]; progress?: Step[]; snapshot?: Step[] }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const seen: Record<string, number> = {};
  const next = (k: string, steps: Step[]) => steps[Math.min((seen[k] = (seen[k] ?? 0) + 1) - 1, steps.length - 1)]();
  return {
    calls,
    posts: () => calls.filter((c) => c.init.method === "POST"),
    fetch: async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      if (init.method === "POST") return next("t", script.trigger ?? [json({ snapshot_id: "sd_test1" })]);
      if (url.includes("/progress/")) return next("p", script.progress ?? [json({ status: "ready" })]);
      return next("s", script.snapshot ?? [json([answer()])]);
    },
  };
}
export function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}
/** In-memory version of the database trigger journal. */
export function memoryJournal(state: { begun?: boolean; jobId?: string | null } = {}): TriggerJournal {
  return {
    async begin() {
      if (state.begun) return { fresh: false, jobId: state.jobId ?? null };
      state.begun = true;
      return { fresh: true, jobId: null };
    },
    async record(jobId) {
      state.jobId = jobId;
    },
  };
}
