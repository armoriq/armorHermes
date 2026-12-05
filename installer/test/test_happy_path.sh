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

if ! output="$(run_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)"; then
  printf '%s\n' "${output}" >&2
  exit 1
fi

assert_file_contains "hermes plugins install armoriq/armorHermes/armorhermes --enable --ref ${SHA}" "${RECORD}"
assert_file_contains "hermes plugins doctor armorhermes --ci" "${RECORD}"
if [[ "$(uname -s)" == "Darwin" ]]; then
  assert_file_contains "launchctl bootstrap" "${RECORD}"
else
  # enable, then restart: an upgrade must run the new files, and `enable --now` leaves a running unit alone.
  assert_file_contains "systemctl --user enable armorhermes.service" "${RECORD}"
  assert_file_contains "systemctl --user restart armorhermes.service" "${RECORD}"
fi

assert_present "${home}/.armoriq/armorhermes/bin/armorhermes-service"
[[ -x "${home}/.armoriq/armorhermes/bin/armorhermes-service" ]] || fail "the wrapper is not executable"
assert_present "${home}/.armoriq/armorhermes/bin/armorhermes-service.js"
assert_file_contains '"backendUrl":"https://api.armoriq.ai"' "${home}/.armoriq/armorhermes/config.json"
assert_file_contains '"mode":"monitor"' "${home}/.armoriq/armorhermes/posture.json"
assert_present "$(service_unit_file "${home}")"
assert_file_contains "ArmorHermes is installed" <(printf '%s\n' "${output}")

assert_order "${RECORD}" "$(service_start_call)" "hermes plugins install"
assert_order "${RECORD}" "hermes plugins install" "hermes plugins doctor"
