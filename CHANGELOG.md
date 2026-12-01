# Changelog

## [Unreleased]

### Added

- Design doc for ArmorHermes (`docs/DESIGN.md`).
- Hermes plugin build guide (`docs/HERMES_PLUGIN_GUIDE.md`).
- Phase 0 spike: recorder plugin, real Hermes hook payloads and findings (`spike/`).
- Phase 1 plugin core (`armorhermes/`): self-protection guard, decision gate on `pre_tool_call` and `tool_execution`, local service client and fallback posture, model tools, `/armor help` and `status`, session banner and plan directive, audit and usage events with redaction.
- Protocol and guard docs (`docs/PROTOCOL.md`, `docs/GUARD.md`).
- Phase 2 scaffold for the local service (`service/`): TypeScript package on Node 22+, `@armoriq/sdk` 0.8.24, `UPSTREAM.md` record of copied code and its drift check.

### Changed

- Design: ArmorHermes is a standalone product with its own service (§4a); runtime, SDK pin, 401 handling and v1 surfaces decided (§4b).
- README rewritten: how it works, feature status, developer install, data and privacy, security model, development and roadmap.
