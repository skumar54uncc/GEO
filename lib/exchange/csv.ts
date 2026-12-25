import { CORRELATION_LABEL } from "@/lib/contracts/gaps";
import { displayableCitedPagesShare } from "@/lib/metrics/displayable";
import { brandListPosition, brandMentioned } from "@/lib/metrics/rollup";
import { isPromptWon } from "@/lib/metrics/stats";
import { csvEscape } from "@/lib/strategy/export";
import type { PackData } from "./data";
import { NO_DATA } from "./display";
import { redactThirdParty } from "./leak";

export const ANSWER_CHAR_CAP = 4000;

export const CSV_COLUMNS = {
  "prompts.csv": ["prompt_id", "prompt", "engine", "runner", "region", "won", "answers_naming_us", "our_best_position", "competitors_named", "cited_domains", "branded"],
  "citations.csv": ["url", "domain", "owned", "title", "h1", "h2s", "times_cited", "engines"],
  "gaps.csv": ["gap_id", "gap", "trait", "value", "pages_with_it", "pages_compared", "example_headlines", "example_prompt", "evidence_url", "label"],
  "recommendations.csv": ["report_date", "list", "topic", "prompt_cluster", "format", "headline_terms", "faqs", "target_url", "owner", "publish_by", "score", "evidence_grade"],
  "answers.csv": ["draw_id", "prompt", "engine", "runner", "answer_text", "names_us", "citations"],
  "changes.csv": ["change_id", "change_date", "url", "description", "target_prompts", "engine", "runner", "region", "branded", "before_scan", "after_scan", "prompts_compared", "won_before", "won_after", "gained", "lost", "p_value", "result"],
} as const;

const yn = (v: boolean) => (v ? "y" : "n");

/** Every cell is redacted and made safe to open in a spreadsheet. */
export function toCsv(columns: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  return `${[columns.join(","), ...rows.map((r) => r.map((v) => csvEscape(redactThirdParty(String(v)))).join(","))].join("\n")}\n`;
}

export function promptsCsv(d: PackData): string {
  const rows: Array<Array<string | number>> = [];
  const groups = new Map<string, typeof d.loaded.draws>();
  for (const m of d.loaded.draws) {
    const key = `${m.promptId}|${m.engine}|${m.runner}|${m.regionId}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  for (const p of d.prompts) {
    for (const s of d.series) {
      for (const [regionId, region] of [...d.regionNames].sort((a, b) => (a[1] < b[1] ? -1 : 1))) {
        if (!s.regions.includes(region)) continue;
        const list = groups.get(`${p.id}|${s.engine}|${s.runner}|${regionId}`) ?? [];
        const base = [p.id, p.text, s.engine, s.runner, region];
        if (!list.length) {
          rows.push([...base, NO_DATA, NO_DATA, NO_DATA, "", "", yn(p.branded)]);
          continue;
        }
        const named = list.filter(brandMentioned).length;
        const positions = list.map(brandListPosition).filter((x): x is number => x !== null);
        const rivals = new Set(list.flatMap((m) => m.mentions.filter((x) => x.entityType === "competitor").map((x) => d.competitors.get(x.entityId)?.name)));
        rows.push([
          ...base,
          yn(isPromptWon(named, list.length)),
          `${named} of ${list.length}`,
          positions.length ? Math.min(...positions) : NO_DATA,
          [...rivals].filter((x): x is string => Boolean(x)).sort().join("; "),
          [...new Set(list.flatMap((m) => m.citations.map((c) => c.domain)))].sort().join("; "),
          yn(p.branded),
        ]);
      }
    }
  }
  return toCsv(CSV_COLUMNS["prompts.csv"], rows);
}

export function citationsCsv(d: PackData): string {
  const byUrl = new Map<string, { first: PackData["citations"][number]; n: number; engines: Set<string> }>();
  for (const c of d.citations) {
    const cur = byUrl.get(c.url) ?? { first: c, n: 0, engines: new Set<string>() };
    cur.n++;
    cur.engines.add(c.engine);
    byUrl.set(c.url, cur);
  }
  const rows = [...byUrl.entries()]
    .sort((a, b) => b[1].n - a[1].n || (a[0] < b[0] ? -1 : 1))
    .map(([url, { first, n, engines }]) => [url, first.domain, yn(first.owned), first.title ?? NO_DATA, first.h1 ?? NO_DATA, first.h2s.join(" | ") || NO_DATA, n, [...engines].sort().join("; ")]);
  return toCsv(CSV_COLUMNS["citations.csv"], rows);
}

export function gapsCsv(d: PackData): string {
  const rows: Array<Array<string | number>> = [];
  for (const g of d.gaps) {
    const share = g.citedPagesShare;
    const example = g.lostQuestionTexts[0] ?? NO_DATA;
    const url = g.evidenceItems.find((e) => e.url)?.url ?? NO_DATA;
    const add = (trait: string, value: string, n: number | string, headlines = "") =>
      rows.push([g.id, g.displayTitle, trait, value, n, share?.n ?? NO_DATA, headlines, example, url, CORRELATION_LABEL]);
    const show = share ? displayableCitedPagesShare(share.n).kind === "show" : false;
    if (!share || !show) {
      rows.push([g.id, g.displayTitle, share ? "Too few cited pages" : NO_DATA, "", "", "", "", example, url, CORRELATION_LABEL]);
      continue;
    }
    for (const t of share.headlineTerms) add("headline term", t.term, t.n, t.headlines.join(" | "));
    for (const t of share.contentTypes) add("page type", t.label, t.n);
    for (const t of share.faqs) add("question answered", t.label, t.n);
    if (share.freshness) add("freshness", share.freshness.summary, share.freshness.n);
    for (const t of share.peers) add("peer", t.label, t.n);
  }
  return toCsv(CSV_COLUMNS["gaps.csv"], rows);
}

export function recommendationsCsv(d: PackData): string {
  const { strategy } = d;
  if (!strategy) return toCsv(CSV_COLUMNS["recommendations.csv"], []);
  const lists = [
    ["scored", strategy.output.scoredItems],
    ["unscored", strategy.output.unscoredItems],
  ] as const;
  return toCsv(
    CSV_COLUMNS["recommendations.csv"],
    lists.flatMap(([list, items]) =>
      items.map((i) => [
        strategy.date,
        list,
        i.topic,
        i.promptCluster,
        i.format,
        i.headlineTerms.join("; "),
        i.faqs.join(" | "),
        i.targetUrl ?? NO_DATA,
        i.owner,
        i.publishBy,
        i.score ?? NO_DATA,
        i.evidenceGrade,
      ]),
    ),
  );
}

export function answersCsv(d: PackData): string {
  const text = new Map(d.prompts.map((p) => [p.id, p.text]));
  const order = new Map(d.prompts.map((p, i) => [p.id, i]));
  const rows = [...d.answers]
    .sort(
      (a, b) =>
        (order.get(a.metric.promptId) ?? 0) - (order.get(b.metric.promptId) ?? 0) ||
        `${a.metric.engine}|${a.metric.runner}|${a.metric.drawId}`.localeCompare(`${b.metric.engine}|${b.metric.runner}|${b.metric.drawId}`),
    )
    .map((a) => [
      a.metric.drawId,
      text.get(a.metric.promptId) ?? NO_DATA,
      a.metric.engine,
      a.metric.runner,
      // Redact before the cut, so an address split by the cap cannot slip through.
      redactThirdParty(a.text).slice(0, ANSWER_CHAR_CAP),
      yn(brandMentioned(a.metric)),
      a.urls.join(" "),
    ]);
  return toCsv(CSV_COLUMNS["answers.csv"], rows);
}
