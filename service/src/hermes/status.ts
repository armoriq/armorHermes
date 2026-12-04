import type { OrgMode, PolicyOrigin } from "../adapter/policy-source.ts";
import type { Mode } from "../core/types.ts";

export interface StatusView {
  readonly version: string;
  readonly signedIn: { readonly email: string; readonly orgId: string; readonly backend: string } | null;
  readonly mode: Mode;
  readonly orgMode: OrgMode | null;
  readonly failClosed: string | null;
  readonly policy: { readonly origin: PolicyOrigin; readonly version: number | null; readonly hash: string };
  readonly v2: { readonly active: number; readonly shadow: number };
  readonly mcp: { readonly approved: number; readonly pending: number; readonly denied: number };
  readonly plan: { readonly id: string; readonly steps: number; readonly expiresAt: number | null } | null;
  readonly telemetry: boolean;
  readonly telemetrySource: "you" | "org" | null;
  // The organisation lock the plugin read from the root-owned managed config.
  readonly org: { readonly locked: boolean; readonly telemetry: boolean };
}

const LOGIN = "`armoriq login --product armorhermes`";
const PLAN_TOOL = "armoriq_register_intent_plan";

function modeName(view: StatusView): string {
  if (!view.signedIn) return "Monitor (signed out)";
  if (view.mode === "enforce") return "Block";
  return view.orgMode?.notices ? "Show in chat (monitor)" : "Quiet (monitor)";
}

const ORIGIN: Record<PolicyOrigin, string> = { backend: "workspace profile", file: "local policy file", default: "default (allow all)", fail_closed: "local policy file that does not compile (every call denied)" };

export function bannerText(view: StatusView): string {
  if (!view.signedIn) return `ArmorIQ is in monitor mode: nothing is blocked. Sign in with ${LOGIN}.`;
  const closed = view.failClosed ? ` Right now ${view.failClosed}.` : "";
  if (view.mode === "enforce") return `ArmorIQ is on (Block): calls your workspace policy does not allow are blocked. Register a plan with ${PLAN_TOOL} before making changes.${closed}`;
  const notices = view.orgMode?.notices ? "Show in chat: you will see a note when a call would have been blocked" : "Quiet: calls are recorded";
  return `ArmorIQ is watching (${notices}). Nothing is blocked except changes to ArmorIQ itself.${closed}`;
}

export function statusText(view: StatusView): string {
  const policy = `${ORIGIN[view.policy.origin]}${view.policy.version !== null ? ` v${view.policy.version}` : ""} (${view.policy.hash.slice(0, 12)})`;
  const plan = view.plan
    ? `${view.plan.id || "(local)"}, ${view.plan.steps} steps${view.plan.expiresAt !== null ? `, token valid until ${new Date(view.plan.expiresAt).toISOString()}` : ""}`
    : "none in this conversation";
  return [
    `ArmorHermes service ${view.version}`,
    `Mode: ${modeName(view)}`,
    `Signed in: ${view.signedIn ? `${view.signedIn.email || "yes"} (workspace ${view.signedIn.orgId || "unknown"})` : `no; run ${LOGIN}`}`,
    ...(view.signedIn ? [`Backend: ${view.signedIn.backend}`] : []),
    ...(view.failClosed ? [`Fail-closed: ${view.failClosed}`] : []),
    `Policy: ${policy}`,
    `Workspace v2 policies: ${view.v2.active} active, ${view.v2.shadow} shadow`,
    `MCP servers: ${view.mcp.approved} approved, ${view.mcp.pending} pending, ${view.mcp.denied} denied`,
    `Telemetry: ${view.telemetry ? `on (${view.telemetrySource ?? "you"})` : "off"}`,
    `Org lock: ${view.org.locked ? "on" : "off"}`,
    `Plan: ${plan}`,
  ].join("\n");
}
