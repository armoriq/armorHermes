import {
  bucketByHour,
  callKey,
  changedBuckets,
  entriesDigest,
  hourKey,
  packBatches,
  splitParts,
  toParts,
  toSnapshots,
  type UsageSnapshot,
} from "../core/usage.ts";
import type { Login, StepUsage } from "../core/types.ts";
import type { EvidenceDeps } from "./context.ts";
import { PRODUCT } from "./context.ts";
import {
  acknowledge,
  allocateRevision,
  clearQueue,
  createUsageClient,
  enqueueBatches,
  isFenced,
  mergeSteps,
  newBatchId,
  queuedBatches,
  queueLockPath,
  refuse,
  scopeDir,
  sentCallsIn,
  setAside,
  setGeneration,
  settle,
  storedGeneration,
  storedSessionIds,
  updateSession,
  type QueuedBatch,
  type SessionState,
  type UsageBatch,
  type UsageClient,
  type UsageResult,
} from "./backend-usage.ts";
import { tryLock } from "../core/shared-lock.ts";

export interface UsagePump {
  readonly name: "usage";
  record(step: StepUsage): void;
  // History rows from part 6 travel the same path; their keys are already unique.
  // True once the steps are saved on disk; false when consent is off or the save failed.
  backfill(steps: readonly StepUsage[]): Promise<boolean>;
  // Consent was withdrawn: drop everything held in memory and wait for a save already running,
  // so the caller can delete the files after it and nothing recreates them.
  withdraw(): Promise<void>;
  turnStarted(sessionId: string, turnId: string, at: number): void;
  turnEnded(sessionId: string, turnId: string, at: number): void;
  // Terminal lifecycle: start() once, stop() once. A stopped pump never starts again.
  start(): void;
  kick(): void;
  stop(): Promise<void>;
}

export type UsagePumpOptions = {
  intervalMs?: number;
  persistDelayMs?: number;
  client?: (login: Login) => Promise<UsageClient>;
  // Telemetry is opt-in. The default is off, so a pump that is never wired shares nothing.
  telemetry?: () => boolean;
};

type Sample = { turnId: string; startedAtMs: number; durationMs: number };

type DirState = {
  steps: StepUsage[];
  starts: Map<string, number>;
  samples: Map<string, Sample[]>;
  sentLatency: Map<string, string>;
  dirty: Set<string>;
};

export type Outcome =
  | { kind: "drained" }
  | { kind: "busy" }
  | { kind: "fenced" }
  | { kind: "idle" }
  | { kind: "kept"; retryAfterMs?: number; reason: string }
  | { kind: "relogin"; reason: string };

const INTERVAL_MS = 60_000;
const PERSIST_DELAY_MS = 1_000;
const BACKOFF_MIN_MS = 5_000;
const BACKOFF_MAX_MS = 10 * 60_000;
const SESSION_MAX_AGE_MS = 30 * 24 * 3600_000;
const MAX_STARTS = 512;
const MAX_SAMPLES = 500;
const MAX_SENT_LATENCY = 2_000;
const STOP_WAIT_MS = 2_000;

const loginKey = (l: Login) => JSON.stringify([l.backend, l.apiKey, l.userId, l.deviceId]);

function failureOutcome(r: Extract<UsageResult<unknown>, { ok: false }>): Outcome {
  if (r.relogin) return { kind: "relogin", reason: r.reason };
  return { kind: "kept", reason: r.reason, ...(r.retryAfterMs === undefined ? {} : { retryAfterMs: r.retryAfterMs }) };
}

async function queuedFor(dir: string, generation: string, sessionId: string) {
  const known: Record<string, string> = {};
  const calls = new Set<string>();
  for (const { batch } of await queuedBatches(dir)) {
    if (batch.generation !== generation) continue;
    for (const s of batch.snapshots) if (s.sessionId === sessionId) known[hourKey(s)] = entriesDigest(s.entries);
    for (const c of batch.calls) if (c.sessionId === sessionId) for (const r of c.records) calls.add(r.key);
  }
  return { known, calls };
}

