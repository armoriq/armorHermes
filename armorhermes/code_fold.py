from __future__ import annotations

import ast
import posixpath
import re
import warnings
from pathlib import PurePosixPath
from string import Formatter
from typing import Self

CLIP = 1 << 15
MAX_WORK = 1 << 22
MIN_BUDGET = 1 << 20
PATH_TYPES = {"Path", "PurePath", "PosixPath", "PurePosixPath"}
PATH_MODULES = {"os.path", "posixpath", "path"}
SAME_VALUE = {"as_posix", "__str__", "__fspath__"}
ABSOLUTE = {"abspath", "resolve", "absolute"}
CODECS = {"decode", "encode"}
STR_METHODS = {
    "replace", "lower", "upper", "casefold", "strip", "lstrip", "rstrip", "removeprefix", "removesuffix",
    "split", "rsplit",
}  # fmt: skip
FOLDED_CALLS = {"chr", "reversed", "str", "join", "joinpath", "expanduser", "normpath", "format", *PATH_TYPES,
                *SAME_VALUE, *ABSOLUTE, *CODECS, *STR_METHODS}  # fmt: skip
PERCENT_PLAIN = re.compile(r"%(?![sdir%])")
CODING = re.compile(r"^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)")
LINE_BREAK = re.compile(r"\r\n|\r|\n")
UTF8 = {"utf-8", "utf8", "utf_8", "utf-8-sig"}
ENVIRON = {"os.environ", "environ"}
Value = str | int | list | slice


class _Uncheckable(Exception):
    pass


class _Clipped(str):
    """A long string known only by its first and last characters; the middle is unknown and never empty."""

    head: str
    tail: str

    def __new__(cls, head: str, tail: str) -> Self:
        clipped = super().__new__(cls, head + "\0" + tail)
        clipped.head, clipped.tail = head, tail
        return clipped


def folded_strings(code: str, home: str, cwd: str, strict: bool = False) -> list[str] | None:
    """Strings the code holds or builds from constants, computed exactly. None if it cannot be checked; when the
    text may not be Python at all (strict False), [] if it does not parse."""
    for line in LINE_BREAK.split(code, maxsplit=2)[:2]:
        coding = CODING.match(line)
        if coding and coding.group(1).lower() not in UTF8:
            return None
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            tree = ast.parse(code)
        except (SyntaxError, ValueError):
            return None if strict else []
        except (RecursionError, MemoryError):
            return None
    folder = _Folder(home, cwd, max(MIN_BUDGET, 4 * len(code)))
    try:
        folder.run(tree)
    except (_Uncheckable, RecursionError, MemoryError):
        return None
    return list(folder.found)


def _dotted(node: ast.expr) -> str:
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
        return ".".join(reversed(parts))
    return ""


def _clip(value: Value | None) -> Value | None:
    if isinstance(value, str) and not isinstance(value, _Clipped) and len(value) > 2 * CLIP + 1:
        return _Clipped(value[:CLIP], value[-CLIP:])
    return value


def _has_clipped(*values: Value | None) -> bool:
    return any(
        isinstance(value, _Clipped) or (isinstance(value, list) and any(isinstance(i, _Clipped) for i in value))
        for value in values
    )


def _prefix(parts: list[str]) -> str:
    """The first CLIP characters known exactly, up to the first clipped part's head."""
    known = ""
    for part in parts:
        known += part.head if isinstance(part, _Clipped) else part
        if isinstance(part, _Clipped) or len(known) >= CLIP:
            break
    return known[:CLIP]


def _suffix(parts: list[str]) -> str:
    """The last CLIP characters known exactly, back to the last clipped part's tail."""
    known = ""
    for part in reversed(parts):
        known = (part.tail if isinstance(part, _Clipped) else part) + known
        if isinstance(part, _Clipped) or len(known) >= CLIP:
            break
    return known[-CLIP:]


def _joins(node: ast.AST) -> bool:
    """Nodes whose long results come from joins and repeats, which check every join themselves."""
    if isinstance(node, ast.BinOp):
        return isinstance(node.op, (ast.Add, ast.Mult))
    if isinstance(node, ast.Call):
        return isinstance(node.func, ast.Attribute) and node.func.attr == "join" and _dotted(node.func.value) == ""
    return isinstance(node, (ast.JoinedStr, ast.Name, ast.NamedExpr, ast.Subscript))


