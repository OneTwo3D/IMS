# shellcheck shell=bash
# Shared helpers for deploy.sh, rollback.sh, cron-render.sh and host-bootstrap.sh. Sourced, never executed.
#
# Every path and port below can be overridden through the environment. Production uses the defaults; the tests (deploy/tests) point them
# at a scratch directory and put stub docker/nginx/curl on PATH. Nothing here has a default that reaches outside the paths named below.

IMS_ENV_FILE="${IMS_ENV_FILE:-/etc/ims/ims.env}"
IMS_CRON_ENV_FILE="${IMS_CRON_ENV_FILE:-/etc/ims/cron.env}"
IMS_STATE_DIR="${IMS_STATE_DIR:-/srv/ims/state}"
IMS_DEPLOY_DIR="${IMS_DEPLOY_DIR:-/srv/ims/deploy}"
IMS_UPSTREAM_FILE="${IMS_UPSTREAM_FILE:-/etc/nginx/ims-upstream.conf}"
IMS_CROND_DIR="${IMS_CROND_DIR:-/etc/cron.d}"
IMS_CLAMAV_SOCKET_DIR="${IMS_CLAMAV_SOCKET_DIR:-/var/run/clamav}"
IMS_CROND_NAME="${IMS_CROND_NAME:-onetwo3d-ims}"
# The directory the rendered cron jobs append to. It MUST be the renderer's own default (DEFAULT_CRON_LOG_PATH in lib/crontab-sync.ts; a
# test compares them) and must exist and be writable by the cron user (root) BEFORE the crontab is installed: a redirection into a
# missing directory fails every job before curl runs. host-bootstrap.sh creates it; install_host_cron refuses without it.
IMS_CRON_LOG_DIR="${IMS_CRON_LOG_DIR:-/var/log/one-two-inventory}"
IMS_REGISTRY="${IMS_REGISTRY:-ghcr.io/onetwo3d}"
IMS_PLACEHOLDER_PORT="${IMS_PLACEHOLDER_PORT:-3100}"    # nothing listens here: the "no slot" upstream (bootstrap placeholder, maintenance)
IMS_BLUE_PORT="${IMS_BLUE_PORT:-3101}"
IMS_GREEN_PORT="${IMS_GREEN_PORT:-3102}"
IMS_FRONT_URL="${IMS_FRONT_URL:-http://127.0.0.1:3000}"
IMS_HC_BIN="${IMS_HC_BIN:-/usr/local/bin/o3d-hc}"
# The wrapper path the RENDERED cron lines run: it must equal HEARTBEAT_WRAPPER_PATH in lib/ops/cron-heartbeats.ts (a test greps both). Not
# overridable, unlike IMS_HC_BIN (which only wraps this script's own run). IMS_WRAPPER_TEST_ROOT prefixes it for the tests alone.
IMS_RENDERED_WRAPPER=/usr/local/bin/o3d-hc
IMS_HEALTH_TIMEOUT_S="${IMS_HEALTH_TIMEOUT_S:-120}"
IMS_HEALTH_INTERVAL_S="${IMS_HEALTH_INTERVAL_S:-2}"
IMS_FRONT_TIMEOUT_S="${IMS_FRONT_TIMEOUT_S:-30}"
IMS_UPTIME_FILE="${IMS_UPTIME_FILE:-/proc/uptime}" # the monotonic clock of the front waits; the tests point it at a fake one
IMS_DRAIN_POLL_S="${IMS_DRAIN_POLL_S:-2}"       # how often to look for nginx workers still draining
IMS_DRAIN_BOUND_S="${IMS_DRAIN_BOUND_S:-}"      # total wait; default = the site's proxy_read_timeout (600 if not found) + 15

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit "${DIE_RC:-1}"; }

require_root() {
  [ "$(id -u)" = 0 ] || [ "${IMS_DEPLOY_NO_ROOT_CHECK:-}" = 1 ] || die "must run as root"
}

# Run "$@" under the heartbeat wrapper when it is installed; otherwise just run it. Re-executes the calling script once.
# usage (top of a script):  hc_reexec <slug> "$0" "$@"
hc_reexec() {
  local slug="$1"; shift
  if [ -z "${IMS_HC_WRAPPED:-}" ] && [ -x "$IMS_HC_BIN" ]; then
    IMS_HC_WRAPPED=1 exec "$IMS_HC_BIN" "$slug" -- "$@"
  fi
  return 0
}

# --- slots ----------------------------------------------------------------------------------------------------------------------
slot_port() { case "$1" in blue) echo "$IMS_BLUE_PORT" ;; green) echo "$IMS_GREEN_PORT" ;; *) die "unknown slot $1" ;; esac; }
other_slot() { case "$1" in blue) echo green ;; green) echo blue ;; *) die "unknown slot $1" ;; esac; }
slot_name() { echo "ims-$1"; }

# The slot named by the upstream FILE (what the next nginx reload will serve). Prints blue, green or none (no file, or one that names
# neither slot port, e.g. the bootstrap placeholder). This is NOT proof of what is serving: a switch interrupted between the file write
# and the reload leaves the file ahead of the running nginx. Use serving_slot for that.
active_slot() {
  local line=""
  [ -f "$IMS_UPSTREAM_FILE" ] && line="$(grep -E '^[[:space:]]*server[[:space:]]+127\.0\.0\.1:[0-9]+' "$IMS_UPSTREAM_FILE" | head -n1 || true)"
  case "$line" in
    *"127.0.0.1:${IMS_BLUE_PORT};"*) echo blue ;;
    *"127.0.0.1:${IMS_GREEN_PORT};"*) echo green ;;
    *) echo none ;;
  esac
}

# The slot the RUNNING nginx serves from, read from the X-IMS-Slot response header that the loaded configuration adds (the upstream
# include defines the value in the same file as the upstream, so the header always matches the loaded upstream). blue, green or none;
# rc 1 when nginx does not answer or the header is missing or unrecognised.
header_slot() {
  local out value
  out="$(curl -sI --max-time 5 "${IMS_FRONT_URL}/login" 2>/dev/null)" || return 1
  value="$(printf '%s\n' "$out" | tr -d '\r' | awk -F': *' 'tolower($1) == "x-ims-slot" { print $2; exit }')"
  case "$value" in blue|green|none) printf '%s\n' "$value" ;; *) return 1 ;; esac
}

