#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/helpers.sh"

home=$(new_home)
fake=$(new_dir)
release=$(new_dir)
trap 'stop_daemon; rm -rf "${home}" "${fake}" "${release}"' EXIT
RECORD="${home}/record"; : > "${RECORD}"; export RECORD
make_fake_tools "${fake}" "${home}"
build_release "${release}" 0.1.0 "${SHA}" dev
start_daemon "${home}" "${release}"

output="$(run_dev_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)" || { printf '%s\n' "${output}" >&2; exit 1; }
grep -qF "(dev)" <<< "${output}" || fail "expected the dev channel banner"
assert_file_contains '"channel":"dev"' "${home}/.armoriq/armorhermes/config.json"
assert_file_contains '"backendUrl":"https://staging-api.armoriq.ai"' "${home}/.armoriq/armorhermes/config.json"
assert_file_contains "hermes plugins install armoriq/armorHermes/armorhermes --enable --ref ${SHA}" "${RECORD}"
