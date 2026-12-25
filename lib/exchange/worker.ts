import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/pg/client";
import { scans } from "@/lib/db/pg/schema";
import { exchangeConfig } from "./config";
import { LocalFolderTransport } from "./localFolder";
import { publishScan } from "./publish";

type Log = (message: string) => void;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Runs after metrics.rollup. The exchange is a side channel: whatever happens here, the job itself succeeds. */
export async function afterRollup(db: Db, opts: { scanId: string; log: Log }): Promise<void> {
  const cfg = exchangeConfig();
  if (!cfg.enabled) return;
  try {
    const [scan] = await db.select({ kind: scans.kind }).from(scans).where(eq(scans.id, opts.scanId));
    if (scan?.kind !== "scan") return;
    const res = await publishScan(db, new LocalFolderTransport(cfg.dir), { scanId: opts.scanId });
    opts.log(`[exchange] published ${res.archive}${res.latest ? " as latest" : ""}`);
  } catch (err) {
    opts.log(`[exchange] scan ${opts.scanId} not published: ${message(err)}`);
  }
}
