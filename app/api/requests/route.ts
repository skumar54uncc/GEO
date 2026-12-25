import { NextResponse } from "next/server";
import { withRole } from "@/lib/auth";
import { getDb } from "@/lib/db/pg/client";
import { exchangeConfig } from "@/lib/exchange/config";
import { listRequestViews, pendingCount } from "@/lib/requests/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `?count=1` answers only the number waiting for approval, for the badge in the menu. */
export const GET = withRole("editor", async (req, { user }) => {
  const db = getDb();
  const pending = await pendingCount(db, user.orgId);
  if (new URL(req.url).searchParams.get("count") === "1") return NextResponse.json({ pending });
  const cfg = exchangeConfig();
  return NextResponse.json({ pending, exchange: { enabled: cfg.enabled, reason: cfg.reason }, requests: await listRequestViews(db, user.orgId) });
});
