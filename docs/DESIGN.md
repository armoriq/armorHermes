# ArmorHermes design

Date: 2026-12-01. Status: proposal, not built. v2 of this doc: adds full feature parity with the other Armor plugins.
Scope decision (2026-12-01): **keep every feature in §6** — no cuts.
Telemetry decision (2026-12-01): **opt-in everywhere, one build** — see §6.6a.
Independence decision (2026-12-01): **ArmorHermes is a standalone product** — its own local service, release, login and install; no runtime or build dependency on any other ArmorIQ plugin. See §4a.
Service decisions (2026-12-01): runtime, SDK pin, 401 handling and v1 surfaces — see §4b.
Target: Nous Research Hermes Agent v0.23.5 (local install `~/.hermes/hermes-agent`, commit a428f53; upstream stable is the same version).
Hermes paths below are relative to `~/.hermes/hermes-agent`.

Companion doc: [HERMES_PLUGIN_GUIDE.md](HERMES_PLUGIN_GUIDE.md) — how to build, test, package and list a Hermes plugin. Summary of what it changes here: §5.1.

Other references:
- `armorAntigravity/docs/PRD.md` §4a, §7, §8, Appendix A — the flow-parity contract and the new-product checklist. Use it as the acceptance checklist.

---

## 1. Summary

**Goal:** ArmorHermes ships every feature that 3 or more of our plugins ship, plus the best one-repo features (armorClaude's policy UX, armorOpenCode's `/armor status`). §6 is the full parity spec.

Hermes has the best plugin seam of any harness we support:

- `pre_tool_call` runs in-process and can **block**, **escalate to a human approval** or **modify args**. It fires once for every tool call: built-in tools, MCP tools, `delegate_task` children, every nested call inside `execute_code`, and all terminal backends (`hermes_cli/plugins.py:1209-1261`, `model_tools.py:810-826`).
- A callback that raises or times out becomes a **block** (`hermes_cli/plugins_dispatch.py:303-322`).
- A plugin can talk to the human directly (`ctx.post_message`), add slash commands with button pickers (`ctx.register_command`, `ctx.ask_choice`), register its own tools that receive the session id, and read per-call token usage (`post_api_request`). Every surface (CLI, TUI, desktop, Telegram/Slack/Discord gateway, cron) loads plugins.

**Recommendation:** a **thin Python plugin** plus a **local Node daemon** reached over a unix socket.
- The service is ArmorHermes' own: it lives in this repo, ships with this plugin and depends on no other ArmorIQ plugin (§4a). Its policy logic is copied from the armorAntigravity stack (`packages/{core,adapter,daemon}`), not imported.
- It ports armorClaude's policy-command module (`armor-policy-commands.mjs`), which Antigravity does not have.
- `@armoriq/sdk` (v2 credentials, `PolicyBundleCache`, intent tokens, telemetry) and `@armoriq/policy-ir` stay the single source of policy truth.

## 2. What the existing plugins teach us

| Area | Pattern that works | Where |
|---|---|---|
| Decision order | 23-step gate (§6.1) | armorClaude `engine.mjs:857-1330`; armorOpenCode `src/core/decide.ts` |
| Hot path | Decision in a long-lived process; the hook is a relay. p50 2.5 ms | armorAntigravity `agd-hook.c`, `CHANGELOG.md:51-54` |
| Identity | `armoriq login` → `~/.armoriq/credentials.json` v2 profiles keyed `product@host`, read through the SDK | armorClaude `config.mjs:147-153`; armorGemini bug `549a822` |
| Modes | Signed out = monitor. Signed in = workspace mode (`/policies/profiles/active`), cached in `org-mode.json`, bound to the login | armorOpenCode `src/state/org-mode.ts` |
| Audit | WAL/outbox → `/iap/audit/batch`, per-row ack, `client_row_id`, a row for every block | armorClaude `audit-wal.mjs`; Antigravity `PRD.md:134-139` |
| Install | Release tag, staged swap, idempotent merge into the harness config, uninstall keeps the login | armorCodex / armorOpenCode installers |

### Bug classes a new port must not repeat

1. **Fail-open paths.** Unknown workspace mode, 401, unreachable backend and an unloadable bundle must block non-read calls. Every repo shipped a fail-open version first (Codex `c64a9dd`, OpenCode `550d271`, Antigravity `cafd112`). armorGemini still fails open; do not copy it.
2. **Fresh install bricks the agent.** Not signed in → monitor. No policy → allow-all (armorClaude `CHANGELOG 0.2.9`).
3. **Self-protection holes.** Use a real shell lexer (Codex `bf3e7f7`, `aad14e2`; Claude `#370`). Guard the harness config and plugin files, not only `~/.armoriq`. Guard in every mode.
4. **Own-tool allowlist by suffix.** Match our tools by exact registration (Codex `engine.mjs:502-520`).
5. **Network calls in lifecycle hooks.** Session-end hooks get cancelled; never await revoke or upload there (Claude `#521`).
6. **Plans keyed by a global file.** Key plans by the harness session id.
7. **Login changes mid-session.** Bind WAL, posture and caches to a hash of backend + key (Claude `#359`, `#361`).
8. **Tests touching real state or the network.** Temp HOME, fail any non-loopback connect (Claude `tests/setup/no-network.mjs`).
9. **Shell operands skip folder policy.** Feed shell path operands into file-path policy with `withinWorkspace` facts (Codex `434a9ee`, OpenCode `b2714af`, Antigravity `f4dac35`).
10. **Telemetry throws into the tool path.** Telemetry fails open; POST each trace once (lessons from the TypeScript SDK observability work).
11. **Doc drift.** Do not copy armorClaude's stale README items (token TTL says 60 s, code says 3600; QUICKSTART links a missing `design.md`; the installer advertises removed `Policy new:` syntax).

