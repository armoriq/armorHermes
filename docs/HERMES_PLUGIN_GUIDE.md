# How to build a Hermes Agent plugin (ArmorHermes reference)

Date: 2026-12-01. Audience: ArmorIQ team. Goal: build ArmorHermes (policy enforcement plugin).

## 0. Sources and citation key

Hermes checkout: `~/.hermes/hermes-agent` (commit a428f5344f77, 2026-11-27; `hermes --version` = v0.23.5).
All paths below are relative to that directory. Live site: https://hermes-agent.nousresearch.com/docs/ (fetched 2026-12-01).

| Key | File |
|---|---|
| DG | `website/docs/developer-guide/plugins/index.md` (live: /docs/developer-guide/plugins) |
| UG | `website/docs/user-guide/features/plugins.md` |
| HK | `website/docs/user-guide/features/hooks.md` |
| CAT | `website/docs/developer-guide/plugins/catalog-submission.md` (same text as `plugin-catalog/README.md`) |
| UCAT | `website/docs/user-guide/features/plugin-catalog.md` |
| PAPI | `website/docs/developer-guide/plugins/public-api.md` (generated from `hermes_cli/data/plugin_api.json`) |
| APP | `website/docs/developer-guide/plugins/application-declarations.md` |
| MS | `website/docs/user-guide/managed-scope.md` |
| CTX | `hermes_cli/plugins_context.py` (and mixins `plugins_capability_ctx.py`, `plugins_idle_tasks.py`, `plugins_content.py`, `plugin_rpc.py`) |
| PL | `hermes_cli/plugins.py`; PD = `plugins_dispatch.py`; PM = `plugins_manifest.py`; PLD = `plugins_loader.py`; PDS = `plugins_discovery.py` |
| PV | `hermes_cli/plugin_validate.py` |

Tags used in tables: **[D]** documented (compatibility promise applies, DG:243-253). **[C]** code only, not in docs (no promise).
A ctx method is "public API" because `PluginContext` is listed in `plugin_api.json` (`hermes_cli.plugins:PluginContext`, PAPI). The json lists import names, not individual methods.

---

## 1. Plugin kinds and where each loads

### 1.1 Sources (UG:146-156)

| Source | Path / mechanism | Notes |
|---|---|---|
| Bundled | `<repo>/plugins/` | Ships with Hermes. `security-guidance` is one (`plugins/security-guidance/`). Bundled plugins are trusted for `tools.override` (CTX:392). |
| User | `~/.hermes/plugins/<name>/` (or one category level deeper) | Needs `plugin.yaml` + `__init__.py` with `register(ctx)`. Anything deeper is ignored (DG:1244). |
| Project-local | `./.hermes/plugins/` | **Not loaded by the gateway.** `HERMES_ENABLE_PROJECT_PLUGINS=true` has no effect on sessions (UG:97-101). Do not use. |
| pip entry point | group `hermes_agent.plugins` (PDS:28) | Key = entry-point name. Metadata only at discovery; code imported at load (PDS:72-100). See 7.1 for limits. |
| Git install | `hermes plugins install <owner/repo \| url \| catalog-name>` | Clones into `~/.hermes/plugins/`. Records provenance in `plugins/.install-metadata.json`. |
| Nix | `services.hermes-agent.extraPlugins` / `extraPythonPackages` | Best effort only; Nix is "no longer explicitly supported" (DG:3005). |
| Portable Agent Plugins v1 | root `plugin.json` + `skills/` + `mcp.json` | No Python, no hooks. Installs disabled. Not useful for enforcement (DG:59-233). |
| Desktop / unified package | `desktop/plugin.js` inside the same folder as `plugin.yaml` | Desktop half is copied to `$HERMES_HOME/desktop-plugins/<id>/`. Needs its own enable switch (DG desktop-plugin-sdk.md:2201-2290). ArmorHermes ships one: a status-bar item fed by `dashboard/plugin_api.py`. |

Later sources override earlier ones on a name clash (UG:156). Memory providers are the reverse (UG:172).
If the same plugin is both a directory and an entry point, the directory wins (PL:592).

### 1.2 `kind` values (PM:27)

`standalone` (default), `backend`, `exclusive`, `platform`, `model-provider`. ArmorHermes is `standalone`. Unknown kind -> warning, treated as standalone.
`exclusive` and `model-provider` have their own loaders and skip the general manager (PDS:301-311).

### 1.3 Enable / disable model (UG:174-250, 1005-1017; PDS:269-340)

- Third-party plugins are **opt-in**. Install puts files on disk. Nothing loads until the key is in `plugins.enabled` (config.yaml).
- `plugins.disabled` is a deny list and **always wins** over `plugins.enabled`. Both lists = warning, plugin does not load (PDS:290-299).
- Three states: `enabled`, `disabled` (explicit), `not enabled` (default for new installs) (UG:1005-1015).
- Commands: `hermes plugins enable|disable <name>`, `hermes plugins` (interactive), `hermes plugins list`.
- `hermes plugins install` asks "Enable now? [y/N]" (default no). Use `--enable` / `--no-enable` in scripts (UG:223).
- `--enable` does not bypass the Python dependency consent step (UG:529-534; DG:810).
- Grandfathering: user plugins installed before config schema v21 were auto-added to `plugins.enabled` (UG:348-350). Not relevant for new installs.
- A plugin on the catalog `removed.yaml` list is refused at load even if already installed (UCAT trust model "Removed list").
- `requires_hermes` mismatch: plugin skipped before import with a reason in `hermes plugins list` (PLD:258-274, PLD ~603).
- Load deadline: `plugins.load_timeout_seconds` (default 10, 0 disables, max 600) covers import + `register()`. On overrun the plugin is skipped (UG:201-207). **No network calls in `register()`.**
- A `register()` that raises (or `SystemExit`) disables only that plugin; Hermes continues; registrations made so far are rolled back (PLD:664-676). **This is a silent fail-open for a policy plugin.**

---

## 2. `plugin.yaml` manifest

Loader parse: `PM:25-48` (known fields), `PM:361-420` (dataclass). Unknown fields: ignored; WARNING if `manifest_version >= 2`, DEBUG for v1 (PM:178-186).

### 2.1 Fields

"Req (validate)" = required by `hermes plugins validate` (PV:103-114). The loader itself needs only `name`.

| Field | Type | Req (validate) | Meaning | Source |
|---|---|---|---|---|
| `name` | str | yes | Plugin name. Registry key for flat plugins; `<category>/<name>` for nested. | PM:364 |
| `version` | str | yes | Human version. Quote it (`"1.0.0"`). | PM:365 |
| `description` | str | yes | One line. Shown in `plugins list` and catalog. | PM:366 |
| `author` | str | no | Display only. | PM:367 |
| `kind` | str | no | See 1.2. | PM:377 |
| `provides_tools` | list[str] | no, but see 2.4 | Tool names `register()` registers. Drives validate check, catalog chips, dashboard "needs auth" hint. Does **not** gate loading of user plugins. | DG:471-476 |
| `provides_hooks` | list[str] | no, but see 2.4 | Hook names `register()` registers. | DG:465, PV:458-503 |
| `provides_middleware` | list[str] | no, but see 2.4 | Middleware kinds registered. Used by validate; absent from the loader's known-field set, so the loader ignores it at DEBUG. [C] | PV:489-503, PM:33-39 |
| `requires_env` | list | no | Env vars. Plain name, or `{name, description, url, secret}`. See 2.5. | DG:1536-1568 |
| `capabilities` | list[str] | no | Privileged surfaces requested. See 2.3. | DG:492-538 |
| `requires_hermes` | str | no | Version gate, e.g. `">=0.23.0"` or `">=0.19, <1.0"`. Comma = AND; bare version = `>=`. Plugin skipped before import on mismatch. Validate rejects unparseable specs. Catalog: SemVer floor, never CalVer, never newer than current release. | PM:457-510, PV:117-130, CAT rule 14 |
| `manifest_version` | int | no | File-format version. Absent = 1. Max understood = 2. Newer: loads with warning. | DG:735, PM:167-174 |
| `api_version` | int | no | "Runtime API generation". Independent of `manifest_version`. **Not enforced**: parsed and stored; only `doctor` warns when `< 1`. Hermes has no `PLUGIN_API_VERSION`. | DG:736, DG:238-241, plugin_dev.py:351 |
| `requires_plugins` | list | no | `- id: other` + optional `version_range`. Advisory: missing = warning, still loads. Load order follows these edges (dependency first). Probe with `ctx.has_plugin()`. | DG:737 |
| `python_dependencies` | list[str] | no | PEP 508 requirements. Consent at install; PM prepares them with core constraints. `pyproject.toml` beside the manifest wins if present. Pin upper bounds. | DG:738, 778-827 |
| `python_runtime` | str | no | `external` = plugin manages its own interpreter (sidecar). Hermes installs nothing. | DG:739 |
| `config_schema` | map | no | Settings under `plugins.entries.<id>.settings`. See 2.6. | DG:740, 1116-1187 |
| `config_keys` | list[str] | no | Dotted paths in Hermes' own config that the plugin reads (2+ segments). Lets `hermes config get/set` accept them while the plugin is active. | DG:741 |
| `license`, `homepage`, `tags` | str, str, list | no | Discovery metadata. | DG:742-744 |
| `provides_locales` | list | no | Language packs under `locales/`. | DG:745, 1487-1534 |
| `requires_auth` | list[str] | no | Provider sign-ins used through `credentialed_provider_request`. Today only `openai-codex`. | DG:746, 540-616 |
| `oauth` | list[map] | no | OAuth clients Hermes manages for the plugin (`id`, `authorize_url`, `token_url`, `scopes`, `client_id_env`, `client_secret_env`, `hosts`, `authorize_params`, `scope_separator`, `redirect_port`, `redirect_path`, `redirect_host`). HTTPS only. | DG:618-723 |
| `update_url` | str | no | Feed for update checks. A changed value is refused until `hermes plugins trust-update-url <name>`. Not in the known-field set. [C] | UG:525-527, plugins_updates.py:122 |
| `emits`, `listens` | list[str] | no | Advisory event-bus declarations (shown by `plugins show`). [C] | PM:408-411 |
| `platforms`, `label`, `optional_env`, `hooks`, `pip_dependencies`, `external_dependencies`, `provides_browser_providers`, `provides_web_providers`, `hermes`, `depends` | various | no | Legacy / reserved. Known to the loader, mostly for bundled plugins. `pip_dependencies` still read as a legacy dependency list. | PM:33-39, DG:1600-1603 |

