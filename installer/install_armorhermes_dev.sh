#!/usr/bin/env bash
set -euo pipefail

# Dev wrapper: the dev channel and the staging backend, then the normal installer.
export ARMORHERMES_CHANNEL=dev
export ARMORIQ_BACKEND_URL="${ARMORIQ_BACKEND_URL:-https://staging-api.armoriq.ai}"
exec bash "$(cd "$(dirname "$0")" && pwd)/install_armorhermes.sh" "$@"
