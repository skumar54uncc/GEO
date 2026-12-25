import { ciRange, fidelityLabel } from "@/lib/exports/leadershipLabels";
import { displayableFromPromptsWon } from "@/lib/metrics/displayable";
import { enginePlain } from "@/lib/ui/labels";
import { regionCaveat } from "@/lib/ui/regionCaveat";
import type { PackSeries } from "./data";

export const NO_DATA = "No data";

/** Same rule as the viewer screens (lib/metrics/displayable.ts). A suppressed number is replaced, never hinted at. */
export function headlineText(s: Pick<PackSeries, "won">): string {
  if (!s.won || s.won.prompts === 0) return NO_DATA;
  const show = displayableFromPromptsWon(s.won);
  if (show.kind === "too_few_prompts") return "Too few prompts";
  if (show.kind === "too_few_answers") return "Too few answers";
  const range = ciRange(s.won.ciLow, s.won.ciHigh);
  return `Won ${s.won.won} of ${s.won.prompts} prompts (likely range ${range ?? NO_DATA})`;
}

export const isShown = (s: Pick<PackSeries, "won">): boolean => s.won !== null && s.won.prompts > 0 && displayableFromPromptsWon(s.won).kind === "show";

/** Where the answers were asked from, and whether the engine honored it. */
export function regionText(s: Pick<PackSeries, "engine" | "runner" | "regions" | "regionHonored">): string {
  const caveat = regionCaveat(s.engine, s.runner);
  if (caveat) return caveat;
  const where = s.regions.join(", ") || NO_DATA;
  if (s.regionHonored === "yes") return where;
  if (s.regionHonored === "no") return `asked for ${where}, but the engine did not use the location`;
  if (s.regionHonored === "mixed") return `asked for ${where}, used in some answers only`;
  return `asked for ${where}, use not confirmed`;
}

export function seriesName(s: { engine: string; runner: string }, all: ReadonlyArray<{ engine: string; runner: string }>): string {
  const twin = all.some((o) => o.engine === s.engine && o.runner !== s.runner);
  return twin ? `${enginePlain(s.engine)} (${fidelityLabel(s.runner)})` : enginePlain(s.engine);
}

export { fidelityLabel };
