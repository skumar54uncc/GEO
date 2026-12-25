import { NextResponse } from "next/server";
import { z } from "zod";
import { withRole } from "@/lib/auth";
import { CaptureInputError } from "@/lib/capture/service";
import { getDb } from "@/lib/db/pg/client";
import { exchangeConfig } from "@/lib/exchange/config";
import { LocalFolderTransport } from "@/lib/exchange/localFolder";
import { RequestStateError } from "@/lib/requests/lifecycle";
import { approveRequest, declineRequest, RequestNotFoundError } from "@/lib/requests/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve") }).strict(),
  z.object({ action: z.literal("decline"), reason: z.string().max(1000).optional() }).strict(),
]);

/** Approve or decline one request. This click is the only way a request can lead to a paid call. */
export const POST = withRole<{ id: string }>("editor", async (req, { user, params }) => {
  const id = z.uuid().safeParse(params.id);
  const body = action.safeParse(await req.json().catch(() => null));
  if (!id.success) return NextResponse.json({ error: "Invalid request id" }, { status: 400 });
  if (!body.success) return NextResponse.json({ error: 'action must be "approve" or "decline"' }, { status: 400 });
  const db = getDb();
  const cfg = exchangeConfig();
  const opts = { orgId: user.orgId, userId: user.userId, requestId: id.data.toLowerCase() };
  try {
    // With the folder offline the decision still counts; the worker writes the status file on its next poll.
    const transport = cfg.enabled ? new LocalFolderTransport(cfg.dir, { recover: false }) : null;
    if (body.data.action === "decline") {
      const row = await declineRequest(db, transport, { ...opts, reason: body.data.reason });
      return NextResponse.json({ id: row.id, status: row.status });
    }
    const { request, jobId } = await approveRequest(db, transport, opts);
    return NextResponse.json({ id: request.id, status: request.status, scan_id: request.scanId, job_id: jobId });
  } catch (err) {
    if (err instanceof RequestNotFoundError) return NextResponse.json({ error: err.message }, { status: 404 });
    if (err instanceof RequestStateError) return NextResponse.json({ error: err.message }, { status: 409 });
    if (err instanceof CaptureInputError) return NextResponse.json({ error: err.message }, { status: 400 });
    throw err;
  }
});
