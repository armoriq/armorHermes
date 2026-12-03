import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RefreshOutcome } from "../../src/adapter/policy-source.ts";
import { loadPolicyStateFile, writePolicyStateFile } from "../../src/daemon/policy-state-file.ts";
import { changePolicy, defaultPolicyState } from "../../src/core/policy-state.ts";
import { syncPolicyFromWorkspace } from "../../src/hermes/policy-sync.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function stateFile(): string {
  dir = mkdtempSync(join(tmpdir(), "ah-policy-sync-"));
  return join(dir, "policy.json");
}

const ir = (statements: unknown[], decision = "deny") => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "workspace", description: "" },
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

const applied = (): RefreshOutcome => ({ kind: "applied", version: 4, hash: "h" });
const sync = (file: string, refresh: () => Promise<RefreshOutcome>, remote: () => { policy: unknown; version: number } | null) =>
  syncPolicyFromWorkspace({ stateFile: file, tools: HERMES_VOCABULARY, refresh, remote });

describe("/armor sync", () => {
  test("an unreadable local policy file is reported, not thrown", async () => {
    const file = stateFile();
    writeFileSync(file, "{ broken");
    const result = await sync(file, async () => applied(), () => ({ policy: ir([]), version: 4 }));
    expect(result.text).toContain("not valid JSON");
  });

  test("writes the workspace policy as a server-owned version", async () => {
    const file = stateFile();
    const workspace = ir([statement("org-no-shell", "forbid", "terminal")]);
    const result = await sync(file, async () => applied(), () => ({ policy: workspace, version: 4 }));
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Workspace policy v4 applied");
    const state = loadPolicyStateFile(file);
    expect(state.updatedBy).toBe("dashboard-sync");
    expect(state.history.at(-1)?.reason).toBe("pulled the workspace policy");
    expect(state.history.at(-1)?.updatedBy).toBe("dashboard-sync");
  });

  test("a local policy is replaced and becomes server-owned", async () => {
    const file = stateFile();
    const local = ir([statement("local", "forbid", "write_file")]);
    writePolicyStateFile(file, changePolicy(defaultPolicyState(), local, { updatedBy: "command", reason: "add deny write_file" }));
    const workspace = ir([statement("org", "forbid", "terminal")]);
    await sync(file, async () => applied(), () => ({ policy: workspace, version: 4 }));
    const state = loadPolicyStateFile(file);
    expect(state.updatedBy).toBe("dashboard-sync");
    expect(JSON.stringify(state.policy)).toContain("org");
  });

  test("the same policy is not rewritten", async () => {
    const file = stateFile();
    const workspace = ir([statement("org", "forbid", "terminal")]);
    await sync(file, async () => applied(), () => ({ policy: workspace, version: 4 }));
    const before = loadPolicyStateFile(file).version;
    const again = await sync(file, async () => applied(), () => ({ policy: workspace, version: 4 }));
    expect(again.text).toContain("already in place");
    expect(loadPolicyStateFile(file).version).toBe(before);
  });

  test("signed out, and no confirmed workspace policy, both say so", async () => {
    const file = stateFile();
    expect((await sync(file, async () => ({ kind: "skipped", reason: "not logged in" }), () => null)).text).toContain("not signed in");
    expect((await sync(file, async () => ({ kind: "no_backend_policy" }), () => null)).text).toContain("no confirmed policy");
  });

  test("a failed pull keeps the local policy", async () => {
    const file = stateFile();
    const before = loadPolicyStateFile(file).policy;
    const result = await sync(file, async () => ({ kind: "failed", reason: "HTTP 500" }), () => ({ policy: ir([]), version: 1 }));
    expect(result.ok).toBe(false);
    expect(result.text).toContain("HTTP 500");
    expect(loadPolicyStateFile(file).policy).toEqual(before);
  });
});