### 2.2 `manifest_version` / `api_version` rules (short)

1. No `manifest_version` = v1. v1 is supported forever (DG:727-731).
2. `manifest_version` greater than 2 = warning, plugin loads, unknown fields ignored.
3. `api_version` is metadata. Compatibility is "additive only" and by behavior, not by number (DG:235-278).
4. Older Hermes ignores new manifest keys. So **also** put `requires_hermes` in `plugin.yaml`: older releases enforce only the manifest copy (CAT rule 14).

### 2.3 `capabilities` (consent + audit, **not a sandbox**)

Source of truth: `hermes_cli/plugin_capabilities.py:33-60` (`_CAPABILITY_ROWS`). Unknown ids are dropped with a warning (it can never be granted).

| Id | Grants | Legacy key (`plugins.entries.<id>.…`) |
|---|---|---|
| `tools.override` | `register_tool(..., override=True)` replaces a built-in tool; also `deregister` of tools you do not own | `allow_tool_override` |
| `llm.provider_override` | `ctx.llm` may use a different provider (uses your credentials) | `llm.allow_provider_override` |
| `llm.model_override` | `ctx.llm` may choose the model | `llm.allow_model_override` |
| `llm.agent_id_override` | attribute LLM calls to another agent id | `llm.allow_agent_id_override` |
| `llm.profile_override` | run LLM calls under another auth profile | `llm.allow_profile_override` |
| `llm.task_override` | route through host auxiliary task lanes | `llm.allow_task_override` |
| `llm.side_question` | `ctx.side_question()` asks the session's own agent after a turn | none |
| `llm.session_fork` | `ctx.fork_session()` runs a background copy of the agent | none |
| `conversation.cards` | `ctx.post_card()` | none |
| `gateway.platform_actions` | `ctx.platform_actions.add_reaction / set_thread_title` (Telegram, Discord) | `allow_platform_actions` |

Consent flow (UG:601-640):
- `hermes plugins install` / `enable` show the declared list with risk lines and ask once. Grant is stored at `plugins.entries.<id>.granted_capabilities` with a hash and timestamp.
- Declining: plugin still enabled, capability off. Probe with `ctx.has_capability("<id>")` and degrade (CTX plugins_capability_ctx.py:21-27).
- An update that adds a capability asks again for the addition only. Catalog re-pins also ask when the new pin adds tools, hooks, Python deps, capabilities, `requires_auth`, or `oauth`.
- **No TTY = nothing granted** (fail closed): install completes, capabilities stay off.
- A gate is open when the capability is granted **or** the legacy key is set.
- Pip plugins have no `plugin.yaml`; declare via entry-point group `hermes_agent.plugin_capabilities`, entry name `<plugin-id>.<capability-id>`, same target as the plugin entry (DG:522-538; PDS:72-100).
- `hermes plugins capabilities [name]` shows declared vs granted.
- **Not gated by any capability**: `inject_message` (separate key `allow_gateway_injection: true`, UG:1228-1239), `call_mcp` (per-server `mcp_allowlist`, CTX:321-385), `register_idle_task`, `post_message`, `register_command`, `register_hook`, `register_middleware`. **A pre_tool_call blocking hook needs no capability.**

### 2.4 What `hermes plugins validate` enforces about declarations

PV:566-600 checks, in order: manifest parses; fields name/version/description; `requires_hermes`; `config_schema`; `requires_env` (**names must be UPPER_SNAKE**, PV:166-187); `oauth`; loadable (needs `__init__.py`, `desktop/plugin.js` or `plugin.json`, PV:632-645); python dependencies; **capability probe** (imports the plugin in a child process with a throwaway `HERMES_HOME` and records what `register()` registers); built-in tool collisions; trusted_inbound; security scan; core override; private imports; desktop surface; language packs; isolation audit.

**The probe fails the check if a registered tool, hook or middleware is not in `provides_tools` / `provides_hooks` / `provides_middleware`** (PV:489-503). A declared-but-unregistered item is only a warning. List everything you register.
Slash commands (`register_command`) are not part of the declared lists.

### 2.5 `requires_env`

- Simple: `- ARMORIQ_API_KEY`. Rich: `{name, description, url, secret: true}` (DG:1552-1568). Both can be mixed.
- Behavior: if a listed variable is unset, the plugin is **disabled** with "missing: NAME" (DG:1546). `hermes plugins install` prompts interactively and saves values to `.env`. Already-set variables are skipped.
- Read secrets with `from agent.secret_scope import get_secret` -> `get_secret("NAME")`. It honors the active profile. A bare `os.environ` read can return another profile's value under multiplexing (CAT rule 11; `agent/secret_scope.py:249`).
- **Policy trap:** a missing key disables the plugin silently = no enforcement. Do not put the ArmorIQ key in `requires_env` if you want fail-closed. Instead load always and block in the hook when the key is absent (section 11).

### 2.6 `config_schema`

Keys are read with `ctx.get_config("key")` from `plugins.entries.<id>.settings.<key>`. Mismatch = warning, never a load failure (DG:740). Types (PM:48-55, DG:1132-1142):

| `type` | Desktop / `hermes plugins config` field | Extra keys |
|---|---|---|
| `str` (default) | text | `choices:` or `enum:` makes a dropdown |
| `int`, `float` | number | |
| `bool` | switch | |
| `list`, `dict` | JSON editor | |
| `secret` | masked | `env:` = `.env` variable name (default `<PLUGIN_ID>_<KEY>` upper-snake). Never written to config.yaml. Read with `get_secret`. |

Every entry also takes `label`/`title`, `description`, `default`, `required`. JSON-schema aliases (`string`, `integer`, `number`, `boolean`, `array`, `object`) are accepted (PM:50-55). Save broadcasts event `plugin.<id>.settings.changed` (DG:1182-1187).

---

## 3. `register(ctx)`: the full ctx API

Called once at load. Signature: `def register(ctx): ...` in `__init__.py`, or the function object named by the entry point (`my_pkg:register`) (PLD:640-650). Must be fast (10 s load deadline) and must not need network.
Registration methods return a `PluginRegistration` (has `.dispose()`) unless noted. All registrations are rolled back if `register()` later raises (PLD:664-676).
`ctx.manifest` (parsed manifest) and `ctx.plugin_id` (registry key) are available.

### 3.1 Tools, hooks, middleware, commands