# Which slot is serving, from the running nginx. If the upstream file disagrees, a switch was interrupted after the file write but
# before the reload: the file is rolled back to what is actually serving (nginx -t, graceful reload) and the header re-read. Never
# guesses: if nginx cannot be asked, or the state cannot be reconciled, it stops.
serving_slot() {
  local hdr file i
  hdr="$(header_slot)" || { log "cannot read the X-IMS-Slot header from ${IMS_FRONT_URL}/login (is nginx up with the ims site?)"; return 1; }
  file="$(active_slot)"
  if [ "$hdr" != "$file" ]; then
    log "nginx serves '${hdr}' but ${IMS_UPSTREAM_FILE} names '${file}': an earlier switch was interrupted"
    if [ "$hdr" = none ]; then log "nothing is serving; fix ${IMS_UPSTREAM_FILE} and nginx by hand"; return 1; fi
    log "restoring the upstream file to the serving slot (${hdr})"
    switch_upstream "$(slot_port "$hdr")" || return 1
    for i in 1 2 3 4 5; do
      [ "$(header_slot || true)" = "$hdr" ] && break
      [ "$i" = 5 ] && { log "nginx does not report '${hdr}' after the restore"; return 1; }
      sleep 1
    done
  fi
  printf '%s\n' "$hdr"
}

# Refuse to remove or stop a slot nginx is serving from.
assert_not_serving() { # <slot>
  local hdr
  hdr="$(header_slot)" || { log "cannot tell whether $(slot_name "$1") is serving; not touching it"; return 1; }
  if [ "$hdr" = "$1" ]; then log "REFUSING to remove or stop $(slot_name "$1"): nginx is serving from it"; return 1; fi
}
# Failure paths stop the slot they attempted through the SAME drain logic as a successful switch (drain_and_stop_slot): after a
# switch-back, old nginx workers may still be proxying to the attempted slot. rc 0 stopped; rc 5 left running for draining workers (or
# a failed stop): "failed; cleanup pending"; rc 1 nginx serves it (or cannot be asked): MANUAL ATTENTION. The caller still fails.
stop_unless_serving() { # <slot>
  local rc=0
  drain_and_stop_slot "$1" "deploy FAILED; cleanup pending" "attempted slot" || rc=$?
  [ "$rc" != 1 ] || log "MANUAL ATTENTION: nginx serves (or may serve) $(slot_name "$1"); it is left running. Check ${IMS_FRONT_URL}/login and ${IMS_UPSTREAM_FILE} by hand; both slots may be running."
  return "$rc"
}
# --- draining the old slot ------------------------------------------------------------------------------------------------------
# After a reload, old nginx workers keep proxying their in-flight requests to the OLD slot for up to proxy_read_timeout. Those workers
# show as "nginx: worker process is shutting down". They are matched by a case prefix on each ps line (no grep/pgrep pattern whose own
# command line could match itself).
draining_workers() {
  local line
  ps -eo args= 2>/dev/null | while IFS= read -r line; do
    case "$line" in "nginx: worker process is shutting down"*) printf '%s\n' "$line" ;; esac
  done
}
drain_bound_s() { # the rendered config's proxy_read_timeout (largest value, seconds; 600 if absent) + 15
  local best=0 n unit secs
  if [ -n "$IMS_DRAIN_BOUND_S" ]; then printf '%s\n' "$IMS_DRAIN_BOUND_S"; return 0; fi
  while read -r n unit; do
    [ -n "$n" ] || continue
    secs="$n"; [ "$unit" != m ] || secs=$((n * 60))
    [ "$secs" -le "$best" ] || best="$secs"
  done < <(nginx -T 2>/dev/null | sed -nE 's/^[[:space:]]*proxy_read_timeout[[:space:]]+([0-9]+)(s|m)?[[:space:]]*;.*/\1 \2/p')
  [ "$best" -gt 0 ] || best=600
  printf '%s\n' $((best + 15))
}
# Exit code of deploy.sh / rollback.sh / cleanup-old-slot.sh when the release is live and recorded but the old slot could not be stopped
# yet because nginx workers are still draining connections to it.
EXIT_CLEANUP_PENDING=5

