# Plugin ↔ daemon protocol (v1)

The Hermes plugin talks to the local ArmorIQ daemon over a unix socket. One request per connection: the plugin writes one JSON object and a newline, the daemon answers with one JSON object and a newline.

Socket: `~/.armoriq/armorhermes/daemon.sock` (override with `ARMORHERMES_SOCKET`).

## Transport rules (enforced by the plugin)

- The socket must be a socket owned by the current user, in a directory owned by the current user that no other user can write. Otherwise the plugin treats the daemon as unavailable.
- Where the OS supports it (`SO_PEERCRED` on Linux, `LOCAL_PEERCRED` on macOS), the peer must run as the current user.
- Connect timeout 1.5 s. The whole reply must arrive within 10 s (a total deadline, not per read). Replies over 1 MiB are refused.
- Reply MAC: the service keeps a 32-byte key, hex-encoded, in `~/.armoriq/armorhermes/daemon.key` (a regular file owned by the user, mode 0600, never a symlink). The service creates the key before it listens and signs every reply. The plugin refuses any reply that is unsigned or wrongly signed, and treats a missing key as "daemon unavailable", so deleting the key cannot turn the check off. A key that other users can read makes the service unavailable to the plugin; the service replaces it at its next start.

## Envelope

Every request has `v` (always `1`), `id` (random hex, at most 64 characters) and `kind`. The plugin sets these three last, so a body field cannot replace them. The service answers a request it cannot parse by closing the connection.

A reply is `{"v": 1, "id": <request id>, "body": <reply object as a JSON string>, "mac": <hex>}`, where `mac` is HMAC-SHA256 with the key over the UTF-8 bytes of `id + "\n" + body`. Signing the exact `body` text means neither side re-serializes JSON, and including `id` ties a reply to its request. A reply with another `v` or `id`, no `body`, a `body` that is not a JSON object, or a bad `mac` counts as "daemon unavailable". The reply fields in the tables below are the fields of `body`. A request of an unknown kind, or one the service fails to answer, gets `{"error": "..."}`.

A `command` request changes policy, so it must also carry `auth`: HMAC-SHA256 with the same key over the UTF-8 bytes of the compact JSON array `["request", id, kind, text, ids.session_id, ids.conversation_id]` (no spaces, non-ASCII not escaped; an absent or non-string field is `""`). The plugin adds it; a body cannot supply its own. The service answers a `command` request with no `auth`, or a wrong one, with `{"error": "the command request is not signed by the plugin"}` and runs nothing. A tool the model starts can reach the socket, but not the key, which the self-protection guard keeps unreadable.

## Requests

| `kind` | Sent when | Body | Reply |
|---|---|---|---|
| `decide` | Every tool call that is not exempt (see below) | `tool`, `toolset`, `capability`, `args`, `ids`, `cwd` (live working directory), session context (`surface`, `in_child`, `fork_origin`, `workspace`, `hermes_home`, `process_cwd`); `combined_input` for `process_manage` input | `verdict` (`allow`/`deny`), `message` (deny), `notice` (allow, optional) |
| `register_plan` | Model calls `armoriq_register_intent_plan` | `args` (`goal`, `steps` or `plan`; each step has `action` and `arguments`), `ids` (`task_id`, `session_id`, `conversation_id`) | `ok`, `text` |
| `policy_read` | Model calls `armoriq_policy_read` | `args` (`id` optional), `ids` | `ok`, `text` |
| `trust_reanchor` | Model calls `armoriq_trust_reanchor` (also gated by `decide` first) | `args` (`updatedPlan`, `reason`), `ids` | `ok`, `text` |
| `trust_revoke` | Model calls `armoriq_trust_revoke` (also gated by `decide` first) | `args` (`reason`, `cascade`), `ids` | `ok`, `text` |
| `trust_delegate` | Model calls `armoriq_trust_delegate` (also gated by `decide` first) | `args` (`subtreePath`, `validitySeconds`, `delegateAgentId`, `delegateApiKeyId`), `ids` | `ok`, `text` |
| `command` | The user runs `/armor <text>` (not `help`), or picks a template in the first-run picker (`template <name>`) | `text` (as typed, spacing kept), `ids` (`session_id`), `auth` | `text` (shown to the user only; empty is allowed and shown as "done") |
| `banner` | First `on_session_open` / `on_session_start` of a session | `ids` (`session_id`), `platform`, `org` (optional: `locked`, `telemetry`, read from the root-owned managed config) | `text` (shown to the user only; empty means no banner), `backfill` (optional `true`), `backfillToken` (required with `backfill`) |
| `backfill` | The plugin answers a banner that carried `backfill: true` | `sessions` (at most 500 rows: `id`, `started_at` and `last_active` in epoch seconds, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `cost_usd`), `ids` (sent empty), `token` (the `backfillToken` from the banner), `final` (`false` on every batch but the last; missing counts as `true`) | `accepted` (number of valid rows taken) |
| `event` | Observed hooks, sent in the background | `event` (hook name), `data` (allow-listed fields, secrets redacted; `pre_llm_call` adds `request_sha256`, the hash of the user message), `at` (epoch seconds when the hook fired) | ignored |

