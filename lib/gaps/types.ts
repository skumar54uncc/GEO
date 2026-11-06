/**
 * Shared Phase 7 gap-analysis interfaces.
 * Term-lift math and lost-cohort selection are owned elsewhere; recommendation
 * cards and the writer consume these shapes once those modules land.
 */
import type { Engine, Runner } from "@/lib/capture/types";
import type { GapLeverType } from "@/lib/contracts/gaps";

export type LostPromptCell = {
  scanId: string;
  engine: Engine;
  runner: Runner;
  regionId: string | null;
  personaId: string | null;
  branded: boolean;
  /** Prompts not won in this cell (never pooled across indexes or runners). */
  promptIds: string[];
};

export type TermLiftCounts = {
  matches: number;
  n: number;
};

export type TermLiftResult = {
  term: string;
  /** Log-odds lift with an informative Dirichlet prior. Implementation TBD. */
  logOddsLift: number;
  won: TermLiftCounts;
  lost: TermLiftCounts;
};

export type ClosestOwnedPage = {
  crawlPageId: string | null;
  similarity: number | null;
  /** True when similarity is below the configured threshold (or no page exists). */
  noMatchingPage: boolean;
};

/**
 * Inputs the recommendation card / writer need from gap analysis.
 * Populated by the gaps pipeline; stubbed here so both agents share one contract.
 */
export type GapEvidenceBundle = {
  campaignId: string;
  scanId: string;
  leverType: GapLeverType;
  lost: LostPromptCell;
  termLifts: TermLiftResult[];
  citedPageIds: string[];
  closestOwnedPage: ClosestOwnedPage;
  /** Opaque evidence row ids already persisted or ready to attach. */
  evidenceIds: string[];
};

export type LostCohortSelectOpts = {
  engine: Engine;
  runner: Runner;
  regionId?: string | null;
  personaId?: string | null;
  branded?: boolean;
};

/** Implemented by the gaps agent: select prompts not won for one series cell. */
export interface LostCohortSelector {
  select(scanId: string, opts: LostCohortSelectOpts): Promise<LostPromptCell>;
}

export type TermLiftPage = {
  citedPageId: string;
  /** Tokenized headline / H1 / H2 terms already extracted. */
  terms: string[];
};

/** Implemented by the gaps agent: compute log-odds term lifts between cohorts. */
export interface TermLiftComputer {
  compute(won: readonly TermLiftPage[], lost: readonly TermLiftPage[]): TermLiftResult[];
}