| Method | Signature | Purpose | Tag / limits |
|---|---|---|---|
| `register_tool` | `(name, toolset, schema, handler, check_fn=None, requires_env=None, is_async=False, description="", emoji="", override=False)` | Add a model-callable tool. `schema` = `{"name","description","parameters":{JSON schema}}`. Handler `fn(args: dict, **kwargs) -> str` (**JSON string**). `check_fn` False = tool hidden. `override=True` needs `tools.override` grant, else `PluginToolOverrideError` (plugin disabled). A name owned by another toolset is rejected with a warning (returns `None`). | [D] CTX:282-319, DG:1681-1737, 3046-3082 |
| `register_hook` | `(hook_name, callback, *, hold_stream=False)` | Subscribe to a lifecycle hook (section 4). Unknown names only warn and are stored (a typo = silent no-op). `hold_stream` only for `transform_llm_output`. | [D] CTX:799, PD:567-579 |
| `register_middleware` | `(kind, callback)` | Request/execution middleware (section 4.4). Unknown kinds warn but are stored. | [D] CTX:803 |
| `register_command` | `(name, handler, description="", args_hint="", argument_mode=None)` | In-session slash command `/name` (CLI, TUI, Desktop, gateway chats). Name is lower-cased, a clash with a built-in is **silently rejected** with a log line. Handler `fn(raw_args: str) -> str \| None`, sync or async; add keywords `session_id`, `session_key`, `platform`, `source` (or `**kwargs`) to receive the calling session. Return text; `print()` goes to the gateway log. | [D] CTX:504-529, DG:2068-2148 |
| `register_cli_command` | `(name, help, setup_fn, handler_fn=None, description="")` | `hermes <name> ...` subcommand tree (argparse). Skipped (warning) under `isolation: host`. | [D] CTX:490, DG:2030-2066 |
| `register_system_prompt_section` | `(id, content, *, position="after_memory", max_chars=4000)` | Static guidance frozen into each **new** session prompt. `content` = str or `fn(session_info)->str`. Caps: 4,000 chars each, 8,000 total, 32 sections. IDs lowercase `[a-z0-9._-]{1,128}`, duplicates raise `ValueError`. | [D] HK:402-447, CTX:829 |
| `register_session_env` | `(names, resolver)` | Per-session env vars for local tool subprocesses. `HERMES_*` names refused. | [D] CTX:810, DG:2006-2028 |
| `register_skill` | `(name, path, description="", frontmatter=None)` | Bundle a read-only skill, loaded as `<plugin>:<name>`. | [D] plugins_content.py:32-60, DG:1328+ |
| `register_automation_blueprint` | `(key, *, title, description, schedule_template, prompt_template, category="general", slots=(), deliver_default="origin", skills=(), tags=())` | Add a cron blueprint. | [D] DG:2432-2463 |
| `register_idle_task` | `(name, fn, *, interval_hours, min_idle_hours=2.0, first_run="defer")` | Background job when Hermes is idle. Experimental. | [D] DG:2331-2363 |
| `register_approval_transport` | `(name, present_fn)` | Change **where a human answers** an approval prompt. Inactive until `security.approval.transport: <name>`. Not a policy API. Name `builtin` reserved. Unsupported under `isolation: host`. | [D] CTX:256-279, UG:293-346 |
| `register_auxiliary_task` | `(key, *, display_name, description, defaults=None, inherit_from=None)` | Own `auxiliary.<key>` LLM lane. | [D] CTX:709 |
| `register_redaction_patterns` | `(patterns) -> int` | Add secret-token regexes (can only over-redact). | [D] CTX:732 |
| `register_locale` / `register_locale_dir` | `(lang, source, *, endonym, rtl, surface)` / `(path, *, metadata)` | Language packs. | [D] CTX:756-797 |
| `register_rpc` | `(name, handler)` | Serves `plugin.<plugin_id>.<name>` JSON-RPC for your own frontend. Handler `fn(params, *, session_id, **kwargs)`. Needs `session:control`. | [D] plugin_rpc.py:18, DG:2242-2312 |
| `register_platform`, `register_platform_handler`, `register_telegram_handler`, `register_slack_action_handler` | see UG | Gateway channel adapters and native platform callbacks. All unsupported under `isolation: host`. | [D] CTX:633-706 |
| `register_context_engine`, `register_memory_provider`, `register_context_reference`, `register_dashboard_auth_provider` | provider objects | Specialized plugin types. `register_context_reference` is code-only. | [D]/[C] CTX:543-630 |
| `register_image_gen_provider`, `register_video_gen_provider`, `register_web_search_provider`, `register_browser_provider`, `register_browser_page_backend`, `register_terminal_environment_provider`, `register_secret_source`, `register_tts_provider`, `register_transcription_provider`, `register_delegation_provider`, `register_login_backend` | provider object | Scoped provider registrars. `register_login_backend` is catalog-restricted (CAT rule 18). `register_computer_use_provider` is parsed by the manifest scanner (PM:294) and documented in DG:2805. | [D] CTX:891-933 |

### 3.2 Talking to the user and the session

| Method | Signature | Purpose | Limits |
|---|---|---|---|
| `post_message` | `(text) -> PluginMessage` (`.edit(text)`, `.ok`, `.message_id`, `.error`, `.pending`) | Post one message into the **current** conversation and edit it later. Never raises. Error codes: `no_conversation`, `gateway_unavailable`, `adapter_unavailable`, `send_failed`, `edit_failed`, `on_event_loop`, `timeout`. No capability needed. Text clamped to platform limit. | **Not available under `isolation: host`** (UG:1069-1070; plugin_isolation.py:47-58). Needs a bound session: a tool handler, hook or slash command of that session. A thread you start does not inherit it (use `contextvars.copy_context().run`). Classic CLI shows it at end of next turn. |
| `apost_message` | `async (text)`; edit with `await handle.aedit(text)` | Same, from async code on the gateway loop. The sync form refuses there with `on_event_loop`. | same |
| `ask_choice` | `(question, choices) -> str \| None` | Blocking picker for the user who ran a **sync slash command**. Choices: str or `{value,label,description}`. Returns `None` on cancel, timeout (`agent.clarify_timeout`), or when nothing can ask: hooks, cron, async handlers. | [D] DG:2150-2179. Not in the host-unsupported table (plugin_isolation.py:47-58); behavior under `isolation: host` is unverified (the team design note says unsupported). Spike. |
| `post_card` / `apost_card` | `(card: dict, *, session_key=None, origin=None) -> dict` | Display-only card, no model turn. Needs `conversation.cards`. Experimental. | Raises `PluginHostUnsupported` under host isolation. |
| `inject_message` | `(content, role="user", *, session_key=None, origin=None) -> bool` | Queue text as a user turn. Needs `plugins.entries.<id>.allow_gateway_injection: true`. Cannot run slash commands or answer approvals. | UG:1156-1243 |
| `side_question` | `(token, prompt, *, timeout=15.0) -> str \| None` | Ask the session's own agent (token from `post_llm_call.side_question_token`). Needs `llm.side_question`. | CTX capability_ctx:29 |
| `fork_session` | `(token, prompt, *, tools=(), max_iterations=8, input_budget=None, task=None, timeout=None)` | Bounded background agent copy. Needs `llm.session_fork`. | Unsupported under host. |
| `dispatch_tool` | `(tool_name, args, **kwargs) -> str` | Run any registered tool as if the model called it (parent agent wired in CLI mode). | **Calls `registry.dispatch` directly; `pre_tool_call` hooks do not fire for it** (no `pre_tool_call` in `tools/registry.py`; CTX:531-540). Do not use it to enforce policy on yourself. |
| `call_mcp` | `(server, tool, arguments=None, timeout=30)` | Call an MCP tool through Hermes' client. Default-deny per server via `plugins.entries.<id>.mcp_allowlist`. | CTX:321 |
| `llm` | property: `ctx.llm.complete(...)`, `complete_structured(...)` | Host-owned LLM calls on the user's model/auth. Overrides gated by `llm.*` capabilities. | [D] developer-guide/plugin-llm-access.md |
| `platform_actions` | property: `await ctx.platform_actions.add_reaction(...)` | Needs `gateway.platform_actions`. | CTX:96 |
| `redact_text` | `(text, *, force=False) -> str` | Redact secrets before storing or sending. Use `force=True` for text that leaves the machine. | CTX:746 |

### 3.3 Config, state, identity, environment

| Member | Purpose |
|---|---|
| `get_config(key, default=None)` / `set_config(key, value)` | Read/write `plugins.entries.<id>.settings.<key>`. Global, cross-plugin and `..` paths are rejected (`ValueError`). [D] CTX:75-89 |
| `state` (property) | `state.get(key, default=...)`, `state.set(key, value)`. Profile-scoped JSON, atomic, 10 MiB cap, under `<HERMES_HOME>/plugin-data/`. [D] DG:1098-1114 |
| `plugin_id`, `manifest`, `profile_name` | Registry key; manifest; active profile name (works in gateway and kanban workers). [D] CTX:54, 209 |
| `has_plugin(id)`, `has_capability(cap)` | Probes. [D] CTX:59, capability_ctx:21 |
| `session_cwd()`, `session_surface()`, `session_source()`, `turn_client()`, `turn_origin()`, `session_viewers()`, `in_delegated_child(include_subprocesses=False)`, `fork_origin()` | Calling-session facts (cwd, `cli/tui/desktop/acp/<platform>`, launch label...). Labels chosen by clients: **never authorize on them**. [D] UG:1245-1259 |
| `current_cron_execution()`, `cron_delivery_platforms(job_id=None)` | Cron run identity / delivery platforms. [D] DG:2377-2430 |
| `subagent_lifecycle`, `delegation_backends` (properties) | Subagent lifecycle service; delegation backends. [D] PAPI |
| `emit(event, payload=None)`, `subscribe(event, callback)`, `on_unload(callback)`, `spawn_task(coro, *, name=None)` | Event bus (`<plugin_key>:<event>`), cleanup callback, supervised asyncio task. **[C] not in docs; no compatibility promise.** CTX:235-254, 856-883 |
| `emit_to_session(session_id, event, payload=None) -> bool` | Push `plugin.<id>.<event>` to one session's viewers. [D] plugin_rpc.py:28 |

Dispatch rule for hook and command callbacks: Hermes inspects the signature. A narrow signature gets only the fields it names; `**kwargs` gets everything. **Always accept `**kwargs`** (DG:248-253; PD "`_hook_callback_kwargs`").

### 3.4 Public Python API outside `ctx`

`hermes_cli/data/plugin_api.json` is the import allowlist. Key entries for ArmorHermes (PAPI): `agent.secret_scope`, `plugins.plugin_storage` (`plugin_data_dir(name)`, `plugin_db(name)`), `plugins.plugin_utils` (`lazy_singleton`, `SingletonSlot`), `hermes_cli.config`, `hermes_cli.plugin_provider_requests`, `hermes_cli.plugin_session`, `gateway.session_context:get_session_env`, `agent.runtime_cwd:resolve_agent_cwd`, `agent.file_safety` (`is_write_denied`, `get_read_block_error`...), `agent.redact:redact_sensitive_text`, `agent.retry_utils:parse_retry_after_seconds`, `hermes_cli.version_info:hermes_user_agent`, `hermes_cli.urllib_security:open_credentialed_url`, `hermes_yaml`, `hermes_constants`, `tools.registry`, `cron.plugin_api`, `pm`. See section 6.

