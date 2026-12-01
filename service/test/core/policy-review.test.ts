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
