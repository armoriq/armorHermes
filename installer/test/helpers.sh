#!/usr/bin/env bash
# Shared fixtures for the installer shell tests. Never touches the real ~/.hermes, ~/.armoriq,
# launchd or systemd: every path is under a temp HOME and every system tool is a fake on PATH.
set -euo pipefail

HELPERS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${HELPERS_DIR}/../.." && pwd)"
SHA="0123456789abcdef0123456789abcdef01234567"
# Nothing from the developer's shell may pick another Hermes, Node, channel, version or managed dir;
# a test sets what it needs on the run_installer line.
unset HERMES_HOME HERMES_MANAGED_DIR HERMES_PYTHON ARMORHERMES_NODE ARMORHERMES_CHANNEL ARMORHERMES_VERSION
DAEMON_PID=""

new_home() { mktemp -d "${TMPDIR:-/tmp}/armorhermes-home.XXXXXX"; }
new_dir() { mktemp -d "${TMPDIR:-/tmp}/armorhermes-test.XXXXXX"; }

# Each test release is signed with its own throwaway key, kept beside it; the installer only accepts
# that key together with ARMORHERMES_RELEASE_URL.
sign_release() { # <out> [channel tag]: re-signing without them keeps the release's first scope
  local out=$1
  if [[ $# -ge 3 ]]; then printf '%s %s\n' "$2" "$3" > "${out}/.test-scope"; fi
  local channel tag
  read -r channel tag < "${out}/.test-scope"
  if [[ ! -f "${out}/.test-key.pem" ]]; then
    ( cd "${out}" && bun -e 'const c=require("crypto"),f=require("fs");const k=c.generateKeyPairSync("ed25519");f.writeFileSync(".test-key.pem",k.privateKey.export({type:"pkcs8",format:"pem"}));f.writeFileSync(".test-key.pub",k.publicKey.export({type:"spki",format:"pem"}))' )
  fi
  ( cd "${ROOT}/service" && ARMORHERMES_RELEASE_SIGNING_KEY="$(cat "${out}/.test-key.pem")" \
    bun scripts/sign-release.ts --dir "${out}" --channel "${channel}" --tag "${tag}" >/dev/null )
}

build_release() { # <out> [version] [plugin-sha] [channel]
  local out=$1 version=${2:-0.1.0} sha=${3:-${SHA}} channel=${4:-stable} tag
  ( cd "${ROOT}/service" && bun scripts/build-release.ts --version "${version}" --plugin-sha "${sha}" --out "${out}" >/dev/null )
  tag="v${version}"
  [[ "${channel}" == dev ]] && tag=dev-latest
  sign_release "${out}" "${channel}" "${tag}"
}

make_fake_tools() { # <fake bin dir> <home>
  local fake=$1 home=$2 py
  mkdir -p "${fake}" "${home}/hermes-agent/venv/bin"
  # The org-lock script needs PyYAML. Prefer a Python that has it; otherwise the shell test skips.
  if python3 -c 'import yaml' >/dev/null 2>&1; then
    py="$(command -v python3)"
  elif [[ -x "${HOME}/.hermes/hermes-agent/venv/bin/python" ]] && "${HOME}/.hermes/hermes-agent/venv/bin/python" -c 'import yaml' >/dev/null 2>&1; then
    py="${HOME}/.hermes/hermes-agent/venv/bin/python"
  else
    py="$(command -v python3)"
  fi
  ln -sf "${py}" "${home}/hermes-agent/venv/bin/python"
  cat > "${fake}/hermes" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "--version" ]]; then
  printf 'Hermes Agent v%s (2026.9.24) · stable · local test\n' "${FAKE_HERMES_VERSION:-0.23.5}"
  printf 'Install directory: %s\n' "${FAKE_HERMES_DIR:?}"
  exit 0
fi
printf 'hermes %s\n' "$*" >> "${RECORD:?}"
# Like Hermes: a plain install refuses a plugin that is already there; remove takes it out.
plugin="${HOME}/.hermes/plugins/armorhermes"
if [[ "${1:-} ${2:-}" == "plugins install" ]]; then
  if [[ -d "${plugin}" && " $* " != *" --force "* ]]; then
    echo "Plugin 'armorhermes' already exists. Use force reinstall" >&2
    exit 1
  fi
  mkdir -p "${plugin}"
elif [[ "${1:-} ${2:-}" == "plugins remove" ]]; then
  [[ -d "${plugin}" ]] || { echo "not installed" >&2; exit 1; }
  rm -rf "${plugin}"
fi
exit 0
SH
  cat > "${fake}/launchctl" <<'SH'
#!/usr/bin/env bash
printf 'launchctl %s\n' "$*" >> "${RECORD:?}"
exit 0
SH
  cat > "${fake}/systemctl" <<'SH'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "${RECORD:?}"
exit 0
SH
  chmod +x "${fake}/hermes" "${fake}/launchctl" "${fake}/systemctl"
}

make_old_node() { # <fake bin dir>
  cat > "$1/node" <<'SH'
#!/usr/bin/env bash
if [[ "${1:-}" == "-p" ]]; then printf '21\n'; exit 0; fi
exit 1
SH
  chmod +x "$1/node"
}

