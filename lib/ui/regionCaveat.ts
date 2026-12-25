import { isCountryOnlySeries } from "@/lib/capture/countryOnly";
import { enginePlain, runnerPlain } from "@/lib/ui/labels";

export const US_LEVEL_LABEL = "US-level, not Charlotte";

export function regionCaveat(engine: string, runner: string): string | null {
  return isCountryOnlySeries({ engine, runner }) ? US_LEVEL_LABEL : null;
}

/** "Perplexity · collected from the real app (US-level, not Charlotte)". */
export function seriesPlain(engine: string, runner: string): string {
  const caveat = regionCaveat(engine, runner);
  return `${enginePlain(engine)} · ${runnerPlain(runner)}${caveat ? ` (${caveat})` : ""}`;
}

type Keyed = { key: { engine: string; runner: string } } | { engine: string; runner: string };
const idOf = (c: Keyed) => ("key" in c ? c.key : c);

/** Series that may stand behind a Charlotte headline. */
export function charlotteSeries<T extends Keyed>(cells: readonly T[]): T[] {
  return cells.filter((c) => regionCaveat(idOf(c).engine, idOf(c).runner) === null);
}

export function usLevelSeries<T extends Keyed>(cells: readonly T[]): T[] {
  return cells.filter((c) => regionCaveat(idOf(c).engine, idOf(c).runner) !== null);
}
