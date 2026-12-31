import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import pkg from "../package.json" with { type: "json" };
import { stripTrailingSlashes, type BackendAccess, type Fetch } from "./adapter/backend-http.ts";
import { createEdges } from "./adapter/edge.ts";
import { createMcpGate, type McpGate } from "./adapter/mcp-gate.ts";
import { createPolicySource } from "./adapter/policy-source.ts";
import { createPolicyBundle } from "./adapter/policy-v2.ts";
import { compilePolicy, DEFAULT_POLICY_SOURCE } from "./core/policy.ts";
import type { Log, Login, SessionID } from "./core/types.ts";
import { createAuth, loginBinding, resolveBackend } from "./daemon/auth.ts";
import { readConfig } from "./daemon/config.ts";
import { writeAtomic } from "./daemon/state.ts";
import { createHoldResolver } from "./daemon/hold.ts";
import { fileLog } from "./daemon/log.ts";
import { loadMcpStatus, saveMcpStatus } from "./daemon/mcp-status.ts";
import { bundleUnusable, createFailClosed, publishPosture } from "./daemon/posture.ts";
import { createReachability } from "./daemon/reachability.ts";
import { createConsent, loadSettings, settingsFile, telemetryOn } from "./daemon/settings.ts";
import { createUpdater, realExec, takeUpdateNotice } from "./daemon/update.ts";
import { deleteTelemetryFiles } from "./hermes/settings-commands.ts";
import { answerWithin, startServer, type Handler, type RunningServer } from "./daemon/server.ts";
import { createAuditPump } from "./evidence/audit-pump.ts";
import { createTracePump } from "./evidence/trace-pump.ts";
import { createUsagePump } from "./evidence/usage-pump.ts";
import { coreDecision, createHermesAudit } from "./hermes/audit.ts";
import { backfillNeeded, backfillRequest } from "./hermes/backfill.ts";
import { createObserver, type EventSink } from "./hermes/observe.ts";
import { toTraceEvents } from "./hermes/trace-events.ts";
import { toStepUsage } from "./hermes/usage-events.ts";
import { validAt } from "./core/usage.ts";
import { createHermesDecider } from "./hermes/decide.ts";
import { createIntentHandlers } from "./hermes/intent.ts";
import { createSessionStore } from "./hermes/sessions.ts";
import { drainSpool } from "./hermes/spool.ts";
import { bannerText, statusText, type StatusView } from "./hermes/status.ts";
import { handlePolicyCommand } from "./hermes/policy-commands.ts";
import { mcpCommand } from "./hermes/mcp-commands.ts";
import { loadProfile, profileFile, saveProfile } from "./daemon/profile-file.ts";
import { pullProfileFromBackend, pushProfileToBackend } from "./hermes/profile-sync.ts";
import { syncPolicyFromWorkspace } from "./hermes/policy-sync.ts";
import { HERMES_VOCABULARY } from "./hermes/tools.ts";
import { createSdkBackend } from "./intent/backend.ts";
import { AGENT_ID, type IntentBackend } from "./intent/types.ts";
import { resolvePaths, type Env, type Paths } from "./paths.ts";
import { runPing } from "./reach/ping.ts";

const ORG_MODE_WAIT_MS = 3_000;
const DECIDE_BUDGET_MS = 9_500;
const TIMED_OUT = { verdict: "deny", message: "ArmorIQ blocked this call [timeout]: the ArmorIQ check did not finish in time; try again." };
const SPOOL_EVERY_MS = 60_000;
const MCP_SYNC_EVERY_MS = 5 * 60_000;
const DAY_MS = 24 * 3600_000;
const CONSENT_EVERY_MS = 5_000;
const PING_RETRY_MS = 10 * 60_000;
const WITHDRAW_WAIT_MS = 3_000;
const OWN_MCP_SERVER = "armoriq";

export interface ServiceOptions {
  readonly env: Env;
  readonly log?: Log;
  readonly fetch?: Fetch;
  // Test seams for the anonymous daily ping.
  readonly ping?: typeof runPing;
  readonly pingFirstMs?: number;
  readonly pingRetryMs?: number;
  readonly consentEveryMs?: number;
  // Called once the updater has swapped its bundle into place; the caller stops and exits 75.
  readonly onRestart?: (version: string) => void;
  // Test seam for the updater's `hermes plugins install` step.
  readonly exec?: typeof realExec;
}

