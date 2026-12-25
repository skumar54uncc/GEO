import fs from "fs";
import path from "path";

/**
 * The exchange is one folder on this laptop that Google Drive for Desktop syncs. Off unless
 * SCOUT_EXCHANGE_ENABLED=true. A bad folder switches the exchange off with one log line; it never throws.
 */
export type ExchangeConfig = { enabled: true; dir: string; reason: null } | { enabled: false; dir: null; reason: string };

export const ALLOWLIST_PATH = path.join("config", "exchange.allowlist");

let warned: string | null = null;
export function __resetExchangeWarning(): void {
  warned = null;
}

/** Why the folder cannot be used, or null. Never includes the path: a Drive mount name can hold an email address. */
function folderProblem(dir: string | undefined): string | null {
  if (!dir) return "SCOUT_EXCHANGE_DIR is not set";
  if (!path.isAbsolute(dir)) return "SCOUT_EXCHANGE_DIR must be an absolute path";
  try {
    if (!fs.statSync(dir).isDirectory()) return "SCOUT_EXCHANGE_DIR is not a folder";
  } catch {
    return "SCOUT_EXCHANGE_DIR does not exist (is Google Drive for Desktop running?)";
  }
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return "SCOUT_EXCHANGE_DIR is not writable";
  }
  return null;
}

export function exchangeConfig(
  env: Record<string, string | undefined> = process.env,
  log: (message: string) => void = console.error,
): ExchangeConfig {
  if (env.SCOUT_EXCHANGE_ENABLED?.trim().toLowerCase() !== "true") return { enabled: false, dir: null, reason: "off" };
  const dir = env.SCOUT_EXCHANGE_DIR?.trim();
  const problem = folderProblem(dir);
  if (problem) {
    if (warned !== problem) log(`[exchange] disabled: ${problem}`);
    warned = problem;
    return { enabled: false, dir: null, reason: problem };
  }
  warned = null;
  return { enabled: true, dir: dir!, reason: null };
}

const EMAIL_LINE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Lower-cased emails that may send requests. No file means nobody. */
export function loadAllowlist(file: string = ALLOWLIST_PATH): Set<string> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return new Set();
  }
  return new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*/, "").trim().toLowerCase())
      .filter((line) => EMAIL_LINE.test(line)),
  );
}
