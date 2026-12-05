#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/helpers.sh"

home=$(new_home)
fake=$(new_dir)
release=$(new_dir)
trap 'stop_daemon; rm -rf "${home}" "${fake}" "${release}"' EXIT
RECORD="${home}/record"; : > "${RECORD}"; export RECORD
make_fake_tools "${fake}" "${home}"
build_release "${release}"
start_daemon "${home}" "${release}"

output="$(run_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)" || { printf '%s\n' "${output}" >&2; exit 1; }
grep -qF "monitor mode" <<< "${output}" || fail "expected the monitor-mode line"
assert_file_contains '"mode":"monitor"' "${home}/.armoriq/armorhermes/posture.json"
assert_absent "${home}/.armoriq/credentials.json"