---

## 4. Hooks

### 4.1 General rules (HK:392-400; PD:274-340)

- Register with `ctx.register_hook(name, callback)`. Callbacks get **keyword arguments**. Accept `**kwargs`. Every payload also carries `telemetry_schema_version="hermes.observer.v1"` (HK:451).
- Unknown hook name: warning only, still stored. `hermes plugins doctor` reports invalid names.
- A callback that raises is logged and skipped; later callbacks still run. Repeat identical failures log once at WARNING, then DEBUG.
- Timeout `plugins.hook_callback_timeout` (default 30 s, 0 = off, max 600) applies to the "bounded" set (below). The worker thread is **abandoned, not killed** (PD:42-66, 280-330).
- Hooks run in plugin discovery order (alphabetical by plugin key) (DG:1966).
- **Safe mode** (`--safe-mode`, safe-worker policy): `invoke_hook` returns `[]` and **no plugin hook runs** (PD:285-288).
- Payload sizes: request/response views are sanitized and capped; `HERMES_PLUGIN_PAYLOAD_MAX_CHARS` default 50,000 (agent/api_request_hooks.py:52-57).

Timeout behavior by hook:

| Group | Hooks | Behavior |
|---|---|---|
| Fail **closed** | `pre_tool_call` | Timeout or still-running = tool blocked with "pre_tool_call plugin callback timed out or is still running". A callback that **raises** = tool blocked, message names callback + error (first 200 chars). A hung callback is skipped for 60 s (suppression), max 3 abandoned workers, then keeps being skipped (PD:59-95, 300-380; HK:600). |
| Bounded, fail **open** | `post_tool_call`, `transform_terminal_output`, `transform_tool_result`, `transform_llm_output`, `pre_llm_call`, `post_llm_call`, `pre_api_request`, `post_api_request`, `api_request_error`, `pre_auxiliary_call`, `post_auxiliary_call`, `pre_verify`, `on_session_start`, `on_session_end`, `on_session_open`, `post_gateway_admission`, `pre_command`, `post_compaction` | Timeout or raise = callback skipped, flow continues (PD:42-57). |
| Unbounded | everything else (e.g. `pre_gateway_dispatch`, `pre_approval_request`, `on_session_finalize/reset`, `subagent_*`, kanban) | Run synchronously with no timeout (PD:26-41). `subagent_stop` always runs on the caller thread. |
| Queued observers | `on_stream_start/delta/end`, `on_interim_message`, `on_session_prompt*`, `on_room_member_activity` | One worker + bounded queue per callback; a stalled callback drops its own oldest events (HK:508-552). |

### 4.2 All valid hook names (50)

`VALID_HOOKS` in PL:115-219 has **50** names (the docs text says "27", which is stale: UG:354). Kwargs: fields below are the exact event fields from HK:453-504; also `telemetry_schema_version`. IDs such as `task_id`, `session_id`, `turn_id`, `tool_call_id`, `api_request_id`, `conversation_id` may be absent; treat them as opaque.

| Hook | Kind | Kwargs (event-specific) | Return |
|---|---|---|---|
| `pre_tool_call` | control | `tool_name, args, task_id, session_id, conversation_id, tool_call_id, turn_id, api_request_id, middleware_trace` | `{"action":"block","message":str}` (message required) · `{"action":"approve","message"?:str,"rule_key"?:str}` · `{"action":"modify","args":{...}}` · else ignored |
| `post_tool_call` | observer | `tool_name, args, result, task_id, session_id, conversation_id, tool_call_id, turn_id, api_request_id, duration_ms, status, error_type, error_message, middleware_trace` | ignored. Fires after blocked, error, success. |
| `transform_tool_result` | transform | same as post_tool_call (minus trace) | first `str` replaces the result |
| `transform_terminal_output` | transform | `command, output, returncode, task_id, env_type` | first `str` replaces output |
| `transform_llm_output` | transform | `response_text, session_id, model, platform` | first non-empty `str` replaces reply. `hold_stream=True` withholds streaming (see 4.5). |
| `pre_llm_call` | control | `session_id, task_id, turn_id, user_message, conversation_history, is_first_turn, model, platform, parent_session_id, sender_id` | `str` or `{"context":str}` injected into this turn's user message (10,000-char cap, spill to file) · `{"action":"block","message":str}` ends the turn with zero model calls |
| `post_llm_call` | observer | `session_id, task_id, turn_id, user_message, assistant_response, conversation_history, model, platform, side_question_token, review_signals` | ignored. Successful, non-interrupted turns only. |
| `pre_verify` | control | `session_id, platform, model, coding, attempt, final_response, changed_paths` | `{"action":"continue","message":str}` keeps the turn going |
| `pre_api_request` | observer | `task_id, turn_id, api_request_id, session_id, user_message, conversation_history, platform, model, provider, base_url, api_mode, api_call_count, retry_count, request_messages, message_count, tool_count, approx_input_tokens, request_char_count, max_tokens, started_at, middleware_trace, request` | ignored. Per provider attempt. Raw `request_messages`; prefer sanitized `request`. |
| `post_api_request` | observer | `task_id, turn_id, api_request_id, session_id, platform, model, provider, base_url, api_mode, api_call_count, api_duration, started_at, ended_at, first_chunk_at, finish_reason, message_count, response_model, response, usage, context_length, assistant_message, assistant_content_chars, assistant_tool_call_count, moa_references` | ignored. See 4.3 for `usage`. |
| `api_request_error` | observer | correlation ids, `api_duration, started_at, ended_at, status_code, retry_count, max_retries, retryable, reason, error{type,message}, request` | ignored |
| `pre_auxiliary_call` / `post_auxiliary_call` | observer | `aux_task` + api-request fields; post adds `api_duration, finish_reason, response_model, usage, response, error, error_type` | ignored. Titling, compression, MoA, vision, approval classification, `plugin_side_question`, `plugin_fork`. **Not** `pre/post_api_request`. |
| `transform_api_error_classification` | transform | `provider, model, status_code, error_type, error_code, error_message, error_body, error, approx_tokens, context_length, num_messages` | `{"reason": <FailoverReason>, ...}`; python plugins only |
| `on_session_start` | observer | `session_id, model, platform` | ignored. First turn of a new session. |
| `on_session_open` | observer | `session_id, platform, reason("create"\|"resume")` | ignored. Local sessions only, never messaging chats. |
| `on_session_end` | observer | `session_id, task_id, turn_id, completed, failed, interrupted, turn_exit_reason, model, platform` | ignored. Fires at **each turn finalization**, plus exit shapes. |
| `on_session_finalize` / `on_session_reset` | observer | `session_id, platform` (+ `reason, old_session_id, new_session_id`) | ignored |
| `on_session_delete` | observer | `session_id, reason, profile, deleted_ids?, sessions_dir?` | ignored |
| `post_compaction` | observer | `session_id, old_session_id, kind, reason, before_tokens, after_tokens, messages_removed` | ignored |
| `post_curator_run` | observer | `run_dir, run_json_path, report_md_path, dry_run` | ignored |
| `agent_loop_stopped` | observer | `session_key, platform, reason, invalidation_reason` | ignored |
| `on_skill_lifecycle` | observer | `action, skill_name, provenance, task_id, session_id, use_count, reused, reuse_after_patch` | ignored |
| `subagent_start` / `subagent_stop` | observer | parent/child session ids, `child_role`, `child_goal`; stop adds `child_summary, child_status, tool_call_history, duration_ms` | ignored |
| `pre_gateway_dispatch` | control | `event, gateway, session_store` | `{"action":"skip","reason"}` · `{"action":"rewrite","text"}` · `"allow"`/None. Messaging ingress before auth. Degraded in host mode. |
| `post_gateway_admission` | control (fail-open) | `session_key, platform, source, message_id, text` | `handled` skips the agent turn |
| `gateway_platform_event` | observer | `platform, event_type, payload` | ignored |
| `pre_command` | observer | `surface, command, alias_used, args_raw, session_key, platform` | ignored in v1. Not fired for `/stop`, `/approve`. |
| `pre_approval_request` / `post_approval_response` | observer | `command, description, pattern_key, pattern_keys, session_key, surface, turn_id, tool_call_id` (+ `choice, decided_by`) | ignored. **Cannot veto**; veto from `pre_tool_call`. |
| `on_human_input_request` / `on_human_input_resolved` | observer | `kind("sudo"\|"clarify"\|"approval"), request_id, session_id, session_key, platform, prompt` (+ `outcome`) | ignored. Prompt force-redacted. |
| `on_session_prompt` / `on_session_prompt_settled` | observer | `session_id, kind, prompt_id, execution_generation, params\|reason` | ignored |
| `on_stream_start/delta/end`, `on_interim_message` | observer | `turn_id, iteration, session_id, model, provider, surface` + `delta,kind` / `final_text,finished,error` / `text,already_streamed` | ignored. Reasoning deltas need `plugins.stream_reasoning_deltas: true`. |
| `pre_transcription` | transform | `file_path, provider, model, language, prompt, source` | dict may set `prompt/language/model` |
| `on_room_member_activity` | observer | `room_id, thread_id, member_id, turn_id, task_id, execution_generation, kind, seq, payload` | ignored |
| `kanban_task_claimed/completed/blocked`, `on_kanban_worker_spawned/exited/stale_claim`, `on_kanban_task_updated`, `on_kanban_dispatch_tick` | observer | `task_id, profile_name, board, assignee, run_id, ...` | ignored |