# Wait for the old workers to finish, then stop the old slot (kept, not removed). The new slot is already live and recorded. If workers
# are STILL draining when the bound expires, the old slot is NOT stopped: proxy_read_timeout bounds the gap between reads, not a whole
# (for example streamed) response, so killing it could cut a live download. rc 0 stopped; rc 1 nginx still serves it (refused);
# rc 5 cleanup pending (left running, or the stop failed; run cleanup-old-slot.sh later).
# Wait (bounded by drain_bound_s) until no nginx worker is shutting down. rc 0 drained; rc 5 the bound expired (DRAIN_STILL lists the
# workers, DRAIN_BOUND is the bound). The one wait used by the slot switch, the failure paths and the maintenance deploy.
wait_workers_drained() {
  local waited=0
  DRAIN_BOUND="$(drain_bound_s)"
  while :; do
    DRAIN_STILL="$(draining_workers)"
    [ -n "$DRAIN_STILL" ] || return 0
    [ "$waited" -lt "$DRAIN_BOUND" ] || return "$EXIT_CLEANUP_PENDING"
    sleep "$IMS_DRAIN_POLL_S"
    waited=$((waited + IMS_DRAIN_POLL_S))
  done
}
drain_and_stop_slot() { # <slot> [context for the log, default "deploy complete, cleanup pending"]
  local slot="$1" context="${2:-deploy complete, cleanup pending}" what="${3:-old slot}"
  wait_workers_drained || {
    log "${context}: ${what} $(slot_name "$slot") kept running for $(printf '%s\n' "$DRAIN_STILL" | grep -c .) draining nginx worker(s) after ${DRAIN_BOUND}s:"
    sed 's/^/  /' <<< "$DRAIN_STILL" >&2
    log "stop it later with: $(dirname "${BASH_SOURCE[0]}")/cleanup-old-slot.sh   (it re-checks for draining workers first)"
    return "$EXIT_CLEANUP_PENDING"
  }
  # Only stop the slot once the RUNNING nginx reports it is not serving from it.
  assert_not_serving "$slot" || return 1
  docker stop -t 30 "$(slot_name "$slot")" >/dev/null 2>&1 || true
  # A stop that failed (or did not take effect) is not success: verify, and report cleanup pending.
  if slot_running "$slot"; then
    log "${context}: $(slot_name "$slot") is still running after docker stop; stop it later with $(dirname "${BASH_SOURCE[0]}")/cleanup-old-slot.sh"
    return "$EXIT_CLEANUP_PENDING"
  fi
}
# Refuse to touch the idle slot while nginx workers may still be using it (an earlier drain ran out of time). rc 1 = refused.
assert_no_draining_workers() {
  local still
  still="$(draining_workers)"
  [ -z "$still" ] && return 0
  log "REFUSING: nginx workers are still draining connections to the previous slot, which may be the slot this run would replace:"
  sed 's/^/  /' <<< "$still" >&2
  log "wait for them to finish and run $(dirname "${BASH_SOURCE[0]}")/cleanup-old-slot.sh, then retry"
  return 1
}
# deploy/current can lag the truth after an interrupted run. Reconcile it against the slot nginx actually serves: if current names the
# OTHER slot, the served slot's container is running and its image tag is a full sha, trust the served slot (the stale current becomes
# previous). Anything else is refused with a repair hint. rc 0 when the records are consistent (or were repaired).
reconcile_state() { # <served-slot>
  local served="$1" cur cur_slot sha
  cur="$(read_state current)"; cur_slot="${cur#* }"
  [ "$cur_slot" != "$served" ] || return 0
  if [ -n "$cur" ] && [ "$served" != none ] && [ "$cur_slot" = "$(other_slot "$served")" ] && slot_running "$served"; then
    sha="$(container_image_sha "$(slot_name "$served")")"
    if [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
      log "MISMATCH: deploy/current says '${cur}' but nginx serves $(slot_name "$served") running ${sha}; trusting the served slot (an earlier run was interrupted after the switch)"
      write_atomic "${IMS_DEPLOY_DIR}/previous" "$cur" && write_atomic "${IMS_DEPLOY_DIR}/current" "${sha} ${served}"
      return $?
    fi
  fi
  log "MISMATCH: deploy/current says '${cur:-nothing}' but nginx serves '${served}', and the served slot cannot be confirmed as a running recorded release. Repair: write '<full-sha> <slot>' into ${IMS_DEPLOY_DIR}/current (and previous) for what is really running."
  return 1
}
# The release nginx really serves (sha), for the cron renderer; empty if it cannot be confirmed.
served_release_sha() {
  local served sha
  served="$(header_slot)" || return 0
  case "$served" in blue|green) ;; *) return 0 ;; esac
  slot_running "$served" || return 0
  sha="$(container_image_sha "$(slot_name "$served")")"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] && printf '%s\n' "$sha"
  return 0
}
slot_running() { [ "$(docker inspect --format '{{.State.Running}}' "$(slot_name "$1")" 2>/dev/null)" = true ]; }

# The slot containers that EXIST, in any run state (`docker ps -a`): a container made with a restart policy can be between an exit and
# its automatic restart, so "not running" is not "absent". Prints their names; rc 0 answered (empty output = none exist), rc 1 docker
# could not be asked. Three outcomes, never a failed query read as "none".
existing_slot_containers() {
  local out
  # No docker --filter: its name filter matches the name WITH docker's leading slash, so an anchored pattern silently matches nothing.
  # List every container and compare the names exactly here.
  out="$(docker ps -a --no-trunc --format '{{.Names}}' 2>/dev/null)" || return 1
  printf '%s\n' "$out" | grep -Fx -e "$(slot_name blue)" -e "$(slot_name green)" || true
}

# Is this host a genuine first install, i.e. is there NO release to protect? The status says, and HOST_RELEASE_WHY names the reason:
#   0  nginx serves no slot, no slot container exists in any state, deploy/current does not exist, and the upstream file is absent or
#      readable. The ONLY status that grants the first-install exemption.
#   1  a release is protected: nginx serves a slot, a slot container exists (running, stopped, or between a restart), or deploy/current
#      records a release
#   2  cannot tell: the upstream file or deploy/current exists but is not a readable regular file (or deploy/current is empty), or docker
#      cannot be asked. Never taken for "empty"; deploy.sh refuses at once.
# The argument is the slot the running nginx serves (serving_slot).
HOST_RELEASE_WHY=""  # read by deploy.sh
# shellcheck disable=SC2034
host_has_no_release() { # <serving slot>
  local f state names
  if [ "$1" != none ]; then HOST_RELEASE_WHY="nginx is serving the $1 slot"; return 1; fi
  for f in "$IMS_UPSTREAM_FILE" "${IMS_DEPLOY_DIR}/current"; do
    if [ -e "$f" ] || [ -L "$f" ]; then
      { [ -f "$f" ] && [ -r "$f" ]; } || { HOST_RELEASE_WHY="$f exists but is not a readable file"; return 2; }
    fi
  done
  if [ -e "${IMS_DEPLOY_DIR}/current" ]; then
    state="$(head -n1 "${IMS_DEPLOY_DIR}/current" 2>/dev/null)" || { HOST_RELEASE_WHY="${IMS_DEPLOY_DIR}/current cannot be read"; return 2; }
    [ -n "${state//[[:space:]]/}" ] || { HOST_RELEASE_WHY="${IMS_DEPLOY_DIR}/current is empty"; return 2; }
    HOST_RELEASE_WHY="${IMS_DEPLOY_DIR}/current records a release (${state})"; return 1
  fi
  names="$(existing_slot_containers)" || { HOST_RELEASE_WHY="docker could not list the slot containers"; return 2; }
  if [ -n "$names" ]; then HOST_RELEASE_WHY="slot container(s) exist: $(tr '\n' ' ' <<< "$names")"; return 1; fi
  HOST_RELEASE_WHY="no slot is served, no slot container exists and no release is recorded"
  return 0
}

# --- images / containers --------------------------------------------------------------------------------------------------------
runtime_image() { echo "${IMS_REGISTRY}/ims:$1"; }
migrate_image() { echo "${IMS_REGISTRY}/ims-migrate:$1"; }