export interface RunningService {
  readonly paths: Paths;
  stop(): Promise<void>;
}

async function withinMs(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);

export async function startService(options: ServiceOptions): Promise<RunningService> {
  const { env } = options;
  const paths = resolvePaths(env);
  const home = env.HOME || homedir();
  const log = options.log ?? fileLog(path.join(paths.stateDir, "logs", "service.log"), false);
  const config = readConfig(path.join(paths.stateDir, "config.json"), log);
  const updater = createUpdater({
    channel: config.channel,
    dataDir: paths.stateDir,
    binDir: paths.binDir,
    current: pkg.version,
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    exec: options.exec ?? realExec,
    now: Date.now,
    env,
    log,
    ...(options.onRestart ? { onRestart: options.onRestart } : {}),
  });
  const auth = createAuth(log, { env, config, dataDir: paths.stateDir });
  // A proxy or CSRG origin from the config belongs to the backend the installer wrote beside it; the
  // environment's backend may be another one.
  const configured = config.backendUrl !== null && stripTrailingSlashes(config.backendUrl) === resolveBackend(env, config.backendUrl);
  const edgeFor = createEdges(auth.client, {
    proxyUrl: env.ARMORIQ_PROXY_URL?.trim() || (configured ? config.proxyUrl : null),
    csrgUrl: env.ARMORIQ_CSRG_URL?.trim() || (configured ? config.csrgUrl : null),
  });
  const access = (): BackendAccess | null => {
    const login = auth.uploadLogin();
    return login ? { login, edge: edgeFor(login) } : null;
  };
  const policyFile = path.join(paths.stateDir, "policy.json");
  const backfillFile = path.join(paths.stateDir, "backfill.json");
  const policy = createPolicySource({
    path: policyFile,
    compile: (raw) => compilePolicy(raw, HERMES_VOCABULARY),
    defaultSource: DEFAULT_POLICY_SOURCE,
    access,
    log,
    onOrgMode: (mode) => auth.orgMode.set(mode),
  });
  const bundle = createPolicyBundle({ access, log });
  let mcpGate: McpGate;
  mcpGate = createMcpGate({
    access,
    log,
    ownServer: OWN_MCP_SERVER,
    initial: loadMcpStatus(paths.mcpStatus),
    onChange: (decisions) => {
      try {
        saveMcpStatus(paths.mcpStatus, decisions);
      } catch (error) {
        log.warn("MCP status write failed", { error: String(error) });
      }
    },
  });
  const reachability = createReachability({
    log,
    edge: edgeFor,
    onResponse: (probed, status, body) => {
      const state = auth.state();
      if ("login" in state && loginBinding(state.login) === loginBinding(probed)) auth.reportStatus(status, body, "probe");
    },
  });
  const sessions = createSessionStore();
  // The login of the auth state, whatever its state: a refused or expired login is still that login,
  // and only a different key or backend changes it.
  const stateBinding = () => {
    const state = auth.state();
    return "login" in state ? loginBinding(state.login) : null;
  };
  const uploads = {
    client: auth.client,
    edge: edgeFor,
    login: () => auth.uploadLogin(),
    report: (status: number, body: unknown, sender: Login) => {
      if (stateBinding() === loginBinding(sender)) auth.reportStatus(status, body, "upload");
    },
  };
  const auditPump = createAuditPump({ dataDir: paths.stateDir, uploads, log });
  const identity = () => {
    const login = auth.uploadLogin();
    return login ? { userId: login.userId, email: login.email } : null;
  };
  const audit = createHermesAudit({ enqueue: (row) => auditPump.enqueue(row), sessions, identity, log, now: Date.now });
  const binding = () => {
    const login = auth.uploadLogin();
    return login ? loginBinding(login) : null;
  };
  // Set by the first banner of each session from the plugin's read of the root-owned managed config.
  // The org claim comes from a signed banner and is kept in org.json, so a restart still knows the
  // organisation had telemetry on and a later "off" still withdraws.
  const orgFile = path.join(paths.stateDir, "org.json");
  let org = readOrg(orgFile);
  const orgOn = () => org.telemetry && binding() !== null;
  const consent = createConsent(settingsFile(policyFile), binding, orgOn, () => org.since);
  const telemetry = () => consent.current();
  // One pending backfill token per login. A banner repeats it until the rows are accepted or it expires.
  let pendingBackfill: { token: string; binding: string; expiresAt: number } | null = null;
  const backfillTokenFor = (who: string) => {
    const now = Date.now();
    if (pendingBackfill && pendingBackfill.binding === who && pendingBackfill.expiresAt > now) return pendingBackfill.token;
    pendingBackfill = { token: randomBytes(16).toString("hex"), binding: who, expiresAt: now + 10 * 60_000 };
    return pendingBackfill.token;
  };
  const pendingBackfillToken = () => {
    const who = binding();
    return who && pendingBackfill && pendingBackfill.binding === who && pendingBackfill.expiresAt > Date.now() ? pendingBackfill.token : null;
  };
  const usagePump = createUsagePump({ dataDir: paths.stateDir, uploads, log }, { telemetry });
  const tracePump = createTracePump({ dataDir: paths.stateDir, uploads, log }, { telemetry });
  const conversationOfSession = (session: string) => sessions.conversationOf(session);
  // Usage and turn latency are the first telemetry sink; spans are the second.
  const usageSink: EventSink = (event) => {
    const step = toStepUsage(event, conversationOfSession);
    if (step) usagePump.record(step);
    const data = isRecord(event.data) ? event.data : {};
    const session = typeof data.session_id === "string" ? data.session_id : "";
    const turn = typeof data.turn_id === "string" ? data.turn_id : "";
    if (!session || !turn) return;
    // When the hook fired: a replayed spool must not turn a long turn into a 0 ms one.
    const happened = typeof event.at === "number" ? Math.round(event.at * 1000) : Number.NaN;
    const at = validAt(happened) ? happened : Date.now();
    if (event.event === "pre_llm_call") usagePump.turnStarted(conversationOfSession(session), turn, at);
    if (event.event === "post_llm_call") usagePump.turnEnded(conversationOfSession(session), turn, at);
  };
  // Consent was withdrawn: drop what the pumps hold, wait for writes in flight, then delete the
  // files again, so nothing captured before the withdrawal is written or sent later.
  const withdraw = async () => {
    // Bounded so the command answers inside the socket deadline. A write that lands after the
    // bound is never sent: "telemetry on" from off deletes these folders before it starts.
    await withinMs(Promise.all([usagePump.withdraw(), tracePump.withdraw()]), WITHDRAW_WAIT_MS);
    deleteTelemetryFiles(paths.stateDir, log);
  };
  // Every consent read goes through here (commands and the timer for hand edits), so any path
  // that turns consent off also withdraws.
  const refreshConsent = async () => {
    const was = consent.current();
    consent.refresh();
    if (was && !consent.current()) await withdraw();
  };
  const traceSink: EventSink = (event) => {
    for (const trace of toTraceEvents(event, conversationOfSession)) tracePump.record(trace);
  };
  const observer = createObserver({ audit, sinks: [usageSink, traceSink], telemetry, telemetrySince: () => consent.since() });

  const failClosedRules = createFailClosed({ auth, reachability, bundleUnusable: bundleUnusable(bundle, () => auth.mode()) });
  let firstBundlePull: Promise<unknown> = Promise.resolve();
  const failClosed = async () => {
    if (auth.failClosed()?.code === "org_mode_unknown") await withinMs(policy.refresh(), ORG_MODE_WAIT_MS);
    if (auth.uploadLogin() && bundle.current() === null) await withinMs(firstBundlePull, ORG_MODE_WAIT_MS);
    const state = auth.state();
    if (state.kind === "local_only") void reachability.check(state.login).catch(() => undefined);
    return failClosedRules();
  };
  const signedPlan = (conversationId: string) => {
    const { root } = sessions.pair(conversationId as SessionID);
    const token = root.token;
    if (!root.plan?.id || token?.status !== "active" || !token.jwt || token.expiresAt <= Date.now()) return null;
    return { planId: root.plan.id, jwt: token.jwt, expiresAt: token.expiresAt };
  };
  const decide = createHermesDecider({
    policy,
    bundle,
    mcpGate,
    sessions: (id) => sessions.pair(id),
    home,
    mode: () => auth.mode(),
    orgMonitor: () => {
      const current = auth.orgMode.current();
      return auth.uploadLogin() ? { monitor: auth.orgMonitor(), notices: current?.notices ?? false } : null;
    },
    failClosed,
    userEmail: () => auth.uploadLogin()?.email || undefined,
    log,
    now: Date.now,
    onDecision: (record) => {
      audit.onDecision(record);
      if (!telemetry()) return;
      const session = record.ids.session_id || record.ids.conversation_id;
      if (!session) return;
      tracePump.record({
        kind: "decision",
        call: {
          sessionId: conversationOfSession(session),
          callId: record.ids.tool_call_id,
          tool: record.tool,
          args: record.args,
          mcpServer: HERMES_VOCABULARY.mcpServerCandidates(record.tool)[0] || null,
        },
        decision: coreDecision(record.decision),
        at: record.at,
      });
    },
    onStep: (conversationId, stepIndex) => sessions.advance(conversationId, stepIndex),
    resolveHold: createHoldResolver({ access, plan: signedPlan, agentId: AGENT_ID, builtinServer: AGENT_ID, log }),
  });

  const view = (conversation: string): StatusView => {
    const login = auth.uploadLogin();
    const active = policy.current();
    const agent = bundle.current();
    const statuses = [...mcpGate.statuses().values()];
    const { root } = sessions.pair(conversation as SessionID);
    const token = root.token?.status === "active" ? root.token : null;
    return {
      version: pkg.version,
      signedIn: login ? { email: login.email, orgId: login.orgId, backend: login.backend } : null,
      mode: auth.mode(),
      orgMode: auth.orgMode.current(),
      failClosed: auth.failClosed()?.reason ?? null,
      policy: { origin: active.origin, version: active.backendVersion, hash: active.policy.hash },
      v2: { active: agent?.policies.filter((p) => p.status === "active").length ?? 0, shadow: agent?.policies.filter((p) => p.status === "shadow").length ?? 0 },
      mcp: { approved: statuses.filter((s) => s === "approved").length, pending: statuses.filter((s) => s === "pending").length, denied: statuses.filter((s) => s === "denied").length },
      plan: root.plan ? { id: root.plan.id, steps: root.plan.steps.length, expiresAt: token?.expiresAt ?? null } : null,
      telemetry: telemetry(),
      telemetrySource: consent.source(),
      org: { locked: org.locked, telemetry: orgOn() },
    };
  };
  const conversationOf = (body: Readonly<Record<string, unknown>>) => {
    const ids = isRecord(body.ids) ? body.ids : {};
    return String(ids.conversation_id || sessions.conversationOf(String(ids.session_id || "")));
  };

  const sdkBackend = createSdkBackend({ edge: edgeFor });
  const intentBackend: IntentBackend = {
    ...sdkBackend,
    // A mint that finishes after the login changed must not install its plan or expire the new login, and
    // a token it got is revoked with the key that minted it.
    async mint(login, draft, contextId) {
      const minted = await sdkBackend.mint(login, draft, contextId);
      if (stateBinding() === loginBinding(login)) return minted;
      if (minted.ok && minted.value.planId) void sdkBackend.revoke(login, minted.value.planId, "the login changed while the plan was issued");
      return { ok: false, retryable: true, reason: "the ArmorIQ login changed while the plan was being issued" };
    },
  };
  const intent = createIntentHandlers({
    sessions,
    backend: intentBackend,
    login: () => auth.uploadLogin(),
    policy: () => policy.current().policy,
    describePolicy: () => statusText(view("")).split("\n").filter((l) => /^(Mode|Policy|Workspace v2|MCP servers):/.test(l)).join("\n"),
    audit: (row) => auditPump.enqueue(row),
    log,
    now: Date.now,
    servers: () => mcpGate.statuses().keys(),
    onRelogin: () => auth.reportStatus(403, { error: "relogin_required" }, "mint"),
  });

  // A pulled org policy is also written into the local file,
  // so a start without a network still enforces it.
  const pullOrgPolicy = () => syncPolicyFromWorkspace({ stateFile: policyFile, tools: HERMES_VOCABULARY, refresh: () => policy.refresh(), remote: () => policy.remoteSource() });

  const runCommand = async (body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> => {
    const text = typeof body.text === "string" ? body.text.trim().replace(/^policy\s+/i, "") : "";
    const word = text.split(/\s+/)[0]?.toLowerCase() ?? "";
    if (word === "status") return { text: statusText(view(conversationOf(body))) };
    if (word === "sync") {
      return { text: (await pullOrgPolicy()).text };
    }
    if (word === "mcp") return { text: mcpCommand(text, mcpGate) ?? "" };
    const profilePush = text.match(/^profile\s+push\s+(\S+)$/i);
    if (profilePush) {
      if (!access()) return { text: "Profile push needs a sign-in. Run `armoriq login --product armorhermes`." };
      const profile = loadProfile(profileFile(policyFile), profilePush[1] ?? "", new Date());
      if (!profile) return { text: `Profile not found: ${profilePush[1] ?? ""}` };
      return { text: (await pushProfileToBackend(access(), profile)).text };
    }
    if (/^profile\s+push$/i.test(text)) return { text: "Use /armor profile push <name>." };
    if (/^profile\s+pull$/i.test(text)) {
      const pulled = await pullProfileFromBackend(access());
      if (pulled.policy !== undefined) saveProfile(profileFile(policyFile), "active", "Active org policy", pulled.policy, new Date());
      return { text: pulled.text };
    }
    if (word === "rebind") {
      sessions.clearPlan(conversationOf(body) as SessionID);
      return { text: "Intent token cleared for this conversation. Register the plan again with `armoriq_register_intent_plan` before making changes." };
    }
    const reply = handlePolicyCommand(text, {
      stateFile: policyFile,
      tools: HERMES_VOCABULARY,
      orgPolicyActive: () => policy.current().origin === "backend",
      binding,
      org: () => ({ locked: org.locked, telemetry: orgOn() }),
    });
    if (reply !== null) return { text: reply };
    return { text: `Unknown command: ${word}. Run /armor help to see the commands.` };
  };

  const handlers: Record<string, Handler> = {
    decide: (body) => {
      const ids = isRecord(body.ids) ? body.ids : {};
      if (typeof ids.session_id === "string" && typeof ids.conversation_id === "string" && ids.conversation_id) sessions.link(ids.session_id, ids.conversation_id as SessionID);
      return answerWithin<Record<string, unknown>>(decide(body), DECIDE_BUDGET_MS, () => TIMED_OUT);
    },
    ...intent,
    banner: async (body, meta) => {
      const was = consent.current();
      // Any process of this user can reach the socket; only the plugin holds daemon.key.
      if (meta.signed && isRecord(body.org)) {
        const telemetry = body.org.telemetry === true;
        org = { locked: body.org.locked === true, telemetry, since: telemetry && !org.telemetry ? new Date().toISOString() : org.since };
        writeOrg(orgFile, org);
      }
      // An organisation that turns telemetry off later runs the same withdrawal as the user.
      if (was && !consent.current()) await withdraw();
      // An applied update shows once, on the first banner after the restart.
      const notice = takeUpdateNotice(paths.stateDir);
      const text = [bannerText(view(conversationOf(body))), ...(notice === null ? [] : [notice])].join("\n");
      const who = binding();
      return who && backfillNeeded(backfillFile, loadSettings(settingsFile(policyFile)), who, orgOn())
        ? { text, backfill: true, backfillToken: backfillTokenFor(who) }
        : { text };
    },
    command: async (body) => {
      try {
        try {
          return await runCommand(body);
        } finally {
          // Any command may change consent ("settings ..." or "policy settings ..."), so read it again.
          await refreshConsent();
          usagePump.kick();
          tracePump.kick();
        }
      } catch (error) {
        log.error("command failed", { error: String(error) });
        return { text: `ArmorIQ could not run that command (${error instanceof Error ? error.message : String(error)}). Nothing was changed.` };
      }
    },
    event: async (body, meta) => {
      // The user turn the plan answers; nothing leaves the machine here, so it does not depend on consent.
      const data = isRecord(body.data) ? body.data : {};
      if (meta.signed && body.event === "pre_llm_call" && typeof data.session_id === "string" && typeof data.turn_id === "string") {
        sessions.noteTurn(data.session_id, data.turn_id, typeof data.request_sha256 === "string" ? data.request_sha256 : null);
      }
      observer.onEvent(body);
      return {};
    },
    backfill: async (body) =>
      backfillRequest(body, {
        telemetry,
        binding,
        file: backfillFile,
        token: pendingBackfillToken,
        consumeToken: () => void (pendingBackfill = null),
        since: () => {
          const since = consent.since();
          return since === null ? null : Date.parse(since);
        },
        backfill: (steps) => usagePump.backfill(steps),
      }),
  };

  const quietly = (work: Promise<unknown>, what: string) => work.catch((error) => log.error(`${what} failed`, { error: String(error) }));
  const syncOrg = () => {
    void quietly(pullOrgPolicy(), "policy refresh");
    firstBundlePull = quietly(bundle.refresh(), "bundle refresh");
    void quietly(mcpGate.sync(), "MCP registry sync");
  };
  const publish = () => publishPosture(paths, auth, log);
  let server: RunningServer;
  try {
    server = await startServer({ paths, handlers, log, version: pkg.version });
  } catch (error) {
    policy.stop();
    bundle.stop();
    auth.stop();
    throw error;
  }
  publish();
  // Plans and tokens belong to the login that signed them; another key never inherits them.
  let lastBinding = stateBinding();
  const unsubscribe = auth.onChange(() => {
    const now = stateBinding();
    if (now !== lastBinding) {
      lastBinding = now;
      sessions.clearSigned();
      void intentBackend.revokeOtherLogins(auth.uploadLogin());
    }
    publish();
    syncOrg();
    auditPump.kick();
    usagePump.kick();
    tracePump.kick();
  });
  const stopOrgMode = auth.orgMode.onChange(publish);
  const drain = () => void drainSpool(paths.spool, (event) => observer.onEvent(event), log).catch((error) => log.error("spool drain failed", { error: String(error) }));
  const timers = [
    setInterval(drain, SPOOL_EVERY_MS),
    setInterval(() => void quietly(mcpGate.sync(), "MCP registry sync"), MCP_SYNC_EVERY_MS),
    // A hand edit or delete of settings.json takes effect within this period, without a restart.
    setInterval(() => void refreshConsent().catch(() => undefined), options.consentEveryMs ?? CONSENT_EVERY_MS),
  ];
  for (const t of timers) t.unref?.();
  syncOrg();
  drain();
  auditPump.start();
  updater.start();
  usagePump.start();
  tracePump.start();
  // The anonymous daily ping runs off the hook path, so a slow backend never delays a tool call.
  // A failed send is tried once more after PING_RETRY_MS, not only at the next daily tick.
  let pingRetry: ReturnType<typeof setTimeout> | undefined;
  const sendPing = () =>
    (options.ping ?? runPing)(
      { backend: resolveBackend(env, config.backendUrl), pluginVersion: pkg.version, telemetry, signedIn: () => auth.uploadLogin() !== null },
      { env, ...(options.fetch ? { fetch: options.fetch } : {}) },
    ).catch(() => "failed" as const);
  let pingStopped = false;
  const ping = (retry = true) =>
    void sendPing().then((result) => {
      if (result !== "failed" || !retry || pingStopped || !telemetry()) return;
      clearTimeout(pingRetry);
      pingRetry = setTimeout(() => ping(false), options.pingRetryMs ?? PING_RETRY_MS);
      pingRetry.unref?.();
    });
  const pingFirst = setTimeout(() => ping(), options.pingFirstMs ?? 30_000);
  pingFirst.unref?.();
  const pingDaily = setInterval(() => ping(), DAY_MS);
  pingDaily.unref?.();

  let stopping: Promise<void> | null = null;
  return {
    paths,
    stop: () =>
      (stopping ??= (async () => {
        for (const t of timers) clearInterval(t);
        pingStopped = true;
        clearTimeout(pingFirst);
        clearTimeout(pingRetry);
        clearInterval(pingDaily);
        unsubscribe();
        stopOrgMode();
        await server.stop();
        await updater.stop();
        await auditPump.stop();
        await usagePump.stop();
        await tracePump.stop();
        policy.stop();
        bundle.stop();
        auth.stop();
      })()),
  };
}

interface OrgState {
  readonly locked: boolean;
  readonly telemetry: boolean;
  readonly since: string | null;
}

function readOrg(file: string): OrgState {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return { locked: raw.locked === true, telemetry: raw.telemetry === true, since: typeof raw.since === "string" ? raw.since : null };
  } catch {
    return { locked: false, telemetry: false, since: null };
  }
}

function writeOrg(file: string, state: OrgState): void {
  try {
    writeAtomic(file, `${JSON.stringify(state)}\n`);
  } catch {}
}