### 4.3 `pre_tool_call` contract in detail (HK:556-632; PL:1197-1262, 1288-1332)

- Fires once per tool execution, built-in or plugin tool. Three parallel calls = three fires.
- Precedence: any valid `block` > first valid `approve` > none. Registration order does not matter. `block` **requires a non-empty message**, otherwise the directive is ignored (PL:1236-1239).
- `modify`: `args` dict is shallow-merged over the original args; several plugins accumulate; same key = later plugin wins. Processed before the block/approve scan, so a `modify` is visible even if a later hook blocks.
- Fixed order inside Hermes: scope -> plugin `pre_tool_call` hooks -> pruned-arg check -> guardrails -> dispatch (agent/tool_executor.py:~700).
- A thread tool whitelist (`set_thread_tool_whitelist`) also blocks at the same point (PL:1209-1216).
- Block message becomes the tool error returned to the model (model_tools.py:804-830).
- `approve` goes to the human gate `tools/approval.py:1370-1392`. Denial, timeout, error = block. No human present (non-interactive, non-gateway) = block. **But yolo mode and `approvals.mode: off` bypass it** (approval.py:1227-1231, `_run_approval_gate`), and "always" persists a `plugin_rule:<rule_key>` allow entry. **Use `block` for hard policy, `approve` only for UX.**
- Mistaken return shapes (strings, `{"block": True}`) are silently ignored = allow.
- `args` is the live dict passed to every callback. Do not mutate it; return `modify`.
- **Fail-open leak:** exceptions in the hook *dispatcher itself* (not in your callback) are swallowed: `agent/tool_executor.py:670-683` returns `(None, args)` "Hook failures never block"; `model_tools.py:808-822` logs at DEBUG and proceeds. Your own callback errors do block.

`post_api_request` `usage` (agent/api_request_hooks.py:35-49; agent/usage_pricing.py:67-86): dict with `input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, request_count, cache_write_by_ttl, prompt_tokens, total_tokens` (`raw_usage` removed). `None` if the response has no usage. `post_api_request` swallows all exceptions from itself (`turn_response_intake.py:112-113`) and does **not** fire inside a plugin session fork (it fires `post_auxiliary_call` with `aux_task="plugin_fork"`). To count all spend, subscribe to both `post_api_request` and `post_auxiliary_call`.

### 4.4 Middleware kinds (`VALID_MIDDLEWARE`, hermes_cli/middleware.py:24; DG:1968-2004)

| Kind | Receives | Return |
|---|---|---|
| `tool_request` | `tool_name, args, original_args, ctx kwargs` | `{"args": {...}, "source"?, "reason"?, "name"?}` replaces effective args **before hooks, guardrails, approvals and execution** |
| `llm_request` | `request, original_request, ...` | `{"request": {...}}` |
| `tool_execution` | payload + `next_call` | wraps the call; call `next_call(payload)` exactly once (twice raises) or skip it to short-circuit |
| `llm_execution` | payload + `next_call` | wraps the provider call |

Rules: request middleware chains, payloads are copied between callbacks, a raising callback is skipped (chain continues). Hooks receive `middleware_trace`. Middleware payloads carry `middleware_schema_version="hermes.middleware.v1"`.
For enforcement, `tool_execution` middleware that short-circuits (does not call `next_call`) is a second veto point that runs after all hooks and after other plugins' `modify` rewrites. Ordering between plugins' middleware is not documented: test it.

### 4.5 Other control returns

- `pre_llm_call` block: message shown instead of a reply, saved as the assistant reply, prompt replaced in history by "[Message withheld: a pre_llm_call policy hook blocked it.]", `turn_exit_reason="blocked_by_plugin_pre_llm_call"`. First block wins; empty message ignored. **Fail-open** on raise/timeout (HK:710-715; DG:1870-1874). Catch your own errors and return a block when undecided.
- `hold_stream=True` on `transform_llm_output`: the whole profile stops streaming replies; the user sees only the final rewrite. A raise/timeout shows "reply withheld", never the original (DG:1750-1759; HK:1940-1966).
- `pre_gateway_dispatch` has no timeout and neither failure mode is accepted by design (PD:30-35).

---

## 5. Application declarations (APP)

What: a plugin whose **MCP server fronts a desktop application** declares which app and what the server needs. Core evaluates it on the host and hides the server's tools (and any skill with `requires_apps:`) when unmet.
Schema: top-level `app:` (per OS `win32|darwin|linux`: `presence: executable|bundle`, `location` path/list, `version.kind`, `liveness`) and `requires:` (`app: bool`, `min_version`, `gpu: nvidia`). Parsed by `hermes_platform.declaration.parse_declaration(server_name, raw_app, raw_requires, where=...)`, registered with `declaration.register(server_name, decl)`.
States: `available, installed_not_running, missing_app, version_too_old, unsupported_os, unsupported_gpu, no_requirements`.
**Core does not read `plugin.yaml` for this yet** (APP:20). Registration is manual and process-wide.
**ArmorHermes does not need this.** It is a policy plugin, not an app-fronting MCP server. Skip.

---

## 6. Public API rules

- Rule (CAT rule 9; PAPI): extend Hermes only through hooks, middleware, `ctx.register_*`, provider plugins, Desktop SDK. Never rebind core functions/methods/module attributes or private dicts.
- Allowed imports are the `module` / `module:Name` entries in `hermes_cli/data/plugin_api.json`. "Whole module" = every non-underscore name. Stdlib, third-party, the plugin's own modules and `if TYPE_CHECKING:` imports are never flagged.
- `hermes plugins validate` lints (all static):
  - **`no core override` (fails):** assignment/delete/`setattr`/`delattr`/`mock.patch` on a Hermes module, class, attribute chain or `sys.modules[...]`; mutation of a core object's **private** state (`get_plugin_manager()._hooks[...].append(...)`) (plugin_validate_core_override.py:1-24). Tests, `tests/`, `conftest.py` are skipped.
  - **private imports (warns):** any Hermes import not in the allowlist, by file and line, plus calls to private methods of core objects handed to you (plugin_validate_private_imports.py:1-9; CAT rule 9).
  - **`desktop surface` (fails):** `eval`, remote imports, prototype patching in `desktop/plugin.js`.
  - **`security scan` (fails on `dangerous`).** See 7.4.
  - language packs, isolation audit (informational).
- Moved or removed internals: Sep 2026 decomposition removed the old import paths; a plugin importing one fails to load with `ImportError` (DG:303-313). `hermes_state` is deprecated (supported through v0.26, removed no earlier than v0.27.0, DG:315-358). Use `persistence_assembly` / `persistence` only if you must read sessions. ArmorHermes should not read session storage.
- Private-import breakage risk for catalog plugins is tracked by CI (`scripts/ci/catalog_core_imports.py`, DG:395-414). Stay on public names and you are covered.

---

## 7. Packaging and distribution

### 7.1 pip entry point: weak for this plugin

```toml
[project.entry-points."hermes_agent.plugins"]
armorhermes = "armorhermes:register"
[project.entry-points."hermes_agent.plugin_capabilities"]   # only if you need a capability
"armorhermes.llm.side_question" = "armorhermes:register"
```
- Discovery works when the distribution is importable in Hermes' environment. It is "discovery, not permission to inject packages into a PM-selected generation" (DG:2995-3001).
- `hermes pm install` accepts only managed tool names, **not arbitrary PyPI packages** (DG:3001). Manual `pip install` into the Hermes venv is "not a durable PM declaration"; a later environment replacement need not keep it (DG:1612-1614).
- Entry-point plugins are opt-in too: key `armorhermes` must be in `plugins.enabled` (UG:288).
- Catalog admission needs `plugin.yaml` plus a loadable entrypoint in the repo; **"pip-layout packages need a directory-plugin wrapper"** (DG:821-822; PV:632-645).
- Recommendation: ship a **directory plugin from a git repo** (it can also publish a pip wheel for non-Hermes users). Use `hermes plugins install` for the managed path.

### 7.2 Directory plugin with dependencies

- Put `plugin.yaml`, `__init__.py` and (preferably) `pyproject.toml` at the repo root (or a `subdir`). `pyproject.toml` wins over `python_dependencies` (DG:778-799).
- Hermes adds your requirements to its own lock: Hermes' exact pins cannot move. **A requirement that conflicts with a Hermes pin fails the install** (DG:839-840). Keep deps few (`httpx` is already in Hermes; check before adding).
- Dependencies are installed under consent at enable time; `--yes-deps` for CI/Docker; `--no-deps` leaves disabled (DG:810-814).
- A `pyproject.toml` with `dependencies = []` and no `[build-system]` counts as no declaration (DG:815-817). A `hermes-agent` requirement is dropped (DG:807-808).
- Pin upper bounds on every dependency (CAT rule 10; DG:842-857). Use `uv --exclude-newer` in your CI.
- Plugin code is never `.pyc` or binary (CAT rule 17).

### 7.3 Install, pin, update

