import { CORRELATION_LABEL } from "@/lib/contracts/gaps";
import { ACCURACY_PROVISIONAL_LABEL } from "@/lib/exports/leadershipLabels";
import { institutionRanks } from "@/lib/metrics/institutions";
import { brandMentioned } from "@/lib/metrics/rollup";
import { charlotteSeries, usLevelSeries } from "@/lib/ui/regionCaveat";
import type { PackData, PackSeries } from "./data";
import { fidelityLabel, headlineText, isShown, NO_DATA, regionText, seriesName } from "./display";
import { redactThirdParty } from "./leak";

export const BRIEF_WORD_LIMIT = 400;
export const MIN_PROMPTS_FOR_HEADLINE = 10;

export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

function cut(text: string, words: number): string {
  const w = text.replace(/\s+/g, " ").trim().split(" ");
  return w.length <= words ? w.join(" ") : `${w.slice(0, words).join(" ")}...`;
}

export type RivalLine = { name: string; domains: string[]; topOn: number; of: number };

/**
 * Who is named when we are not. Each engine series is ranked on its own with the existing ranking; a rival's place
 * here is the number of series where it is in the top three, so answers from different series are never added up.
 */
export function rivalsInsteadOfUs(d: PackData): { rivals: RivalLine[]; of: number } {
  const names = new Map([...d.competitors].map(([id, c]) => [id, c.name]));
  const shown = charlotteSeries(d.series).filter(isShown);
  const tally = new Map<string, { topOn: number; score: number; domains: Map<string, number> }>();
  let of = 0;
  for (const s of shown) {
    const without = d.loaded.draws.filter((m) => m.engine === s.engine && m.runner === s.runner && !m.branded && !brandMentioned(m));
    const ranks = institutionRanks(without, { brandId: d.brand.id, brandName: d.brand.name, competitorNames: names });
    if (!ranks.length) continue;
    of++;
    ranks.slice(0, 3).forEach((r, i) => {
      const cur = tally.get(r.entityId) ?? { topOn: 0, score: 0, domains: new Map<string, number>() };
      cur.topOn++;
      cur.score += 1 / (i + 1);
      const own = d.competitors.get(r.entityId)?.domains ?? [];
      for (const c of without.flatMap((m) => m.citations))
        if (own.some((o) => c.domain === o || c.domain.endsWith(`.${o}`))) cur.domains.set(c.domain, (cur.domains.get(c.domain) ?? 0) + 1);
      tally.set(r.entityId, cur);
    });
  }
  const rivals = [...tally.entries()]
    .sort((a, b) => b[1].topOn - a[1].topOn || b[1].score - a[1].score || names.get(a[0])!.localeCompare(names.get(b[0])!))
    .slice(0, 3)
    .map(([id, t]) => ({
      name: names.get(id)!,
      domains: [...t.domains.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 1).map(([x]) => x),
      topOn: t.topOn,
      of,
    }));
  return { rivals, of };
}

function changeLines(d: PackData): string[] {
  if (!d.previous) return ["No earlier scan of the same prompts to compare with."];
  const noise: string[] = [];
  const moved: string[] = [];
  const none: string[] = [];
  for (const s of d.series) {
    const name = seriesName(s, d.series);
    if (!isShown(s)) continue;
    const rows = d.previous.comparisons.filter((c) => c.series.engine === s.engine && c.series.runner === s.runner && !c.series.branded && c.series.personaId === null);
    if (!rows.length) none.push(name);
    for (const c of rows) {
      if (c.label === "within noise") noise.push(name);
      else moved.push(`- ${name}: ${c.direction === "improvement" ? "up" : "down"}, more than chance explains (won ${c.wonBefore}, now ${c.wonAfter}, of ${c.pairs} prompts in both scans)`);
    }
  }
  return [
    ...moved,
    ...(noise.length ? [`- Within noise: ${[...new Set(noise)].join(", ")}`] : []),
    ...(none.length ? [`- No comparison possible: ${none.join(", ")}`] : []),
    ...(!moved.length && !noise.length && !none.length ? [NO_DATA] : []),
  ];
}

