import fs from "fs";
import path from "path";
import { ACTIVE_ORG_COOKIE, SESSION_COOKIE } from "@/lib/auth";
import { DEMO_DATA_BANNER } from "@/lib/contracts/exports";
import { FORBIDDEN_SEED_MARKERS } from "@/lib/contracts/demoSeed";
import type { PackFile } from "./transport";

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const LOCAL_URL = /(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]):\d{2,5}[^\s",)]*|https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])[^\s",)]*/gi;

/** Answers and web pages can contain a stranger's email. It is of no use to a content lead, so it never leaves. */
export function redactThirdParty(text: string): string {
  return text.replace(EMAIL, "[email removed]").replace(LOCAL_URL, "[local address removed]");
}

const KEY_PATTERNS: RegExp[] = [
  /\b(?:sk|pk|rk)-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/,
  /\bfw_[A-Za-z0-9]{16,}/,
  /\bpplx-[A-Za-z0-9]{16,}/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bpostgres(?:ql)?:\/\/\S+/,
];
const ENV_NAME = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|KEY|TOKEN|SECRET|PASSWORD|LOGIN|BASE_URL|MODEL|ENABLED|DIR)\b/;
const SECRET_ENV = /(KEY|TOKEN|SECRET|PASSWORD|LOGIN)$/;
const LEDGER = /\b(?:cost_ledger|cost_usd|cost_units|params_hash|usage_estimated|credit_unit_usd|credits_remaining|spent_usd)\b/;

let exampleNames: string[] | null = null;
/** Every variable named in .env.example, so a new setting is covered the day it is added. */
function knownEnvNames(): string[] {
  if (exampleNames) return exampleNames;
  try {
    const text = fs.readFileSync(path.join(process.cwd(), ".env.example"), "utf8");
    exampleNames = [...text.matchAll(/^([A-Z][A-Z0-9_]*_[A-Z0-9_]+)=/gm)].map((m) => m[1]);
  } catch {
    exampleNames = [];
  }
  return exampleNames;
}

/**
 * What must not leave the laptop, found in a pack. Each entry names the file and the kind of leak, never the value.
 * An empty list means the pack may be written.
 */
export function leakProblems(
  files: readonly PackFile[],
  opts: { allowEmails?: readonly string[]; allowDemo?: boolean; env?: Record<string, string | undefined> } = {},
): string[] {
  const allowed = new Set((opts.allowEmails ?? []).map((e) => e.toLowerCase()));
  const secrets = Object.entries(opts.env ?? process.env)
    .filter(([name, value]) => SECRET_ENV.test(name) && value !== undefined && value.trim().length >= 8)
    .map(([, value]) => value!.trim());
  const out: string[] = [];
  for (const { name, content } of files) {
    const add = (kind: string) => out.push(`${name}: ${kind}`);
    if (KEY_PATTERNS.some((re) => re.test(content)) || secrets.some((s) => content.includes(s))) add("API key or credential");
    if (ENV_NAME.test(content) || knownEnvNames().some((n) => new RegExp(`\\b${n}\\b`).test(content))) add("environment variable name");
    if (content.includes(SESSION_COOKIE) || content.includes(ACTIVE_ORG_COOKIE)) add("session token");
    if (LEDGER.test(content)) add("cost ledger row");
    if ((content.match(EMAIL) ?? []).some((e) => !allowed.has(e.toLowerCase()))) add("email address");
    if (content.search(LOCAL_URL) >= 0) add("localhost URL");
    if (!opts.allowDemo && (FORBIDDEN_SEED_MARKERS.some((m) => content.includes(m)) || /\b(?:demo_seed|test_fixture)\b/.test(content) || content.includes(DEMO_DATA_BANNER)))
      add("demo seed marker");
  }
  return out;
}
