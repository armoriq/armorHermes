import type { ArmorIQTelemetryRuntime, OtelSession, PolicyResult, SpanSink, TelemetryRuntimeOptions } from "@armoriq/sdk";
import { createHash } from "node:crypto";
import { redactText, sanitizeParams } from "../core/sanitize.ts";
import type { Decision, Login, TokenUsageEntry } from "../core/types.ts";
import { AGENT_ID } from "../intent/types.ts";
import type { TraceEvent } from "../hermes/trace-events.ts";
import { PRODUCT, type EvidenceDeps } from "./context.ts";
import { createTraceSpool, type ShipRound, type TraceSpool } from "./trace-spool.ts";

export type ModelCall = TokenUsageEntry & { readonly key: string; readonly at: number; readonly costUsd: number | null };

export type ToolSpan = {
  readonly sessionId: string;
  readonly callId: string;
  readonly tool: string;
  readonly args: unknown;
  readonly mcpServer: string | null;
};

export interface TracePump {
  readonly name: "traces";
  record(event: TraceEvent): void;
  // Consent was withdrawn: drop buffered events and close open turns. Their spans reach the
  // consent-checked sink, so nothing captured before is written or exported later.
  withdraw(): Promise<void>;
  start(): void;
  kick(): void;
  stop(): Promise<void>;
}

export type TracePumpOptions = {
  intervalMs?: number;
  stopDeadlineMs?: number;
  runtimeOptions?: Partial<TelemetryRuntimeOptions>;
  spool?: TraceSpool;
  // Telemetry is opt-in. The default is off, so a pump that is never wired ships nothing.
  telemetry?: () => boolean;
  // Test seam: a sanitizer that throws must withhold arguments, never export them raw.
  sanitize?: (value: unknown) => Record<string, unknown>;
  // Test seam for the SDK runtime.
  loadSdk?: () => Promise<unknown>;
  // A turn with no event for this long is closed, so a session that never ends does not hold a runtime.
  idleMs?: number;
};

const INTERVAL_MS = 5_000;
const MAX_BUFFERED = 5_000;
const STOP_DEADLINE_MS = 2_000;
const SHIP_DEADLINE_MS = 15_000;
// Long enough that one slow tool call does not split a turn's trace.
const IDLE_MS = 6 * 3600_000;

type Sdk = typeof import("@armoriq/sdk");
type Turn = { session: OtelSession; lastAt: number; seenAt: number };
type Shipper = { key: string; rt: ArmorIQTelemetryRuntime; turnRuntime: () => ArmorIQTelemetryRuntime };

const loginKey = (l: Login) => JSON.stringify([l.backend, l.apiKey]);

function policyResult(decision: Decision): PolicyResult {
  switch (decision.kind) {
    case "deny":
      return { decision: "block", policyReasonCode: decision.code, ...(decision.ruleId ? { ruleId: decision.ruleId } : {}) };
    case "hold":
      return { decision: "hold", policyReasonCode: "require_approval", ...(decision.ruleId ? { ruleId: decision.ruleId } : {}) };
    case "allow":
      return { decision: "allow", ...(decision.paramMismatch ? { policyReasonCode: "intent_param_mismatch" } : {}) };
    default: {
      const exhaustive: never = decision;
      return exhaustive;
    }
  }
}

function toolOperation(call: ToolSpan) {
  return call.mcpServer === null
    ? { category: "tool" as const }
    : { category: "mcp" as const, toolType: "mcp" as const, mcpServer: call.mcpServer };
}

// Arguments that hold prompt, reply or file text (a delegate_task goal, write_file content, a
// message) are sent as their size only, as is any string over SHORT_TEXT. Paths, names, flags and
// numbers stay, so a span still says what the tool did.
const TEXT_KEY = /content|text|message|prompt|goal|context|instruction|task|descr|title|choice|question|answer|query|code|diff|patch|body|summary|note|reason|data|string|input/i;
const SHORT_TEXT = 256;

