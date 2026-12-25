import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetExchangeWarning, exchangeConfig, loadAllowlist } from "@/lib/exchange/config";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-ex-"));
  __resetExchangeWarning();
});
afterEach(() => {
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("E1 exchange config", () => {
  it("is off by default and says nothing", () => {
    const log = vi.fn();
    expect(exchangeConfig({}, log)).toEqual({ enabled: false, dir: null, reason: "off" });
    expect(exchangeConfig({ SCOUT_EXCHANGE_DIR: dir }, log).enabled).toBe(false);
    expect(exchangeConfig({ SCOUT_EXCHANGE_DIR: dir, SCOUT_EXCHANGE_ENABLED: "1" }, log).enabled).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it("is on when the flag is true and the folder is writable", () => {
    expect(exchangeConfig({ SCOUT_EXCHANGE_DIR: dir, SCOUT_EXCHANGE_ENABLED: "true" })).toEqual({ enabled: true, dir, reason: null });
  });

  it.each([
    ["not set", () => undefined],
    ["a relative path", () => "Scout-Exchange"],
    ["missing", () => path.join(dir, "nope")],
    ["a file", () => { const f = path.join(dir, "f"); fs.writeFileSync(f, "x"); return f; }],
    ["read-only", () => { fs.chmodSync(dir, 0o500); return dir; }],
  ])("disables itself with one clear error when the folder is %s", (_label, make) => {
    const log = vi.fn();
    const env = { SCOUT_EXCHANGE_DIR: make(), SCOUT_EXCHANGE_ENABLED: "true" };
    for (let i = 0; i < 3; i++) expect(exchangeConfig(env, log).enabled).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("[exchange] disabled");
    // The path can hold a person's name or email (Drive for Desktop puts it in the mount name).
    expect(log.mock.calls[0][0]).not.toContain(dir);
  });
});

describe("E1 allowlist", () => {
  it("reads one email per line, ignores comments and case", () => {
    const f = path.join(dir, "allow");
    fs.writeFileSync(f, "# team\nA.Person@Example.edu\n\n  b@example.edu  # lead\nnot-an-email\n");
    expect([...loadAllowlist(f)]).toEqual(["a.person@example.edu", "b@example.edu"]);
  });

  it("allows nobody when the file is missing", () => {
    expect(loadAllowlist(path.join(dir, "none")).size).toBe(0);
  });

  it("the real allowlist is ignored by git and only the example is committed", () => {
    expect(execFileSync("git", ["check-ignore", "config/exchange.allowlist"]).toString().trim()).toBe("config/exchange.allowlist");
    const example = fs.readFileSync("config/exchange.allowlist.example", "utf8");
    expect(example).not.toMatch(/@(charlotte|uncc)\.edu/);
    const env = fs.readFileSync(".env.example", "utf8");
    expect(env).toMatch(/^SCOUT_EXCHANGE_ENABLED=false$/m);
    expect(env).toMatch(/^SCOUT_EXCHANGE_DIR=\/absolute\/path\/to\/Scout-Exchange$/m);
  });
});