require_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]] || die "expected a full 40-character lowercase commit sha, got: $1"; }

container_exists() { docker inspect "$1" >/dev/null 2>&1; }
container_image_sha() { # <container> -> the sha tag of its image, empty if it does not exist
  local image
  image="$(docker inspect --format '{{.Config.Image}}' "$1" 2>/dev/null)" || return 0
  printf '%s\n' "${image##*:}"
}

# Start the runtime image in a slot. The state directory is a host bind mount shared by both slots (never an anonymous volume). Both
# slots use the host network so they reach Postgres on 127.0.0.1; PORT/HOSTNAME make each listen on its own loopback port. The env
# file is passed with --env-file, never on the command line.
run_slot() { # <slot> <sha>
  local slot="$1" sha="$2" name
  name="$(slot_name "$slot")"
  assert_not_serving "$slot" || return 1
  assert_no_draining_workers || return 1
  docker rm -f "$name" >/dev/null 2>&1 || true
  # Host clamd socket directory (read-only), only on hosts that run clamd, so a host without it still deploys. Connecting to a unix
  # socket works through a read-only mount. See deploy/README.md, "Upload malware scanning".
  local -a clamav_mount=()
  [ -d "$IMS_CLAMAV_SOCKET_DIR" ] && clamav_mount=(-v "${IMS_CLAMAV_SOCKET_DIR}:/var/run/clamav:ro")
  docker run -d --name "$name" --restart unless-stopped --network host \
    --env-file "$IMS_ENV_FILE" \
    -e "PORT=$(slot_port "$slot")" -e HOSTNAME=127.0.0.1 -e PRODUCER_HOLD_ENFORCED_DESTINATIONS=all \
    -e IMS_SCHEDULER_CRONTAB_FILE="/host-cron.d/${IMS_CROND_NAME}" -e IMS_SCHEDULER_CRONTAB_FORMAT=cron.d \
    -v "${IMS_STATE_DIR}:/var/lib/onetwoinventory" \
    -v "${IMS_CROND_DIR}:/host-cron.d:ro" \
    ${clamav_mount[@]+"${clamav_mount[@]}"} \
    "$(runtime_image "$sha")" >/dev/null
}

# Upload scanner probe, run against a freshly started slot BEFORE nginx is switched to it. The mode is read from the RUNNING container
# (what the app will really use), not from the env file. A mode that cannot be read fails the probe; unset or empty means disabled, as in the
# app (lib/security/file-scan.ts). Only mode `command` is probed: the container runs the configured argv
# (FILE_SCAN_COMMAND_ARGV, {file} replaced) on a small clean temp file and must see exit 0. A missing clamd socket directory, a socket the
# container user cannot connect to, or a missing scanner binary all fail here instead of surfacing as 503s on upload. Only the exit
# status or the reason is logged, never env values or scanner output. The legacy FILE_SCAN_COMMAND string form is not probed: it is refused
# with a message so the probe can never pass silently.
SCANNER_PROBE_JS="$(cat <<'EOF'
const cp = require("child_process"), fs = require("fs"), os = require("os"), path = require("path");
const raw = process.env.FILE_SCAN_COMMAND_ARGV;
const bail = (m) => { console.error(m); process.exit(2); };
if (!raw || !raw.trim()) bail(process.env.FILE_SCAN_COMMAND ? "only the FILE_SCAN_COMMAND string form is set; the deploy probe needs FILE_SCAN_COMMAND_ARGV" : "FILE_SCAN_COMMAND_ARGV is not set");
let argv;
try { argv = JSON.parse(raw); } catch { bail("FILE_SCAN_COMMAND_ARGV is not valid JSON"); }
if (!Array.isArray(argv) || argv.length === 0 || argv.some((v) => typeof v !== "string")) bail("FILE_SCAN_COMMAND_ARGV is not a non-empty JSON array of strings");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanprobe-"));
const file = path.join(dir, "probe.txt");
fs.writeFileSync(file, "ims deploy scanner probe\n", { mode: 0o644 });
const cmd = argv.map((v) => v.replace("{file}", file));
if (!argv.some((v) => v.includes("{file}"))) cmd.push(file);
// The same rule as scanTimeoutMs in lib/security/file-scan.ts.
const configured = Number.parseInt(String(process.env.FILE_SCAN_TIMEOUT_MS ?? ""), 10);
const timeout = Number.isFinite(configured) && configured > 0 ? configured : 30000;
const r = cp.spawnSync(cmd[0], cmd.slice(1), { timeout, stdio: "ignore" });
fs.rmSync(dir, { recursive: true, force: true });
const why = r.error ? (r.error.code || "error") : (r.signal ? "signal " + r.signal : "exit status " + r.status);
console.error("scanner probe: " + why);
process.exit(!r.error && !r.signal && r.status === 0 ? 0 : 1);
EOF
)"
scanner_probe() { # <container>
  local c="$1" mode
  # The "mode=" prefix tells a variable that is unset from a container that could not be asked.
  mode="$(docker exec "$c" node -e 'process.stdout.write("mode=" + String(process.env.FILE_SCAN_MODE ?? "").trim().toLowerCase())')" || mode=""
  case "$mode" in
    mode=command) ;;
    mode=*) return 0 ;;
    *) log "could not read FILE_SCAN_MODE from ${c}: failing the scanner probe (whether or not scanning is enabled)"; return 1 ;;
  esac
  log "FILE_SCAN_MODE=command: probing the upload scanner in ${c} before switching traffic"
  docker exec "$c" node -e "$SCANNER_PROBE_JS" >&2
}

http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" 2>/dev/null || true; }

wait_http_200() { # <url> <timeout-s>
  local url="$1" timeout="$2" waited=0 code
  while :; do
    code="$(http_code "$url")"
    [ "$code" = 200 ] && return 0
    [ "$waited" -ge "$timeout" ] && { log "no HTTP 200 from $url within ${timeout}s (last: ${code:-none})"; return 1; }
    sleep "$IMS_HEALTH_INTERVAL_S"
    waited=$((waited + IMS_HEALTH_INTERVAL_S))
  done
}

