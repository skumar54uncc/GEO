import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { ROUTES, allRoutes } from "@/lib/capture/registry";

const ROOT = path.join(__dirname, "../..");
const NAME = /bright[ _-]?data/i;

/** The only code allowed to name the vendor. Everything else stays provider-neutral. */
const ALLOWED = [
  "lib/capture/adapters/brightdata.ts",
  "lib/capture/registry.ts",
  "lib/capture/pricing.ts",
  "lib/capture/accounts.ts",
  "lib/budget/providers.ts",
  "lib/budget/funding.ts",
  "scripts/brightdata-smoke.ts",
];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) return walk(p);
    return /\.(ts|tsx|js|mjs)$/.test(ent.name) ? [p] : [];
  });
}

describe("Bright Data scope (approved for Perplexity only)", () => {
  it("is named only in the adapter, registry, pricing, accounts and budget files, plus its smoke script", () => {
    const hits = ["app", "components", "lib", "scripts", "worker"]
      .flatMap((d) => walk(path.join(ROOT, d)))
      .filter((f) => NAME.test(fs.readFileSync(f, "utf8")) || NAME.test(path.basename(f)))
      .map((f) => path.relative(ROOT, f));
    expect(hits.filter((f) => !ALLOWED.includes(f))).toEqual([]);
  });

  it("no engine other than perplexity can route to it", () => {
    for (const [engine, r] of Object.entries(ROUTES)) {
      for (const route of [r.primary, r.fallback, r.parametric, ...r.parity]) {
        if (route && NAME.test(route.provider)) expect(engine).toBe("perplexity");
      }
    }
    for (const route of allRoutes()) if (NAME.test(route.provider)) expect(route.engine).toBe("perplexity");
  });

  it("adds no npm dependency", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as Record<string, Record<string, string>>;
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((n) => NAME.test(n))).toEqual([]);
  });
});
