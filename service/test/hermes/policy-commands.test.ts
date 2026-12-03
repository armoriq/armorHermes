import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

const pendingFile = (file: string) => join(dirname(file), "policy-pending.json");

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
    expect(handle("status", stateFile())).toBeNull();
    expect(handle("sync", stateFile())).toBeNull();
    expect(handle("mcp list", stateFile())).toBeNull();
  });
});

describe("/armor template", () => {
  const view = (file: string) => JSON.parse(handle("view", file)!);

  test("one template stages its policy and applies it", () => {
    const file = stateFile();
    const text = handle("template balanced", file)!;
    expect(text).toContain('Proposed: apply template "Balanced"');
    handle("yes", file);
    const policy = view(file);
    expect(policy.defaults.decision).toBe("allow");
    expect(policy.statements.find((statement: { id: string }) => statement.id === "hold-terminal-write").effect).toBe("require_approval");
  });

  test("several templates merge with the strictest result", () => {
    const file = stateFile();
    const text = handle("template all-allow,lockdown", file)!;
    expect(text).toContain("Proposed: merge 2 bundles (most-restrictive) — All Allow, Lockdown");
    handle("yes", file);
    expect(view(file).defaults.decision).toBe("deny");
    expect(view(file).metadata.name).toBe("custom-merged");
  });

  test("names can be separated by spaces", () => {
    expect(handle("template balanced strict-read-only", stateFile())).toContain("merge 2 bundles");
  });

  test("an unknown template names the available ones", () => {
    const text = handle("template nope", stateFile())!;
    expect(text).toContain("Unknown template: nope");
    expect(text).toContain("Available: all-allow, strict-read-only");
  });

  test("no name lists the templates without staging", () => {
    const file = stateFile();
    expect(handle("template", file)).toContain("No template specified.");
    expect(() => readFileSync(pendingFile(file), "utf8")).toThrow();
  });
});

describe("/armor add", () => {
  const view = (file: string) => JSON.parse(handle("view", file)!);
  const apply = (file: string, text: string) => {
    const staged = handle(text, file)!;
    expect(staged).toContain("Proposal: pol_");
    expect(handle("yes", file)).toContain("Policy updated to");
    return staged;
  };

  test("a comma list after one action names several tools", () => {
    const file = stateFile();
    const text = apply(file, "add allow read_file,search_files, deny terminal");
    expect(text).toContain("+ ALLOW policy1: read_file");
    expect(text).toContain("+ ALLOW policy2: search_files");
    expect(text).toContain("+ BLOCK policy3: terminal");
  });

  test("an unknown tool is refused and nothing is staged", () => {
    const file = stateFile();
    expect(handle("add deny terminl", file)).toBe("Unknown tool: terminl. No policy was staged.");
    expect(handle("yes", file)).toContain("Nothing staged");
  });

  test("a newline works like a space after the command word", () => {
    const file = stateFile();
    expect(handle("default\nallow", file)).toContain("Proposed: set default policy decision to allow");
    expect(handle("add\ndeny terminal", file)).toContain("BLOCK policy1: terminal");
    expect(handle("template balanced\nlockdown", file)).toContain("merge 2 bundles");
  });

  test("a bare default shows how to use it", () => {
    expect(handle("default", stateFile())).toContain("Use: /armor default allow");
  });

  test("add allow stages a permit rule for the tool", () => {
    const file = stateFile();
    const text = apply(file, "add allow read_file");
    expect(text).toContain("+ ALLOW policy1: read_file");
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1")).toMatchObject({
      effect: "permit",
      action: { type: "tool", eq: "read_file" },
      conditions: [],
    });
  });

  test("add deny names a forbid rule; block is accepted", () => {
    const file = stateFile();
    apply(file, "add block terminal");
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1")).toMatchObject({ effect: "forbid", action: { eq: "terminal" } });
  });

  test("add hold names a require_approval rule; ask is accepted", () => {
    const file = stateFile();
    apply(file, "add ask write_file");
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1")).toMatchObject({ effect: "require_approval", action: { eq: "write_file" } });
  });

  test("a bash program becomes a terminal rule with the program as a condition", () => {
    const file = stateFile();
    apply(file, "add deny curl");
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1")).toMatchObject({
      action: { type: "tool", eq: "terminal" },
      conditions: [{ field: "bash.program", op: "in", value: ["curl"] }],
    });
  });

  test("a permitted program also requires no write redirection", () => {
    const file = stateFile();
    apply(file, "add allow curl");
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1").conditions).toEqual([
      { field: "bash.program", op: "in", value: ["curl"] },
      { field: "bash.hasWriteRedirection", op: "eq", value: false },
    ]);
  });

  test("several clauses stage several rules with rising ids", () => {
    const file = stateFile();
    const text = apply(file, "add allow read_file and search_files, deny terminal, hold write_file");
    expect(text).toContain("+ ALLOW policy1: read_file");
    expect(text).toContain("+ ALLOW policy2: search_files");
    expect(text).toContain("+ BLOCK policy3: terminal");
    expect(text).toContain("+ ASK   policy4: write_file");
    const statements = view(file).statements as { id: string; effect: string }[];
    expect(statements.filter((s) => s.id.startsWith("policy")).map((s) => `${s.id}:${s.effect}`)).toEqual([
      "policy1:permit",
      "policy2:permit",
      "policy3:forbid",
      "policy4:require_approval",
    ]);
  });

  test("an MCP tool name is kept whole", () => {
    const file = stateFile();
    apply(file, "add deny mcp__github__delete_repo");
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1").action).toEqual({ type: "tool", eq: "mcp__github__delete_repo" });
  });
});