## 3. Hermes facts that shape the design

| Fact | Evidence | Effect on design |
|---|---|---|
| `pre_tool_call` returns block / approve / modify; precedence block → approve | `hermes_cli/plugins.py:1209-1261` | Direct map from deny / ask / allow |
| A callback that raises or times out (default 30 s) = block | `plugins_dispatch.py:303-322` | Client timeout well under 30 s |
| The dispatcher's caller swallows dispatcher errors | `model_tools.py:822-823`, `agent/tool_executor.py:670-683` | Second check in `tool_execution` middleware |
| Safe mode skips **all** hooks | `plugins_dispatch.py:285-288` | Known limit: managed scope does not gate it (`safe_worker_enabled()` never reads it) |
| `approve` is auto-approved by `--yolo`, `/yolo`, `approvals.mode: off`, `hermes -z`, unattended/cron `approve` modes | `tools/approval.py:398-404`; `user-guide/security.md:36-52` | Ask maps to block (§6.1) |
| "Always" on an approval writes `plugin_rule:<rule_key>` to `command_allowlist` in config.yaml and auto-approves in every later session | `tools/approval.py:504-519, 573-597, 1384-1390` | ArmorHermes never returns `approve` (§6.1) |
| Other plugins' `modify` merges after our callback sees the args; on the main path `tool_execution` middleware runs **before** `pre_tool_call` | `plugins.py:1236-1243`; phase 0 F2 | Cannot re-check another plugin's rewrite. Enforce one cached decision in both `pre_tool_call` and middleware |
| Plugin tool handlers receive `session_id`, `conversation_id`, `task_id` if named | `tools/registry.py:1076-1112` | Plan tool registers directly |
| `ctx.register_tool` refuses a name that exists; MCP collisions are skipped (first owner wins) | `plugins_context.py:300-303`; `tools/mcp_tool_registration.py:374-385` | Shadowing of our tools is blocked by Hermes; we still verify the toolset |
| MCP tools are `mcp__<server>__<tool>` in toolset `mcp-<server>`; long names get a hash suffix | `tools/mcp_tool_schema.py:163-176`; `tools/registry.py:1153` | Resolve the server via the toolset, not the name |
| `conversation_id` is stable across compression and restarts, and is inherited by `delegate_task` children; it changes on `/new` and `/branch` | `agent/prompt_cache_scope.py:43-72` | Key plans by `conversation_id` |
| `ctx.post_message(text)` reaches the human only (chat send, TUI/desktop notification, classic CLI at end of turn) | `hermes_cli/plugins_context.py:462`; `plugin_messages.py:177` | Banner, Show-in-chat notices, update notices |
| `post_api_request` carries `usage` (input/output/cache/reasoning tokens), model, provider, timings; no cost field | `agent/turn_response_intake.py:66-113`; `agent/usage_pricing.py:67, 801` | Usage sync + generation spans; cost via `estimate_usage_cost` |
| Codex app-server runtime runs shell and `apply_patch` without `pre_tool_call` | `user-guide/features/codex-app-server-runtime.md` | Forbid in managed config |
| The agent's `terminal` tool can edit `~/.hermes/plugins/*`, `config.yaml` and run `hermes plugins disable` | `tools/file_tools_write_guards.py:142-150`; `tools/approval_detection.py:44-52` | Self-protection + managed scope |
| A missing `requires_env` variable disables the plugin | developer-guide/plugins/index.md:1536-1568 | Do **not** use `requires_env` |
| Load timeout (10 s) or crash at `register()` = plugin skipped | `user-guide/features/plugins.md:195-207` | `register()` does no I/O |

## 4. Options

### Option A (recommended): Python plugin + its own Node service

```
Hermes process (Python)                           armoriq daemon (Node, long-lived)
┌─────────────────────────────────┐  unix socket  ┌──────────────────────────────────────┐
│ armorhermes plugin              │ ────────────► │ protocol → hermes adapter             │
│  pre_tool_call    (gate)        │  JSON lines   │   tool map, payload, MCP gate          │
│  tool_execution   (2nd gate)    │ ◄──────────── │ core: decide, builtin rules, intent    │
│  plan + trust tools             │               │ policy commands (ported from Claude)   │
│  /armor command, ask_choice     │               │ @armoriq/sdk: creds v2, bundle, token, │
│  post_message (banner, notices) │               │   telemetry                            │
│  observers → spans, usage       │               │ @armoriq/policy-ir: evaluate           │
│  self-protection prefilter      │               │ audit outbox, trace spool, usage sync  │
└─────────────────────────────────┘               └──────────────────────────────────────┘
```

- Starts from the policy logic that ships on Antigravity (copied into this repo) and the same SDK as armorClaude.
- Python side: about 800–1,000 lines with the full command and observer surface. No ArmorIQ Python dependency.
- Cost: the user needs Node 22+ and a background service (launchd / systemd), installed by the ArmorHermes installer.

