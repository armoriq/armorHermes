// Bundles the service for Node 22+ with a small shell wrapper that finds Node and checks its version.
// Usage: bun scripts/build.ts [--out dist]
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const ROOT = path.resolve(import.meta.dir, "..");
export const BUNDLE = "armorhermes-service.js";
export const WRAPPER = "armorhermes-service";
export const MIN_NODE_MAJOR = 22;

export const wrapperText = `#!/bin/sh
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
node=\${ARMORHERMES_NODE:-node}
major=$("$node" -p 'process.versions.node.split(".")[0]' 2>/dev/null) || major=0
if [ "$major" -lt ${MIN_NODE_MAJOR} ] 2>/dev/null || [ "$major" = 0 ]; then
  echo "armorhermes-service: Node.js ${MIN_NODE_MAJOR} or later is required; set ARMORHERMES_NODE to its path" >&2
  exit 1
fi
exec "$node" "$dir/${BUNDLE}" "$@"
`;

export function build(out: string): void {
  mkdirSync(out, { recursive: true });
  const result = Bun.spawnSync([process.execPath, "build", path.join(ROOT, "src", "main.ts"), "--target=node", "--minify", "--outfile", path.join(out, BUNDLE)], { cwd: ROOT, stdout: "ignore", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`bun build exited with ${result.exitCode}`);
  const wrapper = path.join(out, WRAPPER);
  writeFileSync(wrapper, wrapperText, { mode: 0o755 });
  chmodSync(wrapper, 0o755);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: "string" } }, strict: true });
  const out = path.resolve(values.out ?? path.join(ROOT, "dist"));
  build(out);
  console.log(`built ${WRAPPER} in ${out}`);
}
