import { z } from "zod";
import { REGION_CATALOG, type RegionCatalogKey } from "@/lib/capture/regions";
import { ENGINES } from "@/lib/capture/types";

export const REQUEST_SCHEMA_VERSION = 1;
export const REQUEST_LIMITS = { prompts: 30, promptMin: 10, promptMax: 300, draws: 3, note: 500 } as const;

/** Region names a request may use. "charlotte" is the short name for charlotte_metro. */
export const REQUEST_REGIONS = ["charlotte", ...REGION_CATALOG.map((r) => r.key)] as [string, ...string[]];

/** Control and invisible formatting characters go; whitespace becomes single spaces. */
export const cleanText = (s: string): string =>
  s
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/ +/g, " ")
    .trim();

const text = (min: number, max: number) => z.string().max(max * 4).transform(cleanText).pipe(z.string().min(min).max(max));
const unique = (list: readonly string[]) => new Set(list.map((x) => x.toLowerCase())).size === list.length;

export const requestSchema = z
  .object({
    schema_version: z.literal(REQUEST_SCHEMA_VERSION),
    request_id: z.uuid().transform((s) => s.toLowerCase()),
    requested_by: z.email().max(254).transform((s) => s.toLowerCase()),
    received_at: z.iso.datetime({ offset: true }),
    type: z.literal("run_prompts"),
    campaign: text(1, 200),
    prompts: z.array(text(REQUEST_LIMITS.promptMin, REQUEST_LIMITS.promptMax)).min(1).max(REQUEST_LIMITS.prompts).refine(unique, { message: "repeats a prompt" }),
    engines: z.array(z.enum(ENGINES)).min(1).max(ENGINES.length).refine(unique, { message: "repeats an engine" }),
    draws: z.number().int().min(1).max(REQUEST_LIMITS.draws),
    region: z.enum(REQUEST_REGIONS).transform((r) => (r === "charlotte" ? "charlotte_metro" : r) as RegionCatalogKey),
    note: text(0, REQUEST_LIMITS.note).optional(),
  })
  .strict();

export type PromptRequest = z.infer<typeof requestSchema>;
export type ParsedRequest = { ok: true; value: PromptRequest } | { ok: false; code: string; reason: string };

const fieldName = (path: readonly PropertyKey[]) => path.map((p) => (typeof p === "number" ? `[${p}]` : String(p))).join("") || "file";

/** Names the field and the rule. What was sent is never repeated: it may be anything. */
function describe(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys") return "file: has an unknown field";
  const field = fieldName(issue.path);
  if (issue.code === "too_small") return `${field}: must be at least ${String(issue.minimum)}`;
  if (issue.code === "too_big") return `${field}: must be at most ${String(issue.maximum)}`;
  if (issue.code === "invalid_value") return `${field}: must be one of ${issue.values.map(String).join(", ")}`;
  if (issue.code === "custom") return `${field}: ${issue.message}`;
  return `${field}: missing or not in the expected format`;
}

export function parseRequest(raw: string): ParsedRequest {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, code: "invalid_json", reason: "The file is not valid JSON" };
  }
  const parsed = requestSchema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, code: "invalid_request", reason: [...new Set(parsed.error.issues.map(describe))].slice(0, 5).join("; ") };
}
