import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { REGION_CATALOG } from "@/lib/capture/regions";
import { ENGINES } from "@/lib/capture/types";
import { CSV_COLUMNS } from "@/lib/exchange/csv";
import { heartbeatNow } from "@/lib/exchange/heartbeat";
import { MAX_ARCHIVES, MAX_REQUEST_BYTES } from "@/lib/exchange/localFolder";
import { REQUEST_STATUSES } from "@/lib/requests/lifecycle";
import { DEFAULT_LIMITS } from "@/lib/requests/limits";
import { parseRequest, requestSchema } from "@/lib/requests/schema";

const doc = fs.readFileSync("docs/SCOUT_EXCHANGE_CONTRACT.md", "utf8");
const examples = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);

describe("the contract matches the code", () => {
  it("the valid example is accepted and the rejected one gives exactly the documented reason", () => {
    expect(examples).toHaveLength(3);
    expect(parseRequest(examples[0]).ok).toBe(true);
    const { reason_code, reason } = JSON.parse(examples[2]);
    expect(parseRequest(examples[1])).toEqual({ ok: false, code: reason_code, reason });
  });

  it("documents every request field, engine and region", () => {
    for (const name of [...Object.keys(requestSchema.shape), ...ENGINES, ...REGION_CATALOG.map((r) => r.key)]) expect(doc, name).toContain(`\`${name}\``);
  });

  it.each(Object.entries(CSV_COLUMNS))("documents %s with its columns in order", (file, columns) => {
    const part = doc.split(`\`${file}\`:`)[1];
    const rows = part.split("|---|---|\n")[1].split("\n\n")[0].split("\n");
    expect(rows.flatMap((r) => [...r.split("|")[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]))).toEqual([...columns]);
  });

  it("documents every status, heartbeat field and limit", () => {
    for (const s of [...REQUEST_STATUSES, ...Object.keys(heartbeatNow({ pendingRequests: 0 }))]) expect(doc, s).toContain(`\`${s}\``);
    expect(doc).toContain(`the ${MAX_ARCHIVES} newest packs`);
    expect(doc).toContain(`| Request file size | ${MAX_REQUEST_BYTES / 1024} KB |`);
    expect(Object.values(DEFAULT_LIMITS)).toEqual([3, 90, 5]);
  });

  it("documents every reason code in lib/requests, and no others", () => {
    const code = fs.readdirSync("lib/requests").map((f) => fs.readFileSync(path.join("lib/requests", f), "utf8")).join("\n");
    const used = new Set([...code.matchAll(/\bcode: "([a-z_]+)"/g)].map((m) => m[1]));
    const table = doc.split("**Reason codes**")[1].split("\n\n")[1];
    const listed = new Set(table.split("\n").slice(2).flatMap((r) => [...r.split("|")[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1])));
    expect([...listed].sort()).toEqual([...used].sort());
  });
});

describe("I2 launchd templates", () => {
  it.each([["worker", "worker"], ["app", "dev"]])("%s runs npm run %s and names nobody's folders", (name, script) => {
    const xml = fs.readFileSync(`scripts/launchd/edu.scout.${name}.plist.template`, "utf8");
    expect(xml).toContain(`<string>${script}</string>`);
    for (const hole of ["__REPO__", "__NODE_BIN__", "__LOGS__"]) expect(xml).toContain(hole);
    expect(xml).not.toMatch(/\/Users\/|API_KEY/);
  });
});
