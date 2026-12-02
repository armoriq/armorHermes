import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpStatus, saveMcpStatus } from "../../src/daemon/mcp-status.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function file(): string {
  dir = mkdtempSync(join(tmpdir(), "ah-mcp-status-"));
  return join(dir, "mcp-status.json");
}

describe("MCP status file", () => {
  test("a missing file is empty", () => {
    expect(loadMcpStatus(file())).toEqual(new Map());
  });

  test("round-trips approvals and denials, sorted", async () => {
    const path = file();
    await saveMcpStatus(path, new Map([["zeta", "denied"], ["alpha", "approved"], ["beta", "pending"]]));
    expect(loadMcpStatus(path)).toEqual(new Map([["alpha", "approved"], ["beta", "pending"], ["zeta", "denied"]]));
    expect(JSON.parse(await Bun.file(path).text())).toEqual({ servers: { alpha: "approved", beta: "pending", zeta: "denied" } });
  });

  test("ignores unknown statuses and a malformed file", async () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ servers: { a: "approved", b: "exploded", c: 7 } }));
    expect(loadMcpStatus(path)).toEqual(new Map([["a", "approved"]]));
    writeFileSync(path, "{ nope");
    expect(loadMcpStatus(path)).toEqual(new Map());
  });
});
