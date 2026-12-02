import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changePolicy, defaultPolicyState, type PolicyState } from "../../src/core/policy-state.ts";
import { profileCommand } from "../../src/hermes/profile-commands.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";
import { writePolicyStateFile } from "../../src/daemon/policy-state-file.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function ctx(state?: PolicyState) {
  dir = mkdtempSync(join(tmpdir(), "ah-profile-cmd-"));
  const stateFile = join(dir, "policy.json");
  writePolicyStateFile(stateFile, state ?? defaultPolicyState());
  const stages: string[] = [];
  const run = (text: string) =>
    profileCommand(text, {
      stateFile,
      tools: HERMES_VOCABULARY,
      now: () => new Date("2026-12-02T10:00:00.000Z"),
      state: () => state ?? defaultPolicyState(),
      stage: (_state, _proposed, reason, title) => {
        stages.push(reason);
        return `STAGED:${title}`;
      },
    });
  return { run, stages };
}

const ir = (statements: unknown[]) => ({ schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements });

describe("/armor profile", () => {
  test("list shows the built-in profiles", () => {
    const { run } = ctx();
    const text = run("profile list")!;
    expect(text).toContain("Saved profiles (8):");
    expect(text).toContain("balanced —");
    expect(text).toContain("builtin");
  });

  test("save stores the active policy and list shows it as a user profile", () => {
    const { run } = ctx(changePolicy(defaultPolicyState(), ir([{ id: "x" }]), { updatedBy: "command", reason: "t" }));
    expect(run("profile save mine")).toBe('Profile "mine" saved (v1, 1 statements).');
    expect(run("profile list")).toContain("mine — (no description) (v1, user)");
  });

  test("an empty policy cannot be saved", () => {
    const { run } = ctx(changePolicy(defaultPolicyState(), ir([]), { updatedBy: "command", reason: "t" }));
    expect(run("profile save mine")).toContain("Cannot save an empty policy");
  });

  test("an invalid name is refused", () => {
    expect(ctx().run("profile save ../escape")).toContain("lowercase letters");
  });

  test("switch stages the profile policy", () => {
    const { run, stages } = ctx();
    expect(run("profile switch balanced")).toContain('STAGED:Proposed: switch to profile "balanced"');
    expect(stages).toEqual(['switch to profile "balanced"']);
  });

  test("an unknown profile on switch names what exists", () => {
    const text = ctx().run("profile switch nope")!;
    expect(text).toContain("Profile not found: nope");
  });

  test("a user profile is deleted and a built-in one is refused", () => {
    const { run } = ctx(changePolicy(defaultPolicyState(), ir([{ id: "x" }]), { updatedBy: "command", reason: "t" }));
    run("profile save mine");
    expect(run("profile delete mine")).toBe('Profile "mine" deleted.');
    expect(run("profile delete balanced")).toContain("built in");
    expect(run("profile delete nope")).toBe("Profile not found: nope");
  });

  test("push and pull are left to the service", () => {
    expect(ctx().run("profile push mine")).toBeNull();
    expect(ctx().run("profile pull")).toBeNull();
  });

  test("not a profile command returns null", () => {
    expect(ctx().run("list")).toBeNull();
  });
});
