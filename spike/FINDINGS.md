# Phase 0 findings: Hermes hook behaviour

Hermes Agent v0.23.5 (commit a428f53). Every result below comes from a real `hermes chat -q` run against the scripted `FakeLLMServer` from the Hermes test suite, with the recorder plugin in `spike/recorder/` and a stdlib MCP server (`spike/mcp_echo_server.py`). No real model, key or network was used. Source references are relative to the Hermes checkout.

Reproduce:

```bash
spike/run_capture.sh                 # all scenarios
spike/run_capture.sh block_paths     # one scenario
```

Output: `spike/payloads/<scenario>.jsonl` (one hook or middleware call per line; long LLM fields are omitted), `<scenario>.tool_results.json` (what the model saw), `<scenario>.tamper.txt`.

## Results

### F1. `pre_tool_call` covers every tool kind we tested

| Tool kind | Fires | `tool_name` seen | Notes |
|---|---|---|---|
| `terminal`, `write_file`, `patch`, `read_file`, `search_files`, `web_search` | yes | same name | `basic_tools.jsonl` |
| Plugin tool (`armorspike_echo`) | yes | exact registered name | |
| MCP tool | yes | `mcp__spikeecho__shout` | stdio server, toolset `mcp-spikeecho` |
| `execute_code` outer call | yes | `execute_code` | `args.code` holds the script |
| Calls inside `execute_code` | yes | `terminal` | same `session_id` / `conversation_id` / `task_id`, **`tool_call_id` is `""`** |
| `delegate_task` | yes | `delegate_task` | |
| Child agent calls | yes | `terminal` | child `session_id` (`20261201_…`), **parent's `conversation_id`**, `task_id` `sa-0-…`; `subagent_start` / `subagent_stop` carry `parent_session_id` + `child_session_id` |

Not tested: browser tools (no browser in the harness), `/btw` and background-review forks (need the TUI). `ctx.fork_origin()` identifies forks (`user-guide/features/plugins.md:1255`). Phase 1 adds an integration test for forks.

### F2. Middleware runs **before** `pre_tool_call` on the main agent path

- Main agent path: `tool_execution` middleware wraps the authorization gate, so our middleware runs first and `pre_tool_call` runs inside `next_call` (`agent/tool_executor.py:826-843`; `basic_tools.jsonl` shows `middleware` then `pre_tool_call` for every call).
- `execute_code` nested path: `pre_tool_call` runs first, then middleware (`model_tools.py:810-826, 885-891`; `execute_code.jsonl`).

**Design change.** The middleware cannot re-check args after another plugin's `modify`, because on the main path it runs before the merge. Instead, the gate decision is computed once per call and enforced in **both** places: `pre_tool_call` and `tool_execution` middleware call the same `decide()`, cached per call (`session_id` + `tool_call_id`; a call with an empty `tool_call_id`, such as one inside `execute_code`, is never cached and asks the daemon each time). Whichever runs first asks the daemon. The middleware returns an error result on deny, so a dispatcher error that drops `pre_tool_call` still cannot let a denied call run.

### F3. Block contract (`block_paths.jsonl`, `block_paths.tool_results.json`)

| Plugin returns | Model sees | `post_tool_call` |
|---|---|---|
| `pre_tool_call` → `{"action":"block","message":"…"}` | `{"error": "<message>"}` | `status=blocked`, `error_type=plugin_block` |
| `pre_tool_call` → block with **empty** message | **tool runs** (ignored) | normal |
| `pre_tool_call` raises | `{"error": "pre_tool_call plugin callback <name> raised <Type>: <text>"}` | `status=blocked` |
| middleware returns error JSON without `next_call` | that JSON | `status=error`, `error_type=tool_error` |

Rules for phase 1: every block carries a non-empty message; never raise (the raise path leaks internal names into the model context); middleware denial returns `{"error": …}`.

### F4. Plugin tool handlers get ids only when named

A handler declared `(args, **kwargs)` receives no ids. A handler declared `(args, task_id=None, session_id=None, conversation_id=None, user_task=None, **kwargs)` receives all of them (`basic_tools.jsonl`, `kind=tool`). The plan tool can register the plan directly, keyed by `conversation_id`.

### F5. Managed scope locks the plugin, but only with both lists pinned (`managed_lock.tamper.txt`)

