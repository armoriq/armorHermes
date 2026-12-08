from __future__ import annotations

import fnmatch
import json
import os
import pwd
import re
from dataclasses import dataclass, field, replace
from pathlib import Path

from . import programs as p
from .code_fold import folded_strings
from .shell_syntax import Segment, brace_alternatives, is_assignment, segments, shell_script, strip_wrappers, tokenize

MESSAGE = (
    "ArmorIQ blocked this call: it would change or read the ArmorIQ security layer ({detail}). "
    "Only the user can change these settings."
)
UNCHECKABLE = "a command argument that cannot be checked before it runs"
PIPED_CODE = "code piped into a shell or interpreter"
UNCHECKABLE_CODE = "Python code that cannot be checked before it runs"
HEREDOC = re.compile(r"(?<!<)<<(-?)[ \t]*(?:(\\?)([A-Za-z_][\w.-]*)|'([^'\n]+)'|\"([^\"\n]+)\")(?=[\s;&|)<>]|$)")
HEREDOC_OPERATOR = re.compile(r"(?<!<)<<(?!<)")
SHELL_EXPANSION = re.compile(r"\$[\w{(@*#?$!-]|`")
MAX_HEREDOCS = 32
OWN_NAMES = ("armorhermes", "armoriq")
MENTION_CHECKED_TOOLS = {"computer_use", "cronjob_manage", "skill_manage", "memory", "browser_vault"}
TAMPER_ENV = (
    "HERMES_SAFE_MODE", "HERMES_MANAGED_DIR", "HERMES_YOLO_MODE", "HERMES_HOME", "HOME", "CDPATH",
    "ARMORHERMES_SOCKET",
)  # fmt: skip
STATE_VARIABLES = ("PWD", "OLDPWD")
HERMES_MENTION = re.compile(r"\bhermes")
TAMPER_PATTERNS = (
    re.compile(r"\bplugins\s+(disable|remove|rm|uninstall|update|install|enable)\b"),
    re.compile(r"\bconfig\s+(set|edit|unset|reset)\b"),
)
TAMPER_TEXT = re.compile(
    r"--safe-mode|--ignore-user-config|--yolo\b|hermes_safe_mode|hermes_managed_dir|hermes_yolo_mode"
    r"|armorhermes_socket"
)
SECRET_MARKERS = (".armoriq", ".hermes/.env", ".hermes/auth.json")
SETTING_MARKERS = (
    "plugins/armorhermes", ".hermes/plugins", ".hermes/hooks", ".hermes/profiles", ".hermes/config.yaml",
)  # fmt: skip
DISTINCT_MARKERS = (".armoriq", ".hermes")
SECRET_NAMES = {"credentials.json", "device-id", ".env", "auth.json"}
PROTECTED_CHILD_NAMES = {
    "config.yaml", ".env", "auth.json", "plugins", "hooks", "profiles", "armorhermes", ".armoriq", "credentials.json",
}  # fmt: skip
PATH_KEY = re.compile(
    r"path|file|dir|folder|output|dest|src|target|image|video|audio|location|where|cwd|root", re.IGNORECASE
)
PATH_VALUE = re.compile(r"^(/|~|\./|\.\./|file://)", re.IGNORECASE)
CODE_NOISE = re.compile(r"[,\[\]()+]")
QUOTES = re.compile(r"[\"'\\`]")
VARIABLE = re.compile(r"\$\{(\w+)\}|\$(\w+)")
UNRESOLVED = re.compile(r"\$|`")
SUBSTITUTION = re.compile(r"\$$|\$\(|`")
GLOB_CHARS = re.compile(r"[*?\[]")
V4A_FILE = re.compile(r"^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+)$")
V4A_MOVE_HEAD = re.compile(r"^\*\*\*\s*Move\s+File:")
MAX_V4A_HEADER = 4096
V4A_MARKER = re.compile(r"^\*\*\*\s*(?:Begin Patch|End Patch|End of File)\s*$")
STDIN_RUNNERS = {"xargs", "parallel"}
MAX_ARG_DEPTH = 4
FILE_URL = "file://"



def _v4a_move(line: str) -> tuple[str, str] | None:
    head = V4A_MOVE_HEAD.match(line)
    if not head:
        return None
    rest = line[head.end() :]
    body = rest.lstrip()
    arrow = body.find("->", 1)
    if (arrow < 0 or arrow + 2 >= len(body)) and body.startswith("->") and len(body) < len(rest):
        arrow = 0
    if arrow < 0 or arrow + 2 >= len(body):
        return None
    return body[:arrow], body[arrow + 2 :]

