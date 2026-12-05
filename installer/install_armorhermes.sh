#!/usr/bin/env bash
set -euo pipefail

# ArmorHermes installer.
#
# Usage:
#   curl -fsSL https://armoriq.ai/install_armorhermes.sh | bash
#   bash install_armorhermes.sh [--skip-login] [--force-login] [--dev]
#
# Downloads one platform-independent release archive, checks the release's SHA256SUMS against its
# Ed25519 signature (SHA256SUMS.sig) and the archive against SHA256SUMS, unpacks it and runs `armorhermes-service install`, which copies the service into
# ~/.armoriq/armorhermes/bin, starts the launchd agent (macOS) or systemd user unit (Linux), pins the
# Hermes plugin with `hermes plugins install ... --ref <commit>`, verifies it and signs in.
# Re-running upgrades in place. Everything is checked before the first write: a failed step says
# "Nothing was changed."
#
# Flags:
#   --skip-login    install without signing in (the service stays in monitor mode)
#   --force-login   sign in again even when a login exists
#   --dev           use the dev channel and the staging backend
#   --org           also write the root-owned organisation lock (needs sudo)
#   --org-telemetry with --org, turn telemetry on for every signed-in user
#   --uninstall     remove the service, plugin and binaries; keep the login and data
#   --purge         with --uninstall, also delete ~/.armoriq/armorhermes
#   --logout        with --uninstall, also remove the ArmorHermes login profile
#
# Environment:
#   ARMORHERMES_CHANNEL      stable (default) or dev
#   ARMORHERMES_VERSION      release version to install, such as 0.1.0 (default: the newest)
#   ARMORHERMES_RELEASE_URL  directory URL holding the archive, SHA256SUMS and SHA256SUMS.sig, instead of GitHub
#   ARMORHERMES_RELEASE_PUBKEY  with ARMORHERMES_RELEASE_URL, the PEM key that signed that release
#   ARMORHERMES_NODE         the Node.js 22+ binary, when `node` on PATH is older or missing
#   ARMORIQ_BACKEND_URL      backend origin (default https://api.armoriq.ai; dev staging)
#   HERMES_PYTHON            the Hermes venv Python, when it cannot be found from `hermes --version`

REPO="armoriq/armorHermes"
# Must match service/src/daemon/release-key.ts.
RELEASE_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAoMN5nd5st/Z7lMy7KLcFg/qqoRBykHx9hkKSFYfic+o=
-----END PUBLIC KEY-----"
NODE_BIN="${ARMORHERMES_NODE:-node}"
MIN_HERMES="0.23.5"
CHANNEL="${ARMORHERMES_CHANNEL:-stable}"
VERSION="${ARMORHERMES_VERSION:-}"
RELEASE_URL="${ARMORHERMES_RELEASE_URL:-}"
INSTALLED="${HOME}/.armoriq/armorhermes/bin/armorhermes-service"
SKIP_LOGIN=0
FORCE_LOGIN=0
ORG=0
MANAGED_DIR_EXISTED=0
MANAGED_EXISTED=0
ORG_APPLIED=0
ORG_TELEMETRY=0
DO_UNINSTALL=0
PURGE=0
LOGOUT=0

if [[ -t 1 && -z "${NO_COLOR+x}" ]]; then
  R=$'\033[1;31m' G=$'\033[32m' B=$'\033[1m' D=$'\033[0;90m' N=$'\033[0m'
  C=$'\033[38;2;0;229;204m' M=$'\033[38;2;185;112;255m'
  CHECK="✔" DOT="·" BAR="┃ "
else
  R="" G="" B="" D="" N="" C="" M=""
  CHECK="[ok]" DOT="-" BAR=""
fi
ok()   { printf "%s%s%s %s\n" "${G}" "${CHECK}" "${N}" "$*"; }
info() { printf "%s%s%s %s\n" "${D}" "${DOT}" "${N}" "$*"; }
section() { printf '\n%s%s%s%s%s\n' "${B}" "${M}" "${BAR}" "$*" "${N}"; }
err()  { printf "%s[error]%s %s\n" "${R}" "${N}" "$*" >&2; }
die()  { err "$*"; printf "%sNothing was changed.%s\n" "${R}" "${N}" >&2; exit 1; }

