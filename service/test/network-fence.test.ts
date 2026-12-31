import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SRC = path.join(import.meta.dir, "..", "src");

// ArmorIQ calls go through the SDK's edge. The other requests are the anonymous ping, the GitHub
// release check, and the local socket between the plugin and the service.
const FETCHES = new Set(["reach/ping.ts", "daemon/update.ts", "service.ts"]);
const SOCKETS = new Set(["daemon/server.ts", "cli/check.ts"]);

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name: name.split(path.sep).join("/"), text: readFileSync(path.join(SRC, name), "utf8") }));

const offenders = (pattern: RegExp, allowed: ReadonlySet<string>) => sources.filter((s) => !allowed.has(s.name) && pattern.test(s.text)).map((s) => s.name);

test("only the ping and the updater call fetch", () => {
  expect(offenders(/\bfetch\(/, FETCHES)).toEqual([]);
});

test("no module opens its own connection", () => {
  expect(offenders(/["'`](?:node:)?(?:https?|http2|tls|dgram|axios|undici)["'`]/, new Set())).toEqual([]);
  expect(offenders(/["'`](?:node:)?net["'`]/, SOCKETS)).toEqual([]);
});

test("the SDK root, which loads OpenTelemetry, is never a static import", () => {
  expect(offenders(/^import (?!type )[^;]*from "@armoriq\/sdk";/m, new Set())).toEqual([]);
});
