#!/usr/bin/env bash
# One-time (and safely re-runnable) setup of the production IMS host (Proxmox CT 115, Debian 13).
#
#   host-bootstrap.sh            run as root, from a checkout of this repository
#
# Does, in order, skipping whatever is already in place:
#   1. installs Docker from Debian's own packages (docker.io, plus docker-cli where it is a separate package), nginx, cron, curl, util-linux; best-effort nodejs (a root-owned /usr/bin/node for readiness-snapshot.mjs; a failure only warns); enables docker, cron and nginx
#   2. creates /srv/ims/state (1001:1001, 0750: the bind mount shared by both app slots), /srv/ims/deploy, /etc/ims (root, 0700),
#      /srv/ims/holding with a holding page, and /etc/ims/ims.env.template (a template; ims.env and cron.env are NEVER created or
#      changed here: they hold secrets and are rendered from the password manager by a separate task)
#   3. nginx: writes /etc/nginx/ims-upstream.conf ONLY if absent (never overwrites the active slot), installs the site
#      /etc/nginx/sites-available/ims on :3000, replaces the `ims-holding` site by it, runs `nginx -t`, and undoes the swap if the
#      test fails, then reloads gracefully
#   4. installs the deploy scripts to /usr/local/lib/ims-deploy (including readiness-snapshot.mjs, the root-only reader of the serving container for the readiness gate) and the ims-cron-render service + timer, and enables the timer
#
# It does NOT touch PostgreSQL (no config, no roles, no restart), OpenLiteSpeed, the firewall or the container's settings.
# GHCR: the images (ghcr.io/onetwo3d/ims, ims-migrate) are public; no `docker login` and no token are needed.
#
# Docker inside a Proxmox LXC container needs, on the Proxmox host, `features: nesting=1,keyctl=1` for CT 115 (already set). If
# `docker run` fails with an AppArmor, sysctl or cgroup permission error, see deploy/README.md "Docker in the LXC container".
#
# IMS_BOOTSTRAP_ROOT=<dir> prefixes every path below (the tests use it); leave it unset on the host.
set -euo pipefail

here="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
repo_deploy="$(dirname "$here")"
# Only the shared path definitions (IMS_CRON_LOG_DIR); this script keeps its own log/die.
# shellcheck source=lib.sh
. "$here/lib.sh"
R="${IMS_BOOTSTRAP_ROOT:-}"
log() { printf '%s\n' "bootstrap: $*" >&2; }
die() { log "ERROR: $*"; exit 1; }


[ "$(id -u)" = 0 ] || [ -n "$R" ] || die "must run as root"
[ -z "${1:-}" ] || { sed -n '2,5p' "${BASH_SOURCE[0]}"; exit 2; }
if [ -z "$R" ] && [ -r /etc/os-release ] && ! grep -q '^VERSION_ID="13"' /etc/os-release; then
  log "warning: this is not Debian 13; continuing"
fi

# chown only when we are root (always, on the host); the tests run unprivileged.
own() { [ "$(id -u)" != 0 ] || chown "$@"; }
# install a file only if the content differs (so a re-run changes nothing and reports nothing).
put() { # <src> <dest> <mode>
  if [ -f "$2" ] && cmp -s "$1" "$2"; then return 0; fi
  install -D -m "$3" "$1" "$2"; own root:root "$2"; log "wrote $2"
}

