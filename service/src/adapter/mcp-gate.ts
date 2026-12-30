import { ROUTES } from "@armoriq/sdk/plugin";
import { backendRequest, type BackendAccess } from "./backend-http.ts";
import type { Log } from "../core/types.ts";
import { isRecord } from "./json.ts";

export type McpServerStatus = "approved" | "denied" | "pending";

export type McpVerdict = { kind: "approved" } | { kind: "denied" } | { kind: "unapproved"; firstSeen: boolean };

export type SyncOutcome = { kind: "synced"; route: string; servers: number } | { kind: "skipped"; reason: string } | { kind: "failed"; reason: string };

export interface McpGate {
  // Memory only; safe on the hook path. A server seen for the first time is pending until the org lists it.
  check(server: string): McpVerdict;
  // False when the org denied the server: a local approval cannot override that.
  approve(server: string): boolean;
  deny(server: string): void;
  // Pulls the org's registered servers. Session start and timer only.
  sync(): Promise<SyncOutcome>;
  statuses(): ReadonlyMap<string, McpServerStatus>;
}

export type McpGateOptions = {
  readonly access: () => BackendAccess | null;
  readonly log: Log;
  // ArmorIQ's own server is always approved.
  readonly ownServer: string;
  // The user's own approve and deny, persisted by the daemon. Org statuses are
  // never saved: they come back from the first sync after a restart.
  readonly initial?: ReadonlyMap<string, McpServerStatus>;
  readonly onChange?: (decisions: ReadonlyMap<string, McpServerStatus>) => void;
};

const STATUSES: ReadonlySet<string> = new Set<McpServerStatus>(["approved", "denied", "pending"]);
const isStatus = (v: unknown): v is McpServerStatus => typeof v === "string" && STATUSES.has(v);

// The backend answers `{servers}`, a bare array or `{success, data}`
// with `{mcpId, name, url}` rows. A server the org registered counts as approved
// when the row has no status; a status this code does not know counts as denied.
export function parseServerList(data: unknown): { name: string; status: McpServerStatus }[] {
  const rows: unknown[] = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.servers)
      ? data.servers
      : isRecord(data) && Array.isArray(data.data)
        ? data.data
        : [];
  const out: { name: string; status: McpServerStatus }[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const name = typeof row.mcpName === "string" ? row.mcpName : typeof row.name === "string" ? row.name : "";
    if (name) out.push({ name, status: row.status === undefined ? "approved" : isStatus(row.status) ? row.status : "denied" });
  }
  return out;
}

// MCP servers are denied by default until the org approves them.
export function createMcpGate(options: McpGateOptions): McpGate {
  const { log } = options;
  const statuses = new Map<string, McpServerStatus>(options.initial ?? []);
  const decisions = new Map([...(options.initial ?? [])].filter(([, status]) => status !== "pending"));
  let fromOrg = new Set<string>();
  let orgDenied = new Set<string>();
  const set = (server: string, status: McpServerStatus) => void statuses.set(server, status);
  const decide = (server: string, status: McpServerStatus) => {
    set(server, status);
    decisions.set(server, status);
    options.onChange?.(decisions);
  };
  return {
    check(server) {
      if (server === options.ownServer) return { kind: "approved" };
      const status = statuses.get(server);
      if (status === "approved") return { kind: "approved" };
      if (status === "denied") return { kind: "denied" };
      if (status === undefined) {
        set(server, "pending");
        return { kind: "unapproved", firstSeen: true };
      }
      return { kind: "unapproved", firstSeen: false };
    },
    approve(server) {
      if (orgDenied.has(server)) return false;
      decide(server, "approved");
      return true;
    },
    deny: (server) => decide(server, "denied"),
    statuses: () => statuses,
    async sync() {
      const access = options.access();
      if (!access) return { kind: "skipped", reason: "not logged in" };
      const res = await backendRequest(access, { route: ROUTES.mcpServers });
      if (options.access()?.login.apiKey !== access.login.apiKey) return { kind: "skipped", reason: "login changed" };
      if (!res.ok) {
        log.warn("MCP registry sync failed", { reason: res.reason });
        return { kind: "failed", reason: res.reason };
      }
      const servers = parseServerList(res.data);
      // A local deny is the user's own call; the org list never overrides it.
      for (const s of servers) if (statuses.get(s.name) !== "denied") set(s.name, s.status);
      const listed = new Set(servers.map((s) => s.name));
      for (const name of fromOrg) if (!listed.has(name) && statuses.get(name) === "approved") set(name, "pending");
      fromOrg = listed;
      orgDenied = new Set(servers.filter((s) => s.status === "denied").map((s) => s.name));
      const revoked = [...orgDenied].filter((name) => decisions.get(name) === "approved");
      for (const name of revoked) decisions.delete(name);
      if (revoked.length) options.onChange?.(decisions);
      return { kind: "synced", route: ROUTES.mcpServers.path, servers: servers.length };
    },
  };
}
