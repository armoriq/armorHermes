from __future__ import annotations

import re
from dataclasses import dataclass

SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish"}
PYTHONS = {"python", "pypy", "ipython"}
INTERPRETERS = {*PYTHONS, "python3", "node", "perl", "ruby", "php", "osascript", "deno", "bun"}
LONG_CODE_FLAGS = {"--eval", "--command", "--exec"}
NON_FILE_PROGRAMS = {"echo", "printf", "test", "[", "true", "false", ":"}
READ_PROGRAMS = {
    "cat", "less", "more", "head", "tail", "ls", "stat", "file", "wc", "grep", "rg", "egrep", "fgrep", "zgrep",
    "zegrep", "rga", "find", "ag", "ack", "ugrep", "pt", "sift", "fd", "fdfind", "du", "diff", "cmp", "md5",
    "md5sum", "shasum", "sha256sum", "tree", "readlink", "realpath", "basename", "dirname", "jq", "yq", "sort",
    "uniq", "cut", "nl", "od", "xxd", "strings", "base64",
}  # fmt: skip
NAME_ONLY_PROGRAMS = {"ls", "du", "stat", "tree", "find", "fd", "fdfind", "readlink", "realpath", "basename", "dirname"}
GIT_OPTIONS_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace"}
GIT_READ_COMMANDS = {"log", "diff", "show", "status", "blame", "grep", "ls-files", "rev-parse", "branch", "remote"}
DESTRUCTIVE = {
    "rm", "rmdir", "mv", "chmod", "chown", "chgrp", "rsync", "unlink", "shred", "truncate", "ln", "dd", "install",
    "tar", "bsdtar", "unzip", "srm", "find",
}  # fmt: skip
PATTERN_FIRST = {"grep", "egrep", "fgrep", "zgrep", "zegrep", "rg", "rga", "ag", "ack", "ugrep", "pt", "sift"}
ALWAYS_RECURSIVE_READERS = {"rg", "rga", "ag", "ack", "pt", "sift"}
FD_PROGRAMS = {"fd", "fdfind"}
FD_EXEC_FLAGS = {"-x", "-X", "--exec", "--exec-batch"}
PATTERN_FLAGS = {"-e", "-f", "--regexp", "--file"}
MESSAGE_FLAGS = {"-m", "--message", "--body", "--title", "--subject", "--notes"}
MESSAGE_CLUSTER = re.compile(r"^-[A-Za-z]*m$")
FIND_WRITE_ACTIONS = {"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"}
KILLERS = {"kill", "pkill", "killall", "launchctl", "systemctl", "service"}
PACKAGE_MANAGERS = {"pip", "pip3", "pipx", "uv", "npm", "pnpm", "yarn", "brew", "gem", "cargo"}
STOP_VERBS = {"uninstall", "remove", "rm", "un", "stop", "kill", "unload", "disable", "unlink", "purge"}
DECLARERS = {"declare", "typeset", "readonly", "local", "export"}
HERMES_FLAGS = {"--yolo", "-z", "--safe-mode", "--ignore-user-config"}
HERMES_PROFILE_FLAGS = {"-p", "--profile"}
HERMES_PLUGIN_VERBS = {"disable", "remove", "rm", "uninstall", "update", "install", "enable"}
HERMES_CONFIG_VERBS = {"set", "edit", "unset", "reset"}
UNRESOLVED = re.compile(r"\$|`")


@dataclass(frozen=True)
class Access:
    write_within: bool = False
    write_ancestor: bool = False
    read_within: bool = False
    read_ancestor: bool = False
    zone: bool = False


READ = Access(read_within=True)
RECURSIVE_READ = Access(read_within=True, read_ancestor=True)
WRITE = Access(write_within=True)
ACT = Access(write_within=True, read_within=True)


def git_subcommand(rest: list[str]) -> str:
    skip = False
    for word in rest:
        if skip:
            skip = False
            continue
        if word in GIT_OPTIONS_WITH_VALUE:
            skip = True
            continue
        if not word.startswith("-"):
            return word
    return ""


def access(program: str, rest: list[str], wide_reads: bool, names_feed_reads: bool = False) -> Access:
    if program == "git" and git_subcommand(rest) in GIT_READ_COMMANDS:
        return READ
    finding_writes = program == "find" and bool(FIND_WRITE_ACTIONS.intersection(rest))
    if program in READ_PROGRAMS and not finding_writes:
        recursive = (
            wide_reads
            or program in ALWAYS_RECURSIVE_READERS
            or (program in (*PATTERN_FIRST, "diff") and is_recursive(rest))
            or (program in FD_PROGRAMS and bool(FD_EXEC_FLAGS.intersection(rest)))
        )
        if wide_reads:
            return Access(read_within=True, read_ancestor=True, zone=True)
        if program in NAME_ONLY_PROGRAMS and names_feed_reads:
            return RECURSIVE_READ if program in ("find", "fd", "fdfind") else READ
        if program in NAME_ONLY_PROGRAMS and not recursive:
            return Access()
        return RECURSIVE_READ if recursive else READ
    return Access(
        write_within=True,
        write_ancestor=program in DESTRUCTIVE,
        read_within=True,
        read_ancestor=True,
        zone=True,
    )


