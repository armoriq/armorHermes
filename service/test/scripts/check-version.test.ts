import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { versionProblems } from "../../../scripts/check-version.ts";

function repo(files: { plugin?: string; pkg?: string; changelog?: string; pyproject?: string; runtime?: string }): string {
  const root = mkdtempSync(path.join(tmpdir(), "armorhermes-version-"));
  // pyproject.toml and runtime.py follow plugin.yaml unless a test sets them.
  const base = files.plugin?.match(/version: "([^"]+)"/)?.[1] ?? "0.0.0";
  writeFileSync(path.join(root, "pyproject.toml"), files.pyproject ?? `[project]\nname = "armorhermes"\nversion = "${base}"\n`);
  mkdirSync(path.join(root, "armorhermes"), { recursive: true });
  writeFileSync(path.join(root, "armorhermes", "runtime.py"), files.runtime ?? `VERSION = "${base}"\n`);
  if (files.plugin !== undefined) {
    writeFileSync(path.join(root, "armorhermes", "plugin.yaml"), files.plugin);
  }
  if (files.pkg !== undefined) {
    mkdirSync(path.join(root, "service"), { recursive: true });
    writeFileSync(path.join(root, "service", "package.json"), files.pkg);
  }
  if (files.changelog !== undefined) writeFileSync(path.join(root, "CHANGELOG.md"), files.changelog);
  return root;
}

const plugin = (version: string) => `name: armorhermes\nversion: "${version}"\n`;
const pkg = (version: string) => `${JSON.stringify({ name: "@armorhermes/service", version }, null, 2)}\n`;

describe("versionProblems", () => {
  test("accepts a version that agrees in plugin.yaml, package.json and the CHANGELOG", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.3"), changelog: "# Changelog\n\n## [1.2.3]\n" });
    try {
      expect(versionProblems(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a plugin.yaml version that disagrees with package.json", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.4"), changelog: "# Changelog\n\n## [Unreleased]\n" });
    try {
      const problems = versionProblems(root);
      expect(problems.length).toBe(1);
      expect(problems[0]).toContain("1.2.3");
      expect(problems[0]).toContain("1.2.4");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a CHANGELOG top that disagrees with the package version", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.3"), changelog: "# Changelog\n\n## [1.2.2]\n" });
    try {
      const problems = versionProblems(root);
      expect(problems.length).toBe(1);
      expect(problems[0]).toContain("CHANGELOG");
      expect(problems[0]).toContain("1.2.2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("allows an unreleased changelog before the first release", () => {
    const root = repo({ plugin: plugin("0.1.0"), pkg: pkg("0.1.0"), changelog: "# Changelog\n\n## [Unreleased]\n\n### Added\n" });
    try {
      expect(versionProblems(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a missing file", () => {
    const root = repo({ plugin: plugin("1.2.3"), changelog: "# Changelog\n" });
    try {
      expect(versionProblems(root).join("\n")).toContain("service/package.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports pyproject.toml and runtime.py versions that disagree", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.3"), changelog: "## [Unreleased]\n", pyproject: '[project]\nversion = "1.2.0"\n', runtime: 'VERSION = "1.1.0"\n' });
    try {
      const problems = versionProblems(root).join("\n");
      expect(problems).toContain("pyproject.toml has 1.2.0");
      expect(problems).toContain("armorhermes/runtime.py has 1.1.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a release tag must be plain x.y.z and match the files", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.3"), changelog: "## [1.2.3]\n" });
    try {
      expect(versionProblems(root, "1.2.3")).toEqual([]);
      expect(versionProblems(root, "1.2.4").join("\n")).toContain("tag 1.2.4");
      expect(versionProblems(root, "1.2.3$(id)").join("\n")).toContain("x.y.z");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