export function spanArgs(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const shape = (v: unknown, textual: boolean): unknown => {
    if (typeof v === "string") return textual || v.length > SHORT_TEXT ? `[${v.length} chars]` : v;
    if (Array.isArray(v)) return v.map((item) => shape(item, textual));
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, textual || TEXT_KEY.test(k))]));
    return v;
  };
  return shape(value, false) as Record<string, unknown>;
}

// The cost is the SDK price table's estimate for these tokens, marked as such so the backend can
// tell it from a provider-reported cost. An unknown model sends no cost.
function modelValues(call: ModelCall): Record<string, unknown> {
  return {
    "gen_ai.usage.input_tokens": call.inputTokens,
    "gen_ai.usage.output_tokens": call.outputTokens,
    "gen_ai.usage.cache_read_tokens": call.cacheReadTokens,
    "gen_ai.usage.cache_write_tokens": call.cacheWriteTokens,
    ...(call.costUsd === null ? {} : { "gen_ai.usage.cost_usd": call.costUsd, "armoriq.cost.provenance": "estimated" }),
  };
}

// A root span per turn, each on its own runtime because OtelSession.close() closes its runtime.
// Turn runtimes write every span to the disk spool; one long-lived runtime per login ships it, so a
// daemon exit between a turn and its upload loses nothing.
export function createTracePump(deps: EvidenceDeps, options: TracePumpOptions = {}): TracePump {
  const { uploads, log } = deps;
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  const stopDeadlineMs = options.stopDeadlineMs ?? STOP_DEADLINE_MS;
  const spool = options.spool ?? createTraceSpool(deps.dataDir, log);
  const telemetry = options.telemetry ?? (() => false);
  const sanitize = options.sanitize ?? sanitizeParams;
  let buffer: TraceEvent[] = [];
  // Bumped by withdraw(). A runtime made before the bump never writes, even after a re-consent.
  let generation = 0;
  let dropped = 0;
  const turns = new Map<string, Turn>();
  let sdk: Sdk | null = null;
  let shipper: Shipper | null = null;
  let running: Promise<void> | null = null;
  let applying: Promise<Shipper | null> | null = null;
  let shipping: Promise<ShipRound> | null = null;
  let again = false;
  let noProxyLogged = false;
  let started = false;
  let stopping = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  function safeArgs(value: unknown): Record<string, unknown> {
    try {
      return spanArgs(sanitize(value));
    } catch {
      return {};
    }
  }

  function safeText(value: string): string {
    try {
      return redactText(value);
    } catch {
      return "";
    }
  }

  async function loadSdk(): Promise<Sdk> {
    sdk ??= (await (options.loadSdk ?? (() => import("@armoriq/sdk")))()) as Sdk;
    return sdk;
  }

  async function shipperFor(login: Login): Promise<Shipper | null> {
    const key = loginKey(login);
    if (shipper?.key === key) return shipper;
    if (shipper) await closeAll();
    // The lease request and the spans go to this origin, never to the login origin: the runtime sends
    // both to `backendEndpoint` unless it is given a proxy. With no proxy paired to this login, ship nothing.
    const proxy = uploads.edge(login).endpoints.proxy;
    if (!proxy) {
      if (!noProxyLogged) log.warn("traces: no ArmorIQ proxy is paired with this login, so no traces are sent", { backend: login.backend });
      noProxyLogged = true;
      return null;
    }
    const s = await loadSdk();
    // Turns share the lease the shipper fetched instead of each asking the backend.
    let stored: unknown = null;
    const leaseStore = {
      read: async () => stored,
      write: async (record: unknown) => void (stored = record),
    };
    // The sink is the last gate: a turn that closes after consent is withdrawn writes nothing,
    // and neither does one from before a withdrawal that closes after a later re-consent.
    const guardedSink = (born: number): SpanSink => ({
      write: async (batch) => {
        if (telemetry() && born === generation) await spool.sink.write(batch);
      },
    });
    const make = () =>
      new s.ArmorIQTelemetryRuntime({
        // The login origin keys the lease and the span spool, so batches already on disk keep their binding.
        backendEndpoint: login.backend,
        proxyEndpoint: proxy,
        apiKey: login.apiKey,
        client: uploads.client,
        sdkVersion: typeof s.VERSION === "string" ? s.VERSION : "unknown",
        options: { serviceName: PRODUCT },
        spanSink: guardedSink(generation),
        leaseStore,
        onReloginRequired: (event) => uploads.report(event.status, { error: "relogin_required" }, login),
        ...options.runtimeOptions,
      });
    shipper = { key, rt: make(), turnRuntime: make };
    return shipper;
  }

  // Local only: each open turn's spans land in the spool, nothing waits on the network.
  async function closeTurns(): Promise<void> {
    const open = [...turns.values()];
    turns.clear();
    await Promise.allSettled(open.map((t) => t.session.close({ status: "ok", taskOutcome: "unknown", endTime: new Date(t.lastAt) })));
  }

  async function closeIdle(): Promise<void> {
    const limit = Date.now() - (options.idleMs ?? IDLE_MS);
    for (const [sessionId, turn] of [...turns]) if (turn.seenAt < limit) await endTurn(sessionId, turn.lastAt);
  }

  async function closeAll(): Promise<void> {
    await closeTurns();
    const current = shipper;
    shipper = null;
    if (!current) return;
    if (telemetry()) await (shipping ?? spool.ship(current.rt, { deadlineMs: stopDeadlineMs })).catch(() => {});
    await current.rt.close().catch(() => {});
  }

  async function openTurn(sh: Shipper, login: Login, sessionId: string, at: number): Promise<Turn> {
    const s = await loadSdk();
    const session = new s.OtelSession(sh.turnRuntime(), { sessionId, agentId: AGENT_ID, userId: login.userId || null, root: { startTime: new Date(at) } });
    try {
      await session.refreshPolicy();
      await session.beginRoot({});
    } catch (error) {
      // A turn that never opened must not leak the runtime it was given.
      await session.close({ status: "error" }).catch(() => undefined);
      throw error;
    }
    const turn = { session, lastAt: at, seenAt: Date.now() };
    turns.set(sessionId, turn);
    return turn;
  }

  // Closing the session ends the root, closes its runtime and with it writes every span to the spool.
  async function endTurn(sessionId: string, at: number): Promise<void> {
    const turn = turns.get(sessionId);
    if (!turn) return;
    turns.delete(sessionId);
    await turn.session.close({ status: "ok", endTime: new Date(Math.max(at, turn.lastAt)) });
  }

  async function turnFor(sh: Shipper, login: Login, sessionId: string, at: number): Promise<Turn> {
    const turn = turns.get(sessionId) ?? (await openTurn(sh, login, sessionId, at));
    turn.lastAt = Math.max(turn.lastAt, at);
    turn.seenAt = Date.now();
    return turn;
  }

  async function apply(sh: Shipper, login: Login, e: TraceEvent): Promise<void> {
    switch (e.kind) {
      case "turn_start":
        await endTurn(e.sessionId, e.at);
        await openTurn(sh, login, e.sessionId, e.at);
        return;
      case "decision": {
        const turn = await turnFor(sh, login, e.call.sessionId, e.at);
        await turn.session.recordPolicy(
          { toolName: e.call.tool, toolCallId: e.call.callId, arguments: safeArgs(e.call.args), operation: toolOperation(e.call) },
          policyResult(e.decision),
          { endTime: new Date(e.at) },
        );
        return;
      }
      case "tool": {
        const turn = await turnFor(sh, login, e.call.sessionId, e.at);
        await turn.session.recordTool(
          { toolName: e.call.tool, toolCallId: e.call.callId, arguments: safeArgs(e.call.args), operation: toolOperation(e.call) },
          {
            outcome: e.ok ? "success" : "error",
            stdoutBytes: e.outputBytes,
            ...(e.durationMs === null ? {} : { durationMs: e.durationMs }),
          },
          { endTime: new Date(e.at) },
        );
        return;
      }
      case "model": {
        const last = e.calls.reduce((n, c) => Math.max(n, c.at), 0);
        if (!last) return;
        const turn = await turnFor(sh, login, e.sessionId, last);
        // Same span id as the SDK's recordUsageCallSpans, so a resent call replaces its span.
        for (const call of e.calls) {
          const spanId = createHash("sha256").update(call.key).digest("hex").slice(0, 16);
          await turn.session.recordModel(call.model, modelValues(call), { endTime: new Date(call.at) }, { spanId });
        }
        return;
      }
      case "model_error": {
        const turn = await turnFor(sh, login, e.sessionId, e.at);
        const handle = await turn.session.beginModel(e.model);
        await turn.session.endModel(handle, {}, { type: "api_request_error", reason: safeText(e.reason) }, "error");
        return;
      }
      case "subagent": {
        const turn = await turnFor(sh, login, e.parentSessionId, e.at);
        const complete = e.status !== "started";
        await turn.session.recordOperation(
          {
            category: "delegation",
            name: complete ? "delegation.complete" : "delegation.wait",
            delegationId: e.childSessionId,
            ...(complete
              ? { operationOutcome: e.status === "completed" ? ("success" as const) : ("failed" as const) }
              : { delegationOutcome: "pending" as const }),
          },
          { endTime: new Date(e.at), ...(e.durationMs === null ? {} : { durationMs: e.durationMs }) },
        );
        return;
      }
      case "turn_end":
        await endTurn(e.sessionId, e.at);
        return;
      default: {
        const exhaustive: never = e;
        void exhaustive;
      }
    }
  }

  async function applyBuffered(): Promise<Shipper | null> {
    const login = telemetry() ? uploads.login() : null;
    if (!login) {
      buffer = [];
      return null;
    }
    const sh = await shipperFor(login);
    if (!sh) {
      buffer = [];
      return null;
    }
    const events = buffer;
    buffer = [];
    if (dropped) {
      log.warn("traces: buffer full, events dropped", { dropped });
      dropped = 0;
    }
    for (const e of events) {
      try {
        await apply(sh, login, e);
      } catch (err) {
        log.warn("traces: event not recorded", { kind: e.kind, error: String(err) });
      }
    }
    return sh;
  }

  async function pass(): Promise<void> {
    applying = applyBuffered();
    const sh = await applying.finally(() => (applying = null));
    await closeIdle().catch((err) => log.warn("traces: idle turn not closed", { error: String(err) }));
    if (!sh || stopping || !telemetry()) return;
    const allowed = () => {
      const now = uploads.login();
      return telemetry() && now !== null && loginKey(now) === sh.key;
    };
    shipping = spool.ship(sh.rt, { deadlineMs: SHIP_DEADLINE_MS, allowed });
    const round = await shipping.finally(() => (shipping = null));
    if (round.failed) log.warn("traces: spool ship incomplete", round);
    if (round.more) again = true;
  }

  function run(): Promise<void> {
    if (stopping) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await pass();
        } catch (err) {
          log.warn("traces: pass failed", { error: String(err) });
        }
      } while (again && !stopping);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    name: "traces",
    start() {
      if (started) return;
      started = true;
      timer = setInterval(() => void run(), intervalMs);
      timer.unref?.();
      void run();
    },
    kick() {
      if (started) void run();
    },
    async withdraw() {
      generation += 1;
      buffer = [];
      dropped = 0;
      await Promise.all([applying?.catch(() => null), running?.catch(() => undefined)]);
      // With consent off, closeAll neither writes nor ships: the turns close into the guarded
      // sink and the shipper's runtime is closed, so the next consent starts from nothing.
      await closeAll();
    },
    record(event) {
      if (stopped || !telemetry()) return;
      if (buffer.length >= MAX_BUFFERED) dropped += 1;
      else buffer.push(event);
    },
    async stop() {
      if (stopping) return;
      stopping = true;
      if (timer) clearInterval(timer);
      timer = null;
      // Spans reach the spool before anything waits on the network, so a slow backend at
      // shutdown costs only the final upload, which the next daemon retries from disk.
      const work = (async () => {
        await applying?.catch(() => null);
        await applyBuffered().catch(() => null);
        stopped = true;
        await closeAll();
      })();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([work, new Promise<void>((resolve) => (deadline = setTimeout(resolve, stopDeadlineMs * 2)))]);
      stopped = true;
      clearTimeout(deadline);
    },
  };
}
