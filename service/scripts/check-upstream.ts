// Reports copied files that changed upstream since they were copied into service/.
// Usage: bun scripts/check-upstream.ts --clones <dir holding a clone of each upstream repo, named as on GitHub>
// Exit 0: in sync. Exit 1: upstream moved. Exit 2: bad manifest or clone.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseUpstream, type UpstreamFile } from "./upstream.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function git(clone: string, ...args: string[]): string | null {
  const r = spawnSync("git", ["-C", clone, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

const { values } = parseArgs({ options: { clones: { type: "string" } }, strict: true });
if (!values.clones) fail("pass --clones <dir>; run git fetch in each clone first");
const manifest = path.join(import.meta.dir, "..", "UPSTREAM.md");
let files: UpstreamFile[];
try {
  files = parseUpstream(readFileSync(manifest, "utf8"));
} catch (error) {
  fail(`${manifest}: ${String(error)}`);
}

let moved = 0;
for (const file of files) {
  const clone = path.join(values.clones, file.repo.split("/").pop() ?? file.repo);
  if (git(clone, "rev-parse", "--verify", "--quiet", `origin/${file.ref}`) === null) fail(`${clone}: no origin/${file.ref}; is it a clone of ${file.repo}?`);
  const blob = git(clone, "rev-parse", `origin/${file.ref}:${file.upstream}`);
  if (blob === file.blob) continue;
  moved += 1;
  if (blob === null) console.log(`removed upstream: ${file.repo} ${file.upstream} (copied as ${file.local})`);
  else console.log(`changed upstream: ${file.repo} ${file.upstream} (copied as ${file.local}); review with: git -C ${clone} diff ${file.blob} ${blob}`);
}
if (moved > 0) {
  console.log(`${moved} file(s) moved upstream; port the change by hand and update UPSTREAM.md.`);
  process.exit(1);
}
console.log(`service/ is in sync with upstream (${files.length} files).`);