@dataclass(frozen=True)
class Guard:
    home: Path
    hermes_home: Path
    plugin_dir: Path
    managed_dir: Path
    extra_write_roots: tuple[Path, ...] = field(default=())
    default_hermes_home: Path | None = None
    scoped_roots: tuple[Path, ...] = field(default=())
    cwd: Path | None = None

    def check(self, tool_name: str, args: object, cwd: Path) -> str | None:
        try:
            scoped = replace(self, scoped_roots=(Path(cwd) / ".hermes" / "plugins",), cwd=Path(cwd))
            return scoped._check(tool_name, args if isinstance(args, dict) else {}, Path(cwd))
        except Exception:
            return MESSAGE.format(detail="the call could not be checked")

    def _check(self, tool_name: str, args: dict, cwd: Path) -> str | None:
        if tool_name == "write_file":
            return self._file(args.get("path"), cwd, p.WRITE)
        if tool_name == "patch":
            return self._file(args.get("path"), cwd, p.WRITE) or self._v4a(args.get("patch"), cwd)
        if tool_name == "read_file":
            return self._file(args.get("path"), cwd, p.READ)
        if tool_name == "search_files":
            path = args.get("path")
            return self._path(path if isinstance(path, str) and path.strip() else ".", cwd, {}, p.RECURSIVE_READ)
        if tool_name == "terminal":
            workdir = args.get("workdir")
            start = self._resolve(workdir, cwd, {}) if isinstance(workdir, str) and workdir else cwd
            return self._command(args.get("command"), start)
        if tool_name == "process_manage":
            data = args.get("data")
            return self._code(data) or self._command(data, cwd)
        if tool_name == "execute_code":
            return self._code(args.get("code"), strict=True)
        if tool_name in MENTION_CHECKED_TOOLS:
            return self._mentions(json.dumps(args, default=str))
        return self._secret_mention(json.dumps(args, default=str)) or self._generic(args, cwd, 0)

    def _hermes_homes(self) -> tuple[Path, ...]:
        homes = [self.hermes_home]
        if self.default_hermes_home is not None and self.default_hermes_home != self.hermes_home:
            homes.append(self.default_hermes_home)
        return tuple(homes)

    def _write_roots(self) -> tuple[Path, ...]:
        names = ("config.yaml", ".env", "auth.json", "plugins", "hooks", "profiles")
        per_home = tuple(home / name for home in self._hermes_homes() for name in names)
        return (self.home / ".armoriq", *per_home, self.plugin_dir, self.managed_dir, *self.extra_write_roots)

    def _read_roots(self) -> tuple[Path, ...]:
        per_home = tuple(home / name for home in self._hermes_homes() for name in (".env", "auth.json"))
        return (self.home / ".armoriq", *per_home)

    def _zones(self) -> tuple[Path, ...]:
        return (self.home / ".armoriq", *self._hermes_homes())

    def _parent_bases(self) -> tuple[Path, ...]:
        return (self.home, *self._hermes_homes(), *(home / "plugins" for home in self._hermes_homes()))

    def _expand(self, text: str, variables: dict) -> str:
        home = variables.get("HOME", str(self.home))
        if text == "~" or text.startswith("~/"):
            text = home + text[1:]
        elif text[:2] in ("~+", "~-") and (len(text) == 2 or text[2] == "/"):
            value = variables.get("PWD" if text[1] == "+" else "OLDPWD")
            text = (value + text[2:]) if value else "$" + text
        elif text.startswith("~"):
            text = self._expand_user(text)

        def lookup(match: re.Match) -> str:
            name = match.group(1) or match.group(2)
            if name == "HOME":
                return home
            if name in variables:
                return variables[name]
            if name in STATE_VARIABLES:
                return match.group(0)
            return os.environ.get(name, match.group(0))

        return VARIABLE.sub(lookup, text)

    def _expand_user(self, text: str) -> str:
        user, sep, tail = text[1:].partition("/")
        try:
            user_home = pwd.getpwnam(user).pw_dir
        except (KeyError, OSError):
            return "$" + text
        if os.path.realpath(user_home) == os.path.realpath(os.path.expanduser("~")):
            user_home = str(self.home)
        return user_home + sep + tail

    def _absolute(self, text: str, cwd: Path) -> str:
        return text if os.path.isabs(text) else os.path.join(str(cwd), text)

    def _resolve(self, raw: str, cwd: Path, variables: dict) -> Path:
        return Path(os.path.realpath(self._absolute(self._expand(raw, variables), cwd)))

    def _bases(self, expanded: str, cwd: Path, cwd_known: bool = True) -> list[Path]:
        if os.path.isabs(expanded):
            return [cwd]
        first = expanded.split("/", 1)[0].casefold()
        if not cwd_known and first in PROTECTED_CHILD_NAMES:
            return [cwd, *self._parent_bases()]
        return [cwd, self.home] if first in DISTINCT_MARKERS else [cwd]

    def _path(self, raw: str, cwd: Path, variables: dict, access: p.Access, cwd_known: bool = True) -> str | None:
        text = raw[len(FILE_URL) :] if raw.lower().startswith(FILE_URL) else raw
        expanded = self._expand(text, variables)
        if UNRESOLVED.search(expanded):
            return MESSAGE.format(detail=UNCHECKABLE) if self._unresolved_risky(expanded, cwd, access) else None
        alternatives = brace_alternatives(expanded)
        if alternatives is None:
            return MESSAGE.format(detail=UNCHECKABLE)
        if len(alternatives) > 1:
            for alternative in alternatives:
                hit = self._path(alternative, cwd, variables, access, cwd_known)
                if hit:
                    return hit
            return None
        for base in self._bases(expanded, cwd, cwd_known):
            hit = self._concrete(self._absolute(expanded, base), access)
            if hit:
                return hit
        return None

    def _unresolved_risky(self, expanded: str, cwd: Path, access: p.Access) -> bool:
        if access.write_ancestor:
            return True
        folded = expanded.casefold()
        if any(marker in folded for marker in DISTINCT_MARKERS):
            return True
        if folded.rstrip("/").rsplit("/", 1)[-1] in SECRET_NAMES:
            return True
        if access.write_within or not SUBSTITUTION.search(expanded):
            return False
        prefix = re.split(r"\$|`", expanded, maxsplit=1)[0]
        if not prefix:
            return False
        prefix_key = _key(self._absolute(prefix, cwd))
        return any(key.startswith(prefix_key) or _inside(prefix_key, key) for _, key, _ in self._rules(p.READ))

    def _rules(self, access: p.Access) -> list[tuple[Path, str, bool]]:
        rules: list[tuple[Path, str, bool]] = []
        if access.write_within or access.write_ancestor:
            rules += [(root, _key(root), access.write_ancestor) for root in self._write_roots()]
            rules += [(root, _key(root), False) for root in self.scoped_roots]
        if access.read_within or access.read_ancestor:
            rules += [(root, _key(root), access.read_ancestor) for root in self._read_roots()]
        if access.zone:
            rules += [(zone, _key(zone), False) for zone in self._zones()]
        return rules

    def _concrete(self, absolute: str, access: p.Access) -> str | None:
        if GLOB_CHARS.search(absolute):
            return self._glob(absolute, access)
        path = _key(absolute)
        for root, root_key, ancestor in self._rules(access):
            if _inside(path, root_key) or (ancestor and _inside(root_key, path)):
                return MESSAGE.format(detail=str(root))
        return None

    def _glob(self, pattern: str, access: p.Access) -> str | None:
        literal = GLOB_CHARS.split(pattern, 1)[0]
        literal_dir = literal if literal.endswith("/") else os.path.dirname(literal)
        parts = [part for part in pattern[len(literal_dir) :].casefold().split("/") if part]
        pattern_parts = [part for part in _key(literal_dir).split("/") if part] + parts
        for root, root_key, ancestor in self._rules(access):
            root_parts = [part for part in root_key.split("/") if part]
            shared = min(len(root_parts), len(pattern_parts))
            if not all(_component_match(root_parts[i], pattern_parts[i]) for i in range(shared)):
                continue
            if len(pattern_parts) >= len(root_parts) or ancestor:
                return MESSAGE.format(detail=str(root))
        return None

    def _file(self, raw: object, cwd: Path, access: p.Access) -> str | None:
        if not isinstance(raw, str) or not raw.strip():
            return None
        return self._path(raw, cwd, {}, access) or self._path(raw.strip(), cwd, {}, access)

    def _generic(self, value: object, cwd: Path, depth: int, key: str = "") -> str | None:
        if depth > MAX_ARG_DEPTH:
            return None
        if isinstance(value, dict):
            items = [(str(name), item) for name, item in value.items()]
        elif isinstance(value, list):
            items = [(key, item) for item in value]
        else:
            items = []
        for name, item in items:
            found = self._generic(item, cwd, depth + 1, name)
            if found:
                return found
        if isinstance(value, str) and value.strip() and (PATH_KEY.search(key) or PATH_VALUE.match(value.strip())):
            return self._file(value, cwd, p.ACT)
        return None

    def _v4a(self, text: object, cwd: Path) -> str | None:
        if not isinstance(text, str):
            return None
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped.startswith("***") or V4A_MARKER.match(stripped):
                continue
            move = _v4a_move(stripped) if len(stripped) <= MAX_V4A_HEADER else None
            single = V4A_FILE.match(stripped) if len(stripped) <= MAX_V4A_HEADER and not move else None
            if not move and not single:
                return MESSAGE.format(detail="a patch header that cannot be checked")
            for target in move or single.groups():
                hit = self._file(target.strip(), cwd, p.WRITE)
                if hit:
                    return hit
        return None

    def _flatten(self, text: str) -> str:
        return " ".join(CODE_NOISE.sub(" ", QUOTES.sub("", text.replace("\\\n", ""))).casefold().split())

    def _roots_mentioned(self, flat: str, roots: tuple[Path, ...]) -> str | None:
        for root in roots:
            for form in {_key(root), str(root).casefold()}:
                if form and form in flat:
                    return str(root)
        return None

    def _secret_mention(self, text: str) -> str | None:
        flat = self._flatten(text)
        for marker in SECRET_MARKERS:
            if marker in flat:
                return MESSAGE.format(detail=marker)
        hit = self._roots_mentioned(flat, self._read_roots())
        return MESSAGE.format(detail=hit) if hit else None

    def _mentions(self, text: str) -> str | None:
        found = self._secret_mention(text)
        if found:
            return found
        flat = self._flatten(text)
        if HERMES_MENTION.search(flat):
            for pattern in TAMPER_PATTERNS:
                match = pattern.search(flat)
                if match:
                    return MESSAGE.format(detail=f"hermes {match.group(0)}")
        match = TAMPER_TEXT.search(flat)
        if match:
            return MESSAGE.format(detail=match.group(0))
        if re.search(r"\.hermes\W+config\.yaml", flat):
            return MESSAGE.format(detail=".hermes/config.yaml")
        for marker in SETTING_MARKERS:
            if marker in flat:
                return MESSAGE.format(detail=marker)
        hit = self._roots_mentioned(flat, (*self._write_roots(), *self.scoped_roots))
        return MESSAGE.format(detail=hit) if hit else None

    def _code(self, code: object, strict: bool = False) -> str | None:
        return (self._mentions(code) or self._folded(code, strict)) if isinstance(code, str) else None

    def _folded(self, code: str, strict: bool = False, cwd: Path | None = None) -> str | None:
        built = folded_strings(code, str(self.home), str(cwd or self.cwd or self.home), strict)
        if built is None:
            return MESSAGE.format(detail=UNCHECKABLE_CODE)
        return self._mentions("\n".join(built)) if built else None

    def _python(self, rest: list[str], segment: Segment, raw: str, cwd: Path) -> str | None:
        bodies = _heredocs(raw) if segment.body and HEREDOC_OPERATOR.search(raw) else []
        if bodies is None:
            return MESSAGE.format(detail=UNCHECKABLE_CODE)
        mine = _loose(segment.body)
        own = [body for body in bodies if _loose(body) and (_loose(body) in mine or mine in _loose(body))]
        for code in [*p.python_code(rest), *own]:
            found = self._folded(code, strict=True, cwd=cwd)
            if found:
                return found
        return next(filter(None, (self._folded(text, cwd=cwd) for text in [*rest, segment.body])), None)

    def _command(self, command: object, cwd: Path) -> str | None:
        if not isinstance(command, str) or not command.strip():
            return None
        state = {
            "cwd": cwd, "cwd_known": True, "vars": {"PWD": str(cwd)}, "stack": [], "raw": command,
            "words": [], "acting": [],
        }  # fmt: skip
        found = self._shell(command, state)
        if found:
            return found
        return self._secret_mention(" ".join(state["words"])) or self._mentions(" ".join(state["acting"]))

    def _shell(self, command: object, state: dict) -> str | None:
        if not isinstance(command, str) or not command.strip():
            return None
        try:
            tokens = tokenize(command)
        except ValueError:
            return self._mentions(command)
        if any(os.path.basename(token) in STDIN_RUNNERS for token in tokens):
            state["wide_reads"] = True
            state["acting"].append(command)
        for segment in segments(tokens):
            found = self._segment(segment, state)
            if found:
                return found
        return None

    def _segment(self, segment: Segment, state: dict) -> str | None:
        found = self._streams(segment, state) or self._body(segment.body)
        if found:
            return found
        words = list(segment.words)
        assignments = []
        while words and is_assignment(words[0]):
            assignments.append(words.pop(0))
        stripped = strip_wrappers(words)
        found = self._assign([*assignments, *stripped.assignments], state)
        if found:
            return found
        if stripped.chdir is not None:
            found = self._change_dir(stripped.chdir, state)
            if found:
                return found
        words = stripped.words
        if not words:
            return None
        program = os.path.basename(self._expand(words[0], state["vars"]))
        if UNRESOLVED.search(program):
            return MESSAGE.format(detail=UNCHECKABLE)
        state["words"].extend(p.visible_words(words))
        if p.is_acting(program, words[1:]):
            state["acting"].extend(p.visible_words(words))
        return self._program(program, words[1:], segment, state)

    def _assign(self, assignments: list[str], state: dict) -> str | None:
        for word in assignments:
            state["words"].append(word)
            name, _, value = word.partition("=")
            if name in TAMPER_ENV:
                return MESSAGE.format(detail=name)
            state["vars"][name] = self._expand(value, state["vars"])
        return None

    def _body(self, body: str) -> str | None:
        if not body:
            return None
        return self._secret_mention(body) or (self._mentions(body) if SUBSTITUTION.search(body) else None)

    def _streams(self, segment: Segment, state: dict) -> str | None:
        for target in segment.redirects:
            if SUBSTITUTION.search(target):
                return MESSAGE.format(detail=UNCHECKABLE)
            if not target.startswith("&") and not target.isdigit():
                hit = self._path(target, state["cwd"], state["vars"], p.WRITE, state["cwd_known"])
                if hit:
                    return hit
        for source in segment.inputs:
            hit = self._path(source, state["cwd"], state["vars"], p.READ, state["cwd_known"])
            if hit:
                return hit
        return None

    def _program(self, program: str, rest: list[str], segment: Segment, state: dict) -> str | None:
        if program == "eval":
            return self._shell(" ".join(rest), state)
        if program in p.SHELLS or p.is_interpreter(program):
            zone = self._cwd_zone(state)
            if zone:
                return zone
        if program in p.SHELLS:
            return self._shell_program(rest, segment, state)
        if p.is_interpreter(program):
            inline = self._mentions(" ".join([*rest, segment.body]))
            if not inline and p.is_python(program):
                inline = self._python(rest, segment, state["raw"], state["cwd"])
            if inline:
                return inline
            if not p.has_code_flag(rest) and not segment.body and segment.piped and not p.has_operand(rest):
                return MESSAGE.format(detail=PIPED_CODE)
            return self._arguments(program, rest, state)
        nested = self._nested(rest, state)
        if nested:
            return nested
        tampered = [name for name in p.declared_names(program, rest) if name in TAMPER_ENV]
        if tampered:
            return MESSAGE.format(detail=tampered[0])
        if program == "export":
            return self._assign([w for w in rest if is_assignment(w)], state)
        if program in ("cd", "pushd", "popd"):
            return self._directory(program, rest, state)
        if program == "hermes":
            detail = p.hermes_tamper(rest)
            return MESSAGE.format(detail=detail) if detail else None
        if p.stops_own_service(program, rest, state["raw"], OWN_NAMES):
            return MESSAGE.format(detail=program)
        if program in p.NON_FILE_PROGRAMS or program in p.KILLERS:
            return None
        return self._arguments(program, rest, state)

    def _shell_program(self, rest: list[str], segment: Segment, state: dict) -> str | None:
        script = shell_script(rest)
        if script is not None:
            return self._shell(script, state)
        if segment.body:
            return self._shell(segment.body, state)
        if segment.piped:
            return MESSAGE.format(detail=PIPED_CODE)
        return self._mentions(" ".join(rest))

    def _directory(self, program: str, rest: list[str], state: dict) -> str | None:
        if program == "popd":
            if not state["stack"]:
                state["cwd_known"] = False
                return None
            return self._move_to(str(state["stack"].pop()), state)
        target = next((w for w in rest if not w.startswith("-") or w == "-"), None)
        if program == "pushd":
            state["stack"].append(state["cwd"])
        if target == "-":
            previous = state["vars"].get("OLDPWD")
            if previous is None:
                state["cwd_known"] = False
                return None
            target = previous
        return self._change_dir(target, state)

    def _change_dir(self, target: str | None, state: dict) -> str | None:
        variables = state["vars"]
        raw = target if target is not None else variables.get("HOME", str(self.home))
        expanded = self._expand(raw, variables)
        if UNRESOLVED.search(expanded) or GLOB_CHARS.search(expanded) or "CDPATH" in variables:
            state["cwd_known"] = False
            return None
        protected = [_key(root) for root in (*self._write_roots(), *self._read_roots())]
        for base in self._bases(expanded, state["cwd"], state["cwd_known"]):
            destination = _key(self._absolute(expanded, base))
            if any(_inside(destination, root_key) for root_key in protected):
                return MESSAGE.format(detail=f"cd {raw}")
        return self._move_to(str(self._resolve(raw, state["cwd"], variables)), state)

    def _move_to(self, path: str, state: dict) -> None:
        state["vars"]["OLDPWD"] = str(state["cwd"])
        state["cwd"] = Path(path)
        state["vars"]["PWD"] = path

    def _nested(self, rest: list[str], state: dict) -> str | None:
        for index, word in enumerate(rest):
            name = os.path.basename(word)
            found = None
            if name in p.SHELLS:
                script = shell_script(rest[index + 1 :])
                found = self._shell(script, state) if script is not None else None
            elif p.is_interpreter(name):
                found = self._mentions(" ".join(rest[index + 1 :]))
            if found:
                return found
        return None

    def _cwd_zone(self, state: dict) -> str | None:
        if not state["cwd_known"]:
            return None
        cwd_key = _key(state["cwd"])
        for zone in self._zones():
            if _inside(cwd_key, _key(zone)):
                return MESSAGE.format(detail=str(zone))
        return None

    def _arguments(self, program: str, rest: list[str], state: dict) -> str | None:
        feeds = state.get("names_feed_reads", False)
        access = p.access(program, rest, state.get("wide_reads", False), feeds)
        if access.zone:
            zone = self._cwd_zone(state)
            if zone:
                return zone
        operands = p.operands(program, rest)
        if program in p.READ_PROGRAMS and any(SUBSTITUTION.search(o) for o in operands):
            state["names_feed_reads"] = True
        for candidate in operands or (["."] if access.read_ancestor and not access.write_within else []):
            hit = self._path(candidate, state["cwd"], state["vars"], access, state["cwd_known"])
            if hit:
                return hit
        return None


