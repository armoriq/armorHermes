// `armorhermes-service uninstall`: stop and remove the service, remove the Hermes plugin and the
// binaries, and keep the login and product data unless --logout / --purge is given. Under an org
// lock it changes nothing: only the admin can edit /etc/hermes.
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { profileName, removeProfile } from "@armoriq/sdk/dist/credentials.js";
import { resolveBackend } from "../daemon/auth.ts";
import { readConfig } from "../daemon/config.ts";
import type { Log } from "../core/types.ts";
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
  readonly logout?: (backend: string) => void;
}

const QUIET: Log = { info: () => {}, warn: () => {}, error: () => {} };

// A conservative text check so uninstall never edits a locked machine. org_lock.py writes the block
// form; the inline form is accepted too. A false positive only asks the user to call the admin.
export function orgLocked(env: Env): boolean {
  const dir = (env.HERMES_MANAGED_DIR ?? "").trim() || "/etc/hermes";
  let text: string;
  try {
    text = readFileSync(path.join(dir, "config.yaml"), "utf8");
  } catch {
    return false;
  }
  return /^\s*-\s*["']?armorhermes["']?\s*$/m.test(text) || /\[[^\]]*\barmorhermes\b[^\]]*\]/.test(text);
}

export function logoutProduct(backend: string): void {
  removeProfile(profileName(backend, PRODUCT));
}

export function uninstallFromHome(opts: UninstallOptions, deps: UninstallDeps): void {
  if (orgLocked(opts.env)) {
    throw new Error("ArmorHermes is locked by your organisation. Ask your admin to remove the ArmorHermes lock first. Nothing was changed.");
  }
  const paths = resolvePaths(opts.env);
  const config = readConfig(path.join(paths.stateDir, "config.json"), QUIET);
  const backend = resolveBackend(opts.env, config.backendUrl);

  uninstallService({ platform: deps.platform, paths, run: deps.run, ...(deps.uid === undefined ? {} : { uid: deps.uid }) });
  // A plugin that was never installed makes Hermes exit non-zero; the rest still has to go.
  deps.run(["hermes", "plugins", "remove", "armorhermes"]);
  if (opts.logout) (deps.logout ?? logoutProduct)(backend);
  if (existsSync(paths.binDir)) rmSync(paths.binDir, { recursive: true, force: true });
  if (opts.purge) rmSync(paths.stateDir, { recursive: true, force: true });
}
