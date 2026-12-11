#!/usr/bin/env bash
# Cuts the stage host over from ims-stage-dev.service (`next dev`) to ims-stage.service (production build,
# `next start`), or back. The unit is the copy in THIS checkout's deploy/systemd/ (source of truth).
# Run as root on the stage host, from /opt/ims/onetwo3d-ims, AFTER a successful `npm run build` there:
#   sudo bash scripts/install-stage-service.sh            # dev -> production mode
#   sudo bash scripts/install-stage-service.sh --rollback # production mode -> dev (re-installs the dev unit)
# Options: --force (allow a checkout other than /opt/ims/onetwo3d-ims).
# It also writes /etc/systemd/system/ims-stage.service.d/memory.conf (MemoryHigh=3G, MemoryMax=4G) unless a
# drop-in of that name exists already. The two units share port 3000, so exactly one is ever enabled.
set -euo pipefail

EXPECTED_REPO_DIR="/opt/ims/onetwo3d-ims"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
UNIT_DIR="/etc/systemd/system"
PROD="ims-stage.service"
DEV="ims-stage-dev.service"

FORCE=no
ROLLBACK=no
for arg in "$@"; do
  case "${arg}" in
    --force) FORCE=yes ;;
    --rollback) ROLLBACK=yes ;;
    *) echo "Unknown argument: ${arg} (usage: sudo bash scripts/install-stage-service.sh [--rollback] [--force])" >&2; exit 2 ;;
  esac
done

[[ $EUID -eq 0 ]] || { echo "Run as root." >&2; exit 1; }

EXPECTED_RESOLVED="$(cd "${EXPECTED_REPO_DIR}" 2>/dev/null && pwd -P || echo "${EXPECTED_REPO_DIR}")"
if [[ "${REPO_DIR}" != "${EXPECTED_RESOLVED}" && "${FORCE}" != yes ]]; then
  echo "Refusing: this checkout is ${REPO_DIR}, not ${EXPECTED_REPO_DIR} (the tree the unit serves). Pass --force to override." >&2
  exit 1
fi

for u in "${PROD}" "${DEV}"; do
  [[ -f "${REPO_DIR}/deploy/systemd/${u}" ]] || { echo "Missing unit file: deploy/systemd/${u}" >&2; exit 1; }
  if command -v systemd-analyze >/dev/null 2>&1; then systemd-analyze verify "${REPO_DIR}/deploy/systemd/${u}"; fi
done

if [[ "${ROLLBACK}" == yes ]]; then
  systemctl disable --now "${PROD}" || true
  install -m 0644 "${REPO_DIR}/deploy/systemd/${DEV}" "${UNIT_DIR}/${DEV}"
  systemctl daemon-reload
  systemctl enable --now "${DEV}"
  echo "Rolled back: ${DEV} is serving."
  exit 0
fi

# next start refuses (and the unit's ExecStartPre fails) without a build; check first so the dev server is not stopped for nothing.
[[ -f "${REPO_DIR}/.next/BUILD_ID" ]] || { echo "No ${REPO_DIR}/.next/BUILD_ID: run the production build first (deploy/README.md)." >&2; exit 1; }
# A .next left by `next dev` has no BUILD_ID of a production build; refuse that shape too.
[[ -f "${REPO_DIR}/.next/prerender-manifest.json" ]] || { echo ".next is not a production build (no prerender-manifest.json)." >&2; exit 1; }

install -m 0644 "${REPO_DIR}/deploy/systemd/${PROD}" "${UNIT_DIR}/${PROD}"
if [[ ! -f "${UNIT_DIR}/${PROD}.d/memory.conf" ]]; then
  install -d -m 0755 "${UNIT_DIR}/${PROD}.d"
  printf '[Service]\nMemoryHigh=3G\nMemoryMax=4G\n' > "${UNIT_DIR}/${PROD}.d/memory.conf"
fi
# STAGE ONLY: drop the unit's crontab grant. Stage drives LIVE Mintsoft and its host crontab is set by hand
# (order push OFF); with the grant the in-app Scheduler (lib/crontab-reconcile.ts) could rewrite it from the
# database's schedule. An empty SupplementaryGroups= resets the list, so the spool stays unwritable, as it was
# under ims-stage-dev. Delete this drop-in only on an owner decision to let the app own the stage crontab.
install -d -m 0755 "${UNIT_DIR}/${PROD}.d"
printf '[Service]\nSupplementaryGroups=\n' > "${UNIT_DIR}/${PROD}.d/no-crontab.conf"
systemctl daemon-reload
systemctl disable --now "${DEV}" || true
systemctl enable --now "${PROD}"
echo "Cut over: ${PROD} is serving. Check: curl -sf http://127.0.0.1:3000/api/health"