`ok: false` makes the tool return `{"error": text}` to the model. A reply with no `text` counts as the daemon being unavailable for tools.

## History backfill

The service answers a `banner` with `backfill: true` and a `backfillToken` only when telemetry is on for the current login, that login matches the consent binding, and `~/.armoriq/armorhermes/backfill.json` has no entry for it. The token belongs to that login; a login switch makes it invalid, and it expires after 10 minutes. The plugin reads up to 5,000 session totals, child sessions included, through Hermes' read-only reader for the profile that asked (`get_hermes_home()`, not the default profile). It sends them newest first in batches of 500 with the same token; the last batch has `final: true`. A session active since consent (`last_active` at or after the consent time) is skipped, because live usage sync already counts it. The service writes the marker only after the usage pump has saved the final batch, and answers `accepted: 0` for a missing or wrong token, a login that already has a marker, more than 500 rows, no usable rows, a save that failed, or when telemetry is off. An empty history sends one batch with `sessions: []` and `final: true`, which writes the marker. A failed read sends nothing, so the next session start tries again. The plugin stops at the first refused batch; the next banner offers the token again, and rows sent twice count once (they keep the same key). The reader is Hermes' `hermes_state`, which Hermes 0.27 removes; there the backfill is skipped with one warning.

`backfill` is not signed (`command` must be; `banner` and `event` are when the key is readable). The socket is owner-only, so only a process of the same user can send them, and that process can already read `daemon.key`. The token stops a replay from another banner, not a local process; ids and models are capped (ids over 200 characters are hashed, models cut at 128).

## Organisation lock and telemetry

On the first banner of a session the plugin reads `config.yaml` from `HERMES_MANAGED_DIR` (or `/etc/hermes`) and sends `org: {locked, telemetry}`. The file must be a regular file, not a symlink, owned by root, and not writable by group or others; a missing, unreadable or malformed file, or a file that does not meet those conditions, reads as `{locked: false, telemetry: false}`. The read happens on the banner, never in `register()`.

The plugin signs the banner with `daemon.key`: the MAC message is the command one with two more fields, `"locked"` or `""` and `"telemetry"` or `""`. The service takes the `org` claim only from a signed banner, because any process of the user can reach the socket; an unsigned banner (an older plugin, or no readable key) still gets its text, and the org state stays as it was. The service keeps the last signed value in `~/.armoriq/armorhermes/org.json`, so a restart keeps it. An `event` is signed the same way, with four fields after the common ones: `event`, then `data.session_id`, `data.turn_id` and `data.request_sha256` (`""` when absent). The service takes the turn a plan is signed with only from a signed event. `telemetry: true` counts as consent for any signed-in login (the status shows `Telemetry: on (org)`); signed out it stays off. `/armor settings telemetry off` is refused while org telemetry is on, because the organisation's opt-in is not the user's to withdraw. A later banner with `telemetry: false` runs the same withdrawal as the user turning it off: queued traces and usage are deleted and nothing captured before the change is sent. `locked` drives the `Org lock:` status line; enforcement itself is Hermes' managed scope, not the service.

## Self-update

Every six hours the service (not the plugin) asks `https://api.github.com/repos/armoriq/armorHermes/releases` for the channel's release: `latest` on stable, `dev-latest` on dev. It reads the archive and `SHA256SUMS` assets, verifies the SHA-256, unpacks `release.json`, and for dev compares the build against `~/.armoriq/armorhermes/bin/release.json` (the version alone does not change between dev pushes). Only `https` URLs on GitHub hosts are fetched (unless `ARMORHERMES_UPDATE_API_URL` is set), the archive is capped at 64 MB, and a stable release must name its archive `armorhermes-<tag version>.tar.gz`. The staged `release.json` must carry the tagged version and be newer than the running one (stable), or be no older than the installed build (dev), and `node <staged bundle> version` must print that version. A build the wrapper rolled back before is skipped. The running build is copied to `bin.prev/`, the new one into `bin/` (bundle and metadata first, wrapper last) and marked on trial in `bin/.trial`. The service then exits `75`; launchd (`KeepAlive`) and systemd (`Restart=on-failure`) start the new bundle. A service that stays up for one minute clears the trial; if the wrapper starts a build on trial more than three times, it restores `bin.prev/` and records the build in `bin/.rejected`. `hermes plugins install` runs asynchronously with a two-minute limit, and a stop during a check aborts it before anything is swapped.

