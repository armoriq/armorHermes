// Post-install probe: one real decision through the socket, with the reply checked against
// daemon.key. Used by the installer and `armorhermes-service check`.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

export interface CheckResult {
  readonly ok: boolean;
  readonly detail: string;
}

const TIMEOUT_MS = 10_000;
// Same limit and fallback as the server (daemon/server.ts): a binding path longer than sun_path
// is reached by basename from its directory.
const MAX_SOCKET_PATH_BYTES = 100;

function connectTo(socketPath: string) {
  if (Buffer.byteLength(socketPath) <= MAX_SOCKET_PATH_BYTES) return connect(socketPath);
  const cwd = process.cwd();
  process.chdir(path.dirname(socketPath));
  try {
    return connect(path.basename(socketPath));
  } finally {
    process.chdir(cwd);
  }
}

export function check(socketPath: string, opts: { timeoutMs?: number } = {}): Promise<CheckResult> {
  if (!existsSync(socketPath)) return Promise.resolve({ ok: false, detail: `the service is not running: no socket at ${socketPath}` });

  let key: Buffer;
  try {
    key = Buffer.from(readFileSync(path.join(path.dirname(socketPath), "daemon.key"), "utf8").trim(), "hex");
    if (key.length !== 32) throw new Error("invalid key");
  } catch {
    return Promise.resolve({ ok: false, detail: `the service is not running: cannot read daemon.key next to ${socketPath}` });
  }

  const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-check-"));
  const target = path.join(dir, "probe.txt");
  writeFileSync(target, "armorhermes check\n");
  const id = randomBytes(8).toString("hex");
  const request = {
    tool: "read_file",
    toolset: "",
    capability: "read",
    args: { path: target },
    ids: { session_id: "armorhermes-check", conversation_id: "armorhermes-check" },
    cwd: dir,
    workspace: dir,
  };

  return new Promise<CheckResult>((resolve) => {
    let settled = false;
    let data = "";
    const finish = (result: CheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, detail: `the service did not answer within ${opts.timeoutMs ?? TIMEOUT_MS} ms` }), opts.timeoutMs ?? TIMEOUT_MS);
    const sock = connectTo(socketPath);
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => (data += chunk));
    sock.on("error", (error) => finish({ ok: false, detail: `cannot reach the service at ${socketPath}: ${error.message}` }));
    sock.on("close", () => {
      const reply = parseReply(data, id, key);
      if (typeof reply === "string") return finish({ ok: false, detail: reply });
      if (reply.body.error !== undefined) return finish({ ok: false, detail: `the service answered an error: ${String(reply.body.error)}` });
      const verdict = reply.body.verdict;
      if (verdict === "allow") return finish({ ok: true, detail: "the service answered: allow" });
      if (verdict === "deny") return finish({ ok: true, detail: `the service answered: deny${typeof reply.body.message === "string" ? ` (${reply.body.message})` : ""}` });
      finish({ ok: false, detail: `the service answered an unknown verdict: ${JSON.stringify(verdict)}` });
    });
    sock.write(`${JSON.stringify({ ...request, v: 1, id, kind: "decide" })}\n`);
  });
}

function parseReply(data: string, id: string, key: Buffer): { body: Record<string, unknown> } | string {
  let reply: Record<string, unknown>;
  try {
    reply = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return "the service reply is not valid JSON";
  }
  if (reply.v !== 1 || typeof reply.body !== "string" || typeof reply.mac !== "string") return "the service reply is not signed";
  const expected = createHmac("sha256", key).update(`${reply.id as string}\n${reply.body}`).digest();
  const given = Buffer.from(reply.mac, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "the service reply is not signed by daemon.key";
  if (reply.id !== id) return "the service reply does not match the request";
  let body: unknown;
  try {
    body = JSON.parse(reply.body);
  } catch {
    return "the service answer is not valid JSON";
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "the service answer is not an object";
  return { body: body as Record<string, unknown> };
}