# The tests never run the real sudo: it would change the real /etc/hermes. The fake runs the command
# as the current user against a temp HERMES_MANAGED_DIR, and drops install's -o/-g (only root can chown).
make_fake_sudo() { # <fake bin dir>
  cat > "$1/sudo" <<'SH'
#!/usr/bin/env bash
printf 'sudo %s\n' "$*" >> "${RECORD:-/dev/null}"
[[ "${1:-}" == "-v" ]] && exit 0
if [[ "${1:-}" == install ]]; then
  shift
  args=()
  while (( $# )); do
    case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
  done
  exec install "${args[@]}"
fi
exec "$@"
SH
  chmod +x "$1/sudo"
}

# A sudo that is there but refuses, like a user who is not an admin.
make_refusing_sudo() { # <fake bin dir>
  printf '#!/usr/bin/env bash\necho "not in the sudoers file" >&2\nexit 1\n' > "$1/sudo"
  chmod +x "$1/sudo"
}

file_mode() { # <file>
  python3 -c 'import os,stat,sys; print(format(stat.S_IMODE(os.stat(sys.argv[1]).st_mode), "04o"))' "$1"
}

start_daemon() { # <home> <release dir>
  local home=$1 release=$2
  mkdir -p "${home}/support"
  tar -xzf "${release}"/armorhermes-*.tar.gz -C "${home}/support"
  env -u ARMORHERMES_SOCKET -u ARMORIQ_BACKEND_URL -u ARMORIQ_API_KEY \
    HOME="${home}" "${home}/support/armorhermes-service" >"${home}/daemon.log" 2>&1 &
  DAEMON_PID=$!
  local i
  for i in $(seq 1 200); do
    [[ -S "${home}/.armoriq/armorhermes/daemon.sock" ]] && return 0
    sleep 0.05
  done
  kill "${DAEMON_PID}" 2>/dev/null || true
  cat "${home}/daemon.log" >&2 || true
  return 1
}

stop_daemon() {
  if [[ -n "${DAEMON_PID}" ]]; then kill "${DAEMON_PID}" 2>/dev/null || true; wait "${DAEMON_PID}" 2>/dev/null || true; DAEMON_PID=""; fi
}

# The managed dir is a folder in the temp HOME unless a test sets one, so the real /etc/hermes is
# never read.
run_installer() { # <home> <fake bin> <release> [args...]
  local home=$1 fake=$2 release=$3
  shift 3
  env -u ARMORHERMES_SOCKET -u ARMORIQ_BACKEND_URL \
    HERMES_MANAGED_DIR="${HERMES_MANAGED_DIR:-${home}/no-managed}" \
    PATH="${fake}:${PATH}" HOME="${home}" RECORD="${RECORD}" FAKE_HERMES_DIR="${home}/hermes-agent" \
    ARMORHERMES_RELEASE_URL="file://${release}" ARMORHERMES_RELEASE_PUBKEY="$(cat "${release}/.test-key.pub")" \
    bash "${ROOT}/installer/install_armorhermes.sh" "$@"
}

run_dev_installer() { # <home> <fake bin> <release> [args...]
  local home=$1 fake=$2 release=$3
  shift 3
  env -u ARMORHERMES_SOCKET -u ARMORIQ_BACKEND_URL -u ARMORHERMES_CHANNEL \
    HERMES_MANAGED_DIR="${HERMES_MANAGED_DIR:-${home}/no-managed}" \
    PATH="${fake}:${PATH}" HOME="${home}" RECORD="${RECORD}" FAKE_HERMES_DIR="${home}/hermes-agent" \
    ARMORHERMES_RELEASE_URL="file://${release}" ARMORHERMES_RELEASE_PUBKEY="$(cat "${release}/.test-key.pub")" \
    bash "${ROOT}/installer/install_armorhermes_dev.sh" "$@"
}

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

assert_contains() { grep -qF -- "$1" "$2" || fail "expected '$1' in $2"; }
assert_absent() { [[ ! -e "$1" ]] || fail "expected $1 to be absent"; }
assert_present() { [[ -e "$1" ]] || fail "expected $1"; }
assert_file_contains() { grep -qF -- "$1" "$2" || fail "expected '$1' in $2"; }

assert_order() { # <file> <first> <second>
  local first second
  first=$(grep -nF -- "$2" "$1" | head -1 | cut -d: -f1)
  second=$(grep -nF -- "$3" "$1" | head -1 | cut -d: -f1)
  [[ -n "${first}" && -n "${second}" ]] || fail "missing '$2' or '$3' in $1"
  (( first < second )) || fail "expected '$2' (line ${first}) before '$3' (line ${second})"
}

# The call that (re)starts the service on this OS.
service_start_call() {
  case "$(uname -s)" in
    Darwin) printf 'launchctl bootstrap' ;;
    *) printf 'systemctl --user restart' ;;
  esac
}

service_unit_file() { # <home>
  case "$(uname -s)" in
    Darwin) printf '%s/Library/LaunchAgents/ai.armoriq.armorhermes.plist' "$1" ;;
    Linux) printf '%s/.config/systemd/user/armorhermes.service' "$1" ;;
    *) return 1 ;;
  esac
}
