# ArmorHermes

ArmorIQ intent-based security for [Nous Research Hermes Agent](https://hermes-agent.nousresearch.com/docs/).

ArmorHermes checks every tool call Hermes makes against your ArmorIQ policy before the call runs: shell, files, web, browser, MCP tools, sub-agents and `execute_code`. It can allow the call, block it, or ask a person to approve it, and it writes an audit row for each decision.

> **Status:** in design. Nothing is released yet. The plan is in [docs/DESIGN.md](docs/DESIGN.md).

## How it will work

- A Hermes plugin registers a `pre_tool_call` hook. Hermes runs it before every tool call, in every surface: CLI, TUI, desktop, messaging gateway and cron.
- The hook asks a local ArmorIQ daemon for a decision over a unix socket. The daemon holds your login, your workspace policy and the intent plan for the session.
- The agent registers an intent plan first. Calls outside the plan, or against policy, are blocked with a reason the model can read.
- The plugin protects itself: the agent cannot edit its files, its config or the ArmorIQ credentials, or switch it off.

## Planned features

The same features as the other ArmorIQ plugins (ArmorClaude, ArmorCodex, ArmorOpenCode, ArmorAntigravity):

- Workspace modes: Quiet, Show in chat, Block.
- Org and local policy, intent plans and tokens, holds that become approval requests in the ArmorIQ console.
- MCP server approval, folder rules for file tools and shell commands.
- `/armor` commands for policy templates, drafts, profiles and status.
- Durable audit log. Traces and usage reporting are **opt-in**.
- One-line install, self-update, and an uninstall that keeps your login.

## Docs

- [docs/DESIGN.md](docs/DESIGN.md) — architecture, feature list and delivery plan.
- [docs/HERMES_PLUGIN_GUIDE.md](docs/HERMES_PLUGIN_GUIDE.md) — how a Hermes plugin is built, tested, packaged and listed.

## License

MIT. See [LICENSE](LICENSE).
