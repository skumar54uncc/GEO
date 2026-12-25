import { describe, expect, it } from "vitest";
import { leakProblems, redactThirdParty } from "@/lib/exchange/leak";

const check = (content: string, opts = {}) => leakProblems([{ name: "answers.csv", content }], { env: {}, ...opts });
const long = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";

describe("F6 leak check", () => {
  it.each([
    ["an OpenAI style key", `sk-${long}`, "API key"],
    ["a Fireworks key", `fw_${long}`, "API key"],
    ["a Google key", `AIza${long}`, "API key"],
    ["a database URL", "postgres://u:p@db.example.org/geo", "API key"],
    ["a key variable name", "FIREWORKS_API_KEY", "environment variable"],
    ["a setting named only in .env.example", "PERPLEXITY_UI_PROVIDER", "environment variable"],
    ["a session cookie", "geo_session=abc", "session token"],
    ["a ledger row", "provider,cost_usd\nx,0.004", "cost ledger"],
    ["an email", "write to jane.doe@example.edu", "email address"],
    ["a localhost URL", "see http://localhost:3000/overview", "localhost URL"],
    ["a loopback URL", "http://127.0.0.1:5432", "localhost URL"],
    ["a demo marker", "demo_seed:v1", "demo seed"],
    ["a fixture marker", "test_fixture:v1", "demo seed"],
    ["the demo banner", "DEMO DATA, not real results", "demo seed"],
  ])("fails on %s without repeating it", (_name, text, kind) => {
    const problems = check(`x,"${text}"`);
    expect(problems.join()).toContain(kind);
    expect(problems.join()).not.toContain(text);
  });

  it("fails on the live value of any secret setting, whatever it looks like", () => {
    expect(check("the word hunter2hunter2 appears", { env: { DATAFORSEO_PASSWORD: "hunter2hunter2" } })).toEqual(["answers.csv: API key or credential"]);
  });

  it("allows only the requester's own email in a status file", () => {
    expect(check('"requested_by":"a@example.edu"', { allowEmails: ["A@example.edu"] })).toEqual([]);
    expect(check('"a@example.edu b@example.edu"', { allowEmails: ["a@example.edu"] })).toEqual(["answers.csv: email address"]);
  });

  it("passes ordinary answers and links", () => {
    expect(check("https://medium.com/@someone/risk-management-and-energy-policy-in-2026 Won 5 of 30 prompts, task-based learning")).toEqual([]);
  });

  it("removes strangers' emails and local addresses from third-party text", () => {
    const clean = redactThirdParty("Ask admissions@rival.example.org or open http://localhost:8888/lab now");
    expect(clean).toBe("Ask [email removed] or open [local address removed] now");
    expect(check(clean)).toEqual([]);
  });
});
