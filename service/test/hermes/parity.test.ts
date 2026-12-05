import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ActivePolicy, PolicySource } from "../../src/adapter/policy-source.ts";
import { compilePolicy } from "../../src/core/policy.ts";
import type { Session, SessionID } from "../../src/core/types.ts";
import { createHermesDecider } from "../../src/hermes/decide.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";
import { memoryLog } from "../adapter/support/log.ts";

type Call = { tool: string; toolset: string; args: Record<string, unknown> };
type Recorded = { hermes: Call; verdict: "allow" | "deny" };
// Verdicts recorded for the same calls written as Claude Code tool calls, under the same policies.
type Fixture = {
  home: string;
  workspace: string;
  scenarios: { name: string; policy: { rules: unknown[]; intentRequired: boolean }; verdicts: Recorded[] }[];
};

const fixture: Fixture = JSON.parse(readFileSync(path.join(import.meta.dir, "../fixtures/policy-parity.json"), "utf8"));

// Where ArmorHermes decides differently from the recorded verdicts on purpose.
const DIFFERENCES: { scenario: string; tool: string; hermes: "allow" | "deny"; why: string }[] = [
  { scenario: "*", tool: "mcp__echo__shout", hermes: "allow", why: "signed out is Monitor: MCP server approvals come from the workspace" },
  { scenario: "deny Write", tool: "patch", hermes: "deny", why: "a V4A patch can add files, so Write rules reach patch" },
];

function expected(scenario: string, call: Call, reference: "allow" | "deny"): "allow" | "deny" {
  const diff = DIFFERENCES.find((d) => (d.scenario === "*" || d.scenario === scenario) && d.tool === call.tool);
  return diff ? diff.hermes : reference;
}

function sourceOf(policy: Fixture["scenarios"][number]["policy"]): PolicySource {
  const compiled = compilePolicy(policy, HERMES_VOCABULARY);
  if (!compiled.ok) throw new Error(compiled.error);
  const active: ActivePolicy = { policy: compiled.policy, origin: "file", backendVersion: null };
  return { current: () => active, refresh: async () => ({ kind: "skipped", reason: "" }), remoteSource: () => null, stop() {} };
}

const session = (id: SessionID): Session => ({ id, parentId: null, mode: "monitor", plan: null, token: null, stepCursor: 0, revisionsThisMessage: 0, currentMessageId: null });

describe("parity with the recorded Claude Code verdicts (signed out, local policy)", () => {
  for (const scenario of fixture.scenarios) {
    const decide = createHermesDecider({
      policy: sourceOf(scenario.policy),
      bundle: null,
      mcpGate: { check: () => ({ kind: "unapproved", firstSeen: false }), approve: () => true, deny() {}, sync: async () => ({ kind: "skipped", reason: "" }), statuses: () => new Map() },
      sessions: (id) => ({ session: session(id), root: session(id) }),
      home: fixture.home,
      mode: () => "monitor",
      orgMonitor: () => null,
      failClosed: () => null,
      userEmail: () => undefined,
      log: memoryLog(),
      now: () => 0,
    });
    for (const recorded of scenario.verdicts) {
      const want = expected(scenario.name, recorded.hermes, recorded.verdict);
      test(`${scenario.name}: ${recorded.hermes.tool} ${JSON.stringify(recorded.hermes.args).slice(0, 60)} → ${want}`, async () => {
        const ids = { session_id: "parity", conversation_id: "parity", task_id: "", turn_id: "", tool_call_id: "c" };
        const v = await decide({ ...recorded.hermes, ids, cwd: fixture.workspace, workspace: fixture.workspace });
        expect(v.verdict).toBe(want);
      });
    }
  }

  test("every intentional difference still occurs in the fixture", () => {
    for (const d of DIFFERENCES) {
      const hit = fixture.scenarios.some((s) => (d.scenario === "*" || d.scenario === s.name) && s.verdicts.some((v) => v.hermes.tool === d.tool && v.verdict !== d.hermes));
      expect(hit).toBe(true);
    }
  });
});
