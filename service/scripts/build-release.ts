// Builds the release the installer downloads: one platform-independent armorhermes-<version>.tar.gz
// holding the wrapper, the Node bundle and release.json, plus SHA256SUMS over every archive in --out.
// Usage: bun scripts/build-release.ts --version <x.y.z> --plugin-sha <40-hex> [--out dist/release]
// The release workflow then signs SHA256SUMS (scripts/sign-release.ts). To install a local build, sign
// it with a key of your own and give the installer that key's public half:
//   ARMORHERMES_RELEASE_SIGNING_KEY="$(cat my.pem)" bun scripts/sign-release.ts --dir dist/release
//   ARMORHERMES_RELEASE_URL="file://$PWD/service/dist/release" ARMORHERMES_RELEASE_PUBKEY="$(cat my.pub)" \
//     bash installer/install_armorhermes.sh
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { build, BUNDLE, MIN_NODE_MAJOR, WRAPPER } from "./build.ts";

const ROOT = path.resolve(import.meta.dir, "..");
// The org lock runs under sudo; it travels in the archive so SHA256SUMS covers it too.
const ORG_LOCK = path.resolve(ROOT, "..", "installer", "org_lock.py");
const PLUGIN_SHA = /^[0-9a-f]{40}$/;

export interface BuildReleaseOptions {
  readonly out: string;
  readonly version: string;
  readonly pluginSha: string;
}

export interface BuildReleaseResult {
  readonly archive: string;
  readonly sums: string;
}

// The release.json the service reads after unpacking. schemaVersion lets a later installer refuse a
// layout it does not understand instead of guessing.
export function releaseManifest(version: string, pluginSha: string, builtAt: string = new Date().toISOString()) {
  return { schemaVersion: 1, version, pluginSha, nodeMin: MIN_NODE_MAJOR, builtAt };
}

export function buildRelease(opts: BuildReleaseOptions): BuildReleaseResult {
  const version = opts.version.trim();
  if (version === "") throw new Error("version must be a non-empty string");
  if (!PLUGIN_SHA.test(opts.pluginSha)) {
    throw new Error(`pluginSha must be a 40-character hex commit SHA, got ${JSON.stringify(opts.pluginSha)}`);
  }
  const out = path.resolve(opts.out);
  mkdirSync(out, { recursive: true });

  const stage = path.join(out, `.stage-${process.pid}-${Date.now()}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  try {
    build(stage);
    writeFileSync(path.join(stage, "release.json"), `${JSON.stringify(releaseManifest(version, opts.pluginSha), null, 2)}\n`);
    if (!existsSync(ORG_LOCK)) throw new Error(`installer/org_lock.py is missing from ${path.dirname(ORG_LOCK)}`);
    copyFileSync(ORG_LOCK, path.join(stage, "org_lock.py"));
    const archive = path.join(out, `armorhermes-${version}.tar.gz`);
    run(["tar", "-czf", archive, "-C", stage, WRAPPER, BUNDLE, "release.json", "org_lock.py"]);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  const archives = readdirSync(out)
    .filter((file) => /^armorhermes-.+\.tar\.gz$/.test(file))
    .sort();
  if (archives.length === 0) throw new Error(`no archives in ${out}`);
  const sumsText = archives
    .map((file) => `${createHash("sha256").update(readFileSync(path.join(out, file))).digest("hex")}  ${file}\n`)
    .join("");
  const sums = path.join(out, "SHA256SUMS");
  writeFileSync(sums, sumsText);
  return { archive: path.join(out, `armorhermes-${version}.tar.gz`), sums };
}

function run(cmd: string[]): void {
  const result = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited with ${result.exitCode}`);
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: { version: { type: "string" }, "plugin-sha": { type: "string" }, out: { type: "string" } },
      strict: true,
    });
    if (!values.version) throw new Error("pass --version <x.y.z>");
    if (!values["plugin-sha"]) throw new Error("pass --plugin-sha <40-hex commit>");
    const out = path.resolve(values.out ?? path.join(ROOT, "dist", "release"));
    const built = buildRelease({ out, version: values.version, pluginSha: values["plugin-sha"] });
    console.log(`built ${built.archive}`);
    process.stdout.write(readFileSync(built.sums, "utf8"));
  } catch (error) {
    console.error(`build-release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
