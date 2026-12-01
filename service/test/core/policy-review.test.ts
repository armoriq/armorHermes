import { describe, expect, test } from "bun:test";
import { compilePolicy } from "../../src/core/policy.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";

const compile = (raw: unknown) => compilePolicy(raw, HERMES_VOCABULARY);
const withCondition = (op: string, value: unknown) => ({
  schemaVersion: "armor.policy.v1",
  defaults: { decision: "deny" },
  statements: [{ id: "p", effect: "permit", action: { type: "tool", eq: "*" }, conditions: [{ field: "bash.program", op, value }] }],
});

describe("policy compile fails closed on malformed input (phase 2 review)", () => {
  test.each([[2], [true], [null], [{}]])("a schemaVersion of %p is refused", (schemaVersion) => {
    expect(compile({ schemaVersion, statements: [] }).ok).toBe(false);
  });

  test.each([
    ["in", "rm"],
    ["not_in", "rm"],
    ["matches", 3],
    ["not_matches", ["x"]],
    ["starts_with", 1],
  ])("%s with a value of the wrong type is refused", (op, value) => {
    expect(compile(withCondition(op, value)).ok).toBe(false);
  });

  test("well-typed conditions still compile", () => {
    expect(compile(withCondition("not_in", ["rm"])).ok).toBe(true);
    expect(compile(withCondition("matches", "^r")).ok).toBe(true);
  });
});

const call = (tool: string, args: Record<string, unknown> = {}) => ({ sessionId: "s" as never, callId: "c", tool, args });
const forbid = (action: Record<string, unknown>, conditions: unknown[] = []) => {
  const c = compile({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "f", effect: "forbid", action, conditions }] });
  if (!c.ok) throw new Error(c.error);
  return c.policy;
};

describe("selector types and hosts (phase 2 review)", () => {
  test("an mcp_server selector reaches every tool of that server", () => {
    const p = forbid({ type: "mcp_server", eq: "github" });
    expect(p.evaluate(call("mcp__github__create_issue")).effect).toBe("forbid");
    expect(p.evaluate(call("mcp__gitlab__create_issue")).effect).toBe("permit");
    expect(p.evaluate(call("terminal", { command: "ls" })).effect).toBe("permit");
  });

  test("a bash_program selector reaches shell calls running that program", () => {
    const p = forbid({ type: "bash_program", eq: "rm" });
    expect(p.evaluate(call("terminal", { command: "rm -rf x" })).effect).toBe("forbid");
    expect(p.evaluate(call("terminal", { command: "ls" })).effect).toBe("permit");
  });

  test("an mcp_tool selector names one MCP tool", () => {
    const p = forbid({ type: "mcp_tool", eq: "mcp__github__create_issue" });
    expect(p.evaluate(call("mcp__github__create_issue")).effect).toBe("forbid");
    expect(p.evaluate(call("mcp__github__list_issues")).effect).toBe("permit");
  });

  test("network.host ignores the port and a trailing dot", () => {
    const p = forbid({ type: "tool", eq: "*" }, [{ field: "network.host", op: "eq", value: "evil.example" }]);
    expect(p.evaluate(call("web_extract", { url: "https://evil.example:8443/x" })).effect).toBe("forbid");
    expect(p.evaluate(call("web_extract", { url: "https://EVIL.example./x" })).effect).toBe("forbid");
    expect(p.evaluate(call("web_extract", { url: "https://ok.example/x" })).effect).toBe("permit");
  });
});
