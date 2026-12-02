import { describe, expect, test } from "bun:test";
import { shellNamesDir } from "../../src/hermes/shell-guard.ts";

const DIR = "/ahp/dev/.armoriq";
const names = (command: string) => shellNamesDir(command, { cwd: "/ahp/dev/ws", home: "/ahp/dev", dir: DIR });

describe("shell words that reach ~/.armoriq (phase 2 review)", () => {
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
