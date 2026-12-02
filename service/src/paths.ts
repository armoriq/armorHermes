import { homedir } from "node:os";
import path from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export interface Paths {
  readonly stateDir: string;
  readonly socket: string;
  readonly key: string;
  readonly posture: string;
  readonly install: string;
  readonly spool: string;
  readonly lock: string;
  readonly mcpStatus: string;
}

// Must match Settings.from_env in armorhermes/runtime.py.
export function resolvePaths(env: Env): Paths {
  const stateDir = path.join(env.HOME || homedir(), ".armoriq", "armorhermes");
  return {
    stateDir,
    socket: env.ARMORHERMES_SOCKET || path.join(stateDir, "daemon.sock"),
    key: path.join(stateDir, "daemon.key"),
    posture: path.join(stateDir, "posture.json"),
    install: path.join(stateDir, "install.json"),
    spool: path.join(stateDir, "spool", "events.jsonl"),
    lock: path.join(stateDir, "daemon.lock"),
    mcpStatus: path.join(stateDir, "mcp-status.json"),
  };
}