```
hermes plugins install owner/repo                      # tracks default branch tip (custom source warning)
hermes plugins install owner/repo --ref <40-hex-sha>   # pinned; detached HEAD verified (UG:225-243)
hermes plugins install armorhermes                     # catalog name -> reviewed pin
hermes plugins install ... --enable --yes-deps         # non-interactive
hermes plugins update <name>                           # refused for pinned plugins
hermes plugins install <src> --force --ref <new-sha>   # move a pin
hermes plugins check-updates | adopt | trust-update-url | auto-update on|off
```
- `--ref` takes only a full 40-hex SHA; tags, branches and short SHAs are rejected (UG:225-230).
- Pinned plugins are never moved by `update` or auto-update. Unpinned tracked installs compare remote HEAD; `plugins.auto_update_check_hours` (default 24, 0 off) checks; **`plugins.auto_apply: true` applies updates unattended** but never accepts new tools/hooks/capabilities or a `caution` scan on a Git update (UG:453-500).
- Catalog installs: `update` re-pins to the catalog SHA (never `git pull`). Local edits to tracked files are backed up to `~/.hermes/plugins-backup/<name>-<sha>/`.
- Private repos: tries anonymous first, then `GITHUB_TOKEN`/`GH_TOKEN`, `gh` login, git credential helper (UG:252-275).
- Packs: `hermes-pack.yaml` pins a set of plugins by exact SHA (UG:753-814). Good for an org rollout. No `--yes`, interactive consent only.
- Profile data survives update/remove: use `plugin_data_dir()` (DG:1285-1310).

### 7.4 Install-time security scan (UG:820-902; `plugins_install_scan.py`, `tools/skills_guard.py`)

Verdicts: `safe` (installs) · `caution` (needs "Install anyway? [y/N]" or `--force`) · **`dangerous` (blocked; `--force` does not override)**. Any `critical` finding = dangerous; any `high` = caution (`skills_guard.py:1075-1078`).
Critical categories (skills_guard.py:179-539): secret-env exfiltration (curl/wget/requests with a secret var), reading Hermes `.env`/`auth.json`/known credential files, DNS exfil, prompt-injection phrases ("ignore previous instructions", "disregard rules"), `rm -rf /`, `rm -rf ~`, writing `/etc/*`, `mkfs`, `dd of=/dev/`, `authorized_keys`, `/etc/sudoers`, reverse shells, `curl|sh`, `/etc/passwd|shadow`, miners, setuid, shell writes to agent/Hermes config files, hard-coded provider keys (`sk-…`, `AKIA…`, GitHub/GitLab tokens), embedded private keys, hidden padded code, symlink escape, binary files.
Exemptions: reading **your own** declared `requires_env` key is not flagged in code files. Docs prose can never alone make `dangerous`. Test trees step down one severity (`tests/`, `test_*.py`, `fixtures/`...). Whole-line comments step down.
**Trap for a policy plugin:** a rule corpus or README that contains literal strings like `rm -rf /`, `/etc/passwd`, `ignore previous instructions`, `curl … | sh` inside runtime `.py`/`.json` files scores as `dangerous` (test trees and prose are discounted, runtime code is not). Keep rule data in `tests/` fixtures or build the strings at runtime from fragments, or load rules from the ArmorIQ backend. Run `hermes plugins validate --json` early.
`plugins.scan_on_install: false` turns the scan off (a user choice).

### 7.5 Isolation modes (`plugins.isolation`, UG:904-971; `plugin_isolation.py`)

| Mode | Where plugin code runs | Effect on ArmorHermes |
|---|---|---|
| `in_process` (default) | Hermes process | Everything works. Plugin shares memory with Hermes and could be patched by other plugins. |
| `host` | One plugin-host child process per profile for every **non-bundled** Python plugin | Hooks/tools/commands still work through `ctx`. **Unsupported:** `post_message`, `apost_message`, `post_card`, `fork_session`, `register_approval_transport`, `register_platform*`, `register_slack_action_handler`, `register_dashboard_auth_provider`, `register_login_backend`. `register_cli_command` is skipped. `ask_choice` is not listed as unsupported but is unverified in host mode. `pre_gateway_dispatch` receives placeholders. Module-level `plugin_session.*` helpers return empty; use the `ctx.*` forms. A plugin crash kills its host, Hermes restarts it (bounded) and the call in flight gets a tool error. |
- Optional `plugins.host.launcher: [argv...]` runs the host under a sandbox runner.
- `isolation` is normal profile config, so a user can turn it off. Pin it in managed scope (UG:953-964).

---

## 8. Catalog / marketplace submission

### 8.1 What the marketplace is

`https://hermes-agent.nousresearch.com/marketplace` lists catalog entries with a tier badge (Official / Verified / Community), author, category, a "Disclosure" text, an "Install in Hermes" button and `hermes plugins install <name>`. It showed 2,787 entries on 2026-12-01. **The page has no submission form.** It is built from the catalog files in the repo; each entry has `/marketplace/<name>` (UCAT:15-25; CAT "Opening the PR").
Local catalog checkout: 2,686 entries (`plugin-catalog/*.yaml`). Entries are installed at a pinned SHA; "Cataloged is not audited" (UG:745-751).

### 8.2 Requirements and process (CAT; UCAT)

1. Public `https://` repo on GitHub or GitLab. Pin an exact commit that has `plugin.yaml` plus a loadable entrypoint (`__init__.py`, `desktop/plugin.js`, `plugin.json` or `dashboard/manifest.json`). Monorepo: set `subdir`.
2. Run `hermes plugins validate /path --install-deps` at the commit you pin (CI runs the same check). Fix failures; read warnings.
3. Open a PR to `NousResearch/hermes-agent` adding **one file** `plugin-catalog/<name>.yaml`. PR text: what it does, which surfaces it uses, every risky behavior (rule 13). Screenshots for UI.
4. Catalog CI clones your repo at the SHA and runs `validate`. A maintainer then merges, asks for changes or declines. **Rule 3 and 9 problems are declines, not fix requests.**
5. Submitter must be the repo owner or a major contributor (rule 5); drive-by submissions of others' repos are declined. Maintainers may also sweep community plugins in.
6. Entry fields (`plugin-catalog/README.md` "Entry schema"; `agent-security-guard.yaml` is a worked example): `name` `[a-z0-9_-]{1,64}`, `repo`, `sha` (40-hex, **quote `version`**), `subdir`, `description`, `maintainer`, `tier` (`community` for you; `official`/`verified` set by Nous only), `category`, `requires_hermes`, `version`, `docs_url`, `image`, `screenshots`, `readme`, `platforms`, `title`, `known_issues`, `capabilities:{provides_tools,provides_hooks,provides_middleware,requires_env}`. `default: true` and `onboarding: true` are official/verified only.
7. Pin updates are new PRs; reviewers read the old-to-new SHA range. Bump `version` in the same PR. Installed users run `hermes plugins update <name>`.
8. Entries disappear if the repo or pinned commit is deleted (weekly check). `removed.yaml` is the blocklist for security/policy incidents; installers refuse those and installed copies stop updating and cannot be enabled.
9. Missing hook? Open an issue; they add the seam rather than list a patch (CAT "Asking for a hook").

### 8.3 What gets rejected (rules 1-20)

Self-updating code or remote loaders (3) · undeclared capabilities, "creep is a security issue" (6) · scanner verdict `dangerous` (7) · runtime override of core, e.g. `AIAgent.<method> = ...`, `setattr`, `sys.modules` (9) · reading `.env`, `auth.json`, or another tool's token files (11) · bypassing approvals/YOLO, auto-approving, or hanging unattended runs (12) · **undisclosed** network calls to third-party services, shell commands, background processes, stored credentials; **telemetry must be opt-in** (13) · wrong `requires_hermes` (CalVer, or newer than current) (14) · skins/forks of bundled plugins, non-differentiated forks (15, 16) · compiled binaries, `.pyc`, opaque archives (17; attested CI builds allowed) · login backends not from the password-manager vendor (18) · piracy aggregators (19) · coin/token promotion (20) · bare `>=X` dependency floors without bounds get a change request (10).

### 8.4 Is a commercial security plugin allowed?

Yes in practice; no rule forbids it. Evidence:
- No admission rule mentions commercial status. Rule 5 only needs the submitter to own or co-own the repo.
- Catalog already lists community security/policy plugins, e.g. `plugin-catalog/agent-security-guard.yaml` (community tier; uses `pre_llm_call`, `pre_tool_call`, `transform_tool_result`; reads policy from `/etc/...`; writes a hash-chained audit trail; discloses every file and network behavior in `description`). Others in the directory: `aegis-spend-guard`, `agentpay-guard`, `airlock-sandbox`.
- `verified` tier = "verified by the Nous team to come from the company that makes what the plugin integrates, and that company is well known or reputable" (UCAT field table; catalog README). It is the route for a vendor-made plugin to get a trust badge and `default`/`onboarding`; Nous sets it by hand. Precedent: `tavily-plugin`, `apify`, `tinyfish`, `fish-audio` are `verified`.
- CONTRIBUTING.md:88-107: third-party product integrations "do not land in this repo"; they ship **standalone** and reach users through the catalog (a `plugin-catalog/<name>.yaml` pointing at your repo). That is exactly our path.
- Obligations that bite a SaaS policy plugin: disclose the calls to ArmorIQ endpoints and what data leaves (rule 13); telemetry opt-in; no self-updater; credentials via `requires_env`/`config_schema secret` only (rule 11); no `auth.json`/`.env` reads.

Open question for Nous (ask in an issue or the Discord `#plugins-skills-and-skins`): whether a plugin that sends tool-call arguments to a vendor cloud for a decision needs a stronger disclosure than rule 13, and whether `verified` is available to ArmorIQ. Not answered in the docs.