function caveats(d: PackData): string[] {
  const medium = d.series.filter((s) => s.runner === "api_search" || s.runner === "api_parametric");
  const us = usLevelSeries(d.series);
  return [
    ...(medium.length ? [`- ${medium.map((s) => seriesName(s, d.series)).join(", ")}: medium fidelity. Collected through an API, not the app people use.`] : []),
    ...(us.length ? [`- ${us.map((s) => seriesName(s, d.series)).join(", ")}: US-level, not Charlotte.`] : []),
    `- Accuracy: ${ACCURACY_PROVISIONAL_LABEL}`,
    `- Scan date: ${d.scan.date}.`,
  ];
}

const seriesLine = (d: PackData, s: PackSeries) => `- ${seriesName(s, d.series)}: ${headlineText(s)}. ${fidelityLabel(s.runner)}; ${regionText(s)}.`;

const WON = "A prompt is won when most of its answers name us (at least 2 of 3).";
const title = (d: PackData, what: string) => [`# ${d.campaign.name}: ${what} ${d.scan.date}`, ...(d.org.isDemo ? ["", "DEMO: made-up university, not real results."] : []), ""];
const partial = (d: PackData) => (d.scan.status === "partial" ? ["Some answers in this scan failed, so it is partial.", ""] : []);

/** The page a busy content lead reads. Shortens its own examples until it is under the word limit. */
export function campaignBrief(d: PackData, changes: string[] = []): string {
  const { rivals } = rivalsInsteadOfUs(d);
  const gaps = [...d.gaps].sort((a, b) => b.targetPromptIds.length - a.targetPromptIds.length).slice(0, 3);
  const build = (words: number, maxChanges: number) =>
    redactThirdParty(
      [
        ...title(d, "AI visibility brief,"),
        ...partial(d),
        WON,
        "",
        "## How often AI answers name us",
        ...(d.series.length ? d.series.map((s) => seriesLine(d, s)) : [NO_DATA]),
        "",
        `## Change since the last scan${d.previous ? ` (${d.previous.date})` : ""}`,
        ...changeLines(d),
        "",
        "## Named instead of us",
        ...(rivals.length ? rivals.map((r) => `- ${r.name} (${r.domains[0] ?? "own site not cited"}): top three on ${r.topOn} of ${r.of} engines`) : [NO_DATA]),
        "",
        `## Content gaps (${CORRELATION_LABEL})`,
        ...(gaps.length
          ? gaps.map((g, i) => {
              const url = g.evidenceItems.find((e) => e.url)?.url;
              return `${i + 1}. ${cut(g.displayTitle, words)} Example prompt: "${cut(g.lostQuestionTexts[0] ?? NO_DATA, words)}" Evidence: ${url ?? NO_DATA}`;
            })
          : [NO_DATA]),
        "",
        ...(changes.length
          ? ["## Changes we made", ...changes.slice(0, maxChanges), ...(changes.length > maxChanges ? [`- ${changes.length - maxChanges} more in changes.csv`] : []), ""]
          : []),
        "## Read with care",
        ...caveats(d),
        "",
      ].join("\n"),
    );
  for (const [words, max] of [[18, 3], [12, 3], [8, 2], [5, 1]] as const) {
    const text = build(words, max);
    if (wordCount(text) < BRIEF_WORD_LIMIT) return text;
  }
  return build(3, 0);
}

/** Brief for one request. Under ten prompts there is no headline rate, only what each engine said per prompt. */
export function requestBrief(d: PackData): string {
  const small = d.prompts.length < MIN_PROMPTS_FOR_HEADLINE;
  const lines = [...title(d, "requested prompts,"), ...partial(d)];
  if (small) {
    lines.push("Per-prompt results only. Fewer than 10 prompts is too few for an overall rate.", "");
    for (const p of d.prompts) {
      const cells = d.series.map((s) => {
        const list = d.loaded.draws.filter((m) => m.promptId === p.id && m.engine === s.engine && m.runner === s.runner);
        return `${seriesName(s, d.series)} ${list.length ? `${list.filter(brandMentioned).length} of ${list.length}` : NO_DATA}`;
      });
      lines.push(`- "${p.text}"${p.branded ? " (names us or our city, so it is not a fair test)" : ""}`, `  Answers naming us: ${cells.join(", ") || NO_DATA}`);
    }
  } else {
    lines.push(WON, "", "## How often AI answers name us", ...d.series.map((s) => seriesLine(d, s)));
  }
  lines.push("", "## Read with care", ...caveats(d), "- These prompts are separate from the tracked set and are never mixed into its numbers.", "");
  return redactThirdParty(lines.join("\n"));
}