# Wait until the RUNNING nginx answers 200 on /login AND that same response carries X-IMS-Slot: <slot>, bounded by <timeout-s>. A bare 200
# proves nothing right after a switch: `nginx -s reload` returns at once, and until the new workers take over the old ones still answer
# (proxying to the OLD slot, which is up: 200, old header). The status and the header are read from ONE GET response, so workers of two
# generations cannot be mixed into a false pass. If nginx never serves <slot> this returns 1.
front_probe() { # [max-time-s] prints "<status> <slot-header>" of one GET of /login; rc 1 when nginx does not answer
  local out code value
  out="$(curl -s -D - -o /dev/null --max-time "${1:-5}" "${IMS_FRONT_URL}/login" 2>/dev/null)" || return 1
  out="$(printf '%s\n' "$out" | tr -d '\r')"
  code="$(printf '%s\n' "$out" | awk '/^HTTP\// { print $2; exit }')"
  value="$(printf '%s\n' "$out" | awk -F': *' 'tolower($1) == "x-ims-slot" { print $2; exit }')"
  printf '%s %s\n' "${code:-none}" "${value:-none}"
}
now_cs() { local up; read -r up _ < "$IMS_UPTIME_FILE"; echo "$((10#${up/./}))"; } # monotonic, in 1/100 s
seconds_of_cs() { printf '%d.%02d\n' "$(($1 / 100))" "$(($1 % 100))"; }
# Poll /login until it gives <wanted>, within <timeout-s> of ELAPSED time: the probes count, not only the sleeps between them. Each probe gets
# the time that is left (at most 5 s, at least 1 s), and the last sleep is shortened to leave the final probe 1 s. FRONT_LAST is the last answer.
wait_front() { # <wanted> <timeout-s>
  local want="$1" deadline left cap nap
  deadline=$(($(now_cs) + $2 * 100))
  while :; do
    left=$((deadline - $(now_cs)))
    cap=$((left > 500 ? 500 : left < 100 ? 100 : left))
    FRONT_LAST="$(front_probe "$(seconds_of_cs "$cap")" || true)"
    [ "$FRONT_LAST" = "$want" ] && return 0
    left=$((deadline - $(now_cs)))
    [ "$left" -le 100 ] && return 1
    nap=$((IMS_HEALTH_INTERVAL_S * 100))
    sleep "$(seconds_of_cs "$((nap < left - 100 ? nap : left - 100))")"
  done
}
wait_front_slot() { # <slot> <timeout-s>
  local slot="$1" timeout="$2"
  wait_front "200 ${slot}" "$timeout" && return 0
  log "${IMS_FRONT_URL}/login did not serve slot '${slot}' within ${timeout}s (last: status/slot '${FRONT_LAST:-no answer}')"
  return 1
}
# Wait until the RUNNING nginx answers the maintenance 503 with slot none (the safe "nothing is served" state), bounded by <timeout-s>.
wait_front_maintenance() { wait_front "503 none" "$1"; } # <timeout-s>

# --- the env file ---------------------------------------------------------------------------------------------------------------
# env_stream: the env file as docker --env-file sees it. Go's bufio.ScanLines drops a trailing \r (CRLF files), and a UTF-8 BOM at the
# start of the file is dropped, so both are removed here; every reader of the file below goes through this one stream.
env_stream() { LC_ALL=C sed '1s/^\xEF\xBB\xBF//;s/\r$//' "$IMS_ENV_FILE"; }
# Docker trims LEADING whitespace per unicode.IsSpace, which covers more than ASCII (NBSP, em space, NEL, ...). This reader does NOT try to
# mirror that: it matches ASCII whitespace only, and check_env_file REFUSES any line whose leading run holds a non-ASCII byte (see
# env_nonascii_lead_line), so the host and docker can never read such a line differently.
ENV_LEAD_WS='^[[:space:]]*'
# env_nonascii_lead_line: prints "<lineno>" of the first line that has a non-ASCII (or control) byte right after its ASCII whitespace
# prefix, rc 0; rc 1 when there is none. Reads the whole stream (no early exit), so it is safe under pipefail.
env_nonascii_lead_line() {
  local n
  n="$(env_stream | LC_ALL=C grep -nE '^[[:space:]]*[^ -~[:space:]]' | head -n1 | cut -d: -f1 || true)"
  [ -n "$n" ] && printf '%s\n' "$n"
}
env_value() { # <NAME> -> the value of the LAST NAME=value line (docker --env-file semantics: literal text after the first '=')
  # `  NAME=1`, a BOM before the first line's NAME and a CRLF line ending are all handled by docker, so by env_stream
  # here too, or the host and the app read different settings.
  local line
  line="$(env_stream | LC_ALL=C grep -E "${ENV_LEAD_WS}$1=" | tail -n1 || true)"
  printf '%s\n' "${line#*=}"
}

# heartbeats_flag <raw>: prints on/off for 1|true|yes / 0|false|no|empty (trimmed, case-folded); rc 1 for anything else.
# Mirrors parseHeartbeatFlag in lib/ops/cron-heartbeats.ts.
heartbeats_flag() {
  local v
  # ASCII only (LC_ALL=C): the app trims ASCII whitespace too, so NBSP/BOM padding is refused by both, not accepted by one.
  v="$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  case "$v" in
    1|true|yes) echo on ;;
    0|false|no|'') echo off ;;
    *) return 1 ;;
  esac
}