### 4a. Standalone: no dependency on other ArmorIQ plugins

A user may run Hermes without any other ArmorIQ plugin, and other plugins may change on their own schedule. So:

| Shared | Not shared |
|---|---|
| Published platform libraries every plugin uses: `@armoriq/sdk` (login, policy bundle, intent token, telemetry) and `@armoriq/policy-ir` (policy evaluation), pinned by version | Running processes: ArmorHermes runs its own service (`~/.armoriq/armorhermes/`), never another plugin's |
| The ArmorIQ backend APIs | Source imports: no package, path or git reference to armorAntigravity, armorOpenCode or armorClaude |
| | Release, version, installer, self-update and product login (`armoriq login --product armorhermes`) |

Logic taken from another plugin (decision core, audit outbox, policy commands) is **copied** into `service/`, with a record of where it came from in `service/UPSTREAM.md` (repo, commit, file). Upstream fixes are pulled in deliberately with a review, never automatically, and ArmorHermes keeps its own tests for every copied behaviour (parity tests against recorded payloads).

### 4b. Service decisions (2026-12-01)

| Decision | Choice | Reason |
|---|---|---|
| Runtime | `service/` is TypeScript, bundled by bun into one JS file that runs on **Node 22+**, behind a small shell wrapper | Same shape as Antigravity, so copied code runs unchanged; a compiled binary is about 60 MB per OS and arch |
| SDK | `@armoriq/sdk` **0.8.24** and `@armoriq/policy-ir` **0.1.9**, exact pins | The published production package; both export `PolicyBundleCache` |
| Tests | `bun test` under a temporary `HOME` | Copied tests use `bun:test`; e2e tests run the built bundle on Node |
| 401 from the backend | Deny non-read calls, reads run | Same as Codex, OpenCode and Antigravity. ArmorClaude falls back to monitor; that gap is tracked in its own repo |
| v1 surfaces | CLI, TUI, gateway chats (Telegram, Slack, Discord) and a desktop status-bar item | The gate already runs on every surface; the service words notices to fit chat, and the status bar reads `status` |

### Option B: pure Python

Port v2 credentials, `PolicyBundleCache`, `policy-ir`, intent tokens, WAL, trace spool and the policy commands into the Python SDK (`armoriq-sdk-customer` today reads only flat v1 credentials: `armoriq_sdk/credentials.py:1-35`). Simplest install, but it creates a second implementation that drifts, as armorGemini does. **Do not do this now.**

### Rejected

- **Shell `hooks:` entry that calls the armorClaude hook script.** Useful as a **one-day payload spike** only: one Node spawn per call, no approve, no session state, a consent prompt per command.
- **`plugins.isolation: host`.** `post_message`, `ask_choice` and approval transports do not work there.

## 5. Package layout

```
armorHermes/
  python/armorhermes/
    __init__.py        register(ctx): wiring only, no I/O
    plugin.yaml        name, version, provides_hooks, provides_tools, config_schema
    client.py          unix-socket client, timeouts, fail-closed mapping, lazy daemon start
    gate.py            pre_tool_call + tool_execution middleware
    guard.py           self-protection prefilter (shell lexer)
    tools.py           plan + trust tools (register_tool)
    commands.py        /armor grammar, ask_choice pickers
    notices.py         banner, Show-in-chat, update and nudge messages (post_message)
    observe.py         post_tool_call, post_api_request, subagent, session hooks → daemon
  service/                   ArmorHermes' own local service (TypeScript): protocol server, Hermes tool map, copied decision core, audit outbox
  install_armorhermes.sh     install / --dev / --org / --uninstall [--purge]
  tests/                     pytest (Python), node --test (adapter), e2e with FakeLLMServer
  README.md CHANGELOG.md QUICKSTART.md POLICY_GUIDE.md SECURITY.md DATA_RETENTION.md HERMES_HARNESS_LIMITATIONS.md
```

Distribution: a **directory plugin from git**, `hermes plugins install armoriq/armorHermes --ref <40-hex sha>`. The repo root holds `plugin.yaml` + `__init__.py` (catalog admission needs this shape). Do not rely on the pip entry point: `hermes pm` cannot install arbitrary PyPI packages, Hermes never upgrades pip plugins, and a manual pip install is lost when the Hermes venv is rebuilt. The installer adds `armorhermes` to `plugins.enabled`.

### 5.1 Rules from the Hermes plugin docs (build guide §§2–11)

