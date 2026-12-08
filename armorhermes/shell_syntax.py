from __future__ import annotations

import os
import re
import shlex
from collections.abc import Iterator
from dataclasses import dataclass, field

PUNCTUATION = "();<>|&\n"
OPERATOR = re.compile(r"\n|;;|;|&&|\|\||\|&|\||&>>|&>|>>|>\||>&|<<<|<<|<>|>|<|&|\(|\)")
BREAKS = {"\n", ";", ";;", "&&", "||", "|", "|&", "&", "(", ")"}
PIPES = {"|", "|&"}
REDIRECTS = {">", ">>", ">|", "&>", "&>>", "<>", ">&"}
INPUTS = {"<"}
HEREDOCS = {"<<", "<<<"}
BRACE = re.compile(r"\{([^{},]*,[^{}]*)\}")
MAX_BRACE_ALTERNATIVES = 256
WRAPPERS = {
    "sudo", "env", "nohup", "time", "command", "exec", "nice", "xargs", "timeout", "stdbuf", "doas", "builtin",
}  # fmt: skip
WRAPPER_FLAGS_WITH_VALUE = {"-u", "-g", "-n", "-C", "-k", "-s", "-o", "-e", "-L", "-D"}
CHDIR_FLAGS = {("env", "-C"), ("env", "--chdir"), ("sudo", "-D"), ("sudo", "--chdir")}


@dataclass(frozen=True)
class Segment:
    words: list[str]
    redirects: list[str]
    inputs: list[str]
    piped: bool
    body: str


@dataclass(frozen=True)
class Stripped:
    words: list[str]
    assignments: list[str] = field(default_factory=list)
    chdir: str | None = None


def tokenize(command: str) -> list[str]:
    lexer = shlex.shlex(command.replace("\\\n", ""), posix=True, punctuation_chars=PUNCTUATION)
    lexer.whitespace_split = True
    lexer.whitespace = " \t\r"
    lexer.commenters = ""
    tokens: list[str] = []
    for token in lexer:
        if token and set(token) <= set(PUNCTUATION):
            tokens.extend(OPERATOR.findall(token))
        else:
            tokens.append(token)
    return tokens


def segments(tokens: list[str]) -> Iterator[Segment]:
    words: list[str] = []
    redirects: list[str] = []
    inputs: list[str] = []
    delimiters: list[str] = []
    herestrings: list[str] = []
    body: list[str] = []
    line: list[str] = []
    pending: list[str] | None = None
    piped = False
    reading_body = False
    for token in tokens:
        if reading_body:
            if token != "\n":
                line.append(token)
                continue
            if line == [delimiters[0]]:
                delimiters.pop(0)
            else:
                body.append(" ".join(line))
            line = []
            if not delimiters:
                reading_body = False
                yield Segment(words, redirects, inputs, piped, "\n".join([*herestrings, *body]))
                words, redirects, inputs, body, herestrings, piped = [], [], [], [], [], False
            continue
        if token in BREAKS:
            pending = None
            if token == "\n" and delimiters:
                reading_body = True
                continue
            if words or redirects or inputs or herestrings:
                yield Segment(words, redirects, inputs, piped, "\n".join(herestrings))
            words, redirects, inputs, herestrings = [], [], [], []
            piped = token in PIPES
            continue
        if pending is not None:
            pending.append(token)
            pending = None
            continue
        if token in REDIRECTS:
            pending = redirects
            continue
        if token in INPUTS:
            pending = inputs
            continue
        if token in HEREDOCS:
            pending = delimiters if token == "<<" else herestrings
            continue
        if words and os.path.basename(words[-1]) == "tee" and not token.startswith("-"):
            redirects.append(token)
            continue
        words.append(token)
    if line:
        body.append(" ".join(line))
    if words or redirects or inputs or body or herestrings:
        yield Segment(words, redirects, inputs, piped, "\n".join([*herestrings, *body]))


def brace_alternatives(text: str) -> list[str] | None:
    results = [text]
    while True:
        expanded = []
        changed = False
        for item in results:
            match = BRACE.search(item)
            if not match:
                expanded.append(item)
                continue
            changed = True
            head, tail = item[: match.start()], item[match.end() :]
            expanded.extend(head + option + tail for option in match.group(1).split(","))
        if len(expanded) > MAX_BRACE_ALTERNATIVES:
            return None
        results = expanded
        if not changed:
            return results


def is_assignment(word: str) -> bool:
    name, sep, _ = word.partition("=")
    return bool(sep) and name.isidentifier()


def shell_script(rest: list[str]) -> str | None:
    for index, word in enumerate(rest):
        if word.startswith("-") and not word.startswith("--") and "c" in word[1:]:
            return rest[index + 1] if index + 1 < len(rest) else None
    return None


def strip_wrappers(words: list[str]) -> Stripped:
    index = 0
    chdir: str | None = None
    assignments: list[str] = []
    while index < len(words) and os.path.basename(words[index]) in WRAPPERS:
        wrapper = os.path.basename(words[index])
        index += 1
        while index < len(words) and (words[index].startswith("-") or is_assignment(words[index])):
            flag = words[index]
            if is_assignment(flag):
                assignments.append(flag)
                index += 1
                continue
            name, eq, value = flag.partition("=")
            if (wrapper, name) in CHDIR_FLAGS:
                chdir = value if eq else (words[index + 1] if index + 1 < len(words) else "")
                index += 1 if eq else 2
                continue
            script = _split_string(wrapper, flag, words, index)
            if script is not None:
                consumed = 1 if _attached_split(flag) or flag.startswith("--split-string=") else 2
                inner = strip_wrappers(shlex.split(script) + words[index + consumed :])
                return Stripped(inner.words, [*assignments, *inner.assignments], inner.chdir or chdir)
            if flag in WRAPPER_FLAGS_WITH_VALUE:
                index += 1
            index += 1
        if index < len(words) and wrapper == "timeout" and words[index][:1].isdigit():
            index += 1
    return Stripped(words[index:], assignments, chdir)


def _attached_split(flag: str) -> bool:
    return flag.startswith("-") and not flag.startswith("--") and "S" in flag[1:] and bool(flag.split("S", 1)[1])


def _split_string(wrapper: str, flag: str, words: list[str], index: int) -> str | None:
    if wrapper != "env":
        return None
    if flag.startswith("--split-string="):
        return flag.partition("=")[2]
    if flag == "--split-string":
        return words[index + 1] if index + 1 < len(words) else ""
    if flag.startswith("-") and not flag.startswith("--") and "S" in flag[1:]:
        attached = flag.split("S", 1)[1]
        return attached or (words[index + 1] if index + 1 < len(words) else "")
    return None