# --- 1. packages ----------------------------------------------------------------------------------------------------------------
if [ -z "$R" ] || [ -n "${IMS_BOOTSTRAP_PACKAGES:-}" ]; then
  # docker.io carries the CLI on older Debian and on Ubuntu; on Debian 13 the CLI is the separate docker-cli package. It is added
  # whenever the package exists, so it works either way (a pure `command -v docker` guard would be fooled by a stray binary).
  want=(docker.io nginx cron curl ca-certificates util-linux)
  if apt-cache show docker-cli >/dev/null 2>&1; then want+=(docker-cli); fi
  missing=()
  for pkg in "${want[@]}"; do
    dpkg -s "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    log "installing: ${missing[*]}"
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}"
  fi
  # nodejs is only for readiness-snapshot.mjs, so it is BEST-EFFORT and apart from the required packages: on a long-running host the package lists can be
  # stale (the install then fails with a 404) and the bootstrap must still install the deploy scripts, nginx and cron. Try an update, then the install;
  # any failure is a warning, and the node check below reports the outcome.
  if ! dpkg -s nodejs >/dev/null 2>&1; then
    log "installing: nodejs (best effort)"
    if ! { DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nodejs; }; then
      log "WARNING: could not install nodejs (apt-get update or install failed); readiness-snapshot.mjs stays unusable until 'apt-get update && apt-get install nodejs' succeeds as root. The rest of the bootstrap continues."
    fi
  fi
  systemctl enable --now docker cron nginx
  command -v docker >/dev/null 2>&1 || die "no 'docker' command after installing ${want[*]}: the Docker CLI package is missing (Debian 13: docker-cli)"
  docker info >/dev/null 2>&1 || die "docker is installed but 'docker info' fails; see deploy/README.md \"Docker in the LXC container\""
  # readiness-snapshot.mjs runs as ROOT, so the node that runs it must be root's: a root-owned binary with root-only ancestors. A node that exists only
  # under an ims-owned directory (nvm in ~ims) would run ims's binary as root. The nodejs package above normally provides /usr/bin/node. A failure
  # here is a WARNING, never an abort: bootstrap must always finish installing the deploy scripts, nginx and cron. It only means the readiness
  # snapshot helper has no safe interpreter on this host. The helper also checks its own interpreter at run time (an honest-misconfiguration guard only).
  # IMS_BOOTSTRAP_NODE is a test hook naming the node to check instead of /usr/bin/node (the tests run with a fake root and an unrelated node).
  if [ -z "$R" ] || [ -n "${IMS_BOOTSTRAP_NODE:-}" ]; then
    node_problem=""
    node_bin="${IMS_BOOTSTRAP_NODE:-/usr/bin/node}" # the interpreter the shebang and the docs name, not whatever is first on root's PATH
    if [ ! -e "$node_bin" ]; then
      node_problem="$node_bin does not exist"
    else
      node_walk="$(readlink -f "$node_bin")"
      while :; do
        if [ "$(stat -c %u "$node_walk")" != 0 ]; then node_problem="$node_walk is not owned by root"; break; fi
        node_mode="$(stat -c %a "$node_walk")"
        if [ $(( 8#$node_mode & 8#022 )) != 0 ]; then node_problem="$node_walk is writable by group or others"; break; fi
        [ "$node_walk" != / ] || break
        node_walk="$(dirname "$node_walk")"
      done
    fi
    if [ -n "$node_problem" ]; then
      log "WARNING: $node_problem, so readiness-snapshot.mjs must not be run as root on this host (install nodejs as root: apt-get install nodejs). The rest of the bootstrap continues."
    fi
  fi
fi

T_LOGROTATE_TMP="$(mktemp)"; trap 'rm -f "$T_LOGROTATE_TMP"' EXIT
# --- 2. directories and templates -----------------------------------------------------------------------------------------------
install -d -m 0755 "$R/srv/ims" "$R/srv/ims/deploy" "$R/srv/ims/holding"
install -d -m 0750 "$R/srv/ims/state"; own 1001:1001 "$R/srv/ims/state"
chmod 0750 "$R/srv/ims/state"
# The image creates these under /var/lib/onetwoinventory, but the bind mount hides them: preflight requires each to exist and be writable by
# uid 1001. The state directory is writable by the app container (uid 1001), so a compromised container could plant a symlink here. The
# directories are therefore created AS uid 1001 (setpriv, when root): root never creates, chmods or chowns anything below the state
# directory, so there is nothing for a symlink to redirect and no check-then-use race. A path that is a symlink or not a directory is
# refused up front for a clear error. The state directory itself is root-created and chowned above (its parent /srv/ims is root-only).
# Not recursive: existing contents are never touched. A pre-existing subdirectory owned by someone else makes the chmod fail: bootstrap stops.
as_app() { if [ "$(id -u)" = 0 ]; then setpriv --reuid=1001 --regid=1001 --clear-groups "$@"; else "$@"; fi; }
for d in backups uploads public-uploads invoice-pdfs reconciliation-pack-reports; do
  p="$R/srv/ims/state/$d"
  if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then die "$p is a symlink or not a directory; refusing to touch it. Inspect /srv/ims/state by hand"; fi
  as_app install -d -m 0750 "$p" || die "could not create $p as uid 1001"
done
install -d -m 0700 "$R/etc/ims"; own root:root "$R/etc/ims"
# The readiness snapshot's home: root-owned, 0755 and NOT sticky, so the ims account cannot create, pre-create or block anything in it
# (in the sticky world-writable /var/tmp it could leave a directory at the target name that only root could remove).
install -d -m 0755 "$R/var/lib/ims-readiness"; own root:root "$R/var/lib/ims-readiness"; chmod 0755 "$R/var/lib/ims-readiness"
# The cron log directory: cron runs the jobs as root and each job appends to ${IMS_CRON_LOG_DIR}/cron.log. Created before anything that
# installs or enables host cron, and checked writable, or bootstrap stops.
install -d -m 0750 "$R$IMS_CRON_LOG_DIR"; own root:root "$R$IMS_CRON_LOG_DIR"
probe="$R$IMS_CRON_LOG_DIR/.bootstrap-probe.$$"
{ : > "$probe"; } 2>/dev/null && rm -f "$probe" || die "$R$IMS_CRON_LOG_DIR is not writable; the cron jobs would fail before they ran"
logrotate_file="$R/etc/logrotate.d/one-two-inventory-cron"
printf '%s\n' "$IMS_CRON_LOG_DIR/cron.log {" "    weekly" "    rotate 8" "    compress" "    delaycompress" "    missingok" "    notifempty" "    copytruncate" "}" > "$T_LOGROTATE_TMP"
put "$T_LOGROTATE_TMP" "$logrotate_file" 0644
put "$repo_deploy/host/ims.env.template" "$R/etc/ims/ims.env.template" 0600
[ -f "$R/etc/ims/ims.env" ] || log "note: $R/etc/ims/ims.env and cron.env do not exist yet; they are rendered from the password manager by a separate task"
if [ ! -f "$R/srv/ims/holding/__ims_holding.html" ]; then
  printf '%s\n' '<!doctype html><title>IMS</title><p>The inventory system is not available right now. Please retry shortly.</p>' > "$R/srv/ims/holding/__ims_holding.html"
  chmod 0644 "$R/srv/ims/holding/__ims_holding.html"; log "wrote the holding page"
fi

# --- 3. nginx -------------------------------------------------------------------------------------------------------------------
nginx_dir="$R/etc/nginx"
install -d -m 0755 "$nginx_dir/sites-available" "$nginx_dir/sites-enabled"
if [ ! -e "$nginx_dir/ims-upstream.conf" ]; then
  # Placeholder: names no slot port, so nothing is "active" and the holding page answers until the first deploy.
  printf '# Managed by deploy.sh / rollback.sh. Do not edit by hand.\n# Placeholder until the first deploy.\nupstream ims_active {\n    server 127.0.0.1:3100;\n    keepalive 16;\n}\nmap $server_name $ims_slot {\n    default none;\n}\nmap $server_name $ims_maint {\n    default 0;\n}\n' > "$nginx_dir/ims-upstream.conf"
  chmod 0644 "$nginx_dir/ims-upstream.conf"; log "wrote the placeholder upstream"
fi
# The site swap is staged and reversible: the new site is written as sites-available/ims.new, the CURRENT site file and the
# enabled-link state are saved, the new file is moved into place (rename), `nginx -t` runs, and on failure the saved site file and
# links are put back exactly and `nginx -t` runs again to prove it. The live file is never edited in place; nginx is only reloaded
# after a passing test.
site="$nginx_dir/sites-available/ims"
holding_link="$nginx_dir/sites-enabled/ims-holding"
ims_link="$nginx_dir/sites-enabled/ims"
want_link="../sites-available/ims"
need_swap=0
{ [ -f "$site" ] && cmp -s "$repo_deploy/host/nginx-ims.conf" "$site"; } || need_swap=1
[ "$(readlink "$ims_link" 2>/dev/null || true)" = "$want_link" ] || need_swap=1
{ [ -e "$holding_link" ] || [ -L "$holding_link" ]; } && need_swap=1
if [ "$need_swap" = 1 ]; then
  bk="$(mktemp -d "$nginx_dir/.ims-bootstrap.XXXXXX")"
  had_site=0; [ -f "$site" ] && { had_site=1; cp -p "$site" "$bk/site"; }
  ims_link_was=""; [ -L "$ims_link" ] && ims_link_was="$(readlink "$ims_link")"
  ims_link_kind="none"; if [ -L "$ims_link" ]; then ims_link_kind="link"; elif [ -e "$ims_link" ]; then ims_link_kind="file"; cp -p "$ims_link" "$bk/ims-enabled-file"; fi
  holding_kind="none"; holding_was=""
  if [ -L "$holding_link" ]; then holding_kind="link"; holding_was="$(readlink "$holding_link")"
  elif [ -e "$holding_link" ]; then holding_kind="file"; cp -p "$holding_link" "$bk/holding-file"; fi
  restore_site() {
    if [ "$had_site" = 1 ]; then cp -p "$bk/site" "$site.restore" && mv -f "$site.restore" "$site"; else rm -f "$site"; fi
    rm -f "$ims_link"
    case "$ims_link_kind" in link) ln -s "$ims_link_was" "$ims_link" ;; file) cp -p "$bk/ims-enabled-file" "$ims_link" ;; esac
    rm -f "$holding_link"
    case "$holding_kind" in link) ln -s "$holding_was" "$holding_link" ;; file) cp -p "$bk/holding-file" "$holding_link" ;; esac
  }
  cp "$repo_deploy/host/nginx-ims.conf" "$site.new" && chmod 0644 "$site.new"
  mv -f "$site.new" "$site"; own root:root "$site"
  rm -f "$holding_link"
  ln -sfn "$want_link" "$ims_link"
  if ! nginx -t; then
    log "nginx -t rejected the new site; restoring the previous site file and links"
    restore_site
    nginx -t || die "nginx -t FAILS AFTER THE RESTORE as well; fix $nginx_dir by hand (copies are in $bk)"
    rm -rf "$bk"
    die "nginx -t failed; the previous nginx configuration is back in place and nginx was not reloaded"
  fi
  nginx -s reload
  rm -rf "$bk"
  log "installed the ims site and reloaded nginx"
fi

# --- 4. deploy scripts and the cron-render timer --------------------------------------------------------------------------------
for f in lib.sh deploy.sh rollback.sh cron-render.sh cleanup-old-slot.sh readiness-snapshot.mjs; do put "$here/$f" "$R/usr/local/lib/ims-deploy/$f" 0755; done
unit_changed=0
for f in ims-cron-render.service ims-cron-render.timer; do
  if [ ! -f "$R/etc/systemd/system/$f" ] || ! cmp -s "$repo_deploy/host/$f" "$R/etc/systemd/system/$f"; then unit_changed=1; fi
  put "$repo_deploy/host/$f" "$R/etc/systemd/system/$f" 0644
done
if [ -z "$R" ]; then
  [ "$unit_changed" = 0 ] || systemctl daemon-reload
  systemctl enable --now ims-cron-render.timer
fi

log "done. Next (not done here): install and start host clamd (deploy/README.md \"Upload malware scanning\"), render /etc/ims/ims.env and /etc/ims/cron.env (root, 0600), then /usr/local/lib/ims-deploy/deploy.sh <full-sha>"