// Every 60 s and on kick() (turn end): changed session-hours and new calls -> batches.
// 409 generation -> reinitialize and capture again. Only the current login's directory is touched.
export function createUsagePump(deps: EvidenceDeps, options: UsagePumpOptions = {}): UsagePump {
  const { uploads, log } = deps;
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  const persistDelayMs = options.persistDelayMs ?? PERSIST_DELAY_MS;
  const makeClient = options.client ?? ((login: Login) => createUsageClient(login, uploads));
  const telemetry = options.telemetry ?? (() => false);

  const states = new Map<string, DirState>();
  const restored = new Set<string>();
  let clientCache: { key: string; value: UsageClient } | null = null;
  let failures = 0;
  let running: Promise<void> | null = null;
  let again = false;
  let started = false;
  let stopped = false;
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  const stateOf = (dir: string): DirState => {
    let state = states.get(dir);
    if (!state) states.set(dir, (state = { steps: [], starts: new Map(), samples: new Map(), sentLatency: new Map(), dirty: new Set() }));
    return state;
  };

  const current = (): { login: Login; dir: string } | null => {
    if (stopped) return null;
    const login = uploads.login();
    if (!login || !telemetry()) return null;
    return { login, dir: scopeDir(deps.dataDir, login) };
  };

  const markDirty = (dir: string, sessionId: string) => stateOf(dir).dirty.add(sessionId);

  // Serialized so stop() can wait for a save that already took the pending steps.
  let persisting: Promise<void> = Promise.resolve();
  function persist(): Promise<void> {
    persisting = persisting.then(persistNow, persistNow);
    return persisting;
  }

  // Bumped by withdraw(). Work started before the bump writes nothing once it resumes, even if
  // consent was given again meanwhile: the service deletes the files after a withdrawal.
  let generation = 0;

  async function persistNow(): Promise<void> {
    const born = generation;
    for (const [dir, state] of states) {
      const taken = state.steps;
      state.steps = [];
      // Consent was withdrawn before this deferred write: drop the steps, never write them.
      if (!telemetry()) continue;
      const bySession = new Map<string, StepUsage[]>();
      for (const step of taken) {
        const list = bySession.get(step.sessionId);
        if (list) list.push(step);
        else bySession.set(step.sessionId, [step]);
      }
      for (const [sessionId, steps] of bySession) {
        if (born !== generation || !telemetry()) break;
        try {
          await updateSession(dir, sessionId, async (s) => [mergeSteps(s, steps), undefined]);
          markDirty(dir, sessionId);
        } catch (e) {
          log.warn("usage: could not save steps", { error: String(e) });
          state.steps.unshift(...steps);
        }
      }
    }
  }

  function schedulePersist(): void {
    if (persistTimer || stopped) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persist().catch(() => {});
    }, persistDelayMs);
    persistTimer.unref?.();
  }

  async function generationFor(dir: string, c: UsageClient, refresh: boolean, born: number): Promise<UsageResult<string>> {
    const stored = refresh ? null : await storedGeneration(dir);
    if (stored) return { ok: true, value: stored };
    const res = await c.initialize();
    if (!res.ok) return res;
    if (born !== generation) return { ok: false, retryable: true, reason: "consent changed" };
    await setGeneration(dir, res.value.generation);
    return { ok: true, value: res.value.generation };
  }

  async function capture(dir: string, sessionId: string, generation: string, deviceName: string): Promise<void> {
    await updateSession(dir, sessionId, async (state) => {
      const queued = await queuedFor(dir, generation, sessionId);
      const known: Record<string, string> = { ...state.refused, ...acknowledgedInFor(state, generation), ...queued.known };
      const knownCalls = new Set([...(state.refusedCalls ?? []), ...sentCallsIn(state, generation), ...queued.calls]);
      const changed = changedBuckets(bucketByHour(state.steps), known);
      const fresh = state.steps.filter((s) => !knownCalls.has(callKey(s)));
      if (changed.length || fresh.length) {
        const snapshots = changed.length ? toSnapshots(changed, await allocateRevision(dir)) : [];
        const batches: UsageBatch[] = packBatches(toParts(snapshots, fresh)).map((parts) => ({
          generation,
          batchId: newBatchId(),
          ...(deviceName ? { deviceName } : {}),
          sessions: [],
          ...parts,
        }));
        await enqueueBatches(dir, batches);
      }
      return [state, undefined];
    });
  }

  async function recordAcks(dir: string, batch: UsageBatch, change: "ack" | "refuse"): Promise<void> {
    const bySession = new Map<string, { snapshots: UsageSnapshot[]; callKeys: string[] }>();
    const own = (id: string) => {
      let entry = bySession.get(id);
      if (!entry) bySession.set(id, (entry = { snapshots: [], callKeys: [] }));
      return entry;
    };
    for (const s of batch.snapshots) own(s.sessionId).snapshots.push(s);
    for (const c of batch.calls) own(c.sessionId).callKeys.push(...c.records.map((r) => r.key));
    for (const [sessionId, sent] of bySession)
      await updateSession(dir, sessionId, async (state) => [change === "refuse" ? refuse(state, sent) : acknowledge(state, batch.generation, sent), undefined]);
  }

  async function drain(dir: string, c: UsageClient, login: Login): Promise<Outcome> {
    const born = generation;
    const release = await tryLock(queueLockPath(dir));
    if (!release) return { kind: "busy" };
    try {
      let items: QueuedBatch[];
      while ((items = await queuedBatches(dir)).length) {
        for (const item of items) {
          if (abandoned) return { kind: "kept", reason: "stopping" };
          const now = uploads.login();
          if (!telemetry() || !now || loginKey(now) !== loginKey(login)) return { kind: "kept", reason: "consent changed" };
          const res = await c.send(item.batch);
          // Consent was withdrawn while the batch was on the wire: record nothing after it.
          if (born !== generation) return { kind: "kept", reason: "consent changed" };
          if (isFenced(res)) return { kind: "fenced" };
          if (res.ok) {
            await recordAcks(dir, item.batch, "ack");
            await settle(item.file);
            continue;
          }
          if (res.relogin || res.retryable) return failureOutcome(res);
          const parts = splitParts(item.batch);
          if (parts.length > 1) {
            // Split so one bad session-hour does not hold back the rest; the outer loop re-reads the queue.
            await enqueueBatches(dir, parts.map((p) => ({ ...item.batch, batchId: newBatchId(), ...p })));
            await settle(item.file);
            break;
          }
          log.warn("usage: backend refused a snapshot", { reason: res.reason, status: res.status });
          await recordAcks(dir, item.batch, "refuse");
          await setAside(dir, item, res.reason);
        }
      }
      return { kind: "drained" };
    } finally {
      await release();
    }
  }

  async function sendLatency(dir: string, c: UsageClient, login: Login): Promise<void> {
    const state = states.get(dir);
    if (!state?.samples.size) return;
    const { turnLatencyPayloads } = await import("@armoriq/sdk/dist/turn_latency.js");
    for (const [sessionId, samples] of [...state.samples]) {
      const identity = { product: PRODUCT, sessionId, deviceId: login.deviceId, deviceName: login.deviceName };
      // Each payload is the session's whole day; the backend replaces the row, so samples are kept
      // (bounded by MAX_SAMPLES) and an unchanged day is skipped by its digest.
      for (const payload of turnLatencyPayloads(identity, samples)) {
        const key = `${sessionId}|${payload.usageDate}`;
        const digest = JSON.stringify(payload);
        if (state.sentLatency.get(key) === digest) continue;
        // Checked before every upload: consent or the login can change between two of them.
        const still = uploads.login();
        if (!telemetry() || !still || loginKey(still) !== loginKey(login)) return;
        const res = await c.recordLatency(payload);
        if (res.ok) {
          state.sentLatency.set(key, digest);
          if (state.sentLatency.size > MAX_SENT_LATENCY) state.sentLatency.delete(state.sentLatency.keys().next().value!);
        }
        else log.warn("latency: not sent", { usageDate: payload.usageDate, reason: res.reason });
      }
    }
  }

  function addSample(state: DirState, sessionId: string, sample: Sample): void {
    const list = state.samples.get(sessionId);
    if (list) list.push(sample);
    else state.samples.set(sessionId, [sample]);
    const current = state.samples.get(sessionId)!;
    if (current.length > MAX_SAMPLES) current.splice(0, current.length - MAX_SAMPLES);
    while (state.samples.size > 1_000) state.samples.delete(state.samples.keys().next().value!);
  }

  async function prepare(): Promise<{ login: Login; dir: string; client: UsageClient } | null> {
    const ready = current();
    if (!ready) return null;
    await persist();
    if (!restored.has(ready.dir)) {
      for (const id of await storedSessionIds(ready.dir, SESSION_MAX_AGE_MS)) markDirty(ready.dir, id);
      restored.add(ready.dir);
    }
    const key = loginKey(ready.login);
    if (clientCache?.key !== key) clientCache = { key, value: await makeClient(ready.login) };
    return { login: ready.login, dir: ready.dir, client: clientCache.value };
  }

  async function pass(): Promise<Outcome> {
    const ready = await prepare();
    if (!ready) return { kind: "idle" };
    const { login, dir, client: c } = ready;
    const born = generation;
    const state = stateOf(dir);
    if (!state.dirty.size && !(await queuedBatches(dir)).length && !state.samples.size) return { kind: "drained" };

    for (let attempt = 0; attempt < 2; attempt++) {
      const gen = await generationFor(dir, c, attempt > 0, born);
      if (!gen.ok) return failureOutcome(gen);
      const todo = [...state.dirty];
      state.dirty.clear();
      for (const [i, id] of todo.entries()) {
        if (born !== generation) return { kind: "kept", reason: "consent changed" };
        try {
          await capture(dir, id, gen.value, login.deviceName);
        } catch (e) {
          for (const left of todo.slice(i)) markDirty(dir, left);
          throw e;
        }
      }
      const outcome = await drain(dir, c, login);
      const still = uploads.login();
      if (telemetry() && still && loginKey(still) === loginKey(login)) await sendLatency(dir, c, login);
      if (outcome.kind !== "fenced") return outcome;
      log.info("usage: the stream has a new generation, capturing again");
      await clearQueue(dir);
      for (const id of await storedSessionIds(dir, SESSION_MAX_AGE_MS)) markDirty(dir, id);
    }
    return { kind: "kept", reason: "the stream generation kept changing" };
  }

  function delayAfter(outcome: Outcome): number {
    if (outcome.kind === "kept") log.warn("usage: upload kept for later", { reason: outcome.reason });
    if (outcome.kind === "relogin") log.warn("usage: relogin required", { reason: outcome.reason });
    if (outcome.kind === "drained" || outcome.kind === "busy" || outcome.kind === "relogin" || outcome.kind === "idle") {
      failures = 0;
      return intervalMs;
    }
    failures += 1;
    if (outcome.kind === "kept" && outcome.retryAfterMs !== undefined) return outcome.retryAfterMs;
    const base = Math.min(BACKOFF_MIN_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
    return Math.round(base * (0.5 + Math.random() / 2));
  }

  function schedule(delayMs: number): void {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delayMs);
    timer.unref?.();
  }

  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = chain.then(task, task);
    chain = next.catch(() => {});
    return next;
  }

  function run(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      let delay = intervalMs;
      do {
        again = false;
        try {
          delay = delayAfter(await serial(pass));
        } catch (e) {
          log.warn("usage: pass failed", { error: String(e) });
          delay = delayAfter({ kind: "kept", reason: String(e) });
        }
      } while (again && !stopped && failures === 0);
      schedule(delay);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    name: "usage",
    record(step) {
      const ready = current();
      if (!ready) return;
      stateOf(ready.dir).steps.push(step);
      schedulePersist();
      if (started) this.kick();
    },
    async backfill(steps) {
      const ready = current();
      if (!ready) return false;
      const state = stateOf(ready.dir);
      state.steps.push(...steps);
      await persist();
      // A failed save puts the steps back; any of ours still pending means they were not saved.
      const saved = steps.every((step) => !state.steps.includes(step)) && current() !== null;
      this.kick();
      return saved;
    },
    async withdraw() {
      generation += 1;
      for (const state of states.values()) {
        state.steps = [];
        state.starts.clear();
        state.samples.clear();
        state.dirty.clear();
      }
      // A pass already running sees consent off at its next check; wait for it and the save.
      await Promise.all([persisting.catch(() => undefined), running?.catch(() => undefined)]);
    },
    turnStarted(sessionId, turnId, at) {
      const ready = current();
      if (!ready) return;
      const starts = stateOf(ready.dir).starts;
      starts.set(`${sessionId}\n${turnId}`, at);
      if (starts.size > MAX_STARTS) starts.delete(starts.keys().next().value!);
    },
    turnEnded(sessionId, turnId, at) {
      const ready = current();
      if (!ready) return;
      const state = stateOf(ready.dir);
      const key = `${sessionId}\n${turnId}`;
      const start = state.starts.get(key);
      if (start === undefined) return;
      state.starts.delete(key);
      addSample(state, sessionId, { turnId, startedAtMs: start, durationMs: Math.max(0, at - start) });
      this.kick();
    },
    start() {
      if (started) return;
      started = true;
      schedule(0);
    },
    kick() {
      if (started && !stopped && failures === 0) void run();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (persistTimer) clearTimeout(persistTimer);
      timer = persistTimer = null;
      if (running) {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([running, new Promise<void>((resolve) => (deadline = setTimeout(resolve, STOP_WAIT_MS)))]);
        clearTimeout(deadline);
      }
      abandoned = true;
      await persist();
    },
  };
}

function acknowledgedInFor(state: SessionState, generation: string): Record<string, string> {
  return state.generation === generation ? (state.acknowledged ?? {}) : {};
}
