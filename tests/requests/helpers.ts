import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { ensureCaptureProviders } from "@/lib/capture/accounts";
import type { planScan } from "@/lib/capture/batch";
import type { CaptureResult, ProviderAdapter } from "@/lib/capture/types";
import { legacyContext } from "@/lib/db/pg/bootstrap";
import { getDb } from "@/lib/db/pg/client";
import { brandAliases, campaigns, exchangeRequests } from "@/lib/db/pg/schema";

export const REQUESTER = "lead.one@example.edu";

export const validRequest = (): Record<string, unknown> => ({
  schema_version: 1,
  request_id: randomUUID(),
  requested_by: REQUESTER,
  received_at: "2026-12-25T06:00:00Z",
  type: "run_prompts",
  campaign: "Energy",
  prompts: ["Which NC universities have the best energy engineering programs?"],
  engines: ["chatgpt", "gemini", "perplexity", "claude", "google_aio", "google_ai_mode"],
  draws: 3,
  region: "charlotte",
  note: "For the spring page refresh",
});


/** A provider that costs nothing and counts how often it is called. */
export function fakeProvider(usd: number | null = 0.01) {
  const adapter: ProviderAdapter & { calls: number } = {
    id: "dataforseo",
    calls: 0,
    supports: () => true,
    missingConfig: () => [],
    estimate: () => ({ units: 1, usd }),
    async capture() {
      adapter.calls++;
      return {
        status: "ok",
        answerText: "UNC Charlotte and Rival State both teach energy engineering.",
        citations: [{ url: "https://rival.example.org/energy", title: "Energy", position: 1 }],
        fanoutQueries: [],
        modelBuild: "m-1",
        regionHonored: "yes",
        raw: { call: adapter.calls },
        costUnits: 1,
        costUsd: usd ?? 0,
        latencyMs: 1,
      } as unknown as CaptureResult;
    },
  };
  return adapter;
}
export const adaptersOf = (a: ProviderAdapter) => ({ dataforseo: a }) as unknown as NonNullable<Parameters<typeof planScan>[1]["adapters"]>;

/** UNC Charlotte with one ordinary campaign named Energy. */
export async function energyCampaign() {
  const db = getDb();
  const { orgId, brandId } = await legacyContext(db);
  await ensureCaptureProviders(db, orgId);
  const [c] = await db.insert(campaigns).values({ orgId, brandId, name: "Energy", topic: "Energy", status: "active", settings: {} }).returning();
  const [alias] = await db.select().from(brandAliases).where(eq(brandAliases.brandId, brandId));
  if (!alias) await db.insert(brandAliases).values({ brandId, alias: "UNC Charlotte", kind: "full" });
  return { db, orgId, brandId, campaignId: c.id };
}

export const requestRow = async (id: string) => (await getDb().select().from(exchangeRequests).where(eq(exchangeRequests.id, id)))[0];
