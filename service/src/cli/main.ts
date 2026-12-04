// `armorhermes-service <command>`. With no argument the daemon starts, as before.
import pkg from "../../package.json" with { type: "json" };
import type { Env } from "../paths.ts";
import { resolvePaths } from "../paths.ts";
import { check } from "./check.ts";
import { installService, realRun, serviceStatus, uninstallService, type Platform, type Run } from "./service.ts";

export interface CliDeps {
  readonly env: Env;
  readonly platform: Platform;
  readonly run: Run;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly uid?: number;
}

export const HELP = `armorhermes-service ${pkg.version}: the ArmorHermes background service

Usage:
  armorhermes-service service install|uninstall|status
  armorhermes-service check
  armorhermes-service version

service install    writes and starts the launchd agent (macOS) or systemd user unit (Linux)
service uninstall  stops and removes the unit; the login and data are kept
service status     prints running, stopped or missing
check              asks a running service for one decision over the socket
version            prints the service version

With no command the daemon starts in the background, as the unit runs it.`;

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "version":
      case "--version":
        deps.out(pkg.version);
        return 0;
      case "help":
      case "--help":
      case "-h":
        deps.out(HELP);
        return 0;
      case "service":
        return serviceCommand(rest, deps);
      case "check": {
        const result = await check(pathsOf(deps).socket);
        deps.out(result.detail);
        return result.ok ? 0 : 1;
      }
      default:
        deps.err(`unknown command: ${command ?? ""}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    deps.err(`armorhermes-service: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function serviceCommand(argv: readonly string[], deps: CliDeps): number {
  const action = argv[0];
  const service = { platform: deps.platform, paths: pathsOf(deps), run: deps.run, ...(deps.uid === undefined ? {} : { uid: deps.uid }) };
  switch (action) {
    case "install": {
      const unit = installService(service);
      deps.out(`installed ${unit.file}`);
      return 0;
    }
    case "uninstall":
      uninstallService(service);
      deps.out("removed the service unit");
      return 0;
    case "status":
      deps.out(serviceStatus(service));
      return 0;
    default:
      deps.err("usage: armorhermes-service service install|uninstall|status");
      return 2;
  }
}

function pathsOf(deps: CliDeps) {
  return resolvePaths(deps.env);
}

export { realRun };
