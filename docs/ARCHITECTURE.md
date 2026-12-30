# Architecture

ArmorHermes has two parts: a Python plugin that runs inside Hermes Agent, and a local ArmorIQ service that makes the policy decisions. The installer sets up both.

| Part | Where it runs | What it does |
|---|---|---|
| Plugin (`armorhermes/`) | Inside every Hermes process: CLI, TUI, desktop, messaging gateway, cron | Gates every tool call, runs the self-protection guard, registers the `/armor` command and the model tools, shows the banner and notices, and sends session events to the service |
| Service (`service/`) | One background process per user (launchd agent on macOS, systemd user unit on Linux), Node.js 22+ | Holds the policy and the intent plans, decides each call, talks to the ArmorIQ backend, and keeps the audit, trace and usage outboxes |
| Installer (`installer/`) | Once, from a shell | Verifies a signed release, installs the service and the plugin, signs in, and can lock the plugin on for an organisation |

```
Hermes (CLI, TUI, desktop, gateway, cron)
  │  every tool call
  ▼
armorhermes plugin ── self-protection guard (every mode)
  │  pre_tool_call and tool_execution: one decision, enforced at both
  │  unix socket, signed JSON lines (PROTOCOL.md)
  ▼
ArmorIQ local service ── policy, intent plans, holds, audit
  │  HTTPS
  ▼
ArmorIQ proxy and token service (CSRG), through @armoriq/sdk
  ▼
ArmorIQ backend ── workspace policy, intent tokens, approvals, traces
```

## How a call is decided

The plugin hooks both `pre_tool_call` and the `tool_execution` middleware. Whichever runs first asks the service; the answer is cached for that call, so both points enforce the same decision and a call is still checked if Hermes skips one of them. A block is returned to the model as a message it can read and act on.

The plan and policy-read tools are always allowed, and the trust tools are allowed unless the service is failing closed. Every other call goes through these checks, and the strictest answer wins (block, then hold, then ask, then allow):

- **Self-protection** ([GUARD.md](GUARD.md)): reads of ArmorIQ credentials, changes to the policy layer, the plugin, Hermes settings and the service, and tamper commands are blocked in every mode.
- **The active policy**: a confirmed organisation policy, or the local policy file when the organisation has none. Shell commands are checked per segment.
- **The intent plan**: a call whose tool is not in the plan registered for this conversation is blocked as drift. Read-only tools need no plan.
- **MCP server approval**: once the policy allows an MCP tool, its server must be approved by the workspace; an unknown server is blocked as pending until then.
- **The workspace policy bundle**: the organisation floor plus the policy for the Hermes agent. Shadow policies are evaluated and logged but never enforced.

A hold or a "require approval" rule blocks the call and files an approval request in the ArmorIQ console; once it is approved, the same call goes through when it is tried again. ArmorHermes never answers with Hermes' own approval prompt, because YOLO and unattended modes approve it without asking.

## Modes

| Mode | Shown as | Behaviour |
|---|---|---|
| Monitor | Quiet | Calls run; each decision is recorded with what Block mode would have done |
| Monitor with notices | Show in chat | As Quiet, and a notice in the chat names each call Block mode would have stopped |
| Enforce | Block | Calls the policy does not allow are blocked |

Quiet and Show in chat are the organisation's Tools mode in the ArmorIQ console (shadow, with or without notices); in them, every call runs except those the self-protection guard blocks. `ARMORIQ_ORG_MODE=enforce` in the service's environment makes the service ignore that setting.

The service is also in monitor mode while signed out, or when `forceMonitor` is `true` in its `config.json` (a reinstall keeps it). There, intent plans and MCP server approval are not required, but block and require-approval rules in the local policy still apply. The self-protection guard applies in every mode.

## Intent plans and tokens

