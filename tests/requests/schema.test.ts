import { describe, expect, it } from "vitest";
import { parseRequest } from "@/lib/requests/schema";
import { validRequest } from "./helpers";

const parse = (over: Record<string, unknown>) => parseRequest(JSON.stringify({ ...validRequest(), ...over }));
const reason = (over: Record<string, unknown>) => {
  const r = parse(over);
  if (r.ok) throw new Error("expected a rejection");
  return r;
};

describe("G1 request schema", () => {
  it("accepts the agreed example and normalizes it", () => {
    const r = parse({ requested_by: "Lead.One@Example.edu", request_id: "3F2A0B1C-0000-4000-8000-00000000ABCD" });
    expect(r.ok && r.value).toMatchObject({ requested_by: "lead.one@example.edu", request_id: "3f2a0b1c-0000-4000-8000-00000000abcd", region: "charlotte_metro", draws: 3 });
    const { note: _note, ...bare } = validRequest();
    expect(parseRequest(JSON.stringify(bare)).ok).toBe(true);
  });

  it("strips control and invisible characters before it checks the length", () => {
    const r = parse({ prompts: ["Which NC\u0000 schools\u202e teach\n\tenergy?"] });
    expect(r.ok && r.value.prompts).toEqual(["Which NC schools teach energy?"]);
    expect(reason({ prompts: ["\u200b".repeat(50)] }).reason).toContain("prompts[0]");
  });

  it.each([
    ["an unknown field", { approve: true }, "unknown field"],
    ["another version", { schema_version: 2 }, "schema_version"],
    ["another type", { type: "approve" }, "type"],
    ["an id that is a path", { request_id: "../../outbox/latest" }, "request_id"],
    ["no prompts", { prompts: [] }, "prompts"],
    ["31 prompts", { prompts: Array.from({ length: 31 }, (_, i) => `A long enough prompt ${i}`) }, "prompts"],
    ["a 9 character prompt", { prompts: ["123456789"] }, "prompts[0]"],
    ["a 301 character prompt", { prompts: ["x".repeat(301)] }, "prompts[0]"],
    ["the same prompt twice", { prompts: ["Which school is best?", "which school is BEST?"] }, "prompts"],
    ["4 draws", { draws: 4 }, "draws"],
    ["0 draws", { draws: 0 }, "draws"],
    ["an unknown engine", { engines: ["bing"] }, "engines[0]"],
    ["no engines", { engines: [] }, "engines"],
    ["an unknown region", { region: "paris" }, "region"],
    ["a date without a time", { received_at: "2026-12-25" }, "received_at"],
    ["a 501 character note", { note: "x".repeat(501) }, "note"],
    ["a bad email", { requested_by: "someone" }, "requested_by"],
  ])("rejects %s and says which field", (_name, over, field) => {
    expect(reason(over)).toMatchObject({ code: "invalid_request" });
    expect(reason(over).reason).toContain(field);
  });

  it("never repeats what was sent", () => {
    const r = reason({ "secret-field-name": 1, engines: ["secret-engine"], request_id: "secret-id" });
    expect(r.reason).not.toContain("secret");
  });

  it.each(["", "not json", "[]", "null", '"x"'])("rejects %j", (text) => {
    expect(parseRequest(text)).toMatchObject({ ok: false });
  });
});