producer_hold_value() { # the value, whitespace-trimmed
  local v
  v="$(env_value PRODUCER_HOLD_ENFORCED_DESTINATIONS)"
  v="${v#"${v%%[![:space:]]*}"}"
  printf '%s\n' "${v%"${v##*[![:space:]]}"}"
}
# Every environment variable that can RELEASE a connector, read from the producer seam (lib/security/outbound-write-hold-constants.ts:
# OUTBOUND_GRANT_ENV; lib/security/producer-disposition-constants.ts: PRODUCER_CUTOFF_ENV). All are environment-only: neither the grant nor
# the live-from instant is ever read from a settings row or the database (the code says so), so this list is complete for the decision.
# Enforcement = all is not enough on its own: a grant plus a live-from instant in the past makes that destination's work LIVE.
RELEASE_VARS=(WC_WRITEBACK_ALLOWED_ORIGIN MINTSOFT_WRITE_ALLOWED XERO_WRITE_ALLOWED_TENANT WC_WRITES_LIVE_FROM MINTSOFT_WRITES_LIVE_FROM XERO_WRITES_LIVE_FROM)
# The migration precheck reads public._prisma_migrations. Production and stage use the `public` schema only; a DATABASE_URL that points
# the application at another schema (?schema=, or options= which can set search_path) would make that read look at the wrong table, so
# it is refused. Per-tenant schemas are deliberately not supported by this deploy path.
check_database_url_schema() {
  local url query part
  url="$(env_value DATABASE_URL)"
  case "$url" in *\?*) query="${url#*\?}" ;; *) return 0 ;; esac
  query="${query%%#*}"
  local IFS='&'
  for part in $query; do
    case "$part" in
      schema=public) ;;
      [Ss][Cc][Hh][Ee][Mm][Aa]=*) die "DATABASE_URL sets ${part}; this deploy path supports only the public schema (the migration check reads public._prisma_migrations)" ;;
      [Oo][Pp][Tt][Ii][Oo][Nn][Ss]=*) die "DATABASE_URL sets options=, which can change the schema search path; this deploy path supports only the public schema" ;;
    esac
  done
}
check_env_file() {
  [ -f "$IMS_ENV_FILE" ] || die "$IMS_ENV_FILE does not exist"
  local mode
  mode="$(stat -c %a "$IMS_ENV_FILE")"
  case "$mode" in 600|400) ;; *) die "$IMS_ENV_FILE has mode $mode; it holds secrets and must be 0600 (root)" ;; esac
  # THE PRODUCER HOLD MUST COVER EVERY CONNECTOR. The producer seam takes a destination LIST, so a value such as `xero` would pass a
  # "non-empty" test while Mintsoft and WooCommerce keep writing. Only exactly `all` (surrounding whitespace trimmed, case-sensitive)
  # is accepted. There is deliberately NO override flag: releasing connectors belongs to the first-load plan's single enforced writer
  # switch, which will change this gate when it lands. run_slot also passes the trimmed value explicitly, so the app reads `all`.
  [ "$(producer_hold_value)" = all ] \
    || die "$IMS_ENV_FILE must set PRODUCER_HOLD_ENFORCED_DESTINATIONS=all (found: '$(producer_hold_value)'). Every connector writer stays held until the first-load plan's writer switch replaces this gate; there is no override."
  # THE INSTANCE MUST SAY WHAT IT IS. An undeclared instance fails closed in the application (production preflight fails, and the Xero
  # tenant guard treats it as non-production), so a release started without IMS_INSTANCE_ROLE would come up refusing its own connector or
  # failing its preflight. Refuse before any container is touched. The accepted values mirror INSTANCE_ROLES in lib/ops/instance-identity.ts.
  local role
  role="$(env_value IMS_INSTANCE_ROLE)"
  role="${role#"${role%%[![:space:]]*}"}"; role="${role%"${role##*[![:space:]]}"}"
  case "$(printf '%s' "$role" | tr '[:upper:]' '[:lower:]')" in
    production|stage|development|e2e) ;;
    '') die "$IMS_ENV_FILE does not set IMS_INSTANCE_ROLE. An instance that does not declare what it is fails closed. Set IMS_INSTANCE_ROLE=production (or stage | development | e2e on those instances) and retry." ;;
    *) die "$IMS_ENV_FILE sets IMS_INSTANCE_ROLE='$role', which is not a role this build knows. Set one of: production | stage | development | e2e." ;;
  esac
  local name bad stream
  bad="$(env_nonascii_lead_line)" || true
  [ -z "$bad" ] || die "$IMS_ENV_FILE line ${bad} starts with a non-ASCII or control character (for example a non-breaking space). docker --env-file trims such characters from the start of a line but this deploy cannot read them reliably; remove them."
  # Capture the stream ONCE and match it in bash itself (`[[ =~ ]]` on the variable): no pipe (grep -q exiting early would SIGPIPE sed and,
  # under pipefail, read as "not found") and no here-string either (a here-string larger than the pipe buffer is written to a temp file, and
  # when bash cannot create one the herestring fails and `if grep` read that as "not found": the gate failing open). A failure to capture,
  # or a regex error (rc 2), is a REFUSAL, never a pass.
  stream="$(env_stream)" || die "$IMS_ENV_FILE could not be read for the connector-release-variable check; nothing was checked, so the deploy is refused."
  local nl=$'\n' rc LC_ALL=C
  for name in "${RELEASE_VARS[@]}"; do
    rc=0
    [[ "${nl}${stream}" =~ ${nl}[[:space:]]*${name}= ]] || rc=$?
    case "$rc" in
      0) die "$IMS_ENV_FILE sets ${name}, which can release a connector to write. Remove it: connectors are released only by the first-load plan's writer switch, not by this deploy." ;;
      1) ;;
      *) die "$IMS_ENV_FILE could not be checked for ${name} (the match failed, rc=${rc}); the deploy is refused rather than assuming it is absent." ;;
    esac
  done
  [ -n "$(env_value DATABASE_URL)" ] || die "$IMS_ENV_FILE does not set DATABASE_URL"
  check_database_url_schema
}

# --- migrations -----------------------------------------------------------------------------------------------------------------
# "<name><TAB>expand|other" for every migration directory shipped in a migrate image. A migration is expand-only only if the FIRST line
# of its migration.sql is the comment `-- expand-only` (optionally followed by an explanation).
# shellcheck disable=SC2016  # runs in the container's shell, not here
LIST_MIGRATIONS_SCRIPT='cd /opt/prisma/prisma/migrations && for d in */; do n=${d%/}; [ -f "$n/migration.sql" ] || continue; if head -n 1 "$n/migration.sql" | grep -Eq "^-- expand-only([[:space:]].*)?$"; then m=expand; else m=other; fi; printf "%s\t%s\n" "$n" "$m"; done'
list_image_migrations() { # <sha>
  docker run --rm --entrypoint sh "$(migrate_image "$1")" -c "$LIST_MIGRATIONS_SCRIPT"
}

