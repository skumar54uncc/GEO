/**
 * What the capture layer plans and prices, as plain JSON. The same file runs against the v1.0-rc3 tree to
 * produce tests/fixtures/capture/rc3_routes_and_estimates.json, so the comparison is against real tag output.
 */
import { providerShareForPrompts, primaryRouteUsdPerDrawByProvider } from "@/lib/budget/providers";
import { planScan } from "@/lib/capture/batch";
import { batchSpec } from "@/lib/capture/service";
import { ROUTES, allRoutes } from "@/lib/capture/registry";
import { legacyContext } from "@/lib/db/pg/bootstrap";
import { getDb } from "@/lib/db/pg/client";
import { prompts } from "@/lib/db/pg/schema";
import { freezePromptSet } from "@/lib/promptSets";

export const SNAPSHOT_ENV: Record<string, string> = {
  DATAFORSEO_LOGIN: "test-login",
  DATAFORSEO_PASSWORD: "test-password",
  DATAFORSEO_PERPLEXITY_MODEL: "sonar",
  DATAFORSEO_CLAUDE_MODEL: "claude-sonnet-5-5",
};

/** Expects an empty database. Makes no provider call: planning only prices. */
export async function rc3Snapshot(): Promise<unknown> {
  const db = getDb();
  const { orgId, campaignId } = await legacyContext(db);
  await db.insert(prompts).values(
    Array.from({ length: 12 }, (_, i) => ({ campaignId, text: `snapshot prompt ${i}`, provenance: "custom" as const, status: "approved" as const })),
  );
  const { set } = await freezePromptSet(db, orgId, campaignId);
  const spec = await batchSpec(db, orgId, { campaign_id: campaignId, prompt_set_id: set.id, name: "snapshot" });
  const { estimate } = await planScan(db, { orgId, ...spec });
  const { spec: planned, estimatedAt: _at, ...rest } = estimate;
  void _at;
  return JSON.parse(
    JSON.stringify({
      ROUTES,
      allRoutes: allRoutes(),
      plannedRoutes: planned.routes,
      plannedDraws: planned.draws,
      estimate: rest,
      perDraw: primaryRouteUsdPerDrawByProvider(),
      pilotShares: providerShareForPrompts(30, primaryRouteUsdPerDrawByProvider()),
    }),
  );
}
