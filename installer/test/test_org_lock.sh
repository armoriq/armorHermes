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
cp "${ROOT}/installer/org_lock.py" "${release}/org_lock.py"
mkdir -p "${home}/.hermes"
printf 'plugins:\n  enabled:\n    - other-plugin\n' > "${home}/.hermes/config.yaml"
start_daemon "${home}" "${release}"

managed="${home}/managed"
if ! output="$(HERMES_MANAGED_DIR="${managed}" run_installer "${home}" "${fake}" "${release}" --org --org-telemetry --skip-login 2>&1)"; then
  printf '%s\n' "${output}" >&2
  exit 1
fi

config="${managed}/config.yaml"
assert_present "${config}"
assert_file_contains "- other-plugin" "${config}"
assert_file_contains "- armorhermes" "${config}"
assert_file_contains "disabled: []" "${config}"
assert_file_contains "mode: manual" "${config}"
assert_file_contains "openai_runtime: auto" "${config}"
assert_file_contains "telemetry: true" "${config}"
[[ "$(file_mode "${config}")" == "0644" ]] || fail "the managed config must be 0644, got $(file_mode "${config}")"
grep -qF "organisation lock written" <<< "${output}" || fail "expected the org lock line"
