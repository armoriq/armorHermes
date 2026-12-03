import { describe, expect, test } from "bun:test";
import { extractJson, reviseDraft, validateDraftJson } from "../../src/core/policy-draft.ts";
import { normalizePolicyIr } from "../../src/core/policy.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";

const tools = HERMES_VOCABULARY;
const ir = (statements: unknown[], decision = "deny") => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "draft", description: "" },
  defaults: { decision, conflictResolution: "deny_overrides" },
  statements,
});
const statement = (id: string, effect: string, tool: string) => ({
  id,
  effect,
  principal: { type: "agent", id: "hermes" },
  action: { type: "tool", eq: tool },
  resource: { type: "workspace", scope: "current" },
  conditions: [],
});
const normalized = (policy: unknown) => normalizePolicyIr(policy, tools.native);

describe("extractJson", () => {
  test("reads a bare object and a fenced block", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson("nope")).toBeNull();
  });
});

describe("validateDraftJson", () => {
  test("accepts a policy and returns the normalized form", () => {
    const result = validateDraftJson(JSON.stringify(ir([statement("no-shell", "forbid", "terminal")])), tools);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.policy.defaults.decision).toBe("deny");
    expect(result.policy.statements[0]?.id).toBe("no-shell");
  });

  test("refuses invalid JSON and an invalid policy", () => {
    expect(validateDraftJson("{ nope", tools)).toEqual({ ok: false, errors: ["input is not valid JSON"] });
    const bad = validateDraftJson(JSON.stringify({ schemaVersion: "armor.policy.v9" }), tools);
    expect(bad.ok).toBe(false);
  });

  test("refuses lifecycle fields anywhere in the draft", () => {
    const result = validateDraftJson(JSON.stringify({ ...ir([]), proposalId: "pol_x" }), tools);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors[0]).toContain("lifecycle/staging fields");
  });
});

describe("reviseDraft", () => {
  const base = normalized(ir([statement("policy1", "permit", "read_file")], "allow"));

  test("allow by default changes the default and adds no rule", () => {
    const result = reviseDraft(normalized(ir([])), "allow by default", tools);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(normalized(result.policy)).toMatchObject({ defaults: { decision: "allow" }, statements: [] });
  });

  test("allow needs a known tool", () => {
    expect(reviseDraft(base, "allow frobnicator", tools)).toEqual({ ok: false, error: "Unknown tool: frobnicator. No revision was made." });
  });

  test("remove prefers an exact id over ids that contain it", () => {
    const two = normalized(ir([statement("policy1", "permit", "read_file"), statement("policy10", "permit", "search_files")]));
    const result = reviseDraft(two, "remove policy1", tools);
    expect(result.ok && result.removedIds).toEqual(["policy1"]);
  });

  test("remove drops a statement by id", () => {
    const result = reviseDraft(base, "remove policy1", tools);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.removedIds).toEqual(["policy1"]);
    expect(normalized(result.policy).statements).toEqual([]);
  });

  test("an unmatched remove is refused", () => {
    expect(reviseDraft(base, "remove nope", tools)).toEqual({ ok: false, error: 'No draft statement matched "nope".' });
  });

  test("denying named programs adds one terminal forbid", () => {
    const result = reviseDraft(base, "block gcloud and psql in terminal", tools);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const added = normalized(result.policy).statements.find((entry) => entry.id === "deny-gcloud-psql");
    expect(added).toMatchObject({ effect: "forbid", action: { eq: "terminal" } });
    expect(added?.conditions).toEqual([{ field: "bash.program", op: "in", value: ["gcloud", "psql"] }]);
  });

  test("allow names a tool", () => {
    const result = reviseDraft(base, "allow web_search", tools);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(normalized(result.policy).statements.find((entry) => entry.id === "allow-web_search")?.effect).toBe("permit");
  });

  test("the default decision can change", () => {
    for (const [said, decision] of [["default hold", "hold"], ["default deny", "deny"], ["allow by default", "allow"]] as const) {
      const result = reviseDraft(base, said, tools);
      expect(result.ok).toBe(true);
      if (result.ok) expect(normalized(result.policy).defaults.decision).toBe(decision);
    }
  });

  test("an unsupported instruction lists what works", () => {
    const result = reviseDraft(base, "make it safer somehow", tools);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("Supported revise examples");
  });
});
