"use client";

import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ChangeDraft } from "@/lib/experiments/form";

/** Optional part of the annotation form: which page changed, and which prompts it was meant to win. */
export function ChangeFields({ campaignId, value, onChange }: { campaignId: string; value: ChangeDraft; onChange: (next: ChangeDraft) => void }) {
  const [open, setOpen] = useState(false);
  const [prompts, setPrompts] = useState<Array<{ id: string; text: string }> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch(`/api/campaigns/${campaignId}/prompts?status=approved`, { cache: "no-store" })
      .then(async (r) => {
        const j = (await r.json()) as { prompts?: Array<{ id: string; text: string }>; error?: string };
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        if (!cancelled) setPrompts(j.prompts ?? []);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, campaignId]);

  return (
    <details className="md:col-span-4" onToggle={(e) => setOpen(e.currentTarget.open)} data-testid="change-fields">
      <summary className="cursor-pointer text-sm font-medium">We changed a page (optional)</summary>
      <p className="mt-2 text-xs text-uncc-ink/60">
        Scout then compares the target prompts in the last scan before the change and the first scan at least 7 days after it.
      </p>
      <div className="mt-3 grid gap-3 md:grid-cols-3">
        <div className="space-y-1.5">
          <Label htmlFor="change-url">Page URL</Label>
          <Input id="change-url" type="url" value={value.url} onChange={(e) => onChange({ ...value, url: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="change-date">Change date (if not the date above)</Label>
          <Input id="change-date" type="date" value={value.changed_on} onChange={(e) => onChange({ ...value, changed_on: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="change-description">What changed</Label>
          <Input id="change-description" maxLength={300} value={value.description} onChange={(e) => onChange({ ...value, description: e.target.value })} />
        </div>
        <div className="space-y-1.5 md:col-span-3">
          <Label htmlFor="change-prompts">Target prompts (hold Cmd to pick several)</Label>
          <select
            id="change-prompts"
            multiple
            size={6}
            className="w-full rounded border border-uncc-rule bg-white px-2 py-1 text-sm"
            value={value.target_prompt_ids}
            onChange={(e) => onChange({ ...value, target_prompt_ids: Array.from(e.target.selectedOptions, (o) => o.value) })}
          >
            {(prompts ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.text}
              </option>
            ))}
          </select>
          {error ? <p className="text-xs" role="alert">Prompts could not be loaded: {error}</p> : null}
          {prompts?.length === 0 ? <p className="text-xs text-uncc-ink/60">This campaign has no approved prompts yet.</p> : null}
        </div>
      </div>
    </details>
  );
}