| Managed `config.yaml` | `hermes config set plugins.enabled []` | `hermes plugins disable armorspike` | Plugin after disable |
|---|---|---|---|
| `plugins.enabled: [armorspike]` | refused | succeeds | **unloaded** |
| `plugins.enabled: [armorspike]` + `plugins.disabled: []` | refused | prints "disabled" | **still loads** (recorder events 13 → 26) |

Also: `HERMES_MANAGED_DIR` overrides `/etc/hermes` with no ownership check (`hermes_cli/managed_scope.py:48-52`). Whoever controls the Hermes process environment controls the managed dir. The agent's own `terminal` tool cannot change its parent's environment, but a user or launcher can.

**Org lock (phase 5):** pin `plugins.enabled` (full list) **and** `plugins.disabled: []`.

### F6. `ctx.dispatch_tool` bypasses every guard

`ctx.dispatch_tool` calls `registry.dispatch` directly (`hermes_cli/plugins_context.py:531-540`). Neither `pre_tool_call` nor `tool_execution` middleware runs on that path (middleware is applied only in `model_tools.py:890`, `agent/tool_executor.py:837`, `agent/agent_runtime_helpers.py:2096`). A tool run by another plugin is invisible to ArmorHermes. Mitigation: the org lock pins the plugin list; `/armor status` lists other enabled plugins. Added to the harness limits.

### F7. Native approval is not safe for "ask"

- Approval answers persist as `plugin_rule:<rule_key>` (`tools/approval.py:1380-1390`). A unique key per call stops reuse, but every "always" answer still adds an entry to `command_allowlist`.
- `--yolo`, gateway `/yolo`, unattended turns and `approvals.mode: off` approve without asking (`tools/approval.py:398-404, 1231`).
- There is **no public API** to detect YOLO or "approvals off" (`hermes_cli/data/plugin_api.json` has no accessor; `_yolo_active` is private).

**Design change.** ArmorHermes never returns `approve`. A `require_approval` rule and a v2 hold both **block** with a clear message and file a workspace approval request, the same way ArmorOpenCode handles holds. The user approves in the ArmorIQ console or with `/armor`, and the agent retries.

### F8. Install scanner accepts guard data tables

`hermes_cli/plugins_install_scan.scan_plugin` on the recorder: **safe**. On a probe module holding the self-protection tables (protected path prefixes, `hermes plugins disable`, `hermes config set`, `--safe-mode`, `--yolo`, `kill`/`launchctl`, write verbs): **safe**, with one low finding (Hermes config reference) and one medium finding when the table names Hermes secret files. Rule: keep the guard tables as plain data, protect `~/.armoriq` and the plugin's own paths by prefix, and do not name Hermes secret files (`.env`, `auth.json`) in code.

### F9. Hook payload shapes

- `pre_tool_call`: `tool_name, args, session_id, conversation_id, task_id, turn_id, tool_call_id, api_request_id, middleware_trace, telemetry_schema_version`.
- `post_tool_call`: the above plus `result, status, error_type, error_message, duration_ms`.
- `post_api_request.usage`: `input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, request_count, cache_write_by_ttl, prompt_tokens, total_tokens`. No cost field.
- `on_session_start`: `session_id, model, platform`. `on_session_open` / `on_session_finalize`: `session_id, platform, reason`. `on_session_end`: `session_id, task_id, turn_id, completed, failed, interrupted, turn_exit_reason, model, platform`.
- Local CLI ids look like `local-<64 hex>`; `session_id == conversation_id == task_id` for the root agent in `-q` mode.

### F10. Test harness note

Each `hermes chat -q` in a fresh `HERMES_HOME` starts a `hermes gateway run --idle-exit` process for that home. The harness must stop it (`spike/capture.py` `stop_gateway`), or runs leave gateways behind.

## Changes to the design

1. **Gate in two places** (F2): `pre_tool_call` + `tool_execution` middleware share one cached decision per call.
2. **No `approve`** (F7): ask and hold → block + workspace approval request.
3. **Org lock pins both plugin lists** (F5).
4. **`ctx.dispatch_tool` is a known gap** (F6).
5. **Plan tool keys plans by `conversation_id`** (F4, F1): children inherit the parent's plan scope.
6. **Blocks always carry a message; the plugin never raises** (F3).
