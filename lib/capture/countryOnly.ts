/** Optional series whose provider accepts a country and nothing finer. Pure data, safe to import anywhere. */
const COUNTRY_ONLY = new Set(["perplexity|ui_provider"]);

/** True for a series that must stay out of Charlotte headlines and out of any number built from several series. */
export function isCountryOnlySeries(s: { engine: string; runner: string }): boolean {
  return COUNTRY_ONLY.has(`${s.engine}|${s.runner}`);
}