describe("/armor remove", () => {
  const view = (file: string) => JSON.parse(handle("view", file)!);

  test("remove stages the removal of an existing rule", () => {
    const file = stateFile();
    handle("add allow read_file", file);
    handle("yes", file);
    const text = handle("remove policy1", file)!;
    expect(text).toContain("- ALLOW policy1: read_file");
    handle("yes", file);
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1")).toBeUndefined();
  });

  test("an unknown rule id is refused without staging", () => {
    const file = stateFile();
    expect(handle("remove nope", file)).toBe("Rule not found: nope");
    expect(() => readFileSync(pendingFile(file), "utf8")).toThrow();
  });

  test("removing the allow-all default leaves no statements", () => {
    const file = stateFile();
    handle("remove allow-all", file);
    handle("yes", file);
    expect(view(file).statements).toEqual([]);
  });
});

describe("add and remove parse errors", () => {  test("an unknown effect stages nothing", () => {
    const file = stateFile();
    expect(handle("add maybe read_file", file)).toContain("Could not parse");
    expect(() => readFileSync(pendingFile(file), "utf8")).toThrow();
  });

  test("a free-form sentence stages nothing", () => {
    const file = stateFile();
    expect(handle("add allow Read and deny writing to .env", file)).toContain("Could not parse");
    expect(() => readFileSync(pendingFile(file), "utf8")).toThrow();
  });

  test("add with no rules says so", () => {
    expect(handle("add", stateFile())).toContain("Could not parse");
  });
});

describe("/armor default and reset stage a proposal", () => {
  test("default stages a change and leaves the active policy alone", () => {
    const file = stateFile();
    const text = handle("default deny", file)!;
    expect(text).toContain("Proposed: set default policy decision to deny");
    expect(text).toContain("Proposal: pol_");
    expect(text).toContain("- DEFAULT ALLOW unmatched tools");
    expect(text).toContain("+ DEFAULT BLOCK unmatched tools");
    expect(text).toContain("Patch:");
    expect(handle("list", file)).toContain("DEFAULT ALLOW");
  });

  test("an unknown default is refused without staging", () => {
    const file = stateFile();
    expect(handle("default maybe", file)).toContain("Unknown default decision");
    expect(() => readFileSync(pendingFile(file), "utf8")).toThrow();
  });

  test("reset stages an empty default-deny policy", () => {
    const text = handle("reset", stateFile())!;
    expect(text).toContain("Proposed: reset active policy to an empty default-deny policy.");
    expect(text).toContain("Proposal: pol_");
    expect(text).toContain("/armor yes");
    expect(text).toContain("- ALLOW allow-all: *");
    expect(text).toContain("+ DEFAULT BLOCK unmatched tools");
  });
});

describe("/armor yes, no, confirm and cancel", () => {
  test("yes says when a confirmed workspace policy is enforced instead", () => {
    const file = stateFile();
    const deps = { stateFile: file, tools: HERMES_VOCABULARY };
    handlePolicyCommand("reset", deps);
    expect(handlePolicyCommand("yes", { ...deps, orgPolicyActive: () => true })).toContain("Your workspace policy is enforced instead");
    handlePolicyCommand("reset", deps);
    expect(handlePolicyCommand("yes", { ...deps, orgPolicyActive: () => false })).not.toContain("workspace policy");
  });

  test("yes applies the staged change and records history", () => {
    const file = stateFile();
    handle("reset", file);
    const text = handle("yes", file)!;
    expect(text).toContain("Policy updated to v1.");
    expect(text).toContain("reset policy statements");
    const listed = handle("list", file)!;
    expect(listed).toContain("Policy v1: no rules configured.");
    expect(listed).toContain("DEFAULT BLOCK");
    expect(JSON.parse(handle("export", file)!).history[0]).toMatchObject({ updatedBy: "user", reason: "reset policy statements" });
  });

  test("yes with nothing staged says so", () => {
    expect(handle("yes", stateFile())).toBe("Nothing staged. Use /armor reset, default or template first.");
  });

  test("confirm applies by proposal id and refuses another id", () => {
    const file = stateFile();
    const staged = handle("reset", file)!;
    const id = staged.match(/Proposal: (pol_[a-f0-9]{8})/)?.[1];
    expect(id).toBeTruthy();
    expect(handle(`confirm pol_00000000`, file)).toContain("Proposal not found: pol_00000000");
    expect(handle(`confirm ${id}`, file)).toContain("Policy updated to v1.");
  });

  test("no discards, and a second no has nothing to discard", () => {
    const file = stateFile();
    handle("reset", file);
    expect(handle("no", file)).toContain("discarded");
    expect(handle("no", file)).toBe("Nothing staged to cancel.");
    expect(handle("list", file)).toContain("DEFAULT ALLOW");
  });

  test("cancel works by proposal id", () => {
    const file = stateFile();
    const staged = handle("reset", file)!;
    const id = staged.match(/Proposal: (pol_[a-f0-9]{8})/)?.[1];
    expect(handle(`cancel ${id}`, file)).toContain(id!);
  });
});

