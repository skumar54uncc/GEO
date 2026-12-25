import crypto from "crypto";
import { campaignBrief, requestBrief } from "./brief";
import { answersCsv, citationsCsv, gapsCsv, promptsCsv, recommendationsCsv } from "./csv";
import type { PackData } from "./data";
import { fidelityLabel, headlineText, NO_DATA, regionText } from "./display";
import { scoutVersion } from "./heartbeat";
import type { PackFile } from "./transport";

export const PACK_SCHEMA_VERSION = 1;

export const sha256 = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");

/** Hashes every other file in the pack, so a reader can tell when a sync is only half done. */
function manifestFile(d: PackData, files: readonly PackFile[], now: Date): PackFile {
  const manifest = {
    schema_version: PACK_SCHEMA_VERSION,
    data_kind: d.org.isDemo ? "demo" : "real",
    org: d.org.name,
    campaign: d.campaign.name,
    scan: { id: d.scan.id, date: d.scan.date, status: d.scan.status },
    prompt_set: d.promptSet ? { label: d.promptSet.label, sha256: d.promptSet.sha256 } : null,
    judge_model: d.judgeModels.join(", ") || NO_DATA,
    content_model: process.env.CONTENT_MODEL?.trim() || NO_DATA,
    freeze_tag: scoutVersion().tag,
    generated_at: now.toISOString(),
    cited_pages_pending: d.citedPagesPending,
    previous_scan_date: d.previous?.date ?? null,
    series: d.series.map((s) => ({
      engine: s.engine,
      runner: s.runner,
      fidelity: fidelityLabel(s.runner),
      region: regionText(s),
      region_honored: s.regionHonored,
      headline: headlineText(s),
    })),
    files: files.map((f) => ({ name: f.name, sha256: sha256(f.content), bytes: Buffer.byteLength(f.content, "utf8") })),
  };
  return { name: "manifest.json", content: `${JSON.stringify(manifest, null, 2)}\n` };
}

export type PackChanges = { lines: string[]; csv: string };

/** The full knowledge pack of one campaign scan. Pure: same data in, same files out. */
export function buildCampaignPack(d: PackData, now: Date, changes: PackChanges | null = null): PackFile[] {
  const files: PackFile[] = [
    { name: "brief.md", content: campaignBrief(d, changes?.lines ?? []) },
    { name: "prompts.csv", content: promptsCsv(d) },
    { name: "citations.csv", content: citationsCsv(d) },
    { name: "gaps.csv", content: gapsCsv(d) },
    { name: "recommendations.csv", content: recommendationsCsv(d) },
    { name: "answers.csv", content: answersCsv(d) },
    ...(changes ? [{ name: "changes.csv", content: changes.csv }] : []),
  ];
  return [...files, manifestFile(d, files, now)];
}

/** The small pack answering one request. */
export function buildRequestPack(d: PackData): PackFile[] {
  return [
    { name: "brief.md", content: requestBrief(d) },
    { name: "prompts.csv", content: promptsCsv(d) },
    { name: "answers.csv", content: answersCsv(d) },
    { name: "citations.csv", content: citationsCsv(d) },
  ];
}
