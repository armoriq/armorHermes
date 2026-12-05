#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/helpers.sh"

# Old Hermes is refused before any download or write.
home=$(new_home)
fake=$(new_dir)
release=$(new_dir)
trap 'rm -rf "${home}" "${fake}" "${release}"' EXIT
RECORD="${home}/record"; : > "${RECORD}"; export RECORD
make_fake_tools "${fake}" "${home}"
build_release "${release}"

status=0
output="$(FAKE_HERMES_VERSION=0.22.0 run_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)" || status=$?
(( status != 0 )) || fail "an old Hermes must be refused"
grep -qF "0.23.5" <<< "${output}" || fail "expected the Hermes minimum, got: ${output}"
grep -qF "Nothing was changed." <<< "${output}" || fail "expected 'Nothing was changed.'"
[[ ! -s "${RECORD}" ]] || fail "nothing should reach Hermes before the version check"
assert_absent "${home}/.armoriq/armorhermes/bin"
rm -rf "${home}" "${fake}" "${release}"

# Old Node is refused before any download or write.
home=$(new_home)
fake=$(new_dir)
release=$(new_dir)
trap 'rm -rf "${home}" "${fake}" "${release}"' EXIT
RECORD="${home}/record"; : > "${RECORD}"; export RECORD
make_fake_tools "${fake}" "${home}"
make_old_node "${fake}"
build_release "${release}"

status=0
output="$(run_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)" || status=$?
(( status != 0 )) || fail "old Node must be refused"
grep -qF "Node.js 22" <<< "${output}" || fail "expected the Node minimum, got: ${output}"
grep -qF "Nothing was changed." <<< "${output}" || fail "expected 'Nothing was changed.'"
assert_absent "${home}/.armoriq/armorhermes/bin"
