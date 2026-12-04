#!/usr/bin/env bash
# =============================================================================
# onetwoInventory — Update / Redeploy Script
# =============================================================================
# Run as root on the production server to update to the latest version.
#
# DEPLOY ORDER (o3d-2sm1.1):
#
#   build -> validate -> STOP AND DRAIN EVERY WRITER -> migrate -> verify -> start
#
# This script used to migrate first and build second, which left the OLD version
# serving the MIGRATED schema for the whole length of a build. Every safety argument
# of the form "the new code is what writes to the new column" is false for that
# window, and two migrations measured what it costs: one where the old binary's retry
# CLEARS the accounting invariant's only bound (unrecoverable), and one where the old
# binary OVERWRITES an already-stamped row (neither repairable nor detectable — the
# migration's own verification queries return zero while the damage stands).
#
# That second case is why quiescence cannot be a post-hoc check. Verification catches
# an old binary that CREATED rows; nothing catches one that OVERWROTE them. Stopping
# the writer first is the only defence.
#
# WRITERS, and "drained" means STOPPED, not idle:
#   1. the service                  (systemctl stop, before anything migrates)
#   2. the cron entries             (crontab -u $APP_USER — the easy ones to forget:
#                                    nothing runs between ticks, but each tick drives
#                                    a queue worker. Fenced, then restored verbatim.)
#   3. anything else still attached (CONNECT is revoked from the application role for
#                                    the window, and scripts/check-db-writers.mjs then
#                                    asks Postgres, so a writer nobody enumerated
#                                    still blocks the migration)
#
# ON A POST-STOP FAILURE THE OLD VERSION STAYS DOWN. Restarting it against a migrated
# schema is the window this order exists to close. Fix and re-run — every step is
# idempotent and a re-run adopts the fence.
#
# THE THREE FENCES, AND WHEN EACH IS ESTABLISHED (o3d-2sm1.2).
#
#   1. THE REBOOT FENCE — a systemd drop-in carrying `AssertPathExists=!<marker>`,
#      installed and VERIFIED BEFORE the migration starts, not from the exit trap. A
#      fence that only exists if the script lives long enough to install it is not a
#      fence: power loss or a SIGKILL during the migration skips the trap entirely and
#      the predecessor comes back on the next boot against a migrated schema. It is a
#      drop-in rather than `systemctl mask` because masking symlinks the unit NAME to
#      /dev/null under /etc/systemd/system, which fails outright for a unit whose own
#      file lives there — and `mask --runtime` is erased by the very reboot it is meant
#      to survive. Installation is checked against `systemctl show -p DropInPaths`;
#      an unverifiable fence fails the deploy before anything is stopped.
#
#   2. THE CRON FENCE — the whole crontab commented out, backed up verbatim once, and
#      restored only after the new version answers its health check.
#
#   3. THE CONNECTION FENCE — CONNECT revoked from the application role and from PUBLIC
#      for the length of the window (scripts/fence-db-connections.mjs), so the drain is continuous
#      rather than a snapshot that anything can connect after. It needs a privileged
#      connection of its own (DEPLOY_ADMIN_DATABASE_URL), AND IT IS MANDATORY
#      (o3d-2sm1.4, Codex r3 HIGH). Round 2 warned on exit 3 — "CONNECT was not revoked" —
#      and carried on with the point-in-time probe, which repeats the mistake the probe
#      itself was: anything may attach after the snapshot. A fence you know is absent is
#      not a degraded fence, it is no fence, so exit 3 now ABORTS. Whether the variable is
#      set at all is checked in the VALIDATE phase, while the old version is still up and
#      a refusal costs nothing.
#
#      WHEN IT IS RELEASED, AND WHEN IT IS DELIBERATELY HELD (o3d-2sm1.3, Codex r2
#      CRITICAL). Releasing it from the exit trap unconditionally — which is what the
#      previous round did — let the application reconnect to a database whose schema was
#      in an unknown state after a failed or interrupted migration or a failed
#      verification. The distinction is whether the schema was TOUCHED:
#
#        * a failure before `prisma migrate deploy` was invoked RELEASES the fence,
#          because a revoke nobody undoes is an application that cannot reach its
#          database and nothing has moved;
#        * a failure at or after that invocation HOLDS it, and prints the command to
#          release it by hand.
#
#      AND THE FLAG IS WRITTEN TO DISK BEFORE PRISMA RUNS (o3d-2sm1.4, Codex r3 CRITICAL).
#      Set in shell memory with the durable marker left to the exit trap, it was false on
#      disk for exactly the failures it exists for — a SIGKILL, an OOM kill or a power cut
#      mid-migration never reaches a trap — so adoption read `schema_touched=false` and
#      released the fence over a half-migrated schema.
#
#      AND A FAILED START DOES NOT GET TO CLAIM THE FENCE IS UP (Codex r3 HIGH). The start
#      phase releases it before `systemctl start` and the health check; a failure in either
#      then reported a HELD fence over a database the application could already reach. The
#      trap re-stops, RE-ESTABLISHES the fence, and prints — and records — which is true.
#
#      A re-run ADOPTS a held fence, re-draining anything that attached in between, and
#      runs the recovery — the build included — through DEPLOY_ADMIN_DATABASE_URL. It
#      comes down in the start phase, once the migration, the drift check and every
#      declared verification have passed. The exit trap releases it ONLY for a failure that
#      never reached the migration; the sentence that used to stand here said it was released
#      in the trap unconditionally, which is the behaviour o3d-2sm1.3 removed.
#
#      IT REVOKES FROM EVERY GRANTEE (o3d-2sm1.5, Codex r4 HIGH). PUBLIC and the application
#      role were the only two; a third role with a direct CONNECT grant — monitoring, BI, a
#      backup job — was terminated by the drain and reconnected immediately, for the whole
#      migration, while this header said the database was held closed.
#
#      AND THE MIGRATION RUNS AS THE APPLICATION ROLE (o3d-2sm1.5, Codex r4 CRITICAL). The
#      fence forces the migration through the ADMIN connection, and whatever runs a CREATE
#      owns what it creates — so everything a migration made was owned by the deploy superuser
#      with no grant to the application, invisibly, because prisma, the drift check, the
#      verification hook and pg_dump all share that same admin connection and the health check
#      touches no database. The migration URL now carries `options=-c role=<app role>`, and
#      scripts/check-app-db-object-access.mjs asks the database afterwards whether the
#      APPLICATION role can use each table, view and sequence.
#
#      AND DEPLOY_ADMIN_DATABASE_URL IS NOT OPTIONAL. Older text here and in .env.example
#      called it optional and described a fall back to the snapshot probe. Both are gone: a
#      migration without it is refused in the validate phase, before anything is stopped.
#
# AND THERE IS A POINT OF NO RETURN (o3d-2sm1.5, Codex r4 HIGH). DEPLOY_OK was set only after
# the cron restore and the marker removal, so under `set -e` a failing `crontab` reached the
# exit trap with the fence still armed — and the trap stopped the service that had just
# passed its health check, re-fenced it and re-revoked CONNECT. Past the health check nothing
# tears the deploy down; the failure is printed with the commands to finish by hand.
#
# A RE-RUN ADOPTS ALL THREE BEFORE IT REBUILDS. Finding the marker used to print a
# warning and carry on pulling and building for minutes while a rebooted or
# operator-started service served the half-migrated schema again. Adoption is now the
# first thing after the lock: re-stop, re-establish and verify the reboot fence,
# confirm cron is still fenced, and release any connection fence left standing.
#
# Usage:
#   bash update.sh              # pull latest from git and redeploy
#   bash update.sh --dry-run    # print the plan; change nothing (works unprivileged)
#   bash update.sh --no-git     # skip git pull (use current files)
#   bash update.sh --skip-build # skip npm build (migrations + restart only)
#
# IMS_APP_DIR / IMS_DATA_DIR / IMS_BACKUP_DIR / IMS_SERVICE_UNIT override the paths
# below. They exist so that --dry-run can be exercised against a fixture instead of
# the live installation; a real update leaves them unset.
# =============================================================================

set -euo pipefail
IFS=$'\n\t'

# =============================================================================
# THE STARTUP BLOCK: WHICH TREE THIS RUN IS, AND WHETHER ROOT MAY RUN IT (o3d-z5be r4/r5)
# =============================================================================
# THE SAME TEXT IN ALL THREE ENTRYPOINTS, asserted byte for byte by
# tests/scripts/privileged-helper-set.test.ts. It cannot live in a library: the libraries are what it
# decides whether to read. It is the first code this file executes.
#
# 1. THE PIN. /etc/ims-cutover-driver/driver — the documented way to run this — is a symbolic link a
#    publication flips with one rename(2). Each RESOLUTION of it is atomic; a reader that resolves it
#    many times is not pinned by that, and bash opens this file through the link and every `source`
#    would traverse the link again (r4, Codex HIGH 1). So the directory is taken off the descriptor
#    bash is ALREADY reading this file from: /proc/$$/fd/255 names the physical inode being executed,
#    never the link. It is bash's own close-on-exec descriptor, so no child inherits it and no nested
#    shell holds somebody else's file there, and `sudo` closes inherited descriptors above stderr.
#
#    IF IT CANNOT BE VALIDATED THE RUN REFUSES. THERE IS NO FALLBACK (r5, Codex HIGH 2). r4 fell back
#    to `cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P`, which resolves THE POINTER AGAIN: a sweep
#    that unlinked the running release between open() and this block made the descriptor read
#    "(deleted)", the validation fail, and the fallback land on whatever release the pointer named by
#    then — root running one release's entrypoint with another's libraries, silently. A pin whose
#    failure path re-resolves the thing it pins is not a pin. Refused: no readable descriptor (no
#    /proc, or not run as `bash <file>`), a descriptor whose file has been DELETED, a descriptor that
#    is not this script, and a path that no longer names the inode that is open.
#
# 2. THE REFUSAL (r5, Codex HIGH 1). As root, this run refuses unless the tree it was launched from is
#    one only root can have written: this file, its directory, lib/ and everything in lib/ owned by
#    uid 0 and writable by nobody else; every directory above it owned by uid 0 and not writable by
#    group or other unless sticky. Ownership and modes are READ, not inferred from a path name.
#
#    THIS IS NOT A SECURITY BOUNDARY AND DOES NOT PRETEND TO BE ONE. It lives INSIDE the tree it
#    distrusts. Bash reads this file incrementally and reads each library later still, so an account
#    that can write the tree can rewrite this very block before bash reaches it, or rewrite a library
#    after this check and before the `source` that reads it. NOR CAN IT TELL A RELABELLED TREE FROM A
#    FRESH ONE (r6, Codex HIGH 1): `chown`/`chmod` change an inode's metadata and revoke no descriptor
#    already open for writing, so a tree another account once wrote and root then relabelled passes
#    this check while that account can still write it. What it catches is the honest mistake —
#    `sudo bash /opt/one-two-inventory/scripts/update.sh` typed on a box nobody has tampered with yet.
#    The boundary is not running root code from a tree another account can write AT ALL, and that is
#    what /etc/ims-cutover-driver/driver is for. docs/installation.md says the same.
ims_startup_refuse() {
  echo "FATAL: $1 Nothing has been changed." >&2
  return 1
}

# Sets ${IMS_ENTRYPOINT_SELF} to the physical path of the file bash is executing, or refuses.
ims_startup_pin() {
  local link open_id path_id name
  IMS_ENTRYPOINT_SELF=""
  name="$(basename -- "${BASH_SOURCE[0]}")"
  link="$(readlink -- "/proc/$$/fd/255" 2>/dev/null)" || link=""
  if [[ -z "${link}" ]]; then
    ims_startup_refuse "this run cannot read /proc/$$/fd/255, the descriptor bash is reading ${name} from, so it cannot say which tree it is running out of — and it will not work that out by resolving its own path again, which is how a publication flipped underneath it hands root another release's libraries. Run it as a file (bash <path>) on a host with /proc: sudo bash /etc/ims-cutover-driver/driver/${name}" || return 1
  fi
  if [[ "${link}" == *' (deleted)' ]]; then
    ims_startup_refuse "the file this run is executing (${link}) has been DELETED since bash opened it: a later publication superseded and swept the release this run was started from. Its libraries are not resolved from anywhere else. Re-run: sudo bash /etc/ims-cutover-driver/driver/${name}" || return 1
  fi
  if [[ "${link}" != /* ]] || [[ "${link##*/}" != "${name}" ]]; then
    ims_startup_refuse "descriptor 255 is '${link}' and not ${name}, so this run cannot say which tree it is running out of. Run it as a file: sudo bash /etc/ims-cutover-driver/driver/${name}" || return 1
  fi
  open_id="$(stat -L -c '%d:%i' -- "/proc/$$/fd/255" 2>/dev/null)" || open_id=""
  path_id="$(stat -c '%d:%i' -- "${link}" 2>/dev/null)" || path_id=""
  if [[ -z "${open_id}" ]] || [[ "${open_id}" != "${path_id}" ]]; then
    ims_startup_refuse "${link} no longer names the file this run is executing (open ${open_id:-unreadable}, path ${path_id:-unreadable}): it was replaced after bash opened it. Re-run: sudo bash /etc/ims-cutover-driver/driver/${name}" || return 1
  fi
  IMS_ENTRYPOINT_SELF="${link}"
  return 0
}

# Sets ${IMS_STARTUP_OFFENDER} to the first path in the entrypoint's tree that an account other than
# "$2" could have written, or to the empty string. Returns 1 when the tree could not be inspected,
# which the caller refuses on: an unanswerable question is not a clean answer. "$2" is 0 in every
# production call; it is a parameter so the suite can ask the same question of a tree it owns.
ims_startup_tree_offender() {
  local entry="$1" trusted="$2" dir up out
  local -a above=()
  IMS_STARTUP_OFFENDER=""
  dir="$(dirname -- "${entry}")"
  out="$(find "${entry}" "${dir}" "${dir}/lib" -maxdepth 0 \( ! -uid "${trusted}" -o -perm /022 \) -print -quit 2>/dev/null)" || return 1
  if [[ -z "${out}" ]]; then
    out="$(find "${dir}/lib" -mindepth 1 \( ! -uid "${trusted}" -o -perm /022 -o \( ! -type f ! -type d \) \) -print -quit 2>/dev/null)" || return 1
  fi
  if [[ -z "${out}" ]]; then
    up="${dir}"
    while [[ "${up}" != "/" ]]; do
      up="$(dirname -- "${up}")"
      above+=("${up}")
    done
    out="$(find "${above[@]}" -maxdepth 0 \( \( ! -uid "${trusted}" -a ! -uid 0 \) -o \( -perm /022 -a ! -perm -1000 \) \) -print -quit 2>/dev/null)" || return 1
  fi
  IMS_STARTUP_OFFENDER="${out}"
  return 0
}

IMS_ENTRYPOINT_SELF=""
IMS_STARTUP_OFFENDER=""
ims_startup_pin || exit 1
if [[ "${EUID}" == "0" ]]; then
  if ! ims_startup_tree_offender "${IMS_ENTRYPOINT_SELF}" 0; then
    ims_startup_refuse "the ownership and modes of the tree ${IMS_ENTRYPOINT_SELF} lives in could not be read, so this run cannot say whether an account other than root could have written the code it is about to execute as root. Run the root-owned driver: sudo bash /etc/ims-cutover-driver/driver/$(basename -- "${IMS_ENTRYPOINT_SELF}")" || exit 1
  fi
  if [[ -n "${IMS_STARTUP_OFFENDER}" ]]; then
    ims_startup_refuse "REFUSING TO RUN AS ROOT OUT OF A TREE ANOTHER ACCOUNT CAN WRITE. ${IMS_STARTUP_OFFENDER} is owned by an account other than root, is writable by group or other, or is not a regular file or directory, so the code this run would execute as root — this file and the libraries beside it — could have been chosen by that account. Running root code from such a tree is not supported. Run the root-owned driver instead: sudo bash /etc/ims-cutover-driver/driver/$(basename -- "${IMS_ENTRYPOINT_SELF}"). On a host that has no driver yet, fetch the release AS ROOT INTO A NEWLY CREATED DIRECTORY (git clone or tar -x as root into mktemp -d /root/ims-release.XXXXXX) and run install.sh from there; it publishes one. Do NOT chown or chmod an existing tree to get past this: that does not revoke write descriptors another account already holds, and this check cannot tell a relabelled tree from a fresh one. See *The supported bootstrap* in docs/installation.md. This check is best-effort (see docs/installation.md): it cannot defend a tree that was already tampered with." || exit 1
  fi
fi
IMS_SCRIPT_LIB_DIR="$(dirname -- "${IMS_ENTRYPOINT_SELF}")/lib"
# ===================== END OF THE STARTUP BLOCK ==============================

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; BOLD='\033[1m'; RESET='\033[0m'

info()    { echo -e "${BLUE}[INFO]${RESET}  $*"; }
success() { echo -e "${GREEN}[OK]${RESET}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${RESET}  $*"; }
error()   { echo -e "${RED}[ERROR]${RESET} $*" >&2; }
die()     { error "$*"; exit 1; }

header() {
  echo ""
  echo -e "${BOLD}${BLUE}============================================================${RESET}"
  echo -e "${BOLD}${BLUE}  $*${RESET}"
  echo -e "${BOLD}${BLUE}============================================================${RESET}"
  echo ""
}

run_as_user() {
  local user="$1"
  shift
  # `runuser` is root's tool: it REFUSES any other caller ("may not be used by non-root users"), and
  # an unprivileged --dry-run (documented as working unprivileged) died on the first git probe of
  # the pull step. A caller that already IS the target account needs no switch, and a non-root caller
  # cannot make one: it can only reach here in a dry run (a real run refuses non-root at the top),
  # whose probes are reads, so they are run as the caller rather than not at all.
  if [[ "$(id -un)" == "${user}" || $EUID -ne 0 ]]; then
    "$@"
  elif command -v runuser >/dev/null 2>&1; then
    runuser -u "$user" -- "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo -u "$user" "$@"
  else
    su -s /bin/bash -c "$(printf '%q ' "$@")" "$user"
  fi
}

run_git_as_user() {
  local user="$1"
  shift

  if [[ "${GIT_DEPLOY_KEY_ENABLED:-n}" == "y" ]]; then
    [[ -f "${DEPLOY_SSH_KEY_PATH}" ]] || die "Missing deploy key: ${DEPLOY_SSH_KEY_PATH}"
    [[ -f "${DEPLOY_SSH_KNOWN_HOSTS}" ]] || die "Missing deploy known_hosts: ${DEPLOY_SSH_KNOWN_HOSTS}"

    run_as_user "${user}" env \
      "GIT_SSH_COMMAND=ssh -i ${DEPLOY_SSH_KEY_PATH} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${DEPLOY_SSH_KNOWN_HOSTS}" \
      "$@"
  else
    run_as_user "${user}" "$@"
  fi
}

# Read ONE variable out of a dotenv-style file WITHOUT `source`, which EXECUTES the file, and
# without `grep | cut`, which keeps the surrounding quotes and any trailing comment. This is the
# only way this script ever looks inside ${APP_DIR}/.env or ${APP_DIR}/.deploy-meta: both are
# owned by the application user, this script is root, and an application-owned byte must never
# be evaluated in a privileged shell (o3d-2sm1.5 r25, Codex CRITICAL). Byte-for-byte the reader
# scripts/install.sh and scripts/deploy.sh use.
#
# The quoting rules followed are dotenv's own, because dotenv is what reads .env everywhere else:
# a quoted value ends at its closing quote, an unquoted one ends at the first whitespace-preceded
# `#`, and later definitions win. A key that is absent, or a file that is not there, prints
# nothing and returns 0 — every caller decides for itself what an empty answer means.
env_file_value() {
  local key="$1" file="$2" line value
  [[ -f "$file" ]] || return 0
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=" "$file" 2>/dev/null | tail -1 || true)"
  [[ -n "$line" ]] || return 0
  value="${line#*=}"
  value="${value#"${value%%[![:space:]]*}"}"
  case "$value" in
    \"*) value="${value#\"}"; value="${value%%\"*}" ;;
    \'*) value="${value#\'}"; value="${value%%\'*}" ;;
    *)
      value="${value%%[[:space:]]#*}"
      value="${value%"${value##*[![:space:]]}"}"
      ;;
  esac
  printf '%s' "$value"
}

# THE ONE PLACE A TCP PORT IS DECIDED TO BE A TCP PORT (o3d-2sm1.5 r26, Codex HIGH).
#
# A port that is not a port is not a cosmetic problem here: it is spliced straight into the URL
# the health check polls, and a URL that cannot be reached is indistinguishable from a service
# that did not come up. On the update path that costs a healthy deployment — the poll times out,
# the script stops the service it just started and re-establishes the post-migration fences.
#
# So the shape is checked ONCE, where the value is read, and the run refuses BEFORE anything is
# stopped rather than discovering it after the schema has moved. Decimal digits only, 1-65535,
# and `10#` so a leading zero is a decimal port and not a bash octal error under `set -e`.
valid_tcp_port() {
  local value="$1"
  [[ "$value" =~ ^[0-9]{1,5}$ ]] || return 1
  (( 10#$value >= 1 && 10#$value <= 65535 )) || return 1
}

# The protected publication constants in this script are `readonly` at their canonical
# declaration (o3d-secops, Codex HIGH): a scanner sees `NAME=` words, and `printf -v`, `read`,
# a nameref and `(( ))` all mutate a variable without being one. See the block above the same
# declarations in scripts/install.sh for the whole argument.
readonly APP_NAME="one-two-inventory"
APP_USER="imsapp"
readonly APP_DIR="${IMS_APP_DIR:-/opt/${APP_NAME}}"
readonly DATA_DIR="${IMS_DATA_DIR:-/var/lib/${APP_NAME}}"
# CONSTRAINED, NOT MERELY OVERRIDABLE (o3d-noka). The value is still whatever the operator sets, and
# it is first asked about at pre-flight (check_root_owned_ancestry(), read-only) and authoritatively
# at the pre-migration dump — where, before a single byte is written, open_root_owned_ancestry() requires every component of it, from `/` down to and including this
# directory, to be a real directory owned by root and writable by nobody else, and REFUSES by name
# what is not. See the block at the dump, and docs/installation.md, "Where the pre-update dump may
# go". Not `readonly`, for the reason it never was: install.sh's declarations are the argument.
BACKUP_DIR="${IMS_BACKUP_DIR:-/var/backups/${APP_NAME}}"
SERVICE_UNIT="${IMS_SERVICE_UNIT:-${APP_NAME}.service}"
readonly DEPLOY_META_FILE="${APP_DIR}/.deploy-meta"
readonly DEPLOY_SSH_DIR="${DATA_DIR}/git-ssh"
DEPLOY_SSH_KEY_PATH="${DEPLOY_SSH_DIR}/id_ed25519"
readonly DEPLOY_SSH_KNOWN_HOSTS="${DEPLOY_SSH_DIR}/known_hosts"

NO_GIT=false
SKIP_BUILD=false
DRY_RUN=false
# THE RELEASE BUILD HOST'S MODE (o3d-2sm1.5 r35, Codex HIGH). Not an update at all: it prints the
# digest a release must publish and exits, before any gate this script would otherwise refuse at.
PRINT_FENCE_DIGEST=false

for arg in "$@"; do
  case "$arg" in
    --no-git)     NO_GIT=true ;;
    --skip-build) SKIP_BUILD=true ;;
    --dry-run)    DRY_RUN=true ;;
    --print-fence-digest) PRINT_FENCE_DIGEST=true ;;
    --help)
      echo "Usage: bash update.sh [--no-git] [--skip-build] [--dry-run] [--print-fence-digest]"
      echo "  --no-git      Skip git pull (use current source files)"
      echo "  --skip-build  Skip npm build (run migrations + restart only)"
      echo "  --dry-run     Print the plan and change nothing"
      echo "  --print-fence-digest"
      echo "                Print the fence artefact digest THIS CHECKOUT would publish and exit."
      echo "                For the release build host: needs no installation, no .env, no"
      echo "                database and no root, and writes nothing outside a throwaway."
      exit 0
      ;;
  esac
done

# --dry-run changes nothing, so it does not need root. A real update stops a systemd
# unit and rewrites another user's crontab, so that one does.
#
# AND NEITHER DOES --print-fence-digest (o3d-2sm1.5 r35, Codex HIGH). It reads this checkout into a
# throwaway directory and hashes it; a release is built by CI as often as by a person, and a
# root-only way to obtain a REQUIRED release input is a required input the release cannot produce.
if [[ $EUID -ne 0 ]] && ! $DRY_RUN && ! $PRINT_FENCE_DIGEST; then
  die "Run as root: sudo bash update.sh  (--dry-run and --print-fence-digest work unprivileged)"
fi

# ---------------------------------------------------------------------------
# THE APPLICATION'S OWN LAYOUT IS INSPECTED HERE AND REFUSED LATER (o3d-2sm1.5 r28, Codex HIGH).
#
# These two lines used to be `|| die`. That is the same misplaced refusal r27 moved for the port,
# in the same script, one screen higher: it runs during top-level initialisation — BEFORE the EXIT
# trap is installed, before the cutover lock is acquired and before an existing fence marker is
# adopted — and the thing it refuses on is a path THE APPLICATION USER OWNS.
#
# So after an interrupted migration the application account could delete ${APP_DIR}/.env, or
# replace it with a directory or a dangling symlink, and the recovery run walked out here: the
# service was left stopped, the reboot fence left standing, the crontab left commented out and the
# connection fence left un-adopted, with no trap installed to say so. An abandoned fence, caused
# by a byte the abandoned party controls. Exactly the failure the relocated port gate closed.
#
# A REFUSAL IS ONLY SAFE WHERE REFUSING LEAVES THE SYSTEM CONSISTENT. So the SHAPE is read here —
# reading is free and nothing is decided by it — and the refusal happens at the gate after the
# adoption block, beside the port gate, where the cutover lock is held, any standing fence has
# been re-stopped, re-established and verified (or completely unwound), and nothing new has been
# pulled, built, stopped, fenced or migrated.
#
# EVERY OTHER FATAL EXIT AHEAD OF THE ADOPTION WAS RE-READ FOR THIS SHAPE, AND THESE TWO WERE THE
# ONLY MISPLACED ONES. The `Run as root` refusal is about the invocation and not about anything
# the application can write, and a non-root run could not adopt a fence in any case. The three
# refusals inside acquire_cutover_lock()/import_legacy_cutover_state() are the lock itself and the
# directory the fence state lives in: without either, adoption is not possible at all, so refusing
# is not abandoning. Everything else — the fence script, the connection identity, the sole-source
# question, the marker writes — already sits after the adoption.
APP_LAYOUT_REASON=""
if [[ ! -d "$APP_DIR" ]]; then
  APP_LAYOUT_REASON="the application directory ${APP_DIR} does not exist, so there is no installation here to update"
elif [[ ! -e "${APP_DIR}/.env" ]]; then
  APP_LAYOUT_REASON="${APP_DIR}/.env does not exist"
elif [[ ! -f "${APP_DIR}/.env" ]]; then
  APP_LAYOUT_REASON="${APP_DIR}/.env is not a regular file, so the connection identity this run must fence and migrate cannot be read out of it"
elif [[ ! -r "${APP_DIR}/.env" ]]; then
  APP_LAYOUT_REASON="${APP_DIR}/.env is not readable"
fi

# ---------------------------------------------------------------------------
# THE APPLICATION'S OWN FILES ARE READ, NEVER EXECUTED (o3d-2sm1.5 r25, Codex CRITICAL).
#
# This script is root by the check above. ${APP_DIR}/.env and ${APP_DIR}/.deploy-meta are both
# owned by the APPLICATION user, and until this round both were `source`d here with `set -a`.
# `source` EXECUTES a file. Not "reads its assignments": a `$(...)` anywhere in it, a bare
# command on a line of its own, a redefinition of one of the functions above, an assignment to
# SERVICE_UNIT or APP_DIR or DEPLOY_META_FILE, an assignment INTO the array a later restore loop
# was going to read back — all of it ran AS ROOT, and all of it ran BEFORE any restore could put
# anything back. r24 restored the IMS_* deploy-control inputs afterwards, which repairs the
# values and not the execution, so it was not a boundary at all: an application-account
# compromise still reached root on the next update.
#
# NOTHING IN EITHER FILE IS EVALUATED NOW. Each variable this script actually needs is read out
# by name with env_file_value() — the non-evaluating dotenv reader defined at the top, the one
# install.sh and deploy.sh already use, and the one every later re-read of .env goes through. A
# line the reader is not asked for is never looked at. A line it is asked for becomes a string
# and nothing else: `IMS_CUTOVER_STATE_DIR=/tmp/x`, `SERVICE_UNIT=other.service` and
# `EVIL=$(id > /tmp/pwned)` are all just text on a line nobody asked about.
#
# THAT IS ALSO WHY r24'S DEPLOY-CONTROL CAPTURE/RESTORE IS GONE. It snapshotted every IMS_* path
# variable from the root invocation's environment and put it back after the source. With no
# source, no application-owned byte reaches this shell's variables at all — IMS_* can only come
# from the root invocation, which is the one source that legitimately steers this run — so the
# restore restored nothing and protected nothing that this does not. Two mechanisms where one
# suffices are two things to keep true; the property is asserted directly instead, in
# tests/scripts/deploy-order.test.ts.
#
# WHAT IS READ, AND FROM WHERE. Five names, and no others:
#
#   .env          DATABASE_URL               the application's connection. The file decides it
#                                            and an invocation value cannot override it — the
#                                            bus question below refuses unless this file is the
#                                            SOLE thing that defines it for the service, and a
#                                            value from somewhere else would make that a lie.
#                 DEPLOY_ADMIN_DATABASE_URL  the privileged connection the fence runs through.
#                                            THE ROOT INVOCATION DECIDES IT; the file fills in
#                                            only when the invocation is silent. See below.
#   .deploy-meta  GIT_REPO_URL               re-clone source, used ONLY as argv of a `git clone`
#                 GIT_BRANCH                 run AS THE APPLICATION USER (run_git_as_user) —
#                 GIT_DEPLOY_KEY_ENABLED     data that account already controls, and passed after
#                                            `--` so it cannot become an option. Never evaluated
#                                            here, and no privilege is crossed by it.
#
# INSTALL_FROM_GIT is written into .deploy-meta by install.sh and read by nothing here, so it is
# not read here either.
#
# AND NOTHING ELSE IN .env IS NEEDED. `set -a` exported the whole file into this shell and into
# every child process; that export is gone with the source. It was never what carried the
# values: every child that touches the database is handed DATABASE_URL and
# DEPLOY_ADMIN_DATABASE_URL explicitly through `env`, and the build reads ${APP_DIR}/.env itself
# through Next's own dotenv loader from ${APP_DIR}.
# ---------------------------------------------------------------------------
DATABASE_URL="$(env_file_value DATABASE_URL "${APP_DIR}/.env")"

# May be absent from .env, and `set -u` is on. Empty means "no privileged connection", which the
# connection fence reports as NOT FENCED rather than silently skipping.
#
# THE ROOT INVOCATION WINS, AND UNTIL r30 IT DID NOT (o3d-2sm1.5 r30, Codex CRITICAL, found by
# the sweep that finding asked for). This line used to read
# "${_env_file_admin_url:-${DEPLOY_ADMIN_DATABASE_URL:-}}" — the APPLICATION-OWNED file first,
# the invocation only as a fallback — and the comment defended it as the precedence a `source`
# would have given. It is the same defect as the recovery record's: a value that only gets used
# when the untrusted one is missing is not a trusted value. The recovery refusal at
# adopt_db_connections() tells an operator to supply this variable on the command line precisely
# because ${APP_DIR}/.env cannot be relied on at that moment; a file the application account can
# rewrite must not then be able to silently substitute a different privileged connection — a
# different host, a different database, or a credential that logs somewhere else — for the one
# root typed.
#
# NOTHING CHANGES ON AN ORDINARY RUN: `sudo scripts/update.sh` does not carry the variable at all
# (it is not in sudo's env_keep), so the file answers, exactly as before. It changes only the case
# where BOTH are set, and there the two are compared and the disagreement is announced rather than
# resolved in silence.
# THE ADMIN CREDENTIAL IS ROOT'S AND IS NEVER READ FROM ${APP_DIR}/.env (owner decision C3). It is
# loaded below, as soon as the fence library that loads it has been sourced; this line only makes sure
# that a value typed on `sudo env DEPLOY_ADMIN_DATABASE_URL=... bash update.sh` is NOT exported to
# anything this run starts in the meantime.
export -n DEPLOY_ADMIN_DATABASE_URL 2>/dev/null || true


# ---------------------------------------------------------------------------
# THE PORT THE HEALTH CHECK WILL POLL — READ EARLY, DECIDED BY THE UNIT (o3d-2sm1.5 r27,
# Codex HIGH).
#
# r26 moved this read out of the health check and made the value WELL-FORMED. It did not make it
# TRUSTWORTHY, and those are different properties. ${APP_DIR}/.env is APPLICATION-WRITABLE, and
# nothing in it decides where the service listens: install.sh embeds the port LITERALLY in the
# unit it generates (ExecStart=... next start -p <port>), and the units on a stage box pin
# Environment=PORT= as well. Editing .env moves neither. So a perfectly valid APP_PORT could aim
# the listener probe, the 60s health poll AND the build-id proof at a port ${SERVICE_UNIT} never
# binds — where they either find NOTHING (a healthy new deployment stopped and re-fenced over a
# port that was never the service's) or, worse, find SOMETHING ELSE. Any other responder serves
# the application-controlled /_next/static/<BUILD_ID>/ assets just as well, so the build-id proof
# would confirm an unrelated process and carry the run past its point of no return.
#
# SO THE FILE NO LONGER DECIDES IT. The port comes from the unit's OWN LOADED CONFIGURATION,
# asked of systemd's bus through the same helpers this script already trusts for the database
# identity, or from IMS_APP_PORT on the ROOT INVOCATION — the one input to this script that the
# application cannot write. See unit_listen_port() and resolve_app_port() below.
#
# WHAT .env's APP_PORT IS NOW: a claim, and it is CHECKED rather than used. install.sh writes it
# beside the unit it generates, so a value disagreeing with the unit means the two records of one
# fact have drifted and somebody is about to be misled. That is a refusal, not a choice of winner.
#
# IT IS READ HERE because this script has exactly ONE reader and this is where its reads live.
# THE REFUSAL IT CAN CAUSE IS NOT HERE (o3d-2sm1.5 r27, Codex HIGH). r26 put a fatal
# valid_tcp_port() check on this line — during top-level initialisation, which is before the EXIT
# trap is installed, before the cutover lock is acquired and before an existing fence marker is
# adopted. On a RECOVERY run that is not "nothing has been stopped and nothing has been migrated":
# a predecessor may already have stopped the service or begun migrating, and re-stopping and
# re-fencing is exactly what this run is for. A malformed value in an application-owned file must
# not be able to make this run walk away from that. So the read is early and the gate is late —
# see "THE PORT GATE" after the fence adoption.
ENV_FILE_APP_PORT="$(env_file_value APP_PORT "${APP_DIR}/.env")"
# Resolved after the cutover lock (resolve_app_port), gated after the adoption. Declared here
# because `set -u` is on and predecessor_is_active() expands APP_PORT during that adoption.
APP_PORT=""
APP_PORT_SOURCE=""
APP_PORT_REASON="the port ${SERVICE_UNIT} listens on has not been asked about yet"

START_TIME=$(date +%s)

# ---------------------------------------------------------------------------
# THE FENCE STATE MACHINE (o3d-2sm1.1, phases added o3d-2sm1.5 Codex r7 HIGH).
#
# Four phases, one direction only, and the exit trap does something different in each:
#
# THE PHASE IS ALSO WRITTEN DOWN. A run that is killed never reaches its trap, so the phase
# it had reached has to survive in the marker for the NEXT run to read: write_fence_marker()
# records `phase=arming|stopping`, and adoption resumes an interrupted `arming` — old version
# still active, schema untouched — instead of stopping a service nobody had touched
# (o3d-2sm1.5, Codex r8 HIGH). See marker_phase() and resume_from_interrupted_arming().
#
#   none      Nothing this run created needs undoing; the trap just exits.
#   arming    CUTOVER_ARMING=true. Reversible cutover state exists — the reboot-fence
#             drop-in and marker, the cron fence — and NOTHING has been asked to stop. The
#             old version is up and healthy. A failure here is UNDONE: the crontab goes
#             back verbatim, the drop-in and marker THIS run wrote are removed, and nothing
#             is stopped. See unwind_arming().
#   stopping  FENCE_ARMED=true. A stop has been ATTEMPTED, or a previous run's fence was
#             adopted and its stop already happened.
#   serving   PAST_POINT_OF_NO_RETURN=true. The new version proved it is the process on the
#             port; nothing below may take that away.
#
# THE ARMING PHASE EXISTS BECAUSE IT WAS MISSING. FENCE_ARMED used to be raised before
# `fence_cron`, so a crontab backup that could not be written, a failed chmod, a broken
# pipeline or a `crontab` returning non-zero reached the trap looking exactly like a failed
# migration — and the trap STOPPED a service nobody had touched, kept the reboot fence and
# demanded a recovery, over a schema that had not moved. A failure in the cheap, reversible
# step ran the expensive, outage-causing machinery.
#
# FENCE_ARMED means: from here on, nothing in this script restarts what it stopped.
# A "rollback" that brings the old version back up against a MIGRATED schema is the
# exact window this order exists to close, so on a post-stop failure the correct
# state is DOWN — and fenced against a reboot by the drop-in installed before the
# migration started, so a power cut does not quietly undo it. Fix the cause and re-run:
# every step below is idempotent, and a re-run adopts all three fences before it builds.
# ---------------------------------------------------------------------------
# Phase `arming`: reversible cutover state exists and nothing has been stopped yet.
CUTOVER_ARMING=false
FENCE_ARMED=false
FENCE_MASK=false
# `prisma migrate deploy` HAS BEEN INVOKED: the schema may have moved, or half-moved.
# Distinct from FENCE_MASK, which only says this run INTENDS to migrate. The connection
# fence is held by this one, so a failure that never reached the migration still releases.
#
# IT IS PERSISTED AND FLUSHED BEFORE PRISMA IS INVOKED (o3d-2sm1.4, Codex r3 CRITICAL).
# A SIGKILL or a power cut during the migration never reaches the exit trap, so a flag that
# only lives in shell memory leaves a durable marker saying `schema_touched=false` — and the
# next run's adoption reads exactly that byte and RELEASES the connection fence over a
# half-migrated schema. See mark_schema_touched().
SCHEMA_TOUCHED=false
# Is the connection fence standing RIGHT NOW? Not the same question as SCHEMA_TOUCHED: the
# start phase releases the fence while SCHEMA_TOUCHED stays true, so a failure to start or a
# failed health check must not report a fence that is no longer there (Codex r3 HIGH).
DB_FENCE_UP=false
# Has THIS run seen the database confirm a release of a fence it raised or adopted (the helper's exit 0)?
# DB_FENCE_UP=false does not say so: it is also cleared by a release that lost its record (exit 4) and by one
# that failed with the ACL not showing the fence, neither of which proves the revoked grants came back.
# Only db_connect_fence_claim() reads this, and only to decide whether a marker may say `released`.
DB_FENCE_RELEASE_VERIFIED=false
# DID THIS RUN EVER RAISE A CONNECTION FENCE (o3d-2sm1.5, Codex r12 HIGH). DB_FENCE_UP is
# lowered again by every release, so it cannot answer "was there a fence to release at all".
# This one is raised once and never lowered: if it is true and the release then reports it has
# no record to release FROM, the record this run wrote has been lost underneath it — a refusal,
# not a warning.
DB_FENCE_RAISED=false
DEPLOY_OK=false
CRON_FENCED=false
# Did THIS run write the crontab backup? The arming unwind restores from it; an ADOPTED
# backup belongs to a previous run's still-standing fence and must not be touched.
CRON_BACKUP_CREATED=false
CURRENT_STEP="startup"
BACKUP_FILE=""
# ---------------------------------------------------------------------------
# THE CUTOVER NAMESPACE, AND THERE IS EXACTLY ONE (o3d-2sm1.5, Codex r9 HIGH).
#
# deploy.sh used to keep its marker, cron backup, connection-fence state and lock under
# /var/lib/ims-deploy while this script and install.sh kept theirs under the application data
# directory. install.sh's own failure banner nevertheless told the operator that
# scripts/deploy.sh "adopts this fence", and following that instruction ran deploy.sh
# against a namespace holding none of it. So all four paths are resolved by the SAME
# expression in all three scripts, defaulting to the application data directory — what the
# installed unit's AssertPathExists= already names and what docs/installation.md documents.
readonly CUTOVER_STATE_DIR="${IMS_CUTOVER_STATE_DIR:-${IMS_DEPLOY_STATE_DIR:-${IMS_DATA_DIR:-/var/lib/one-two-inventory}}}"
# THE HALF OF THE CUTOVER NAMESPACE THAT IS A ROOT-SIDE TARGET (o3d-secops r22, Codex CRITICAL x2).
#
# ${CUTOVER_STATE_DIR} above is the APPLICATION'S OWN data directory and is owned by ${APP_USER}:
# that is what it is for, and it is why `unlink(2)` and `rename(2)` on every name directly beneath
# it belong to that account. Two of the things this script put there were opened or created BY
# ROOT, which made both of them primitives rather than state:
#
#   ${CUTOVER_STATE_DIR}/cutover.lock  opened `exec 9>`, i.e. O_WRONLY|O_CREAT|O_TRUNC, as root,
#                                      on a name that account could replace with a symlink to any
#                                      file root may write. The target was TRUNCATED before the
#                                      `flock` was even reached, and the `flock` that followed
#                                      proved only that a lock had been taken, never that it had
#                                      been taken on this file.
#   ${CUTOVER_STATE_DIR}/deploy        created `mkdir -p`, which ACCEPTS a symlink-to-directory at
#                                      the final component, and then `chown`ed and `chmod`ed by
#                                      path — both of which dereference — handing whatever that
#                                      link pointed at to ${APP_USER} at mode 0700.
#
# SO THEY LIVE UNDER A ROOT-OWNED PARENT, AND THE PATH IS A LITERAL, for exactly the reasons
# written out for ${DB_ENV_SNAPSHOT_DIR} below: an override only a root-owned source may set is
# indistinguishable from no override, and a privileged path resolved from a variable the
# application can set is not a privileged path. Nobody but root may create, replace or unlink a
# name inside /etc/ims-cutover-state, so there is no symlink left to plant at either of them.
#
# WHY NOT /etc/ims-cutover, WHICH r20 ALREADY CREATED. Because that one is 0700 and has to stay
# 0700 — it holds ${DB_ENV_SNAPSHOT_FILE}, which carries the database password, and ${FENCE_FILE},
# which is the boot authority — while the connection-fence directory has to be WRITABLE by
# ${APP_USER}, since the fence script runs as that account. A directory nobody may traverse is
# writable by nobody. Relaxing the one directory on the box that exists to be private, so that a
# lock file could live beneath it, is not a trade worth making; this round does not touch it at
# all. /etc/ims-cutover-state is 0755 and root-owned — the same shape ${DB_FENCE_RECOVERY_DIR}
# already has, for the same reason.
#
# WHAT DOES NOT MOVE: the crontab backup and the crontab lock directory, which stay in
# ${CUTOVER_STATE_DIR}. The crontab lock is already root-owned inside a root-owned subdirectory
# and never followed (lib/crontab-lock.sh, r24 CRITICAL). The backup is its own finding and a
# different shape — nothing truncates or dereferences it; what is wrong is that its PRESENCE and
# its ABSENCE at that name are both read as answers — and moving the file would not fix that.
readonly CUTOVER_ROOT_DIR="/etc/ims-cutover-state"
# THE MARKER'S PARENT DECIDES WHO CAN REMOVE IT (o3d-secops r20, Codex CRITICAL).
#
# ${FENCE_FILE} used to default inside ${CUTOVER_STATE_DIR}, which is the application's own data
# directory. The previous round noticed that the marker was published without an explicit owner and
# fixed the CHOWN — and ownership was never the protection. A file's mode and owner secure ITS
# BYTES; the DIRECTORY ENTRY that gives it a name belongs to whoever can write the parent, and that
# is ${APP_USER}. `unlink(2)` and `rename(2)` ask for write permission ON THE DIRECTORY and ask
# nothing whatever about the file, so a root-owned 0600 marker inside a directory the service
# account owns is a marker the service account can delete. Which is the entire fence: the drop-in
# says `AssertPathExists=!<marker>`, so removing the marker lets the unit start on the next boot,
# over a schema in whatever state the interrupted cutover left it. Or the marker is renamed aside
# and one of their own left at the name — and adoption reads that file as an account of what the
# previous privileged run did, and acts on every line of it.
#
# The comment on the ownership fix said these markers are "deliberately root-owned so that the
# service account cannot forge a fence". Half of that was true. It could not forge the CONTENT; it
# could always forge the NAME.
#
# SO THE MARKER LIVES UNDER A ROOT-OWNED PARENT, AND THE PATH IS A LITERAL, for exactly the reasons
# written out for ${DB_ENV_SNAPSHOT_DIR} below: an override only a root-owned source may set is
# indistinguishable from no override, and a privileged path resolved from a variable the
# application can set is not a privileged path. It is the SAME directory as the environment
# snapshot — under /etc, whose own parent is root-owned, so the directory's own name cannot be
# renamed aside or forged either — and that directory is ALREADY one of the publication trust
# roots, so nothing in the publisher had to move to accept a destination inside it.
#
# AND THIS ONE COULD MOVE, WHERE THE STAGING DIRECTORY COULD NOT (o3d-secops r19). A staging
# directory is where a publication is BUILT, and publication is a `rename(2)` into the
# destination's own directory: it therefore has to share a filesystem with every destination, and
# the trust roots span filesystems, so it cannot be relocated to one place. The marker is a
# DESTINATION and not a stage. publish_durable_file() creates its `.ims-publish` beside the target —
# here, inside /etc/ims-cutover — and renames within that directory, exactly as it already does for
# ${DB_ENV_SNAPSHOT_FILE} and ${DB_ROLE_ROTATION_JOURNAL}. Nothing crosses a filesystem, and the
# r19 argument does not apply.
#
# THE REST OF THE NAMESPACE STAYS WHERE IT IS. The cron backup, the connection-fence state and the
# lock are not what a `AssertPathExists=!` asserts on, the connection-fence state must be WRITABLE
# by ${APP_USER} because the fence script runs as that account, and moving the lock would split the
# mutual exclusion the shared namespace exists to give. Only the marker is a boot-time authority.
readonly FENCE_MARKER_DIR="/etc/ims-cutover"
readonly FENCE_FILE="${FENCE_MARKER_DIR}/DEPLOY-FENCED"
# WHERE THE MARKER USED TO LIVE, AND WHY IT IS STILL READ. An installation fenced by a checkout that
# predates the line above has its marker at this path and a drop-in that names it. A run that looked
# only at the new path would find no fence, adopt nothing, take a fresh crontab backup over an
# already-fenced crontab and re-point the drop-in at a file that does not exist — RELEASING, in
# silence, a fence standing over a possibly half-migrated schema. That is a worse failure than the
# one being fixed, so it is handled rather than documented: import_relocated_fence_marker()
# republishes the marker at ${FENCE_FILE} before anything is adopted, and install_reboot_fence()
# clears the old one only AFTER a drop-in naming the new one has been written, reloaded and
# verified. At every instant one of the two pairs is fencing the host.
readonly LEGACY_STATE_DIR_FENCE_FILE="${CUTOVER_STATE_DIR}/DEPLOY-FENCED"
readonly CRON_BACKUP="${CUTOVER_STATE_DIR}/crontab-${APP_USER}.bak"
FENCE_DROPIN_DIR="/etc/systemd/system/${SERVICE_UNIT}.d"
FENCE_DROPIN_FILE="${FENCE_DROPIN_DIR}/zz-deploy-fence.conf"
# Under the root-owned parent since o3d-secops r22, and still owned by ${APP_USER} at 0700,
# because the connection fence script writes it AS that account. A directory the service
# account may write, whose NAME only root may create, is both of those things at once.
readonly DB_FENCE_DIR="${CUTOVER_ROOT_DIR}/db-fence"
# Where the pair above lived before r22. Nothing writes here any more; a run that finds a
# connection-fence record at this path says so and refuses to read it — see
# import_relocated_fence_marker() and warn_pre_r22_db_fence_state().
readonly LEGACY_STATE_DIR_DB_FENCE_STATE="${CUTOVER_STATE_DIR}/deploy/db-connect-fence.json"
readonly DB_FENCE_STATE="${DB_FENCE_DIR}/db-connect-fence.json"
# THE ENVIRONMENT THE STARTED SERVICE IS BOUND TO (o3d-2sm1.5 r23, Codex HIGH).
#
# Rounds 13-22 asked, in eleven spellings, WHICH DATABASE THE SERVICE WILL USE, and every answer
# was correct and incomplete for one reason: it was a READ of a file the service reads later and
# somebody else can replace in between. Re-reading closer to the start shortens that window; it
# cannot close it, because `EnvironmentFile=` is read by systemd at the moment it EXECS.
#
# So this round stops checking and BINDS. The value this run validated, fenced and migrated is
# written to a file under the cutover state directory — root-owned, 0600, in a directory the
# application user cannot write — and every unit is given a drop-in that loads THAT file, LAST.
# systemd.exec: "If the same variable is set twice from these files, the files will be read in
# the order they are specified and the later setting will override the earlier setting", and
# "Settings from these files override settings made with Environment=". So whatever
# ${APP_DIR_REAL}/.env has come to say by exec time, DATABASE_URL is the snapshot's.
#
# AND IT IS MANDATORY, WITH NO LEADING `-`. A missing snapshot is then a START FAILURE rather
# than a silent fall-through to the application's own dotenv overlays — the exact difference
# that made a DELETED .env dangerous, since the shipped units load that one with a `-`.
#
# WHY THIS CLOSES THE RACE THE RE-READ COULD NOT. Two systemd reads are involved and they have
# different timing. The SET of environment files is unit CONFIGURATION, fixed at the last
# `daemon-reload` and NOT re-read by `systemctl start`; the CONTENTS are read at exec. This run
# issues the final daemon-reload itself, verifies the loaded list on the bus AFTER it, and
# nothing between that verification and the start runs a unit-file command at all — not an
# explicit daemon-reload and not one of the verbs that reloads IMPLICITLY (r24 moved the unmask
# and the enable above the final reload for exactly that reason) — so the list cannot change
# under it. The contents can be changed only by root, which is not a position this deploy can
# defend against and is not the threat model: the file the check-to-exec race was about was
# writable by the application user and by whatever configuration management writes .env.
# NOT under ${CUTOVER_STATE_DIR}, which is the application's own data directory and therefore
# WRITABLE BY THE APPLICATION USER (o3d-2sm1.5 r23). A binding the service can delete is not a
# binding: the drop-in would then name a file that is gone, and — because it is loaded without a
# leading `-` — the unit would refuse to start. Fail-closed, but an outage the app user could
# cause. This directory is created root-owned and 0700 by publish_db_identity_snapshot().
# AND ITS PATH IS A CONSTANT, NOT AN OVERRIDE (o3d-2sm1.5 r24, Codex HIGH). It used to be
# ${IMS_CUTOVER_ENV_DIR:-/etc/ims-cutover}, and update.sh loaded ${APP_DIR}/.env into the
# environment AS ROOT — with `source`, until r25 — before it resolved this line, so the variable
# that chose where the snapshot goes was one THE APPLICATION USER WRITES. That hands back the entire point of the
# location. publish_db_identity_snapshot() chowns and chmods only the FINAL directory, so a path
# under an app-writable parent is secured after the parent has already been chosen: rename the
# secured child away, put an attacker-owned directory at the same path, and PID 1 reads that
# instead while the bus check and the mandatory-file check both still pass. The same override
# aimed at an existing system directory chmods it to 0700 and takes it out.
#
# There is no configurable spelling of this that is safe. An override only a root-owned source
# may set is indistinguishable from no override, and a trust root read out of the very file the
# snapshot exists to distrust is not a trust root. So it is a literal: a deployment that must
# move it edits this line, which is a root-owned change to a root-owned file, reviewed like any
# other. The same reasoning is why nothing else in this script resolves a privileged path from a
# variable the application can set — and since r25 the file is READ rather than executed, so an
# IMS_* line in it never becomes a variable in this shell in the first place. See the load above.
readonly DB_ENV_SNAPSHOT_DIR="/etc/ims-cutover"
readonly DB_ENV_SNAPSHOT_FILE="${DB_ENV_SNAPSHOT_DIR}/db-identity-snapshot.env"
DB_ENV_SNAPSHOT_DROPIN_NAME="zz-deploy-db-identity.conf"
# install.sh has had this line since r23; update.sh did not, and used the variable in FIVE places
# inside publish_db_identity_snapshot() and remove_db_identity_binding(). Under `set -u` the
# first of them aborts the run with "unbound variable", so the binding this branch added to
# update.sh could never actually be published (o3d-2sm1.5 r25). Found by the reference scan in
# tests/scripts/deploy-order.test.ts, which is there so the next one is found the same way.
DB_ENV_SNAPSHOT_DROPIN_FILE="${FENCE_DROPIN_DIR}/${DB_ENV_SNAPSHOT_DROPIN_NAME}"
# ONE lock for all three entrypoints. This script held ${DATA_DIR}/update.lock and deploy.sh
# held its own, so "refusing to run two cutovers at once" was true of two updates and false
# of an update racing a deploy; install.sh took no lock at all.
# Under the root-owned parent since o3d-secops r22; see ${CUTOVER_ROOT_DIR} above, and
# lib/cutover-namespace.sh for how it is opened, judged and locked.
LOCK_FILE="${CUTOVER_ROOT_DIR}/cutover.lock"
# The namespace deploy.sh wrote to before this round. Nothing writes here any more, and a run
# that finds state at these paths IMPORTS it into the canonical namespace before it changes a
# unit or a crontab — see import_legacy_cutover_state().
LEGACY_CUTOVER_STATE_DIR="${IMS_LEGACY_CUTOVER_STATE_DIR:-/var/lib/ims-deploy}"
LEGACY_FENCE_FILE="${LEGACY_CUTOVER_STATE_DIR}/FENCED"
LEGACY_CRON_BACKUP="${LEGACY_CUTOVER_STATE_DIR}/crontab-${APP_USER}.bak"
LEGACY_DB_FENCE_STATE="${LEGACY_CUTOVER_STATE_DIR}/db-connect-fence.json"
DB_FENCE_SCRIPT="${APP_DIR}/scripts/fence-db-connections.mjs"
# ---------------------------------------------------------------------------
# WHAT A RECOVERY RUN NEEDS, KEPT WHERE THE APPLICATION CANNOT TAKE IT AWAY
# (o3d-2sm1.5 r29, Codex HIGH).
#
# A RECOVERY PATH MAY NOT DEPEND ON THE THING WHOSE LOSS IT RECOVERS FROM. r28 moved the .env
# refusal below the adoption so that a deleted ${APP_DIR}/.env could no longer make a recovery run
# walk away from a standing fence. That was necessary and not sufficient: with the file gone,
# initialisation leaves DATABASE_URL empty, so DB_FENCE_IDENTITY_ARGS is empty, and
# adopt_db_connections() reached fence_db_connections() only to die on "the connection identity
# could not be read". The refusal was in the right place and the adoption itself still needed the
# missing file. The fence was neither re-applied nor re-drained, and the run stopped anyway.
#
# THREE THINGS THE ADOPTION READS, AND WHICH SOURCE DECIDES EACH (o3d-2sm1.5 r30):
#
#   the four identity values   ${DB_FENCE_IDENTITY_FILE} DECIDES. ${APP_DIR}/.env is read only
#                              to be COMPARED with it, and a disagreement is a REFUSAL.
#   the fence script itself    ${DB_FENCE_SCRIPT_COPY} DECIDES, and is the only file EXECUTED.
#                              ${APP_DIR}/scripts/fence-db-connections.mjs is published into it
#                              when a fence is raised and is never run from its own path.
#   DEPLOY_ADMIN_DATABASE_URL  the ROOT INVOCATION DECIDES; ${APP_DIR}/.env fills in only when
#                              the invocation is silent.
#
# The first two are answered here. When a fence is RAISED, the run that raises it publishes the
# identity it aimed at, and the script that will aim it, into a root-owned directory; every later
# run — adopting, releasing, or re-fencing from the exit trap — uses those and not the checkout's.
#
# AND IT IS AUTHORITY, NOT PREFERENCE. r29 published both of these and then used each of them only
# when the application-owned version could not be read, which defends against DELETION and not
# against SUBSTITUTION: the account this recovers from does not need to remove its file, it needs
# to supply one that works. The record holds the identity the STANDING FENCE WAS AIMED AT — that
# is why it is written before the revoke — so a ${APP_DIR}/.env naming a different database is not
# a newer opinion but evidence that the two have come apart, and the run refuses.
#
# CREDENTIALS ARE THE PART A RECORD MUST NOT HOLD. DEPLOY_ADMIN_DATABASE_URL carries a password
# and is not written anywhere by this script; on the recovery path it comes from the ROOT
# INVOCATION, and a recovery with no such connection REFUSES, naming the variable. For the same
# reason the invocation's value WINS over the file's rather than the other way round.
#
# WHY A SEPARATE DIRECTORY FROM ${DB_ENV_SNAPSHOT_DIR}, AND WHY 0755. That one is 0700 because it
# holds a DATABASE_URL, password and all, and only PID 1 needs to read it. These two files hold no
# secret — a host, a port, a role, a database name, and a copy of a script that ships in the
# repository — and the application user must be able to READ both, because the fence runs AS the
# application user (a root-owned state file is one it cannot release). So: root-owned, world
# readable, and not writable by the account whose loss this recovers from.
#
# AND THEY ARE LITERALS, for the reason DB_ENV_SNAPSHOT_DIR is: a trust root chosen by a variable
# is only as trustworthy as whatever can set that variable, and there is no spelling of an
# override that is safe and also worth having. A deployment that must move it edits the library.
#
# NOT the cutover state directory, which is where the fence MARKER lives: that is the
# application's own data directory, and therefore writable by the application user (see
# DB_ENV_SNAPSHOT_DIR below, which was moved out of it for exactly this reason). Putting the
# identity in the marker would hand the account this recovers from the ability to aim the recovery
# re-fence at a database of its choosing.
#
# THE PROTECTED-HELPER HALF OF THIS IS A LIBRARY, SHARED WITH deploy.sh AND install.sh
# (o3d-2sm1.5 r31, Codex CRITICAL). Two rounds running, the finding was one rule with several
# readers: r30 inverted the precedence here and left the other two entrypoints handing
# DEPLOY_ADMIN_DATABASE_URL to a helper under the application checkout. So which bytes may run
# with that credential is decided in ONE place — scripts/lib/db-fence-protected.sh — and this
# script has no fence-script resolution of its own. It defines DB_FENCE_RECOVERY_DIR,
# DB_FENCE_IDENTITY_FILE, DB_FENCE_SCRIPT_COPY, file_sha256(), fence_record_script_digest(),
# publish_fence_script_copy(), db_fence_script_in_use() and the dry-run probe.
#
# SOURCED FROM THIS SCRIPT'S OWN DIRECTORY, NOT FROM ${APP_DIR}. It is read at startup, in the
# same instant as the body of this file and out of the same tree, so it adds no window the
# entrypoint itself does not already have — unlike the fence helper, which is executed several
# phases later, after the application account has had a cutover's worth of time to replace it.
# That difference is the whole reason the helper needs protecting and this file does not.
# ${IMS_SCRIPT_LIB_DIR} IS NOT RESOLVED HERE ANY MORE. It is pinned to the physical directory of the file
# bash is executing, and vetted, by THE STARTUP BLOCK at the top of this file (o3d-z5be r4/r5), before
# any other code runs. AND "IT ADDS NO WINDOW" ABOVE IS TRUE ONLY OF A TREE NOBODY BUT ROOT CAN WRITE
# (r5, Codex HIGH 1): bash reads this file incrementally and each library later still, so out of a tree
# another account can write that account can change a library between bash starting and the `source`
# below. That invocation is refused at the top of the file, best-effort, and is not supported.
# THIS SCRIPT'S OWN ABSOLUTE PATH, for the one message that tells an operator to re-run it with a
# credential on the invocation. `sudo -E scripts/update.sh` was a RELATIVE path: pasted from
# anywhere but the release tree it is "No such file or directory", and `-E` additionally needs
# SETENV in sudoers. An emergency instruction that fails when typed is worse than none
# (o3d-2sm1.5 r32, Codex HIGH).
#
# AND THIS ONE IS DELIBERATELY THE LOGICAL PATH, not the pinned physical one above (o3d-z5be r4). It is
# what an OPERATOR is told to type, so it has to be the documented name —
# ${IMS_DRIVER_PROGRAM_DIR}/update.sh — and not the versioned directory behind the pointer, which is a
# path that names one publication and will be swept once a later one supersedes it. The pin is for what
# ROOT READS; this is for what a person types.
IMS_ENTRYPOINT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
# shellcheck source=lib/db-fence-protected.sh
source "${IMS_SCRIPT_LIB_DIR}/db-fence-protected.sh" || {
  echo "FATAL: ${IMS_SCRIPT_LIB_DIR}/db-fence-protected.sh could not be sourced. It decides which bytes the connection fence may be executed with, and without it this run cannot fence a migration window. Nothing has been changed." >&2
  exit 1
}
# AND THE CRONTAB EXCLUSION (o3d-p9dq, Codex r26 HIGH). Round 22 gave install.sh an flock over the
# ${APP_USER} crontab and left this script outside it, so every fence, unfence and unwind below was
# an unserialized read-modify-write racing the six server actions that reconcile the same crontab
# from a browser. One protocol, stated once, joined by all three entrypoints.
# shellcheck source=lib/crontab-lock.sh
source "${IMS_SCRIPT_LIB_DIR}/crontab-lock.sh" || {
  echo "FATAL: ${IMS_SCRIPT_LIB_DIR}/crontab-lock.sh could not be sourced. It is the only exclusion between this script's crontab writes and the running application's, and without it a cutover can silently discard a schedule an operator has just saved. Nothing has been changed." >&2
  exit 1
}
# shellcheck source=lib/cutover-namespace.sh
source "${IMS_SCRIPT_LIB_DIR}/cutover-namespace.sh" || {
  echo "FATAL: ${IMS_SCRIPT_LIB_DIR}/cutover-namespace.sh could not be sourced. It is the only thing in this repository that creates a directory beneath a root-owned parent, takes ownership of one, or opens the shared cutover lock, and without it this run would have to resolve those paths by name as root. Nothing has been changed." >&2
  exit 1
}
# shellcheck source=lib/unit-environment.sh
source "${IMS_SCRIPT_LIB_DIR}/unit-environment.sh" || {
  echo "FATAL: ${IMS_SCRIPT_LIB_DIR}/unit-environment.sh could not be sourced. It is the only thing in this repository that asks systemd what composes a service's environment, and without it this run cannot establish that the file it read is what gives the application its DATABASE_URL. Nothing has been changed." >&2
  exit 1
}
# AND THE BYTES THIS RUN MAY EXECUTE AFTER IT HAS STARTED (o3d-kyqa / o3d-z5be). Sourced LAST of
# the five, because it reuses lib/db-fence-protected.sh's publication primitives rather than
# restating them: the seal test, the whole-tree manifest, the tree digest and the atomic publisher
# are that file's, and a second implementation of any of them would be the "one rule, several
# readers" defect this repository keeps finding.
# shellcheck source=lib/privileged-helpers.sh
source "${IMS_SCRIPT_LIB_DIR}/privileged-helpers.sh" || {
  echo "FATAL: ${IMS_SCRIPT_LIB_DIR}/privileged-helpers.sh could not be sourced. It is the only thing in this repository that publishes a root-owned copy of the helpers a privileged run executes, and without it this run would have to resolve them out of a checkout the service account owns. Nothing has been changed." >&2
  exit 1
}
# AND THE SNAPSHOT IS TAKEN HERE — in the same instant as the four libraries above and as the body
# of this file, which is the instant the operator accepted when they typed the command. Everything
# this run executes as root later is resolved out of that snapshot by privileged_helper_path() and
# re-checked against the digest recorded on this line, so no replacement made after it can reach a
# privileged exec. An unprivileged run publishes nothing and returns 0 (it executes nothing
# privileged, so it has nothing to refuse); a privileged run that could NOT publish stops here,
# before it has changed anything at all.
# AND A WRITE-NOTHING MODE WRITES NOTHING (o3d-z5be r5, Codex MEDIUM). This used to run unconditionally
# after the argument parser, so --dry-run and --print-fence-digest run as root created and flipped
# /etc/ims-cutover-driver/helpers and SWEPT older publications — while promising to change nothing. They
# publish no snapshot now, and say so in the note privileged_helper_path() quotes if anything ever asks
# one of them for a helper: a run that published no snapshot may execute no helper as root, which is the
# rule that already held for every unprivileged run.
if ! $DRY_RUN && ! $PRINT_FENCE_DIGEST; then
  publish_privileged_helper_set || {
    echo "FATAL: the root-owned copy of ${IMS_SCRIPT_LIB_DIR} could not be published to ${IMS_DRIVER_HELPER_DIR}: ${IMS_DRIVER_REASON:-no reason was recorded}. Every node helper this run would otherwise execute as root would have to be read back out of a directory the service account owns, minutes from now; it will not do that. Nothing else on this host has been changed — and where the reason above says a publication IS STANDING but could not be made durable (o3d-z5be r4), that publication is a complete, sealed, digested tree and the only thing missing is the flush to disk." >&2
    exit 1
  }
else
  IMS_DRIVER_PUBLISH_NOTE="this run is a write-nothing mode (--dry-run and --print-fence-digest) and published no root-owned snapshot, so it may execute no helper as root"
fi

# THE ADMIN CREDENTIAL (owner decision C3), loaded now that the library which owns that rule exists.
# db_admin_credential_load() takes the invocation first and ${DB_ADMIN_CREDENTIAL_FILE} second,
# REFUSES a copy of it left in the application's .env -- here, before anything is stopped, naming the
# file to move it to and never using the value -- and un-exports the variable, so a value typed on
# `sudo env DEPLOY_ADMIN_DATABASE_URL=... bash update.sh` is not inherited by every command this run
# starts as ${APP_USER}. (It used to be reassigned and so stayed exported.)
db_admin_credential_load "${APP_DIR}/.env" || die "The deploy admin credential could not be established (the reason is printed above). Nothing has been stopped and nothing has been changed."

# AND THE DEPLOYMENT METADATA IS RESOLVED HERE, not three hundred lines above (o3d-z5be). The read
# used to sit beside the .env reads at the top of this file, and it has to move down to here for one
# reason: privileged_deploy_meta_path() is defined by the library sourced immediately above, so a
# call before that line is `command not found` — which this file's `|| DEPLOY_META_SOURCE=""` would
# have turned into a silent fall back to the application-owned file, i.e. into the defect wearing the
# fix's clothes. Nothing between the old position and this one reads GIT_REPO_URL, GIT_BRANCH or
# GIT_DEPLOY_KEY_ENABLED; the clone that does is four thousand lines below.
# WHICH FILE ANSWERS, AND IT IS A DECISION RATHER THAN A FALLBACK (o3d-z5be).
#
# These three values steer the RE-CLONE of a production update: GIT_REPO_URL is the repository the
# code being installed comes from. They are read as DATA through env_file_value(), key by key, and
# never by sourcing — and the clone runs as ${APP_USER} with `--` before the URL, so no privilege is
# crossed at either step. What was still wrong is WHOSE ANSWER IT IS: ${APP_DIR}/.deploy-meta is in a
# directory ${APP_USER} owns, so the account the update is installing over chose where the update
# fetched from.
#
# install.sh now writes the same facts to ${IMS_DRIVER_DEPLOY_META}, root-owned and 0600, and that is
# the copy read here. The application-owned file is still read when there is no root-owned one — an
# installation whose last install.sh run predates this release has none, and refusing it would strand
# every such host — but the fall back is ANNOUNCED. An unnoticed fall back to the file this change
# exists to stop reading would be the finding with a longer code path.
DEPLOY_META_SOURCE=""
DEPLOY_META_SOURCE="$(privileged_deploy_meta_path)" || DEPLOY_META_SOURCE=""
if [[ -z "${DEPLOY_META_SOURCE}" ]]; then
  if [[ -f "${DEPLOY_META_FILE}" ]]; then
    DEPLOY_META_SOURCE="${DEPLOY_META_FILE}"
    warn "Reading the re-clone source from ${DEPLOY_META_FILE}, which ${APP_USER} owns. Why there is no root-owned copy is printed above."
    warn "Re-run scripts/install.sh from the release once and this becomes ${IMS_DRIVER_DEPLOY_META},"
    warn "which only root can write. Until then GIT_REPO_URL is a value the application account can change."
  fi
fi
if [[ -n "${DEPLOY_META_SOURCE}" ]]; then
  GIT_REPO_URL="$(env_file_value GIT_REPO_URL "${DEPLOY_META_SOURCE}")"
  GIT_BRANCH="$(env_file_value GIT_BRANCH "${DEPLOY_META_SOURCE}")"
  GIT_DEPLOY_KEY_ENABLED="$(env_file_value GIT_DEPLOY_KEY_ENABLED "${DEPLOY_META_SOURCE}")"
fi
# WHERE THE CRONTAB RECONCILIATION LOCK LIVES, AND WHY IT IS NOT THE STATE DIRECTORY (o3d-txoe).
#
# FIRST ARGUMENT: ${CUTOVER_ROOT_DIR}, the root-owned cutover namespace. Every component of it is
# root-owned and writable by nobody else, so ${APP_USER} cannot rename any of them and the pathname
# therefore resolves to ONE inode for this script and for lib/crontab-reconcile-lock.ts alike. It
# used to be the StateDirectory, which systemd creates OWNED BY ${APP_USER} — and `rename(2)` needs
# write permission on the PARENT and nothing at all on what it moves, so that account could put the
# root-owned lock directory aside and leave its own at the name. Both writers then reported an
# exclusion neither had.
#
# SECOND ARGUMENT: where the lock USED TO BE, so that a predecessor build — which still resolves it
# there — is excluded during the one rollout window in which the two builds disagree. The bridge is
# conditional on a precondition the library checks and says out loud when it declines; see
# prepare_legacy_crontab_lock() in scripts/lib/crontab-lock.sh. The two components come from the
# library, so no entrypoint has a path of its own to get wrong.
crontab_lock_paths "${CUTOVER_ROOT_DIR}" "${DATA_DIR}"
# --dry-run is documented to work unprivileged, and every crontab body it reaches returns after
# printing what it would do and before any write. See the library for why that is the one path
# through with_crontab_lock that does not hold the lock.
CRONTAB_LOCK_DRY_RUN="${DRY_RUN}"

# ---------------------------------------------------------------------------
# THE DIGEST-REPORT MODE, AND IT IS THE FIRST THING THAT CAN HAPPEN AFTER THE LIBRARY IS READ
# (o3d-2sm1.5 r35, Codex HIGH).
#
# IMS_FENCE_ARTEFACT_SHA256 is a REQUIRED input, published WITH the release, and the host that
# produces it is a clean checkout of the tag with `npm ci` run in it. r34 printed the candidate
# digest from --dry-run, first thing inside require_fenceable_database() — which is ahead of every
# refusal THAT function can return, and behind every refusal this script takes on the way to it.
# ${APP_DIR} defaults to /opt/one-two-inventory, which a build host does not have, and the layout
# gate several hundred lines below refuses on a missing ${APP_DIR}/.env in any case. So the one
# machine that must publish the value could not print it.
#
# THIS RUNS BEFORE ALL OF THEM — the installation gate, the .env reads, the service-port gate, the
# database checks and every fence gate — because it needs nothing any of them are about. It is
# placed HERE, immediately after the source, because the library is the only thing it does need:
# there is nothing between the argument loop and this line that touches ${APP_DIR}, and a test
# runs the literal documented command from a checkout with no installation, no .env, no database
# and no fence to prove it.
#
# THE TREE IS THIS SCRIPT'S OWN CHECKOUT and not ${APP_DIR}: ${IMS_ENTRYPOINT_PATH} is
# <checkout>/scripts/update.sh, so dirname twice is the release tree the operator typed the
# command out of. A digest resolved from ${APP_DIR} would be the target's answer to a question
# only the release can answer.
if $PRINT_FENCE_DIGEST; then
  # AND THIS SCRIPT SAYS WHICH HELPER, the way it does for every other fence path: the library
  # never works out where the checkout's helper is, and a digest-report mode that let it would be
  # a second answer to the one question the library is not allowed to answer.
  DB_FENCE_SCRIPT="$(dirname "$(dirname "${IMS_ENTRYPOINT_PATH}")")/scripts/fence-db-connections.mjs"
  db_fence_report_candidate_digest || exit 1
  exit 0
fi
# Did the identity this run is fencing with come from that record rather than from
# ${APP_DIR}/.env? Only then are the two .env-drift questions in fence_db_connections() skipped —
# they are questions about a file that is gone, and the record is the better answer to both.
DB_FENCE_IDENTITY_FROM_RECORD=false
# Is this run ADOPTING a fence a previous run left standing, rather than raising one of its own?
# Only a run that RAISES a fence may write the recovery record: the record describes the fence on
# the database, and an adoption that rewrote it would replace the one account of what that fence
# was aimed at with this run's opinion of it (o3d-2sm1.5 r30, Codex CRITICAL).
DB_FENCE_ADOPTING=false
# Why the recovery record could not be read, for the refusal that names it.
DB_FENCE_RECOVERY_REASON="the recovery record has not been read yet"
# How ${APP_DIR}/.env and the record disagree, for the refusal that names both.
DB_FENCE_IDENTITY_MISMATCH=""
# ---------------------------------------------------------------------------
DB_OBJECT_ACCESS_SCRIPT="${APP_DIR}/scripts/check-app-db-object-access.mjs"
# ---------------------------------------------------------------------------
# THE APPLICATION'S CONNECTION IDENTITY: SUPPLIED TO THE FENCE, NEVER WORKED OUT BY IT
# (o3d-2sm1.5 r19).
#
# scripts/fence-db-connections.mjs used to derive the host, port, role and database THE
# APPLICATION connects to — first by reading the URL itself, then through node-postgres's own
# resolution, then from the deploy shell's PG* variables, then from the service's environment
# file, then from `systemctl show`. Seven rounds; each answer locally correct; each uncovering
# another layer beneath it — PassEnvironment=, UnsetEnvironment=, wildcard EnvironmentFile=
# globs, the .env.development*/.env.test* overlays Next loads in other modes, a unit with no
# WorkingDirectory=, and DATABASE_URL's own precedence chain. The question is UNBOUNDED, because
# the composition rules belong to systemd, Next and libpq at once and any of them may add a
# layer. So it is no longer asked: the four values are REQUIRED on the fence's command line, and
# a fence that is not given them refuses to fence anything.
#
# THIS is where they come from, and the operator types nothing new for it: DATABASE_URL, split by
# a reader that ACCEPTS ONLY A URL STATING ALL FOUR. That strictness is what CLOSES the question
# rather than narrowing it — PGHOST, PGPORT, PGUSER and PGDATABASE are consulted by libpq and by
# `pg` ONLY for values the connection string leaves out, so a URL that states all four cannot be
# moved by any environment, in any process, under any of those three systems. Everything else —
# no port, no path, more than one path segment, an identity-bearing query parameter, a
# percent-escape this refuses to decode — is a REFUSAL that stops the run before anything is
# stopped or migrated. Never a default, and never a guess at what was meant.
#
# On success it sets DB_IDENTITY_HOST/PORT/USER/DATABASE and DB_FENCE_IDENTITY_ARGS. On failure
# it leaves all of them empty and puts the reason in DB_IDENTITY_REASON; fence_db_connections()
# then dies with that reason rather than fencing a connection nobody has identified.
DB_IDENTITY_HOST=""
DB_IDENTITY_PORT=""
DB_IDENTITY_USER=""
DB_IDENTITY_DATABASE=""
DB_IDENTITY_REASON="DATABASE_URL has not been read yet"
DB_FENCE_IDENTITY_ARGS=()

resolve_db_identity() {
  local url="${1:-}" rest authority userinfo hostport path host port user database query
  local -a pairs
  DB_IDENTITY_HOST=""; DB_IDENTITY_PORT=""; DB_IDENTITY_USER=""; DB_IDENTITY_DATABASE=""
  DB_FENCE_IDENTITY_ARGS=()

  if [[ -z "$url" ]]; then
    DB_IDENTITY_REASON="DATABASE_URL is not set, so there is no application connection to name"
    return 1
  fi
  case "$url" in
    postgres://*)   rest="${url#postgres://}" ;;
    postgresql://*) rest="${url#postgresql://}" ;;
    *) DB_IDENTITY_REASON="DATABASE_URL does not begin with postgres:// or postgresql://"; return 1 ;;
  esac
  case "$rest" in
    */*) authority="${rest%%/*}"; path="${rest#*/}" ;;
    *)   DB_IDENTITY_REASON="DATABASE_URL states no database: there is no /<database> after the host"; return 1 ;;
  esac
  # The userinfo ends at the LAST '@' of the authority, which is the rule both WHATWG URL and
  # node-postgres follow, and it is the only reason a password containing '@' works at all.
  case "$authority" in
    *@*) userinfo="${authority%@*}"; hostport="${authority##*@}" ;;
    *)   DB_IDENTITY_REASON="DATABASE_URL states no role: there is no user@ in front of the host"; return 1 ;;
  esac
  user="${userinfo%%:*}"
  case "$hostport" in
    \[*\]:*) host="${hostport%%]:*}]"; port="${hostport##*]:}" ;;
    \[*)     DB_IDENTITY_REASON="DATABASE_URL states no port for the address ${hostport}"; return 1 ;;
    *:*)     host="${hostport%:*}";    port="${hostport##*:}" ;;
    *)       DB_IDENTITY_REASON="DATABASE_URL states no port: without one the connection takes PGPORT, or 5432, and which server it reaches is not stated by the URL"; return 1 ;;
  esac
  database="${path%%\?*}"
  query=""
  case "$path" in *\?*) query="${path#*\?}" ;; esac

  [[ -n "$user" ]]     || { DB_IDENTITY_REASON="DATABASE_URL states an empty role"; return 1; }
  [[ -n "$host" ]]     || { DB_IDENTITY_REASON="DATABASE_URL states an empty host"; return 1; }
  [[ -n "$database" ]] || { DB_IDENTITY_REASON="DATABASE_URL states an empty database name"; return 1; }
  case "$database" in */*) DB_IDENTITY_REASON="DATABASE_URL has more than one path segment (${path}), so which of them is the database is not stated"; return 1 ;; esac
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || { DB_IDENTITY_REASON="DATABASE_URL states the port '${port}', which is not a port number"; return 1; }
  # PERCENT-ESCAPES ARE REFUSED, NOT DECODED. Decoding is a reimplementation, and this reader
  # exists because reimplementations were the problem; a role or database written with one must
  # be written plainly, or the fence is not run.
  case "${user}${host}${database}" in *%*) DB_IDENTITY_REASON="DATABASE_URL percent-escapes part of its role, host or database, and this will not decode it — write them plainly or run with --skip-migrate"; return 1 ;; esac
  # WHITESPACE would also be a value this cannot hand on unambiguously.
  case "${user}${host}${database}${port}" in *[[:space:]]*) DB_IDENTITY_REASON="DATABASE_URL states a role, host or database containing whitespace"; return 1 ;; esac
  # AND NOT ONE PERCENT ESCAPE ANYWHERE IN THE QUERY STRING (o3d-2sm1.5 r20, Codex CRITICAL).
  # The scan below compares RAW key bytes, and the driver does not: pg-connection-string runs the
  # query through URLSearchParams, which decodes the KEY as well as the value. Measured against
  # the installed pg-connection-string, `?ho%73t=other-cluster` yields host=other-cluster,
  # `?po%72t=6543` yields port=6543 and `?u%73er=other` yields user=other — every one of them past
  # a scan looking for `host`, `port` and `user`. So the URL's authority would state four values,
  # this reader would hand those four to the fence, and the application would connect to a
  # different cluster: the fence, the migration and the release all correct about a database
  # nothing uses. Decoding it here to compare properly is the reimplementation this reader exists
  # to avoid, so ANY escape in the query is refused instead — the same answer the role, host and
  # database already get one check above, applied to the part that names them again.
  if [[ -n "$query" ]]; then
    case "$query" in *%*) DB_IDENTITY_REASON="DATABASE_URL percent-escapes something in its query string, and this will not decode it to find out whether the escape spells host, port, user or dbname — node-postgres decodes query KEYS, so ?ho%73t= reaches the driver as host= and moves the connection off the address the URL states. Write the query plainly, or run with --skip-migrate"; return 1 ;; esac
  fi
  if [[ -n "$query" ]]; then
    IFS='&' read -r -a pairs <<<"$query"
    local pair name
    for pair in "${pairs[@]}"; do
      name="${pair%%=*}"
      case "$name" in
        host|port|user|dbname|database)
          DB_IDENTITY_REASON="DATABASE_URL carries ?${name}= in its query string, which node-postgres uses in preference to the authority — so the URL does not connect where it appears to. Delete it"
          return 1 ;;
      esac
    done
  fi

  DB_IDENTITY_HOST="$host"
  DB_IDENTITY_PORT="$port"
  DB_IDENTITY_USER="$user"
  DB_IDENTITY_DATABASE="$database"
  DB_IDENTITY_REASON=""
  DB_FENCE_IDENTITY_ARGS=(
    "--app-host=${host}"
    "--app-port=${port}"
    "--app-user=${user}"
    "--app-database=${database}"
  )
  return 0
}

# The refusal every fence mode goes through: four values or nothing happens.
require_db_identity() {
  [[ "${#DB_FENCE_IDENTITY_ARGS[@]}" -eq 4 ]] && return 0
  return 1
}

# ---------------------------------------------------------------------------
# WHAT CAN DEFINE ONE VARIABLE FOR THIS SERVICE?
# (o3d-2sm1.5 r20 CRITICAL, r21, r28, r44; ONE DEFINITION since o3d-rret)
#
# unit_env_var_sole_source(), its five bus readers and the DATABASE_URL wrapper over it live in
# scripts/lib/unit-environment.sh, sourced above, and are defined nowhere else. Read that file's
# header for the doctrine, for why the `layer` argument exists, and for what is deliberately NOT
# asked here.
#
# # THIS FILE IS WHERE THE RULE WAS GENERALISED (r28): the round that added the port resolver
# read `Environment=PORT=` as authoritative one screen below the paragraph saying a directive
# is not the composed environment. Both callers here — the DATABASE_URL wrapper and
# unit_listen_port()'s `PORT directive` — now reach the one definition through the library.
#
# WHAT THIS FILE STILL OWNS: the message the DATABASE_URL call sites read. It is declared here
# rather than in the library because install.sh assigns it twice, and moving the initialisation
# would change which of those assignments is in effect.
DB_IDENTITY_SOURCE_REASON="the service's environment has not been asked about yet"

# ---------------------------------------------------------------------------
# WHICH PORT DOES THE UNIT ACTUALLY LISTEN ON? (o3d-2sm1.5 r27, Codex HIGH)
#
# Asked of the LOADED unit configuration, over systemd's own bus, through the same three helpers
# the DATABASE_URL question goes through — bus_unit_property(), bus_read_strings() and
# bus_array_count() — and for the same reason: `systemctl show` renders a property as one line of
# space-joined values, so where one array element ends and the next begins has to be guessed at,
# while busctl states the signature and the array's own element count in front of the elements.
#
# TWO PROPERTIES CAN PIN THE PORT AND BOTH ARE READ:
#
#   Environment=PORT=<n>          an `as`. Next reads PORT out of its environment.
#   ExecStart=... -p <n>          an `a(sasbttttuii)`. install.sh writes the port here literally
#                                 (`next start -p ${APP_PORT}`); a stage unit writes both.
#
# WHEN THE TWO DISAGREE THIS REFUSES. Next's CLI flag does beat the environment variable, so an
# answer exists — but "work out which of several definitions wins" is the unbounded question this
# script never asks (see the EnvironmentFile= scan above, which refuses a second file WITHOUT
# reading it for exactly that reason), and a unit whose two records of its own port disagree is a
# unit somebody edited half-way. Naming both and stopping is the honest move.
#
# VERIFIED AGAINST THIS HOST'S REAL UNITS before it was made fatal. ims-stage-dev.service pins
# `Environment=PORT=3000` and `ExecStart=/usr/bin/npm run dev -- --hostname 0.0.0.0 --port 3000`;
# ims-e2e-dev.service pins `Environment=PORT=3002` and `--port 3002`. Both agree, both are read,
# and NEITHER of their .env files mentions APP_PORT at all — which is the whole finding: the file
# this script used to believe is silent about the fact it was believed for.
#
# RE-VERIFIED AGAINST THE SAME UNITS FOR r28, read-only: both of them ALSO load an
# `EnvironmentFile=-<their own .env>` with ignore_errors=yes, so the Environment=PORT= each pins
# is NOT the last word on their port — the `directive` layer refuses both, naming the file. It
# changes neither answer, because the ExecStart= flag decides first for both; it is exactly the
# unit shape that would have been believed wrongly with the flag removed.
#
# NOTHING HERE READS ${APP_DIR}/.env, and nothing here is influenced by it.
UNIT_PORT=""
UNIT_PORT_SOURCE=""
UNIT_PORT_REASON="the service's listening port has not been asked about yet"
unit_listen_port() {
  local unit="${1:-}" object rendering count element value index
  local env_port="" exec_port=""

  UNIT_PORT=""
  UNIT_PORT_SOURCE=""
  UNIT_PORT_REASON=""

  if [[ -z "$unit" ]]; then
    UNIT_PORT_REASON="no systemd unit was identified for the application, so nothing can say which port it listens on"
    return 1
  fi
  if ! command -v busctl >/dev/null 2>&1; then
    UNIT_PORT_REASON="busctl — systemd's own bus client, shipped beside systemctl — is not available, so ${unit}'s loaded configuration cannot be read and the port it listens on is unknown"
    return 1
  fi

  # LoadUnit, not GetUnit: the same load `systemctl show` performs, which starts nothing and
  # queues no job, and which answers for a unit the manager has not loaded yet.
  rendering="$(busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager LoadUnit s "$unit" 2>/dev/null)" || rendering=''
  if ! bus_read_strings "$rendering" || [[ "${#BUS_STRINGS[@]}" -ne 1 || -z "${BUS_STRINGS[0]}" ]]; then
    UNIT_PORT_REASON="systemd would not say where ${unit} lives on its bus, so the port it listens on is unknown"
    return 1
  fi
  object="${BUS_STRINGS[0]}"

  rendering="$(bus_unit_property "$object" Unit LoadState)" || rendering=''
  if ! bus_read_strings "$rendering" || [[ "${#BUS_STRINGS[@]}" -ne 1 ]]; then
    UNIT_PORT_REASON="systemd would not answer for ${unit}'s LoadState, so the port it listens on is unknown"
    return 1
  fi
  if [[ "${BUS_STRINGS[0]}" != "loaded" ]]; then
    UNIT_PORT_REASON="systemd reports ${unit} as '${BUS_STRINGS[0]:-unknown}' rather than loaded, so the port it listens on cannot be read"
    return 1
  fi

  # Environment=, matched on the element NAME — everything before the first `=` — exactly as the
  # DATABASE_URL scan matches, so NEXT_PUBLIC_PORT= is not PORT and never can be.
  rendering="$(bus_unit_property "$object" Service Environment)" || rendering=''
  if ! bus_read_strings "$rendering"; then
    UNIT_PORT_REASON="systemd's rendering of ${unit}'s Environment= does not close its quoting, so it is not a rendering this can read"
    return 1
  fi
  count="$(bus_array_count "$rendering" as)" || count=''
  if [[ -z "$count" || "$count" -ne "${#BUS_STRINGS[@]}" ]]; then
    UNIT_PORT_REASON="systemd stated ${count:-no} Environment= element(s) for ${unit} and ${#BUS_STRINGS[@]} were read out of the rendering, so it is not being read the way systemd wrote it"
    return 1
  fi
  for (( index = 0; index < ${#BUS_STRINGS[@]}; index++ )); do
    element="${BUS_STRINGS[index]}"
    [[ "${element%%=*}" == "PORT" ]] || continue
    # A later assignment of the same name in ONE Environment= list replaces an earlier one. That
    # is systemd's documented rule for a single list, not a precedence question between sources,
    # so the last is taken rather than refused.
    env_port="${element#*=}"
  done
  if [[ -n "$env_port" ]] && ! valid_tcp_port "$env_port"; then
    UNIT_PORT_REASON="${unit} sets Environment=PORT=${env_port}, which is not a decimal TCP port in 1-65535"
    return 1
  fi

  # ExecStart=. Its strings arrive in argv order, so `--port 3000` is read as the pair it is.
  rendering="$(bus_unit_property "$object" Service ExecStart)" || rendering=''
  if ! bus_read_strings "$rendering"; then
    UNIT_PORT_REASON="systemd's rendering of ${unit}'s ExecStart= does not close its quoting, so it is not a rendering this can read"
    return 1
  fi
  count="$(bus_array_count "$rendering" 'a(sasbttttuii)')" || count=''
  if [[ -z "$count" ]]; then
    UNIT_PORT_REASON="systemd would not state how many ExecStart= commands ${unit} has, so what it starts — and on which port — cannot be read"
    return 1
  fi
  if [[ "$count" -eq 0 ]]; then
    UNIT_PORT_REASON="${unit} declares no ExecStart= at all, so it starts nothing and there is no listening port to poll"
    return 1
  fi
  if [[ "$count" -ne 1 ]]; then
    UNIT_PORT_REASON="${unit} declares ${count} ExecStart= commands. Exactly one is expected of the application service, and which of several holds the listening port is not a question this will guess at"
    return 1
  fi
  for (( index = 0; index < ${#BUS_STRINGS[@]}; index++ )); do
    element="${BUS_STRINGS[index]}"
    value=""
    case "$element" in
      --port|-p)
        if (( index + 1 < ${#BUS_STRINGS[@]} )); then value="${BUS_STRINGS[index + 1]}"; fi
        ;;
      --port=*) value="${element#--port=}" ;;
      -p=*) value="${element#-p=}" ;;
      *) continue ;;
    esac
    if ! valid_tcp_port "$value"; then
      UNIT_PORT_REASON="${unit}'s ExecStart= carries the port option '${element}' whose value '${value}' is not a decimal TCP port in 1-65535, so what it starts cannot be polled"
      return 1
    fi
    if [[ -n "$exec_port" && "$exec_port" != "$value" ]]; then
      UNIT_PORT_REASON="${unit}'s ExecStart= names two different ports, ${exec_port} and ${value}. Which one the program binds is a question about that program and not about the unit"
      return 1
    fi
    exec_port="$value"
  done

  if [[ -n "$exec_port" && -n "$env_port" && "$exec_port" != "$env_port" ]]; then
    UNIT_PORT_REASON="${unit} pins its port twice and the two disagree: ExecStart= says ${exec_port} and Environment=PORT= says ${env_port}. One of them is what the service binds and the other is what somebody believes it binds; make them the same and re-run"
    return 1
  fi
  if [[ -n "$exec_port" ]]; then
    UNIT_PORT="$exec_port"
    UNIT_PORT_SOURCE="${unit}'s own ExecStart="
    return 0
  fi
  if [[ -n "$env_port" ]]; then
    # AND NOTHING COMPOSED LATER MAY BE ABLE TO MOVE IT (o3d-2sm1.5 r28, Codex HIGH).
    #
    # `Environment=PORT=` is a DIRECTIVE, and a directive is not the composed environment. r27
    # read it and called it authoritative — in the same file that had already established, for
    # DATABASE_URL, that it is not: systemd applies EnvironmentFile= after Environment=, a `zz-`
    # drop-in's EnvironmentFile= lands last of all, UnsetEnvironment= is applied as the FINAL
    # step, and a PAM stack under PAMName= runs later still. A unit with `Environment=PORT=3000`,
    # an `EnvironmentFile=-` naming the APPLICATION'S OWN dotenv file, and no CLI flag binds
    # whatever PORT that account writes into it, while this returned 3000 — and the APP_PORT
    # cross-check at the port gate cannot see that, because the name in the file would be PORT and
    # not APP_PORT. The health poll then goes to an address the service never bound: no answer,
    # and a healthy deployment is stopped and re-fenced; or an answer from something else, which
    # the build-id probe cannot tell apart from the service.
    #
    # So the doctrine that was written for one variable is now ASKED FOR THIS ONE, through the
    # same function — see unit_env_var_sole_source() in lib/unit-environment.sh, whose `directive`
    # layer refuses every environment source composed after Environment=. On the installed unit
    # that means a port
    # pinned ONLY in Environment= is refused outright, because that unit loads an environment
    # file; install.sh writes the port literally into ExecStart= (`next start -p <port>`), which
    # is the branch above and needs none of this.
    if ! unit_env_var_sole_source PORT directive "" "$unit"; then
      UNIT_PORT_REASON="${unit} pins its port only in Environment=PORT=${env_port}, and a directive is not the composed environment: ${ENV_VAR_SOURCE_REASON}"
      return 1
    fi
    UNIT_PORT="$env_port"
    UNIT_PORT_SOURCE="${unit}'s own Environment=PORT=, which nothing composed after it can redefine"
    return 0
  fi
  UNIT_PORT_REASON="${unit} pins no port at all: its ExecStart= names none and it sets no Environment=PORT=, so the port it listens on is decided somewhere this cannot read — by the application's own loader, or by a default inside the program. Pin it in the unit's ExecStart= (an --port <port> flag, which nothing composed later can move), or state it on this script's invocation as IMS_APP_PORT=<port>. Environment=PORT= alone is only accepted from a unit that loads no environment file, because systemd applies those after it"
  return 1
}

# WHERE THE POLLED PORT COMES FROM, in order, and ${APP_DIR}/.env is not in the list.
#
# The root invocation first — it is the operator, and it is the one input to this script the
# application cannot write (the same standing it has for IMS_APP_DIR and IMS_SERVICE_UNIT) — then
# the unit's own loaded configuration. There is no third source and no default: a guessed 3000
# for a service listening on 8080 polls a URL nothing serves just as surely as a malformed value
# does, and, unlike a malformed value, it does it silently.
resolve_app_port() {
  APP_PORT=""
  APP_PORT_SOURCE=""
  APP_PORT_REASON=""

  if [[ -n "${IMS_APP_PORT:-}" ]]; then
    if ! valid_tcp_port "${IMS_APP_PORT}"; then
      APP_PORT_REASON="IMS_APP_PORT was given on this run's invocation as '${IMS_APP_PORT}', and it is not a decimal TCP port in 1-65535"
      return 1
    fi
    APP_PORT="${IMS_APP_PORT}"
    APP_PORT_SOURCE="the IMS_APP_PORT deployment input on this run's invocation"
    return 0
  fi

  if unit_listen_port "${SERVICE_UNIT:-}"; then
    APP_PORT="${UNIT_PORT}"
    APP_PORT_SOURCE="${UNIT_PORT_SOURCE}"
    return 0
  fi
  APP_PORT_REASON="${UNIT_PORT_REASON}"
  return 1
}

# ---------------------------------------------------------------------------
# AND DOES THE SOCKET THAT ANSWERED BELONG TO THE SERVICE? (o3d-2sm1.5 r27, Codex HIGH)
#
# Knowing the right port is half the question. A health check that proves only that SOMETHING
# answered is the same class of not-a-check as a recorded backend nobody consulted: the run's
# point of no return is armed by that answer, and past it the exit trap explicitly refuses to
# stop the service. The build-id probe does not close this on its own — /_next/static/<BUILD_ID>/
# is served out of the application's own build output, so anything started from this tree (a
# predecessor that survived the stop, an operator's `next start` in a screen session, the e2e rig
# pointed at the wrong directory) answers it exactly as the service does.
#
# So the listener is asked who it is, by the same two routes deploy.sh's dev path uses, and BOTH
# are accepted because each covers where the other cannot see:
#
#   the control group — systemd tears a unit's cgroup down when it stops it, so a process that
#     survived the stop cannot be inside the one the new start created; and
#   the process tree — the same question on a host whose /proc/<pid>/cgroup this cannot read
#     (cgroup v1, a container): is the pid a descendant of the unit's CURRENT MainPID, which is
#     the process this run's `systemctl start` created.
#
# EVERY pid holding the port must answer to one of them. "One of them is ours" is not an answer
# when the question is which process the health check reached.
RESPONDER_PIDS=""
RESPONDER_REASON="the socket on the application's port has not been attributed yet"

# EVERY MATCHING ROW, NOT EVERY MATCHING PID (o3d-2sm1.5 r28, Codex HIGH).
#
# The reader this replaces was one pipeline: select the rows `ss -ltnp` prints for ${APP_PORT},
# then `grep -oE 'pid=[0-9]+'` them. That grep SILENTLY DROPS a row it cannot attribute — and a
# dropped row is not an absent listener. With SO_REUSEPORT several sockets can be bound to the
# same port and the kernel hands an incoming connection to ONE of them, so a box holding two —
# one the unit's, one a process whose owner this shell cannot see — produced a pid list holding
# only the trusted holder. Every pid in it then verified against the unit, the proof passed, and
# the health request that decides the point of no return could have been answered by the other
# socket. The empty-list refusal below never fired, because the list was not empty: it covered
# only the case where EVERY row was unattributable.
#
# So the ROWS are counted, and the unattributable ones are counted separately. An unattributable
# holder is an unknown, not an absent one, and the proof now refuses on that count rather than on
# whatever survived a filter.
PORT_LISTENER_ROWS=0
PORT_LISTENER_UNATTRIBUTED=0
PORT_LISTENER_PIDS=""
port_listener_scan() {
  local rows row pids
  PORT_LISTENER_ROWS=0
  PORT_LISTENER_UNATTRIBUTED=0
  PORT_LISTENER_PIDS=""
  # `$4 ~ p` selects the row, and the WHOLE row is kept: `pid=<n>` appears only in ss's process
  # column, so the per-row read below does not need awk to pick a field out for it.
  rows="$(ss -ltnp 2>/dev/null | awk -v p=":${APP_PORT}\$" '$4 ~ p' || true)"
  while IFS= read -r row; do
    [[ -n "$row" ]] || continue
    PORT_LISTENER_ROWS=$(( PORT_LISTENER_ROWS + 1 ))
    # ONE ROW CAN NAME SEVERAL PIDS — a forking server's children share the listening socket and
    # ss lists them all in the one process column — so every pid on the row is collected. A row
    # naming NONE is what makes the whole answer unknown, and it is counted, not discarded.
    pids="$(printf '%s\n' "$row" | grep -oE 'pid=[0-9]+' | cut -d= -f2 || true)"
    if [[ -z "$pids" ]]; then
      PORT_LISTENER_UNATTRIBUTED=$(( PORT_LISTENER_UNATTRIBUTED + 1 ))
      continue
    fi
    PORT_LISTENER_PIDS+="${pids}"$'\n'
  done <<< "$rows"
  PORT_LISTENER_PIDS="$(printf '%s' "$PORT_LISTENER_PIDS" | grep -E '^[0-9]+$' | sort -u || true)"
}

# Is this pid inside ${SERVICE_UNIT}'s control group? The unified hierarchy line first, then the
# first line of a v1 /proc/<pid>/cgroup, because the two are rendered differently.
pid_in_service_cgroup() {
  local pid="$1" pid_cg unit_cg
  pid_cg="$(sed -n 's#^0::##p' "/proc/${pid}/cgroup" 2>/dev/null | head -1)"
  [[ -n "$pid_cg" ]] || pid_cg="$(head -1 "/proc/${pid}/cgroup" 2>/dev/null | cut -d: -f3- || true)"
  [[ -n "$pid_cg" ]] || return 1
  unit_cg="$(systemctl show -p ControlGroup --value "${SERVICE_UNIT}" 2>/dev/null || true)"
  [[ -n "$unit_cg" ]] || return 1
  [[ "$pid_cg" == "$unit_cg" || "$pid_cg" == "${unit_cg}/"* ]]
}

# The same question by a second route: is the pid a descendant of the unit's current MainPID?
pid_in_service_process_tree() {
  local pid="$1" main cur hops
  main="$(systemctl show -p MainPID --value "${SERVICE_UNIT}" 2>/dev/null || true)"
  [[ "$main" =~ ^[0-9]+$ && "$main" -gt 1 ]] || return 1
  cur="$pid"
  hops=0
  while [[ "$cur" =~ ^[0-9]+$ && "$cur" -gt 1 && "$hops" -lt 32 ]]; do
    [[ "$cur" != "$main" ]] || return 0
    cur="$(awk '/^PPid:/{print $2}' "/proc/${cur}/status" 2>/dev/null || true)"
    hops=$(( hops + 1 ))
  done
  return 1
}

prove_service_owns_port() {
  local pids pid
  RESPONDER_PIDS=""
  RESPONDER_REASON=""
  if ! command -v ss >/dev/null 2>&1; then
    RESPONDER_REASON="ss (iproute2) is not available, so nothing here can say which process holds :${APP_PORT}"
    return 1
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    RESPONDER_REASON="systemctl is not available, so the socket on :${APP_PORT} cannot be attributed to ${SERVICE_UNIT}"
    return 1
  fi
  port_listener_scan
  if (( PORT_LISTENER_ROWS == 0 )); then
    RESPONDER_REASON="something answered on :${APP_PORT}, but 'ss -ltnp' reports no listening socket on that port at all, so the process behind the response cannot be identified"
    return 1
  fi
  # EVERY ROW, BEFORE ANY PID IS VERIFIED. A single unattributable holder is enough: it may be the
  # socket the health request reached, and nothing here can say that it was not.
  if (( PORT_LISTENER_UNATTRIBUTED > 0 )); then
    RESPONDER_REASON="'ss -ltnp' shows ${PORT_LISTENER_ROWS} listening socket(s) on :${APP_PORT} and attributes ${PORT_LISTENER_UNATTRIBUTED} of them to no pid at all. An unattributable holder is an unknown and not an absent one — with SO_REUSEPORT the kernel may hand the health request to that socket rather than to ${SERVICE_UNIT}'s own — so the process behind the response cannot be identified"
    return 1
  fi
  pids="$PORT_LISTENER_PIDS"
  if [[ -z "$pids" ]]; then
    RESPONDER_REASON="'ss -ltnp' shows ${PORT_LISTENER_ROWS} listening socket(s) on :${APP_PORT} and no pid could be read out of any of them, so the process behind the response cannot be identified"
    return 1
  fi
  for pid in $pids; do
    if pid_in_service_cgroup "$pid" || pid_in_service_process_tree "$pid"; then
      continue
    fi
    RESPONDER_REASON="pid ${pid} holds the listening socket on :${APP_PORT} and belongs to neither ${SERVICE_UNIT}'s control group nor its process tree, so it is not a process this run started"
    return 1
  done
  RESPONDER_PIDS="$(printf '%s' "$pids" | tr '\n' ' ')"
  RESPONDER_PIDS="${RESPONDER_PIDS% }"
  return 0
}
# The refusal every fence mode goes through, beside require_db_identity: four values, AND a
# service whose DATABASE_URL nothing but that file can define.
require_env_file_is_sole_definition() {
  env_file_is_sole_database_url_source "${APP_DIR}/.env" "${SERVICE_UNIT:-}"
}

# `.env` was read above, so DATABASE_URL is in hand. A failure here is not fatal at this
# point — it is fatal in fence_db_connections() below, with the reason printed, before anything
# is stopped or migrated.
resolve_db_identity "${DATABASE_URL:-}" || true

# ---------------------------------------------------------------------------
# WHAT AN OPERATOR IS TOLD TO RUN (o3d-2sm1.5 r32, Codex HIGH x2)
#
# NOT A COMMAND LINE. r31 fixed which bytes this script executes and left every printed
# instruction describing the world before it, which produced two separate defects of the same
# kind:
#
#   * the printed `--release` line named the protected copy but had NO WAY TO OBTAIN
#     DEPLOY_ADMIN_DATABASE_URL. The helper's `.env` load resolved against its own mirrored
#     location, and the mirror holds no `.env`; this script's own copy of the variable lives in
#     THIS shell and not in the operator's. Pasted, it failed while the database stayed fenced.
#   * the re-fence banner — printed at the one moment when the schema has moved and the fence is
#     down — still said `node ${DB_FENCE_SCRIPT} --fence`, the application-owned path, handing the
#     admin credential to whatever is at it.
#
# So both are now ROOT-OWNED WRAPPERS, written by db_fence_publish_operator_wrappers() out of the
# artefact this run resolved, with the state file and the four identity values baked in. They take
# the credential from their own environment or from ${APP_DIR}/.env with the same reader
# env_file_value() uses, re-verify the artefact digest before exec, and run as ${APP_USER}. There
# is nothing to fill in and nothing to paste wrongly.
#
# AND THE INSTRUCTION IS NOT THE BARE PATH (o3d-2sm1.5 r33, Codex HIGH). Those wrappers are
# root-owned and 0700. The operator most likely to be reading this banner launched the cutover
# with `sudo bash scripts/...` and is back in a NON-ROOT shell, where pasting a bare path gives
# `Permission denied` while the database is still fenced. ${DB_FENCE_SUDO_PREFIX} carries the
# privilege transition, and it is empty only on a box with no sudo — which is a box this run
# cannot have been launched on as anything but root, so the reader is root there.
#
# ONE ASSIGNMENT EACH, and every banner in this file prints these two variables rather than
# composing a command of its own: that is the same "one rule, several readers" discipline the
# fence library exists for, applied to the text.
DB_FENCE_RELEASE_CMD="${DB_FENCE_SUDO_PREFIX}${DB_FENCE_RELEASE_WRAPPER}"
DB_FENCE_REFENCE_CMD="${DB_FENCE_SUDO_PREFIX}${DB_FENCE_REFENCE_WRAPPER}"

# THE ONE PLACE THIS SCRIPT DECIDES WHICH BYTES THE FENCE RUNS, and the one place the recovery
# wrappers are refreshed — so the file that is executed and the file an operator is pointed at can
# never be about different artefacts. Prints the script path; the reason for a refusal is already
# on stderr from the library.
#
# A wrapper that could not be written is a WARNING and not a refusal: it is a convenience file in
# a root-owned directory, and failing a fence over it would trade a real protection for a
# cosmetic one. The path printed in the banners is still the right one to run — a previous run's
# wrapper is very likely standing there — and the warning says the refresh did not happen.
resolve_fence_script() {
  local script
  script="$(db_fence_script_in_use)" || return 1
  db_fence_publish_operator_wrappers "${APP_USER}" "${DB_ADMIN_CREDENTIAL_FILE}" "${DB_FENCE_STATE}" "${LOCK_FILE}" \
    "${DB_FENCE_IDENTITY_ARGS[@]:-}" \
    || echo "The recovery wrappers at ${DB_FENCE_RELEASE_WRAPPER} and ${DB_FENCE_REFENCE_WRAPPER} could not be refreshed for this run. Anything printed below that names them may be a previous run's copy; check it before running it." >&2
  printf '%s' "$script"
}

# ---------------------------------------------------------------------------
# AND RE-READ, BECAUSE SYSTEMD READS THAT FILE LATER THAN THIS DID
# (o3d-2sm1.5 r22, Codex HIGH). The same gap as scripts/deploy.sh, in the same words.
#
# The `source` above happens in the preflight, while the old version is still serving —
# before the build, before the stop, before the migration. `EnvironmentFile=` is read by systemd
# when it EXECS the service, at the far end of that window. r21's sole-source check closed "is
# this the file the service uses?" by asking the bus; it compares the configured PATH, and a path
# is not its contents. So an atomic replacement, a `rm` or a symlink retarget in between still
# moves the connection: this run fences and migrates database A and the service starts on
# database B. The unit loads the file with a leading `-`, which makes a MISSING file skipped
# rather than fatal, so a deletion does not even fail loudly — it hands the application back to
# its own dotenv overlays, the exact composition r19 stopped reproducing.
#
# NOTHING NEW IS CONSULTED. The file is still the single configured source, still proven sole by
# the bus read, still parsed by the same strict reader with the same refusals. Only WHEN changes.
DB_IDENTITY_PINNED_HOST="$DB_IDENTITY_HOST"
DB_IDENTITY_PINNED_PORT="$DB_IDENTITY_PORT"
DB_IDENTITY_PINNED_USER="$DB_IDENTITY_USER"
DB_IDENTITY_PINNED_DATABASE="$DB_IDENTITY_DATABASE"
DB_IDENTITY_DRIFT_REASON="the environment file has not been re-read yet"

# The re-read goes through env_file_value(), defined at the top beside run_as_user() — THE SAME
# READER THAT TOOK THE PIN. Since r25 there is only one reader in this script: the preflight load
# is a key-by-key read too, not a `source`, so the pinned value and every re-read below come
# through identical parsing rules and "the two readers disagree" is a class of failure that no
# longer exists. Nothing here re-executes the file, which is the other half of why: a `source`
# repeated mid-update would run whatever the file had become and overwrite every variable this
# run is holding.

# Re-read ${APP_DIR}/.env and require it to still state the pinned identity.
#
# IT RESTORES THE GLOBALS IT BORROWS, unconditionally. resolve_db_identity() writes DB_IDENTITY_*
# and CLEARS DB_FENCE_IDENTITY_ARGS as its first act, and those arguments are what
# release_db_connections() and the exit trap's re-fence are built from. A re-read that failed and
# left them empty would disarm the release on the one path where the fence is standing.
env_file_identity_unchanged() {
  local env_file="${APP_DIR}/.env"
  DB_IDENTITY_DRIFT_REASON=""

  if [[ -z "${DB_IDENTITY_PINNED_HOST}${DB_IDENTITY_PINNED_PORT}${DB_IDENTITY_PINNED_USER}${DB_IDENTITY_PINNED_DATABASE}" ]]; then
    DB_IDENTITY_DRIFT_REASON="no connection identity was pinned when this run started, so there is nothing to re-read ${env_file} against"
    return 1
  fi
  if [[ ! -e "$env_file" ]]; then
    DB_IDENTITY_DRIFT_REASON="${env_file} no longer exists. ${SERVICE_UNIT:-The service unit} loads it with a leading '-', so systemd SKIPS a missing environment file instead of failing on it, and the application would start on whatever its own dotenv overlays supply — not on the database this run fenced and migrated"
    return 1
  fi
  if [[ ! -f "$env_file" || ! -r "$env_file" ]]; then
    DB_IDENTITY_DRIFT_REASON="${env_file} is no longer a readable regular file, so what it will give the service when systemd execs it cannot be read here"
    return 1
  fi

  local saved_host="$DB_IDENTITY_HOST" saved_port="$DB_IDENTITY_PORT"
  local saved_user="$DB_IDENTITY_USER" saved_database="$DB_IDENTITY_DATABASE"
  local saved_reason="$DB_IDENTITY_REASON"
  local -a saved_args=()
  if [[ "${#DB_FENCE_IDENTITY_ARGS[@]}" -gt 0 ]]; then saved_args=("${DB_FENCE_IDENTITY_ARGS[@]}"); fi

  local rc=0
  resolve_db_identity "$(env_file_value DATABASE_URL "$env_file")" || rc=$?
  local now_host="$DB_IDENTITY_HOST" now_port="$DB_IDENTITY_PORT"
  local now_user="$DB_IDENTITY_USER" now_database="$DB_IDENTITY_DATABASE"
  local now_reason="$DB_IDENTITY_REASON"

  DB_IDENTITY_HOST="$saved_host"; DB_IDENTITY_PORT="$saved_port"
  DB_IDENTITY_USER="$saved_user"; DB_IDENTITY_DATABASE="$saved_database"
  DB_IDENTITY_REASON="$saved_reason"
  DB_FENCE_IDENTITY_ARGS=()
  if [[ "${#saved_args[@]}" -gt 0 ]]; then DB_FENCE_IDENTITY_ARGS=("${saved_args[@]}"); fi

  if [[ "$rc" -ne 0 ]]; then
    DB_IDENTITY_DRIFT_REASON="${env_file} no longer states a connection identity this will accept: ${now_reason}"
    return 1
  fi
  if [[ "$now_host" != "$DB_IDENTITY_PINNED_HOST" || "$now_port" != "$DB_IDENTITY_PINNED_PORT" \
     || "$now_user" != "$DB_IDENTITY_PINNED_USER" || "$now_database" != "$DB_IDENTITY_PINNED_DATABASE" ]]; then
    DB_IDENTITY_DRIFT_REASON="${env_file} now names ${now_user}@${now_host}:${now_port}/${now_database}, and this run is fencing and migrating ${DB_IDENTITY_PINNED_USER}@${DB_IDENTITY_PINNED_HOST}:${DB_IDENTITY_PINNED_PORT}/${DB_IDENTITY_PINNED_DATABASE}"
    return 1
  fi
  return 0
}

# BOTH halves, re-run: the file still says the same thing, AND systemd still says that file is the
# only thing that can define DATABASE_URL for the service. The second half is not a formality at
# the later call sites — the unit's loaded configuration is re-read after this run's own final
# daemon-reload, so a drop-in that appeared during the window is folded in before it is asked.
require_start_identity_unchanged() {
  env_file_identity_unchanged || return 1
  if ! require_env_file_is_sole_definition; then
    DB_IDENTITY_DRIFT_REASON="$DB_IDENTITY_SOURCE_REASON"
    return 1
  fi
  return 0
}

# THE SAME TWO HALVES, PLUS THE BINDING (o3d-2sm1.5 r23, Codex HIGH).
#
# Used at the ONE call site that is about to hand the units to systemd. The difference from
# require_start_identity_unchanged() is not a stricter read of the same file — re-reading harder
# is what rounds 13-22 already exhausted — it is that this one requires the loaded unit
# configuration to name a file systemd will read at exec AND that this run wrote AND that the
# application user cannot replace. What the two checks above establish about ${APP_DIR_REAL}/.env
# is kept because a disagreement there is still worth refusing on: it means the operator's file
# and this run have parted company, and starting into a snapshot that contradicts the file on
# disk would be correct-but-astonishing.
require_start_identity_bound() {
  local rc=0
  DB_IDENTITY_REQUIRE_SNAPSHOT=true
  require_start_identity_unchanged || rc=$?
  DB_IDENTITY_REQUIRE_SNAPSHOT=false
  return "$rc"
}
# Is the reboot fence ACTUALLY loaded by systemd right now? Distinct from FENCE_MASK, which
# only says this run intends to migrate: the failure banner used to describe a drop-in that
# may never have been installed (o3d-2sm1.5, Codex r4 HIGH).
REBOOT_FENCE_INSTALLED=false
# Did anything PROVE that the build on disk is the process answering the port? Nothing may be
# declared irreversible until it has (o3d-2sm1.5, Codex r5 HIGH).
NEW_BUILD_SERVING=false
NEW_BUILD_ID=""
# Rollback bookkeeping for install_reboot_fence(): what THIS call created, so a failure can
# remove exactly that and leave an already-standing fence alone.
FENCE_MARKER_PREEXISTED=false
FENCE_DROPIN_CREATED=false
# Whether THIS run published the environment snapshot, and which drop-ins it created. The first
# gates the tolerance in env_file_is_sole_database_url_source(): a snapshot loaded by a unit that
# this run did not publish is an unexplained pin, and is refused rather than accepted.
DB_ENV_SNAPSHOT_PUBLISHED=false
DB_ENV_SNAPSHOT_DROPINS_CREATED=()
# The point of no return: the new version has answered its health check. Nothing after this
# may stop it, re-fence it or revoke CONNECT again (o3d-2sm1.5, Codex r4 HIGH).
PAST_POINT_OF_NO_RETURN=false
# The connection the migration itself runs through. It becomes the privileged URL when
# the connection fence engages, because the fence closes the app role out and the
# migration must not be closed out with it.
MIGRATION_DATABASE_URL="${DATABASE_URL}"

run() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would run: $*"
    return 0
  fi
  "$@"
}

# ---------------------------------------------------------------------------
# The reboot fence.
#
# The marker file is the condition; the drop-in is what makes systemd honour it. They
# are written together and BEFORE anything is stopped, so that a machine which loses
# power mid-migration comes back with the unit refusing to start rather than serving a
# half-migrated schema. `systemctl mask` is not usable for this unit: a mask is a
# symlink at /etc/systemd/system/<unit>, which is where a locally-installed unit file
# already lives, and `mask --runtime` writes to /run, which a reboot erases.
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# DURABILITY PRIMITIVES (o3d-2sm1.5, Codex r9 HIGH).
#
# The previous round made the marker and the cron backup ATOMIC — a reader never sees a
# half-written file. That is a different property from DURABLE, and only the second one
# survives a power cut: an atomic rename whose data was never flushed reboots as an empty
# or missing file, and a read-back through the page cache proves the bytes are VISIBLE,
# not that they are on the medium.
#
# So every published file gets two barriers: the file's own data before the rename, and
# the containing directory after it. Without the second, the rename itself is not durable
# and the reboot finds the OLD name — or no name at all.
# ---------------------------------------------------------------------------

# fsync one path. GNU coreutils `sync PATH` opens the path and calls fsync(2) on that
# descriptor, which for a directory is exactly the barrier that makes a rename durable.
# Where that is unavailable, fall back to a whole-filesystem sync, which is a superset.
# It NEVER silently does nothing: a failure is returned so the caller can refuse to
# publish rather than claim a durability it did not get.
fsync_path() {
  local target="$1"
  sync "$target" 2>/dev/null && return 0
  sync 2>/dev/null && return 0
  return 1
}

# THE NAME OF THE ROOT-OWNED STAGING DIRECTORY publish_durable_file() writes through (o3d-czpy).
#
# ONE NAME, STATED ONCE, because scripts/install.sh also has to PRUNE it out of the recursive
# `chown -h ${APP_USER}` it runs over ${DATA_DIR}: half this function's targets live under that
# directory, and a staging directory handed to the service account is not a staging directory.
readonly PUBLISH_STAGE_DIRNAME=".ims-publish"

# THE TRUSTED ANCESTORS EVERY publish_durable_file() DESTINATION IS REACHED FROM (o3d-rn10).
#
# THE FINDING THIS CLOSES, WHICH THE PREVIOUS ROUND LEFT OPEN. Round 2 pinned the destination as a
# device and an inode and published `../${base}` from inside the staging directory, so nothing
# AFTER the pin could redirect the write. But the pin itself was `stat -c '%d:%i' "$dir"` — a
# pathname resolution, made with no relationship to any directory this run trusts. For
# ${DEPLOY_SSH_KNOWN_HOSTS} that pathname is ${DATA_DIR}/git-ssh, and ${DATA_DIR} belongs to
# ${APP_USER} on every upgrade: they replace `git-ssh` with a symlink to /root/.ssh BEFORE this
# function runs, the `stat` records /root/.ssh itself, `.ims-publish` is created and entered THERE,
# `..` is /root/.ssh — which is exactly what was pinned — and every check passes while the rename
# publishes a service-owned known_hosts over /root/.ssh/known_hosts. A pin proves that the
# directory did not MOVE; it says nothing about which directory was pinned.
#
# SO THE DESTINATION IS RESOLVED FROM A DIRECTORY THE SERVICE ACCOUNT CANNOT REPLACE, one component
# at a time, by the same chdir walk enter_service_subdir() uses — and never converted back into an
# absolute pathname afterwards, which is where the round-2 code reopened the hole it had just
# closed.
#
# WHY A CANDIDATE IS TRUSTWORTHY — AND WHY THAT IS NOW A CHECK AND NOT A PARAGRAPH (o3d-rn10 r2).
#
# The previous round argued the property here, in prose: each of the six is a directory whose OWN
# PARENT is root-owned and not writable by ${APP_USER} — /opt for ${APP_DIR}, /var/lib for
# ${DATA_DIR} and the default ${CUTOVER_STATE_DIR}, /etc for the three literals
# (${DB_ENV_SNAPSHOT_DIR}, ${DB_CA_PUBLISH_DIR} and the shared library's ${DB_FENCE_RECOVERY_DIR}).
# The service account can rewrite anything INSIDE such a directory and nothing ABOUT it: it cannot
# rename ${APP_DIR} aside, and it cannot leave a symlink at that name. The argument is right, and
# it was the only thing standing behind the table — a candidate was admitted by its SPELLING, and
# the deepest spelling won.
#
# WHICH IS NOT A PROPERTY OF A STRING, BECAUSE THREE OF THE SIX ARE OPERATOR-SETTABLE.
# ${IMS_APP_DIR}, ${IMS_DATA_DIR} and ${IMS_CUTOVER_STATE_DIR} can point a root anywhere, and the
# runbook itself suggests the case that breaks the paragraph: `IMS_CUTOVER_STATE_DIR=${DATA_DIR}/cutover`,
# where ${APP_USER} owns ${DATA_DIR} and can replace `cutover` with a symlink to a directory of
# their choosing. The destination still MATCHES the candidate text, the deepest match wins, and
# `cd -P "$root"` follows the link deliberately — publishing root-side into an attacker's pick.
#
# SO THE ANCHOR IS PROVEN AT RUNTIME, by publish_root_anchored(), and a candidate that cannot prove
# it is not a root. What that costs: nothing at all when the override is anchored, and a walk
# instead of a shortcut when it is not — see publish_trust_root() for what demotion means, and for
# what happens to an override with nothing left to demote to.
#
# THE LINE IS DRAWN AT THESE DIRECTORIES RATHER THAN AT `/`, AND UNTIL r5 THE ROOT ITSELF WAS
# FOLLOWED. A symlinked ${DATA_DIR} — /var/lib/${APP_NAME} pointing at a second disk — was a
# supported operator layout, so the root, and only the root, was entered with `cd -P`; every
# component below it was refused.
#
# THAT ONE HOP LEFT THE PROVED TREE, WHICH IS THE r5 FINDING (Codex HIGH). The link ENTRY is safe:
# it sits in a parent this walk proves only the privileged account can write, so nobody else can
# rebind the root's own name. Its TARGET is not. `/var/lib/${APP_NAME} -> /srv/disk2/ims` resolves
# through `/srv/disk2`, which nothing here walks and which the service account may own: they rename
# `ims` aside and leave a link to /root/.ssh at that name, the root entry never changes, every
# anchor check passes, and the publication creates its staging directory and writes `.env` — as
# root — in the directory they chose. The walk proved every component except the one that mattered.
#
# SO A SYMLINKED ROOT IS REFUSED, AND A SECOND DISK IS A BIND MOUNT. pin_dir_beneath_root() prints
# what an operator has to do, and does it at the write, naming the root. Every root is then an
# ORDINARY COMPONENT, proved exactly as the ones below it are, and the walk has no exception left.
#
# A FUNCTION AND NOT AN ARRAY, so the list is read at the moment of the publication rather than at
# the moment this file was parsed: a root reassigned by a prompt would otherwise leave the table
# naming a directory nothing publishes into. `${VAR:-}` because an empty entry is skipped and a
# destination that matches no root is REFUSED — a new publication site outside these six fails
# loudly at install time instead of silently resolving its own path.
publish_trust_root_candidates() {
  printf '%s\n' "${APP_DIR:-}" "${DATA_DIR:-}" "${CUTOVER_STATE_DIR:-}" "${CUTOVER_ROOT_DIR:-}" "${DB_ENV_SNAPSHOT_DIR:-}" "${DB_CA_PUBLISH_DIR:-}" "${DB_FENCE_RECOVERY_DIR:-}" "${DB_ADMIN_CREDENTIAL_DIR:-}"
}

# WHETHER "$1" MAY BE A STARTING POINT FOR THE WALK — PROVEN BY WALKING TO IT (o3d-rn10 r4).
#
# The root, and only the root, is entered with `cd -P`, which follows a symlink. Everything below
# it is created with a plain `mkdir`, lstat-ed and inode-checked; the root is taken on trust, so
# the trust has to be earned. What earns it is one property: NO ACCOUNT BUT THE PRIVILEGED ONE CAN
# CHANGE WHAT THE ROOT'S OWN NAME BINDS TO.
#
# ROUND 3 ASKED THAT OF THE PARENT ALONE, AND ASKED IT OF A PATHNAME. `stat "$parent"` answered
# that the parent was root-owned and 0755, and stopped — so `IMS_CUTOVER_STATE_DIR=/home/app/guard/state`
# passed with `guard` root-owned 0755 while ${APP_USER} owned /home/app and was free to rename
# `guard` aside and leave a tree of their own at that name, `state` a symlink inside it. A
# directory whose own name somebody else can replace anchors nothing, whatever its mode reads. The
# question recurses, and the only place it terminates is `/`.
#
# SO THE ANCHOR IS A WALK FROM `/`, AND IT IS THE SAME WALK pin_dir_beneath_root() PERFORMS BELOW.
# Each component is lstat-ed (`stat` without `-L`, so a symlinked ancestor reads as "symbolic
# link" and is REFUSED — an ancestor resolved by name is an ancestor taken on trust), entered with
# `cd -P`, and the directory we landed in is then required to BE the inode that entry named, with
# `..` still the directory we came from. An ancestor is never named again after it has been
# entered, and the walk ends holding the parent as a cwd rather than as a string.
#
# AND EVERY DIRECTORY ON THE WAY IS ASKED THE CONTAINER QUESTION — of the inode this process is
# standing in, never of a pathname: is it owned by root or by whoever is running this, and can
# anybody else write into it? `id -u` for the same reason publish_durable_file() asks it instead of
# hardcoding 0: the property is "the privileged account that owns this install", and asking lets
# the regression rigs measure the mechanism unprivileged. uid 0 is accepted unconditionally as
# well, because root IS that account by definition — which is also what lets an unprivileged
# harness resolve the SHIPPED roots under /opt, /var/lib and /etc.
#
# THE STICKY BIT IS CREDITED FOR AN ANCESTOR AND REFUSED FOR THE PARENT, which is a real
# distinction and not a convenience. Sticky lets anybody CREATE an entry in the directory and lets
# only that entry's owner — or the directory's, or root — rename or remove one. For an ANCESTOR
# that is the whole question: the component already exists and already belongs to the privileged
# account, so no third party can move it, and whatever they may create beside it is a name this
# walk will never utter. For the PARENT it is not the question at all, because on a first install
# THE ROOT DOES NOT EXIST YET: "cannot replace an existing entry" says nothing about who gets to
# create it. A root directly under /tmp is therefore still refused, and a root inside a 0700
# directory that /tmp happens to hold is not — which is precisely the difference between the two.
#
# WHAT THIS STILL DOES NOT CLAIM. POSIX ACLs are not read: a directory carrying a write ACL is
# outside anything a mode can express. And the ROOT ITSELF is not lstat-ed HERE — on a first
# install it does not exist yet, so the question belongs to the walk that CREATES it. Since r5
# pin_dir_beneath_root() asks it there and REFUSES a symlink rather than following it: this
# function proves the root's name cannot be rebound, which says nothing about what a link at that
# name would resolve through.
#
# IT LEAVES THE CALLING SHELL INSIDE THE PARENT, on success AND part-way down on failure, which is
# the half the anchor never had. Its only caller that wants an answer rather than a position is
# publish_root_anchored(), which runs it in a subshell.
pin_publish_root_parent() {
  local root="$1" parent rel comp self here entry meta owner mode
  [[ "$root" == /* ]] || return 1
  root="${root%/}"
  # `/` has no parent that could anchor it, and is not a directory anything here publishes under.
  [[ -n "$root" ]] || return 1
  parent="${root%/*}"
  [[ -n "$parent" ]] || parent="/"
  self="$(id -u)" || return 1
  # THE FIXED TRUSTED ANCESTOR, and the only one there is: `/` is the one directory on the machine
  # whose name nothing can rebind. Everything between it and the parent is proved, not assumed.
  cd -P / 2>/dev/null || return 1
  here="$(stat -c '%d:%i' . 2>/dev/null || true)"
  [[ -n "$here" ]] || return 1
  rel="${parent#/}"
  while :; do
    # THE CONTAINER QUESTION, asked of `.` and never of a name. ONE stat takes the owner and the
    # mode together, so the two answers cannot describe different directories.
    meta="$(stat -c '%u|%a' . 2>/dev/null || true)"
    [[ "$meta" == *"|"* ]] || return 1
    owner="${meta%%|*}"
    mode="${meta##*|}"
    [[ "$owner" == "0" || "$owner" == "$self" ]] || return 1
    # Validated BEFORE `8#` sees it: `8#` on anything that is not octal is a fatal arithmetic error
    # under `set -e`, which is a crash and not a refusal.
    [[ "$mode" =~ ^[0-7]+$ ]] || return 1
    if [[ -z "$rel" ]]; then
      # THE PARENT, whose next entry — the root — may not exist yet. No sticky credit here.
      (( (8#$mode & 8#22) == 0 )) || return 1
      return 0
    fi
    comp="${rel%%/*}"
    if [[ "$comp" == "$rel" ]]; then rel=""; else rel="${rel#*/}"; fi
    # A `//` in the candidate names the directory we are already standing in.
    [[ -n "$comp" ]] || continue
    # `.` and `..` would step outside the walk while it believed it was stepping down it.
    [[ "$comp" != "." && "$comp" != ".." ]] || return 1
    # ONE lstat, TAKING THE TYPE AND THE IDENTITY TOGETHER, so the two cannot describe different
    # directories. No `-L`, so a symlinked ancestor is refused rather than followed.
    entry="$(LC_ALL=C stat -c '%F|%d:%i' "$comp" 2>/dev/null || true)"
    [[ "${entry%%|*}" == "directory" ]] || return 1
    entry="${entry#*|}"
    if (( (8#$mode & 8#22) != 0 )); then
      # Writable by somebody else, so only the sticky bit can still make THIS entry unreplaceable.
      # It does so only for an entry the privileged account owns — and THAT is not re-asked here,
      # because the next turn of this loop asks it of `.` after the chdir, of an inode this walk
      # has already pinned to this entry. Asking twice would be the same question in a worse place.
      (( (8#$mode & 8#1000) != 0 )) || return 1
    fi
    cd -P "$comp" 2>/dev/null || return 1
    # AND THE DIRECTORY WE LANDED IN IS THE ONE THAT ENTRY NAMED — the same pair of questions the
    # walk below asks, for the same reason. An lstat gives the inode of the entry, `stat .` gives
    # the inode we are standing in, and a rename between them can only make the two differ. `..`
    # also refuses a directory moved WHOLESALE into another parent, which preserves its inode.
    [[ "$(stat -c '%d:%i' . 2>/dev/null || true)" == "$entry" ]] || return 1
    [[ "$(stat -c '%d:%i' .. 2>/dev/null || true)" == "$here" ]] || return 1
    here="$entry"
  done
}

# The same question as a PREDICATE: may "$1" be a root, asked without going anywhere.
#
# A SUBSHELL, so the walk's chdir dies with it. publish_trust_root() asks this of every candidate
# in the table while it is choosing one, and a selector left standing inside the last candidate it
# considered would be a worse bug than the one this closes. It creates nothing either: the `mkdir`
# a first install needs belongs to the acting path, and a predicate that made directories would
# make one for every candidate it rejected.
#
# THE ANSWER IS ADVISORY, AND DELIBERATELY SO. It decides WHICH of the six the publication is
# walked from — a question about the table — and NOTHING ACTS ON IT. pin_dir_beneath_root() walks
# from `/` again at the moment it enters the root, so no operation is ever aimed by an answer this
# function gave earlier; a parent replaced in between is re-proved from scratch or refused, and is
# never entered on the strength of the older answer.
publish_root_anchored() {
  ( pin_publish_root_parent "$1" )
}

# The SHALLOWEST ANCHORED candidate that "$1" lies at or under, printed; non-zero when there is
# none.
#
# ANCHORED FIRST, AND A CANDIDATE THAT FAILS IS DEMOTED RATHER THAN FATAL. Dropping it from the
# table is not the same as refusing the publication, and the difference is the whole behaviour of
# the two override shapes:
#
#   • `IMS_CUTOVER_STATE_DIR=${DATA_DIR}/cutover` is UNANCHORED — ${APP_USER} owns ${DATA_DIR} — but
#     ${DATA_DIR} is anchored and covers it. The walk therefore starts at ${DATA_DIR}, and `cutover`
#     is an ORDINARY COMPONENT: plain `mkdir`, lstat-ed, inode-checked, refused outright if it is a
#     symlink. The supported nested layout keeps working, and the attack on it stops working.
#   • `IMS_CUTOVER_STATE_DIR=/home/svc/state` is unanchored AND under no anchored candidate. There
#     is nothing to demote it to, so this returns non-zero and publish_durable_file() REFUSES every
#     publication into it. An unanchored override never becomes a trusted root by being spelled in
#     the table; at worst it stops the run, loudly, at the write.
#
# Demotion rather than blanket refusal because refusing every unanchored candidate outright would
# also refuse the nested layout, for no security gain: the walk from the outer anchor already
# resolves every component the candidate names, one at a time and under lstat, which is strictly
# more than trusting the candidate ever did.
#
# SHALLOWEST AND NOT DEEPEST — round 1's rule, inverted. Two candidates that both cover "$1" are
# necessarily nested, one a prefix of the other, so the shallowest is an ancestor of every other:
# the walk from it COVERS them, and they need no anchor of their own. Preferring the deepest was
# defended as "the fewest components resolved by name", which had it backwards. A component the
# walk resolves is not resolved by name — it is created, lstat-ed and inode-checked. Fewer starting
# assumptions beats fewer steps.
publish_trust_root() {
  local dir="$1" root best="" list
  # A CHECKED CAPTURE AND A HERE-STRING, NEVER `< <(...)`. A process substitution has no status
  # anybody can take, so a producer that died half-way through is indistinguishable from one that
  # listed every root — and here that difference is the difference between refusing a publication
  # and refusing all of them. This is the same rule the crontab/fence subsystem is held to.
  list="$(publish_trust_root_candidates)" || return 1
  while IFS= read -r root; do
    [[ -n "$root" ]] || continue
    root="${root%/}"
    [[ -n "$root" ]] || continue
    [[ "$dir" == "$root" || "$dir" == "${root}/"* ]] || continue
    publish_root_anchored "$root" || continue
    if [[ -z "$best" ]] || (( ${#root} < ${#best} )); then best="$root"; fi
  done <<< "$list"
  [[ -n "$best" ]] || return 1
  printf '%s\n' "$best"
}

# Walk from "$1" down to "$2" one component at a time, LEAVING THE CALLING SHELL INSIDE "$2".
#
# The non-fatal twin of enter_service_subdir(): same mechanism, same refusals, but it returns
# rather than calling `die`, because publish_durable_file()'s whole contract with its callers is a
# return code — every one of them decides for itself whether a failed publication ends the run.
# It is called from inside publish_durable_file()'s subshell, so the moved cwd dies with it.
#
# Each component is created with a PLAIN `mkdir` (EEXIST on a planted symlink, where `mkdir -p`
# would silently work inside its target) and lstat-ed with `stat -c '%F'` when that fails, so a
# link reads as "symbolic link" and is refused. Then `cd -P` pins the inode and `..` — the kernel's
# own answer for the directory this process is inside — is compared against the component we came
# from, which closes the window between the lstat and the chdir. An ancestor is never named again
# after it has been entered.
#
# THE MODE OF A COMPONENT THIS CREATES comes from the ambient umask, which is what the `mkdir -p`
# it replaces used. Every destination this function is asked for is created earlier and
# deliberately by mkdir_service_subdir() or ensure_cutover_state_dirs(); creating one here is the
# first-install fallback, not the path that decides the permissions.
# THE ANCHOR AND THE ENTRY ARE ONE WALK (o3d-rn10 r4), and that was r4's finding. Round 3 asked
# publish_root_anchored() whether the root's parent looked right, by PATHNAME, and then ran
# `mkdir -p "$root"` and `cd -P "$root"` — two further resolutions of the same pathname, after the
# check and independent of it. Re-asking a pathname question only ever adds another window.
# pin_publish_root_parent() instead walks from `/` to the parent, proving every component on the
# way and ending with this shell INSIDE the parent, so the operations below are aimed at a
# directory descriptor the kernel is holding rather than at a name anybody can rebind.
#
# AND THE ROOT ITSELF IS NO LONGER AN EXCEPTION (o3d-rn10 r5, Codex HIGH). It used to be entered
# with a bare `cd -P` that followed a symlink DELIBERATELY — a ${DATA_DIR} on a second disk was a
# supported layout, and the link's own NAME sits in a parent the anchor walk proves only the
# privileged account can write. That argument covers the ENTRY and nothing else: the path the
# link's TARGET resolves through is proved by nothing, so a target under a directory the service
# account owns can be renamed aside and rebound to a directory of their choosing, and the unchanged
# root entry passes every check while the publication lands there as root.
#
# WHY REFUSING THE SYMLINK AND NOT PINNING ITS TARGET. Pinning would keep the configuration
# working: read the link, walk its target from `/` through this same machinery, bound the chain,
# decide what a relative target means. That is a SECOND path proved per publication, in three
# byte-identical copies, to keep an indirection re-resolved every time it is used. A bind mount is
# the same layout with the resolution done ONCE, at mount time, out of a mount table only root can
# write — and it leaves this walk with no exception in it at all. The cost is operator-facing, so
# the refusal prints the two commands that replace the link.
#
# AND THIS PARAGRAPH IS OUT HERE RATHER THAN IN THE BODY. Every byte between `name() {` and the
# closing brace is lifted verbatim by tests/scripts/install-shell-rig.ts into the script the
# installer regressions run; prose above the definition is not lifted, so it costs them nothing.
# It used to matter more than tidiness: the rig handed that script to `bash -c` as a SINGLE argv
# element, which Linux caps at MAX_ARG_STRLEN, and the first draft of this paragraph crossed the
# cap — E2BIG, which arrives as a spawn error carrying no status and no output at all. The rig now
# writes the script to a file, so the cliff is gone; the habit is still the right one.

# THE REFUSAL ITSELF, IN ONE PLACE (o3d-secops r7, Codex CRITICAL).
#
# It was four printf lines inside pin_dir_beneath_root(). scripts/install.sh applies the identical
# rule to ${APP_DIR}, ${DATA_DIR} and ${LOG_DIR} at the top of its run, before anything creates or
# enters them, and an operator who meets one wording at pre-flight and a different one at the first
# publication has met two rules. There is one rule, so there is one text — and this copy is held
# byte-identical to install.sh's by the same parity test that holds the rest of the publisher.
#
# AND THE REMEDY IS NO LONGER PRINTED AT ALL (o3d-secops r8, Codex HIGH). It was a five-step
# `rm && mkdir -p && mount --bind` procedure with an apparatus in front of it deciding whether it
# was safe to print, and that apparatus produced a finding in every review it survived — the last
# of them being that the procedure itself is raceable for ${LOG_DIR}, whose /var/log parent this
# same script recognises as group-writable and non-sticky. The refusal stays, the reason stays, the
# resolved target stays; the commands moved to docs/installation.md, where a human reads them,
# checks their own parent directory and their own target, and is not handed a paste. The body
# below says why in full.
refuse_symlinked_root() {
  local root="$1" target="" qtarget=""
  # THE TARGET IS RESOLVED HERE AND PRINTED, not left to the operator to retype. Its status is
  # taken so that this stays out of the unchecked-substitution census: a `readlink` that fails is a
  # dangling or unreadable link, which the branch below covers.
  target="$(readlink -f "$root" 2>/dev/null)" || target=""
  # NO "NOTHING HAS BEEN CHANGED" IN HERE (o3d-secops r7 sixth pass, Codex MEDIUM). This text is
  # printed by TWO callers: the pre-flight gate, where nothing has happened yet, and
  # pin_dir_beneath_root(), which is reached at the first publication — by which time packages are
  # installed, directories are created, uploads are migrated and the checkout is in place. A shared
  # helper that asserted "nothing has been changed" was telling half its callers' operators
  # something false, and telling them not to look. The claim belongs to whoever can make it, so the
  # gate's own `die` carries it and this function states only what is true wherever it is printed.
  printf 'ERROR: %s is a symbolic link, and a root this run writes into may not be one: nothing here proves the path its target resolves through.\n' "$root" >&2
  printf 'ERROR: WHY: every later run of these scripts rsyncs into this root with --delete and chowns it RECURSIVELY. A root that is an ALIAS for another directory hands both of those to whatever the alias resolves to at that moment, and any account that can rename a directory on the way to the target chooses what that is. Stopping the service does not remove that account.\n' >&2
  printf 'ERROR: To keep %s on another disk, replace the link with a real directory and bind-mount the disk onto it — no data has to move, because the bind exposes the same filesystem at the same path.\n' "$root" >&2
  # THE RESOLVED TARGET IS A DIAGNOSTIC, AND IT IS STILL QUOTED. It is no longer part of a command
  # anybody is told to paste, but it is still a value an account this script does not trust can
  # name: a newline in it would forge an ERROR line of its own, and a control byte would corrupt
  # the terminal it is printed to. `printf %q` is a bash builtin over a value this function already
  # holds; its status is taken, and a value it cannot quote is simply not printed.
  qtarget="$(printf '%q' "$target")" || qtarget=""
  # A LINK THAT DOES NOT RESOLVE TO A DIRECTORY GETS A DIFFERENT ANSWER AND STOPS HERE, because
  # there is nothing to bind yet. `readlink -f` canonicalises a DANGLING link too — it answers with
  # a path that does not exist — so the test is on what is there, not on whether the resolution
  # produced a string.
  if [[ -z "$target" || ! -d "$target" ]]; then
    printf 'ERROR: That link does not resolve to a directory%s, so there is no bind mount to make yet. Fix or remove it by hand — this run will not guess what it was meant to point at.\n' "${qtarget:+ (it resolves to ${qtarget})}" >&2
    return 0
  fi
  if [[ -z "$qtarget" ]]; then
    printf 'ERROR: This run could not render that link'"'"'s target safely for a terminal, so it is not printed here. Read it with: readlink -f -- THE-LINK\n' >&2
  else
    printf 'ERROR: This run resolved that link to: %s\n' "$qtarget" >&2
  fi
  # AND THE PROCEDURE IS IN THE DOCUMENTATION, NOT ON THIS SCREEN (o3d-secops r8, Codex HIGH).
  #
  # THE FINDING, AND WHY IT IS ANSWERED BY DELETION. This function used to print a five-step
  # `rm && mkdir -p && mount --bind` recipe, gated by a growing apparatus whose only job was to
  # decide whether the recipe was safe to print: an ancestry walk over the target, a device/inode
  # capture, a system-directory exclusion, and containment checks in both directions against every
  # root these scripts write into.
  #
  # THAT APPARATUS PRODUCED A FINDING IN EVERY REVIEW IT SURVIVED — a fail-open descriptor
  # acquisition, an ancestry gate that proved an adjacent property, a fail-open identity capture, an
  # identity that was not globally unique, and finally the recipe itself: `rm ROOT && mkdir -p ROOT
  # && mount --bind TARGET ROOT`, printed for ${LOG_DIR} among others — whose /var/log parent THIS
  # SAME SCRIPT recognises as group-writable and non-sticky, so the `syslog` account can take the
  # name between the `rm` and the `mount` and the operator binds their disk onto somebody else's
  # directory entry. Five findings from one operator convenience.
  #
  # SO IT IS DELETED, NOT HARDENED AGAIN. The precondition the recipe rests on — that the target
  # holds nothing but this application's data — is not a question a filesystem can be asked, so no
  # amount of checking here reaches it; and a sequence that must be weighed against the operator's
  # own parent directory, their own target and their own service state is a sequence that belongs
  # where a human reads it and decides, not in a copy-pasteable block printed by a program that has
  # just said it cannot prove the thing the block depends on.
  #
  # NOTHING IS LOST BUT THE PASTE. The substance is kept in full in docs/installation.md: the
  # precondition, the order the writers must be stopped in, the checks to make on the target and on
  # every directory above it, the identity check to make after the mount, the command that puts the
  # link back if the mount does not take, and the /etc/fstab line.
  printf 'ERROR: THE BIND-MOUNT PROCEDURE IS IN THE DOCUMENTATION, NOT ON THIS SCREEN: docs/installation.md, "Putting a state root on another disk". It is not printed here because it cannot be pasted safely without checks only you can make: the target must hold NOTHING BUT this application'"'"'s data, every directory from / down to it must be one only root can replace, and the parent of this root may not be. The documentation names all of those, the order to stop the writers in, the identity check to make after the mount, how to put the link back if the mount does not take, and the fstab line that makes the bind survive a reboot.\n' >&2
  return 0
}

pin_dir_beneath_root() {
  local root="$1" path="$2" rel comp here entry base
  [[ "$root" == /* && "$path" == /* ]] || return 1
  root="${root%/}"
  [[ -n "$root" ]] || return 1
  [[ "$path" == "$root" || "$path" == "${root}/"* ]] || return 1
  # ONE COMPONENT, which is what the pinned parent lets us enter the root as.
  base="${root##*/}"
  [[ -n "$base" && "$base" != "." && "$base" != ".." ]] || return 1
  # THE ANCHOR AND THE ENTRY ARE ONE WALK (o3d-rn10 r4). See above.
  pin_publish_root_parent "$root" || return 1
  # THE PARENT, AS AN INODE, so the `..` check below has a pinned directory to compare against.
  here="$(stat -c '%d:%i' . 2>/dev/null || true)"
  [[ -n "$here" ]] || return 1
  # AND THE ROOT IS AN ORDINARY COMPONENT (o3d-rn10 r5) — created, lstat-ed, entered and
  # inode/`..` checked like every component below it, with a SYMLINK AT IT REFUSED. See the
  # comment above for the finding and for why the second disk is a bind mount and not a link.
  mkdir "$base" 2>/dev/null || true
  entry="$(LC_ALL=C stat -c '%F|%d:%i' "$base" 2>/dev/null || true)"
  if [[ "${entry%%|*}" != "directory" ]]; then
    if [[ "${entry%%|*}" == "symbolic link" ]]; then
      # THE SAME BYTES THE PRE-FLIGHT GATE PRINTS (o3d-secops r7). One rule, one text.
      refuse_symlinked_root "$root"
    fi
    return 1
  fi
  cd -P "$base" 2>/dev/null || return 1
  [[ "$(stat -c '%d:%i' . 2>/dev/null || true)" == "${entry#*|}" ]] || return 1
  [[ "$(stat -c '%d:%i' .. 2>/dev/null || true)" == "$here" ]] || return 1
  here="${entry#*|}"
  rel="${path#"$root"}"
  rel="${rel#/}"
  while [[ -n "$rel" ]]; do
    comp="${rel%%/*}"
    if [[ "$comp" == "$rel" ]]; then rel=""; else rel="${rel#*/}"; fi
    [[ -n "$comp" ]] || continue
    # `.` and `..` would step outside the walk while it believed it was stepping down it.
    [[ "$comp" != "." && "$comp" != ".." ]] || return 1
    mkdir "$comp" 2>/dev/null || true
    # ONE lstat, TAKING THE TYPE AND THE IDENTITY TOGETHER — whether this run created the component
    # a moment ago or found it already there. `stat` without `-L` does not dereference, so a link
    # reads as "symbolic link" and is refused before anything steps into it.
    entry="$(LC_ALL=C stat -c '%F|%d:%i' "$comp" 2>/dev/null || true)"
    [[ "${entry%%|*}" == "directory" ]] || return 1
    cd -P "$comp" 2>/dev/null || return 1
    # AND THE DIRECTORY WE LANDED IN IS THE ONE THAT ENTRY NAMED. `..` alone accepts a component
    # swapped for a symlink to a SIBLING under the same parent — the residual o3d-rn10 was filed
    # with, and the one case that looked like it needed openat2. It does not: an lstat gives the
    # inode of the entry, `stat .` gives the inode we are standing in, and a rename between them
    # can only make the two differ. Both are kept: `..` also refuses a directory moved WHOLESALE
    # into another parent, which preserves its inode.
    [[ "$(stat -c '%d:%i' . 2>/dev/null || true)" == "${entry#*|}" ]] || return 1
    [[ "$(stat -c '%d:%i' .. 2>/dev/null || true)" == "$here" ]] || return 1
    here="${entry#*|}"
  done
  return 0
}

# Publish stdin at "$1" so that a SIGKILL or a power loss at any instant leaves either the
# PREVIOUS durable content or the complete new content, and never a truncated file.
#
# `> "$FENCE_FILE"` did the opposite: it truncated the authoritative marker first and filled
# it afterwards, so a kill in between left an empty or partial marker at the one path the
# next run reads. Adoption reads an unrecognised phase conservatively as `stopping`, but it
# read the MISSING schema flag as `false` and released the connection fence — over a schema
# that may have been half migrated.
#
# Same directory, so the rename is a rename and not a copy. Every failure path removes the
# temporary file and returns non-zero, leaving the last durable marker untouched.
# OWNERSHIP AND MODE ARE PART OF THE PUBLICATION, NOT A STEP AFTER IT (o3d-2sm1.5 r39, Codex
# HIGH). ${APP_DIR}/.env has to reach the application account readable, and a `chown` issued AFTER
# the rename is a second observable state: a crash between the two leaves a complete, correct file
# the application cannot open. Both are applied to the TEMPORARY file, before the barrier and
# before the rename, so the name is published once and everything about it is already true.
# `$2` and `$3` are optional and default to what every earlier caller already got: root's own
# ownership, since this script runs as root, and mode 0600.
#
# AND THE TEMPORARY FILE IS NOT MADE BESIDE ITS TARGET ANY MORE (o3d-czpy). Round 24's CRITICAL
# was about a root-side write into a directory ${APP_USER} owns, and every one of this function's
# targets is in such a directory: ${APP_DIR}/.env, ${APP_DIR}/.deploy-meta,
# ${CUTOVER_STATE_DIR}/DEPLOY-FENCED, the cron backup. `mktemp "${target}.XXXXXX"` is not itself
# plantable — the name is unpredictable and the create is O_CREAT|O_EXCL — but everything done to
# it AFTERWARDS is by PATH, and the service user can watch the directory, rename the new entry
# aside and leave a symlink at the same name. Then the `chmod` chmods their choice, the `chown`
# hands their choice to them, and the `cat >` writes the application's secrets into it. Three
# root-side operations aimed by a rename, and no amount of re-checking the path closes it, because
# the check and the operation are two syscalls.
#
# So the temporary lives in a ROOT-OWNED 0700 DIRECTORY the service user cannot write, cannot
# rename inside, and cannot list. It is created with the same primitives prepare_crontab_lock uses
# and for the same reasons — plain `mkdir` (which fails with EEXIST on a planted symlink where
# `mkdir -p` would silently work inside its target), `stat -c %F` (lstat, so a symlink reads as
# "symbolic link" and is refused), `chown -h` (which cannot dereference) — and it is a SIBLING of
# the target, so the publication is still a same-filesystem rename.
#
# AND THE ONE HOLE THAT LEAVES IS CLOSED BY `cd`, NOT BY ANOTHER CHECK. ${APP_USER} owns the
# CONTAINING directory, so they can rename ${dir}/.ims-publish aside AFTER it has been verified and
# put a symlink there; a fourth lstat would race exactly like the first three. `cd` does not: it
# resolves the path once and the shell then holds a descriptor on that INODE, which no rename can
# move. Everything below runs relative to that cwd. The verification is therefore made of `.`
# AFTER the chdir — it asks what this process is actually inside — and it asks for uid ${self} and
# mode 0700, which is a directory the service user cannot manufacture: they cannot chown anything
# to root. `%d` is in the same stat so the same answer also proves the rename below is a rename
# and not a dereferencing cross-device copy.
#
# AND THE DESTINATION IS A DESCRIPTOR, NOT `..` (o3d-secops r19, Codex CRITICAL). Until this round
# the publication was `mv -T "$tmp" "../${base}"` and the final barrier was `fsync_path ..`, on the
# argument that `..` is the kernel's own parent link and so cannot be redirected by renaming any
# NAME above it. That argument is true, and it is not the whole argument, because `..` is a
# property of WHERE THE STAGING DIRECTORY IS — it is re-read at every syscall, and a staging
# directory moved WHOLESALE into another parent takes `../${base}` with it. What actually stopped
# that move was never written down: `rename(2)` of a directory into a DIFFERENT parent requires
# write permission on the directory being moved, and the staging directory is root-owned 0700, so
# ${APP_USER} gets EACCES. The publication's safety therefore rested on the staging directory's
# MODE, one inference away from the code, in a function whose whole subject is not resting security
# on properties of the staging directory.
#
# So the destination is pinned the way chown-tree.mjs pins one: a descriptor, opened on `.` while
# this process is standing in the directory pin_dir_beneath_root() walked to, BEFORE the staging
# directory exists at all. `/proc/self/fd/N` is resolved BY THE KERNEL to the open file rather than
# to a pathname, so `mv -T … /proc/self/fd/N/${base}` IS `renameat(N, "${base}", …)` and
# `sync /proc/self/fd/N` IS an fsync of that same open directory. Neither mentions the staging
# directory, so neither depends on where it is, what it is called, or who may move it. /proc is
# already a declared, gated dependency of these scripts — enter_service_root() enters every state
# root through it and refuses a host without it — so this costs nothing that was not already spent,
# and the `stat -L` immediately after the open proves BOTH that the descriptor is the directory that
# was walked to AND that an external command can still reach it, which is the one way this could
# fail quietly. The `..` checks are KEPT: they cost a stat and they still refuse a staging directory
# that has been moved, which is now a refusal rather than a redirection.
#
# MODE AND OWNER ARE APPLIED BEFORE THE CONTENT, not after it. `.env` is the reason: it carries
# AUTH_SECRET, SETTINGS_ENCRYPTION_KEY, CRON_SECRET and the database password, and a file that is
# filled first and restricted second exists, for an instant, with secrets in it at whatever mode
# the create left. Inside a 0700 root-owned directory nothing can open it either way — which is
# the belt — but the ordering is the braces, and it costs nothing.
publish_durable_file() {
  local target="$1" owner="${2:-}" mode="${3:-600}" dir base root self tmp meta parent dest
  # Absolute, so `dirname` and `basename` below split a whole path rather than a fragment of one.
  [[ "$target" == /* ]] || target="${PWD}/${target}"
  dir="$(dirname "$target")"
  base="$(basename "$target")" || return 1
  # ONE REAL COMPONENT. Everything below publishes `../${base}` from inside the staging directory,
  # so an empty `base`, or `.` or `..`, would aim the rename at the destination directory itself.
  [[ -n "$base" && "$base" != "." && "$base" != ".." && "$base" != */* ]] || return 1
  # THE DESTINATION IS NO LONGER PINNED FROM ITS OWN PATHNAME (o3d-rn10, Codex HIGH). It used to be
  # `stat -c '%d:%i' "$dir"`, which follows whatever ${dir} resolves to at that instant and relates
  # it to nothing: a `git-ssh` replaced by a symlink to /root/.ssh BEFORE this function ran was
  # pinned as /root/.ssh, and every check afterwards agreed with the attacker's choice. So the
  # destination is reached from a directory ${APP_USER} cannot replace — see
  # publish_trust_root_candidates() above for which ancestors those are and why. A destination
  # under none of them is REFUSED rather than resolved.
  root="$(publish_trust_root "$dir")" || return 1
  # Asked rather than hardcoded, exactly as prepare_crontab_lock asks it: the property is "owned by
  # the privileged user that owns this install", and it lets the harnesses run this unprivileged.
  self="$(id -u)" || return 1
  (
    # THE WALK, WHICH ENDS WITH THIS SUBSHELL INSIDE ${dir}. From here on the destination exists
    # only as this process's cwd — a descriptor no rename can move — AND IS NEVER SPELLED AGAIN.
    # That is the half round 2 got wrong: it rebuilt `${dir}/${PUBLISH_STAGE_DIRNAME}` and handed
    # the whole pathname to `mkdir`, `stat` and `chown`, so all three re-resolved every component
    # the pin had already accepted.
    pin_dir_beneath_root "$root" "$dir" || exit 1
    # The destination, recorded as a device and an inode. The first field is what proves the
    # publication below is a rename and not a dereferencing cross-device copy; the second is what
    # makes it the SAME directory rather than the same name.
    parent="$(stat -c '%d:%i' . 2>/dev/null || true)"
    [[ -n "$parent" ]] || exit 1
    # THE DESTINATION, AS A DESCRIPTOR ON THE INODE THIS PROCESS IS STANDING IN — taken here, before
    # the staging directory exists, so nothing that happens to the staging directory afterwards can
    # move it. A failed `exec` redirection ends this non-interactive subshell, which the `|| return 1`
    # below reads as a refusal; the explicit `|| exit 1` is for the shell that would only warn.
    exec {dest}< . 2>/dev/null || exit 1
    # AND IT IS THE DIRECTORY THAT WAS WALKED TO. `-L` because /proc/self/fd/N is a magic symlink:
    # without it `stat` reports the inode of the /proc entry itself and this could never match. The
    # check is run by an EXTERNAL command on purpose — it is the same route `mv` and `sync` take
    # below, so a descriptor those two could not reach is refused here rather than at the rename.
    [[ "$(stat -L -c '%d:%i' "/proc/self/fd/${dest}" 2>/dev/null || true)" == "$parent" ]] || exit 1
    # A SINGLE RELATIVE COMPONENT, resolved by the kernel from the directory this process holds.
    if ! (umask 077; mkdir "${PUBLISH_STAGE_DIRNAME}") 2>/dev/null; then
      [[ "$(LC_ALL=C stat -c '%F' "${PUBLISH_STAGE_DIRNAME}" 2>/dev/null || true)" == "directory" ]] || exit 1
    fi
    # `-h`, so a name that became a symlink between the mkdir and here has the LINK re-owned and
    # not its target. The verification that follows the chdir is what decides whether we proceed.
    chown -h "$self" "${PUBLISH_STAGE_DIRNAME}" 2>/dev/null || exit 1
    cd "${PUBLISH_STAGE_DIRNAME}" 2>/dev/null || exit 1
    meta="$(stat -c '%u|%a|%d' . 2>/dev/null || true)"
    [[ "$meta" == "${self}|700|${parent%%:*}" ]] || exit 1
    # AND `..` IS THE DESTINATION, ASKED OF THE KERNEL RATHER THAN OF A PATHNAME. The shell holds a
    # descriptor on the staging inode; `..` is that directory's own parent link, so it answers
    # "the directory this staging directory is IN", which no rename of any name above it can move.
    # A staging directory moved wholesale into some other directory changes it, and is refused.
    [[ "$(stat -c '%d:%i' .. 2>/dev/null || true)" == "$parent" ]] || exit 1
    if ! tmp="$(mktemp ./publish.XXXXXX 2>/dev/null)"; then exit 1; fi
    if ! chmod "$mode" "$tmp" 2>/dev/null; then rm -f "$tmp"; exit 1; fi
    if [[ -n "$owner" ]] && ! chown "$owner" "$tmp" 2>/dev/null; then rm -f "$tmp"; exit 1; fi
    if ! cat > "$tmp" 2>/dev/null; then rm -f "$tmp"; exit 1; fi
  # BARRIER 1: the data, before the name exists. After this the rename can only publish
  # bytes that are already on the medium.
    if ! fsync_path "$tmp"; then rm -f "$tmp"; exit 1; fi
    # ONE COMPONENT, RESOLVED FROM THE PINNED DESCRIPTOR — `renameat(dest, base)`, and never the
    # absolute target, and no longer `../${base}` either. See the comment above the function.
    if ! mv -f -T "$tmp" "/proc/self/fd/${dest}/${base}" 2>/dev/null; then rm -f "$tmp"; exit 1; fi
  # BARRIER 2: the directory entry the rename created. Without it the reboot can find the
  # old name, or neither name, however well the data was flushed. It flushes THE DESCRIPTOR the
  # rename landed in — not `fsync_path "$dir"`, which re-resolved the pathname a third time and
  # could report durability for a directory nothing was published into, and no longer `..`, which
  # answers for wherever the staging directory happens to be by then.
  #
  # A FAILURE HERE RETURNS NON-ZERO WITH THE NEW BYTES ALREADY AT $target (o3d-2sm1.5, Codex
  # r10 HIGH). That is not a leak, it is the honest answer: the content is VISIBLE and its
  # NAME is not proven, so a power loss can restore the previous directory entry and with it
  # the previous marker. Callers must act on THIS RETURN VALUE. Anything that greps $target
  # instead reads the new content and concludes a durability it was never given.
    fsync_path "/proc/self/fd/${dest}" || exit 1
  ) || return 1
  return 0
}

# PUBLISH A SYSTEMD DROP-IN DURABLY (o3d-2sm1.5, Codex r11 CRITICAL).
#
# The reboot fence had only the visible half. `cat > "$dropin"` + `chmod 644` +
# `daemon-reload` + `systemctl show -p DropInPaths` proves that systemd can read the drop-in
# NOW. It flushes nothing: not the file's data, not the rename that publishes it, and not the
# `<unit>.d` directory the drop-in usually had to be created in. Execution then goes straight
# on to stop the services and migrate, and NOTHING in between is a write barrier — so the
# claim that "the writeback window ends before anything is stopped" is not established by the
# ordering. A power cut after `schema_touched` is durable but before the drop-in reaches the
# medium reboots WITHOUT the AssertPathExists=! fence: the durable marker then names a
# condition no unit asserts on, and the old enabled service starts against a partially
# migrated schema. The marker protects nothing on its own; the drop-in is what makes systemd
# honour it, so the two must be equally durable.
#
# Three barriers, and the first is the one publish_durable_file() cannot give, because it
# assumes its directory already exists:
#
#   BARRIER 0  the NEW drop-in directory's own entry in /etc/systemd/system. A file flushed
#              into a directory whose name was never flushed is published into nothing.
#   BARRIER 1  the drop-in's data, before any name points at it.
#   BARRIER 2  the directory entry the rename created.
#
# The temporary carries the `.conf.XXXXXX` suffix, which systemd does not load — only `.conf`
# files in a `.d` directory are drop-ins — so a daemon-reload racing this publication reads
# either the previous drop-in or the complete new one, never a partial one.
publish_durable_dropin() {
  local target="$1" dir parent tmp created=false
  dir="$(dirname "$target")"
  parent="$(dirname "$dir")"
  if [[ ! -d "$dir" ]]; then
    mkdir -p "$dir" || return 1
    created=true
  fi
  # BARRIER 0, and only where a directory was actually created: fsyncing the parent of a
  # directory that already survived a boot proves nothing and costs a flush of /etc.
  if $created; then fsync_path "$parent" || return 1; fi
  tmp="$(mktemp "${target}.XXXXXX" 2>/dev/null)" || return 1
  if ! cat > "$tmp" 2>/dev/null; then rm -f "$tmp"; return 1; fi
  # 0644 and not publish_durable_file()'s 0600: this is a systemd unit fragment, and every
  # other drop-in on the host is world-readable. The marker it points at is the secret-ish
  # one; the fence itself is meant to be legible to an operator reading `systemctl cat`.
  if ! chmod 644 "$tmp" 2>/dev/null; then rm -f "$tmp"; return 1; fi
  # BARRIER 1: the data, before the name exists. After this the rename can only publish
  # bytes that are already on the medium.
  if ! fsync_path "$tmp"; then rm -f "$tmp"; return 1; fi
  if ! mv -f "$tmp" "$target" 2>/dev/null; then rm -f "$tmp"; return 1; fi
  # BARRIER 2: the directory entry the rename created. As in publish_durable_file(), a
  # failure HERE returns non-zero with the new drop-in ALREADY VISIBLE — daemon-reload will
  # load it and `systemctl show -p DropInPaths` will report it, and a power loss can still
  # restore the previous directory entry. So the caller must act on THIS RETURN VALUE;
  # verify_reboot_fence() asks systemd a different question and cannot answer this one.
  fsync_path "$dir" || return 1
  return 0
}

# THE SHARED NAMESPACE IS THE APPLICATION'S OWN DATA DIRECTORY, so this creates what is
# missing and changes the mode of nothing else. deploy.sh used to `chmod 700` its private
# state directory; doing that to ${CUTOVER_STATE_DIR} now would take /var/lib/one-two-inventory
# — uploads, backups, the Xero store — away from the service that owns it. The two files
# that need protecting carry their own 0600, and the connection-fence state lives in a 0700
# subdirectory owned by ${APP_USER}, which is the identity that writes it: the fence script
# runs as the app user, so a root-owned 0700 directory made that write impossible.
# THE MARKER'S DIRECTORY, ROOT-OWNED AND PRIVATE (o3d-secops r20). Created here rather than left to
# the publication, because publish_durable_file() secures the FILE and this finding is about the
# PARENT: a directory an unprivileged account can write is one it can unlink the marker out of,
# whatever the marker's own mode says.
#
# `id -u` rather than a hardcoded 0, exactly as publish_durable_file() asks it and for the same
# reason: the property is "the privileged account that owns this install", and asking it lets an
# unprivileged regression rig exhibit the mechanism with an ordinary directory instead of needing
# two accounts. Under all three entrypoints it is 0.
#
# A SYMLINK AT THAT NAME IS A REFUSAL, not something to chmod. `mkdir -p` is happy with a symlink to
# a directory and `chmod` would then secure the target, leaving the name pointing wherever it
# pointed — which is the shape of every finding on this branch.
ensure_fence_marker_dir() {
  local dir
  [[ -n "${FENCE_FILE:-}" ]] || return 1
  # THE STATUS IS TAKEN (o3d-batch-ret). Every caller of this reaches it through an `|| return`, so
  # errexit is SUSPENDED here: an unchecked substitution that failed would hand on an empty string
  # and the mkdir below would be aimed at the current directory.
  dir="$(dirname "${FENCE_FILE}")" || return 1
  [[ -L "${dir}" ]] && return 1
  mkdir -p "${dir}" || return 1
  [[ -L "${dir}" ]] && return 1
  chown "$(id -u):$(id -g)" "${dir}" || return 1
  chmod 700 "${dir}" || return 1
  return 0
}

# WHAT MAY BE ADOPTED AS A FENCE (o3d-secops r20, Codex CRITICAL). Adoption asked `[[ -f ]]`, which
# follows a symlink and says nothing about who wrote what it found. A marker is a DESCRIPTION of an
# interrupted privileged run — which phase it reached, whether a migration was attempted, whether
# the schema was touched — and every one of those lines is acted on: they decide whether this run
# stops a healthy service, whether it may skip the migration, and whether it releases a connection
# fence. A marker somebody else could have placed is therefore worse than no marker at all. It is a
# false account of what happened, believed.
#
# Three facts, asked of the LINK rather than of its target (`stat` without -L is an lstat), and
# asked of the PARENT as well as of the file — because the parent is the finding. A marker with
# impeccable modes inside a directory the service account can write is a marker it can replace.
fence_marker_is_trustworthy() {
  local self dir info rest owner mode kind
  FENCE_MARKER_REFUSAL=""
  # AND THEIR STATUS IS TAKEN, for the reason above and one more: this function answers a SECURITY
  # question, so a substitution that failed silently would compare an empty uid against an empty
  # owner and answer "trustworthy". A refusal that cannot say why is still a refusal.
  self="$(id -u)" || { FENCE_MARKER_REFUSAL="This run could not read its own uid, so it cannot say whether ${FENCE_FILE} is a record it wrote."; return 1; }
  dir="$(dirname "${FENCE_FILE}")" || { FENCE_MARKER_REFUSAL="The directory holding ${FENCE_FILE} could not be named, so nothing can be said about who may replace what is in it."; return 1; }

  # THE FIELDS ARE CUT BY PARAMETER EXPANSION AND NOT BY `read` (o3d-secops r20). Two of these
  # three scripts set IFS to newline-and-tab, so `read -r a b c` of a SPACE-separated line puts the
  # whole line in `a` and leaves the other two empty — and every check below would then read "not
  # there" about a directory that is there, refusing every adoption there is. A delimiter the fields
  # cannot contain, cut with ${...%%...} and ${...#...}, depends on no ambient setting at all; and
  # deploy.sh, which does NOT set IFS, would have behaved differently from the other two, which is
  # the drift this branch keeps finding.
  info="$(stat -c '%u|%a|%F' "${dir}" 2>/dev/null)" || info=""
  owner="${info%%|*}"; rest="${info#*|}"; mode="${rest%%|*}"; kind="${rest#*|}"
  [[ "${info}" == *"|"* ]] || kind=""
  if [[ "${kind:-}" != "directory" ]]; then
    FENCE_MARKER_REFUSAL="${dir} is ${kind:-not there} and not a directory, so anything found at ${FENCE_FILE} was reached through something this run did not create."
    return 1
  fi
  if [[ "${owner}" != "${self}" ]]; then
    FENCE_MARKER_REFUSAL="${dir} is owned by uid ${owner} and this cutover runs as uid ${self}, so whoever owns that directory can rename or unlink the marker inside it at will."
    return 1
  fi
  if (( 0${mode} & 0022 )); then
    FENCE_MARKER_REFUSAL="${dir} is mode ${mode}, which is writable by group or other: the marker inside it can be renamed or unlinked by exactly the accounts this fence exists to stop."
    return 1
  fi

  info="$(stat -c '%u|%a|%F' "${FENCE_FILE}" 2>/dev/null)" || info=""
  owner="${info%%|*}"; rest="${info#*|}"; mode="${rest%%|*}"; kind="${rest#*|}"
  [[ "${info}" == *"|"* ]] || kind=""
  if [[ "${kind:-}" != "regular file" && "${kind:-}" != "regular empty file" ]]; then
    FENCE_MARKER_REFUSAL="${FENCE_FILE} is ${kind:-not there} and not a regular file. A fence marker is a file this installer published; anything else at that name was put there by something else."
    return 1
  fi
  if [[ "${owner}" != "${self}" ]]; then
    FENCE_MARKER_REFUSAL="${FENCE_FILE} is owned by uid ${owner} and this cutover runs as uid ${self}, so it is not a record this run may act on."
    return 1
  fi
  if (( 0${mode} & 0022 )); then
    FENCE_MARKER_REFUSAL="${FENCE_FILE} is mode ${mode}, which is writable by group or other, so its contents are not a record of what the interrupted run did."
    return 1
  fi
  return 0
}

# THE MARKER AT THE OLD PATH, MOVED WITHOUT EVER LOWERING THE FENCE (o3d-secops r20).
#
# THE ORDERING IS THE WHOLE OF IT. The canonical marker is published FIRST and the old one is left
# exactly where it is, so across the republication the drop-in on disk still names the old path and
# the old path still exists — the host stays fenced. install_reboot_fence() clears the old marker
# only after a drop-in naming ${FENCE_FILE} has been written, daemon-reloaded and VERIFIED, by which
# point the new pair is what fences the host. A crash anywhere in between leaves BOTH markers, which
# is the safe direction: whichever drop-in is loaded, the file it asserts on is there.
#
# AND BOTH PRESENT IS NOT A REFUSAL, unlike import_legacy_file()'s two-namespace case. Those were two
# separate namespaces whose markers described two different runs, and choosing between them would
# have discarded a record nothing else could reconstruct. These are ONE namespace at two spellings:
# the canonical marker is only ever created by a run that also re-points the drop-in at it, so it is
# the authoritative one and the other is debris this run clears. The alternative — dying — would
# strand the ordinary retry loop, because a cutover that adopts and fails again leaves exactly this
# state. It is said out loud rather than passed over in silence.
# AND ITS CONTENT IS NOT BELIEVED, BECAUSE IT CANNOT BE (o3d-secops r22, Codex HIGH).
#
# r21 pinned the SOURCE of this relocation to a descriptor: one `open(2)` with `O_NOFOLLOW`, then
# every fact taken from the `fstat` of that descriptor — a regular file, owned by this run's uid,
# not group- or other-writable, and with exactly ONE link — and the bytes copied from the same
# descriptor rather than from the name a second time. Every one of those checks is sound. Together
# they still do not establish the thing the relocation needed, and `st_nlink` is where that
# becomes visible.
#
# THE LINK COUNT IS A FACT ABOUT THE PRESENT, NOT ABOUT THE PAST. r21 argued that `st_nlink` was
# "a fact about the inode being held", and it is; what it is not is a fact about the inode's
# HISTORY. It says no second name exists AT THE MOMENT OF THE fstat. It cannot say none ever did.
# The service account can link a root-owned 0600 inode whose CONTENT IT INFLUENCED into a directory
# it controls, unlink the other name, and leave exactly one link at a path of its choosing — and
# this branch creates root-owned mode-0600 files out of ${APP_USER}-controlled content on every
# run: ${CRON_BACKUP} is that account's own crontab, written by root, at 0600, in that account's
# own directory. `fs.protected_hardlinks` normally forbids linking to a file you neither own nor
# may write, and r21 said so — and then rested on it anyway, which is resting a privilege boundary
# on a sysctl this script does not set and cannot read back meaningfully.
#
# SO THE ANSWER IS NOT ANOTHER INSPECTION. There is no sequence of questions about a file that
# establishes provenance when the adversary owns the directory the file is named in: whatever the
# check, the account can arrange for a file that passes it. Adding a seventh check makes the
# apparatus longer and the guarantee identical. What has to change is what the answer is USED FOR.
#
# THE PRESENCE IS THE SIGNAL; THE CONTENT IS NOT EVIDENCE OF ANYTHING. An entry at
# ${LEGACY_STATE_DIR_FENCE_FILE} is what a drop-in installed by an earlier checkout asserts on with
# `AssertPathExists=!`, so while it is there THIS HOST IS FENCED — whoever put it there, and
# whatever is inside it. That fact alone is everything this function needs, and it is a fact about
# the NAME, which is the one thing that cannot be forged away: the account can create that name and
# cannot make the running system ignore it.
#
# So nothing is opened and nothing is read. The marker published at ${FENCE_FILE} is composed
# HERE, out of this run's own facts, and it records THE MOST CONSERVATIVE FENCE STATE THERE IS:
#
#   phase=stopping             marker_phase() reads anything unrecognised as `stopping` already,
#                              because that is the reading that stops a service rather than leaving
#                              one running over a schema that may have moved. It is written
#                              explicitly rather than left to that default.
#   schema_touched=true        the schema MAY be half-migrated, so the connection fence is not
#                              released and the migration is re-run, re-drift-checked and
#                              re-verified before anything gets CONNECT back.
#   migration_attempted=true   and the reboot fence is treated as one that was meant.
#
# Those are the same three values adoption already derives for a marker that fails
# marker_is_complete() — "missing is not false, it is unknown, and unknown is read the expensive
# way" — reached here for the same reason by a different route. What is NOT copied forward is any
# line of the old file: not `phase`, not `schema_touched`, not `marker_complete`. A truncated
# predecessor cannot be told from a forged one, and neither may be republished as this host's
# record of what a privileged run did.
#
# AND THE OPERATOR IS TOLD, because "the most conservative state" is a guess and the run says so.
# The marker carries `legacy_marker_unauthenticated=1` and the path it came from, adoption prints
# the marker verbatim, and the warnings below name the two things that CAN be established
# independently: what systemd actually asserts on, and what the database actually says.
#
# WHY THIS IS NOT A NEW DENIAL OF SERVICE, stated rather than glossed. ${APP_USER} can now make
# every subsequent cutover adopt a conservative fence by touching one name. It could already do
# strictly more than that with the same name: a drop-in that asserts on it is a drop-in that stops
# the unit from booting. The capability is unchanged and the outcome is fail-closed either way.
#
# WHAT r21's HELPER WAS AND WHY IT IS GONE. scripts/lib/pin-source-file.mjs existed to authenticate
# these bytes and nothing else; with the bytes no longer read there is nothing left for it to
# authenticate, and keeping an unused apparatus whose premise this comment rejects would be the
# clearest possible invitation to wire it back up. It is deleted, with its regressions.
#
# THE ORDERING IS UNCHANGED, and it is still the whole of the safety: the canonical marker is
# published FIRST and the old entry is left exactly where it is, so across the republication the
# drop-in on disk still names the old path and the old path still exists. install_reboot_fence()
# clears the old marker only after a drop-in naming ${FENCE_FILE} has been written, reloaded and
# VERIFIED. At every instant one of the two pairs is fencing the host.
import_relocated_fence_marker() {
  [[ -n "${LEGACY_STATE_DIR_FENCE_FILE:-}" ]] || return 0
  [[ "${LEGACY_STATE_DIR_FENCE_FILE}" != "${FENCE_FILE}" ]] || return 0
  # THE ONLY QUESTION THE NAME IS ASKED, AND THE ONLY ONE IT CAN ANSWER: is there an entry here?
  # `-e` on its own answers "no" for a DANGLING symlink — an entry that IS there, and that an
  # `AssertPathExists=!` still refuses a boot over — so `-L` is asked beside it. Neither test opens
  # anything. Nothing below opens it either.
  [[ -e "${LEGACY_STATE_DIR_FENCE_FILE}" || -L "${LEGACY_STATE_DIR_FENCE_FILE}" ]] || return 0
  if [[ -e "${FENCE_FILE}" ]]; then
    warn "A cutover marker is present at BOTH ${LEGACY_STATE_DIR_FENCE_FILE} and ${FENCE_FILE}."
    warn "The one under $(dirname "${FENCE_FILE}") is the authoritative one and is what this run adopts; the other is cleared once the reboot fence names it."
    return 0
  fi
  ensure_fence_marker_dir || die "Could not create $(dirname "${FENCE_FILE}") owned by this run and private to it, so the fence a previous run left standing cannot be recorded where only this run can remove it. Nothing has been stopped."
  # COMPOSED HERE, FROM THIS RUN'S OWN FACTS. The only thing taken from the old path is its NAME,
  # which is recorded so an operator can go and look at it; not one byte of its content is read,
  # and `publish_durable_file` therefore has nothing on stdin that ${APP_USER} chose.
  {
    echo "fenced_at=$(date -Iseconds)"
    echo "reason=an entry at ${LEGACY_STATE_DIR_FENCE_FILE} says this host may be fenced by an interrupted cutover, and nothing in that directory can be authenticated"
    echo "failed_step=unknown"
    echo "exit_status=unknown"
    # THE CONSERVATIVE READING, WRITTEN OUT. See the comment above this function for why each of
    # these three is the expensive answer and not the convenient one.
    echo "phase=stopping"
    echo "migration_attempted=true"
    echo "schema_touched=true"
    echo "reboot_fence=unknown"
    echo "db_connect_fence=unknown"
    echo "legacy_marker_path=${LEGACY_STATE_DIR_FENCE_FILE}"
    # THE LINE THAT SAYS THE THREE ABOVE ARE A POLICY AND NOT A READING. Adoption prints this
    # marker verbatim, so whoever reads it sees that its predecessor was never authenticated.
    echo "legacy_marker_unauthenticated=1"
    # LAST, AND IT IS ABOUT THIS PUBLICATION AND NOT ABOUT THE PREDECESSOR: publish_durable_file()
    # writes it last, so its presence proves the lines above it reached the medium together. The
    # predecessor's own `marker_complete=` was not read and is not carried forward.
    echo "marker_complete=1"
  } | publish_durable_file "${FENCE_FILE}" || die \
    "A cutover marker could not be published durably at ${FENCE_FILE}, so this run cannot record the fence the entry at ${LEGACY_STATE_DIR_FENCE_FILE} says may be standing. Nothing has been stopped and nothing has been migrated."
  warn "An entry at ${LEGACY_STATE_DIR_FENCE_FILE} — the path a checkout older than this one fenced with — says this host may be mid-cutover."
  warn "IT IS IN ${APP_USER}'S OWN DIRECTORY, so nothing in it can be shown to have been written by a privileged run: not the phase, not whether the schema was touched, not the completeness sentinel. NONE OF IT HAS BEEN READ."
  warn "A marker recording the MOST CONSERVATIVE state has been published at ${FENCE_FILE} instead: this run assumes the predecessor had begun stopping and may have migrated, so it re-migrates, re-checks drift and re-verifies before anything gets CONNECT back."
  warn "The old entry stays where it is, and the installed drop-in still names it, until the reboot fence has been re-pointed — so this host is fenced throughout."
  warn "TWO THINGS CAN BE ESTABLISHED WITHOUT TRUSTING THAT FILE, and they are worth establishing before the next run: what systemd actually asserts on (systemctl show -p DropInPaths on the application's unit, then read the drop-in it names), and what the database actually says (whether the application role still has CONNECT). Settle those, clear the old entry by hand, and a later run will have nothing to adopt."
  return 0
}

# ensure_cutover_state_dirs(), acquire_cutover_lock() and the walk they are built on live in
# lib/cutover-namespace.sh since o3d-secops r22 (Codex CRITICAL x2). They were three byte-identical
# copies of a rule about where a privileged process may write, and the walk that would have made
# either of them safe existed in exactly one of the three. See that file for what the old
# `mkdir -p`/`chown`/`chmod` trio and the old `exec 9>"$LOCK_FILE"` actually did.

write_fence_marker() {
  local reason="$1" status="${2:-0}"
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would write ${FENCE_FILE}"
    return 0
  fi
  # The marker's own directory, which is NOT ${CUTOVER_STATE_DIR} any more (o3d-secops r20): it is
  # root-owned and private, because a marker inside a directory ${APP_USER} can write is one it can
  # unlink. A marker that cannot be published where only this run can remove it is not a fence.
  ensure_fence_marker_dir || return 1
  mkdir -p "${CUTOVER_STATE_DIR}"
  {
    echo "fenced_at=$(date -Iseconds)"
    echo "reason=${reason}"
    echo "failed_step=${CURRENT_STEP}"
    echo "exit_status=${status}"
    # THE DURABLE PHASE, RECORDED SEPARATELY FROM EVERY INTENT (o3d-2sm1.5, Codex r8 HIGH).
    #
    # This marker is written during ARMING, before the first stop, so its EXISTENCE proves
    # only that some run got as far as creating reversible cutover state. Adoption used to
    # read that existence as proof the old version had been stopped, and neither of the two
    # lines below could correct it: `migration_attempted` is the INTENT to migrate and is
    # already true while the fence is only being armed, and `schema_touched` does not become
    # true until much later.
    echo "phase=$(if $FENCE_ARMED; then echo stopping; elif $CUTOVER_ARMING; then echo arming; else echo none; fi)"
    # THE INTENT to migrate. It is NOT evidence that a migration was attempted; `phase=`
    # above and `schema_touched=` below are the two lines that are.
    echo "migration_attempted=${FENCE_MASK}"
    echo "schema_touched=${SCHEMA_TOUCHED}"
    # Whether a drop-in is ACTUALLY loaded, not whether one was intended (o3d-2sm1.5).
    echo "reboot_fence=$($REBOOT_FENCE_INSTALLED && echo installed || echo absent)"
    echo "pre_migration_backup=${BACKUP_FILE:-none}"
    echo "cron_backup=${CRON_BACKUP}"
    echo "db_connect_fence_state=${DB_FENCE_STATE}"
    # What the operator reading this file is actually looking at. A SCHEMA_TOUCHED branch
    # printing "held" about a fence the start phase had already released is how a fence
    # that does not exist gets read as one (Codex r3 HIGH).
    echo "db_connect_fence=$(db_connect_fence_claim)"
    echo "release_db_connect_fence=${DB_FENCE_RELEASE_CMD}"
    # THE LAST LINE, AND IT IS THE POINT OF IT (o3d-2sm1.5, Codex r9 HIGH). A marker that
    # does not end here was never published by publish_durable_file(), so every fact above
    # it is unproven — including `schema_touched=`, whose ABSENCE adoption used to read as
    # `false` and release the connection fence over a possibly half-migrated schema. See
    # marker_is_complete().
    echo "marker_complete=1"
  } | publish_durable_file "${FENCE_FILE}" || {
    # NOT fatal here: this is also called from the exit trap, where dying loses the status
    # and the banner. It IS fatal in mark_schema_touched() and persist_stop_requested() —
    # the two callers whose whole purpose is the durable record — and fatal on THIS RETURN
    # VALUE, never on a read-back of the file afterwards (o3d-2sm1.5, Codex r10 HIGH): the
    # rename lands before the last barrier, so the marker can be readable and undurable at
    # the same instant. What matters here is that the LAST DURABLE MARKER IS STILL THERE:
    # a failed publish changed nothing.
    warn "Could not publish ${FENCE_FILE} durably; the previous marker is unchanged."
    return 1
  }
  return 0
}

# THE SCHEMA IS ABOUT TO MOVE — SAY SO ON DISK BEFORE IT DOES (o3d-2sm1.4, Codex r3 CRITICAL).
#
# The flag used to be set in shell memory immediately before Prisma ran, with the durable
# marker refreshed only by the exit trap. A kill -9, an OOM kill or a power cut during
# `prisma migrate deploy` never reaches that trap, so the marker on disk still said
# `schema_touched=false` — and the next run's adoption, which reads that file and nothing
# else, RELEASED the connection fence and let the application straight back onto a
# half-migrated schema. Set the flag, write the marker, flush it, then invoke Prisma.
mark_schema_touched() {
  # A dry run neither stops nor migrates anything, so the flag stays false and the failure
  # banner keeps telling the truth about a run that touched nothing.
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would record schema_touched=true in ${FENCE_FILE} and flush it BEFORE invoking prisma"
    return 0
  fi
  SCHEMA_TOUCHED=true
  # THE PUBLISHER'S RESULT IS THE DURABILITY ANSWER, AND IT IS FATAL (o3d-2sm1.5, Codex r10
  # HIGH). This was `|| true`, with the grep below left to speak for it. It cannot speak for
  # it: publish_durable_file() RENAMES the new marker into place and only then flushes the
  # parent directory, so a failed BARRIER 2 leaves bytes that are perfectly VISIBLE and not
  # proven to be on the medium. The grep was satisfied, the migration went ahead, and a power
  # loss could restore the previous directory entry — the older complete marker, saying
  # `schema_touched=false` — over a half-migrated schema. A read-back answers "can this be
  # seen?"; it never answers "will this survive?", and it does not substitute for the
  # publisher's own result.
  write_fence_marker "migration about to be invoked at $(date -Iseconds)" || die \
    "Could not publish ${FENCE_FILE} durably before migrating. Refusing to migrate: a migration whose interruption cannot be recorded would be adopted as one that never started."
  # AND the content, which is a DIFFERENT question from durability: that what landed is the
  # marker this function exists to write. An additional gate, never a replacement for the
  # publisher's result above.
  grep -qE '^schema_touched=true$' "${FENCE_FILE}" || die \
    "Could not record schema_touched=true in ${FENCE_FILE}. Refusing to migrate: a migration whose interruption cannot be recorded would be adopted as one that never started."
  success "Recorded schema_touched=true in ${FENCE_FILE} (flushed) — an interrupted migration is now recoverable."
}

# THE STOP IS ABOUT TO BE ASKED FOR — SAY SO ON DISK BEFORE ASKING (o3d-2sm1.5, Codex r9
# MEDIUM).
#
# `FENCE_ARMED=true` was set in shell memory immediately before `systemctl stop`, and the
# durable marker went on saying `phase=arming` until some LATER write refreshed it — the
# exit trap, usually, which a SIGKILL, an OOM kill or a power cut never reaches. So a run
# interrupted across the stop left a marker describing a phase it was no longer in, and the
# next run's adoption fell through to the liveness heuristic, where ANY listener on the
# port — an operator's `next dev` in another worktree, a stray process, a sibling app —
# counts as "the predecessor is still serving" and the arming is UNWOUND: the crontab is
# restored, the reboot fence taken down and the connection fence released, over a service
# that had already been asked to stop.
#
# So the transition is persisted first, and conservatively: `stopping` means only "a stop
# has been REQUESTED", never "the stop succeeded". Recovery semantics, which are the ones
# already in place for this phase: marker_phase() returns `stopping`, adoption takes the
# ordinary branch, and that branch re-stops the units, re-installs and re-verifies the
# reboot fence, adopts the cron fence, and holds or releases the connection fence on
# `schema_touched`. Nothing in that path is harmed by a stop that had not actually landed —
# every step of it is idempotent — which is exactly why the conservative direction is the
# one to persist.
persist_stop_requested() {
  # THE PUBLISHER'S RESULT IS THE DURABILITY ANSWER, AND IT IS FATAL (o3d-2sm1.5, Codex r10
  # HIGH). This was `|| true`, with the grep below left to speak for it. The grep only proves
  # the bytes can be SEEN: publish_durable_file() renames before its last barrier, so a failed
  # parent-directory fsync publishes a marker the grep is happy with and the medium may not
  # keep. The reboot then finds the PREVIOUS directory entry — `phase=arming` — and adoption
  # falls through to the liveness heuristic and UNWINDS the fences over a service that had
  # already been asked to stop.
  write_fence_marker "stop requested at $(date -Iseconds)" || die \
    "Could not publish ${FENCE_FILE} durably before stopping. Refusing to stop: a stop whose interruption cannot be recorded would be adopted as an arming that never stopped anything, and unwound over a service that had already been asked to stop."
  # AND the content, a DIFFERENT question from durability. An additional gate, never a
  # replacement for the publisher's result above.
  grep -qE '^phase=stopping$' "${FENCE_FILE}" || die \
    "Could not record phase=stopping in ${FENCE_FILE}. Refusing to stop: a stop whose interruption cannot be recorded would be adopted as an arming that never stopped anything, and unwound over a service that had already been asked to stop."
  info "Recorded phase=stopping in ${FENCE_FILE} (flushed) — an interruption across the stop is now recoverable."
}

verify_reboot_fence() {
  [[ -f "${FENCE_FILE}" ]] || { error "Reboot fence NOT verified: the marker ${FENCE_FILE} does not exist."; return 1; }

  local dropins
  dropins="$(systemctl show -p DropInPaths --value "${SERVICE_UNIT}" 2>/dev/null || true)"
  if [[ "${dropins}" == *"${FENCE_DROPIN_FILE}"* ]]; then
    success "Reboot fence verified: systemd reports ${FENCE_DROPIN_FILE} loaded for ${SERVICE_UNIT}."
    return 0
  fi
  if systemctl cat "${SERVICE_UNIT}" 2>/dev/null | grep -qF "${FENCE_DROPIN_FILE}"; then
    success "Reboot fence verified: ${FENCE_DROPIN_FILE} appears in 'systemctl cat ${SERVICE_UNIT}'."
    return 0
  fi
  error "Reboot fence NOT verified: systemd does not report ${FENCE_DROPIN_FILE} for ${SERVICE_UNIT}."
  return 1
}

# A FAILED INSTALL LEAVES NOTHING BEHIND (o3d-2sm1.5, Codex r4 CRITICAL).
#
# The marker went down first, then the drop-in, then the reload, then the verify — and any
# failure after that first line returned 1 into a `|| die` while FENCE_ARMED was still false.
# The trap therefore did nothing, neither the marker nor the drop-in was removed, and the
# operator read a clean abort: nothing changed. Nothing had, except an AssertPathExists=! on
# a marker that now existed — invisible until the next reboot, when the unit failed its
# assertion with nothing connecting that to a deploy that had "changed nothing".
#
# The rollback removes only what THIS call created. install_reboot_fence is also how an
# adopted fence is re-established and how the exit trap puts one back, and rolling those back
# would lift a fence the host needs.
rollback_reboot_fence_install() {
  if ${FENCE_DROPIN_CREATED}; then
    rm -f "${FENCE_DROPIN_FILE}"
    rmdir "${FENCE_DROPIN_DIR}" 2>/dev/null || true
    command -v systemctl >/dev/null 2>&1 && { systemctl daemon-reload >/dev/null 2>&1 || true; }
    FENCE_DROPIN_CREATED=false
  fi
  # The marker is the condition, so removing it is what actually lifts the fence: it goes
  # only if this call created it AND nothing is relying on it.
  if ! ${FENCE_MARKER_PREEXISTED} && ! $FENCE_ARMED; then
    rm -f "${FENCE_FILE}"
  fi
  return 0
}

install_reboot_fence() {
  local reason="$1"
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would write ${FENCE_FILE} and ${FENCE_DROPIN_FILE}, daemon-reload, and verify with systemctl show -p DropInPaths"
    return 0
  fi

  FENCE_MARKER_PREEXISTED=false
  [[ -f "${FENCE_FILE}" ]] && FENCE_MARKER_PREEXISTED=true
  FENCE_DROPIN_CREATED=false
  REBOOT_FENCE_INSTALLED=false

  if ! command -v systemctl >/dev/null 2>&1; then
    error "systemctl is not available: there is NO reboot fence. Nothing stops this host"
    error "from starting the old version against a migrated schema after a reboot."
    rollback_reboot_fence_install
    return 1
  fi

  # A FENCE WHOSE MARKER IS NOT DURABLE IS NOT A FENCE. The marker is the condition the
  # drop-in asserts on, so a publish that could not be flushed must fail the install rather
  # than install a drop-in pointing at a file a power cut can lose.
  write_fence_marker "${reason}" || {
    error "${FENCE_FILE} could not be published durably, so there is NO reboot fence."
    rollback_reboot_fence_install
    return 1
  }

  # A DROP-IN SYSTEMD CAN READ IS NOT A DROP-IN THE MEDIUM WILL KEEP (o3d-2sm1.5, Codex r11
  # CRITICAL). Published through the same discipline as the marker it asserts on — file
  # fsync, rename, directory fsync, and the drop-in directory's own entry where this call
  # created it — and a failure is FATAL HERE, which is before CUTOVER_ARMING becomes
  # `stopping` and before the first `systemctl stop`. Everything undone by
  # rollback_reboot_fence_install() and by the pre-stop branch of the exit trap.
  [[ -f "${FENCE_DROPIN_FILE}" ]] || FENCE_DROPIN_CREATED=true
  if ! publish_durable_dropin "${FENCE_DROPIN_FILE}" <<EOF
[Unit]
# Installed by scripts/update.sh (o3d-2sm1.2) for the length of a cutover.
# While the marker below exists this unit must not start — not by hand, and not on
# boot. update.sh removes both once the new build has answered its health check.
AssertPathExists=!${FENCE_FILE}
EOF
  then
    error "${FENCE_DROPIN_FILE} could not be published durably, so there is NO reboot fence:"
    error "a reboot before it reached the medium would start ${SERVICE_UNIT} against a migrated schema."
    rollback_reboot_fence_install
    return 1
  fi

  if ! systemctl daemon-reload; then
    error "systemctl daemon-reload failed; the reboot fence is NOT active."
    rollback_reboot_fence_install
    return 1
  fi
  if ! verify_reboot_fence; then
    rollback_reboot_fence_install
    return 1
  fi
  REBOOT_FENCE_INSTALLED=true
  # AND ONLY NOW IS A MARKER AT THE PRE-r20 PATH CLEARED. The drop-in just written, reloaded and
  # verified names ${FENCE_FILE}, and ${FENCE_FILE} exists — so from this line the new pair is what
  # fences this host and a marker left at the path an older checkout used fences nothing. Clearing
  # it any earlier would open a window in which the drop-in on disk still named a file this run had
  # already deleted, which is the failure the relocation exists to avoid.
  if [[ -n "${LEGACY_STATE_DIR_FENCE_FILE:-}" && "${LEGACY_STATE_DIR_FENCE_FILE}" != "${FENCE_FILE}" && -e "${LEGACY_STATE_DIR_FENCE_FILE}" ]]; then
    rm -f "${LEGACY_STATE_DIR_FENCE_FILE}" \
      || warn "${LEGACY_STATE_DIR_FENCE_FILE} could not be removed; it is inert now that the fence names ${FENCE_FILE}, but remove it by hand."
  fi
  # Re-written now that the answer is known. The marker is the file the NEXT run (and the
  # operator after a hard kill) reads, and it was written before the drop-in was verified —
  # so it said `reboot_fence=absent` about a fence that had just been installed.
  write_fence_marker "${reason}" \
    || warn "The fence is installed and verified, but ${FENCE_FILE} could not be refreshed; it still reads reboot_fence=absent."
  return 0
}

remove_reboot_fence() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would remove ${FENCE_DROPIN_FILE}, daemon-reload, and delete ${FENCE_FILE}"
    return 0
  fi
  rm -f "${FENCE_DROPIN_FILE}"
  rmdir "${FENCE_DROPIN_DIR}" 2>/dev/null || true
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || warn "daemon-reload failed while lifting the reboot fence."
  fi
  # The marker is the condition, so deleting it is what actually lifts the fence. A
  # drop-in left behind is untidy rather than dangerous, but say so.
  rm -f "${FENCE_FILE}"
  # AND THE ONE AT THE PRE-r20 PATH WITH IT (o3d-secops r20): a fence is lifted by removing the file
  # the drop-in asserts on, and on a host part-way through the relocation two drop-ins could be
  # asserting. Leaving that one behind would refuse the next boot with nothing left saying why.
  [[ -z "${LEGACY_STATE_DIR_FENCE_FILE:-}" ]] || rm -f "${LEGACY_STATE_DIR_FENCE_FILE}"
  [[ -e "${FENCE_DROPIN_FILE}" ]] && warn "Could not remove ${FENCE_DROPIN_FILE}; it is inert without ${FENCE_FILE}, but remove it by hand."
  return 0
}

# ---------------------------------------------------------------------------
# THE ENVIRONMENT SNAPSHOT: publish, and take it away again (o3d-2sm1.5 r23, Codex HIGH).
# ---------------------------------------------------------------------------
# Publish the DATABASE_URL this run fenced and migrated where only root can change it, and make
# every unit load it LAST. Called with the connection fence still up and nothing started, so a
# failure here costs a re-run and no outage.
publish_db_identity_snapshot() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would publish ${DB_ENV_SNAPSHOT_FILE} and the ${DB_ENV_SNAPSHOT_DROPIN_NAME} drop-in, daemon-reload, and verify the loaded EnvironmentFiles on the bus"
    return 0
  fi
  command -v systemctl >/dev/null 2>&1 || {
    error "systemctl is unavailable, so the started service cannot be bound to the database this run migrated."
    return 1
  }
  if [[ -z "${SERVICE_UNIT}" ]]; then
    error "No systemd unit is named for the application, so there is nothing to bind the environment snapshot to."
    return 1
  fi

  # A PATH SYSTEMD WOULD HAVE TO ESCAPE IS REFUSED, not escaped. The bus check compares the
  # loaded path against this one and refuses any element that had to be escaped, so emitting one
  # here would guarantee a refusal three lines later — with a message about somebody else's unit.
  case "$DB_ENV_SNAPSHOT_FILE" in
    *[$' \t\n\\']*)
      error "${DB_ENV_SNAPSHOT_FILE} contains whitespace or a backslash, so systemd could not state it back unescaped and the binding could not be verified. That path is the literal DB_ENV_SNAPSHOT_DIR at the top of this script; edit it there to one with neither."
      return 1 ;;
  esac

  # THE VALUE IS THE ONE THIS RUN PINNED, re-read from the file and re-checked against the pin by
  # the caller a moment ago. It is written SINGLE-QUOTED because that is the one form systemd
  # documents as verbatim — "can span multiple lines and contain any character verbatim other
  # than single quote" — so the deploy's reader and systemd's reader cannot disagree about it the
  # way they can about an unquoted value with a backslash in it.
  local value
  value="$(env_file_value DATABASE_URL "${APP_DIR}/.env")" || value=""
  if [[ -z "$value" ]]; then
    error "${APP_DIR}/.env no longer states a DATABASE_URL to bind the service to."
    return 1
  fi
  case "$value" in
    *"'"*|*$'\n'*)
      error "DATABASE_URL contains a single quote or a newline, which cannot be written into a systemd environment file verbatim. Re-write it without one."
      return 1 ;;
  esac

  # The directory first, root-owned and 0700, so that nothing running as the application user can
  # replace or remove what the unit is about to be pointed at.
  if ! mkdir -p "$DB_ENV_SNAPSHOT_DIR" \
     || ! chown root:root "$DB_ENV_SNAPSHOT_DIR" \
     || ! chmod 700 "$DB_ENV_SNAPSHOT_DIR"; then
    error "${DB_ENV_SNAPSHOT_DIR} could not be created root-owned and 0700, so the environment snapshot would sit somewhere the application user can rewrite."
    return 1
  fi

  printf "DATABASE_URL='%s'\n" "$value" | publish_durable_file "$DB_ENV_SNAPSHOT_FILE" || {
    error "${DB_ENV_SNAPSHOT_FILE} could not be published durably; the service is NOT bound and nothing has been started."
    return 1
  }
  # publish_durable_file() leaves 0600; the owner is root because this script runs as root, and
  # systemd reads EnvironmentFile= as PID 1 BEFORE it drops to User=. So the application user
  # never needs to read it — which is the point: the file that decides the connection is not one
  # the service, or anything running as it, can rewrite.
  chown root:root "$DB_ENV_SNAPSHOT_FILE" 2>/dev/null || true
  DB_ENV_SNAPSHOT_PUBLISHED=true

  DB_ENV_SNAPSHOT_DROPINS_CREATED=()
  [[ -f "${DB_ENV_SNAPSHOT_DROPIN_FILE}" ]] || DB_ENV_SNAPSHOT_DROPINS_CREATED+=("${DB_ENV_SNAPSHOT_DROPIN_FILE}")
  if ! publish_durable_dropin "${DB_ENV_SNAPSHOT_DROPIN_FILE}" <<EOF
[Service]
# Installed by scripts/update.sh (o3d-2sm1.5 r23) for the length of ONE cutover, and removed
# again before this run exits. It binds the service to the database this run fenced and
# migrated: systemd reads environment files in order and the LAST definition of a variable
# wins, so this beats whatever ${APP_DIR}/.env says at the moment of exec.
# No leading '-': if the file is gone, the start must FAIL rather than fall back.
EnvironmentFile=${DB_ENV_SNAPSHOT_FILE}
EOF
  then
    error "${DB_ENV_SNAPSHOT_DROPIN_FILE} could not be published durably, so ${SERVICE_UNIT} is NOT bound to the database this run migrated."
    return 1
  fi

  if ! systemctl daemon-reload; then
    error "systemctl daemon-reload failed, so the environment snapshot is not in the unit's loaded configuration."
    return 1
  fi
  return 0
}

# Take the binding away. Called on EVERY exit path, successful or not: a drop-in left standing
# would pin a DATABASE_URL that a later, legitimate edit of ${APP_DIR}/.env could not
# override, and it would do so silently.
remove_db_identity_snapshot() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would remove the ${DB_ENV_SNAPSHOT_DROPIN_NAME} drop-ins, daemon-reload, and delete ${DB_ENV_SNAPSHOT_FILE}"
    return 0
  fi
  local removed=false
  if [[ -e "${DB_ENV_SNAPSHOT_DROPIN_FILE}" ]]; then
    rm -f "${DB_ENV_SNAPSHOT_DROPIN_FILE}"
    removed=true
  fi
  rmdir "${FENCE_DROPIN_DIR}" 2>/dev/null || true
  if $removed && command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || warn "daemon-reload failed while removing the environment snapshot drop-ins."
  fi
  rm -f "$DB_ENV_SNAPSHOT_FILE"
  DB_ENV_SNAPSHOT_PUBLISHED=false
  DB_ENV_SNAPSHOT_DROPINS_CREATED=()
  return 0
}

# ---------------------------------------------------------------------------
# THE RECOVERY RECORD: WRITTEN WHEN A FENCE IS RAISED, READ WHEN ONE IS ADOPTED
# (o3d-2sm1.5 r29, Codex HIGH). See DB_FENCE_RECOVERY_DIR at the top for why it exists and why it
# lives where it does.
# ---------------------------------------------------------------------------

# THE PROTECTED COPY IS THE AUTHORITY, NOT THE FALLBACK (o3d-2sm1.5 r30, Codex CRITICAL+HIGH).
#
# r29 built two root-owned artefacts — the recovery record and a root-owned copy of the fence
# script — and then made each of them THE FALLBACK, consulted only when the application-owned
# version could not be read. That is not a trust boundary. The account this recovers FROM does
# not have to delete its file; it only has to supply one that works. Deletion was closed and
# SUBSTITUTION was left wide open:
#
#   * ${APP_DIR}/.env could name a DIFFERENT database, and require_adoption_identity() took it in
#     preference to the record — so a legitimate touched-schema fence raised on database A could
#     be "recovered" by re-fencing and migrating B while A stayed fenced and abandoned. The
#     sole-source and drift checks do not help: they only prove the replacement is internally
#     consistent with itself.
#   * ${DB_FENCE_SCRIPT} could be REPLACED rather than removed, and db_fence_script_in_use()
#     preferred it whenever it existed — during adoption, during release, and inside the EXIT
#     TRAP'S RE-FENCE, which is the path that runs when everything else has already gone wrong.
#     Attacker-controlled code would have been handed DEPLOY_ADMIN_DATABASE_URL as the
#     application user and could report a successful fence without raising one. There was a
#     copy/use race on top: the copy was published and then the ORIGINAL was executed.
#
# So the rule is inverted, and it is the same rule for both artefacts:
#
#   THE ROOT-OWNED ARTEFACT WINS WHENEVER IT EXISTS. ${APP_DIR}/.env is a CROSS-CHECK and a
#   mismatch is a REFUSAL. The protected script copy is the only file ever EXECUTED — on the
#   initial fence it is published from the checkout and then that published copy is what runs.
#
# The one state where the checkout still decides is the one the application account cannot
# manufacture: ${DB_FENCE_RECOVERY_DIR} is root-owned and 0755, so the application user cannot
# create, replace or remove anything in it. "No record and no copy" therefore means no fence this
# script ever recorded — nothing is being substituted FOR — and the checkout's script is
# published into the protected path and run from there, never in place.
#
# AND SUBSTITUTION AT WRITE, WHICH r30 DID NOT CLOSE (o3d-2sm1.5 r31, Codex CRITICAL). The rule
# above is about which artefact WINS WHEN READ. The publication step went on taking whatever was
# in the checkout and promoting it into the protected path on every fence, so the third form of
# the same bug was still open: the application account replaces ${DB_FENCE_SCRIPT} between the
# preflight and the fence, root publishes the replacement, the record's digest is computed from
# those same bytes, and the account being defended against has supplied the trusted artefact. A
# digest taken from the thing it is meant to authenticate proves self-consistency and nothing
# else.
#
#   AN EXISTING PROTECTED COPY IS NEVER OVERWRITTEN FROM ${APP_DIR}. Bootstrap publishes when
#   there is none; after that an upgrade is an AUTHENTICATED ROTATION — IMS_FENCE_SCRIPT_SHA256
#   on the root invocation, taken from the release and not from this box, verified against the
#   bytes already staged inside the root-owned directory — or root removing the protected copy.
#   A checkout that merely DIFFERS is reported and not promoted.
#
# The mechanism now lives in scripts/lib/db-fence-protected.sh, which is where the reasoning in
# full is, and it is shared with deploy.sh and install.sh: those two still handed
# DEPLOY_ADMIN_DATABASE_URL to ${DB_FENCE_SCRIPT} directly, so r30 fixed one of three readers of
# one rule.

# file_sha256(), fence_record_script_digest() and publish_fence_script_copy() are defined ONCE,
# in scripts/lib/db-fence-protected.sh, and shared with deploy.sh and install.sh. They used to
# live here; three entrypoints each with their own copy of the rule about which bytes may run
# with DEPLOY_ADMIN_DATABASE_URL is the shape both of the last two rounds’ findings had.

# Publish the identity this run is about to fence with, and the script that will raise the fence,
# where only root can change them.
#
# CALLED BEFORE THE REVOKE, not after it, and for the same reason mark_schema_touched() writes
# before Prisma runs: a record written after the durable act does not exist on the path that
# matters, which is the run that is killed between the two. A fence raised with no record is
# exactly the state r28 left un-adoptable.
publish_fence_recovery_record() {
  local digest script version=""
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would publish ${DB_FENCE_IDENTITY_FILE} and a root-owned copy of the fence script at ${DB_FENCE_SCRIPT_COPY}"
    return 0
  fi
  # AN ADOPTION NEVER REWRITES THE RECORD (o3d-2sm1.5 r30, Codex CRITICAL). fence_db_connections()
  # is called on the ADOPTION path too, to re-apply and re-drain a fence that is already standing,
  # and until this round it re-published the record from whatever identity this run was holding.
  # That is the substitution written down and made permanent: the record for database A, the one
  # thing that knows what the standing fence was aimed at, overwritten with B before B is fenced.
  # The record describes the fence on the database, not this run's opinion of it, and only the run
  # that RAISES a fence may write one.
  if $DB_FENCE_ADOPTING; then
    return 0
  fi
  require_db_identity || return 1
  mkdir -p "${DB_FENCE_RECOVERY_DIR}" || return 1
  chown root:root "${DB_FENCE_RECOVERY_DIR}" 2>/dev/null || true
  chmod 755 "${DB_FENCE_RECOVERY_DIR}" || return 1
  # ENSURE A PROTECTED COPY EXISTS; DO NOT REPLACE THE ONE THAT DOES (o3d-2sm1.5 r31, Codex
  # CRITICAL). This used to read "if the checkout has a fence script, publish it" — which is the
  # finding in one line: the application account replaces ${DB_FENCE_SCRIPT} between the preflight
  # and here, root promotes the replacement into the protected path, and the digest recorded three
  # lines down is taken from those same substituted bytes, so it proves only that the substitution
  # is consistent with itself. publish_fence_script_copy() now bootstraps when there is no
  # protected copy and otherwise leaves the standing one alone; an upgrade is an authenticated
  # rotation (IMS_FENCE_SCRIPT_SHA256 on the root invocation) and never an implicit consequence of
  # raising a fence. See scripts/lib/db-fence-protected.sh. That call is no longer made here on its
  # own: db_fence_script_in_use() below makes it, first thing, and then resolves — so the ensuring
  # and the digest are one answer about one publication instead of two about whatever each found.
  # THE DIGEST IS TAKEN FROM THE PUBLISHED COPY, not from the checkout, because the copy is what
  # will run. Binding the two closes the copy/use race r29 left: the file whose digest the record
  # names is the file the fence is raised with, and every later adoption, release and re-fence
  # checks that it still is.
  #
  # AND IT IS THE COPY THIS OPERATION IS PINNED TO, NOT WHATEVER THE DOCUMENTED NAME RESOLVES TO
  # (o3d-xi3w r3). This used to publish and then hash ${DB_FENCE_SCRIPT_COPY}, a path THROUGH the
  # pointer — so a privileged run publishing between those two lines made this record bind an entry
  # file this run is not going to execute: the fence would be raised by the version this operation
  # pinned and RELEASED, later, by the one the record named. db_fence_script_in_use() publishes
  # exactly as the removed call did, and then hands back the entry file of the versioned
  # publication this operation is bound to for its whole length — which is the file the fence is
  # about to be raised with, and therefore the only digest this record may carry.
  #
  # AND THE RECORD NAMES THE PUBLICATION AS WELL AS THE BYTES (o3d-xi3w r4). The digest says WHICH BYTES;
  # the version says WHICH PUBLICATION they are in, and that is what a release needs once the documented
  # pointer has moved on -- see THE INVARIANT in scripts/lib/db-fence-protected.sh. Both are taken from the
  # entry file THIS operation is pinned to. It is written here as well as in the raise's critical section
  # because this write happens BEFORE the revoke and the critical section happens after it: a run killed
  # between the two leaves a record that already names the right publication.
  script="$(db_fence_script_in_use)" || return 1
  digest="$(file_sha256 "${script}")" || return 1
  version="$(_fence_version_of_entry "${script}")" || version=""
  {
    printf 'db_app_host=%s\n' "${DB_IDENTITY_HOST}"
    printf 'db_app_port=%s\n' "${DB_IDENTITY_PORT}"
    printf 'db_app_user=%s\n' "${DB_IDENTITY_USER}"
    printf 'db_app_database=%s\n' "${DB_IDENTITY_DATABASE}"
    printf 'db_connect_fence_state=%s\n' "${DB_FENCE_STATE}"
    printf 'fence_script_sha256=%s\n' "${digest}"
    if [[ -n "${version}" ]]; then printf 'fence_script_version=%s\n' "${version}"; fi
    printf 'recorded_at=%s\n' "$(date -Iseconds)"
    # THE LAST LINE, AND IT IS THE POINT OF IT, exactly as marker_complete=1 is: a record that
    # does not end here was never published in one piece, and a HALF-READ IDENTITY IS A DIFFERENT
    # DATABASE. Four values read out of a truncated file could name the right host and the wrong
    # database, and the adoption would re-fence and later release that one.
    printf 'fence_identity_complete=1\n'
  } | publish_durable_file "${DB_FENCE_IDENTITY_FILE}" || return 1
  chown root:root "${DB_FENCE_IDENTITY_FILE}" 2>/dev/null || true
  chmod 644 "${DB_FENCE_IDENTITY_FILE}" || return 1
  return 0
}

# db_fence_script_in_use() is defined in scripts/lib/db-fence-protected.sh. It is the only thing
# that decides which file this script executes with the privileged credential, and it never
# returns ${DB_FENCE_SCRIPT}: the checkout is application-owned, and the account this defends
# against does not have to delete its file — it only has to supply one that works.

# Take the connection identity from the recovery record instead of from ${APP_DIR}/.env.
#
# ONLY the record, and only a COMPLETE one. There is no fallback to a partial read and no default
# for a value it does not state: the whole point of the four values is that a fence which is not
# told exactly where it is aimed does not run, and a recovery is not the moment to relax that.
adopt_identity_from_recovery_record() {
  local host port user database
  DB_FENCE_RECOVERY_REASON=""
  if [[ ! -f "${DB_FENCE_IDENTITY_FILE}" ]]; then
    DB_FENCE_RECOVERY_REASON="there is no record at ${DB_FENCE_IDENTITY_FILE}, so nothing here knows which host, port, role and database that fence was aimed at"
    return 1
  fi
  if ! grep -qE '^fence_identity_complete=1$' "${DB_FENCE_IDENTITY_FILE}" 2>/dev/null; then
    DB_FENCE_RECOVERY_REASON="${DB_FENCE_IDENTITY_FILE} does not end with fence_identity_complete=1, so it was never published in one piece and the four values in it may not belong to the same database"
    return 1
  fi
  host="$(env_file_value db_app_host "${DB_FENCE_IDENTITY_FILE}")"
  port="$(env_file_value db_app_port "${DB_FENCE_IDENTITY_FILE}")"
  user="$(env_file_value db_app_user "${DB_FENCE_IDENTITY_FILE}")"
  database="$(env_file_value db_app_database "${DB_FENCE_IDENTITY_FILE}")"
  if [[ -z "$host" || -z "$user" || -z "$database" ]]; then
    DB_FENCE_RECOVERY_REASON="${DB_FENCE_IDENTITY_FILE} does not state all of db_app_host, db_app_user and db_app_database"
    return 1
  fi
  if ! valid_tcp_port "$port"; then
    DB_FENCE_RECOVERY_REASON="${DB_FENCE_IDENTITY_FILE} states db_app_port='${port}', which is not a port number"
    return 1
  fi
  case "${host}${user}${database}" in
    *[[:space:]]*|*%*)
      DB_FENCE_RECOVERY_REASON="${DB_FENCE_IDENTITY_FILE} states a host, role or database containing whitespace or a percent-escape, and these are handed on to the fence verbatim"
      return 1 ;;
  esac

  DB_IDENTITY_HOST="$host"
  DB_IDENTITY_PORT="$port"
  DB_IDENTITY_USER="$user"
  DB_IDENTITY_DATABASE="$database"
  DB_IDENTITY_REASON=""
  DB_FENCE_IDENTITY_ARGS=(
    "--app-host=${host}"
    "--app-port=${port}"
    "--app-user=${user}"
    "--app-database=${database}"
  )
  # The pin moves with it. env_file_identity_unchanged() compares the pinned values against the
  # file; when the file is gone the checks that use the pin are skipped through
  # DB_FENCE_IDENTITY_FROM_RECORD — but a pin left EMPTY beside a live DB_FENCE_IDENTITY_ARGS is
  # two records of one fact disagreeing, and something downstream would eventually read the wrong
  # one.
  DB_IDENTITY_PINNED_HOST="$host"
  DB_IDENTITY_PINNED_PORT="$port"
  DB_IDENTITY_PINNED_USER="$user"
  DB_IDENTITY_PINNED_DATABASE="$database"
  DB_FENCE_IDENTITY_FROM_RECORD=true
  # THE RECOVERY WRAPPERS CARRY THIS RUN'S IDENTITY, so they are rewritten here. This is the
  # adoption path: the four values just came from the RECORD rather than from ${APP_DIR}/.env,
  # and a wrapper left over from a run that read the file would aim an operator's release at a
  # different database from the one the standing fence guards. A failure is not fatal here —
  # the adoption itself has already succeeded, and resolve_fence_script() has said why on stderr.
  resolve_fence_script >/dev/null || true
  return 0
}

# The one entry point the adoption uses.
#
# THE RECORD DECIDES. ${APP_DIR}/.env is read first only so that it can be COMPARED, and a
# disagreement is a refusal rather than a preference: the record holds the identity the STANDING
# FENCE WAS ACTUALLY AIMED AT — that is why it is written before the revoke — so a file that now
# names a different database is not a newer opinion, it is evidence that the database the fence
# guards is not the database the file names. Re-fencing or releasing on the file's answer would
# revoke or grant CONNECT somewhere the fence never touched and abandon the one it did.
#
#   0  an identity was established (from the record when there is one, else from the file)
#   1  neither could answer; DB_IDENTITY_REASON and DB_FENCE_RECOVERY_REASON say why
#   2  BOTH answered and they disagree; DB_FENCE_IDENTITY_MISMATCH says how. Always fatal.
#
# THE RECORD BEING ABSENT IS NOT A CASE THE APPLICATION ACCOUNT CAN CREATE: ${DB_FENCE_RECOVERY_DIR}
# is root-owned and that account cannot delete out of it. An absent record means a fence raised by
# a checkout that predates this mechanism, and there the file is the only source there has ever
# been — a sole source, not a preferred one. It is announced, and no record is written from it:
# an adoption does not get to mint the authority it is supposed to be checked against.
require_adoption_identity() {
  local env_ok=false env_host="" env_port="" env_user="" env_database="" why
  if require_db_identity; then
    env_ok=true
    env_host="${DB_IDENTITY_HOST}"
    env_port="${DB_IDENTITY_PORT}"
    env_user="${DB_IDENTITY_USER}"
    env_database="${DB_IDENTITY_DATABASE}"
  fi
  # Captured BEFORE the record is read: adopt_identity_from_recovery_record() clears
  # DB_IDENTITY_REASON on success, and the reason worth printing is why the FILE could not answer.
  why="${DB_IDENTITY_REASON:-it could not be read}"

  if adopt_identity_from_recovery_record; then
    if $env_ok; then
      if [[ "${env_host}" != "${DB_IDENTITY_HOST}" || "${env_port}" != "${DB_IDENTITY_PORT}" \
         || "${env_user}" != "${DB_IDENTITY_USER}" || "${env_database}" != "${DB_IDENTITY_DATABASE}" ]]; then
        DB_FENCE_IDENTITY_MISMATCH="${APP_DIR}/.env now names ${env_user}@${env_host}:${env_port}/${env_database}, and ${DB_FENCE_IDENTITY_FILE} — written by the run that RAISED the standing fence, before it revoked anything — names ${DB_IDENTITY_USER}@${DB_IDENTITY_HOST}:${DB_IDENTITY_PORT}/${DB_IDENTITY_DATABASE}"
        return 2
      fi
      # They agree, so nothing about this run changes: the identity is the record's, and because
      # the file is still there and still says the same thing, the two .env questions in
      # fence_db_connections() stay ASKED. DB_FENCE_IDENTITY_FROM_RECORD is what skips them, and
      # it is only for the case where there is no file to ask them about.
      DB_FENCE_IDENTITY_FROM_RECORD=false
      return 0
    fi
    warn "${APP_DIR}/.env did not give this run a connection identity (${why}),"
    warn "so the fence being adopted is identified from the root-owned record this deploy wrote when it"
    warn "raised that fence: ${DB_IDENTITY_USER}@${DB_IDENTITY_HOST}:${DB_IDENTITY_PORT}/${DB_IDENTITY_DATABASE}"
    warn "(${DB_FENCE_IDENTITY_FILE}). That record is what the fence on the database was aimed at."
    return 0
  fi

  $env_ok || return 1
  warn "There is no usable root-owned record of the fence being adopted (${DB_FENCE_RECOVERY_REASON}),"
  warn "so its identity comes from ${APP_DIR}/.env: ${DB_IDENTITY_USER}@${DB_IDENTITY_HOST}:${DB_IDENTITY_PORT}/${DB_IDENTITY_DATABASE}."
  warn "Only root can write ${DB_FENCE_RECOVERY_DIR}, so this is a fence raised by a checkout that predates"
  warn "that record and not something the application account can have arranged. Check that this is the"
  warn "database the interrupted run was migrating before trusting the release."
  return 0
}

# The refusal both adoption call sites share, so there is one wording of it and no way to handle
# the mismatch in one place and not the other.
refuse_adoption_identity_mismatch() {
  [[ "${1}" -eq 2 ]] || return 0
  die "THE STANDING FENCE AND ${APP_DIR}/.env DO NOT NAME THE SAME DATABASE. ${DB_FENCE_IDENTITY_MISMATCH}. The record is written before the revoke, so it is what that fence was aimed at; the file is application-owned and can be replaced. Re-fencing or releasing on the file's answer would revoke or restore CONNECT on a database this fence never touched, and leave the one it did fenced with nothing tracking it. Nothing has been re-fenced, released or migrated by this run: the service is stopped and both fences are standing. Put ${APP_DIR}/.env back to the database named in ${DB_FENCE_IDENTITY_FILE} and re-run, which adopts the same fence again; the grants to restore by hand are recorded in ${DB_FENCE_STATE}."
}

# HOW THIS ENTRYPOINT RUNS THE FENCE HELPER: AS ROOT (owner decision C3, replacing o3d-secops r23).
#
# db_fence_raise() in lib/db-fence-protected.sh owns the ORDER -- plan, authorise and publish as
# root, then execute. The helper itself used to be dropped to ${APP_USER} with the admin credential
# in its environment; it now runs through db_fence_exec_root(), the library's one spelling of
# "root, scrubbed environment, `/` as cwd, nothing secret on any argv".
db_fence_helper() {
  db_fence_exec_root "$@"
}

# THE SAME, WITH THE MIGRATION'S OWN CONNECTION STRING AS THE ONLY CREDENTIAL (o3d-secops r32, Codex
# HIGH 2). `--bind-migration` is the one mode that must open the URL the MIGRATION will use, so it is
# the one mode whose DATABASE_URL matters -- and it is the same string prisma, the drift check,
# pg_dump and the verification hook are handed below, because binding a string the consumers are not
# given would bind nothing. The admin credential is not given to it at all.
db_fence_migration_helper() {
  DB_FENCE_EXEC_DATABASE_URL="${MIGRATION_DATABASE_URL}" db_fence_exec_root_with_database_url "$@"
}

# AN APPLICATION-ACCOUNT STEP THAT NEEDS THE MIGRATION CONNECTION (owner decision C3). The string
# is EXPORTED inside a subshell and inherited through runuser; it is never an `env DATABASE_URL=...`
# argument, because the parent runuser's command line is readable by every local account for the
# life of the step. Outside a window MIGRATION_DATABASE_URL is the application's own DATABASE_URL.
run_as_user_db() {
  ( export DATABASE_URL="${MIGRATION_DATABASE_URL}"; db_run_as_user_inheriting_env "${APP_USER}" "$@" )
}

# THE GATE BEFORE ANY DDL (o3d-secops r32, Codex HIGH 2 / o3d-mzcp). The argument is above
# db_fence_migration_bind() in lib/db-fence-protected.sh; what belongs here is what an operator
# sees for each answer.
bind_migration_to_fenced_server() {
  # THE EXIT TRAP'S RE-FENCE CALLS THIS TOO, AND A TRAP MAY NOT `die` (o3d-secops r32).
  # `${1}` is `advisory` on that path and empty on the cutover's own. The DIFFERENCE IS ONLY WHAT
  # HAPPENS TO THIS RUN, never what happens to the migration: an advisory refusal EMPTIES
  # ${MIGRATION_DATABASE_URL}, which is the same thing the composer's own refusal does, so nothing
  # downstream can migrate on a string this run could not place. A `die` inside the trap would
  # abandon the rest of the unwind -- the crontab, the reboot fence, the marker -- to protect
  # against a redirect, which is a worse trade than the one it is protecting against.
  local mode="${1:-fatal}" bind_rc=0 bind_script
  if ! bind_script="$(resolve_fence_script)"; then
    if [[ "${mode}" == "advisory" ]]; then
      MIGRATION_DATABASE_URL=""
      warn "The re-fence has no fence script it is willing to execute, so nothing can show that a migration"
      warn "connection would reach the server it fenced. The migration URL has been discarded."
      return 0
    fi
    die \
    "The connection fence is up and this run has no fence script it is willing to execute, so it cannot show that the migration connection reaches the server it fenced. Nothing has been migrated; release the fence with: ${DB_FENCE_RELEASE_CMD}"
  fi
  db_fence_migration_bind "${bind_script}" "${MIGRATION_DATABASE_URL}" "${DB_FENCE_IDENTITY_ARGS[@]:-}" || bind_rc=$?
  case "${bind_rc}" in
    0)
      success "The migration connection lands on the fenced server: it carries this run's stamp and can see the connection witness."
      ;;
    3)
      warn "This run holds no connection witness, so NOTHING HERE CAN SHOW that the migration lands on the"
      warn "server that was fenced. The migration proceeds -- refusing every such deploy would be an outage"
      warn "on every host with a pooler -- and the fence record will be KEPT at the end for you to end."
      ;;
    2)
      if [[ "${mode}" == "advisory" ]]; then
        MIGRATION_DATABASE_URL=""
        warn "The re-fence composed a migration URL carrying no binding stamp; it has been discarded."
        return 0
      fi
      die "The connection fence is up and the migration URL carries no binding stamp, so nothing can show which server the migration would reach. Refusing to migrate. Nothing has been migrated; release the fence with: ${DB_FENCE_RELEASE_CMD}"
      ;;
    *)
      if [[ "${mode}" == "advisory" ]]; then
        MIGRATION_DATABASE_URL=""
        warn "The re-fence could not show that a migration connection would reach the server it fenced"
        warn "(the reason is printed above). The migration URL has been discarded, so nothing can migrate"
        warn "on it; the fence itself is up and its record is kept."
        return 0
      fi
      die "THE MIGRATION WOULD NOT HAVE LANDED ON THE SERVER THIS RUN FENCED (the reason is printed above). A connection opened with the exact string prisma is about to be handed either could not see the connection witness or did not carry this run's stamp — so a DNS change, a proxy, a failover or a pooler is putting the migration somewhere the fence never reached. NOTHING HAS BEEN MIGRATED and the schema is untouched. Release the fence with: ${DB_FENCE_RELEASE_CMD}"
      ;;
  esac
}

# THE GATE AFTER THE LAST CONSUMER, and the one that catches a redirect the probe above cannot:
# one that begins after it and reverts before the release. By here the schema MAY HAVE MOVED, so
# this refusal holds the fence, leaves the record standing and does not start the new build.
require_migration_landed_on_fenced_server() {
  # NO FENCE, NO WINDOW TO PLACE (o3d-secops r32). This is not an absence read as an answer: a
  # migration that ran with no connection fence has no fenced instance to be bound TO, and every
  # path that expects one has already died if it could not raise it. The fresh-install path is the
  # real case -- there is no predecessor to fence -- and warning there about a witness nothing
  # asked for would be noise on the one run where it means nothing.
  ${DB_FENCE_UP} || { info "No connection fence was raised for this run, so there is no migration window to place."; return 0; }
  local seen_rc=0 seen_script
  seen_script="$(resolve_fence_script)" || die \
    "The migration has run and this run has no fence script it is willing to execute, so nothing can show which server it ran on. The connection fence is STILL UP and its record is kept. Release it with: ${DB_FENCE_RELEASE_CMD}"
  db_fence_migration_witnessed "${seen_script}" "${MIGRATION_DATABASE_URL}" "${DB_FENCE_IDENTITY_ARGS[@]:-}" || seen_rc=$?
  case "${seen_rc}" in
    0)
      success "The migration window closed on the server this run fenced, and the witness saw the migration's own backends there."
      ;;
    3)
      warn "This run holds no connection witness, so nothing observed which server the migration actually"
      warn "reached. The fence record will be KEPT at the end of this run for you to end."
      ;;
    4)
      # THE MIGRATION'S OWN BACKENDS WERE NEVER SEEN, while the string still reaches the witness and
      # the sampler is demonstrably working. Not a refusal -- a connection somebody else opens and
      # closes cannot be promised to a poller, and refusing here would refuse ordinary cutovers --
      # but it IS the evidence this run was buying, so its absence costs the automatic removal of
      # the record.
      #
      # AND IT COSTS THAT AND NOTHING ELSE (o3d-secops r33, Codex MEDIUM). This arm used to
      # withhold the removal by setting ${DB_FENCE_WITNESS_BOUND} back to 0 -- the flag that means
      # THERE IS NO WITNESS. The release reads it to decide whether it can put a challenge at all,
      # so a purportedly non-refusing sampling miss went on to issue no challenge, could not set
      # `clear_server`, took status 2 out of db_fence_clear_authority() and returned FAILURE into
      # `release_db_connections || die`. The witness is left bound; only the record is kept.
      DB_FENCE_KEEP_RECORD=1
      warn "The migration window closed on the server this run fenced -- a connection opened on the"
      warn "migration's own string could still see the witness -- but the witness never saw a backend"
      warn "carrying this run's stamp while the migration ran. Nothing here is wrong with the schema,"
      warn "and nothing is being undone. What it costs is the AUTOMATIC removal of the fence record:"
      warn "it will be KEPT at the end of this run and ${DB_FENCE_RELEASE_CMD} will ask you to end it."
      ;;
    *)
      die "THE MIGRATION WINDOW DID NOT CLOSE ON THE SERVER THIS RUN FENCED. A connection opened with the migration's own connection string, after the last thing that used it, either could not see the connection witness or could not be seen by it. TWO HISTORIES END HERE AND NOTHING CAN SEPARATE THEM: the migration was routed to another server — in which case THAT server now carries the schema change and this one does not — or the witness was lost mid-window. THE SCHEMA MAY HAVE MOVED. The new version has NOT been started, the connection fence is STILL UP and its record is kept. Find out which server ${DB_FENCE_STATE} names and which one the migration reached before you release anything: ${DB_FENCE_RELEASE_CMD}"
      ;;
  esac
}

# ONE PIN BETWEEN EVERY PAIR OF CONSUMERS (o3d-secops r33, Codex HIGH 2). The argument is in full
# above db_fence_migration_pinned() in lib/db-fence-protected.sh: the sampler's count is an
# AGGREGATE over one shared stamp, so one correctly routed connection certified every other
# consumer of the same string -- on THIS entrypoint that is `pg_dump`, whose output is the restore
# point this run offers, taken from whichever server the string reached at that moment. A
# per-consumer SIGHTING cannot replace it, because polling is measured not to promise the
# observation of a 40ms connection. So each consumer is placed by a connection THIS RUN opens on
# the consumer's own string, immediately after it.
pin_migration_window() {
  local what="$1" pin_rc=0 pin_script
  if $DRY_RUN; then return 0; fi
  ${DB_FENCE_UP} || return 0
  [[ -n "${MIGRATION_DATABASE_URL}" ]] || return 0
  pin_script="$(resolve_fence_script)" || die \
    "${what} has run and this run has no fence script it is willing to execute, so nothing can show which server it reached. The connection fence is STILL UP and its record is kept. Release it with: ${DB_FENCE_RELEASE_CMD}"
  db_fence_migration_pinned "${pin_script}" "${MIGRATION_DATABASE_URL}" "${DB_FENCE_IDENTITY_ARGS[@]:-}" || pin_rc=$?
  case "${pin_rc}" in
    0)
      info "${what}: still on the fenced server."
      ;;
    3)
      # No witness. Already said once, loudly, by the opening bind.
      ;;
    2)
      die "The connection fence is up and the migration URL carries no binding stamp, so nothing can show which server ${what} reached. THE SCHEMA MAY HAVE MOVED. The new version has NOT been started, the connection fence is STILL UP and its record is kept: ${DB_FENCE_RELEASE_CMD}"
      ;;
    *)
      die "${what} DID NOT RUN AGAINST THE SERVER THIS RUN FENCED, or nothing could show that it did. A connection opened with that step's own connection string, immediately after it, either could not see the connection witness or did not carry this run's stamp — so a DNS change, a proxy, a failover or a pooler moved the migration string across that step. WHATEVER ${what} WROTE OR READ MAY BE ON ANOTHER SERVER. The new version has NOT been started, the connection fence is STILL UP and its record is kept. Find out which server ${DB_FENCE_STATE} names and which one that step reached before you release anything: ${DB_FENCE_RELEASE_CMD}"
      ;;
  esac
}

# ---------------------------------------------------------------------------
# The connection fence. See scripts/fence-db-connections.mjs for what it can and
# cannot promise; the important part here is that a failure to RELEASE it is an
# application that cannot reach its database at all, so every path releases it and
# every path that cannot says exactly what to run by hand.
# ---------------------------------------------------------------------------
fence_db_connections() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would run: node ${DB_FENCE_SCRIPT_COPY} --fence"
    return 0
  fi
  local fence_script rc=0

  # THE FENCE IS TOLD WHICH CONNECTION IT IS ABOUT, OR IT DOES NOT RUN (o3d-2sm1.5 r19).
  require_db_identity || die \
    "The application's connection identity could not be read from DATABASE_URL in ${APP_DIR}/.env: ${DB_IDENTITY_REASON}. The connection fence is TOLD which host, port, role and database it is closing — it no longer works that out from the environment, because seven rounds of doing so each uncovered another layer of systemd, Next and libpq composition. Write DATABASE_URL as a URL that states all four (postgresql://ROLE:PASSWORD@HOST:PORT/DATABASE, with no host/port/user/dbname query parameter) and re-run. Nothing has been stopped and nothing has been migrated."
  # AND THE FILE IT WAS READ FROM MUST BE THE ONLY THING THAT CAN DEFINE IT (o3d-2sm1.5 r20,
  # Codex CRITICAL). Four values read out of a file the service may not use are four values about
  # the wrong database.
  # BOTH OF THE TWO QUESTIONS BELOW ARE ABOUT ${APP_DIR}/.env, AND ON THE RECOVERY PATH THAT FILE
  # IS GONE (o3d-2sm1.5 r29, Codex HIGH). They exist to stop this run fencing one database while
  # the service is about to start on another — a comparison between the identity in hand and what
  # the file will give systemd at exec. When the identity came from the ROOT-OWNED RECORD instead,
  # there is no file to compare against and no better answer to compare with: the record IS what
  # the standing fence was aimed at, and this call is re-applying that same fence rather than
  # aiming a new one. Nothing is being started here either — the run refuses at the layout gate a
  # few lines later — so the property the two guards protect is not in play.
  #
  # WHEN THE FILE DID ANSWER, NOTHING CHANGES: both still run, unaltered, on every ordinary run
  # and on every recovery where ${APP_DIR}/.env is still there.
  if ! $DB_FENCE_IDENTITY_FROM_RECORD; then
    require_env_file_is_sole_definition || die \
      "${DB_IDENTITY_SOURCE_REASON}. The fence, the migration and the release would all agree with each other about the database ${APP_DIR}/.env names, while the application that restarts afterwards connects somewhere else — a migration on a database nothing fenced, and a new build on a database nothing migrated. Nothing has been stopped and nothing has been migrated."

    # AND THE FILE MUST STILL SAY WHAT IT SAID WHEN THIS RUN READ IT (o3d-2sm1.5 r22, Codex HIGH).
    # The identity above was read once, in the preflight, before the build and before the stop;
    # this is the last moment before the fence is aimed. Nothing has been fenced yet, so a
    # disagreement here is the cheap one — it costs a restart of the old version and no schema.
    require_start_identity_unchanged || die \
      "The connection identity this run pinned is no longer the one ${APP_DIR}/.env gives the service: ${DB_IDENTITY_DRIFT_REASON}. DATABASE_URL was read once, in the preflight, and systemd does not read the environment file until it execs the service — so fencing on the pinned identity now would fence and migrate one database while the application starts on another. NO FENCE HAS BEEN RAISED and nothing has been migrated. Put the file back the way this run found it, or re-run so the identity is pinned from what the file says now."
  fi

  # THE SAME NAMESPACE, THROUGH THE SAME WALK (o3d-secops r22, Codex CRITICAL). This used to be a
  # second, unguarded copy of the trio ensure_cutover_state_dirs() carried — `mkdir -p`, which
  # ACCEPTS a symlink-to-directory at the final component, and then a `chown` and a `chmod` that both
  # dereference. Fixing one of the two copies and leaving the other is how this class survives a
  # round, so there is one caller and no second spelling.
  ensure_cutover_state_dirs || die \
    "The connection-fence directory ${DB_FENCE_DIR} could not be created beneath ${CUTOVER_ROOT_DIR} owned by this run and writable by nobody else, so the fence about to be raised would have nowhere it could record what it revoked — and nowhere a record could be published that the application account cannot replace. NO FENCE HAS BEEN RAISED and nothing has been migrated."

  # THE RECORD IS WRITTEN BEFORE THE REVOKE. A fence raised with no record of what it was aimed
  # at is the state that made r28's recovery impossible, and a record published afterwards is
  # absent on the one run that matters — the one that is killed in between.
  publish_fence_recovery_record || die \
    "The identity of the fence about to be raised could not be recorded at ${DB_FENCE_IDENTITY_FILE}, so a run that had to adopt this fence would have nothing to identify it by once ${APP_DIR}/.env is gone. NO FENCE HAS BEEN RAISED and nothing has been migrated."

  # AND THE SCRIPT IS RESOLVED AFTER THE RECORD, NOT BEFORE IT (o3d-2sm1.5 r30, Codex HIGH).
  # The order is the finding: r29 chose the checkout's script, published a copy of it, and then
  # executed the ORIGINAL — so the protected copy was not guaranteed to be the code that wrote
  # ${DB_FENCE_STATE}, and on the adoption path the checkout's file could have been REPLACED
  # since. publish_fence_recovery_record() has just published the copy and bound its digest to
  # the record; db_fence_script_in_use() hands back that copy, digest checked, and that is the
  # only thing this function runs.
  fence_script="$(resolve_fence_script)" || die \
    "This run has no fence script it is willing to execute (the reason is printed above), so it cannot hold the database closed for the migration window. A snapshot probe is not a fence. Restore ${DB_FENCE_SCRIPT} (it ships with the app) and re-run; nothing has been migrated."

  # PLAN, AUTHORISE, THEN EXECUTE (o3d-secops r23, Codex CRITICAL). This used to be one
  # invocation, which computed the grantee list and PUBLISHED it into a directory owned by
  # ${APP_USER} -- so the account being defended against chose what a later release would
  # GRANT CONNECT to. db_fence_raise() runs the helper twice with a privileged validation and a
  # durable publication in between; see lib/db-fence-protected.sh.
  # An attempt to raise a fence invalidates any earlier verified release: if this one fails part-way, the database
  # is in a state nothing here has seen, and the marker must not go on saying `released`.
  DB_FENCE_RELEASE_VERIFIED=false
  db_fence_raise "${fence_script}" "${DB_FENCE_STATE}" "${DB_FENCE_IDENTITY_ARGS[@]:-}" || rc=$?

  case "${rc}" in
    0)
      # A FENCE THAT WENT UP IS RECORDED AS UP BEFORE ANYTHING ELSE CAN FAIL (o3d-secops r31,
      # Codex HIGH 2). These two lines used to sit AFTER `--print-migration-url` had been run and
      # its output validated, so a fence that was genuinely standing could lose its own record of
      # standing to a failure that had nothing to do with it: an OOM kill of `node`, a signal, a
      # URL this run could not compose. The exit trap then ran with the REVOKEs COMMITTED and a
      # stamped authority on disk and BOTH FLAGS FALSE -- so cleanup restored the grants and the
      # attested-removal gate refused to remove the record of a fence this run had in fact raised,
      # leaving the next unattended run to read a stamped, already-released authority, take the
      # refusal, and stop for a terminal confirmation nobody is there to give.
      #
      # EXIT 0 IS THE FACT THESE FLAGS STATE, and it is already known at this line. Nothing between
      # db_fence_raise() returning and here can make it less true, so nothing is allowed to sit in
      # front of it. The re-fence path has had this order since r13 (see refence_db_connections);
      # this is that order on the path the ordinary cutover takes.
      DB_FENCE_UP=true
      DB_FENCE_RELEASE_VERIFIED=false
      DB_FENCE_RAISED=true
      # THE MIGRATION CONNECTS AS THE MIGRATION ROLE (it was the admin until owner decision C3) AND RUNS AS THE APPLICATION ROLE (o3d-2sm1.5).
      # The bare admin URL is what made every object a migration created owned by the deploy
      # superuser with no grant to the application: the drift check, the verification hook and
      # pg_dump all share this same admin connection and read it perfectly, so the deploy
      # passed and every request touching the new table failed with "permission denied".
      #
      # AND IT CARRIES A STAMP EVERY CONSUMER OF THIS STRING WILL WEAR (o3d-secops r32, Codex
      # HIGH 2 / o3d-mzcp): `application_name=ims-migration-<nonce>`. The nonce is minted here,
      # goes into the URL, and is read back OUT of the URL by the two gates below -- so what they
      # ask the witness about is by construction what prisma, the drift check, pg_dump, the
      # object-access check and the verification hook were handed.
      local migration_nonce=""
      migration_nonce="$(db_fence_witness_nonce)" || die \
        "The connection fence is up and this run could not mint the nonce that binds the migration to the server it fenced (no readable randomness). Refusing to migrate on a connection nothing can place. Nothing has been migrated; release the fence with: ${DB_FENCE_RELEASE_CMD}"
      MIGRATION_DATABASE_URL="$(db_fence_exec_root "${fence_script}" --print-migration-url --migration-nonce="${migration_nonce}" "${DB_FENCE_IDENTITY_ARGS[@]:-}")" || die \
        "The connection fence is up but the migration URL could not be composed, so there is no migration login to run the migration as (the deploy admin is never used for it). Nothing has been migrated; release the fence with: ${DB_FENCE_RELEASE_CMD}"
      [[ -n "${MIGRATION_DATABASE_URL}" ]] || die \
        "The connection fence is up but --print-migration-url produced nothing. Nothing has been migrated; release the fence with: ${DB_FENCE_RELEASE_CMD}"
      bind_migration_to_fenced_server
      success "Connection fence up: new application connections are refused for the window."
      success "The migration will connect as the migration role (no privilege of its own; the deploy admin stays with root) and RUN AS the application role, so what it creates is owned by the application."
      ;;
    3)
      # EXIT 3 IS "CONNECT WAS NOT REVOKED", AND IT ABORTS (o3d-2sm1.4, Codex r3 HIGH).
      # A warning plus the point-in-time probe repeats the mistake the probe itself was:
      # anything may attach after the snapshot and write across the migration. A fence we
      # know is absent is not a degraded fence, it is no fence.
      die "THE DATABASE COULD NOT BE FENCED (exit 3): CONNECT was NOT revoked, so nothing stops a client attaching between now and the end of the migration. Refusing to migrate — the reason is printed above. Fix it (usually: the deploy admin credential must be a superuser or database-owner connection as a DIFFERENT role from DATABASE_URL, and the migration role must exist and hold nothing of its own; see docs/installation.md) and re-run. $(db_admin_credential_instruction where) Nothing has been migrated."
      ;;
    5)
      # EXIT 5 IS A FENCE THAT IS STANDING RIGHT NOW (o3d-2sm1.5, Codex r13 HIGH).
      #
      # It is raised for an INDETERMINATE commit too (o3d-2sm1.5, Codex r14 HIGH): if the
      # acknowledgement of COMMIT is lost, the transaction's fate is unknown, and unknown is not
      # the not-committed case. The script reports exit 5 there as well, so this arm covers it.
      #
      # THE STICKY FLAG USED TO BE RAISED ONLY ON EXIT 0, so "the fence did not succeed" was
      # read as "no fence was raised" — and an exit code is not evidence about what was
      # committed. fence-db-connections.mjs COMMITS its REVOKEs and then asks whether the door
      # is actually shut; when the application keeps CONNECT through role membership, or the
      # room will not go quiet, it DELIBERATELY LEAVES THEM STANDING so nothing is half-applied.
      # PUBLIC, monitoring, backup, BI and any second application are locked out at that
      # moment. With the flag left false, an exit-4 release during cleanup — no record, and only
      # the application role's own CONNECT provable — took the warning-success branch, lowered
      # DB_FENCE_UP and let this run record a release nobody performed, over grantees still
      # revoked and now unrecorded.
      #
      # So the flag is raised for EVERY post-commit result, and the unproven release verdict is
      # fatal after one. This arm aborts like exit 3 does, but it says the opposite thing about
      # the database: exit 3 revoked nothing, this revoked and is holding.
      DB_FENCE_UP=true
      DB_FENCE_RELEASE_VERIFIED=false
      DB_FENCE_RAISED=true
      die "THE FENCE MAY BE STANDING AND CANNOT BE CALLED GOOD (exit 5): the REVOKEs were COMMITTED, or were issued to a COMMIT whose acknowledgement was lost — the reason this run will not call the database fenced is printed above. CONNECT may currently be denied to every grantee it took it from, which may include PUBLIC, monitoring, backup, BI and a second application, so this is NOT a run that changed nothing. Nothing has been migrated. Release it before starting anything: ${DB_FENCE_RELEASE_CMD}"
      ;;
    *)
      die "The connection fence failed (exit ${rc}). Nothing has been migrated."
      ;;
  esac
}

# Asked in the VALIDATE phase, while the old version is still up and a refusal costs
# nothing. The database can only answer some of the reasons a fence is impossible (a
# superuser application role, a CONNECT arriving through role membership) and drain-verify
# asks it those; but the commonest reason of all — no privileged connection at all — is
# knowable from here, and paying an outage to discover an unset variable is not a trade.
require_fenceable_database() {
  # A dry run stops nothing and migrates nothing, so it REPORTS the refusal instead of being
  # it: the point of --dry-run is to find out what a real run would do.
  if $DRY_RUN; then
    # THE CANDIDATE DIGEST FIRST, BEFORE ANY REFUSAL BELOW CAN RETURN (o3d-2sm1.5 r34, Codex
    # CRITICAL). IMS_FENCE_ARTEFACT_SHA256 is a REQUIRED input now, not a hardening, and the host
    # that has to produce it is the release build host — which has no DEPLOY_ADMIN_DATABASE_URL,
    # no database and no fence to raise. If the value only appeared after those checks passed,
    # the one machine that is supposed to publish it could never print it.
    #
    # AND IT IS COMPUTED BY READING, NOT BY RUNNING (the same finding). db_fence_probe_digests()
    # assembles the checkout's helper and its closure into a root-owned throwaway, hashes it and
    # DESTROYS it. It hands back two digests and no path: what may be EXECUTED is decided inside
    # db_fence_preflight() below, which resolves and runs in one call and keeps the answer in its
    # own frame (o3d-secops r3, Codex HIGH — this script used to hold that path in a mutable
    # variable across the two .env-parsing gates between here and the exec).
    # THE REPORT IS CAPTURED, NOT PROCESS-SUBSTITUTED (o3d-p9dq, Codex r33). db_fence_probe_report
    # only ever prints, but a producer nobody can take a status from is a shape this subsystem no
    # longer carries anywhere: `$( … )` gives this shell the status, and the `warn` loop then reads
    # from text it already holds rather than from a writer that could stop mid-report.
    local probe_line probe_report=""
    db_fence_probe_digests || true
    probe_report="$(db_fence_probe_report)" || probe_report=""
    while IFS= read -r probe_line; do
      [[ -n "${probe_line}" ]] || continue
      warn "${probe_line}"
    done <<<"${probe_report}"

    if [[ -z "${DEPLOY_ADMIN_DATABASE_URL}" ]]; then
      # CONDITIONAL ON WHO IS ASKING (owner decision C3): the credential is root's, so a dry run as
      # any other account cannot see it and "not set" would be a claim about a file it never read.
      if [[ "$(id -u)" -ne 0 ]]; then
        warn "THE FENCE PREFLIGHT WAS NOT RUN: $(db_admin_credential_instruction nonroot)"
        warn "Nothing has been changed by this dry run."
      else
        warn "A REAL RUN WOULD BE REFUSED HERE: the migration window cannot be fenced."
        warn "$(db_admin_credential_instruction absent)"
        warn "Nothing has been changed by this dry run."
      fi
      return 0
    fi
    if { [[ ! -f "${DB_FENCE_SCRIPT}" ]] && [[ ! -f "${DB_FENCE_SCRIPT_COPY}" ]]; } || [[ ! -f "${DB_OBJECT_ACCESS_SCRIPT}" ]]; then
      warn "A REAL RUN WOULD BE REFUSED HERE: the migration window cannot be fenced."
      warn "fence-db-connections.mjs or check-app-db-object-access.mjs is missing, so CONNECT could not"
      warn "be revoked for the window or the result could not be checked. See docs/installation.md."
      warn "Nothing has been changed by this dry run."
      return 0
    fi
    if ! require_db_identity; then
      warn "A REAL RUN WOULD BE REFUSED HERE: the application's connection identity could not be"
      warn "read from DATABASE_URL in ${APP_DIR}/.env — ${DB_IDENTITY_REASON}."
      warn "The fence is TOLD which host, port, role and database it closes; it does not work that"
      warn "out. Write DATABASE_URL as postgresql://ROLE:PASSWORD@HOST:PORT/DATABASE with no"
      warn "host/port/user/dbname query parameter. Nothing has been changed by this dry run."
      return 0
    fi
    if ! require_env_file_is_sole_definition; then
      warn "A REAL RUN WOULD BE REFUSED HERE: ${DB_IDENTITY_SOURCE_REASON}."
      warn "The identity the fence is given is read from ${APP_DIR}/.env, so anything else that can"
      warn "define DATABASE_URL for the service means the fence and the application could be talking"
      warn "about different databases. Nothing has been changed by this dry run."
      return 0
    fi
    # The preflight changes nothing, so a dry run may run it for real — and saying what it
    # actually answered is the whole point of --dry-run. Not fatal here: a dry run that cannot
    # reach the database still exits 0, having said so.
    #
    # WHAT IT MAY RUN IT WITH IS NOT THIS SCRIPT'S CHOICE, AND IT IS NOT THIS SCRIPT'S VARIABLE
    # EITHER. db_fence_preflight() resolves the source, announces it through the warn() handed to
    # it, runs it, and destroys anything it assembled — all in one frame, so the path root executes
    # never exists in a slot this script or anything it called could write (o3d-secops r3, Codex
    # HIGH). r33 answered the unauthenticated case by snapshotting the checkout into a root-owned
    # throwaway and running it, which froze the bytes without authenticating them: a substituted
    # `pg` in the checkout stole the credential from an operator following the printed
    # digest-discovery instructions. So the dry run reports the refusal instead of being the
    # vulnerability (o3d-2sm1.5 r34, Codex CRITICAL), and a non-empty ${DB_FENCE_PROBE_REASON}
    # after the call means exactly "nothing was executed".
    local dry_rc=0
    db_fence_preflight warn || dry_rc=$?
    if [[ -n "${DB_FENCE_PROBE_REASON}" ]]; then
      warn "A REAL RUN WOULD NOT PREFLIGHT THE DATABASE FROM HERE, AND NEITHER DID THIS ONE:"
      warn "${DB_FENCE_PROBE_REASON}"
      warn "The preflight is the only part of a dry run that opens the admin connection, so nothing"
      warn "was executed with the admin credential. Nothing has been changed by this dry run."
      return 0
    fi
    if [[ "${dry_rc}" -eq 0 ]]; then
      success "A REAL RUN WOULD BE FENCEABLE: the preflight above asked the database and it answered yes."
    else
      warn "A REAL RUN WOULD BE REFUSED HERE (fence preflight exit ${dry_rc}); the reason is above."
      warn "Nothing has been changed by this dry run."
    fi
    return 0
  fi
  [[ -n "${DEPLOY_ADMIN_DATABASE_URL}" ]] || die \
    "This update has no privileged connection that would survive revoking CONNECT from the application role, so the database cannot be held closed for the migration window. $(db_admin_credential_instruction absent) Nothing has been stopped and nothing has been migrated."
  # A RECOVERY PATH MAY NOT DEPEND ON THE THING WHOSE LOSS IT RECOVERS FROM (o3d-2sm1.5 r31).
  # A box that already has a protected copy needs nothing from the checkout to fence with, and
  # refusing there would make a deleted ${DB_FENCE_SCRIPT} enough to strand a standing fence —
  # which is the deletion attack r29 closed, reopened one layer up as a refusal.
  [[ -f "${DB_FENCE_SCRIPT}" || -f "${DB_FENCE_SCRIPT_COPY}" ]] || die \
    "Neither ${DB_FENCE_SCRIPT} nor the root-owned copy at ${DB_FENCE_SCRIPT_COPY} exists, so the migration window cannot be fenced. Nothing has been stopped and nothing has been migrated."
  [[ -f "${DB_OBJECT_ACCESS_SCRIPT}" ]] || die \
    "${DB_OBJECT_ACCESS_SCRIPT} is missing from this checkout, so nothing would check that the application role can use what the migration creates. Nothing has been stopped and nothing has been migrated."
  require_db_identity || die \
    "The application's connection identity could not be read from DATABASE_URL in ${APP_DIR}/.env: ${DB_IDENTITY_REASON}. The connection fence is TOLD which host, port, role and database it is closing — it no longer works that out from the environment. Write DATABASE_URL as a URL that states all four (postgresql://ROLE:PASSWORD@HOST:PORT/DATABASE, with no host/port/user/dbname query parameter) and re-run. Nothing has been stopped and nothing has been migrated."
  require_env_file_is_sole_definition || die \
    "${DB_IDENTITY_SOURCE_REASON}. The connection identity handed to the fence is read from ${APP_DIR}/.env, and a service whose DATABASE_URL something else can define is a service the fence may be aimed away from. Nothing has been stopped and nothing has been migrated."

  # AND IT IS RUN, NOT LOOKED AT (o3d-2sm1.5, Codex r4 HIGH). This used to be `[[ -f ... ]]`,
  # which proves a file exists and nothing about whether it works — and its own dependency was
  # a devDependency while the documented manual upgrade runs `npm ci --omit=dev`, so the fence
  # died with a missing module at drain-verify, AFTER the stop. --preflight runs the same
  # imports, opens the same admin connection and asks the same questions as --fence, and
  # revokes, terminates and writes nothing.
  #
  # AND IT IS RUN FROM THE PROTECTED COPY, LIKE EVERY OTHER MODE (o3d-2sm1.5 r30, Codex HIGH).
  # This probe opens the admin connection with DEPLOY_ADMIN_DATABASE_URL as the application user,
  # so "it only reads" is a property of the shipped script and not of whatever file is at that
  # path. On a RECOVERY run a protected copy already exists and would have been ignored here; on
  # an ordinary run this publishes the checkout's script and preflights THAT, which is then the
  # same bytes the fence is raised with a few phases later.
  local rc=0 preflight_script
  preflight_script="$(resolve_fence_script)" || die \
    "This run has no fence script it is willing to execute (the reason is printed above), so the migration window cannot be fenced. Nothing has been stopped and nothing has been migrated."
  db_fence_exec_root "${preflight_script}" --preflight "${DB_FENCE_IDENTITY_ARGS[@]:-}" || rc=$?
  [[ "${rc}" -eq 0 ]] || die \
    "The migration window could NOT be fenced (fence preflight exit ${rc}); the reason is printed above. Refusing to migrate. Nothing has been stopped and nothing has been migrated."

  success "A connection fence is possible, and fence-db-connections.mjs proved it by asking the database."
}

release_db_connections() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would run: ${DB_FENCE_RELEASE_CMD}"
    return 0
  fi
  # THE STATE FILE IS NOT ASKED WHETHER A FENCE STANDS (o3d-2sm1.5, Codex r12 HIGH).
  # This used to begin `[[ -f "${DB_FENCE_STATE}" ]] || return 0`, which is the same defect the
  # database-backed release was added to fix, one layer up: an ABSENCE treated as an ANSWER. A
  # durable revoke outlives a lost record, so on the exact failure the record-loss work exists
  # for, this reported success without asking anything, and the start path took that for a
  # released fence, removed the reboot fence and started an application with no CONNECT on its
  # own database. So the script is ALWAYS run, and the DATABASE says what is standing. Its exit
  # codes: 0 released from a record and verified; 4 no record, and the application role's own
  # CONNECT is all that could be proven; anything else, a refusal.
  # AND THE SCRIPT IT ASKS WITH IS THE PROTECTED ONE (o3d-2sm1.5 r30, Codex HIGH). A release
  # GRANTS CONNECT back from a record of what was revoked, as the application user and with
  # DEPLOY_ADMIN_DATABASE_URL in its environment; running the checkout's own file for that let the
  # account being released rewrite what "released" means, and report success without doing it.
  # db_fence_script_in_use() returns the root-owned copy bound to the recovery record — the
  # version that WROTE ${DB_FENCE_STATE} — or nothing.
  local fence_script rc=0
  fence_script="$(resolve_fence_script)" || {
    error "Cannot release the connection fence: this run has no fence script it is willing to execute (the reason is printed above), so nothing here can ask the database whether one is standing."
    return 1
  }

  # THE CHALLENGE, ISSUED BEFORE THE RELEASE RUNS (o3d-secops r31, Codex HIGH 1).
  #
  # The witness is asked to take a lock on a nonce generated a moment ago; `--release` then looks
  # for that lock ON ITS OWN CONNECTION, after it has granted. An affirmative answer is the one
  # thing that can show that the server just released is the server that was fenced -- a lock on a
  # number that did not exist when a copy of a cluster was taken cannot be in that copy.
  #
  # A FAILURE HERE IS NOT A FAILURE. No witness, a dropped session, a pooler that hands out no
  # stable backend: the challenge is simply absent, `--release` is invoked exactly as it was before
  # this round, the fence is released exactly as before, and the ONE thing that changes is that the
  # record is kept for a person to end rather than removed automatically.
  # THE NONCE IS MINTED HERE AND LIVES IN THIS FRAME (o3d-secops r31). It is handed to the witness
  # as an argument and to `--release` as an argument, and there is no script-scope name for it: a
  # value that decides what a privileged run accepts as proof is not one a later path may write.
  local witness_argv=() witness_nonce=""
  witness_nonce="$(db_fence_witness_nonce)" || witness_nonce=""
  if [[ -n "${witness_nonce}" ]] && db_fence_witness_challenge "${witness_nonce}"; then
    witness_argv=(--witness-challenge="${witness_nonce}")
  fi
  # Captured and printed back, like release_the_fence() in the library: the verdict is a machine
  # line on stdout, and every word an operator reads is on stderr and still streams live.
  local released=""
  released="$(db_fence_helper "${fence_script}" --release --state-file="${DB_FENCE_STATE}" --state-owner="$(id -u)" "${witness_argv[@]}" "${DB_FENCE_IDENTITY_ARGS[@]:-}")" || rc=$?
  [[ -z "${released}" ]] || printf '%s\n' "${released}"

  if [[ "${rc}" -eq 0 ]]; then
    MIGRATION_DATABASE_URL="${DATABASE_URL}"
    DB_FENCE_UP=false
    DB_FENCE_RELEASE_VERIFIED=true
    # AND ROOT CLEARS THE RECORD, BECAUSE THE HELPER CANNOT (o3d-secops r23). The authority lives
    # in a directory only this account may write, so the unlink is this account own. It happens
    # AFTER the release has been verified: until then the record is the only account of what was
    # revoked, and a record describing a released fence is the safe way round -- a re-fence
    # re-applies the same list, a second release re-grants what is already granted. A failure to
    # remove it would make the NEXT run believe a fence is standing, so it is a failure here.
    # AND THE REMOVAL IS ATTESTED, OR IT DOES NOT HAPPEN (o3d-secops r30 + r31, Codex HIGH 1).
    # It takes TWO answers, because r30's one answer was half of the question. WHO: this run's own
    # memory of having raised the fence it just released, which no copy of any cluster can produce
    # because it is not in any cluster. WHERE: that the server just released is the server that was
    # fenced -- r30 said "over this same connection string", and a connection string is exactly what
    # a proxy, a DNS change or a failover re-points between two processes, so it is now MEASURED
    # rather than assumed, by a witness session both connections had to be able to see. Either
    # answer missing and the record is left alone: the grants above are done and are safe to repeat,
    # and a person ends the record. See db_fence_clear_authority() in lib/db-fence-protected.sh.
    local clear_attestation="" clear_server="" clear_rc=0
    if ${DB_FENCE_RAISED:-false}; then clear_attestation="raised-by-this-run"; fi
    # AND WHICH SERVER IT IS SPEAKING ABOUT (o3d-secops r31, Codex HIGH 1). Read out of THIS
    # release's own output, which reports what its own database connection could see; it is not
    # read from a flag this shell set, because a flag is the process-shaped memory whose reach
    # across two connections is the finding. No line, no removal.
    # AND IT IS A WHOLE LINE NAMING THIS RUN'S OWN CHALLENGE, READ ONLY IF ONE WAS ISSUED
    # (o3d-secops r32, Codex HIGH 1). r31 read `witness_colocated=yes` as a SUBSTRING of a stream
    # that also carried `Connection fence released: CONNECT restored to <roles> on <database>.`, so
    # a database or a role whose NAME contained that token set this variable. Two guards now, and
    # the first is the one that is easy to miss: `${#witness_argv[@]}` proves a challenge was
    # actually put to the witness, so a stream answering a question nobody asked cannot license a
    # deletion. The second holds the answer to the exact nonce, as a whole line, and refuses a
    # stream that answers twice.
    if [[ "${#witness_argv[@]}" -gt 0 ]] \
      && db_fence_machine_verdict "${released}" "RELEASE_WITNESS" "${witness_nonce}" "colocated"; then
      clear_server="same-server-as-the-fence"
    fi
    # AND AN ISSUED CHALLENGE IS ANSWERED BEFORE ANY FAST PATH READS A FLAG (o3d-secops r34,
    # Codex HIGH 1). r33 put the keep-record fast path BELOW the assignment above and ABOVE the
    # reading that acted on it, so the one case the witness exists to catch was RETURNED PAST. The
    # closing gate sets ${DB_FENCE_KEEP_RECORD} on a sampling miss -- and a sampling miss is
    # precisely the run on which routing may have moved between the gate and this release. A
    # challenge went out, `--release` answered `RELEASE_WITNESS <nonce> absent`, and this function
    # returned 0: the application then started against a copy while the fenced server stayed shut.
    #
    # THE READING IS STILL EXACTLY r31'S AND NOTHING WIDER: a challenge WAS put to a live witness
    # AND the answer was not "same-server-as-the-fence". db_fence_machine_verdict() is false for
    # all three ways that can happen -- no line carrying this nonce, a line for this nonce saying
    # something other than `colocated`, and a stream answering the same nonce twice -- so missing,
    # conflicting and non-colocated are ONE refusal here. A run that could put no challenge at all
    # never reaches it, which is the degraded mode r33 was fixing and which still completes.
    #
    # IT IS EVALUATED ONCE, HERE, AND THE clear_rc==2 ARM BELOW NO LONGER REPEATS IT: past this
    # line a run that issued a challenge HAS a colocated verdict, so a second copy of the test
    # would be a guard that can never fire -- and this branch has spent two rounds on exactly that
    # shape of thing.
    if [[ "${#witness_argv[@]}" -gt 0 && -z "${clear_server}" ]]; then
      error "The connection fence WAS released -- CONNECT is restored -- and its record at ${DB_FENCE_STATE} was deliberately NOT removed. A challenge WAS put to this run's witness and the release's own connection could not see it, so nothing here can show that the server just released is the server that was fenced. The next run reads that file as a STANDING FENCE. End it with ${DB_FENCE_RELEASE_CMD}, which asks you to confirm at your terminal."
      return 1
    fi
    # AND A RUN THAT ALREADY KNOWS THE RECORD IS BEING KEPT DOES NOT ASK (o3d-secops r33, Codex
    # MEDIUM). ${DB_FENCE_KEEP_RECORD} is set by the closing gate when the sampler never saw the
    # migration's own backends; the removal is withheld HERE rather than by taking the witness away
    # upstream and letting the missing attestation surface as a failure two steps later.
    if [[ "${DB_FENCE_KEEP_RECORD:-0}" == "1" ]]; then
      warn "The connection fence WAS released -- CONNECT is restored -- and its record at ${DB_FENCE_STATE} is being KEPT deliberately: the witness never saw a backend carrying this run's stamp while the migration ran. The next run reads that file as a STANDING FENCE and adopts it. End it with ${DB_FENCE_RELEASE_CMD}, which asks you to confirm at your terminal."
      db_fence_witness_stop
      success "Connection fence released; its record is kept for you to end."
      return 0
    fi
    db_fence_clear_authority "${DB_FENCE_STATE}" "${clear_attestation}" "${clear_server}" || clear_rc=$?
    if [[ "${clear_rc}" -eq 2 ]]; then
      # A KEPT RECORD IS NOT A FAILED RELEASE (o3d-secops r33, Codex MEDIUM). CONNECT is restored;
      # what could not be established is the right to DELETE the record, and this branch used to
      # return failure for that -- so every host that can hold no witness at all, which is the
      # degraded mode this whole subsystem promises not to refuse, died at
      # `release_db_connections || die` with the schema migrated and nothing started.
      #
      # AND THE READING THAT IS FATAL IS NO LONGER TESTED HERE (o3d-secops r34, Codex HIGH 1).
      # r33 asked, under this arm, whether a challenge had been issued and left unanswered -- but
      # the keep-record fast path above returned before the arm could be reached at all. The test
      # has moved to the one place every path through this function passes, above that fast path,
      # so by here a run that issued a challenge already has its colocated verdict. What is left
      # under status 2 is the pair that was never fatal: no challenge could be put at all, or the
      # record describes a fence this run did not RAISE. The grants are back either way, and
      # nothing about either says the release landed somewhere else.
      warn "The connection fence WAS released -- CONNECT is restored -- and its record at ${DB_FENCE_STATE} is being KEPT (the reason is printed above). Either no challenge could be put to a witness on this run, or the record describes a fence this run did not raise; either way the removal has nothing to rest on, and the release itself is unaffected. The next run reads that file as a STANDING FENCE and adopts it. End it with ${DB_FENCE_RELEASE_CMD}, which asks you to confirm at your terminal."
      db_fence_witness_stop
      success "Connection fence released; its record is kept for you to end."
      return 0
    fi
    if [[ "${clear_rc}" -ne 0 ]]; then
      error "The connection fence was released and its record at ${DB_FENCE_STATE} could not be removed. The next run reads that file as a STANDING FENCE and will refuse to start the application. Remove it by hand once you have confirmed CONNECT is back."
      return 1
    fi
    # THE WITNESS HAS NOTHING LEFT TO ATTEST (o3d-secops r31). The fence is down and its record is
    # gone, so the session closes here rather than at the end of the script; a re-fence later in
    # this same run opens a new one, bound to the fence it actually raises.
    db_fence_witness_stop
    success "Connection fence released."
    return 0
  fi

  if [[ "${rc}" -eq 4 ]]; then
    # EXIT 4: there is no record, and the database says the application role holds CONNECT.
    # That is the ONE thing it proves. The same fence revokes CONNECT from PUBLIC, monitoring,
    # backup, BI and any second application, and the application can be back inside through
    # PUBLIC or role membership while all of those are still shut out — the shape --fence
    # itself leaves standing when it rejects an ineffective fence. So it is never "released".
    DB_FENCE_UP=false
    if ${DB_FENCE_RAISED:-false}; then
      error "A CONNECTION FENCE WAS RAISED BY THIS RUN AND ITS RECORD IS GONE (exit 4)."
      error "${DB_FENCE_STATE} no longer holds a usable record, so nothing can restore the grants"
      error "this run revoked. The application role can connect; PUBLIC and every other grantee"
      error "the fence took CONNECT from may still be locked out, with no record of who they were."
      error "Audit the ACL by hand before this database is treated as open:"
      error "  SELECT datacl FROM pg_database WHERE datname = current_database();"
      return 1
    fi
    MIGRATION_DATABASE_URL="${DATABASE_URL}"
    warn "NO CONNECTION-FENCE RECORD, AND NO PROOF THAT NO FENCE IS STANDING (exit 4)."
    warn "The database says the application role can connect, and that is all it says. A fence"
    warn "revokes CONNECT from every grantee that held it — PUBLIC, monitoring, backup, BI — and"
    warn "the application can hold CONNECT through PUBLIC or role membership while those stay"
    warn "revoked. This run raised no fence of its own, so it continues; if this box has ever had"
    warn "a deploy interrupted, audit the ACL before trusting it:"
    warn "  SELECT datacl FROM pg_database WHERE datname = current_database();"
    return 0
  fi

  # The database's answer, not the exit status (Codex round 3, HIGH): see the same lines in deploy.sh.
  local fence_state=""
  fence_state="$(db_fence_state_after_release "${released}")"
  if [[ "${fence_state}" != "held" ]]; then
    DB_FENCE_UP=false
    error "THE RELEASE FAILED (exit ${rc}) BUT THE FENCE IS NOT STANDING: the database reports FENCE_STATE=${fence_state}."
    error "CONNECT may be back for ${APP_USER}'s role, so this run treats the database as OPEN and will re-fence it on the way out."
    return 1
  fi
  error "THE CONNECTION FENCE COULD NOT BE RELEASED (exit ${rc}). The application role still has"
  error "no CONNECT on this database, so the application cannot start until this is undone:"
  error "  ${DB_FENCE_RELEASE_CMD}"
  error "or, by hand as a superuser, the GRANT statements recorded in ${DB_FENCE_STATE}."
  # o3d-2sm1.5 r32: see the same lines in scripts/deploy.sh. The state file is application-owned
  # by necessity, so an instruction to run what it holds has to say what it is.
  error "READ them first: that file is written by the fence AS ${APP_USER} and lives in an"
  error "application-writable directory, so it is evidence to check, not SQL to paste unseen."
  return 1
}

# RE-ESTABLISH A FENCE THE START PHASE ALREADY RELEASED (o3d-2sm1.4, Codex r3 HIGH).
#
# The start phase releases the connection fence and removes the reboot marker BEFORE
# `systemctl start` and the health check, because the new version cannot serve a database it
# may not connect to. If either then fails, SCHEMA_TOUCHED is still true and the failure
# banner used to announce a HELD fence — while the application role had CONNECT back. An
# operator reading "the fence is up" about a fence that is down is worse than being told
# there is none. Deliberately NOT fence_db_connections: that one dies, and dying inside an
# exit trap loses the status and the banner.
refence_db_connections() {
  $DB_FENCE_UP && return 0
  $DRY_RUN && return 1
  # THE ROOT-OWNED COPY, and on this path that matters most (o3d-2sm1.5 r30, Codex HIGH). This
  # trap runs after the pull and the build, when everything else has already gone wrong, and it
  # is the last thing that shuts the migrated database again. r29 let it select the checkout's
  # file whenever one existed, so a substituted script captured exactly the path that runs when
  # nothing else is watching. db_fence_script_in_use() now returns the protected copy or nothing.
  local fence_script
  fence_script="$(resolve_fence_script)" || return 1
  [[ -n "${DEPLOY_ADMIN_DATABASE_URL}" ]] || return 1
  # THE TWO QUESTIONS ARE NOT THE SAME QUESTION, AND ONE OF THEM DOES NOT BELONG HERE
  # (o3d-2sm1.5 r23, Codex MEDIUM).
  #
  # require_db_identity() asks "do I know which connection to aim at" — necessary, and answered
  # from the PINNED values, which never move. require_env_file_is_sole_definition() asks
  # something else entirely: "can anything but ${APP_DIR_REAL}/.env define DATABASE_URL for the
  # service". That is a START gate. It protects the decision to open a database and hand it to an
  # application, and on the forward path it is exactly right.
  #
  # ON THIS PATH IT WAS A CONTRADICTION. The single largest reason control reaches here with the
  # fence down is that the post-release check REFUSED because a unit had acquired another
  # environment source — and the banner then promises the fence is being re-established. Calling
  # the same refusal again necessarily returns 1 on the same still-present disagreement, so the
  # promised re-fence was never attempted: the reboot fence went back, the banner admitted a
  # failure it had not actually tried, and the migrated database's CONNECT grants stayed
  # RELEASED, with remote writers and any second application free to reconnect during recovery.
  #
  # So it is asked only where it is a gate. Once this run has already fenced and migrated, the
  # database to re-close is not in question at all — it is the one in the pinned identity, the
  # one the standing state file records — and what some unit now claims about its environment
  # cannot make that database the wrong one to shut. It can make it wrong to START the
  # application, which is precisely what the refusal upstream has already decided.
  require_db_identity || return 1
  if ! $SCHEMA_TOUCHED && ! ${DB_FENCE_RAISED:-false}; then
    require_env_file_is_sole_definition || return 1
  fi

  local rc=0
  # PLAN, AUTHORISE, THEN EXECUTE (o3d-secops r23, Codex CRITICAL). This used to be one
  # invocation, which computed the grantee list and PUBLISHED it into a directory owned by
  # ${APP_USER} -- so the account being defended against chose what a later release would
  # GRANT CONNECT to. db_fence_raise() runs the helper twice with a privileged validation and a
  # durable publication in between; see lib/db-fence-protected.sh.
  # An attempt to raise a fence invalidates any earlier verified release: if this one fails part-way, the database
  # is in a state nothing here has seen, and the marker must not go on saying `released`.
  DB_FENCE_RELEASE_VERIFIED=false
  db_fence_raise "${fence_script}" "${DB_FENCE_STATE}" "${DB_FENCE_IDENTITY_ARGS[@]:-}" || rc=$?
  # EVERY POST-COMMIT RESULT RAISES THE STICKY FLAG (o3d-2sm1.5, Codex r13 HIGH). Exit 5 says
  # the REVOKEs are COMMITTED and standing: this call could not call the database fenced, but it
  # certainly fenced something, and DB_FENCE_RAISED is the flag that decides whether a later
  # "no record, and only the application role's own CONNECT is provable" release may be walked
  # past. Raised here, that release becomes the refusal it should always have been.
  if [[ "${rc}" -eq 5 ]]; then
    DB_FENCE_UP=true
    DB_FENCE_RELEASE_VERIFIED=false
    DB_FENCE_RAISED=true
    warn "THE RE-FENCE COMMITTED ITS REVOKES AND COULD NOT CALL THE DATABASE FENCED (exit 5)."
    warn "CONNECT is denied to the grantees it was taken from and nothing here has given it back,"
    warn "so this is a fence and not a no-op - but it was NOT proven to shut the application out."
    warn "The reason is printed above (usually CONNECT reaching the application through role"
    warn "membership, or a backend that would not drain). Do not trust it as a fence; it still has"
    warn "to be released before anything starts:"
    warn "  ${DB_FENCE_RELEASE_CMD}"
    return 1
  fi
  [[ "${rc}" -eq 0 ]] || return 1
  DB_FENCE_UP=true
  DB_FENCE_RELEASE_VERIFIED=false
  DB_FENCE_RAISED=true
  # DO NOT SUBSTITUTE THE ADMIN URL WHEN THE COMPOSER REFUSES (o3d-2sm1.5, r6).
  # `--print-migration-url` throws precisely so that a migration can never run AS THE ADMIN
  # while the log announces the application role; catching that throw and assigning
  # DEPLOY_ADMIN_DATABASE_URL substitutes exactly the URL it refused to emit. Fail loudly and
  # leave it empty instead: the fence is up, and nothing this trap does next needs the URL.
  # THE RE-FENCE STAMPS ITS URL TOO (o3d-secops r32). This is the recovery path, and it goes on to
  # migrate through exactly the same consumers -- so a URL composed here without the binding stamp
  # would leave the recovery as the one route with no answer to "which server did this reach?".
  local url_rc=0 migration_nonce=""
  migration_nonce="$(db_fence_witness_nonce)" || migration_nonce=""
  MIGRATION_DATABASE_URL="$(db_fence_exec_root "${fence_script}" --print-migration-url --migration-nonce="${migration_nonce}" "${DB_FENCE_IDENTITY_ARGS[@]:-}")" || url_rc=$?
  if [[ "${url_rc}" -ne 0 || -z "${MIGRATION_DATABASE_URL}" ]]; then
    MIGRATION_DATABASE_URL=""
    warn "--print-migration-url refused to compose a migration URL (exit ${url_rc}); NOT falling back to the deploy admin login. The fence is up."
    return 0
  fi
  bind_migration_to_fenced_server advisory
  return 0
}

# Adopt — do not release — a fence a previous run left standing after it had started
# migrating. `--fence` on an existing state file re-applies the revoke and re-drains
# whatever attached in between while keeping the ORIGINAL recorded grants, so the
# eventual release still restores the truth. Every step of the recovery that needs the
# database then runs through DEPLOY_ADMIN_DATABASE_URL, so a held fence without one is
# fatal: the app role has no CONNECT and this run has no other connection.
adopt_db_connections() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would re-apply and re-drain the standing connection fence and run the"
    echo -e "${YELLOW}[DRY]${RESET}   recovery through the root-held admin credential"
    return 0
  fi
  # WHERE THIS RECOVERY'S IDENTITY COMES FROM (o3d-2sm1.5 r29, Codex HIGH).
  #
  # r28 moved the .env refusal below this call so a deleted ${APP_DIR}/.env could not make a
  # recovery run abandon a standing fence. It could still make the recovery do NOTHING: with the
  # file gone, DATABASE_URL is empty, DB_FENCE_IDENTITY_ARGS is empty, and the fence call below
  # died on "the connection identity could not be read" — the refusal in the right place, the
  # adoption still depending on the file whose loss it recovers from.
  #
  # So the identity is taken from the ROOT-OWNED RECORD the run that RAISED this fence wrote,
  # which is the exact identity that fence was aimed at. ${APP_DIR}/.env is preferred when it is
  # still there and still answers, so an ordinary recovery is unchanged.
  # THE RECORD IS NOT REWRITTEN BY AN ADOPTION (o3d-2sm1.5 r30, Codex CRITICAL). Set before the
  # identity is established and before fence_db_connections() is reached, because both of them
  # read it.
  DB_FENCE_ADOPTING=true
  local id_rc=0
  require_adoption_identity || id_rc=$?
  refuse_adoption_identity_mismatch "${id_rc}"
  [[ "${id_rc}" -eq 0 ]] || die \
    "A previous run had already started migrating, so a connection fence is standing — and this run cannot establish which database it is standing on. ${APP_DIR}/.env does not answer (${DB_IDENTITY_REASON}) and neither does the record this deploy writes when it raises a fence: ${DB_FENCE_RECOVERY_REASON}. Re-fencing or releasing on a guess would revoke or grant CONNECT on the wrong database. Restore ${APP_DIR}/.env and re-run, which adopts this fence again; the grants to restore by hand are recorded in ${DB_FENCE_STATE}. NOTHING HAS BEEN MIGRATED BY THIS RUN, the service is stopped and both fences are standing."

  if [[ ! -f "${DB_FENCE_STATE}" ]]; then
    # AN ABSENT FILE IS NOT PROOF THAT NO PREVIOUS FENCE STANDS (o3d-2sm1.5, Codex r12 HIGH).
    # This used to declare it out loud — "No connection fence was standing" — on the strength of
    # a missing file, and adopt nothing. A durable revoke outlives its record, and this path is
    # taken only when the previous run had ALREADY REACHED THE MIGRATION, so a fence certainly
    # existed. Ask the database: with no record --release grants nothing and restores nothing,
    # it only reads, and it refuses when the application role is locked out.
    local absent_rc=0
    release_db_connections || absent_rc=$?
    [[ "${absent_rc}" -eq 0 ]] || die \
      "The previous run had already started migrating, so it had fenced the database — and the record of that fence at ${DB_FENCE_STATE} is gone while the database says the fence has NOT been undone: the application role has no CONNECT. Nothing here can reconstruct which grantees it revoked. Restore CONNECT by hand as a superuser, check pg_database.datacl for every other grantee that lost it, and re-run. Nothing has been migrated by this run."
    warn "The previous run had reached the migration, so it had raised a connection fence — and no"
    warn "record of it survives at ${DB_FENCE_STATE}. The database confirms only that the application"
    warn "role can connect, so this recovery goes on through the application role. Audit"
    warn "pg_database.datacl for any OTHER grantee that fence may still be holding out."
    # NOTHING IS BEING ADOPTED AFTER ALL. The fence this run reaches at drain-verify is a NEW one,
    # and a new fence WRITES the recovery record — the flag exists to stop an adoption overwriting
    # the record of a standing fence, not to stop the next fence recording itself.
    DB_FENCE_ADOPTING=false
    return 0
  fi
  # THE CREDENTIAL IS THE PART NO RECORD MAY HOLD (o3d-2sm1.5 r29, Codex HIGH). The identity above
  # comes from a file this script writes; the password does not, and is never written anywhere by
  # this script. On a recovery where ${APP_DIR}/.env is gone it can only come from the ROOT
  # INVOCATION, so the refusal names the variable and says how to supply it.
  [[ -n "${DEPLOY_ADMIN_DATABASE_URL}" ]] || die \
    "A connection fence is standing (${DB_FENCE_STATE}) but this run has no admin credential, so it has no connection that survives it. It is the one input this recovery cannot reconstruct: the identity of the fence is recorded at ${DB_FENCE_IDENTITY_FILE}, but the privileged credential is not written down by this script. $(db_admin_credential_instruction absent) Re-run with it on the invocation (${DB_FENCE_SUDO_PREFIX}env DEPLOY_ADMIN_DATABASE_URL='postgresql://ADMIN:PASSWORD@HOST:PORT/DATABASE' bash ${IMS_ENTRYPOINT_PATH}) — or release the fence by hand with the root-owned recovery wrapper, which reads the same credential file: ${DB_FENCE_RELEASE_CMD}"

  warn "The previous run had already started migrating: HOLDING the connection fence."
  warn "The application stays shut out of its own database until this run has migrated,"
  warn "checked for drift and passed every declared verification."
  fence_db_connections
  # Non-empty, not "equal to the admin URL": the migration URL is the admin URL with
  # `options=-c role=<app role>` merged in, so an equality test here would fail on every
  # successful re-fence (o3d-2sm1.5).
  { ${DB_FENCE_UP} && [[ -n "${MIGRATION_DATABASE_URL}" ]]; } || die \
    "The standing connection fence could not be re-established, so this run has no privileged connection to recover through. Fix the admin credential ($(db_admin_credential_instruction where)), or release the fence by hand: ${DB_FENCE_RELEASE_CMD}"
  success "Connection fence adopted; the recovery runs through the root-held admin credential."
}

# Put the crontab back from the backup THIS run took, whatever fence_cron managed to do with
# it. The authority is the backup file rather than CRON_FENCED: that flag is raised only once
# `crontab` has returned 0, so a run that rewrote the crontab and then failed — or failed
# halfway through rewriting it — would otherwise restore nothing. An ADOPTED backup is left
# alone: it belongs to a previous run's fence, which is still standing.
restore_cron_from_backup() {
  $CRON_BACKUP_CREATED || return 0
  # THE BINARY CHECK MOVED BELOW THE BACKUP CHECK, AND STOPPED REPORTING SUCCESS (o3d-p9dq, Codex
  # r29 HIGH #2). `command -v crontab || return 0` was the FIRST line here, so a run that had
  # fenced the crontab and then lost the client mid-run reported the unwind as complete with the
  # cron writers still commented out. Nothing this function could return would make that true; the
  # only honest answer is the failure that makes the caller print the by-hand command.
  if ! command -v crontab >/dev/null 2>&1; then
    return 1
  fi
  [[ -f "${CRON_BACKUP}" ]] || return 1
  # UNDER THE LOCK, because this one can run while something is serving: the pre-stop branch of the
  # exit trap calls it through unwind_arming() with the old version untouched. A conflict is a
  # FAILURE here rather than a skip — the caller prints the by-hand command — because a silent skip
  # leaves a fenced crontab behind while reporting that everything was undone.
  with_crontab_lock restore_cron_from_backup_locked || return 1
  return 0
}

# THE SAME BLIND RESTORE, ON THE UNWIND PATH (o3d-p9dq, Codex r27 HIGH #1, "deploy and update
# contain the same blind restore"). This one runs from the exit trap, where something may well be
# serving — so it is routed through the identical plan rather than being the one restore that still
# overwrites a committed save. A divergence it cannot merge is reported as a failure and the caller
# prints the by-hand command, which is what it already did for a lock it could not take.
restore_cron_from_backup_locked() {
  local current backup
  read_crontab_for "${APP_USER}" || {
    warn "The ${APP_USER} crontab could not be read, so it will not be restored from ${CRON_BACKUP}: ${CRONTAB_READ_REASON}"
    return 1
  }
  current="${CRONTAB_READ_TEXT}"
  backup="$(cat "${CRON_BACKUP}" 2>/dev/null)" || return 1
  plan_crontab_unfence "$backup" "$current" || {
    warn "The ${APP_USER} crontab will not be restored from ${CRON_BACKUP}: $CRON_UNFENCE_REASON"
    return 1
  }
  write_crontab_for "${APP_USER}" "$CRON_UNFENCE_TEXT" || {
    warn "The ${APP_USER} crontab could not be restored from ${CRON_BACKUP}: ${CRONTAB_WRITE_REASON}"
    return 1
  }
  rm -f "${CRON_BACKUP}"
  CRON_FENCED=false
  CRON_BACKUP_CREATED=false
  success "The ${APP_USER} crontab is back exactly as it was."
  return 0
}

# UNDO THE ARMING PHASE. Called only from the pre-stop branch of the exit trap, where the old
# version is still up and the schema has not moved: the correct outcome is that the box looks
# exactly as it did before this run started. It stops nothing and touches only state THIS run
# created — rollback_reboot_fence_install() removes the drop-in this process wrote and,
# because FENCE_ARMED is false here, the marker too, unless it was already there.
unwind_arming() {
  local unwound=true
  if ! restore_cron_from_backup; then
    unwound=false
    error "The ${APP_USER} crontab could NOT be restored from ${CRON_BACKUP}."
    error "Put it back by hand:  crontab -u ${APP_USER} ${CRON_BACKUP}"
  fi
  rollback_reboot_fence_install
  if [[ -f "${FENCE_FILE}" ]] && ! ${FENCE_MARKER_PREEXISTED}; then
    unwound=false
    error "${FENCE_FILE} is still there and would refuse the next boot. Remove it: rm -f ${FENCE_FILE}"
  fi
  if $unwound; then
    success "Every change this run had made has been undone; nothing was stopped."
  fi
}

on_exit() {
  local status=$?
  $DEPLOY_OK && exit 0

  # A DRY RUN CHANGED NOTHING, SO NOTHING IT PRINTS MAY DESCRIBE A CHANGED HOST (D4 rehearsal).
  # FENCE_ARMED is raised in a dry run too, because the plan walks the same statements, and the
  # branches below read it as "something was stopped": a failing check late in a dry run printed
  # UPDATE FAILED AFTER THE STOP, claimed the service was stopped and the cron fenced, and told the
  # operator the old version would not be restarted -- none of which had happened. The one thing a
  # dry run can say about a failure is which step it reached and that the host is as it was.
  if $DRY_RUN; then
    echo ""
    echo -e "${RED}${BOLD}=======================================================================${RESET}"
    echo -e "${RED}${BOLD} DRY RUN FAILED — NOTHING WAS CHANGED${RESET}"
    echo -e "${RED}${BOLD}=======================================================================${RESET}"
    echo -e "  failed step : ${CURRENT_STEP}"
    echo -e "  exit status : ${status}"
    echo -e "  host        : untouched. Nothing was stopped, fenced, migrated or written; the service"
    echo -e "                and the crontab are exactly as they were. A real run would stop at this step."
    exit "${status}"
  fi

  # THE POINT OF NO RETURN (o3d-2sm1.5, Codex r4 HIGH).
  #
  # DEPLOY_OK was set only after the cron restore and the marker removal, so under `set -e` a
  # failing `crontab` reached this trap with the fence still armed — and the trap then STOPPED
  # the service that had just passed its health check, re-fenced it and RE-REVOKED CONNECT. A
  # cron-restore failure became a full outage plus a database lockout on an update that had
  # already succeeded: a rollback strictly worse than the fault. Past the health check the new
  # version is serving and everything that could reject the release has passed; what remains
  # is cleanup, and a failed cleanup is fixed by hand rather than by tearing the deploy down.
  if $PAST_POINT_OF_NO_RETURN; then
    echo ""
    echo -e "${YELLOW}${BOLD}=======================================================================${RESET}"
    echo -e "${YELLOW}${BOLD} THE UPDATE IS UP — a step AFTER the health check failed${RESET}"
    echo -e "${YELLOW}${BOLD}=======================================================================${RESET}"
    echo -e "  failed step : ${CURRENT_STEP}"
    echo -e "  exit status : ${status}"
    echo -e "  service     : RUNNING and answering its health check. It is NOT being stopped."
    echo -e "  database    : reachable; the connection fence came down before the start."
    if $CRON_FENCED; then
      echo -e "  cron        : may still be FENCED (commented out). Restore it by hand:"
      echo -e "                  crontab -u ${APP_USER} ${CRON_BACKUP}"
    fi
    if [[ -f "${FENCE_FILE}" ]]; then
      echo -e "  marker      : ${FENCE_FILE} still exists and would refuse the next boot."
      echo -e "                Remove it once you are happy: rm -f ${FENCE_FILE}"
    fi
    exit "${status}"
  fi

  # A FAILURE BEFORE THE STOP IS NOT AN OUTAGE, AND MUST NOT BE TURNED INTO ONE
  # (o3d-2sm1.5, Codex r7 HIGH). FENCE_ARMED used to be raised before `fence_cron`, so every
  # way cron management can fail reached the branch below — which stops the service, keeps
  # the reboot fence and demands a recovery, on a host whose schema had not moved and whose
  # old version was still serving. Nothing has been asked to stop yet, so the only correct
  # action is to put back what this run changed and leave the service alone.
  if ! $FENCE_ARMED && $CUTOVER_ARMING; then
    echo ""
    echo -e "${YELLOW}${BOLD}=======================================================================${RESET}"
    echo -e "${YELLOW}${BOLD} UPDATE FAILED BEFORE THE STOP — THE OLD VERSION IS STILL SERVING${RESET}"
    echo -e "${YELLOW}${BOLD}=======================================================================${RESET}"
    echo -e "  failed step : ${CURRENT_STEP}"
    echo -e "  exit status : ${status}"
    echo -e "  service     : UNTOUCHED. Nothing was stopped, so nothing needs starting."
    echo -e "  schema      : untouched — the migration was never invoked."
    echo -e "  database    : never fenced; the application still has CONNECT."
    echo ""
    if ! $DRY_RUN; then
      unwind_arming
    fi
    echo ""
    echo -e "  Fix the cause and re-run. Nothing has to be recovered first."
    exit "${status}"
  fi

  if $FENCE_ARMED; then
    echo ""
    echo -e "${RED}${BOLD}=======================================================================${RESET}"
    echo -e "${RED}${BOLD} UPDATE FAILED AFTER THE STOP — THE OLD VERSION IS NOT BEING RESTARTED${RESET}"
    echo -e "${RED}${BOLD}=======================================================================${RESET}"
    echo -e "  failed step : ${CURRENT_STEP}"
    echo -e "  exit status : ${status}"
    if $SCHEMA_TOUCHED; then
      echo -e "  schema      : a migration was RUNNING; the database may be MIGRATED or"
      echo -e "                half-migrated while nothing is serving. That is the intended"
      echo -e "                safe state; what the connection fence is doing about it is"
      echo -e "                stated below, once this run has finished making it true."
      if [[ -n "${BACKUP_FILE}" ]]; then
        echo -e "  restore     : ${BACKUP_FILE}"
      else
        echo -e "  restore     : NO usable pre-migration dump exists for this run. Either it"
        echo -e "                was not reached or the dump did not finish, and a partial dump"
        echo -e "                is not a restore point. Use the most recent completed backup"
        echo -e "                in ${BACKUP_DIR} and expect to lose the writes made since it."
      fi
    fi
    echo -e "  service     : STOPPED, and left that way on purpose."
    if $REBOOT_FENCE_INSTALLED; then
      echo -e "  reboot      : ${SERVICE_UNIT} is fenced by ${FENCE_DROPIN_FILE};"
      echo -e "                it will not start on boot while ${FENCE_FILE} exists."
    else
      # Printed unconditionally once, describing a drop-in that may never have been
      # installed (o3d-2sm1.5, Codex r4 HIGH). The re-install below corrects this line.
      echo -e "  reboot      : NO verified reboot fence is in place; this host may start"
      echo -e "                ${SERVICE_UNIT} on its next boot. This run re-attempts the"
      echo -e "                install below and says whether it worked."
    fi
    echo -e "  cron        : ${APP_USER} entries left FENCED (commented out)."
    echo ""
    echo -e "  Do NOT start ${SERVICE_UNIT} by hand. Fix the cause and re-run this"
    echo -e "  script; it adopts this fence and every step is idempotent."
    echo -e "  State: ${FENCE_FILE}"
    echo ""

    if ! $DRY_RUN; then
      # Belt and braces: re-stop first, in case a Restart= policy, an operator or a
      # race brought it back between the failure and here.
      systemctl stop "${SERVICE_UNIT}" >/dev/null 2>&1 || true
      # AND THE BINDING COMES OFF, ALWAYS (o3d-2sm1.5 r23). The environment snapshot pins
      # DATABASE_URL over ${APP_DIR}/.env for as long as its drop-in is loaded, and it is only
      # ever right for the run that published it. Left standing after a failure it would silently
      # override a later, legitimate edit of the file — and the operator's first move after
      # reading this banner is usually to edit that file.
      remove_db_identity_snapshot
      if ! install_reboot_fence "update failed at ${CURRENT_STEP}"; then
        echo -e "${RED}${BOLD} THE REBOOT FENCE IS NOT IN PLACE. This host may start the old version${RESET}" >&2
        echo -e "${RED}${BOLD} against a migrated schema on its next boot. Stop it by hand.${RESET}" >&2
      fi
      # HELD IF THE SCHEMA WAS TOUCHED, AND ONLY THEN. Before the migration was invoked
      # nothing has moved and an unreleased revoke is just an application that cannot
      # reach its database; at or after it, releasing CONNECT would let the application
      # reconnect to a schema in an unknown state — the exact window this order closes.
      #
      # "HELD" IS A CLAIM, SO IT IS MADE TRUE BEFORE IT IS PRINTED (Codex r3 HIGH). The
      # start phase releases the fence before `systemctl start` and the health check, so a
      # failure in either arrives here with SCHEMA_TOUCHED true and the fence already DOWN.
      # Re-establish it — the service has just been re-stopped above — and then say which
      # of the two actually happened.
      if $SCHEMA_TOUCHED; then
        if ! $DB_FENCE_UP; then
          warn "The connection fence had already been released for the start; re-establishing it."
          refence_db_connections || true
        fi
        if $DB_FENCE_UP; then
          error "THE CONNECTION FENCE IS DELIBERATELY LEFT UP. A migration was already running"
          error "when this failed, so the schema may be half-applied and the application role"
          error "must not get CONNECT back until a re-run has migrated, checked drift and passed"
          error "every declared verification. A re-run adopts this fence and recovers through"
          error "the root-held admin credential (${DB_ADMIN_CREDENTIAL_FILE}). To release it by hand instead, once you know the"
          error "schema is sound:  ${DB_FENCE_RELEASE_CMD}"
        else
          error "THE CONNECTION FENCE IS NOT IN PLACE, AND THE SCHEMA MAY HAVE MOVED. This run"
          error "released it in order to start the new version and could not put it back, so the"
          error "application role CAN connect to a database whose schema is in an unknown state."
          error "The only thing keeping it off is that ${SERVICE_UNIT} is stopped and fenced"
          error "against a reboot. Do NOT start it. Close the database by hand, or re-run this"
          error "script, which re-establishes the fence before it rebuilds:"
          error "  ${DB_FENCE_REFENCE_CMD}"
        fi
      else
        release_db_connections || true
      fi
      # LAST, so the marker records the fence state that is true when this process exits
      # rather than the one that was true before the re-fence was attempted.
      write_fence_marker "update failed at ${CURRENT_STEP}" "${status}" || true
    fi
  fi

  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The cron entries are writers too, and they are the ones that get forgotten: nothing
# is running between ticks, so the box looks quiet right up until a sweeper wakes up
# mid-migration. The whole crontab is fenced, not just the managed block — an
# operator line can drive the app just as well as ours can — and it is restored
# VERBATIM from a backup that is taken once and kept until a run finishes, so a
# re-run after a failure restores the original rather than a fenced copy.
# PUBLISH THE CRONTAB BACKUP ATOMICALLY, OR NOT AT ALL (o3d-2sm1.5, Codex r8 HIGH).
#
# It used to be `printf > "${CRON_BACKUP}"` followed by `chmod`, and only then the flag
# saying THIS run had created it. A full disk, a short write or a failing chmod therefore
# left a truncated — or wrongly permissioned — file at the authoritative path with
# CRON_BACKUP_CREATED still false, so the arming unwind regarded it as somebody else's and
# left it behind. The next run found a backup at the expected path, adopted it as the
# previous run's verbatim original, and a successful unfence REPLACED the real crontab with
# those truncated contents — or with contents predating whatever the operator edited after
# the failed attempt.
#
# So: a temporary file in the SAME directory (same filesystem, so the rename is atomic), the
# complete content and the mode both verified, an atomic rename, and the created-flag raised
# immediately. Every failure path removes the temporary file, or the file it had just
# published, and returns non-zero: a failed publish leaves nothing at ${CRON_BACKUP}.
publish_cron_backup() {
  local content="$1" tmp readback mode
  mkdir -p "$(dirname "${CRON_BACKUP}")" || return 1
  tmp="$(mktemp "${CRON_BACKUP}.XXXXXX" 2>/dev/null)" || return 1
  if ! printf '%s\n' "$content" > "$tmp" 2>/dev/null; then rm -f "$tmp"; return 1; fi
  if ! chmod 600 "$tmp" 2>/dev/null; then rm -f "$tmp"; return 1; fi
  # The whole content, read back off the filesystem. `$(cat ...)` and the value written both
  # lose their trailing newlines, so this compares every byte that matters.
  # THE READ-BACK TAKES ITS OWN STATUS (o3d-p9dq, Codex r31 sweep). This was
  # `if [[ "$(cat …)" != "${content}" ]]`, and a `cat` that could not run yields the empty string
  # — which is INDISTINGUISHABLE from the read-back of a backup whose content is legitimately
  # empty, because a crontab may genuinely have nothing in it. In that one case the verification
  # passed without having verified anything, and the run went on to fence the crontab trusting a
  # backup it had not read. Same shape as the planner's, and the same answer: the status first,
  # the comparison second.
  readback="$(cat "$tmp" 2>/dev/null)" || { rm -f "$tmp"; return 1; }
  if [[ "${readback}" != "$content" ]]; then rm -f "$tmp"; return 1; fi
  mode="$(stat -c '%a' "$tmp" 2>/dev/null)" || { rm -f "$tmp"; return 1; }
  if [[ "${mode}" != "600" ]]; then rm -f "$tmp"; return 1; fi
  # DURABLE, NOT MERELY VISIBLE (o3d-2sm1.5, Codex r9 HIGH). The read-back above proves the
  # bytes can be SEEN, and the page cache will happily satisfy it from memory. A power loss
  # after the crontab has been fenced would then reboot with this backup missing or
  # zero-length while publication had returned success — and the resume either restores an
  # empty crontab or leaves cron commented out for ever. Both barriers land BEFORE the
  # crontab is touched, because the caller invokes `crontab` only once this returns 0.
  if ! fsync_path "$tmp"; then rm -f "$tmp"; return 1; fi
  if ! mv -f "$tmp" "${CRON_BACKUP}" 2>/dev/null; then rm -f "$tmp"; return 1; fi
  # BARRIER 2: the directory entry the rename created. Without it the reboot can find the
  # temporary name, or no name at all, however well the data was flushed.
  if ! fsync_path "$(dirname "${CRON_BACKUP}")"; then rm -f "${CRON_BACKUP}"; return 1; fi
  # IMMEDIATELY: from here the file is authoritative and must be owned by this run in the
  # same breath, or the unwind disowns a backup it is the only one able to restore.
  CRON_BACKUP_CREATED=true
  readback="$(cat "${CRON_BACKUP}" 2>/dev/null)" || {
    rm -f "${CRON_BACKUP}"
    CRON_BACKUP_CREATED=false
    return 1
  }
  if [[ "${readback}" != "$content" ]]; then
    rm -f "${CRON_BACKUP}"
    CRON_BACKUP_CREATED=false
    return 1
  fi
  return 0
}

# FENCE THE CRON WRITERS. Called ONLY where nothing is serving — after `systemctl stop` and after
# :${APP_PORT} has been proved free — and it still takes the lock. The two cover different sets
# (o3d-p9dq, Codex r26 HIGH): the DRAIN is the only thing that excludes a PREDECESSOR build, whose
# reconciliation was written before this flock existed and cannot join it; the LOCK is what excludes
# every writer that comes after, and it is what makes the `crontab -l` below and the `crontab -` at
# the end of it ONE critical section rather than two — a reconciliation committing between them is
# discarded by a backup taken before it, and restored over later.
fence_cron() {
  # A MISSING `crontab` IS NOT "NO CRON WRITERS TO FENCE" (o3d-p9dq, Codex r29 HIGH #2). This line
  # used to return success on `command -v crontab` failing, and the run then took the database
  # fence and ran the migration with whatever the spool holds still scheduled. The client binary is
  # an editor; the daemon reads the spool directly and keeps the loaded schedule in memory, so
  # removing `crontab(1)` unschedules nothing. require_crontab_command() either finds the binary,
  # PROVES there is no per-user schedule and no daemon that could be holding one, or refuses — and
  # what its proof rests on, and how it can be wrong, is stated where it is defined.
  local crc=0
  require_crontab_command "${APP_USER}" || crc=$?
  if [[ "${crc}" -eq 1 ]]; then
    die "The cron writers could not be fenced: ${CRONTAB_COMMAND_REASON}. A schedule this run cannot rule out is a schedule that can fire into a moving schema, which is the writer class this fence exists to stop. NOTHING HAS BEEN MIGRATED."
  fi
  if [[ "${crc}" -eq 2 ]]; then
    info "\`crontab\` is not installed, and ${APP_USER} has no spooled schedule and no cron daemon that could run one; nothing to fence."
    return 0
  fi
  local rc=0
  with_crontab_lock fence_cron_locked || rc=$?
  [[ "$rc" -eq 0 ]] || die \
    "The ${APP_USER} crontab could not be fenced$(if [[ "$rc" -eq "$CRONTAB_LOCK_CONFLICT" ]]; then printf ' because another process held %s for %ss — the application is reconciling the crontab, or a process is wedged holding that lock' "$CRONTAB_LOCK_FILE" "$CRONTAB_LOCK_WAIT_SECONDS"; fi)${CRON_FENCE_REASON:+: ${CRON_FENCE_REASON}}. The crontab was NOT replaced and the original schedule is still whatever it was. Fencing it without that lock is the defect this protocol exists to prevent: a reconciliation committing between the snapshot and the replacement would be silently discarded. NOTHING HAS BEEN MIGRATED."
}

fence_cron_locked() {
  local current active
  # FAIL CLOSED, BEFORE THE DATABASE FENCE AND THE MIGRATION (o3d-p9dq, Codex r28 HIGH #2).
  # This is the read the whole-crontab fence rests on. `2>/dev/null || true` used to turn a
  # permission, spool or I/O failure into an empty string, which the line below read as "no
  # crontab" — and the run then walked on into the connection fence and the migration believing
  # it had disarmed cron, with every existing entry still scheduled. read_crontab_for() resolves
  # an absence only from the diagnostic that states one; everything else stops the run here.
  read_crontab_for "${APP_USER}" || die \
    "The ${APP_USER} crontab could not be READ, so the cron writers cannot be fenced: ${CRONTAB_READ_REASON}. A crontab this run cannot read is not a crontab with nothing in it — taking the database fence and running the migration on that reading would leave every existing cron entry scheduled over a moving schema, which is the writer class this fence exists to stop. NOTHING HAS BEEN MIGRATED."
  current="${CRONTAB_READ_TEXT}"
  if ! ${CRONTAB_READ_PRESENT} || [[ -z "$current" ]]; then info "No crontab for ${APP_USER}."; return 0; fi

  active="$(printf '%s\n' "$current" | grep -cE '^[[:space:]]*[^#[:space:]]' || true)"
  if [[ "$active" -eq 0 ]]; then
    CRON_FENCED=true
    return 0
  fi

  info "Fencing ${active} active line(s) in the ${APP_USER} crontab."
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would back up to ${CRON_BACKUP} and comment those lines out"
    CRON_FENCED=true
    return 0
  fi

  mkdir -p "${DATA_DIR}"
  if [[ ! -f "${CRON_BACKUP}" ]]; then
    # THIS run's backup, so the arming unwind may restore from it and delete it — and it is
    # only ever at that path once it is complete, verified and owned.
    publish_cron_backup "$current" || die \
      "The ${APP_USER} crontab could not be backed up to ${CRON_BACKUP}, so this run will not fence the cron writers: a fence whose backup cannot be verified is a crontab nobody can put back. Nothing was left behind at ${CRON_BACKUP}. The service IS STOPPED at this point — the fence is taken after the drain, so that no predecessor can write the crontab between the snapshot and the replacement — and NOTHING HAS BEEN MIGRATED."
  fi
  # THROUGH THE SHARED PROJECTION, not a fourth copy of the awk. plan_crontab_unfence() decides
  # whether the snapshot is still current by re-running THIS transform over the backup and
  # comparing; a re-typed copy here would let the two drift and make that comparison meaningless.
  local fenced
  fenced="$(crontab_fence_projection "$current")" || {
    CRON_FENCE_REASON="the fence projection of the ${APP_USER} crontab could not be computed, so there is nothing this run is willing to install in its place"
    return 1
  }
  # THE WRITE IS CHECKED, AND CRON_FENCED IS RAISED ONLY AFTER IT IS CONFIRMED
  # (o3d-p9dq, Codex r30 CRITICAL). This was a bare `printf | crontab -` followed by
  # `CRON_FENCED=true`, on the belief that `set -e` covered it. It did not: `with_crontab_lock`
  # calls this body as `"$@" || rc=$?`, and a command on the LEFT of `||` runs with errexit
  # suspended for its WHOLE DYNAMIC EXTENT — every line in here included. A rejected write
  # therefore recorded the crontab as fenced, printed success, returned 0, and the run took the
  # database fence and migrated with the original schedule still live. Both halves matter: the
  # status is taken, and it is taken BEFORE the flag and BEFORE the success line.
  write_crontab_for "${APP_USER}" "$fenced" || {
    CRON_FENCE_REASON="$CRONTAB_WRITE_REASON"
    return 1
  }
  CRON_FENCED=true
  success "Cron writers fenced."
}

# UNFENCE. Unlike the fence, this runs while the new build IS SERVING — the health check and the
# build proof are above it — so DRAINING covers nothing here and the lock is the only exclusion
# there is. It is sufficient, and for a reason the fence cannot rely on: the process that can race
# this one was built by THIS run, so it participates in this protocol by construction.
unfence_cron() {
  $CRON_FENCED || return 0
  local rc=0
  with_crontab_lock unfence_cron_locked || rc=$?
  [[ "$rc" -ne "$CRONTAB_WRITE_FAILED" ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) because the restoring write was REJECTED: ${CRON_UNFENCE_REASON}. Nothing was installed, the backup at ${CRON_BACKUP} was NOT deleted, and this run has changed nothing else. The application is up and the migration is complete; settle the cause and put the schedule back by hand:  crontab -u ${APP_USER} ${CRON_BACKUP}"
  [[ "$rc" -ne "$CRONTAB_COMPUTE_FAILED" ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) because this run could not COMPUTE what to put back: $CRON_UNFENCE_REASON. Nothing was installed and the backup at ${CRON_BACKUP} was NOT deleted. This is NOT a divergence — there are no two candidates to compare, and no schedule has been rewritten; a tool this protocol depends on did not run. Settle that, then put the schedule back by hand:  crontab -u ${APP_USER} ${CRON_BACKUP}"
  [[ "$rc" -ne "$CRONTAB_UNFENCE_DIVERGED" ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) and this run will not decide what belongs in it: ${CRON_UNFENCE_REASON}. Neither candidate is safe to install without a human — the backup at ${CRON_BACKUP} would discard whatever rewrote the crontab, and undoing the fence in place would discard the lines listed above. Compare the two (crontab -u ${APP_USER} -l, against ${CRON_BACKUP}) and install the union by hand."
  [[ "$rc" -eq 0 ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) because this run could not take ${CRONTAB_LOCK_FILE}$(if [[ "$rc" -eq "$CRONTAB_LOCK_CONFLICT" ]]; then printf ' within %ss' "$CRONTAB_LOCK_WAIT_SECONDS"; fi). The application is up and the migration is complete; put the schedule back by hand once nothing is reconciling:  crontab -u ${APP_USER} ${CRON_BACKUP}"
}

# NOT A BLIND RESTORE, AND THIS IS THE SITE THE FINDING NAMED (o3d-p9dq, Codex r27 HIGH #1).
#
# The new build accepted traffic several sections ago. Between that moment and this one an operator
# can save a schedule: the application takes the SAME lock, writes its managed block into the fenced
# crontab, releases, and reports success — correctly, because the settings row is committed. This
# function then takes the lock in its turn and, until now, installed a snapshot taken before the
# cutover over the top of it. Perfectly ordered. Completely wrong. The database and the UI went on
# saying the job was enabled and nothing was scheduled to run it.
#
# The lock cannot fix that, because nothing here is out of order. What fixes it is not restoring a
# snapshot whose world has moved: plan_crontab_unfence() proves the live crontab is still the
# fence's own projection of the backup before it uses the backup at all, and otherwise undoes the
# fence WHERE IT WAS APPLIED — which keeps the block the reconciliation projected from the settings
# rows, the durable record the crontab is only a projection of.
unfence_cron_locked() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would restore the ${APP_USER} crontab from ${CRON_BACKUP}, merging any managed block written while it was fenced"
    return 0
  fi
  [[ -f "${CRON_BACKUP}" ]] || return 0
  local current backup
  # AND THE READ ITSELF FAILS CLOSED (o3d-p9dq, Codex r28 HIGH #1). An unreadable crontab used to
  # arrive here as the empty string, which holds nothing the backup does not — so the plan restored
  # the pre-cutover snapshot over whatever was really there.
  read_crontab_for "${APP_USER}" || {
    CRON_UNFENCE_REASON="the live crontab could not be read, so nothing can establish what is in it and a snapshot installed on that reading would discard whatever is: ${CRONTAB_READ_REASON}"
    return "$CRONTAB_UNFENCE_DIVERGED"
  }
  current="${CRONTAB_READ_TEXT}"
  if ! backup="$(cat "${CRON_BACKUP}" 2>/dev/null)"; then
    CRON_UNFENCE_REASON="the backup at ${CRON_BACKUP} could not be read"
    return "$CRONTAB_UNFENCE_DIVERGED"
  fi
  # A COMPUTATION THAT COULD NOT BE MADE IS NOT A DIVERGENCE (o3d-p9dq, Codex r31 CRITICAL).
  # Both refuse, both keep the backup and both leave the crontab fenced — but they send the
  # operator to different places, and one of them is the wrong place. A divergence says "compare
  # these two crontabs and install the union"; a failed computation says "a tool this protocol
  # depends on did not run", and there is no union to compare. The status is forwarded rather
  # than folded into the one the caller already knew about.
  local plan_rc=0
  plan_crontab_unfence "$backup" "$current" || plan_rc=$?
  [[ "${plan_rc}" -ne "$CRONTAB_COMPUTE_FAILED" ]] || return "$CRONTAB_COMPUTE_FAILED"
  [[ "${plan_rc}" -eq 0 ]] || return "$CRONTAB_UNFENCE_DIVERGED"
  # THE ORDER IS THE FIX, NOT THE CHECK ALONE (o3d-p9dq, Codex r30 CRITICAL). The mirror of the
  # fence, and the worse half: a rejected write here used to be followed by `rm -f "${CRON_BACKUP}"`
  # — deleting the ONLY copy of the operator's schedule — and by `CRON_FENCED=false`, which tells
  # the unwind there is nothing to put back. The crontab stayed fenced and the run reported it
  # restored. So the write is checked first and returns ${CRONTAB_WRITE_FAILED}; the backup is not
  # touched, the flag is not cleared, and the caller prints the by-hand command.
  write_crontab_for "${APP_USER}" "$CRON_UNFENCE_TEXT" || {
    CRON_UNFENCE_REASON="$CRONTAB_WRITE_REASON"
    return "$CRONTAB_WRITE_FAILED"
  }
  rm -f "${CRON_BACKUP}"
  CRON_FENCED=false
  if [[ "$CRON_UNFENCE_PLAN" == "merge" ]]; then
    warn "Cron writers restored, and ${CRON_UNFENCE_REASON}."
  else
    success "Cron writers restored verbatim."
  fi
}

# --- adopting somebody else's marker ---------------------------------------
# What phase the run that wrote this marker had actually reached. A marker with no `phase=`
# line was written by an older version of this script, which only ever left one behind after
# a stop; anything unrecognised therefore reads as `stopping`, which is the direction that
# stops a service rather than leaving one running over a schema that may have moved.
# WAS THIS MARKER PUBLISHED IN ONE PIECE? (o3d-2sm1.5, Codex r9 HIGH)
#
# publish_durable_file() writes `marker_complete=1` last, so its presence is proof that
# every line above it reached the medium together. Its ABSENCE means one of two things and
# both are read the same way: a marker truncated by the pre-r9 in-place writer, or one
# written by a version of this script older than the sentinel. Either way the facts in it
# are unproven, and the only safe reading of an unproven `schema_touched` is "it may have
# been touched" — the opposite of the `false` that adoption used to default to before it
# released the connection fence.
marker_is_complete() {
  grep -qE '^marker_complete=1$' "$FENCE_FILE" 2>/dev/null
}

marker_phase() {
  local phase
  phase="$(sed -n 's/^phase=//p' "${FENCE_FILE}" 2>/dev/null | tail -1)"
  case "${phase}" in
    arming) printf 'arming' ;;
    *) printf 'stopping' ;;
  esac
}

RESUME_EVIDENCE=""
# Why an interrupted arming's crontab could NOT be put back, when the reason is a diverged crontab
# rather than a lock. Empty means the lock, which is what the message defaults to saying.
RESUME_CRON_DIVERGED=""
# NOT THE SAME SHAPE AS THE DRAIN, THOUGH IT LOOKS LIKE IT (o3d-p9dq, Codex r27 HIGH #3). A
# missing `ss` here makes this answer "no", and "no" sends the run down the ORDINARY adoption
# path, which stops the service and re-fences. That is the conservative direction: the failure
# mode of not knowing is that something gets stopped, not that a migration proceeds over a live
# writer. The drain proof below is the opposite way round, which is why it is fatal there and
# fail-safe here.
# IS THE OLD VERSION STILL UP? Asked only to decide whether an interrupted ARMING can be
# resumed, and answered conservatively: a unit systemd reports active, or anything listening
# on the app's port, counts as "still serving". A `false` sends the run down the ordinary
# adoption path, which stops and re-fences — the pre-existing behaviour. APP_PORT is resolved
# from the UNIT immediately after the cutover lock, above this, so by the time this runs it is
# known whenever it is knowable at all — it was not before r26, when the only read was at the
# bottom of the script and this probe was dead code. When it is NOT knowable the name is empty
# and this probe simply has one fewer piece of evidence; the refusal for that belongs to the port
# gate below, which runs after the adoption this probe is part of (r27, Codex HIGH).
predecessor_is_active() {
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "${SERVICE_UNIT}" 2>/dev/null; then
    RESUME_EVIDENCE="systemd reports ${SERVICE_UNIT} active"
    return 0
  fi
  if [[ -n "${APP_PORT:-}" ]] && command -v ss >/dev/null 2>&1 \
    && ss -ltn 2>/dev/null | awk -v p=":${APP_PORT}\$" '$4 ~ p {found=1} END{exit !found}'; then
    RESUME_EVIDENCE="something is still listening on :${APP_PORT}"
    return 0
  fi
  return 1
}

# RESUME AN INTERRUPTED ARMING WITHOUT STOPPING ANYTHING (o3d-2sm1.5, Codex r8 HIGH).
#
# The old version is up, the schema is untouched and every piece of state on this box is one
# the arming phase created and the arming phase can remove. So do what unwind_arming would
# have done had the previous run reached its own trap — crontab back, reversible reboot fence
# down, any connection fence released — and carry on from here, before the build, with
# nothing stopped.
#
# Order matters: the crontab is restored FIRST and a failure there is fatal BEFORE the fence
# comes down, so a run that cannot finish the unwind leaves the marker exactly as it found it
# and the next run adopts the same phase again.
# A BACKUP IS ONLY SAFE TO INSTALL BLINDLY IF THE WORLD STILL MATCHES WHAT IT WAS TAKEN FROM
# (o3d-p9dq, Codex r27 HIGH #2).
#
# This is the ONE path where the predecessor was never stopped and never held this lock — it is
# reached only for a marker written by a script older than this protocol — so the divergence here
# is not bounded by a deploy window at all: the interrupted run's backup may be minutes or hours
# old, and every schedule saved since then went into the LIVE crontab and into no backup. The lock
# cannot protect history made by a process that never joined it.
#
# So the same comparison as unfence_cron_locked, through the same helper — but the policy on a
# mismatch is REFUSE rather than merge, and the difference is deliberate. At unfence the window is
# ours, everything that could have written it holds this lock and writes the projection of the
# settings rows, so the merge is provably what the database says. Here it is not: an unattributable
# write over an unbounded interval could be the application's reconciliation or an operator's
# `crontab -e`, and nothing on this box can tell them apart. Nothing has been stopped at this point
# and nothing has been migrated, so a refusal costs a re-run and loses nothing — which is the
# cheapest thing in the room.
resume_restore_cron_locked() {
  local current backup
  RESUME_CRON_DIVERGED=""
  read_crontab_for "${APP_USER}" || {
    RESUME_CRON_DIVERGED="the live crontab could not be read, so nothing can establish that the interrupted run's snapshot is still current: ${CRONTAB_READ_REASON}"
    return 1
  }
  current="${CRONTAB_READ_TEXT}"
  backup="$(cat "${CRON_BACKUP}" 2>/dev/null)" || return 1
  # THE COMPARISON HAS THREE ANSWERS NOW (o3d-p9dq, Codex r31 CRITICAL), and reading the third
  # one as the second would blame an operator write that never happened. Both refuse and both keep
  # the backup; only the message differs, and the message is the entire product of this branch.
  local unmoved=0
  crontab_is_unmoved_since_backup "$backup" "$current" || unmoved=$?
  if [[ "${unmoved}" -eq "$CRONTAB_COMPUTE_FAILED" ]]; then
    RESUME_CRON_DIVERGED="the comparison that decides whether ${CRON_BACKUP} is still current could not be MADE, so nothing has established that installing it would discard nothing — this is not a write somebody made, it is a check that did not run: $CRON_UNMOVED_REASON"
    return 1
  fi
  if [[ "${unmoved}" -ne 0 ]]; then
    RESUME_CRON_DIVERGED="the live crontab is not the fence's own projection of ${CRON_BACKUP}, so something has written it since the interrupted run took that snapshot — installing the snapshot would discard that write, or put back an entry somebody deliberately deleted"
    return 1
  fi
  write_crontab_for "${APP_USER}" "$backup" || {
    RESUME_CRON_DIVERGED="the interrupted run's snapshot could not be installed: ${CRONTAB_WRITE_REASON}"
    return 1
  }
  rm -f "${CRON_BACKUP}"
  CRON_FENCED=false
  success "The ${APP_USER} crontab is back exactly as the interrupted run found it."
  return 0
}

resume_from_interrupted_arming() {
  # THE ONE SITE WHERE THE LOCK IS THE ONLY THING AVAILABLE AND IS NOT SUFFICIENT ON ITS OWN, said
  # plainly (o3d-p9dq). This path exists precisely because the predecessor is STILL SERVING and must
  # not be stopped, so draining is not on the table; and a crontab backup can only be here if a
  # PREVIOUS run fenced it, which — on the rollout that introduces this protocol — was a run whose
  # fence happened before the stop and whose predecessor did not take this lock. From the next
  # rollout on, the serving process participates and the lock is complete. Since o3d-p9dq the
  # cutover fence happens AFTER the stop, so an interrupted ARMING no longer leaves a fenced crontab
  # at all and this branch only fires for a marker written by an older script.
  # AN UNRESTORABLE FENCE IS NOT AN ABSENT ONE (o3d-p9dq, Codex r29 HIGH #2). The `command -v
  # crontab &&` that used to open this test made a missing client silently skip the restore, and
  # the run then continued with the interrupted run's fence still standing over the cron writers.
  # The backup file is the evidence; the missing tool is the reason it cannot be acted on.
  if [[ -f "${CRON_BACKUP}" ]] && ! command -v crontab >/dev/null 2>&1; then
    die "The interrupted run had fenced the ${APP_USER} crontab and its backup is at ${CRON_BACKUP}, but \`crontab\` is not installed on this host, so it cannot be put back. Refusing to continue with the cron writers commented out: restore it by hand once the client is available and re-run. Nothing has been stopped."
  fi
  if [[ -f "${CRON_BACKUP}" ]]; then
    with_crontab_lock resume_restore_cron_locked || die \
      "The interrupted run had fenced the ${APP_USER} crontab and its backup at ${CRON_BACKUP} could not be restored under ${CRONTAB_LOCK_FILE}.${RESUME_CRON_DIVERGED:+ THE REASON IS NOT THE LOCK: }${RESUME_CRON_DIVERGED} Refusing to continue with the cron writers commented out: restore it by hand (crontab -u ${APP_USER} ${CRON_BACKUP}) and re-run. Nothing has been stopped."
  fi
  release_db_connections || die \
    "A connection fence was standing over an UNTOUCHED schema and could not be released. Fix that before re-running; nothing has been stopped."
  remove_reboot_fence
  if [[ -f "${FENCE_FILE}" ]]; then
    die "${FENCE_FILE} could not be removed, so this host would still refuse to start ${SERVICE_UNIT} on its next boot. Remove it by hand (rm -f ${FENCE_FILE}) and re-run. Nothing has been stopped."
  fi
  REBOOT_FENCE_INSTALLED=false
  success "The interrupted arming has been undone. The old version was never stopped and is still serving."
}

# ---------------------------------------------------------------------------
# @deploy-phase: preflight
# ---------------------------------------------------------------------------
CURRENT_STEP="preflight"
# NODE_OPTIONS FOR THE BUILD STEP ONLY, AND ONLY THE HEAP CEILING.
#
# `next build` runs a TypeScript pass whose heap outgrows Node's default old-space limit
# (about 2 GB on an 8 GB host): a rehearsal on an 8 GB machine aborted at ~2 GB and again at
# 3 GB and completed at 5 GB. The build is the only step that needs it, so it is handed to the
# build and not exported for the whole run. It is a CEILING and not a reservation: a host with
# less memory fails the build (before anything is stopped) instead of finishing it, which is why
# docs/installation.md states the memory the build needs.
#   IMS_BUILD_MAX_OLD_SPACE_MB  overrides the 6144 default (whole megabytes, 1000-999999) and
#                               replaces a --max-old-space-size already present in NODE_OPTIONS;
#                               without it, an operator's own --max-old-space-size is left alone.
# The three entrypoints carry byte-identical copies of this function (a test compares them).
build_node_options() {
  local mb="${IMS_BUILD_MAX_OLD_SPACE_MB:-}" current="${NODE_OPTIONS:-}"
  if [[ -n "${mb}" ]]; then
    [[ "${mb}" =~ ^[1-9][0-9]{3,5}$ ]] || { echo "IMS_BUILD_MAX_OLD_SPACE_MB must be a whole number of megabytes between 1000 and 999999, not '${mb}'." >&2; return 1; }
    current="$(printf '%s' "${current}" | sed -E 's/(^| )--max-old-space-size[= ][^ ]*//g')"
    current="${current#"${current%%[![:space:]]*}"}"
  elif [[ "${current}" == *--max-old-space-size* ]]; then
    printf '%s' "${current}"
    return 0
  else
    mb=6144
  fi
  printf '%s' "${current:+${current} }--max-old-space-size=${mb}"
}

header "Preflight"

# Validated before the lock, the fence or the pull: a malformed override found at the build step
# is found after the pull. See build_node_options().
BUILD_NODE_OPTIONS="$(build_node_options)" || die "Nothing has been changed."

if ! $DRY_RUN; then
  acquire_cutover_lock
  # THE CRONTAB LOCK EXISTS BEFORE ANYTHING TOUCHES THE CRONTAB (o3d-p9dq). The adoption below is
  # the first thing that does, and on a host installed by a release that predates this protocol
  # there is no lock file yet — so this script prepares it exactly as scripts/install.sh does, from
  # the same function, rather than discovering it is missing at the point it needs it.
  prepare_crontab_lock
fi

# THE PORT IS RESOLVED HERE and is NOT yet fatal. It is resolved before the adoption below
# because predecessor_is_active() uses "something is still listening on it" as evidence when it
# decides whether an interrupted arming can be resumed without stopping anything; it is not
# fatal here because a refusal before that adoption abandons a fence this run is responsible
# for. Unresolvable leaves APP_PORT empty, which that probe already treats as "no such
# evidence", and the gate below is where it becomes a refusal (o3d-2sm1.5 r27, Codex HIGH).
resolve_app_port || true

# Adoption is the FIRST thing after the lock, before the pull and long before the
# build. A previous run that failed after the stop left this host in a state where a
# reboot, a Restart= policy or an operator can have the predecessor serving a
# half-migrated schema again; spending minutes building while that is true is exactly
# the window the deploy order exists to close. Re-stop, re-fence, verify, then carry on.
adopt_cron_fence() {
  # A MISSING `crontab` HERE IS WORSE THAN AT THE FENCE (o3d-p9dq, Codex r29 HIGH #2). This is the
  # adoption path: a backup file means a PREVIOUS run fenced this crontab and did not put it back.
  # Skipping on `command -v crontab` failing left that fence standing, un-re-verified, while this
  # run carried on into the migration. There is nothing to prove here — the backup IS the evidence
  # that a schedule exists — so the absence of the tool is fatal whenever the backup is present.
  if [[ ! -f "${CRON_BACKUP}" ]]; then
    info "No crontab backup from the previous run; its cron entries were never fenced."
    return 0
  fi
  if ! command -v crontab >/dev/null 2>&1; then
    die "A crontab backup from an interrupted run is at ${CRON_BACKUP}, so ${APP_USER}'s crontab was fenced and never restored — but \`crontab\` is not installed on this host, so it can be neither re-fenced nor put back. Restore it by hand once the client is available and re-run. NOTHING HAS BEEN MIGRATED."
  fi
  # The backup is the ORIGINAL crontab and must survive until this run finishes.
  CRON_FENCED=true
  # UNDER THE LOCK, and the read and the re-fence under the SAME hold: the question "are lines
  # active again?" and the answer "then comment them out" are one read-modify-write, and
  # with_crontab_lock is reentrant by refusal, so the nested fence_cron below runs on this hold
  # rather than deadlocking against it. This runs after the re-stop above but before the port has
  # been proved free, so the lock is doing real work here.
  local rc=0
  with_crontab_lock adopt_cron_fence_locked || rc=$?
  [[ "$rc" -eq 0 ]] || die \
    "The ${APP_USER} crontab could not be re-fenced under ${CRONTAB_LOCK_FILE} while adopting the previous run's fence. Refusing to continue with cron writers that may be live over a schema the previous run may have moved."
}

adopt_cron_fence_locked() {
  local current active
  # An unreadable crontab counts NO active lines, which reads as "still fenced" — and the run then
  # migrates over cron entries the previous run may have left live (o3d-p9dq, Codex r28).
  read_crontab_for "${APP_USER}" || {
    warn "The ${APP_USER} crontab could not be read while adopting the previous run's fence: ${CRONTAB_READ_REASON}"
    return 1
  }
  current="${CRONTAB_READ_TEXT}"
  active="$(printf '%s\n' "${current}" | grep -cE '^[[:space:]]*[^#[:space:]]' || true)"
  if [[ "${active}" -gt 0 ]]; then
    warn "${active} cron line(s) are active again; re-fencing them."
    fence_cron
  else
    success "Cron is still fenced; ${CRON_BACKUP} holds the original."
  fi
}

# ---------------------------------------------------------------------------
# IMPORTING THE LEGACY NAMESPACE (o3d-2sm1.5, Codex r9 HIGH).
#
# Before this round deploy.sh kept its cutover state under /var/lib/ims-deploy while
# install.sh and update.sh kept theirs under the application data directory. A host part-way
# through a cutover started by the OLD deploy.sh therefore has a standing fence at paths the
# shared namespace does not name — and a run that simply ignored them would take a fresh
# crontab backup over an already-fenced crontab, rewrite the shared drop-in and leave the
# previous marker orphaned. Exactly the failure the shared namespace exists to end.
#
# So each legacy artefact is MOVED into the canonical namespace before anything is adopted
# and long before any unit or crontab is touched, and it is moved durably: the content is
# republished through publish_durable_file(), so a crash mid-import leaves either the legacy
# copy or a complete canonical one.
#
# It never GUESSES. Both namespaces holding the same artefact means two runs were
# interrupted, and choosing between them would silently discard a crontab backup or a set of
# recorded grants nothing else can reconstruct.
import_legacy_file() {
  local legacy="$1" canonical="$2" what="$3" owner="${4:-}"
  [[ -e "$legacy" ]] || return 1
  if [[ -e "$canonical" ]]; then
    die "Two cutover namespaces both hold a ${what}: ${legacy} (the namespace deploy.sh used before o3d-2sm1.5) and ${canonical} (the shared one). Refusing to guess which fence is standing. Nothing has been stopped: read both, keep the one that describes the interrupted run, delete the other, and re-run."
  fi
  publish_durable_file "$canonical" < "$legacy" || die \
    "The ${what} at ${legacy} could not be published durably at ${canonical}, so this run cannot adopt the fence a previous run left standing. Nothing has been stopped and nothing has been migrated."
  [[ -z "$owner" ]] || chown "${owner}:${owner}" "$canonical" 2>/dev/null || true
  rm -f "$legacy"
  warn "Imported the ${what} into the shared cutover namespace: ${legacy} -> ${canonical}"
  return 0
}

import_legacy_cutover_state() {
  # FIRST, AND UNCONDITIONALLY (o3d-secops r20). The relocation of the marker out of the
  # application's own data directory is not a property of the /var/lib/ims-deploy namespace, and the
  # early return below is: a host that never used the old deploy.sh would otherwise never look.
  import_relocated_fence_marker
  [[ "$LEGACY_CUTOVER_STATE_DIR" != "$CUTOVER_STATE_DIR" ]] || return 0
  [[ -d "$LEGACY_CUTOVER_STATE_DIR" ]] || return 0
  ensure_cutover_state_dirs || die "Could not create ${CUTOVER_STATE_DIR}; the cutover namespace is unusable. Nothing has been stopped."
  local imported=false
  # THE CONNECTION-FENCE RECORD IS NOT IMPORTED (o3d-secops r23, Codex CRITICAL). It is reported
  # and left where it is; see warn_legacy_namespace_db_fence_state() in lib/cutover-namespace.sh.
  warn_legacy_namespace_db_fence_state
  if import_legacy_file "$LEGACY_CRON_BACKUP" "$CRON_BACKUP" "crontab backup"; then imported=true; fi
  # LAST, because the marker is what adoption keys on: until it is at the canonical path
  # nothing adopts anything, so a crash part-way through this import leaves a run that finds
  # no marker and stops nothing.
  if import_legacy_file "$LEGACY_FENCE_FILE" "$FENCE_FILE" "cutover marker"; then imported=true; fi
  if $imported; then
    warn "The state above was left by a checkout that predates the shared cutover namespace."
    warn "It is adopted below exactly as if this run had written it."
  fi
  rmdir "$LEGACY_CUTOVER_STATE_DIR" 2>/dev/null || true
  return 0
}

if $DRY_RUN; then
  if [[ -e "$LEGACY_FENCE_FILE" || -e "$LEGACY_CRON_BACKUP" || -e "$LEGACY_DB_FENCE_STATE" ]]; then
    echo -e "${YELLOW}[DRY]${RESET}   would import the crontab backup and the cutover marker under ${LEGACY_CUTOVER_STATE_DIR} into ${CUTOVER_STATE_DIR} before adopting them, and would REPORT rather than read any connection-fence record there (o3d-secops r23)"
  fi
  if [[ -e "${LEGACY_STATE_DIR_FENCE_FILE}" && ! -e "${FENCE_FILE}" ]]; then
    echo -e "${YELLOW}[DRY]${RESET}   would judge the entry at ${LEGACY_STATE_DIR_FENCE_FILE} through a descriptor and, only if it is a record this run may believe, move it to ${FENCE_FILE} before adopting it, clearing the old one once the drop-in names the new one"
  fi
else
  import_legacy_cutover_state
fi

if [[ -f "${FENCE_FILE}" ]]; then
  # AND IT IS A FENCE THIS RUN MAY BELIEVE (o3d-secops r20, Codex CRITICAL). Existence is not
  # provenance: every line below is acted on, so a marker that is not a regular file owned by this
  # run inside a directory only this run can write is refused rather than read.
  fence_marker_is_trustworthy || die "${FENCE_MARKER_REFUSAL} Refusing to adopt it as a cutover fence. Nothing has been stopped and nothing has been migrated: read ${FENCE_FILE} by hand, decide what the interrupted run actually did, remove it, and re-run."
  # WHAT PHASE DID THE RUN THAT LEFT THIS ACTUALLY REACH? (o3d-2sm1.5, Codex r8 HIGH)
  #
  # Adoption used to take the marker's mere EXISTENCE as proof that the old version had been
  # stopped: it raised FENCE_ARMED and immediately stopped the unit. But the marker is
  # written during ARMING, before the first stop — so a SIGKILL, an OOM kill or a power cut
  # between install_reboot_fence() and that stop left a healthy old version running against
  # an untouched schema, and THIS run then stopped it, for the whole length of a build, to
  # recover from a failure that had cost nothing.
  #
  # Three things must hold before that is treated as a resumable arming, and all three are
  # cheap: the marker says the phase was `arming`, it says the schema was never touched, and
  # the old version is still active right now. Any of them false and the run falls through to
  # the ordinary adoption below, which stops and re-fences exactly as before.
  ADOPTED_PHASE="$(marker_phase)"
  ADOPTED_SCHEMA_TOUCHED=false
  ADOPTED_MIGRATION_ATTEMPTED=false
  if grep -qE '^schema_touched=true$' "${FENCE_FILE}" 2>/dev/null; then
    ADOPTED_SCHEMA_TOUCHED=true
  fi
  if grep -qE '^migration_attempted=true$' "${FENCE_FILE}" 2>/dev/null; then
    ADOPTED_MIGRATION_ATTEMPTED=true
  fi
  # AN INCOMPLETE MARKER IS NOT A MARKER SAYING `false` (o3d-2sm1.5, Codex r9 HIGH).
  #
  # An unrecognised `phase=` was already read conservatively as `stopping`, but the two
  # flags were read INDEPENDENTLY and both defaulted to `false` when the line was missing —
  # so a marker truncated by the old in-place writer was adopted as "stopped, migrated
  # nothing", and the connection fence was RELEASED over a schema that may be half applied.
  # Missing is not false. It is unknown, and unknown is read the expensive way.
  if ! marker_is_complete; then
    warn "${FENCE_FILE} does not end with marker_complete=1, so it was never published in one"
    warn "piece: it is truncated, or was written by a version of this script older than the"
    warn "sentinel. Reading it the SAFE way — the schema may have moved and a migration may"
    warn "have been intended. This run re-migrates, re-checks drift and re-verifies before"
    warn "anything gets CONNECT back."
    ADOPTED_SCHEMA_TOUCHED=true
    ADOPTED_MIGRATION_ATTEMPTED=true
  fi

  if [[ "${ADOPTED_PHASE}" == "arming" ]] && ! $ADOPTED_SCHEMA_TOUCHED && predecessor_is_active; then
    warn "Adopting an INTERRUPTED ARMING — a previous run was killed before it stopped anything:"
    sed 's/^/         /' "${FENCE_FILE}"
    warn "The marker says phase=arming and schema_touched=false, and ${RESUME_EVIDENCE}."
    warn "Nothing was stopped, so nothing is recovered by stopping it now. This run undoes the"
    warn "reversible state that run had created and RESUMES from here, before the build, with"
    warn "the old version still serving the schema it was built against."
    if $DRY_RUN; then
      echo -e "${YELLOW}[DRY]${RESET}   would restore the ${APP_USER} crontab from ${CRON_BACKUP}, remove the"
      echo -e "${YELLOW}[DRY]${RESET}   reboot-fence drop-in and marker, and continue WITHOUT stopping anything"
    else
      resume_from_interrupted_arming
    fi
  else
    warn "Adopting an existing fence — a previous run stopped here:"
    sed 's/^/         /' "${FENCE_FILE}"

    FENCE_ARMED=true
    # Read ONCE, above, and read conservatively there: a second independent grep is how the
    # missing-line-means-false defect got in. (`if`, not `&&`: under errexit a bare
    # `$flag && VAR=true` exits the script the moment the flag is false.)
    if $ADOPTED_MIGRATION_ATTEMPTED; then
      FENCE_MASK=true
    fi
    # Carried forward so a failure of THIS run does not release a fence its predecessor
    # was right to leave standing.
    if $ADOPTED_SCHEMA_TOUCHED; then
      SCHEMA_TOUCHED=true
    fi

    if $DRY_RUN; then
      echo -e "${YELLOW}[DRY]${RESET}   would re-stop ${SERVICE_UNIT}, re-establish and verify the reboot fence,"
      echo -e "${YELLOW}[DRY]${RESET}   confirm the cron fence, and adopt or release the standing connection fence"
    else
      info "Re-stopping ${SERVICE_UNIT} before anything else — it may have been started since."
      systemctl stop "${SERVICE_UNIT}" >/dev/null 2>&1 || true
      install_reboot_fence "adopted at $(date -Iseconds)" \
        || die "Could not re-establish the reboot fence. Refusing to continue: a reboot could start the old version against a migrated schema."
      adopt_cron_fence
      # BOTH BRANCHES BELOW NEED TO KNOW WHICH DATABASE (o3d-2sm1.5 r29, Codex HIGH). The hold
      # path re-applies the revoke and the release path grants CONNECT back; each is told the
      # host, port, role and database or it does nothing. ${APP_DIR}/.env is the ordinary source
      # and is application-owned, so when it is gone the identity comes from the root-owned
      # record the run that raised this fence wrote. adopt_db_connections() asks again for
      # itself; this call is what puts the release branch on the same footing.
      DB_FENCE_ADOPTING=true
      adoption_identity_rc=0
      require_adoption_identity || adoption_identity_rc=$?
      # A MISMATCH IS FATAL HERE TOO, AND IT IS THE BRANCH BELOW THAT MAKES IT SO. The release
      # arm hands the four values to `--release`, which GRANTS CONNECT from the state file's
      # record; aimed at a database that fence was never raised on, that is a grant nobody asked
      # for on one database and an abandoned fence on another.
      refuse_adoption_identity_mismatch "${adoption_identity_rc}"
      if [[ "${adoption_identity_rc}" -ne 0 ]]; then
        warn "Neither ${APP_DIR}/.env nor ${DB_FENCE_IDENTITY_FILE} identifies the fence being adopted: ${DB_FENCE_RECOVERY_REASON}"
      fi
      if $SCHEMA_TOUCHED; then
        # HELD, not released: the previous run had started migrating, so the schema is in
        # an unknown state and the application must not reach it — not during this rebuild
        # and not if this run fails too. Everything below that needs the database goes
        # through DEPLOY_ADMIN_DATABASE_URL, the build included.
        adopt_db_connections
      else
        # Nothing had moved, so release: the window is re-fenced at drain-verify anyway,
        # and releasing here proves the release path works before the migration needs it.
        release_db_connections \
          || die "A connection fence from the previous run could not be released; fix that before re-running."
        # RELEASED, so there is no longer a standing fence to protect the record of. The fence
        # this run raises at drain-verify is a NEW one and must publish its own record.
        DB_FENCE_ADOPTING=false
      fi
    fi
    warn "Fence adopted. Continuing; every step is idempotent."
  fi
fi

# ---------------------------------------------------------------------------
# THE LAYOUT GATE — THE OTHER REFUSAL THAT USED TO ABANDON A FENCE (o3d-2sm1.5 r28, Codex HIGH).
#
# The shape of ${APP_DIR} and ${APP_DIR}/.env was read during initialisation and NOTHING was
# decided by it there. This is where it is decided, and it is decided here for the same reason the
# port is: the file is application-owned, and a refusal taken before the adoption hands the
# application account the power to make a recovery run walk away from a fence it left standing.
#
# Everything the adoption promises has already happened by this line — see the port gate below,
# which states the three conditions in full — so this refusal leaves the box in the state its own
# message describes, and a re-run adopts the same fence again.
if [[ -n "${APP_LAYOUT_REASON}" ]]; then
  die "This run cannot read the application's own configuration: ${APP_LAYOUT_REASON}. Everything below it needs that file — the connection identity the fence is aimed at, the privileged connection the recovery runs through, and the build Next reads it for — so there is nothing this run can safely do next. Run install.sh, or restore the file from its backup, and re-run. NOTHING NEW HAS BEEN STOPPED, FENCED OR MIGRATED BY THIS RUN: no code has been pulled, nothing has been built and the schema has not moved. If a previous run left a fence standing it has just been ADOPTED above — the service was re-stopped, both fences were re-established and verified, and the connection fence was held or released on the marker's own record — so this box is in the state that adoption left it in and not in an abandoned one."
fi

# ---------------------------------------------------------------------------
# THE PORT GATE — AFTER THE FENCE IS ADOPTED, BEFORE ANYTHING NEW IS TOUCHED
# (o3d-2sm1.5 r27, Codex HIGH).
#
# r26 refused a malformed port at the top of the script, during top-level initialisation. That is
# before the EXIT trap is installed, before the cutover lock is acquired and before the block
# above adopts an existing marker — so its "Nothing has been stopped and nothing has been
# migrated" was only true of an ORDINARY run. On a RECOVERY run a predecessor may already have
# stopped the service, or already begun migrating, and re-stopping it, re-establishing the reboot
# fence, confirming the cron fence and adopting or releasing the connection fence is precisely
# what this run exists to do. Refusing before all that abandoned the fence instead of adopting
# it — prolonging an outage, or leaving a failed re-fence unrepaired, on the strength of a value
# in a file the application can write.
#
# So the refusal is HERE. Refusing safely means refusing at a point where the refusal leaves the
# system CONSISTENT, and this is that point:
#
#   the cutover lock is held, so no second run is doing any of this concurrently;
#   an existing marker has been adopted in full — either the service was re-stopped and both
#     fences re-established and verified, or an interrupted arming was completely unwound and the
#     old version is still serving what it was built against;
#   and NOTHING NEW has been pulled, built, stopped, fenced or migrated by this run.
#
# Everything that costs something is still ahead. The exit trap is installed and knows which
# phase this is, so a die here is torn down or left standing by the same machinery as any other.
if [[ -z "${APP_PORT}" ]]; then
  die "This run cannot establish which port ${SERVICE_UNIT} listens on, so it has no address to poll: ${APP_PORT_REASON}. That port is what decides whether the new build answered, and therefore whether this update is allowed past its point of no return, so it is not guessed at. ${APP_DIR}/.env is not an answer to it: the application can write that file and nothing in it starts the service. Pin the port in the unit's ExecStart= (an --port <port> flag) or state it on the invocation (IMS_APP_PORT=<port>), and re-run. NOTHING NEW HAS BEEN STOPPED, FENCED OR MIGRATED BY THIS RUN: no code has been pulled, nothing has been built and the schema has not moved. If a previous run left a fence standing it has just been ADOPTED above — re-stopped, re-fenced and verified, or unwound if it had stopped nothing — so this box is in the state the message above describes, and a re-run adopts it again."
fi

# AND ${APP_DIR}/.env's OWN CLAIM IS CHECKED AGAINST IT, never used instead of it. install.sh
# writes APP_PORT into that file beside the unit it generates from the same value, so the two are
# meant to say the same thing. When they do not, one of them is what the service binds and the
# other is what the next person to read the file will believe — and this script has no business
# picking a winner between a root-owned unit and an application-owned file. It refuses, and it
# refuses at the same safe point, for the same reason.
if [[ -n "${ENV_FILE_APP_PORT}" ]] && ! valid_tcp_port "${ENV_FILE_APP_PORT}"; then
  die "APP_PORT in ${APP_DIR}/.env is not a TCP port: '${ENV_FILE_APP_PORT}'. It is read the way dotenv reads it (quotes and trailing comment removed, last definition wins), and while it is no longer what this run polls — ${SERVICE_UNIT} listens on ${APP_PORT}, from ${APP_PORT_SOURCE} — a record of that port which is not a port is a record that will mislead whoever reads it next. Fix the line or delete it, and re-run. NOTHING NEW HAS BEEN STOPPED, FENCED OR MIGRATED BY THIS RUN, and any fence a previous run left standing has just been adopted above."
fi
if [[ -n "${ENV_FILE_APP_PORT}" && "${ENV_FILE_APP_PORT}" != "${APP_PORT}" ]]; then
  die "${APP_DIR}/.env says APP_PORT=${ENV_FILE_APP_PORT} and ${SERVICE_UNIT} listens on ${APP_PORT}, from ${APP_PORT_SOURCE}. Those are two records of one fact and they have drifted apart. The unit is what starts the service, so ${APP_PORT} is what this run would poll — but a deployment whose own configuration file names a different port is one where the next change is made against the wrong number, and choosing a winner silently is how that happens. Make them agree (or delete the APP_PORT line, which decides nothing) and re-run. NOTHING NEW HAS BEEN STOPPED, FENCED OR MIGRATED BY THIS RUN, and any fence a previous run left standing has just been adopted above."
fi

info "Health checks will poll port ${APP_PORT}, from ${APP_PORT_SOURCE}."

# THE BACKUP DIRECTORY IS ASKED ABOUT NOW, while nothing has been stopped. The authoritative check is
# still the one at the dump (open_root_owned_ancestry(), whose descriptor is what the dump, the
# publication and the prune are aimed at); this is an EARLY REFUSAL so an operator whose
# IMS_BACKUP_DIR fails the rule is told before the service is down, not after. It is the same walk
# in read-only "check" mode: it creates no directory, so it is also safe under --dry-run, which is
# where an operator most wants it.
check_root_owned_ancestry "${BACKUP_DIR}" "the backup directory (IMS_BACKUP_DIR)" || die \
  "The pre-update database dump would have nowhere it may be written: ${IMS_ROOT_ANCESTRY_REASON} NOTHING NEW HAS BEEN STOPPED, FENCED OR MIGRATED BY THIS RUN: no code has been pulled, nothing has been built and the schema has not moved. If a previous run left a fence standing it has just been ADOPTED above. Point IMS_BACKUP_DIR at a directory whose every component from / downwards is a real directory owned by root and writable by nobody else, or unset it and take the default /var/backups/${APP_NAME}; see docs/installation.md, 'Where the pre-update dump may go'."
if ! $NO_GIT; then
  header "Pulling latest code from git"

  if [[ -d "${APP_DIR}/.git" ]]; then
    CURRENT_COMMIT="$(run_git_as_user "${APP_USER}" git -C "${APP_DIR}" rev-parse HEAD)"
    CURRENT_BRANCH="$(run_git_as_user "${APP_USER}" git -C "${APP_DIR}" rev-parse --abbrev-ref HEAD)"
    info "Current commit: ${CURRENT_COMMIT:0:8}"

    run run_git_as_user "${APP_USER}" git -C "${APP_DIR}" fetch origin
    run run_git_as_user "${APP_USER}" git -C "${APP_DIR}" reset --hard "origin/${CURRENT_BRANCH}"

    NEW_COMMIT="$(run_git_as_user "${APP_USER}" git -C "${APP_DIR}" rev-parse HEAD)"
    info "Updated to:     ${NEW_COMMIT:0:8}"

    if [[ "$CURRENT_COMMIT" == "$NEW_COMMIT" ]]; then
      warn "Already up to date. Continuing anyway (migrations/restart may still be needed)."
    else
      echo ""
      info "Changes in this update:"
      run_git_as_user "${APP_USER}" git -C "${APP_DIR}" log \
        --oneline --max-count 20 "${CURRENT_COMMIT}..${NEW_COMMIT}"
    fi
  elif $DRY_RUN; then
    [[ -n "${GIT_REPO_URL:-}" ]] || echo -e "${YELLOW}[DRY]${RESET}   a real run would STOP here: there is no checkout and no GIT_REPO_URL to clone from"
    GIT_BRANCH="${GIT_BRANCH:-main}"
    CURRENT_COMMIT="none"
    # A DRY RUN WRITES NOTHING, AND THIS BRANCH IS ALL WRITES (Codex review of the dry-run banner).
    # It makes a directory, clones into it, mirrors the clone over ${APP_DIR} with deletion, copies .git
    # in and re-owns the whole tree. Unguarded, a root dry run on an installation without a .git
    # directory replaced and deleted installed files, and the exit trap then told the operator
    # nothing had been written.
    NEW_COMMIT="not-fetched-in-a-dry-run"
    echo -e "${YELLOW}[DRY]${RESET}   would clone ${GIT_REPO_URL} (${GIT_BRANCH}) into a temporary directory as ${APP_USER},"
    echo -e "${YELLOW}[DRY]${RESET}   mirror it over ${APP_DIR} with deletion (sparing .git, .deploy-meta, node_modules, .next, .env,"
    echo -e "${YELLOW}[DRY]${RESET}   .env.local, backups, uploads, public/uploads), copy its .git in, and re-own ${APP_DIR} to ${APP_USER}"
  else
    [[ -n "${GIT_REPO_URL:-}" ]] || die "No git checkout and no GIT_REPO_URL in ${DEPLOY_META_SOURCE:-${IMS_DRIVER_DEPLOY_META} or ${DEPLOY_META_FILE}}. Use --no-git to skip."
    GIT_BRANCH="${GIT_BRANCH:-main}"

    CURRENT_COMMIT="none"
    TMP_CLONE_DIR="$(mktemp -d -t ims-update.XXXXXX)"
    TMP_CLONE_WORKTREE="${TMP_CLONE_DIR}/repo"
    chown "${APP_USER}:${APP_USER}" "${TMP_CLONE_DIR}"

    info "Cloning ${GIT_REPO_URL} (${GIT_BRANCH}) into a temporary worktree..."
    # `--` before the URL: GIT_REPO_URL comes out of the application-owned .deploy-meta, and a
    # value beginning with `-` would otherwise be parsed by git as an OPTION rather than a
    # repository (`--upload-pack=…` runs a command). The clone already runs AS THE APPLICATION
    # USER, so that was never a privilege crossing — this keeps it from being a surprise either.
    run_git_as_user "${APP_USER}" git clone --branch "${GIT_BRANCH}" --depth 1 \
      -- "${GIT_REPO_URL}" "${TMP_CLONE_WORKTREE}"
    NEW_COMMIT="$(run_git_as_user "${APP_USER}" git -C "${TMP_CLONE_WORKTREE}" rev-parse HEAD)"
    info "Fetched commit: ${NEW_COMMIT:0:8}"

    privileged_spare_running_tree "${APP_DIR}" "the application directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    rsync -a --delete \
      --exclude='.git' \
      --exclude='.deploy-meta' \
      --exclude='node_modules' \
      --exclude='.next' \
      --exclude='.env' \
      --exclude='.env.local' \
      --exclude='backups' \
      --exclude='uploads' \
      --exclude='public/uploads' \
      "${TMP_CLONE_WORKTREE%/}/" "${APP_DIR}/"
    # THE GIT METADATA GOES INTO A DIRECTORY THIS RUN CREATED AND PINNED (o3d-ov60). It was
    # `rm -rf "${APP_DIR}/.git"` and then `cp -a … "${APP_DIR}/.git"`, and the `rm` is what opened
    # it: it removes a symlink without following it, and leaves the NAME free for ${APP_USER} —
    # who owns ${APP_DIR} — to re-create as a link to a directory of their choosing before the
    # root-side `cp` runs. o3d-czpy built copy_tree_into_new_dir() for exactly this and gave it
    # install.sh's two clone paths; this one, which does the identical thing in the identical
    # place, was left on the raw pair. See the prose above the helper in
    # scripts/lib/cutover-namespace.sh for what the `mkdir`, the `cd` and the `..` check buy.
    privileged_spare_running_tree "${APP_DIR}/.git" "the application git directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    copy_tree_into_new_dir "${TMP_CLONE_WORKTREE}/.git" "${APP_DIR}/.git"
    privileged_spare_running_tree "${APP_DIR}" "the application directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    chown_app_root_tree "${APP_DIR}" "${APP_USER}" "the application directory" || die "The ownership of ${APP_DIR} could not be set; the reason is above."
    rm -rf "${TMP_CLONE_DIR}"
    success "Repository synced into existing app directory."
  fi
fi

# THE NODE MAJOR THIS HOST RUNS MAY NOT BE BELOW THE ONE package.json "engines" ASKS FOR.
#
# CI exercises only the engines major, and `npm ci` does not enforce engines (.npmrc does not set
# engine-strict, and the warning is easy to miss), so without this a release that uses an API newer
# than the host's Node deploys cleanly and fails at runtime. It reads the major from the
# `>=N` form of engines.node in the tree about to be built, compares it with the running Node, and
# REFUSES while nothing has been stopped, built or migrated. An engines range in any other form
# is not evaluated here (it is left to npm). Both entrypoints carry this function.
node_engine_preflight() {
  local pkg="$1" want have
  [[ -r "${pkg}" ]] || return 0
  want="$(sed -n '/"engines"[[:space:]]*:/,/}/s/.*"node"[[:space:]]*:[[:space:]]*">=[[:space:]]*v\{0,1\}\([0-9][0-9]*\).*/\1/p' "${pkg}" | head -n 1)" || want=""
  [[ -n "${want}" ]] || return 0
  have="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)" || have=""
  if [[ ! "${have}" =~ ^[0-9]+$ ]]; then
    die "Cannot determine the installed Node version (\`node\` is missing or failed), and ${pkg} requires Node ${want} or newer. Install Node ${want}+ and re-run. NOTHING HAS BEEN STOPPED, BUILT OR MIGRATED BY THIS RUN."
  fi
  if (( have < want )); then
    die "This host runs Node ${have} and ${pkg} requires Node ${want} or newer (engines.node). Upgrade Node first (NodeSource setup_${want}.x, then upgrade the nodejs package), run npm ci as the application user, and re-run. NOTHING HAS BEEN STOPPED, BUILT OR MIGRATED BY THIS RUN."
  fi
}

# After the pull, because the engines that matter are the ones in the code about to be built; before the
# build, the stop and the migration.
node_engine_preflight "${APP_DIR}/package.json"

# ---------------------------------------------------------------------------
# @deploy-phase: build
#
# FIRST, while the old version is still up and still serving the schema it was
# written against. This is the long step, and running it after the migration — which
# is what this script used to do — is precisely what left the predecessor writing
# into a schema it had never heard of for minutes at a time.
# ---------------------------------------------------------------------------
CURRENT_STEP="build"
if ! $SKIP_BUILD; then
  header "Installing dependencies and building (old version still serving)"

  run run_as_user "${APP_USER}" npm ci --include=dev --prefix "${APP_DIR}"
  # npm 11 (Node 26) skips a dependency's install script that package.json's allowScripts does not
  # cover (o3d-0yepo). Without the Prisma schema engine the migration below fails AFTER the stop.
  if ! $DRY_RUN && ! compgen -G "${APP_DIR}/node_modules/@prisma/engines/schema-engine-*" >/dev/null; then
    die "npm ci finished but the Prisma schema engine is not in ${APP_DIR}/node_modules/@prisma/engines: its lifecycle script did not run (npm 11 skips scripts package.json's allowScripts does not cover). Nothing has been stopped and nothing has been migrated. Check allowScripts in package.json, then run as ${APP_USER}: npm rebuild --foreground-scripts @prisma/engines prisma esbuild unrs-resolver ssh2"
  fi
  success "Dependencies updated."
fi

cd "${APP_DIR}"

header "Generating Prisma client"
prisma_generate_rc=0
run run_as_user_db \
  npx prisma generate --schema "${APP_DIR}/prisma/schema.prisma" || prisma_generate_rc=$?
# A BUILD IS A DATABASE CONSUMER TOO, ON THE RECOVERY PATH (o3d-secops r33, Codex HIGH 1). On an
# ordinary run this is a no-op: no fence is standing yet, so pin_migration_window() returns at once.
# On a run that ADOPTED a standing fence it is not -- the migration URL is live by then, the sampler
# is armed, and this step reaches the database through the same movable string as everything below.
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The Prisma client generation"
[[ "${prisma_generate_rc}" -eq 0 ]] || die "prisma generate exited ${prisma_generate_rc} — see above. Nothing has been stopped and nothing has been migrated."
success "Prisma client generated."

# THE DATABASE MUST BE UTF8 (o3d-rb9l4). A SQL_ASCII database (created from a SQL_ASCII template1)
# makes normalize(..., NFC) fail, which the CRM identity key relies on. This WARNS and never
# refuses on the answer: an installation that already runs on such a database is live data, and
# refusing would strand it. scripts/db-encoding-check.mjs therefore exits 0 whatever it finds and
# prints a verdict (UTF8, NOT_UTF8 <encoding>, UNKNOWN <why>); a non-zero exit means the probe
# itself broke, and that is fatal like any other consumer's failure.
db_encoding_rc=0
db_encoding_out=""
if $DRY_RUN; then
  echo -e "${YELLOW}[DRY]${RESET}   would check that the database is UTF8 (scripts/db-encoding-check.mjs) and warn if it is not"
else
  db_encoding_out="$(run_as_user_db node "${APP_DIR}/scripts/db-encoding-check.mjs" 2>&1)" || db_encoding_rc=$?
fi
pin_migration_window "The database encoding check"
[[ "${db_encoding_rc}" -eq 0 ]] || die "The database encoding check exited ${db_encoding_rc}: ${db_encoding_out}. Nothing has been stopped and nothing has been migrated."
case "${db_encoding_out}" in
  UTF8) success "The database is UTF8." ;;
  NOT_UTF8\ *) warn "THE DATABASE IS ENCODED ${db_encoding_out#NOT_UTF8 }, NOT UTF8. Migrations that normalise text (the CRM identity key uses normalize(..., NFC)) fail on a non-UTF8 database. This run goes on; see docs/installation.md, 'Database encoding' for the dump-and-restore into a UTF8 database." ;;
  ?*) warn "The database encoding could not be checked (${db_encoding_out}); expecting UTF8, see docs/installation.md, 'Database encoding'." ;;
esac

if ! $SKIP_BUILD; then
  header "Building the application"
  # DATABASE_URL is passed explicitly (Next.js does not override an inherited value with
  # the one in .env) so that a rebuild during a recovery which is HOLDING the connection
  # fence goes through the admin connection. On a normal run MIGRATION_DATABASE_URL IS
  # DATABASE_URL and this changes nothing; under a held fence, without it, anything the
  # build touches in the database fails with "permission denied for database" — the fence
  # working as intended, presenting as a build error.
  build_rc=0
  NODE_OPTIONS="${BUILD_NODE_OPTIONS}" run run_as_user_db \
    npm run build --prefix "${APP_DIR}" || build_rc=$?
  # Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
  pin_migration_window "The build"
  [[ "${build_rc}" -eq 0 ]] || die "Build failed — see above. Nothing has been stopped and nothing has been migrated."
  success "Build complete."
fi

# ---------------------------------------------------------------------------
# @deploy-phase: validate
#
# Everything that can reject this release must reject it HERE, while the old version
# is still up and the schema is untouched. A failure below this line costs an outage;
# a failure above it costs nothing.
# ---------------------------------------------------------------------------
CURRENT_STEP="validate"
header "Validating the artefact"

if ! $SKIP_BUILD && ! $DRY_RUN; then
  [[ -f "${APP_DIR}/.next/BUILD_ID" ]] || die ".next/BUILD_ID missing after build — refusing to stop a working server for an artefact that is not there."
  info "New BUILD_ID: $(cat "${APP_DIR}/.next/BUILD_ID")"
fi

# Said HERE, while nothing has been stopped, because the post-migration hook can only
# report a coverage gap once the schema has already moved.
VERIFY_COUNT=$(find "${APP_DIR}/prisma/migrations" -mindepth 2 -maxdepth 2 -name 'verify.sql' -type f 2>/dev/null | wc -l)
REQUIRED_COUNT=$(grep -cE '^[[:space:]]*[^#[:space:]]' "${APP_DIR}/prisma/migrations/verification-required.txt" 2>/dev/null || true)
info "Migrations declaring a post-migration verification: ${VERIFY_COUNT}"
info "Migrations required to declare one: ${REQUIRED_COUNT:-0}"
if [[ "${VERIFY_COUNT}" -eq 0 ]]; then
  warn "No migration in this tree declares a verification check: the post-migration hook"
  warn "will execute nothing. A pass from it will mean nothing was checked."
fi

# AN EFFECTIVE FENCE IS MANDATORY FOR A MIGRATION, and the cheapest half of that answer is
# knowable here — before the stop, while a refusal costs nothing rather than an outage.
#
# A SNAPSHOT AN EARLIER RUN LEFT BEHIND IS CLEARED HERE, BEFORE ANYTHING ASKS THE BUS
# (o3d-2sm1.5 r23). Every exit path removes the binding, but a SIGKILL has no exit path, and a
# drop-in surviving from a run that died would be a second definition of DATABASE_URL that
# env_file_is_sole_database_url_source() refuses on sight — correctly, since this run did not
# write it and has no idea what is in it. Clearing it is safe at this point: nothing has been
# stopped, and removing a drop-in changes no running process's environment.
$DRY_RUN || remove_db_identity_snapshot
require_fenceable_database
success "Artefact validated."

# ---------------------------------------------------------------------------
# @deploy-phase: fence-writers
# ---------------------------------------------------------------------------
CURRENT_STEP="fence-writers"
header "Stopping and draining every writer"

# BEFORE the stop, and before the migration: a fence that is only installed on the way
# out does not exist for a run that is killed rather than exiting. Installing it here
# also means a failure to install it costs nothing — the old version is still up, the
# schema has not moved, and FENCE_ARMED is still false, so the failure banner does not
# claim an outage that has not happened.
FENCE_MASK=true

# PHASE `arming`. Everything between here and the stop is reversible, and the exit trap
# reverses it: it restores the crontab and removes the drop-in and marker this run wrote,
# WITHOUT stopping anything.
CUTOVER_ARMING=true

install_reboot_fence "cutover started $(date -Iseconds)" \
  || die "Refusing to stop the old version without a verified reboot fence: a reboot mid-migration would start it again against a migrated schema."

# THE CRON FENCE USED TO BE HERE, AND THAT WAS THE RACE (o3d-p9dq, Codex r26 HIGH).
#
# `fence_cron` snapshots the crontab, backs the snapshot up verbatim and replaces the crontab with
# a commented-out copy. Run at this point the old version is still serving, and six server actions
# can start a reconciliation from a browser at any moment — so a schedule an operator saved between
# the snapshot and the replacement went into a crontab this run was about to overwrite, and the
# verbatim backup restored later did not contain it. The database and the UI went on reporting the
# job enabled and nothing was scheduled to run it.
#
# ADDING THE FLOCK HERE WOULD NOT HAVE CLOSED IT. On the rollout that introduces the lock the old
# version was built before the lock existed: it excludes itself with a PostgreSQL advisory lock, or
# with nothing, and an flock taken here would have serialized this script against no one. The
# exclusion that reaches a process built before this protocol is that it is not running.
#
# So the fence has moved below the stop and the port-free proof. What stays here is the REBOOT
# fence, which must be installed before anything is stopped because a fence installed on the way out
# does not exist for a run that is killed.

# PHASE `stopping`. THIS is where the fence is armed, and not one line earlier: from the next
# statement on, something has been asked to stop and nothing may start it again. Every failure
# before this point takes the reversible branch in the trap (o3d-2sm1.5, Codex r7 HIGH).
FENCE_ARMED=true
# ...and the transition is on disk before `systemctl stop` runs, not after it.
if $DRY_RUN; then
  echo -e "${YELLOW}[DRY]${RESET}   would record phase=stopping in ${FENCE_FILE} and flush it BEFORE anything is stopped"
else
  persist_stop_requested
fi

info "Stopping ${SERVICE_UNIT}"
run systemctl stop "${SERVICE_UNIT}"
success "Service stopped."

# ...AND NOTHING IS BINDING THE PORT ANY MORE (o3d-p9dq). `systemctl stop` returning says the unit's
# processes are gone; it says nothing about a listener that was never the unit's. install.sh and
# deploy.sh have both refused to migrate past a bound port for several rounds and this script did
# not, which mattered the moment the cron fence moved below the stop: "nothing is serving" is the
# premise the fence now rests on, so it is established rather than assumed.
# SAID IS NOT ENOUGH; IT IS PROVED OR THE RUN STOPS (o3d-p9dq, Codex r27 HIGH #3).
#
# The previous round made this block SAY which claim it was making when `ss` was missing — and then
# fenced the crontab and migrated anyway. A warning is not an exclusion. Worse, the `ss … | grep -q`
# pipeline read an `ss` that EXITED NON-ZERO exactly as it read an `ss` that found nothing: the
# pipeline yielded no output, the grep failed to match, and a question nobody could answer was
# recorded as the answer "nobody is there". This is the shape this branch has closed at the
# responder attribution, at the listener census and at the marker sentinel; it does not get to stay
# open at the one proof the cron fence now depends on.
#
# require_port_drained captures the census and validates it SEPARATELY from the empty-listener
# test. An unresolved port, a missing `ss`, a non-zero `ss` and an `ss` that prints nothing at all
# are each fatal, here, before the fence and long before the migration.
if $DRY_RUN; then
  echo -e "${YELLOW}[DRY]${RESET}   would PROVE :${APP_PORT:-<unresolved>} is free before fencing the crontab"
else
  require_port_drained "${APP_PORT:-}" || die \
    "The drain could not be PROVED before fencing the cron writers and migrating: ${PORT_DRAIN_REASON}. Since the cron fence moved below the stop, \"nothing is serving\" is the premise it rests on — ${SERVICE_UNIT} having stopped says the unit's processes are gone and says nothing about a listener that was never the unit's, and the exclusion that reaches a predecessor built before the shared lock is that it is not running. Install iproute2, or stop whatever still holds the port, and re-run. NOTHING HAS BEEN MIGRATED."
  success "Nothing is listening on :${APP_PORT} any more, and the census that says so ran."
fi

# ---------------------------------------------------------------------------
# AND ONLY NOW ARE THE CRON WRITERS FENCED (o3d-p9dq, Codex r26 HIGH).
#
# Nothing is serving: the unit is stopped and :${APP_PORT} has just been proved free. That is what
# makes the snapshot inside fence_cron safe against an OLD build, which no lock of ours can reach.
# fence_cron additionally holds the shared crontab flock across its own `crontab -l` and
# `crontab -`, which is what makes it safe against everything that comes after.
#
# STILL BEFORE THE DATABASE PROBE BELOW: a cron tick that opens a connection is exactly what
# check-db-writers.mjs is about to refuse.
# ---------------------------------------------------------------------------
CURRENT_STEP="fence-cron"
header "Fencing the cron writers"
fence_cron

# ---------------------------------------------------------------------------
# @deploy-phase: drain-verify
#
# "Drained" means STOPPED, not idle, and the database is the only authority on that.
# An enumeration of writers is a guess about the box; pg_stat_activity is the answer.
#
# Two steps, in this order. The FENCE shuts the door — new application connections are
# refused for the rest of the window — and only then does the PROBE assert the room is
# empty. Probing alone is a snapshot: check-db-writers closes its connection, and the
# dump and the migration open theirs afterwards, with nothing holding the gap.
# ---------------------------------------------------------------------------
CURRENT_STEP="drain-verify"
header "Proving the writers are gone"

fence_db_connections

if $DRY_RUN; then
  echo -e "${YELLOW}[DRY]${RESET}   would run: node scripts/check-db-writers.mjs"
else
  drain_probe_rc=0
  run_as_user_db \
    node "${APP_DIR}/scripts/check-db-writers.mjs" \
    || drain_probe_rc=$?
  # Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
  pin_migration_window "The drain probe"
  [[ "${drain_probe_rc}" -eq 0 ]] || die "Another client is still connected to the database. Stop it and re-run; nothing has been migrated."
  success "No other client backends on the database."
fi

# ---------------------------------------------------------------------------
# @deploy-phase: migrate
#
# Nothing is serving. This is the only moment at which the schema may move — and it
# is also the only moment at which a backup is an exact restore point, which is why
# the pre-update dump is taken HERE rather than before the build. It costs downtime;
# a dump taken minutes earlier costs the writes made in between.
# ---------------------------------------------------------------------------
CURRENT_STEP="migrate"
header "Pre-migration database backup (nothing is serving)"

# BACKUP_FILE is the name the failure banner offers as the restore point, so it is set
# ONLY once pg_dump has actually finished. The dump runs to a `.part` file first: a
# truncated dump is not a restore point, and naming one as though it were is worse than
# admitting there is none.
#
# THE BASENAME IS ITS OWN VARIABLE (o3d-noka). ${BACKUP_TARGET} is now a string for the OPERATOR —
# the banner, the log line and ${BACKUP_FILE} — and nothing below resolves it. What the writes are
# aimed at is ONE COMPONENT under a descriptor; see the block below.
BACKUP_BASENAME="pre-update-$(date +%Y%m%d-%H%M%S).sql.gz"
BACKUP_TARGET="${BACKUP_DIR}/${BACKUP_BASENAME}"
if $DRY_RUN; then
  echo -e "${YELLOW}[DRY]${RESET}   would pg_dump to ${BACKUP_TARGET}"
else
  # ---------------------------------------------------------------------------
  # THE OVERRIDE IS CONSTRAINED, AND THAT IS WHAT DISSOLVED THIS WHOLE SITE (o3d-noka, closing
  # o3d-ov60 site 5). Three rounds tried to make a root-side `pg_dump` safe INSIDE a directory
  # ${APP_USER} may own, and each closed its finding by opening a worse one. The record stays here,
  # at the site, so the next reader does not re-attempt any of the three — and so that nobody
  # mistakes the shape below for a fourth attempt at the same thing.
  #
  #   r1  replaced `mkdir -p "${BACKUP_DIR}"` with the symlink-proof walk — through
  #       mkdir_service_subdir(), THE TWIN THAT RESTORES THE WORKING DIRECTORY. The dump, the
  #       publication `mv` and the `rm --` prune then each re-resolved ${BACKUP_DIR} by name. A
  #       directory proved at one instant and operated through its name three times afterwards is
  #       proved for none of the three: the guard was not wrong, it was SPENT.
  #
  #   r2  kept the walk's result (enter_service_subdir() ends INSIDE the directory, `exec {FD}<.`
  #       pins that) and created the partial with `set -C`. `set -C` is open(O_CREAT|O_EXCL) only
  #       until that open FAILS: on EEXIST bash stats the name and, for anything that is not a
  #       REGULAR file, re-opens WITHOUT O_EXCL — POSIX requires it, so `> /dev/null` keeps working
  #       under `noclobber`. So the one type it lets through is the one type whose open(2) BLOCKS.
  #       A named pipe planted at the predictable `.part` name wedged root's `gzip >` waiting for a
  #       reader that never comes, with the service stopped, cron stopped and the database
  #       connections fenced — and a hang, unlike a refusal, does not unwind.
  #
  #   r3  removed the hang by naming `O_EXCL|O_NONBLOCK` somewhere a shell can name them: a node
  #       helper, scripts/lib/write-new-file.mjs, resolved from ${IMS_SCRIPT_LIB_DIR}. THAT TURNED
  #       A DENIAL OF SERVICE INTO ARBITRARY CODE EXECUTION AS ROOT, and it is why no program is
  #       named anywhere in this block. The documented update is `cd /opt/one-two-inventory` and
  #       then `bash scripts/update.sh`; install.sh and the clone path a few hundred lines above
  #       both `chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"`, so that checkout — and everything
  #       a helper would be resolved out of — belongs to the service account. AND "PIN THE HELPER"
  #       IS NOT THE ANSWER: it moves the boundary rather than establishing one, because the pin
  #       would be computed by a script read from the same checkout. scripts/lib/pin-source-file.mjs
  #       existed to authenticate exactly such bytes and was DELETED in o3d-secops r22 for that
  #       reason, with a guard in tests/scripts/deploy-order.test.ts that fails if it comes back.
  #       The same late-read shape still ships twice, in install.sh's chown_state_tree() and its
  #       auth probe; that is o3d-kyqa, a repository-wide design and not a line in this block.
  #
  # WHAT EVERY ONE OF THOSE ROUNDS WAS TRYING TO SURVIVE WAS AN UNVALIDATED ${IMS_BACKUP_DIR}, and
  # THAT is what is fixed. The rule and its whole justification are above
  # open_root_owned_ancestry() in lib/cutover-namespace.sh: every component from `/` down to and
  # including the backup directory must be a real directory, owned by root or by the account this
  # run executes as, and writable by nobody else — walked one component at a time as a CHDIR with
  # each landing checked against the inode its entry named, refused by NAME when it is not, and
  # handed back as an open DESCRIPTOR rather than as a string. An unreadable or unstattable
  # component is a refusal and not a shrug. There is no branch here that writes anyway.
  #
  # SO ALL THREE OPERATIONS ARE AIMED AT ${BACKUP_AT}, WHICH IS `/proc/self/fd/N` ON THE PROVED
  # DIRECTORY, and the kernel resolves that to the open directory rather than to a pathname: the
  # redirection is openat(N, …), the `mv` is renameat(N, …), and the prune's glob and its `rm --`
  # are read out of that same descriptor. Not one of them re-resolves a component of
  # ${BACKUP_DIR}, which is precisely what r1 could not say. ${BACKUP_DIR} is still spelled twice
  # below — in the message an operator reads, and in the overlap guard, which asks a question about
  # a PATHNAME by nature — and neither of those writes anything.
  #
  # AND NOTHING BUT ROOT CAN NOW REACH ANY NAME INVOLVED, which is what retires r2 and r3 rather
  # than repeating them: the FIFO cannot be planted, the stale `.part` cannot be planted, the
  # symbolic link cannot be planted, so a plain redirection has no TOCTOU left to lose and no
  # helper has to be executed at the least recoverable moment of the cutover.
  #
  # AND THE CONFIDENTIALITY HALF IS NOT `umask 077`, WHICH IS WHAT r1 CLAIMED AND WHAT r2 CORRECTS
  # (o3d-noka r2, Codex round-1 HIGH). A POSIX DEFAULT ACL on the backup directory is inherited by
  # every file created in it, and inheritance computes the new file's permission bits from the mode
  # the creating syscall REQUESTED intersected with the inherited default entries — THE UMASK IS NOT
  # CONSULTED AT ALL. A shell redirection requests 0666. So a root-owned 0755 directory carrying
  # `default:user:imsapp:r-x` satisfies every question the ancestry walk asks (0755 is not group- or
  # other-writable) and the dump came out 0644, readable by the account whose data it is; measured,
  # as root, through this very block. The dump file is therefore CREATED with an explicit mode by
  # open_private_new_file(), and the mode it actually achieved is read back OFF THE DESCRIPTOR THE
  # BYTES TRAVEL THROUGH before the first byte is written. Nothing here depends on the umask any
  # more, so there is no `umask` in the dump statement to mislead the next reader; the one on the
  # `mkdir` in the walk is kept, is right whenever there is no default ACL, and is no longer relied
  # on, because a directory the walk creates is set to 0700 and that mode is read back too.
  #
  # WHAT IT COSTS, STATED: an ${IMS_BACKUP_DIR} under /var/lib/${APP_NAME} or anywhere else
  # ${APP_USER} owns now REFUSES instead of dumping, and it can refuse here, with the service already
  # stopped, only if the pre-flight ask did not see it. That is an operator-visible narrowing of a documented "anywhere" override; it is in
  # docs/installation.md under "Where the pre-update dump may go", and the remedy is a bind mount
  # under a root-owned path rather than a symbolic link. The same question is ALSO asked at
  # pre-flight, read-only, by check_root_owned_ancestry(), so an ordinary refusal comes before
  # anything new is stopped; this statement stays the authoritative one.
  # ---------------------------------------------------------------------------
  open_root_owned_ancestry "${BACKUP_DIR}" "the backup directory (IMS_BACKUP_DIR)" || die \
    "The pre-update database dump has nowhere it may be written: ${IMS_ROOT_ANCESTRY_REASON} NOTHING HAS BEEN MIGRATED, the schema is untouched and this release is not on disk yet. Point IMS_BACKUP_DIR at a directory whose every component from / downwards is a real directory owned by root and writable by nobody else, or unset it and take the default /var/backups/${APP_NAME}; see docs/installation.md, 'Where the pre-update dump may go'."
  BACKUP_AT="/proc/self/fd/${IMS_ROOT_ANCESTRY_FD}"
  info "Backing up database to ${BACKUP_TARGET}..."
  BACKUP_PARTIAL="${BACKUP_AT}/${BACKUP_BASENAME}.part"
  # THE DESTINATION IS CREATED PRIVATE, AND VERIFIED PRIVATE, BEFORE THE DUMP EXISTS (o3d-noka r2).
  # One component under the pinned descriptor, created with its mode as an ARGUMENT rather than as a
  # umask default, and the mode that was ACHIEVED is read back off the write descriptor — see
  # open_private_new_file() in lib/cutover-namespace.sh for the whole reasoning, including why a
  # `chmod` after the dump would not do and why no ACL is read anywhere.
  open_private_new_file "${BACKUP_AT}" "${BACKUP_BASENAME}.part" "the pre-update database dump" || die \
    "The pre-update database dump cannot be written where nobody else can read it: ${IMS_PRIVATE_FILE_REASON} NOTHING HAS BEEN MIGRATED, the schema is untouched and this release is not on disk yet. A dump of the whole database readable by another account is not a backup this run will take; see docs/installation.md, 'Where the pre-update dump may go'."
  backup_rc=0
  # THE PARTIAL FILE IS DELETED INSIDE THIS STATEMENT, not below the pin (o3d-secops r34, Codex
  # HIGH 2). The placement now runs before the failure is propagated and can itself refuse, and a
  # truncated dump left on disk by that path would be a file nothing names as not-a-restore-point.
  #
  # AND THE BYTES GO TO THE DESCRIPTOR, NOT TO THE NAME (o3d-noka r2): ${IMS_PRIVATE_FILE_FD} is the
  # descriptor whose inode was just read back as a private regular file, so the dump cannot land in a
  # file created — or re-created — at a mode this run never saw.
  db_pg_dump_through_url "${MIGRATION_DATABASE_URL}" | gzip >&"${IMS_PRIVATE_FILE_FD}" || { backup_rc=$?; rm -f "${BACKUP_PARTIAL}"; }
  close_private_new_file
  # THE RESTORE POINT IS PLACED BEFORE IT IS OFFERED AS ONE (o3d-secops r33, Codex HIGH 2).
  # `pg_dump` is a consumer of the same movable string as everything else, and the aggregate
  # sighting could be satisfied entirely by prisma -- so a dump of ANOTHER cluster was recordable
  # here as this run's restore point with every gate green.
  #
  # AND IT IS PLACED WHETHER OR NOT THE DUMP FINISHED (o3d-secops r34, Codex HIGH 2). A dump that
  # read another cluster and then failed part-way is the one whose placement is worth having: it
  # says the string moved before the migration, which the fence record cannot.
  # Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
  pin_migration_window "The pre-migration backup"
  [[ "${backup_rc}" -eq 0 ]] || die "pg_dump did not complete; the partial file has been deleted. Nothing has been migrated and there is no restore point for this run."
  # ONE COMPONENT, RESOLVED FROM THE PINNED DESCRIPTOR — renameat(N, …), and never ${BACKUP_TARGET},
  # which would resolve every component of the operator's override a second time. `-T` so a
  # directory somehow standing at the final name is refused rather than moved into.
  mv -T "${BACKUP_PARTIAL}" "${BACKUP_AT}/${BACKUP_BASENAME}"
  BACKUP_FILE="${BACKUP_TARGET}"
  success "Backup saved: ${BACKUP_FILE}"
  # WHAT THIS ONE CLOSES, AND WHAT IT DOES NOT (o3d-z5be r8, review LOW 6). The delete below is a GLOB at
  # one level, `pre-update-*.sql.gz`, so an overlapping ${BACKUP_DIR} could only reach a file in the
  # running tree that is named like a backup — not the entrypoint, and not its libraries. The guard is
  # kept because ${BACKUP_DIR} is operator-settable (IMS_BACKUP_DIR) and because every tree-wide
  # statement in these files answers the same question, not because a hole is known here. It is asked
  # of the PATHNAME because containment is a question about pathnames; the DELETE itself is aimed at
  # the descriptor, so the guard and the operation no longer disagree about which directory is meant.
  privileged_spare_running_tree "${BACKUP_DIR}" "the backup directory" || die "${IMS_DRIVER_OVERLAP_REASON}"
  ls -t "${BACKUP_AT}"/pre-update-*.sql.gz 2>/dev/null | tail -n +11 | xargs -r rm --
  # AND THE DESCRIPTOR IS CLOSED HERE rather than left to the end of the run: nothing after this
  # line writes a backup, and an open directory descriptor inherited by the migration, the build and
  # every child they spawn is a handle on a directory none of them has any business in.
  close_root_owned_ancestry
fi

header "Running database migrations"
# FROM HERE THE SCHEMA MAY HAVE MOVED, so the connection fence is no longer released on
# failure. Recorded ON DISK and flushed BEFORE the command, not after it and not from the
# exit trap: an interrupted, half-applied or SIGKILLed migration is exactly what the flag is
# for, and a flag that only ever reached shell memory is false for every one of them.
mark_schema_touched
migrate_rc=0
run run_as_user_db \
  npx prisma migrate deploy --schema prisma/schema.prisma || migrate_rc=$?
# AND ITS PLACEMENT RUNS WHATEVER THE STEP DID (o3d-secops r34, Codex HIGH 2). Every consumer
# in this file was written so that a non-zero exit left the script BEFORE its pin -- `set -e`
# for the bare ones, an explicit `|| die` for the rest. The chain r33 built was therefore
# complete only for consumers that SUCCEEDED, and the consumer whose placement matters most is
# the other one: a stable redirect sends the migration to another cluster, it partially applies
# DDL and then fails, and nothing ever asks where it ran. ${DB_FENCE_UP} is still true, so the
# exit trap re-fences and reports an unknown schema state for the ORIGINAL database and says
# nothing at all about the one the DDL reached.
#
# SO THE STATUS IS CAPTURED, THE PIN RUNS, AND ONLY THEN IS THE FAILURE PROPAGATED, and that
# order is the point rather than an accident of layout. pin_migration_window() DIES on a
# placement refusal, so a step that both failed AND cannot be placed reports the PLACEMENT --
# "whatever that step wrote may be on another server, the fence is STILL UP" -- and never the
# exit status, which is the weaker of the two answers and would mask it. The exit status is
# propagated only once the placement has been established.
pin_migration_window "The migration"
[[ "${migrate_rc}" -eq 0 ]] || die "prisma migrate deploy exited ${migrate_rc} — see above. THE SCHEMA MAY HAVE PARTLY MOVED: a migration that fails part-way has applied what ran before the statement that failed. The step above has just been placed on the server this run fenced, so what it applied is on that server. The new version has NOT been started and the connection fence is STILL UP."
success "Migrations applied."

header "Validating database schema"
drift_rc=0
run run_as_user_db \
  node "${APP_DIR}/scripts/check-prisma-drift.mjs" || drift_rc=$?
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The drift check"
[[ "${drift_rc}" -eq 0 ]] || die "The deployed schema does not match prisma/schema.prisma — see above. The new version has NOT been started."
success "Database schema matches prisma/schema.prisma."

# AND THAT THE APPLICATION CAN ACTUALLY USE WHAT JUST LANDED (o3d-2sm1.5, Codex r4 CRITICAL).
# Everything above — prisma, the drift check, pg_dump — runs on the ADMIN connection, which
# owns whatever the migration created and reads all of it; the health check touches no
# database. So an ownership mistake in the fenced window was invisible to the whole pipeline:
# success reported, and every request touching the new table failing with "permission denied".
# This asks the database about the APPLICATION role, the one question none of the others ask.
header "Checking the application role can use what the migration created"
object_access_rc=0
run run_as_user_db \
  node "${DB_OBJECT_ACCESS_SCRIPT}" --require-entry --state-file="${DB_FENCE_STATE}" \
  || object_access_rc=$?
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The object-access check"
[[ "${object_access_rc}" -eq 0 ]] || die "The migration left objects the application role cannot use — see above. The new version has NOT been started."
success "The application role can use everything in the database."

# ---------------------------------------------------------------------------
# @deploy-phase: verify-migrations
#
# A migration declares its checks in prisma/migrations/<name>/verify.sql; every one
# must return zero before the new version is allowed to serve. See
# scripts/run-migration-verifications.mjs for the contract.
# ---------------------------------------------------------------------------
CURRENT_STEP="verify-migrations"
header "Running the migrations' own verification checks"

if $DRY_RUN; then
  echo -e "${YELLOW}[DRY]${RESET}   would run: node scripts/run-migration-verifications.mjs"
else
  verify_hook_rc=0
  run_as_user_db \
    node "${APP_DIR}/scripts/run-migration-verifications.mjs" --require-entry \
    || verify_hook_rc=$?
  # AND ONLY NOW IS IT ASKED WHERE ALL OF THAT LANDED (o3d-secops r32, Codex HIGH 2 / o3d-mzcp).
  # Here rather than after `prisma migrate deploy`, because every consumer above -- the drain
  # probe, pg_dump, prisma, the drift check, the object-access check and this verification hook,
  # six of them -- opens its own connection on the same movable string, and the question is about
  # all of them. Each is ALSO placed individually by pin_migration_window() as it finishes
  # (o3d-secops r33, Codex HIGH 2), because one sighting of the shared stamp can never say that
  # every consumer was bound; this is the last link of that chain. Before the new version is
  # started, because starting is the first thing that would serve a schema this run cannot place.
  #
  # AND BEFORE THE HOOK'S OWN FAILURE IS PROPAGATED (o3d-secops r34, Codex HIGH 2). This is the
  # last consumer, so the gate is its placement; running it only when the hook SUCCEEDED left the
  # window unplaced on exactly the run where a verification query had just read the wrong server.
  require_migration_landed_on_fenced_server
  [[ "${verify_hook_rc}" -eq 0 ]] || die "A migration's verification check did not return zero. The new version has NOT been started."
  success "Every declared verification check returned zero (see the coverage report above for what was NOT declared)."
fi

# ---------------------------------------------------------------------------
# @deploy-phase: start
#
# The fences come down in the order that keeps the new version startable: the database
# first (it cannot serve a database it may not connect to), then the reboot fence.
# ---------------------------------------------------------------------------
CURRENT_STEP="start"
header "Starting the new version"

# THE ONLY PLACE A RELEASE FOLLOWS A MIGRATION. Reaching this line means the migration
# applied, the deployed schema matched prisma/schema.prisma and every declared
# verification returned zero: the schema is known good and the new version is about to
# start. Every other path either never touched the schema or leaves the fence standing.

# BEFORE THE RELEASE, WITH THE FENCE STILL HELD (o3d-2sm1.5 r22, Codex HIGH). The migration
# window is closing and the whole point of the fence is that the database it is holding shut is
# the database that is about to be served. If ${APP_DIR}/.env has been replaced, deleted or
# retargeted since the pin — or the unit has acquired another definition of DATABASE_URL — then
# releasing here opens database A and starts the application on database B.
#
# SO IT REFUSES, AND THE FENCE STAYS UP. This die reaches the exit trap with FENCE_ARMED and
# SCHEMA_TOUCHED both true, which is the path that HOLDS the connection fence, re-stops the
# service, re-installs the reboot fence and prints the release command; the state is stated there
# rather than claimed here. That is deliberately the expensive answer: a migrated database left
# closed is recoverable by a re-run, and an application started on the wrong one is not.
require_start_identity_unchanged || die \
  "THE CONNECTION FENCE IS BEING HELD AND THE APPLICATION IS NOT BEING STARTED: ${DB_IDENTITY_DRIFT_REASON}. The migration applied and every verification passed, but the identity this run fenced and migrated is no longer the one ${APP_DIR}/.env will give the service when systemd execs it — so releasing the fence and starting now would open the database this run migrated and start the application on a different one. Restore ${APP_DIR}/.env to the identity above and re-run this script, which adopts the standing fence; or, once you are certain which database the service should use, release it by hand with the command printed below. Do NOT start the service until one of those is done."

# AND THE IDENTITY IS NOT ONLY CHECKED, IT IS BOUND (o3d-2sm1.5 r23, Codex HIGH). The check
# above is the last READ, and a read is what rounds 13-22 kept failing to make sufficient: it
# finishes, and then the timestamp, the unmask, the logging and every earlier unit in the start
# loop execute before systemd opens the file. So the value it just proved is PUBLISHED where
# nothing but root can change it and every unit is made to load it last. From here on the
# question "which database will the service use" has an answer that does not depend on when it
# is asked.
#
# WITH THE CONNECTION FENCE STILL UP, deliberately: a failure here costs a re-run of a deploy
# whose schema is already migrated and whose database is still closed, which is the recoverable
# direction. Publishing after the release would leave a window in which the database is open and
# the service is startable by hand against whatever the file says.
publish_db_identity_snapshot || die \
  "THE CONNECTION FENCE IS BEING HELD AND THE APPLICATION IS NOT BEING STARTED: this run could not bind the service to the database it fenced and migrated (the reason is printed above). Without that binding the DATABASE_URL systemd reads at exec is whatever ${APP_DIR}/.env says at that instant, which is not something this script can hold still. Fix the cause and re-run; the re-run adopts the standing fence."

# THE UNMASK HAPPENS HERE, AHEAD OF THE FINAL RELOAD, AND NOT BETWEEN THE PROOF AND THE START
# (o3d-2sm1.5 r24, Codex HIGH). `systemctl unmask` RELOADS SYSTEMD IMPLICITLY unless it is given
# --no-reload, so the unmask that used to sit on the line above `systemctl start` re-read every
# unit file and every drop-in on disk AFTER require_start_identity_bound had proved the loaded
# configuration binds this service to this run's snapshot. r22's atomicity argument was sound
# about EXPLICIT reloads and blind to that one.
#
# Moving it upstream of remove_reboot_fence()'s daemon-reload makes "nothing after the
# verification changes the loaded configuration" true BY CONSTRUCTION rather than by every future
# caller remembering --no-reload: after the proof the only systemctl verb left is `start`, which
# acts on the loaded configuration and does not re-read unit files.
#
# It lifts a mask left by an older revision of this script, which used `systemctl mask` from its
# exit trap; harmless when there is none, and safe this early because a mask is not what holds
# the service down during the window — the stop and the reboot fence are — and unmasking starts
# nothing.
run systemctl unmask "${SERVICE_UNIT}" >/dev/null 2>&1 || true

release_db_connections \
  || die "Refusing to start the application while it has no CONNECT on its own database."
remove_reboot_fence

# AND ONCE MORE AFTER THIS RUN'S FINAL daemon-reload, WHICH remove_reboot_fence() JUST ISSUED,
# AND WITH EVERY UNIT-FILE COMMAND ALREADY BEHIND IT (o3d-2sm1.5 r24, Codex HIGH)
# (o3d-2sm1.5 r22, Codex HIGH). That reload is what folds every drop-in written during the window
# into the unit's loaded configuration, so this is the first moment the LOADED unit can be asked,
# and the last moment before `systemctl start` hands the file to systemd to read.
#
# A refusal here also leaves both fences standing, by the same route and without doing it by
# hand: the die reaches the exit trap with SCHEMA_TOUCHED true and DB_FENCE_UP false, which is
# exactly the branch that re-establishes the connection fence through refence_db_connections()
# and re-installs the reboot fence, and then says which of the two it actually managed.
if $DRY_RUN; then
  # A dry run publishes no environment snapshot and reloads nothing, so there is no loaded unit
  # configuration for this check to read: run for real it fails on every healthy host, and the
  # refusal it prints describes a stop that did not happen. It is a check of what this run
  # CHANGED, and a dry run changed nothing.
  echo -e "${YELLOW}[DRY]${RESET}   would verify that the loaded unit configuration binds the service to this run's database snapshot"
else
  require_start_identity_bound || die \
    "THE APPLICATION IS NOT BEING STARTED, AND BOTH FENCES ARE BEING PUT BACK: ${DB_IDENTITY_DRIFT_REASON}. This was checked after the final daemon-reload, so it is the loaded unit configuration and the current file contents that disagree with the identity this run fenced and migrated. It is also the check that proves the environment snapshot this run published is in that loaded configuration, loaded last and loaded mandatorily — the binding that makes the answer independent of anything that happens between this line and the exec. NOTHING BETWEEN HERE AND THE START RUNS A UNIT-FILE COMMAND AT ALL: the unmask moved above the final reload in r24 because it reloads implicitly, and every command left in the window is a timestamp, a shell test, a loop, an echo and \`systemctl start\` itself, which acts on the loaded configuration and does not re-read unit files. So the list of environment files systemd will read is now fixed. The connection fence was released a moment ago for the start and is being re-established below; the banner that follows says whether that succeeded and what is standing. Restore ${APP_DIR}/.env and the unit to the identity above and re-run this script, which adopts the fence. Do NOT start the service by hand first."
fi

run systemctl start "${SERVICE_UNIT}"
success "Application service started."

# ---------------------------------------------------------------------------
# @deploy-phase: health
# ---------------------------------------------------------------------------
CURRENT_STEP="health"
header "Health check"

# APP_PORT came from ${SERVICE_UNIT}'s own loaded configuration (or from IMS_APP_PORT on the root
# invocation), was resolved under the cutover lock and was gated right after the fence adoption —
# before anything was pulled, built, stopped, fenced or migrated by this run. Nothing re-reads it
# here, and ${APP_DIR}/.env never decided it.
if $DRY_RUN; then
  echo -e "${YELLOW}[DRY]${RESET}   would poll http://127.0.0.1:${APP_PORT}/api/health"
else
  READY=false
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 5 "http://127.0.0.1:${APP_PORT}/api/health" >/dev/null 2>&1; then
      READY=true
      break
    fi
    sleep 1
  done
  if ! $READY; then
    journalctl -u "${SERVICE_UNIT}" -n 60 --no-pager >&2 || true
    die "The new version did not answer /api/health within 60s. Leaving it stopped rather than restoring the old one."
  fi
  success "Health check passed — app is responding."

  # ---------------------------------------------------------------------------
  # WHOSE SOCKET WAS THAT? (o3d-2sm1.5 r27, Codex HIGH)
  #
  # Before asking which BUILD answered, ask which PROCESS did — because the build-id probe below
  # is served out of this tree's own output and therefore cannot tell the service apart from
  # anything else started from the same directory. This is the check that ties the responding
  # socket to ${SERVICE_UNIT} itself, and it runs while the teardown window is still open: the
  # point of no return is below, so a failure here is stopped and re-fenced like any other.
  # ---------------------------------------------------------------------------
  prove_service_owns_port || die \
    "Something answered /api/health on :${APP_PORT}, but it could not be shown to be ${SERVICE_UNIT}: ${RESPONDER_REASON}. The port itself came from ${APP_PORT_SOURCE}, so this is not a case of polling the wrong address — it is a case of the right address being held by something this run did not start. The schema has already moved, and declaring the update irreversible on the strength of an answer from an unidentified process is exactly what that point of no return is there to prevent. Leaving the service stopped and fenced rather than reporting a success nothing proved."
  success "The socket on :${APP_PORT} belongs to ${SERVICE_UNIT} (pid ${RESPONDER_PIDS})."

  # ---------------------------------------------------------------------------
  # AND WHICH BUILD IS IT? (o3d-2sm1.5, Codex r5 HIGH)
  #
  # /api/health is process liveness. A PREDECESSOR still holding port ${APP_PORT} answers it
  # exactly as well as the new version does — and the point of no return below was armed by
  # that answer alone, after which the trap explicitly REFUSES to stop the service. The old
  # build would have been left serving a migrated schema, with the update reporting success.
  #
  # /_next/static/<BUILD_ID>/ is served only by the process whose OWN build id is that one,
  # so a 200 there is the new code identifying itself. Nothing else here can distinguish the
  # two processes, and "nothing proved it" must not read as "proven".
  # ---------------------------------------------------------------------------
  if [[ -f "${APP_DIR}/.next/BUILD_ID" ]]; then
    NEW_BUILD_ID="$(cat "${APP_DIR}/.next/BUILD_ID")"
  else
    die "No .next/BUILD_ID after the build, so nothing can prove which version answered /api/health."
  fi
  BUILD_ASSET="$(ls "${APP_DIR}/.next/static/${NEW_BUILD_ID}" 2>/dev/null | head -1 || true)"
  if [[ -n "${BUILD_ASSET}" ]] \
    && curl -fsS --max-time 5 "http://127.0.0.1:${APP_PORT}/_next/static/${NEW_BUILD_ID}/${BUILD_ASSET}" >/dev/null 2>&1; then
    NEW_BUILD_SERVING=true
    success "The process on port ${APP_PORT} serves /_next/static/${NEW_BUILD_ID}/ — it is this build."
  else
    die "Something answered /api/health on port ${APP_PORT}, but nothing proved it was BUILD_ID ${NEW_BUILD_ID}. A predecessor still holding the port answers that route too, and the schema has already moved. Refusing to declare the update irreversible on the strength of an open port."
  fi
fi

# PAST THE POINT OF NO RETURN (o3d-2sm1.5, Codex r4 HIGH). The new version is serving; what
# is left is cleanup, and a cleanup failure must not stop, re-fence and lock out a deployment
# that has already succeeded.
#
# ARMED ONLY BY THE PROOF ABOVE: `$NEW_BUILD_SERVING` is false until the build on disk was
# shown to be the process on the port. The trap's refusal to stop the service is defensible
# only once that is established (o3d-2sm1.5, Codex r5 HIGH).
if $NEW_BUILD_SERVING || $DRY_RUN; then
  PAST_POINT_OF_NO_RETURN=true
fi
# The ARMING phase is over on every path that reaches here: the reboot fence came down in the
# start phase and there is nothing reversible left to reverse. Leaving CUTOVER_ARMING raised
# would send a failure in the cleanup below into the PRE-STOP branch of the trap, which would
# report an old version that was never stopped and unwind a fence that is already gone.
CUTOVER_ARMING=false

# THE STOP FLAG COMES DOWN ONLY FOR A RUN THAT NO LONGER NEEDS IT (o3d-2sm1.5, Codex r8).
#
# Past the point of no return the trap is governed by PAST_POINT_OF_NO_RETURN and FENCE_ARMED
# is irrelevant. Any path that reaches here WITHOUT that proof is one where a later failure
# is still supposed to be torn down — and clearing FENCE_ARMED here would leave such a
# failure matching none of the trap's four phase branches, so the trap would do nothing at
# all and an unidentified process would be left serving the migrated schema. deploy.sh has
# such a path today (its dev-responder escape hatch); this script must not grow one silently.
if $PAST_POINT_OF_NO_RETURN; then
  FENCE_ARMED=false
fi

# THE BINDING COMES OFF HERE, on the success path (o3d-2sm1.5 r23). The service is running and
# has answered its health check, so it already HAS the environment; the drop-in has nothing left
# to do and everything to break, because from now on it would override ${APP_DIR}/.env for every
# restart, reboot and Restart= until somebody noticed a file in /etc/systemd/system that no
# document mentions. Removing it does not touch the running process.
remove_db_identity_snapshot

CURRENT_STEP="unfence-cron"
# Cron goes back last, and only once the new version has answered: restoring the
# queue workers before that would hand them to a server that may still fail.
unfence_cron
# Already removed with the reboot fence in the start phase; kept so a re-run that took
# a different path cannot leave a marker that would refuse the next boot.
run rm -f "${FENCE_FILE}"

# The cleanup this flag covered is complete, so it stands down — and only now.
FENCE_ARMED=false

# THE OLD CRON LINES (o3d-kb3dq, Codex round 3 HIGH). An earlier release scheduled its jobs as `curl -H "Authorization: Bearer
# $CRON_SECRET"`, which shows the secret to every local account in `ps` on every job run. install.sh rewrites those lines, but
# a host upgraded through THIS script never runs install.sh, and the cron restore above puts the old block back verbatim. So the
# same locked rewrite (scripts/lib/crontab-lock.sh, one copy) runs here, on the live crontab, and the run refuses to report
# completion if old lines remain. After the cron restore and with the fence state already stood down: a refusal here is an
# operator-visible failure of a step AFTER the health check (the service keeps running), never a teardown.
CURRENT_STEP="rewrite-legacy-cron"
if ! $DRY_RUN; then
  ensure_cron_bearer_off_argv "this update"
  if [[ "${CRON_LEGACY_STATE}" == "migrated" ]]; then
    success "Rewrote the managed cron jobs so the secret is no longer on curl's command line (schedules unchanged)."
  fi
fi

# THE ROOT-OWNED DRIVER IS REFRESHED FROM THE RELEASE THAT HAS JUST BEEN DEPLOYED (o3d-z5be).
#
# HERE AND NOT EARLIER, and never from the tree this run was launched out of. The documented update
# command is ${IMS_DRIVER_PROGRAM_DIR}/update.sh, so a run that published at startup would publish
# the copy it is already running and the root-owned driver would freeze at the release install.sh
# last saw. What tracks the deployment is the checkout that is now serving, and it is only now that
# this run can say it serves: ${NEW_BUILD_SERVING} was false until the build on disk was shown to be
# the process answering the port.
#
# SO THE DRIVER IS AT LEAST ONE RELEASE BEHIND WHAT IT DEPLOYS, AND THE LAG IS NOT BOUNDED AT ONE
# (o3d-z5be r3, Codex MEDIUM 2). This run used the standing driver to install this release, and the
# refresh below is what would make the next run use this one — but the refresh only happens when
# something outside ${APP_USER}'s control vouched for the release, which on the documented deployment
# means the operator supplied ${IMS_DRIVER_SHA256}. An operator who never supplies it gets a correct,
# complete update every time and a driver that is refreshed NEVER: after seven such updates the program
# root runs the eighth one with is seven releases old. That is a supported state and this file used to
# call it "one release behind", which concealed it. The warning path below therefore prints the standing
# driver's age, because the only thing worse than an old driver is an old driver nobody can see.
#
# AND A FAILURE HERE IS A WARNING, NOT A REFUSAL. Everything is up, the schema has moved and the
# point of no return is behind us; there is nothing left that a `die` would protect, and the run
# would report failure for a deployment that succeeded. What it must not do is pass in silence, so
# the warning says exactly which command the next update should be typed as.
#
# AND ON THE DOCUMENTED DEPLOYMENT THIS NORMALLY PUBLISHES NOTHING, WHICH IS THE FIX AND NOT A
# REGRESSION (o3d-z5be r2, Codex HIGH). ${APP_DIR} belongs to ${APP_USER} — this script chowns it
# there itself — so by the time this line is reached the tree below it is one that account could have
# rewritten AFTER the fetch, the build, the migration and the health check: every check this run
# performed is upstream of the copy. Promoting those bytes into the driver would hand the NEXT
# `sudo bash ${IMS_DRIVER_PROGRAM_DIR}/update.sh` a program that account chose, which is the same
# privilege escalation this whole change closes, one release later. publish_privileged_driver()
# therefore returns 2 — nothing vouched for the source, nothing published — unless the operator
# supplied IMS_DRIVER_SHA256 for the release being deployed, and whatever driver last vouched for itself
# goes on standing; that is the previous release only if the previous release was vouched for.
# That is a supported state and the documented one; docs/installation.md's *Updating* section says how
# to refresh it and where the digest comes from. The alternative would be to keep copying unvouched
# bytes into /etc, and no in-band check can make those bytes evidence about anything.
#
# AND YES, ON THE DOCUMENTED PATH THIS REPLACES THE TREE THIS SCRIPT WAS LAUNCHED FROM — by moving the
# name, not the bytes (o3d-z5be r3). ${IMS_DRIVER_PROGRAM_DIR} is a symbolic link, and a publication
# flips it to a new versioned directory; the directory THIS shell's own file is in is left standing and
# is removed by a later run's sweep.
#
# AND THE THREE REASONS THAT IS SAFE, ONE OF WHICH r3 DID NOT HAVE (o3d-z5be r4). ${IMS_SCRIPT_LIB_DIR}
# is PINNED at the top of this file to the versioned directory bash is reading this script out of, so
# the flip below cannot change what any `source` resolves to — r3's claim that an atomic rename made a
# mixture impossible was about the commit and not about a reader that resolves the name once per
# library. The sweep that eventually removes this directory asks whether any process holds an open file,
# a cwd or an executable under it, so it does not remove one a run is still reading out of — r3 offered
# only bash's open descriptor, which covers the bytes already read and not the next `source`. And
# NOTHING BELOW THIS LINE READS ${IMS_SCRIPT_LIB_DIR} AGAIN in any case: the startup snapshot is what
# every later resolution goes through, and it was taken before this.
CURRENT_STEP="publish-driver"
if ! $DRY_RUN; then
  DRIVER_PUBLISH_RC=0
  publish_privileged_driver "${APP_DIR}/scripts" || DRIVER_PUBLISH_RC=$?
  if (( DRIVER_PUBLISH_RC == 0 )); then
    success "The root-owned deployment driver at ${IMS_DRIVER_PROGRAM_DIR} now holds this release (${IMS_DRIVER_PUBLISHED_DIGEST})."
  else
    # "OR NOT VERIFIABLY SO" IS NOT HEDGING (o3d-z5be r4, Codex MEDIUM 2). There is one refusal that
    # arrives with the new tree already standing — the pointer was flipped and then the directory
    # could not be flushed to disk — and it is reported as a refusal precisely so that nothing
    # announces a digest for a commit that may not survive a crash. A flat "was NOT refreshed" would
    # be the false half of that sentence, so the reason below is what says which of the two happened.
    warn "The root-owned deployment driver at ${IMS_DRIVER_PROGRAM_DIR} was NOT refreshed, or not verifiably so: ${IMS_DRIVER_REASON:-the reason is printed above}."
    warn "This deployment is complete and serving. The copy standing there is whatever release last"
    warn "vouched for itself — NOT necessarily the previous one — and it is what the next update will"
    warn "run; that is supported. Running the next update as root out of ${APP_DIR} instead is NOT: it is"
    warn "refused at startup, because ${APP_USER} can write that tree (o3d-z5be r5)."
    # HOW OLD, IN A NUMBER (o3d-z5be r3, Codex MEDIUM 2). A refusal that says only "the copy standing
    # there is unchanged" reads the same on the first update that skips the refresh as on the tenth, so
    # an operator who never supplies a digest had nothing to notice. This names the age and the digest.
    warn "$(privileged_driver_age_note)"
    if (( DRIVER_PUBLISH_RC == 2 )); then
      # THE EXPECTED OUTCOME ON THE DOCUMENTED DEPLOYMENT, NOT AN ERROR TO BE CHASED. ${APP_DIR} is
      # owned by ${APP_USER}, so nothing here can vouch for what is in it; the run says what would.
      warn "That is the ordinary outcome when the release was deployed into ${APP_DIR}, which ${APP_USER} owns:"
      warn "nothing on this box can vouch for bytes that account could have replaced after this run's checks."
      warn "To refresh it, re-run with IMS_DRIVER_SHA256=<the release's driver digest, taken from the release"
      warn "and not from this box>, or run install.sh from a release fetched as root into a NEW directory. See the"
      warn "*Updating* section of docs/installation.md."
    fi
  fi
fi

DEPLOY_OK=true

END_TIME=$(date +%s)
ELAPSED=$((END_TIME - START_TIME))

if $DRY_RUN; then
  header "Dry run complete (${ELAPSED}s) — nothing was changed"
else
  header "Update complete (${ELAPSED}s)"
fi
echo -e "  ${BOLD}systemctl status ${SERVICE_UNIT}${RESET}  — check service health"
echo -e "  ${BOLD}journalctl -u ${SERVICE_UNIT} -f${RESET}  — view live logs"
echo ""
echo -e "${GREEN}Done.${RESET}"
