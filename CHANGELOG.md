# Changelog

## [Unreleased]

### Added

- Design doc for ArmorHermes (`docs/DESIGN.md`).
- Hermes plugin build guide (`docs/HERMES_PLUGIN_GUIDE.md`).
- Phase 0 spike: recorder plugin, real Hermes hook payloads and findings (`spike/`).
- Phase 1 plugin core (`armorhermes/`): self-protection guard, decision gate on `pre_tool_call` and `tool_execution`, local service client and fallback posture, model tools, `/armor help` and `status`, session banner and plan directive, audit and usage events with redaction.
- Protocol and guard docs (`docs/PROTOCOL.md`, `docs/GUARD.md`).

### Changed

- README rewritten: how it works, feature status, developer install, data and privacy, security model, development and roadmap.
