"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { EmptyState, ErrorState, LoadingState } from "@/components/PageStates";
import { PageTitle, ScoutCard, StatusBadge } from "@/components/scout/primitives";
import { useSessionRole } from "@/components/SessionRoleContext";
import { Button } from "@/components/ui/button";
import { capLeft, requestStatusLabel, usdOrUnknown } from "@/lib/requests/labels";
import type { RequestView } from "@/lib/requests/service";
import { enginePlain } from "@/lib/ui/labels";
import { canMutate } from "@/lib/ui/rbac";

type Payload = { pending: number; exchange: { enabled: boolean; reason: string | null }; requests: RequestView[] };

export default function RequestsPage() {
  const role = useSessionRole();
  const allowed = canMutate(role);
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/requests", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    document.title = "Requests · Scout";
  }, []);
  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  async function decide(id: string, body: { action: "approve" } | { action: "decline"; reason?: string }) {
    setBusy(id);
    setMessage(null);
    try {
      const res = await fetch(`/api/requests/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json();
      setMessage(res.ok ? (body.action === "approve" ? "Approved. The worker starts the run." : "Declined.") : (json.error ?? `HTTP ${res.status}`));
      window.dispatchEvent(new Event("scout:requests-changed"));
      await load();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (!allowed) {
    return (
      <EmptyState title="Requests are for editors and admins">
        <p>Ask an admin if you need to approve prompt requests.</p>
      </EmptyState>
    );
  }
  if (error) return <ErrorState message={error} />;
  if (!data) return <LoadingState label="Loading requests…" />;

  const waiting = data.requests.filter((r) => r.status === "awaiting_approval");
  const others = data.requests.filter((r) => r.status !== "awaiting_approval");

  return (
    <div className="space-y-6">
      <PageTitle title="Requests" subtitle="Prompts the team asked for by email. Nothing runs and nothing is spent until you approve." />

      {!data.exchange.enabled ? (
        <p className="rounded-scout border border-scout-border bg-scout-card p-4 text-sm" role="status" data-testid="exchange-off">
          The exchange folder is off{data.exchange.reason && data.exchange.reason !== "off" ? `: ${data.exchange.reason}` : ""}. New requests are not read.
        </p>
      ) : null}
      {message ? (
        <p className="rounded-scout border border-scout-border bg-scout-card p-4 text-sm" role="status" data-testid="request-message">
          {message}
        </p>
      ) : null}

      {waiting.length === 0 ? (
        <EmptyState title="No requests are waiting">
          <p>New ones appear here within five minutes while the worker is running.</p>
        </EmptyState>
      ) : null}

      {waiting.map((r) => (
        <ScoutCard key={r.id}>
          <div data-testid="pending-request">
            <h2 className="text-scout-card text-scout-text">
              {r.campaign}: {r.prompts.length} {r.prompts.length === 1 ? "prompt" : "prompts"} from {r.requested_by}
            </h2>
            <p className="mt-1 text-sm text-scout-muted">
              {r.engines.map(enginePlain).join(", ")} · {r.draws} {r.draws === 1 ? "answer" : "answers"} each · asked {new Date(r.created_at).toLocaleString()}
            </p>
            {r.note ? <p className="mt-2 text-sm">Note: {r.note}</p> : null}
            <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm">
              {r.prompts.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ol>
            <p className="mt-4 text-sm">
              Estimate: <strong data-testid="request-estimate">{usdOrUnknown(r.estimate?.usd)}</strong> for {r.estimate?.answers ?? 0} answers, check questions included.
            </p>
            <table className="mt-2 w-full text-left text-sm">
              <caption className="sr-only">What is left under each provider&apos;s caps</caption>
              <thead className="text-xs text-scout-muted">
                <tr>
                  <th className="py-1">Provider</th>
                  <th>This request</th>
                  <th>Left this month</th>
                  <th>Cap per scan</th>
                </tr>
              </thead>
              <tbody>
                {r.caps.map((c) => (
                  <tr key={c.provider} className="border-t border-scout-border">
                    <td className="py-1.5">{c.provider}</td>
                    <td>{usdOrUnknown(c.this_request_usd)}</td>
                    <td>{capLeft(c.month_left_usd)}</td>
                    <td>{capLeft(c.per_scan_cap_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button onClick={() => decide(r.id, { action: "approve" })} disabled={busy !== null}>
                Approve and run
              </Button>
              <Button variant="outline" onClick={() => decide(r.id, { action: "decline", reason: reasons[r.id] })} disabled={busy !== null}>
                Decline
              </Button>
              <input
                className="h-9 min-w-[260px] flex-1 rounded border border-scout-border bg-scout-card px-3 text-sm"
                aria-label="Reason for declining, sent to the person who asked"
                placeholder="Reason if you decline (the requester sees it)"
                maxLength={300}
                value={reasons[r.id] ?? ""}
                onChange={(e) => setReasons((prev) => ({ ...prev, [r.id]: e.target.value }))}
              />
            </div>
          </div>
        </ScoutCard>
      ))}

      {others.length ? (
        <ScoutCard>
          <h2 className="text-scout-card text-scout-text">Earlier requests</h2>
          <table className="mt-3 w-full text-left text-sm" data-testid="past-requests">
            <thead className="text-xs text-scout-muted">
              <tr>
                <th className="py-1">Asked</th>
                <th>By</th>
                <th>Campaign</th>
                <th>Prompts</th>
                <th>Status</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {others.map((r) => (
                <tr key={r.id} className="border-t border-scout-border align-top">
                  <td className="py-1.5">{new Date(r.created_at).toLocaleDateString()}</td>
                  <td>{r.requested_by}</td>
                  <td>{r.campaign}</td>
                  <td>{r.prompts.length}</td>
                  <td>
                    <StatusBadge tone={r.status === "done" ? "gain" : r.status === "failed" || r.scan_status === "paused" ? "warn" : "none"}>
                      {requestStatusLabel(r.status, r.scan_status)}
                    </StatusBadge>
                  </td>
                  <td>{r.reason ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-3 text-xs text-scout-muted">
            Results go to the requester through the exchange folder. They stay out of the tracked numbers on <Link href="/">Overview</Link>.
          </p>
        </ScoutCard>
      ) : null}
    </div>
  );
}
