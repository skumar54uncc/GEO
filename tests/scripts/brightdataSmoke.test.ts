import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createBrightDataAdapter } from "@/lib/capture/adapters/brightdata";
import { getDb } from "@/lib/db/pg/client";
import { draws, scans } from "@/lib/db/pg/schema";
import { smoke } from "@/scripts/brightdata-smoke";
import { bdEnv, bdFetch, clock, FAKE_VALUE } from "../capture/brightdataHelpers";
import { resetDatabase } from "../helpers";

function setup(over: { env?: Record<string, string | undefined>; perRecordUsd?: number | null } = {}) {
  const f = bdFetch({});
  const c = clock();
  const lines: string[] = [];
  const adapter = createBrightDataAdapter({ env: over.env ?? bdEnv, fetch: f.fetch, sleep: c.sleep, now: c.now, perRecordUsd: over.perRecordUsd === undefined ? 0.002 : over.perRecordUsd });
  return { f, lines, run: (...argv: string[]) => smoke(getDb(), { argv, adapter, log: (m) => lines.push(m) }) };
}

describe("B8: scripts/brightdata-smoke.ts", () => {
  beforeEach(resetDatabase);

  it("without --approve it prints the estimate and calls nothing", async () => {
    const s = setup();
    expect(await s.run()).toBe(0);
    expect(s.lines.join("\n")).toMatch(/Charlotte[\s\S]*\$0\.0020[\s\S]*--approve/);
    expect(s.f.calls).toHaveLength(0);
    expect(await getDb().select().from(scans).where(eq(scans.kind, "capture_test"))).toHaveLength(0);
  });

  it("--approve without a key, with the flag off, or without a price still calls nothing", async () => {
    const cases = [
      [setup({ env: { ...bdEnv, BRIGHTDATA_API_KEY: "" } }), /BRIGHTDATA_API_KEY/],
      [setup({ env: { ...bdEnv, PERPLEXITY_UI_PROVIDER: "off" } }), /PERPLEXITY_UI_PROVIDER/],
      [setup({ perRecordUsd: null }), /PRICE NEEDED/],
    ] as const;
    for (const [s, want] of cases) {
      expect(await s.run("--approve")).toBe(1);
      expect(s.lines.join("\n")).toMatch(want);
      expect(s.f.calls).toHaveLength(0);
    }
  });

  it("--approve with a key makes exactly one draw and never prints the key", async () => {
    const s = setup();
    expect(await s.run("--approve")).toBe(0);
    expect(s.f.posts()).toHaveLength(1);
    const rows = await getDb().select().from(draws).where(eq(draws.provider, "brightdata"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "ok", regionHonored: "no" });
    expect(s.lines.join("\n")).toContain("US-level, not Charlotte");
    expect(s.lines.join("\n")).not.toContain(FAKE_VALUE);
  });
});
