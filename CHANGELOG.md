# Changelog

All notable changes to ArmorHermes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed

- **Version 2 intent plans.** Every step of a plan now states its arguments: an exact value, `{"free": null}` or `{"deferred": "step 1"}`. A step without them is refused with how to fix it. A value that holds a secret is left open in the plan ArmorIQ signs. An MCP tool is planned under its own server.
- A plan carries the turn and the SHA-256 of the user message that prompted it. The message itself stays on the machine.
- A plan ArmorIQ refuses is reported to the model with the place and the reason. A held call that does not match its plan says so, instead of naming the policy.
- **ArmorIQ SDK 1.3.** The service now depends on `@armoriq/sdk-dev` 1.3.0 (from `@armoriq/sdk` 0.8.24), and its calls to ArmorIQ go through the SDK to the ArmorIQ proxy and token service instead of the backend directly. Only the anonymous ping still goes straight to the backend.
- **Custom backends need two more settings.** With an `ARMORIQ_BACKEND_URL` that is not an ArmorIQ production or staging backend, the installer now requires `ARMORIQ_PROXY_URL` and `ARMORIQ_CSRG_URL`. An existing install on such a backend must be reinstalled with both; until then Block mode allows only read calls.
- **A held call is one check.** ArmorIQ files the approval request itself, and a retry names that request, even after the plan is registered again.
- **`armoriq_trust_delegate`** takes `delegateAgentId` and `delegateApiKeyId`; `delegatePublicKey` is gone. It returns the sub-agent's token, which is kept out of audit rows and traces.
- An MCP server seen for the first time is no longer sent to ArmorIQ for registration; the backend has no such route. It is still blocked until it is approved.

### Fixed

- The limit of two plan revisions counts per user message again. Hermes gives the plan tool no turn, so it counted per conversation.
- **Audit rows of held calls and plan changes reach ArmorIQ.** The backend has no `held` status and refused every such row. A held call is now sent as `blocked` with its `approval_required` reason, rows still queued included; a plan change is sent as `success`.
- A late answer to an upload of the previous login no longer signs out the new one.
- Token usage is kept, not set aside, while no proxy address is known.
- A held call that is retried after its plan was revoked is checked again with the current plan.
- Signing in with another key drops the plans signed under the old one, and revokes their tokens with the key that minted them.
- A 401 that does not reject the key itself no longer signs the user out; it counts as an unreachable backend.

## [0.1.4] - 2026-12-08

### Fixed

- **Slow regular expressions on long input.** Three patterns in the plugin could take seconds or longer on crafted text, because the regex engine retried many ways to split it. Found in the Hermes plugin catalog review.
  - The guard's `*** Move File:` patch header is now split at its arrow without a regex. A header of 4,000 spaces took 12 seconds before. A patch header over 4 KB is now blocked as one that cannot be checked.
  - Telemetry redaction now cuts each value to twice its size limit before it removes secrets, and drops the last 1,024 characters of a cut value, so a secret split at the cut never shows. A URL with a password is matched only from the start of its scheme. A private key with no end marker is now removed to the end of the value.
  - The shell brace-list pattern can no longer match the same comma two ways.
- **Patch moves with an arrow in the source.** For `*** Move File:  ->a.py->b.py`, Hermes moves `->a.py` to `b.py`, but the service checked `a.py->b.py`, so a folder rule on the target could be missed. The service now splits the header the way Hermes does.

## [0.1.3] - 2026-12-07

### Fixed

- **A bare `*` was blocked as reaching `~/.armoriq`.** The service's shell check counted any glob that could match the directory's name, wherever it sat, so `ls *` or `printf '%s\n' *` in a project was refused in every mode, Quiet included. A glob no longer counts by name alone in a plain read-only command (`ls`, `printf`, `cat`, `grep`, `git status` and similar; no `cd`, `shopt`, `set`, links, shells, loops, expansions or redirections), when it sits in the last part of a path in a folder that resolves outside `~/.armoriq` and is not above it, and it matches an entry there. Every other command is checked as strictly as before.

## [0.1.2] - 2026-12-07

### Fixed

- **Install was blocked by Hermes' plugin scan.** The plugin README showed the installer as a download piped to a shell. Hermes scores that line as high in a community plugin, so it returned "caution" and refused the install. The README now shows the download-then-run form, and a test keeps that pattern out of the plugin folder.

## [0.1.1] - 2026-12-06

### Fixed

- **Guard: paths built in Python code.** The guard now also parses Python code (`execute_code`, `python -c`, heredocs) and checks every string it holds or builds from constants, such as `'.armo' + 'riq'`, `'\x2earmoriq'`, `chr(46)`, `'qiromra.'[::-1]`, `Path.home()` and `os.environ['HOME']`. Before, only the literal text was checked. Python code that cannot be checked is blocked. See [docs/GUARD.md](docs/GUARD.md) for what is followed.

### Added

- A README in the plugin folder, for the Hermes plugin catalog page.

## [0.1.0] - 2026-12-05

First release.

### Added

- **Tool-call gate.** Every Hermes tool call is checked before it runs, at both `pre_tool_call` and the `tool_execution` middleware, with one decision per call. Blocks reach the model as a reason it can act on.
- **Self-protection guard.** In every mode, the agent cannot read ArmorIQ credentials or change the policy layer, the plugin, Hermes settings, the managed config or the local service. See [docs/GUARD.md](docs/GUARD.md).
- **Local ArmorIQ service.** A background service per user (launchd on macOS, systemd on Linux) that holds the policy and intent plans, decides each call over a signed unix socket, and sends audit rows to your ArmorIQ workspace.
- **Policies and modes.** Workspace policy (organisation floor and agent policy, with shadow policies logged only), a local policy when the organisation has none, Quiet, Show in chat and Block modes, folder rules for file and shell tools, and MCP server approval.
- **Intent plans.** `armoriq_register_intent_plan` and the trust tools (reanchor, revoke, delegate); calls outside the plan are blocked as drift.
- **Holds and approvals.** Held calls are blocked and filed as approval requests in the ArmorIQ console; Hermes' own approval prompt is never used.
- **`/armor` commands.** Status, policy view and export, staged changes (add, remove, default, templates, drafts, profiles) that apply only on confirmation, MCP approvals, sync and the telemetry setting, plus a first-run template picker.
- **Desktop status bar.** The Hermes desktop app shows the current mode and opens `/armor status`.
- **Opt-in telemetry.** Traces of turns, decisions, tools and model calls, hourly token usage with cost estimates, a one-time history backfill and an anonymous daily ping, all behind one switch that starts off. Prompts, replies and tool output are never exported.
- **Installer.** `install_armorhermes.sh` checks prerequisites, verifies the release signature and checksum, installs the service and pins the plugin, signs in, and restores everything if any step fails. `--uninstall` keeps your login unless `--logout` is given; `--purge` also deletes the product data.
- **Organisation lock.** `--org` pins ArmorHermes on in Hermes' root-owned managed config, with optional organisation-wide telemetry; `--org-remove` restores the config as it was.
- **Signed releases and self-update.** Releases are signed with Ed25519. The service checks for updates every six hours, smoke-tests the new build, and rolls back a build that does not stay up.
- **Docs.** [Architecture](docs/ARCHITECTURE.md), [Hermes harness limitations](docs/HERMES_HARNESS_LIMITATIONS.md), [protocol](docs/PROTOCOL.md) and [guard](docs/GUARD.md).
