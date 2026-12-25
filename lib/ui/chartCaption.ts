import { answersChecked, fidelityPlain, formatScanDate, runnerPlain, shortHash } from "@/lib/ui/labels";
import { regionCaveat } from "@/lib/ui/regionCaveat";

export type CaptionContext = {
  engine?: string;
  runner?: string;
  fidelity?: string;
  n?: number;
  scanDate?: string | null;
  promptSetHash?: string | null;
  legacyMethod?: boolean;
};

/** The words under every chart: n, runner, region caveat, fidelity, scan date, short prompt-set hash. */
export function chartCaptionText(context: CaptionContext): string {
  return [
    typeof context.n === "number" ? answersChecked(context.n) : null,
    context.runner ? runnerPlain(context.runner) : null,
    context.engine && context.runner ? regionCaveat(context.engine, context.runner) : null,
    context.fidelity ? fidelityPlain(context.fidelity) : null,
    context.scanDate ? formatScanDate(context.scanDate) : null,
    context.promptSetHash ? `set ${shortHash(context.promptSetHash)}` : null,
    context.legacyMethod ? "legacy method" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
