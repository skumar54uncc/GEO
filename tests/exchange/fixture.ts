import { eq } from "drizzle-orm";
import { fidelityFor, type Engine, type Runner } from "@/lib/capture/types";
import { CORRELATION_LABEL } from "@/lib/contracts/gaps";
import { citations, citedPages, competitorDomains, competitors, draws, judgeRuns, mentions, prompts, recommendations } from "@/lib/db/pg/schema";
import type { PackFile } from "@/lib/exchange/transport";
import { newScan, seed, type Ctx } from "../metrics/dbFixtures";

export type AnswerOpts = {
  engine?: Engine;
  runner?: Runner;
  drawIndex?: number;
  us?: number | false;
  rival?: string;
  text?: string;
  honored?: "yes" | "no" | "unknown";
  cite?: Array<{ url: string; domain: string; owned?: boolean }>;
  seedMarker?: string | null;
};

/** One judged answer that looks like real data (no fixture marker unless asked for). */
export async function answer(c: Ctx, scanId: string, promptId: string, o: AnswerOpts = {}): Promise<string> {
  const runner = o.runner ?? "ui_provider";
  const [d] = await c.db
    .insert(draws)
    .values({
      scanId, promptId, promptSetId: c.promptSetId, engine: o.engine ?? "chatgpt", runner, fidelity: fidelityFor(runner), provider: "dataforseo",
      regionId: c.regionId, regionHonored: o.honored ?? "yes", drawIndex: o.drawIndex ?? 1, status: "ok", answerText: o.text ?? "An answer.",
      capturedAt: new Date(), searchUsed: runner === "api_search" ? true : null, seedMarker: o.seedMarker ?? null,
    })
    .returning({ id: draws.id });
  const [run] = await c.db.insert(judgeRuns).values({ drawId: d.id, judgeModel: "judge-x", judgePromptVersion: "v2", rawOutput: "{}" }).returning({ id: judgeRuns.id });
  if (o.us) await c.db.insert(mentions).values({ judgeRunId: run.id, entityType: "brand", entityId: c.brandId, spanStart: 0, spanEnd: 5, listPosition: o.us });
  if (o.rival) await c.db.insert(mentions).values({ judgeRunId: run.id, entityType: "competitor", entityId: o.rival, spanStart: 9, spanEnd: 12, listPosition: 1 });
  for (const [i, x] of (o.cite ?? []).entries())
    await c.db.insert(citations).values({ drawId: d.id, url: x.url, canonicalUrl: x.url, domain: x.domain, position: i + 1, sourceClass: x.owned ? "owned" : "competitor" });
  return d.id;
}

/**
 * Two finished scans of 12 prompts (the last one names us, so it is flagged). ChatGPT wins `wonThen` prompts in the
 * first scan and `wonNow` in the second. Claude (API) wins 4 both times. Three answers each.
 */
export async function twoScans(o: { wonThen?: number; wonNow?: number } = {}) {
  const c = await seed(12);
  await c.db.update(prompts).set({ branded: true }).where(eq(prompts.id, c.promptIds[11]));
  const rivals: string[] = [];
  for (const [name, domain] of [["Rival State", "rival.example.org"], ["Other Tech", "othertech.example.org"]]) {
    const [r] = await c.db.insert(competitors).values({ orgId: c.orgId, name }).returning({ id: competitors.id });
    await c.db.insert(competitorDomains).values({ competitorId: r.id, domain });
    rivals.push(r.id);
  }
  const before = await newScan(c, c.promptSetId, "complete", new Date("2026-11-01T15:00:00Z"));
  const after = await newScan(c, c.promptSetId, "complete", new Date("2026-12-02T03:00:00Z"));
  for (const [scanId, won] of [[before, o.wonThen ?? 3], [after, o.wonNow ?? 3]] as const)
    for (const [i, promptId] of c.promptIds.entries())
      for (const drawIndex of [1, 2, 3]) {
        const lost = [{ url: "https://rival.example.org/energy", domain: "rival.example.org" }];
        await answer(c, scanId, promptId, { drawIndex, ...(i < won || i === 11 ? { us: drawIndex, cite: [{ url: "https://charlotte.edu/energy", domain: "charlotte.edu", owned: true }] } : { rival: rivals[0], cite: lost }) });
        await answer(c, scanId, promptId, { drawIndex, engine: "claude", runner: "api_search", honored: "no", ...(i < 4 ? { us: 1 } : { rival: rivals[i % 2], cite: lost }) });
      }
  await c.db.insert(citedPages).values({ canonicalUrl: "https://rival.example.org/energy", fetchStatus: "fetched", title: "=Energy degrees, compared", h1: "Energy degrees", h2s: ["Costs", "Jobs"] });
  return { ...c, before, after, rivals };
}

export async function addGap(c: Ctx, o: { n?: number; targets?: string[]; action?: string } = {}) {
  await c.db.insert(recommendations).values({
    campaignId: c.campaignId, kind: "gap", leverType: "on_page", status: "open", targetPromptIds: o.targets ?? c.promptIds.slice(4, 7),
    evidence: { rows: [{ source: "citation", detail: "cited", url: "https://rival.example.org/energy" }] },
    payload: {
      suggestedAction: o.action ?? "Add an outcomes table to the energy page",
      citedPagesShare: { label: CORRELATION_LABEL, n: o.n ?? 6, headlineTerms: [{ term: "energy", n: 5, headlines: ["Energy degrees"] }], contentTypes: [{ label: "ranking list", n: 4 }], faqs: [], freshness: null, peers: [] },
    },
  });
}

export const file = (files: readonly PackFile[], name: string): string => {
  const f = files.find((x) => x.name === name);
  if (!f) throw new Error(`no ${name}`);
  return f.content;
};

/** Minimal RFC 4180 reader, so the tests read the files the way the bot will. */
export function readCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [[""]];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const row = rows[rows.length - 1];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') row[row.length - 1] += text[++i];
      else if (ch === '"') quoted = false;
      else row[row.length - 1] += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") row.push("");
    else if (ch === "\n") rows.push([""]);
    else row[row.length - 1] += ch;
  }
  const [head, ...body] = rows.filter((r) => r.length > 1);
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