help() {
  cat <<'HELP'
ArmorHermes installer

Usage:
  curl -fsSL https://armoriq.ai/install_armorhermes.sh | bash
  bash install_armorhermes.sh [--skip-login] [--force-login] [--dev] [--org [--org-telemetry]]
  bash install_armorhermes.sh --uninstall [--purge] [--logout]

--skip-login    install without connecting ArmorIQ (monitor mode)
--force-login   sign in again even when a login exists
--dev           install the dev channel from the staging backend
--org           write the root-owned organisation lock (needs sudo)
--org-telemetry with --org, turn telemetry on for every signed-in user
--uninstall     remove the service, plugin and binaries; keep the login and data
--purge         with --uninstall, also delete ~/.armoriq/armorhermes
--logout        with --uninstall, also remove the ArmorHermes login profile
HELP
}

for arg in "$@"; do
  case "${arg}" in
    --skip-login) SKIP_LOGIN=1 ;;
    --force-login) FORCE_LOGIN=1 ;;
    --dev) CHANNEL=dev ;;
    --org) ORG=1 ;;
    --org-telemetry) ORG_TELEMETRY=1 ;;
    --uninstall) DO_UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    --logout) LOGOUT=1 ;;
    -h|--help) help; exit 0 ;;
    *) err "unknown argument: ${arg}"; exit 2 ;;
  esac
done
case "${CHANNEL}" in
  stable|dev) ;;
  *) err "ARMORHERMES_CHANNEL must be stable or dev, got ${CHANNEL}"; exit 2 ;;
esac
if [[ "${DO_UNINSTALL}" -eq 0 && ( "${PURGE}" -eq 1 || "${LOGOUT}" -eq 1 ) ]]; then
  err "--purge and --logout only apply with --uninstall"; exit 2
fi
if [[ "${DO_UNINSTALL}" -eq 1 && "${ORG}" -eq 1 ]]; then
  err "--org applies to an install, not --uninstall"; exit 2
fi
if [[ "${ORG_TELEMETRY}" -eq 1 && "${ORG}" -eq 0 ]]; then
  err "--org-telemetry only applies with --org"; exit 2
fi

pwd >/dev/null 2>&1 || cd "${HOME:-/}"

