# ArmorHermes

ArmorIQ intent-based security for Hermes Agent. ArmorHermes checks every tool call before it runs, against your ArmorIQ workspace policy and the intent plan the agent registers. Each call is allowed, blocked with a reason the model can read, or held for approval in the ArmorIQ console. ArmorHermes never answers or auto-approves a Hermes approval prompt.

Full documentation: [github.com/armoriq/armorHermes](https://github.com/armoriq/armorHermes#readme).

## Requirements

- Hermes 0.23.5 or later, on macOS or Linux (Python 3.11 or later, as Hermes needs).
- The ArmorHermes service: a small local Node.js 22+ service that runs as your user (launchd on macOS, systemd user unit on Linux). The plugin talks to it over an owner-only unix socket with signed messages and makes no network calls itself.
- An ArmorIQ account. You sign in in the browser; the ArmorIQ SDK stores the key in `~/.armoriq/credentials.json`.

## Install

Download the installer, then run it:

```bash
curl -fsSL https://armoriq.ai/install_armorhermes.sh -o install_armorhermes.sh
bash install_armorhermes.sh
```

The installer verifies the release signature and checksum, installs the service and the plugin, and signs you in. If you installed the plugin from the Hermes catalog, run the installer too: it installs the service and keeps the catalog's pinned version of the plugin.

## Modes

- **Block**: calls the policy denies do not run.
- **Show in chat** and **Quiet**: calls run, and ArmorHermes records what Block would have done.

Until the installer has run, and while you are signed out, ArmorHermes only monitors: policy decisions are recorded, not enforced. The self-protection guard applies in every mode.

## Self-protection guard

The guard stops the agent from reading ArmorIQ credentials and from changing the plugin, Hermes settings or the policy layer through its own tools. It checks the paths, commands and code a tool is given. For Python code it also checks the strings the code builds from constants (`'.armo' + 'riq'`, `chr()`, `[::-1]`, `Path.home()`, `os.environ['HOME']`), reading the code once, top to bottom. It does not follow values that depend on branches or loops, or strings built in other ways at run time, and it does not read scripts run from files. It is defence in depth, not a sandbox. Details: [docs/GUARD.md](https://github.com/armoriq/armorHermes/blob/main/docs/GUARD.md).

## Data sent

While signed in, the service sends policy pulls and an audit row for each decision to `api.armoriq.ai`, with secrets redacted and tool output capped at 2,000 characters. Traces, token usage, a one-time history backfill and an anonymous daily ping are opt-in and off by default. The service checks GitHub releases every six hours and updates its own files from Ed25519-signed releases. It never changes a catalog install's pinned plugin version.

## Commands

`/armor` shows status and manages policy. It is for you only: its output never reaches the model.

## License

MIT
