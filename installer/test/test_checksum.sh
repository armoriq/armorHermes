#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/helpers.sh"

home=$(new_home)
fake=$(new_dir)
release=$(new_dir)
trap 'rm -rf "${home}" "${fake}" "${release}"' EXIT
RECORD="${home}/record"; : > "${RECORD}"; export RECORD
make_fake_tools "${fake}" "${home}"
build_release "${release}"

archive="$(basename "$(printf '%s' "${release}"/armorhermes-*.tar.gz)")"
printf '%064d  %s\n' 0 "${archive}" > "${release}/SHA256SUMS"
sign_release "${release}"

status=0
output="$(run_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)" || status=$?
(( status != 0 )) || fail "a bad checksum must fail the install"
grep -qF "checksum mismatch" <<< "${output}" || fail "expected a checksum mismatch message, got: ${output}"
grep -qF "Nothing was changed." <<< "${output}" || fail "expected 'Nothing was changed.'"
assert_absent "${home}/.armoriq/armorhermes/bin"
assert_absent "${home}/.armoriq/armorhermes/config.json"
assert_absent "$(service_unit_file "${home}")"
