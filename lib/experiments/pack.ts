import type { Db } from "@/lib/db/pg/client";
import { CSV_COLUMNS, toCsv } from "@/lib/exchange/csv";
import type { PackData } from "@/lib/exchange/data";
import { seriesName } from "@/lib/exchange/display";
import type { PackChanges } from "@/lib/exchange/pack";
import { changeResults, NOT_ENOUGH_SCANS, type ChangeResult } from "./compare";

const page = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
const words = (text: string, n: number) => {
  const all = text.split(/\s+/).filter(Boolean);
  return all.length > n ? `${all.slice(0, n).join(" ")}…` : all.join(" ");
};

/** Newest change first, one line each. Prompts that name us are in the file only, as in the headlines. */
function briefLine(r: ChangeResult): string {
  const rows = r.rows.filter((x) => !x.branded);
  const what = `- ${r.changedOn}, ${page(r.url)}: ${words(r.description, 12)}`;
  const start = /[.!?…]$/.test(what) ? what : `${what}.`;
  if (!rows.length) return `${start} ${r.rows.length ? "Only prompts that name us; see changes.csv." : `${NOT_ENOUGH_SCANS}.`}`;
  const said = (x: (typeof rows)[number]) => `${seriesName(x, rows)} won ${x.wonBefore} of ${x.pairs} target prompts before, ${x.wonAfter} of ${x.pairs} after (${x.result})`;
  const moved = rows.filter((x) => x.result === "changed");
  const noise = rows.filter((x) => x.result !== "changed").map((x) => seriesName(x, rows));
  return [start, ...moved.map((x) => `${said(x)}.`), ...(noise.length ? [`Within noise: ${[...new Set(noise)].join(", ")}.`] : [])].join(" ");
}

export async function packChanges(db: Db, d: PackData): Promise<PackChanges> {
  const results = await changeResults(db, { orgId: d.org.id, campaignId: d.campaign.id, asOf: d.scan.createdAt });
  const rows = results.flatMap((r) => {
    const base = [r.id, r.changedOn, r.url, r.description, r.targetPrompts];
    const dates = [r.beforeScan?.date ?? "", r.afterScan?.date ?? ""];
    if (!r.rows.length) return [[...base, "", "", "", "", ...dates, "", "", "", "", "", "", NOT_ENOUGH_SCANS]];
    return r.rows.map((x) => [...base, x.engine, x.runner, x.region, x.branded ? "y" : "n", ...dates, x.pairs, x.wonBefore, x.wonAfter, x.gained, x.lost, x.pValue.toFixed(4), x.result]);
  });
  return { lines: results.map(briefLine), csv: toCsv(CSV_COLUMNS["changes.csv"], rows) };
}
