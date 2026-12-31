// `armorhermes-service uninstall`: stop and remove the service, remove the Hermes plugin and the
// binaries, and keep the login and product data unless --logout / --purge is given. Under an org
// lock it changes nothing: only the admin can edit /etc/hermes.
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { resolveBackend } from "../daemon/auth.ts";
import { QUIET_LOG, readConfig } from "../daemon/config.ts";
import { resolvePaths, type Env } from "../paths.ts";
import { PRODUCT } from "./install.ts";
import { uninstallService, type Run } from "./service.ts";

export interface UninstallOptions {
  readonly env: Env;
  readonly purge: boolean;
  readonly logout: boolean;
}

export interface UninstallDeps {
  readonly platform: NodeJS.Platform;
  readonly run: Run;
  readonly uid?: number;
  readonly logout?: (backend: string) => void | Promise<void>;
}


const indent = (line: string) => line.length - line.trimStart().length;
const unquote = (item: string) => item.trim().replace(/^(["'])(.*)\1$/, "$2");

// The block-style YAML org_lock.py writes (PyYAML's indentless or indented lists) and the inline
// `[a, b]` form. Limitation: a minimal reader for one key, not a YAML parser; anchors and multi-line
// flow lists read as no lock, which only lets the uninstall run.
export function managedEnabled(text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, "").trimEnd());
  const start = lines.findIndex((line) => /^plugins:\s*$/.test(line));
  if (start < 0) return [];
  let child = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.trim() === "") continue;
    if (indent(line) === 0) break;
    if (child < 0) child = indent(line);
    if (indent(line) !== child) continue;
    const match = /^\s*enabled:\s*(.*)$/.exec(line);
    if (!match) continue;
    const rest = (match[1] ?? "").trim();
    if (rest.startsWith("[")) return rest.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
    const items: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const item = lines[j] as string;
      if (item.trim() === "") continue;
      const dash = /^\s*-\s+(.*)$/.exec(item);
      if (indent(item) < child || (indent(item) === child && !dash)) break;
      if (dash) items.push(unquote(dash[1] ?? ""));
    }
    return items;
  }
  return [];
}

// Uninstall never edits a locked machine: only the admin can change /etc/hermes.
export function orgLocked(env: Env): boolean {
  const dir = (env.HERMES_MANAGED_DIR ?? "").trim() || "/etc/hermes";
  try {
    return managedEnabled(readFileSync(path.join(dir, "config.yaml"), "utf8")).includes(PRODUCT);
  } catch {
    return false;
  }
}

// The root of the SDK is not on the plugin entry, and it is heavy, so it loads only here.
export async function logoutProduct(backend: string): Promise<void> {
  const { profileName, removeProfile } = await import("@armoriq/sdk");
  removeProfile(profileName(backend, PRODUCT));
}

export async function uninstallFromHome(opts: UninstallOptions, deps: UninstallDeps): Promise<void> {
  if (orgLocked(opts.env)) {
    throw new Error("ArmorHermes is locked by your organisation. Ask your admin to run the installer with --org-remove first. Nothing was changed.");
  }
  const paths = resolvePaths(opts.env);
  const config = readConfig(path.join(paths.stateDir, "config.json"), QUIET_LOG);
  const backend = resolveBackend(opts.env, config.backendUrl);
  const hermesHome = opts.env.HERMES_HOME?.trim() || path.join(paths.home, ".hermes");

  // The plugin goes first: a plugin left without its service fails closed and blocks every tool.
  // A plugin that was never installed makes Hermes exit non-zero; that is not a failure.
  const removed = deps.run(["hermes", "plugins", "remove", PRODUCT]);
  if (removed.code !== 0 && existsSync(path.join(hermesHome, "plugins", PRODUCT))) {
    throw new Error(`hermes plugins remove ${PRODUCT} failed${removed.output ? `: ${removed.output}` : ""}. Run it yourself, then uninstall again. Nothing was changed.`);
  }
  uninstallService({ platform: deps.platform, paths, run: deps.run, ...(deps.uid === undefined ? {} : { uid: deps.uid }) });
  if (opts.logout) await (deps.logout ?? logoutProduct)(backend);
  for (const dir of [paths.binDir, `${paths.binDir}.prev`]) rmSync(dir, { recursive: true, force: true });
  if (opts.purge) {
    rmSync(paths.stateDir, { recursive: true, force: true });
    rmSync(path.join(paths.home, ".armoriq", "reach", "v1", PRODUCT), { recursive: true, force: true });
  }
}
