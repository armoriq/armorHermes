#!/usr/bin/env bash
# Runs every installer shell test against fake tools in a temp HOME.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
status=0
for test_file in "${HERE}"/test_*.sh; do
  name="$(basename "${test_file}")"
  printf '== %s\n' "${name}"
  if bash "${test_file}"; then
    printf 'ok %s\n' "${name}"
  else
    printf 'FAILED %s\n' "${name}" >&2
    status=1
  fi
done
exit "${status}"
