import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changePolicy, defaultPolicyState } from "../../src/core/policy-state.ts";
import { writePolicyStateFile } from "../../src/daemon/policy-state-file.ts";
import { handlePolicyCommand } from "../../src/hermes/policy-commands.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function stateFile(): string {
  dir = mkdtempSync(join(tmpdir(), "ah-policy-cmd-"));
  return join(dir, "policy.json");
}

const handle = (text: string, file: string) => handlePolicyCommand(text, { stateFile: file, tools: HERMES_VOCABULARY });

const ir = (statements: unknown[], decision = "deny") => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "current", description: "" },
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

describe("/armor policy list", () => {
  test("a fresh install shows the allow-all default", () => {
    const text = handle("list", stateFile());
    expect(text).toContain("Policy v0:");
    expect(text).toContain("DEFAULT ALLOW unmatched tools");
    expect(text).toContain("ALLOW allow-all: *");
  });

  test("an empty policy says there are no rules and how to add some", () => {
    const file = stateFile();
    const policy = ir([], "deny");
    writePolicyStateFile(file, changePolicy(defaultPolicyState(), policy, { updatedBy: "command", reason: "test" }));
    const text = handle("list", file);
    expect(text).toContain("Policy v1: no rules configured.");
    expect(text).toContain("DEFAULT BLOCK unmatched tools");
    expect(text).toContain("/armor template");
  });

  test("rules are numbered with their effect and target", () => {
    const file = stateFile();
    const policy = ir([statement("read-ok", "permit", "read_file"), statement("no-shell", "forbid", "terminal")]);
    writePolicyStateFile(file, changePolicy(defaultPolicyState(), policy, { updatedBy: "command", reason: "test", now: new Date("2026-12-02T10:00:00.000Z") }));
    const text = handle("list", file);
    expect(text).toContain("Policy v1:");
    expect(text).toContain("DEFAULT BLOCK unmatched tools");
    expect(text).toContain("1. ALLOW read-ok: read_file");
    expect(text).toContain("2. BLOCK no-shell: terminal");
  });

  test("a hold rule reads as ASK", () => {
    const file = stateFile();
    const policy = ir([statement("ask-writes", "require_approval", "write_file")]);
    writePolicyStateFile(file, changePolicy(defaultPolicyState(), policy, { updatedBy: "command", reason: "test" }));
    expect(handle("list", file)).toContain("ASK   ask-writes: write_file");
  });

  test("accepts the policy prefix", () => {
    expect(handle("policy list", stateFile())).toContain("Policy v0:");
  });
});

describe("/armor policy view and export", () => {
  test("view shows the policy JSON only", () => {
    const file = stateFile();
    const policy = ir([statement("no-shell", "forbid", "terminal")]);
    writePolicyStateFile(file, changePolicy(defaultPolicyState(), policy, { updatedBy: "command", reason: "test" }));
    expect(JSON.parse(handle("view", file)!)).toEqual(policy);
  });

  test("export shows the state, including history", () => {
    const file = stateFile();
    const policy = ir([statement("no-shell", "forbid", "terminal")]);
    writePolicyStateFile(file, changePolicy(defaultPolicyState(), policy, { updatedBy: "command", reason: "test" }));
    const exported = JSON.parse(handle("export", file)!);
    expect(exported.version).toBe(1);
    expect(exported.policy).toEqual(policy);
    expect(exported.history).toHaveLength(1);
    expect(exported.history[0].reason).toBe("test");
  });
});

describe("bad input", () => {
  test("a malformed policy file is reported and left alone", () => {
    const file = stateFile();
    writeFileSync(file, "{ nope");
    expect(handle("list", file)).toContain("is not valid JSON");
    expect(readFileSync(file, "utf8")).toBe("{ nope");
  });

  test("a command this part does not answer returns null", () => {
    expect(handle("add allow read_file", stateFile())).toBeNull();
    expect(handle("template balanced", stateFile())).toBeNull();
    expect(handle("status", stateFile())).toBeNull();
  });
});
