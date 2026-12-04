#!/usr/bin/env bash
set -euo pipefail

# ArmorHermes installer.
#
# Usage:
#   curl -fsSL https://armoriq.ai/install_armorhermes.sh | bash
#   bash install_armorhermes.sh [--skip-login] [--force-login] [--dev]
#
# Downloads one platform-independent release archive, checks it against the release's SHA256SUMS,
# unpacks it and runs `armorhermes-service install`, which copies the service into
# ~/.armoriq/armorhermes/bin, starts the launchd agent (macOS) or systemd user unit (Linux), pins the
# Hermes plugin with `hermes plugins install ... --ref <commit>`, verifies it and signs in.
# Re-running upgrades in place. Everything is checked before the first write: a failed step says
# "Nothing was changed."
#
# Flags:
#   --skip-login   install without signing in (the service stays in monitor mode)
#   --force-login  sign in again even when a login exists
#   --dev          use the dev channel and the staging backend
#
# Environment:
#   ARMORHERMES_CHANNEL      stable (default) or dev
#   ARMORHERMES_VERSION      release version to install, such as 0.1.0 (default: the newest)
#   ARMORHERMES_RELEASE_URL  directory URL holding the archive and SHA256SUMS, instead of GitHub
#   ARMORIQ_BACKEND_URL      backend origin (default https://api.armoriq.ai; dev staging)
#   HERMES_PYTHON            the Hermes venv Python, when it cannot be found from `hermes --version`

REPO="armoriq/armorHermes"
MIN_HERMES="0.23.5"
CHANNEL="${ARMORHERMES_CHANNEL:-stable}"
VERSION="${ARMORHERMES_VERSION:-}"
RELEASE_URL="${ARMORHERMES_RELEASE_URL:-}"
SKIP_LOGIN=0
FORCE_LOGIN=0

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
  bash install_armorhermes.sh [--skip-login] [--force-login] [--dev]

--skip-login   install without connecting ArmorIQ (monitor mode)
--force-login  sign in again even when a login exists
--dev          install the dev channel from the staging backend
HELP
}

for arg in "$@"; do
  case "${arg}" in
    --skip-login) SKIP_LOGIN=1 ;;
    --force-login) FORCE_LOGIN=1 ;;
    --dev) CHANNEL=dev ;;
    -h|--help) help; exit 0 ;;
    *) err "unknown argument: ${arg}"; exit 2 ;;
  esac
done
case "${CHANNEL}" in
  stable|dev) ;;
  *) err "ARMORHERMES_CHANNEL must be stable or dev, got ${CHANNEL}"; exit 2 ;;
esac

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

check_prerequisites() {
  section "Checking prerequisites" >&2
  command -v hermes >/dev/null 2>&1 || die "Hermes Agent is required: https://hermes.nousresearch.com"
  local hv node_bin major py
  hv="$(hermes_version)"
  version_ge "${hv}" "${MIN_HERMES}" || die "Hermes Agent ${MIN_HERMES} or later is required (found ${hv})"
  ok "Hermes Agent ${hv}" >&2

  node_bin="${ARMORHERMES_NODE:-node}"
  command -v "${node_bin}" >/dev/null 2>&1 || die "Node.js 22 or later is required; set ARMORHERMES_NODE to its path"
  major="$("${node_bin}" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [[ "${major}" =~ ^[0-9]+$ ]] && (( major >= 22 )) || die "Node.js 22 or later is required (found ${major:-unknown})"
  ok "Node.js $( "${node_bin}" -p 'process.versions.node' )" >&2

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

# Prints the directory holding the verified, unpacked release.
fetch_release() {
  command -v curl >/dev/null 2>&1 || die "curl is required"
  command -v tar >/dev/null 2>&1 || die "tar is required"
  local base archive want got
  base="$(release_base)"
  section "Preparing the release" >&2
  info "Fetching the ${CHANNEL} release" >&2
  curl -fsSL --connect-timeout 15 --max-time 60 --retry 2 "${base}/SHA256SUMS" -o "${WORK}/SHA256SUMS" \
    || die "could not download ${base}/SHA256SUMS"
  if [[ -n "${VERSION}" ]]; then
    archive="armorhermes-${VERSION#v}.tar.gz"
  else
    archive="$(awk '$2 ~ /^armorhermes-.*\.tar\.gz$/ { print $2; exit }' "${WORK}/SHA256SUMS")"
  fi
  [[ -n "${archive}" ]] || die "SHA256SUMS has no armorhermes archive"
  want="$(awk -v f="${archive}" '$2 == f || $2 == "*" f { print $1 }' "${WORK}/SHA256SUMS")"
  [[ "${want}" =~ ^[[:xdigit:]]{64}$ ]] || die "SHA256SUMS has no entry for ${archive}"
  info "Downloading ${archive}" >&2
  local progress=(-sS)
  [[ -t 2 ]] && progress=(--progress-bar)
  curl -fL --connect-timeout 15 --max-time 300 --retry 2 "${progress[@]}" "${base}/${archive}" -o "${WORK}/${archive}" \
    || die "could not download ${base}/${archive}"
  got="$(sha256 "${WORK}/${archive}")"
  [[ "${got}" == "${want}" ]] || die "checksum mismatch for ${archive}: expected ${want}, got ${got}"
  ok "Download verified (${archive})" >&2
  mkdir -p "${WORK}/bin"
  tar -xzf "${WORK}/${archive}" -C "${WORK}/bin" armorhermes-service armorhermes-service.js release.json \
    || die "could not unpack ${archive}"
  printf '%s' "${WORK}/bin"
}

main() {
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/armorhermes.XXXXXX")"
  trap 'rm -rf "${WORK}"' EXIT

  printf '\n%s%sARMORIQ%s  %sArmorHermes%s %s(%s)%s\n' "${C}" "${B}" "${N}" "${B}" "${N}" "${D}" "${CHANNEL}" "${N}"
  printf '%sIntent-based tool policies for Hermes Agent%s\n' "${D}" "${N}"

  check_prerequisites
  local bin backend args
  bin="$(fetch_release)"
  backend="${ARMORIQ_BACKEND_URL:-}"
  if [[ -z "${backend}" && "${CHANNEL}" == "dev" ]]; then backend="https://staging-api.armoriq.ai"; fi

  section "Installing" >&2
  args=(install --from "${bin}" --channel "${CHANNEL}")
  [[ -n "${backend}" ]] && args+=(--backend "${backend}")
  [[ "${SKIP_LOGIN}" -eq 1 ]] && args+=(--skip-login)
  [[ "${FORCE_LOGIN}" -eq 1 ]] && args+=(--force-login)
  # The device login polls the backend and never reads stdin, which is this script under curl | bash.
  "${bin}/armorhermes-service" "${args[@]}" </dev/null
  ok "ArmorHermes is installed"
  info "Run /armor status in a new Hermes session."
}

main "$@"