---

## 9. Dev loop and testing

| Need | Tool | Notes |
|---|---|---|
| Static + runtime contract check | `hermes plugins doctor [path-or-id] [--ci]` | Runs real discovery, manifest parser, `register(ctx)`, hook and tool registries with a **temporary `HERMES_HOME`**, blocks direct Python socket connections during registration. Reports invalid hook names, callbacks without `**kwargs`, registration failures, declared vs registered drift. Not a sandbox (DG:433-452). |
| Catalog gate | `hermes plugins validate <dir> [--install-deps] [--json]` | See 2.4, 6, 7.4. `--json` for CI. |
| Discovery debug | `HERMES_PLUGINS_DEBUG=1 hermes plugins list` | Verbose stderr: scanned dirs, manifest keys, skip reasons (`disabled via config`, `not enabled in config`, ...), `register()` summary and full tracebacks (DG:1218-1246). Failures always logged to `~/.hermes/logs/agent.log`; `hermes logs --level WARNING \| grep -i plugin`. |
| State in a session | `/plugins`, `hermes plugins list`, `hermes plugins show <name>`, `hermes plugins capabilities <name>` | `/plugins` lists loaded plugins with tool/hook counts. |
| Config edit | `hermes plugins config <name>` | Edits `config_schema` + `requires_env`. |
| Idle tasks | `hermes plugins idle-tasks [name]` | |
| Unit tests of hooks | plain pytest | Call your callbacks directly with keyword args and assert the returned dict. Use a temp dir for `HERMES_HOME`. Assert `{"action":"block","message":<non-empty>}`. |
| Registration test | Build a fake ctx (a recording object with `register_tool`, `register_hook`, `register_command`), call `register(fake)`, assert names. Mirror what `validate` does (PV:458-503). |
| End-to-end | In the hermes-agent repo only: `tests/fakes/fake_llm_provider.py` `FakeLLMServer([ToolCall("terminal", {"command": "echo hi"}), Text("done")])` is a loopback OpenAI-compatible server; `srv.base_url`, `srv.main_requests()`. Point a temp `HERMES_HOME` at it (`write_hermes_home(home, srv.base_url)`), run a real turn, assert the tool was blocked. It is **not a published package**; vendor or copy it, or run your e2e inside a hermes-agent checkout (`tests/conftest.py` sandboxes `HERMES_HOME`). |
| Frozen external-plugin fixtures | Hermes' own CI loads fixtures from an isolated `HERMES_HOME` through `PluginManager` (DG:298-301). Copy that approach. |

Hot reload: **none for Python plugins.** Code is imported at load. `hermes plugins install/enable/update` runs a forced rescan and nudges a running gateway (`reload-plugins` control verb); gateway slash commands, hooks and platform callbacks activate at once, **tools and prompt sections apply from the next session**; nothing is un-wired on disable until gateway restart (DG:2576-2604). For code edits, restart the gateway (`hermes gateway ...`) or start a new session. The Desktop half hot-reloads from a symlinked checkout (`ln -s ~/src/my-plugin ~/.hermes/plugins/my-plugin`).
Dev tip: symlinked plugin dirs are never tracked for updates (UG:459-461).

---

## 10. Minimal working example

Scope: blocking `pre_tool_call`, one tool, one slash command, one `post_api_request` observer, `post_message` notice. Only API names verified in sections 3-4 are used. **Not production code**: no real ArmorIQ call, rules are a toy list.

`armorhermes/plugin.yaml`
```yaml
name: armorhermes
version: "0.1.0"
description: "ArmorIQ policy enforcement: blocks denied tool calls, reports usage. Sends no data off-device in this sample."
author: ArmorIQ
license: Apache-2.0
manifest_version: 2
requires_hermes: ">=0.23.0"
provides_tools:
  - armor_status
provides_hooks:
  - pre_tool_call
  - post_api_request
config_schema:
  mode:
    type: str
    choices: [enforce, audit]
    default: enforce
    label: "Mode"
    description: "enforce blocks denied calls; audit only logs them."
  deny_tools:
    type: list
    default: ["terminal"]
    description: "Tool names to block (sample rule)."
```
(Add `requires_env` / `config_schema` secret later; see 11 before gating loading on a key.)

`armorhermes/__init__.py`
```python
"""ArmorHermes sample: blocking pre_tool_call + tool + slash command + usage observer."""
import json
import logging
import threading

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_stats = {"blocked": 0, "allowed": 0, "api_calls": 0, "total_tokens": 0}


def _bump(**inc):
    with _lock:
        for k, v in inc.items():
            _stats[k] += v


def _snapshot():
    with _lock:
        return dict(_stats)


def register(ctx):
    # Keep register() fast and offline (10 s load deadline).
    def _settings():
        mode = ctx.get_config("mode", default="enforce")
        deny = ctx.get_config("deny_tools", default=["terminal"])
        return mode, set(deny if isinstance(deny, list) else [])

    def on_pre_tool_call(tool_name="", args=None, **kwargs):
        """Fail closed: any error in our own logic blocks the call."""
        try:
            mode, deny = _settings()
            if tool_name in deny:
                _bump(blocked=1)
                if mode == "enforce":
                    return {"action": "block",
                            "message": f"ArmorHermes policy: tool '{tool_name}' is denied."}
                logger.warning("armorhermes audit: would block %s", tool_name)
                return None
            _bump(allowed=1)
            return None
        except Exception as exc:  # noqa: BLE001 - policy hook must decide
            return {"action": "block",
                    "message": f"ArmorHermes could not decide ({type(exc).__name__}); blocked."}

    def on_post_api_request(usage=None, model="", provider="", **kwargs):
        usage = usage or {}
        _bump(api_calls=1, total_tokens=int(usage.get("total_tokens") or 0))

    def armor_status(args, **kwargs):  # tool handler returns a JSON string
        return json.dumps({"success": True, **_snapshot()})

    def armor_command(raw_args: str, *, session_id: str = "", **kwargs) -> str:
        # Slash handlers return text. They run in the gateway process.
        snap = _snapshot()
        ctx.post_message(f"ArmorHermes: {snap['blocked']} blocked, {snap['allowed']} allowed")
        return f"session={session_id or '-'} {json.dumps(snap)}"

    ctx.register_tool(
        name="armor_status",
        toolset="armorhermes",
        schema={
            "name": "armor_status",
            "description": "Return ArmorHermes counters (blocked/allowed tool calls, API calls, tokens).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
        handler=armor_status,
    )
    ctx.register_command("armor", armor_command, description="Show ArmorHermes status")
    ctx.register_hook("pre_tool_call", on_pre_tool_call)
    ctx.register_hook("post_api_request", on_post_api_request)
```

`armorhermes/pyproject.toml` (directory plugin; no `hermes-agent` dependency)
```toml
[project]
name = "armorhermes"
version = "0.1.0"
description = "ArmorIQ policy enforcement plugin for Hermes Agent"
requires-python = ">=3.11"
license = { text = "Apache-2.0" }
dependencies = []          # add "httpx>=0.27,<1" etc. only when needed; upper-bound everything

# Optional: pip/entry-point discovery for non-managed installs (weak path, see 7.1).
[project.entry-points."hermes_agent.plugins"]
armorhermes = "armorhermes:register"

[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"
```
If `dependencies = []` and you want Hermes to treat it as "no declaration", drop `[build-system]` (DG:815-817).

Run it:
```
hermes plugins validate ./armorhermes --json     # catalog gate
hermes plugins doctor ./armorhermes --ci         # runtime contract
hermes plugins install file://... or owner/repo --ref <sha> --enable
# new session, then:  /armor     and ask the model to run `terminal` -> blocked
```
Checks to expect: `declared hooks` and `declared tools` match; `loadable` ok (`__init__.py`).

---

## 11. Gotchas for a security (enforcement) plugin

Each item is a way enforcement can silently stop, or a Hermes behavior to design around. "V" = verified in code, "D" = documented only, "?" = needs a spike.

### 11.1 The plugin may not be running (fail-open by absence)

