# Hermes harness limitations

ArmorHermes can only check what Hermes shows a plugin. This page lists what it cannot see or stop, so you can decide what else you need. `/armor status` shows the short form of this list.

## Tool calls the plugin does not see

- **The Codex app-server runtime.** With `model.openai_runtime` set to the Codex app-server, shell and patch calls run without plugin hooks. The organisation lock sets `openai_runtime: auto`, Hermes' own runtime, where every call is gated.
- **Tools run by another plugin.** A tool another plugin runs with `ctx.dispatch_tool` skips both `pre_tool_call` and the tool middleware.
- **Inside code and scripts.** For `execute_code` and `terminal`, ArmorHermes reads the code or command it is given. What a script or program then does on its own (raw `subprocess` or `os` calls, files a script writes) is not visible. Run Hermes with a Docker or SSH terminal backend when that matters.
- **Hermes' own auxiliary model calls** (memory, review and similar tasks) are observed for usage only; they make no tool calls to gate.
- **Side agents in the TUI** (`/background`, `btw`) may run outside the parent session's controls.

## Ways to turn the plugin off

These all stop ArmorHermes from running for the user who does them:

- starting Hermes with `--safe-mode`, `HERMES_SAFE_MODE` or `--ignore-user-config`;
- `hermes plugins remove armorhermes`, or deleting `~/.hermes/plugins/armorhermes`;
- pointing `HERMES_MANAGED_DIR` at another folder, which skips the organisation lock;
- a failed plugin `register()`, or `plugins.isolation: host`.

The self-protection guard blocks the agent from doing any of these through its own tools. A person at the keyboard can still do them.

The organisation lock pins the plugin lists in the root-owned managed config. Under the lock, `hermes plugins disable armorhermes` still prints "disabled", but the managed lists win and the plugin stays on. The lock does not stop the items above.

## Approvals

Hermes' own approval prompt is answered automatically in YOLO mode, with `hermes -z` and in unattended runs, and a plugin cannot tell when that happens. ArmorHermes therefore never relies on it: a held call is blocked and an approval request is filed in the ArmorIQ console instead.

## Other gaps

- **MCP servers start before any check.** Hermes gives plugins no way to stop an MCP server from starting, so ArmorHermes gates each MCP tool call instead.
- **No status line in the classic CLI and TUI.** Notices in the classic CLI appear at the end of the turn.
- **Another plugin can change arguments.** A `pre_tool_call` hook in another plugin that returns `modify` can change a call's arguments after ArmorHermes decided.