# Names of the migrations the database has applied (empty, rc 0, when it has no _prisma_migrations table yet: a fresh database).
# Read-only: the session is forced into a read-only transaction mode. psql runs from the RUNTIME image (it carries the PostgreSQL 17
# client) on the host network. DATABASE_URL reaches the container only through --env-file; a small node script splits it into the
# libpq environment variables (PGHOST, PGPASSWORD, ...) for the psql child, so no argument anywhere (docker run, node, psql) holds the
# URL or the password, and the host process table never shows them. (libpq does not read a URI from PGDATABASE.)
# shellcheck disable=SC2016  # JavaScript, not shell
APPLIED_JS='
const { execFileSync } = require("node:child_process");
const u = new URL(process.env.DATABASE_URL);
const env = { ...process.env, PGHOST: u.hostname.replace(/^\[|\]$/g, ""), PGPORT: u.port || "5432",
  PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.slice(1)) };
const ssl = u.searchParams.get("sslmode"); if (ssl) env.PGSSLMODE = ssl;
delete env.DATABASE_URL;
const q = (sql) => execFileSync("psql", ["-X", "-Atq", "-v", "ON_ERROR_STOP=1", "-c", sql], { env, encoding: "utf8" }).trim();
// Every reference is schema-qualified, and the session also runs with search_path=public (PGOPTIONS, set in applied_migrations), so a
// role-level or database-level search_path cannot send the read to another schema.
if (q("select to_regclass($$public.\"_prisma_migrations\"$$) is not null") === "t") {
  const rows = q("select migration_name from public.\"_prisma_migrations\" where finished_at is not null and rolled_back_at is null order by migration_name");
  if (rows) console.log(rows);
}'
# The DATABASE_URL for the migrate container only: schema=public made explicit. Without a `?schema=` Prisma's default for PostgreSQL is
# `public` (the Prisma datasource documentation; lib/db/index.ts relies on the same default), but that is not asserted here to hold
# regardless of a role's search_path, so the migrate container is told. check_database_url_schema has already refused any other schema=
# or options=, so only the absent / public cases reach this point.
migrate_database_url() {
  local url
  url="$(env_value DATABASE_URL)"
  case "$url" in
    *[?\&]schema=public|*[?\&]schema=public\&*) printf '%s\n' "$url" ;;
    *\?*) printf '%s&schema=public\n' "$url" ;;
    *) printf '%s?schema=public\n' "$url" ;;
  esac
}
# Runs the migrate image. The URL reaches the container through the environment of this command ONLY (`-e DATABASE_URL` copies it by
# name), never on a command line.
run_migrate() { # <sha>
  DATABASE_URL="$(migrate_database_url)" docker run --rm --network host --env-file "$IMS_ENV_FILE" -e DATABASE_URL "$(migrate_image "$1")"
}
applied_migrations() { # <sha of an image that carries psql and node>
  docker run --rm --network host --env-file "$IMS_ENV_FILE" -e PGOPTIONS='-c default_transaction_read_only=on -c search_path=public' \
    --entrypoint node "$(runtime_image "$1")" -e "$APPLIED_JS"
}

# The schema-compatibility rule shared by deploy.sh and rollback.sh. Prints (one per line) every APPLIED migration that the target image
# does not ship (it is "absent") and that is not verified expand-only in the marker listing (an image that does ship it). Such a
# migration may have changed the schema in a way the target's older code cannot run against. Unknown to the listing counts as unsafe.
#   absent_unsafe_migrations <applied names> <target image's migration names> <"name<TAB>expand|other" listing that carries the markers>
absent_unsafe_migrations() {
  local name
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    grep -Fxq -- "$name" <<< "$2" && continue
    grep -Fxq -- "${name}"$'\t'expand <<< "$3" || printf '%s\n' "$name"
  done <<< "$1"
}

# --- atomic file writes ---------------------------------------------------------------------------------------------------------
write_atomic() { # <path> <content>   (temp file in the same directory, then mv)
  local path="$1" tmp
  tmp="$(mktemp "$(dirname "$path")/.$(basename "$path").XXXXXX")" || return 1
  printf '%s\n' "$2" > "$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$path" || { rm -f "$tmp"; return 1; }
}

read_state() { # <current|previous> -> "<sha> <slot>" or empty
  [ -f "${IMS_DEPLOY_DIR}/$1" ] && head -n1 "${IMS_DEPLOY_DIR}/$1" || true
}

# --- nginx upstream -------------------------------------------------------------------------------------------------------------
# Atomically point nginx at the slot's port: new content goes to a temp file in the same directory and is mv'd over the include;
# `nginx -t` then validates the whole configuration, and a failure restores the previous file (also by mv) before returning 1.
# `nginx -s reload` is graceful: old workers finish their connections.
# <port>, or the word "maintenance": the placeholder port (no slot), slot `none`, and $ims_maint = 1, which the site answers with a 503 and
# Retry-After (the holding page). Leaving maintenance is an ordinary switch to a slot port, which writes $ims_maint = 0.
upstream_content() {
  local slot=none port="$1" maint=0 note=""
  if [ "$1" = maintenance ]; then port="$IMS_PLACEHOLDER_PORT"; maint=1; note="# MAINTENANCE: the site answers 503 until a slot is switched in.\n"; fi
  [ "$port" != "$IMS_BLUE_PORT" ] || slot=blue
  [ "$port" != "$IMS_GREEN_PORT" ] || slot=green
  printf '# Managed by deploy.sh / rollback.sh. Do not edit by hand.\n%bupstream ims_active {\n    server 127.0.0.1:%s;\n    keepalive 16;\n}\nmap $server_name $ims_slot {\n    default %s;\n}\nmap $server_name $ims_maint {\n    default %s;\n}\n' "$note" "$port" "$slot" "$maint"
}
restore_upstream() { # <backup-file or empty>
  if [ -n "$1" ]; then mv -f "$1" "$IMS_UPSTREAM_FILE"; else rm -f "$IMS_UPSTREAM_FILE"; fi
}
switch_upstream() { # <port|maintenance>
  local port="$1" dir backup="" tmp
  dir="$(dirname "$IMS_UPSTREAM_FILE")"
  if [ -f "$IMS_UPSTREAM_FILE" ]; then
    backup="$(mktemp "${dir}/.ims-upstream.prev.XXXXXX")" || return 1
    cp -p "$IMS_UPSTREAM_FILE" "$backup" || { rm -f "$backup"; return 1; }
  fi
  tmp="$(mktemp "${dir}/.ims-upstream.new.XXXXXX")" || { [ -z "$backup" ] || rm -f "$backup"; return 1; }
  if ! { upstream_content "$port" > "$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$IMS_UPSTREAM_FILE"; }; then
    rm -f "$tmp"; [ -z "$backup" ] || rm -f "$backup"; return 1
  fi
  if ! nginx -t >/dev/null 2>&1; then
    log "nginx -t rejected the new upstream; restoring the previous file"
    restore_upstream "$backup"
    return 1
  fi
  if ! nginx -s reload; then
    log "nginx reload failed; restoring the previous upstream"
    restore_upstream "$backup"
    nginx -s reload >/dev/null 2>&1 || true
    return 1
  fi
  [ -z "$backup" ] || rm -f "$backup"
  return 0
}

