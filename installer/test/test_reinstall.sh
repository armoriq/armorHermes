#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/helpers.sh"

home=$(new_home)
fake=$(new_dir)
first=$(new_dir)
second=$(new_dir)
trap 'stop_daemon; rm -rf "${home}" "${fake}" "${first}" "${second}"' EXIT
RECORD="${home}/record"; : > "${RECORD}"; export RECORD
make_fake_tools "${fake}" "${home}"
build_release "${first}" 0.1.0
build_release "${second}" 0.2.0
start_daemon "${home}" "${first}"

run_installer "${home}" "${fake}" "${first}" --skip-login >/dev/null 2>&1 || fail "the first install failed"
assert_file_contains '"version": "0.1.0"' "${home}/.armoriq/armorhermes/bin/release.json"

ARMORHERMES_VERSION=0.2.0 run_installer "${home}" "${fake}" "${second}" --skip-login >/dev/null 2>&1 || fail "the upgrade failed"
assert_file_contains '"version": "0.2.0"' "${home}/.armoriq/armorhermes/bin/release.json"
assert_present "$(service_unit_file "${home}")"
[[ "$(find "$(dirname "$(service_unit_file "${home}")")" -name 'ai.armoriq.armorhermes.plist' -o -name 'armorhermes.service' | wc -l | tr -d ' ')" == "1" ]] \
  || fail "a re-install must leave exactly one service unit"
[[ "$(grep -c 'hermes plugins install armoriq/armorHermes/armorhermes --enable' "${RECORD}")" == "2" ]] \
  || fail "each install must pin the plugin exactly once"
# Hermes refuses to replace an installed plugin without --force (the fake does too).
assert_file_contains "hermes plugins install armoriq/armorHermes/armorhermes --enable --force --ref ${SHA}" "${RECORD}"
