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
| One-line installer, org lock, self-update, uninstall that keeps your login | ✅ phase 5 |

## Install (developer preview)

Requirements: Hermes Agent `>= 0.23.5`, Node.js 22+, and the Python from Hermes' own virtualenv. The installer checks all three before it downloads anything.

```bash
bash installer/install_armorhermes.sh
```

The `curl | bash` one-liner is enabled with the first public release; until then, build a release directory and point the installer at it:

```bash
cd service
bun scripts/build-release.ts --version 0.1.0 --plugin-sha "$(git rev-parse HEAD)" --out /tmp/armorhermes-release
# A local release is signed with a key of your own; the installer accepts it only with the URL override.
bun -e 'const c=require("crypto"),f=require("fs");const k=c.generateKeyPairSync("ed25519");f.writeFileSync("/tmp/ah.pem",k.privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});f.writeFileSync("/tmp/ah.pub",k.publicKey.export({type:"spki",format:"pem"}))'
ARMORHERMES_RELEASE_SIGNING_KEY="$(cat /tmp/ah.pem)" bun scripts/sign-release.ts --dir /tmp/armorhermes-release --channel stable --tag v0.1.0
cd .. && ARMORHERMES_RELEASE_URL=file:///tmp/armorhermes-release ARMORHERMES_RELEASE_PUBKEY="$(cat /tmp/ah.pub)" \
  bash installer/install_armorhermes.sh
```

What it does, in order:

