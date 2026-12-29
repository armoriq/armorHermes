// `armorhermes-service <command>`. With no argument the daemon starts, as before.
import pkg from "../../package.json" with { type: "json" };
import path from "node:path";
import { parseArgs } from "node:util";
import type { Env } from "../paths.ts";
import { resolvePaths } from "../paths.ts";
import { check } from "./check.ts";
import { installFromDir, type Channel } from "./install.ts";
import { installService, realRun, serviceStatus, uninstallService, type Platform, type Run } from "./service.ts";
import { uninstallFromHome } from "./uninstall.ts";

export interface CliDeps {
  readonly env: Env;
  readonly platform: Platform;
  readonly run: Run;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly uid?: number;
  // Test seam: the real logout edits ~/.armoriq/credentials.json through the SDK.
  readonly logout?: (backend: string) => void | Promise<void>;
}

export const HELP = `armorhermes-service ${pkg.version}: the ArmorHermes background service

Usage:
  armorhermes-service install --from <dir> [--channel stable|dev] [--backend <url>] [--skip-login] [--force-login]
  armorhermes-service uninstall [--purge] [--logout]
  armorhermes-service service install|uninstall|status
  armorhermes-service check
  armorhermes-service version

install            copies the unpacked release, starts the service, pins the Hermes plugin, signs in
uninstall          removes the service, plugin and binaries; keeps the login and data
                   --purge also deletes ~/.armoriq/armorhermes; --logout also removes the login profile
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
      case "install":
        return await installCommand(rest, deps);
      case "uninstall":
        return await uninstallCommand(rest, deps);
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
    // parseArgs refuses an unknown or malformed flag: a usage error, like an unknown command.
    return (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
  }
}

function uninstalled(purge: boolean, logout: boolean): string {
  if (purge && logout) return "ArmorHermes is uninstalled, signed out and its data is deleted.";
  if (purge) return "ArmorHermes is uninstalled and its data is deleted; the login is kept.";
  if (logout) return "ArmorHermes is uninstalled and signed out; its data is kept.";
  return "ArmorHermes is uninstalled; the login and data are kept.";
}

async function installCommand(argv: readonly string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      from: { type: "string" },
      channel: { type: "string" },
      backend: { type: "string" },
      "skip-login": { type: "boolean" },
      "force-login": { type: "boolean" },
    },
    strict: true,
  });
  if (!values.from) {
    deps.err("usage: armorhermes-service install --from <dir> [--channel stable|dev] [--backend <url>] [--skip-login] [--force-login]");
    return 2;
  }
  const channel = (values.channel ?? deps.env.ARMORHERMES_CHANNEL ?? "stable") as Channel;
  if (channel !== "stable" && channel !== "dev") {
    deps.err(`--channel must be stable or dev, got ${channel}`);
    return 2;
  }
  const env = values.backend ? { ...deps.env, ARMORIQ_BACKEND_URL: values.backend } : deps.env;
  try {
    const result = await installFromDir(
      { env, sourceDir: path.resolve(values.from), channel, skipLogin: Boolean(values["skip-login"]), forceLogin: Boolean(values["force-login"]) },
      { platform: deps.platform, run: deps.run, ...(deps.uid === undefined ? {} : { uid: deps.uid }), log: deps.out },
    );
    deps.out(`ArmorHermes ${result.version} is installed${result.signedIn ? " and signed in" : " in monitor mode"}.`);
    return 0;
  } catch (error) {
    deps.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function uninstallCommand(argv: readonly string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: { purge: { type: "boolean" }, logout: { type: "boolean" } },
    strict: true,
  });
  try {
    await uninstallFromHome(
      { env: deps.env, purge: Boolean(values.purge), logout: Boolean(values.logout) },
      { platform: deps.platform, run: deps.run, ...(deps.uid === undefined ? {} : { uid: deps.uid }), ...(deps.logout ? { logout: deps.logout } : {}) },
    );
    deps.out(uninstalled(Boolean(values.purge), Boolean(values.logout)));
    return 0;
  } catch (error) {
    deps.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function serviceCommand(argv: readonly string[], deps: CliDeps): number {
  const action = argv[0];
  const service = { platform: deps.platform, paths: pathsOf(deps), run: deps.run, ...(deps.uid === undefined ? {} : { uid: deps.uid }) };
  switch (action) {
    case "install": {
      const unit = installService(service);
      deps.out(unit.kind === "manual" ? `systemd --user is not available; start the service with: ${unit.manual}` : `installed ${unit.file}`);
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