describe("proposal guards", () => {
  test("an expired proposal is refused and cleared", () => {
    const file = stateFile();
    handle("default deny", file);
    const pending = JSON.parse(readFileSync(pendingFile(file), "utf8"));
    writeFileSync(pendingFile(file), JSON.stringify({ ...pending, expiresAt: "2020-01-01T00:00:00.000Z" }));
    expect(handle("yes", file)).toContain("expired");
    expect(() => readFileSync(pendingFile(file), "utf8")).toThrow();
  });

  test("a policy changed after staging is refused", () => {
    const file = stateFile();
    handle("default deny", file);
    writePolicyStateFile(file, changePolicy(defaultPolicyState(), { schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [] }, { updatedBy: "command", reason: "other change" }));
    expect(handle("yes", file)).toContain("Policy changed since proposal was staged");
  });

  test("a tampered proposal is refused", () => {
    const file = stateFile();
    handle("reset", file);
    const pending = JSON.parse(readFileSync(pendingFile(file), "utf8"));
    pending.proposedPolicy.statements.push({ id: "sneaky", effect: "permit", action: { type: "tool", eq: "*" } });
    writeFileSync(pendingFile(file), JSON.stringify(pending));
    expect(handle("yes", file)).toContain("hash mismatch");
    expect(handle("list", file)).toContain("DEFAULT ALLOW");
  });
});

describe("/armor drafts", () => {
  const view = (file: string) => JSON.parse(handle("view", file)!);
  const policy = () => ir([statement("policy1", "permit", "read_file")], "allow");
  const json = () => JSON.stringify(policy());

  test("a corrupt drafts file is reported and never overwritten", () => {
    const file = stateFile();
    const drafts = join(dirname(file), "policy-drafts.json");
    writeFileSync(drafts, '{"drafts": TRUNC');
    expect(handle(`draft validate ${json()}`, file)).toContain("policy-drafts.json");
    expect(readFileSync(drafts, "utf8")).toBe('{"drafts": TRUNC');
  });

  test("names inherited from Object are not templates", () => {
    expect(handle("template constructor", stateFile())).toContain("Unknown template: constructor");
  });

  test("validate saves a draft, stage turns it into a proposal, yes applies it", () => {
    const file = stateFile();
    const text = handle(`draft validate ${json()}`, file)!;
    expect(text).toContain("Draft draft_");
    expect(text).toContain("No active policy changed.");
    const id = text.match(/Draft (draft_[a-f0-9]{8})/)?.[1];
    expect(handle(`stage ${id}`, file)).toContain("Staged validated policy draft:");
    handle("yes", file);
    expect(view(file).statements.find((s: { id: string }) => s.id === "policy1")).toMatchObject({ effect: "permit" });
  });

  test("draft edit replaces a draft and keeps the old one", () => {
    const file = stateFile();
    const first = handle(`draft validate ${json()}`, file)!;
    const id = first.match(/Draft (draft_[a-f0-9]{8})/)?.[1];
    const edited = handle(`draft edit ${id} {"schemaVersion":"armor.policy.v1","defaults":{"decision":"deny"},"statements":[]}`, file)!;
    expect(edited).toContain(`Replaces ${id}`);
    expect(handle(`stage ${id}`, file)).toContain("Staged validated policy draft:");
  });

  test("revise updates a draft with a deterministic instruction", () => {
    const file = stateFile();
    const first = handle(`draft validate ${json()}`, file)!;
    const id = first.match(/Draft (draft_[a-f0-9]{8})/)?.[1];
    const revised = handle(`revise ${id} "block gcloud and psql in terminal"`, file)!;
    expect(revised).toContain("deny-gcloud-psql");
    expect(revised).toContain(`Replaces ${id}`);
  });

  test("an unknown draft is refused on stage and revise", () => {
    const file = stateFile();
    expect(handle("stage draft_deadbeef", file)).toBe("Draft not found: draft_deadbeef");
    expect(handle('revise draft_deadbeef "default deny"', file)).toBe("Draft not found: draft_deadbeef");
  });

  test("stage accepts pasted JSON", () => {
    const file = stateFile();
    expect(handle(`stage ${json()}`, file)).toContain("Staged validated policy draft:");
  });

  test("invalid draft JSON is reported", () => {
    const file = stateFile();
    expect(handle("draft validate { nope", file)).toContain("Draft validation failed:");
    expect(handle("stage { nope", file)).toContain("Stage failed validation:");
  });

  test("draft alone shows usage", () => {
    expect(handle("draft", stateFile())).toContain("draft validate");
  });
});
