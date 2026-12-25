import { and, eq } from "drizzle-orm";
import type { Db } from "@/lib/db/pg/client";
import { providerTriggers } from "@/lib/db/pg/schema";
import type { TriggerJournal } from "./types";

/**
 * Database trigger journal, keyed by the draw's idempotency hash (scan, prompt, engine, runner, region, draw index,
 * attempt). The unique index makes begin() fresh for exactly one caller, whatever the timing.
 */
export function triggerJournal(db: Db, provider: string, paramsHash: string): TriggerJournal {
  const mine = and(eq(providerTriggers.provider, provider), eq(providerTriggers.paramsHash, paramsHash));
  return {
    async begin() {
      const inserted = await db.insert(providerTriggers).values({ provider, paramsHash }).onConflictDoNothing().returning({ id: providerTriggers.id });
      if (inserted.length) return { fresh: true, jobId: null };
      const [row] = await db.select({ jobId: providerTriggers.jobId }).from(providerTriggers).where(mine);
      return { fresh: false, jobId: row?.jobId ?? null };
    },
    async record(jobId) {
      await db.update(providerTriggers).set({ jobId }).where(mine);
    },
  };
}
