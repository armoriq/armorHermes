#!/usr/bin/env bash
set -euo pipefail

# Dev wrapper: the dev channel and the staging backend, then the normal installer beside this file.
# Piped into bash there is no file beside it, so it asks for the main installer's --dev flag instead.
export ARMORHERMES_CHANNEL=dev
export ARMORIQ_BACKEND_URL="${ARMORIQ_BACKEND_URL:-https://staging-api.armoriq.ai}"
here="${BASH_SOURCE[0]:-}"
if [[ -z "${here}" || ! -f "$(dirname "${here}")/install_armorhermes.sh" ]]; then
  printf '[error] run this wrapper from a checkout, or run install_armorhermes.sh with --dev\n' >&2
  exit 2
fi
exec bash "$(cd "$(dirname "${here}")" && pwd)/install_armorhermes.sh" "$@"
