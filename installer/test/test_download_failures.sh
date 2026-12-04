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

expect_refused() { # <message> [installer args...]
  local message=$1 status=0 output
  shift
  output="$(run_installer "${home}" "${fake}" "${release}" --skip-login "$@" 2>&1)" || status=$?
  (( status != 0 )) || fail "expected the install to fail with: ${message}"
  grep -qF "${message}" <<< "${output}" || fail "expected '${message}', got: ${output}"
  grep -qF "Nothing was changed." <<< "${output}" || fail "expected 'Nothing was changed.'"
  assert_absent "${home}/.armoriq/armorhermes"
}

# A version other than the one the release was signed for.
ARMORHERMES_VERSION=9.9.9 expect_refused "not v9.9.9"

# An archive listed and signed but missing from the release.
mv "${release}"/armorhermes-*.tar.gz "${home}/"
expect_refused "could not download"
mv "${home}"/armorhermes-*.tar.gz "${release}/"

# An archive that matches its checksum but is not a tar file.
archive="$(basename "$(printf '%s' "${release}"/armorhermes-*.tar.gz)")"
printf 'not a tar file\n' > "${release}/${archive}"
digest="$(python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "${release}/${archive}")"
printf '%s  %s\n' "${digest}" "${archive}" > "${release}/SHA256SUMS"
sign_release "${release}"
expect_refused "could not unpack"
