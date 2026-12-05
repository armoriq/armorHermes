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
if ! "${home}/hermes-agent/venv/bin/python" -c 'import yaml' >/dev/null 2>&1; then
  echo "skip: PyYAML is not available for the Hermes venv Python"
  exit 0
fi
build_release "${release}"
mkdir -p "${home}/.hermes"
printf 'plugins:\n  enabled:\n    - other-plugin\n' > "${home}/.hermes/config.yaml"
start_daemon "${home}" "${release}"

managed="${home}/managed"
mkdir -p "${managed}"
printf 'plugins:\n  disabled:\n    - evilplugin\n' > "${managed}/config.yaml"
if ! output="$(HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${fake}" "${release}" --org --org-telemetry --skip-login 2>&1)"; then
  printf '%s\n' "${output}" >&2
  exit 1
fi

config="${managed}/config.yaml"
assert_present "${config}"
assert_file_contains "- other-plugin" "${config}"
assert_file_contains "- armorhermes" "${config}"
assert_file_contains "- evilplugin" "${config}"
assert_file_contains "mode: manual" "${config}"
assert_file_contains "openai_runtime: auto" "${config}"
assert_file_contains "telemetry: true" "${config}"
[[ "$(file_mode "${config}")" == "0644" ]] || fail "the managed config must be 0644, got $(file_mode "${config}")"
grep -qF "organisation lock written" <<< "${output}" || fail "expected the org lock line"
grep -qF "sudo -v" "${RECORD}" || fail "expected sudo -v before any root change"
if grep -E "^sudo .*python" "${RECORD}" >/dev/null; then fail "no Python may run under sudo"; fi

# A second --org without --org-telemetry is an upgrade in place and turns org telemetry off.
HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${fake}" "${release}" --org --skip-login >/dev/null 2>&1 || fail "the second --org failed"
grep -qF "telemetry: true" "${config}" && fail "org telemetry must follow the last --org"
assert_file_contains "hermes plugins install armoriq/armorHermes/armorhermes --enable --force --ref ${SHA}" "${RECORD}"

# A failed install puts the managed config and its record back exactly as they were.
before="$(cat "${config}")"
record_before="$(cat "${managed}/armorhermes-lock.json")"
stop_daemon
HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${fake}" "${release}" --org --org-telemetry --skip-login >/dev/null 2>&1 && fail "the install must fail without a service"
[[ "$(cat "${config}")" == "${before}" ]] || fail "a failed install must restore the managed config"
[[ "$(cat "${managed}/armorhermes-lock.json")" == "${record_before}" ]] || fail "a failed install must restore the lock record"

# Without sudo rights nothing is changed.
refusing=$(new_dir)
cp "${fake}"/hermes "${fake}"/launchctl "${fake}"/systemctl "${refusing}/"
make_refusing_sudo "${refusing}"
status=0
output="$(HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${refusing}" "${release}" --org --skip-login 2>&1)" || status=$?
rm -rf "${refusing}"
(( status != 0 )) || fail "--org without sudo must fail"
grep -qF "sudo is required" <<< "${output}" || fail "expected the sudo message, got: ${output}"
[[ "$(cat "${config}")" == "${before}" ]] || fail "--org without sudo must change nothing"

assert_present "${managed}/armorhermes-lock.json"

# --org-remove puts the admin's config back as it was before the first --org: the seeded enabled
# list, approvals and runtime pins go, so users control their plugins again.
output="$(HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${fake}" "${release}" --org-remove 2>&1)" || fail "--org-remove failed: ${output}"
grep -qF "removed approvals.mode" <<< "${output}" || fail "--org-remove must name what it removed, got: ${output}"
[[ "$(cat "${config}")" == "$(printf 'plugins:\n  disabled:\n  - evilplugin')" ]] || fail "--org-remove must restore the admin's config, got: $(cat "${config}")"
assert_absent "${managed}/armorhermes-lock.json"

# A lock that created the managed folder leaves nothing behind.
fresh="${home}/fresh-managed"
start_daemon "${home}" "${release}"
HERMES_MANAGED_DIR="${fresh}" run_installer "${home}" "${fake}" "${release}" --org --skip-login >/dev/null 2>&1 || fail "--org into a new folder failed"
assert_present "${fresh}/config.yaml"
HERMES_MANAGED_DIR="${fresh}" run_installer "${home}" "${fake}" "${release}" --org-remove >/dev/null 2>&1 || fail "--org-remove of a new folder failed"
assert_absent "${fresh}"

# A record left without its config is removed, not reused.
orphan="${home}/orphan-managed"
mkdir -p "${orphan}"
printf '{"version": 1}\n' > "${orphan}/armorhermes-lock.json"
HERMES_MANAGED_DIR="${orphan}" run_installer "${home}" "${fake}" "${release}" --org-remove >/dev/null 2>&1 || fail "--org-remove with only a record failed"
assert_absent "${orphan}/armorhermes-lock.json"

# A symlinked record is refused before anything is read or written.
linked="${home}/linked-managed"
mkdir -p "${linked}"
printf 'custom: 1\n' > "${linked}/config.yaml"
ln -s /etc/hosts "${linked}/armorhermes-lock.json"
status=0
output="$(HERMES_MANAGED_DIR="${linked}" run_installer "${home}" "${fake}" "${release}" --org --skip-login 2>&1)" || status=$?
(( status != 0 )) || fail "--org must refuse a symlinked record"
grep -qF "is a symlink" <<< "${output}" || fail "expected the symlink message, got: ${output}"
[[ "$(cat "${linked}/config.yaml")" == "custom: 1" ]] || fail "a refused --org must not change the config"

