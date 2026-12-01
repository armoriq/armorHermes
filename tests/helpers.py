from pathlib import Path


def blocked(guard, tool: str, args: object, cwd: Path) -> bool:
    return guard.check(tool, args, cwd) is not None
