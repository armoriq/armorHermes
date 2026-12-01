import { describe, expect, test } from "bun:test";
import { parseUpstream } from "../scripts/upstream.ts";

const HEADER = "| Repo | Ref | Commit | Upstream | Local | Blob |\n|---|---|---|---|---|---|\n";
const ROW = "| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/sanitize.ts` | `src/core/sanitize.ts` | 7029644 |";

describe("parseUpstream", () => {
  test("reads each copied file from the table", () => {
    expect(parseUpstream(`# Upstream\n\nIntro.\n\n${HEADER}${ROW}\n`)).toEqual([
      { repo: "armoriq/armorAntigravity", ref: "dev", commit: "24d00f6", upstream: "packages/core/src/sanitize.ts", local: "src/core/sanitize.ts", blob: "7029644" },
    ]);
  });

  test("an empty table is valid", () => {
    expect(parseUpstream(`# Upstream\n\n${HEADER}`)).toEqual([]);
  });

  test("a row with a missing cell is an error, not a skipped file", () => {
    expect(() => parseUpstream(`${HEADER}| armoriq/armorAntigravity | dev | 24d00f6 | \`a.ts\` | \`b.ts\` |  |\n`)).toThrow("row 1");
  });

  test("no table is an error", () => {
    expect(() => parseUpstream("# Upstream\n")).toThrow("table");
  });
});