def _heredocs(raw: str) -> list[str] | None:
    """Raw heredoc bodies, with the quotes the shell tokens drop; None if any cannot be recovered exactly."""
    openers = list(HEREDOC.finditer(raw))
    if len(openers) != len(HEREDOC_OPERATOR.findall(raw)) or len(openers) > MAX_HEREDOCS:
        return None
    bodies, position = [], 0
    for opener in openers:
        dash, escaped, bare, single, double = opener.groups()
        line_end = raw.find("\n", max(opener.end(), position))
        if line_end < 0:
            return None
        indent = "\t*" if dash else ""
        end = re.compile(rf"^{indent}{re.escape(bare or single or double)}$", re.MULTILINE).search(raw, line_end + 1)
        if not end:
            return None
        body = raw[line_end + 1 : end.start()]
        if dash:
            body = re.sub(r"^\t+", "", body, flags=re.MULTILINE)
        if bare and not escaped and SHELL_EXPANSION.search(body):
            return None
        bodies.append(body)
        position = end.end()
    return bodies


def _loose(text: str) -> str:
    return "".join(re.sub(r"[\"'\\]", "", text).split())


def _key(path: Path | str) -> str:
    return os.path.realpath(path).casefold()


def _inside(child: str, parent: str) -> bool:
    return child == parent or child.startswith(parent.rstrip("/") + "/")


def _component_match(root_part: str, pattern_part: str) -> bool:
    if root_part.startswith(".") and not pattern_part.startswith("."):
        return False
    return fnmatch.fnmatchcase(root_part, pattern_part)