def is_recursive(rest: list[str]) -> bool:
    short = any(w.startswith("-") and not w.startswith("--") and set(w[1:]) & {"r", "R", "a", "N"} for w in rest)
    directories = "--directories=recurse" in rest or any(
        rest[i] == "-d" and i + 1 < len(rest) and rest[i + 1] == "recurse" for i in range(len(rest))
    )
    return short or directories or "--recursive" in rest


def is_acting(program: str, rest: list[str]) -> bool:
    return program not in NON_FILE_PROGRAMS and access(program, rest, False).write_within


def visible_words(words: list[str]) -> list[str]:
    visible: list[str] = []
    skip = False
    for word in words:
        if skip:
            skip = False
            continue
        if word in MESSAGE_FLAGS or MESSAGE_CLUSTER.match(word):
            skip = True
            continue
        if any(word.startswith(flag + "=") for flag in MESSAGE_FLAGS if flag.startswith("--")):
            continue
        visible.append(word)
    return visible


def operands(program: str, rest: list[str]) -> list[str]:
    words = list(rest)
    if program in PATTERN_FIRST and not any(w in PATTERN_FLAGS or w[:2] in {"-e", "-f"} for w in words):
        index = next((i for i, w in enumerate(words) if not w.startswith("-")), None)
        if index is not None:
            words = words[:index] + words[index + 1 :]
    return [candidate for word in visible_words(words) for candidate in path_candidates(word)]


def path_candidates(word: str) -> list[str]:
    if not word:
        return []
    if any(ch.isspace() for ch in word):
        return [word] if UNRESOLVED.search(word) else []
    key, sep, value = word.partition("=")
    if sep and value and (key.startswith("-") or key.isidentifier()):
        pieces = [value]
    elif word.startswith("-"):
        return []
    else:
        pieces = [word]
    result: list[str] = []
    for piece in pieces:
        result.append(piece)
        for part in re.split(r"[:,]", piece):
            name, eq, tail = part.partition("=")
            candidate = tail if eq else name
            if candidate and candidate != piece:
                result.append(candidate)
    return result


def has_operand(words: list[str]) -> bool:
    return any(not w.startswith("-") for w in words)


def is_interpreter(program: str) -> bool:
    return program.rstrip("0123456789.") in INTERPRETERS


def is_python(program: str) -> bool:
    return program.rstrip("0123456789.") in PYTHONS


def python_code(rest: list[str]) -> list[str]:
    """The code a python command line runs with -c, if any."""
    skip = False
    for i, word in enumerate(rest):
        if skip:
            skip = False
            continue
        if word in {"-W", "-X"}:
            skip = True
            continue
        if not word.startswith("-") or word in {"-", "--"} or word.startswith("--"):
            if word.startswith("--") and word != "--":
                continue
            return []
        for j, flag in enumerate(word[1:], start=2):
            if flag == "m":
                return []
            if flag == "c":
                return [word[j:]] if word[j:] else rest[i + 1 : i + 2]
            if flag in "WX":
                skip = j == len(word)
                break
    return []


def has_code_flag(words: list[str]) -> bool:
    return any(
        w in LONG_CODE_FLAGS or (w.startswith("-") and not w.startswith("--") and bool(set(w[1:]) & {"c", "e", "E"}))
        for w in words
    )


def declared_names(program: str, rest: list[str]) -> list[str]:
    if program in DECLARERS:
        return [w.partition("=")[0] for w in rest if not w.startswith("-")]
    if program == "printf":
        return [rest[i + 1] for i in range(len(rest) - 1) if rest[i] == "-v"]
    if program in ("read", "mapfile", "readarray"):
        return [w for w in rest if not w.startswith("-")]
    return []


def hermes_tamper(rest: list[str]) -> str | None:
    for flag in rest:
        if flag in HERMES_FLAGS:
            return f"hermes {flag}"
    plain: list[str] = []
    skip = False
    for word in rest:
        if skip:
            skip = False
            continue
        if word in HERMES_PROFILE_FLAGS:
            skip = True
            continue
        if not word.startswith("-"):
            plain.append(word)
    if len(plain) >= 2 and plain[0] == "plugins" and plain[1] in HERMES_PLUGIN_VERBS:
        return f"hermes plugins {plain[1]}"
    if len(plain) >= 2 and plain[0] == "config" and plain[1] in HERMES_CONFIG_VERBS:
        return f"hermes config {plain[1]}"
    return None


def stops_own_service(program: str, rest: list[str], raw: str, own_names: tuple[str, ...]) -> bool:
    folded = raw.casefold()
    if not any(name in folded for name in own_names):
        return False
    if program in KILLERS:
        return True
    return program in PACKAGE_MANAGERS and any(word in STOP_VERBS for word in rest)
