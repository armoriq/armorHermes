import { createHmac, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import type { Log } from "../core/types.ts";
import type { Paths } from "../paths.ts";
import { acquireInstanceLock, takeOver } from "./lock.ts";
import { ensurePrivateDir, loadOrCreateKey, writeInstallMarker } from "./state.ts";

export const PROTOCOL_VERSION = 1;
const MAX_REQUEST_BYTES = 1 << 20;
const MAX_BIND_PATH_BYTES = 100;
const REQUEST_ID = /^[0-9a-f]{1,64}$/;
const SHUTDOWN_BUDGET_MS = 5_000;
export const IDLE_MS = 10_000;
export const MAX_CONNECTIONS = 64;

// `signed` is true when the request carries a valid MAC from the plugin (required for `command`,
// optional elsewhere: the banner's org claim counts only when signed).
export type Handler = (body: Readonly<Record<string, unknown>>, meta: { readonly signed: boolean }) => Promise<Record<string, unknown>>;
export type Handlers = Readonly<Partial<Record<string, Handler>>>;

export interface ServerOptions {
  readonly paths: Paths;
  readonly handlers: Handlers;
  readonly log: Log;
  readonly version: string;
}

export interface RunningServer {
  readonly key: Buffer;
  stop(): Promise<void>;
}

export class AlreadyRunning extends Error {}

export async function answerWithin<T>(work: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback()), ms)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

type Parsed = { id: string; kind: string; body: Readonly<Record<string, unknown>> };

function parseRequest(line: string): Parsed | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (body.v !== PROTOCOL_VERSION || typeof body.id !== "string" || !REQUEST_ID.test(body.id) || typeof body.kind !== "string") return null;
  return { id: body.id, kind: body.kind, body };
}

// `command` changes policy, so only the plugin, which holds daemon.key, may send it.
const SIGNED_KINDS: ReadonlySet<string> = new Set(["command"]);

export function requestMac(key: Buffer, id: string, kind: string, body: Readonly<Record<string, unknown>>): string {
  const ids = typeof body.ids === "object" && body.ids !== null ? (body.ids as Record<string, unknown>) : {};
  const field = (value: unknown): string => (typeof value === "string" ? value : "");
  const fields = ["request", id, kind, field(body.text), field(ids.session_id), field(ids.conversation_id)];
  if (kind === "banner") {
    const org = typeof body.org === "object" && body.org !== null ? (body.org as Record<string, unknown>) : {};
    fields.push(org.locked === true ? "locked" : "", org.telemetry === true ? "telemetry" : "");
  }
  const data = (typeof body.data === "object" && body.data !== null ? body.data : {}) as Record<string, unknown>;
  if (kind === "event") fields.push(field(body.event), field(data.session_id), field(data.turn_id), field(data.request_sha256));
  const message = JSON.stringify(fields);
  return createHmac("sha256", key).update(message).digest("hex");
}

function signedByPlugin(key: Buffer, request: Parsed): boolean {
  const auth = request.body.auth;
  if (typeof auth !== "string" || !/^[0-9a-f]{64}$/.test(auth)) return false;
  return timingSafeEqual(Buffer.from(auth, "hex"), Buffer.from(requestMac(key, request.id, request.kind, request.body), "hex"));
}

export function signReply(key: Buffer, id: string, reply: Record<string, unknown>): string {
  const body = JSON.stringify(reply);
  const mac = createHmac("sha256", key).update(`${id}\n${body}`).digest("hex");
  return `${JSON.stringify({ v: PROTOCOL_VERSION, id, body, mac })}\n`;
}

function removeQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {}
}

function listen(socketPath: string, onConnection: (socket: Socket) => void): Promise<Server> {
  removeQuietly(socketPath);
  return new Promise((resolve, reject) => {
    const server = createServer(onConnection);
    server.once("error", reject);
    const ready = () => {
      try {
        chmodSync(socketPath, 0o600);
        resolve(server);
      } catch (error) {
        server.close();
        reject(error);
      }
    };
    if (Buffer.byteLength(socketPath) <= MAX_BIND_PATH_BYTES) return void server.listen(socketPath, ready);
    const cwd = process.cwd();
    process.chdir(path.dirname(socketPath));
    try {
      server.listen(path.basename(socketPath), ready);
    } finally {
      process.chdir(cwd);
    }
  });
}

const PROBE_MS = 1_000;
const YOUNG_LOCK_MS = 15_000;

function lockAge(file: string): number {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function readLock(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function answers(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = connect(socketPath);
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(PROBE_MS, () => done(false));
    sock.once("connect", () => done(true));
    sock.on("error", () => done(false));
  });
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const { paths, handlers, log } = options;
  ensurePrivateDir(paths.stateDir);
  ensurePrivateDir(path.dirname(paths.socket));
  let lock = acquireInstanceLock(paths.lock);
  if (!lock && lockAge(paths.lock) > YOUNG_LOCK_MS && !(await answers(paths.socket))) {
    const seen = readLock(paths.lock);
    log.warn("the instance lock names a live process but no service answers; taking the lock over", { lock: paths.lock });
    if (seen !== null && takeOver(paths.lock, seen)) lock = acquireInstanceLock(paths.lock);
  }
  if (!lock) throw new AlreadyRunning(`another ArmorHermes service holds ${paths.lock}`);
  let server: Server;
  let key: Buffer;
  try {
    key = loadOrCreateKey(paths);
    writeInstallMarker(paths, options.version);
    server = await listen(paths.socket, (socket) => serve(socket));
  } catch (error) {
    lock.release();
    throw error;
  }
  const inflight = new Set<Promise<void>>();
  const connections = new Set<Socket>();

  async function answer(request: Parsed): Promise<string> {
    const handler = handlers[request.kind];
    if (!handler) return signReply(key, request.id, { error: "unknown request kind" });
    const signed = signedByPlugin(key, request);
    if (SIGNED_KINDS.has(request.kind) && !signed) return signReply(key, request.id, { error: "the command request is not signed by the plugin" });
    try {
      return signReply(key, request.id, await handler(request.body, { signed }));
    } catch (error) {
      log.error("request failed", { kind: request.kind, error: String(error) });
      return signReply(key, request.id, { error: "the service could not answer" });
    }
  }

  function serve(socket: Socket): void {
    if (connections.size >= MAX_CONNECTIONS) return void socket.destroy();
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    const chunks: Buffer[] = [];
    let size = 0;
    let taken = false;
    socket.on("data", (chunk: Buffer) => {
      if (taken) return;
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) return void socket.destroy();
      chunks.push(chunk);
      const nl = chunk.indexOf(0x0a);
      if (nl < 0) return;
      taken = true;
      const buffered = Buffer.concat(chunks);
      const request = parseRequest(buffered.subarray(0, buffered.indexOf(0x0a)).toString("utf8"));
      if (!request) {
        log.warn("rejected a malformed request");
        return void socket.end();
      }
      const done = answer(request).then((line) => {
        if (!socket.destroyed) socket.end(line);
      });
      inflight.add(done);
      void done.finally(() => inflight.delete(done));
    });
  }

  log.info("ArmorHermes service started", { pid: process.pid, socket: paths.socket });
  let stopping: Promise<void> | null = null;
  return {
    key,
    stop: () =>
      (stopping ??= (async () => {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.allSettled([...inflight]), new Promise((resolve) => (timer = setTimeout(resolve, SHUTDOWN_BUDGET_MS)))]);
        clearTimeout(timer);
        for (const socket of connections) socket.destroy();
        await closed;
        removeQuietly(paths.socket);
        lock.release();
        log.info("ArmorHermes service stopped");
      })()),
  };
}