def _clipped_index(text: _Clipped, index: int | slice) -> Value:
    """Read a clipped string only where its known start and end make the answer exact."""
    head, tail = text.head, text.tail
    if isinstance(index, int):
        if 0 <= index < len(head):
            return head[index]
        if -len(tail) <= index < 0:
            return tail[index]
        raise _Uncheckable
    if index.step not in (None, 1):
        raise _Uncheckable
    lower, upper = index.start, index.stop
    from_head = lower is None or 0 <= lower <= len(head)
    to_tail = upper is None or -len(tail) <= upper < 0
    if upper is not None and 0 <= upper <= len(head) and (lower is None or lower >= 0):
        return head[index]
    if lower is not None and -len(tail) <= lower < 0 and (upper is None or -len(tail) <= upper < 0):
        return tail[index]
    if from_head and to_tail:
        return _Clipped(head[lower or 0 :], tail[:upper])
    raise _Uncheckable


# ponytail: one pass in source order with one value per name; values that depend on a
# branch or loop are not followed. Widen to per-name value sets if bypasses show up.
class _Folder:
    def __init__(self, home: str, cwd: str, budget: int) -> None:
        self.home = home
        self.cwd = cwd
        self.budget = budget
        self.names: dict[str, Value] = {}
        self.values: dict[ast.AST, Value] = {}
        self.found: dict[str, None] = {}

    def run(self, tree: ast.AST) -> None:
        stack: list[tuple[ast.AST, bool]] = [(tree, False)]
        while stack:
            node, children_done = stack.pop()
            if children_done:
                self._leave(node)
                continue
            stack.append((node, True))
            stack.extend((child, False) for child in reversed(list(ast.iter_child_nodes(node))))

    def _leave(self, node: ast.AST) -> None:
        if isinstance(node, ast.expr) and not (isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load)):
            value = self._value(node)
            if isinstance(value, str) and not isinstance(value, _Clipped) and len(value) > 2 * CLIP + 1:
                if isinstance(node, ast.Constant):
                    self._record(value)
                elif not _joins(node):
                    raise _Uncheckable
            value = _clip(value)
            if value is not None:
                self.values[node] = value
                if isinstance(value, str):
                    self._record(value)
        if isinstance(node, ast.Assign):
            for target in node.targets:
                self._bind(target, self.values.get(node.value))
        elif isinstance(node, (ast.AnnAssign, ast.NamedExpr)) and node.value is not None:
            self._bind(node.target, self.values.get(node.value))
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            current = self.names.get(node.target.id)
            self._bind(node.target, _clip(self._binop(node.op, current, self.values.get(node.value))))

    def _fit(self, size: int) -> None:
        if size > MAX_WORK:
            raise _Uncheckable

    def _record(self, value: str) -> None:
        if value not in self.found:
            self.budget -= len(value)
            if self.budget < 0:
                raise _Uncheckable
            self.found[value] = None

    def _bind(self, target: ast.expr, value: Value | None) -> None:
        if isinstance(target, (ast.Tuple, ast.List)):
            items = value if isinstance(value, list) and len(value) == len(target.elts) else [None] * len(target.elts)
            for element, item in zip(target.elts, items):
                self._bind(element, item)
        elif isinstance(target, ast.Name):
            if value is None:
                self.names.pop(target.id, None)
            else:
                self.names[target.id] = value

    def _concat(self, parts: list[str]) -> str:
        """Join strings. When the result is too long to keep whole, the CLIP characters on each side of every
        join are checked, so text that only meets at a join is never lost."""
        self._fit(sum(map(len, parts)))
        if not _has_clipped(*parts) and sum(map(len, parts)) <= 2 * CLIP + 1:
            return "".join(parts)
        for i in range(1, len(parts)):
            self._record(_suffix(parts[:i]) + _prefix(parts[i:]))
        return _Clipped(_prefix(parts), _suffix(parts))

    def _value(self, node: ast.expr) -> Value | None:
        get = self.values.get
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bytes):
                return node.value.decode("latin-1")
            return node.value if isinstance(node.value, (str, int)) and not isinstance(node.value, bool) else None
        if isinstance(node, ast.Name):
            return self.names.get(node.id)
        if isinstance(node, ast.NamedExpr):
            return get(node.value)
        if isinstance(node, (ast.List, ast.Tuple)):
            items = [get(item) for item in node.elts]
            return items if all(isinstance(item, (str, int)) for item in items) else None
        if isinstance(node, ast.FormattedValue):
            return self._formatted(node)
        if isinstance(node, ast.JoinedStr):
            parts = [get(part) for part in node.values]
            return self._concat(parts) if all(isinstance(part, str) for part in parts) else None
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            operand = get(node.operand)
            return -operand if isinstance(operand, int) else None
        if isinstance(node, ast.BinOp):
            return self._binop(node.op, get(node.left), get(node.right))
        if isinstance(node, ast.Slice):
            bounds = [None if part is None else get(part) for part in (node.lower, node.upper, node.step)]
            ok = all(bound is None or isinstance(bound, int) for bound in bounds) and bounds[2] != 0
            return slice(*bounds) if ok else None
        if isinstance(node, ast.Subscript):
            return self._subscript(node)
        if isinstance(node, ast.Call):
            return self._call(node)
        if isinstance(node, ast.Attribute) and _dotted(node) == "os.sep":
            return "/"
        return None

    def _binop(self, op: ast.operator, left: Value | None, right: Value | None) -> Value | None:
        if isinstance(op, ast.Add):
            return self._concat([left, right]) if isinstance(left, str) and isinstance(right, str) else None
        if isinstance(op, ast.Mult):
            text, count = (left, right) if isinstance(left, str) else (right, left)
            return self._repeat(text, count) if isinstance(text, str) and isinstance(count, int) else None
        if isinstance(op, ast.Mod) and isinstance(left, str) and not _has_clipped(left):
            items = right if isinstance(right, list) else [right]
            literals = left.split("%s")
            if (
                all(isinstance(item, str) for item in items)
                and len(literals) == len(items) + 1
                and not any("%" in literal.replace("%%", "") for literal in literals)
            ):
                texts = [literal.replace("%%", "%") for literal in literals]
                return self._concat([part for pair in zip(texts, [*items, ""]) for part in pair][:-1])
        if _has_clipped(left, right):
            raise _Uncheckable
        if isinstance(op, ast.Mod) and isinstance(left, str) and not PERCENT_PLAIN.search(left.replace("%%", "")):
            items = right if isinstance(right, list) else [right]
            self._fit(len(left) + left.count("%") * max((len(str(item)) for item in items), default=0))
            try:
                return left % (tuple(right) if isinstance(right, list) else right)
            except (TypeError, ValueError, KeyError):
                return None
        if isinstance(op, ast.Div) and isinstance(left, str) and isinstance(right, str):
            return self._path([left, right])
        return None

    def _repeat(self, text: str, count: int) -> str:
        if count >= 2:
            head, tail = (text.head, text.tail) if isinstance(text, _Clipped) else (text, text)
            self._record(_clip(tail[-CLIP:] + head[:CLIP]))
        if isinstance(text, _Clipped):
            return text if count > 0 else ""
        if len(text) * max(count, 0) <= 2 * CLIP + 1:
            return text * count
        cover = text * (CLIP // len(text) + 1)
        return _Clipped(cover[:CLIP], cover[-CLIP:])

    def _path(self, parts: list[str]) -> str:
        self._fit(sum(map(len, parts)) + len(parts))
        return str(PurePosixPath(*parts))

    def _subscript(self, node: ast.Subscript) -> Value | None:
        if _dotted(node.value) in ENVIRON:
            return self.home if self.values.get(node.slice) == "HOME" else None
        target, index = self.values.get(node.value), self.values.get(node.slice)
        if not isinstance(target, (str, list)) or not isinstance(index, (int, slice)):
            return None
        if isinstance(target, _Clipped):
            return _clipped_index(target, index)
        try:
            return target[index]
        except (IndexError, ValueError):
            return None

    def _call(self, node: ast.Call) -> Value | None:
        func = node.func
        name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else ""
        owner = _dotted(func.value) if isinstance(func, ast.Attribute) else ""
        args = [self.values.get(arg) for arg in node.args]
        receiver = self.values.get(func.value) if isinstance(func, ast.Attribute) else None
        if node.keywords:
            return self._keyword_call(node, name, owner, receiver, args)
        if _has_clipped(receiver, *args):
            return self._clipped_call(name, owner if isinstance(func, ast.Attribute) else None, receiver, args)
        strings = all(isinstance(arg, str) for arg in args)
        if name == "chr" and len(args) == 1 and isinstance(args[0], int) and 0 <= args[0] < 0x110000:
            return chr(args[0])
        if name == "reversed" and len(args) == 1 and isinstance(args[0], (str, list)):
            return args[0][::-1]
        if name == "str" and len(args) == 1 and isinstance(args[0], (str, int)):
            return str(args[0])
        if name == "home" and not args:
            return self.home
        if name == "getenv" or (name == "get" and owner in ENVIRON):
            return self.home if args[:1] == ["HOME"] else None
        if name in PATH_TYPES and strings:
            return self._path(args) if args else "."
        if owner in PATH_MODULES:
            return self._os_path(name, args) if args and strings else None
        if not isinstance(receiver, str):
            return None
        return self._method(name, receiver, args)

    def _os_path(self, name: str, args: list[str]) -> str | None:
        if name == "join":
            self._fit(sum(map(len, args)) + len(args))
            return posixpath.join(*args)
        if name == "normpath":
            return posixpath.normpath(args[0])
        if name == "expanduser":
            return self._expand(args[0])
        if name == "abspath":
            return self._absolute(args[0])
        return None

    def _absolute(self, path: str) -> str:
        """The path made absolute against the working directory the call runs in."""
        self._fit(len(self.cwd) + len(path))
        return posixpath.normpath(posixpath.join(self.cwd, path))

    def _method(self, name: str, receiver: str, args: list[Value | None]) -> Value | None:
        if name == "join" and len(args) == 1 and isinstance(args[0], (str, list)):
            if not all(isinstance(item, str) for item in args[0]):
                return None
            self._fit(len(receiver) * len(args[0]) + sum(map(len, args[0])))
            return self._concat([part for item in args[0] for part in (receiver, item)][1:]) if args[0] else ""
        if name == "joinpath" and all(isinstance(arg, str) for arg in args):
            return self._path([receiver, *args])
        if name == "expanduser" and not args:
            return self._expand(receiver)
        if name in SAME_VALUE and not args:
            return receiver
        if name in ABSOLUTE and not args:
            return self._absolute(receiver)
        if name in CODECS:
            return self._codec(name, receiver, args, {})
        if name == "format":
            return self._format(receiver, args)
        if name in STR_METHODS and all(isinstance(arg, (str, int)) for arg in args):
            if name == "replace" and len(args) >= 2:
                self._fit(len(receiver) + (len(receiver) + 1) * len(str(args[1])))
            try:
                return getattr(str, name)(receiver, *args)
            except (TypeError, ValueError):
                return None
        return None

    def _keyword_call(
        self, node: ast.Call, name: str, owner: str, receiver: Value | None, args: list[Value | None]
    ) -> Value | None:
        """Fold a call with keyword arguments with Python's own semantics, or refuse it if it would be folded."""
        method = isinstance(node.func, ast.Attribute) and owner not in PATH_MODULES
        if method:
            folded = isinstance(receiver, str)
        elif owner in PATH_MODULES:
            folded = name in {"join", "normpath", "expanduser", "abspath"}
        else:
            folded = name in {"chr", "reversed", "str", *PATH_TYPES}
        if not folded:
            return None
        keywords = {}
        for keyword in node.keywords:
            value = keyword.value.value if isinstance(keyword.value, ast.Constant) else self.values.get(keyword.value)
            if keyword.arg is None or not isinstance(value, (str, int, bool)):
                return None
            keywords[keyword.arg] = value
        if not all(isinstance(arg, (str, int)) for arg in args):
            return None
        if not method and name == "str" and not args and set(keywords) == {"object"}:
            value = keywords["object"]
            return None if isinstance(value, bool) else value if isinstance(value, _Clipped) else str(value)
        if not method or _has_clipped(receiver, *args, *keywords.values()):
            raise _Uncheckable
        if name in ABSOLUTE and not args and set(keywords) <= {"strict"}:
            return self._absolute(receiver)
        if name in CODECS:
            return self._codec(name, receiver, args, keywords)
        if name == "format":
            return self._format(receiver, args, keywords)
        if name in STR_METHODS:
            if name == "replace":
                new = args[1] if len(args) > 1 else keywords.get("new", "")
                self._fit(len(receiver) + (len(receiver) + 1) * len(str(new)))
            try:
                return getattr(str, name)(receiver, *args, **keywords)
            except (TypeError, ValueError):
                return None
        if name in FOLDED_CALLS:
            raise _Uncheckable
        return None

    def _codec(self, name: str, receiver: str, args: list[Value | None], keywords: dict) -> str | None:
        """str.encode and bytes.decode exactly; bytes are modelled as latin-1 text."""
        try:
            if name == "encode":
                return receiver.encode(*args, **keywords).decode("latin-1")
            return receiver.encode("latin-1").decode(*args, **keywords)
        except (UnicodeError, LookupError, TypeError):
            return None

    def _clipped_call(
        self, name: str, owner: str | None, receiver: Value | None, args: list[Value | None]
    ) -> Value | None:
        """Calls on a clipped string are followed only where the result is exact; other folds are refused.
        owner is None for a plain function call, else the dotted name the method is called on ("" for an
        expression)."""
        if owner is None:
            if name == "str" and len(args) == 1:
                return args[0]
            if name not in {"chr", "reversed", *PATH_TYPES}:
                return None
        elif owner not in PATH_MODULES and not isinstance(receiver, str):
            return None
        if name == "reversed" and len(args) == 1 and isinstance(args[0], _Clipped):
            return _Clipped(args[0].tail[::-1], args[0].head[::-1])
        if name == "reversed" and len(args) == 1 and isinstance(args[0], list):
            return args[0][::-1]
        if name in SAME_VALUE and isinstance(receiver, _Clipped) and not args:
            return receiver
        if name == "join" and owner not in PATH_MODULES and isinstance(receiver, str) and len(args) == 1:
            items = args[0]
            if isinstance(items, list) and all(isinstance(item, str) for item in items) and items:
                return self._concat([part for item in items for part in (receiver, item)][1:])
        if name in FOLDED_CALLS:
            raise _Uncheckable
        return None

    def _formatted(self, node: ast.FormattedValue) -> Value | None:
        inner = self.values.get(node.value)
        spec = self.values.get(node.format_spec) if node.format_spec is not None else ""
        if not isinstance(inner, (str, int)) or not isinstance(spec, str):
            return None
        plain = node.conversion in (-1, ord("s")) and not spec
        if isinstance(inner, _Clipped) or isinstance(spec, _Clipped):
            if plain:
                return inner
            raise _Uncheckable
        if node.conversion == ord("r"):
            inner = repr(inner)
        elif node.conversion == ord("a"):
            inner = ascii(inner)
        self._fit(max((int(width) for width in re.findall(r"\d+", spec)), default=0))
        try:
            return format(inner, spec)
        except (ValueError, TypeError):
            return None

    def _format(self, template: str, args: list[Value | None], keywords: dict | None = None) -> str | None:
        keywords = keywords or {}
        try:
            if any(spec for _, _, spec, _ in Formatter().parse(template)):
                return None
            values = [*args, *keywords.values()]
            if not all(isinstance(arg, (str, int)) for arg in values):
                return None
            self._fit(len(template) + template.count("{") * max((len(str(arg)) for arg in values), default=0))
            return template.format(*args, **keywords)
        except (ValueError, IndexError, KeyError, AttributeError):
            return None

    def _expand(self, path: str) -> str:
        return self.home + path[1:] if path == "~" or path.startswith("~/") else path