# --- host cron ------------------------------------------------------------------------------------------------------------------
# Render the managed crontab with the given release's own renderer and install it as /etc/cron.d/<name>:
#   render -> validate the START/END markers -> write the DOTTED temp file next to it (cron ignores names with a dot, so a half-written
#   file is never read) -> root:root 0644 -> `mv -f` onto the live name (atomic; a directory bind mount sees it at once).
# Only DATABASE_URL reaches the renderer (a private temp env file), not the whole secret env file.
# usage: install_host_cron <sha> [only-if-changed]      rc 0 installed or unchanged, 1 failure
install_host_cron() {
  local sha="$1" only_if_changed="${2:-}" work rendered live tmp
  work="$(mktemp -d)" || return 1
  rendered="${work}/rendered"
  if ! { [ -d "$IMS_CRON_LOG_DIR" ] && [ -w "$IMS_CRON_LOG_DIR" ]; }; then
    log "the cron log directory ${IMS_CRON_LOG_DIR} is missing or not writable; every cron job would fail before it ran. Not installing the crontab (run host-bootstrap.sh)."
    rm -rf "$work"; return 1
  fi
  live="${IMS_CROND_DIR}/${IMS_CROND_NAME}"
  ( umask 077; printf 'DATABASE_URL=%s\n' "$(env_value DATABASE_URL)" > "${work}/db.env" ) || { rm -rf "$work"; return 1; }
  # Heartbeats: the ONE switch is IMS_CRON_HEARTBEATS(=1) / IMS_CRON_HEARTBEATS_PREFIX in the host env file, which the app containers also
  # read (--env-file), so the renderer and the status reader cannot disagree.
  local hb=() hb_prefix hb_on hb_raw
  # The accepted values are the ones lib/ops/cron-heartbeats.ts parseHeartbeatFlag accepts (a test compares both); anything else refuses.
  hb_raw="$(env_value IMS_CRON_HEARTBEATS)"
  hb_on="$(heartbeats_flag "$hb_raw")" || {
    log "IMS_CRON_HEARTBEATS in ${IMS_ENV_FILE} must be one of 1, true, yes, 0, false, no (or empty), not '${hb_raw}'; crontab NOT replaced"
    rm -rf "$work"; return 1
  }
  if [ "$hb_on" = on ]; then
    if [ ! -x "${IMS_WRAPPER_TEST_ROOT:-}${IMS_RENDERED_WRAPPER}" ]; then
      log "heartbeats enabled but ${IMS_RENDERED_WRAPPER} is missing or not executable; crontab NOT replaced"
      rm -rf "$work"; return 1
    fi
    hb=(--heartbeats)
    hb_prefix="$(env_value IMS_CRON_HEARTBEATS_PREFIX | LC_ALL=C sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    if [ -n "$hb_prefix" ] && ! printf '%s' "$hb_prefix" | grep -Eq '^[a-z0-9][a-z0-9-]{0,19}-$'; then
      log "IMS_CRON_HEARTBEATS_PREFIX '${hb_prefix}' is not a valid prefix (lowercase letters, digits, hyphens, ending in a hyphen, at most 20 characters); crontab NOT replaced"
      rm -rf "$work"; return 1
    fi
    [ -z "$hb_prefix" ] || hb+=(--heartbeat-prefix "$hb_prefix")
  fi
  if ! docker run --rm --network host --env-file "${work}/db.env" --entrypoint node "$(runtime_image "$sha")" \
        /app/dist-scripts/render-managed-crontab.mjs --format cron.d --cron-user root ${hb[@]+"${hb[@]}"} \
        --base-url "$IMS_FRONT_URL" --secret-file "$IMS_CRON_ENV_FILE" --log-path "${IMS_CRON_LOG_DIR}/cron.log" > "$rendered"; then
    log "the crontab renderer failed; the installed cron file is unchanged"
    rm -rf "$work"; return 1
  fi
  if [ "$(grep -c '^# --- OTI CRON \(START\|END\) ---$' "$rendered")" != 2 ] \
     || [ "$(grep -c '^# --- OTI CRON START ---$' "$rendered")" != 1 ]; then
    log "the rendered crontab does not carry exactly one START and one END marker; not installing it"
    rm -rf "$work"; return 1
  fi
  if [ "$only_if_changed" = only-if-changed ] && [ -f "$live" ] && cmp -s "$rendered" "$live"; then
    log "host cron already matches the saved settings; nothing to do"
    rm -rf "$work"; return 0
  fi
  tmp="${IMS_CROND_DIR}/.${IMS_CROND_NAME}.new"
  if ! { cp "$rendered" "$tmp" && { [ "$(id -u)" != 0 ] || chown root:root "$tmp"; } && chmod 0644 "$tmp" && mv -f "$tmp" "$live"; }; then
    log "could not install ${live}"
    rm -f "$tmp"; rm -rf "$work"; return 1
  fi
  rm -rf "$work"
  log "installed ${live}"
}

# Serialise deploy, rollback and the cron timer on one lock (fd 9). usage: take_lock [wait-seconds]
take_lock() {
  mkdir -p "$IMS_DEPLOY_DIR"
  exec 9>"${IMS_DEPLOY_DIR}/lock"
  flock -w "${1:-0}" 9 || die "another deploy, rollback or cron render is running"
}