version_ge() {
  # $1 >= $2
  [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" == "$2" ]]
}

hermes_version() {
  local reported
  reported="$(hermes --version 2>&1 | sed -n 's/^Hermes Agent v\([0-9][^ ]*\).*/\1/p' | head -1)"
  [[ -n "${reported}" ]] || die "cannot read the Hermes Agent version from 'hermes --version'"
  printf '%s' "${reported}"
}

hermes_python() {
  local dir candidate
  if [[ -n "${HERMES_PYTHON:-}" ]]; then printf '%s' "${HERMES_PYTHON}"; return; fi
  dir="$(hermes --version 2>&1 | sed -n 's/^Install directory: //p' | head -1)"
  for candidate in \
    "${dir:+${dir}/venv/bin/python}" \
    "${HERMES_HOME:-${HOME}/.hermes}/hermes-agent/venv/bin/python" \
    "${HERMES_HOME:-${HOME}/.hermes}/venv/bin/python"; do
    [[ -n "${candidate}" && -x "${candidate}" ]] && { printf '%s' "${candidate}"; return; }
  done
  return 1
}

check_node() {
  local major
  command -v "${NODE_BIN}" >/dev/null 2>&1 || die "Node.js 22 or later is required; set ARMORHERMES_NODE to its path"
  major="$("${NODE_BIN}" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [[ "${major}" =~ ^[0-9]+$ ]] && (( major >= 22 )) || die "Node.js 22 or later is required (found ${major:-unknown})"
  ok "Node.js $( "${NODE_BIN}" -p 'process.versions.node' )" >&2
}

check_prerequisites() {
  section "Checking prerequisites" >&2
  command -v hermes >/dev/null 2>&1 || die "Hermes Agent is required: https://hermes.nousresearch.com"
  local hv py
  hv="$(hermes_version)"
  version_ge "${hv}" "${MIN_HERMES}" || die "Hermes Agent ${MIN_HERMES} or later is required (found ${hv})"
  ok "Hermes Agent ${hv}" >&2
  check_node
  py="$(hermes_python)" || die "the Hermes virtualenv Python was not found; set HERMES_PYTHON to its path"
  "${py}" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' \
    || die "the Hermes virtualenv Python 3.11 or later is required (${py})"
  ok "Hermes Python ${py}" >&2
}

release_base() {
  if [[ -n "${RELEASE_URL}" ]]; then printf '%s' "${RELEASE_URL%/}"; return; fi
  if [[ "${CHANNEL}" == "dev" ]]; then
    printf 'https://github.com/%s/releases/download/dev-latest' "${REPO}"
  elif [[ -n "${VERSION}" ]]; then
    printf 'https://github.com/%s/releases/download/v%s' "${REPO}" "${VERSION#v}"
  else
    printf 'https://github.com/%s/releases/latest/download' "${REPO}"
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "sha256sum or shasum is required to verify the download"
  fi
}

# The release key is replaced only for a release URL override (tests and local releases).
release_key() {
  if [[ -n "${RELEASE_URL}" && -n "${ARMORHERMES_RELEASE_PUBKEY:-}" ]]; then printf '%s' "${ARMORHERMES_RELEASE_PUBKEY}"
  else printf '%s' "${RELEASE_PUBLIC_KEY}"
  fi
}

# Node verifies the Ed25519 signature: it is already required, and openssl builds differ.
verify_signature() { # <file> <signature file>
  ARMORHERMES_VERIFY_KEY="$(release_key)" "${NODE_BIN}" -e '
    const { verify } = require("crypto");
    const { readFileSync } = require("fs");
    const [file, sig] = process.argv.slice(1);
    const signature = Buffer.from(readFileSync(sig, "utf8").trim(), "base64");
    process.exit(signature.length === 64 && verify(null, readFileSync(file), process.env.ARMORHERMES_VERIFY_KEY, signature) ? 0 : 1);
  ' -- "$1" "$2" 2>/dev/null
}

download() { # <url> <file> [curl args...]
  local url=$1 file=$2
  shift 2
  local proto=()
  # Only the GitHub default is pinned to https; an override may be file:// for a local release.
  [[ -z "${RELEASE_URL}" ]] && proto=(--proto '=https' --proto-redir '=https')
  curl -fL --connect-timeout 15 --retry 2 ${proto[@]+"${proto[@]}"} "$@" "${url}" -o "${file}"
}

# Prints the directory holding the verified, unpacked release.
fetch_release() {
  command -v curl >/dev/null 2>&1 || die "curl is required"
  command -v tar >/dev/null 2>&1 || die "tar is required"
  local base archive want got
  base="$(release_base)"
  section "Preparing the release" >&2
  info "Fetching the ${CHANNEL} release" >&2
  download "${base}/SHA256SUMS" "${WORK}/SHA256SUMS" -sS --max-time 60 \
    || die "could not download ${base}/SHA256SUMS"
  download "${base}/SHA256SUMS.sig" "${WORK}/SHA256SUMS.sig" -sS --max-time 60 \
    || die "could not download ${base}/SHA256SUMS.sig"
  verify_signature "${WORK}/SHA256SUMS" "${WORK}/SHA256SUMS.sig" \
    || die "SHA256SUMS does not match its release signature"
  # The signed header names the channel and tag it was signed for (service/src/daemon/release-key.ts).
  local scope_channel scope_tag
  [[ "$(sed -n 1p "${WORK}/SHA256SUMS")" == "# armorhermes release" ]] || die "SHA256SUMS has no release header"
  scope_channel="$(sed -n '2s/^# channel: //p' "${WORK}/SHA256SUMS")"
  scope_tag="$(sed -n '3s/^# tag: //p' "${WORK}/SHA256SUMS")"
  [[ "${scope_channel}" == "${CHANNEL}" ]] || die "SHA256SUMS was signed for the ${scope_channel:-unknown} channel, not ${CHANNEL}"
  if [[ "${CHANNEL}" == dev ]]; then
    [[ "${scope_tag}" == dev-latest ]] || die "SHA256SUMS was signed for ${scope_tag:-no tag}, not dev-latest"
  elif [[ -n "${VERSION}" ]]; then
    [[ "${scope_tag}" == "v${VERSION#v}" ]] || die "SHA256SUMS was signed for ${scope_tag:-no tag}, not v${VERSION#v}"
  fi
  ok "Release signature verified (${scope_tag})" >&2
  if [[ "${CHANNEL}" == dev ]]; then
    archive="$(awk '$2 ~ /^armorhermes-.*\.tar\.gz$/ { print $2; exit }' "${WORK}/SHA256SUMS")"
  else
    archive="armorhermes-${scope_tag#v}.tar.gz"
  fi
  [[ "${archive}" =~ ^armorhermes-[0-9A-Za-z.+-]+\.tar\.gz$ ]] || die "SHA256SUMS has no valid armorhermes archive name"
  want="$(awk -v f="${archive}" '$2 == f || $2 == "*" f { print tolower($1) }' "${WORK}/SHA256SUMS")"
  [[ "${want}" =~ ^[0-9a-f]{64}$ ]] || die "SHA256SUMS has no entry for ${archive}"
  info "Downloading ${archive}" >&2
  local progress=(-sS)
  [[ -t 2 ]] && progress=(--progress-bar)
  download "${base}/${archive}" "${WORK}/${archive}" --max-time 300 "${progress[@]}" \
    || die "could not download ${base}/${archive}"
  got="$(sha256 "${WORK}/${archive}" | tr 'A-F' 'a-f')"
  [[ "${got}" == "${want}" ]] || die "checksum mismatch for ${archive}: expected ${want}, got ${got}"
  ok "Download verified (${archive})" >&2
  mkdir -p "${WORK}/bin"
  tar -xzf "${WORK}/${archive}" -C "${WORK}/bin" armorhermes-service armorhermes-service.js release.json org_lock.py \
    || die "could not unpack ${archive}"
  printf '%s' "${WORK}/bin"
}

managed_dir() {
  printf '%s' "${HERMES_MANAGED_DIR:-/etc/hermes}"
}

restore_org_lock() {
  [[ "${ORG_APPLIED}" -eq 1 ]] || return 0
  local file
  file="$(managed_dir)/config.yaml"
  if [[ "${MANAGED_EXISTED}" -eq 1 ]]; then
    sudo cp "${WORK}/managed.bak" "${file}"
  else
    sudo rm -f "${file}"
  fi
  if [[ "${MANAGED_DIR_EXISTED}" -eq 0 ]]; then sudo rmdir "$(managed_dir)" 2>/dev/null || true; fi
  ORG_APPLIED=0
}

apply_org_lock() {
  local py file args
  command -v sudo >/dev/null 2>&1 || die "sudo is required for --org"
  py="$(hermes_python)" || die "the Hermes virtualenv Python was not found; set HERMES_PYTHON to its path"
  file="$(managed_dir)/config.yaml"
  section "Locking it on for the organisation" >&2
  sudo test -d "$(managed_dir)" && MANAGED_DIR_EXISTED=1
  if sudo test -f "${file}"; then
    sudo cp "${file}" "${WORK}/managed.bak"
    MANAGED_EXISTED=1
  fi
  args=(apply --managed-dir "$(managed_dir)" --user-config "${HERMES_HOME:-${HOME}/.hermes}/config.yaml")
  [[ "${ORG_TELEMETRY}" -eq 1 ]] && args+=(--telemetry)
  if ! sudo "${py}" "${WORK}/bin/org_lock.py" "${args[@]}"; then
    restore_org_lock
    die "the organisation lock could not be applied"
  fi
  ORG_APPLIED=1
  ok "organisation lock written to ${file}" >&2
}

main_uninstall() {
  section "Uninstalling" >&2
  check_node
  local bin args
  if [[ -x "${INSTALLED}" ]]; then
    bin="${INSTALLED}"
  else
    bin="$(fetch_release)/armorhermes-service"
  fi
  args=(uninstall)
  [[ "${PURGE}" -eq 1 ]] && args+=(--purge)
  [[ "${LOGOUT}" -eq 1 ]] && args+=(--logout)
  "${bin}" "${args[@]}" </dev/null
}

main() {
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/armorhermes.XXXXXX")"
  trap 'rm -rf "${WORK}"' EXIT

  if [[ "${DO_UNINSTALL}" -eq 1 ]]; then main_uninstall; return; fi

  printf '\n%s%sARMORIQ%s  %sArmorHermes%s %s(%s)%s\n' "${C}" "${B}" "${N}" "${B}" "${N}" "${D}" "${CHANNEL}" "${N}"
  printf '%sIntent-based tool policies for Hermes Agent%s\n' "${D}" "${N}"

  check_prerequisites
  local bin backend args
  bin="$(fetch_release)"
  backend="${ARMORIQ_BACKEND_URL:-}"
  if [[ -z "${backend}" && "${CHANNEL}" == "dev" ]]; then backend="https://staging-api.armoriq.ai"; fi

  if [[ "${ORG}" -eq 1 ]]; then apply_org_lock; fi

  section "Installing" >&2
  args=(install --from "${bin}" --channel "${CHANNEL}")
  [[ -n "${backend}" ]] && args+=(--backend "${backend}")
  [[ "${SKIP_LOGIN}" -eq 1 ]] && args+=(--skip-login)
  [[ "${FORCE_LOGIN}" -eq 1 ]] && args+=(--force-login)
  # The device login polls the backend and never reads stdin, which is this script under curl | bash.
  if ! "${bin}/armorhermes-service" "${args[@]}" </dev/null; then
    if [[ "${ORG}" -eq 1 ]]; then restore_org_lock; fi
    exit 1
  fi
  ok "ArmorHermes is installed"
  info "Run /armor status in a new Hermes session."
}

main "$@"
