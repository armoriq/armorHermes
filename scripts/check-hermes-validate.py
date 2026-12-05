"""Fail unless `hermes plugins validate --json` passed and its security scan found nothing.

Usage: python scripts/check-hermes-validate.py validate.json
"""

from __future__ import annotations

import json
import sys
from pathlib import Path


def problems(report: dict) -> list[str]:
    found = []
    if report.get("ok") is not True:
        failed = [c.get("name", "?") for c in report.get("checks", []) if c.get("ok") is not True]
        found.append(f"validate failed: {', '.join(failed) or 'no checks reported'}")
    scans = [c for c in report.get("checks", []) if c.get("name") == "security scan"]
    if not scans:
        found.append("validate reported no security scan")
    for scan in scans:
        if scan.get("detail") != "safe":
            found.append(f"security scan verdict is {scan.get('detail')!r}, not 'safe'")
    return found


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    try:
        report = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"check-hermes-validate: cannot read {argv[1]}: {exc}", file=sys.stderr)
        return 1
    if not isinstance(report, dict):
        print(f"check-hermes-validate: {argv[1]} is not a validate report", file=sys.stderr)
        return 1
    for warning in report.get("warnings", []):
        print(f"warning: {warning}")
    found = problems(report)
    for problem in found:
        print(f"check-hermes-validate: {problem}", file=sys.stderr)
    if not found:
        print("Hermes validate passed; security scan: safe")
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
