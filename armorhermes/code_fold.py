from __future__ import annotations

import ast
import re
import warnings
from string import Formatter

CLIP = 4096
MAX_WORK = 1 << 22
MIN_BUDGET = 1 << 20
PATH_TYPES = {"Path", "PurePath", "PosixPath", "PurePosixPath"}
PATH_MODULES = {"os.path", "posixpath", "path"}
SAME_VALUE = {"as_posix", "resolve", "absolute", "__str__", "__fspath__", "decode", "encode"}
STR_METHODS = {
    "replace", "lower", "upper", "casefold", "strip", "lstrip", "rstrip", "removeprefix", "removesuffix",
    "split", "rsplit",
}  # fmt: skip
PERCENT_WIDTH = re.compile(r"%[-#0 +]*[\d*]")
ENVIRON = {"os.environ", "environ"}
Value = str | int | list | slice


class _Uncheckable(Exception):
    pass


def folded_strings(code: str, home: str) -> list[str] | None:
    """Strings the code holds or builds from constants; [] if it is not Python, None if it cannot be checked."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            tree = ast.parse(code)
        except (SyntaxError, ValueError):
            return []
        except (RecursionError, MemoryError):
            return None
    folder = _Folder(home, max(MIN_BUDGET, 4 * len(code)))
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
    """Keep the start and end of a long string: a path built onto padding still ends in the path."""
    if isinstance(value, str) and len(value) > 2 * CLIP + 1:
        return value[:CLIP] + "\0" + value[-CLIP:]
    return value


def _repeat(text: str, count: int) -> str:
    if len(text) * max(count, 0) <= 2 * CLIP + 1:
        return text * count
    cover = text * (CLIP // len(text) + 1)
    return cover[:CLIP] + "\0" + cover[-CLIP:]


def _join(parts: list[str]) -> str:
    result = parts[0]
    for part in parts[1:]:
        result = part if part.startswith("/") else result.rstrip("/") + "/" + part
    return result


# ponytail: one pass in source order with one value per name; values that depend on a
# branch or loop are not followed. Widen to per-name value sets if bypasses show up.
class _Folder:
    def __init__(self, home: str, budget: int) -> None:
        self.home = home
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
            value = _clip(self._value(node))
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
            self._bind(node.target, self._binop(node.op, current, self.values.get(node.value)))

    def _fit(self, size: int) -> None:
        if size > MAX_WORK:
            raise _Uncheckable

    def _paths(self, parts: list[str]) -> str:
        self._fit(sum(map(len, parts)) + len(parts))
        return _join(parts)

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
            inner = get(node.value)
            return str(inner) if isinstance(inner, (str, int)) else None
        if isinstance(node, ast.JoinedStr):
            parts = [get(part) for part in node.values]
            if not all(isinstance(part, str) for part in parts):
                return None
            self._fit(sum(map(len, parts)))
            return "".join(parts)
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

    def _binop(self, op: ast.operator, left: Value | None, right: Value | None) -> str | None:
        if isinstance(op, ast.Mult):
            text, count = (left, right) if isinstance(left, str) else (right, left)
            if isinstance(text, str) and isinstance(count, int):
                return _repeat(text, count)
            return None
        if isinstance(op, ast.Mod) and isinstance(left, str) and not PERCENT_WIDTH.search(left):
            items = right if isinstance(right, list) else [right]
            self._fit(len(left) + left.count("%") * max((len(str(item)) for item in items), default=0))
            try:
                return left % (tuple(right) if isinstance(right, list) else right)
            except (TypeError, ValueError, KeyError):
                return None
        if not isinstance(left, str) or not isinstance(right, str):
            return None
        if isinstance(op, ast.Add):
            return left + right
        if isinstance(op, ast.Div):
            return self._paths([left, right])
        return None

    def _subscript(self, node: ast.Subscript) -> Value | None:
        if _dotted(node.value) in ENVIRON:
            return self.home if self.values.get(node.slice) == "HOME" else None
        target, index = self.values.get(node.value), self.values.get(node.slice)
        if not isinstance(target, (str, list)) or not isinstance(index, (int, slice)):
            return None
        try:
            return target[index]
        except (IndexError, ValueError):
            return None

    def _call(self, node: ast.Call) -> Value | None:
        args = [self.values.get(arg) for arg in node.args]
        func = node.func
        name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else ""
        owner = _dotted(func.value) if isinstance(func, ast.Attribute) else ""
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
            return self._paths(args) if args else "."
        if owner in PATH_MODULES and name in {"join", "expanduser", "abspath", "normpath"}:
            if not args or not strings:
                return None
            return self._expand(args[0]) if name == "expanduser" else self._paths(args) if name == "join" else args[0]
        receiver = self.values.get(func.value) if isinstance(func, ast.Attribute) else None
        if not isinstance(receiver, str):
            return None
        if name == "join" and len(args) == 1 and isinstance(args[0], (str, list)):
            if not all(isinstance(item, str) for item in args[0]):
                return None
            self._fit(len(receiver) * len(args[0]) + sum(map(len, args[0])))
            return receiver.join(args[0])
        if name == "joinpath" and strings:
            return self._paths([receiver, *args])
        if name == "expanduser" and not args:
            return self._expand(receiver)
        if name in SAME_VALUE:
            return receiver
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

    def _format(self, template: str, args: list[Value | None]) -> str | None:
        try:
            if any(spec for _, _, spec, _ in Formatter().parse(template)):
                return None
            if not all(isinstance(arg, (str, int)) for arg in args):
                return None
            self._fit(len(template) + template.count("{") * max((len(str(arg)) for arg in args), default=0))
            return template.format(*args)
        except (ValueError, IndexError, KeyError, AttributeError):
            return None

    def _expand(self, path: str) -> str:
        return self.home + path[1:] if path == "~" or path.startswith("~/") else path
