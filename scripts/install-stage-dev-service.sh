#!/usr/bin/env bash
# Installs the stage host's ims-stage-dev.service (hardened `next dev`, User=ims, /opt/ims/onetwo3d-ims) from the copy in
# THIS checkout's deploy/systemd/, which is the source of truth for the unit: verifies it, installs it, enables it and
# restarts the service (so a changed unit takes effect even while the service is running).
# Run as root on the stage host: sudo bash scripts/install-stage-dev-service.sh [--force]
# It refuses a checkout other than /opt/ims/onetwo3d-ims (the tree the unit serves) unless --force is given.
set -euo pipefail

SERVICE_NAME="ims-stage-dev.service"
EXPECTED_REPO_DIR="/opt/ims/onetwo3d-ims"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SOURCE_UNIT="${REPO_DIR}/deploy/systemd/${SERVICE_NAME}"
TARGET_UNIT="/etc/systemd/system/${SERVICE_NAME}"

FORCE=no
for arg in "$@"; do
  case "${arg}" in
    --force) FORCE=yes ;;
    *) echo "Unknown argument: ${arg} (usage: sudo bash scripts/install-stage-dev-service.sh [--force])" >&2; exit 2 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Run as root: sudo bash scripts/install-stage-dev-service.sh" >&2
  exit 1
fi

EXPECTED_RESOLVED="$(cd "${EXPECTED_REPO_DIR}" 2>/dev/null && pwd -P || echo "${EXPECTED_REPO_DIR}")"
if [[ "${REPO_DIR}" != "${EXPECTED_RESOLVED}" && "${FORCE}" != yes ]]; then
  echo "Refusing: this checkout is ${REPO_DIR}, not ${EXPECTED_REPO_DIR} (the tree the unit serves). Run it from that tree, or pass --force." >&2
  exit 1
fi

if [[ ! -f "${SOURCE_UNIT}" ]]; then
  echo "Missing unit file: ${SOURCE_UNIT}" >&2
  exit 1
fi

if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze verify "${SOURCE_UNIT}"
fi

install -m 0644 "${SOURCE_UNIT}" "${TARGET_UNIT}"
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"