Before changing anything, the model calls `armoriq_register_intent_plan` with its goal, the tools it will use and their arguments (an exact value, `free` for text it will write later, or `deferred` for a value an earlier step returns; a file path is always exact). The service checks the plan against the policy, asks the backend for an intent token, and then checks each call against the plan. A tool outside the plan is blocked. A planned tool called with other arguments still runs, except when a policy holds it: ArmorIQ then compares the arguments too, and the model has to register the plan again. The signed plan names the user message that prompted it by turn and SHA-256, never by its text. A plan can be revised twice per user message. A token expires; after that, changes are blocked until the model registers the plan again, and the model can drop its plan with `armoriq_trust_revoke`. Signing in with another key drops every plan, and the tokens it leaves behind are revoked with the key that minted them. Sub-agents share their parent's conversation and plan.

## Failure behaviour

- If the service is not running, Block mode blocks every call that is not a read. If it times out or sends a malformed or unsigned reply, Block mode blocks reads too. Monitor mode lets calls run in both cases.
- If the backend cannot be reached (no answer in 2.5 seconds, a network error or a 5xx), Block mode lets only read calls run until it answers; the service checks again after at most 30 seconds. Only read calls also run while the subscription is inactive, while the workspace's Tools mode is not yet confirmed, and while no workspace policy has loaded. A failed policy pull keeps the last policy and never loosens it.
- If the backend rejects the device's key, only read calls run until the user signs in again.

## The local service

The plugin and the service talk over an owner-only unix socket. Every reply is signed with a key only the user can read, and policy-changing commands must be signed too ([PROTOCOL.md](PROTOCOL.md)).

The service keeps its state in `~/.armoriq/armorhermes/`, owner-only:

| Path | Contents |
|---|---|
| `bin/` | The service wrapper, its bundle and `release.json` (version and the plugin commit it pins) |
| `config.json` | Channel, backend, `forceMonitor`, and the proxy and CSRG origins of a custom backend |
| `install.json` | Written on the service's first start; its presence tells the plugin the service is set up, so a missing service then blocks changes |
| `daemon.key`, `daemon.sock`, `daemon.lock` | The socket signing key, the socket and the single-instance lock |
| `policy.json`, `profiles.json`, `policy-drafts.json` | The active local policy, saved profiles and drafts |
| `posture.json`, `org-mode.json`, `org.json` | The current mode and sign-in state the plugin reads, the organisation's enforcement mode, and the organisation lock state |
| `settings.json` | The telemetry choice and the login it belongs to |
| `outbox/`, `traces/`, `usage/`, `spool/` | Audit rows, traces and usage waiting to be sent, and events queued while the service was down |
| `policy-pending.json`, `mcp-status.json` | The staged policy change, and MCP server approvals |
| `update.json`, `backfill.json` | The last update check, and the one-time history backfill |
| `bin.prev/` | The previous build, kept during an update until the new one has run |
| `logs/` | The service log |

The ArmorIQ login itself is kept by the ArmorIQ SDK in `~/.armoriq/credentials.json`.

## Releases and updates

A release is `armorhermes-<version>.tar.gz` (the service wrapper, its bundle, `release.json` and `org_lock.py`), `SHA256SUMS` and `SHA256SUMS.sig`. `SHA256SUMS` starts with a header naming the channel and tag, and is signed with an Ed25519 key whose public half is built into the installer and the service. The installer and the updater refuse a release whose signature, channel, tag or checksum does not match.

The service checks for an update every six hours. It verifies and smoke-tests the new build, keeps the old one in `bin.prev/`, swaps the new one in and restarts. If the new build has not run for a minute by its fourth start, the service wrapper restores the old one, and that build is not installed again. `ARMORHERMES_NO_AUTO_UPDATE=1` turns automatic updates off.

## Organisation lock

`--org` writes a root-owned `/etc/hermes/config.yaml` that Hermes applies over every user's settings. It pins both plugin lists with ArmorHermes enabled, sets `approvals.mode: manual`, and sets `model.openai_runtime: auto` so tool calls run through Hermes' own runtime, where the plugin sees them. The config is rendered as the user and only `sudo install` writes it. `armorhermes-lock.json` beside it records what each pinned key held before the lock, so `--org-remove` can put it back. What the lock cannot stop is listed in [HERMES_HARNESS_LIMITATIONS.md](HERMES_HARNESS_LIMITATIONS.md).

## Performance

The gate's budget is a p95 under 5 ms for the socket round trip on a warm service. Session and usage hooks only queue events and never block Hermes.