Each release signs `SHA256SUMS` with Ed25519 (`SHA256SUMS.sig`); the file starts with `# armorhermes release`, `# channel: <stable|dev>` and `# tag: <tag>`, and the service refuses a release whose signature, channel or tag does not match. `ARMORHERMES_NO_AUTO_UPDATE=1` stops every check. `~/.hermes/plugins/.install-metadata.json` decides the plugin half: a record with `source: https://github.com/armoriq/armorHermes#armorhermes` and no `catalog` block is an installer install, so the service runs `hermes plugins install armoriq/armorHermes/armorhermes --enable --force --ref <pluginSha>`; if that fails it keeps the new service and retries on the next check. A `catalog` block (or legacy `catalog_name`) is left alone, and any other or missing record is treated the same way. The next banner carries one extra line, once: `ArmorHermes updated to X; it applies from this session.` for an installer install, or `ArmorHermes service updated to X. The plugin updates with the catalog.` for a catalog install, or `ArmorHermes service updated to X.` when the record is neither.

An update never changes the protocol: the service still answers v1 and every request kind above, so a plugin loaded in a running session keeps working until the next session. A call made while the service is between processes fails closed, as it does today.

## `decide`

`capability` is one of `shell`, `write`, `read`, `web`, `mcp`, `other`.