| Rule | Evidence | What we do |
|---|---|---|
| Install-time security scan. A **dangerous** verdict cannot be forced, and on update it disables the plugin. Runtime code that contains hostile-looking strings (`rm -rf /`, credential paths, agent-config edits) scores dangerous. README `curl … \| sh` one-liners keep full severity | `user-guide/features/plugins.md:836-885`; `hermes_cli/plugins_install_scan.py` | Keep the full shell-guard pattern tables in the **daemon**, outside the plugin tree. The Python prefilter checks paths by prefix, not literal command strings. The README links to the installer page and has no `curl \| sh`. CI runs the scanner on every PR and fails on caution or dangerous |
| `hermes plugins validate` fails if a registered tool or hook is missing from `provides_tools` / `provides_hooks` | build guide §9 | CI gate |
| `pre_tool_call` `block` with no message is silently ignored (= allow) | `hermes_cli/plugins.py:1249-1251` | Every block carries a non-empty message; a unit test asserts it |
| `ctx.dispatch_tool` calls `registry.dispatch` directly, so neither `pre_tool_call` nor middleware runs for tools that another plugin runs | `hermes_cli/plugins_context.py:531-540`; phase 0 F6 | Known gap (§7). The org lock pins the plugin list; `/armor status` lists other enabled plugins |
| A malformed managed-scope file is ignored (fails open) | build guide §11 | `--org` installer validates the YAML after writing, and `/armor status` reports whether the managed lock is active |
| `post_api_request` does not fire for plugin forks or auxiliary calls | build guide §4.3 | Subscribe to `post_api_request` **and** `post_auxiliary_call` for usage and cost |
| Catalog rule 12: no auto-approving, no disabling guards; prompts must fail cleanly under cron and gateway | `developer-guide/plugins/catalog-submission.md:~165-174` | Already our design: we only add blocks. `ask_choice` pickers return None under cron; treat that as "no change" |
| Catalog rule 13: disclose network calls, credential storage and background processes; **telemetry and usage reporting must be opt-in** | `catalog-submission.md:175-180` | Decided: opt-in everywhere, one build (§6.6a) |
| `requires_hermes` is a SemVer floor, enforced at install | `catalog-submission.md:181-185` | `requires_hermes: ">=0.23.5"` in plugin.yaml and the catalog entry |
| The `verified` catalog tier is set by Nous | build guide §8 | Apply after the first public release; community tier until then |

## 6. Full feature-parity spec

Legend for **Source**: C = armorClaude, X = armorCodex, O = armorOpenCode, A = armorAntigravity. "≥3" = must-have (3 or more repos ship it).

### 6.1 Enforcement and decision

| Feature | Source | ArmorHermes implementation |
|---|---|---|
| Pre-call deny | ≥3 | `pre_tool_call` → `{"action":"block","message"}` |
| Gate order | C `engine.mjs:857` | Same 23 steps, with Hermes names: missing name → own tools (exact name **and** toolset `armoriq`) → `/armor` → protected paths → shell guard → coordination tools (`todo_list`, `clarify`) skip → v2 bundle → read fast path → MCP gate → pending plan + auto-ReAnchor → v1 policy + crypto digest → token cache invalidation → silent refresh → plan check → mint → backend plan-check → CSRG proofs → verify-step → expiry → step args → intent required → hold / ask |
| Workspace modes Quiet / Show in chat / Block + `ARMORIQ_ORG_MODE=enforce` | ≥3 | Daemon syncs `/policies/profiles/active`; Show in chat = `ctx.post_message` from `pre_tool_call` (on a thread with copied contextvars, so the 30 s hook timeout is never at risk) |
| `would_be` / `would_be_code` / `would_be_reason` audit fields, `X-ArmorIQ-Monitor-Aware: 1` | ≥3 | Service (copied core) |
| v2 bundle: org floor + agent layer, shadow policies logged; strictest of v1 + v2; v1 fallback on 403/404 | ≥3 | Service (copied core) |
| Fail closed: bundle unavailable or stale, `agent_inactive`, internal error, bad payload, unknown mode | ≥3 | Daemon verdicts + Python client: any socket error / timeout (connect 1.5 s, reply 10 s) / bad reply → block non-read in enforce |
| `backend_unreachable` (2 s probe, 30 s recheck, reads run) | ≥3 | Service (posture state) |
| 401 → `login_required`, 402 → `billing_blocked` (block non-read) | X, O, A (C differs) | Follow the majority. armorClaude's 401 = local-only is the outlier |
| `account_revoked`, `relogin_required` (403) pauses pumps | O, A | Service (copied core) |
| v2 hold → workspace approval request (`/iap/sdk/enforce` + `/delegation/request`) | ≥3 | Always **block** with the hold message, never a host prompt (OpenCode rule: auto-accept clients would approve it). `/armor status` shows pending holds |
| `require_approval` (ask) | C, X | **Block** with a clear message and file a workspace approval request, like a hold. Never return `approve`: YOLO, `approvals.mode: off` and unattended turns approve it silently, and no public API detects them (phase 0 F7) |
| MCP deny-by-default: unknown server → ask once, auto-register with backend; denied server → `mcp_server_denied` | C, X | Server from `registry.get_toolset_for_tool(name)` (`mcp-<server>`). Inventory from `load_config_readonly()["mcp_servers"]` + registry. Call-time gate only: Hermes has no seam to veto server startup |
| `reviewRequired` MCP tool hold | X, O, A | Service (copied core) |
| Workspace folder policy for file tools **and** shell operands | X, O, A | Hermes adapter extracts paths from `write_file`, `patch`, `read_file`, `search_files`, `terminal`, `process_manage`, and from `execute_code` code bodies (best effort) |
| Intent plan required, drift deny, plan check before mint | ≥3 | Plan tool `armoriq_register_intent_plan` (receives `session_id` / `conversation_id`); plan keyed by `conversation_id`; daemon mints **before** the tool returns |
| Token mint with compiled policy, silent refresh near expiry, revoke at session end | ≥3 | Daemon. Revoke runs in the background after `on_session_finalize` |
| Subagent plan inheritance, `delegateSubtree` | O, A, C | Children share `conversation_id`; `subagent_start` (with `parent_session_id`, `child_session_id`) tells the daemon to scope a subtree |
| Auto-ReAnchor of plan deltas; max 2 plan revisions per message | C; O, A | Service (copied core) |
| CSRG proofs, remote verify-step | C, A | Service (copied core) |
| Allow-all policy = `intent=capture` (never blocks) | C | Daemon |
| Read-only fast path | ≥3 | Adapter capability map (§6.9) |
| Second gate | O (`deepFreeze`) | `pre_tool_call` and `tool_execution` middleware call the same `decide()`, cached per call (`session_id` + `tool_call_id`, or an args hash when `tool_call_id` is empty). Whichever runs first asks the daemon; middleware denies with an error result (never raises) (phase 0 F2) |
| Linear-time regex for user patterns | O, A | Service (copied core) |

