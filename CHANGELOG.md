# Changelog

## [Unreleased]

### Added

- Design doc for ArmorHermes (`docs/DESIGN.md`).
- Hermes plugin build guide (`docs/HERMES_PLUGIN_GUIDE.md`).
- Phase 0 spike: recorder plugin, real Hermes hook payloads and findings (`spike/`).
- Phase 1 plugin core (`armorhermes/`): self-protection guard, decision gate on `pre_tool_call` and `tool_execution`, local service client and fallback posture, model tools, `/armor help` and `status`, session banner and plan directive, audit and usage events with redaction.
- Protocol and guard docs (`docs/PROTOCOL.md`, `docs/GUARD.md`).
- Phase 2 scaffold for the local service (`service/`): TypeScript package on Node 22+, `@armoriq/sdk` 0.8.24, `UPSTREAM.md` record of copied code and its drift check.
- Phase 2 local service (`service/`): signed socket protocol, Hermes tool vocabulary, decision core with segmented shell policy, v1 policy source and v2 workspace bundle, MCP server gate, folder rules, fail-closed rules, intent plans and trust tools, holds with workspace approval requests, audit outbox and spool drain, banner and `/armor status`, Node bundle with a wrapper; ArmorClaude parity fixture and e2e tests against the real service.
- Phase 3 `/armor` policy commands in the service: list, view, export, reset, default, add/remove, the eight templates with strictest merge, draft/stage/revise/confirm/cancel, sync, rebind, MCP approve/deny kept across restarts, profiles, telemetry opt-in, and a versioned policy state.
- First-run template picker (`ctx.ask_choice`) with a printed fallback where no picker can ask; `/armor help` matches the shipped commands, and an unknown command points to it.
- Desktop status-bar item (`armorhermes/desktop/plugin.js`) fed by `armorhermes/dashboard/plugin_api.py`.
- Phase 4 observability, all behind one opt-in switch: OTel spans for turns, decisions, tools, generations and subagents with an 8 MB / 7 day spool; hourly token usage with SDK cost and turn latency; a one-time history backfill through Hermes' read-only reader; and an anonymous daily ping. The first-run picker asks the consent question, `/armor status` shows the source, and one switch (`/armor settings telemetry on|off`) gates all of it.
- Phase 5 release build: one platform-independent `armorhermes-<version>.tar.gz` with the wrapper, the Node bundle and `release.json` (version, plugin commit, Node floor), `SHA256SUMS`, a version check across `plugin.yaml`, `service/package.json` and the CHANGELOG, and a release workflow that runs only on a `v*` tag or by hand.
- Phase 5 service CLI: `armorhermes-service service install|uninstall|status` writes and controls one launchd agent (macOS) or systemd user unit (Linux), `check` asks a running service for one signed decision, and `version` prints the build. With no command the daemon still starts as before.
- Phase 5 install command: `armorhermes-service install --from <dir>` copies the release into `~/.armoriq/armorhermes/bin`, writes the channel and backend config, starts the service, pins the Hermes plugin with `--ref`, runs `hermes plugins doctor` and one signed socket decision, then signs in. A failure restores the previous files, the previous plugin pin and the service, or leaves nothing behind with "Nothing was changed."
- Phase 5 shell installer: `install_armorhermes.sh` (and `_dev`) checks Hermes 0.23.5+, Node 22+ and the Hermes venv Python before the download, verifies `SHA256SUMS`, unpacks the one archive and hands off to `armorhermes-service install`. Shell tests run every step against fake tools in a temp HOME.
- Phase 5 uninstall and org lock: `--uninstall [--purge] [--logout]` stops and removes the service, plugin and binaries, keeps the login and data (removing the ArmorHermes profile or product data only when asked), and refuses under an org lock. `--org [--org-telemetry]` writes a root-owned managed config that pins both plugin lists, manual approvals and Hermes' own OpenAI runtime (`model.openai_runtime: auto`, not the Codex app-server), and optionally org telemetry. A malformed managed file is refused, never overwritten.
- Phase 5 org telemetry and lock status: the plugin reads the root-owned managed config on the first banner (root-owned, regular, not group- or world-writable) and sends `org: {locked, telemetry}`; the service treats org telemetry as consent for any signed-in login, names it in `/armor status` and `/armor settings`, refuses `settings telemetry off` under it, and withdraws when the organisation turns it off. PyYAML is listed as a test extra only: at runtime Hermes' venv provides it.

### Changed

- Telemetry consent belongs to a login: `settings.json` stores the binding that opted in, so a new account starts off. `pre_llm_call`, `post_llm_call` and `api_request_error` are now observed, and the subagent fields use the real `child_*` names.
- Phase 4 review fixes: the backfill starts, reads child sessions and sends all history in batches; usage queues are per API key; consent changes apply at once (`/armor policy settings ...`, hand edits); `telemetry off` deletes unsent traces and usage; turn latency and spans use the time each hook fired; tool output is no longer exported; model spans carry the estimated cost; 401, 402, 403 and 409 keep trace batches; the ping body follows contract v1 and a failed ping is tried once more. Second review: withdrawing consent also drops in-memory data and stops an upload in flight; text-heavy tool arguments are sent as their length; the ping honors `usagePing` in `~/.armoriq/settings.json`; token counts over 2^31 - 1 are skipped; an empty history closes the backfill.
- Design: ArmorHermes is a standalone product with its own service (§4a); runtime, SDK pin, 401 handling and v1 surfaces decided (§4b).
- README rewritten: how it works, feature status, developer install, data and privacy, security model, development and roadmap.
