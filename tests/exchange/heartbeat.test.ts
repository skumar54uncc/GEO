import fs from "fs";
import os from "os";
import path from "path";
import { expect, it } from "vitest";
import { heartbeatNow } from "@/lib/exchange/heartbeat";
import { LocalFolderTransport } from "@/lib/exchange/localFolder";

it("E5 heartbeat.json has exactly the five agreed fields", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-ex-"));
  const t = new LocalFolderTransport(dir);
  const at = new Date("2026-12-25T06:00:00Z");
  await t.heartbeat(heartbeatNow({ pendingRequests: 2, now: at }));
  const beat = JSON.parse(fs.readFileSync(path.join(dir, "heartbeat.json"), "utf8"));
  expect(Object.keys(beat)).toEqual(["last_seen", "worker_up", "app_version", "freeze_tag", "pending_requests"]);
  expect(beat).toMatchObject({ last_seen: at.toISOString(), worker_up: true, pending_requests: 2 });
  expect(beat.app_version).toBe(JSON.parse(fs.readFileSync("package.json", "utf8")).version);
  expect(beat.freeze_tag).toMatch(/^(v\d|unknown$)/);
  await t.heartbeat(heartbeatNow({ pendingRequests: 0, workerUp: false }));
  expect(JSON.parse(fs.readFileSync(path.join(dir, "heartbeat.json"), "utf8")).worker_up).toBe(false);
  fs.rmSync(dir, { recursive: true });
});