### 6.2 Policy management (human-only)

All via `ctx.register_command("armor", handler)`. The handler output goes to the human, never to the model. It works in CLI, TUI, desktop and gateway chats. Pickers use `ctx.ask_choice` (buttons in Telegram/Slack/Discord, numbered list elsewhere).

| Command (armorClaude grammar, `armor-policy-commands.mjs:1789, 1986`) | Notes |
|---|---|
| `help`, `status` | `status` from armorOpenCode: mode, plan, token, bundle, backend posture, pending holds, coverage gaps (§7) |
| `yes`/`y`/`approve`/`ok`, `no`/`n`/`reject`/`deny` | Confirms or rejects the staged proposal (30-minute expiry) |
| `list`, `view`, `export`, `reset` | |
| `rebind` (`refresh-token`, `repair-token`) | |
| `default <allow\|deny\|hold>` | |
| `add allow\|deny\|hold\|require_approval <Tool,...>`, `remove <rule-id>` | Natural language with multiple rules supported, as in C |
| `stage`, `draft validate`, `draft edit`, `revise <id> "<instruction>"`, `confirm [id] [save <name>]`, `cancel [id]` | Draft → stage → confirm lifecycle |
| `template <name>` / `template a,b,c` | All 8 templates: `all-allow`, `strict-read-only`, `balanced`, `lockdown`, `architect`, `quality-guardian`, `velocity-machine`, `night-owl`; multi-template = most restrictive merge |
| `sync` | |
| `mcp list \| approve <server> \| deny <server>` | |
| `profile list\|save\|switch\|delete <name>\|push <name>\|pull` | |
| First-run template picker | `ask_choice` on the first empty or `help` `/armor` call (one marker file, `first-run.json`); default from `config_schema` `default_template`. With no picker (cron, a gateway with no person, `plugins.isolation: host`) or no answer, the `/armor template <name>` list is printed instead |

Model-facing tools (registered with `ctx.register_tool`, toolset `armoriq`): `armoriq_register_intent_plan`, `armoriq_policy_read`, `armoriq_trust_reanchor`, `armoriq_trust_revoke`, `armoriq_trust_delegate`. **No policy-write tool** (armorClaude removed `policy_update` on purpose).

### 6.3 Identity and accounts

| Feature | ArmorHermes implementation |
|---|---|
| `armoriq login --product armorhermes`, v2 credential store, dev login for staging | Installer runs it; daemon reads with the SDK `loadLoginContext` |
| Device id (`~/.armoriq/device-id`), `X-ArmorIQ-Client: armorhermes/<ver>` | Daemon |
| Org-mode sync and cache bound to login; per-login state binding | Service (copied core) |
| Credentials directory watcher (login change without restart) | Daemon (from A) |
| Signed out = monitor; not-connected notice | Banner (§6.5) |

### 6.4 Self-protection (all modes, monitor too)

Block for `terminal`, `process_manage`, `execute_code`, `write_file`, `patch` any write or command that targets:

- `~/.armoriq/**` (credentials, policy, state). Also block **reads** of `~/.armoriq` credentials (O, A);
- `~/.hermes/plugins/armorhermes/**`, the pip install path of `armorhermes`, the daemon socket, binary and service file;
- `~/.hermes/config.yaml` keys `plugins.*`, `approvals.*`, `command_allowlist`, `openai_runtime`, `hooks`, `security.approval.transport`;
- `hermes plugins disable|remove|uninstall|update`, `hermes config set`, `hermes -z`, `--yolo`, `--safe-mode`, `HERMES_SAFE_MODE`, `HERMES_MANAGED_DIR`, `--ignore-user-config`;
- `kill` / `pkill` / `launchctl` / `systemctl` aimed at the daemon.

Use a real lexer: port armorClaude `shell-guard.mjs` (redirects, `rm`, `mv`, `cp`, `sed -i`, `dd of=`, `tee`, `cd` tracking, `sudo`/`env`/`xargs` wrappers) plus Antigravity `guard.ts` cases (interpreters, `find -exec`, `tar`). The guard runs in the daemon; the Python prefilter covers the case where the daemon is down. Files are written owner-only and atomically. Secrets are redacted from audit rows.

