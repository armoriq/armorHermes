#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/helpers.sh"

home=$(new_home)
fake=$(new_dir)
release=$(new_dir)
trap 'stop_daemon; rm -rf "${home}" "${fake}" "${release}"' EXIT
RECORD="${home}/record"; : > "${RECORD}"; export RECORD
make_fake_tools "${fake}" "${home}"
make_fake_sudo "${fake}"
build_release "${release}"
start_daemon "${home}" "${release}"

run_installer "${home}" "${fake}" "${release}" --skip-login >/dev/null 2>&1 || fail "the install failed"
printf '{"profiles":{}}\n' > "${home}/.armoriq/credentials.json"
assert_present "${home}/.armoriq/armorhermes/install.json"

run_installer "${home}" "${fake}" "${release}" --uninstall >/dev/null 2>&1 || fail "the uninstall failed"
assert_absent "${home}/.armoriq/armorhermes/bin"
assert_present "${home}/.armoriq/credentials.json"
assert_present "${home}/.armoriq/armorhermes/install.json"
assert_absent "$(service_unit_file "${home}")"
assert_file_contains "hermes plugins remove armorhermes" "${RECORD}"
stop_daemon

# --purge deletes the product data but not the credential store.
run_installer "${home}" "${fake}" "${release}" --uninstall --purge >/dev/null 2>&1 || fail "the purge failed"
assert_absent "${home}/.armoriq/armorhermes"
assert_present "${home}/.armoriq/credentials.json"

# With nothing left to remove, uninstall says so and downloads nothing.
output="$(run_installer "${home}" "${fake}" "${home}/no-such-release" --uninstall 2>&1)" || fail "uninstall with nothing installed must succeed, got: ${output}"
grep -qF "ArmorHermes is not installed. Nothing was changed." <<< "${output}" || fail "expected the not-installed message, got: ${output}"

# Under an org lock, uninstall changes nothing and names the admin.
if "${home}/hermes-agent/venv/bin/python" -c 'import yaml' >/dev/null 2>&1; then
  start_daemon "${home}" "${release}"
  managed="${home}/managed"
  HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${fake}" "${release}" --org --skip-login >/dev/null 2>&1 || fail "the org install failed"
  status=0
  output="$(HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${fake}" "${release}" --uninstall 2>&1)" || status=$?
  (( status != 0 )) || fail "uninstall under an org lock must fail"
  grep -qF "Ask your admin to run the installer with --org-remove first" <<< "${output}" || fail "expected the admin message, got: ${output}"
  assert_present "${home}/.armoriq/armorhermes/bin"
fi

# Anything left behind means uninstall still has work to do, so it fetches the uninstaller instead of
# saying "not installed" (here the release is missing, so it fails with the download error).
leftover() { # <description> <setup command> [flags]
  local h status=0 out
  h=$(new_home)
  (cd "${h}" && eval "$2")
  out="$(run_installer "${h}" "${fake}" "${h}/no-such-release" --uninstall ${3:-} 2>&1)" || status=$?
  rm -rf "${h}"
  grep -qF "not installed" <<< "${out}" && fail "$1 must not count as not installed"
  (( status != 0 )) || fail "$1: expected the download error, got: ${out}"
}
leftover "a leftover bin folder" "mkdir -p .armoriq/armorhermes/bin"
leftover "a leftover bin.prev folder" "mkdir -p .armoriq/armorhermes/bin.prev"
leftover "the plugin folder" "mkdir -p .hermes/plugins/armorhermes"
leftover "the launchd plist" "mkdir -p Library/LaunchAgents && touch Library/LaunchAgents/ai.armoriq.armorhermes.plist"
leftover "the systemd unit" "mkdir -p .config/systemd/user && touch .config/systemd/user/armorhermes.service"
leftover "--purge with product data" "mkdir -p .armoriq/armorhermes/logs" --purge
leftover "--logout" "true" --logout
