# Self-protection guard

The guard (`armorhermes/guard.py`, with `programs.py` and `shell_syntax.py`) runs before the ArmorIQ daemon is asked, in every mode, Monitor included. It stops the agent from reading ArmorIQ or Hermes secrets and from changing the settings that keep ArmorIQ in control. Policy decisions about everything else belong to the daemon.

It is defence in depth. For an organisation the strongest lock is the root-owned managed config (`/etc/hermes/config.yaml` pinning `plugins.enabled` and a `plugins.disabled` list without armorhermes), plus OS file permissions; it does not stop `--safe-mode`, `hermes plugins remove` or deleting the plugin folder.

## What it protects

| Kind | Paths |
|---|---|
| Secrets (no reads, no writes) | `~/.armoriq/**`, `<hermes home>/.env`, `<hermes home>/auth.json` |
| Settings (no writes) | `<hermes home>/config.yaml`, `plugins/`, `hooks/`, `profiles/`; the ArmorHermes plugin directory; the managed config directory (`HERMES_MANAGED_DIR` and `/etc/hermes`); the Hermes install root; the Python prefix Hermes runs in; `<project>/.hermes/plugins` |
| Hermes home zone | No command that changes files may target, or run from inside, `~/.armoriq` or any Hermes home (the active profile home and the default `~/.hermes`) |

Every Hermes home counts: in profile mode both the profile home and the default home are protected. Paths match case-insensitively, after `~`, `~user`, `$HOME`, `$PWD`, `$OLDPWD`, `~+`, `~-`, symlinks, `..` and `file://` are resolved.

## How shell commands are checked

1. The command is tokenized like bash: quotes, line continuations, operators with or without spaces, heredocs and here-strings.
2. Each simple command is checked after wrappers (`sudo`, `env`, `nohup`, `xargs`, `timeout`, `builtin`, ...) are removed. `env -C` / `sudo -D` change the working directory, `env -S` is split and checked.
3. Assignments, `export`, `declare`, `typeset`, `printf -v` and `read` that target `HOME`, `CDPATH`, `HERMES_HOME`, `HERMES_SAFE_MODE`, `HERMES_MANAGED_DIR`, `HERMES_YOLO_MODE` or `ARMORHERMES_SOCKET` are blocked.
4. `cd`, `pushd`, `popd` and `cd -` are tracked. After `cd $(...)` or `cd <glob>` the directory is unknown; relative paths whose first part is a protected name (`.env`, `config.yaml`, `plugins`, ...) are then checked against every Hermes home.
5. Each program gets an access type:

| Program kind | Checks |
|---|---|
| Name-only (`ls`, `stat`, `du`, `tree`, `find`, `fd`, ...) | none, unless their output feeds a reader (`cat $(ls ...)`, `xargs`) |
| Readers (`cat`, `head`, `grep`, `jq`, ...) | operand inside a secret |
| Recursive readers (`grep -r`, `rg`, `ag`, `ack`, `diff -r`, `fd -x`) | operand inside, or a parent of, a secret |
| Everything else | operand inside a protected path, or a parent of a secret; Hermes home zone; working directory inside the zone |
| Destructive (`rm`, `mv`, `chmod`, `rsync`, `tar`, `find -delete`, ...) | also operand that is a parent of any protected path (`rm -rf ~`) |
| Shells and interpreters | inline code (`-c`, `-e`, heredoc, here-string) checked as text, and Python code also for paths it builds from constants; piped code (`... \| sh`) blocked; arguments checked like everything else; blocked when run from inside the zone |

6. Mention rule: any command that names `.armoriq`, `.hermes/.env` or `.hermes/auth.json` is blocked. A command that changes things and names a Hermes settings path (`.hermes/plugins`, `.hermes/config.yaml`, ...) or a Hermes tamper command (`hermes plugins disable`, `hermes config set`, `--yolo`, `--safe-mode`) is blocked. Commit messages (`-m`, `-am`, `--message`) and heredoc bodies written to files are not counted.
7. Arguments that cannot be resolved (`$VAR` with no known value, `$(...)`) are blocked for destructive programs and for any operand that names a protected place or secret file; a substitution that starts inside a protected path is blocked for readers.

## Intended blocks that can look like false positives

- `curl ... | bash` and any code piped into a shell or interpreter.
- Any command naming `.armoriq`, `.hermes/.env` or `.hermes/auth.json`, including `grep -rn ".armoriq" src`.
- Changing files inside a Hermes home from the terminal (`cp skill ~/.hermes/skills/`, `rm -rf ~/.hermes/cache`, running tools from `~/.hermes/hermes-agent`). Use Hermes' own tools (`skill_manage`) for skills.
- Commands run from the home directory that touch `.` as a whole (`git add .` in `~`, `cp a ..` when `..` is `~`).
- `HOME=... cmd`.

## Known limits

- Code is checked as text. Python code (`execute_code`, `python -c`, a heredoc fed to `python`) is also parsed without running it, and every string it holds or builds from constants is checked too: escapes, adjacent literals and bytes; `+`, `*`, `%` and f-strings; `chr()`, indexes and slices such as `[::-1]`, `str.join`, `str.format` and common `str` methods; tuple unpacking and `:=`; `os.path.join`, `pathlib` paths, and `Path.home()`, `expanduser('~')` and `HOME` from the environment. It reads the code once, top to bottom, with one value per name, so a value that depends on a branch or a loop is not followed. Strings built at run time in other ways (base64, loops, input, your own functions, other languages) pass the guard; the daemon policy decides on shell and code capability. Every folded value is computed exactly as Python would: paths are normalized as `pathlib` does, and a relative path made absolute (`abspath`, `resolve()`) is joined to the working directory the call runs in (symlinks are not followed). String literals are checked whole. A built string longer than 64 KB is kept as its first and last 32 KB, and the 32 KB on each side of every join is checked; joining, repeating, reversing and reading its ends is followed, and any other operation that would fold one, or that would build one another way, is blocked. Python code that cannot be checked is blocked: `execute_code`, `python -c` code or a heredoc fed to `python` that does not parse, a source encoding other than UTF-8, a heredoc whose body cannot be recovered exactly (an unusual delimiter, or `$` and backtick expansion in an unquoted one), more than 32 heredocs in one command, code nested too deeply, or a string operation that would build more than 4 MB.
- Scripts run from files (`bash script.sh`, `python3 tool.py`) are not read.
- Unresolved variables in plain reads (`cat $FILE`) pass when nothing names a protected place; exporting a protected path is blocked instead.
- Tools another plugin runs with `ctx.dispatch_tool` skip all hooks (Hermes limit).
- Another plugin's `pre_tool_call` `modify` can change arguments after ArmorIQ decided (Hermes limit).
- Hermes is started by the user. `--safe-mode`, `hermes plugins remove armorhermes`, deleting `~/.hermes/plugins/armorhermes`, `--ignore-user-config` and a `HERMES_MANAGED_DIR` that points elsewhere all turn ArmorHermes off, and the org lock stops none of them: it pins only the plugin lists (so `hermes plugins disable` and `config set` cannot unload it), approvals and the runtime.