**Org lock (managed scope).** `install_armorhermes.sh --org` writes a root-owned `/etc/hermes/config.yaml` that pins `plugins.enabled` (lists replace, so include every plugin the user needs), `plugins.disabled` (the admin's entries without armorhermes), `approvals.mode: manual`, `model.openai_runtime: auto` (Hermes' own runtime; the Codex app-server's tool calls are invisible), and optionally `plugins.entries.armorhermes.settings`. F5 confirms both lists are needed: a pinned enabled list alone still lets `hermes plugins disable` unload the plugin. `installer/org_lock.py` renders the merged file as the user and refuses a malformed one; the installer puts it in place with `sudo install` only, and `--org-remove` puts back what the lock changed: `armorhermes-lock.json` beside the config records each pinned key before the first lock (Hermes reads only `config.yaml` and `.env` there), keys the admin changed since are kept, and a config or folder the lock created is removed. The lock does not stop `--safe-mode`, `hermes plugins remove`, deleting the plugin folder or a `HERMES_MANAGED_DIR` override.

### 6.5 UX surfaces

| Feature | Hermes seam |
|---|---|
| Session banner (mode, login, policy, coverage) | `ctx.post_message` from `on_session_open` (local surfaces) and `on_session_start` (gateway chats) |
| Not-connected / sign-in reminder | Same banner, once per session |
| Show-in-chat notice: `ArmorIQ would block this call in Enforce (<reason>). Monitor let it run.` | `post_message` from `pre_tool_call`. Classic CLI shows it at the end of the turn (Hermes limit) |
| Allow-path notice naming the matched policy (Gemini) | Optional, Show-in-chat mode only |
| Plan directive | Stable rules: `ctx.register_system_prompt_section` (≤4,000 chars, frozen per session). Per-session state: `pre_llm_call` context (re-inject each turn) |
| Standard deny / hold / unreachable / login / billing wording | Same wording as the other plugins, copied into the service |
| Self-update notice, 402 upgrade nudge, usage-sync-off notice | `post_message`, once per session |
| Exit summary | Return a string from `on_session_finalize` (shown to the human) |
| Status line | No CLI/TUI seam. Use `/armor status` plus a keyed `post_message` that is edited in place (TUI/desktop). Desktop status-bar item via `desktop/plugin.js` (phase 2, §4b) |

### 6.6 Audit, observability, usage

| Feature | ArmorHermes implementation |
|---|---|
| Durable outbox → `/iap/audit/batch`, per-row ack, `client_row_id`, a row for every block, rows linked to plan step (`step_index -1` off-plan) | `post_tool_call` + gate verdicts → daemon outbox |
| Deciding-policy attribution with shadow verdicts, `local_overrides`, param sanitization | Service (copied core) |
| OTel traces: root, policy, tool and generation spans; durable trace spool + lease shipper | Build spans from hooks: turn (`pre_llm_call` → `post_llm_call`), generation (`post_api_request`, `api_request_error`; `pre_api_request` is not observed), tool (`post_tool_call` with `duration_ms`, `status`; no output text), subagent links (`subagent_start/stop`). Times come from each event's `at`, so a replayed spool keeps real timings. Correlate on `session_id`, `conversation_id`, `api_request_id`, `tool_call_id`. Shipping via the SDK telemetry runtime in the daemon; a 401, 402, 403 or 409 keeps the batch |
| Hourly usage sync with per-call records, token counts, cost | `post_api_request.usage` (+ `post_auxiliary_call`). The usage batch has no cost field, so cost goes on the model span as `gen_ai.usage.cost_usd` with `armoriq.cost.provenance: estimated`, from the SDK price table (`computeCostUsd`), the same table the other plugins use. A later upgrade can read Hermes' own estimate |
| Session titles, turn latency | Turn latency from `pre_llm_call` to `post_llm_call`. No session titles: SDK 0.8.24 has no Hermes `titleSource` |
| Device history backfill | Hermes' read-only reader (`hermes_state`), child sessions included, once per login after opt-in, in batches of 500. Sessions active since consent are left to live sync. `hermes_state` goes away in Hermes 0.27; there the backfill is skipped |
| Anonymous daily usage ping with opt-outs (`DO_NOT_TRACK`, `ARMORIQ_USAGE_PING_DISABLED`) | Daemon, as in X and O. The body follows install-ping contract v1 with an empty `localCounts`. The contract's plugin list does not have `armorhermes` yet, so the backend refuses the ping until the product is registered (phase 5) |

### 6.6a Data sharing: opt-in everywhere (decided 2026-12-01)

One build, same behavior from the catalog and from our installer. This meets catalog rule 13 and avoids two code paths.

| Data | Default | Why |
|---|---|---|
| Audit rows (allow / deny / hold decisions, sanitized) | **On** when signed in | This is the product, not telemetry. Disclosed in the README, the login screen and the catalog PR |
| OTel traces and spans | **Off** until opt-in | Telemetry (rule 13) |
| Hourly token usage and cost sync | **Off** until opt-in | Usage reporting (rule 13) |
| Anonymous daily usage ping | **Off** until opt-in | Telemetry (rule 13) |
| Device history backfill | **Off** until opt-in | Reads outside the plugin's own data |

How a user opts in:
- One question in the first-run picker, after the policy template: "Share traces, token usage, past session totals and an anonymous daily ping with ArmorIQ? You can change this with /armor settings telemetry on|off." (`ctx.ask_choice`, Yes/No). Under cron and gateway runs with no person, the answer is "no change", and the question is not asked again once the first-run marker exists.
- Change it later with `/armor settings telemetry on|off`. The choice is stored per login in `~/.armoriq/armorhermes/settings.json` with the login binding, so a new account starts with telemetry off. `/armor status` shows `Telemetry: on (you)` or `off`.
- Org admins turn it on for everyone with `plugins.entries.armorhermes.settings.telemetry: true` in the root-owned managed config (`installer/org_lock.py --telemetry`). That counts as the org's opt-in, and `/armor status` shows `Telemetry: on (org)`; `/armor settings telemetry off` is refused. A later `--org` without `--org-telemetry` (or `--org-remove`) turns it off, which withdraws through the same path as the user's own switch. The service trusts the org claim only from a banner signed with `daemon.key` and keeps it in `org.json`, so a restart still withdraws.

This differs from armorClaude, armorCodex and armorOpenCode, which turn traces and usage sync on by default when signed in. Do not port their defaults.

### 6.7 Install, update, uninstall

| Feature | ArmorHermes implementation |
|---|---|
| curl one-liner + dev channel (staging) | `install_armorhermes.sh` and `_dev` (hosted at the first public release). Thin shell: prerequisites, download, `SHA256SUMS`, unpack, then `armorhermes-service install`. |
| Prerequisite checks | Hermes ≥ 0.23.5, Node 22+, and the Hermes venv Python 3.11+. All three before the download. |
| Steps | Verify and unpack the release → `armorhermes-service install --from` copies the three files to `~/.armoriq/armorhermes/bin`, writes `config.json`, starts the launchd agent or systemd unit, pins `hermes plugins install armoriq/armorHermes/armorhermes --enable --ref <sha>`, runs `hermes plugins doctor --ci` and one signed socket decision, then signs in (login last, so a failed check leaves no login). Any failure restores the previous files, service and pin, or leaves nothing. |
| Re-run updates; self-update with opt-out env var | Re-running upgrades in place and keeps the login. Every 6 h the service checks `latest` / `dev-latest`, verifies, swaps its bundle (bundle first, wrapper last) and exits 75; launchd/systemd restart it. `ARMORHERMES_NO_AUTO_UPDATE=1` opts out. The plugin pin moves only for an installer install (`.install-metadata.json`); a catalog install gets a notice. The next banner names the update once. |
| `--uninstall` keeps the login; `--purge` removes data | Stop and remove the unit, `hermes plugins remove armorhermes`, delete `bin/`; keep `~/.armoriq/credentials.json` and the product data. `--purge` deletes `~/.armoriq/armorhermes`; `--logout` removes the ArmorHermes profile. Under an org lock it refuses and names the admin. |
| `--org` managed-scope lock | §6.4. `installer/org_lock.py` (Hermes venv Python, as the user) renders both plugin lists, `approvals.mode: manual`, `model.openai_runtime: auto` and org telemetry; `sudo install` writes it root-owned `0644`; malformed files refused; `--org-remove` undoes it. |

### 6.8 Performance

- Gate budget: p50 < 1 ms, p95 < 5 ms on the socket round trip (Antigravity p50 2.5 ms including process spawn; we have no spawn).
- Policy bundle cache with ETag revalidation (60 s), shared posture state, lazy daemon start with a 3 s budget.
- Lifecycle hooks never block exit: they only enqueue to the daemon.

### 6.9 Tool-name and capability map (Hermes → canonical)

| Hermes | Canonical | Capability |
|---|---|---|
| `terminal`, `process_manage` | Bash | shell |
| `execute_code` | Bash (code body inspected) | shell |
| `computer_use` | ComputerUse | shell |
| `write_file` | Write | write |
| `patch` | Edit | write |
| `skill_manage`, `memory` | own names | write (persist into later sessions) |
| `cronjob_manage` | own name | write (runs later, outside this session) |
| `browser_vault` | own name | write (secrets) |
| `read_file` | Read | read |
| `search_files` | Grep | read |
| `session_search`, `vision_analyze` | own names | read |
| `web_search` | WebSearch | web |
| `web_extract` | WebFetch | web |
| `browser_cdp`, `browser_exec`, `browser_dialog`, other `browser_*` | Browser | web |
| `delegate_task` | Task | other |
| toolset `mcp-<server>` | `mcp__<server>__<tool>` | mcp |
| toolset `armoriq` | own tools | exempt |

The map lives in `service/src/hermes/tools.ts`. armorGemini's CHANGELOG 0.3.2 notes it belongs on the backend long-term. Rules for how the service reads a call:

- Relative paths and `~` in `path` and `workdir` are resolved against the session `cwd` the plugin sends; `search_files` with no path searches the `cwd`.
- A `Write` rule also reaches `patch`, because a V4A patch can add files. Each file a patch touches is judged as its own write.
- `web_extract` with several URLs is judged once per URL; the strictest verdict wins.
- `process_manage` input is judged as the shell command it completes (`combined_input`), never a `command` the model supplies.

### 6.10 Testing and CI

- Python: pytest with a temp `HERMES_HOME`, a real `PluginManager` (`hermes_cli.plugins._reset_plugin_managers_for_tests()`), sockets blocked except loopback. Pattern: `tests/hermes_cli/test_plugin_ask_choice.py`.
- E2E: real `hermes chat` against `tests/fakes/fake_llm_provider.py` (`FakeLLMServer`, scripted tool calls) and a stub ArmorIQ backend (armorOpenCode `bench/lib/stub-*.ts`).
- Gates: `hermes plugins doctor --ci`, `hermes plugins validate` (private-import lint), parity test against armorClaude verdicts on recorded payloads, latency bench in CI, a regression test per fix (`// regression: #N`).
- CI: macOS + Linux, release from CHANGELOG with a version-bump check, branch sync, dependabot, CodeQL, PR-size check.

### 6.11 Docs and product registration

- Ship README, CHANGELOG, QUICKSTART, POLICY_GUIDE, SECURITY, DATA_RETENTION and `HERMES_HARNESS_LIMITATIONS.md` (§7).
- Register slug `armorhermes` everywhere listed in `armorAntigravity/docs/PRD.md` §8:
  - conmap-auto `PRODUCT_SLUGS`, `TOOL_PRODUCTS`, `PLUGIN_RELEASES` (stable + dev) — the first two ship in phase 5; `PLUGIN_RELEASES` lands with the first release after phase 6;
  - SDK, console enumerations, platform-proto `ProductSlugSchema` — with the first release;
  - admin (product type, routes, nav) — phase 5;
  - landing installer and privacy policy, armoriq-docs, console install command and update modal — with the first release.
- Phase 5 also updates armoriq-tools: the docs "supported producers" table, the analytics upload banner scope and the `tokenstat` harness map.

### 6.12 Not ported (deliberately)

- Claude-only harness features: UserPromptExpansion, ExitPlanMode capture, OPA PDP / `settings enforcement` (legacy).
- Migration shims (monitor stand-in restore, slug fallback).
- Codex `policy_update` / `policy_command` MCP tools and the `Policy new:` syntax.
- Codex hosted MCP / Apps SDK work.

## 7. Hermes limits (state them in `/armor status`, the banner and `HERMES_HARNESS_LIMITATIONS.md`)

1. Codex app-server runtime tool calls are invisible (blocked by config in org mode).
2. Raw `subprocess` / `os` calls inside `execute_code` bodies and inner effects of shell scripts are opaque. Recommend docker or ssh terminal backends.
3. Safe mode, `--ignore-user-config`, safe-worker mode, `hermes plugins disable|remove`, a failed `register()` and `plugins.isolation: host` all drop the plugin. Managed scope locks only `plugins disable` (through the pinned lists); the rest stay open.
4. `approve` can be auto-approved by YOLO, `-z` and unattended modes, so ArmorHermes never uses it (§6.1).
5. No status-line seam in the classic CLI / TUI; classic CLI notices appear at the end of the turn.
6. No veto of MCP server startup; gating is per call.
7. TUI side agents (`/background`, `btw`) may run outside parent controls; verify in phase 0.
8. Hermes-internal auxiliary LLM calls are observe-only.
9. Tools that another plugin runs through `ctx.dispatch_tool` skip both `pre_tool_call` and middleware (phase 0 F6).

## 8. Delivery plan

| Phase | Scope | Exit gate |
|---|---|---|
| 0. Spike (1–2 days) | Record real hook payloads for every tool kind (incl. MCP, `delegate_task`, `execute_code`, side agents); confirm `plugins.enabled` can be pinned in managed scope; confirm `rule_key` uniqueness defeats "always"; confirm `tool_execution` middleware runs for `ctx.dispatch_tool`; run the install scanner on a skeleton plugin | Payloads in `spike/payloads/`; findings in `spike/FINDINGS.md` |
| 1. Python plugin core | `register()`, gate + middleware, fail-closed client, self-protection prefilter, plan + trust tools, banner, `/armor status` | `doctor --ci` + `validate` pass; pytest green, no network |
| 2. ArmorHermes service | `service/` (§4a, §4b): socket server with reply MAC, tool map, v2 bundle, MCP gate, folder + shell-operand policy, plan/token, holds, audit outbox, gateway notices, desktop status-bar item | Parity tests against armorClaude verdicts on recorded payloads; e2e against the real service |
| 3. Policy UX | Port `armor-policy-commands.mjs` into the daemon; full `/armor` grammar, 8 templates, draft/stage/confirm, profiles, first-run picker | Each subcommand has a test |
| 4. Observability + usage | Spans from hooks, trace spool, usage sync, backfill, usage ping | Traces visible in the console for one real session |
| 5. Install + org lock | Installer (`--dev`, `--org`, `--uninstall`, `--purge`), self-update, product registration across repos | Fresh machine: install → monitor; login → workspace mode; uninstall keeps login |
| 6. Hardening | E2E with `FakeLLMServer` + stub backend, latency bench, docs | CI green on macOS + Linux; PRD Appendix A bug list all covered |

Phases 1–2 and 3–4 can run in parallel once phase 0 is done.

## 9. Open questions

1. ~~One shared daemon for Antigravity and Hermes, or a separate copy per product?~~ Decided: separate. ArmorHermes has its own service and depends on no other plugin (§4a).
2. ~~401 handling~~ Decided: deny non-read, reads run (§4b).
3. ~~v1 surfaces~~ Decided: CLI, TUI, gateway chats and the desktop status-bar item (§4b).