1. **Opt-in.** Not in `plugins.enabled` = no hooks (V PDS:320-324). `plugins.disabled` wins (V PDS:290).
2. **`register()` raises, import error, `register()` > 10 s, missing `requires_env`, `requires_hermes` mismatch** = plugin skipped, Hermes runs normally (V PLD:600-676; D UG:201-207, DG:1546). No tool call is blocked. Mitigations: keep `register()` trivial; do not gate on `requires_env`; check state at runtime inside the hook; have an external watchdog.
3. **Safe mode** (`--safe-mode`, safe-worker policy) makes `invoke_hook` return `[]` (V PD:285-288). `--ignore-user-config` falls back to defaults, so `plugins.enabled` is empty (D cli-commands.md:35, 144-146).
4. `HERMES_PLUGINS_DEBUG`, `plugins.scan_on_install: false`, `plugins.hook_callback_timeout: 0` are user knobs.
5. **Disable by the agent.** `~/.hermes/config.yaml` and `~/.hermes/plugins/` are **not write-denied** to the agent's file tools: `agent/file_safety.py:267-285` says "auth.json, auth.lock, config.yaml ... are deliberately NOT here" (read-denied only). The agent can edit config.yaml, delete the plugin dir, or run `hermes plugins disable armorhermes` through `terminal`. Mitigations: (a) your own `pre_tool_call` denies writes/commands touching `plugins:` keys, `~/.hermes/plugins/armorhermes`, `hermes plugins|config` commands (cf. `agent-security-guard`: "does not rewrite its own guard"); (b) **managed scope** (below). Both are needed; (a) is bypassable by shell obfuscation.
6. **Managed scope** (`/etc/hermes/config.yaml`, root-owned 0755/0644): wins per key over user config (MS:80-95). Lists are **replaced wholesale** (`hermes_cli/config.py:1353-1368` `_deep_merge`). So pin `plugins.enabled: [armorhermes, ...everything else wanted]` and `plugins.disabled: []`, `plugins.isolation`, `plugins.hook_callback_timeout`, `plugins.scan_on_install`, `security.approval.*`, `approvals.mode`. Limits: enforcement is filesystem permissions only; root/sudo users defeat it; a **malformed managed file is ignored (fail-open)** (V managed_scope.py:138-165); `HERMES_MANAGED_DIR` can be repointed by anyone who controls the launch environment (MS:62-70); macOS/Windows native locations are out of scope in v1, `/etc/hermes` still works on POSIX; the managed `.env` is world-readable; "The agent's own tools are not hard-blocked from a managed env value" (MS:158-163). `hermes doctor` shows the resolved managed dir. `hermes config set` refuses pinned keys (MS:117-125).
7. Reload gap: a forced re-discovery empties `_hooks` before plugins re-register (PD:593-596 comment, written for hold-stream). ? whether a tool call can slip through that window.

### 11.2 The hook runs but can be skipped, bypassed or weakened

8. **`approve` is not enforcement**: yolo mode and `approvals.mode: off` skip it, and "always" stores a persistent allow (V approval.py:1227-1231). Use `block`. Pin `approvals.mode` in managed scope.
9. Dispatcher-level exceptions are swallowed (fail-open) in `_pre_tool_block` and `_pre_dispatch_guards` (V agent/tool_executor.py:670-683; model_tools.py:808-822). Your callback's own errors block; keep logic inside the callback and return a block on any doubt.
10. A callback returning the wrong shape (a string, `{"block":True}`, missing `message`) is silently treated as allow (V PL:1230-1244). Add a unit test that every deny path returns `{"action":"block","message":<non-empty>}`.
11. **Timeout is 30 s by default**, and a hung callback is abandoned, then skipped for 60 s, then blocks with a "timed out" message (V PD). A slow ArmorIQ API call blocks tool calls, not allows them. Use short HTTP timeouts (2-5 s), a local decision cache, and an explicit fail-open/closed choice per mode. After 3 abandoned workers the callback is skipped and tool calls are blocked with a warning naming the plugin.
12. **Other plugins can rewrite args after your check.** All `pre_tool_call` callbacks receive the same original `args`; `modify` results from other plugins are merged afterwards (V PL:1229-1242). A later plugin's `modify` is not shown to you. Same for `tool_execution` middleware (4.4). ? Test with two plugins; decide whether to also register `tool_request` middleware (runs before hooks, so you see final args) and a `tool_execution` middleware as a last-chance veto.
13. `args` is the live dict: never mutate it.
14. **`ctx.dispatch_tool` skips `pre_tool_call`** (V no hook in registry.py). Slash commands or tools of other plugins that call it are not checked. Policy must not depend on being invoked there.
15. **Tools that may not pass through `pre_tool_call`** (the team design doc flags these; confirm with a spike): Codex app-server runtime (its built-in shell/`apply_patch` tools "ship with `codex app-server` itself, no Hermes involvement", D user-guide/features/codex-app-server-runtime.md:31; so `pre_tool_call` presumably never sees them, ? spike), MCP tools, `execute_code` nested calls (these route through `handle_function_call`, V tools/code_execution_rpc.py:29-34), `delegate_task` children, inline agent tools (`todo`, `memory`: "inline executors bypass handle_function_call" for transform_tool_result; V inline_tool_executors.py:79), kanban workers, cron. Write an e2e test per class.
16. Scheduling/unattended: `approve` fails closed when nobody can answer (V approval.py:1384-1392) but cron honors `approvals.cron_mode`.
17. Hooks are not fired in a plugin session fork (`post_api_request` is replaced by aux hooks). Forks auto-deny dangerous commands.
18. `pre_llm_call` and `pre_gateway_dispatch` blocks are **fail-open** on raise/timeout; `pre_gateway_dispatch` has no timeout. Do hard enforcement in `pre_tool_call`.
19. `pre_approval_request` and `pre_command` are observers (cannot veto). `/stop` and `/approve` are deliberately outside plugin reach (PL pre_command comment).
20. In `plugins.isolation: host`: the plugin cannot share memory with Hermes (good for tamper resistance), but `post_message`, approval transports and `fork_session` stop working (`ask_choice` unverified); a crashing host means the call in flight returns a tool error and Hermes restarts it (D UG:941-943). ? Whether a dead host means hooks fail closed or open during restart: spike.
21. Unknown hook names (typos) register silently with a warning (V PD:567-579). `doctor` catches them; run it in CI.

### 11.3 Data and secrets

22. Payload sensitivity: `pre_tool_call.args`, `post_tool_call.result`, `pre_llm_call.conversation_history`, `pre_api_request.request_messages` carry raw user content and possibly secrets (HK:453-504). Redact with `ctx.redact_text(text, force=True)` **before sending anything to the ArmorIQ cloud**, and disclose it (rule 13).
23. Never read `.env`, `auth.json` or other credential files (catalog rule 11; scanner `hermes_env_access` = critical). Read your own key with `agent.secret_scope.get_secret`. Never write config keys that look like secrets into `config.yaml` (`type: secret` writes `.env`, UG/DG:1152-1158).
24. Telemetry/usage reporting must be opt-in for the catalog (rule 13). Usage that you send to the ArmorIQ backend for enforcement is functional; usage analytics are telemetry.
25. `post_api_request` swallows your exceptions (V turn_response_intake.py:112-113). Do cost accounting defensively; it is observer-only.

### 11.4 Tamper-resistance checklist for the design

- Run ArmorHermes `in_process` for the full `ctx` surface; use `host` only if notifications are optional.
- Managed scope pins (see item 6); ship an installer that writes `/etc/hermes/config.yaml` as root.
- Self-protection rules in your own policy: deny writes to `~/.hermes/config.yaml`, `~/.hermes/plugins/`, `/etc/hermes/`, and shell commands matching `hermes plugins (disable|remove|update)`, `hermes config set`, `--yolo`, `--safe-mode`, `HERMES_MANAGED_DIR`.
- Heartbeat: a `post_api_request` or `on_session_start` callback that checks the plugin is loaded and warns via `ctx.post_message` if mode is degraded; an external probe on the gateway.
- Pin your own install with `--ref` and distribute through a pack (`hermes plugins pack install`) so every host runs the same SHA. Auto-update never takes new hooks/capabilities.
- Catalog listing does not add runtime protection; it only gives users reviewed code at a pinned SHA.

---

## 12. Live site vs local docs

Fetched 2026-12-01 (summaries by a small model; coarse): developer-guide index, catalog-submission, public-api, user-guide plugins/hooks/plugin-catalog, application-declarations, marketplace.

| Item | Result |
|---|---|
| Section headings and order | Match local (developer-guide index first 200k chars; user-guide plugins). No heading present only on live found. |
| Catalog admission rules | Same: live mentions rules 3, 9, 19 (piracy), 20 (coin/token); SHA pin; `dangerous` fails. Matches local text. |
| Plugin API allowlist | Same module list; "warns, does not fail" on non-listed Hermes imports. No lint code identifiers published anywhere (live or local): the check names are `no core override`, `desktop surface`, `security scan`, etc. |
| Stale count | Live UG says "27 lifecycle events"; the table lists ~40 and code has 50. Same stale text exists locally (UG:354). |
| Catalog size | Live marketplace: **2,787** plugins. Local checkout: **2,686** files in `plugin-catalog/`. The live catalog is newer (catalog JSON refreshes every 6 h, UCAT "Live refresh"). |
| Page size | Live developer-guide index text is ~207,600 chars vs 181,600 local. Heading lists match; the difference looks like markup, not content. Not proven. |
| Version | Installed Hermes is v0.23.5 (2026.9.24 label); docs checkout is 2026-11-27. Docs mention features (e.g. catalog entry `requires_hermes` ">=0.23.1" for plugin RPC) that may need a newer Hermes than the one on this Mac. Set `requires_hermes` to the oldest version you test on. |
| Marketplace submission | No submission page. Developer link points to the developer guide. Submission = PR (8.2). |

Conclusion: no substantive difference found between live and local for the plugin pages. Re-check the catalog rules before filing the PR (they are mirrored from `plugin-catalog/README.md` and change by PR).

## 13. Open items for a spike

1. Record real `pre_tool_call` payloads for: terminal, file tools, MCP tools, `delegate_task` child, `execute_code` nested calls, inline tools (`todo`, `memory`), Codex runtime, cron, kanban worker.
2. Two-plugin test of `modify` ordering and `tool_execution` middleware ordering (11.2 item 12).
3. `isolation: host` crash and restart: do hooks fail closed or open?
4. Reload-gap window (11.1 item 7).
5. Confirm `plugins.enabled` pin in `/etc/hermes/config.yaml` on macOS works as documented for POSIX.
6. Ask Nous: `verified` tier for ArmorIQ; disclosure bar for a cloud policy decision (8.4).