`cwd` is absolute: the terminal's live per-task directory (moved by `cd`), or the session workspace when there is none. The service resolves relative paths in `args` against it, so folder rules and the `~/.armoriq` protection see the real target. `workspace` is the session's declared workspace (`ctx.session_cwd()`, or the Hermes process directory when the session has none, as Hermes' own file tools fall back); folder rules (`withinWorkspace`) are checked against it, never against `cwd`, so a `cd` cannot move the boundary. The live `cwd` is used only when it is an absolute directory on this host (a container path is ignored); it is read under the same key Hermes' terminal uses (the gateway session key, or the task id for a delegated child). `hermes_home` is Hermes' own `get_hermes_home()` (profile-aware), so the service judges cron scripts where Hermes runs them (`HERMES_HOME/scripts`). `process_cwd` is the Hermes process directory, which Hermes uses for relative media paths; the service judges a relative media path against `cwd`, `workspace` and `process_cwd`. `combined_input` is the text a `process_manage` `write` or `submit` would complete on the process's stdin: earlier unfinished input plus `args.data` (stringified as Hermes does: a missing `data` is empty, `null` becomes `None`; `submit` adds the Enter Hermes sends). Process ids are matched like Hermes (`proc_` prefix, unique prefixes of at least 4 characters). The service judges it as a shell command. Process input with no `tool_call_id` is blocked by the plugin, since it cannot be tracked between the two hooks.

Exempt (decided by the plugin, never sent): `armoriq_register_intent_plan` and `armoriq_policy_read` in toolset `armoriq`, and coordination tools (`todo_list`, `clarify`, `tool_search`, `tool_describe`). Every other tool, including other `armoriq_*` tools, is sent.

Reply:

| Field | Meaning |
|---|---|
| `verdict` | `allow` or `deny`. Anything else counts as "daemon unavailable" |
| `message` | For `deny`: the text the model sees. Must be non-empty; the plugin substitutes a default if it is not |
| `notice` | For `allow`: optional text shown to the user only (Show-in-chat mode) |

Holds and `require_approval` rules are a `deny` whose message tells the model the call is waiting for approval. The plugin never uses the Hermes native approval prompt.

How the service decides, in order:

1. A malformed request (no tool, arguments not an object, no absolute `cwd` or `workspace`, `ids` not an object) is denied in every mode. A missing `session_id` falls back to `conversation_id`, then `task_id`; a request with none of them gets its own one-off session.
2. While the backend forces fail-closed (401, 402, unreachable backend, unknown workspace mode, unloadable bundle), every call that is not a read is denied; reads go on.
3. A call whose paths cannot be resolved the way Hermes resolves them (`~user`, a symlink loop) is denied in every mode.
4. Each mapped call (one per `web_extract` URL) is judged by the decision core (`~/.armoriq` protection, v1 policy with every shell segment judged, plan and token), then the MCP server gate, then the v2 workspace bundle; the strictest result wins.
5. Workspace Monitor (Quiet, Show in chat) answers `allow` and records what Enforce would do; Show in chat adds `notice`. The `~/.armoriq` protection, uncheckable calls and malformed requests stay denied under Monitor.

Deny messages start with `ArmorIQ blocked this call [<code>]: `; holds, `require_approval` rules and unapproved MCP servers start with `ArmorIQ blocked this call until it is approved [approval_required]: `.

The plugin caches one decision per `(session_id, tool_call_id, tool, args, cwd)` for 10 s so `pre_tool_call` and the `tool_execution` middleware share it. Calls with no `tool_call_id` (calls inside `execute_code`) are never cached, and decisions made while the daemon is unavailable are never cached.

## Events

`data` keeps only these fields (plus `session_id`, `conversation_id`, `task_id`, `turn_id`, `tool_call_id`, `api_request_id`, `platform`):

| Event | Fields |
|---|---|
| `post_tool_call` | `tool_name`, `args`, `result`, `status`, `error_type`, `error_message`, `duration_ms` |
| `post_api_request` | `model`, `provider`, `usage`, `api_duration`, `finish_reason`, `started_at`, `ended_at`, `response_model`, `api_call_count` |
| `api_request_error` | `model`, `provider`, `api_duration`, `started_at`, `ended_at`, `status_code`, `retryable`, `reason` |
| `post_auxiliary_call` | `aux_task`, `model`, `provider`, `usage`, `api_duration`, `api_call_count`, `ended_at` |
| `pre_llm_call` | `model`, `is_first_turn`, `parent_session_id` |
| `post_llm_call` | `model` |
| `subagent_start` | `parent_session_id`, `child_session_id`, `child_subagent_id`, `parent_turn_id`, `child_role` |
| `subagent_stop` | `parent_session_id`, `child_session_id`, `child_subagent_id`, `parent_turn_id`, `child_role`, `child_status`, `duration_ms` |
| `on_session_*` | `model`, `reason`, `completed`, `failed`, `interrupted`, `turn_exit_reason` |

The subagent goal and summary are prompt and reply text, so they are not observed.

`pre_api_request` is not observed: its payload can hold the whole request. A generation span is built from `post_api_request` or `api_request_error`, which carry `started_at` and `ended_at`. Prompt and reply text (`user_message`, `assistant_response`, `conversation_history`) is never on the list.

Strings are capped at 8000 characters and common secret shapes (`sk-…`, `ak_live_…`, GitHub and Slack tokens, AWS keys, bearer tokens) are replaced with `[redacted]`. Events the daemon does not accept are appended to `~/.armoriq/armorhermes/spool/events.jsonl` (owner-only, no symlinks, 5 MiB cap); the daemon drains it. A spooled line keeps the `at` of the event. Telemetry never exports a spooled line from before the consent time; audit still reads it. At process exit, queued events go to the spool.

## When the daemon does not answer

The plugin reads `~/.armoriq/armorhermes/posture.json`, which the daemon writes: `{"mode": "monitor" | "enforce", "signed_in": true | false}`. The file must be a regular file owned by the current user (no symlinks).

| Posture file | Non-read call | Read call |
|---|---|---|
| missing, and no `install.json` beside it (never set up) | allow | allow |
| missing, but `install.json` exists | **block** | allow |
| `signed_in: false` | allow | allow |
| `mode: monitor` | allow | allow |
| `mode: enforce`, unknown mode, unreadable, corrupt, symlink or wrong owner | **block** | allow |

"Read call" above means the service is not running (no socket, or connection refused). When a socket answers but its reply is refused (wrong or missing MAC, missing or shared key, a timeout, a reply over 1 MiB, a request over 1 MiB), the service is there but cannot be trusted, so in every row that blocks non-read calls the plugin blocks reads too; in monitor rows everything still runs.

The service writes `posture.json` at start and whenever sign-in or the workspace mode changes: `signed_in` is false only when no ArmorHermes login exists; `mode` is `monitor` when signed out, when the workspace is in Quiet or Show in chat, or when the service config forces monitor, and `enforce` otherwise (including after a 401, so a rejected key keeps blocking changes while the service is down).

`install.json` is written by the service on its first start. The self-protection guard runs before the daemon is asked and blocks in every mode.
