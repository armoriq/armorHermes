// Fails when the plugin, the service and the changelog disagree about the version.
// Usage: bun scripts/check-version.ts [root]
// Exit 0: one version. Exit 1: mismatch or a missing file.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const PLUGIN = "armorhermes/plugin.yaml";
const PACKAGE = "service/package.json";
const CHANGELOG = "CHANGELOG.md";

function read(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function pluginVersion(root: string): string | null {
  const text = read(path.join(root, PLUGIN));
  const match = text?.match(/^version:\s*["']?([^"'\s#]+)["']?\s*$/m);
  return match?.[1] ?? null;
}

function packageVersion(root: string): string | null {
  const text = read(path.join(root, PACKAGE));
  if (text === null) return null;
  try {
    const version = (JSON.parse(text) as { version?: unknown }).version;
    return typeof version === "string" && version !== "" ? version : null;
  } catch {
    return null;
  }
}

// The first released heading. [Unreleased] is skipped: before the first release there is no version
// to compare, and the release workflow requires a matching heading when a tag is cut.
function changelogVersion(root: string): string | null | "missing" {
  const text = read(path.join(root, CHANGELOG));
  if (text === null) return "missing";
  for (const match of text.matchAll(/^##\s+\[([^\]]+)\]/gm)) {
    const version = match[1]?.trim();
    if (version !== undefined && version !== "" && version.toLowerCase() !== "unreleased") return version;
  }
  return null;
}

export function versionProblems(root: string): string[] {
  const problems: string[] = [];
  const plugin = pluginVersion(root);
  const pkg = packageVersion(root);
  if (plugin === null) problems.push(`${PLUGIN}: missing or has no version`);
  if (pkg === null) problems.push(`${PACKAGE}: missing or has no version`);
  if (plugin !== null && pkg !== null && plugin !== pkg) {
    problems.push(`version mismatch: ${PLUGIN} has ${plugin}, ${PACKAGE} has ${pkg}`);
  }
  const changelog = changelogVersion(root);
  if (changelog === "missing") problems.push(`${CHANGELOG}: missing`);
  const version = pkg ?? plugin;
  if (typeof changelog === "string" && version !== null && changelog !== version) {
    problems.push(`version mismatch: ${CHANGELOG} top is ${changelog}, expected ${version}`);
  }
  return problems;
}

if (import.meta.main) {
  const root = path.resolve(process.argv[2] ?? path.join(import.meta.dir, ".."));
  const problems = versionProblems(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-version: ${problem}`);
    process.exit(1);
  }
  console.log(`check-version: ${pluginVersion(root)}`);
}
