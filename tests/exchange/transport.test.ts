import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalFolderTransport, MAX_ARCHIVES, MAX_REQUEST_BYTES } from "@/lib/exchange/localFolder";
import type { ExchangeTransport, PackFile } from "@/lib/exchange/transport";

let dir: string;
let t: LocalFolderTransport;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-ex-"));
  t = new LocalFolderTransport(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const p = (...x: string[]) => path.join(dir, ...x);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pack = (v: string): PackFile[] => ["a.csv", "b.csv", "manifest.json"].map((name) => ({ name, content: `${name} ${v}` }));
const latest = () => fs.readdirSync(p("outbox/latest")).sort().map((f) => fs.readFileSync(p("outbox/latest", f), "utf8"));
const strays = () => (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => path.basename(f).startsWith("."));

describe("E2 transport interface", () => {
  it("LocalFolderTransport is an ExchangeTransport", () => {
    const i: ExchangeTransport = t;
    for (const m of ["writeAtomic", "listRequests", "moveRequest", "heartbeat"] as const) expect(typeof i[m]).toBe("function");
  });

  it("refuses names that could leave the folder", async () => {
    await expect(t.writeAtomic({ area: "request", requestId: "../../x" }, pack("1"))).rejects.toThrow(/request id/i);
    await expect(t.writeAtomic({ area: "archive", name: "../x" }, pack("1"))).rejects.toThrow(/archive name/i);
    await expect(t.writeAtomic({ area: "latest" }, [{ name: "../x", content: "" }])).rejects.toThrow(/file name/i);
    await expect(t.moveRequest("../heartbeat.json", "processed")).rejects.toThrow(/file name/i);
  });
});

describe("E3 folder layout", () => {
  it("creates every folder and the bot readme on first run", () => {
    for (const d of ["outbox/latest", "outbox/archive", "outbox/requests", "requests/inbox", "requests/processed", "requests/rejected"])
      expect(fs.statSync(p(d)).isDirectory()).toBe(true);
    expect(fs.readFileSync(p("README_FOR_BOT.md"), "utf8")).toContain("outbox/");
  });

  it("is safe to run again and keeps what is there", async () => {
    await t.writeAtomic({ area: "latest" }, pack("1"));
    new LocalFolderTransport(dir);
    expect(latest()).toEqual(["a.csv 1", "b.csv 1", "manifest.json 1"]);
  });
});

describe("E4 atomic writes", () => {
  it("replaces latest as a whole and leaves no temp files", async () => {
    await t.writeAtomic({ area: "latest" }, [...pack("1"), { name: "old.csv", content: "old" }]);
    await t.writeAtomic({ area: "latest" }, pack("2"));
    expect(latest()).toEqual(["a.csv 2", "b.csv 2", "manifest.json 2"]);
    expect(strays()).toEqual([]);
  });

  it("an interrupted write never leaves a half-written latest", async () => {
    await t.writeAtomic({ area: "latest" }, pack("1"));
    const broken = pack("2");
    Object.defineProperty(broken[2], "content", { get() { throw new Error("power cut"); } });
    await expect(t.writeAtomic({ area: "latest" }, broken)).rejects.toThrow("power cut");
    expect(latest()).toEqual(["a.csv 1", "b.csv 1", "manifest.json 1"]);
    expect(strays()).toEqual([]);
  });

  it("restores the previous pack after a crash between the two renames", async () => {
    await t.writeAtomic({ area: "latest" }, pack("1"));
    fs.renameSync(p("outbox/latest"), p("outbox/.latest.previous"));
    fs.mkdirSync(p("outbox/.staging-dead"));
    new LocalFolderTransport(dir, { recover: false });
    expect(strays().sort()).toEqual(["outbox/.latest.previous", "outbox/.staging-dead"]);
    new LocalFolderTransport(dir);
    expect(latest()).toEqual(["a.csv 1", "b.csv 1", "manifest.json 1"]);
    expect(strays()).toEqual([]);
  });

  it("pruning keeps exactly 12 archives, the newest ones, and touches nothing else", async () => {
    expect(MAX_ARCHIVES).toBe(12);
    fs.mkdirSync(p("outbox/archive/my notes"));
    for (let i = 1; i <= 15; i++) await t.writeAtomic({ area: "archive", name: `2026-01-${String(i).padStart(2, "0")}_${uuid(i)}` }, pack("x"));
    const names = fs.readdirSync(p("outbox/archive")).filter((n) => n !== "my notes").sort();
    expect(names).toHaveLength(12);
    expect(names[0]).toMatch(/^2026-01-04_/);
    expect(fs.existsSync(p("outbox/archive/my notes"))).toBe(true);
  });

  it("adds to a request folder without removing its other files", async () => {
    await t.writeAtomic({ area: "request", requestId: uuid(1) }, [{ name: "status.json", content: "1" }]);
    await t.writeAtomic({ area: "request", requestId: uuid(1) }, [{ name: "brief.md", content: "b" }]);
    expect(fs.readdirSync(p("outbox/requests", uuid(1))).sort()).toEqual(["brief.md", "status.json"]);
  });
});

describe("E2 inbox", () => {
  it("reads only regular .json files up to 64 KB", async () => {
    const inbox = (n: string) => p("requests/inbox", n);
    fs.writeFileSync(inbox("ok.json"), "{}");
    fs.writeFileSync(inbox("max.json"), "x".repeat(MAX_REQUEST_BYTES));
    fs.writeFileSync(inbox("big.json"), "x".repeat(MAX_REQUEST_BYTES + 1));
    fs.writeFileSync(inbox(".hidden.json"), "{}");
    fs.writeFileSync(inbox("note.txt"), "{}");
    fs.writeFileSync(p("secret.json"), "secret");
    fs.symlinkSync(p("secret.json"), inbox("link.json"));
    fs.mkdirSync(inbox("dir.json"));
    expect((await t.listRequests()).map((f) => f.name).sort()).toEqual(["max.json", "ok.json"]);
  });

  it("moves a request, keeps an earlier file with the same name, and writes the reason beside a rejected one", async () => {
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(p("requests/inbox/r.json"), String(i));
      await t.moveRequest("r.json", "rejected", { code: "duplicate", reason: "duplicate" });
    }
    const names = fs.readdirSync(p("requests/rejected")).sort();
    expect(names).toEqual(["r-2.json", "r-2.json.reason.json", "r.json", "r.json.reason.json"]);
    expect(JSON.parse(fs.readFileSync(p("requests/rejected/r.json.reason.json"), "utf8"))).toMatchObject({ file: "r.json", reason_code: "duplicate", reason: "duplicate" });
    expect(fs.readdirSync(p("requests/inbox"))).toEqual([]);
  });
});
