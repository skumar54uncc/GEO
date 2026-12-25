import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import type { Heartbeat } from "./transport";

let version: { app: string; tag: string } | null = null;

/** App version from package.json and the last release tag this checkout is built on ("unknown" without git). */
export function scoutVersion(): { app: string; tag: string } {
  if (version) return version;
  let app = "unknown";
  let tag = "unknown";
  try {
    app = String((JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { version?: string }).version ?? "unknown");
  } catch {
    // stays "unknown"
  }
  try {
    tag = execFileSync("git", ["describe", "--tags", "--abbrev=0", "--match", "v*"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || "unknown";
  } catch {
    // stays "unknown"
  }
  version = { app, tag };
  return version;
}

export function heartbeatNow(opts: { pendingRequests: number; workerUp?: boolean; now?: Date }): Heartbeat {
  const v = scoutVersion();
  return {
    last_seen: (opts.now ?? new Date()).toISOString(),
    worker_up: opts.workerUp ?? true,
    app_version: v.app,
    freeze_tag: v.tag,
    pending_requests: opts.pendingRequests,
  };
}
