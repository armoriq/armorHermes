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

# A SHA256SUMS rewritten after signing (a swapped release asset) is refused before any download.
archive="$(basename "$(printf '%s' "${release}"/armorhermes-*.tar.gz)")"
printf '%s  %s\n' "$(printf '%064d' 1)" "${archive}" > "${release}/SHA256SUMS"
status=0
output="$(run_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)" || status=$?
(( status != 0 )) || fail "an unsigned SHA256SUMS must fail the install"
grep -qF "does not match its release signature" <<< "${output}" || fail "expected the signature message, got: ${output}"
grep -qF "Nothing was changed." <<< "${output}" || fail "expected 'Nothing was changed.'"
assert_absent "${home}/.armoriq/armorhermes/bin"

# Without the URL override the release key is the shipped one, so a test key cannot stand in for it.
output="$(
  RELEASE_URL=""
  ARMORHERMES_RELEASE_PUBKEY="$(cat "${release}/.test-key.pub")"
  eval "$(sed -n '/^RELEASE_PUBLIC_KEY=/,/END PUBLIC KEY/p; /^release_key()/,/^}/p' "${ROOT}/installer/install_armorhermes.sh")"
  release_key
)"
grep -qF "MCowBQYDK2VwAyEAh0+QQtLJWNnFLlHMDsYTtaFVquIo+27B7Xwv9mdw66Y=" <<< "${output}" || fail "expected the shipped key without an override, got: ${output}"

# Upper-case hex in SHA256SUMS is the same digest.
build_release "${release}"
upper="$(awk '{ print toupper($1) "  " $2 }' "${release}/SHA256SUMS")"
printf '%s\n' "${upper}" > "${release}/SHA256SUMS"
sign_release "${release}"
output="$(run_installer "${home}" "${fake}" "${release}" --skip-login 2>&1)" && fail "no daemon runs here, so the install must stop at the service check" || true
grep -qF "Download verified" <<< "${output}" || fail "upper-case hex must verify, got: ${output}"
