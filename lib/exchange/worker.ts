import { execFile } from "child_process";
import { eq } from "drizzle-orm";
import { DEFAULT_ORG_SLUG } from "@/lib/db/pg/bootstrap";
import type { Db } from "@/lib/db/pg/client";
import { organizations, scans } from "@/lib/db/pg/schema";
import { intakeRequests, type IntakeDeps } from "@/lib/requests/intake";
import { pendingCount, requestForScan, syncStatusFiles } from "@/lib/requests/lifecycle";
import { REQUEST_SCAN_KIND } from "@/lib/requests/plan";
import { advanceRequest, advanceRequests, requestScanStarted } from "@/lib/requests/results";
import { exchangeConfig } from "./config";
import { heartbeatNow } from "./heartbeat";
import { LocalFolderTransport } from "./localFolder";
import { publishScan, republishWhenPagesReady } from "./publish";
import type { ExchangeTransport } from "./transport";

type Log = (message: string) => void;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The exchange is a side channel: whatever goes wrong in it is logged, and the worker's own job still succeeds. */
async function quietly(log: Log, what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    log(`[exchange] ${what}: ${message(err)}`);
  }
}

async function withExchange(log: Log, what: string, fn: (t: ExchangeTransport) => Promise<unknown>): Promise<void> {
  const cfg = exchangeConfig(process.env, log);
  if (cfg.enabled) await quietly(log, what, () => fn(new LocalFolderTransport(cfg.dir)));
}

export async function beforeScanRun(db: Db, opts: { scanId: string; log: Log }): Promise<void> {
  await withExchange(opts.log, `request status for scan ${opts.scanId} not updated`, (t) => requestScanStarted(db, t, opts.scanId));
}

/** Runs after metrics.rollup: a campaign scan is published, a request's scan answers its request. */
export async function afterRollup(db: Db, opts: { scanId: string; log: Log }): Promise<void> {
  await withExchange(opts.log, `scan ${opts.scanId} not published`, async (t) => {
    const [scan] = await db.select({ kind: scans.kind }).from(scans).where(eq(scans.id, opts.scanId));
    if (scan?.kind === REQUEST_SCAN_KIND) {
      const row = await requestForScan(db, opts.scanId);
      if (!row) return;
      const next = await advanceRequest(db, t, row, { judged: true });
      opts.log(`[exchange] request ${row.id}: ${next.status}`);
    } else if (scan?.kind === "scan") {
      const res = await publishScan(db, t, { scanId: opts.scanId });
      opts.log(`[exchange] published ${res.archive}${res.latest ? " as latest" : ""}`);
    }
  });
}

/** A fixed sentence, so nothing a request says can reach a shell or the screen. Mac only, off unless asked for. */
export function notifyMac(env: Record<string, string | undefined> = process.env): void {
  if (process.platform !== "darwin" || env.SCOUT_EXCHANGE_NOTIFY?.trim().toLowerCase() !== "true") return;
  execFile("osascript", ["-e", 'display notification "A prompt request is waiting for your approval." with title "Scout"'], () => {});
}

export type PollDeps = IntakeDeps & { notify?: () => void };

/** One poll: read the inbox, follow running requests, repair status files, refresh the pack, then the heartbeat. */
export async function pollExchange(db: Db, log: Log, deps: PollDeps = {}): Promise<{ enabled: boolean }> {
  const cfg = exchangeConfig(process.env, log);
  if (!cfg.enabled) return { enabled: false };
  await quietly(log, "poll failed", async () => {
    const transport = new LocalFolderTransport(cfg.dir);
    const [org] = await db.select().from(organizations).where(eq(organizations.slug, DEFAULT_ORG_SLUG));
    if (org && !org.archivedAt && !org.isDemo) {
      await quietly(log, "inbox not read", async () => {
        const results = await intakeRequests(db, transport, org.id, { minAgeMs: 5000, log, ...deps });
        if (results.some((r) => r.outcome === "awaiting_approval")) (deps.notify ?? notifyMac)();
      });
      await quietly(log, "requests not advanced", () => advanceRequests(db, transport, org.id, log, deps.now));
      await quietly(log, "status files not repaired", () => syncStatusFiles(db, transport, org.id));
      await quietly(log, "latest pack not refreshed", () => republishWhenPagesReady(db, transport, org.id));
    }
    await transport.heartbeat(heartbeatNow({ pendingRequests: org ? await pendingCount(db, org.id) : 0, now: deps.now }));
  });
  return { enabled: true };
}

/** On a clean stop the bot learns at once that nobody is listening. */
export async function sayGoodbye(db: Db, log: Log): Promise<void> {
  await withExchange(log, "last heartbeat not written", async (t) => {
    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, DEFAULT_ORG_SLUG));
    await t.heartbeat(heartbeatNow({ pendingRequests: org ? await pendingCount(db, org.id) : 0, workerUp: false }));
  });
}
