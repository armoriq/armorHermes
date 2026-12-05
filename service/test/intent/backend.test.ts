import { describe, expect, test } from "bun:test";
import { toSdkPlan } from "../../src/intent/backend.ts";
import { compileMintPolicy } from "../../src/intent/mint-policy.ts";

describe("mint payload pieces", () => {
  test("plan steps carry mcp hermes and the registered source", () => {
    expect(
      toSdkPlan({ hash: "abc", goal: "g", revision: 1, registeredInMessage: "turn-1", steps: [{ action: "Bash", tool: "terminal", params: { command: "ls" } }] }),
    ).toEqual({
      goal: "g",
      steps: [{ action: "terminal", tool: "terminal", mcp: "hermes", description: "Bash", metadata: { inputs: { command: "ls" } } }],
      metadata: { goal: "g", source: "hermes-registered", plan_hash: "abc" },
    });
  });

  test("the local policy compiles as the other ArmorIQ plugins send it", () => {
    const statements = [
      { id: "a", effect: "forbid" as const, action: { eq: "terminal" } },
      { id: "b", effect: "permit" as const, action: { in: ["read_file", "write_file"] } },
      { id: "c", effect: "require_approval" as const, action: {} },
    ];
    expect(compileMintPolicy({ schemaVersion: "armor.policy.v1", statements }, "ph")).toEqual({
      allow: ["*"],
      deny: [],
      allowed_tools: ["read_file", "write_file", "*"],
      denied_tools: ["terminal"],
      statements,
      metadata: { source: "armorhermes", schemaVersion: "armor.policy.v1", policyHash: "ph" },
    });
  });
});