1. Downloads `SHA256SUMS`, its Ed25519 signature `SHA256SUMS.sig` and `armorhermes-<version>.tar.gz`. It checks the signature against the key built into the installer (the signed header names the channel and tag, so a dev release cannot pass for stable), then the SHA-256, and unpacks the wrapper, the Node bundle, `release.json` and `org_lock.py` (the script that renders the `--org` lock, covered by the same signature). GitHub downloads are https only.
2. Copies them to `~/.armoriq/armorhermes/bin/`, writes the channel and backend to `config.json`, and starts the background service: a launchd agent (`ai.armoriq.armorhermes`) on macOS or a systemd user unit (`armorhermes.service`) on Linux. The unit carries the absolute Node path and a PATH that finds `hermes`, and restarts after the updater's exit 75. Without a systemd user session (containers, some servers) the installer prints the command to start the service by hand and skips the live check.
3. Pins the plugin with `hermes plugins install armoriq/armorHermes/armorhermes --enable --ref <40-character commit>` (with `--force` when Hermes already has it). Hermes' install scan still runs; a `dangerous` verdict stops the install.
4. Runs `hermes plugins doctor armorhermes --ci` and asks the running service for one real decision over the socket.
5. Signs in with `armoriq login --product armorhermes` (the SDK's device login; no `armoriq` binary on PATH is needed).

Any failure, Ctrl-C included, restores the previous files, service, plugin pin and managed config, or leaves nothing behind, and the command says "Nothing was changed."

Then start a Hermes session and run `/armor status`. Without a sign-in the service stays in monitor mode.

### Install options and the dev channel

| Flag / variable | Meaning |
|---|---|
| `--skip-login` | Install without signing in (monitor mode). |
| `--force-login` | Sign in again even when a login exists. |
| `--dev` (or `install_armorhermes_dev.sh` from a checkout) | The dev channel and `https://staging-api.armoriq.ai`. |
| `--org` | Also write the organisation lock (needs `sudo`). |
| `--org-telemetry` | With `--org`, turn telemetry on for every signed-in user. Without it, `--org` turns org telemetry off. |
| `--org-remove` | Take the ArmorHermes lock out of the managed config and put back what was there before the first `--org` (needs `sudo`). |
| `ARMORHERMES_RELEASE_URL` | A directory holding the archive, `SHA256SUMS` and `SHA256SUMS.sig`, instead of GitHub. |
| `ARMORHERMES_RELEASE_PUBKEY` | With `ARMORHERMES_RELEASE_URL`, the PEM key that signed that release. |
| `ARMORHERMES_NODE` | The Node.js 22+ binary, when `node` on PATH is older or missing. |
| `ARMORHERMES_VERSION` | Install a specific version; the default is the newest release. |
| `ARMORHERMES_CHANNEL` | `stable` (default) or `dev`. |
| `ARMORIQ_BACKEND_URL` | Backend origin, when it is not the default. |

### Uninstall

```bash
bash installer/install_armorhermes.sh --uninstall            # keeps the ArmorIQ login and product data
bash installer/install_armorhermes.sh --uninstall --purge    # also deletes ~/.armoriq/armorhermes and the ping's claim files
bash installer/install_armorhermes.sh --uninstall --logout   # also removes the ArmorHermes login profile
```

The plugin is removed first; if Hermes refuses, the uninstall stops and changes nothing. Under an org lock it stops with "Ask your admin to run the installer with --org-remove first" and changes nothing.

### Updates

Every six hours the service checks its channel's release (`latest` on stable, `dev-latest` on dev). It verifies the signature and channel of `SHA256SUMS` and the archive's SHA-256, checks that the staged bundle is the tagged, newer version and starts (`version`), keeps the running build in `bin.prev/`, swaps its own bundle and exits 75; launchd and systemd start it again. If the new build fails to start three times before it has run for a minute, the wrapper puts `bin.prev/` back and that build is never installed again. For an installer install it also moves the plugin pin with `hermes plugins install … --force --ref <new commit>`; a catalog install is never moved (catalog pins change by PR). The next session banner names the update once. `ARMORHERMES_NO_AUTO_UPDATE=1` turns the checks off.

### Lock it on for an organisation

A user or the agent can disable a plugin. To make that harder, an admin pins it in the root-owned managed config, `/etc/hermes/config.yaml`. `--org` renders the new config as you with the Hermes venv Python, refuses a malformed file instead of overwriting it, and only `sudo install` (no Python, no user-writable code) puts it in place as root-owned `0644`. It merges:

```yaml
plugins:
  enabled: [<admin's list>, <your current plugins>, armorhermes]
  disabled: [<admin's list without armorhermes>]   # both lists are pinned: `plugins disable` cannot unload it
  entries:
    armorhermes:
      settings:
        telemetry: true       # only with --org-telemetry
approvals:
  mode: manual
model:
  openai_runtime: auto        # Hermes' own runtime, not the Codex app-server (its tool calls are invisible)
```

Other keys are kept. Hermes replaces a list wholesale, so the pinned `enabled` list is every user's list on this machine: include every plugin people need, because they can no longer enable or disable other plugins themselves. Org telemetry follows the last `--org` run. `/armor status` shows `Org lock: on` only when every pin is there. `armorhermes-lock.json` beside the managed config records what each pinned key held before the first `--org`. `--org-remove` puts those keys back, keeps any the admin changed since, and deletes a config or folder the lock created, so users control their plugins again. Under the lock, `hermes plugins disable armorhermes` still prints "disabled", but the managed lists win and the plugin stays on.

What the lock does not stop: `--safe-mode`, `hermes plugins remove armorhermes`, deleting `~/.hermes/plugins/armorhermes`, `--ignore-user-config` and a `HERMES_MANAGED_DIR` that points elsewhere all turn ArmorHermes off, and the org lock stops none of them: it pins only the plugin lists (so `hermes plugins disable` and `config set` cannot unload it), approvals and the runtime.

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
- **Traces, usage reporting, the daily ping and history backfill are one opt-in switch.** The first-run picker asks: "Share traces, token usage, past session totals and an anonymous daily ping with ArmorIQ?" The answer is stored per login in `~/.armoriq/armorhermes/settings.json`; a new account starts off. Change it with `/armor settings telemetry on|off`, and see it in `/armor status` as `Telemetry: on (you)`, `Telemetry: on (org)` or `off`. An organisation can turn it on for everyone with `--org-telemetry`; `/armor settings telemetry off` is then refused, and only the admin can change it.
- When it is on, the service sends OTel spans for turns, policy decisions, tools and model calls; hourly token usage; the session totals in Hermes' history once per login; and one anonymous daily ping (install id, plugin and version, OS, signed in or not). Model spans carry a cost estimate from the SDK price table, marked `estimated`. Prompts, replies, message history, tool output and session titles are never exported: a tool span has the tool name, ok or error, the duration, and its arguments with secrets removed and any text field (content, message, goal, prompt and the like) or string over 256 characters replaced by its length. `DO_NOT_TRACK=1`, `ARMORIQ_USAGE_PING_DISABLED=1` or `"usagePing": false` in `~/.armoriq/settings.json` stops the ping even when the switch is on; the service reads the variables when it starts.
- The ping uses `~/.armoriq/install-id`, a random id shared by every ArmorIQ plugin on this machine, and a daily claim file under `~/.armoriq/reach/v1/armorhermes/`. With telemetry off, neither is written, nothing under `~/.armoriq/armorhermes/traces/` or `usage/` is written, and no telemetry request is made. A telemetry failure never blocks or delays a tool call.
- `/armor settings telemetry off` also drops what the service holds in memory and deletes the traces and usage that were captured but not sent yet. Turning it on again starts from nothing.
- Audit rows are not telemetry: when you are signed in they are sent with the switch off, and a row can include the tool's output (secrets redacted, at most 2,000 characters).
- Events keep only an allow-list of fields per hook, strings are capped, and API keys, tokens, private keys and passwords are replaced with `[redacted]` before they leave the plugin.
- When the service is not running, events wait in an owner-only spool file under `~/.armoriq/armorhermes/` (5 MB cap).

### The background service and its network calls

The installer registers one background service under your own user account: `ai.armoriq.armorhermes` in `~/Library/LaunchAgents/` on macOS, or `armorhermes.service` in `~/.config/systemd/user/` on Linux. It starts at login, keeps running after the Hermes process exits, and restarts on a crash or after an update. It runs as you, not as root, and listens only on `~/.armoriq/armorhermes/daemon.sock`, which is mode 0600 and reachable only by your processes. Stop it with `launchctl bootout gui/$(id -u)/ai.armoriq.armorhermes` or `systemctl --user disable --now armorhermes.service`, or remove it with `--uninstall`.

Its outbound connections are:

| Destination | When | What is sent |
|---|---|---|
| Your ArmorIQ backend (`api.armoriq.ai`, or `staging-api.armoriq.ai` on dev) | Signed in | Policy pulls, audit rows, and (with telemetry on) traces, usage, the daily ping and history backfill. Nothing is sent while signed out. |
| `api.github.com` and the release asset URLs | Every 6 hours, unless `ARMORHERMES_NO_AUTO_UPDATE=1` | The release check and archive download. It sends only a `User-Agent` (`armorhermes/<version>`); no install id, login or usage data. |

The plugin itself never opens a network connection: it writes to the local socket. The org lock is read from the local root-owned managed config. The daily ping uses `~/.armoriq/install-id`; the update check does not.

## Security model

- Only you can change policy. `/armor` requests are signed with the service key, which the guard keeps unreadable, so a tool the agent starts cannot send one. A confirmed workspace policy is enforced over local changes; local changes apply when the org has none.
- The self-protection guard runs before any policy decision, in every mode. What it protects, the commands it blocks on purpose, and its known limits are in [docs/GUARD.md](docs/GUARD.md).
- The guard is defence in depth, not a sandbox. It checks code as text, so code that builds a protected path at run time gets past it; the policy service decides on shell and code capability. For an organisation, the managed config above plus normal file permissions is the strongest lock Hermes offers, with the limits listed there. For untrusted work, run Hermes with a Docker or SSH terminal backend.
- Hermes limits that no plugin can close:
  - Tools another plugin runs with `ctx.dispatch_tool` skip all hooks.
  - Another plugin's `pre_tool_call` `modify` can change arguments after ArmorIQ decided.
  - `--safe-mode`, `hermes plugins remove armorhermes`, deleting `~/.hermes/plugins/armorhermes`, `--ignore-user-config` and a `HERMES_MANAGED_DIR` that points elsewhere all turn ArmorHermes off, and the org lock stops none of them: it pins only the plugin lists (so `hermes plugins disable` and `config set` cannot unload it), approvals and the runtime.
  - The Codex app-server runtime runs its own shell and patch tools without plugin hooks.

Report security issues privately to the ArmorIQ team, not in a public issue.

## Development

```bash
uv venv .venv -p 3.14
uv pip install --python .venv/bin/python pytest==9.1.1 ruff pyyaml
.venv/bin/python -m pytest            # unit tests, no network
.venv/bin/ruff check armorhermes tests installer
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

Run the service by hand with `service/dist/armorhermes-service` (it needs Node 22+; set `ARMORHERMES_NODE` to use another Node). It listens on `~/.armoriq/armorhermes/daemon.sock`, logs to `~/.armoriq/armorhermes/logs/service.log` and stops on SIGTERM. A local v1 policy can go in `~/.armoriq/armorhermes/policy.json`.

Build a release and test the installer without touching your real install:

```bash
bun scripts/check-version.ts
cd service && bun scripts/build-release.ts --version 0.1.0 --plugin-sha "$(git rev-parse HEAD)" --out /tmp/armorhermes-release
cd .. && bash installer/test/run.sh
```

`installer/test/run.sh` uses a temp `HOME`, a local release directory and fake `hermes`, `launchctl`, `systemctl` and `sudo` on `PATH`; it never touches the real `~/.hermes`, `~/.armoriq`, `/etc/hermes`, launchd or systemd.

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
| 4 | Traces, usage and cost reporting (opt-in) | ✅ done |
| 5 | Installer, org lock, self-update, product registration | ✅ done |
| 6 | Hardening: latency budget, CI on macOS and Linux, docs | planned |

## Docs

- [docs/DESIGN.md](docs/DESIGN.md): architecture, full feature list and delivery plan
- [docs/PROTOCOL.md](docs/PROTOCOL.md): plugin ↔ service protocol
- [docs/GUARD.md](docs/GUARD.md): self-protection rules, intended blocks and limits
- [docs/HERMES_PLUGIN_GUIDE.md](docs/HERMES_PLUGIN_GUIDE.md): how Hermes plugins are built, tested and listed
- [spike/FINDINGS.md](spike/FINDINGS.md): what real Hermes runs showed in phase 0

## License

MIT. See [LICENSE](LICENSE).
