import crypto from "crypto";
import { eq } from "drizzle-orm";
import { loadAllowlist } from "@/lib/exchange/config";
import type { Db } from "@/lib/db/pg/client";
import { exchangeRequests } from "@/lib/db/pg/schema";
import type { ExchangeTransport, InboxFile } from "@/lib/exchange/transport";
import { auditStep, campaignNamed, moveTo, type HistoryStep, type Reason, type RequestRow } from "./lifecycle";
import { limitProblem, requestLimits, type RequestLimits } from "./limits";
import { planRequest, type PlanDeps } from "./plan";
import { parseRequest } from "./schema";

export type IntakeDeps = PlanDeps & {
  now?: Date;
  allowlist?: Set<string>;
  limits?: RequestLimits;
  /** A file younger than this may still be syncing. It is read on the next poll. */
  minAgeMs?: number;
  log?: (message: string) => void;
};
export type IntakeResult = { requestId: string | null; outcome: "awaiting_approval" | "rejected" | "duplicate" | "invalid" };

const DUPLICATE: Reason = { code: "duplicate", reason: "duplicate" };

async function decide(db: Db, transport: ExchangeTransport, received: RequestRow, campaignName: string, deps: IntakeDeps, now: Date): Promise<RequestRow> {
  const reject = (why: Reason) => moveTo(db, transport, received, "rejected", { why, now });
  if (!(deps.allowlist ?? loadAllowlist()).has(received.requestedBy)) return reject({ code: "not_allowed", reason: "This person is not on the list of people who can send requests" });
  const campaign = await campaignNamed(db, received.orgId, campaignName);
  if (!campaign) return reject({ code: "unknown_campaign", reason: "Scout has no campaign with that name" });
  const over = await limitProblem(db, received, deps.limits ?? requestLimits(), now);
  if (over) return reject(over);
  const plan = await planRequest(db, received, campaign.id, deps);
  if (!plan.ok) return reject(plan.why);
  const estimated = await moveTo(db, transport, received, "estimated", { set: { scanId: plan.scanId, campaignId: campaign.id }, now });
  return moveTo(db, transport, estimated, "awaiting_approval", { now });
}

async function intakeFile(db: Db, transport: ExchangeTransport, orgId: string, file: InboxFile, deps: IntakeDeps): Promise<IntakeResult> {
  const now = deps.now ?? new Date();
  const parsed = parseRequest(file.text);
  if (!parsed.ok) {
    await transport.moveRequest(file.name, "rejected", { code: parsed.code, reason: parsed.reason });
    return { requestId: null, outcome: "invalid" };
  }
  const req = parsed.value;
  const sha = crypto.createHash("sha256").update(file.text).digest("hex");
  const step: HistoryStep = { status: "received", at: now.toISOString() };
  const [created] = await db
    .insert(exchangeRequests)
    .values({
      id: req.request_id,
      orgId,
      requestedBy: req.requested_by,
      receivedAt: new Date(req.received_at),
      payload: req,
      sourceSha256: sha,
      promptCount: req.prompts.length,
      status: "received",
      history: [step],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();
  let row = created;
  if (row) await auditStep(db, row, null);
  else {
    // Seen before. Only the very same file that never left the inbox is a crash to resume; anything else is a repeat.
    const [seen] = await db.select().from(exchangeRequests).where(eq(exchangeRequests.id, req.request_id));
    if (!seen || seen.fileSettled || seen.sourceSha256 !== sha) {
      await transport.moveRequest(file.name, "rejected", DUPLICATE);
      return { requestId: req.request_id, outcome: "duplicate" };
    }
    row = seen;
  }
  if (row.status === "received") row = await decide(db, transport, row, req.campaign, deps, now);
  else if (row.status === "estimated") row = await moveTo(db, transport, row, "awaiting_approval", { now });

  const rejected = row.status === "rejected";
  await transport.moveRequest(file.name, rejected ? "rejected" : "processed", rejected ? { code: row.reasonCode!, reason: row.reason! } : undefined);
  await db.update(exchangeRequests).set({ fileSettled: true }).where(eq(exchangeRequests.id, row.id));
  return { requestId: row.id, outcome: rejected ? "rejected" : "awaiting_approval" };
}

/** Reads the inbox once. One bad file never stops the others, and file names and contents never reach the log. */
export async function intakeRequests(db: Db, transport: ExchangeTransport, orgId: string, deps: IntakeDeps = {}): Promise<IntakeResult[]> {
  const out: IntakeResult[] = [];
  const log = deps.log ?? (() => {});
  const cutoff = Date.now() - (deps.minAgeMs ?? 0);
  for (const file of await transport.listRequests()) {
    if (deps.minAgeMs && file.modifiedAt.getTime() > cutoff) continue;
    try {
      const res = await intakeFile(db, transport, orgId, file, deps);
      out.push(res);
      log(`[exchange] request ${res.requestId ?? "(invalid file)"}: ${res.outcome}`);
    } catch (err) {
      log(`[exchange] a request file could not be handled and stays in the inbox: ${err instanceof Error ? err.name : "error"}`);
    }
  }
  return out;
}
