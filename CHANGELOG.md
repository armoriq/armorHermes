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

### Changed

- Design: ArmorHermes is a standalone product with its own service (§4a); runtime, SDK pin, 401 handling and v1 surfaces decided (§4b).
- README rewritten: how it works, feature status, developer install, data and privacy, security model, development and roadmap.
