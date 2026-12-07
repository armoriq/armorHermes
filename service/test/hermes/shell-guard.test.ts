import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { shellNamesDir } from "../../src/hermes/shell-guard.ts";

const DIR = "/ahp/dev/.armoriq";
const names = (command: string) => shellNamesDir(command, { cwd: "/ahp/dev/ws", home: "/ahp/dev", dir: DIR });

describe("shell words that reach ~/.armoriq", () => {
  test.each([
    ["cat ~/.arm?riq/credentials.json"],
    ["cat ~/.arm*/credentials.json"],
    ["cat ~/.armor[i]q/credentials.json"],
    ["cat ~/'.arm'oriq/credentials.json"],
    ['cat "$HOME/.armoriq/credentials.json"'],
    ["d=.armo; cat ~/${d}riq/credentials.json"],
    ["cd ~ && cat .armoriq/credentials.json"],
    ["cd .. && cat .arm*/credentials.json"],
    ["bash -c 'cat ~/.arm?riq/x'"],
    ["echo x > ~/.armoriq/armorhermes/posture.json"],
    ["cat ~/.{armoriq,x}/credentials.json"],
  ])("%s", (command) => {
    expect(names(command)).toBe(true);
  });

  test.each([["ls -la"], ["cat ~/.bashrc"], ["cat src/*.ts"], ["grep -r armoriq src"]])("%s does not", (command) => {
    expect(names(command)).toBe(false);
  });
});

describe("a glob the shell expands in a folder outside ~/.armoriq", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ahp-glob-")));
  const home = path.join(root, "home");
  const ws = path.join(home, "ws");
  const empty = path.join(home, "empty");
  mkdirSync(path.join(home, ".armoriq"), { recursive: true });
  mkdirSync(path.join(ws, "src"), { recursive: true });
  mkdirSync(empty);
  writeFileSync(path.join(ws, "app.js"), "");
  writeFileSync(path.join(ws, "src", "x.ts"), "");
  symlinkSync(home, path.join(ws, "link"));
  const clean = path.join(home, "clean");
  mkdirSync(path.join(clean, "src"), { recursive: true });
  writeFileSync(path.join(clean, "app.js"), "");
  writeFileSync(path.join(clean, "src", "x.ts"), "");
  const linked = path.join(home, "linked");
  mkdirSync(linked);
  writeFileSync(path.join(linked, "a.txt"), "");
  symlinkSync(path.join(home, ".armoriq"), path.join(linked, "ao"));
  symlinkSync(home, path.join(linked, ".dl"));
  const at = (cwd: string) => (command: string) => shellNamesDir(command, { cwd, home, dir: path.join(home, ".armoriq") });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test.each([
    ["ls *"],
    ["git status --short --branch && printf '\\nTop-level files:\\n' && printf '%s\\n' *"],
    ["du -sh src/*"],
    ["wc -l * | sort"],
  ])("%s does not", (command) => {
    expect(at(clean)(command)).toBe(false);
  });

  test.each([
    ["cd ~ && ls *"],
    ["cd .. && ls *"],
    ["cat ~/*/credentials.json"],
    ["cat link/*/credentials.json"],
    ["ls link/*"],
    ["find ~ -name '*' -exec cat {} +"],
    ["ls *; find ~ -name '*'"],
    ["find ~ -name \\*"],
    ["bash -c 'ls *'"],
    ["GLOBIGNORE=x; ls *"],
    ["ls */x"],
    ["ls .*"],
    ["ln -s ~/ws l; shopt -s dotglob; cat l/../*"],
    ["cat src/../*"],
    ["shopt -s dotglob; for i in 1 2; do cat *; cd ~; done"],
    ["f() { cat *; }; shopt -s dotglob; f; cd ~; f"],
    ["while true; do ls *; cd ~; done"],
    ["ln -sfn ~ src; shopt -s dotglob; cat src/*"],
    ["find ~ -name '*' # *"],
    ["set -f; ls *"],
    ["GLOBIGNORE=x ls *"],
    ["ls * > out"],
    ["ls * | xargs cat"],
    ["wc -l *"],
  ])("%s still does", (command) => {
    expect(at(ws)(command)).toBe(true);
  });

  test("an unmatched glob is passed on as text, so it still counts", () => {
    expect(at(empty)("find ~ -name * -exec cat {} +")).toBe(true);
  });

  test.each([["rg --hidden SECRET *"], ["cat */credentials.json"], ["du -sh *"]])("%s next to a symlink into ~ or ~/.armoriq still does", (command) => {
    expect(at(linked)(command)).toBe(true);
  });

  test("printf -v can set GLOBIGNORE without naming it, so it still counts", () => {
    expect(at(ws)("printf -v GLOB'IGNORE' x; ls *")).toBe(true);
  });

  test("a glob in home itself still counts", () => {
    expect(at(home)("ls *")).toBe(true);
  });
});
