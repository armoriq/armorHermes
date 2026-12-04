# ArmorHermes

ArmorIQ intent-based security for [Nous Research Hermes Agent](https://hermes-agent.nousresearch.com/docs/).

ArmorHermes checks every tool call Hermes makes before it runs: shell commands, file edits, web and browser tools, MCP tools, sub-agents and `execute_code`. Each call is allowed, blocked, or held for approval by your ArmorIQ policy, and every decision is written to an audit log. The plugin also protects itself: the agent cannot read ArmorIQ credentials, edit the policy layer or turn the plugin off.

> **Status: in development, not for production.** Phases 0–3 are built: the Hermes plugin core, the local ArmorIQ service that makes policy decisions, and the `/armor` policy commands. Without the service the plugin runs its self-protection guard and treats the service as "not running" (see [Without the service](#without-the-service)).

## Contents

- [How it works](#how-it-works)
- [Features](#features)
- [Install (developer preview)](#install-developer-preview)
- [Using it](#using-it)
- [Data and privacy](#data-and-privacy)
- [Security model](#security-model)
- [Development](#development)
- [Roadmap](#roadmap)
- [Docs](#docs)

## How it works

```
Hermes (CLI, TUI, desktop, Telegram/Slack/Discord gateway, cron)
  │  every tool call
  ▼
armorhermes plugin (Python, inside Hermes)
  ├─ self-protection guard ── blocks secret reads and policy-layer changes, in every mode
  ├─ gate on pre_tool_call ─┐  one decision per call, enforced at both points
  ├─ gate on tool execution ┘
  ├─ /armor command, banner, plan tools
  └─ events (audit, usage) ── background, never blocks
  │  unix socket (docs/PROTOCOL.md)
  ▼
ArmorIQ local service
  ├─ workspace policy (org floor + agent policy), intent plan and token
  ├─ holds → approval requests in the ArmorIQ console
  └─ audit outbox → ArmorIQ backend
```

- The plugin hooks `pre_tool_call` and the `tool_execution` middleware and enforces the same decision in both, so a call is still checked when Hermes skips one of them.
- The agent first registers an intent plan with `armoriq_register_intent_plan`. Calls outside the plan, or against policy, are blocked with a reason the model can read.
- Holds and "require approval" rules block the call and file an approval request in the ArmorIQ console. ArmorHermes never uses Hermes' own approval prompt, because YOLO and unattended modes approve it without asking.

## Features

Built to match the other ArmorIQ plugins (ArmorClaude, ArmorCodex, ArmorOpenCode, ArmorAntigravity). Status by phase:

| Feature | Status |
|---|---|
| Self-protection guard: secrets, Hermes and ArmorIQ settings, plugin files, managed config, Hermes install, tamper commands | ✅ phase 1 |
| Gate on every tool call, fail-closed in Block mode, reads keep working when the service is not running | ✅ phase 1 |
| Model tools: register plan, read policy, reanchor, revoke, delegate | ✅ phase 1 (need the service) |
| `/armor help` and `/armor status` | ✅ phase 1 |
| Session banner, plan directive, audit and usage events | ✅ phase 1 (sent to the service) |
| Workspace modes Quiet / Show in chat / Block, org + local policy, intent tokens, holds, MCP server approval, folder rules | ✅ phase 2 |
| Full `/armor` policy commands: templates, drafts, profiles, MCP approve/deny, telemetry setting, first-run picker | ✅ phase 3 |
| Traces and usage reporting (opt-in) | ✅ phase 4 |
| One-line installer, org lock, self-update, uninstall that keeps your login | phase 5 |

## Install (developer preview)

Requirements: Hermes Agent `>= 0.23.5`.

```bash
hermes plugins install armoriq/armorHermes/armorhermes --enable
```

Always install the `armorhermes` folder, not the repository root: Hermes scans what it installs, and the repository's docs quote attack commands on purpose (they describe what the guard blocks).

Pin a reviewed commit with `--ref <40-character commit SHA>`. Check the install:

```bash
hermes plugins doctor armorhermes --ci
```

Then start a Hermes session and run `/armor status`.

### Lock it on for an organisation

A user or the agent can disable a plugin. To prevent that, an admin pins it in the root-owned managed config, `/etc/hermes/config.yaml`. Pin both lists. A pinned list replaces the user's list, so include every plugin your users need:

```yaml
plugins:
  enabled:
    - armorhermes
  disabled: []
```

The phase 5 installer writes this for you with `--org`.

## Using it

### Commands (human only)

| Command | What it does |
|---|---|
| `/armor help` | List the commands |
| `/armor status` | Mode, sign-in, plan, token, policy and service state, plus known Hermes limits |
| `/armor list`, `view`, `export` | Show the local policy |
| `/armor add`, `remove`, `default`, `template`, `reset` | Stage a policy change; `/armor yes` applies it, `/armor no` drops it |
| `/armor draft`, `revise`, `stage` | Check a policy JSON, change it, then stage it |
| `/armor confirm [id]`, `cancel [id]` | Apply or drop the staged change by its id |
| `/armor sync`, `rebind` | Pull the workspace policy; clear this conversation's intent token |
| `/armor mcp`, `profile`, `settings` | MCP server approvals, saved policies, telemetry opt-in |

The first `/armor` or `/armor help` offers a starting template (`ctx.ask_choice`). Where no picker can ask (cron, a gateway with no person, `plugins.isolation: host`) it prints the `/armor template <name>` list instead. Set `default_template` in the plugin settings to choose which one is offered first.

Command output goes to you, never to the model.

### Model tools

| Tool | Purpose |
|---|---|
| `armoriq_register_intent_plan` | Declare the goal and the tool calls the agent intends to make |
| `armoriq_policy_read` | Read the active policy |
| `armoriq_trust_reanchor` | Replace the plan with a revised one (checked by policy) |
| `armoriq_trust_revoke` | Revoke the active intent token |
| `armoriq_trust_delegate` | Give a sub-agent authority for part of the plan |

If Hermes defers plugin tools behind Tool Search, the plan directive tells the model to find them with `tool_search`.

### Desktop status bar

In the Hermes desktop app, ArmorHermes adds a status-bar item: `ArmorIQ: Block`, `ArmorIQ: Quiet (monitor)`, `ArmorIQ: Show in chat (monitor)`, `ArmorIQ: Monitor (signed out)`, or a warning when the service is not running. Hover or click it for the full `/armor status`. Desktop plugins have their own switch: turn ArmorHermes on in **Capabilities → Plugins**. The item reads `/api/plugins/armorhermes/status`, served by `armorhermes/dashboard/plugin_api.py`.

### Without the service

| State | Calls that change things | Reads |
|---|---|---|
| Fresh install, never set up | allowed (monitor) | allowed |
| Signed out, or workspace in Monitor | allowed | allowed |
| Installed and in Block mode, service not running | **blocked** | allowed |
| Service answers with a bad reply or times out | **blocked** | **blocked** |

The self-protection guard blocks in every one of these states.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `ARMORHERMES_SOCKET` | `~/.armoriq/armorhermes/daemon.sock` | Where the local service listens. Set by the launcher; the agent cannot change it |
| `HERMES_MANAGED_DIR` | `/etc/hermes` | Hermes' managed config directory. The override and `/etc/hermes` are both protected |

## Data and privacy

- **Audit rows** (allow, block and hold decisions, with secrets redacted) go to your ArmorIQ workspace when you are signed in. They are the product.
- **Traces, usage reporting, the daily ping and history backfill are one opt-in switch.** The first-run picker asks: "Share traces, token usage, past session totals and an anonymous daily ping with ArmorIQ?" The answer is stored per login in `~/.armoriq/armorhermes/settings.json`; a new account starts off. Change it with `/armor settings telemetry on|off`, and see it in `/armor status` as `Telemetry: on (you)` or `off`.
- When it is on, the service sends OTel spans for turns, policy decisions, tools and model calls; hourly token usage; the session totals in Hermes' history once per login; and one anonymous daily ping (install id, plugin and version, OS, signed in or not). Model spans carry a cost estimate from the SDK price table, marked `estimated`. Prompts, replies, message history, tool output and session titles are never exported: a tool span has the tool name, ok or error, the duration, and its arguments with secrets removed and any text field (content, message, goal, prompt and the like) or string over 256 characters replaced by its length. `DO_NOT_TRACK=1`, `ARMORIQ_USAGE_PING_DISABLED=1` or `"usagePing": false` in `~/.armoriq/settings.json` stops the ping even when the switch is on; the service reads the variables when it starts.
- The ping uses `~/.armoriq/install-id`, a random id shared by every ArmorIQ plugin on this machine, and a daily claim file under `~/.armoriq/reach/v1/armorhermes/`. With telemetry off, neither is written, nothing under `~/.armoriq/armorhermes/traces/` or `usage/` is written, and no telemetry request is made. A telemetry failure never blocks or delays a tool call.
- `/armor settings telemetry off` also drops what the service holds in memory and deletes the traces and usage that were captured but not sent yet. Turning it on again starts from nothing.
- Audit rows are not telemetry: when you are signed in they are sent with the switch off, and a row can include the tool's output (secrets redacted, at most 2,000 characters).
- Events keep only an allow-list of fields per hook, strings are capped, and API keys, tokens, private keys and passwords are replaced with `[redacted]` before they leave the plugin.
- When the service is not running, events wait in an owner-only spool file under `~/.armoriq/armorhermes/` (5 MB cap).

## Security model

- Only you can change policy. `/armor` requests are signed with the service key, which the guard keeps unreadable, so a tool the agent starts cannot send one. A confirmed workspace policy is enforced over local changes; local changes apply when the org has none.
- The self-protection guard runs before any policy decision, in every mode. What it protects, the commands it blocks on purpose, and its known limits are in [docs/GUARD.md](docs/GUARD.md).
- The guard is defence in depth, not a sandbox. It checks code as text, so code that builds a protected path at run time gets past it; the policy service decides on shell and code capability. For an organisation, the real lock is the managed config above plus normal file permissions. For untrusted work, run Hermes with a Docker or SSH terminal backend.
- Hermes limits that no plugin can close:
  - Tools another plugin runs with `ctx.dispatch_tool` skip all hooks.
  - Another plugin's `pre_tool_call` `modify` can change arguments after ArmorIQ decided.
  - Hermes started with `--safe-mode`, or with the plugin disabled, loads no plugin. Only the managed config prevents that.
  - The Codex app-server runtime runs its own shell and patch tools without plugin hooks.

Report security issues privately to the ArmorIQ team, not in a public issue.

## Development

```bash
uv venv .venv -p 3.14
uv pip install --python .venv/bin/python pytest==9.1.1 ruff
.venv/bin/python -m pytest            # unit tests, no network
.venv/bin/ruff check armorhermes tests
```

End-to-end tests run real Hermes with a scripted model, against the real service and a stub service. They need a local Hermes checkout (default `~/.hermes/hermes-agent`, or set `HERMES_AGENT_DIR`):

```bash
.venv/bin/python -m pytest -m e2e
```

The local service (`service/`, TypeScript) needs [bun](https://bun.sh) to build and test, and Node 22+ to run:

```bash
cd service && bun install
bun run test                 # unit tests under a temporary HOME, no network
bun run typecheck
bun run build                # dist/armorhermes-service (shell wrapper) + dist/armorhermes-service.js (Node bundle)
```

Run the service by hand with `service/dist/armorhermes-service` (it needs Node 22+; set `ARMORHERMES_NODE` to use another Node). It listens on `~/.armoriq/armorhermes/daemon.sock`, logs to `~/.armoriq/armorhermes/logs/service.log` and stops on SIGTERM. A local v1 policy can go in `~/.armoriq/armorhermes/policy.json`. The installer and the background service registration come in phase 5.

The end-to-end tests build the service and run real Hermes against it, and against a stub service for the plugin's own plumbing.

Check the plugin the way Hermes and its catalog do:

```bash
hermes plugins doctor ./armorhermes --ci
```

```bash
hermes plugins validate ./armorhermes
```

| Path | What |
|---|---|
| `armorhermes/` | The Hermes plugin (`plugin.yaml`, `register(ctx)` in `__init__.py`) |
| `armorhermes/guard.py`, `programs.py`, `shell_syntax.py` | Self-protection guard |
| `armorhermes/gate.py`, `client.py`, `posture.py` | Decision gate, service client, fallback when the service is not running |
| `armorhermes/agent_tools.py`, `commands.py`, `notices.py`, `observe.py` | Model tools, `/armor`, banner and directive, events |
| `service/` | The local ArmorHermes service; `service/UPSTREAM.md` lists code copied from other ArmorIQ plugins |
| `tests/` | Unit tests; `tests/integration/` drives real Hermes |
| `spike/` | Phase 0 recorder and real Hermes hook payloads |

Pull requests target `dev`, stay under 1,000 changed lines, and need signed commits and one approval.

## Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Record real Hermes hook payloads, settle the open questions | ✅ done |
| 1 | Python plugin core: guard, gate, client, tools, command, events, wiring | ✅ done |
| 2 | ArmorHermes' own local service: policy, plan and token, holds, MCP gate, folder rules, audit outbox, gateway notices, desktop status bar | ✅ done |
| 3 | Full `/armor` policy commands | ✅ done |
| 4 | Traces, usage and cost reporting (opt-in) | shipped |
| 5 | Installer, org lock, self-update, product registration | planned |
| 6 | Hardening: latency budget, CI on macOS and Linux, docs | planned |

## Docs

- [docs/DESIGN.md](docs/DESIGN.md): architecture, full feature list and delivery plan
- [docs/PROTOCOL.md](docs/PROTOCOL.md): plugin ↔ service protocol
- [docs/GUARD.md](docs/GUARD.md): self-protection rules, intended blocks and limits
- [docs/HERMES_PLUGIN_GUIDE.md](docs/HERMES_PLUGIN_GUIDE.md): how Hermes plugins are built, tested and listed
- [spike/FINDINGS.md](spike/FINDINGS.md): what real Hermes runs showed in phase 0

## License

MIT. See [LICENSE](LICENSE).
