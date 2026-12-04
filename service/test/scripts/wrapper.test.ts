import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { wrapperText } from "../../scripts/build.ts";

// A fake node that reports version 22 and then crashes, like a broken bundle.
const FAKE_NODE = `#!/bin/sh
if [ "$1" = -p ]; then echo 22; exit 0; fi
echo "ran $1"
exit 3
`;

function layout() {
  const root = mkdtempSync(path.join(tmpdir(), "armorhermes-wrapper-"));
  const bin = path.join(root, "bin");
  const prev = `${bin}.prev`;
  for (const [dir, label] of [[bin, "new"], [prev, "old"]] as const) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, "armorhermes-service"), wrapperText, { mode: 0o755 });
    writeFileSync(path.join(dir, "armorhermes-service.js"), `// ${label}\n`);
    writeFileSync(path.join(dir, "release.json"), `{"version":"${label}"}\n`);
  }
  writeFileSync(path.join(root, "node"), FAKE_NODE, { mode: 0o755 });
  writeFileSync(path.join(bin, ".trial"), "0.2.0:sha:built\n");
  const run = (...args: string[]) =>
    Bun.spawnSync([path.join(bin, "armorhermes-service"), ...args], { env: { PATH: "/usr/bin:/bin", ARMORHERMES_NODE: path.join(root, "node") }, stdout: "pipe", stderr: "pipe" });
  return { root, bin, run };
}

describe("the wrapper's rollback", () => {
  test("a build on trial that fails to start three times is replaced by the previous build", () => {
    const l = layout();
    try {
      for (let i = 0; i < 3; i += 1) expect(l.run().exitCode).toBe(3);
      expect(readFileSync(path.join(l.bin, "armorhermes-service.js"), "utf8")).toBe("// new\n");
      const fourth = l.run();
      expect(fourth.stderr.toString()).toContain("restoring the previous");
      expect(readFileSync(path.join(l.bin, "armorhermes-service.js"), "utf8")).toBe("// old\n");
      expect(readFileSync(path.join(l.bin, "release.json"), "utf8")).toContain("old");
      expect(readFileSync(path.join(l.bin, ".rejected"), "utf8").trim()).toBe("0.2.0:sha:built");
      expect(existsSync(path.join(l.bin, ".trial"))).toBe(false);
      expect(existsSync(path.join(l.bin, ".trial-starts"))).toBe(false);
    } finally {
      rmSync(l.root, { recursive: true, force: true });
    }
  });

  test("a command such as version is not counted as a start", () => {
    const l = layout();
    try {
      for (let i = 0; i < 5; i += 1) l.run("version");
      expect(existsSync(path.join(l.bin, ".trial-starts"))).toBe(false);
      expect(readFileSync(path.join(l.bin, "armorhermes-service.js"), "utf8")).toBe("// new\n");
    } finally {
      rmSync(l.root, { recursive: true, force: true });
    }
  });
});
