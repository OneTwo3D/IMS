#!/usr/bin/env bash
# =============================================================================
# One Two Inventory — Production Installer
# =============================================================================
# Supported OS : Debian 11/12, Ubuntu 22.04/24.04 (LXC containers)
# Run as       : root  (or with sudo)
# Usage        : bash install.sh [--non-interactive]
#
# What this script does:
#   1. Checks prerequisites and OS compatibility
#   2. Installs Node.js 26 (via NodeSource)
#   3. Installs and configures PostgreSQL
#   4. Installs nginx, fail2ban, and automatic security updates
#   5. Installs runtime tooling
#   6. Prompts for all configuration values
#   7. Creates the app system user
#   8. Clones the repository (or copies local files)
#   9. Installs npm dependencies, then BUILDS the app while any existing installation is
#      still serving (nothing is stopped until the artefact has been validated)
#  10. Stops and drains every writer, then runs database migrations
#  11. Writes the systemd service and health-checks the new build
#  12. Configures nginx reverse proxy
#  13. Sets up cron jobs (FX rates, activity cleanup, backups, WC sync, delivery status)
#  14. Prints post-install summary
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

# ---------------------------------------------------------------------------
# Colour helpers
# ---------------------------------------------------------------------------
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; BOLD='\033[1m'; RESET='\033[0m'

info()    { echo -e "${BLUE}[INFO]${RESET}  $*"; }
success() { echo -e "${GREEN}[OK]${RESET}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${RESET}  $*"; }
error()   { echo -e "${RED}[ERROR]${RESET} $*" >&2; }
die()     { error "$*"; exit 1; }

# Percent-encode a value for the userinfo section of a URL (o3d-tsc0).
#
# REDIS_URL is the canonical place a Redis credential lives, because it is what
# the client connects with, it is the only form that can express a Redis 6 ACL
# username, and an inline credential already wins over any environment fallback.
# This installer is the second artefact that disagreed with that: it wrote
# `requirepass` into redis.conf and then built a CREDENTIAL-FREE REDIS_URL, so
# the only password an operator can supply through the installer never reached
# AUTH. That is not visible as a Redis fault — the auth rate-limit buckets fail
# CLOSED, so the symptom is that nobody can sign in to the server that was just
# installed.
#
# LC_ALL=C makes bash walk the string BYTE by byte, so a multi-byte password is
# encoded as the bytes the server will receive rather than as codepoints. Kept
# character-for-character identical to the one in scripts/provision-ims-tenant.sh:
# the two scripts share no shell library, and a percent-encoder that only agrees
# with itself is exactly the defect that made this a two-sided problem.
urlencode() {
  local LC_ALL=C string="$1" out="" i c
  for (( i = 0; i < ${#string}; i++ )); do
    c="${string:i:1}"
    case "$c" in
      [a-zA-Z0-9.~_-]) out+="$c" ;;
      *) out+="$(printf '%%%02X' "'$c")" ;;
    esac
  done
  printf '%s' "$out"
}

# Byte-wise inverse of urlencode (o3d-tsc0).
#
# It exists so that RE-RUNNING this installer keeps the Redis that is already
# working. REDIS_URL is canonical, so the credential a previous run committed to is
# the one encoded in that URL, and recovering it is what lets an operator press
# Enter through an upgrade without silently swapping a working password for a
# default. LC_ALL=C for the same reason as the encoder: %C3%A4 has to come back as
# the two bytes the server was configured with, not as one codepoint.
urldecode() {
  local LC_ALL=C string="$1" out="" i c hex byte
  for (( i = 0; i < ${#string}; i++ )); do
    c="${string:i:1}"
    hex="${string:i+1:2}"
    if [[ "$c" == "%" && "$hex" =~ ^[0-9A-Fa-f]{2}$ ]]; then
      printf -v byte '%b' "\\x${hex}"
      out+="$byte"
      i=$(( i + 2 ))
    else
      out+="$c"
    fi
  done
  printf '%s' "$out"
}

# Render a value as a redis.conf string literal.
#
# THE OTHER HALF OF THE SAME DEFECT. urlencode settles what the CLIENT sends;
# this settles what the SERVER is configured to expect, and unless both are the same
# byte sequence the install is dead on arrival — and dead in the way that is hardest
# to diagnose, because the auth rate-limit buckets fail CLOSED, so a Redis answering
# NOAUTH surfaces as nobody being able to sign in to the server just installed.
#
# redis.conf is NOT read by a shell. Redis parses each line with sdssplitargs(),
# which splits on whitespace and opens a quoted section on a `"` or a `'` ANYWHERE in
# a token. So `requirepass my pass` is a wrong-number-of-arguments error at startup,
# `requirepass a"b` swallows the rest of the line, and `requirepass a\` escapes the
# newline. Emitting EVERY byte as \xHH inside double quotes removes all of those at
# once — there is no byte whose meaning depends on its neighbours — and it walks the
# string with the same LC_ALL=C byte loop as urlencode, so the two ends are encoding
# one identical byte sequence rather than two encodings that merely agree on ASCII.
redis_conf_quote() {
  local LC_ALL=C string="$1" out='"' i
  for (( i = 0; i < ${#string}; i++ )); do
    out+="$(printf '\\x%02X' "'${string:i:1}")"
  done
  printf '%s"' "$out"
}

# Replace the requirepass directive in a redis.conf WITHOUT handing the password to
# sed. In a sed replacement `&` means the whole match, `\1` is a backreference and the
# delimiter ends the expression, so an interpolated password is stored as a different
# byte sequence than the one that was typed — the same class of bug as the config
# quoting above, one layer out. The old directives are therefore matched by PATTERN
# and dropped, and the new line is appended verbatim. The file is rewritten with
# `cat >` rather than `mv` so redis.conf keeps its own owner and mode.
redis_conf_set_requirepass() {
  local conf="$1" line="$2" tmp status=0
  tmp="$(mktemp)"
  grep -vE '^[[:space:]]*#*[[:space:]]*requirepass([[:space:]]|$)' "${conf}" > "${tmp}" || status=$?
  if (( status > 1 )); then
    rm -f "${tmp}"
    die "Could not rewrite ${conf} to set requirepass."
  fi
  printf '%s\n' "${line}" >> "${tmp}"
  cat "${tmp}" > "${conf}"
  rm -f "${tmp}"
}

# ---------------------------------------------------------------------------
# COMMAND SUBSTITUTION DELETES TRAILING NEWLINES, AND A PASSWORD IS BYTES
# (o3d-2sm1.5 r40, Codex HIGH).
#
# THE DEFECT. `$( )` strips EVERY trailing newline from what it captures. That is a feature for
# `$(date)` and a data-loss bug for a credential: an operator whose password ends in a newline —
# spelled `abc%0A` in the URL, which is exactly what r39's own encoder emits for it — has that
# byte parsed by node-postgres, held by the server, and DELETED by the shell capture the recovery
# reads it back through. The mechanism r39 built to preserve exact password bytes corrupted a
# class of them: a re-install recovers `abc`, sees it differ from the installed `abc\n`, and
# ROTATES a live credential nobody asked to rotate — or, on the journal path, publishes a `.env`
# naming a password the server does not have.
#
# THE FIX IS A SENTINEL, NOT A NAMEREF. A nameref (`local -n`) cannot be used for these: the
# producing functions are pure and several of them are also called from the regressions and from
# other captures, and a nameref would make them unusable in either position. Instead the value is
# followed INSIDE the substitution by a fixed terminator, so the newlines the shell eats are no
# longer trailing, and the terminator is removed afterwards with `${var%"..."}` — the SHORTEST
# matching suffix, so exactly the one byte-string this function appended comes off, whatever the
# value itself ends with.
#
#   capture VAR command args...
#
# VAR receives exactly the bytes `command` wrote to stdout, trailing newlines and all, and the
# return value is the command's own. A command that writes nothing leaves VAR empty. The command
# runs in a SUBSHELL, as it did under `$( )`, so it must be pure — every caller here is.
#
# THERE IS NO `set +e` IN HERE, AND THAT WAS MEASURED RATHER THAN ASSUMED. The obvious worry is
# that under this script's `set -e` a non-zero return from the command would leave the subshell
# before the terminator was written — silently back to stripping. It cannot: the assignment below
# is ALWAYS in a `|| __capture_status=$?` context, and errexit is suppressed for a command whose
# failure is tested, all the way into the substitution. That holds with `shopt -s inherit_errexit`
# set as well as unset (bash 5.2, both measured). A `set +e` here would be a line that cannot
# change what this function does, and a guard that cannot fail is not a guard.
CAPTURE_TERMINATOR='--ims-end-of-captured-value--'

capture() {
  local __capture_name="$1"
  shift
  local __capture_raw __capture_status=0
  __capture_raw="$(
    "$@"
    __capture_inner=$?
    printf '%s' "${CAPTURE_TERMINATOR}"
    exit "${__capture_inner}"
  )" || __capture_status=$?
  printf -v "${__capture_name}" '%s' "${__capture_raw%"${CAPTURE_TERMINATOR}"}"
  return "${__capture_status}"
}

# Print the shape of a URL, never the secret in it. Character-for-character the same
# function as the one in scripts/provision-ims-tenant.sh, for the same reason the
# encoder is duplicated: the two scripts share no shell library, and this installer
# now both reads and displays a URL that carries a credential.
#
# THE CUT IS AT THE LAST `@`, NOT THE FIRST. A URL this script BUILT has a
# percent-encoded password and holds exactly one `@`, so either cut lands in the same
# place — but an operator-supplied REDIS_URL is taken verbatim, and
# `redis://:se@cret@host:6379` cut at the first `@` prints `redis://***@cret@host:6379`,
# which puts the tail of the secret into the very log this function exists to keep it
# out of. Cutting at the last `@` cannot do that for any input. The obvious
# alternative — find the authority by taking everything up to the first `/` — is a
# TRAP: a password containing a slash ends that scan early, so the `@` is never seen
# and the WHOLE url is printed. The cost of the last-`@` rule is over-redaction of a
# credential-free URL that happens to contain an `@`, which is the direction to be
# wrong in: an over-redacted line is cosmetic, an under-redacted one is a secret in a
# file somebody keeps.
redact_url_credentials() {
  local url="$1" rest
  case "$url" in
    *"://"*"@"*)
      rest="${url#*://}"
      printf '%s://***@%s' "${url%%://*}" "${rest##*@}"
      ;;
    *) printf '%s' "$url" ;;
  esac
}

# o3d-l89a r4 (Codex r3 finding 1) — DOES THIS URL ALREADY CARRY A CREDENTIAL?
#
# Round 3 answered this with an `@`-ANYWHERE test, deliberately, to keep a real trap closed: the
# precise-looking alternative — "the authority is everything up to the first `/`" — is defeated by a
# password containing an unencoded slash, which ends that scan BEFORE the `@`, so a URL that HAS a
# credential reads as having none and gets a SECOND one spliced in front of it.
#
# The cost of the over-broad test is the other direction, and it is just as total: a URL whose `@` is
# in the PATH or the QUERY (`redis://host:6379/0?tag=a@b`) reads as already-credentialled, the typed
# password is dropped, and REDIS_PASSWORD_ENV is blanked because the URL is believed to carry it — so
# nothing reaches AUTH and the login buckets fail closed. Nobody can sign in to the server just
# installed, which is the exact failure this whole issue is about.
#
# THE RULE THAT IS RIGHT IN BOTH DIRECTIONS is to answer only when the answer is forced, and to
# REFUSE otherwise:
#
#   has        The authority — the text between `://` and the first `/`, `?` or `#` — contains an
#              `@`. Inside an authority an `@` can only be the userinfo separator, so this is sound.
#   none       The authority is a syntactically valid host[:port] (or a bracketed IPv6 literal). Then
#              by RFC 3986 there is no userinfo, and — the part that matters — that is also how the
#              Redis client parses it at runtime, so splicing a credential in front produces exactly
#              the URL the client will authenticate with. An `@` anywhere after the authority is in
#              the path or query and is none of our business.
#   ambiguous  The authority is neither. That is what an unencoded slash inside userinfo looks like
#              (`redis://:pa/ss@host` → authority `:pa`), and it is indistinguishable from a
#              malformed host. REFUSING costs the operator one message telling them to percent-encode
#              the password; guessing costs the install, in one direction or the other.
#   no-scheme  No `://` at all — there is nowhere to put a credential.
redis_url_credential_state() {
  local url="$1" after authority
  if [[ "${url}" != *"://"* ]]; then
    printf 'no-scheme'
    return 0
  fi
  after="${url#*://}"
  authority="${after%%[/?#]*}"
  if [[ "${authority}" == *"@"* ]]; then
    printf 'has'
    return 0
  fi
  # A bracketed IPv6 literal, or a registered name / IPv4 address, each with an optional numeric
  # port. Anything else — an empty host, a `:` followed by non-digits, a stray bracket — is a shape
  # this cannot reason about.
  if [[ "${authority}" =~ ^\[[0-9A-Fa-f:.]+\](:[0-9]+)?$ ]] || [[ "${authority}" =~ ^[^][@/?#:]+(:[0-9]+)?$ ]]; then
    printf 'none'
    return 0
  fi
  printf 'ambiguous'
}

# A prompt default is echoed to the terminal and captured by any typescript of the
# install, so a credential recovered from an existing .env is NEVER the thing shown.
# Pressing Enter still keeps the real value.
mask_secret() {
  if [[ -n "${1:-}" ]]; then
    printf 'unchanged'
  fi
  return 0
}

# ---------------------------------------------------------------------------
# What an earlier run of this installer already committed to (o3d-tsc0)
# ---------------------------------------------------------------------------
# An upgrade run that breaks a working install is worse than a bad first install: the
# operator has no reason to suspect the installer, and the failure is total. The .env
# is written by an UNQUOTED heredoc, so `KEY=VALUE` to end of line is exactly what a
# previous run wrote and reading it back the same way round-trips byte for byte.
declare -A EXISTING_ENV=()
# The previous .env verbatim (for the backup written before it is replaced) and the 1-based numbers
# of its non-comment lines this reader could not classify as KEY=VALUE (`export KEY=v`, `KEY = v`):
# those are not carried into the new file, and the summary says how many there were.
declare -a EXISTING_ENV_RAW=()
declare -a EXISTING_ENV_UNCLASSIFIED=()
declare -A EXISTING_ENV_LINENO=()

# o3d-l89a r4 (Codex r3 finding 2) — A FILE WE CANNOT READ IS NOT A FILE WITH NO SECRETS.
#
# Round 3 preserved the three secrets that cannot be re-minted, and the preservation is only as
# strong as what happens when the read does not succeed. `[[ -f ]] || return 0` answered "no
# previous install" for a path this script could not read at all — an unreadable file, a directory,
# a dangling symlink — and every one of those routed straight back to minting. Minting a fresh
# SETTINGS_ENCRYPTION_KEY over a live database is the same catastrophe the preservation exists to
# prevent, reached by a different door, and it is silent: the install "succeeds" and every encrypted
# Setting in the database is permanently undecryptable.
#
# So the three outcomes are now distinct and this variable carries which one happened:
#   absent — nothing at that path. A first install; minting is CORRECT here and only here.
#   read   — the file was opened and read to the end, and EXISTING_ENV is what it held.
#   (the third is not a value: an unreadable path REFUSES, because there is nothing safe to assume.)
ENV_FILE_STATE=absent

# Does this text contain the quote that closes a quoted dotenv value opened with ${2}? A double quote
# closes at the first one not escaped by a backslash; a single quote at the first one.
env_value_closes_quote() {
  if [[ "$2" == '"' ]]; then
    local re='^([^"\\]|\\.)*"'
    [[ "$1" =~ $re ]]
  else
    [[ "$1" == *"'"* ]]
  fi
}

load_existing_env() {
  local file="$1" line key value
  local -a lines=()
  ENV_FILE_STATE=absent

  # `-e` misses a DANGLING SYMLINK, which is a path that exists and cannot be read — the exact shape
  # this is about — so the symlink test is separate.
  if [[ ! -e "${file}" && ! -L "${file}" ]]; then
    return 0
  fi
  if [[ ! -f "${file}" ]]; then
    die "${file} exists but is not a regular file, so the secrets a previous install committed to cannot be read. Refusing to continue: minting new ones over a live database makes every encrypted setting permanently undecryptable. Fix or move that path and run the installer again."
  fi
  if [[ ! -r "${file}" ]]; then
    die "${file} exists but is not readable by this process (run the installer as root), so the secrets a previous install committed to cannot be read. Refusing to continue rather than minting new ones over a live database."
  fi
  # Read it in ONE operation that can fail visibly. The `while read` loop it replaces cannot tell an
  # I/O error from end-of-file — both end the loop — so a read that stopped half way through the
  # file looked exactly like a complete one, and the keys past that point read as absent.
  if ! mapfile -t lines < "${file}"; then
    die "${file} could not be read to the end, so the secrets a previous install committed to are unknown. Refusing to continue rather than minting new ones over a live database."
  fi

  # KEY=VALUE, also `export KEY=VALUE` and `KEY = VALUE` (dotenv reads all three the same way), and a
  # quoted value that runs over several lines is ONE value: its continuation lines are part of it and
  # are not parsed as keys of their own. A line that is none of these, or a quoted value that never
  # closes, is recorded and the run refuses before anything is changed (see the caller).
  local lineno=0 n=${#lines[@]} i=0 lead quote j closed
  EXISTING_ENV_RAW=("${lines[@]}")
  EXISTING_ENV_UNCLASSIFIED=()
  EXISTING_ENV_LINENO=()
  while ((i < n)); do
    line="${lines[i]}"
    lineno=$((i + 1))
    i=$((i + 1))
    [[ "${line}" =~ ^[[:space:]]*(#|$) ]] && continue
    if [[ ! "${line}" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]]; then
      EXISTING_ENV_UNCLASSIFIED+=("${lineno}")
      continue
    fi
    key="${BASH_REMATCH[2]}"
    value="${BASH_REMATCH[3]}"
    lead="${value#"${value%%[![:space:]]*}"}"
    quote="${lead:0:1}"
    if [[ ("${quote}" == '"' || "${quote}" == "'") ]] && ! env_value_closes_quote "${lead:1}" "${quote}"; then
      closed=false
      j=${i}
      while ((j < n)); do
        value+=$'\n'"${lines[j]}"
        j=$((j + 1))
        if env_value_closes_quote "${lines[j - 1]}" "${quote}"; then
          closed=true
          break
        fi
      done
      if ! ${closed}; then
        EXISTING_ENV_UNCLASSIFIED+=("${lineno}")
        continue
      fi
      i=${j}
    fi
    EXISTING_ENV["${key}"]="${value}"
    EXISTING_ENV_LINENO["${key}"]="${lineno}"
  done
  ENV_FILE_STATE="read"
}

# An .env written before INVOICE_PDF_STORAGE_DIR existed leaves the application reading PDFs from its legacy
# fallback, ${APP_DIR}/data/invoices (the service's WorkingDirectory). Stored invoice paths are logical, so
# pointing the setting at the new, empty state directory would make every stored PDF unavailable. Called only
# on a re-run whose .env lacks the key: when the legacy directory holds PDFs, keep reading it (the value is
# then written to .env explicitly); a legacy path that cannot be kept safely stops the run, nothing changed.
adopt_legacy_invoice_pdf_dir() {
  [[ ${#EXISTING_ENV[@]} -gt 0 && -z "${EXISTING_ENV[INVOICE_PDF_STORAGE_DIR]-}" ]] || return 0
  local legacy="${APP_DIR}/data/invoices"
  [[ -e "${legacy}" || -L "${legacy}" ]] || return 0
  local found
  found="$(find -L "${legacy}" -type f -iname '*.pdf' -print -quit 2>/dev/null || true)"
  [[ -n "${found}" ]] || return 0
  if [[ -L "${legacy}" || ! -d "${legacy}" ]]; then
    die "${APP_DIR}/.env has no INVOICE_PDF_STORAGE_DIR and ${legacy} holds invoice PDFs but is not a real directory, so the installer cannot tell where the application keeps them. Set INVOICE_PDF_STORAGE_DIR in ${APP_DIR}/.env to the directory that holds them (an absolute path), or move the PDFs to a real directory and set it, then re-run. Nothing has been changed."
  fi
  INVOICE_PDF_STORAGE_DIR="${legacy}"
  echo -e "${YELLOW:-}Existing invoice PDFs found in ${legacy}; INVOICE_PDF_STORAGE_DIR will stay there (not the new default ${DATA_DIR}/invoice-pdfs).${RESET:-}"
}

# o3d-l89a r4 (Codex r3 finding 2), second half — A PARTIAL FILE IS NOT A FIRST INSTALL EITHER.
#
# A `.env` that was read successfully but does not contain all three is not an installation with no
# secrets: this script writes all three, every time, so a file missing one was truncated, partially
# written by an interrupted run, or hand-edited. `existing_env`'s fallback then mints — quietly, and
# irreversibly for SETTINGS_ENCRYPTION_KEY.
#
# THE REFUSAL IS NOT A DEAD END. It names the missing keys and the two ways forward: put the real
# values back (they are in the backup, or in the running service's environment), or — if this really
# is a fresh start and the database is expendable — set IMS_INSTALL_REMINT_SECRETS=yes, which is a
# deliberate statement rather than a default.
# AND AN ABSENT .env IS NOT AN ANSWER EITHER (o3d-xf9m).
#
# THE FINDING. load_existing_env() refuses every hostile shape at ${APP_DIR}/.env — a non-regular
# file, an unreadable one, even a dangling symlink — except the one shape the service account can
# produce for free, which is unlink(). ${APP_DIR} belongs to ${APP_USER} and .env is its own file, so
# `rm .env` set ENV_FILE_STATE=absent, require_preserved_secrets() returned without checking
# anything, and the heredoc below wrote a FRESH SETTINGS_ENCRYPTION_KEY over a live database. Every
# encrypted Setting already in it — Xero tokens, connector secrets — is then permanently
# undecryptable. Not a wrong value: a destroyed one. This is the same shape as the r12 finding about
# the connection-fence state file: AN ABSENCE TREATED AS AN ANSWER, authored by the account being
# defended against.
#
# WHY IT CANNOT SIMPLY REFUSE. Absence is LEGITIMATE on a first install, and minting is correct
# there and only there. A refusal on absence would make a from-scratch install impossible.
#
# SO MINTING IS EARNED RATHER THAN INFERRED FROM WHAT IS MISSING, and it takes TWO positive answers,
# neither of which the application account authors:
#
#   1. IS THERE AN INSTALLATION ON THIS HOST?  upgrade_in_place(), which this run asks again below to
#      decide whether to fence. Its decisive evidence is /etc/systemd/system/${APP_NAME}.service —
#      a file in a ROOT-OWNED directory, which ${APP_USER} can neither create nor remove. They can
#      clear their own crontab, delete ${APP_DIR}/.pm2 and exit their processes, and all that buys is
#      an answer of "nothing here"; question 2 still has to be answered, and an unreadable crontab is
#      a refusal in that function rather than either answer.
#
#   2. DID THIS RUN BRING THE DATABASE INTO BEING?  DB_CREATED_BY_THIS_RUN, which only
#      create_database_and_record_newness() can set, and only because THE SERVER answered: an exit 0
#      from an unconditional CREATE DATABASE, with the server's own identity read back on the same
#      connection. SQLSTATE 42P04 means the database was already there, and an existing database is
#      exactly the thing whose encrypted rows a fresh key destroys.
#
# WHY THE DATABASE ANSWER CANNOT BE SPOOFED BY THE SAME ACCOUNT. It is not a file anywhere; it is
# what PostgreSQL said about whether the database existed an instant before this run. The application
# role cannot make the server answer "created" for a database that is there. The ONE way to change
# that answer is to DROP the database — which destroys the encrypted settings this guard is about, so
# the evidence can only be falsified by performing the harm it exists to prevent. That is the
# strongest form this evidence can take on a host where the same account owns the application's data.
#
# THE OVERRIDE IS THE ONE THAT ALREADY EXISTS. IMS_INSTALL_REMINT_SECRETS=yes is the deliberate
# statement for "this really is a fresh start and the existing data is expendable", and it is used
# here rather than a second variable: two overrides for one irreversible act is two things to get
# wrong. It comes from the root invocation, so the service account cannot set it.
#
# WHAT THIS COSTS A GENUINE FIRST INSTALL: nothing on the supported path. INSTALL_POSTGRES=y creates
# the database, so question 2 answers "this run made it", there is no unit and no crontab, and the
# run mints without being asked anything. An install against an EXTERNAL database creates nothing and
# therefore cannot earn the exemption — that path is told so, and one deliberate variable is a fair
# price for the alternative being silent and irreversible.
require_absent_env_is_a_first_install() {
  local -a witnesses=()
  if upgrade_in_place; then
    witnesses+=("an existing installation was found on this host: a service unit, a live crontab, a PM2 instance or a process running in ${APP_DIR}")
  fi
  if ! ${DB_CREATED_BY_THIS_RUN}; then
    witnesses+=("${DB_NEWNESS_FINDING}")
  fi
  (( ${#witnesses[@]} )) || return 0
  if [[ "${IMS_INSTALL_REMINT_SECRETS:-}" == "yes" ]]; then
    warn "IMS_INSTALL_REMINT_SECRETS=yes: minting a fresh AUTH_SECRET, SETTINGS_ENCRYPTION_KEY and CRON_SECRET even though ${APP_DIR}/.env is ABSENT on a host that is not a first install. Every encrypted setting written under the previous SETTINGS_ENCRYPTION_KEY becomes permanently undecryptable, and every existing session is invalidated. Why this run is not a first install: ${witnesses[*]}"
    return 0
  fi
  die "${APP_DIR}/.env is ABSENT, and this run cannot show that this is a first install, so it refuses to mint AUTH_SECRET, SETTINGS_ENCRYPTION_KEY and CRON_SECRET. A new SETTINGS_ENCRYPTION_KEY makes every encrypted setting already in the database PERMANENTLY undecryptable, a new AUTH_SECRET invalidates every session, and a new CRON_SECRET makes the crontab this script wrote unauthorised. ${APP_DIR} belongs to ${APP_USER}, so an absent .env is a state that account can produce by deleting a file it owns — it is not evidence of a fresh host. What this run found instead: ${witnesses[*]}. Restore .env from your backup, or from the running service's environment (systemctl show -p Environment ${APP_NAME}.service), and run this again. If this really is a fresh start and the existing data is expendable, say so deliberately: IMS_INSTALL_REMINT_SECRETS=yes. NOTHING HAS BEEN STOPPED AND NOTHING HAS BEEN MIGRATED."
}

require_preserved_secrets() {
  # ENV_FILE_STATE has two values by the time this runs — "read" or "absent" — because every path
  # that could not read the file dies inside load_existing_env(). The two are different questions and
  # each has its own answer: what a file that WAS read has to contain, and what has to be true of the
  # host for a file that is not there to mean a first install.
  if [[ "${ENV_FILE_STATE:-absent}" != "read" ]]; then
    require_absent_env_is_a_first_install
    return 0
  fi
  # The three values this installer generates that CANNOT be re-minted without breaking the install
  # they belong to.
  local -a IRREVERSIBLE_SECRET_KEYS=(AUTH_SECRET SETTINGS_ENCRYPTION_KEY CRON_SECRET)
  local key missing=()
  for key in "${IRREVERSIBLE_SECRET_KEYS[@]}"; do
    [[ -n "${EXISTING_ENV[${key}]-}" ]] || missing+=("${key}")
  done
  (( ${#missing[@]} )) || return 0
  if [[ "${IMS_INSTALL_REMINT_SECRETS:-}" == "yes" ]]; then
    warn "IMS_INSTALL_REMINT_SECRETS=yes: minting a fresh ${missing[*]} even though ${APP_DIR}/.env already exists. Every encrypted setting written under the previous SETTINGS_ENCRYPTION_KEY becomes permanently undecryptable, and every existing session is invalidated."
    return 0
  fi
  die "${APP_DIR}/.env exists but does not carry ${missing[*]}. This installer writes all of ${IRREVERSIBLE_SECRET_KEYS[*]} on every run, so a file missing one was truncated or hand-edited — it is NOT a fresh installation. Refusing to mint new ones: a new SETTINGS_ENCRYPTION_KEY makes every encrypted setting already in the database permanently undecryptable, a new AUTH_SECRET invalidates every session, and a new CRON_SECRET makes the crontab this script wrote unauthorised. Restore the missing line(s) from your backup or from the running service's environment, or set IMS_INSTALL_REMINT_SECRETS=yes if this really is a fresh start and the existing data is expendable."
}

# dotenv's own quoting rule, applied to a value read back out of .env.
#
# read_existing_env() stores the raw right-hand side, which is right for everything THIS SCRIPT
# writes (it writes bare values with no trailing comments, so a round trip through its own file is
# exact). It is not right for a value an OPERATOR hand-edits, and DEPLOY_ADMIN_DATABASE_URL is now
# exactly that: mandatory, set by hand, and a URL that invites quoting. Carried forward raw, a
# perfectly ordinary `DEPLOY_ADMIN_DATABASE_URL="postgres://..."  # deploy admin` is written back
# out unquoted, complete with a double quote at each end and the words "deploy admin" on the end.
#
# The rule followed is dotenv's, because dotenv is what reads this file everywhere else: a quoted
# value ends at its closing quote, an unquoted one ends at the first whitespace-preceded `#`.
# (o3d-2sm1.5, Codex r4 MEDIUM — the same defect the deploy.sh `grep | cut` had.)
unquote_env_value() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  case "${value}" in
    \"*) value="${value#\"}"; value="${value%%\"*}" ;;
    \'*) value="${value#\'}"; value="${value%%\'*}" ;;
    *)
      value="${value%%[[:space:]]#*}"
      value="${value%"${value##*[![:space:]]}"}"
      ;;
  esac
  printf '%s' "${value}"
}

# The value the previous run wrote, or the supplied fallback on a first install.
existing_env() {
  local key="$1" fallback="${2:-}"
  if [[ -n "${EXISTING_ENV[${key}]-}" ]]; then
    printf '%s' "${EXISTING_ENV[${key}]}"
  else
    printf '%s' "${fallback}"
  fi
}

# Percent-decoding and -encoding in bash itself, into a named variable (no subshell: this runs inside a
# body whose command substitutions are not allowed to fail silently).
env_percent_decode() {
  local s="${1//\\/\\\\}"
  s="${s//%/\\x}"
  printf -v "$2" '%b' "${s}"
}
env_percent_encode() {
  local in="$1" c h hl out="" outl="" i
  for ((i = 0; i < ${#in}; i++)); do
    c="${in:i:1}"
    if [[ "${c}" =~ [A-Za-z0-9._~-] ]]; then
      out+="${c}"
      outl+="${c}"
    else
      printf -v h '%%%02X' "'${c}"
      printf -v hl '%%%02x' "'${c}"
      out+="${h}"
      outl+="${hl}"
    fi
  done
  printf -v "$2" '%s' "${out}"
  [[ -z "${3:-}" ]] || printf -v "$3" '%s' "${outl}"
}

# A token that is pure hex, or pure base64/base64url, is a reversible encoding of something. Decode it (bash only,
# into the variable named by ${2}) so the admin-secret screen can look INSIDE it: the shapes keep such tokens out
# of the settings that cannot have them, and this closes the class for the shapes that admit digits or letters.
env_token_decode() {
  local t="$1" out="" h i c pre idx bits=0 nbits=0 byte
  local alpha=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/
  if [[ "${t}" =~ ^([0-9A-Fa-f]{2}){4,}$ ]]; then
    for ((i = 0; i < ${#t}; i += 2)); do out+="\\x${t:i:2}"; done
  elif [[ "${t}" =~ ^[A-Za-z0-9+/_-]{8,}={0,2}$ ]]; then
    t="${t//-/+}"; t="${t//_//}"; t="${t%%=*}"
    for ((i = 0; i < ${#t}; i++)); do
      c="${t:i:1}"
      pre="${alpha%%"${c}"*}"
      idx=${#pre}
      bits=$(((bits << 6) | idx))
      nbits=$((nbits + 6))
      if ((nbits >= 8)); then
        nbits=$((nbits - 8))
        byte=$(((bits >> nbits) & 255))
        bits=$((bits & ((1 << nbits) - 1)))
        printf -v h '\\x%02x' "${byte}"
        out+="${h}"
      fi
    done
  fi
  printf -v "$2" '%b' "${out}"
}

# THE FIXED-POINT DECODER. One value can hide a credential under any chain of reversible encodings (percent,
# plus-for-space, hex, base64, base64url, in any order, any depth), so the screen does not enumerate chains:
# it applies EVERY decoder to the value, to each token of it, and to every result, breadth-first, until nothing
# new appears. Bounded: at most ENV_DECODE_MAX_DEPTH layers and ENV_DECODE_MAX_WORK characters of decoded
# output in total. If either bound is hit while the value is STILL decodable, ENV_DECODE_UNBOUNDED is set and
# the caller refuses (a value that cannot be looked through is not passed on the strength of finding nothing).
ENV_DECODE_MAX_DEPTH=10
ENV_DECODE_MAX_WORK=65536
ENV_DECODE_LAYERS=()
ENV_DECODE_CHILDREN=()
ENV_DECODE_UNBOUNDED=0

# Every one-step decoding of ${1} that differs from it, into ENV_DECODE_CHILDREN.
env_decode_children() {
  local s="$1" t d
  local -a tokens=()
  ENV_DECODE_CHILDREN=()
  env_percent_decode "${s}" d
  [[ "${d}" == "${s}" ]] || ENV_DECODE_CHILDREN+=("${d}")
  env_percent_decode "${s//+/ }" d
  [[ "${d}" == "${s}" ]] || ENV_DECODE_CHILDREN+=("${d}")
  IFS=$',; \t|\n' read -r -d '' -a tokens <<< "${s}" || true
  for t in "${s}" "${tokens[@]}"; do
    [[ -n "${t}" ]] || continue
    env_token_decode "${t}" d
    [[ -z "${d}" || "${d}" == "${s}" ]] || ENV_DECODE_CHILDREN+=("${d}")
  done
}

# Is ${1} already one of the layers collected so far? (Linear scan: associative keys cannot safely hold
# arbitrary decoded bytes.)
env_decode_seen() {
  local x
  for x in "${ENV_DECODE_LAYERS[@]}"; do
    [[ "${x}" != "$1" ]] || return 0
  done
  return 1
}

# Collect every layer of ${1} into ENV_DECODE_LAYERS (the value itself first).
env_value_decode_layers() {
  local depth work=${#1} layer_in child
  local -a frontier=("$1") next=()
  ENV_DECODE_LAYERS=("$1")
  ENV_DECODE_UNBOUNDED=0
  for ((depth = 0; depth < ENV_DECODE_MAX_DEPTH; depth++)); do
    next=()
    for layer_in in "${frontier[@]}"; do
      env_decode_children "${layer_in}"
      for child in "${ENV_DECODE_CHILDREN[@]}"; do
        [[ -n "${child}" ]] || continue
        if env_decode_seen "${child}"; then continue; fi
        work=$((work + ${#child}))
        if ((work > ENV_DECODE_MAX_WORK)); then
          ENV_DECODE_UNBOUNDED=1
          return 0
        fi
        ENV_DECODE_LAYERS+=("${child}")
        next+=("${child}")
      done
    done
    ((${#next[@]} > 0)) || return 0
    frontier=("${next[@]}")
  done
  # The depth bound is reached with layers still pending: refuse if any of them decodes further.
  for layer_in in "${frontier[@]}"; do
    env_decode_children "${layer_in}"
    for child in "${ENV_DECODE_CHILDREN[@]}"; do
      [[ -n "${child}" ]] || continue
      if env_decode_seen "${child}"; then continue; fi
      ENV_DECODE_UNBOUNDED=1
      return 0
    done
  done
  return 0
}

# Does ${1}, at any layer of the fixed-point decoding, contain ${2}? Returns 0 when it does (or when the value
# cannot be looked through, ENV_DECODE_UNBOUNDED=1: the caller treats that as a refusal too).
env_value_leaks_secret() {
  local layer
  env_value_decode_layers "$1"
  for layer in "${ENV_DECODE_LAYERS[@]}"; do
    [[ "${layer}" != *"$2"* ]] || return 0
  done
  ((ENV_DECODE_UNBOUNDED == 0)) || return 0
  return 1
}

# THE EMBEDDED-NEEDLE SEARCH. The decoder above sees a value whose WHOLE token is an encoding; an encoding
# embedded inside longer text (a prefix, a suffix, a separator) is a different string and decodes to nothing
# useful. So the screen also searches every layer for the admin password as it would appear under any
# composition (depth up to 3) of: percent (unreserved kept, or every byte), plus-for-space, hex, base64 and
# base64url -- the last two at all THREE byte alignments, keeping only the characters whose six bits lie
# wholly inside the password (an embedded copy starts at an unknown offset) -- plus the raw password. A needle is
# at least 8 characters, matching is case-insensitive (hex in either case, mixed), and the set is bounded:
# if it would exceed ENV_NEEDLE_MAX the value cannot be screened and is refused.
ENV_NEEDLE_MAX=2000
ENV_NEEDLE_MIN_LENGTH=8
ENV_NEEDLES=()
ENV_NEEDLES_SECRET=""
ENV_NEEDLES_READY=0
ENV_NEEDLES_OVERFLOW=0
ENV_ENC_OUT=()

# Standard base64 of ${1} preceded by ${2} zero bytes, whole six-bit groups only, into the variable ${3}.
env_b64_encode() {
  local LC_ALL=C s="$1" i b bits=0 nbits=0 out=""
  local alpha=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/
  for ((i = 0; i < $2; i++)); do
    bits=$((bits << 8))
    nbits=$((nbits + 8))
    while ((nbits >= 6)); do
      nbits=$((nbits - 6))
      out+="${alpha:$(((bits >> nbits) & 63)):1}"
      bits=$((bits & ((1 << nbits) - 1)))
    done
  done
  for ((i = 0; i < ${#s}; i++)); do
    printf -v b '%d' "'${s:i:1}"
    bits=$(((bits << 8) | b))
    nbits=$((nbits + 8))
    while ((nbits >= 6)); do
      nbits=$((nbits - 6))
      out+="${alpha:$(((bits >> nbits) & 63)):1}"
      bits=$((bits & ((1 << nbits) - 1)))
    done
  done
  printf -v "$3" '%s' "${out}"
}

# Every stable encoding of ${1} (hex digits in BOTH cases, and in their own case: each is encoded again at the next level) into ENV_ENC_OUT.
env_encode_variants() {
  local LC_ALL=C s="$1" i h hu pct_up pct_low pct_all="" pct_all_up="" hex="" hex_up="" full a start end frag n=${#1}
  ENV_ENC_OUT=()
  env_percent_encode "${s}" pct_up pct_low
  ENV_ENC_OUT+=("${pct_up}" "${pct_low}" "${pct_up//%20/+}" "${pct_low//%20/+}")
  for ((i = 0; i < n; i++)); do
    printf -v h '%02x' "'${s:i:1}"
    printf -v hu '%02X' "'${s:i:1}"
    hex+="${h}"
    hex_up+="${hu}"
    pct_all+="%${h}"
    pct_all_up+="%${hu}"
  done
  ENV_ENC_OUT+=("${pct_all}" "${pct_all_up}" "${hex}" "${hex_up}")
  for a in 0 1 2; do
    env_b64_encode "${s}" "${a}" full
    start=$(((8 * a + 5) / 6))
    end=$((8 * (a + n) / 6))
    frag="${full:start:end-start}"
    h="${frag//+/-}"
    ENV_ENC_OUT+=("${frag}" "${h//\//_}")
  done
}

# Build ENV_NEEDLES for the decoded admin password ${1} (cached for the run).
env_admin_needles() {
  local secret="$1" d n v
  local -A seen=() seen_low=()
  local -a level=() next=()
  if ((ENV_NEEDLES_READY == 1)) && [[ "${ENV_NEEDLES_SECRET}" == "${secret}" ]]; then
    return 0
  fi
  ENV_NEEDLES=("${secret,,}")
  ENV_NEEDLES_OVERFLOW=0
  level=("${secret}")
  for ((d = 0; d < 3; d++)); do
    next=()
    for n in "${level[@]}"; do
      env_encode_variants "${n}"
      for v in "${ENV_ENC_OUT[@]}"; do
        ((${#v} >= ENV_NEEDLE_MIN_LENGTH)) || continue
        [[ -z "${seen[${v}]+x}" ]] || continue
        seen["${v}"]=1
        next+=("${v}")
        [[ -z "${seen_low[${v,,}]+x}" ]] || continue
        seen_low["${v,,}"]=1
        ENV_NEEDLES+=("${v,,}")
        if ((${#ENV_NEEDLES[@]} > ENV_NEEDLE_MAX)); then
          ENV_NEEDLES_OVERFLOW=1
          break 3
        fi
      done
    done
    level=("${next[@]}")
  done
  ENV_NEEDLES_SECRET="${secret}"
  ENV_NEEDLES_READY=1
}

# Does any collected decode layer contain a needle (case-insensitively)? Returns 0 when it does.
env_layers_contain_needle() {
  local layer low n
  for layer in "${ENV_DECODE_LAYERS[@]}"; do
    low="${layer,,}"
    for n in "${ENV_NEEDLES[@]}"; do
      [[ "${low}" != *"${n}"* ]] || return 0
    done
  done
  return 1
}

# The deploy admin's password, percent-decoded once (the form the server knows), or empty when the run holds
# no admin URL or the URL carries no password. Sets ENV_ADMIN_PASSWORD_DECODED.
ENV_ADMIN_PASSWORD_DECODED=""
env_admin_password_decoded() {
  local url="${DEPLOY_ADMIN_DATABASE_URL:-}"
  ENV_ADMIN_PASSWORD_DECODED=""
  if [[ "${url}" =~ ^[A-Za-z][A-Za-z0-9+.-]*://([^:@/]+)(:([^@]*))?@ ]]; then
    env_percent_decode "${BASH_REMATCH[3]}" ENV_ADMIN_PASSWORD_DECODED
  fi
}

# THE FLOOR BELOW WHICH A PRESERVED SETTING CANNOT BE SCREENED FOR THE ADMIN PASSWORD. With `x` as the
# password, "the value contains it" is true of almost everything and false of the one thing that matters, so
# the screen is meaningless and the honest answer is not to pretend: the re-run stops, in the configuration
# phase, while nothing has been changed, when there ARE settings to screen and the password is too short to
# screen them against. (Name, URL and role rules apply in every case.) One sentence, quoted by the docs.
ENV_ADMIN_PASSWORD_MIN_LENGTH=8
ENV_ADMIN_PASSWORD_TOO_SHORT_MESSAGE="the deploy admin password is too short to screen preserved settings against; set a password of at least 8 characters or remove the extra settings and re-run."

# THE ONLY SETTINGS A RE-RUN CARRIES OVER THAT THE TEMPLATE DOES NOT SET -- AND THE SHAPE EACH MUST HAVE.
#
# The carry-over used to be "everything except what looks dangerous", and every review round found one more
# way to dress a credential up as something innocuous (percent-encoding in layers, base64, hex of the whole
# admin URL). Enumerating disguises cannot end, so the policy is structural: a key of the previous .env that
# this installer does not set is carried ONLY if it is named below (exact, case-sensitive) AND its value has
# the shape its setting can have AND it passes the admin-secret screen. Everything else is DROPPED from the new
# file, written verbatim to the root-only backup (see write_env_backup), and reported by name.
#
# The list is the non-secret, non-connection settings docs/installation.md and .env.example tell an operator
# to set by hand. WooCommerce credentials and the webhook secret, the Turnstile pair, the scanner settings, the
# domain, the port and the invoice directory are the template's own keys and are preserved by their prompts.
# Secrets (API keys, SMTP passwords, token paths), database URLs and anything not named here are NOT carried: an
# operator who needs one back copies it from the backup. A shape is a name understood by env_value_has_shape.
declare -A ENV_PRESERVE_SHAPES=(
  [TRUSTED_PROXY_IPS]=iplist
  [TRUSTED_PROXY_CIDRS]=iplist
  [REQUIRE_TRUSTED_PROXY_CONFIG]=bool
  [BEHIND_PROXY]=bool
  [RATE_LIMIT_BACKEND]=rate_limit_backend
  [CSP_MODE]=csp_mode
  [ALLOW_DATABASE_RESTORE]=bool
  [ALLOW_DATABASE_RESTORE_UPLOAD]=bool
  [PREFLIGHT_DB_CONNECT]=bool
  [XERO_ALLOWED_TENANT_IDS]=uuidlist
  [XERO_BLOCKED_TENANT_IDS]=uuidlist
  [XERO_ALLOWED_TENANT_NAMES]=names
  [XERO_REQUIRE_DEMO_ORG]=bool
  [XERO_TENANT_ID]=uuidlist
  [XERO_WRITE_ALLOWED_TENANT]=uuid
  [XERO_DAILY_BATCH_LIMIT]=number
  [PRODUCER_HOLD_ENFORCED_DESTINATIONS]=destination_list
  [XERO_WRITES_LIVE_FROM]=iso_utc
  [WC_WRITES_LIVE_FROM]=iso_utc
  [MINTSOFT_WRITES_LIVE_FROM]=iso_utc
  [MINTSOFT_WRITE_ALLOWED]=mintsoft_grant
  [MINTSOFT_USE_BULK_ASN_LOOKUP]=bool
  [MINTSOFT_WEBHOOK_SWEEPER_PAGE_SIZE]=int
  [WC_WRITEBACK_ALLOWED_ORIGIN]=origin
  [OUTBOX_RETRY_BASE_MS]=int
  [OUTBOX_RETRY_JITTER_MS]=int
  [OUTBOX_RETRY_MAX_MS]=int
  [CONNECTOR_FETCH_TIMEOUT_MS]=int
  [CONNECTOR_FETCH_MAX_RESPONSE_BYTES]=int
  [FRESH_AUTH_MAX_AGE_SECONDS]=int
  [INVOICE_PDF_TOKEN_TTL_SECONDS]=int
  [INVOICE_PDF_TOKEN_MAX_TTL_SECONDS]=int
  [DATABASE_RESTORE_MAX_FILE_BYTES]=int
  [SHOPPING_WEBHOOK_MAX_BODY_BYTES]=int
  [SHOPPING_WEBHOOK_READ_TIMEOUT_MS]=int
  [WC_WEBHOOK_INBOX_MAX_ATTEMPTS]=int
  [WC_WEBHOOK_INBOX_PROCESS_PAGE_SIZE]=int
  [WC_WEBHOOK_INBOX_STALE_PROCESSING_MS]=int
  [WC_PENDING_FX_ORDER_NOTIFY_THRESHOLD]=int
  [XERO_ACCOUNTING_OUTBOX_ENABLED]=bool
)
ENV_PRESERVE_MAX_LENGTH=4096

# THE LISTED SETTINGS THAT TIGHTEN BEHAVIOUR. Dropping one of these does not lose a convenience, it silently
# loosens a control: a proxied production that loses REQUIRE_TRUSTED_PROXY_CONFIG gets a preflight warning where it
# used to get a failure; a lost tenant allowlist or write grant changes what the connectors may touch. So for these a
# value that cannot be carried is not "dropped and reported": the re-run REFUSES, in the configuration phase, before
# anything is changed (see the gate after load_existing_env). Every name here must also be a key of
# ENV_PRESERVE_SHAPES (a test enforces it).
ENV_PRESERVE_SECURITY_KEYS=(
  TRUSTED_PROXY_IPS TRUSTED_PROXY_CIDRS REQUIRE_TRUSTED_PROXY_CONFIG BEHIND_PROXY
  RATE_LIMIT_BACKEND CSP_MODE ALLOW_DATABASE_RESTORE ALLOW_DATABASE_RESTORE_UPLOAD
  XERO_ALLOWED_TENANT_IDS XERO_BLOCKED_TENANT_IDS XERO_ALLOWED_TENANT_NAMES XERO_REQUIRE_DEMO_ORG
  XERO_TENANT_ID XERO_WRITE_ALLOWED_TENANT XERO_WRITES_LIVE_FROM WC_WRITES_LIVE_FROM PRODUCER_HOLD_ENFORCED_DESTINATIONS
  MINTSOFT_WRITES_LIVE_FROM MINTSOFT_WRITE_ALLOWED WC_WRITEBACK_ALLOWED_ORIGIN
  FRESH_AUTH_MAX_AGE_SECONDS INVOICE_PDF_TOKEN_TTL_SECONDS INVOICE_PDF_TOKEN_MAX_TTL_SECONDS
  PREFLIGHT_DB_CONNECT XERO_DAILY_BATCH_LIMIT CONNECTOR_FETCH_TIMEOUT_MS CONNECTOR_FETCH_MAX_RESPONSE_BYTES
  DATABASE_RESTORE_MAX_FILE_BYTES
  SHOPPING_WEBHOOK_MAX_BODY_BYTES SHOPPING_WEBHOOK_READ_TIMEOUT_MS XERO_ACCOUNTING_OUTBOX_ENABLED
)
ENV_SECURITY_KEY_UNCARRIABLE_MESSAGE="is a security setting that this installer cannot carry across to the new file (its value is not in a form that setting accepts, or it failed the screen against the deploy admin credential). Correct or remove it and re-run. Nothing has been changed."

# The value the application's dotenv loader would see for a raw value as stored (everything after the first
# '='): CRLF removed, surrounding whitespace trimmed, ONE matching pair of single or double quotes stripped
# (whatever follows the closing quote, such as an inline comment, is ignored), and for an unquoted value an
# inline comment (whitespace then '#') and trailing whitespace removed. Into the variable named by ${2}.
env_effective_value() {
  local v="$1" q rest re='^(([^"\\]|\\.)*)"'
  v="${v%$'\r'}"
  v="${v#"${v%%[![:space:]]*}"}"
  q="${v:0:1}"
  if [[ "${q}" == '"' ]]; then
    rest="${v:1}"
    if [[ "${rest}" =~ ${re} ]]; then v="${BASH_REMATCH[1]}"; v="${v//\\\"/\"}"; else v="${rest}"; fi
  elif [[ "${q}" == "'" ]]; then
    rest="${v:1}"
    if [[ "${rest}" == *"'"* ]]; then v="${rest%%\'*}"; else v="${rest}"; fi
  else
    v="${v%%[[:space:]]#*}"
    [[ "${v}" == \#* ]] && v=""
    v="${v%"${v##*[![:space:]]}"}"
  fi
  printf -v "$2" '%s' "${v}"
}

# A carried value is written in one canonical form that means the same thing to the loader: bare when it is made of
# characters that need no quoting, otherwise inside double quotes (the shapes never admit a double quote, backslash,
# dollar sign or hash, so the quoting is lossless).
env_canonical_value() {
  if [[ "$1" =~ ^[A-Za-z0-9._:/,@+=-]*$ ]]; then
    printf -v "$2" '%s' "$1"
  else
    printf -v "$2" '"%s"' "$1"
  fi
}

# May the old file's key ${1} (raw stored value ${2}) be carried? 0 = yes, with the effective value in
# ENV_PRESERVE_VALUE; 1 = no, with ENV_REFUSAL_REASON. The ONE decision, used by the up-front gate and the writer.
ENV_PRESERVE_VALUE=""
env_preserve_decision() {
  local key="$1" raw="$2" shape
  ENV_PRESERVE_VALUE=""
  ENV_REFUSAL_REASON=""
  shape="${ENV_PRESERVE_SHAPES[${key}]-}"
  if [[ -z "${shape}" ]]; then
    ENV_REFUSAL_REASON="not on the list of settings a re-run carries over"
    return 1
  fi
  env_effective_value "${raw}" ENV_PRESERVE_VALUE
  if ! env_value_has_shape "${shape}" "${ENV_PRESERVE_VALUE}"; then
    ENV_REFUSAL_REASON="the value does not have the shape of a ${shape} setting"
    return 1
  fi
  if env_value_has_residual_escape "${ENV_PRESERVE_VALUE}"; then
    ENV_REFUSAL_REASON="the value still contains a percent-escape after the decode passes"
    return 1
  fi
  env_key_carry_check "${key}" "${ENV_PRESERVE_VALUE}"
}

# Who owns the backup of the previous .env: root. A top-level assignment (not a parameter) so a test rig, which
# is not root, can give the file to its own user the same way DB_CA_PUBLISH_OWNER is handled.
ENV_BACKUP_OWNER="root:root"

# Does ${2} have the shape ${1}? Each shape is the REAL format the application parses that setting from (read from
# the code that reads it, lib/ and app/, not guessed), as a closed character set with a bounded length. A generic
# "identifier" shape would admit any hex or base64 token, which is how a reversible encoding of a credential could
# ride in a tenant list; a UUID list admits only UUIDs. The application trims list entries and reads switches
# case-insensitively, and so does this.
#   bool                1 true yes on 0 false no off (any case), or empty        [isTruthy / readEnvSwitch]
#   iplist              comma-separated IPv4/IPv6 (optional [..], :port, /bits) [request-ip.ts parseEnvList]
#   uuid / uuidlist     one UUID / comma-separated UUIDs (Xero tenant ids)       [tenant-guard.ts, grant]
#   names               comma-separated organisation names                        [tenant-guard.ts]
#   int / number        digits / digits with an optional fraction                 [parsePositiveIntegerEnv etc.]
#   iso_utc             ISO-8601 UTC instant with an explicit Z                   [producer-disposition.ts]
#   destination_list    comma-separated xero | mintsoft | woocommerce, or all     [producer-seam.ts]
#   origin              http(s)://host[:port][/]                                  [outbound-write-grant.ts]
#   mintsoft_grant      <base URL>|<ClientId>[|login=<user>]                      [outbound-write-grant.ts]
#   rate_limit_backend  memory | redis (or empty)                                 [rate-limit.ts]
#   csp_mode            enforce | report-only | off (or empty)                    [csp.ts]
env_value_has_shape() {
  local shape="$1" value="$2" re entry n=0
  local -a entries=()
  local uuid='[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}'
  [[ ${#value} -le ${ENV_PRESERVE_MAX_LENGTH} ]] || return 1
  # An empty value means "not set" to the application for every one of these; it is carried (and harmless).
  [[ -n "${value}" ]] || return 0
  case "${shape}" in
    bool) re='^(1|true|yes|on|0|false|no|off)?$'; [[ "${value,,}" =~ ${re} ]] ;;
    rate_limit_backend) re='^(memory|redis)?$'; [[ "${value,,}" =~ ${re} ]] ;;
    csp_mode) re='^(enforce|report-only|off)?$'; [[ "${value,,}" =~ ${re} ]] ;;
    int) re='^[0-9]{1,16}$'; [[ "${value}" =~ ${re} ]] ;;
    number) re='^[0-9]{1,16}(\.[0-9]{1,6})?$'; [[ "${value}" =~ ${re} ]] ;;
    uuid) re="^${uuid}\$"; [[ "${value}" =~ ${re} ]] ;;
    uuidlist | iplist | names)
      IFS=, read -r -a entries <<< "${value}"
      [[ ${#entries[@]} -ge 1 && ${#entries[@]} -le 64 ]] || return 1
      for entry in "${entries[@]}"; do
        entry="${entry#"${entry%%[![:space:]]*}"}"
        entry="${entry%"${entry##*[![:space:]]}"}"
        case "${shape}" in
          uuidlist) re="^${uuid}\$" ;;
          names) re="^[A-Za-z0-9][A-Za-z0-9 ._&'()/+-]{0,99}\$"; [[ ${#value} -le 120 ]] || return 1 ;;
          iplist)
            [[ -n "${entry}" ]] || continue
            [[ "${entry}" == *.* || "${entry}" == *:* ]] || return 1
            re='^\[?[0-9A-Fa-f:.]{2,45}\]?(:[0-9]{1,5})?(/[0-9]{1,3})?$'
            ;;
        esac
        [[ "${entry}" =~ ${re} ]] || return 1
        n=$((n + 1))
      done
      [[ "${shape}" == iplist ]] || [[ ${n} -ge 1 ]]
      ;;
    destination_list)
      re='^ ?(all|xero|mintsoft|woocommerce)( ?, ?(all|xero|mintsoft|woocommerce))* ?$'
      [[ "${value}" =~ ${re} ]]
      ;;
    iso_utc) re='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,3})?)?Z$'; [[ "${value}" =~ ${re} ]] ;;
    origin) re='^https?://(\[[0-9A-Fa-f:]{2,45}\]|[A-Za-z0-9.-]{1,253})(:[0-9]{1,5})?/?$'; [[ "${value}" =~ ${re} ]] ;;
    mintsoft_grant)
      re='^https?://[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)? ?\| ?[1-9][0-9]{0,9}( ?\| ?login=[A-Za-z0-9._@+-]{1,128})?$'
      [[ "${value}" =~ ${re} ]]
      ;;
    *) return 1 ;;
  esac
}

# After the decode passes env_value_leaks_secret() makes, does the value STILL contain a percent-escape? Then
# it is encoded more deeply than the screen looks, and it is refused rather than passed on the strength of
# having found nothing.
env_value_has_residual_escape() {
  local v="$1" next pass
  for ((pass = 0; pass < 4; pass++)); do
    env_percent_decode "${v}" next
    [[ "${next}" != "${v}" ]] || break
    v="${next}"
  done
  [[ "${v}" =~ %[0-9A-Fa-f]{2} ]]
}

# The keys render_app_env_file() writes. Listed here because the gate that needs them runs long before that
# function is defined; tests/scripts/env-rewrite-preservation.test.ts fails if this list and the template
# ever disagree.
ENV_TEMPLATE_KEYS=(NODE_ENV IMS_INSTANCE_ROLE APP_PORT AUTH_SECRET SETTINGS_ENCRYPTION_KEY DATABASE_URL NEXT_PUBLIC_APP_URL AUTH_URL REDIS_URL REDIS_PASSWORD REDIS_KEY_PREFIX WC_STORE_URL WC_CONSUMER_KEY WC_CONSUMER_SECRET WC_WEBHOOK_SECRET CRON_SECRET NEXT_PUBLIC_TURNSTILE_SITE_KEY TURNSTILE_SECRET_KEY BACKUP_DIR UPLOAD_STORAGE_DIR PUBLIC_UPLOAD_STORAGE_DIR INVOICE_PDF_STORAGE_DIR FILE_SCAN_MODE FILE_SCAN_COMMAND_ARGV FILE_SCAN_COMMAND FILE_SCAN_NAME FILE_SCAN_ENV_ALLOWLIST FILE_SCAN_TIMEOUT_MS)

# The keys of the previous .env that this installer does not set: the ones that would be carried.
ENV_UNOWNED_EXISTING_KEYS=()
env_unowned_existing_keys() {
  local key owned t
  ENV_UNOWNED_EXISTING_KEYS=()
  for key in "${!EXISTING_ENV[@]}"; do
    owned=false
    for t in "${ENV_TEMPLATE_KEYS[@]}"; do
      [[ "${t}" == "${key}" ]] && owned=true
    done
    # Only a key that COULD be carried needs screening against the admin password; the rest is dropped.
    ${owned} || [[ -z "${ENV_PRESERVE_SHAPES[${key}]-}" ]] || ENV_UNOWNED_EXISTING_KEYS+=("${key}")
  done
}

ENV_REFUSAL_REASON=""
env_key_carry_check() {
  local key="$1" value="$2" upper admin_user="" admin_pass="" url="${DEPLOY_ADMIN_DATABASE_URL:-}"
  local lower_value="${value,,}" form layer
  local -a pass_forms=() user_forms=()
  upper="${key^^}"
  ENV_REFUSAL_REASON=""
  case "${upper}" in
    DIRECT_URL | *DATABASE*URL* | *DB_URL* | *_DB_*URL* | *MIGRATION* | *ADMIN* | *SUPERUSER* | *POSTGRES* | PG*)
      ENV_REFUSAL_REASON="the name looks like a database connection setting"
      return 1
      ;;
  esac
  if [[ "${lower_value}" == *postgres://* || "${lower_value}" == *postgresql://* ]]; then
    ENV_REFUSAL_REASON="the value is a PostgreSQL connection URL"
    return 1
  fi
  if [[ "${value}" =~ ://[^/@[:space:]]*:[^/@[:space:]]+@ ]]; then
    ENV_REFUSAL_REASON="the value is a URL with a password in it"
    return 1
  fi
  # A libpq keyword/value connection string (`host=db user=x password=y`), quoted or not, spaced or not.
  # A password setting in a hand-added variable is a credential whatever role it belongs to.
  if [[ "${lower_value}" =~ (^|[[:space:]\'\"])password[[:space:]]*= ]]; then
    ENV_REFUSAL_REASON="the value is a connection string with a password setting"
    return 1
  fi
  if [[ "${url}" =~ ^[A-Za-z][A-Za-z0-9+.-]*://([^:@/]+)(:([^@]*))?@ ]]; then
    admin_user="${BASH_REMATCH[1]}"
    admin_pass="${BASH_REMATCH[3]}"
    # The credential as it appears in the URL (percent-encoded), decoded, and re-encoded in both hex
    # cases: a copy may have been written in any of them.
    local decoded_user decoded_pass enc_up enc_low
    env_percent_decode "${admin_user}" decoded_user
    env_percent_decode "${admin_pass}" decoded_pass
    user_forms=("${admin_user}" "${decoded_user}")
    pass_forms=("${admin_pass}" "${decoded_pass}")
    env_percent_encode "${decoded_pass}" enc_up enc_low
    pass_forms+=("${enc_up}" "${enc_low}")
    env_percent_encode "${decoded_user}" enc_up enc_low
    user_forms+=("${enc_up}" "${enc_low}")
    # Screened only when long enough for a substring match to mean something; a shorter password with
    # settings to screen is refused up front by the caller (ENV_ADMIN_PASSWORD_MIN_LENGTH).
    if [[ ${#decoded_pass} -ge ${ENV_ADMIN_PASSWORD_MIN_LENGTH} ]]; then
      env_value_decode_layers "${value}"
      if ((ENV_DECODE_UNBOUNDED != 0)); then
        ENV_REFUSAL_REASON="the value is encoded too deeply to screen for the deploy admin's password"
        return 1
      fi
      env_admin_needles "${decoded_pass}"
      if ((ENV_NEEDLES_OVERFLOW != 0)); then
        ENV_REFUSAL_REASON="the value cannot be screened for the deploy admin's password (too many encodings to search)"
        return 1
      fi
      if env_layers_contain_needle; then
        ENV_REFUSAL_REASON="the value contains the deploy admin's password"
        return 1
      fi
      for form in "${pass_forms[@]}"; do
        for layer in "${ENV_DECODE_LAYERS[@]}"; do
          if [[ "${layer}" == *"${form}"* ]]; then
            ENV_REFUSAL_REASON="the value contains the deploy admin's password"
            return 1
          fi
        done
      done
    fi
    for form in "${user_forms[@]}"; do
      [[ -n "${form}" ]] || continue
      if [[ "${value}" == *"://${form}:"* || "${value}" == *"://${form}@"* ]] \
        || [[ "${lower_value}" =~ (^|[[:space:]\'\"])user[[:space:]]*=[[:space:]]*[\'\"]?"${form,,}"([[:space:]\'\"]|$) ]]; then
        ENV_REFUSAL_REASON="the value names the deploy admin role as a connection user"
        return 1
      fi
    done
  fi
  return 0
}

run_as_user() {
  local user="$1"
  shift
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$user" -- "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo -u "$user" "$@"
  else
    su -s /bin/bash -c "$(printf '%q ' "$@")" "$user"
  fi
}

github_api() {
  local method="$1" path="$2" payload="${3:-}"
  local response_file status auth_config
  # THE TOKEN IS READ BY curl FROM ITS STANDARD INPUT AS A CONFIG LINE, not given as `-H "Authorization: ..."`: a header
  # argument is on curl's command line, readable by every local account for as long as the request lasts (o3d-kb3dq).
  auth_config="header = \"Authorization: Bearer ${GITHUB_DEPLOY_KEY_TOKEN//[\\\"]/}\""
  response_file="$(mktemp -t ims-github.XXXXXX)"
  if [[ -n "${payload}" ]]; then
    status="$(curl -sS -o "${response_file}" -w '%{http_code}' \
      -K - \
      -X "${method}" \
      -H "Accept: application/vnd.github+json" \
      -H "Content-Type: application/json" \
      --data "${payload}" \
      "https://api.github.com${path}" <<< "${auth_config}")"
  else
    status="$(curl -sS -o "${response_file}" -w '%{http_code}' \
      -K - \
      -X "${method}" \
      -H "Accept: application/vnd.github+json" \
      "https://api.github.com${path}" <<< "${auth_config}")"
  fi
  if [[ ! "${status}" =~ ^2 ]]; then
    cat "${response_file}" >&2
    rm -f "${response_file}"
    die "GitHub API request failed (${method} ${path}) with status ${status}."
  fi
  cat "${response_file}"
  rm -f "${response_file}"
}

derive_github_repo_ref() {
  local url="$1" repo_ref=""
  if [[ "${url}" =~ ^git@github\.com:([^/]+/[^/]+?)(\.git)?$ ]]; then
    repo_ref="${BASH_REMATCH[1]}"
  elif [[ "${url}" =~ ^https://github\.com/([^/]+/[^/]+?)(\.git)?$ ]]; then
    repo_ref="${BASH_REMATCH[1]}"
  fi
  repo_ref="${repo_ref%.git}"
  if [[ -n "${repo_ref}" ]]; then
    printf '%s\n' "${repo_ref}"
  fi
}

git_repo_uses_ssh() {
  local url="$1"
  [[ "${url}" =~ ^git@github\.com: ]] || [[ "${url}" =~ ^ssh://git@github\.com/ ]]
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

header() {
  echo ""
  echo -e "${BOLD}${BLUE}============================================================================${RESET}"
  echo -e "${BOLD}${BLUE}  $*${RESET}"
  echo -e "${BOLD}${BLUE}============================================================================${RESET}"
  echo ""
}

# ---------------------------------------------------------------------------
# WHY EVERY PROTECTED PUBLICATION CONSTANT BELOW IS `readonly` (o3d-secops, Codex HIGH)
#
# tests/scripts/shell-symbol.ts proves each of these names is assigned EXACTLY ONCE at script
# scope, and the entrypoint tests compare the value across all three scripts. That is a claim
# about ASSIGNMENT SYNTAX, and bash does not need an assignment word to change a variable:
#
#     printf -v PUBLISH_STAGE_DIRNAME %s ../../attacker
#     read PUBLISH_STAGE_DIRNAME <<<'../../attacker'
#     declare -n ref=PUBLISH_STAGE_DIRNAME; ref=../../attacker
#     (( PUBLISH_STAGE_DIRNAME = 0 ))
#
# Not one of those is a `NAME=` word, all four take effect, and each one re-aims the staging
# directory every publication passes through — or, for the other names here, the trust root a
# destination is checked against and the path it is published to. A scanner can only catch them
# by ENUMERATING them, which is the losing shape three earlier rounds on this branch already
# replaced with an authority: the command-position rule gave way to a parse fact, the lexer was
# paired with bash's own parser, the trusted-root list gave way to a walk from /.
#
# SO THE AUTHORITY IS BASH. `readonly` at the canonical declaration makes bash refuse every
# mutation path, including the ones nobody has listed; the scanner keeps the job it can do —
# proving there is exactly one declaration — and now also asserts the `readonly` is still
# there, so deleting this word fails a test rather than silently reopening the surface.
#
# NOTHING IN ANY ENTRYPOINT REASSIGNS ONE OF THEM. That was checked before this was applied and
# is asserted by tests/scripts/install-root-safe-writes.test.ts, which also runs each of the four
# mutations above against the shipped declaration under a real bash and requires a refusal.
#
# AND THE SHARED LIBRARY IS UNDER THE SAME RULE (o3d-secops r2, Codex HIGH). The first round of
# this applied the word to the entrypoints and stopped at the file boundary, leaving
# scripts/lib/db-fence-protected.sh — which names the recovery root, the protected tree and the
# EXECUTABLE HELPER — as ordinary mutable variables, on the grounds that the fence harnesses
# source it and then point its /etc literals at a scratch directory. That was a property of where
# the HARNESS substituted, not of the library: it redirects the one trust-root literal in the
# shipped text now, and the library's sixteen protected constants carry the word at their own
# canonical declarations. See the block above them there for which names and why.
#
# ONE CONSEQUENCE, STATED HERE BECAUSE IT IS ABOUT THIS FILE: a second `source` of that library in
# one shell is now FATAL — the second `readonly NAME=` is an error and `set -e` takes it. Each
# entrypoint sources it exactly once, and a test requires that.
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Defaults (overridden by prompts or --non-interactive env vars)
# ---------------------------------------------------------------------------
readonly APP_NAME="one-two-inventory"
APP_USER="imsapp"
readonly APP_DIR="/opt/${APP_NAME}"
readonly DATA_DIR="/var/lib/${APP_NAME}"
readonly LOG_DIR="/var/log/${APP_NAME}"
BACKUP_DIR="${DATA_DIR}/backups"
UPLOAD_STORAGE_DIR="${DATA_DIR}/uploads"
PUBLIC_UPLOAD_STORAGE_DIR="${DATA_DIR}/public-uploads"
# Connector-downloaded invoice PDFs. The application falls back to ./data/invoices under its
# working directory when this is unset, and `npm run preflight:production` REFUSES that fallback
# (it must be explicit and it must exist), so a stock install has to write the variable and create
# the directory or it fails its own readiness gate.
INVOICE_PDF_STORAGE_DIR="${DATA_DIR}/invoice-pdfs"
# The crontab reconciliation lock is composed from ${CUTOVER_ROOT_DIR} by crontab_lock_paths(),
# just below the library that defines it — the two components live in scripts/lib/crontab-lock.sh
# and nowhere else, because deploy.sh and update.sh compose the same path from the same root-owned
# namespace and the application derives it from the identical literal
# (lib/crontab-reconcile-lock.ts, CRONTAB_RECONCILE_LOCK_ROOT). It is NOT under ${DATA_DIR} any
# more: that directory belongs to ${APP_USER}, which could rename the lock directory aside inside
# it (o3d-txoe).
NGINX_CONF="/etc/nginx/sites-available/${APP_NAME}"
NODE_VERSION="26"
readonly DEPLOY_SSH_DIR="${DATA_DIR}/git-ssh"
DEPLOY_SSH_KEY_PATH="${DEPLOY_SSH_DIR}/id_ed25519"
readonly DEPLOY_SSH_KNOWN_HOSTS="${DEPLOY_SSH_DIR}/known_hosts"

# ---------------------------------------------------------------------------
# THE UPGRADE CUTOVER FENCE (o3d-2sm1.3)
# ---------------------------------------------------------------------------
# THIS INSTALLER IS A SUPPORTED UPGRADE ENTRYPOINT. It reads back the .env a previous
# run wrote, preserves the secrets it cannot re-mint, keeps a working REDIS_URL, and
# says so throughout — it is explicitly designed to be run again over an existing
# installation. And until now it applied `prisma migrate deploy` with the existing
# service RUNNING and the existing crontab LIVE, which is the exact defect o3d-2sm1.1
# removed from deploy.sh and update.sh: the predecessor binary keeps writing while the
# schema moves under it. A refund-reversal witness column lands NULL on every row the
# old binary inserts and its own retry then clears the accounting invariant's only
# bound; a shopping-sync discriminator can be OVERWRITTEN by the old binary in a way
# neither repairable nor detectable. An upgrade path with that defect is not less
# dangerous for being called "install".
#
# So a re-run over an existing installation now performs the same sequence deploy.sh and
# update.sh do — AND IN THE SAME ORDER (o3d-2sm1.5, Codex r4 CRITICAL):
#
#   build -> validate -> stop and drain every writer -> migrate -> drift -> object access
#         -> verify -> seed -> bootstrap -> start -> health
#
# The order this comment used to describe put the BUILD inside the stopped window — after
# the migration and the verification — which inverts this branch's founding premise
# (everything that can reject a release must reject it while the predecessor is still up)
# on the entrypoint the docs say follows the same sequence. A TypeScript error costs
# nothing on deploy.sh; here it left the service stopped, cron fenced, the schema migrated
# and the connection fence held.
#
# The SEED and the BOOTSTRAP deliberately stay inside the window. They are not validations
# that can reject a release; they are writes, and they need the schema the migration has
# just applied. Running them before the stop would have new code writing to the old schema
# — the overlap this whole order exists to prevent.
#
# and the same three fences, established in the same order and with the same rules:
#
#   * THE REBOOT FENCE is a drop-in carrying `AssertPathExists=!<marker>`, installed
#     and VERIFIED against `systemctl show -p DropInPaths` BEFORE the stop. Not
#     `systemctl mask`: this unit's own file lives in /etc/systemd/system, which is
#     where the mask symlink would have to go, and `mask --runtime` lives in /run,
#     which the reboot it exists to survive erases.
#   * THE CRON FENCE comments the whole crontab out, from a verbatim backup taken once,
#     and restores it only once the new service has been started.
#   * THE CONNECTION FENCE revokes CONNECT from EVERY grantee that holds it directly —
#     the application role, PUBLIC, and any other role with a direct grant (o3d-2sm1.5,
#     Codex r4 HIGH: revoking from two of them left a monitoring or BI role terminated by
#     the drain and reconnected a moment later, for the whole migration, while every
#     header said the database was held closed) — for the window. It is RELEASED on a failure before the migration was invoked and
#     HELD on one at or after it — releasing there would let the application reconnect
#     to a schema in an unknown state. Every step inside the window that touches the
#     database runs through MIGRATION_DATABASE_URL, which is the privileged connection
#     while the fence is up. IT IS MANDATORY for an existing installation (o3d-2sm1.4,
#     Codex r3 HIGH): exit 3 from the fence script means CONNECT was NOT revoked, and a
#     fence you know is absent is not a degraded fence but no fence, so it aborts rather
#     than falling back to a point-in-time probe anything may connect after. Whether the
#     privileged connection exists at all is checked BEFORE the stop, by RUNNING the fence
#     script in `--preflight` mode rather than by checking that the file exists (o3d-2sm1.5,
#     Codex r4 HIGH: the file-exists check passed while the script itself could not start,
#     its dependency being a devDependency and the documented manual upgrade running
#     `npm ci --omit=dev` — an outage after the stop, for a missing import).
#
#     AND THE MIGRATION RUNS AS THE APPLICATION ROLE (o3d-2sm1.5, Codex r4 CRITICAL). This
#     installer makes the APPLICATION role the database owner, and the fence refuses when
#     the admin role IS the application role — so the only fenceable configuration is a
#     separate SUPERUSER admin, and every table, index and sequence a migration created
#     through it was owned by that superuser with no grant to the application. Nothing in
#     the pipeline could see it: prisma, the drift check and the verification hook all
#     share the admin connection and read everything perfectly. So MIGRATION_DATABASE_URL
#     carries `options=-c role=<app role>` — it CONNECTS as the admin, which is what keeps
#     the fence effective, and RUNS AS the application role, which is what makes the fenced
#     path leave the database exactly as an unfenced one would. And it is not taken on
#     trust: scripts/check-app-db-object-access.mjs asks the database, after the migration,
#     whether the APPLICATION role can use each table, view and sequence, and fails the
#     install if not.
#
#     A FAILED REBOOT-FENCE INSTALL LEAVES NOTHING BEHIND (o3d-2sm1.5, Codex r4 CRITICAL).
#     The marker went down first, then the drop-in, then the reload, then the verify, and
#     any failure after that first line returned into a `die` with FENCE_ARMED still false
#     — so the trap did nothing and the marker stayed, invisible until the next reboot
#     refused to start the unit. The install now removes exactly what that call created.
#
#     AND THERE IS A POINT OF NO RETURN. Once the new build has answered its health check
#     — which this cutover previously did not have at all — nothing tears it down: a
#     failure in nginx, hardening, log rotation or the cron restore is reported, with the
#     commands to finish by hand, and the service is left running.
#
# WHAT COUNTS AS AN EXISTING INSTALLATION (o3d-2sm1.4, Codex r3 HIGH). Not only the new
# systemd unit and an active crontab: this script also supports, and below removes,
# installations run under PM2. Detecting only the new unit meant a PM2-run installation
# was never recognised, so nothing was fenced, nothing was stopped, and the migration ran
# with the old binary live — the defect this cutover exists to close, on the launcher the
# cutover was written to remove. `upgrade_in_place` now also answers yes to a PM2 daemon,
# a `pm2-<user>` unit, an ${APP_DIR}/.pm2 home, or any node process whose working directory
# IS the app directory; and `stop_legacy_launchers` stops, disables and deletes all of them
# BEFORE the migration.
#
# AND `schema_touched` IS WRITTEN AND FLUSHED BEFORE PRISMA IS INVOKED (Codex r3 CRITICAL),
# because a SIGKILL or a power cut mid-migration never reaches the exit trap that used to
# write it — and a marker saying the schema was never touched is read by the next run's
# adoption as licence to release the fence over a half-migrated schema.
#
# A FIRST INSTALL FENCES NOTHING, and that is not an oversight: there is no service,
# no crontab and no data, so there is no writer to stop and no cutover to survive.
# ---------------------------------------------------------------------------
UPGRADE_EXISTING=false
# WHY this run is fenced, in the words every refusal on the fenced path prints. Set by the branch
# below and read by require_fenceable_database(), so an operator who is told the database must be
# held closed is told WHICH of the two reasons put them there (o3d-2sm1.5 r36, Codex CRITICAL).
FENCED_CUTOVER=false
CUTOVER_REASON=""
# THE FENCE STATE MACHINE (phases added o3d-2sm1.5, Codex r7 HIGH). Four phases, one
# direction only, and on_cutover_exit does something different in each:
#
# THE PHASE IS ALSO WRITTEN DOWN. A run that is killed never reaches its trap, so the phase it
# had reached has to survive in the marker for the NEXT run to read: write_cutover_marker()
# records `phase=arming|stopping`, and adoption resumes an interrupted `arming` — installation
# still active, schema untouched — instead of stopping a service nobody had touched
# (o3d-2sm1.5, Codex r8 HIGH). See marker_phase() and resume_from_interrupted_arming().
#
#   none      Nothing this run created needs undoing; the trap just exits.
#   arming    CUTOVER_ARMING=true. Reversible cutover state exists — the reboot-fence
#             drop-in and marker, the cron fence — and NOTHING has been asked to stop. The
#             existing installation is up and healthy. A failure here is UNDONE: the
#             crontab goes back verbatim, the drop-in and marker THIS run wrote are
#             removed, and nothing is stopped. See unwind_arming().
#   stopping  FENCE_ARMED=true. A stop has been ATTEMPTED, or a previous run's fence was
#             adopted and its stop already happened.
#   serving   PAST_POINT_OF_NO_RETURN=true. The new build proved it is the process on the
#             port; nothing below may take that away.
#
# The arming phase exists because it was missing: FENCE_ARMED used to be raised before
# `fence_cron`, so an unwritable crontab backup, a failed chmod, a broken pipeline or a
# `crontab` returning non-zero reached the trap looking exactly like a failed migration —
# and the trap STOPPED a service nobody had touched and kept the reboot fence, over a schema
# that had not moved. A failure in the cheap, reversible step ran the expensive,
# outage-causing machinery.
CUTOVER_ARMING=false
FENCE_ARMED=false
# `prisma migrate deploy` HAS BEEN INVOKED. Persisted and flushed BEFORE Prisma is invoked
# (o3d-2sm1.4, Codex r3 CRITICAL): a SIGKILL or a power cut during the migration never
# reaches the exit trap, so a flag that only lives in shell memory leaves a marker saying
# `schema_touched=false` — and the next run's adoption reads exactly that byte and RELEASES
# the connection fence over a half-migrated schema. See mark_schema_touched().
SCHEMA_TOUCHED=false
# Is the connection fence standing RIGHT NOW? Not the same question as SCHEMA_TOUCHED: the
# start step releases the fence while SCHEMA_TOUCHED stays true, so a failure to start must
# not report a fence that is no longer there (Codex r3 HIGH).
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
CRON_FENCED=false
# Did THIS run write the crontab backup? The arming unwind restores from it; an ADOPTED
# backup belongs to a previous run's still-standing fence and must not be touched.
CRON_BACKUP_CREATED=false
CUTOVER_STEP="startup"
# ---------------------------------------------------------------------------
# THE CUTOVER NAMESPACE, AND THERE IS EXACTLY ONE (o3d-2sm1.5, Codex r9 HIGH).
#
# deploy.sh used to keep its marker, cron backup, connection-fence state and lock under
# /var/lib/ims-deploy while this script and update.sh kept theirs under the application data
# directory. The failure banner below nevertheless tells the operator that scripts/deploy.sh
# "adopts this fence", and following that instruction ran deploy.sh against a namespace
# holding none of it: no marker to adopt, no cron backup to reuse, no connection-fence state
# to hold — so it took a fresh backup of an ALREADY FENCED crontab, rewrote the shared
# drop-in, and could finish reporting success with the scheduled writers still commented out
# and this run's marker orphaned. A documented guarantee the code did not deliver.
#
# So all four paths are resolved by the SAME expression in all three scripts, defaulting to
# the application data directory — what the installed unit's AssertPathExists= already names
# and what docs/installation.md documents for a manual fence.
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
FENCE_DROPIN_DIR="/etc/systemd/system/${APP_NAME}.service.d"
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
# ${APP_DIR}/.env has come to say by exec time, DATABASE_URL is the snapshot's.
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
# ${IMS_CUTOVER_ENV_DIR:-/etc/ims-cutover}, and update.sh sources ${APP_DIR}/.env into the
# environment AS ROOT before it resolves this line — so the variable that chose where the
# snapshot goes was one THE APPLICATION USER WRITES. That hands back the entire point of the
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
# variable the application can set. This script never put ${APP_DIR}/.env into its environment at
# all — it reads one key at a time with env_file_value() — and since r25 update.sh does the same,
# so no IMS_* line in that file becomes a variable in any of the three entrypoints.
readonly DB_ENV_SNAPSHOT_DIR="/etc/ims-cutover"
readonly DB_ENV_SNAPSHOT_FILE="${DB_ENV_SNAPSHOT_DIR}/db-identity-snapshot.env"
DB_ENV_SNAPSHOT_DROPIN_NAME="zz-deploy-db-identity.conf"
DB_ENV_SNAPSHOT_DROPIN_FILE="${FENCE_DROPIN_DIR}/${DB_ENV_SNAPSHOT_DROPIN_NAME}"
# THE TRUST ROOT, AT A PATH ALL THREE PRINCIPALS CAN OPEN (o3d-2sm1.5 r46, Codex MEDIUM).
#
# THE FINDING. r45 validated the operator's DB_SSLROOTCERT with `[[ -f && -r ]]`, and this script
# runs as root — so `-r` proved that ROOT can read it and nothing else. Three different principals
# open that file: the authentication-request reader runs as root, the `psql` credential probes run
# as the `postgres` OS user (pg_endpoint_psql() goes through run_as_user), and the SERVICE runs as
# ${APP_USER}. A CA at mode 0600 under `postgres` passes both checks the installer makes and then
# fails when the application starts — after the migration, after the cutover, with the fence down.
# And nothing constrained who could WRITE it, so a CA the application account owns could be
# replaced between the probe and the start, moving the trust root out from under everything this
# gate just vouched for.
#
# SO THE BYTES ARE PUBLISHED, NOT THE PATHNAME. publish_db_ca() parses the operator's file, writes
# the certificates it found here — root-owned, 0644, in a root-owned 0755 directory — and repoints
# DB_SSLROOTCERT at THAT path. From that point the URL's `sslrootcert=`, the reader's
# `--sslrootcert=` and psql's PGSSLROOTCERT are the same characters, and that file is readable by
# every UID and writable by root alone. verify_db_ca_published() re-checks the digest and the modes
# at each principal's boundary.
#
# AND THE PATH IS THE DIGEST OF WHAT IS IN IT (o3d-2sm1.5 r47, Codex HIGH). It was one fixed
# `db-ca.crt`, and on an UPGRADE the installed DATABASE_URL already names that file. Publishing a
# candidate therefore REPLACED the trust root the running installation verifies against, before any
# connection had proved the candidate — so a wrong, stale or malformed CA, or any later refusal,
# left the box with a durable trust root nothing could connect through, while the refusal said
# "nothing has been changed on this host". That is this branch's oldest shape: the irreversible act
# before the proof, exactly as the fence adoption and the credential rotation had it.
#
# A content-addressed name removes the act rather than merely re-ordering it. `db-ca-<sha256>.crt`
# is derived from the published bytes, so a candidate whose bytes differ from the installed
# generation's CANNOT land on the installed generation's path — there is no ordering to get wrong
# and no window to be killed in. A candidate whose bytes are identical lands on the same path and
# writes the same content, which is what makes re-running an unchanged installation a no-op. The
# persisted URL is what selects a generation, and it is rewritten only where it always was: at the
# environment-file publication and the identity snapshot, both far below every probe.
#
# THE OLD GENERATIONS ARE KEPT SO A ROLLBACK HAS SOMETHING TO ROLL BACK TO. prune_db_ca_generations()
# runs at the END of a successful install and keeps: the generation this run published, the
# generation the PREVIOUS installed DATABASE_URL named (unconditionally — that is the rollback
# target), and the ${DB_CA_GENERATIONS_RETAINED} most recently modified of the rest. `ls -lt
# /etc/ims-db-ca/` lists them newest first; re-running the installer with DB_SSLROOTCERT= naming one
# of them republishes it — idempotently, onto its own path — and the next environment file names it
# again. A failed run prunes nothing at all.
#
# A LITERAL, for the reason DB_ENV_SNAPSHOT_DIR is one: a privileged path resolved from a variable
# the application can set is not a privileged path. The owner is a literal beside it so the
# regression rigs — which run as an ordinary user with no root to give a file to, and which lift
# FUNCTIONS rather than these assignments — can measure the mechanism without measuring `chown`.
readonly DB_CA_PUBLISH_DIR="/etc/ims-db-ca"
DB_CA_PUBLISH_OWNER="root:root"
# The generation name, in two halves so prune_db_ca_generations() can glob exactly what
# db_ca_generation_file() emits and nothing else — the publication's own temporary files live in
# the same directory and must not match.
readonly DB_CA_GENERATION_PREFIX="db-ca-"
readonly DB_CA_GENERATION_SUFFIX=".crt"
# How many generations survive a prune BEYOND the two that are never pruned (this run's, and the one
# the previous installation was using). Three is two rotations of headroom on a cluster whose CA
# turns over yearly, and every one of them is a public certificate at 0644 — the cost of keeping
# them is a few kilobytes, and the cost of not keeping them is an operator with no way back.
DB_CA_GENERATIONS_RETAINED=3
# WHICH GENERATION THIS RUN PUBLISHED, AND ITS DIGEST. Both are EMPTY until publish_db_ca() succeeds,
# because that is the honest answer before it does — and because every refusal below quotes the
# path, and a path quoted before anything was written there names a file that does not exist.
DB_CA_PUBLISHED_FILE=""
DB_CA_PUBLISHED_DIGEST=""
# WHAT AN OPERATOR DOES WHEN A REFRESH REFUSES. Every refusal on the CA path ends with this, because
# "nothing has been changed on this host" is a claim an operator has to be able to ACT on, and the
# action is different from the one a first install takes. It is a single line so the two `die`
# messages that quote it cannot drift apart.
DB_CA_REFRESH_FAILURE_ADVICE="NO TRUST ROOT HAS BEEN REPLACED: each CA is published to its own generation under ${DB_CA_PUBLISH_DIR}, named after the digest of its contents, so a candidate can never be written over the generation an installed DATABASE_URL names. If this host already had a working installation it still has one — its environment file still names the generation it named before this run, that file is untouched, and 'systemctl start ${APP_NAME}.service' brings it back exactly as it was. Fix the certificate file and re-run; or, to go back to an earlier CA, 'ls -lt ${DB_CA_PUBLISH_DIR}' lists the retained generations newest first and re-running with DB_SSLROOTCERT= naming one of them republishes it."
# THIS SCRIPT HAS NO --dry-run, AND UNDER `set -u` THAT WAS NOT THE SAME AS `false`
# (o3d-2sm1.5 r45, found while adding a third reader of it).
#
# publish_db_identity_snapshot() and remove_db_identity_snapshot() were lifted from deploy.sh at
# r23, and deploy.sh declares DRY_RUN beside its argument parser. install.sh has no such flag and
# never declared the variable — so line 1 of the publisher expanded an unset name under
# `set -euo pipefail`, and bash EXITS on that rather than returning non-zero. `f || die "..."`
# does not catch it: `set -e` is suppressed for the left-hand side of `||`, `set -u` is not.
#
# The reachable effect was an install that died with `DRY_RUN: unbound variable` at "Setting up
# application service" — unit written, database migrated, connection fence held, nothing started
# and no explanation. It is declared here, `false`, because that is what this script always is.
DRY_RUN=false
# THE ROUTE GUARANTEE'S DROP-IN (o3d-2sm1.5 r45, Codex HIGH).
#
# The identity snapshot above binds WHICH DATABASE the service connects to. This one binds HOW it
# gets there, and it is a different KIND of instrument: the snapshot is a value this run publishes
# and the service reads, whereas this states a PROPERTY systemd itself enforces —
#
#     UnsetEnvironment=PGSSLMODE PGREPLICATION NODE_PG_FORCE_NATIVE
#
# — which systemd.exec(5) applies "as the final step ... immediately before it is passed to the
# executed process", after every one of the six sources it lists (DefaultEnvironment=,
# systemctl set-environment, the manager's own block, Environment=, EnvironmentFile= and PAM).
#
# THAT IS WHY IT REPLACES THE SURVEY r44 SHIPPED. r44 answered "is any of these three set?" by
# reading the unit's properties and OPENING its environment files. Two things were wrong with
# that and both are the same mistake. An EnvironmentFile= may be a WILDCARD — systemd.exec
# documents the path as one — and `[[ -e "/etc/ims/*.env" ]]` is false for a glob that matches
# files; so a file that sets PGSSLMODE read as absent. And even a literal path was a POINT-IN-TIME
# read: systemd opens it at exec, minutes later, at the far end of a build and a migration, and
# a line added in that window changes the route after the gate has passed. A directive removes
# the variable whatever set it and whenever it was set, so neither question needs asking.
#
# `zz-` SO IT SORTS LAST. systemd applies drop-ins in lexicographic order and an EMPTY
# `UnsetEnvironment=` RESETS the list; a later drop-in could therefore undo this one. The name
# puts it after anything a person is likely to write — and the point is not the name anyway: the
# directive is VERIFIED on the bus, on the COMPOSED unit, after the last daemon-reload, so a
# drop-in that did reset the list is a refusal rather than a silent hole.
#
# IT IS PERMANENT, unlike the identity snapshot. The snapshot pins ONE run's database and is
# removed again before this script exits; there is no run in which the application is supposed to
# take its transport from an ambient variable, so this stays on the host. That is also what covers
# the OTHER two entrypoints: deploy.sh and update.sh start the same unit and neither composes a
# DATABASE_URL of its own, so neither has a transport to derive — what they need is that the
# service they start cannot pick one up, and the directive left here is what gives them that.
DB_ROUTE_DROPIN_NAME="zz-deploy-db-route.conf"
DB_ROUTE_DROPIN_FILE="${FENCE_DROPIN_DIR}/${DB_ROUTE_DROPIN_NAME}"
# ONE lock for all three entrypoints. deploy.sh and update.sh each held their own and this
# script took none at all, so an install could run straight through another cutover.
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
# WHICH BYTES OF THAT HELPER MAY RUN WITH DEPLOY_ADMIN_DATABASE_URL (o3d-2sm1.5 r31, Codex
# CRITICAL). ${DB_FENCE_SCRIPT} is under the application-owned checkout this installer clones or
# copies into place, and until this round every mode here — preflight, fence,
# --print-migration-url, release, and the exit trap's re-fence — executed it from that path with
# an administrative database credential in its environment. On an UPGRADE the checkout is an
# existing installation's tree, owned by the application account, and that account can replace the
# file between any two of those moments.
#
# The rule is stated ONCE, in the library below, and shared with update.sh and deploy.sh: r30
# inverted the precedence in update.sh alone and left this script and deploy.sh reading the old
# one. Nothing here resolves a fence script of its own; db_fence_script_in_use() does, and it
# never returns ${DB_FENCE_SCRIPT}.
#
# SOURCED FROM THIS SCRIPT'S OWN DIRECTORY, WHICH ON AN UPGRADE IS NOT ${APP_DIR}: the installer
# is run from the release being installed, and that is the more trustworthy of the two trees. It
# is read at startup, in the same instant as the body of this file, so it adds no window this
# entrypoint does not already have — unlike the helper, which is executed much later.
# ${IMS_SCRIPT_LIB_DIR} IS NOT RESOLVED HERE ANY MORE. It is pinned to the physical directory of the file
# bash is executing, and vetted, by THE STARTUP BLOCK at the top of this file (o3d-z5be r4/r5), before
# any other code runs. AND "IT ADDS NO WINDOW" ABOVE IS TRUE ONLY OF A TREE NOBODY BUT ROOT CAN WRITE
# (r5, Codex HIGH 1): bash reads this file incrementally and each library later still, so out of a tree
# another account can write that account can change a library between bash starting and the `source`
# below. That invocation is refused at the top of the file, best-effort, and is not supported.
# shellcheck source=lib/db-fence-protected.sh
source "${IMS_SCRIPT_LIB_DIR}/db-fence-protected.sh" || {
  echo "FATAL: ${IMS_SCRIPT_LIB_DIR}/db-fence-protected.sh could not be sourced. It decides which bytes the connection fence may be executed with, and without it this run cannot fence a migration window. Nothing has been changed." >&2
  exit 1
}
# AND THE CRONTAB EXCLUSION, for the same reason and out of the same tree (o3d-p9dq, Codex r26
# HIGH). Round 25 had the flock in this file and nowhere else, so deploy.sh and update.sh — which
# fence and unfence the SAME crontab around their own cutovers — wrote it unserialized. One
# protocol cannot be restated in three scripts and stay one protocol, so it is stated once here:
# prepare_crontab_lock() creates the root-owned lock, with_crontab_lock() is how every shell
# read-modify-write of the crontab is performed, and crontab_lock_paths() composes the path all
# four writers must agree on.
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
publish_privileged_helper_set || {
  echo "FATAL: the root-owned copy of ${IMS_SCRIPT_LIB_DIR} could not be published to ${IMS_DRIVER_HELPER_DIR}: ${IMS_DRIVER_REASON:-no reason was recorded}. Every node helper this run would otherwise execute as root would have to be read back out of a directory the service account owns, minutes from now; it will not do that. Nothing else on this host has been changed — and where the reason above says a publication IS STANDING but could not be made durable (o3d-z5be r4), that publication is a complete, sealed, digested tree and the only thing missing is the flush to disk." >&2
  exit 1
}
# AND THE ROOT-OWNED DEPLOYMENT DRIVER, FROM THE RELEASE THIS RUN IS INSTALLING (o3d-z5be).
#
# THE FINDING WAS NOT ABOUT A HELPER. root ran scripts/update.sh itself out of wherever the operator
# kept it, which the documented commands made ${APP_DIR} — so an account that can rewrite the
# checkout rewrites the script root is about to run, and reading .env safely does not help if the
# reader is application-writable. So the three entrypoints and the library beside them are copied
# into ${IMS_DRIVER_PROGRAM_DIR}, root-owned and writable by nobody else, and docs/installation.md's
# update command is that copy. On that path even the five `source`s above are read out of a tree
# ${APP_USER} cannot touch.
#
# IT IS PUBLISHED HERE, at startup, and not in a later section: this file may itself have been run
# out of an application-owned release checkout, and a copy taken in section 14 would be a copy of
# whatever that tree held in section 14. update.sh refreshes it at the END of a successful update
# from the release it has just deployed, so the copy tracks what is deployed rather than freezing at
# install time; see the block above publish_privileged_driver() there.
#
# WHAT IT DOES NOT CLAIM: it does not authenticate the release. install.sh is run by an operator out
# of a tree they chose, and that choice is the trust root this repository has always had —
# docs/installation.md says so. What is gone is root executing a deployment driver that the service
# account could have replaced in the interval since the previous run.
#
# AND WHAT IT REFUSES TO DO (o3d-z5be r2, Codex HIGH). The operator's choice of tree is the trust
# root for THIS run, and it is not a trust root for every run after it. A checkout an account other
# than root can write — this installer chowns ${APP_DIR} to ${APP_USER}, so a re-run out of the
# application directory is exactly that case — may therefore be run, but not PROMOTED into the copy
# the next privileged run is launched from: that would turn one operator decision into a standing
# arrangement where root executes bytes ${APP_USER} chose. Status 2 is that refusal, and it is a
# WARNING here rather than a `die`: nothing has been changed, the run is not compromised by it, and
# the two ways to get a refreshed driver are in the message. A refusal would stop installs that are
# entitled to proceed. Any other failure is still fatal — a root that cannot create or seal its own
# directory under /etc is a host this installer must not build on.
#
# The EUID test is here rather than inside the function because install.sh's own root check is in
# section 1, hundreds of lines below, and it prints the sentence an operator needs. A non-root run
# reaching this line is `--help`-shaped and publishes nothing.
if [[ "$(id -u)" == "0" ]]; then
  DRIVER_PUBLISH_RC=0
  publish_privileged_driver "$(dirname "${IMS_SCRIPT_LIB_DIR}")" || DRIVER_PUBLISH_RC=$?
  if (( DRIVER_PUBLISH_RC == 2 )); then
    echo "WARNING: the root-owned deployment driver at ${IMS_DRIVER_PROGRAM_DIR} was NOT published from this checkout, and whatever copy was already there is unchanged: ${IMS_DRIVER_REASON:-no reason was recorded}" >&2
    echo "WARNING: this install continues. Until a vouched-for driver stands there, the documented update command has nothing to run — and running update.sh as root out of a tree another account can write is refused and not supported (o3d-z5be r5). Re-run install.sh from a release fetched as root into a newly created directory (see *The supported bootstrap* in docs/installation.md) to publish one." >&2
  elif (( DRIVER_PUBLISH_RC != 0 )); then
    echo "FATAL: the root-owned deployment driver could not be published to ${IMS_DRIVER_PROGRAM_DIR}: ${IMS_DRIVER_REASON:-no reason was recorded}. The next privileged run would then have to be launched out of a tree the service account owns, which is what this publication exists to stop. Nothing else on this host has been changed — and where the reason above says a publication IS STANDING but could not be made durable (o3d-z5be r4), that publication is a complete, sealed, digested tree and the only thing missing is the flush to disk." >&2
    exit 1
  fi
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
DB_OBJECT_ACCESS_SCRIPT="${APP_DIR}/scripts/check-app-db-object-access.mjs"
# THE APPLICATION'S CONNECTION IDENTITY, WHICH THIS INSTALLER OWNS OUTRIGHT (o3d-2sm1.5 r19).
#
# scripts/fence-db-connections.mjs no longer works out where the application connects. Seven
# rounds of deriving it — from the URL, from node-postgres's own resolution, from the deploy
# shell's PG* variables, from the service's environment file, from `systemctl show` — each gave a
# locally correct answer and uncovered another layer beneath it (PassEnvironment=,
# UnsetEnvironment=, wildcard EnvironmentFile= globs, Next's per-mode dotenv overlays, a unit
# with no WorkingDirectory=, DATABASE_URL's own precedence chain). The question is unbounded,
# because the composition rules belong to systemd, Next and libpq at once. So the fence is TOLD,
# and refuses if it is not.
#
# HERE THERE IS NOTHING TO PARSE AND NOTHING TO GUESS. This script PROMPTS for DB_HOST, DB_PORT,
# DB_NAME and DB_USER, CREATEs the role and the database with them, and COMPOSES DATABASE_URL out
# of them further down. The four values below are those same variables, and they are filled in at
# that point — deliberately EMPTY until then, so a fence reached before the database exists (an
# exit trap on an early failure) refuses rather than fencing an unnamed connection.
DB_FENCE_IDENTITY_ARGS=()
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
# ---------------------------------------------------------------------------
# WAS THE DATABASE CREATED BY THIS RUN? (o3d-2sm1.5 r36, Codex CRITICAL)
#
# THE DEFECT. r35's policy — a first install performs no credentialed fence execution — rested on
# a premise it never checked: "there is no writer to stop, because the database was created by
# this run". upgrade_in_place() asks four questions and every one of them is about THIS HOST: the
# service unit, the crontab, PM2, and processes whose working directory is ${APP_DIR}. None of
# them is about the database. A fresh application host pointed at an existing, live, REMOTE
# database answers no to all four, takes the exemption, and migrates a schema other writers are
# using — which is the corruption the cutover fence exists to prevent, on the one path that skips
# it. The reasoning was sound and the premise was assumed; so the premise is now PRODUCED by this
# invocation, or the exemption is not available at all.
#
# WHAT COUNTS AS PROOF, AND WHY AN ALREADY-EXISTING DATABASE CANNOT FORGE IT.
# `CREATE DATABASE <name>` succeeding, issued by this process against this host's local
# PostgreSQL server. PostgreSQL rejects that statement with 42P04 duplicate_database when the name
# is taken, so a zero exit is the SERVER stating that the object did not exist an instant earlier
# and that this statement is what brought it into being. There is nothing an established database
# can present that produces that exit status: it makes the statement FAIL, and it fails
# identically whether it is empty, full, quiescent, or carrying a hundred connections. The proof
# is about an EVENT this run caused, which is why it cannot be staged in advance.
#
# WHAT IS DELIBERATELY NOT PROOF, and this is the distinction the whole finding turns on: AN
# EMPTY SCHEMA IS NOT A DATABASE THIS RUN CREATED. "No tables in public" is a statement about
# content at one instant. It is true of a brand-new database and equally true of a database
# another operator created five minutes ago and is about to migrate, of one whose objects live
# under a different search_path, and of one whose writers are connected and idle right now. It is
# also a race: content can arrive between the question and the migration. `datconnlimit`, a
# `pg_stat_activity` headcount and "no other connections at this moment" are the same kind of
# instant and are not proof either. None of them is used here.
#
# WHAT THIS RUN CANNOT ESTABLISH AT ALL, every case of which therefore falls to the fenced path:
#   * INSTALL_POSTGRES=n — the supported external-database path creates no database, so there is
#     nothing for this run to have proven. EVERY remote database is in this case.
#   * INSTALL_POSTGRES=y over a database that already existed — CREATE DATABASE was refused as a
#     duplicate. That is precisely the outcome the old `SELECT ... WHERE NOT EXISTS ... \gexec`
#     swallowed while reporting success.
#   * any indeterminate result — psql could not be reached, or the statement failed for a reason
#     that is not duplication. That case now stops the run rather than continuing unproven.
#   * a proof about a DIFFERENT database than the one about to be migrated.
#
# There is no fifth answer: the flag below starts false, and exactly one statement in this file
# sets it true.
# ---------------------------------------------------------------------------
DB_CREATED_BY_THIS_RUN=false
# The host:port/name CREATE DATABASE actually succeeded against, so proof about one database can
# never be spent on another.
DB_CREATED_IDENTITY=""
# The identity the SERVER answered with on the connection that performed the CREATE: postmaster
# start time, port and the new database's oid. Verified against the endpoint DATABASE_URL names.
DB_CREATED_SERVER_IDENTITY=""
# What this run established, in the words the refusal prints. Replaced at the creation step.
DB_NEWNESS_FINDING="this run created no database, so nothing here established that the database it is about to migrate is new"
# Why the exemption was refused, when it was. Set by first_install_exemption_available().
FIRST_INSTALL_EXEMPTION_REFUSAL=""

# ---------------------------------------------------------------------------
# EVERY psql THIS SCRIPT RUNS IS TOLD WHERE TO GO, AND THE PROOF IS READ OFF THE
# CONNECTION THAT PRODUCED IT (o3d-2sm1.5 r37, Codex CRITICAL)
#
# THE DEFECT. `create_database_and_record_newness` ran `run_as_user postgres psql -c "CREATE
# DATABASE ..."` with no host, no port and no maintenance database, and then RECORDED
# "${DB_HOST}:${DB_PORT}/${DB_NAME}" as the thing it had proven. Neither half was observed.
# libpq fills every absent connection value from the environment — PGHOST, PGHOSTADDR, PGPORT,
# PGDATABASE, PGSERVICE, PGUSER, and a pg_service.conf found through PGSYSCONFDIR — and
# `run_as_user` preserves the environment on two of its three branches (`runuser -u ... --` and
# the `su -s` fallback; only the `sudo` branch resets it, so the behaviour was not even uniform
# across boxes). With PGPORT=5433 inherited from the invoking shell, the statement creates the
# database on a SECOND cluster, exits 0, and this script writes down `localhost:5432` as proven.
# Both halves are then true of DIFFERENT SERVERS, and the exemption skips the fence over a live
# database on 5432 that this run never touched. `PSQLRC` is the same hole with a different shape:
# a `\c` in a startup file moves the session before our statement runs.
#
# THIS BRANCH ESTABLISHED THAT FACT ITSELF, for the connection fence: DB_FENCE_IDENTITY_ARGS
# exists because "no PGHOST/PGPORT/PGUSER/PGDATABASE in any process can move the connection away
# from them". The same rule, a new reader, unapplied. So:
#
#   1. SANITISE. Every psql this script runs has every PG*/PSQL* variable removed from its
#      environment first, so nothing inherited can supply a value we did not state.
#   2. BIND. The superuser connection states its socket directory, its port and its maintenance
#      database; the endpoint connection states host, port, user and database. -X ignores any
#      psqlrc, -w refuses to block on a password prompt.
#   3. PROVE. Sanitising is necessary and it is not sufficient — it makes the connection
#      DETERMINISTIC, not CORRECT, and a wrong DB_LOCAL_SOCKET_DIR or a second cluster sharing a
#      port would still land the CREATE somewhere else. So the identity is READ OFF THE
#      CONNECTION THAT PERFORMED THE CREATE and compared with the identity read off a connection
#      opened exactly the way the migration opens its own: TCP to ${DB_HOST}:${DB_PORT}. The
#      exemption is licensed by that comparison, not by where this script believes it connected.
# ---------------------------------------------------------------------------

# The variables that can move a libpq connection, silence its refusal, or run SQL before ours.
# Computed from the ACTUAL environment rather than from a list somebody has to keep current: any
# exported PG*/PSQL* name is removed, which covers PGSERVICE, PGSYSCONFDIR, PGOPTIONS, PGSSL*,
# PGTARGETSESSIONATTRS, PGLOADBALANCEHOSTS and whatever libpq adds next. Names are read from
# `compgen -e`, so nothing here has to trust a caller-supplied string.
#
# Fills the caller's named array; `env -u X -u Y ... psql` then starts psql with them gone.
#
# AND THE ENUMERATION IS TAKEN WHOLE OR NOT AT ALL (o3d-p9dq, Codex r33). `compgen -e` behind a
# process substitution had no status anybody could take, and a PARTIAL enumeration is not a shorter
# list of `-u` options: it is a PG*/PSQL* variable left STANDING in the environment of the very
# psql this function exists to sanitise — PGOPTIONS, PSQLRC, PGSERVICE, PGSYSCONFDIR, none of which
# db_application_route_env_refusal covers. That is the wrong-cluster write argued at length above,
# reached through a check that appeared to run. So the names are captured with their status taken,
# an empty enumeration is a refusal, and the loop reads text this shell already holds.
#
# THE CALLERS TAKE THIS STATUS (`|| return 1`), and a psql that does not run is the correct answer
# to "which PG* variables must be removed" going unanswered.
libpq_env_unset_args() {
  local -n _out="$1"
  local var names
  _out=()
  names="$(compgen -e)" || return 1
  [[ -n "${names}" ]] || return 1
  while IFS= read -r var; do
    case "${var}" in
      PG*|PSQL*) _out+=(-u "${var}") ;;
    esac
  done <<<"${names}"
}

# WHERE THE LOCAL SUPERUSER CONNECTION GOES, STATED RATHER THAN INHERITED.
#
# It is a SOCKET directory and not a host, and that is deliberate: the CREATE is issued as the
# `postgres` OS user, which Debian's default pg_hba admits by `peer` on the local socket and by
# `scram-sha-256` over TCP — where that role has no password. Forcing -h localhost would
# therefore break every ordinary install. The port still pins the CLUSTER (a socket is
# .s.PGSQL.<port>), and the identity comparison below is what pins the SERVER.
#
# IMS_PG_SOCKET_DIR exists because the regression that proves this cannot use the machine's real
# socket directory. It cannot weaken the proof: pointing it at another cluster does not produce
# an exemption, it produces the refusal in verify_created_database_endpoint().
db_local_socket_dir() {
  if [[ -n "${IMS_PG_SOCKET_DIR:-}" ]]; then
    printf '%s' "${IMS_PG_SOCKET_DIR}"
  elif [[ -d /var/run/postgresql ]]; then
    printf '%s' /var/run/postgresql
  else
    printf '%s' /tmp
  fi
}

# The local superuser connection: sanitised, bound to this host's socket directory, this run's
# port and the `postgres` maintenance database. Every psql in this file goes through here or
# through pg_endpoint_psql below.
pg_local_psql() {
  local -a unset_args=()
  libpq_env_unset_args unset_args || return 1
  run_as_user postgres env "${unset_args[@]}" psql \
    -X -w -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
    -h "$(db_local_socket_dir)" -p "${DB_PORT}" -d postgres "$@"
}

# THE ROUTE A CREDENTIAL-BEARING CONNECTION IS PINNED TO (o3d-2sm1.5 r42, r43).
#
# Empty is libpq's own default, `sslmode=prefer` — which is what the server-identity read below
# wants, for the reasons argued at length there. Set to `require` or `disable` it removes libpq's
# run-time transport choice entirely, and with it the second pg_hba record an authentication
# FAILURE could otherwise select. Since r43 the value it is set to is the APPLICATION'S route and
# not a probe's, so a psql running under this pin is matched by the record that will match the
# application.
#
# IT IS NEVER EXPORTED and its name begins with neither PG nor PSQL, so libpq_env_unset_args()
# neither strips it nor mistakes it for a libpq setting. The functions that pin it set it inside a
# SUBSHELL, which is what keeps a `VAR=x function` prefix's well-known persistence out of this.
DB_ENDPOINT_ROUTE_SSLMODE=""
# AND THE TRUST ROOT THE STRICTER MODES VERIFY AGAINST (r45). `verify-ca` and `verify-full` are
# not a route on their own: libpq reads the CA from ~/.postgresql/root.crt when nothing names one,
# and the probes run as the `postgres` OS user, whose home is not the operator's. So the CA travels
# with the mode, from the same DB_SSLROOTCERT that went into the URL — which is what makes the
# psql and the application verify against the same file rather than against two default stores.
DB_ENDPOINT_ROUTE_SSLROOTCERT=""

# A connection opened the way the APPLICATION opens its own: TCP, to the four values
# DATABASE_URL is composed from. Used only to read a server identity back — and, with the route
# above pinned, as the one credential-bearing probe on the rotation path.
pg_endpoint_psql() {
  local role="$1" password="$2" database="$3"
  shift 3
  local -a unset_args=() keep=() route=()
  local i=0
  libpq_env_unset_args unset_args || return 1
  # THE PIN, AS TWO libpq SETTINGS AND NOT ONE. `sslmode` decides TLS; `gssencmode` decides GSSAPI
  # encryption, defaults to `prefer` wherever libpq was built with GSSAPI, and a connection that
  # takes it is matched by `hostgssenc` records — a third transport, and one the reader never
  # negotiates. Pinning only the first would leave the divergence open on any host with a Kerberos
  # credential cache. They come AFTER the `-u` options: env unsets during option parsing and
  # assigns afterwards, so these win over anything the caller's environment carried.
  # `:-` AND NOT A BARE EXPANSION. The default is "libpq's own", so the absence of the variable and
  # its emptiness must mean the same thing — and this function is lifted whole by three separate
  # regression rigs, only one of which has any reason to know the knob exists. Under `set -u` a bare
  # expansion turns the other two into dead shells that report an unbound variable from inside a
  # refusal message, which is how this landed the first time.
  if [[ -n "${DB_ENDPOINT_ROUTE_SSLMODE:-}" ]]; then
    route=("PGSSLMODE=${DB_ENDPOINT_ROUTE_SSLMODE}" "PGGSSENCMODE=disable")
    [[ -z "${DB_ENDPOINT_ROUTE_SSLROOTCERT:-}" ]] || route+=("PGSSLROOTCERT=${DB_ENDPOINT_ROUTE_SSLROOTCERT}")
  fi
  # THE ONE VARIABLE THIS CONNECTION SUPPLIES ITSELF IS KEPT OUT OF THE UNSET LIST, and then
  # EXPORTED rather than passed to `env` as an argument. `env PGPASSWORD=... psql` would put the
  # credential in env's argv, where every process on the box can read it out of ps for as long as
  # the connection lasts. Exporting it inside a subshell puts it in the environment instead,
  # which is readable only by root — and leaves the caller's shell untouched, which a
  # `VAR=x function` prefix would not: bash keeps such an assignment after a FUNCTION call.
  while [[ "${i}" -lt "${#unset_args[@]}" ]]; do
    [[ "${unset_args[$((i + 1))]}" == "PGPASSWORD" ]] || keep+=("${unset_args[${i}]}" "${unset_args[$((i + 1))]}")
    i=$((i + 2))
  done
  (
    export PGPASSWORD="${password}"
    run_as_user postgres env "${keep[@]}" "${route[@]}" psql \
      -X -w -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
      -h "${DB_HOST}" -p "${DB_PORT}" -U "${role}" -d "${database}" "$@"
  )
}

# ---------------------------------------------------------------------------
# THE PASSWORD IS ONE STRING AND IT TRAVELS THROUGH TWO GRAMMARS (o3d-2sm1.5 r39, Codex HIGH).
#
# THE DEFECT. `ALTER USER "x" WITH PASSWORD '${DB_PASSWORD}'` set the role's password to the
# LITERAL bytes of DB_PASSWORD, and the very next statement interpolated those same bytes RAW
# into `postgresql://user:${DB_PASSWORD}@host:port/db`. Two different grammars, one substitution,
# and the application does not read the URL the way this script wrote it. It reads it with
# node-postgres, whose pg-connection-string does `decodeURIComponent(new URL(str).password)`.
# Measured against the copy in this repo's node_modules (pg 8.20.0, pg-connection-string 2.12.0):
#
#   installed password   what the raw URL gives the driver
#   ------------------   ----------------------------------------------------------------
#   abc%2Fdef            "abc/def"   — authenticates as a DIFFERENT string than ALTER set
#   AAA%25BBB            "AAA%BBB"   — likewise
#   abc/def              THROWS "Invalid URL" — the URL is not parseable at all
#   abc?def              THROWS "Invalid URL"
#   abc#def              THROWS "Invalid URL"
#   %FF                  THROWS "URI malformed"
#
# and that happens AFTER the predecessor has been stopped and its password taken away, so the
# outage is total and the ALTER succeeded. A password with an apostrophe did not even get that
# far: it broke out of the SQL literal.
#
# THE RULE, AND IT IS THE ONLY ONE THAT MAKES THE TWO HALVES INVERSES:
#
#   DB_PASSWORD is the LITERAL SERVER SECRET. It is SQL-quoted for the statement and
#   PERCENT-ENCODED for the URL, and a URL found on disk is DECODED before it is compared with
#   anything or used as a credential.
#
# `url_encode_userinfo` escapes everything outside RFC 3986 unreserved (ALPHA DIGIT - . _ ~), so
# every byte it emits is either unreserved or a `%XX` with two hex digits. That set is what makes
# the round trip exact rather than approximately exact: it leaves no character that WHATWG URL
# parsing would re-encode, no `%` that pg-connection-string's malformed-escape pre-pass would
# rewrite, and no `/`, `?`, `#`, `@` or `:` that could move a byte out of the userinfo altogether.
#
# VERIFIED AGAINST THE INSTALLED DRIVER, NOT AGAINST THE SPECIFICATION — the discipline this
# branch used for the pooler and the clone. tests/scripts/install-credential-representation.test.ts
# runs these two shell functions and hands their output to the `pg` in node_modules, on a real
# cluster: 28 reserved-character passwords encode, parse back to the literal, and open a
# connection the server accepts.
# ---------------------------------------------------------------------------

# A PostgreSQL string literal for an arbitrary byte string. Doubling `'` is the whole of the
# escaping ONLY while standard_conforming_strings is on, which is the default since 9.1 and which
# every caller SETs on the same connection immediately before the statement rather than assuming.
# With it off, a backslash escapes, and `\'` inside a doubled literal reopens the quote.
sql_quote_literal() {
  local raw="$1"
  printf "'%s'" "${raw//\'/\'\'}"
}

# Percent-encode for the userinfo of a URL, RFC 3986 unreserved set kept.
#
# LC_ALL=C is what makes this BYTE-wise: without it `${raw:i:1}` yields a CHARACTER in the
# ambient locale and `printf "'%c"` yields its code point, so `ü` would be encoded as `%FC`
# (Latin-1) rather than the `%C3%BC` the UTF-8 bytes require, and decodeURIComponent would throw
# on it. Multibyte input is encoded one byte at a time, which is exactly what encodeURIComponent
# does.
url_encode_userinfo() {
  local raw="$1" out="" i c
  local LC_ALL=C LANG=C
  for (( i = 0; i < ${#raw}; i++ )); do
    c="${raw:i:1}"
    case "${c}" in
      [A-Za-z0-9._~-]) out+="${c}" ;;
      *) out+="$(printf '%%%02X' "'${c}")" ;;
    esac
  done
  printf '%s' "${out}"
}

# The inverse, and — for a URL this installer did NOT write — the same answer node-postgres
# reaches. `%XX` with two hex digits becomes that byte; anything else, including a `%` that is
# not followed by two hex digits, stays literal. That is not a simplification of the driver, it
# is what the driver does: pg-connection-string pre-encodes a malformed escape to `%25` before
# `new URL()` sees it, and decodeURIComponent then turns it back into a literal `%`.
# tests/scripts/install-credential-representation.test.ts asserts the two agree on 25 legacy
# spellings including `a%b`, `a%`, `a%2`, `a%zz`, `%%%`, `100%25pure`, `\back\slash` and — since
# r40 — `a%0A`, whose decoded form ends in the byte a command substitution deletes.
#
# THE ONE DIVERGENCE, STATED. decodeURIComponent THROWS on a `%XX` sequence that is not valid
# UTF-8 (`%FF`), where this returns the byte. A URL in that state cannot start the application at
# all — the driver refuses to parse it — so the recovered value is used only to answer "is this a
# rotation?", and the answer it gives (yes, because the two differ) is the safe one.
#
# The literal backslashes are protected BEFORE the `%XX` rewrite, so `printf '%b'` cannot
# interpret a `\b` or a `\0` that was part of the password.
url_decode_userinfo() {
  local raw="$1" escaped
  escaped="${raw//\\/\\\\}"
  # THE SED STEP IS A CAPTURE TOO (o3d-2sm1.5 r40, Codex HIGH). It is inside this function rather
  # than around it, so `capture` cannot reach it: a caller that hands in a userinfo containing a
  # LITERAL trailing newline would have it eaten here, one layer below the fix. No URL read out of
  # a `.env` line can be in that state — a line ends at the newline — but this function is the
  # inverse of the encoder and it should be the inverse for every input, not for the reachable
  # ones. Same sentinel, and it survives the substitution untouched because it contains no `%`.
  escaped="$(printf '%s%s' "${escaped}" "${CAPTURE_TERMINATOR}" | sed -E 's/%([0-9A-Fa-f]{2})/\\x\1/g')"
  escaped="${escaped%"${CAPTURE_TERMINATOR}"}"
  printf '%b' "${escaped}"
}

# THE TRANSPORT, AS A DEPLOYMENT INPUT (o3d-2sm1.5 r45, Codex MEDIUM).
#
# THE FINDING. r44 refused every PGSSLMODE from every source and emitted a URL with no TLS
# configuration in it. The installer documents external PostgreSQL as supported, and a great many
# external clusters — every managed one — accept nothing but TLS. So the refusal made a documented
# deployment impossible and its remediation ("remove PGSSLMODE") either left the application
# unable to connect or asked an operator to give up a required trust boundary.
#
# THE REFUSAL WAS RIGHT ABOUT THE MECHANISM AND WRONG ABOUT THE WAY OUT. An AMBIENT PGSSLMODE is
# still refused, for exactly the reason r44 gave: it moves the application onto a `hostssl` record
# while the gate reads, probes and rotates against `hostnossl`, and it is invisible in the URL
# this run publishes. What r44 was missing is a SUPPORTED spelling — a place to state the
# transport where the gate can see it, and where the probes can be put on it. That place is the
# URL, and it is stated here.
#
# AND THE SEMANTICS ARE THE DRIVER'S OWN, NOT A MAPPING THIS SCRIPT INVENTS. That was the whole
# objection to deriving a route: node-postgres's `sslmode=` is NOT libpq's, so no psql pin
# reproduces it. Measured against the installed pg-connection-string (2.12.0,
# `node_modules/pg-connection-string/index.js:99-151`), the driver has TWO switch statements over
# `sslmode` and picks between them on ONE query parameter:
#
#   without `uselibpqcompat`   `require` falls through to the default branch, leaving `ssl = {}` —
#                              Node's `rejectUnauthorized: true` against Node's own CA bundle,
#                              i.e. verify-full. That is the spelling r43 measured and refused.
#   with `uselibpqcompat=true` `disable` -> ssl false; `prefer`/`require` -> rejectUnauthorized
#                              false; `require` WITH an sslrootcert -> CA checked, hostname not;
#                              `verify-ca` -> CA checked, hostname not; `verify-full` -> both.
#                              Those are libpq's five, and the driver says so in its own comments.
#
# So the emitted URL carries `uselibpqcompat=true` beside `sslmode=`, and from that point on the
# application's driver, the `psql` probes and the authentication-request reader are all describing
# the same thing with the same word. The mapping is not reproduced here; it is SELECTED, by the
# switch the driver ships for exactly this purpose.
#
# WHAT IS SUPPORTED, AND WHY NOT MORE. `disable` (the default, and what every installation before
# this round emitted), `require`, `verify-ca` and `verify-full`. `prefer` is deliberately absent:
# it picks its transport at RUN TIME, so an authentication FAILURE can fall onto a second pg_hba
# record — the divergence this whole section exists to close.
# EMPTY, NOT `disable`, AND THAT IS NOT A STYLE CHOICE. prompt() in --non-interactive mode keeps
# whatever the variable ALREADY HOLDS and falls back to the default only when it is empty, which is
# how every value in this script can be supplied as an environment variable. A `disable` written
# here would therefore be indistinguishable from an operator's own `disable` — and it would beat
# the value recovered from the previous run's DATABASE_URL, so an unattended upgrade of a TLS-only
# installation would silently re-publish a cleartext URL. Empty means "nobody has said yet"; both
# prompt branches settle it, and db_sslmode_is_supported() refuses an unsettled one.
#
# AND THE CALLER'S OWN VALUES ARE TAKEN FIRST, BECAUSE THIS ERASES THEM (o3d-2sm1.5 r46, Codex
# HIGH).
#
# THE FINDING. The two assignments below are UNCONDITIONAL and they run at script scope, long
# before prompt_db_sslmode(). prompt() in --non-interactive mode keeps whatever the variable
# ALREADY HOLDS — that is how every value in this script is supplied as an environment variable —
# so by the time it looked, the operator's `DB_SSLMODE=verify-full DB_SSLROOTCERT=/etc/ca.pem
# bash install.sh --non-interactive` had already been overwritten with the empty string. The
# transport then fell to the recovered value, which on a FIRST install is nothing, and from there
# to `disable`. The TLS support r45 added worked only when a human typed it at the prompt; in the
# mode installations are actually automated in, a TLS-only cluster was uninstallable and a cluster
# that accepts both transports was contacted in cleartext without a word.
#
# THE PRECEDENCE IS THEREFORE WRITTEN OUT AND NOT LEFT TO ORDERING. An ordering that happens to
# work is what produced this. What is captured here is only the INPUT; prompt_db_sslmode() selects
# between it, the value recovered from the previous run's DATABASE_URL, and `disable`, in that
# order, with an `if` an eye can check — and it assigns DB_SSLMODE from that selection rather than
# relying on prompt() to reach the same answer by falling through.
#
# `-` AND NOT `:-`. An operator who exports DB_SSLMODE= (empty) has said nothing, which is exactly
# what an unset variable says, and both must reach the recovery rather than one of them dying under
# `set -u`.
DB_SSLMODE_SUPPLIED="${DB_SSLMODE-}"
DB_SSLROOTCERT_SUPPLIED="${DB_SSLROOTCERT-}"
DB_SSLMODE=""
DB_SSLROOTCERT=""

db_sslmode_is_supported() {
  case "${1:-}" in
    disable|require|verify-ca|verify-full) return 0 ;;
    *) return 1 ;;
  esac
}

# The transport this run publishes, or nothing at all before either prompt branch has settled it.
# `disable` and the empty value compose the same URL, which is what every installation before this
# round emitted; they are NOT the same to db_sslmode_is_supported(), because a route nobody chose
# is the whole subject of r43-r45 and it must not be derivable.
db_sslmode_is_cleartext() {
  [[ -z "${DB_SSLMODE}" || "${DB_SSLMODE}" == "disable" ]]
}

# The query string the modes above put on the URL, or nothing at all for `disable`.
#
# NOTHING IS PERCENT-ENCODED HERE AND NOTHING NEEDS TO BE. The mode is one of four literal words
# and the CA path is validated (below) down to a character set that is unreserved in a URL query,
# so there is no value in this string that could carry a `&`, a `?` or a space into it. That is a
# validation rather than an escape on purpose: an escape that is right for `new URL()` and wrong
# for libpq's own parser would be one more reimplementation of somebody else's rules, and the
# emitted URL is read by three of them.
db_url_route_query() {
  ! db_sslmode_is_cleartext || return 0
  printf '?sslmode=%s&uselibpqcompat=true' "${DB_SSLMODE}"
  [[ -z "${DB_SSLROOTCERT}" ]] || printf '&sslrootcert=%s' "${DB_SSLROOTCERT}"
}

# THE ONE PLACE A DATABASE_URL IS COMPOSED. Both writers — the pre-stop classification and the
# rotation inside the fenced window — go through here, so the encoding cannot be right in one and
# missing in the other, which is the shape the r38 defect took.
compose_database_url() {
  local user="$1" password="$2" host="$3" port="$4" database="$5"
  printf 'postgresql://%s:%s@%s:%s/%s%s' \
    "$(url_encode_userinfo "${user}")" \
    "$(url_encode_userinfo "${password}")" \
    "${host}" "${port}" "${database}" \
    "$(db_url_route_query)"
}

# THE ROUTE THE APPLICATION TAKES, AS THE libpq SETTING THAT REPRODUCES IT (o3d-2sm1.5 r43,
# Codex HIGH).
#
# THE FINDING. Every alignment through r42 used a PROBE as the reference point: the reader observed
# on libpq's `sslmode=prefer` and published what it got, and the psql probes were pinned to that.
# The probes then agreed with each other and with nothing else — because the connection this whole
# gate exists to vouch for is the APPLICATION'S, and the application does not use libpq at all.
#
# WHAT node-postgres DOES WITH THE URL compose_database_url() PRODUCES, MEASURED. Against the
# installed `pg` (8.20.0) and `pg-connection-string` (2.12.0), a URL with no query string parses to
# `ssl: undefined` and the driver's first bytes on the wire are the StartupMessage itself: NO
# SSLRequest, no GSSENCRequest. That is libpq's `sslmode=disable`, and it is matched by
# `hostnossl`/`host` records and never by a `hostssl` one. It is still what DB_SSLMODE=disable — the
# default, and every installation that existed before r45 — emits.
#
# SO THE REFERENCE IS THE APPLICATION'S CONNECTION, AND EVERY OBSERVATION AND EVERY PROBE IS PUT ON
# IT. r43 also measured the alternative — emitting `?sslmode=require` — and refused it: on the
# installed pg-connection-string `require` is an ALIAS FOR verify-full (the driver says so itself,
# on stderr), so it would demand a CA-verified certificate where the reader deliberately verifies
# nothing and where a Debian cluster ships a self-signed one.
#
# THAT OBJECTION WAS RIGHT ABOUT THAT SPELLING AND r45 DOES NOT USE IT. The emitted URL carries
# `uselibpqcompat=true` beside `sslmode=`, which is the driver's own switch into its
# libpq-compatible branch, where `require` means encrypt-and-verify-nothing exactly as libpq's does
# — see compose_database_url() above, where the two branches are read out of the driver line for
# line. Nothing is reproduced here; a branch the driver ships is selected. And it changes what an
# existing installation does at its next upgrade only if the operator asks: DB_SSLMODE defaults to
# `disable`, and an upgrade recovers whatever the previous run published.
#
# IT ASKS THE COMPOSER RATHER THAN ASSERTING A CONSTANT, so the two cannot drift: the query string
# the derivation expects is the one db_url_route_query() would compose, and a URL that does not end
# in it stops the answer rather than answering the old one. The password is a placeholder because
# url_encode_userinfo() percent-encodes everything outside the RFC 3986 unreserved set — a `?` in a
# password reaches the URL as `%3F` — so no credential can put a query string there, and none is
# needed to ask this question.
# AND THE URL IS ONLY HALF OF THE DRIVER'S CONFIGURATION (o3d-2sm1.5 r44, Codex HIGH).
#
# THE FINDING. r43 answered `disable` BECAUSE THE COMPOSED URL HAS NO QUERY STRING. That is not
# why node-postgres connects in the clear. The URL leaves `ssl` UNDEFINED, and the driver then
# reads `process.env.PGSSLMODE` (`node_modules/pg/lib/connection-parameters.js:25-37,85`): a
# service carrying `Environment=PGSSLMODE=…` takes a `hostssl` record while this gate reads,
# probes and rotates against `hostnossl`. It is the defect this branch ALREADY FIXED one layer
# down — libpq_env_unset_args() exists because libpq fills every absent connection value from the
# environment — reaching a second driver the rule was never applied to.
#
# THE SET, MEASURED AND NOT LOOKED UP. `process.env` was replaced with a recording Proxy and a
# ConnectionParameters built from exactly the URL compose_database_url() emits, against the
# installed pg 8.23.1 (pg-connection-string reads no variables itself). The driver consults these and no others:
#
#   PGSSLMODE  PGSSLNEGOTIATION                     the SSL layer
#   PGREPLICATION  PGOPTIONS                        the startup packet
#   PGAPPNAME  PGBINARY  PGCLIENT_ENCODING  PGCONNECT_TIMEOUT
#   NODE_PG_FORCE_NATIVE                            read at module load, `pg/lib/index.js:41`
#
# PGHOST, PGPORT, PGUSER, PGDATABASE and PGPASSWORD are NOT among them, and that is not luck: the
# driver's `val()` takes the config value whenever it is truthy, and this URL states all five. The
# r37 measurement therefore still holds — it just never covered the layer that has no URL field.
#
# OF THOSE, THE ONES THAT MOVE WHICH pg_hba RECORD ANSWERS, each measured against a real cluster
# carrying `hostssl … trust` over `hostnossl … scram-sha-256`:
#
#   PGSSLMODE=no-verify   the driver completes TLS; pg_stat_ssl says ssl=true; the hostssl record
#                         answers. That is the OPPOSITE record from the one r43 validates.
#   PGSSLMODE=require     the driver demands a CA-verified certificate — its `require` is
#                         verify-full, which r43 recorded from the other direction — and against a
#                         self-signed cluster certificate it never authenticates at all.
#   PGREPLICATION=…       the backend becomes a WAL sender, and pg_hba matches a WAL sender on the
#                         `replication` keyword rather than on the database name.
#   NODE_PG_FORCE_NATIVE  swaps the whole driver for libpq, which reopens PGSSLMODE, PGGSSENCMODE,
#                         PGSERVICE, PGSYSCONFDIR and everything else this gate has bounded.
#
# The rest are read AFTER the record has been matched and move nothing: PGOPTIONS, PGAPPNAME,
# PGBINARY, PGCLIENT_ENCODING, PGCONNECT_TIMEOUT. They are named here and deliberately not refused.
#
# PGSSLNEGOTIATION (new in pg 8.23, `connection-parameters.js:104`) is classified with them, and
# the reason is read from the driver and not assumed: it only chooses HOW the TLS handshake starts
# ('postgres' = SSLRequest then TLS, 'direct' = TLS from the first byte). Any other value throws,
# and 'direct' with SSL not enabled by the URL throws too ("requires SSL to be enabled"), so it
# can neither turn TLS on where the URL turned it off nor turn it off. A hostssl record answers
# either way. It can only make a connection FAIL (direct TLS against a pre-17 server), loudly and
# before any credential is sent, which is not a way to authenticate against a different record.
# Named, deliberately not refused. If a later pg lets it imply or lift SSL, move it to the list.
#
# AND THE ANSWER IS STILL REFUSE RATHER THAN DERIVE — BUT THE REFUSAL NOW HAS A WAY OUT (r45,
# Codex MEDIUM). Deriving would mean reproducing node-postgres's TLS semantics for every value of
# every variable above, and r43 and r44 were right that this script cannot: the driver's `require`
# is not libpq's. What r44 got wrong was concluding that an operator who NEEDS a transport
# therefore has nothing to do but delete a line. There is something to do, and it is one line in
# the other direction: DB_SSLMODE=. Stating the transport there puts it in the URL, where the
# derivation reads it and every probe is pinned to it, under `uselibpqcompat=true` so the word
# means the same thing to all three clients — see compose_database_url() above. So an AMBIENT
# value is refused (it is invisible to the URL and therefore to the probes) and a STATED one is
# supported, and the refusal below says which is which.
db_route_env_variables() {
  printf '%s\n' PGSSLMODE PGREPLICATION NODE_PG_FORCE_NATIVE
}

# THE SUPPORTED SPELLING OF THE SAME INTENT, where there is one (r45). PGSSLMODE has one —
# DB_SSLMODE puts the transport in the URL, where the derivation reads it and every probe is
# pinned to it. The other two have none, and saying so is the point: a WAL-sender backend and a
# libpq-instead-of-node-postgres swap are not deployment options this installer offers, so a
# refusal that offered a way out would be inventing one.
db_route_env_alternative() {
  case "${1}" in
    PGSSLMODE) printf ' — and if this deployment NEEDS an encrypted transport, state it as DB_SSLMODE=require (or verify-ca / verify-full with DB_SSLROOTCERT=) instead of exporting a variable: that puts it in the DATABASE_URL this run publishes, where the authentication-request reader and every credential probe are pinned to it' ;;
    *) printf '' ;;
  esac
}

# What each one does to the record, in the words the refusal prints.
db_route_env_effect() {
  case "${1}" in
    PGSSLMODE) printf 'it decides whether node-postgres sends an SSLRequest, and a hostssl record is a different pg_hba record from a hostnossl one' ;;
    PGREPLICATION) printf 'it turns the backend into a WAL sender, which pg_hba matches on the replication keyword rather than on the database name' ;;
    NODE_PG_FORCE_NATIVE) printf 'it replaces node-postgres with libpq, which fills sslmode, gssencmode, service and host from the environment all over again' ;;
    *) printf 'it is consulted by the driver when the URL leaves that field undefined' ;;
  esac
}

# WHERE ONE CAN COME FROM, AND WHICH OF THOSE PLACES CAN BE CLOSED RATHER THAN SURVEYED
# (o3d-2sm1.5 r45, Codex HIGH).
#
# r44 read THREE sources and called an absence in all three a proof: this process's environment,
# the service manager's own block, and the unit — the unit's Environment=, PassEnvironment=,
# UnsetEnvironment=, PAMName= and every EnvironmentFile=, which it OPENED and grepped. Two of the
# three were surveys of MUTABLE state, and a survey answers about the moment it ran:
#
#   * an `EnvironmentFile=` may be a WILDCARD. systemd.exec(5) documents the path as one, and
#     `[[ -e "/etc/ims/*.env" ]]` is false for a glob no matter how many files it matches. A file
#     that set PGSSLMODE was read as absent.
#   * and a LITERAL path was read HERE while systemd opens it THERE — at exec, past a git clone,
#     an npm install, a Next build and a migration. A line added in that window moved the route
#     after the gate had passed.
#
# SO THE TWO SOURCES SYSTEMD OWNS ARE NO LONGER SURVEYED. They are CLOSED, by a directive systemd
# applies to every one of them (see DB_ROUTE_DROPIN_FILE and publish_db_route_guarantee):
#
#     UnsetEnvironment=PGSSLMODE PGREPLICATION NODE_PG_FORCE_NATIVE
#
# systemd.exec(5) is explicit about when that runs — "as the final step all variables listed in
# UnsetEnvironment= are removed from the compiled environment variable list, immediately before it
# is passed to the executed process" — and the list it is final over is the same six-item list
# that names DefaultEnvironment=, `systemctl set-environment`, the manager's block, Environment=,
# EnvironmentFile= and PAM. Wildcards, files written after this line ran, a PAM stack, a drop-in
# from another tool: none of them survive it, and none of them has to be looked at.
#
# WHAT IS LEFT IS A PROPERTY, AND IT IS VERIFIED ON THE COMPOSED UNIT — on the bus, after the last
# daemon-reload, immediately before the start. An empty `UnsetEnvironment=` in a later drop-in
# RESETS the list, so the directive is not trusted because it was written; it is trusted because
# systemd states it back.
#
# THE ONE SOURCE THAT CANNOT BE CLOSED THIS WAY IS THIS PROCESS. The migration, the build and
# scripts/fence-db-connections.mjs are node processes THIS script starts, running the
# application's own driver and inheriting this environment verbatim. No unit directive reaches
# them, so an exported PGSSLMODE here is still a refusal — and now one with somewhere to go:
# DB_SSLMODE= states the same intent where the whole gate can act on it.
ENV_ROUTE_GUARANTEE_REASON=""

# THE UNIT OBJECT ON THE BUS, or a sentence saying why there isn't one. Lifted out of
# unit_env_var_sole_source() at r45 because two more callers needed the same six lines, and a
# second copy of "how do I address a unit" is a second place for it to be got wrong.
BUS_UNIT_OBJECT=""
bus_unit_object() {
  local unit="${1:-}" rendering load_state
  BUS_UNIT_OBJECT=""
  ENV_ROUTE_GUARANTEE_REASON=""
  if ! command -v busctl >/dev/null 2>&1; then
    ENV_ROUTE_GUARANTEE_REASON="busctl — systemd's own bus client, shipped beside systemctl — is not available, so ${unit}'s composed configuration cannot be read"
    return 1
  fi
  rendering="$(busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager LoadUnit s "$unit" 2>/dev/null)" || rendering=''
  if ! bus_read_strings "$rendering" || [[ "${#BUS_STRINGS[@]}" -ne 1 || -z "${BUS_STRINGS[0]}" ]]; then
    ENV_ROUTE_GUARANTEE_REASON="systemd would not say where ${unit} lives on its bus, so its composed configuration cannot be read"
    return 1
  fi
  BUS_UNIT_OBJECT="${BUS_STRINGS[0]}"
  rendering="$(bus_unit_property "$BUS_UNIT_OBJECT" Unit LoadState)" || rendering=''
  if ! bus_read_strings "$rendering" || [[ "${#BUS_STRINGS[@]}" -ne 1 ]]; then
    ENV_ROUTE_GUARANTEE_REASON="systemd would not answer for ${unit}'s LoadState, so its composed configuration cannot be read"
    return 1
  fi
  load_state="${BUS_STRINGS[0]}"
  if [[ "$load_state" != "loaded" ]]; then
    ENV_ROUTE_GUARANTEE_REASON="systemd reports ${unit} as '${load_state:-unknown}' rather than loaded, so its composed configuration cannot be read"
    return 1
  fi
  return 0
}

# IS THE ROUTE GUARANTEE IN THE UNIT SYSTEMD HAS LOADED?
#
# Every route variable must appear in the composed UnsetEnvironment= as a BARE NAME. The
# assignment form is NOT accepted and the difference is the whole of the r21 finding read the
# other way round: systemd.exec takes "a space-separated list of variable names or variable
# assignments", and an assignment removes ONLY that exact pair — `UnsetEnvironment=PGSSLMODE=require`
# leaves `PGSSLMODE=no-verify` standing. A bare name removes the variable whatever its value.
unit_route_env_guaranteed() {
  local unit="${1:-}" rendering count name element found route_names
  bus_unit_object "$unit" || return 1
  rendering="$(bus_unit_property "$BUS_UNIT_OBJECT" Service UnsetEnvironment)" || rendering=''
  if ! count="$(bus_array_count "$rendering" 'as')" || ! bus_read_strings "$rendering" \
    || [[ "${#BUS_STRINGS[@]}" -ne "$count" ]]; then
    ENV_ROUTE_GUARANTEE_REASON="systemd would not answer readably for ${unit}'s UnsetEnvironment=, so whether the transport variables are removed from the service's environment at exec is unknown"
    return 1
  fi
  # CAPTURED AND CHECKED, NOT PROCESS-SUBSTITUTED (o3d-p9dq, Codex r32 CRITICAL, the sweep).
  # `done < <(db_route_env_variables)` reads its producer's status NOWHERE — not this shell's, not
  # the loop's — so a producer that emitted nothing made this loop run NOUGHT times and the
  # function return 0, which is the word "guaranteed" for a guarantee nobody checked. A capture
  # has a status, and this takes it; the here-string then feeds the same bytes to the same loop.
  route_names="$(db_route_env_variables)" || {
    ENV_ROUTE_GUARANTEE_REASON="the list of transport variables that must be removed from ${unit}'s environment could not be produced, so nothing has established that systemd removes any of them — and an empty list is not a guarantee, it is the absence of one"
    return 1
  }
  if [[ -z "${route_names}" ]]; then
    ENV_ROUTE_GUARANTEE_REASON="the list of transport variables that must be removed from ${unit}'s environment came back EMPTY, so this check would have examined nothing and returned success. That is not a guarantee"
    return 1
  fi
  local -a unset_names=()
  unset_names=(${BUS_STRINGS[@]+"${BUS_STRINGS[@]}"})
  while IFS= read -r name; do
    found=false
    for element in ${unset_names[@]+"${unset_names[@]}"}; do
      [[ "$element" == "$name" ]] || continue
      found=true
      break
    done
    if ! $found; then
      # CONCATENATION AND NOT `printf -v`. The sentence quotes systemd's own composed list back,
      # and a `%` anywhere in it — in an assignment's VALUE, which UnsetEnvironment= may carry —
      # would be read as a conversion by a format string, so the refusal would either lose text or
      # print a literal it never saw.
      ENV_ROUTE_GUARANTEE_REASON="${unit}'s loaded configuration does not list ${name} as a bare name in UnsetEnvironment= (systemd composes it as: ${unset_names[*]:-nothing at all}), so systemd does not remove it from the service's environment at exec — and ${name} reaching the application means $(db_route_env_effect "${name}"). The ${DB_ROUTE_DROPIN_NAME} drop-in this installer writes states exactly that directive; a later drop-in whose own UnsetEnvironment= is EMPTY resets the list and is the usual cause"
      return 1
    fi
  done <<< "${route_names}"
  return 0
}

# THE COMPOSED ExecStart, WHICH IS THE ONE LAYER UnsetEnvironment= CANNOT REACH (r45, Codex HIGH).
#
# UnsetEnvironment= is final over the environment systemd COMPOSES. It is not final over what the
# launched program does to its own environment afterwards, and
#
#     ExecStart=/usr/bin/env PGSSLMODE=no-verify /opt/app/node_modules/.bin/next start -p 3000
#
# is a drop-in that sets the variable AFTER systemd has finished — inside the process, one exec
# later. It appears in no Environment=, no PassEnvironment=, no UnsetEnvironment= and no
# EnvironmentFile=, it survives a rewrite of the base unit, and it puts the application on the
# `hostssl` record this run never authenticated against. The file already admitted this blind spot
# for DATABASE_URL and left it open; here it is closed, and it is closed the only way an
# unbounded question ever gets closed on this branch — by asking a BOUNDED one instead.
#
# THE BOUNDED QUESTION IS NOT "does this ExecStart set a variable?" (that means reading programs)
# BUT "is this the ExecStart this installer wrote?". The unit is written by this script a few
# lines above the start, so the expected command is not inferred from anything: it is the same
# five strings the here-doc emitted. Anything else — a wrapper, an override, a second command, a
# path systemd had to escape to state — is a refusal that prints both.
#
# systemd renders ExecStart as `a(sasbttttuii)`: for each command a path, an argv ARRAY, an
# ignore-failure boolean and seven counters. bus_read_strings() returns the path followed by the
# argv, in order, and bus_array_count() gives systemd's own count of COMMANDS — so "exactly one,
# and it is this one" is answered from the data structure and not from where a space falls.
UNIT_EXECSTART_REASON=""
unit_execstart_is_exactly() {
  local unit="${1:-}"; shift
  local -a expected=("$@")
  local rendering count index
  UNIT_EXECSTART_REASON=""
  if ! bus_unit_object "$unit"; then
    UNIT_EXECSTART_REASON="$ENV_ROUTE_GUARANTEE_REASON"
    return 1
  fi
  rendering="$(bus_unit_property "$BUS_UNIT_OBJECT" Service ExecStart)" || rendering=''
  if ! count="$(bus_array_count "$rendering" 'a(sasbttttuii)')" || ! bus_read_strings "$rendering"; then
    UNIT_EXECSTART_REASON="systemd would not answer readably for ${unit}'s ExecStart=, so what the service is about to run — and therefore whether anything wraps it — is unknown"
    return 1
  fi
  if [[ "$count" -ne 1 ]]; then
    UNIT_EXECSTART_REASON="${unit} is composed with ${count} ExecStart= commands and this installer writes exactly one. A second command is a program this run has not read, and a program can set any environment variable it likes after systemd has finished composing one — including the transport variables. Remove the drop-in that adds it"
    return 1
  fi
  if [[ "${#BUS_STRINGS[@]}" -ne "${#expected[@]}" ]]; then
    UNIT_EXECSTART_REASON="${unit} is composed with ExecStart=${BUS_STRINGS[*]:-nothing at all}, and this installer wrote ExecStart=${expected[*]}. A different command line is a program this run has not read — the shape that matters is a wrapper such as \`/usr/bin/env PGSSLMODE=no-verify …\`, which sets the transport INSIDE the launched process, where no systemd property and no UnsetEnvironment= can reach it. Remove the drop-in that overrides ExecStart=, or re-run the installer"
    return 1
  fi
  for (( index = 0; index < ${#expected[@]}; index++ )); do
    [[ "${BUS_STRINGS[index]}" == "${expected[index]}" ]] && continue
    UNIT_EXECSTART_REASON="${unit} is composed with ExecStart=${BUS_STRINGS[*]}, and this installer wrote ExecStart=${expected[*]} (they differ at element $((index + 1))). A different command line is a program this run has not read — the shape that matters is a wrapper such as \`/usr/bin/env PGSSLMODE=no-verify …\`, which sets the transport INSIDE the launched process, where no systemd property and no UnsetEnvironment= can reach it. Remove the drop-in that overrides ExecStart=, or re-run the installer"
    return 1
  done
  return 0
}

# The five strings the unit's own here-doc emits, in the order systemd states them back: the
# binary, then argv. Written once and read by both the writer and the check, so a change to one
# is a change to the other.
db_service_execstart_expected() {
  printf '%s\n' "${APP_DIR}/node_modules/.bin/next" "${APP_DIR}/node_modules/.bin/next" start -p "${APP_PORT}"
}

# THE REASON COMES OUT ON STDOUT and not in a global, because every consumer of the route reads it
# through `$( )` and a global set inside a command substitution does not survive the subshell.
# That is how a refusal comes to be silently generic, and this branch has shipped that once.
#
# TWO MOMENTS, AND THEY ASK DIFFERENT QUESTIONS (r45).
#
#   installer  the reconciliation and the rotation. What matters here is the connection THIS
#              SCRIPT's own node processes make, because they are the ones the gate observes on.
#              The service's future environment is not surveyed at all any more: it is closed by
#              the directive, which is installed and verified before anything starts.
#   service    the start. The installer's own environment still matters — it is the same refusal —
#              and on top of it systemd must STATE that it removes the three at exec, and the
#              composed ExecStart must be the one this run wrote.
#
# NOTHING HERE WRITES ANYTHING: three environment reads and, in `service` mode, two `busctl`
# get-property calls.
db_application_route_env_refusal() {
  local mode="${1:-installer}" name route_names
  # THE SAME CAPTURE, FOR THE SAME REASON (o3d-p9dq, Codex r32 CRITICAL, the sweep). An empty list
  # here read as "none of the three is set in this process" — a refusal that examined nothing.
  route_names="$(db_route_env_variables)" || {
    printf 'the list of transport environment variables this gate must refuse could not be produced, so nothing has been examined. An empty list is not a clean environment'
    return 1
  }
  if [[ -z "${route_names}" ]]; then
    printf 'the list of transport environment variables this gate must refuse came back EMPTY, so this check would have examined nothing and passed. An empty list is not a clean environment'
    return 1
  fi
  while IFS= read -r name; do
    # THIS PROCESS. Not a proxy for the service's environment — a source in its own right, and the
    # one source no unit directive can close. The MIGRATION, the BUILD and
    # scripts/fence-db-connections.mjs are node processes this script starts, they run the
    # application's own driver, and they inherit this environment verbatim.
    if [[ -n "${!name+is-set}" ]]; then
      printf 'this installer is running with %s=%s in its own environment, and %s. The migration, the build and the connection fence are started from here and inherit it, so the connection this gate vouches for is not the one it observed. Unset %s and re-run%s' \
        "${name}" "${!name}" "$(db_route_env_effect "${name}")" "${name}" "$(db_route_env_alternative "${name}")"
      return 1
    fi
  done <<< "${route_names}"
  # THE MODE IS ENUMERATED, NOT DEFAULTED PAST. `|| return 0` on a `== "service"` test would make
  # every misspelling of the stricter mode silently take the weaker one — a start gate that
  # checked nothing, and looked exactly like one that passed.
  case "${mode}" in
    installer) return 0 ;;
    service) ;;
    *) printf 'db_application_route_env_refusal was asked for a %s check, and the only questions it answers are the installer one (this process) and the service one (this process, plus the properties of the composed unit). That is a programming error in this script, not a condition of this host' "$(printf '%q' "${mode}")"; return 1 ;;
  esac
  if ! unit_route_env_guaranteed "${APP_NAME}.service"; then
    printf '%s' "${ENV_ROUTE_GUARANTEE_REASON}"
    return 1
  fi
  # AND THE SAME AGAIN (o3d-p9dq, Codex r32 CRITICAL, the sweep). A truncated producer here would
  # have failed CLOSED — a short expectation cannot equal the composed ExecStart — but it would
  # have blamed the unit for a list this script failed to produce, and the status is free to take.
  local -a expected_execstart=()
  local execstart_expected
  execstart_expected="$(db_service_execstart_expected)" || {
    printf 'the ExecStart this installer writes could not be composed, so there is nothing to compare %s.service against. That is a failure of this script, not a property of the unit' "${APP_NAME}"
    return 1
  }
  mapfile -t expected_execstart <<< "${execstart_expected}"
  if ! unit_execstart_is_exactly "${APP_NAME}.service" ${expected_execstart[@]+"${expected_execstart[@]}"}; then
    printf '%s' "${UNIT_EXECSTART_REASON}"
    return 1
  fi
  return 0
}

# THE ROUTE, AS THE libpq `sslmode=` EVERY PROBE IS PINNED TO.
#
# It is DB_SSLMODE, checked back against the URL this run would actually publish rather than
# asserted from the variable: if a later round ever changes what compose_database_url() puts on
# the end, this stops answering instead of answering the old answer. The three words it can return
# are libpq's own AND — because the emitted URL carries `uselibpqcompat=true` — node-postgres's
# own, which is what makes a psql pinned to them the same transport decision the application makes.
db_application_route_sslmode() {
  local url reason expected_query
  # THE ENVIRONMENT FIRST, because an ambient value is invisible in the URL and beats it.
  if ! reason="$(db_application_route_env_refusal installer)"; then
    printf '%s' "${reason}"
    return 1
  fi
  if ! db_sslmode_is_supported "${DB_SSLMODE}"; then
    printf 'DB_SSLMODE is %s, and the transports this installer can put every probe on are disable, require, verify-ca and verify-full. An empty value means no prompt branch has settled it yet, which is a route nobody chose' "$(printf '%q' "${DB_SSLMODE}")"
    return 1
  fi
  url="$(compose_database_url "${DB_USER}" "irrelevant" "${DB_HOST}" "${DB_PORT}" "${DB_NAME}")"
  case "${url}" in
    postgresql://*) ;;
    *) printf 'the DATABASE_URL this run would publish is not a postgresql:// URL, so what node-postgres does with it has not been measured'; return 1 ;;
  esac
  expected_query="$(db_url_route_query)"
  if [[ -z "${expected_query}" ]]; then
    case "${url}" in
      *\?*) printf 'the DATABASE_URL this run would publish carries a query string this run did not compose, and a query string is what gives node-postgres an ssl setting of its own — so the URL is not of the shape the driver was measured against and the route it would take is unknown'; return 1 ;;
    esac
  elif [[ "${url}" != *"${expected_query}" ]]; then
    printf 'the DATABASE_URL this run would publish does not end in the transport query string DB_SSLMODE=%s composes (%s), so what node-postgres does with it has not been measured' "${DB_SSLMODE}" "${expected_query}"
    return 1
  fi
  printf '%s' "${DB_SSLMODE}"
}

# WHAT "THE SAME SERVER" MEANS HERE, IN ONE PLACE, READ BY BOTH CONNECTIONS.
#
#   pg_postmaster_start_time()  the same microsecond stamp on every backend of one postmaster and
#                               a different one on any other. THE FENCE LIBRARY ALREADY USES
#                               EXACTLY THIS as its "are these two connections the same cluster?"
#                               test (assessUnrecordedRelease); this is that rule applied at the
#                               statement that produces the newness proof.
#   current_setting('port')     the port the server itself believes it is on, which is not the
#                               port we dialled and can disagree with it.
#   the database's oid          assigned by this server when the CREATE ran. Two clusters that
#                               both hold a database of this name will almost never agree on it,
#                               and it ties the identity to the OBJECT rather than to the server
#                               alone.
#
# WHY NOT system_identifier, which is the obvious candidate: a pg_basebackup clone INHERITS its
# origin's system identifier, so a clone and its origin — the two servers most likely to be
# running side by side on a box being cut over — are indistinguishable by it. It is also
# indistinguishable by it. (An earlier version of this comment ALSO said pg_control_system() is
# superuser-only. That is not true on PG17 -- a plain LOGIN role with no grants reads it -- so it is
# not a reason, and the reason above is doing all the work: a basebackup clone and its origin share
# the identifier, so it cannot separate the two servers most likely to be side by side on a box being
# cut over. The conclusion is unchanged.) The postmaster start time separates a clone from its
# origin; every field here is readable by an ordinary login role.
#
# All three are emitted as ONE marked line, so a psql notice or a wrapper's banner cannot be
# mistaken for the identity.
pg_server_identity_select() {
  cat <<'IMS_IDENTITY_SQL'
SELECT 'IMS_SERVER_IDENTITY '
       || current_setting('port') || ' '
       || (EXTRACT(EPOCH FROM pg_postmaster_start_time()) * 1000000)::bigint::text || ' '
       || coalesce((SELECT oid FROM pg_database WHERE datname = :'dbname')::text, 'absent')
IMS_IDENTITY_SQL
}

# The IMS_SERVER_IDENTITY line out of a psql run, and nothing else.
pg_extract_server_identity() {
  printf '%s\n' "$1" | grep -m1 '^IMS_SERVER_IDENTITY ' || true
}

# THE PROOF IS ABOUT THE SERVER THE MIGRATION WILL USE, OR IT IS NOT PROOF (o3d-2sm1.5 r37,
# Codex CRITICAL). Called with the identity read on the connection that performed the CREATE.
#
# It opens a SECOND connection — TCP, to the four values DATABASE_URL is composed from, which is
# the endpoint the application will use — and asks it the same question. Equal answers mean one
# postmaster, on the port this run will dial, holding the database object this run created.
# Anything else stops the run: a CREATE that landed somewhere else means the endpoint the
# migration is about to use holds a database this run did NOT create, which is the live database
# the fence exists for.
#
# WHY A THROWAWAY ROLE. The endpoint has to be reached as SOMEBODY, and at this point in the run
# there is deliberately no usable application credential: the role work now happens after
# cutover classification (see provision_database_role_and_privileges), precisely so that a
# refusal cannot land after a live role's password has been changed. So this creates a role that
# by construction nothing else uses, with a random password, reads one row as it, and drops it.
# It cannot collide with an existing role and it cannot alter one.
#
# AND IT IS DELIBERATELY NOT PINNED — RE-ARGUED AGAINST THE NEW REFERENCE POINT (r42, and r43,
# Codex HIGH). r42 bound every credential-bearing probe on the ROTATION path to the transport the
# authentication-request reader observed; r43 moved the reference from that reader to the
# APPLICATION'S own connection, which is `sslmode=disable`. This connection carries a credential
# and runs at a point where that route is perfectly well known, so the question was put a second
# time. The first half of the r42 answer survives the change; the second half did not, and is
# replaced:
#
#   * ITS CONCLUSION CANNOT BE FALSIFIED BY A TRANSPORT DIVERGENCE — UNCHANGED, AND IT IS THE
#     WHOLE ARGUMENT. What it asserts is that the postmaster answering ${DB_HOST}:${DB_PORT} is
#     the one the CREATE landed on, and it asserts it by comparing a start time, a port and a
#     database oid. Which pg_hba record admitted the connection does not change which postmaster
#     answered it, so falling back from TLS to the clear — or being let in by `trust` — changes
#     nothing about the identity that comes back. The rotation probes are pinned because their
#     conclusion is ABOUT the authentication; this one's is about the server behind it, and a pin
#     could therefore only change whether it CONNECTS, never what it concludes.
#   * WHAT r42 SAID SECOND WAS THAT PINNING WOULD MAKE IT LESS LIKE THE APPLICATION. That reason
#     is now the wrong way round and is withdrawn: since r43 "like the application" has a definite
#     value, `disable`, and pinning would make this connection MORE like it. It is still not
#     pinned, for the reason the first bullet gives plus one this function's failure mode makes
#     decisive: EVERY REFUSAL HERE IS A die(). It authenticates as a THROWAWAY ROLE, not as
#     ${DB_USER}, and pg_hba records may name a role — `hostnossl <db> imsuser ... scram` beside
#     `hostssl <db> all ... scram` is a legal and ordinary file. Under a pin that role-specific
#     layout turns a run that would have completed into a stopped install, and it would buy
#     nothing, because the identity that comes back is the same on either transport.
#
# The route the ROTATION uses is therefore left alone by this function: it neither reads
# DB_PROBE_SSLMODE nor sets it, and DB_ENDPOINT_ROUTE_SSLMODE is empty on every path into here.
verify_created_database_endpoint() {
  local created_identity="$1"
  local probe_role probe_password probe_output="" probe_identity="" status=0

  probe_role="ims_newness_probe_$(openssl rand -hex 6)"
  probe_password="$(openssl rand -hex 24)"

  # Hex by construction, so nothing here interpolates an operator-supplied byte into SQL, and
  # neither value reaches argv.
  pg_local_psql -q >/dev/null 2>&1 <<EOSQL || die "This run created database '${DB_NAME}' but could not create the throwaway role it verifies the connection with, so it cannot show that the database it created is on the server the migration will use. NOTHING HAS BEEN MIGRATED."
    CREATE ROLE "${probe_role}" LOGIN PASSWORD '${probe_password}';
EOSQL

  # THE SQL ARRIVES ON STDIN AND NOT THROUGH -c. psql performs NO variable interpolation on a
  # -c string — it is handed to the server verbatim — so `:'dbname'` would reach PostgreSQL as a
  # syntax error. On stdin it is psql that quotes the identifier and the literal, which is what
  # keeps an operator-supplied database name out of the SQL grammar.
  probe_output="$(pg_endpoint_psql "${probe_role}" "${probe_password}" "${DB_NAME}" \
    -q -tA -v dbname="${DB_NAME}" <<EOSQL 2>&1
$(pg_server_identity_select);
EOSQL
  )" || status=$?
  probe_identity="$(pg_extract_server_identity "${probe_output}")"

  pg_local_psql -q >/dev/null 2>&1 <<EOSQL || warn "The throwaway verification role ${probe_role} could not be dropped. Remove it by hand: DROP ROLE \"${probe_role}\";"
    DROP ROLE IF EXISTS "${probe_role}";
EOSQL

  if [[ "${status}" -ne 0 || -z "${probe_identity}" ]]; then
    die "This run created database '${DB_NAME}', but could not then reach ${DB_HOST}:${DB_PORT}/${DB_NAME} the way the application will, so it cannot show that the database it created is the one about to be migrated. The migration uses that same endpoint and would fail here too. NOTHING HAS BEEN MIGRATED. psql said: ${probe_output}"
  fi

  if [[ "${probe_identity}" != "${created_identity}" ]]; then
    die "THE DATABASE THIS RUN CREATED IS NOT ON THE SERVER IT IS ABOUT TO MIGRATE. CREATE DATABASE succeeded on the server that answered '${created_identity}' (postmaster start time, port and database oid), and ${DB_HOST}:${DB_PORT}/${DB_NAME} — the endpoint DATABASE_URL names — answered '${probe_identity}'. Those are different servers, so the CREATE proves nothing about the database about to be migrated, and that database is one this run did not create: it may have writers on it right now. A stray PGHOST/PGPORT/PGSERVICE in the invoking environment is the usual cause, and IMS_PG_SOCKET_DIR is the other. NOTHING HAS BEEN MIGRATED. An empty database was created on the other server and can be dropped."
  fi
}

# The collation and ctype a new UTF8 database is created with (o3d-rb9l4): the pair template1 carries
# when it can sit beside UTF8 (the C/POSIX locale, or any UTF-8 locale), else C.UTF-8. Both are
# returned through the two named variables. A template1 that cannot be read gives C.UTF-8 as well:
# the CREATE that follows then says, in the server's own words, what is wrong with the connection.
database_create_locale() {
  local -n _collate_out="$1" _ctype_out="$2"
  local row="" collate="C.UTF-8" ctype="C.UTF-8"
  row="$(pg_local_psql -q -tA -F '|' -c "SELECT datcollate, datctype FROM pg_database WHERE datname = 'template1'" 2>/dev/null | tail -n 1)" || row=""
  if [[ "${row}" == ?*'|'?* ]]; then
    collate="${row%%|*}"
    ctype="${row#*|}"
  fi
  case "${collate}" in C | POSIX | *[Uu][Tt][Ff]-8 | *[Uu][Tt][Ff]8) ;; *) collate="C.UTF-8" ;; esac
  case "${ctype}" in C | POSIX | *[Uu][Tt][Ff]-8 | *[Uu][Tt][Ff]8) ;; *) ctype="C.UTF-8" ;; esac
  _collate_out="${collate}"
  _ctype_out="${ctype}"
}

# THE ENCODING OF THE DATABASE THE RUN IS ABOUT TO MIGRATE (o3d-rb9l4). The statement above creates
# UTF8; this is for the database that was ALREADY THERE (a duplicate, a database an earlier run or
# an operator created with a bare CREATE DATABASE). It WARNS and never refuses: an existing
# SQL_ASCII installation is live data, and the migrations that need UTF8 name themselves when they
# fail. scripts/update.sh carries the same check for the upgrade path.
warn_if_database_not_utf8() {
  local encoding=""
  # On stdin, not -c: psql interpolates :'dbname' only in a script it reads, not in a -c string.
  encoding="$(pg_local_psql -q -tA -v dbname="${DB_NAME}" 2>/dev/null <<'EOSQL' | tail -n 1
SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname = :'dbname';
EOSQL
  )" || true
  if [[ -z "${encoding}" ]]; then
    warn "Could not read the encoding of database '${DB_NAME}'; skipping the UTF8 check."
  elif [[ "${encoding}" != "UTF8" ]]; then
    warn "DATABASE '${DB_NAME}' IS ENCODED ${encoding}, NOT UTF8. Migrations that normalise text (the CRM identity key uses normalize(..., NFC)) fail on a non-UTF8 database, and so does storing any non-ASCII name. This run did not create it and will not change it. See docs/installation.md, 'Database encoding'."
  else
    success "Database '${DB_NAME}' is UTF8."
  fi
}

# THE ONE STATEMENT IN THIS FILE THAT CAN SET DB_CREATED_BY_THIS_RUN (o3d-2sm1.5 r36, Codex
# CRITICAL). Called only on the INSTALL_POSTGRES=y path, which is the only path that creates
# anything at all.
#
# This step used to be one line inside the setup heredoc:
#
#   SELECT 'CREATE DATABASE x' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='x') \gexec
#
# which does the right thing and RECORDS NOTHING. It succeeds identically whether it created the
# database or found one already there, so the exemption downstream had no way to tell the two
# apart and read "no launcher on this host" as if it meant "no database before this run".
#
# So the statement is issued UNCONDITIONALLY and the server is allowed to answer:
#   exit 0                     -> this statement brought the database into being. PROOF, once
#                                 verify_created_database_endpoint() has shown it is proof about
#                                 the server the migration will use.
#   42P04 duplicate_database   -> it was already there. A supported outcome, not an error: the
#                                 install continues, it simply does not get the exemption.
#   anything else              -> indeterminate. The run stops, exactly as ON_ERROR_STOP did
#                                 before, rather than continuing over a database it cannot
#                                 describe.
#
# THE DUPLICATE IS RECOGNISED BY SQLSTATE, NOT BY ENGLISH (o3d-2sm1.5 r37, Codex HIGH). This used
# to match /already exists/i, which is a message the server localises: on a cluster with
# lc_messages set to anything but English, the ONE outcome that means "there is a live database
# here" was classified as indeterminate. `VERBOSITY=verbose` puts the SQLSTATE in the ERROR line
# itself, and 42P04 is the same five bytes in every locale.
create_database_and_record_newness() {
  local output="" status=0 created_identity="" lc_collate="" lc_ctype=""
  # ENCODING 'UTF8' TEMPLATE template0, WITH THE LOCALE STATED (o3d-rb9l4). A bare CREATE DATABASE
  # copies template1, and a cluster whose template1 is SQL_ASCII/C (stage's was) hands the IMS
  # database that encoding: normalize(..., NFC) — which crm_loose_identity_key needs — then fails
  # on every non-UTF8 database. template0 is the one template that may be created with a different
  # encoding. The collation and ctype follow what the cluster already chose (template1's own pair),
  # because that is the locale this host's operator picked at initdb; a pair that is neither the
  # C locale nor a UTF-8 one cannot be paired with UTF8 and is replaced by C.UTF-8.
  database_create_locale lc_collate lc_ctype
  # ONE SESSION, ON STDIN: the identity is read on the connection that performed the CREATE, and
  # ON_ERROR_STOP means the SELECT never runs if the CREATE did not. -c is not usable here —
  # psql does no variable interpolation on a -c string, so `:"dbname"` would reach the server as
  # a syntax error rather than as a quoted identifier.
  output="$(pg_local_psql -q -tA -v dbname="${DB_NAME}" -v lc_collate="${lc_collate}" -v lc_ctype="${lc_ctype}" <<EOSQL 2>&1
CREATE DATABASE :"dbname" ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE :'lc_collate' LC_CTYPE :'lc_ctype';
$(pg_server_identity_select);
EOSQL
  )" || status=$?
  if [[ "${status}" -eq 0 ]]; then
    created_identity="$(pg_extract_server_identity "${output}")"
    [[ -n "${created_identity}" ]] || die "CREATE DATABASE '${DB_NAME}' succeeded but the server did not answer the identity question on the same connection, so this run cannot say WHICH server it created that database on. NOTHING HAS BEEN MIGRATED. psql said: ${output}"
    verify_created_database_endpoint "${created_identity}"
    DB_CREATED_BY_THIS_RUN=true
    DB_CREATED_IDENTITY="${DB_HOST}:${DB_PORT}/${DB_NAME}"
    DB_CREATED_SERVER_IDENTITY="${created_identity}"
    DB_NEWNESS_FINDING="CREATE DATABASE was issued by this run on the server that answered '${created_identity}' and succeeded, and a connection opened to ${DB_HOST}:${DB_PORT}/${DB_NAME} the way the application opens its own answered with the same identity — so '${DB_NAME}' did not exist an instant before this run created it, on the server about to be migrated"
    success "Database '${DB_NAME}' was CREATED by this run — the server refused no duplicate, so it did not exist before."
    success "And it is the server the migration will use: the connection that created it and a connection to ${DB_HOST}:${DB_PORT} report the same postmaster, port and database oid."
    return 0
  fi
  if printf '%s' "${output}" | grep -q '42P04'; then
    DB_CREATED_BY_THIS_RUN=false
    DB_NEWNESS_FINDING="database '${DB_NAME}' already existed on this server — CREATE DATABASE was refused as a duplicate (SQLSTATE 42P04) — so this run did not create it and cannot say who else is using it"
    warn "Database '${DB_NAME}' already existed. This run did NOT create it, so it is treated as a live database and this run is fenced."
    warn_if_database_not_utf8
    return 0
  fi
  die "Creating database '${DB_NAME}' failed for a reason that is not SQLSTATE 42P04 duplicate_database, so this run cannot say whether that database exists, is reachable, or is safe to migrate. NOTHING HAS BEEN MIGRATED. psql said: ${output}"
}


# ---------------------------------------------------------------------------
# THE APPLICATION ROLE: WHAT MAY HAPPEN BEFORE THE RUN KNOWS IT MAY PROCEED, AND WHAT MAY NOT
# (o3d-2sm1.5 r37, Codex HIGH)
#
# Split in two, along exactly one line: whether the statement can take something away from a
# client that is using this database right now.
#
#   ensure_database_role_exists()              creates the role IF IT IS ABSENT. Nothing can be
#                                              connected as a role that does not exist, so this
#                                              is safe at any point, and the fence preflight
#                                              needs it to have happened.
#   provision_database_role_and_privileges()   grants on the database and moves its OWNER. Both
#                                              are felt by somebody else's connection, so neither
#                                              may run until this run has classified the cutover
#                                              and, on the fenced path, until
#                                              require_fenceable_database() has proved the window
#                                              can be held closed.
#   rotate_database_password_in_fenced_window() ALTERs the password of a role that WAS already
#                                              there. That is the one statement here which takes
#                                              a working credential AWAY from every client using
#                                              it, so it does not run on this side of the stop at
#                                              all — see below.
#
# AND THE PASSWORD IS NOT HERE AT ALL ANY MORE (o3d-2sm1.5 r38, Codex HIGH). r37 left the ALTER
# on this side of the stop and argued the boundary was as late as it could be: the build runs
# BEFORE the stop, deliberately, so that a release that will not compile costs no outage, and the
# build is handed DATABASE_URL. Rotating after the raise therefore seemed to hand the build a
# credential the server does not have.
#
# Both halves of that were wrong, and the second one is what made the first matter:
#
#   * THE DEFAULT SHOULD NEVER HAVE BEEN A ROTATION. The local-database prompt defaulted
#     DB_PASSWORD to `openssl rand -hex 16` — a NEW secret every run — so an operator pressing
#     Enter through an ordinary re-install rotated the live role's password as a side effect of
#     running the script. REDIS_URL and REDIS_PASSWORD had recovered their installed values for
#     rounds; DATABASE_URL had not. It does now, in prompt_db_password(), and a re-install that
#     changes nothing changes nothing.
#   * "THE BUILD NEEDS THE NEW CREDENTIAL" IS FALSE. The build needs a WORKING one. So when a
#     rotation IS asked for, DB_PASSWORD_EFFECTIVE — and therefore DATABASE_URL, .env and the
#     MIGRATION_DATABASE_URL handed to `prisma generate` and `npm run build` — stays the OLD,
#     installed credential for the whole pre-stop window, and rotate_database_password_in_fenced_window()
#     performs the ALTER after the service is stopped, the reboot fence is up and the connection
#     fence is raised, then rewrites the one DATABASE_URL line in .env. The build has a working
#     credential throughout and the predecessor keeps its own until it is no longer running.
#
# So what is left on this side is the GRANT and the OWNER change, and the r37 boundary still
# holds for those: NO refusal that says "nothing has been stopped and nothing has been migrated"
# may follow them, and after this call every remaining refusal is about THIS host's artefact —
# the build, BUILD_ID, the port still being bound — not about whether the run was allowed to
# touch the database at all.
#
# WHAT A FENCE CANNOT DO, STATED SO NOBODY READS MORE INTO IT. `ALTER USER ... PASSWORD` is
# CLUSTER-WIDE and the connection fence is DATABASE-SPECIFIC. Moving the rotation inside the
# window protects the clients of THIS database; a client of ANOTHER database on the same server
# authenticating as the same role is refused from its next connection onwards no matter where in
# this script the statement sits. That is why the rotation now happens only when an operator
# asks for it explicitly, and why it says so out loud when it does.
# ---------------------------------------------------------------------------

# Was the application role already on this server when this run arrived? Decided by the CREATE,
# on the same "let the server answer" principle as the database: a SELECT beforehand would be a
# statement about an instant, and the role can appear between the question and the statement.
DB_ROLE_PREEXISTED=false
# Set when this run has changed the password of a role it did not create, so a later banner can
# say so instead of claiming the box is untouched.
DB_ROLE_CREDENTIALS_ROTATED=false

# THE CREDENTIAL THE SERVER ALREADY HAS, AND WHETHER THIS RUN WAS ASKED TO REPLACE IT
# (o3d-2sm1.5 r38, Codex HIGH).
#
#   DB_PASSWORD_INSTALLED       the password the PREVIOUS run of this installer wrote into
#                               ${APP_DIR}/.env, recovered out of the DATABASE_URL there and only
#                               when that URL names the SAME role, host, port and database this
#                               run is about to use. Empty whenever it cannot be established.
#   DB_PASSWORD                 what this run was told to make the credential BE. On a re-install
#                               where the operator pressed Enter it IS DB_PASSWORD_INSTALLED, and
#                               nothing is rotated at all.
#   DB_PASSWORD_EFFECTIVE       the one the server has RIGHT NOW, which is what every connection
#                               this run opens before the rotation — the fence preflight, prisma
#                               generate, the build — has to be given.
#   DB_PASSWORD_ROTATION_PENDING  set when those two differ over a role this run did not create:
#                               a rotation was ASKED FOR and has NOT happened yet.
DB_PASSWORD_INSTALLED=""
DB_PASSWORD_EFFECTIVE=""
DB_PASSWORD_ROTATION_PENDING=false

ensure_database_role_exists() {
  local output="" status=0 quoted_password
  # THE PASSWORD IS A LITERAL, NOT A FRAGMENT OF SQL (o3d-2sm1.5 r39, Codex HIGH). `'${DB_PASSWORD}'`
  # ended the string literal on the first apostrophe the operator's password contained and read the
  # rest as statement text. The SET is issued on the same connection rather than assumed, because
  # doubling `'` is complete escaping only while backslashes are ordinary characters.
  quoted_password="$(sql_quote_literal "${DB_PASSWORD}")"
  output="$(pg_local_psql -q <<EOSQL 2>&1
    SET standard_conforming_strings = on;
    CREATE USER "${DB_USER}" WITH PASSWORD ${quoted_password};
EOSQL
  )" || status=$?
  if [[ "${status}" -eq 0 ]]; then
    DB_ROLE_PREEXISTED=false
    success "Role '${DB_USER}' was CREATED by this run — it did not exist before, so nothing was connected as it."
    return 0
  fi
  # 42710 duplicate_object: the role was already there. Recognised by SQLSTATE and not by the
  # message, for the reason 42P04 is: the message is localised, the SQLSTATE is not.
  if printf '%s' "${output}" | grep -q '42710'; then
    DB_ROLE_PREEXISTED=true
    info "Role '${DB_USER}' already exists on this server. Its password is NOT changed here: that is"
    info "deferred until this run has classified the cutover, so a refusal cannot land after it."
    return 0
  fi
  die "Creating the application role '${DB_USER}' failed for a reason that is not SQLSTATE 42710 duplicate_object, so this run cannot say whether that role exists or what it can do. NOTHING HAS BEEN MIGRATED and no password has been changed. psql said: ${output}"
}

# @install-phase: database-provision
#
# The mutating half, run only once the run knows it may proceed. Idempotent: on an ordinary
# re-install the GRANT and the OWNER change are already true and the ALTER sets the password to
# the value that is about to be written into .env.
provision_database_role_and_privileges() {
  [[ "${INSTALL_POSTGRES}" == "y" ]] || return 0

  # NO PASSWORD IS SET HERE, ON EITHER PATH (o3d-2sm1.5 r38, Codex HIGH). A role this run CREATED
  # already has the password the CREATE gave it; a role that was ALREADY THERE keeps the one its
  # clients are using, and an explicit rotation is performed by
  # rotate_database_password_in_fenced_window() after the predecessor has been stopped and the
  # connection fence raised. Nothing between here and that point can take a working credential
  # away from anybody.
  if ${DB_ROLE_PREEXISTED}; then
    if ${DB_PASSWORD_ROTATION_PENDING}; then
      info "Role '${DB_USER}' already existed and a DIFFERENT password was supplied, so a rotation is"
      info "PENDING. It is NOT performed here: the predecessor is still serving and the build has not"
      info "run. It happens inside the stopped, fenced window, and until then this run — and the"
      info "environment file it writes — uses the credential the server already has."
    else
      info "Role '${DB_USER}' already existed and keeps the password it already had: this run was not"
      info "asked to change it, so it does not. Nothing about its clients' credentials moves."
    fi
  fi

  # AND NOT WHILE A FENCE IS STANDING (o3d-2sm1.5 r37). `GRANT ALL PRIVILEGES ON DATABASE`
  # grants CONNECT, which is the ONE privilege the connection fence exists to take away — so
  # issuing it inside an adopted fence would re-open the door this run is holding shut, while
  # DB_FENCE_UP goes on saying the window is closed. `ALTER DATABASE ... OWNER TO` is skipped for
  # the same reason and not because it is harmless: changing the owner rewrites the owner's ACL
  # entry, and a role that was revoked can come back through it.
  #
  # Skipping costs nothing real. A fence can only be standing over a database this run did NOT
  # create — a previous run of this installer left it there — so the grant and the ownership are
  # already what this statement would set them to, and the fence's own release is what restores
  # what the fence revoked. The one thing above that IS still done is the password, which no
  # fence has an opinion about.
  if ${DB_FENCE_UP:-false}; then
    warn "A connection fence is standing over '${DB_NAME}', so this run is NOT issuing GRANT ALL PRIVILEGES or ALTER DATABASE ... OWNER: the GRANT would give CONNECT back and lift the fence this run is holding. The fence's release restores what it revoked. If '${DB_USER}' turns out not to own this database, release the fence and re-run."
    return 0
  fi

  pg_local_psql -q >/dev/null <<EOSQL || die "Granting '${DB_USER}' on database '${DB_NAME}' failed. NOTHING HAS BEEN MIGRATED."
    GRANT ALL PRIVILEGES ON DATABASE "${DB_NAME}" TO "${DB_USER}";
    ALTER DATABASE "${DB_NAME}" OWNER TO "${DB_USER}";
EOSQL
  success "Database '${DB_NAME}' and user '${DB_USER}' ready."
}

# THE MIGRATION ROLE (owner decision C3): THE LOGIN THE MIGRATION WINDOW CONNECTS AS.
#
# The migration used to connect as the deploy ADMIN and `SET ROLE` to the application role, which is a
# session default and not a boundary: any statement on that connection could `SET ROLE
# NONE` and be the admin (plain `RESET ROLE` only returns to the role option's value). It now connects as THIS role, which is worth nothing -- NOLOGIN until a
# window opens it with a fresh password, no superuser/createrole/createdb/replication/bypassrls, a
# member of the application role only (so it can `SET ROLE` to it and create objects it owns), and
# holding CONNECT in its own right so the connection fence, which exempts it, cannot lock it out.
#
# The name is `${DB_USER}_migrator` unless the root credential file records another.
#
# Created here, through the same local superuser the application role and database are, because a
# fence PREFLIGHT asks for it and the preflight runs before the stop. It is idempotent, it creates
# only what is absent, and it never alters a role that already exists: one carrying a privilege it
# must not have is REFUSED here by name rather than quietly demoted. It is safe under an adopted
# fence: the role is exempt from it, and granting CONNECT to it is not what the fence holds out.
# On an external database this script does not administer anything, so it says what to run instead.
# The comment a migration role this installer creates carries; a role without it is never adopted. The same literal
# is MIGRATION_ROLE_MARKER in fence-db-connections.mjs (a test asserts they are equal).
MIGRATION_ROLE_MARKER='ims migration login: created by the IMS installer, holds nothing of its own'

ensure_migration_role_exists() {
  local role="${DB_MIGRATION_ROLE:-${DB_USER}_migrator}" bad=""
  [[ "${role}" =~ ^[A-Za-z_][A-Za-z0-9_]{0,62}$ ]] || die "The migration role name '${role}' is not a plain identifier of at most 63 characters (it is '<application role>_migrator' unless the credential file names another). Nothing has been stopped and nothing has been migrated."
  [[ "${role}" != "${DB_USER}" ]] || die "The migration role must not be the application role '${DB_USER}'. Nothing has been stopped and nothing has been migrated."
  DB_MIGRATION_ROLE="${role}"
  if [[ "${INSTALL_POSTGRES}" != "y" ]]; then
    warn "This run does not administer the database server, so it neither created nor checked the migration role '${role}'."
    warn "A cutover's fence preflight refuses until it exists and holds nothing of its own. If it does not exist yet, as a superuser of that server:"
    warn "  CREATE ROLE \"${role}\" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;"
    warn "  GRANT \"${DB_USER}\" TO \"${role}\" WITH INHERIT TRUE, SET TRUE;   -- PostgreSQL 16+; before it: GRANT \"${DB_USER}\" TO \"${role}\";"
    warn "  GRANT CONNECT ON DATABASE \"${DB_NAME}\" TO \"${role}\";"
    warn "or, once the admin credential is in ${DB_ADMIN_CREDENTIAL_FILE}, run fence-db-connections.mjs --ensure-migration-role (docs/installation.md)."
    return 0
  fi
  # AN EXISTING ROLE IS JUDGED BEFORE ANYTHING IS GRANTED, AND IS NEVER ADOPTED UNLESS THIS TOOL MADE IT
  # (Codex CRITICAL). A role found under this name that does not carry the marker comment may be a login
  # with a known password; granting it the application role and CONNECT would hand it the application's
  # database-owner privileges at once, and a refusal after the grants cannot undo them. The check, the
  # creation, the marker and the grants are ONE statement (a DO block is one transaction): a refusal
  # raises before any GRANT and rolls the whole thing back.
  pg_local_psql -q >/dev/null <<EOSQL || die "The migration role '${role}' could not be created or verified: either it already exists and was NOT created by this installer (it lacks the comment '${MIGRATION_ROLE_MARKER}' — it is not adopted, altered or granted anything; name another role with IMS_MIGRATION_ROLE in ${DB_ADMIN_CREDENTIAL_FILE}, or mark it yourself once you know it holds nothing), or the statement failed. Nothing has been stopped and nothing has been migrated."
    DO \$mig\$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
        IF shobj_description((SELECT oid FROM pg_roles WHERE rolname = '${role}'), 'pg_authid') IS DISTINCT FROM '${MIGRATION_ROLE_MARKER}' THEN
          RAISE EXCEPTION 'role % exists and was not created by this installer', '${role}';
        END IF;
      ELSE
        CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        COMMENT ON ROLE "${role}" IS '${MIGRATION_ROLE_MARKER}';
      END IF;
      IF current_setting('server_version_num')::int >= 160000 THEN
        EXECUTE 'GRANT "${DB_USER}" TO "${role}" WITH INHERIT TRUE, SET TRUE';
      ELSE
        EXECUTE 'GRANT "${DB_USER}" TO "${role}"';
      END IF;
      EXECUTE 'GRANT CONNECT ON DATABASE "${DB_NAME}" TO "${role}"';
    END
    \$mig\$;
EOSQL
  bad="$(pg_local_psql -At <<EOSQL 2>/dev/null || true
    SELECT rolname FROM pg_roles WHERE rolname = '${role}' AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls);
EOSQL
  )"
  [[ -z "${bad}" ]] || die "The role '${role}' (created by this installer) holds a privilege the migration login must not have (superuser, createrole, createdb, replication or bypassrls). It is not altered here. Remove the privilege (ALTER ROLE \"${role}\" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS) or set another name in ${DB_ADMIN_CREDENTIAL_FILE} (IMS_MIGRATION_ROLE=...). Nothing has been stopped and nothing has been migrated."
  success "Migration role '${role}' ready (no login until a cutover window opens one)."
}

# THE ROOT CREDENTIAL FILE (owner decision C3). Holds the deploy admin's URL, which only root ever
# reads, and the migration role's name. Published root:root 0600 into a root:root 0700 directory by
# the same durable publication every other root-owned file here uses. Written only when this run HAS an
# admin credential (invocation or the existing file); a first install needs none, and an absent file is
# how a run that has none says so. Values are double-quoted, and one containing a double quote is refused.
write_admin_credential_file() {
  local url="${DEPLOY_ADMIN_DATABASE_URL:-}" role="${DB_MIGRATION_ROLE:-${DB_USER}_migrator}"
  [[ -n "${url}" ]] || return 0
  [[ "${url}${role}" != *\"* && "${url}${role}" != *$'\n'* ]] || { echo "The admin URL or the migration role name contains a double quote or a line break and cannot be recorded in ${DB_ADMIN_CREDENTIAL_FILE}." >&2; return 1; }
  # Created by this root process under umask 077, so root-owned and 0700; an EXISTING directory is
  # judged, never re-moded, and a wrong one is refused rather than repaired.
  if [[ ! -d "${DB_ADMIN_CREDENTIAL_DIR}" ]]; then
    ( umask 077; mkdir -p "${DB_ADMIN_CREDENTIAL_DIR}" ) || return 1
  fi
  [[ "$(LC_ALL=C stat -c '%u:%a' -- "${DB_ADMIN_CREDENTIAL_DIR}" 2>/dev/null)" == "$(id -u):700" ]] || {
    echo "${DB_ADMIN_CREDENTIAL_DIR} must be owned by root with mode 0700 and is not, so the admin credential was not recorded there. Fix its owner and mode as root and re-run." >&2
    return 1
  }
  {
    printf '# Root-only. Read as data by the cutover scripts; never sourced. See docs/installation.md.\n'
    printf 'DEPLOY_ADMIN_DATABASE_URL="%s"\n' "${url}"
    printf 'IMS_MIGRATION_ROLE="%s"\n' "${role}"
  } | publish_durable_file "${DB_ADMIN_CREDENTIAL_FILE}" root:root 600 || return 1
  return 0
}

# @install-phase: credential-rotation
#
# THE ONE STATEMENT THAT TAKES A WORKING CREDENTIAL AWAY, AND THE ONLY WINDOW IN WHICH NOBODY IS
# HOLDING IT (o3d-2sm1.5 r38, Codex HIGH).
#
# Reached only from the fenced path, and only after ALL of: the reboot fence is installed, the
# crontab is fenced, `systemctl stop` has returned, the legacy launchers are stopped, the port is
# no longer bound, the connection fence is RAISED and check-db-writers.mjs has said there is no
# other backend on the database. Every one of those is asserted here rather than assumed, because
# this function's whole value is WHERE it runs: called a few lines earlier it is the r37 defect
# again, and a guard that cannot fail is not a guard.
#
# It is a no-op unless a rotation was explicitly asked for — a password that differs from the one
# ${APP_DIR}/.env already carried for this exact role, host, port and database.
rotate_database_password_in_fenced_window() {
  ${DB_PASSWORD_ROTATION_PENDING} || return 0

  [[ "${INSTALL_POSTGRES}" == "y" ]] || die "A database credential rotation was requested for '${DB_USER}', but this run does not manage a LOCAL PostgreSQL server, so it has no privileged local connection to issue ALTER USER over. Rotate the password on the database server by hand and re-run with the new value. NOTHING HAS BEEN MIGRATED."
  ${FENCE_ARMED} || die "A database credential rotation was requested for '${DB_USER}' and this run has not stopped anything, so rotating now would take the password away from a predecessor that is still serving — the defect this ordering exists to prevent. NOTHING HAS BEEN MIGRATED and the role's password is UNCHANGED."
  ${DB_FENCE_UP} || die "A database credential rotation was requested for '${DB_USER}' and the connection fence is NOT up, so a client can attach between now and the end of the migration and be refused mid-window. NOTHING HAS BEEN MIGRATED and the role's password is UNCHANGED."

  header "Rotating the database credential (stopped, fenced)"
  warn "This is a CLUSTER-WIDE change and the fence is DATABASE-specific: any OTHER client on this"
  warn "server authenticating as '${DB_USER}' — against any database — is refused from its next"
  warn "connection onwards. Nothing this installer can do makes that untrue; it is why the rotation"
  warn "happens only because a password different from the installed one was supplied."

  # THE RECORD GOES DOWN BEFORE THE DURABLE ACT, NOT AFTER IT (o3d-2sm1.5 r39, Codex HIGH). The
  # ALTER below COMMITS; everything that makes the new credential usable comes after it. Until
  # this journal is on the medium there is no interruption point between the two that the next run
  # can reconcile, because the only other record of the old password is the file this function is
  # about to replace. It carries BOTH candidates and it says what each outcome means — see the
  # journal's own block above.
  #
  # AND THE RECORD IS ONLY WORTH WRITING IF SOMETHING CAN READ IT BACK (o3d-2sm1.5 r40, Codex
  # HIGH). The journal's entire value is that the NEXT run can ask the server which of the two
  # candidates is live. That question is answerable only on an endpoint whose pg_hba rule actually
  # checks the password, and only on one the reconciliation will still be able to reach — and the
  # reconciliation runs with THIS fence still standing over '${DB_NAME}', so the application
  # database is disqualified by construction — which is exactly what db_unfenced_probe_candidates()
  # excludes. `postgres` leads that list because PUBLIC holds CONNECT on it by default and no fence
  # here touches it; the rest of the list is READ FROM THE SERVER, so a site that has hardened the
  # maintenance database still has somewhere this question can be asked.
  #
  # So it is proven here, BEFORE the ALTER, in three parts (r41 added the first of them): the
  # SERVER names the pg_hba method it matched and it is one that compares pg_authid.rolpassword;
  # the endpoint then refuses a random password; and it accepts the one this run knows is live.
  # The FIRST endpoint that does all three is the one recorded — an endpoint that cannot cannot be
  # relied on afterwards, and a rotation that would leave an unreconcilable journal is a rotation
  # this run must not perform. Refusing costs nothing — no ALTER has been issued.
  DB_PROBE_REPORT=""
  DB_ROTATION_PROBE_DATABASE=""
  local -a rotation_probe_candidates=()
  local rotation_probe_candidate
  db_unfenced_probe_candidates rotation_probe_candidates
  for rotation_probe_candidate in "${rotation_probe_candidates[@]}"; do
    if db_endpoint_is_password_sensitive "${rotation_probe_candidate}" "${DB_PASSWORD_EFFECTIVE}"; then
      DB_ROTATION_PROBE_DATABASE="${rotation_probe_candidate}"
      break
    fi
  done
  if [[ -n "${DB_ROTATION_PROBE_DATABASE}" ]]; then
    info "Rotation endpoint proven: on '${DB_ROTATION_PROBE_DATABASE}' the server itself named a"
    info "matched pg_hba method that compares pg_authid.rolpassword — the secret ALTER ROLE writes —"
    info "and that endpoint then refused a random 32-byte password and accepted the credential"
    info "'${DB_USER}' is holding right now. It is recorded in the journal and is what a next run"
    info "reconciles against — the application database is never it, because the fence stands over"
    info "that one."
  else
    # ONE PHYSICAL LINE, AND THE REPORT LAST. deploy-order.test.ts classifies every source line that
    # names an application-owned path, and a literal newline inside this string makes its second half
    # a separate line with no declared shape. Keeping ${DB_PROBE_REPORT} — which carries its own
    # leading newlines — at the very end is what keeps the sentence readable and the line singular.
    die "A database credential rotation was requested for '${DB_USER}', and this run cannot show that ANY unfenced endpoint would be able to tell afterwards which password the role has. The rotation is the one step here that has no undo, and its only safety net is a journal the next run reconciles by ASKING THE SERVER — so a probe that cannot refuse a password nothing knows, or cannot reach the role at all, or is not checking POSTGRESQL'S OWN role credential in the first place, turns that net into a guess. The application database '${DB_NAME}' cannot be that endpoint: the connection fence this run is holding revokes CONNECT on it, and a reconciliation runs with that fence still standing. THE ALTER HAS NOT BEEN ISSUED: '${DB_USER}' still has the credential ${APP_DIR}/.env names, the two agree, and starting the old service by hand would work. NOTHING HAS BEEN MIGRATED. Give the role a password-checked route to 'postgres': GRANT CONNECT ON DATABASE postgres TO that role, and a pg_hba.conf rule for ${DB_HOST} that is scram-sha-256 or md5. Those two are the only methods accepted, because they are the only ones that compare the secret ALTER ROLE writes: 'trust' checks nothing, and 'password', 'ldap', 'pam', 'radius' and 'bsd' all ask for a cleartext password over the same protocol message, so the four that consult an outside directory cannot be told from the one that does not — an answer from any of them may be about a credential this installer has no way to change. Then re-run; or rotate the password by hand and re-run supplying it. What this run asked, and what each endpoint did:${DB_PROBE_REPORT}"
  fi

  # Refusing here costs nothing: nothing has been ALTERed yet, so the sentence below is true.
  write_role_rotation_journal "${DB_PASSWORD_EFFECTIVE}" "${DB_PASSWORD}" "${DB_ROTATION_PROBE_DATABASE}" || die "A database credential rotation for '${DB_USER}' could not be journalled durably at ${DB_ROLE_ROTATION_JOURNAL}, so a run interrupted between the ALTER and the environment file would leave nothing able to say which password the server has. The ALTER has NOT been issued: the role still has the credential ${APP_DIR}/.env names, the two agree, and starting the old service by hand would work. NOTHING HAS BEEN MIGRATED. Make ${DB_ENV_SNAPSHOT_DIR} writable and re-run, or re-run without a password change."

  local quoted_password
  # THE PASSWORD IS A LITERAL, SQL-QUOTED (o3d-2sm1.5 r39, Codex HIGH). `'${DB_PASSWORD}'` ended
  # the literal on the first apostrophe and read the rest of the operator's password as statement
  # text — inside the one window in which nobody holds a working credential.
  quoted_password="$(sql_quote_literal "${DB_PASSWORD}")"
  pg_local_psql -q >/dev/null <<EOSQL || die "Rotating the password of the existing role '${DB_USER}' failed. The service is STOPPED and the connection fence is UP; the application environment file this run wrote still names the credential the server already had, so the two agree and starting the old service by hand would work. The rotation journal at ${DB_ROLE_ROTATION_JOURNAL} records both candidates and the next run reconciles from it. NOTHING HAS BEEN MIGRATED. Fix the role or re-run without a password change."
    SET standard_conforming_strings = on;
    ALTER USER "${DB_USER}" WITH PASSWORD ${quoted_password};
EOSQL

  DB_ROLE_CREDENTIALS_ROTATED=true
  DB_PASSWORD_ROTATION_PENDING=false
  DB_PASSWORD_EFFECTIVE="${DB_PASSWORD}"
  # The application connection is recomposed BEFORE the environment file is rewritten, so that
  # write_app_env_file() emits the credential the server now has. The two are set together, in
  # that order, and nothing between them can fail into a state where only one of them moved.
  DATABASE_URL="$(compose_database_url "${DB_USER}" "${DB_PASSWORD_EFFECTIVE}" "${DB_HOST}" "${DB_PORT}" "${DB_NAME}")"
  # AND THE WRITE IS CHECKED, because this is the point past which the flags above are lies if it
  # failed. The file is published by rename, so a failure leaves the PREVIOUS environment file
  # complete and naming the old password — which the server no longer has. That is the outage the
  # journal exists for, and the refusal says so and leaves the journal standing.
  write_app_env_file || die "The password of '${DB_USER}' HAS BEEN ROTATED on the server, and ${APP_DIR}/.env could not be replaced. That file is complete and unchanged — it is published by rename, so it is not truncated — but it names the OLD password, which no longer works. The service is STOPPED and the connection fence is UP. DO NOT hand-edit that file: re-run this installer and it will reconcile from the journal at ${DB_ROLE_ROTATION_JOURNAL}, which records both candidates; it will ask the server which one is live, find the new one, and publish an environment file naming it. NOTHING HAS BEEN MIGRATED."
  # LAST, so that a run killed anywhere above leaves a journal rather than none. A journal that
  # outlives the transition costs the next run one probe; a missing one costs the outage.
  clear_role_rotation_journal || die "The password of '${DB_USER}' has been rotated and ${APP_DIR}/.env names it — the two agree and the transition is COMPLETE — but the journal at ${DB_ROLE_ROTATION_JOURNAL} could not be removed durably. Delete it by hand; leaving it costs the next run one probe and nothing else. NOTHING HAS BEEN MIGRATED."
  success "The password of '${DB_USER}' has been rotated and ${APP_DIR}/.env now names it. The build ran before this, on the previous credential."
}

# THE EXEMPTION IS EARNED, NEVER INFERRED FROM WHAT IS ABSENT ON THIS HOST. Returns 0 only when
# this invocation itself created the database it is about to migrate, and only when that is the
# same database. Everything else — including everything unknown — returns 1, and the caller fences.
first_install_exemption_available() {
  local identity="${DB_HOST}:${DB_PORT}/${DB_NAME}"
  FIRST_INSTALL_EXEMPTION_REFUSAL=""
  if ! ${DB_CREATED_BY_THIS_RUN}; then
    FIRST_INSTALL_EXEMPTION_REFUSAL="No launcher was found on this host — but that is a statement about this host, not about the database: ${DB_NEWNESS_FINDING}. Other writers may be connected to ${identity} right now, so this run is treated as a cutover and the migration window is fenced."
    return 1
  fi
  if [[ "${DB_CREATED_IDENTITY}" != "${identity}" ]]; then
    FIRST_INSTALL_EXEMPTION_REFUSAL="This run created ${DB_CREATED_IDENTITY}, but it is about to migrate ${identity}. Proof about one database is not proof about another, so this run is treated as a cutover and the migration window is fenced."
    return 1
  fi
  return 0
}

# WHETHER THIS RUN IS A FIRST INSTALL, AND WHAT THAT FORBIDS (o3d-2sm1.5 r35, Codex MEDIUM).
#
# A first install has no service, no crontab, no PM2 instance and no process in ${APP_DIR} — that
# is what upgrade_in_place() asks — and it has just created the database it is about to migrate.
# There is no writer to stop, so there is no window to hold closed, so the fence helper is never
# executed and DEPLOY_ADMIN_DATABASE_URL is never handed to bytes out of this checkout. That is
# the POLICY, stated in docs/installation.md in those words, and this flag is what makes it a
# property of the code rather than a description of it: set on the first-install branch, and
# refused by resolve_fence_script() below, which is the sole route to executing the helper.
#
# It is an ENFORCEMENT and not a comment because the alternative is what the previous round
# shipped: a runbook asserting a requirement nothing checked. A later change that adds a fence
# call to this path now stops the install with the sentence below instead of quietly executing an
# unauthenticated artefact.
FIRST_INSTALL_NO_CREDENTIALED_FENCE=false

# THE FIRST-INSTALL PIN CONTRACT, WRITTEN ONCE AND DERIVED FROM HERE (o3d-2sm1.5 r36, Codex
# MEDIUM). The refusal below prints these exact bytes, docs/installation.md quotes them verbatim,
# and tests/scripts/fence-digest-and-first-install.test.ts asserts the two strings are identical.
# This branch has now shipped three pin contracts whose code, runbook and tests said different
# things; the fix is not a fourth sentence, it is one string with two readers.
FIRST_INSTALL_PIN_CONTRACT="On a first install, IMS_FENCE_ARTEFACT_SHA256 is the ONLY input that publishes the protected fence artefact. IMS_FENCE_SCRIPT_SHA256 alone is REFUSED here: it authenticates the entry file, while the artefact also vendors that helper's dependency closure out of the application-owned checkout. Supply IMS_FENCE_ARTEFACT_SHA256 -- IMS_FENCE_SCRIPT_SHA256 may accompany it and is then also enforced -- or supply neither, in which case this install fences nothing, publishes nothing, and the first upgrade asks for the digest instead."

resolve_fence_script() {
  local script
  if ${FIRST_INSTALL_NO_CREDENTIALED_FENCE}; then
    echo "This run is a FIRST INSTALL — no service, no crontab and no other launcher was found, and the database was created by this run — so it performs NO credentialed fence execution: there is no writer to drain and nothing to hold closed. Something on this path asked for the fence helper anyway, and it will not be handed DEPLOY_ADMIN_DATABASE_URL: the tree it would run is assembled out of an application-owned checkout, and a first install is exactly the run with no standing artefact to authenticate it against. Nothing has been migrated." >&2
    return 1
  fi
  script="$(db_fence_script_in_use)" || return 1
  db_fence_publish_operator_wrappers "${APP_USER}" "${DB_ADMIN_CREDENTIAL_FILE}" "${DB_FENCE_STATE}" "${LOCK_FILE}" \
    "${DB_FENCE_IDENTITY_ARGS[@]:-}" \
    || echo "The recovery wrappers at ${DB_FENCE_RELEASE_WRAPPER} and ${DB_FENCE_REFENCE_WRAPPER} could not be refreshed for this run. Anything printed below that names them may be a previous run's copy; check it before running it." >&2
  printf '%s' "$script"
}
require_db_identity() {
  [[ "${#DB_FENCE_IDENTITY_ARGS[@]}" -eq 4 ]] && return 0
  return 1
}

# ---------------------------------------------------------------------------
# WHAT A FIRST INSTALL DOES ABOUT THE FENCE — ONE POLICY, ENFORCED (o3d-2sm1.5 r35, Codex MEDIUM).
#
# THE DEFECT. r34 made IMS_FENCE_ARTEFACT_SHA256 a required input and said so on the first command
# in docs/installation.md: "required on an ordinary install and the run refuses without it". The
# code did no such thing. require_fenceable_database() and resolve_fence_script() are reached only
# inside the upgrade branch, so on a first install the variable was read by the library, compared
# against nothing, and ignored: omitting it produced no refusal, supplying it published no
# artefact, and the first later cutover discovered that the authenticated bootstrap was still
# outstanding. A runbook asserting a requirement the code ignores is the same defect as a comment
# describing behaviour the code does not have, and this branch has now shipped it three times.
#
# THE POLICY, CHOSEN ON THE MERITS AND STATED IN THE RUNBOOK IN THESE WORDS:
#
#   A FIRST INSTALL PERFORMS NO CREDENTIALED FENCE EXECUTION.
#
# It is what is actually true and it is what should be true. upgrade_in_place() returning false
# means no unit, no crontab entry, no PM2 instance and no process in ${APP_DIR}; the database was
# created by this run moments ago. There is no writer to stop, so there is no window to hold
# closed, so nothing is fenced and the helper — whose whole risk is that it is executed with
# DEPLOY_ADMIN_DATABASE_URL beside it — is never executed at all. REQUIRING a pin for an execution
# that does not happen is theatre, and it is the "refusal whose precondition nobody can satisfy"
# shape this round is explicitly under instructions to avoid: it would stop every first install on
# a fresh box until the operator had gone and found a release digest, and buy nothing.
#
# So the pin is NOT required here, and the runbook no longer says it is.
#
# BUT IT IS NOT IGNORED EITHER, because a supplied value that nothing reads is the defect in its
# other form. When the operator does pass one — they have it, it ships with the release, and they
# will need it on the first upgrade — this run PUBLISHES the artefact under it, before the
# migration. That is a read and a copy performed by root; nothing is executed, so it is safe on
# exactly the reasoning above, and it means the first cutover finds a standing, authenticated
# artefact instead of discovering the bootstrap is still outstanding at the worst moment. A pin
# that does NOT authenticate this checkout is a REFUSAL and never a warning: it is the operator
# saying which bytes they expect, over bytes the application account owns.
#
# AND THE NO-EXECUTION HALF IS A FLAG, NOT A COMMENT. resolve_fence_script() is the sole route to
# executing the helper in this file, and it refuses while this is set.
first_install_fence_policy() {
  # THE PREMISE, ASSERTED WHERE IT IS SPENT (o3d-2sm1.5 r36, Codex CRITICAL). The caller already
  # routes an unproven database to the fenced path; this is the same question asked again at the
  # one function that ARMS the exemption, so a later edit that reaches here on an unproven
  # database stops the install instead of quietly exempting a live database from the fence. It is
  # the same "enforcement, not comment" discipline the no-execution flag below is written in.
  first_install_exemption_available || die \
    "This run was about to take the first-install exemption from the cutover fence and it has not earned it. ${FIRST_INSTALL_EXEMPTION_REFUSAL} NOTHING HAS BEEN MIGRATED and nothing has been started."

  FIRST_INSTALL_NO_CREDENTIALED_FENCE=true

  # THE PIN CONTRACT, ENFORCED (o3d-2sm1.5 r36, Codex MEDIUM).
  #
  # THE DEFECT. The runbook offered EITHER pin as a first-install publication input and this
  # function treated either as a publication request — but the artefact is assembled out of
  # ${APP_DIR}, which this installer chowns to ${APP_USER} long before it gets here, so the source
  # is application-writable on every install this script performs. _fence_stage_and_publish()
  # refuses an entry-file pin from such a source, by design and correctly: it authenticates one
  # file out of a vendored closure. The advertised script-pin-only invocation could therefore not
  # publish on ANY ordinary first install — it deterministically aborted one.
  #
  # WHY THE RULE IS UNCONDITIONAL RATHER THAN "when the checkout is application-writable". On this
  # path it is always application-writable — the chown guarantees it — and a condition that is
  # always true is one that can go stale unnoticed while inviting the reader to believe there is a
  # supported case on the other side of it. There is not. Stating it unconditionally is also what
  # lets the runbook and the tests say the SAME SENTENCE as the code: see
  # ${FIRST_INSTALL_PIN_CONTRACT}, which is that sentence and is defined once.
  #
  # AND IT IS A REFUSAL, NOT A SILENT SKIP. A supplied pin nobody reads is this branch's signature
  # defect; the operator named the bytes they expected and is owed an answer.
  if [[ -n "${DB_FENCE_EXPECTED_SHA256}" && -z "${DB_FENCE_EXPECTED_ARTEFACT_SHA256}" ]]; then
    die "${FIRST_INSTALL_PIN_CONTRACT} NOTHING has been published, NOTHING HAS BEEN MIGRATED and nothing has been started. The closure this run would have vendored comes from ${APP_DIR}, which this installer has already chowned to ${APP_USER}, so it comes from an account other than the one publishing it. ${DB_FENCE_ARTEFACT_SOURCE_TEXT}"
  fi

  # Reaching here with no whole-tree pin means no pin at all: the refusal above is the only other
  # way out of it.
  if [[ -z "${DB_FENCE_EXPECTED_ARTEFACT_SHA256}" ]]; then
    info "First install: nothing is serving, no crontab is live and this run created the database,"
    info "so there is no writer to stop and no migration window to fence. NO fence helper is"
    info "executed on this path and no protected artefact is published."
    info "IMS_FENCE_ARTEFACT_SHA256 is therefore NOT required here, and was not supplied. The FIRST"
    info "UPGRADE of this box does require it — that run fences a real window — so obtain it with"
    info "the release (bash scripts/update.sh --print-fence-digest on a clean checkout of the tag)"
    info "and pass it then, or pass it to this installer to have the artefact published now."
    return 0
  fi

  header "Publishing the protected fence artefact (pinned on this invocation)"
  info "A first install fences nothing, so this publishes rather than executes: the artefact is"
  info "assembled from this checkout by root, authenticated against the digest on the invocation,"
  info "and left standing so the first upgrade cutover has one already."
  publish_fence_script_copy || die \
    "The protected fence artefact could not be published under the digest this invocation supplied: ${DB_FENCE_ROTATION_NOTE:-no reason was recorded}. A pin names the bytes you expect, so this is a refusal and not a warning. NOTHING HAS BEEN MIGRATED and nothing has been started; re-run with a digest that matches this release, or with neither pin, in which case this install fences nothing, publishes nothing and the first upgrade asks for the digest instead."
  if [[ -n "${DB_FENCE_ROTATION_NOTE}" ]]; then info "${DB_FENCE_ROTATION_NOTE}"; fi
  success "The protected fence artefact at ${DB_FENCE_PROTECTED_APP_DIR} is standing and authenticated."
  return 0
}
# Is the reboot fence ACTUALLY loaded by systemd right now? Distinct from FENCE_ARMED, which
# only says this run has stopped something: the failure banner used to describe a drop-in that
# may never have been installed (o3d-2sm1.5, Codex r4 HIGH).
REBOOT_FENCE_INSTALLED=false
# Rollback bookkeeping for install_reboot_fence(): what THIS call created, so a failure can
# remove exactly that and leave an already-standing fence alone.
FENCE_MARKER_PREEXISTED=false
FENCE_DROPIN_CREATED=false
# Whether THIS run published the environment snapshot. It gates the tolerance in
# env_file_is_sole_database_url_source(): a snapshot the unit loads that this run did not
# publish is an unexplained pin, and is refused rather than accepted.
DB_ENV_SNAPSHOT_PUBLISHED=false
DB_ENV_SNAPSHOT_DROPINS_CREATED=()
# Why the composed unit was refused, when it was.
DB_IDENTITY_SOURCE_REASON=""
# The point of no return: the new build has answered its health check AND been shown to be
# the process that answered. Nothing after this may stop it, re-fence it or revoke CONNECT
# again (o3d-2sm1.5, Codex r4 HIGH).
PAST_POINT_OF_NO_RETURN=false
# THE CRONTAB SECTION'S ORDERING GUARD (o3d-batch-ret r25, re-attached at the merge). False until
# section 12b has PROVED that the process on ${APP_PORT} is serving the build this run produced.
# Section 16 refuses to open the crontab lock while it is false, because a lock taken against a
# predecessor's process excludes nothing. Declared here rather than at the point of use so that
# reordering the two sections leaves it false and fails loudly, instead of leaving it undefined.
APP_SERVICE_ON_NEW_BUILD=false
# Did anything PROVE that the build on disk is the process answering the port? An open port
# is not that proof (o3d-2sm1.5, Codex r5 HIGH).
NEW_BUILD_SERVING=false
NEW_BUILD_ID=""
# The connection every database step inside the window runs through. Set to the
# application URL when the window opens and swapped for the privileged one if and when
# the connection fence engages, because the fence shuts the application role out and
# the migration must not be shut out with it.
MIGRATION_DATABASE_URL=""

# Every node/npm/next process whose working directory IS this app directory. Scoped by
# /proc/<pid>/cwd rather than by a bare pgrep pattern, so a second instance serving a
# DIFFERENT tree against a DIFFERENT database (the full-chain e2e rig) is never touched.
# This installer's own children are excluded by pid.
app_dir_pids() {
  command -v pgrep >/dev/null 2>&1 || return 0
  local app_real pid cwd
  app_real="$(readlink -f "${APP_DIR}" 2>/dev/null || echo "${APP_DIR}")"
  for pid in $(pgrep -f 'next-server|next dev|next start|npm run dev|npm start|npm run start|PM2|pm2' 2>/dev/null || true); do
    [[ "${pid}" == "$$" || "${pid}" == "${PPID}" ]] && continue
    cwd="$(readlink -f "/proc/${pid}/cwd" 2>/dev/null || true)"
    [[ "${cwd}" == "${app_real}" ]] && echo "${pid}"
  done
  return 0
}

# A PM2-managed instance of this app, which this installer explicitly supports and later
# removes. Every probe here is READ-ONLY on purpose: `pm2 jlist` would be the direct question,
# but asking it SPAWNS a PM2 daemon under whatever PM2_HOME it is given, so a detector that
# used it would create the very thing it is looking for on a box that had none. The PM2 home
# and the boot unit are what a real PM2 installation leaves behind; a PM2 process actually
# running is caught by app_dir_pids() instead.
legacy_pm2_present() {
  [[ -d "${APP_DIR}/.pm2" ]] && return 0
  [[ -f "/etc/systemd/system/pm2-${APP_USER}.service" ]] && return 0
  systemctl list-unit-files "pm2-${APP_USER}.service" --no-legend --no-pager 2>/dev/null | grep -q . && return 0
  return 1
}

# Is there something here to break? The unit FILE, not `is-active`: a previous install
# whose service is merely stopped still has a crontab, a database and a schema.
#
# AND NOT ONLY THE NEW UNIT (o3d-2sm1.4, Codex r3 HIGH). This script supports — and below,
# removes — installations run under PM2, and it detects an app-directory node process by
# its working directory. Checking only the systemd unit file and the crontab meant a
# PM2-run installation was NOT recognised as existing, so no fence was installed, nothing
# was stopped, and the migration ran with the old binary live: the exact defect the cutover
# was added to close, on the launcher the cutover was written to remove.
upgrade_in_place() {
  if [[ -f "/etc/systemd/system/${APP_NAME}.service" ]]; then
    return 0
  fi
  # AND THE BINARY'S ABSENCE IS NOT AN ANSWER EITHER (o3d-p9dq, Codex r29 HIGH #2). This test used
  # to be a plain `if command -v crontab`, so a host that had the schedule but not the client fell
  # through to the launcher probes below and could be classified a FRESH BOX — the same wrong
  # answer the read below refuses to give, reached by skipping the read entirely. A proved absence
  # (no spool entry, no daemon) legitimately contributes nothing and falls through; anything else
  # stops the run.
  local crc=0
  require_crontab_command "${APP_USER}" || crc=$?
  if [[ "${crc}" -eq 1 ]]; then
    die "this run cannot tell an in-place upgrade from a first install: ${CRONTAB_COMMAND_REASON}. Both answers act destructively on the wrong host — one migrates a live installation, the other stops and fences a box that has nothing on it — so NOTHING HAS BEEN CHANGED."
  fi
  if [[ "${crc}" -eq 0 ]]; then
    # FAIL CLOSED, AND NOT TOWARDS EITHER ANSWER (o3d-p9dq, Codex r28 sweep). The pipeline this
    # replaces sent a failed read to `grep -q`, which found no active line and returned "there is
    # nothing here to break" — so a host whose crontab could not be read was treated as a FRESH BOX
    # and its database was migrated with the existing installation still serving. Guessing the
    # other way is just as destructive: a first install would be stopped and fenced. So this
    # refuses instead, before the run has changed anything at all.
    read_crontab_for "${APP_USER}" || die \
      "the ${APP_USER} crontab could not be read, so this run cannot tell an in-place upgrade from a first install: ${CRONTAB_READ_REASON}. Both answers act destructively on the wrong host — one migrates a live installation, the other stops and fences a box that has nothing on it — so NOTHING HAS BEEN CHANGED. Settle the read (crontab -u ${APP_USER} -l) and run this again."
    if grep -qE '^[[:space:]]*[^#[:space:]]' <<< "${CRONTAB_READ_TEXT}"; then
      return 0
    fi
  fi
  if legacy_pm2_present; then
    return 0
  fi
  if [[ -n "$(app_dir_pids)" ]]; then
    return 0
  fi
  return 1
}

# STOP AND DRAIN THE LAUNCHERS THE UNIT FILE DOES NOT COVER, before the migration rather
# than after it. This block used to live next to the systemd unit install — AFTER the
# schema had moved — so on a PM2 installation the old binary was still serving for the
# whole migration and only killed once it was over.
stop_legacy_launchers() {
  if command -v systemctl >/dev/null 2>&1; then
    # Disabled as well as stopped: a reboot must not bring the predecessor back either,
    # and the AssertPathExists drop-in only fences ${APP_NAME}.service.
    systemctl disable --now "pm2-${APP_USER}" >/dev/null 2>&1 || true
  fi
  if command -v pm2 >/dev/null 2>&1; then
    env PM2_HOME="${APP_DIR}/.pm2" pm2 delete "${APP_NAME}" >/dev/null 2>&1 || true
    env PM2_HOME="${APP_DIR}/.pm2" pm2 kill >/dev/null 2>&1 || true
  fi

  local pids pid still
  pids="$(app_dir_pids)"
  [[ -n "${pids}" ]] || { success "No legacy launcher and no stray app-directory process."; return 0; }

  info "Stopping process(es) still running in ${APP_DIR}:"
  for pid in ${pids}; do
    echo "         ${pid}  $(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null | cut -c1-100)"
  done
  for pid in ${pids}; do kill "${pid}" 2>/dev/null || true; done
  for _ in $(seq 1 10); do
    sleep 1
    still=""
    for pid in ${pids}; do kill -0 "${pid}" 2>/dev/null && still="${still} ${pid}"; done
    [[ -z "${still}" ]] && break
  done
  for pid in ${pids}; do
    if kill -0 "${pid}" 2>/dev/null; then
      warn "  SIGKILL ${pid}"
      kill -9 "${pid}" 2>/dev/null || true
    fi
  done
  success "Legacy launchers and stray app-directory processes stopped."
}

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
# It was four printf lines inside pin_dir_beneath_root(), which made it the PUBLISHER's rule. The
# installer needs the identical rule for ${APP_DIR}, ${DATA_DIR} and ${LOG_DIR} at the top of the
# run — see require_real_service_root() below — and an operator who meets one wording at pre-flight
# and a different one at the first publication has met two rules. There is one rule, so there is
# one text: both callers print THESE bytes, and a test asserts the up-front refusal and the
# publisher's refusal are the same function.
#
# "a root this run writes into" rather than "a publication root": ${LOG_DIR} is not a publication
# root — nothing is published under it — and it is still subject to `chown -R`, which dereferences
# its OPERAND. The sentence has to cover both or it is wrong at one of the two call sites.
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

# enter_service_subdir() and mkdir_service_subdir() live in lib/cutover-namespace.sh since
# o3d-secops r22 (Codex CRITICAL x2). The walk was correct and it was here, in one of the three
# entrypoints; the two paths that most needed it — the shared cutover lock and the connection-fence
# directory, both root-side targets inside a directory ${APP_USER} owns — were in the other two.
# A rule about where a privileged process may write cannot live in one caller and be one rule.

# ---------------------------------------------------------------------------
# THE THREE ROOTS THEMSELVES, PROVED FROM `/` BEFORE ANYTHING FOLLOWS ONE (o3d-secops r7,
# Codex CRITICAL)
#
# THE FINDING. Round 6 hardened the PUBLISHER to refuse a symlinked root and told the operator to
# use a bind mount instead. The installer kept the old behaviour at the same three names:
# enter_service_subdir() opens with `mkdir -p "${root}"` and `cd -P "${root}"` on the root itself,
# and section 8 opens with a bare `mkdir -p "${DATA_DIR}" "${LOG_DIR}"`. Both FOLLOW a symlink at
# the root. So on a host where /var/lib/one-two-inventory is a link, this script's `useradd
# --create-home`, its `mkdir -p`, its upload migration, its crontab-lock preparation and cron
# backup, its `rsync`, its `git clone` and its `chown -R` all landed through the link — and the
# refusal that says a symlinked root is not allowed arrived afterwards, at the first publication.
# A gate that runs after the writes it is guarding is not a gate. The comment two lines below that
# `mkdir -p` describes this very hazard for the SUBDIRECTORIES; the roots kept the behaviour the
# subdirectories were fixed for.
#
# ORDERING IS THE FIX, so this runs in section 1, immediately after the `EUID` check and before
# ANY other statement in the run — before `load_existing_env "${APP_DIR}/.env"`, which is the first
# statement in the whole script that resolves one of these names at all.
#
# WHAT IT PROVES, EXACTLY. A walk from `/` — the one directory whose name nothing can rebind — to
# the root's parent, one component at a time: each is lstat-ed (`stat` without `-L`, so a link
# reads as "symbolic link" and is refused rather than followed), entered with `cd -P`, and then
# checked BOTH ways round — the inode we are standing in must be the one the entry named, and `..`
# must be the directory we came from. That pair is what closes the window between the lstat and the
# chdir, and it is the same pair pin_publish_root_parent() and pin_dir_beneath_root() use. The
# root's own entry is then read by ONE lstat inside the pinned parent, never as a pathname, and a
# symlink at it ends the run through refuse_symlinked_root() — the publisher's own text.
#
# WHY NOT SIMPLY CALL pin_publish_root_parent(), WHICH ALREADY WALKS FROM `/`. Two reasons, and
# both are about not turning a symlink fix into a policy change:
#
#   • It also decides OWNERSHIP AND MODE — every ancestor root-owned-or-ours, no group or other
#     write bit on the parent. That is the anchor a PUBLICATION root must satisfy, and ${APP_DIR}
#     and ${DATA_DIR} are publication roots, so they satisfy it already or every publication into
#     them fails later anyway. ${LOG_DIR} IS NOT ONE — nothing is published under /var/log — and on
#     Ubuntu /var/log is `drwxrwxr-x root:syslog`, which the anchor refuses. Applying it here would
#     refuse a stock Ubuntu install over a question no publication asks.
#   • It CREATES nothing and must not: ${APP_DIR} is created by `useradd --create-home` a few
#     hundred lines below, and a root-owned directory pre-made at that name would leave the
#     first-install `git clone`, which runs as ${APP_USER}, unable to write into it.
#
# So the two functions divide the question exactly as the two rules do: THE SYMLINK RULE IS ONE
# RULE, applied here to all three roots and by the publisher to its own, printing the same bytes;
# THE ANCHOR is an additional property only a publication root carries, and it is still enforced
# where it always was.
#
# AND "PIN" MEANS WHAT IT CAN MEAN IN A SHELL — WHICH IS WHY THE GATE IS NOT THE WHOLE ANSWER
# (o3d-secops r7 second pass, Codex HIGH). This process cannot hold a descriptor on three
# directories for the length of an install, so what the gate establishes is a fact about the moment
# it ran. For ${APP_DIR} and ${DATA_DIR} that is enough on its own: their parents (/opt, /var/lib)
# are root-owned and 0755 on every supported distribution, so from that moment only root can put
# anything else at those names.
#
# ${LOG_DIR} IS THE ONE THAT IS NOT ENOUGH, and the reason is the reason the anchor is not applied
# to it: on Ubuntu /var/log is `drwxrwxr-x root:syslog` and NOT sticky, so the `syslog` account may
# rename ANY entry in it — including one root owns. Between this gate and section 8 it could move
# the real log root aside and rename another /var/log subtree into its name; a later
# `chown -R … "${LOG_DIR}"` would then hand that subtree to ${APP_USER}. NO SYMLINK IS INVOLVED, so
# refusing symlinks does not touch it, and no snapshot check can: the answer has to be a pin the
# operation itself uses. enter_service_root() below is that pin — it walks, creates or accepts the
# root, steps INTO it, proves the inode and the `..`, and leaves the process there, so section 8's
# ownership change is made relative to `.` and can land nowhere else. See its own comment.
#
# What this still does not reach is a root-run consumer LATER and outside this script: logrotate
# resolves ${LOG_DIR}/*.log by pathname on its own schedule, and on a group-writable /var/log that
# name is rebindable by the same account. That is a property of putting logs in /var/log on Ubuntu
# and is shared with every package that ships a logrotate fragment; it is not something an
# installer can pin from here. `chmod +t /var/log` closes it host-wide, and docs/installation.md
# says so.
service_root_entry_kind() {
  local root="${1%/}" base
  [[ "${root}" == /* ]] || return 1
  [[ -n "${root}" ]] || return 1
  base="${root##*/}"
  # THE WALK, WHICH LEAVES THIS SHELL INSIDE THE PARENT. Its caller runs it in a command
  # substitution, so the moved cwd dies with the subshell.
  pin_service_root_parent "${root}" || return 1
  # ONE lstat, in the directory the walk is standing in, of a SINGLE COMPONENT — never a pathname.
  # "absent|" is a first install, and is the one answer that is neither a directory nor a refusal.
  #
  # `LC_ALL=C`, ON EVERY `%F` IN THESE SCRIPTS (o3d-secops r7 fourth pass, Codex MEDIUM). GNU
  # coreutils TRANSLATES the file-type descriptions `%F` prints — "répertoire", "Verzeichnis",
  # "lien symbolique" — and every walk here compares them against the English words. Unforced, the
  # parent walk would reject `/opt` on the first component of a French or German host and the
  # installer would refuse to run at all; and where a comparison is `== "symbolic link"` rather than
  # `== "directory"`, a translated answer would fail to RECOGNISE a link. The tests run in a C
  # locale and could never have shown either.
  #
  # THE IDENTITY COMES BACK WITH THE KIND (o3d-secops r7 third pass, Codex HIGH), taken by the SAME
  # lstat so the two cannot describe different directories. enter_service_root() then requires the
  # entry it acts on to be this one, which is what turns the gate from an observation into a
  # premise the acting path can be held to.
  LC_ALL=C stat -c '%F|%d:%i' "${base}" 2>/dev/null || printf 'absent|\n'
}

# THE WALK, ONCE, USED BOTH TO ASK AND TO ACT (o3d-secops r7 second pass).
#
# It walks from `/` — the one directory whose name nothing can rebind — to the PARENT of "$1", one
# component at a time: each is lstat-ed (`stat` without `-L`, so a symlinked ancestor is refused
# rather than followed), entered with `cd -P`, and then checked BOTH ways round — the inode this
# process is standing in must be the one the entry named, and `..` must be the directory it came
# from. That pair closes the window between the lstat and the chdir; `..` alone would accept a
# component swapped for a symlink to a SIBLING, and the inode alone would accept a directory moved
# WHOLESALE into another parent.
#
# IT LEAVES THE CALLING SHELL INSIDE THE PARENT, on success and part-way down on failure, and puts
# that parent's device and inode in ${SERVICE_ROOT_PARENT} — which is what lets the caller check
# the `..` of the root it then enters. Callers that want an answer rather than a position run it in
# a subshell.
#
# THE INODE IS A VARIABLE AND NOT SOMETHING IT PRINTS, because a caller that read it through `$( )`
# would be reading it out of a SUBSHELL — and the chdir, which is the whole point, would die with
# that subshell while the caller went on to `mkdir` and `cd` relative to wherever it already was.
# That was written first and caught by the regressions: enter_service_root() refused every root,
# because the `..` it compared belonged to a directory the walk had never entered.
#
# THE OWNERSHIP AND MODE OF THE ANCESTORS ARE DELIBERATELY NOT ASKED HERE. That is
# pin_publish_root_parent()'s question, and it is the right one for a PUBLICATION root; asking it
# of ${LOG_DIR} would refuse a stock Ubuntu install over a question no publication asks. See the
# comment above.
pin_service_root_parent() {
  local root="${1%/}" rel comp here entry
  SERVICE_ROOT_PARENT=""
  [[ "${root}" == /* ]] || return 1
  [[ -n "${root}" ]] || return 1
  # THE FIXED TRUSTED ANCESTOR, and the only one there is.
  cd -P / 2>/dev/null || return 1
  here="$(stat -c '%d:%i' . 2>/dev/null || true)"
  [[ -n "${here}" ]] || return 1
  rel="${root#/}"
  # Every component ABOVE the root. The root's own name is what is left in ${rel} at the end, and
  # it is deliberately not entered here: asking and acting want different things of it.
  while [[ "${rel}" == */* ]]; do
    comp="${rel%%/*}"
    rel="${rel#*/}"
    # A `//` names the directory we are already standing in.
    [[ -n "${comp}" ]] || continue
    # `.` and `..` would step outside the walk while it believed it was stepping down it.
    [[ "${comp}" != "." && "${comp}" != ".." ]] || return 1
    # ONE lstat, TAKING THE TYPE AND THE IDENTITY TOGETHER, so the two cannot describe different
    # directories. No `-L`, so a symlinked ancestor is refused rather than followed.
    entry="$(LC_ALL=C stat -c '%F|%d:%i' "${comp}" 2>/dev/null || true)"
    [[ "${entry%%|*}" == "directory" ]] || return 1
    cd -P "${comp}" 2>/dev/null || return 1
    [[ "$(stat -c '%d:%i' . 2>/dev/null || true)" == "${entry#*|}" ]] || return 1
    [[ "$(stat -c '%d:%i' .. 2>/dev/null || true)" == "${here}" ]] || return 1
    here="${entry#*|}"
  done
  # The walk consumed every component but the last, so what is left must be the root's own name. A
  # trailing `/` or a `//` that made the two disagree is a refusal and not a guess.
  [[ "${rel}" == "${root##*/}" ]] || return 1
  SERVICE_ROOT_PARENT="${here}"
}

# WHAT THE GATE APPROVED, BY IDENTITY, so the acting path can be held to it (o3d-secops r7 third
# pass, Codex HIGH). Keyed by the root's pathname; the value is its `dev:ino` when the gate found a
# directory there, and the word `absent` when the name was free.
declare -A SERVICE_ROOT_APPROVED=()

# AND AN OPEN DESCRIPTOR ON IT, WHERE THERE IS ONE TO OPEN (o3d-secops r7 fourth pass, Codex HIGH).
#
# A `dev:ino` is not a durable identity: inode numbers are REUSED. An account that can write the
# root's parent — /var/log is group-writable on Ubuntu — can remove an empty approved root and
# create its own directory at the name, and if the filesystem hands back the inode it just freed,
# every comparison a later check makes succeeds. ext4 reuses recently-freed inodes readily enough
# that this is not a theoretical objection.
#
# A DESCRIPTOR IS THE DURABLE IDENTITY. The gate opens the approved directory — by SINGLE COMPONENT,
# from inside the parent its own walk pinned — and holds the fd for the length of the run.
# enter_service_root() then reaches the directory through `/proc/self/fd/N`, which the kernel
# resolves to the open file itself rather than to a pathname, so a rename cannot move it and a
# delete-and-recreate cannot impersonate it. Verified rather than assumed: with the entry renamed
# aside and a fresh directory at its name, `cd /proc/self/fd/N` lands on the ORIGINAL inode and its
# `..` is still the parent.
#
# /proc IS A DEPENDENCY AND IT IS DECLARED. This installer supports Debian and Ubuntu, where /proc
# is always mounted; a host without it falls back to entering by name with the `dev:ino` comparison,
# which is where this stood before this pass, and which is still stronger than the pathname it
# replaced.
declare -A SERVICE_ROOT_FD=()

# The gate. It either returns or ends the run; there is no third outcome and no caller decides.
require_real_service_root() {
  local root="$1" what="$2" answer kind base saved fd rc=0
  base="${root##*/}"
  # A COMMAND SUBSTITUTION IS THE SUBSHELL: service_root_entry_kind() leaves the shell it runs in
  # inside the parent, on success and part-way down on failure, and the installer's own cwd must
  # not move. The status is taken with `|| rc=$?` because under `set -e` a failed substitution in
  # an assignment ends the script before the `die` below could say why.
  answer="$(service_root_entry_kind "${root}")" || rc=$?
  if (( rc != 0 )); then
    die "${root} — ${what} — could not be resolved from \`/\` without following a symbolic link, or a directory on the way to it changed while this run was walking it. Every component from \`/\` down to ${root} must be a real directory. NOTHING has been created, nothing has been migrated and nothing has been started."
  fi
  kind="${answer%%|*}"
  case "${kind}" in
    directory)
      SERVICE_ROOT_APPROVED["${root}"]="${answer#*|}"
      # THE DESCRIPTOR IS MANDATORY, AND EVERY WAY OF NOT GETTING ONE IS FATAL — INCLUDING A
      # MISSING /proc (o3d-secops r7 fifth pass, Codex HIGH; r8 thirteenth pass, Codex MEDIUM).
      #
      # It was written to fall through — a failed walk, a failed open, a failed verification all
      # left the run going with no descriptor, and enter_service_root() then entered by name, which
      # is precisely the state the descriptor was introduced to leave. Worse, it was REACHABLE: an
      # account that can write /var/log can rename the entry aside for the instant of the open and
      # put it back, and the installer would carry on in the weaker mode without saying so. A
      # guarantee that an attacker can switch off is not a guarantee, so each step below either
      # succeeds or ends the run.
      #
      # AND THE LAST WAY OF NOT GETTING ONE WAS THE ABSENCE OF /proc ITSELF, which was skipped with
      # a `warn` and left the entry to be taken by NAME later — the fifth fail-open in this round's
      # own hardening, and the one the code's own comment explains is unsafe. There is no way to
      # name an open directory without /proc, so there is no weaker mode to fall back to that is
      # worth having: a `dev:ino` pair is a claim about an inode NUMBER, and inode numbers are
      # reused. A hardened environment without /proc is not a supported install for a script whose
      # every root-side write is aimed through a descriptor, and refusing is the honest outcome —
      # it arrives at the PRE-FLIGHT gate, before anything has been created, migrated or started.
      [[ -d /proc/self/fd ]] || die \
        "/proc is not mounted, so this run cannot hold a descriptor on ${root} — ${what} — and would have to identify it by name. That is the defect this gate exists to remove: a name can be renamed between the check and the write, and a device/inode pair is a number the kernel reuses. Mount /proc and run this again. NOTHING has been created, nothing has been migrated and nothing has been started."
      # THE DESCRIPTOR, OPENED FROM INSIDE THE PINNED PARENT. The walk runs a second time here —
      # the open has to happen where the shell is standing in the parent, and the answer above
      # came out of a subshell that has already gone. A second walk can land on a different entry
      # than the first if somebody renamed in between; the `dev:ino` comparison below catches
      # that, and a refusal is the right outcome either way.
      saved="$(pwd -P)" || die "this run cannot establish its own working directory. Nothing has been changed."
      pin_service_root_parent "${root}" || die \
        "${root} — ${what} — could not be resolved from \`/\` a second time, to open a descriptor on it: a directory on the way changed while this run was walking it. Nothing has been changed."
      [[ -d "${base}" ]] || die \
        "${root} — ${what} — was a directory a moment ago and is not one now, so this run cannot open a descriptor on it. Nothing has been changed."
      # THE FAILURE IS TAKEN EXPLICITLY, NOT LEFT TO `set -e` (o3d-secops r7 sixth pass, Codex
      # MEDIUM). A bare `exec {fd}< …` whose redirection fails ends a non-interactive shell only
      # BECAUSE errexit is on — measured, not assumed: without it bash prints its message, leaves
      # ${fd} unset and CARRIES ON. Resting a fail-closed guarantee on an ambient shell option is
      # resting it on something a caller can change and a harness does not share, so the status is
      # taken here. `||` also suspends errexit for the left-hand command, which is what lets this
      # `die` be the diagnostic instead of bash's one-liner.
      exec {fd}< "${base}" || die \
        "${root} — ${what} — could not be opened to hold a descriptor on it: the open was refused (a permission this run does not have, or a process-wide file-descriptor limit). This run will not carry on identifying it by name. Nothing has been changed."
      # `-L`, WHICH IS THE ONE PLACE IN THESE SCRIPTS THAT WANTS IT. /proc/self/fd/N is a magic
      # link, and every other `stat` here is deliberately an lstat — so without `-L` this compares
      # the inode of the /proc entry against the inode of a directory and never matches, which is
      # a descriptor silently not taken rather than a refusal. It was written that way first.
      [[ "$(stat -L -c '%d:%i' "/proc/self/fd/${fd}" 2>/dev/null || true)" == "${answer#*|}" ]] || die \
        "${root} — ${what} — is not the directory this run had just checked: the entry at that name was replaced between the check and the descriptor this run opened on it. This run refuses rather than holding a descriptor on something else; nothing has been changed."
      SERVICE_ROOT_FD["${root}"]="${fd}"
      cd "${saved}" || die "this run could not return to ${saved} after checking ${root}. Nothing further has been changed."
      return 0
      ;;
    absent)    SERVICE_ROOT_APPROVED["${root}"]="absent"       ; return 0 ;;
    'symbolic link')
      refuse_symlinked_root "${root}"
      die "${root} — ${what} — is a symbolic link, so this run stops here rather than creating, entering, migrating into, rsyncing into or chowning whatever it resolves to. The lines above say what to do about it. NOTHING has been created, nothing has been migrated and nothing has been started — this is the FIRST statement in the run that looks at ${root}, so an existing installation is exactly as it was."
      ;;
    *)
      die "${root} — ${what} — is a ${kind}, not a directory. This run will not create anything at that name or write through it. NOTHING has been created, nothing has been migrated and nothing has been started."
      ;;
  esac
}

# CREATE-OR-ACCEPT A ROOT AND STAND INSIDE IT, so that what follows is aimed at an inode rather
# than a name (o3d-secops r7 second pass, Codex HIGH).
#
# THE FINDING THIS ANSWERS. require_real_service_root() above is a SNAPSHOT: it proves what was at
# the name when it ran and then releases the cwd it walked to. For a root whose parent only root
# can write, that is the whole answer. For ${LOG_DIR} on Ubuntu it is not — /var/log is
# `drwxrwxr-x root:syslog` and not sticky, so the `syslog` account may RENAME entries in it, and a
# rename needs no symlink. Between the gate and section 8 it can move the real log root aside and
# rename another /var/log subtree into its name; the `chown -R "${LOG_DIR}"` that used to follow
# would then transfer that subtree to ${APP_USER}, recursively, and it could be renamed back
# afterwards carrying the wrong ownership. Nothing a check makes of a PATHNAME can see that.
#
# SO THE OPERATION IS AIMED AT A DESCRIPTOR. This walks from `/` (pin_service_root_parent), creates
# the root with a PLAIN `mkdir` — EEXIST on a planted symlink, where `mkdir -p` would silently work
# inside its target — lstats what is there when the create fails, refuses a link through the shared
# refusal, steps in with `cd -P`, and then proves BOTH that the directory it is standing in is the
# one the entry named AND that its `..` is the parent the walk pinned. It LEAVES THE PROCESS THERE.
# Section 8 then changes the ownership of `.`, and a rename of the NAME afterwards cannot move it.
#
# AND AN EXISTING ROOT MUST BELONG TO root. A directory the attacking account created at the name
# BEFORE this run passes every structural check — it is a real directory in the right parent — and
# handing it to ${APP_USER} would be handing them a directory they already chose the contents of.
# `mkdir` succeeding means this run created it; `mkdir` failing means it must be proved instead,
# and uid 0 is that proof. It is asked of `.` after the chdir, of an inode this walk has pinned.
#
# THE MODE COMES FROM THE UMASK THE CALLER STATES, at creation, and a directory that is already
# there keeps whatever mode it has: chmod has no --no-dereference on Linux, which is the same
# reason mkdir_service_subdir() gives.
enter_service_root() {
  local root="$1" mask="$2" what="$3" base parent entry kind approved landed fd newfd created=false
  base="${root##*/}"
  [[ "${root}" == /* && -n "${base}" && "${base}" != "." && "${base}" != ".." ]] || die \
    "enter_service_root was asked for '${root}', which is not an absolute path with a nameable last component. This is a bug in this script, not an operator error."
  # WHAT THE GATE APPROVED, AND A REFUSAL IF IT APPROVED NOTHING. Acting on a root no pre-flight
  # check has seen would be the defect this whole round is about, one call site over.
  approved="${SERVICE_ROOT_APPROVED[${root}]-}"
  fd="${SERVICE_ROOT_FD[${root}]-}"
  [[ -n "${approved}" ]] || die \
    "enter_service_root was asked for ${root}, which require_real_service_root() has not approved in this run. This is a bug in this script, not an operator error: the gate is what establishes the identity this function holds the entry to."
  # CALLED DIRECTLY AND NOT THROUGH `$( )`: the chdir it performs is the pin every step below
  # depends on, and a command substitution would discard it. See its own comment.
  pin_service_root_parent "${root}" || die \
    "${root} — ${what} — could not be resolved from \`/\` without following a symbolic link, or a directory on the way to it changed while this run was walking it. Nothing has been changed."
  parent="${SERVICE_ROOT_PARENT}"
  [[ -n "${parent}" ]] || die \
    "${root} — ${what} — was walked to but its parent could not be identified, so this run cannot prove where it is about to create or enter it. Nothing has been changed."
  # A PLAIN `mkdir`, not `mkdir -p`: it refuses a name that is already taken instead of working
  # inside whatever is there. Whether it SUCCEEDED is the fact the continuity check below rests on.
  if (umask "${mask}"; mkdir "${base}") 2>/dev/null; then
    created=true
  fi
  # CONTINUITY FROM THE GATE, WHICH IS WHAT OWNERSHIP WAS STANDING IN FOR (o3d-secops r7 third
  # pass, Codex HIGH). An earlier draft required the root to be owned by root. That is wrong twice
  # over: the recursive chown below hands ${DATA_DIR} and ${LOG_DIR} THEMSELVES to ${APP_USER}, so
  # the check refused every upgrade after the first — and root ownership does not identify anything
  # anyway, since a group-writable /var/log lets another account rename a DIFFERENT root-owned
  # subtree into the name. The question is not who owns it; it is whether it is the entry the gate
  # approved.
  if [[ "${approved}" == "absent" ]]; then
    if ! ${created}; then
      # A FAILED `mkdir` HAS TWO MEANINGS AND THEY GET DIFFERENT SENTENCES. If the name is still
      # free the filesystem refused us — read-only, full, or a permission this run does not have —
      # and telling that operator somebody planted a directory would send them hunting for an
      # attacker that is not there.
      entry="$(LC_ALL=C stat -c '%F|%d:%i' "${base}" 2>/dev/null || true)"
      [[ -n "${entry}" ]] || die \
        "${root} — ${what} — could not be created. The name is still free, so this is the filesystem refusing: a read-only mount, a full disk, or a permission this run does not have. Nothing has been changed."
      die \
        "${root} — ${what} — did not exist when this run checked it at pre-flight and something has created it since. This run will not adopt a directory it did not make at that name — on a parent another account can write, that entry is theirs and its contents are whatever they chose. Remove it and run the installer again; nothing has been changed."
    fi
  else
    ! ${created} || die \
      "${root} — ${what} — existed when this run checked it at pre-flight and does not now: it was removed while this installation was running. This run refuses rather than carrying on against a directory that is not the one it approved. Nothing has been changed."
  fi
  entry="$(LC_ALL=C stat -c '%F|%d:%i' "${base}" 2>/dev/null || true)"
  kind="${entry%%|*}"
  if [[ "${kind}" != "directory" ]]; then
    if [[ "${kind}" == "symbolic link" ]]; then
      refuse_symlinked_root "${root}"
    fi
    die "${root} — ${what} — is a ${kind:-missing path}, not a directory, so this run will not create anything at that name or write through it. Nothing has been changed."
  fi
  # THE NAME MUST STILL LEAD TO THE APPROVED ENTRY, asked here — before this process goes anywhere —
  # because it is a statement about the DEPLOYMENT and not about this operation: a root renamed
  # aside and replaced leaves the service, the crontab and logrotate pointing at the replacement,
  # and a run that quietly chowned the old inode and carried on would have made that coherent-
  # looking and wrong.
  if [[ "${approved}" != "absent" ]]; then
    [[ "${entry#*|}" == "${approved}" ]] || die \
      "${root} — ${what} — is not the directory this run approved at pre-flight: the entry at that name was replaced between the two. On a parent another account can write — /var/log is group-writable on some distributions — that takes a rename and nothing else, and every other check here passes on the replacement. This run refuses rather than writing into it; nothing has been changed."
  fi
  # ENTERED THROUGH THE DESCRIPTOR THE GATE OPENED, where there is one (o3d-secops r7 fourth pass,
  # Codex HIGH). `/proc/self/fd/N` is resolved by the kernel to the OPEN FILE, not to a pathname, so
  # a rename cannot move it and a delete-and-recreate that recycles the inode cannot impersonate it.
  # The entry check above has already established that the NAME still leads here, which is the other
  # half: without it this would happily chown a directory the deployment no longer refers to.
  # A MISSING DESCRIPTOR IS A REFUSAL, NOT PERMISSION TO ENTER BY NAME (o3d-secops r7 fifth pass,
  # Codex HIGH). The gate is required to have taken one — it now DIES on a host with no /proc
  # rather than warning and going on (r8 thirteenth pass, Codex MEDIUM) — so its absence here means
  # a bug in this script or a run that has been downgraded, and entering by name on the strength of
  # a `dev:ino` is exactly the state the descriptor exists to leave.
  #
  # AND THERE IS NO BY-NAME BRANCH LEFT TO FALL INTO. There used to be one, guarded by
  # `[[ -d /proc/self/fd ]]`, for the host the gate had only warned about; with the gate refusing
  # that host the branch was unreachable in a real run and reachable in a mutated one, which is the
  # worst of both. The condition that decides how this enters is now the descriptor itself.
  if [[ "${approved}" == "absent" ]]; then
    # THIS RUN'S OWN `mkdir` MADE IT, a moment ago, in the parent this walk pinned — there is no
    # earlier descriptor to enter through, and the inode and `..` checks below are what establish
    # that the name still leads to what was created. The descriptor is opened afterwards, for the
    # calls that come later.
    cd -P "${base}" 2>/dev/null || die \
      "${root} — ${what} — could not be entered after this run created it. Nothing has been changed."
  else
    [[ -n "${fd}" ]] || die \
      "${root} — ${what} — has no descriptor from this run's pre-flight check, and every supported host has one. This run will not fall back to entering it by name: that is the weaker identity the descriptor replaced. Nothing has been changed."
    cd "/proc/self/fd/${fd}" 2>/dev/null || die \
      "${root} — ${what} — could not be entered through the descriptor this run opened for it at pre-flight; the directory it names has been removed. Nothing has been changed."
  fi
  # THE TWO IDENTITY CHECKS, of `.` and of `..`, both answered by the kernel for the inode this
  # process is inside rather than by re-resolving a name.
  landed="$(stat -c '%d:%i' . 2>/dev/null || true)"
  [[ -n "${landed}" && "${landed}" == "${entry#*|}" ]] || die \
    "${root} — ${what} — is not the directory this run had just created or accepted: it was replaced between the check and the step into it. This run refuses rather than following it; nothing has been changed."
  [[ "$(stat -c '%d:%i' .. 2>/dev/null || true)" == "${parent}" ]] || die \
    "${root} — ${what} — is not in the directory this run walked to: it was replaced between the check and the step into it. This run refuses rather than following it; nothing has been changed."
  if [[ "${approved}" == "absent" ]]; then
    # Created by THIS run's `mkdir`, so it is ours. Record what it made — and open a descriptor on
    # it — because the next call for the same root (the ownership change below is one) must be held
    # to this same directory, and by then the name is no more trustworthy than any other.
    SERVICE_ROOT_APPROVED["${root}"]="${landed}"
    # AND THE DESCRIPTOR ON IT IS MANDATORY HERE TOO (o3d-secops r7 fifth pass, Codex HIGH), with
    # no `[[ -d /proc/self/fd ]]` around it any more (r8 thirteenth pass, Codex MEDIUM): a root this
    # run created and could not hold open is a root the next call would have to reach by name, and
    # the gate has already refused the host that has no /proc to name it with.
    exec {newfd}< . || die \
      "${root} — ${what} — was created by this run but could not be opened to hold a descriptor on it: the open was refused (a permission this run does not have, or a process-wide file-descriptor limit). The calls that follow would have to reach it by name, which is the weaker identity this replaced, so this run stops instead. Nothing further has been changed."
    SERVICE_ROOT_FD["${root}"]="${newfd}"
  else
    # AND IT IS THE VERY ENTRY THE GATE APPROVED. A rename in a group-writable parent needs no
    # symlink and no privilege, and every structural check above passes on the replacement: it is a
    # real directory, in the right parent, and its `..` is correct. Only its identity differs.
    #
    # WHAT A dev:ino DOES NOT PROVE, stated rather than glossed: inode numbers are REUSED. An
    # attacker who removes the approved root and gets the filesystem to hand the same inode back
    # to a directory of their own would pass this. That is not a race they can aim — the allocator
    # chooses, not they — and it costs them the log directory, which is noisy; the alternative is
    # to hold an open descriptor from pre-flight to section 8, through the `$( )` the gate runs in
    # and across every intervening command, which bash cannot do without /proc pathnames that
    # reintroduce a name. The bound here is the same one publish_durable_file() lives with.
    [[ "${landed}" == "${approved}" ]] || die \
      "${root} — ${what} — is not the directory this run approved at pre-flight: the entry at that name was replaced between the two. On a parent another account can write — /var/log is group-writable on some distributions — that takes a rename and nothing else, and every other check here passes on the replacement. This run refuses rather than writing into it; nothing has been changed."
  fi
}

# ---------------------------------------------------------------------------
# THE RECURSIVE OWNERSHIP CHANGE OVER A STATE ROOT, AIMED AT INODES (o3d-n8xx, Codex CRITICAL)
#
# THE FINDING. ${DATA_DIR}'s chown could not follow ${LOG_DIR}'s to `chown -Rh .` because it must
# PRUNE two subtrees — the root-owned PRE-RELOCATION crontab lock directory (o3d-txoe moved the
# canonical one out of this tree; the old name is kept root-owned so the bridge to a predecessor
# build still means something), and every staging directory
# publish_durable_file() has left behind, at any depth — and `chown -R` cannot express a prune. So
# it stayed as
#
#     find "${DATA_DIR}" \( -path "${CRONTAB_LEGACY_LOCK_DIR}" -o -name "${PUBLISH_STAGE_DIRNAME}" \) \
#       -prune -o -exec chown -h "${APP_USER}:${APP_USER}" {} +
#
# and `find -exec` ENUMERATES PATHNAMES and hands them to a `chown` that resolves them AGAIN
# afterwards. `-h` protects only the FINAL component. On an upgrade the service account owns this
# tree, and section 8 runs BEFORE section 10c stops the service — so that account is LIVE while
# this walk happens. A descendant directory renamed aside and replaced by a symlink between the
# enumeration and the execution redirects a root-side ownership change through it: `find` prints
# ${DATA_DIR}/d/f, `d` becomes a link to /etc, and `chown -h ${DATA_DIR}/d/f` changes /etc/f. GNU
# find's own documentation calls `-exec` insecure for exactly this.
#
# WHAT REPLACES IT, AND WHY IT IS NOT SHELL. The answer is an fd-relative traversal —
# `openat`/`fstatat`/`fchownat` with AT_SYMLINK_NOFOLLOW, pruning by verified identity — and bash
# cannot express one: it has no `openat`, and every builtin that takes a path re-resolves it.
#
# THE ALTERNATIVE THAT WAS WEIGHED AND REJECTED was restructuring so that plain `chown -R` could do
# the walk (it does not follow symlinks without -L/-H, so the race disappears) and re-taking the two
# protected subtrees immediately afterwards. It does not work here. The staging directories PERSIST
# — publish_durable_file() creates one beside every durable publication and never removes it — so
# "re-chown them afterwards" would need a `find` to locate them, which is the same pathname
# enumeration this finding is about, one verb later. And the window it opens is open while the
# service is RUNNING: a staging directory handed to the service account is a staging directory they
# can rename, which is the whole of o3d-czpy. A window that exposes the crontab lock alone would
# have been arguable; one that also exposes every publication staging directory is not.
#
# AND THE STAGING PRUNE IS NO LONGER A NAME (o3d-secops r19, Codex CRITICAL). It used to be the
# single component `.ims-publish`, passed down as a fifth argument. ${APP_USER} owns the containing
# directory and a rename WITHIN one parent needs no permission on the directory being moved, so they
# could rename a staging directory to an ordinary name before this line and the walk would hand it
# over — and what it holds, after a SIGKILL between the fill and the rename, is a complete
# root-owned copy of whatever was being published. The helper now prunes by the SHAPE of such a
# directory instead: owned by the uid running the walk, mode exactly 0700. That is a shape
# ${APP_USER} can neither manufacture (they cannot chown to root) nor alter (they do not own it), so
# it is invariant under every rename they can perform. See the PRUNING section of the helper.
#
# SO IT IS A NODE HELPER, AND THAT ADDS NO DEPENDENCY. node is installed by section 4, which runs
# before this; the installer already ships and runs scripts/lib/pg-auth-request.mjs. Node has no
# `dir_fd` parameter, but `/proc/self/fd/N` is resolved BY THE KERNEL to the open file, so
# `/proc/self/fd/N/child` IS `openat(N, "child", …)` — the same primitive enter_service_root()
# already enters a root with. A python3 helper would say it with real `dir_fd=` arguments and no
# /proc; python3 is NOT a declared dependency of this installer (it arrives only as a transitive
# dependency of `unattended-upgrades` and `apt-listchanges`, which section 3 happens to install),
# and resting a security primitive on that is a dependency in all but name. /proc is mandatory for
# this script as of the same change, so the /proc route costs nothing that was not already spent.
#
# THE ROOT IS ENTERED BY DESCRIPTOR FIRST, exactly as ${LOG_DIR}'s is: enter_service_root() re-walks
# from `/`, re-proves the root's identity and its `..`, enters it through the descriptor pre-flight
# opened, and leaves the SUBSHELL inside it — so the helper is handed `.` and never a pathname. Its
# subshell is why the installer's own cwd is unaffected.
chown_state_tree() {
  local root="$1" owner="$2" prune_here="$3" what="$4" uid gid helper
  # WHAT IT MAY RE-OWN, CHECKED AT RUN TIME (o3d-z5be r11, review H4): the state directory and nothing
  # else, and never a tree that overlaps the one this run is executing from. Its one call site is also
  # guarded; this is the check that does not depend on the call site.
  if [[ "${root}" != "${DATA_DIR}" ]]; then
    privileged_end_run "chown_state_tree re-owns ${DATA_DIR} and nothing else, and was asked for ${root}. This is a bug in these scripts. Nothing has been changed." \
      || die "chown_state_tree re-owns ${DATA_DIR} and nothing else, and was asked for ${root}. This is a bug in these scripts. Nothing has been changed."
  fi
  privileged_spare_running_tree "${root}" "${what}" || privileged_end_run "${IMS_DRIVER_OVERLAP_REASON}" || die "${IMS_DRIVER_OVERLAP_REASON}"
  # NUMERIC IDS, RESOLVED ONCE AND CHECKED. `chown` takes a name and resolves it itself; `fchown`
  # takes numbers, so the resolution happens here — and a name that resolves to nothing must end
  # the run rather than reach the helper as an empty string.
  uid="$(id -u "${owner}" 2>/dev/null)" || uid=""
  gid="$(id -g "${owner}" 2>/dev/null)" || gid=""
  [[ "${uid}" =~ ^[0-9]+$ && "${gid}" =~ ^[0-9]+$ ]] || die \
    "the account '${owner}' could not be resolved to a numeric uid and gid, so this run cannot set the ownership of ${root} — ${what}. Nothing has been started."
  # WHERE THE HELPER LIVES: THE ROOT-OWNED SNAPSHOT THIS RUN PUBLISHED AT STARTUP (o3d-kyqa).
  #
  # IT USED TO BE `${IMS_SCRIPT_LIB_DIR}/chown-tree.mjs` — this script's own lib directory, resolved
  # from BASH_SOURCE — and the argument for that was that the installer is run from the release
  # being installed rather than from ${APP_DIR}. The argument is about the wrong instant. This line
  # is reached in section 9, and on the documented update path the tree it resolved from belongs to
  # ${APP_USER}: install.sh and update.sh both `chown -R` the application directory to the service
  # account, and docs/installation.md's update command was typed inside it. So root read these bytes
  # AFTER a build, a stop and a drain, out of a directory the account this very walk is defending
  # against could write. privileged_helper_path() hands back a path inside a root-owned tree whose
  # whole-tree digest is re-checked, on this line, against the value published in the same instant as
  # this file was read. See lib/privileged-helpers.sh for why a pin computed here would not do.
  #
  # IMS_CHOWN_TREE_HELPER still exists for the regressions, which run the shipped functions outside
  # the shipped file and so have no BASH_SOURCE and no startup publication to resolve from. It comes
  # from the ROOT INVOCATION, like IMS_FENCE_ARTEFACT_SHA256 and for the same reason — `sudo` does
  # not carry it unless an operator deliberately arranges that — so pointing it somewhere else is a
  # deliberate operator statement producing a different program, not an exemption.
  if [[ -n "${IMS_CHOWN_TREE_HELPER:-}" ]]; then
    helper="${IMS_CHOWN_TREE_HELPER}"
  else
    helper="$(privileged_helper_path chown-tree.mjs)" || die \
      "this run has no root-owned copy of chown-tree.mjs it is willing to execute, so it cannot set the ownership of ${root} — ${what} — and it will not fall back to reading the helper out of a directory the service account owns; the reason is printed above. Nothing has been started."
  fi
  [[ -f "${helper}" ]] || die \
    "${helper} is missing, so this run cannot set the ownership of ${root} — ${what} — without re-resolving pathnames a compromised service account can rename. It will not do that. Restore the checkout and run the installer again; nothing has been started."
  command -v node >/dev/null 2>&1 || die \
    "node is not on PATH, so this run cannot set the ownership of ${root} — ${what}. Section 4 installs it; if you have reached here without it, something removed it. Nothing has been started."
  if ! (
    enter_service_root "${root}" 022 "${what}"
    IMS_CHOWN_TREE_ROOT="${root}" node "${helper}" . "${uid}" "${gid}" "${prune_here}"
  ); then
    die "The ownership of ${root} — ${what} — could not be set; the reason is above. Nothing has been started."
  fi
}

# ---------------------------------------------------------------------------
# THE DATABASE TRUST ROOT, PUBLISHED WHERE EVERY PRINCIPAL CAN OPEN IT
# (o3d-2sm1.5 r46, Codex MEDIUM). See DB_CA_PUBLISH_DIR at the top of this script for the finding.
# ---------------------------------------------------------------------------

# The bytes, named. Used to prove that what is at the published path is what was validated, and
# never to decide anything about the certificate's content — this script is not a CA parser.
file_sha256() {
  sha256sum "$1" 2>/dev/null | cut -d' ' -f1
}

# Can a process running as ANY uid open this file? Asked of the permission bits rather than by
# opening it, because the two principals that matter most cannot be impersonated at the moment the
# question first has to be answered: the CA is published during configuration, where ${APP_USER}
# does not exist yet and `postgres` may not be installed. The bits are the whole answer — a 0644
# file under directories every one of which grants other-execute is readable by every uid on the
# box, and this walks the ancestry rather than assuming /etc is what it usually is.
#
# IT IS ALSO THE OTHER HALF OF THE FINDING: 0644 means writable by the OWNER ALONE, so the trust
# root cannot be swapped between the probe that vouched for it and the service that uses it.
db_ca_path_is_open_to_every_uid() {
  local file="$1" perm dir
  perm="$(stat -c '%a' "${file}" 2>/dev/null)" || return 1
  # Other-read is the 4 bit of the last digit; other-write (2) and group-write must be absent, and
  # `644` states all three at once rather than testing them one at a time.
  [[ "${perm}" == "644" ]] || return 1
  dir="$(dirname "${file}")"
  while :; do
    perm="$(stat -c '%a' "${dir}" 2>/dev/null)" || return 1
    # Other-execute is the 1 bit of the last digit: 1, 3, 5 or 7.
    case "${perm}" in *[1357]) ;; *) return 1 ;; esac
    [[ "${dir}" != "/" ]] || break
    dir="$(dirname "${dir}")"
  done
  return 0
}

# WHAT A TRUST-ANCHOR FILE MAY CONTAIN, ENUMERATED (o3d-2sm1.5 r47, Codex HIGH).
#
# THE FINDING. The publisher took any file it could hash and copied its exact bytes out at mode
# 0644. The caller had checked only that the source was a regular file root could read — and this
# script runs as root, so THAT IS EVERY FILE ON THE BOX. `DB_SSLROOTCERT=/etc/ssl/private/db.key`,
# a fat-fingered tab-completion, or a `fullchain+key.pem` an operator assembled for a web server,
# and the private key is published world-readable to a well-known path before TLS ever parses it.
# An arbitrary-file-disclosure primitive, reachable by a typo, with root's read privilege behind it.
#
# THE ACCEPT-LIST, AND HOW IT WAS ESTABLISHED (o3d-2sm1.5 r48, Codex MEDIUM). DB_SSLROOTCERT is
# handed to three readers and all three end in the same place: node-postgres passes it as `ssl.ca`
# to Node's tls, which hands it to OpenSSL's X509_STORE; libpq passes it to
# SSL_CTX_load_verify_locations(); psql IS libpq. That store loads a file with
# PEM_read_bio_X509_AUX(), NOT PEM_read_bio_X509() — and the two do not accept the same armour.
#
# r47 asserted the accepted set was the single label `CERTIFICATE` from the same reasoning, and the
# reasoning was right about WHICH READER to ask and wrong about its ANSWER, which is the failure a
# list arrived at by argument keeps having. So r48 MEASURED it instead: every PEM label OpenSSL 3.x
# defines a PEM_STRING_* constant for, wrapped around one real CA's DER, offered to `openssl verify
# -CAfile` and to a Node `tls` client verifying a real handshake. EXACTLY THREE of the twenty-nine
# are consumed by either reader, and the two readers agree on all twenty-nine:
#
#   CERTIFICATE  ·  X509 CERTIFICATE  ·  TRUSTED CERTIFICATE
#
# Everything else — `CERTIFICATE PAIR`, `X509 CRL`, `PKCS7`, `ATTRIBUTE CERTIFICATE`, every key and
# every parameter block — is skipped by the store as if it were not in the file. A revocation list
# is a different parameter (`sslcrl`/`sslcrldir`) against a different store, and a private key has no
# reader here at all. So this is still not a denylist with the dangerous labels enumerated — the
# shape that keeps failing on this branch, because the next dangerous label is always the one nobody
# listed. It is the measured list of what the readers of this file actually consume, and everything
# outside it is refused whether or not this script has heard of it.
#
# AND `TRUSTED CERTIFICATE` IS NOT MERELY ANOTHER SPELLING. Its X509_AUX block carries trust and
# reject OIDs that RESTRICT what the anchor may vouch for, and the restriction is live in both
# readers: a CA published with `-addreject serverAuth` makes `openssl verify -purpose sslserver`
# fail with error 28 (certificate rejected) and makes Node's TLS client fail with INVALID_PURPOSE.
# Re-encoding it with plain `openssl x509 -outform PEM` STRIPS the aux — measured, and the stripped
# file then verifies the very leaf the operator's anchor was configured to refuse. Accepting the
# label while re-encoding it that way would be worse than refusing it: it would silently WIDEN a
# deliberately narrowed trust root. `-trustout` preserves the aux byte-identically (the re-encoding
# of a re-encoding has the same sha256 as the source), so a trusted block is re-encoded with it and
# the published block is then CHECKED to still be a `TRUSTED CERTIFICATE` before it is kept.
#
# AND IT IS PARSED, NOT MATCHED. `grep -q 'PRIVATE KEY'` would be the denylist again, and it is also
# wrong about its own subject: a block LABELLED `CERTIFICATE` carrying key material would pass it.
# Each block is decoded by `openssl x509`, which base64-decodes it and then parses the DER as an
# X.509 certificate — so a block that is not a certificate is refused no matter what its armour
# says. The published bytes are then openssl's own re-encoding of the certificate it parsed, so what
# reaches the world-readable path is CONSTRUCTED from parsed public material rather than copied from
# the source. Nothing in the source that was not a certificate can survive into the published file,
# including bytes this parser did not understand.
#
# The output goes to "$2", which every caller makes a private temporary file, and a failure at any
# point leaves that temporary file to be removed: NOTHING IS PUBLISHED unless the whole source
# parsed. A refusal mid-file — a bundle whose second block is a key — therefore discloses nothing,
# which is the difference between this and rejecting the file after it has been copied out.
# The measured set, for the refusals to quote. db_ca_pem_label_encoding() below is the GATE; this is
# only how a refusal spells the gate out to an operator, and a regression asserts the two agree over
# every PEM label OpenSSL defines rather than over the three someone remembered to type here.
DB_CA_ACCEPTED_PEM_LABELS="CERTIFICATE, X509 CERTIFICATE, TRUSTED CERTIFICATE"

# WHICH RE-ENCODING A LABEL GETS, or non-zero for a label no reader of this file consumes.
#
# The two answers are not interchangeable. `plain` drops any X509_AUX block, which is right for the
# two labels that cannot carry one and wrong for the one that can; `trusted` keeps it. This is a
# function rather than a list because the accept decision and the re-encoding decision are the SAME
# decision — a label admitted without an encoding chosen for it is the widening defect.
db_ca_pem_label_encoding() {
  case "$1" in
    'CERTIFICATE'|'X509 CERTIFICATE') printf 'plain' ;;
    'TRUSTED CERTIFICATE') printf 'trusted' ;;
    *) return 1 ;;
  esac
}

normalize_db_ca_pem() {
  local source="$1" dest="$2" line label block="" in_block=false certificates=0
  local open_label="" encoding="" decoded=""
  command -v openssl >/dev/null 2>&1 || {
    error "openssl is not on this host's PATH, and the database CA is published by PARSING the operator's file rather than by copying its bytes. Without a parser this script cannot tell a certificate from a private key, and copying unparsed bytes to a world-readable path is the defect this check exists to close. Install openssl and re-run."
    return 1
  }
  : > "${dest}" || return 1
  while IFS= read -r line || [[ -n "${line}" ]]; do
    # A PEM file written on Windows arrives CRLF-terminated, and the boundary is a WHOLE line.
    line="${line%$'\r'}"
    case "${line}" in
      '-----BEGIN '*'-----')
        label="${line#-----BEGIN }"
        label="${label%-----}"
        if ${in_block}; then
          error "${source} opens a '${label}' PEM block while a '${open_label}' block is still open. That is not a file any TLS client can parse, and this installer will not guess where one block was meant to end and the next begin."
          return 1
        fi
        encoding="$(db_ca_pem_label_encoding "${label}")" || {
          error "${source} contains a '${label}' PEM block. A database trust root is a bundle of X.509 certificates and nothing else — the OpenSSL verification store behind all three readers of this file (node-postgres via Node's tls, libpq, and psql, which IS libpq) consumes exactly these labels and skips every other one: ${DB_CA_ACCEPTED_PEM_LABELS}. This file is published WORLD-READABLE so all three accounts can open it, so a '${label}' block is either private material that must never be published or something no reader of this file will use, and it is refused rather than copied. NOTHING HAS BEEN PUBLISHED: if this is a combined key-and-certificate file, extract the certificates into a file of their own and name that instead."
          return 1
        }
        in_block=true
        open_label="${label}"
        block="${line}"
        ;;
      '-----END '*'-----')
        label="${line#-----END }"
        label="${label%-----}"
        ${in_block} || {
          error "${source} closes a '${label}' PEM block that was never opened. A truncated or spliced certificate file is refused rather than partly published."
          return 1
        }
        [[ "${label}" == "${open_label}" ]] || {
          error "${source} opens a '${open_label}' PEM block and closes it as '${label}'. The armour disagrees with itself, so nothing here can say what the block holds; it is refused rather than published to a world-readable path."
          return 1
        }
        block="${block}"$'\n'"${line}"
        # THE PARSE. openssl decodes the base64 and reads the DER as an X.509 certificate; a block
        # that is not one fails here whatever its label claimed. `-outform PEM` is what makes the
        # published bytes openssl's re-encoding of the certificate rather than the source's bytes,
        # and `-trustout` — for the one label that can carry them — is what makes the re-encoding
        # keep the X509_AUX trust and reject OIDs instead of quietly dropping them.
        if [[ "${encoding}" == "trusted" ]]; then
          decoded="$(printf '%s\n' "${block}" | openssl x509 -inform PEM -outform PEM -trustout 2>/dev/null)" || decoded=""
        else
          decoded="$(printf '%s\n' "${block}" | openssl x509 -inform PEM -outform PEM 2>/dev/null)" || decoded=""
        fi
        [[ -n "${decoded}" ]] || {
          error "A '${open_label}' block in ${source} is not an X.509 certificate — openssl could not parse it. The label on a PEM block is not evidence about its contents, which is why this installer decodes every block instead of reading its armour, and a block it cannot decode is not published."
          return 1
        }
        # THE TRUST METADATA HAS TO HAVE SURVIVED. A 'TRUSTED CERTIFICATE' re-encoded as a plain one
        # is a DIFFERENT trust anchor: the aux block's reject OIDs are what stop it vouching for
        # purposes the operator excluded, and both readers enforce them. If this openssl emitted
        # anything but a trusted block the anchor would be published WIDER than the one supplied, so
        # it is refused instead — publishing nothing is recoverable, silently widening is not.
        if [[ "${encoding}" == "trusted" && "${decoded}" != '-----BEGIN TRUSTED CERTIFICATE-----'* ]]; then
          error "A 'TRUSTED CERTIFICATE' block in ${source} did not survive re-encoding as one — this openssl dropped the X509_AUX trust and reject settings that block carries. Publishing it would install a trust anchor WIDER than the one you supplied, vouching for purposes your CA file excludes, so nothing has been published."
          return 1
        fi
        printf '%s\n' "${decoded}" >> "${dest}" || return 1
        certificates=$((certificates + 1))
        in_block=false
        block=""
        ;;
      *)
        # Outside a block this is commentary — the subject/issuer preambles a great many vendor
        # bundles ship with — and it is DROPPED rather than refused, because it is not published.
        # Inside one it is the payload openssl is about to be handed.
        ${in_block} && block="${block}"$'\n'"${line}"
        ;;
    esac
  done < "${source}"
  ${in_block} && {
    error "${source} ends inside an unterminated '${open_label}' block. A truncated certificate file is refused rather than partly published."
    return 1
  }
  [[ "${certificates}" -gt 0 ]] || {
    error "${source} contains no PEM certificate at all. DB_SSLMODE verifies the server against the certificates in this file, and a file with none in it is not a trust root — it is a path that names something else. (A DER-encoded certificate is not accepted: none of the three clients that read this file parse one. Convert it with 'openssl x509 -inform DER -in <file> -out <file>.pem'.)"
    return 1
  }
  return 0
}

# The generation path for a set of published bytes. The digest is 64 hex characters, so the whole
# path stays inside the [A-Za-z0-9._/-] set DB_SSLROOTCERT is validated against — which matters
# because this path, unlike the operator's, goes into the URL and the two probe command lines
# without passing that validation again.
db_ca_generation_file() {
  printf '%s/%s%s%s' "${DB_CA_PUBLISH_DIR}" "${DB_CA_GENERATION_PREFIX}" "$1" "${DB_CA_GENERATION_SUFFIX}"
}

# THE INVERSE, and the only thing allowed to decide that a file is a generation (o3d-2sm1.5 r48,
# Codex MEDIUM). Prints the digest a path's BASENAME claims, or returns non-zero if the basename is
# not one db_ca_generation_file() could have produced.
#
# `db-ca-*.crt` is not that test. It matches `db-ca-manual.crt`, `db-ca-old.crt`, `db-ca-2024.crt` —
# the names an operator reaches for — and prune_db_ca_generations() would then count them as
# generations and DELETE them, which is the opposite of the guarantee the prune advertises. The
# generation name is not a convention this publisher follows loosely: it is 64 lowercase hex
# characters produced by sha256sum, and nothing else is one.
db_ca_generation_digest() {
  local name="${1##*/}" rest
  rest="${name#"${DB_CA_GENERATION_PREFIX}"}"
  [[ "${rest}" != "${name}" ]] || return 1
  name="${rest}"
  rest="${name%"${DB_CA_GENERATION_SUFFIX}"}"
  [[ "${rest}" != "${name}" ]] || return 1
  [[ "${rest}" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "${rest}"
}

# Publish the CERTIFICATES in "$1" to the generation their own bytes name, durably, with ownership
# and mode applied BEFORE the rename — publish_durable_file() is used rather than a second publisher
# for exactly that property, and because a half-written trust root is the one file on this box that
# must not be reachable.
#
# THE CANDIDATE IS BUILT IN A 0600 TEMPORARY FILE FIRST, and only bytes that parsed reach it. That
# is what makes a refusal disclose nothing, and it is also what makes re-publishing the published
# file ONTO ITSELF safe — which is what every re-run of a TLS installation does, because the
# recovered DB_SSLROOTCERT names a generation this same function wrote. Normalisation is idempotent
# (openssl's re-encoding of a certificate it re-encoded is the same DER), so that re-run computes
# the same digest, lands on the same path and writes the same content.
#
# NOTHING EXISTING IS REPLACED. The target is derived from the content, so a candidate that differs
# from the installed generation cannot be written over it, and one that does not differ writes what
# is already there.
publish_db_ca() {
  local source="$1" candidate digest
  command -v sha256sum >/dev/null 2>&1 || {
    error "sha256sum is not on this host's PATH. The published database CA is named and re-checked by the digest of its own bytes, so without it nothing here can say which generation was published or whether it is still the one that was validated."
    return 1
  }
  mkdir -p "${DB_CA_PUBLISH_DIR}" || return 1
  chown "${DB_CA_PUBLISH_OWNER}" "${DB_CA_PUBLISH_DIR}" || return 1
  chmod 755 "${DB_CA_PUBLISH_DIR}" || return 1
  # In the publish directory so the rename below is a rename; dot-prefixed and outside the
  # generation glob so a prune cannot see it; 0600 so the bytes being parsed are never readable by
  # anyone but root even for the moment they are unparsed.
  candidate="$(mktemp "${DB_CA_PUBLISH_DIR}/.db-ca-candidate.XXXXXX" 2>/dev/null)" || return 1
  chmod 600 "${candidate}" 2>/dev/null || { rm -f "${candidate}"; return 1; }
  normalize_db_ca_pem "${source}" "${candidate}" || { rm -f "${candidate}"; return 1; }
  digest="$(file_sha256 "${candidate}")"
  [[ "${digest}" =~ ^[0-9a-f]{64}$ ]] || { rm -f "${candidate}"; return 1; }
  # ASSIGNED ONLY ONCE BOTH ARE TRUE. A digest set before the file exists would make every refusal
  # below quote a generation nobody wrote.
  publish_durable_file "$(db_ca_generation_file "${digest}")" "${DB_CA_PUBLISH_OWNER}" 644 < "${candidate}" || {
    rm -f "${candidate}"
    return 1
  }
  rm -f "${candidate}"
  DB_CA_PUBLISHED_DIGEST="${digest}"
  DB_CA_PUBLISHED_FILE="$(db_ca_generation_file "${digest}")"
  return 0
}

# WHAT SURVIVES A PRUNE, AND WHEN ONE HAPPENS (o3d-2sm1.5 r47, Codex HIGH).
#
# Called ONCE, at the end of a run that finished — never on a failure path, because the generation a
# failed run would delete is the one an operator is about to need. Two files are exempt whatever
# their age: the generation THIS run published, and the generation the PREVIOUS installed
# DATABASE_URL named. The second is the rollback target and it is protected unconditionally rather
# than by being recent enough, because "recent enough" is exactly the property an operator cannot
# check before they need it. Of the rest, the ${DB_CA_GENERATIONS_RETAINED} most recently modified
# stay and the older ones go.
#
# AND IT ONLY EVER SEES GENERATIONS (r48, Codex MEDIUM). A `db-ca-*.crt` glob is not a test for
# "a file this publisher wrote": it matches `db-ca-manual.crt` and every other name an operator
# reaches for, and this function DELETES. So membership is decided by db_ca_generation_digest() —
# the exact inverse of db_ca_generation_file(), 64 lowercase hex characters and nothing else — and
# then by re-hashing the file to check the digest its own name claims. Anything that fails either
# test is not deleted AND does not count against the retention window; the glob below survives only
# as a cheap prefilter, so the decision is never made by a wildcard.
#
# `existing_env` reads the environment file as it was when this run STARTED — load_existing_env()
# ran during configuration, long before the new one was written — so it names the previous
# generation and not the one just installed.
#
# IT NEVER FAILS THE INSTALL. Everything here is housekeeping over public certificates; a directory
# that cannot be listed or a file that cannot be removed costs some kilobytes and nothing else.
prune_db_ca_generations() {
  local current="${DB_CA_PUBLISHED_FILE}" previous file named kept=0
  [[ -d "${DB_CA_PUBLISH_DIR}" ]] || return 0
  previous="$(installed_database_sslrootcert "$(existing_env DATABASE_URL)")" || previous=""
  while IFS= read -r file; do
    [[ -n "${file}" ]] || continue
    # IS THIS A GENERATION THIS PUBLISHER WROTE? Two questions, and a no to either takes the file
    # out of the prune entirely — not deleted, and not counted against the retention window either,
    # because a file the prune does not understand must not shorten the retention it advertises.
    #
    # First the NAME, which must be exactly ${DB_CA_GENERATION_PREFIX}<64 lowercase hex>${DB_CA_GENERATION_SUFFIX}.
    named="$(db_ca_generation_digest "${file}")" || continue
    # Then the BYTES, because the name is a claim and the whole point of content-addressing is that
    # the claim is checkable. A file whose contents do not hash to the digest in its own name was not
    # written by publish_db_ca(), whatever it is called — an operator's copy, a hand-edited bundle,
    # a restored backup — and this is the one place on the CA path that DELETES, so it acts only on
    # files it can prove it produced.
    [[ "$(file_sha256 "${file}")" == "${named}" ]] || continue
    [[ "${file}" != "${current}" ]] || continue
    [[ "${file}" != "${previous}" ]] || continue
    kept=$((kept + 1))
    [[ "${kept}" -gt "${DB_CA_GENERATIONS_RETAINED}" ]] || continue
    rm -f "${file}" 2>/dev/null && info "Removed superseded database CA generation ${file}."
  # A PREFILTER, NOT THE SELECTOR — db_ca_generation_digest() and the re-hash above decide.
  done < <(find "${DB_CA_PUBLISH_DIR}" -maxdepth 1 -type f \
             -name "${DB_CA_GENERATION_PREFIX}*${DB_CA_GENERATION_SUFFIX}" \
             -printf '%T@ %p\n' 2>/dev/null | sort -rn | cut -d' ' -f2-)
  return 0
}

# WHAT WAS PUBLISHED IS STILL THERE, STILL THOSE BYTES, AND STILL OPEN TO THE PRINCIPAL ABOUT TO
# USE IT. Called once at publication and again at each boundary where a new principal appears, so
# a failure names the principal rather than surfacing as a connection refused after the cutover.
#
# Every argument after the first is an OS user to actually open the file as. A user that does not
# exist yet is skipped rather than failed: this runs during configuration too, where the honest
# answer about ${APP_USER} is "not yet", and the bits check above is what stands in until it does.
#
# WHEN THE OPERATOR'S CA CHANGES. Each published file is a SNAPSHOT of whatever DB_SSLROOTCERT named
# at the moment of the run that took it, and it is a GENERATION: a new CA is a new file at a new
# path, published beside the old one rather than over it. The refresh is a re-run of the installer
# with DB_SSLROOTCERT= pointing at the new source — which the r46 precedence makes reachable under
# --non-interactive, since a supplied value beats the path recovered from the URL — and the switch
# from one generation to the next is the new DATABASE_URL, written at the environment-file
# publication far below every probe in this script. A run that refuses anywhere before that has
# changed no trust root: the installed URL still names the generation it named this morning, that
# file is still on disk with the same bytes, and starting the old service by hand still works.
#
# Doing nothing leaves the old trust root in place, and STALE HERE FAILS CLOSED: `verify-ca` and
# `verify-full` refuse a certificate that does not chain to it, so a rotated cluster CA takes the
# connection down loudly instead of quietly accepting a chain nobody vouched for.
verify_db_ca_published() {
  local user perm owner
  [[ -n "${DB_CA_PUBLISHED_DIGEST}" ]] || {
    error "No database CA has been published by this run, so there is nothing to verify. That is a bug in this script's own ordering: verify_db_ca_published() ran before publish_db_ca()."
    return 1
  }
  [[ -f "${DB_CA_PUBLISHED_FILE}" ]] || {
    error "${DB_CA_PUBLISHED_FILE} is not there. This run published the database CA to that path and something removed it since; the application, the psql probes and the authentication-request reader all name it, so none of them can verify the server."
    return 1
  }
  perm="$(file_sha256 "${DB_CA_PUBLISHED_FILE}")"
  [[ "${perm}" == "${DB_CA_PUBLISHED_DIGEST}" ]] || {
    error "${DB_CA_PUBLISHED_FILE} no longer holds the bytes this run validated and published (sha256 ${perm:-unreadable}, expected ${DB_CA_PUBLISHED_DIGEST}). The trust root every connection below is verified against has been replaced since it was checked; nothing here can vouch for what the server presents."
    return 1
  }
  owner="$(stat -c '%U:%G' "${DB_CA_PUBLISHED_FILE}" 2>/dev/null)" || owner=""
  [[ "${owner}" == "${DB_CA_PUBLISH_OWNER}" ]] || {
    error "${DB_CA_PUBLISHED_FILE} is owned by ${owner:-nobody this run could read} and not by ${DB_CA_PUBLISH_OWNER}. A trust root its reader can rewrite is not a trust root: it can be replaced between the probe that vouched for it and the service that connects with it."
    return 1
  }
  owner="$(stat -c '%U:%G' "${DB_CA_PUBLISH_DIR}" 2>/dev/null)" || owner=""
  [[ "${owner}" == "${DB_CA_PUBLISH_OWNER}" ]] || {
    error "${DB_CA_PUBLISH_DIR} is owned by ${owner:-nobody this run could read} and not by ${DB_CA_PUBLISH_OWNER}. Whoever owns the directory can replace the file in it by rename, whatever the file's own mode says."
    return 1
  }
  perm="$(stat -c '%a' "${DB_CA_PUBLISH_DIR}" 2>/dev/null)" || perm=""
  [[ "${perm}" == "755" ]] || {
    error "${DB_CA_PUBLISH_DIR} is mode ${perm:-unreadable} and not 755. 0755 is what makes the CA reachable by ${APP_USER} and by postgres while leaving root the only account that can write it."
    return 1
  }
  db_ca_path_is_open_to_every_uid "${DB_CA_PUBLISHED_FILE}" || {
    error "${DB_CA_PUBLISHED_FILE} is not readable by every uid on this host, or is writable by more than its owner. The installer runs as root, the psql probes run as postgres and the service runs as ${APP_USER}; a mode that only root can open passes every check this script makes and then fails when the application starts, after the migration."
    return 1
  }
  for user in "$@"; do
    id "${user}" >/dev/null 2>&1 || continue
    run_as_user "${user}" test -r "${DB_CA_PUBLISHED_FILE}" >/dev/null 2>&1 || {
      error "${user} cannot read ${DB_CA_PUBLISHED_FILE}. That account opens the database CA — the service runs as ${APP_USER}, the credential probes run as postgres — so it would fail to verify the server it is about to be pointed at."
      return 1
    }
  done
  return 0
}

# ---------------------------------------------------------------------------
# THE ROTATION JOURNAL: WHAT THE NEXT RUN IS TOLD, AND WHAT IT DOES ABOUT IT
# (o3d-2sm1.5 r39, Codex HIGH).
#
# THE DEFECT. `ALTER USER ... WITH PASSWORD` COMMITS. Everything that made the new credential
# usable came after it and none of it was durable: two in-memory flags, a recomposed
# DATABASE_URL, and a `cat > ${APP_DIR}/.env` that TRUNCATED the only environment file the
# application has before writing a byte of the replacement. A SIGKILL, a power loss, an ENOSPC or
# a refused chown anywhere in that sequence left PostgreSQL holding the new password while `.env`
# held the old one — or held nothing. The service is stopped and the database is fenced at that
# moment, so the operator's only move is to re-run, and the re-run read the stale `.env`, believed
# the old password was installed, and either did nothing or refused. The window is short and the
# outage it produces is not.
#
# IT IS THIS BRANCH'S OWN DOCTRINE, APPLIED WHERE IT WAS MISSING. The fence recovery record exists
# because "a record written after the durable act is absent on the run that is killed in between".
# The rotation did the durable act first.
#
# SO: A JOURNAL BEFORE THE ALTER, AND IT SAYS WHAT TO DO — not merely that something happened.
# A journal that records a fact without telling the next run how to reconcile it is half the fix.
# It carries BOTH candidate passwords, so the next run does not have to guess which of them the
# server has: it ASKS THE SERVER, which is the only party that knows, and every outcome below is
# decided by that answer rather than by inferring one from what is present on disk.
#
#   THE THREE INTERRUPTION POINTS, AND WHAT RECONCILES EACH
#
#   (1) THE JOURNAL IS WRITTEN AND THE `ALTER` HAS NOT RUN.
#       The server still has the OLD password and ${APP_DIR}/.env still names it; the two agree
#       and nothing is broken. The next run's probe finds the OLD password live, offers it as the
#       installed credential, rewrites `.env` with it — the same bytes — and clears the journal.
#       If the operator supplies the new password again, that is an ordinary pending rotation and
#       it happens in the fenced window as it should have the first time.
#
#   (2) THE `ALTER` HAS RUN AND `.env` HAS NOT BEEN PUBLISHED.
#       This is the outage. The server has the NEW password; `.env` names the OLD one, complete
#       and untruncated — publish_durable_file() renames, so no partial state is reachable. The
#       next run's probe finds the NEW password live and treats IT as the installed credential in
#       place of what `.env` says; the run's own pre-build `write_app_env_file` therefore
#       publishes an environment file naming the credential the server actually has, and the
#       journal is cleared only after that publication has returned success. FINISHING the
#       transition, which is the only direction that is safe: the old password is gone from the
#       server and this script will not put it back.
#
#   (3) BOTH ARE DONE AND THE RUN DIED BEFORE THE JOURNAL WAS CLEARED.
#       Indistinguishable from (2) to the probe, and it does not need to be distinguished: the
#       answer is the same. The probe finds the NEW password live, `.env` already names it, the
#       rewrite is byte-identical and the journal is cleared. The journal is removed LAST for
#       exactly this reason — a spurious journal costs one probe, a missing one costs the outage.
#
#   (4) NEITHER PASSWORD AUTHENTICATES.
#       Somebody rotated the role out of band, or the server is unreachable. The run REFUSES,
#       before it has prompted for anything else and before anything is stopped, and it leaves the
#       journal in place: this script cannot tell those two apart and guessing is how a credential
#       gets lost. The refusal prints the journal path and both psql answers.
#
# WHERE IT LIVES. /etc/ims-cutover, not ${CUTOVER_STATE_DIR}: the cutover state directory is the
# application's own data directory and therefore WRITABLE BY THE APPLICATION USER, and a record
# that says which password to install is not a record that account may edit. The directory is a
# literal for the reason DB_ENV_SNAPSHOT_DIR is one — a privileged path resolved from a variable
# the application can set is not a privileged path.
#
# The file is created by this script, which refuses to run as anything but root, and
# publish_durable_file() gives it mode 0600 before the rename — so it is root-owned and 0600 from
# the instant its name exists.
# ---------------------------------------------------------------------------
readonly DB_ROLE_ROTATION_JOURNAL="${DB_ENV_SNAPSHOT_DIR}/db-role-rotation.journal"
# Set by reconcile_interrupted_role_rotation() when it found a journal and established, from the
# server, which of the two credentials is live.
DB_ROTATION_JOURNAL_FOUND=false
DB_ROTATION_RECONCILED_PASSWORD=""
# `new` or `old` — which of the journal's two candidates the discriminating endpoint accepted.
DB_ROTATION_RECONCILED_WHICH=""

# Base64 because a password may contain anything, including the `=` and the newlines that a
# key=value file cannot carry. `base64 -w0` is coreutils; `tr -d '\n'` keeps it honest anywhere.
rotation_journal_encode() {
  printf '%s' "$1" | base64 | tr -d '\n'
}

rotation_journal_decode() {
  printf '%s' "$1" | base64 -d 2>/dev/null
}

# One key, first occurrence, read WITHOUT sourcing: this file names two passwords and sourcing it
# would execute whatever a `$(` in one of them spelled.
role_rotation_journal_value() {
  local key="$1"
  [[ -f "${DB_ROLE_ROTATION_JOURNAL}" ]] || return 1
  sed -n "s/^${key}=//p" "${DB_ROLE_ROTATION_JOURNAL}" 2>/dev/null | head -1
}

# The four values that make a credential a credential, in the spelling the refusals print.
role_rotation_identity() {
  printf '%s@%s:%s/%s' "${DB_USER}" "${DB_HOST}" "${DB_PORT}" "${DB_NAME}"
}

write_role_rotation_journal() {
  local old_password="$1" new_password="$2" probe_database="${3:-}"
  mkdir -p "${DB_ENV_SNAPSHOT_DIR}" || return 1
  chmod 700 "${DB_ENV_SNAPSHOT_DIR}" 2>/dev/null || return 1
  # `marker_complete=1` is written LAST, so a reader that does not find it is looking at bytes no
  # publication produced — see read_role_rotation_journal(). publish_durable_file() renames, so
  # that can only be a hand-made file, and this script says so rather than guessing at it.
  {
    printf '# One Two Inventory — an application role password rotation is IN FLIGHT.\n'
    printf '# Written by scripts/install.sh BEFORE the ALTER, removed only after the matching\n'
    printf '# %s/.env has been durably published. If this file exists, a run was interrupted\n' "${APP_DIR}"
    printf '# between those two points; the next install run reconciles it by asking the server\n'
    printf '# which of the two passwords below is live. Do not edit it by hand.\n'
    printf 'journal_version=2\n'
    printf 'identity=%s\n' "$(role_rotation_identity)"
    printf 'env_file=%s\n' "${APP_DIR}/.env"
    # THE ENDPOINT THIS RUN PROVED COULD DISCRIMINATE (o3d-2sm1.5 r40, Codex HIGH). Written so the
    # reconciliation asks the SAME place rather than deriving one of its own, and so an operator
    # reading this file by hand knows which pg_hba rule the answer depends on. It is `postgres`
    # for every rotation this installer performs, and it is recorded rather than assumed because
    # a value that is derived twice is a value that can be derived differently twice.
    printf 'probe_database=%s\n' "${probe_database}"
    printf 'old_password_b64=%s\n' "$(rotation_journal_encode "${old_password}")"
    printf 'new_password_b64=%s\n' "$(rotation_journal_encode "${new_password}")"
    printf 'marker_complete=1\n'
  } | publish_durable_file "${DB_ROLE_ROTATION_JOURNAL}" || return 1
  return 0
}

clear_role_rotation_journal() {
  [[ -e "${DB_ROLE_ROTATION_JOURNAL}" ]] || return 0
  rm -f "${DB_ROLE_ROTATION_JOURNAL}" || return 1
  # The unlink needs the same directory barrier the rename got, or a power loss can restore the
  # name and the next run reconciles a rotation that is already finished. That is harmless — case
  # (3) — but a durability claim this script does not have is not one it should make.
  fsync_path "${DB_ENV_SNAPSHOT_DIR}" || return 1
  return 0
}

# ---------------------------------------------------------------------------
# AND A PROBE THAT CAN SAY NO IS NOT EVIDENCE EITHER, UNTIL IT SAYS WHOSE PASSWORD IT CHECKED
# (o3d-2sm1.5 r41, Codex HIGH)
# ---------------------------------------------------------------------------
#
# THE DEFECT r40 LEFT. The negative control below proves an endpoint discriminates BETWEEN
# PASSWORDS. It does not prove the password it discriminates on is POSTGRESQL'S ROLE CREDENTIAL,
# which is the only thing `ALTER ROLE ... PASSWORD` changes. `pg_hba.conf` has password-dependent
# methods that consult somebody else's store — `ldap`, `pam`, `radius`, `bsd` — and under every one
# of them both halves of the control behave exactly as a healthy scram endpoint would:
#
#   `postgres` authenticates through RADIUS while '${DB_NAME}' uses scram. Before the rotation the
#   RADIUS endpoint accepts the credential `.env` names and refuses the random control, so it is
#   admitted and recorded. The run dies after the ALTER. The next run re-proves that same endpoint,
#   RADIUS still accepts only the OLD password — it never heard of the ALTER — so the
#   reconciliation concludes the ALTER did not commit, publishes the OLD password and CLEARS THE
#   JOURNAL. The application database now wants the NEW one. The service cannot connect and the
#   evidence for recovering it has been deleted.
#
# THE FIX IS TO STOP INFERRING THE METHOD AND ASK FOR IT. An endpoint is admitted only when the
# SERVER ITSELF named a matched rule that checks `pg_authid.rolpassword`, and the server names it
# in the ordinary v3 startup exchange: it performs its own pg_hba match and announces the
# consequence as an Authentication request message, which is one value for `scram-sha-256`/`md5`
# and a different value for everything else. lib/pg-auth-request.mjs reads that one message and
# exits 0 only for the two, sending no password at all. Its header documents the mapping, the two
# routes that were measured and rejected (`pg_hba_file_rules` is a rule LISTING and not a match;
# libpq's `require_auth` does not exist before libpq 16), and what the answer does not cover.
#
# WHAT THIS ESTABLISHES: that the secret this endpoint is about to compare is the one ALTER ROLE
# writes, for this role, on this database, from this address, over this transport.
#
# WHAT IT DOES NOT: it cannot admit the `password` method — cleartext compared against the role's
# own secret — because on the wire that is the same message `ldap` sends, and it must be: an
# external verifier can only be consulted with the plaintext. Refusing it is a deliberate
# narrowing, and the refusal below says so and says what to change.
#
# ---------------------------------------------------------------------------
# TWO CORRECT INSTRUMENTS, ONE WRONG CONCLUSION, BECAUSE NOTHING PINNED THEM TO THE SAME ROUTE
# (o3d-2sm1.5 r42, Codex HIGH)
# ---------------------------------------------------------------------------
#
# THE DEFECT r41 LEFT. The method proof and the negative control were kept side by side on the
# grounds that each covers the other's gap. They were also asking about DIFFERENT TRANSPORTS, and
# there is a cluster on which both pass and the answer is still false:
#
#   `hostssl  all all <host> scram-sha-256`
#   `hostnossl all all <host> radius`        — over a directory holding the role's CURRENT password
#
#   The reader negotiates TLS, stops at the hostssl record and reports `scram-sha-256`. Honestly:
#   that IS the record it matched. The credential probe then runs under libpq's default
#   `sslmode=prefer`, which does not mean "use TLS" — it means try TLS, AND IF THAT CONNECTION
#   FAILS, RETRY WITHOUT IT. The random control fails SCRAM over TLS, drops to the clear, and is
#   REFUSED by RADIUS too — so the control's NO is satisfied, by the wrong record. The asserted
#   password succeeds over TLS, so its YES is satisfied by the right one. Both instruments pass.
#   After the ALTER and an interruption the two records disagree: the NEW password authenticates
#   over TLS, and the OLD one fails there, falls back, and is ACCEPTED by the directory. The
#   reconciliation sees both candidates accepted, refuses — correctly, given what it was shown —
#   and a recoverable installation is left needing a person.
#
# THE FIX IS TO REMOVE THE DIVERGENCE, NOT TO ADD A THIRD CHECK. Three mechanisms that can
# disagree are worse than two. lib/pg-auth-request.mjs now REPORTS THE ROUTE IT TOOK, as the libpq
# setting that reproduces it — `sslmode=require` when TLS was negotiated, `sslmode=disable` when it
# was not — and every credential-bearing connection this run then opens to that endpoint is pinned
# to that value, with `gssencmode=disable` beside it because GSSAPI encryption is a third transport
# libpq will otherwise negotiate on its own. `prefer` appears in no probe. An authentication
# failure now has no second record to select, so the method the reader read is the method the
# password is checked by.
#
# WHAT THE NEGATIVE CONTROL IS STILL FOR, having lost that job. It is kept, and not out of
# caution — it is the only thing that catches two live cases:
#
#   THE POSITIVE HALF is the only instrument here that authenticates at all. The reader never
#   does, so it cannot tell a healthy scram endpoint from one where '${DB_USER}' has no CONNECT —
#   and THIS INSTALLER'S OWN FENCE REVOKES CONNECT on '${DB_NAME}'. Without the YES, "refused
#   everything" would read as password-sensitivity and a fenced endpoint would be admitted.
#   THE NEGATIVE HALF still catches a route that announces `scram-sha-256` and then accepts
#   anything. Pinning closes the transport divergence; it cannot close a pg_hba RELOAD between the
#   two connections, and it says nothing about a pooler or proxy on ${DB_HOST}:${DB_PORT} that
#   speaks SASL itself without verifying. Both end with a password nothing can know being accepted
#   on the pinned route, which is exactly what the control watches for. There is a regression that
#   reloads pg_hba between the reader and the probe and requires the control to refuse.
#
# THE ORDER IS METHOD FIRST, AND THAT IS NOT AN OPTIMISATION. The positive half of the control
# sends the application role's real password to the endpoint. Running it before the method is
# known is handing that credential to a directory server this run has not yet established is not
# involved. It is also what pins the route: until the reader has spoken there is no transport to
# bind to, and a probe with no route REFUSES rather than falling back to libpq's default.
#
# ---------------------------------------------------------------------------
# A PROBE THAT CANNOT SAY NO IS NOT EVIDENCE (o3d-2sm1.5 r40, Codex HIGH)
# ---------------------------------------------------------------------------
#
# THE DEFECT. `db_password_authenticates` opened a connection with a candidate password and read
# a successful `SELECT 1` as PROOF that the role holds it. That inference is only valid where the
# server actually checks the password, and `pg_hba.conf` decides that per database, per host and
# per role:
#
#   * a `trust` rule on the endpoint accepts EVERY password, so the probe cannot fail. It then
#     "proves" whichever candidate was tried first — `new` — and the reconciliation publishes a
#     `.env` naming a password the ALTER may never have set. That is the r39 outage with the
#     recovery mechanism supplying it.
#   * the CONVERSE is just as bad: an endpoint that refuses the SESSION rather than the password —
#     a revoked CONNECT, and THE STANDING CONNECTION FENCE IS EXACTLY THAT over ${DB_NAME} — fails
#     for a role holding precisely the right credential, so both candidates read as dead and an
#     automatically recoverable installation is stranded.
#
# THE FIX IS A NEGATIVE CONTROL, and it is the whole of the fix. An endpoint is admitted as
# evidence only once it has been shown, in this run, on this endpoint, that it can say BOTH words:
#
#   NO   a freshly minted random 32-byte password is REFUSED. Nothing knows that password, so an
#        endpoint that accepts it accepts anything.
#   YES  a password we are asserting IS live is ACCEPTED. Without this half, "refused everything"
#        would pass as password-sensitivity — and a revoked CONNECT refuses everything.
#
# Only an endpoint that has done both is allowed to answer the question, and the endpoint that did
# is RECORDED — in the journal by the rotating run, and in DB_ROTATION_PROBE_DATABASE by the run
# that reconciles — so the answer and the proof are about the same place rather than two
# separately-derived ones.
#
# AND IT MUST BE UNFENCED. An interrupted rotation leaves the connection fence STANDING over
# ${DB_NAME}, so the application database is the one endpoint guaranteed to be useless when the
# reconciliation needs it. `postgres` is the maintenance database every PostgreSQL cluster has,
# PUBLIC holds CONNECT on it by default, and this installer's fence never touches it — so it is
# the endpoint a rotation must prove BEFORE it commits, and the first one a reconciliation tries.
#
# WHERE AN UNKNOWN LANDS. Every path below that cannot be shown password-sensitive REFUSES. That
# is this branch's standing rule and it costs nothing on either side: the rotation refuses before
# the ALTER, so the role still has the credential its clients hold, and the reconciliation refuses
# before anything is stopped, with the journal left in place carrying both candidates.

# THE ROUTE THE READER OBSERVED, AND THE ENDPOINT IT OBSERVED IT ON (o3d-2sm1.5 r42, r43).
#
# Set together by db_endpoint_checks_role_verifier() and cleared together by it, so that a route
# proven for one database can never be spent on another. Empty means no reader has spoken, and
# every credential-bearing probe below REFUSES on that rather than opening a connection libpq gets
# to route for itself.
#
# SINCE r43 THIS IS THE APPLICATION'S ROUTE. The reader is told to take it (see
# db_application_route_sslmode()) and its answer is checked back against it, so what is published
# here is not "what libpq happened to negotiate" but "what node-postgres does with the URL this run
# will write". Every probe below therefore runs on the transport the application runs on, which is
# the connection all of this exists to vouch for.
DB_PROBE_ROUTE_DATABASE=""
DB_PROBE_SSLMODE=""

# Does this endpoint let ${DB_USER} in with these bytes? The verdict is the EXIT STATUS of a
# `SELECT 1` and never a match on the server's message, which is localised by lc_messages.
#
# IT GOES OUT ON THE APPLICATION'S ROUTE OR IT DOES NOT GO OUT (r42, r43) — which is the route the
# reader was told to take and reported back. The pin is set in a SUBSHELL: a
# `VAR=x function` prefix would survive the call — bash keeps such an assignment after a FUNCTION
# invocation — and a route left set is a route the next endpoint would inherit.
db_endpoint_accepts_password() {
  local database="$1" password="$2"
  [[ -n "${DB_PROBE_SSLMODE}" && "${DB_PROBE_ROUTE_DATABASE}" == "${database}" ]] || return 1
  (
    DB_ENDPOINT_ROUTE_SSLMODE="${DB_PROBE_SSLMODE}"
    DB_ENDPOINT_ROUTE_SSLROOTCERT="${DB_SSLROOTCERT}"
    pg_endpoint_psql "${DB_USER}" "${password}" "${database}" -tAc 'SELECT 1'
  ) >/dev/null 2>&1
}

# The endpoint that was PROVEN able to discriminate, and the sentence explaining every endpoint
# that was not. Read by the refusals so an operator is told which rule to look at.
DB_ROTATION_PROBE_DATABASE=""
DB_PROBE_REPORT=""

# WHERE THE AUTHENTICATION-REQUEST READER LIVES (o3d-2sm1.5 r41, Codex HIGH; o3d-kyqa).
#
# IT USED TO BE ${IMS_SCRIPT_LIB_DIR} — this script's own lib directory, resolved from BASH_SOURCE
# at startup — on the argument that the installer is run from the release being installed rather
# than from ${APP_DIR}. r41 was right that the release tree is the more trustworthy of the two and
# wrong that the distinction is enough: this reader is EXECUTED AS ROOT inside the database gates,
# a long way into the run, and on the documented update path the tree it resolved from is
# ${APP_USER}'s. A file read at startup and a file read in section 7 are different statements about
# who could have written it, and o3d-kyqa is that finding. It now comes out of the root-owned
# snapshot this run published in the same instant as it read this file, with the whole-tree digest
# re-checked before the path is handed back.
#
# WHAT HAS NOT CHANGED: the reader is handed NO credential of any kind — it reads one message and
# drops the connection — so the hazard that made the fence helper's provenance load-bearing still
# does not arise here. What it CAN do is decide whether a credential rotation goes ahead, and that
# is reason enough not to read it out of a directory the account being questioned owns.
#
# IMS_AUTH_REQUEST_PROBE exists for the regressions, which run the shipped functions outside the
# shipped file and so have no BASH_SOURCE and no startup publication to resolve from. It comes from
# the root invocation and cannot weaken anything: pointing it somewhere else does not produce an
# exemption, it produces the refusal at the call site.
db_auth_request_probe_path() {
  if [[ -n "${IMS_AUTH_REQUEST_PROBE:-}" ]]; then
    printf '%s' "${IMS_AUTH_REQUEST_PROBE}"
    return 0
  fi
  privileged_helper_path pg-auth-request.mjs
}

# THE MATCHED METHOD, AS THE SERVER STATED IT — AND THE ROUTE IT WAS STATED ON.
#
# Returns 0 only when the rule PostgreSQL itself matched for ${DB_USER} on this database, from
# ${DB_HOST}, over the transport this reader negotiated, checks the secret `ALTER ROLE` writes.
# Appends to DB_PROBE_REPORT on every refusal. Sends no password.
#
# ON SUCCESS IT PUBLISHES THE ROUTE (r42, r43): DB_PROBE_SSLMODE is the libpq setting that
# reproduces the transport the reader used, read out of the reader's own `sslmode=` line rather
# than inferred here, and DB_PROBE_ROUTE_DATABASE is the endpoint it belongs to. ON EVERY OTHER
# PATH IT CLEARS THEM, which is what makes an unproven endpoint unprobeable rather than
# probeable-by-default.
#
# AND THE ROUTE IS THE APPLICATION'S, DECIDED HERE AND CHECKED BACK (r43). This function asks
# db_application_route_sslmode() what node-postgres does with the URL this run will publish, hands
# that to the reader as `--sslmode=`, and admits the answer only if the reader's own `sslmode=`
# line names the same route. So the method is read on the transport the application uses, and the
# probes below are pinned to it — instead of every instrument agreeing with each other about a
# connection nobody makes, which is what r42 left behind.
db_endpoint_checks_role_verifier() {
  local database="$1" probe verdict method detail sslmode route status=0
  DB_PROBE_ROUTE_DATABASE=""
  DB_PROBE_SSLMODE=""
  # THE ROUTE IS DECIDED BEFORE THE READER IS RUN, AND BY THE APPLICATION (r43). Not by libpq, not
  # by whatever the reader would have negotiated on its own: the question this gate answers is
  # about the connection ${APP_DIR}/.env will name, so the observation is made on that connection's
  # transport or it is not made at all.
  if ! route="$(db_application_route_sslmode)"; then
    # THE DERIVATION'S OWN SENTENCE, NOT A SUMMARY OF IT (r44). It is the only thing that knows
    # WHICH of the several ways the route can be unknowable this host is in, and the summary that
    # used to stand here named exactly one of them — the query string — while r44's finding was
    # that the commonest is a PGSSLMODE this reader had never looked for.
    DB_PROBE_REPORT+="
  - '${database}' was not asked which pg_hba rule matches it, because this run cannot say which TRANSPORT the application's own connection takes: ${route}. A pg_hba rule is matched per transport — hostssl and hostnossl are different records — so a method read over an unknown route is not evidence about the connection the application makes."
    return 1
  fi
  probe=""
  # THE STATUS IS CAPTURED, NOT DISCARDED. privileged_helper_path() refuses rather than returning a
  # path when the snapshot this run published is not standing, and a bare command substitution would
  # turn that refusal into an empty string and then into a message naming no file at all.
  probe="$(db_auth_request_probe_path)" || probe=""
  if [[ -z "${probe}" || ! -f "${probe}" ]]; then
    DB_PROBE_REPORT+="
  - '${database}' was not asked which pg_hba rule matches it, because the reader that asks — ${probe:-a root-owned copy of pg-auth-request.mjs, which this run could not establish for the reason printed above} — is not there. Without it this run cannot tell a 'scram-sha-256' endpoint from an 'ldap' one, and an ldap endpoint answers about a directory rather than about the password ALTER ROLE writes. Re-run the installer from a complete release checkout."
    return 1
  fi
  if ! command -v node >/dev/null 2>&1; then
    DB_PROBE_REPORT+="
  - '${database}' was not asked which pg_hba rule matches it, because there is no 'node' on this PATH to run ${probe} with. Install Node.js — this installer installs it further down its own run, so a host that reached a credential rotation has it — and re-run."
    return 1
  fi
  # The reader's own answer, whatever it is, on stdout. Its EXIT STATUS is the verdict; the
  # `method=` and `detail=` lines are what the refusal quotes back to the operator.
  local -a probe_args=(
    "--host=${DB_HOST}" "--port=${DB_PORT}" "--user=${DB_USER}" "--database=${database}"
    "--sslmode=${route}"
  )
  # THE SAME FILE THE APPLICATION VERIFIES AGAINST, not this reader's own idea of a trust store
  # (r45). Under `verify-ca`/`verify-full` the driver is handed `ssl.ca` read from DB_SSLROOTCERT
  # by pg-connection-string; the reader is handed the same path, and psql is handed it as
  # PGSSLROOTCERT. Three clients, one CA.
  [[ -z "${DB_SSLROOTCERT}" ]] || probe_args+=("--sslrootcert=${DB_SSLROOTCERT}")
  capture verdict node "${probe}" "${probe_args[@]}" || status=$?
  method="$(printf '%s\n' "${verdict}" | sed -n 's/^method=//p' | head -1)"
  detail="$(printf '%s\n' "${verdict}" | sed -n 's/^detail=//p' | head -1)"
  sslmode="$(printf '%s\n' "${verdict}" | sed -n 's/^sslmode=//p' | head -1)"
  [[ -n "${method}" ]] || method="unknown"
  [[ -n "${detail}" ]] || detail="the reader printed nothing this run could parse"
  if [[ "${status}" -eq 0 ]]; then
    # A METHOD WITHOUT A ROUTE IS NOT USABLE (r42). The two are published together or not at all:
    # a probe pinned to nothing is a probe libpq routes for itself, which is the divergence.
    # THE ROUTE IS CHECKED BACK, NOT ASSUMED (r43). The reader is TOLD which transport to take and
    # REPORTS which one it took; those are two different lines and this compares them, so an
    # argument passed and quietly ignored cannot look like a route observed. Anything but the
    # application's own route — including a reader too old to have been given one — refuses here.
    if [[ "${sslmode}" == "${route}" ]]; then
      DB_PROBE_ROUTE_DATABASE="${database}"
      DB_PROBE_SSLMODE="${sslmode}"
      return 0
    fi
    DB_PROBE_REPORT+="
  - '${database}' named an admissible matched method ('${method}') but not on the transport the APPLICATION uses: it was asked to read the rule on '${route}' — which is what node-postgres does with the DATABASE_URL this installer emits — and its sslmode line says '${sslmode:-nothing at all}'. A pg_hba rule is matched per transport, hostssl and hostnossl being different records, so a method read on any other route is not evidence about the connection the application will make. Re-run the installer from a complete release checkout."
    return 1
  fi
  DB_PROBE_REPORT+="
  - '${database}' does not authenticate '${DB_USER}' against PostgreSQL's own role credential: the matched pg_hba method reads as '${method}', and ${detail}. Only 'scram-sha-256' and 'md5' compare the secret ALTER ROLE writes, so nothing this endpoint says about a candidate password is evidence about the role."
  return 1
}

# THE PAIR. Returns 0 only when the endpoint refused a password nothing can know AND accepted one
# the caller is asserting is live. Appends a line to DB_PROBE_REPORT either way.
#
# IT IS NO LONGER THE WHOLE GATE (r41) — db_endpoint_checks_role_verifier() runs FIRST and decides
# whose password is being checked, and since r42 also pins the transport this runs on. What is
# left to this half is stated at length in the block above and in two sentences here: the POSITIVE
# is the only authentication anything in this gate performs, so it is the only thing that can tell
# a healthy endpoint from one where the role has no CONNECT; and the NEGATIVE is the only thing
# that catches a route which announces `scram-sha-256` and then accepts anything anyway — a pg_hba
# reload landing between the two connections, or a pooler that speaks SASL without verifying.
db_endpoint_discriminates_passwords() {
  local database="$1" positive="$2" control
  # NO ROUTE, NO PROBE. Reached only when this is called without the method gate in front of it;
  # the report says which of the two questions was skipped rather than blaming the endpoint for a
  # refusal this run manufactured.
  if [[ -z "${DB_PROBE_SSLMODE}" || "${DB_PROBE_ROUTE_DATABASE}" != "${database}" ]]; then
    DB_PROBE_REPORT+="
  - '${database}' was not probed with a credential at all, because no reader has established which TRANSPORT its pg_hba rule was matched on. A password sent over a route this run has not observed can be answered by a different record from the one the method was read from, so it is not sent."
    return 1
  fi
  control="$(openssl rand -hex 32)"
  if db_endpoint_accepts_password "${database}" "${control}"; then
    DB_PROBE_REPORT+="
  - '${database}' ACCEPTED a random 32-byte password, so it cannot tell one password from another. A \`trust\` (or otherwise password-independent) rule in pg_hba.conf covers ${DB_USER}@${DB_HOST} on it, and NOTHING it says about a candidate credential is evidence."
    return 1
  fi
  if ! db_endpoint_accepts_password "${database}" "${positive}"; then
    DB_PROBE_REPORT+="
  - '${database}' refused the random password AND the candidate, so it has not been shown able to say yes. A revoked CONNECT is indistinguishable from a wrong password here — and this installer's own connection fence revokes CONNECT on '${DB_NAME}', which is why the application database cannot be the endpoint a rotation relies on."
    return 1
  fi
  return 0
}

# THE WHOLE CHAIN, AGAINST ONE REFERENCE — THE APPLICATION'S CONNECTION (o3d-2sm1.5 r43).
#
# Written out because every previous round aligned these to each other and called it alignment.
# The reference is what node-postgres does with the DATABASE_URL this run will publish, which
# db_application_route_sslmode() derives from the composer itself.
#
#   the authentication-request reader   ON IT. Told the route as `--sslmode=`, and admitted only
#                                       when it reports having taken that route.
#   db_endpoint_accepts_password()      ON IT. psql pinned to DB_PROBE_SSLMODE, which is that same
#                                       route, plus `gssencmode=disable`.
#   db_endpoint_discriminates_passwords()
#                                       ON IT, both halves — the negative control and the positive
#                                       both go through the function above and nothing else.
#   resolve_live_role_password()        ON IT. Its four credential attempts are those two functions.
#   the ALTER, and every local statement DELIBERATELY NOT. pg_local_psql() goes over the Unix socket
#                                       as the `postgres` superuser: it is not evidence about the
#                                       application's credential, and it has to keep working when
#                                       the application's route is exactly what is broken —
#                                       otherwise a misconfigured pg_hba could not be repaired.
#   verify_created_database_endpoint()  DELIBERATELY NOT, argued in full at that function: its
#                                       conclusion is about which postmaster answered, which no
#                                       transport can change, and it authenticates as a throwaway
#                                       role rather than as ${DB_USER}, so a pin could only turn a
#                                       role-specific pg_hba layout into a stopped install.
#   the migration and the build         ON IT BY CONSTRUCTION. They are handed DATABASE_URL and run
#                                       the application's own driver, which is the reference itself.

# THE WHOLE GATE, IN THE ORDER THE ARGUMENT RUNS (r41, r42). Whose password AND OVER WHICH
# TRANSPORT first, then — on that transport and no other — whether this endpoint can tell one
# password from another, then whether the role can get in with the one asserted live. Nothing is
# sent to the server until the first question has been answered, and nothing is sent anywhere but
# the route that answer was given on.
db_endpoint_is_password_sensitive() {
  local database="$1" positive="$2"
  db_endpoint_checks_role_verifier "${database}" || return 1
  db_endpoint_discriminates_passwords "${database}" "${positive}" || return 1
  return 0
}

# THE DATABASES ON THIS SERVER THAT COULD SERVE AS AN UNFENCED PROBE, most-likely-first.
#
# `postgres` LEADS because PUBLIC holds CONNECT on it by default and no fence in this script
# touches it. THE REST ARE READ FROM THE SERVER RATHER THAN ASSUMED, and that is not decoration: a
# site that has revoked PUBLIC CONNECT on the maintenance database — which is ordinary hardening —
# has nowhere on the fixed list left to ask, and refusing every rotation on such a site would be
# this round trading a wrong answer for a wrong refusal. So the question is put to the server.
#
# ${DB_NAME} IS EXCLUDED BY CONSTRUCTION. The connection fence revokes CONNECT on it and a
# reconciliation runs with that fence still standing, so an endpoint chosen here must not be it.
# Templates are excluded because they are not ordinary connection targets, and `datallowconn`
# because a database that refuses every connection cannot discriminate anything. The list is
# capped: each candidate costs up to two connection attempts, and a cluster with two hundred
# databases must not turn one rotation into four hundred.
db_connectable_databases_except_app() {
  pg_local_psql -tA -v dbname="${DB_NAME}" <<'EOSQL' 2>/dev/null
SELECT datname
  FROM pg_database
 WHERE datallowconn
   AND NOT datistemplate
   AND datname <> :'dbname'
 ORDER BY (datname = 'postgres') DESC, datname
 LIMIT 8;
EOSQL
}

db_unfenced_probe_candidates() {
  local -n _unfenced="$1"
  local line
  _unfenced=(postgres)
  while IFS= read -r line; do
    [[ -n "${line}" && "${line}" != "postgres" ]] || continue
    _unfenced+=("${line}")
  done < <(db_connectable_databases_except_app || true)
}

# THE ENDPOINTS A RECONCILIATION MAY ASK, with the one the rotating run RECORDED ahead of every
# other — that is the "reuse that exact endpoint" half, and on a site whose only password-checked
# endpoint is a database this list would not otherwise reach, it is the only thing that answers.
# A journal written by an installer older than r40 carries no probe_database line; the list then
# starts at `postgres`, which is where that older run would have asked first anyway.
#
# ${DB_NAME} COMES LAST, and it is here at all only as a last resort: it is normally behind the
# fence, but a fence that has been released by hand, or a rotation interrupted before the fence
# went up, leaves it the one endpoint that can still answer.
db_probe_endpoint_candidates() {
  local -n _endpoints="$1"
  local recorded="${2:-}" database
  local -a unfenced=()
  db_unfenced_probe_candidates unfenced
  _endpoints=()
  for database in "${recorded}" "${unfenced[@]}" "${DB_NAME}"; do
    [[ -n "${database}" ]] || continue
    [[ " ${_endpoints[*]-} " == *" ${database} "* ]] || _endpoints+=("${database}")
  done
}

# WHICH OF THE TWO CANDIDATES IS LIVE — asked only of an endpoint that has proven it can answer.
#
# Sets DB_ROTATION_RECONCILED_PASSWORD, DB_ROTATION_RECONCILED_WHICH and
# DB_ROTATION_PROBE_DATABASE and returns 0 on an unambiguous answer. Returns 1 when no endpoint
# could be shown password-sensitive; returns 2 when one could and said YES TO BOTH, which is not
# an answer either — it is a server that is not behaving like a password check, and preferring
# `new` because it connected is the defect this function exists to remove.
resolve_live_role_password() {
  local old_password="$1" new_password="$2" recorded="${3:-}"
  local database new_ok old_ok
  local -a endpoints=()
  db_probe_endpoint_candidates endpoints "${recorded}"
  DB_PROBE_REPORT=""
  DB_ROTATION_PROBE_DATABASE=""
  DB_ROTATION_RECONCILED_PASSWORD=""
  DB_ROTATION_RECONCILED_WHICH=""

  for database in "${endpoints[@]}"; do
    # WHOSE PASSWORD, BEFORE ANY PASSWORD, AND OVER WHICH ROUTE (o3d-2sm1.5 r41 and r42, Codex
    # HIGH). The two attempts below send the journal's candidates to this endpoint. If its rule is
    # `ldap`, `pam`, `radius` or `bsd` that hands both of the role's credentials to somebody else's
    # directory — and the answer that came back would be about that directory, not about the role.
    # So the server is asked which rule it matched first, and an endpoint that is not checking
    # pg_authid.rolpassword is dropped here, before anything leaves this host.
    #
    # THIS CALL IS ALSO WHAT PINS THE TRANSPORT. It publishes DB_PROBE_SSLMODE for this database,
    # and the four probes below refuse outright without it — so the record the candidates are
    # checked against is the record the method was read from. That matters most in exactly the
    # configuration this loop meets after an interruption: with `hostssl scram-sha-256` over
    # `hostnossl radius`, an UNPINNED old-password attempt fails SCRAM, drops to the clear and is
    # accepted by the directory, both candidates read as live, and this function returns 2 on a
    # rotation that is perfectly reconcilable over TLS.
    db_endpoint_checks_role_verifier "${database}" || continue
    # THE CANDIDATES, so that the positive half of the control pair is a password this run actually
    # cares about rather than a second throwaway role. An endpoint that accepts neither has not
    # been shown able to say yes and is skipped by the pair test below.
    new_ok=false; old_ok=false
    db_endpoint_accepts_password "${database}" "${new_password}" && new_ok=true
    db_endpoint_accepts_password "${database}" "${old_password}" && old_ok=true
    if ! ${new_ok} && ! ${old_ok}; then
      DB_PROBE_REPORT+="
  - '${database}' refused BOTH recorded candidates. Either neither is live there, or the endpoint refuses the session rather than the password — a revoked CONNECT, which is what this installer's connection fence does to '${DB_NAME}'."
      continue
    fi
    # AND NOW THE CONTROL, against the candidate that connected. This is the half that makes a
    # success mean something: under `trust` both flags above are true and the endpoint is thrown
    # out here rather than believed. The method half of the gate already ran, at the top of this
    # iteration, which is why this calls the discrimination half rather than the pair.
    if ${new_ok}; then
      db_endpoint_discriminates_passwords "${database}" "${new_password}" || continue
    else
      db_endpoint_discriminates_passwords "${database}" "${old_password}" || continue
    fi
    if ${new_ok} && ${old_ok}; then
      DB_ROTATION_PROBE_DATABASE="${database}"
      return 2
    fi
    DB_ROTATION_PROBE_DATABASE="${database}"
    if ${new_ok}; then
      DB_ROTATION_RECONCILED_PASSWORD="${new_password}"
      DB_ROTATION_RECONCILED_WHICH=new
    else
      DB_ROTATION_RECONCILED_PASSWORD="${old_password}"
      DB_ROTATION_RECONCILED_WHICH=old
    fi
    return 0
  done
  return 1
}

# @install-phase: credential-rotation
#
# Called from prompt_db_password(), which is the first point at which all four identity values are
# known — and a point at which NOTHING HAS BEEN TOUCHED, so a refusal here leaves the system
# exactly as it found it. That is the same rule the r37 reordering was about.
reconcile_interrupted_role_rotation() {
  DB_ROTATION_JOURNAL_FOUND=false
  DB_ROTATION_RECONCILED_PASSWORD=""
  DB_ROTATION_RECONCILED_WHICH=""
  [[ -e "${DB_ROLE_ROTATION_JOURNAL}" ]] || return 0

  local complete identity env_file old_password new_password recorded_probe resolution=0
  complete="$(role_rotation_journal_value marker_complete || true)"
  [[ "${complete}" == "1" ]] || die "A database credential rotation journal at ${DB_ROLE_ROTATION_JOURNAL} is incomplete — it has no marker_complete line. Nothing this installer writes can leave it in that state: it is published by rename, so the name only ever appears over finished bytes. Inspect the file, establish which password '${DB_USER}' actually has, and remove it. NOTHING HAS BEEN INSTALLED and nothing has been stopped."

  identity="$(role_rotation_journal_value identity || true)"
  env_file="$(role_rotation_journal_value env_file || true)"
  [[ "${identity}" == "$(role_rotation_identity)" ]] || die "A database credential rotation was interrupted for ${identity} and this run is installing $(role_rotation_identity). A password is a property of one role on one server, so this run cannot finish that transition and must not clear its record: doing either would leave ${identity} with a credential nothing on this host names. Reconcile it — re-run the installer against ${identity}, or establish its password by hand and remove ${DB_ROLE_ROTATION_JOURNAL}. NOTHING HAS BEEN INSTALLED and nothing has been stopped."

  [[ "${INSTALL_POSTGRES}" == "y" ]] || die "A database credential rotation was interrupted for ${identity} and this run does not manage a LOCAL PostgreSQL server, so it has no privileged local connection with which to establish which password that role now has. Re-run with the local database, or settle it by hand and remove ${DB_ROLE_ROTATION_JOURNAL}. NOTHING HAS BEEN INSTALLED and nothing has been stopped."

  # THE JOURNAL DECODE, THROUGH THE SENTINEL (o3d-2sm1.5 r40, Codex HIGH). base64 is exactly what
  # makes a newline-terminated password survive the FILE; `$( )` around the decode is what threw it
  # away again, and this is the path where losing it publishes a `.env` the server will not accept.
  # The INNER captures need nothing: role_rotation_journal_value() returns base64, whose alphabet
  # contains no newline, so the only newline `$( )` removes there is sed's own line terminator.
  capture old_password rotation_journal_decode "$(role_rotation_journal_value old_password_b64 || true)"
  capture new_password rotation_journal_decode "$(role_rotation_journal_value new_password_b64 || true)"
  [[ -n "${old_password}" && -n "${new_password}" ]] || die "The database credential rotation journal at ${DB_ROLE_ROTATION_JOURNAL} does not carry both candidate passwords, so this run cannot tell which one '${DB_USER}' has. Establish it by hand and remove the file. NOTHING HAS BEEN INSTALLED and nothing has been stopped."

  # The endpoint the ROTATING run proved could discriminate, so this run asks that one first
  # rather than deriving an endpoint of its own (o3d-2sm1.5 r40, Codex HIGH).
  recorded_probe="$(role_rotation_journal_value probe_database || true)"

  warn "A database credential rotation for ${identity} was INTERRUPTED: ${DB_ROLE_ROTATION_JOURNAL} exists,"
  warn "which means a previous run committed — or was about to commit — an ALTER USER and did not"
  warn "get as far as publishing ${env_file}. Asking the server which password that role has —"
  warn "on an endpoint whose matched pg_hba rule the SERVER named as one that compares the secret"
  warn "ALTER ROLE writes, and which has then been shown able to REFUSE a password nothing knows."

  resolve_live_role_password "${old_password}" "${new_password}" "${recorded_probe}" || resolution=$?

  if [[ "${resolution}" -eq 2 ]]; then
    die "A database credential rotation for ${identity} was interrupted, and '${DB_ROTATION_PROBE_DATABASE}' — an endpoint that DID refuse a random password, so it is checking something — accepts BOTH recorded candidates as '${DB_USER}'. Two different passwords cannot both be the role's, so this server is not answering the way a password check answers and no probe here can say which credential is live. This run refuses rather than guess: ${DB_ROLE_ROTATION_JOURNAL} is LEFT IN PLACE so the two candidates are not lost. Establish the role's password by hand, remove that file, and re-run. NOTHING HAS BEEN INSTALLED and nothing has been stopped."
  fi

  if [[ "${resolution}" -ne 0 ]]; then
    die "A database credential rotation for ${identity} was interrupted and this run could not find a single endpoint that both checks POSTGRESQL'S OWN role credential for '${DB_USER}' and can tell one password from another, so nothing it asked the server is evidence about which credential is live. A trust rule makes every candidate succeed; a revoked CONNECT makes every candidate fail; and an ldap, pam, radius or bsd rule answers confidently about a password held somewhere ALTER ROLE cannot reach — this run refuses on any of them rather than adopting a credential the probe cannot speak for. It may also be that NEITHER of the two passwords it recorded was accepted anywhere it could ask, which is what you see when somebody has rotated the role OUT OF BAND or the server is not reachable from here — and nothing this script can ask tells those apart, which is why it stops. ${DB_ROLE_ROTATION_JOURNAL} is LEFT IN PLACE so the two candidates are not lost. Give '${DB_USER}' a password-checked route to an UNFENCED database — GRANT CONNECT ON DATABASE postgres TO that role, with a scram-sha-256 or md5 rule for ${DB_HOST} in pg_hba.conf, is the whole of it — or establish the role's password by hand and remove that file. NOTHING HAS BEEN INSTALLED and nothing has been stopped. What this run asked, and what each endpoint did:${DB_PROBE_REPORT}"
  fi

  DB_ROTATION_JOURNAL_FOUND=true

  if [[ "${DB_ROTATION_RECONCILED_WHICH}" == "new" ]]; then
    success "The server has the NEW password: the ALTER committed. Established on '${DB_ROTATION_PROBE_DATABASE}', whose matched pg_hba rule the server named as scram-sha-256 or md5 — so the secret it compared is the one ALTER ROLE writes — and which refused a random password in the same breath. This run FINISHES the transition — it treats that credential as the installed one, so the environment file it writes names what the server actually has, and the journal is cleared only once that file is on the medium. ${env_file} may currently name the old one; it is complete and it is about to be replaced."
    return 0
  fi

  success "The server still has the OLD password: the ALTER did not commit, so nothing was ever taken away and ${env_file} already agrees with the server. Established on '${DB_ROTATION_PROBE_DATABASE}', whose matched pg_hba rule the server named as scram-sha-256 or md5, and which refused a random password in the same breath. This run treats that credential as the installed one and clears the journal. Supply the new password again to ask for the rotation a second time; it will happen inside the stopped, fenced window."
  return 0
}

# @install-phase: credential-rotation
#
# Called immediately after the pre-build write_app_env_file(), which is the publication the
# journal was waiting for. NOT before it: the journal's whole job is to survive until an
# environment file naming the live credential is on the medium.
resolve_role_rotation_journal_after_env_publication() {
  [[ -e "${DB_ROLE_ROTATION_JOURNAL}" ]] || return 0
  if ${DB_PASSWORD_ROTATION_PENDING}; then
    info "An interrupted rotation is recorded at ${DB_ROLE_ROTATION_JOURNAL} and THIS run has a"
    info "rotation of its own pending, so the record stays: the fenced-window rotation supersedes"
    info "it in the same step that performs the ALTER."
    return 0
  fi
  clear_role_rotation_journal || die "The interrupted rotation recorded at ${DB_ROLE_ROTATION_JOURNAL} is reconciled — ${APP_DIR}/.env now names the credential the server has — but the record could not be removed durably. It is safe to delete by hand; leaving it costs the next run one probe. NOTHING HAS BEEN MIGRATED."
  success "The interrupted rotation recorded at ${DB_ROLE_ROTATION_JOURNAL} is reconciled and the record is cleared: ${APP_DIR}/.env names the credential the server has."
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

write_cutover_marker() {
  local reason="$1" status="${2:-0}"
  # The marker's own directory, which is NOT ${CUTOVER_STATE_DIR} any more (o3d-secops r20): it is
  # root-owned and private, because a marker inside a directory ${APP_USER} can write is one it can
  # unlink. A marker that cannot be published where only this run can remove it is not a fence.
  ensure_fence_marker_dir || return 1
  mkdir -p "${CUTOVER_STATE_DIR}"
  {
    echo "fenced_at=$(date -Iseconds)"
    echo "reason=${reason}"
    echo "failed_step=${CUTOVER_STEP}"
    echo "exit_status=${status}"
    echo "app_dir=${APP_DIR}"
    # THE DURABLE PHASE, RECORDED SEPARATELY FROM EVERY INTENT (o3d-2sm1.5, Codex r8 HIGH).
    #
    # This marker is written during ARMING, before the first stop, so its EXISTENCE proves
    # only that some run got as far as creating reversible cutover state. Adoption used to
    # read that existence as proof the existing installation had been stopped.
    echo "phase=$(if ${FENCE_ARMED}; then echo stopping; elif ${CUTOVER_ARMING}; then echo arming; else echo none; fi)"
    # THE INTENT to migrate, which for this script is unconditional: a marker is only ever
    # written from inside an upgrade cutover, and every upgrade cutover migrates. It used to
    # be written from FENCE_ARMED — the STOP flag — so it said `false` for the whole arming
    # phase and `true` afterwards, which is the phase under another name, and adoption here
    # never read it back. deploy.sh and update.sh DO read this line off a marker this script
    # may have written, and they must not be told a cutover had no intention of migrating.
    echo "migration_attempted=true"
    echo "schema_touched=${SCHEMA_TOUCHED}"
    # Whether a drop-in is ACTUALLY loaded, not whether one was intended (o3d-2sm1.5).
    echo "reboot_fence=$(${REBOOT_FENCE_INSTALLED} && echo installed || echo absent)"
    echo "cron_backup=${CRON_BACKUP}"
    echo "units=${APP_NAME}.service"
    echo "db_connect_fence_state=${DB_FENCE_STATE}"
    # What the operator reading this file is actually looking at. A SCHEMA_TOUCHED branch
    # printing "held" about a fence the start step had already released is how a fence that
    # does not exist gets read as one (Codex r3 HIGH).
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
# marker written only by the exit trap. A kill -9, an OOM kill or a power cut during
# `prisma migrate deploy` never reaches that trap, so the marker still said
# `schema_touched=false` — and the next run's adoption, which reads that file and nothing
# else, RELEASED the connection fence and let the application back onto a half-migrated
# schema. Set the flag, write the marker, flush it, then invoke Prisma.
mark_schema_touched() {
  SCHEMA_TOUCHED=true
  # A FIRST install has no predecessor, no fence and no marker to adopt: nothing was
  # stopped, so there is nothing for a later run to recover. Only a cutover writes one.
  ${FENCE_ARMED} || return 0
  # THE PUBLISHER'S RESULT IS THE DURABILITY ANSWER, AND IT IS FATAL (o3d-2sm1.5, Codex r10
  # HIGH). This was `|| true`, with the grep below left to speak for it. It cannot speak for
  # it: publish_durable_file() RENAMES the new marker into place and only then flushes the
  # parent directory, so a failed BARRIER 2 leaves bytes that are perfectly VISIBLE and not
  # proven to be on the medium. The grep was satisfied, the migration went ahead, and a power
  # loss could restore the previous directory entry — the older complete marker, saying
  # `schema_touched=false` — over a half-migrated schema. A read-back answers "can this be
  # seen?"; it never answers "will this survive?", and it does not substitute for the
  # publisher's own result.
  write_cutover_marker "migration about to be invoked at $(date -Iseconds)" || die \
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
  write_cutover_marker "stop requested at $(date -Iseconds)" || die \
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
  dropins="$(systemctl show -p DropInPaths --value "${APP_NAME}.service" 2>/dev/null || true)"
  if [[ "${dropins}" == *"${FENCE_DROPIN_FILE}"* ]]; then
    success "Reboot fence verified: systemd reports ${FENCE_DROPIN_FILE} loaded for ${APP_NAME}.service."
    return 0
  fi
  if systemctl cat "${APP_NAME}.service" 2>/dev/null | grep -qF "${FENCE_DROPIN_FILE}"; then
    success "Reboot fence verified: ${FENCE_DROPIN_FILE} appears in 'systemctl cat ${APP_NAME}.service'."
    return 0
  fi
  error "Reboot fence NOT verified: systemd does not report ${FENCE_DROPIN_FILE} for ${APP_NAME}.service."
  return 1
}

# A FAILED INSTALL LEAVES NOTHING BEHIND (o3d-2sm1.5, Codex r4 CRITICAL).
#
# The marker went down first, then the drop-in, then the reload, then the verify — and any
# failure after that first line returned 1 into a `|| die` while FENCE_ARMED was still false.
# The trap therefore did nothing, neither the marker nor the drop-in was removed, and the
# operator read a clean abort: nothing changed. Nothing had, except an AssertPathExists=! on a
# marker that now existed — invisible until the next reboot, when the unit failed its
# assertion with nothing connecting that to an install that had "changed nothing".
#
# The rollback removes only what THIS call created: install_reboot_fence is also how an
# adopted fence is re-established and how the exit trap puts one back.
rollback_reboot_fence_install() {
  if ${FENCE_DROPIN_CREATED}; then
    rm -f "${FENCE_DROPIN_FILE}"
    rmdir "${FENCE_DROPIN_DIR}" 2>/dev/null || true
    command -v systemctl >/dev/null 2>&1 && { systemctl daemon-reload >/dev/null 2>&1 || true; }
    FENCE_DROPIN_CREATED=false
  fi
  # The marker is the condition, so removing it is what actually lifts the fence: it goes
  # only if this call created it AND nothing is relying on it.
  if ! ${FENCE_MARKER_PREEXISTED} && ! ${FENCE_ARMED}; then
    rm -f "${FENCE_FILE}"
  fi
  return 0
}


# Read ONE variable out of .env without `source` (which executes whatever is in the file)
# and without `grep | cut` (which is what this used to be: it kept the surrounding quotes
# and any trailing comment, so an ordinary `KEY="postgres://u:p@h/db"  # deploy admin`
# reached psql complete with a double quote at each end and the word "deploy" on the end).
# The quoting rules followed are dotenv's own, because dotenv is what reads this file
# everywhere else: a quoted value ends at its closing quote, an unquoted one ends at the
# first whitespace-preceded `#`, and later definitions win.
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

# ---------------------------------------------------------------------------
# WHAT CAN DEFINE ONE VARIABLE FOR THIS SERVICE?
# (o3d-2sm1.5 r20 CRITICAL, r21, r28, r44; ONE DEFINITION since o3d-rret)
#
# unit_env_var_sole_source(), its five bus readers and the DATABASE_URL wrapper over it live in
# scripts/lib/unit-environment.sh, sourced above, and are defined nowhere else. Read that file's
# header for the doctrine, for why the `layer` argument exists, and for what is deliberately NOT
# asked here.
#
# # THIS FILE CARRIED THE SECOND COPY UNTIL r44 AND A NARROWED SIGNATURE UNTIL o3d-rret: its
# scan took (variable, env_file, units...) while update.sh's took a `layer` too, so the two
# 'shared' forms were not one form. Everything else in them was byte-identical. The library's
# is update.sh's, and r45's `none` layer is not in it — see the library header.
#
# WHAT THIS FILE STILL OWNS: the message the DATABASE_URL call sites read. It is declared here
# rather than in the library because install.sh assigns it twice, and moving the initialisation
# would change which of those assignments is in effect.
DB_IDENTITY_SOURCE_REASON="the service's environment has not been asked about yet"

# The refusal the start goes through: a service whose DATABASE_URL nothing but that file (and
# this run's own snapshot) can define.
require_env_file_is_sole_definition() {
  env_file_is_sole_database_url_source "${APP_DIR}/.env" "${APP_NAME}.service"
}

# THE SAME TWO HALVES, PLUS THE BINDING (o3d-2sm1.5 r23, Codex HIGH).
#
# Used at the ONE call site that is about to hand the units to systemd. The difference from
# require_start_identity_unchanged() is not a stricter read of the same file — re-reading harder
# is what rounds 13-22 already exhausted — it is that this one requires the loaded unit
# configuration to name a file systemd will read at exec AND that this run wrote AND that the
# application user cannot replace. What the two checks above establish about ${APP_DIR}/.env
# is kept because a disagreement there is still worth refusing on: it means the operator's file
# and this run have parted company, and starting into a snapshot that contradicts the file on
# disk would be correct-but-astonishing.
require_start_identity_bound() {
  local rc=0 route_reason
  # AND THE ROUTE THE SERVICE IS ABOUT TO TAKE IS THE ONE THIS RUN VOUCHED FOR (r44, r45).
  #
  # This is the startup half of the transport question and it is a DIFFERENT MOMENT from the
  # reconciliation: the gate probed and rotated against one pg_hba record, and a transport the
  # service acquires between then and its exec puts the application on another one that nothing
  # here has checked — the same post-upgrade outage, arriving after every check has passed.
  #
  # IT IS ALSO A DIFFERENT QUESTION SINCE r45, and the difference is the finding. Until now this
  # SURVEYED the unit for a definition. Now it asks systemd for two PROPERTIES of the composed
  # unit — the UnsetEnvironment= directive that removes all three variables as the final step of
  # composing the environment, and an ExecStart= that is exactly the command this run wrote, with
  # no wrapper in front of it to set them again one exec later. The first covers every source
  # systemd owns, whatever it is and whenever it appeared; the second covers the one source
  # systemd does not own. Neither is an inference from mutable state.
  #
  # IT IS ASKED HERE AND NOWHERE EARLIER because "composed" means after the last daemon-reload,
  # which remove_reboot_fence() has just issued, and because `systemctl start` — the only command
  # between this line and the exec — acts on the loaded configuration and re-reads no unit file.
  if ! route_reason="$(db_application_route_env_refusal service)"; then
    DB_IDENTITY_SOURCE_REASON="${route_reason}. This run established which pg_hba record the application would be matched by over the transport DB_SSLMODE=${DB_SSLMODE} names and rotated its credential against that record, so starting it onto another transport is starting it onto a rule nothing here has checked"
    return 1
  fi
  DB_IDENTITY_REQUIRE_SNAPSHOT=true
  require_env_file_is_sole_definition || rc=$?
  DB_IDENTITY_REQUIRE_SNAPSHOT=false
  [[ "$rc" -eq 0 ]] || return "$rc"
  # AND THE FILE STILL SAYS WHAT THIS RUN WROTE. install.sh does not READ its identity out of
  # ${APP_DIR}/.env — it composed the value and wrote the file — so there is no four-value parse
  # to re-run here, and an exact string comparison is stronger than one. A disagreement means the
  # file was replaced during the build/migration window: the snapshot makes the START safe either
  # way, and this refusal is what stops a correct-but-astonishing start into a database the file
  # on disk no longer names.
  local current
  current="$(env_file_value DATABASE_URL "${APP_DIR}/.env")" || current=""
  if [[ "$current" != "${DATABASE_URL}" ]]; then
    DB_IDENTITY_SOURCE_REASON="${APP_DIR}/.env no longer states the DATABASE_URL this run fenced and migrated with. The service would still start on the right database — the environment snapshot is loaded last and wins — but the file on disk and this run have parted company, and starting into that disagreement silently is how the next operator is misled"
    return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------
# THE ROUTE GUARANTEE: install the directive that makes the transport a property (r45, Codex HIGH)
# ---------------------------------------------------------------------------
# Called from the same place as the identity snapshot — unit written, fences still up, nothing
# started — so a failure here costs a re-run and no outage. Unlike the snapshot it is PERMANENT:
# there is no run in which the application is meant to take its transport from an ambient
# variable, so it stays on the host and every later start is covered by it too.
#
# THE VERIFICATION IS NOT HERE. Publishing is a write; the proof is a read of the COMPOSED unit
# after the last daemon-reload, and that happens in require_start_identity_bound() a few steps
# further on. Splitting them is deliberate: a check that runs before the reloads that follow it
# proves nothing about what systemd will act on, which is the r24 finding.
publish_db_route_guarantee() {
  if $DRY_RUN; then
    echo -e "${YELLOW}[DRY]${RESET}   would publish the ${DB_ROUTE_DROPIN_NAME} drop-in (UnsetEnvironment= for the transport variables) and verify it on the bus before the start"
    return 0
  fi
  command -v systemctl >/dev/null 2>&1 || {
    error "systemctl is unavailable, so the started service cannot be made to drop the transport variables at exec."
    return 1
  }
  if [[ -z "${APP_NAME}" ]]; then
    error "No systemd unit is named for the application, so there is nothing to install the route guarantee on."
    return 1
  fi
  local names
  names="$(db_route_env_variables | tr '\n' ' ')"
  names="${names% }"
  if ! publish_durable_dropin "${DB_ROUTE_DROPIN_FILE}" <<EOF
[Service]
# Installed by scripts/install.sh (o3d-2sm1.5 r45). systemd.exec(5): "as the final step all
# variables listed in UnsetEnvironment= are removed from the compiled environment variable list,
# immediately before it is passed to the executed process" — after DefaultEnvironment=,
# \`systemctl set-environment\`, the manager's own block, Environment=, EnvironmentFile= (wildcards
# included) and PAM alike.
#
# These three move which pg_hba.conf record answers the application's connection. The installer
# probes and rotates the database credential against ONE record; a value acquired from anywhere
# else would put the application on another. The transport is a deployment input instead — state
# it as DB_SSLMODE= when running the installer and it goes into DATABASE_URL, where the installer
# can see it and pin its probes to it.
#
# BARE NAMES, NOT ASSIGNMENTS: an assignment removes only that exact pair.
# \`zz-\` so this sorts after any other drop-in, because an EMPTY UnsetEnvironment= resets the list.
UnsetEnvironment=${names}
EOF
  then
    error "${DB_ROUTE_DROPIN_FILE} could not be published durably, so ${APP_NAME}.service is NOT guaranteed to drop ${names} at exec."
    return 1
  fi
  systemctl daemon-reload 2>/dev/null || true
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
  if [[ -z "${APP_NAME}" ]]; then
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
  # AND IT IS THE SHELL VALUE, NOT A RE-READ OF THE FILE. install.sh composed DATABASE_URL and
  # fenced and migrated with it; the file is something it WROTE. Binding to the file's current
  # contents would re-introduce the very indirection this removes.
  local value="${DATABASE_URL}"
  if [[ -z "$value" ]]; then
    error "This run has no DATABASE_URL to bind the service to."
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
# Installed by scripts/install.sh (o3d-2sm1.5 r23) for the length of ONE cutover, and removed
# again before this run exits. It binds the service to the database this run fenced and
# migrated: systemd reads environment files in order and the LAST definition of a variable
# wins, so this beats whatever ${APP_DIR}/.env says at the moment of exec.
# No leading '-': if the file is gone, the start must FAIL rather than fall back.
EnvironmentFile=${DB_ENV_SNAPSHOT_FILE}
EOF
  then
    error "${DB_ENV_SNAPSHOT_DROPIN_FILE} could not be published durably, so ${APP_NAME}.service is NOT bound to the database this run migrated."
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

install_reboot_fence() {
  local reason="$1"
  FENCE_MARKER_PREEXISTED=false
  [[ -f "${FENCE_FILE}" ]] && FENCE_MARKER_PREEXISTED=true
  FENCE_DROPIN_CREATED=false
  REBOOT_FENCE_INSTALLED=false

  if ! command -v systemctl >/dev/null 2>&1; then
    error "systemctl is not available: there is NO reboot fence."
    rollback_reboot_fence_install
    return 1
  fi

  # A FENCE WHOSE MARKER IS NOT DURABLE IS NOT A FENCE. The marker is the condition the
  # drop-in asserts on, so a publish that could not be flushed must fail the install rather
  # than install a drop-in pointing at a file a power cut can lose.
  write_cutover_marker "${reason}" || {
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
  if ! publish_durable_dropin "${FENCE_DROPIN_FILE}" <<FENCEEOF
[Unit]
# Installed by scripts/install.sh for the length of an upgrade cutover.
# While the marker below exists this unit must not start — not by hand, and not on
# boot. install.sh removes both once the migration has been verified.
AssertPathExists=!${FENCE_FILE}
FENCEEOF
  then
    error "${FENCE_DROPIN_FILE} could not be published durably, so there is NO reboot fence:"
    error "a reboot before it reached the medium would start ${APP_NAME}.service against a migrated schema."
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
  write_cutover_marker "${reason}" \
    || warn "The fence is installed and verified, but ${FENCE_FILE} could not be refreshed; it still reads reboot_fence=absent."
  return 0
}

remove_reboot_fence() {
  rm -f "${FENCE_DROPIN_FILE}"
  rmdir "${FENCE_DROPIN_DIR}" 2>/dev/null || true
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || warn "daemon-reload failed while lifting the reboot fence."
  fi
  # The marker is the condition, so deleting it is what lifts the fence.
  rm -f "${FENCE_FILE}"
  # AND THE ONE AT THE PRE-r20 PATH WITH IT (o3d-secops r20): a fence is lifted by removing the file
  # the drop-in asserts on, and on a host part-way through the relocation two drop-ins could be
  # asserting. Leaving that one behind would refuse the next boot with nothing left saying why.
  [[ -z "${LEGACY_STATE_DIR_FENCE_FILE:-}" ]] || rm -f "${LEGACY_STATE_DIR_FENCE_FILE}"
  return 0
}

# The forgettable writers: nothing runs between ticks, so the box looks quiet right up
# until a sweeper wakes up mid-migration. The backup is verbatim and taken once.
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
  if ! printf '%s\n' "${content}" > "${tmp}" 2>/dev/null; then rm -f "${tmp}"; return 1; fi
  if ! chmod 600 "${tmp}" 2>/dev/null; then rm -f "${tmp}"; return 1; fi
  # The whole content, read back off the filesystem. `$(cat ...)` and the value written both
  # lose their trailing newlines, so this compares every byte that matters.
  # THE READ-BACK TAKES ITS OWN STATUS (o3d-p9dq, Codex r31 sweep). This was
  # `if [[ "$(cat …)" != "${content}" ]]`, and a `cat` that could not run yields the empty string
  # — which is INDISTINGUISHABLE from the read-back of a backup whose content is legitimately
  # empty, because a crontab may genuinely have nothing in it. In that one case the verification
  # passed without having verified anything, and the run went on to fence the crontab trusting a
  # backup it had not read. Same shape as the planner's, and the same answer: the status first,
  # the comparison second.
  readback="$(cat "${tmp}" 2>/dev/null)" || { rm -f "${tmp}"; return 1; }
  if [[ "${readback}" != "${content}" ]]; then rm -f "${tmp}"; return 1; fi
  mode="$(stat -c '%a' "${tmp}" 2>/dev/null)" || { rm -f "${tmp}"; return 1; }
  if [[ "${mode}" != "600" ]]; then rm -f "${tmp}"; return 1; fi
  # DURABLE, NOT MERELY VISIBLE (o3d-2sm1.5, Codex r9 HIGH). The read-back above proves the
  # bytes can be SEEN, and the page cache will happily satisfy it from memory. A power loss
  # after the crontab has been fenced would then reboot with this backup missing or
  # zero-length while publication had returned success — and the resume either restores an
  # empty crontab or leaves cron commented out for ever. Both barriers land BEFORE the
  # crontab is touched, because the caller invokes `crontab` only once this returns 0.
  if ! fsync_path "${tmp}"; then rm -f "${tmp}"; return 1; fi
  if ! mv -f "${tmp}" "${CRON_BACKUP}" 2>/dev/null; then rm -f "${tmp}"; return 1; fi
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
  if [[ "${readback}" != "${content}" ]]; then
    rm -f "${CRON_BACKUP}"
    CRON_BACKUP_CREATED=false
    return 1
  fi
  return 0
}

# FENCE THE CRON WRITERS. Called ONLY where nothing is serving — after `systemctl stop`, after
# `stop_legacy_launchers`, and after the port has been proved free — and it still takes the lock.
#
# BOTH, BECAUSE THEY COVER DIFFERENT SETS (o3d-p9dq, Codex r26 HIGH). The DRAIN is what excludes a
# PREDECESSOR build: on the first rollout of this protocol the process that was serving this box
# was built before the flock existed, so no lock this script takes can reach its reconciliation.
# Only its being stopped can. The LOCK is what excludes every writer that comes later — a
# reconciliation from a process running THIS build, and the other two entrypoints — and it is what
# makes the snapshot and the replacement below one critical section rather than two, which is the
# interleaving the finding was about: a reconciliation that commits between `crontab -l` and
# `crontab -` is discarded by a backup taken before it, and restored over later.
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
  [[ "${rc}" -eq 0 ]] || die \
    "The ${APP_USER} crontab could not be fenced$(if [[ "${rc}" -eq "${CRONTAB_LOCK_CONFLICT}" ]]; then printf ' because another process held %s for %ss — the application is reconciling the crontab, or a process is wedged holding that lock' "${CRONTAB_LOCK_FILE}" "${CRONTAB_LOCK_WAIT_SECONDS}"; fi)${CRON_FENCE_REASON:+: ${CRON_FENCE_REASON}}. The crontab was NOT replaced and the original schedule is still whatever it was. Fencing it without that lock is the defect this protocol exists to prevent: a reconciliation committing between the snapshot and the replacement would be silently discarded. NOTHING HAS BEEN MIGRATED."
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
  if ! ${CRONTAB_READ_PRESENT} || [[ -z "${current}" ]]; then info "No crontab for ${APP_USER}; nothing to fence."; return 0; fi
  active="$(printf '%s\n' "${current}" | grep -cE '^[[:space:]]*[^#[:space:]]' || true)"
  if [[ "${active}" -eq 0 ]]; then
    CRON_FENCED=true
    return 0
  fi
  info "Fencing ${active} active line(s) in the ${APP_USER} crontab."
  mkdir -p "${DATA_DIR}"
  if [[ ! -f "${CRON_BACKUP}" ]]; then
    # THIS run's backup, so the arming unwind may restore from it and delete it — and it is
    # only ever at that path once it is complete, verified and owned.
    publish_cron_backup "${current}" || die \
      "The ${APP_USER} crontab could not be backed up to ${CRON_BACKUP}, so this run will not fence the cron writers: a fence whose backup cannot be verified is a crontab nobody can put back. Nothing was left behind at ${CRON_BACKUP}. The service IS STOPPED at this point — the fence is taken after the drain, so that no predecessor can write the crontab between the snapshot and the replacement — and NOTHING HAS BEEN MIGRATED. The trap below re-fences and says how to recover."
  fi
  # THROUGH THE SHARED PROJECTION, not a fourth copy of the awk. plan_crontab_unfence() decides
  # whether the snapshot is still current by re-running THIS transform over the backup and
  # comparing; a re-typed copy here would let the two drift and make that comparison meaningless.
  local fenced
  fenced="$(crontab_fence_projection "${current}")" || {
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
  write_crontab_for "${APP_USER}" "${fenced}" || {
    CRON_FENCE_REASON="${CRONTAB_WRITE_REASON}"
    return 1
  }
  CRON_FENCED=true
  success "Cron writers fenced."
}

# UNFENCE. Unlike the fence, this runs while the application IS SERVING — section 12 started it and
# section 12b proved it is this build — so DRAINING covers nothing here and the lock is the only
# exclusion there is. It is sufficient, and for a reason the fence cannot rely on: the process that
# can race this one was built by THIS run, so it participates in this protocol by construction
# (lib/crontab-reconcile-lock.ts derives the same inode from the same root-owned literal, and no
# account but root can change what that pathname names — o3d-txoe).
unfence_cron() {
  ${CRON_FENCED} || return 0
  [[ -f "${CRON_BACKUP}" ]] || return 0
  local rc=0
  with_crontab_lock unfence_cron_locked || rc=$?
  [[ "${rc}" -ne "${CRONTAB_WRITE_FAILED}" ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) because the restoring write was REJECTED: ${CRON_UNFENCE_REASON}. Nothing was installed, the backup at ${CRON_BACKUP} was NOT deleted, and this run has changed nothing else. The application is up and the migration is complete; settle the cause and put the schedule back by hand:  crontab -u ${APP_USER} ${CRON_BACKUP}"
  [[ "${rc}" -ne "${CRONTAB_COMPUTE_FAILED}" ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) because this run could not COMPUTE what to put back: ${CRON_UNFENCE_REASON}. Nothing was installed and the backup at ${CRON_BACKUP} was NOT deleted. This is NOT a divergence — there are no two candidates to compare, and no schedule has been rewritten; a tool this protocol depends on did not run. Settle that, then put the schedule back by hand:  crontab -u ${APP_USER} ${CRON_BACKUP}"
  [[ "${rc}" -ne "${CRONTAB_UNFENCE_DIVERGED}" ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) and this run will not decide what belongs in it: ${CRON_UNFENCE_REASON}. Neither candidate is safe to install without a human — the backup at ${CRON_BACKUP} would discard whatever rewrote the crontab, and undoing the fence in place would discard the lines listed above. Compare the two (crontab -u ${APP_USER} -l, against ${CRON_BACKUP}) and install the union by hand."
  [[ "${rc}" -eq 0 ]] || die \
    "The ${APP_USER} crontab is still FENCED (every line commented out) because this run could not take ${CRONTAB_LOCK_FILE}$(if [[ "${rc}" -eq "${CRONTAB_LOCK_CONFLICT}" ]]; then printf ' within %ss' "${CRONTAB_LOCK_WAIT_SECONDS}"; fi). The application is up and the migration is complete; put the schedule back by hand once nothing is reconciling:  crontab -u ${APP_USER} ${CRON_BACKUP}"
}

# NOT A BLIND RESTORE, AND THIS IS THE SITE THE FINDING NAMED (o3d-p9dq, Codex r27 HIGH #1).
#
# The new service accepted traffic several sections ago. Between that moment and this one an
# operator can save a schedule: the application takes the SAME lock, writes its managed block into
# the fenced crontab, releases, and reports success — correctly, because the settings row is
# committed. This function then takes the lock in its turn and, until now, installed a snapshot
# taken before the cutover over the top of it. Perfectly ordered. Completely wrong. The database
# and the UI went on saying the job was enabled and nothing was scheduled to run it.
#
# The lock cannot fix that, because nothing here is out of order. What fixes it is not restoring a
# snapshot whose world has moved: plan_crontab_unfence() proves the live crontab is still the
# fence's own projection of the backup before it uses the backup at all, and otherwise undoes the
# fence WHERE IT WAS APPLIED — which keeps the block the reconciliation projected from the settings
# rows, the durable record the crontab is only a projection of.
unfence_cron_locked() {
  local current backup
  # AND THE READ ITSELF FAILS CLOSED (o3d-p9dq, Codex r28 HIGH #1). An unreadable crontab used to
  # arrive here as the empty string, which holds nothing the backup does not — so the plan restored
  # the pre-cutover snapshot over whatever was really there.
  read_crontab_for "${APP_USER}" || {
    CRON_UNFENCE_REASON="the live crontab could not be read, so nothing can establish what is in it and a snapshot installed on that reading would discard whatever is: ${CRONTAB_READ_REASON}"
    return "${CRONTAB_UNFENCE_DIVERGED}"
  }
  current="${CRONTAB_READ_TEXT}"
  if ! backup="$(cat "${CRON_BACKUP}" 2>/dev/null)"; then
    CRON_UNFENCE_REASON="the backup at ${CRON_BACKUP} could not be read"
    return "${CRONTAB_UNFENCE_DIVERGED}"
  fi
  # A COMPUTATION THAT COULD NOT BE MADE IS NOT A DIVERGENCE (o3d-p9dq, Codex r31 CRITICAL).
  # Both refuse, both keep the backup and both leave the crontab fenced — but they send the
  # operator to different places, and one of them is the wrong place. A divergence says "compare
  # these two crontabs and install the union"; a failed computation says "a tool this protocol
  # depends on did not run", and there is no union to compare. The status is forwarded rather
  # than folded into the one the caller already knew about.
  local plan_rc=0
  plan_crontab_unfence "${backup}" "${current}" || plan_rc=$?
  [[ "${plan_rc}" -ne "${CRONTAB_COMPUTE_FAILED}" ]] || return "${CRONTAB_COMPUTE_FAILED}"
  [[ "${plan_rc}" -eq 0 ]] || return "${CRONTAB_UNFENCE_DIVERGED}"
  # THE ORDER IS THE FIX, NOT THE CHECK ALONE (o3d-p9dq, Codex r30 CRITICAL). The mirror of the
  # fence, and the worse half: a rejected write here used to be followed by `rm -f "${CRON_BACKUP}"`
  # — deleting the ONLY copy of the operator's schedule — and by `CRON_FENCED=false`, which tells
  # the unwind there is nothing to put back. The crontab stayed fenced and the run reported it
  # restored. So the write is checked first and returns ${CRONTAB_WRITE_FAILED}; the backup is not
  # touched, the flag is not cleared, and the caller prints the by-hand command.
  write_crontab_for "${APP_USER}" "${CRON_UNFENCE_TEXT}" || {
    CRON_UNFENCE_REASON="${CRONTAB_WRITE_REASON}"
    return "${CRONTAB_WRITE_FAILED}"
  }
  rm -f "${CRON_BACKUP}"
  CRON_FENCED=false
  if [[ "${CRON_UNFENCE_PLAN}" == "merge" ]]; then
    warn "Cron writers restored, and ${CRON_UNFENCE_REASON}."
  else
    success "Cron writers restored verbatim."
  fi
}

# --- adopting somebody else's marker ---------------------------------------
# What phase the run that wrote this marker had actually reached. A marker with no `phase=`
# line was written by an older version of one of these three scripts, all of which only ever
# left one behind after a stop; anything unrecognised therefore reads as `stopping`, which is
# the direction that stops a service rather than leaving one running over a schema that may
# have moved.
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
# IS THE EXISTING INSTALLATION STILL UP? Asked only to decide whether an interrupted ARMING
# can be resumed, and answered conservatively: a unit systemd reports active, or anything
# listening on the app's port, counts as "still serving". A `false` sends the run down the
# ordinary adoption path, which stops and re-fences — the pre-existing behaviour.
predecessor_is_active() {
  if command -v systemctl >/dev/null 2>&1 \
    && systemctl is-active --quiet "${APP_NAME}.service" 2>/dev/null; then
    RESUME_EVIDENCE="systemd reports ${APP_NAME}.service active"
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
# The existing installation is up, the schema is untouched and every piece of state on this
# box is one the arming phase created and the arming phase can remove. So do what
# unwind_arming would have done had the previous run reached its own trap — crontab back,
# reversible reboot fence down, any connection fence released — and carry on from here,
# before the build, with nothing stopped.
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
  crontab_is_unmoved_since_backup "${backup}" "${current}" || unmoved=$?
  if [[ "${unmoved}" -eq "${CRONTAB_COMPUTE_FAILED}" ]]; then
    RESUME_CRON_DIVERGED="the comparison that decides whether ${CRON_BACKUP} is still current could not be MADE, so nothing has established that installing it would discard nothing — this is not a write somebody made, it is a check that did not run: ${CRON_UNMOVED_REASON}"
    return 1
  fi
  if [[ "${unmoved}" -ne 0 ]]; then
    RESUME_CRON_DIVERGED="the live crontab is not the fence's own projection of ${CRON_BACKUP}, so something has written it since the interrupted run took that snapshot — installing the snapshot would discard that write, or put back an entry somebody deliberately deleted"
    return 1
  fi
  write_crontab_for "${APP_USER}" "${backup}" || {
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
  # PREVIOUS run fenced it, which — on the rollout that introduces this protocol — was a run of a
  # script whose fence happened before the stop and whose predecessor did not take this lock. From
  # the next rollout on, the serving process participates and the lock is complete. The residual is
  # bounded by that one transition, and it is smaller than what it replaces: since o3d-p9dq the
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
      "The interrupted run had fenced the ${APP_USER} crontab and its backup at ${CRON_BACKUP} could not be restored under ${CRONTAB_LOCK_FILE}.${RESUME_CRON_DIVERGED:+ THE REASON IS NOT THE LOCK: }${RESUME_CRON_DIVERGED} Refusing to continue with the cron writers commented out: settle it by hand (compare ${CRON_BACKUP} against crontab -u ${APP_USER} -l) and re-run. Nothing has been stopped."
  fi
  release_db_connections || die \
    "A connection fence was standing over an UNTOUCHED schema and could not be released. Fix that before re-running; nothing has been stopped."
  remove_reboot_fence
  if [[ -f "${FENCE_FILE}" ]]; then
    die "${FENCE_FILE} could not be removed, so this host would still refuse to start ${APP_NAME}.service on its next boot. Remove it by hand (rm -f ${FENCE_FILE}) and re-run. Nothing has been stopped."
  fi
  REBOOT_FENCE_INSTALLED=false
  success "The interrupted arming has been undone. The existing installation was never stopped and is still serving."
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
# the one mode whose DATABASE_URL matters -- and it is the same string prisma, the drift check and the
# verification hook are handed below, because binding a string the consumers are not given would
# bind nothing. The admin credential is not given to it at all.
db_fence_migration_helper() {
  DB_FENCE_EXEC_DATABASE_URL="${MIGRATION_DATABASE_URL}" db_fence_exec_root_with_database_url "$@"
}

# AN APPLICATION-ACCOUNT STEP THAT NEEDS THE MIGRATION CONNECTION (owner decision C3). The string is
# EXPORTED inside a subshell and inherited through runuser; it is never an `env DATABASE_URL=...`
# argument, because the parent runuser's command line is readable by every local account for the
# life of the step. Outside a window MIGRATION_DATABASE_URL is the application's own DATABASE_URL.
# It runs from ${APP_DIR}, where these steps always ran.
run_as_user_db() {
  ( cd "${APP_DIR}" && export DATABASE_URL="${MIGRATION_DATABASE_URL}" && db_run_as_user_inheriting_env "${APP_USER}" "$@" )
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
      warn "server that was fenced. The migration proceeds -- refusing every such run would be an outage on"
      warn "every host with a pooler -- and the fence record will be KEPT at the end for you to end."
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
# this refusal holds the fence, leaves the record standing and does not start the application.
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
      # `release_db_connections || die`. The run then ended with the schema migrated, the
      # application stopped and CONNECT briefly restored before the exit trap re-fenced it -- the
      # exact opposite of "this does not refuse". The witness is left bound; only the record is
      # kept.
      DB_FENCE_KEEP_RECORD=1
      warn "The migration window closed on the server this run fenced -- a connection opened on the"
      warn "migration's own string could still see the witness -- but the witness never saw a backend"
      warn "carrying this run's stamp while the migration ran. Nothing here is wrong with the schema,"
      warn "and nothing is being undone. What it costs is the AUTOMATIC removal of the fence record:"
      warn "it will be KEPT at the end of this run and ${DB_FENCE_RELEASE_CMD} will ask you to end it."
      ;;
    *)
      die "THE MIGRATION WINDOW DID NOT CLOSE ON THE SERVER THIS RUN FENCED. A connection opened with the migration's own connection string, after the last thing that used it, either could not see the connection witness or could not be seen by it. TWO HISTORIES END HERE AND NOTHING CAN SEPARATE THEM: the migration was routed to another server — in which case THAT server now carries the schema change and this one does not — or the witness was lost mid-window. THE SCHEMA MAY HAVE MOVED. The application has NOT been started, the connection fence is STILL UP and its record is kept. Find out which server ${DB_FENCE_STATE} names and which one the migration reached before you release anything: ${DB_FENCE_RELEASE_CMD}"
      ;;
  esac
}

# ONE PIN BETWEEN EVERY PAIR OF CONSUMERS (o3d-secops r33, Codex HIGH 2).
#
# The argument is in full above db_fence_migration_pinned() in lib/db-fence-protected.sh. In short:
# the sampler's count is an AGGREGATE over one shared stamp, so one correctly routed connection
# certified every other consumer of the same string -- `pg_dump` could reach another cluster while
# prisma reached the fenced one and nothing could tell. A per-consumer SIGHTING cannot replace it,
# because polling is measured not to promise the observation of a 40ms connection and seven
# required sightings would refuse ordinary cutovers. So each consumer is placed by a connection
# THIS RUN opens on the consumer's own string, immediately after it, and every consumer therefore
# runs between two probes that were proved to reach the fenced instance.
#
# ${1} is what has just finished, and it is only ever used in a message.
pin_migration_window() {
  local what="$1" pin_rc=0 pin_script
  # The same early return the closing gate takes, and for the same reason: with no fence there is
  # no window to place, and the fresh-install path is the real case.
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
      # No witness. Already said once, loudly, by the opening bind; saying it again after each of
      # seven consumers would bury the one message that matters.
      ;;
    2)
      die "The connection fence is up and the migration URL carries no binding stamp, so nothing can show which server ${what} reached. THE SCHEMA MAY HAVE MOVED. The application has NOT been started, the connection fence is STILL UP and its record is kept: ${DB_FENCE_RELEASE_CMD}"
      ;;
    *)
      die "${what} DID NOT RUN AGAINST THE SERVER THIS RUN FENCED, or nothing could show that it did. A connection opened with that step's own connection string, immediately after it, either could not see the connection witness or did not carry this run's stamp — so a DNS change, a proxy, a failover or a pooler moved the migration string across that step. WHATEVER ${what} WROTE OR READ MAY BE ON ANOTHER SERVER. The application has NOT been started, the connection fence is STILL UP and its record is kept. Find out which server ${DB_FENCE_STATE} names and which one that step reached before you release anything: ${DB_FENCE_RELEASE_CMD}"
      ;;
  esac
}

# The continuous half of the drain. check-db-writers.mjs snapshots pg_stat_activity and
# closes; the migration opens its own connection afterwards with nothing holding the gap.
fence_db_connections() {
  # A RECOVERY PATH MAY NOT DEPEND ON THE THING WHOSE LOSS IT RECOVERS FROM: a box that already
  # has a root-owned copy needs nothing from the checkout to fence with.
  [[ -f "${DB_FENCE_SCRIPT}" || -f "${DB_FENCE_SCRIPT_COPY}" ]] || die \
    "Neither ${DB_FENCE_SCRIPT} nor the root-owned copy at ${DB_FENCE_SCRIPT_COPY} exists, so this run cannot hold the database closed for the migration window. A snapshot probe is not a fence. Restore the script (it ships with the app) and re-run; nothing has been migrated."
  # THE FENCE IS TOLD WHICH CONNECTION IT IS ABOUT, OR IT DOES NOT RUN (o3d-2sm1.5 r19). Reaching
  # here before the PostgreSQL section has filled these in means this run has no database of its
  # own yet, and a fence over an unnamed connection is exactly what this round removed.
  require_db_identity || die \
    "The application's database has not been set up yet in this run, so there is no host, port, role and database to tell the connection fence about. The fence is TOLD which connection it closes — it no longer works that out from the environment. Nothing has been migrated."
  # THE SAME NAMESPACE, THROUGH THE SAME WALK (o3d-secops r22, Codex CRITICAL). This used to be a
  # second, unguarded copy of the trio ensure_cutover_state_dirs() carried — `mkdir -p`, which
  # ACCEPTS a symlink-to-directory at the final component, and then a `chown` and a `chmod` that both
  # dereference. Fixing one of the two copies and leaving the other is how this class survives a
  # round, so there is one caller and no second spelling.
  ensure_cutover_state_dirs || die \
    "The connection-fence directory ${DB_FENCE_DIR} could not be created beneath ${CUTOVER_ROOT_DIR} owned by this run and writable by nobody else, so the fence about to be raised would have nowhere it could record what it revoked — and nowhere a record could be published that the application account cannot replace. NO FENCE HAS BEEN RAISED and nothing has been migrated."

  # THE ONLY FILE THIS FUNCTION RUNS IS THE ROOT-OWNED ONE (o3d-2sm1.5 r31, Codex CRITICAL).
  local rc=0 fence_script
  fence_script="$(resolve_fence_script)" || die \
    "This run has no fence script it is willing to execute (the reason is printed above), so it cannot hold the database closed for the migration window. A snapshot probe is not a fence. Nothing has been migrated."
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
      # THE MIGRATION CONNECTS AS THE MIGRATION ROLE (it was the admin until owner decision C3) AND RUNS AS THE APPLICATION ROLE (o3d-2sm1.5,
      # Codex r4 CRITICAL). This installer makes the APPLICATION role the database owner, and
      # the fence refuses when admin == app — so the only fenceable configuration here is a
      # separate SUPERUSER admin, and with the bare admin URL every table, index and sequence
      # a migration created was owned by that superuser with no grant to the application at
      # all. Invisible to the whole pipeline: prisma, the drift check and the verification
      # hook share this same admin connection and read everything perfectly.
      #
      # AND IT CARRIES A STAMP EVERY CONSUMER OF THIS STRING WILL WEAR (o3d-secops r32, Codex
      # HIGH 2 / o3d-mzcp): `application_name=ims-migration-<nonce>`. The nonce is minted here,
      # goes into the URL, and is read back OUT of the URL by the two gates below -- so what they
      # ask the witness about is by construction what prisma, the drift check, the object-access
      # check and the verification hook were handed.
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
      # Warning and falling back to the probe repeats the mistake the probe itself was:
      # anything may attach after the snapshot and write across the migration. A fence we
      # know is absent is not a degraded fence, it is no fence.
      die "THE DATABASE COULD NOT BE FENCED (exit 3): CONNECT was NOT revoked, so nothing stops a client attaching between now and the end of the migration. Refusing to migrate an EXISTING installation — the reason is printed above. Fix it (usually: the deploy admin credential must be a superuser or database-owner connection as a DIFFERENT role from DATABASE_URL, and the migration role must exist and hold nothing of its own; see docs/installation.md) and re-run. $(db_admin_credential_instruction where) Nothing has been migrated."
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

# Asked BEFORE the stop, while the existing installation is still serving and a refusal
# costs nothing. The database can only answer some of the reasons a fence is impossible (a
# superuser application role, a CONNECT arriving through role membership) and the drain step
# asks it those; the commonest reason of all — no privileged connection at all — is knowable
# from here, and paying an outage to discover an unset variable is not a trade. A FIRST
# install never reaches this: there is no existing database to hold closed.
require_fenceable_database() {
  [[ -n "${DEPLOY_ADMIN_DATABASE_URL}" ]] || die \
    "This run is a cutover — ${CUTOVER_REASON:-an existing installation was detected} — so the database must be held closed while the schema moves, but this run has no privileged connection that would survive revoking CONNECT from the application role. $(db_admin_credential_instruction absent) Nothing has been stopped and nothing has been migrated."
  [[ -f "${DB_FENCE_SCRIPT}" || -f "${DB_FENCE_SCRIPT_COPY}" ]] || die \
    "Neither ${DB_FENCE_SCRIPT} nor the root-owned copy at ${DB_FENCE_SCRIPT_COPY} exists, so the migration window cannot be fenced. Nothing has been stopped and nothing has been migrated."
  [[ -f "${DB_OBJECT_ACCESS_SCRIPT}" ]] || die \
    "${DB_OBJECT_ACCESS_SCRIPT} is missing from this checkout, so nothing would check that the application role can use what the migration creates. Nothing has been stopped and nothing has been migrated."
  require_db_identity || die \
    "The application's database has not been set up yet in this run, so there is no host, port, role and database to tell the connection fence about. The fence is TOLD which connection it closes — it no longer works that out from the environment. Nothing has been stopped and nothing has been migrated."

  # AND IT IS RUN, NOT LOOKED AT (o3d-2sm1.5, Codex r4 HIGH). This used to be `[[ -f ... ]]`,
  # which proves a file exists and nothing about whether it works — and its own dependency was
  # a devDependency while the documented manual upgrade runs `npm ci --omit=dev`, so the fence
  # died with a missing module at drain-verify, AFTER the stop. --preflight runs the same
  # imports, opens the same admin connection and asks the same questions as --fence, and
  # revokes, terminates and writes nothing.
  #
  # AND IT IS RUN FROM THE PROTECTED COPY, LIKE EVERY OTHER MODE (o3d-2sm1.5 r31). This probe
  # opens the admin connection as the application user; on an ordinary upgrade it is what
  # PUBLISHES the protected copy, so the bytes preflighted here are the bytes the fence is raised
  # with later, and the application account gets no window between the two.
  local rc=0 preflight_script
  preflight_script="$(resolve_fence_script)" || die \
    "This run has no fence script it is willing to execute (the reason is printed above), so the migration window cannot be fenced. Nothing has been stopped and nothing has been migrated."
  db_fence_exec_root "${preflight_script}" --preflight "${DB_FENCE_IDENTITY_ARGS[@]:-}" || rc=$?
  [[ "${rc}" -eq 0 ]] || die \
    "The migration window could NOT be fenced (fence preflight exit ${rc}); the reason is printed above. Refusing to migrate an EXISTING installation. Nothing has been stopped and nothing has been migrated."

  success "A connection fence is possible, and fence-db-connections.mjs proved it by asking the database."
}

release_db_connections() {
  # THE STATE FILE IS NOT ASKED WHETHER A FENCE STANDS (o3d-2sm1.5, Codex r12 HIGH).
  # This used to begin `[[ -f "${DB_FENCE_STATE}" ]] || return 0`, which is the same defect the
  # database-backed release was added to fix, one layer up: an ABSENCE treated as an ANSWER. A
  # durable revoke outlives a lost record, so on the exact failure the record-loss work exists
  # for, this reported success without asking anything, and the start step took that for a
  # released fence, removed the reboot fence and started an application with no CONNECT on its
  # own database. So the script is ALWAYS run, and the DATABASE says what is standing. Its exit
  # codes: 0 released from a record and verified; 4 no record, and the application role's own
  # CONNECT is all that could be proven; anything else, a refusal.
  # AND THE SCRIPT IT ASKS WITH IS THE PROTECTED ONE (o3d-2sm1.5 r31, Codex CRITICAL). A release
  # GRANTS CONNECT back from a record of what was revoked, as the application user and with
  # DEPLOY_ADMIN_DATABASE_URL in its environment; running the checkout's own file for that let the
  # account being released rewrite what "released" means, and report success without doing it.
  # A FIRST INSTALL RAISED NO FENCE, SO THERE IS NOTHING TO ASK ABOUT (D4 rehearsal, first install).
  # The only caller that reaches here on a first install is the start step, which used to ask
  # unconditionally: resolve_fence_script() below REFUSES on a first install by design (nothing was
  # fenced, so the helper is never executed with the admin credential), the refusal was returned as
  # a failed release, and every first install died after the migration and the seed with the unit
  # enabled and not started. The skip is keyed on the SAME flag that makes the resolver refuse -- it
  # is armed only by first_install_fence_policy(), in the one branch that never raises a fence, and
  # nothing ever clears it -- so it cannot skip a release on a run that raised one: on every
  # upgrade, adoption and recovery path the flag is false and the release below runs unchanged.
  if ${FIRST_INSTALL_NO_CREDENTIALED_FENCE}; then
    info "This run created the database itself and fenced nothing, so there is no connection fence to lift before the application starts."
    return 0
  fi
  local rc=0 fence_script
  fence_script="$(resolve_fence_script)" || { error "Cannot release the connection fence: this run has no fence script it is willing to execute (the reason is printed above), so nothing here can ask the database whether one is standing."; return 1; }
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
    # migration's own backends. The removal is withheld HERE, where the fence has just been
    # released and the challenge has just been answered, rather than by taking the witness away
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
      # `release_db_connections || die` with the schema migrated and nothing started. Measured on
      # all three entrypoints, not reasoned about.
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
    warn "an install or upgrade interrupted, audit the ACL before trusting it:"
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
  error "no CONNECT on this database and cannot start until this is undone:"
  error "  ${DB_FENCE_RELEASE_CMD}"
  error "or, by hand as a superuser, the GRANT statements recorded in ${DB_FENCE_STATE}."
  # o3d-2sm1.5 r32: see the same lines in scripts/deploy.sh. The state file is application-owned
  # by necessity, so an instruction to run what it holds has to say what it is.
  error "READ them first: that file is written by the fence AS ${APP_USER} and lives in an"
  error "application-writable directory, so it is evidence to check, not SQL to paste unseen."
  return 1
}

# RE-ESTABLISH A FENCE THE START STEP ALREADY RELEASED (o3d-2sm1.4, Codex r3 HIGH). The
# fences come down before `systemctl enable --now`, because the new build cannot serve a
# database it may not connect to; a failure there arrives at the trap with SCHEMA_TOUCHED
# still true and the fence already DOWN, and announcing a HELD fence then tells the operator
# about something that does not exist. Deliberately NOT fence_db_connections: that one dies,
# and dying inside an exit trap loses the status and the banner.
refence_db_connections() {
  ${DB_FENCE_UP} && return 0
  [[ -f "${DB_FENCE_SCRIPT}" || -f "${DB_FENCE_SCRIPT_COPY}" ]] || return 1
  [[ -n "${DEPLOY_ADMIN_DATABASE_URL}" ]] || return 1
  # No identity, no fence (o3d-2sm1.5 r19). A soft refusal — this runs inside the exit trap, and
  # aborting there would lose the status and the banner.
  require_db_identity || return 1
  # THE EXIT TRAP RUNS THE PROTECTED COPY TOO (o3d-2sm1.5 r31, Codex CRITICAL). This is the path
  # that runs when everything else has already gone wrong and nothing else is watching, which is
  # exactly where substituted code would most like to be handed the admin credential.
  local rc=0 fence_script
  fence_script="$(resolve_fence_script)" || return 1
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

# A previous cutover — this installer's, deploy.sh's or update.sh's — that failed after
# the stop leaves the marker behind, and it is the reason this unit refuses to start.
# Adopt it BEFORE anything else in the window: re-stop, re-establish and verify the
# reboot fence, confirm cron, and adopt or release the connection fence by the same rule
# the trap uses. And refuse to go on if it says a migration was attempted and this run
# would not re-run one — there is no such mode here, so this is an assertion, not a flag.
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

adopt_existing_fence() {
  [[ -f "${FENCE_FILE}" ]] || return 0
  # AND IT IS A FENCE THIS RUN MAY BELIEVE (o3d-secops r20, Codex CRITICAL). Existence is not
  # provenance: every line below is acted on, so a marker that is not a regular file owned by this
  # run inside a directory only this run can write is refused rather than read.
  fence_marker_is_trustworthy || die "${FENCE_MARKER_REFUSAL} Refusing to adopt it as a cutover fence. Nothing has been stopped and nothing has been migrated: read ${FENCE_FILE} by hand, decide what the interrupted run actually did, remove it, and re-run."

  # WHAT PHASE DID THE RUN THAT LEFT THIS ACTUALLY REACH? (o3d-2sm1.5, Codex r8 HIGH)
  #
  # Adoption used to take the marker's mere EXISTENCE as proof that the existing installation
  # had been stopped: it raised FENCE_ARMED and immediately stopped the unit. But the marker
  # is written during ARMING, before the first stop — so a SIGKILL, an OOM kill or a power cut
  # between install_reboot_fence() and that stop left a healthy installation running against
  # an untouched schema, and THIS run then stopped it, for the whole length of a build, to
  # recover from a failure that had cost nothing.
  #
  # Three things must hold before that is treated as a resumable arming, and all three are
  # cheap: the marker says the phase was `arming`, it says the schema was never touched, and
  # the installation is still active right now. Any of them false and the run falls through
  # to the ordinary adoption below, which stops and re-fences exactly as before.
  local adopted_phase=stopping adopted_schema_touched=false
  adopted_phase="$(marker_phase)"
  if grep -qE '^schema_touched=true$' "${FENCE_FILE}" 2>/dev/null; then
    adopted_schema_touched=true
  fi
  # AN INCOMPLETE MARKER IS NOT A MARKER SAYING `false` (o3d-2sm1.5, Codex r9 HIGH).
  #
  # An unrecognised `phase=` was already read conservatively as `stopping`, but the schema
  # flag was read INDEPENDENTLY and defaulted to `false` when the line was missing — so a
  # marker truncated by the old in-place writer was adopted as "stopped, migrated nothing",
  # and the connection fence was RELEASED over a schema that may be half applied. Missing is
  # not false. It is unknown, and unknown is read the expensive way.
  if ! marker_is_complete; then
    warn "${FENCE_FILE} does not end with marker_complete=1, so it was never published in one"
    warn "piece: it is truncated, or was written by a version of this script older than the"
    warn "sentinel. Reading it the SAFE way — the schema may have moved. This run re-migrates,"
    warn "re-checks drift and re-verifies before anything gets CONNECT back."
    adopted_schema_touched=true
  fi
  if [[ "${adopted_phase}" == "arming" ]] && ! ${adopted_schema_touched} && predecessor_is_active; then
    warn "Adopting an INTERRUPTED ARMING — a previous run was killed before it stopped anything:"
    sed 's/^/         /' "${FENCE_FILE}"
    warn "The marker says phase=arming and schema_touched=false, and ${RESUME_EVIDENCE}."
    warn "Nothing was stopped, so nothing is recovered by stopping it now. This run undoes the"
    warn "reversible state that run had created and RESUMES from here, before the build, with"
    warn "the existing installation still serving the schema it was built against."
    resume_from_interrupted_arming
    return 0
  fi

  warn "Adopting an existing cutover fence — a previous run stopped here:"
  sed 's/^/         /' "${FENCE_FILE}"
  FENCE_ARMED=true
  # Read ONCE, above, and read conservatively there: a second independent grep is how the
  # missing-line-means-false defect got in. (`if`, not `&&`: under errexit a bare
  # `$flag && VAR=true` exits the script the moment the flag is false.)
  if ${adopted_schema_touched}; then
    SCHEMA_TOUCHED=true
  fi
  systemctl stop "${APP_NAME}.service" >/dev/null 2>&1 || true
  install_reboot_fence "adopted by install.sh at $(date -Iseconds)" \
    || die "Could not re-establish the reboot fence. Refusing to continue: a reboot could start the old version against a migrated schema."
  if [[ -f "${CRON_BACKUP}" ]]; then
    CRON_FENCED=true
    fence_cron
  fi
  if ${SCHEMA_TOUCHED}; then
    # HELD, not released: the previous run had started migrating, so the schema is in an
    # unknown state and the application must not reach it. This run re-migrates,
    # re-checks drift and re-verifies before anything gets CONNECT back.
    if [[ -f "${DB_FENCE_STATE}" ]]; then
      [[ -n "${DEPLOY_ADMIN_DATABASE_URL}" ]] || die \
        "A connection fence is standing (${DB_FENCE_STATE}) but this run has no admin credential, so it has no connection that survives it. $(db_admin_credential_instruction absent) Or release the fence by hand: ${DB_FENCE_RELEASE_CMD}"
      warn "The previous run had already started migrating: HOLDING the connection fence."
      fence_db_connections
      # Non-empty, not "equal to the admin URL": the migration URL is the admin URL with
      # `options=-c role=<app role>` merged in, so an equality test would fail on every
      # successful re-fence (o3d-2sm1.5).
      { ${DB_FENCE_UP} && [[ -n "${MIGRATION_DATABASE_URL}" ]]; } || die \
        "The standing connection fence could not be re-established, so this run has no privileged connection to recover through. $(db_admin_credential_instruction where)"
    else
      # AN ABSENT FILE IS NOT PROOF THAT NO PREVIOUS FENCE STANDS (o3d-2sm1.5, Codex r12 HIGH).
      # This branch did not exist: a missing record meant the adoption silently assumed there
      # had never been a fence. A durable revoke outlives its record, and we only reach here
      # because the marker says the previous run HAD REACHED THE MIGRATION — so a fence
      # certainly existed. Ask the database: with no record --release grants nothing and
      # restores nothing, it only reads, and it refuses when the application role is locked out.
      local absent_rc=0
      release_db_connections || absent_rc=$?
      [[ "${absent_rc}" -eq 0 ]] || die \
        "The previous run had already started migrating, so it had fenced the database — and the record of that fence at ${DB_FENCE_STATE} is gone while the database says the fence has NOT been undone: the application role has no CONNECT. Nothing here can reconstruct which grantees it revoked. Restore CONNECT by hand as a superuser, check pg_database.datacl for every other grantee that lost it, and re-run. Nothing has been migrated by this run."
      warn "The previous run had reached the migration, so it had raised a connection fence — and"
      warn "no record of it survives at ${DB_FENCE_STATE}. The database confirms only that the"
      warn "application role can connect, so this recovery goes on through the application role."
      warn "Audit pg_database.datacl for any OTHER grantee that fence may still be holding out."
    fi
  else
    release_db_connections \
      || die "A connection fence from the previous run could not be released; fix that before re-running."
  fi
  warn "Fence adopted. Continuing: every step below is idempotent."
}

# Put the crontab back from the backup THIS run took, whatever fence_cron managed to do with
# it. The authority is the backup file rather than CRON_FENCED: that flag is raised only once
# `crontab` has returned 0, so a run that rewrote the crontab and then failed — or failed
# halfway through rewriting it — would otherwise restore nothing. An ADOPTED backup is left
# alone: it belongs to a previous run's fence, which is still standing.
restore_cron_from_backup() {
  ${CRON_BACKUP_CREATED} || return 0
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
  # trap calls it through unwind_arming() with the predecessor untouched. A conflict is a FAILURE
  # here rather than a skip — the caller prints the by-hand command — because a silent skip leaves
  # a fenced crontab behind while reporting that everything was undone.
  with_crontab_lock restore_cron_from_backup_locked || return 1
  return 0
}

# THE SAME BLIND RESTORE, ON THE UNWIND PATH (o3d-p9dq, Codex r27 HIGH #1, "deploy and update
# contain the same blind restore"). This one runs from the exit trap, where something may well be
# serving — so it is routed through the identical plan rather than being the one restore that
# still overwrites a committed save. A divergence it cannot merge is reported as a failure and the
# caller prints the by-hand command, which is what it already did for a lock it could not take.
restore_cron_from_backup_locked() {
  local current backup
  read_crontab_for "${APP_USER}" || {
    warn "The ${APP_USER} crontab could not be read, so it will not be restored from ${CRON_BACKUP}: ${CRONTAB_READ_REASON}"
    return 1
  }
  current="${CRONTAB_READ_TEXT}"
  backup="$(cat "${CRON_BACKUP}" 2>/dev/null)" || return 1
  plan_crontab_unfence "${backup}" "${current}" || {
    warn "The ${APP_USER} crontab will not be restored from ${CRON_BACKUP}: ${CRON_UNFENCE_REASON}"
    return 1
  }
  write_crontab_for "${APP_USER}" "${CRON_UNFENCE_TEXT}" || {
    warn "The ${APP_USER} crontab could not be restored from ${CRON_BACKUP}: ${CRONTAB_WRITE_REASON}"
    return 1
  }
  rm -f "${CRON_BACKUP}"
  CRON_FENCED=false
  CRON_BACKUP_CREATED=false
  success "The ${APP_USER} crontab is back exactly as it was."
  return 0
}

# UNDO THE ARMING PHASE. Called only from the pre-stop branch of the exit trap, where the
# existing installation is still up and the schema has not moved: the correct outcome is that
# the box looks exactly as it did before this run started. It stops nothing and touches only
# state THIS run created — rollback_reboot_fence_install() removes the drop-in this process
# wrote and, because FENCE_ARMED is false here, the marker too, unless it was already there.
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
  if ${unwound}; then
    success "Every change this run had made has been undone; nothing was stopped."
  fi
}

# The failure path, and it NEVER restarts what it stopped. A "rollback" that brings the
# old version back up against a migrated schema is the window this order exists to close,
# so the correct state after a post-stop failure is DOWN — and fenced against a reboot.
on_cutover_exit() {
  local status=$?

  # THE POINT OF NO RETURN (o3d-2sm1.5, Codex r4 HIGH). Past the health check the new build is
  # serving and every gate has passed; the rest of this installer is nginx, hardening, log
  # rotation and cron. A failure there must not stop the service, re-fence it and re-revoke
  # CONNECT — that turns a cleanup fault into an outage plus a database lockout on an install
  # that had already succeeded.
  if ${PAST_POINT_OF_NO_RETURN}; then
    echo ""
    warn "=========================================================================="
    warn " THE APPLICATION IS UP — a step AFTER the health check failed"
    warn "=========================================================================="
    warn "  failed step : ${CUTOVER_STEP}"
    warn "  exit status : ${status}"
    warn "  service     : RUNNING and answering its health check. It is NOT being stopped."
    if ${CRON_FENCED}; then
      warn "  cron        : may still be FENCED. Restore it by hand:"
      warn "                  crontab -u ${APP_USER} ${CRON_BACKUP}"
    fi
    if [[ -f "${FENCE_FILE}" ]]; then
      warn "  marker      : ${FENCE_FILE} still exists and would refuse the next boot."
      warn "                Remove it once you are happy: rm -f ${FENCE_FILE}"
    fi
    exit "${status}"
  fi

  # A FAILURE BEFORE THE STOP IS NOT AN OUTAGE, AND MUST NOT BE TURNED INTO ONE
  # (o3d-2sm1.5, Codex r7 HIGH). FENCE_ARMED used to be raised before `fence_cron`, so every
  # way cron management can fail reached the banner below — which leaves the service stopped,
  # keeps the reboot fence and demands a recovery, on a host whose schema had not moved and
  # whose installation was still serving. Nothing has been asked to stop yet, so the only
  # correct action is to put back what this run changed and leave the service alone.
  if ! ${FENCE_ARMED} && ${CUTOVER_ARMING}; then
    echo ""
    warn "=========================================================================="
    warn " INSTALL FAILED BEFORE THE STOP — THE EXISTING INSTALLATION IS STILL UP"
    warn "=========================================================================="
    warn "  failed step : ${CUTOVER_STEP}"
    warn "  exit status : ${status}"
    warn "  service     : UNTOUCHED. Nothing was stopped, so nothing needs starting."
    warn "  schema      : untouched — the migration was never invoked."
    warn "  database    : never fenced; the application still has CONNECT."
    # AND IF THIS RUN DID CHANGE A CREDENTIAL, THE BANNER SAYS SO (o3d-2sm1.5 r37, Codex HIGH).
    # NOTHING REACHES HERE AFTER A CREDENTIAL CHANGE ANY MORE (o3d-2sm1.5 r38, Codex HIGH). r37
    # left the rotation on this side of the stop and printed a paragraph here explaining what the
    # operator now had to reconcile. The rotation has moved past the stop and the fence, so this
    # banner — which is the REVERSIBLE path, the one that says "nothing has to be recovered
    # first" — can say the credential is untouched and be telling the truth.
    #
    # THE CHECK IS KEPT AND INVERTED, because "always false" is exactly the kind of claim this
    # branch keeps discovering was quietly no longer true. If a later edit ever moves an ALTER
    # back in front of the stop, this says so in the failure banner instead of the operator
    # finding out from their application's logs.
    #
    # DEFAULTED, BECAUSE THIS IS A TRAP. Every variable an exit handler reads has to survive being
    # read before the assignment that sets it: the whole point of the handler is that it runs on
    # paths the straight-line code never reached. Under `set -u` an unset name here would abort
    # the trap mid-banner and skip unwind_arming() below — the cleanup, not just the message.
    if ${DB_ROLE_CREDENTIALS_ROTATED:-false}; then
      warn "  credentials : ORDERING DEFECT — the password of the PRE-EXISTING role ${DB_USER:-<none>} was"
      warn "                changed BEFORE anything was stopped. It should not be possible to reach"
      warn "                this banner in that state: the rotation belongs inside the stopped,"
      warn "                fenced window. The application's environment file and the database"
      warn "                agree, so this host is consistent, but any OTHER client still using the"
      warn "                previous password for that role needs the new one, and the predecessor"
      warn "                this run left running may already have lost its reconnect."
    else
      warn "  credentials : UNCHANGED. No database password was rotated: a rotation, when one is"
      warn "                asked for at all, happens only after the stop and behind the connection"
      warn "                fence, so the predecessor still running here holds a credential that"
      warn "                works and its environment file still names it."
    fi
    unwind_arming
    warn "  Fix the cause and re-run. Nothing has to be recovered first."
    exit "${status}"
  fi

  ${FENCE_ARMED} || exit "${status}"

  echo ""
  error "=========================================================================="
  error " INSTALL FAILED AFTER THE STOP — THE OLD VERSION IS NOT BEING RESTARTED"
  error "=========================================================================="
  error "  failed step : ${CUTOVER_STEP}"
  error "  exit status : ${status}"
  if ${SCHEMA_TOUCHED}; then
    error "  schema      : a migration was RUNNING; the database may be MIGRATED or"
    error "                half-migrated while nothing is serving. That is the intended"
    error "                safe state; what the connection fence is doing about it is"
    error "                stated below, once this run has finished making it true."
  else
    error "  schema      : untouched — this run stopped before the migration was invoked."
  fi
  if ${REBOOT_FENCE_INSTALLED}; then
    error "  service     : STOPPED, and fenced by ${FENCE_DROPIN_FILE} so a reboot"
    error "                cannot start it either while ${FENCE_FILE} exists."
  else
    # Printed unconditionally once, describing a drop-in that may never have been installed
    # (o3d-2sm1.5, Codex r4 HIGH). The re-install below corrects this line.
    error "  service     : STOPPED, and there is NO verified reboot fence: this host may"
    error "                start it again on its next boot. The re-install below says"
    error "                whether that could be put right."
  fi
  error "  cron        : ${APP_USER} entries left FENCED (commented out)."
  # AND WHETHER THE CREDENTIAL MOVED (o3d-2sm1.5 r38, Codex HIGH). This is the path where a
  # rotation CAN have happened — it is performed after the stop, behind the fence — so the
  # operator is told, here, that the role's password is no longer the one anything else on this
  # server is using. Defaulted for the same `set -u` reason as the banner above.
  if ${DB_ROLE_CREDENTIALS_ROTATED:-false}; then
    error "  credentials : the password of the PRE-EXISTING role ${DB_USER:-<none>} WAS ROTATED inside"
    error "                this window, and ${APP_DIR:-<app dir>}/.env names the new one, so those"
    error "                two agree. ALTER USER is cluster-wide: any OTHER client on this server"
    error "                authenticating as that role, against ANY database, needs the new"
    error "                password. Re-running this installer with the same value changes nothing"
    error "                further."
  else
    error "  credentials : UNCHANGED — no database password was rotated by this run."
  fi
  error "  Do NOT start ${APP_NAME}.service by hand. Fix the cause and re-run this"
  error "  installer, scripts/update.sh or scripts/deploy.sh — all three read this fence"
  error "  from the same place (${FENCE_FILE}) and adopt it."

  systemctl stop "${APP_NAME}.service" >/dev/null 2>&1 || true
  # AND THE BINDING COMES OFF, ALWAYS (o3d-2sm1.5 r23). The environment snapshot pins
  # DATABASE_URL over ${APP_DIR}/.env for as long as its drop-in is loaded, and it is only ever
  # right for the run that published it. Left standing after a failure it would silently override
  # a later, legitimate edit of the file — and the operator's first move after reading this
  # banner is usually to edit that file.
  remove_db_identity_snapshot
  install_reboot_fence "install failed at ${CUTOVER_STEP}" >/dev/null 2>&1 \
    || error "THE REBOOT FENCE IS NOT IN PLACE. This host may start the old version against a migrated schema on its next boot. Stop it by hand."
  # "HELD" IS A CLAIM, SO IT IS MADE TRUE BEFORE IT IS PRINTED (Codex r3 HIGH). The start
  # step releases the fence before `systemctl enable --now`, so a failure there arrives with
  # SCHEMA_TOUCHED true and the fence already DOWN. Re-establish it — the service has just
  # been re-stopped above — and then say which of the two actually happened.
  if ${SCHEMA_TOUCHED}; then
    if ! ${DB_FENCE_UP}; then
      warn "The connection fence had already been released for the start; re-establishing it."
      refence_db_connections || true
    fi
    if ${DB_FENCE_UP}; then
      error "  THE CONNECTION FENCE IS DELIBERATELY LEFT UP. Release it only once you know"
      error "  the schema is sound:  ${DB_FENCE_RELEASE_CMD}"
    else
      error "  THE CONNECTION FENCE IS NOT IN PLACE, AND THE SCHEMA MAY HAVE MOVED. This run"
      error "  released it in order to start the application and could not put it back, so the"
      error "  application role CAN connect to a database whose schema is in an unknown state."
      error "  The only thing keeping it off is that ${APP_NAME}.service is stopped and fenced"
      error "  against a reboot. Do NOT start it. Close the database by hand, or re-run this"
      error "  installer, which re-establishes the fence before it migrates:"
      error "    ${DB_FENCE_REFENCE_CMD}"
    fi
  else
    release_db_connections || true
  fi
  # LAST, so the marker records the fence state that is true when this process exits rather
  # than the one that was true before the re-fence was attempted.
  write_cutover_marker "install failed at ${CUTOVER_STEP}" "${status}" || true
  exit "${status}"
}

NON_INTERACTIVE=false
[[ "${1:-}" == "--non-interactive" ]] && NON_INTERACTIVE=true

# ---------------------------------------------------------------------------
# Helper: prompt with default
# ---------------------------------------------------------------------------
# A fifth argument overrides what is DISPLAYED as the default, without changing what
# Enter selects. Defaults are now recovered from an existing .env (see below), and a
# recovered credential must not be echoed to the terminal or into a typescript of the
# install just because it is the default.
#
# The assignment is `printf -v`, not `eval`. `eval` re-parsed the default and the
# operator's own keystrokes as shell source, so a preserved value containing a quote,
# a `$` or a backtick was either mangled or executed — which is the same "stored as
# one byte sequence, used as another" failure this issue is about, in the one place
# that would run it.
prompt() {
  local varname="$1" question="$2" default="$3" secret="${4:-}" shown current
  shown="${default}"
  [[ $# -lt 5 ]] || shown="$5"
  if $NON_INTERACTIVE; then
    current="${!varname-}"
    printf -v "$varname" '%s' "${current:-${default}}"
    return
  fi
  if [[ "$secret" == "secret" ]]; then
    read -r -s -p "$(echo -e "${BOLD}${question}${RESET} [${shown}]: ")" input
    echo ""
  else
    read -r -p "$(echo -e "${BOLD}${question}${RESET} [${shown}]: ")" input
  fi
  printf -v "$varname" '%s' "${input:-${default}}"
}

prompt_yn() {
  local varname="$1" question="$2" default="${3:-y}" current
  if $NON_INTERACTIVE; then
    current="${!varname-}"
    printf -v "$varname" '%s' "${current:-${default}}"
    return
  fi
  local options="[Y/n]"; [[ "$default" == "n" ]] && options="[y/N]"
  read -r -p "$(echo -e "${BOLD}${question}${RESET} ${options}: ")" input
  input="${input:-$default}"
  printf -v "$varname" '%s' "${input,,}"
}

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

# ---------------------------------------------------------------------------
# 1. Pre-flight checks
# ---------------------------------------------------------------------------
header "Pre-flight checks"

[[ $EUID -ne 0 ]] && die "This script must be run as root. Try: sudo bash install.sh"

# THE THREE ROOTS, BEFORE ANY OTHER STATEMENT IN THE RUN (o3d-secops r7, Codex CRITICAL).
#
# This is the first line after the privilege check for a reason: every root-side operation this
# script performs on these three names comes after it, and there is no statement before it that
# resolves any of them. In run order, what it now precedes is
#
#   load_existing_env "${APP_DIR}/.env"                 the first read of any of the three
#   useradd --home-dir "${APP_DIR}" --create-home       creates ${APP_DIR}
#   enter_service_root "${DATA_DIR}" / "${LOG_DIR}"     section 8's own roots
#   mkdir_service_subdir / enter_service_subdir         the walk beneath ${DATA_DIR}/${APP_DIR}
#   migrate_uploads                                     moves the uploads into ${DATA_DIR}
#   find "${DATA_DIR}" ... -exec chown -h               the recursive chown of the state root
#   the ownership change under ${LOG_DIR}               made of `.` inside a re-proved root
#   prepare_crontab_lock                                the root-owned lock under /etc/ims-cutover-state
#   mkdir_service_subdir "${DATA_DIR}" 077 …            the deploy key directory
#   git clone / git fetch / rsync -a --delete           into ${APP_DIR}
#   copy_tree_into_new_dir … "${APP_DIR}/.git"          and its git metadata
#   chown -R … "${APP_DIR}"                             the recursive chown of the app root
#   publish_durable_file "${APP_DIR}/.env"              and every later publication
#   fence_cron -> mkdir -p "${DATA_DIR}" + CRON_BACKUP  the crontab fence and its backup
#   the migration, the seed, the unit and the service   everything downstream of all of it
#
# ${LOG_DIR} is in the list because `chown -R` DEREFERENCES its operand: a link at /var/log/<app>
# hands the whole of whatever it points at to ${APP_USER}, recursively.
#
# AND THE GATE IS NOT THE WHOLE ANSWER FOR ${LOG_DIR}. It is a snapshot, and /var/log is
# group-writable and not sticky on Ubuntu, so the `syslog` account can RENAME the root after this
# line has passed on it — no symlink involved, and nothing a snapshot can see. enter_service_root()
# is the other half: section 8 creates, re-proves and ENTERS the root, and changes ownership of `.`.
require_real_service_root "${APP_DIR}"  "the application directory"
require_real_service_root "${DATA_DIR}" "the state directory"
require_real_service_root "${LOG_DIR}"  "the log directory"

# THE ADMIN CREDENTIAL IS ROOT'S AND IS NEVER READ FROM ${APP_DIR}/.env (owner decision C3). Loaded here, after the
# privilege check and the three root gates and before anything in the run acts on a root or stops anything:
# db_admin_credential_load() takes the invocation first and ${DB_ADMIN_CREDENTIAL_FILE} second,
# REFUSES a copy of it left in the application's .env (naming the file to move it to, never using
# the value) and un-exports the variable, so a value typed on `sudo env DEPLOY_ADMIN_DATABASE_URL=...`
# is not inherited by every command this run starts as ${APP_USER}.
db_admin_credential_load "${APP_DIR}/.env" || die "The deploy admin credential could not be established (the reason is printed above). Nothing has been stopped and nothing has been changed."

if [[ -f /etc/os-release ]]; then
  . /etc/os-release
  OS_ID="${ID}"
  # Recorded for the install transcript; the version is not branched on, only the id is.
  # shellcheck disable=SC2034
  OS_VERSION="${VERSION_ID}"
  info "Detected OS: ${PRETTY_NAME}"
  case "${OS_ID}" in
    debian|ubuntu) ;;
    *) warn "Untested OS '${OS_ID}'. Proceeding anyway — results may vary." ;;
  esac
else
  die "Cannot detect OS. /etc/os-release not found."
fi

if command -v curl >/dev/null 2>&1; then
  if ! curl -fsS --max-time 5 https://deb.nodesource.com > /dev/null 2>&1; then
    die "No internet connectivity. This installer requires internet access."
  fi
elif command -v wget >/dev/null 2>&1; then
  if ! wget -q --spider --timeout=5 https://deb.nodesource.com; then
    die "No internet connectivity. This installer requires internet access."
  fi
else
  warn "Neither curl nor wget is installed yet; skipping network pre-flight probe."
fi

# The build's heap ceiling is validated HERE, before any package, account or directory is touched,
# because a malformed override found at the build step would be found after all of those.
BUILD_NODE_OPTIONS="$(build_node_options)" || die "Nothing has been changed."

success "Pre-flight checks passed."

# ---------------------------------------------------------------------------
# 2. Collect configuration
# ---------------------------------------------------------------------------
header "Configuration"

# Running the installer a SECOND time must not undo the first run (o3d-tsc0). Every
# preserved prompt below defaults to what the previous run committed to
# ${APP_DIR}/.env, so accepting the defaults on an upgrade re-writes the same values
# rather than the factory ones. Before this, a re-run replaced a working REDIS_URL
# with `redis://localhost:6379`, dropped the password, and minted a fresh
# AUTH_SECRET, CRON_SECRET and SETTINGS_ENCRYPTION_KEY. That is a worse failure than
# a bad first install: the operator has no reason to suspect the installer, the
# Redis half fails CLOSED so it reads as "nobody can sign in", and a re-minted
# SETTINGS_ENCRYPTION_KEY makes every encrypted Setting already in the database
# permanently undecryptable.
load_existing_env "${APP_DIR}/.env"

# A FILE THIS RUN CANNOT REPRODUCE IS NOT REWRITTEN. The rewrite carries every key across, so a line
# it cannot read as KEY=VALUE (or a quoted value that never closes) would be silently lost; stopping
# here, before a package, account, directory or file has been touched, costs a re-run.
if ((${#EXISTING_ENV_UNCLASSIFIED[@]} > 0)); then
  die "${APP_DIR}/.env has ${#EXISTING_ENV_UNCLASSIFIED[@]} line(s) this installer cannot carry across to the file it is about to write (line numbers: ${EXISTING_ENV_UNCLASSIFIED[*]}): not KEY=VALUE, or a quoted value that is never closed. Rewrite them as KEY=VALUE (a quoted value may span lines if it closes), or remove them, and re-run. Nothing has been changed."
fi

# A password too short to screen preserved settings against ends the run here, before anything is changed.
env_admin_password_decoded
if [[ -n "${ENV_ADMIN_PASSWORD_DECODED}" && ${#ENV_ADMIN_PASSWORD_DECODED} -lt ${ENV_ADMIN_PASSWORD_MIN_LENGTH} ]]; then
  env_unowned_existing_keys
  if ((${#ENV_UNOWNED_EXISTING_KEYS[@]} > 0)); then
    die "${APP_DIR}/.env holds ${#ENV_UNOWNED_EXISTING_KEYS[@]} setting(s) this installer does not set, and ${ENV_ADMIN_PASSWORD_TOO_SHORT_MESSAGE} Nothing has been changed."
  fi
fi

# A SECURITY SETTING THAT CANNOT BE CARRIED ENDS THE RUN HERE, before anything is changed: dropping it would
# loosen a control without a word.
for _sec_key in "${ENV_PRESERVE_SECURITY_KEYS[@]}"; do
  if [[ -n "${EXISTING_ENV[${_sec_key}]+x}" ]] && ! env_preserve_decision "${_sec_key}" "${EXISTING_ENV[${_sec_key}]}"; then
    die "${APP_DIR}/.env: ${_sec_key} ${ENV_SECURITY_KEY_UNCARRIABLE_MESSAGE}"
  fi
done
unset _sec_key

# THE INVOICE PDF DIRECTORY IS WHERE THE PREVIOUS RUN PUT IT. The default assigned among the other
# path defaults is only the answer for a host with no .env: a re-run that rewrote .env with that
# default would silently repoint a live installation away from the PDFs it has already stored.
INVOICE_PDF_STORAGE_DIR="$(existing_env INVOICE_PDF_STORAGE_DIR "${INVOICE_PDF_STORAGE_DIR}")"
[[ "${INVOICE_PDF_STORAGE_DIR}" == /* && "${INVOICE_PDF_STORAGE_DIR}" != *"/../"* && "${INVOICE_PDF_STORAGE_DIR}" != */.. ]] || die \
  "INVOICE_PDF_STORAGE_DIR in ${APP_DIR}/.env is '${INVOICE_PDF_STORAGE_DIR}', which is not an absolute path without '..' components. Correct it (or remove the line to use the default under ${DATA_DIR}) and re-run. Nothing has been changed."
adopt_legacy_invoice_pdf_dir

echo -e "${YELLOW}Please provide the following configuration values."
echo -e "Press Enter to accept the default shown in brackets.${RESET}"
if (( ${#EXISTING_ENV[@]} > 0 )); then
  echo -e "${YELLOW}An existing ${APP_DIR}/.env was found — its values are the defaults.${RESET}"
fi
echo ""

# App source
prompt_yn INSTALL_FROM_GIT "Clone app from a git repository?" "y"
if [[ "$INSTALL_FROM_GIT" == "y" ]]; then
  prompt GIT_REPO_URL  "Git repository URL" "https://github.com/yourorg/one-two-inventory.git"
  prompt GIT_BRANCH    "Branch to deploy"   "main"
else
  prompt LOCAL_SOURCE_DIR "Path to local app directory (will be copied)" "/root/ims/onetwoinventory"
fi
# THE SOURCE, THE TARGETS AND THE RUNNING TREE MUST BE DISJOINT. THAT IS ASKED AT THE GUARDED OPERATIONS
# BELOW, WHICH IS WHAT CARRIES THE PROPERTY, AND — EARLY, SO NOTHING HAS BEEN CHANGED WHEN AN OPERATOR
# HEARS ABOUT IT — HERE (o3d-z5be r6/r9/r10, Codex HIGH 2, review LOW 4). Section 9 copies
# LOCAL_SOURCE_DIR into ${APP_DIR} and then `chown -R`s ${APP_DIR} to ${APP_USER}; sections 8 and 9
# recursively change the ownership of ${DATA_DIR} and ${LOG_DIR} too. Nothing prevented the release
# being executed from already being ${APP_DIR}, and then that `chown` handed this script's own inode to
# the application account while bash was still reading it. privileged_trees_disjoint() and
# privileged_spare_running_tree() compare by device and inode along the walk a recursive operation
# makes, so neither a symbolic link nor a bind mount can make two overlapping trees look separate.
#
# WHAT THESE THREE CALLS ARE, SAID EXACTLY (o3d-z5be r8, review HIGH 2). They are an EARLY REFUSAL, not
# the thing that carries the property. What carries it is the check made IMMEDIATELY BEFORE each
# tree-wide operation, in all three entrypoints, which the census in
# tests/scripts/privileged-helper-set.test.ts keeps in place for the shapes it knows. These calls run
# before a package is installed and before ${APP_USER} exists, so an operator hears about an overlapping
# tree while nothing has been changed — and on a FIRST INSTALL ${APP_DIR}, ${DATA_DIR} and ${LOG_DIR} do
# not exist yet, so what they can compare against is the nearest existing ancestor (`/opt`, `/var/lib`,
# `/var/log`). That is a weaker statement than the one made later against the real, populated tree, and
# it is why these are described as an early refusal rather than as the guarantee.
if [[ "$INSTALL_FROM_GIT" != "y" ]]; then
  privileged_trees_disjoint "${LOCAL_SOURCE_DIR}" "${APP_DIR}" "the local source directory" "the application directory" || die \
    "LOCAL_SOURCE_DIR must be a directory OUTSIDE ${APP_DIR}, and ${APP_DIR} must not be inside it: ${IMS_DRIVER_OVERLAP_REASON}. Copying a tree into itself, or into a tree that contains it, and then handing the result to ${APP_USER} is refused. Nothing has been changed."
fi
# THE THREE ROOTS ARE NAMED, NOT PACKED INTO ONE STRING (o3d-z5be r7, review LOW 8). The first form
# carried "<path>|<description>" and split on `|`, so a path containing that byte would have been
# silently truncated to its first component and the guard would have asked about the wrong directory.
# The names are indirected and the description comes from a `case`, so no value is parsed.
for IMS_OVERLAP_NAME in APP_DIR DATA_DIR LOG_DIR; do
  case "${IMS_OVERLAP_NAME}" in
    APP_DIR)  IMS_OVERLAP_WHAT="the application directory" ;;
    DATA_DIR) IMS_OVERLAP_WHAT="the state directory" ;;
    LOG_DIR)  IMS_OVERLAP_WHAT="the log directory" ;;
  esac
  privileged_spare_running_tree "${!IMS_OVERLAP_NAME}" "${IMS_OVERLAP_WHAT}" || die "${IMS_DRIVER_OVERLAP_REASON} Nothing has been changed."
done
unset IMS_OVERLAP_NAME IMS_OVERLAP_WHAT
prompt_yn GIT_DEPLOY_KEY_ENABLED "Configure a per-instance GitHub deploy key for private repo updates?" "n"
if [[ "${GIT_DEPLOY_KEY_ENABLED}" == "y" ]]; then
  if [[ "${INSTALL_FROM_GIT}" != "y" ]]; then
    prompt GIT_REPO_URL "Git repository URL for future updates" "git@github.com:yourorg/one-two-inventory.git"
    prompt GIT_BRANCH "Branch for future updates" "main"
  fi
  git_repo_uses_ssh "${GIT_REPO_URL}" || die "GIT_REPO_URL must use the GitHub SSH form when GIT_DEPLOY_KEY_ENABLED=y."
  prompt GITHUB_DEPLOY_KEY_TOKEN "GitHub token with deploy-key admin access" "" "secret"
  DEFAULT_REPO_REF="$(derive_github_repo_ref "${GIT_REPO_URL:-}")"
  prompt GITHUB_REPO_OWNER "GitHub repo owner/org" "${DEFAULT_REPO_REF%%/*}"
  prompt GITHUB_REPO_NAME "GitHub repo name" "${DEFAULT_REPO_REF##*/}"
  prompt GITHUB_DEPLOY_KEY_TITLE "Deploy key title" "$(hostname -s)-${APP_NAME}"
fi

echo ""
info "--- Application ---"
# A re-run's defaults are what the installed .env already says: the public URL's host and the port.
# Defaulting to the factory values would repoint a live installation on the first Enter.
EXISTING_APP_DOMAIN="$(existing_env NEXT_PUBLIC_APP_URL)"
EXISTING_APP_DOMAIN="${EXISTING_APP_DOMAIN#*://}"
EXISTING_APP_DOMAIN="${EXISTING_APP_DOMAIN%%/*}"
prompt APP_DOMAIN      "Domain name (e.g. ims.yourdomain.com)" "${EXISTING_APP_DOMAIN:-ims.localhost}"
prompt APP_PORT        "Internal port the app listens on"       "$(existing_env APP_PORT 3000)"
# The same shape check update.sh applies to the value it reads back out of .env (o3d-2sm1.5 r26,
# Codex HIGH). Here it is not a parsing question — the value came from a prompt or, under
# --non-interactive, from the invocation's own environment — but it lands in exactly the same
# places: `next start -p ${APP_PORT}` in the unit, the nginx upstream, the crontab base URL and
# the health URL this script polls before declaring the install irreversible. Refusing at the
# prompt costs a re-run; refusing later costs a half-installed host.
valid_tcp_port "${APP_PORT}" || die "APP_PORT must be a decimal TCP port in 1-65535, not '${APP_PORT}'. It is written into the systemd unit's \`next start -p\`, the nginx upstream, the cron base URL and the health check this installer polls."
prompt_yn INSTALL_SSHD "Install OpenSSH server on this system?" "n"
if [[ "$INSTALL_SSHD" == "y" ]]; then
  prompt SSH_AUTHORIZED_KEY "Authorized SSH public key for root login (leave blank to skip key install)" ""
fi
prompt DEFAULT_ADMIN_NAME "Default admin name (leave blank to skip auto-create)" ""
prompt DEFAULT_ADMIN_EMAIL "Default admin email (leave blank to skip auto-create)" ""
if [[ -n "${DEFAULT_ADMIN_EMAIL}" ]]; then
  prompt DEFAULT_ADMIN_PASSWORD "Default admin password" "$(openssl rand -base64 18 | tr -d '\n' | cut -c1-20)" "secret"
  prompt NOTIFICATION_EMAIL "Email address to receive the login details" "${DEFAULT_ADMIN_EMAIL}"
else
  # No default administrator was asked for. The bootstrap below still runs (it also seeds the
  # public URL, SMTP and WooCommerce settings) and expands this name under `set -u`, so it is
  # defined here as empty rather than left to be unbound; an exported value is deliberately
  # discarded because nothing will create the account it belongs to.
  DEFAULT_ADMIN_PASSWORD=""
fi

# THE INSTALLED DATABASE CREDENTIAL, RECOVERED THE WAY REDIS_URL ALREADY WAS (o3d-2sm1.5 r38,
# Codex HIGH).
#
# The asymmetry this closes: REDIS_URL and REDIS_PASSWORD have been recovered out of the previous
# ${APP_DIR}/.env for rounds, so an operator pressing Enter through an upgrade keeps both ends of
# the Redis credential. DATABASE_URL was not, and its prompt defaulted to `openssl rand -hex 16` —
# a NEW secret on every run. So an ORDINARY RE-INSTALL rotated the live database role's password
# as a side effect of running the script, over a predecessor that was still serving.
#
# AND IT IS RECOVERED ONLY WHEN IT IS THE SAME CONNECTION. A password is not a property of this
# host, it is a property of one role on one server; offering the previous run's secret back after
# the operator has changed DB_USER, DB_HOST, DB_PORT or DB_NAME would compose a DATABASE_URL that
# cannot authenticate and — worse — would make a genuine first credential look like a rotation.
# So all four are compared, and anything that does not match answers "nothing installed", which
# takes the same path as a first install.
#
# THE USERINFO IS PERCENT-DECODED, AND THAT IS A CORRECTION (o3d-2sm1.5 r39, Codex HIGH). r38
# deliberately did NOT decode, reasoning that this installer composed the URL by raw interpolation
# so decoding would invent a different secret. That was an accurate description of the shipped code
# and the shipped code was wrong: raw interpolation IS the defect, because node-postgres decodes
# what it reads. The credential the application actually authenticates with is the DECODED one, so
# that is the value this function must return — otherwise "has the operator asked for a rotation?"
# is answered by comparing a literal against URL bytes, and an ordinary re-install over a password
# containing `%2F` reports a rotation nobody asked for. Since r39 the composer percent-encodes, so
# for anything this installer wrote the decode is the exact inverse of the encode; for a URL an
# older run left behind it reproduces what pg-connection-string does with the same bytes.
#
# The userinfo ends at the LAST `@` for the reason redact_url_credentials() cuts there: an earlier
# one may be part of the password itself — and WHATWG URL parsing agrees, which is why a legacy
# raw `user:abc@def@host` still recovers `abc@def`.
installed_database_password() {
  local url="$1" want_user="$2" want_host="$3" want_port="$4" want_db="$5"
  local rest userinfo location user password host port database
  case "${url}" in
    postgres://*|postgresql://*) ;;
    *) return 1 ;;
  esac
  rest="${url#*://}"
  case "${rest}" in *@*) ;; *) return 1 ;; esac
  userinfo="${rest%@*}"
  location="${rest##*@}"
  case "${userinfo}" in *:*) ;; *) return 1 ;; esac
  # `capture`, NOT `$( )`, on BOTH halves (o3d-2sm1.5 r40, Codex HIGH). A password spelled
  # `abc%0A` decodes to `abc\n`, and command substitution would hand back `abc` — a DIFFERENT
  # credential, which classify_database_credential_rotation() then reads as a rotation request
  # over a live role. The user half goes through the same door for the same reason one level
  # down: `imsuser%0A` captured as `imsuser` compares EQUAL to a DB_USER of `imsuser`, so a URL
  # naming a different role would be accepted as "the same connection" and its password recovered.
  capture user url_decode_userinfo "${userinfo%%:*}"
  password="${userinfo#*:}"
  [[ -n "${password}" ]] || return 1
  capture password url_decode_userinfo "${password}"
  [[ -n "${password}" ]] || return 1
  case "${location}" in */*) ;; *) return 1 ;; esac
  database="${location#*/}"
  database="${database%%\?*}"
  location="${location%%/*}"
  case "${location}" in *:*) ;; *) return 1 ;; esac
  host="${location%:*}"
  port="${location##*:}"
  [[ "${user}" == "${want_user}" ]] || return 1
  [[ "${host}" == "${want_host}" ]] || return 1
  [[ "${port}" == "${want_port}" ]] || return 1
  [[ "${database}" == "${want_db}" ]] || return 1
  printf '%s' "${password}"
}

# THE TRANSPORT AN EARLIER RUN PUBLISHED, recovered from the URL it wrote (o3d-2sm1.5 r45).
#
# It matters for the same reason installed_database_password() matters and it fails the same way
# if it is left out: an upgrade that did not ask would silently re-publish a `disable` URL over a
# TLS-only external database, and the service would come back unable to connect at all. Only the
# query string this installer composes is recognised — `?sslmode=<mode>&uselibpqcompat=true`,
# optionally with `&sslrootcert=` — and anything else answers nothing, which lands on the default
# and then on the DB_SSLMODE validation below rather than on a guess.
installed_database_sslmode() {
  local url="$1" query
  case "${url}" in *\?*) query="${url#*\?}" ;; *) return 1 ;; esac
  case "${query}" in
    "sslmode="*"&uselibpqcompat=true") printf '%s' "${query%%&*}" | sed 's/^sslmode=//' ;;
    "sslmode="*"&uselibpqcompat=true&sslrootcert="*) printf '%s' "${query%%&*}" | sed 's/^sslmode=//' ;;
    *) return 1 ;;
  esac
}

installed_database_sslrootcert() {
  local url="$1" query
  case "${url}" in *\?*) query="${url#*\?}" ;; *) return 1 ;; esac
  case "${query}" in
    *"&sslrootcert="*) printf '%s' "${query##*&sslrootcert=}" ;;
    *) return 1 ;;
  esac
}

# THE TRANSPORT, ASKED FOR AND VALIDATED (o3d-2sm1.5 r45, Codex MEDIUM).
#
# Asked only where it can matter: an external database. The `INSTALL_POSTGRES=y` path is a cluster
# THIS SCRIPT installs on THIS host and reaches over `localhost`, and it is left on `disable`
# explicitly rather than by omission.
#
# THE CA PATH IS VALIDATED DOWN TO A CHARACTER SET, not escaped. It goes into a URL query, into a
# psql environment variable and into a node argument, and an escape correct for one of those three
# readers is one more reimplementation of somebody else's rules — the mistake this whole branch
# keeps refusing to make. So the set is the one every reader treats literally, and a path outside
# it is a refusal that says so.
prompt_db_sslmode() {
  local existing_url existing_mode existing_root chosen_mode chosen_root
  existing_url="$(existing_env DATABASE_URL)"
  existing_mode="$(installed_database_sslmode "${existing_url}")" || existing_mode=""
  existing_root="$(installed_database_sslrootcert "${existing_url}")" || existing_root=""
  # THE PRECEDENCE, AS AN `if` AND NOT AS AN ORDERING (o3d-2sm1.5 r46, Codex HIGH).
  #
  # SUPPLIED > RECOVERED > disable. The supplied value is the one captured at the top of this
  # script BEFORE the declaration that erases it — see DB_SSLMODE_SUPPLIED there for what reading
  # DB_SSLMODE here instead cost. `disable` is last rather than being installed_database_sslmode()'s
  # failure value, so the three sources are three branches an eye can check rather than two
  # branches and a default hiding inside a `||`.
  #
  # AND THE SELECTION IS ASSIGNED, NOT LEFT FOR prompt() TO REACH. Under --non-interactive prompt()
  # would arrive at the same answer by keeping a non-empty current value and otherwise taking the
  # default; that is precisely the "ordering that happens to work" this round is about. The variable
  # is set from the selection first, and prompt() is then only what it is on the interactive path:
  # the operator's chance to type something else, with the selection shown as what Enter takes.
  if [[ -n "${DB_SSLMODE_SUPPLIED}" ]]; then
    chosen_mode="${DB_SSLMODE_SUPPLIED}"
  elif [[ -n "${existing_mode}" ]]; then
    chosen_mode="${existing_mode}"
  else
    chosen_mode="disable"
  fi
  DB_SSLMODE="${chosen_mode}"
  prompt DB_SSLMODE "Database TLS mode (disable, require, verify-ca, verify-full)" "${chosen_mode}"
  [[ -n "${DB_SSLMODE}" ]] || DB_SSLMODE="disable"
  db_sslmode_is_supported "${DB_SSLMODE}" || die \
    "DB_SSLMODE=${DB_SSLMODE} is not a transport this installer can put its probes on. The supported values are 'disable' (no SSLRequest at all — what every installation before this round used), 'require' (encrypted, certificate not verified), 'verify-ca' and 'verify-full' (both require DB_SSLROOTCERT). 'prefer' is deliberately absent: it chooses its transport at run time, so an authentication FAILURE can fall onto a second pg_hba.conf record, and the whole point of pinning is that it cannot."
  case "${DB_SSLMODE}" in
    verify-ca|verify-full)
      # THE SAME THREE-WAY SELECTION, for the same reason. There is no `disable` to fall back to
      # here: a mode that verifies against a CA and no CA is a refusal, stated below.
      if [[ -n "${DB_SSLROOTCERT_SUPPLIED}" ]]; then
        chosen_root="${DB_SSLROOTCERT_SUPPLIED}"
      else
        chosen_root="${existing_root}"
      fi
      DB_SSLROOTCERT="${chosen_root}"
      prompt DB_SSLROOTCERT "Path to the CA certificate the server is verified against" "${chosen_root}"
      [[ -n "${DB_SSLROOTCERT}" ]] || die \
        "DB_SSLMODE=${DB_SSLMODE} verifies the server's certificate against a CA, and DB_SSLROOTCERT names no file. Without one, node-postgres would fall back to Node's bundled CA bundle and libpq to ~/.postgresql/root.crt of whichever user opened the connection — two different trust stores, which is exactly the divergence this installer pins its probes to avoid. Supply the CA the cluster's certificate chains to."
      ;;
    *)
      # A CA WITHOUT A MODE THAT USES IT IS NOT CARRIED FORWARD. Under `require` the driver's
      # libpq-compatible branch treats an sslrootcert as an instruction to verify the CA, so
      # leaving a stale one in place would quietly make `require` stricter than it says.
      DB_SSLROOTCERT=""
      ;;
  esac
  if [[ -n "${DB_SSLROOTCERT}" ]]; then
    case "${DB_SSLROOTCERT}" in
      /*) ;;
      *) die "DB_SSLROOTCERT=${DB_SSLROOTCERT} is not an absolute path. It is read by the application (as an ssl.ca), by psql (as PGSSLROOTCERT) and by this installer's authentication-request reader, each with a different working directory, so a relative path would name three different files." ;;
    esac
    case "${DB_SSLROOTCERT}" in
      *[!A-Za-z0-9._/-]*) die "DB_SSLROOTCERT=${DB_SSLROOTCERT} contains a character outside A-Z a-z 0-9 . _ - /. That path is placed verbatim into a URL query string, into an environment variable and into a command-line argument; escaping it correctly for all three is a reimplementation of three sets of rules, so it is refused instead. Move or link the certificate to a path made only of those characters." ;;
    esac
    # THIS CHECK IS ABOUT ROOT AND ONLY ROOT, AND IT IS NO LONGER ASKED TO BE MORE (r46, Codex
    # MEDIUM). The installer runs as root, so `-r` says the INSTALLER can read the operator's file
    # — which is what it takes to copy it, and nothing at all about the two accounts that open it
    # later. The readability the service needs is established by publishing the bytes, below.
    [[ -f "${DB_SSLROOTCERT}" && -r "${DB_SSLROOTCERT}" ]] || die \
      "DB_SSLROOTCERT=${DB_SSLROOTCERT} is not a file this installer can read. DB_SSLMODE=${DB_SSLMODE} verifies the server against it, so a missing CA is not a connection that verifies less — it is a connection that does not open."
    # AND FROM HERE ON IT IS THE PUBLISHED COPY THAT IS NAMED, by all three readers at once: this
    # one assignment is what puts the URL's `sslrootcert=`, the reader's `--sslrootcert=` and
    # psql's PGSSLROOTCERT on the same file. Publishing BEFORE prompt_db_password() is not
    # incidental — that function reconciles an interrupted rotation, and reconciling means PROBING,
    # over this transport and against this CA.
    publish_db_ca "${DB_SSLROOTCERT}" || die \
      "The CA at DB_SSLROOTCERT=${DB_SSLROOTCERT} could not be published under ${DB_CA_PUBLISH_DIR}; the reason is above. DB_SSLMODE=${DB_SSLMODE} verifies the server against a trust root that three different accounts have to open — this installer as root, the credential probes as postgres, and the service as ${APP_USER} — so the CERTIFICATES IN that file are parsed and re-published to one root-owned, world-readable generation rather than the operator's pathname being passed around, and a source that is not a bundle of X.509 certificates is refused before anything is written. ${DB_CA_REFRESH_FAILURE_ADVICE}"
    DB_SSLROOTCERT="${DB_CA_PUBLISHED_FILE}"
    verify_db_ca_published postgres || die \
      "The database CA published to ${DB_CA_PUBLISHED_FILE} did not verify immediately after publication; the reason is above. DB_SSLMODE=${DB_SSLMODE} is only as good as that file, so this run stops here rather than migrating a database behind a trust root it cannot vouch for. ${DB_CA_REFRESH_FAILURE_ADVICE}"
  fi
}

# The prompt, on both branches, so the recovery cannot be true of one and not the other. It runs
# AFTER DB_USER/DB_HOST/DB_PORT/DB_NAME are known, because whether there is anything to recover
# is a question about those four.
prompt_db_password() {
  # FIRST, BECAUSE A STALE .env IS EXACTLY WHAT AN INTERRUPTED ROTATION LEAVES (o3d-2sm1.5 r39,
  # Codex HIGH). Nothing has been touched at this point, so a refusal in here is safe; and where it
  # does not refuse, the SERVER's answer replaces the file's, which is the whole content of
  # "reconcile" — the file says what the last completed publication said, and the ALTER may have
  # outlived it.
  reconcile_interrupted_role_rotation
  # THE OUTER CAPTURE IS THE SAME BOUNDARY (o3d-2sm1.5 r40, Codex HIGH): fixing the decode and
  # then re-stripping the result here would have preserved nothing. `existing_env` needs no such
  # protection and is left as it is — it returns a value `mapfile -t` read out of a LINE of
  # ${APP_DIR}/.env, and a line cannot carry the newline that ends it.
  capture DB_PASSWORD_INSTALLED installed_database_password "$(existing_env DATABASE_URL)" "${DB_USER}" "${DB_HOST}" "${DB_PORT}" "${DB_NAME}" || DB_PASSWORD_INSTALLED=""
  if ${DB_ROTATION_JOURNAL_FOUND}; then
    DB_PASSWORD_INSTALLED="${DB_ROTATION_RECONCILED_PASSWORD}"
    info "The installed credential for this run is the one the SERVER answered to, not the one"
    info "${APP_DIR}/.env carries: an interrupted rotation was reconciled above. Pressing Enter"
    info "finishes that transition — the environment file this run writes will name it."
  fi
  if [[ -n "${DB_PASSWORD_INSTALLED}" ]]; then
    info "${APP_DIR}/.env already names ${DB_USER}@${DB_HOST}:${DB_PORT}/${DB_NAME}, so the credential it"
    info "carries is the default here. Pressing Enter changes NOTHING about the role: this installer"
    info "does not rotate a live database credential as a side effect of being re-run. Supplying a"
    info "DIFFERENT password asks for a rotation, which is performed after the existing installation"
    info "has been stopped and the database fenced — never while it is still serving."
    prompt DB_PASSWORD "Database password" "${DB_PASSWORD_INSTALLED}" "secret" "$(mask_secret "${DB_PASSWORD_INSTALLED}")"
  elif [[ "${INSTALL_POSTGRES}" == "y" ]]; then
    prompt DB_PASSWORD "Database password" "$(openssl rand -hex 16)" "secret"
  else
    prompt DB_PASSWORD "Database password" "" "secret"
  fi
}

echo ""
info "--- PostgreSQL ---"
prompt_yn INSTALL_POSTGRES "Install PostgreSQL on this server?" "y"
if [[ "$INSTALL_POSTGRES" == "y" ]]; then
  prompt DB_NAME      "Database name"           "one_two_inventory"
  prompt DB_USER      "Database user"           "imsuser"
  DB_HOST="localhost"
  DB_PORT="5432"
  # A CLUSTER THIS SCRIPT INSTALLS, REACHED OVER localhost. Stated rather than defaulted: the
  # value decides which pg_hba.conf record every probe below is matched by, and a route nobody
  # chose is the whole subject of r43-r45.
  DB_SSLMODE="disable"
  DB_SSLROOTCERT=""
  # AND A SUPPLIED VALUE IS DROPPED OUT LOUD, NOT SILENTLY (o3d-2sm1.5 r46, Codex HIGH). This is
  # the one place the r46 sweep found where a caller-supplied input is deliberately overridden, and
  # the whole finding that round answers is an override nobody could see. The override is right —
  # there is no transport question about a cluster this script installs on this host and reaches
  # over localhost — but an operator who asked for one is told which answer they got.
  if [[ -n "${DB_SSLMODE_SUPPLIED}" && "${DB_SSLMODE_SUPPLIED}" != "disable" ]]; then
    warn "DB_SSLMODE=${DB_SSLMODE_SUPPLIED} was supplied, and this run is INSTALLING PostgreSQL on"
    warn "this host and reaching it over localhost, where the transport is not an operator input."
    warn "The connection is left on 'disable'. Answer 'n' to 'Install PostgreSQL on this server?'"
    warn "and give the cluster as an external database if the transport has to be stated."
  fi
  prompt_db_password
else
  prompt DB_HOST      "PostgreSQL host"         "localhost"
  prompt DB_PORT      "PostgreSQL port"         "5432"
  prompt DB_NAME      "Database name"           "one_two_inventory"
  prompt DB_USER      "Database user"           "imsuser"
  # BEFORE THE PASSWORD PROMPT, because prompt_db_password() reconciles an interrupted rotation,
  # and reconciling means PROBING — over the transport this answers for.
  prompt_db_sslmode
  prompt_db_password
fi

echo ""
info "--- Redis ---"
prompt_yn INSTALL_REDIS "Install Redis on this server?" "n"

# What an EARLIER run already made work, recovered before anything is prompted.
# REDIS_URL is canonical, so the credential to keep is the one encoded in the URL —
# not the compatibility line, which this installer deliberately leaves empty whenever
# the URL carries the secret. Decoding it back means an operator who presses Enter
# through an upgrade keeps BOTH ends: the same bytes go back into redis.conf and back
# into the URL. The userinfo ends at the LAST `@` for the same reason the redaction
# cuts there (see redact_url_credentials): any earlier `@` may be part of the
# credential itself.
EXISTING_REDIS_URL="$(existing_env REDIS_URL)"
EXISTING_REDIS_USERINFO=""
case "${EXISTING_REDIS_URL}" in
  *"://"*"@"*)
    EXISTING_REDIS_USERINFO="${EXISTING_REDIS_URL#*://}"
    EXISTING_REDIS_USERINFO="${EXISTING_REDIS_USERINFO%@*}"
    ;;
esac
EXISTING_REDIS_USERNAME=""
EXISTING_REDIS_PASSWORD=""
if [[ -n "${EXISTING_REDIS_USERINFO}" ]]; then
  # Percent-encoding guarantees the password's own `:` is escaped, so the FIRST colon
  # is the user/password delimiter and nothing here has to guess.
  if [[ "${EXISTING_REDIS_USERINFO}" == *":"* ]]; then
    # THE REDIS CREDENTIAL CROSSES THE SAME BOUNDARY (o3d-2sm1.5 r40, Codex HIGH). This recovery
    # is the reason `%0A` can be in a URL at all — REDIS_URL has been recovered and re-encoded for
    # rounds — and a requirepass ending in a newline was truncated here, so the re-run wrote a
    # redis.conf and a URL that disagreed with the server by one byte.
    capture EXISTING_REDIS_USERNAME urldecode "${EXISTING_REDIS_USERINFO%%:*}"
    capture EXISTING_REDIS_PASSWORD urldecode "${EXISTING_REDIS_USERINFO#*:}"
  else
    capture EXISTING_REDIS_USERNAME urldecode "${EXISTING_REDIS_USERINFO}"
  fi
fi
# The compatibility line is consulted only when the URL carried no credential at all.
if [[ -z "${EXISTING_REDIS_PASSWORD}" ]]; then
  EXISTING_REDIS_PASSWORD="$(existing_env REDIS_PASSWORD)"
fi

REDIS_USERINFO=""
REDIS_URL_HAS_CREDENTIAL=n
if [[ "$INSTALL_REDIS" == "y" ]]; then
  REDIS_HOST="localhost"
  prompt REDIS_PORT     "Redis port" "6379"
  prompt REDIS_PASSWORD "Redis password (leave blank if none)" "${EXISTING_REDIS_PASSWORD}" "secret" \
    "$(mask_secret "${EXISTING_REDIS_PASSWORD}")"
  # The password has to go INTO the URL, because REDIS_URL is what the
  # application connects with (o3d-tsc0). This line used to build the URL
  # credential-free while the block further down wrote `requirepass` into
  # redis.conf, so choosing a Redis password here produced a server that
  # answered NOAUTH to its own installer's application — and the auth rate-limit
  # buckets fail CLOSED, so that surfaces as nobody being able to sign in.
  # The URL becomes the ONE place the credential lives: see REDIS_PASSWORD_ENV
  # below for why the .env compatibility line is then deliberately left empty
  # rather than carrying a second copy of the same secret.
  if [[ -n "${REDIS_PASSWORD}" ]]; then
    REDIS_USERINFO=":$(urlencode "${REDIS_PASSWORD}")@"
    if [[ -n "${EXISTING_REDIS_USERNAME}" ]]; then
      # A Redis 6 ACL username this installer never prompts for, but which a previous
      # run or a hand edit may have put in the URL. Dropping it on a re-run turns
      # `AUTH <user> <pass>` into `AUTH <pass>`, which the server refuses — the same
      # lockout by a different route, so carry it through.
      REDIS_USERINFO="$(urlencode "${EXISTING_REDIS_USERNAME}"):$(urlencode "${REDIS_PASSWORD}")@"
    fi
    REDIS_URL_HAS_CREDENTIAL=y
  fi
  REDIS_URL="redis://${REDIS_USERINFO}${REDIS_HOST}:${REDIS_PORT}"
else
  prompt REDIS_URL      "Redis URL (redis://host:port[/db])" \
    "$(existing_env REDIS_URL 'redis://localhost:6379')" "" \
    "$(redact_url_credentials "$(existing_env REDIS_URL 'redis://localhost:6379')")"
  prompt REDIS_PASSWORD "Redis password (leave blank if none)" "${EXISTING_REDIS_PASSWORD}" "secret" \
    "$(mask_secret "${EXISTING_REDIS_PASSWORD}")"
  # THE EXTERNAL-REDIS OPERATOR WAS STILL IN THE PRE-FIX STATE. Round one put the
  # credential in the URL only on the local-install path; an operator pointing this
  # installer at a Redis they already run typed a password at the prompt above that
  # NOTHING READS — the client connects with REDIS_URL — so they were handed a server
  # nobody can sign in to, exactly as before. The password goes where it is read.
  if [[ -n "${REDIS_PASSWORD}" ]]; then
    case "$(redis_url_credential_state "${REDIS_URL}")" in
      has)
        # The URL already carries a credential, so it WINS and is left verbatim: an
        # inline credential already beats any environment fallback at runtime, and
        # rewriting an operator's own connection string is how you end up
        # authenticating with something nobody typed.
        REDIS_URL_HAS_CREDENTIAL=y
        if [[ "${REDIS_URL}" != "${EXISTING_REDIS_URL}" || "${REDIS_PASSWORD}" != "${EXISTING_REDIS_PASSWORD}" ]]; then
          # Silent when a re-run changed NOTHING: there the "ignored" password IS the
          # one recovered from that very URL, and a warning printed on every ordinary
          # upgrade is a warning operators learn to skip past.
          warn "REDIS_URL already carries a credential, so the password entered at the Redis prompt is ignored — the application authenticates with REDIS_URL. Clear one of the two if that is not what you meant."
        fi
        ;;
      none)
        REDIS_URL="${REDIS_URL%%://*}://:$(urlencode "${REDIS_PASSWORD}")@${REDIS_URL#*://}"
        REDIS_URL_HAS_CREDENTIAL=y
        ;;
      ambiguous)
        die "REDIS_URL is not a shape this installer can place a password into: the text between '://' and the first '/', '?' or '#' is neither a host[:port] nor something carrying a credential. That is what an unencoded '/' inside a password looks like, and it cannot be told apart from a malformed host — so nothing was changed rather than guessing, which in one direction splices a SECOND credential in front of yours and in the other drops the password entirely. Percent-encode the password inside REDIS_URL (a '/' is %2F) and leave the Redis password prompt blank, or give a plain redis://host:port[/db] and let the installer place the password."
        ;;
      *)
        die "REDIS_URL must be of the form redis://host:port[/db] so the Redis password can be placed inside it. The application authenticates with REDIS_URL, and a password that never reaches AUTH takes sign-in down with it, because the login rate-limit buckets fail closed."
        ;;
    esac
  fi
fi
prompt REDIS_KEY_PREFIX "Redis key prefix (leave blank for none)" "$(existing_env REDIS_KEY_PREFIX)"
# What the compatibility line in .env gets. When the credential is IN REDIS_URL —
# whether this installer put it there or the operator did — this stays EMPTY on
# purpose: writing the same secret to two places is what this issue removed, and it is
# not a tidiness argument. The raw value would go into .env unquoted, so a password
# containing `#`, a quote or whitespace arrives at the runtime as something OTHER than
# what is encoded in the URL — and a REDIS_URL/REDIS_PASSWORD disagreement is refused
# outright rather than resolved by precedence (o3d-uqz0), which would take the rate
# limiter down on a host whose URL was actually correct. REDIS_PASSWORD itself is
# untouched and still configures `requirepass` further down.
REDIS_PASSWORD_ENV="${REDIS_PASSWORD}"
if [[ "${REDIS_URL_HAS_CREDENTIAL}" == "y" ]]; then
  REDIS_PASSWORD_ENV=""
fi

echo ""
info "--- WooCommerce (optional — can be configured later in Settings) ---"
# A re-run keeps what the previous .env had (Enter accepts it); clearing a value is an explicit
# choice -- type `none` (or export `none` for --non-interactive) -- because a blank answer used to
# be indistinguishable from "I did not notice this question" and silently blanked a working
# WooCommerce connection. The webhook secret is the sharper case: a fresh random one breaks the
# signature check of every webhook WooCommerce is already sending with the old one.
prompt WC_STORE_URL       "WooCommerce store URL (type none to clear)"      "$(existing_env WC_STORE_URL)"
prompt WC_CONSUMER_KEY    "WooCommerce consumer key (type none to clear)"   "$(existing_env WC_CONSUMER_KEY)"
prompt WC_CONSUMER_SECRET "WooCommerce consumer secret (type none to clear)" "$(existing_env WC_CONSUMER_SECRET)" "secret" "$([[ -n "$(existing_env WC_CONSUMER_SECRET)" ]] && printf 'kept from the existing .env' || true)"
prompt WC_WEBHOOK_SECRET  "WooCommerce webhook secret (type none to clear)"  "$(existing_env WC_WEBHOOK_SECRET "$(openssl rand -hex 16)")" "secret" "$([[ -n "$(existing_env WC_WEBHOOK_SECRET)" ]] && printf 'kept from the existing .env' || printf 'generated')"
for _wc_name in WC_STORE_URL WC_CONSUMER_KEY WC_CONSUMER_SECRET WC_WEBHOOK_SECRET; do
  [[ "${!_wc_name}" != "none" ]] || printf -v "${_wc_name}" '%s' ""
done
unset _wc_name

# Xero is configured entirely in the app: the client id/secret are stored in the
# settings table and connecting requires the interactive OAuth consent round
# trip regardless. Prompting here wrote two secrets into .env that nothing read
# (o3d-esha).

echo ""
info "--- Outbound email (optional, required for automatic credential email) ---"
prompt SMTP_HOST      "SMTP host" ""
prompt SMTP_PORT      "SMTP port" "587"
prompt SMTP_USER      "SMTP username" ""
prompt SMTP_PASS      "SMTP password" "" "secret"
prompt SMTP_SECURE    "SMTP security (tls/ssl/none)" "tls"
prompt SMTP_FROM_NAME "SMTP from name" "IMS"
prompt SMTP_FROM_EMAIL "SMTP from email" ""
prompt SMTP_REPLY_TO  "SMTP reply-to email" ""

# Both are written into .env below, and both are optional: blank leaves the login challenge off
# (lib/turnstile.ts treats an empty pair as disabled). They are collected HERE, with the rest of
# the configuration and before the first package, user or directory is touched, because an unset
# one used to abort the .env write after all of those had already happened.
echo ""
info "--- Cloudflare Turnstile on the login page (optional — blank leaves it disabled) ---"
# A re-run keeps what the previous .env had (Enter accepts it); clearing is an explicit choice --
# type the word `none` (or export it for --non-interactive) -- because a blank answer used to be
# indistinguishable from "I did not notice this question" and silently switched the challenge off.
prompt NEXT_PUBLIC_TURNSTILE_SITE_KEY "Turnstile site key (type none to disable)" "$(existing_env NEXT_PUBLIC_TURNSTILE_SITE_KEY)"
prompt TURNSTILE_SECRET_KEY           "Turnstile secret key (type none to disable)" "$(existing_env TURNSTILE_SECRET_KEY)" "secret" "$([[ -n "$(existing_env TURNSTILE_SECRET_KEY)" ]] && printf 'kept from the existing .env' || true)"
[[ "${NEXT_PUBLIC_TURNSTILE_SITE_KEY}" != "none" ]] || NEXT_PUBLIC_TURNSTILE_SITE_KEY=""
[[ "${TURNSTILE_SECRET_KEY}" != "none" ]] || TURNSTILE_SECRET_KEY=""

echo ""
info "--- nginx ---"
prompt_yn CONFIGURE_NGINX "Configure nginx reverse proxy?" "y"
if [[ "$CONFIGURE_NGINX" == "y" ]]; then
  prompt_yn ENABLE_SSL "Enable SSL with Let's Encrypt (certbot)?" "n"
  if [[ "$ENABLE_SSL" == "y" ]]; then
    prompt SSL_EMAIL "Email address for Let's Encrypt notifications" "admin@${APP_DOMAIN}"
  fi
fi

echo ""
echo -e "${YELLOW}Configuration collected. Starting installation...${RESET}"
sleep 1

# ---------------------------------------------------------------------------
# 3. System packages
# ---------------------------------------------------------------------------
header "Installing system packages"

apt-get update -qq
apt-get install -y -qq \
  curl wget gnupg2 ca-certificates lsb-release \
  git build-essential \
  jq openssh-client \
  rsync \
  nginx \
  fail2ban \
  unattended-upgrades apt-listchanges \
  openssl \
  logrotate \
  util-linux

success "Base packages installed."

# ---------------------------------------------------------------------------
# 4. Node.js
# ---------------------------------------------------------------------------
header "Installing Node.js ${NODE_VERSION}"

if command -v node &>/dev/null && [[ "$(node --version | cut -d. -f1 | tr -d 'v')" -ge "$NODE_VERSION" ]]; then
  success "Node.js $(node --version) already installed."
else
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" | bash -
  apt-get install -y nodejs
  success "Node.js $(node --version) installed."
fi

# ---------------------------------------------------------------------------
# 5. PostgreSQL
# ---------------------------------------------------------------------------
header "PostgreSQL setup"

if [[ "$INSTALL_POSTGRES" == "y" ]]; then
  if ! command -v psql &>/dev/null; then
    apt-get install -y -qq postgresql postgresql-contrib
    systemctl enable postgresql
    systemctl start postgresql
    success "PostgreSQL installed and started."
  else
    success "PostgreSQL already installed."
  fi

  # @install-phase: database-newness
  #
  # EVERYTHING HERE IS EITHER A QUESTION OR A CREATION (o3d-2sm1.5 r37, Codex HIGH). This block
  # used to CREATE OR ALTER the application role and its password, then decide newness, then
  # GRANT and change the database's OWNER — all of it before this run had asked whether it is a
  # cutover and long before it had established that it could fence one. On a fresh application
  # host pointed at a PRE-EXISTING, LIVE database, a missing DEPLOY_ADMIN_DATABASE_URL or a
  # missing fence artefact then aborted the run 400 lines later, saying "nothing has been stopped
  # and nothing has been migrated" — over a database whose application role had already had its
  # password changed and whose ownership had already moved. Existing writers lost their
  # reconnect, and the refusal claimed the box was untouched.
  #
  # It is the principle this file already applies everywhere else, arriving late at the one place
  # that needed it most: A REFUSAL IS ONLY SAFE AT A POINT WHERE REFUSING LEAVES THE SYSTEM
  # CONSISTENT. So what stays here is only what a run must do to ANSWER the question, and only
  # what cannot take anything away from anybody:
  #
  #   ensure_database_role_exists         CREATEs the role when it is absent; an absent role has
  #                                       no clients, so creating it changes nothing for anyone.
  #                                       On a role that is ALREADY there it does nothing at all
  #                                       and records that fact. It is here rather than later
  #                                       because fence-db-connections.mjs --preflight refuses
  #                                       outright when --app-user names a role that does not
  #                                       exist, so the preflight that gates the fenced path
  #                                       needs the role to be present to answer.
  #   create_database_and_record_newness  CREATE DATABASE, which either creates a database that
  #                                       by definition had no writers, or is refused as a
  #                                       duplicate. Neither outcome alters an existing object.
  #
  # THE ALTER, THE GRANT AND THE OWNER CHANGE MOVED to provision_database_role_and_privileges(),
  # which runs after this run knows which path it is on and — on a cutover — after
  # require_fenceable_database() has proved a fence is possible.
  info "Creating database '${DB_NAME}' and user '${DB_USER}'..."
  ensure_database_role_exists
  create_database_and_record_newness
  ensure_migration_role_exists
else
  # An external database: nothing here administers it, and the function says what to run instead.
  ensure_migration_role_exists
fi

# WHICH CREDENTIAL EVERY CONNECTION BEFORE THE STOP USES (o3d-2sm1.5 r38, Codex HIGH).
#
# A rotation was asked for when all three are true: the role was ALREADY on this server when this
# run arrived (so somebody may be using it), ${APP_DIR}/.env named a password for this exact
# connection, and the operator supplied a different one. Anything indeterminate — no recoverable
# installed password, a role this run created itself, an external database this script does not
# administer — is NOT a rotation, and nothing is ALTERed at all.
#
# When one IS pending, DATABASE_URL keeps the OLD credential for the whole pre-stop window. That
# is what .env is written with, what `prisma generate` and `npm run build` are handed through
# MIGRATION_DATABASE_URL, and what the fence preflight opens the application connection with — so
# a build that fails leaves a predecessor whose environment file and whose database still agree.
# rotate_database_password_in_fenced_window() replaces both, together, after the stop.
#
# IT IS A FUNCTION AND NOT FOUR STRAIGHT-LINE STATEMENTS so the tests can run these bytes instead
# of a copy of them: a regression that re-implements the decision it is checking proves only that
# its author can write the decision twice.
classify_database_credential_rotation() {
  DB_PASSWORD_EFFECTIVE="${DB_PASSWORD}"
  DB_PASSWORD_ROTATION_PENDING=false
  if ${DB_ROLE_PREEXISTED} && [[ -n "${DB_PASSWORD_INSTALLED}" && "${DB_PASSWORD}" != "${DB_PASSWORD_INSTALLED}" ]]; then
    DB_PASSWORD_ROTATION_PENDING=true
    DB_PASSWORD_EFFECTIVE="${DB_PASSWORD_INSTALLED}"
    warn "A password DIFFERENT from the one ${APP_DIR}/.env carries was supplied for the PRE-EXISTING"
    warn "role '${DB_USER}', so this run will rotate it — but not yet. Everything up to and including"
    warn "the build uses the credential the server already has; the ALTER happens once the existing"
    warn "installation is stopped and the database is fenced."
  fi
  DATABASE_URL="$(compose_database_url "${DB_USER}" "${DB_PASSWORD_EFFECTIVE}" "${DB_HOST}" "${DB_PORT}" "${DB_NAME}")"
}

classify_database_credential_rotation

# THE SAME FOUR VALUES THE URL ABOVE WAS COMPOSED FROM, handed to the connection fence rather
# than parsed back out of it (o3d-2sm1.5 r19). Nothing is derived, so nothing can be derived
# wrongly; and because the URL states all four, no PGHOST/PGPORT/PGUSER/PGDATABASE in any
# process can move the connection away from them.
DB_FENCE_IDENTITY_ARGS=(
  "--app-host=${DB_HOST}"
  "--app-port=${DB_PORT}"
  "--app-user=${DB_USER}"
  "--app-database=${DB_NAME}"
)

# ---------------------------------------------------------------------------
# 6. SSH
# ---------------------------------------------------------------------------
header "SSH setup"

if [[ "$INSTALL_SSHD" == "y" ]]; then
  if ! command -v sshd &>/dev/null; then
    apt-get install -y -qq openssh-server
    success "OpenSSH server installed."
  else
    success "OpenSSH server already installed."
  fi

  mkdir -p /root/.ssh
  chmod 700 /root/.ssh

  if [[ -n "${SSH_AUTHORIZED_KEY:-}" ]]; then
    printf '%s\n' "${SSH_AUTHORIZED_KEY}" > /root/.ssh/authorized_keys
    chmod 600 /root/.ssh/authorized_keys
  fi

  SSHD_CONFIG="/etc/ssh/sshd_config"
  if [[ -f "${SSHD_CONFIG}" ]]; then
    sed -i -E 's/^#?PermitRootLogin .*/PermitRootLogin prohibit-password/' "${SSHD_CONFIG}" || true
    sed -i -E 's/^#?PubkeyAuthentication .*/PubkeyAuthentication yes/' "${SSHD_CONFIG}" || true
    sed -i -E 's/^#?ChallengeResponseAuthentication .*/ChallengeResponseAuthentication no/' "${SSHD_CONFIG}" || true
    sed -i -E 's/^#?KbdInteractiveAuthentication .*/KbdInteractiveAuthentication no/' "${SSHD_CONFIG}" || true
    if [[ -n "${SSH_AUTHORIZED_KEY:-}" ]]; then
      sed -i -E 's/^#?PasswordAuthentication .*/PasswordAuthentication no/' "${SSHD_CONFIG}" || true
    fi
  fi

  systemctl enable ssh || systemctl enable sshd || true
  systemctl restart ssh || systemctl restart sshd
  success "SSH server configured and started."
fi

# ---------------------------------------------------------------------------
# 7. Redis
# ---------------------------------------------------------------------------
header "Redis setup"

if [[ "$INSTALL_REDIS" == "y" ]]; then
  if ! command -v redis-server &>/dev/null; then
    apt-get install -y -qq redis-server
    success "Redis installed."
  else
    success "Redis already installed."
  fi

  REDIS_CONF="/etc/redis/redis.conf"
  if [[ -f "${REDIS_CONF}" ]]; then
    sed -i -E "s/^port .*/port ${REDIS_PORT}/" "${REDIS_CONF}"
    sed -i -E "s/^bind .*/bind 127.0.0.1 ::1/" "${REDIS_CONF}" || true
    sed -i -E "s/^protected-mode .*/protected-mode yes/" "${REDIS_CONF}" || true
    # THE SERVER SIDE OF THE CREDENTIAL. What goes in here must be the same bytes the
    # client sends in REDIS_URL, or the install is dead on arrival in the way that is
    # hardest to diagnose: the auth rate-limit buckets fail CLOSED, so a Redis that
    # answers NOAUTH looks like nobody being able to sign in rather than like Redis.
    #
    # It used to be written through shell interpolation into a sed replacement (`&` is
    # the whole match there, `\1` a backreference, `|` the delimiter) or appended raw
    # into a file redis parses with sdssplitargs (whitespace splits the token, and a
    # `"` or `'` anywhere in it opens a quoted section). Either way a password
    # containing a quote, a hash, a backslash or a space was STORED as one byte
    # sequence and SENT as another. redis_conf_quote emits every byte as \xHH from the
    # same LC_ALL=C byte walk as urlencode, and redis_conf_set_requirepass never lets
    # sed see the password at all.
    if [[ -n "${REDIS_PASSWORD}" ]]; then
      redis_conf_set_requirepass "${REDIS_CONF}" "requirepass $(redis_conf_quote "${REDIS_PASSWORD}")"
    else
      redis_conf_set_requirepass "${REDIS_CONF}" "# requirepass foobared"
    fi
  fi

  systemctl enable redis-server
  systemctl restart redis-server
  success "Redis configured and started."
fi

# ---------------------------------------------------------------------------
# 8. App user and directories
# ---------------------------------------------------------------------------
header "Creating app user and directories"

if ! id "${APP_USER}" &>/dev/null; then
  # `--create-home` CREATES ${APP_DIR} AND GIVES IT TO ${APP_USER} when it does not exist yet, which is
  # a recursive ownership change over that path by another name (o3d-z5be r7, re-audit). The
  # configuration-time gate above has already refused a run whose own tree lies there; this is the same
  # question asked at the operation, so the census in tests/scripts/privileged-helper-set.test.ts holds
  # it to the same rule as every other statement whose shape that census can classify (review LOW 5).
  privileged_spare_running_tree "${APP_DIR}" "the application directory (about to become ${APP_USER}'s home)" || die "${IMS_DRIVER_OVERLAP_REASON}"
  useradd --system --shell /bin/bash --home-dir "${APP_DIR}" --create-home "${APP_USER}"
  success "System user '${APP_USER}' created."
else
  success "System user '${APP_USER}' already exists."
fi

# THE PRINCIPAL THAT ACTUALLY CONNECTS, ASKED THE MOMENT IT EXISTS (o3d-2sm1.5 r46, Codex MEDIUM).
#
# prompt_db_sslmode() published the CA and checked it as root and, where it was installed already,
# as postgres. ${APP_USER} did not exist then — this block is what creates it — and it is the
# account the SERVICE runs as, so it is the one whose failure the finding is about: a CA the
# installer and the probes can read and the application cannot fails after the migration, with the
# fence down and nothing left to roll back to. It is asked here, which is before the environment
# file is written and long before anything is started.
if [[ -n "${DB_SSLROOTCERT}" ]]; then
  verify_db_ca_published "${APP_USER}" postgres || die \
    "The database CA at ${DB_CA_PUBLISHED_FILE} is not usable by the account the service runs as; the reason is above. DB_SSLMODE=${DB_SSLMODE} verifies every connection against that file, so an application that cannot open it cannot start. NOTHING HAS BEEN MIGRATED and nothing has been stopped. ${DB_CA_REFRESH_FAILURE_ADVICE}"
fi

# THE STATE ROOTS THEMSELVES, CREATED BY THE WALK AND NOT BY `mkdir -p` (o3d-secops r7).
#
# This was `mkdir -p "${DATA_DIR}" "${LOG_DIR}"`, on the argument that /var/lib and /var/log are
# root-owned so a symlink at either name is an operator's storage layout rather than an attack.
# Round 6 had already withdrawn that argument for the PUBLISHER — it refuses a symlinked root and
# names the bind mount that replaces it — and leaving it standing here is what made the refusal
# arrive after the writes it was meant to prevent. `mkdir -p` follows a link at the root silently;
# a plain `mkdir` inside a pinned parent does not, and enter_service_root() is that.
#
# NOT IN A SUBSHELL, and that is load-bearing (o3d-secops r7 third pass). enter_service_root()
# RECORDS the identity of a root it creates, and the ownership change further down is held to that
# record; a subshell would discard it and the second call would refuse the directory the first one
# made. So the cwd is saved and restored around the two calls instead, exactly as
# mkdir_service_subdir() does — every `die` inside them ends the run, so the moved cwd never
# outlives the process.
SERVICE_ROOT_CWD="$(pwd -P)" || die "this run cannot establish its own working directory, so it will not walk into its state roots and back. Nothing has been changed."
enter_service_root "${DATA_DIR}" 022 "the state directory"
cd "${SERVICE_ROOT_CWD}" || die "this run could not return to ${SERVICE_ROOT_CWD} after creating ${DATA_DIR}. Nothing further has been changed."
enter_service_root "${LOG_DIR}" 022 "the log directory"
cd "${SERVICE_ROOT_CWD}" || die "this run could not return to ${SERVICE_ROOT_CWD} after creating ${LOG_DIR}. Nothing further has been changed."

# EVERYTHING BENEATH THEM GOES THROUGH THE SYMLINK-PROOF WALK (o3d-czpy). On an upgrade the
# containing directory already belongs to ${APP_USER} — the recursive chown below did that on the
# previous run — so `mkdir -p` here was creating whatever a planted symlink pointed at, and the
# application's uploads are then written into it.
mkdir_service_subdir "${DATA_DIR}" 022 \
  "${BACKUP_DIR}" \
  "${DATA_DIR}/xero" \
  "${UPLOAD_STORAGE_DIR}/invoices" \
  "${UPLOAD_STORAGE_DIR}/quarantine/invoices" \
  "${PUBLIC_UPLOAD_STORAGE_DIR}/branding" \
  "${PUBLIC_UPLOAD_STORAGE_DIR}/avatars"
# The invoice PDF directory is private to the application account (signed links are the only way
# to read it): mode 750, owner ${APP_USER}. The state-tree ownership walk below re-asserts the
# owner and leaves the mode alone.
if [[ "${INVOICE_PDF_STORAGE_DIR}" == "${DATA_DIR}/"* ]]; then
  own_service_subdir "${DATA_DIR}" 022 "${INVOICE_PDF_STORAGE_DIR}" "${APP_USER}" 750
else
  # A location the operator chose outside the state directory is theirs to provide: root does not
  # create paths it cannot walk symlink-safely from a root it owns. It must already be there, be a
  # real directory, and be writable by the application account, or the run stops BEFORE .env is
  # written (and so before anything points the application at it).
  { [[ -d "${INVOICE_PDF_STORAGE_DIR}" && ! -L "${INVOICE_PDF_STORAGE_DIR}" ]] && run_as_user "${APP_USER}" test -w "${INVOICE_PDF_STORAGE_DIR}"; } || die \
    "INVOICE_PDF_STORAGE_DIR is '${INVOICE_PDF_STORAGE_DIR}', outside ${DATA_DIR}. This installer does not create directories there: create it as a real directory (not a symlink) that ${APP_USER} owns, mode 750, then re-run. Nothing has been started."
fi
mkdir_service_subdir "${APP_DIR}" 022 "${APP_DIR}/backups"

# AND /tmp/${APP_NAME}/pdf AND /tmp/${APP_NAME}/uploads ARE NOT CREATED AT ALL ANY MORE (o3d-czpy).
#
# /tmp is 1777, so `mkdir -p /tmp/${APP_NAME}/pdf` as root was the one site in this script reachable
# by ANY local user and not merely by ${APP_USER}: pre-create /tmp/${APP_NAME} as a symlink and the
# next install run makes root create directories wherever it points.
#
# THE FIX IS DELETION, BECAUSE NOTHING READS THEM. ${APP_NAME} is "one-two-inventory"; the
# application's own temporary uploads path is `path.join(os.tmpdir(), 'onetwoinventory', 'uploads')`
# (lib/ops/health.ts) and its dev backup root is /tmp/onetwoinventory/backups
# (lib/backup-storage.ts) — different names, neither of them these. Nothing in the repository, in
# either spelling of the app name, opens /tmp/one-two-inventory. Making a dead directory safe is
# not the fix for creating it in a world-writable place; not creating it is. The app creates its own
# temp directories at runtime, under its own uid, and the health check reports on them.

# Migrate uploads from any previous in-tree location to the new storage roots.
# Existing DB rows reference filenames only, so files left behind under
# ${APP_DIR}/uploads or ${APP_DIR}/public/uploads will 404 after restart once
# the .env points the app at the new roots. Move (not copy) so re-runs are
# idempotent — `mv -n` skips files that already exist in the destination.
migrate_uploads() {
  local src="$1"
  local dest="$2"
  local saved
  if [[ -d "${src}" ]] && [[ -n "$(find "${src}" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]]; then
    info "Migrating legacy uploads: ${src} -> ${dest}"
    # THE DESTINATION IS CREATED SYMLINK-PROOF AND THEN USED WITHOUT BEING NAMED AGAIN (o3d-czpy).
    # `mkdir -p "${dest}"` followed by `mv -t "${dest}"` was two resolutions of a path inside a
    # directory ${APP_USER} owns, and the run that matters is the UPGRADE — where the previous run
    # has already handed ${DATA_DIR} to them. enter_service_subdir() walks there by chdir and
    # LEAVES THIS PROCESS INSIDE the destination, so the files are moved into `.`: the pin the walk
    # established is the same pin the move uses, with no pathname in between to re-resolve.
    #
    # AND IT NO LONGER DEMANDS THAT THE DESTINATION BE OWNED BY THIS RUN (o3d-czpy r2, Codex
    # MEDIUM). It did — `stat -c '%F|%u' .` against `id -u` — on the argument that the recursive
    # chown had not happened YET. That is true of a first install and false of every rerun after
    # one: the previous install chowned ${UPLOAD_STORAGE_DIR} and ${PUBLIC_UPLOAD_STORAGE_DIR} to
    # ${APP_USER}, so on the ordinary upgrade path the destination comes back owned by the SERVICE
    # account, `stat` returns its uid, and the installer aborted — a legitimate migration refused
    # by a check that could only pass on the run that needed it least. A same-account harness
    # cannot see it, because there the two uids are one. The identity of the destination is what
    # mattered and ownership was standing in for it; the walk pins the identity directly.
    saved="$(pwd -P)" || die "this run cannot establish its own working directory, so it will not migrate ${src}."
    privileged_spare_running_tree "${src}" "the legacy upload directory being migrated" || die "${IMS_DRIVER_OVERLAP_REASON}"
    enter_service_subdir "${DATA_DIR}" 022 "${dest}"
    find "${src}" -mindepth 1 -maxdepth 1 -exec mv -n -t . {} + \
      || die "Legacy uploads at ${src} could not be moved into ${dest}. Nothing has been started and nothing has been migrated."
    cd "${saved}" || die "this run could not return to ${saved} after migrating ${src}. Nothing further has been changed."
    rmdir "${src}" 2>/dev/null || true
  fi
}

migrate_uploads "${APP_DIR}/uploads/invoices" "${UPLOAD_STORAGE_DIR}/invoices"
migrate_uploads "${APP_DIR}/uploads/quarantine/invoices" "${UPLOAD_STORAGE_DIR}/quarantine/invoices"
migrate_uploads "${APP_DIR}/public/uploads/branding" "${PUBLIC_UPLOAD_STORAGE_DIR}/branding"
migrate_uploads "${APP_DIR}/public/uploads/avatars" "${PUBLIC_UPLOAD_STORAGE_DIR}/avatars"

# The crontab lock directory below is deliberately NOT handed to the service user, so it is pruned
# out of this recursive chown rather than being taken back and re-taken on every re-run (which would
# open a window in which the service user could plant a symlink inside it). The staging directories
# publish_durable_file() leaves behind are withheld for the SAME reason and at any depth (o3d-czpy):
# it stages ${CUTOVER_STATE_DIR}/DEPLOY-FENCED and the cron backup through root-owned 0700
# directories inside ${DATA_DIR}, and a staging directory this line handed to ${APP_USER} would be a
# staging directory they can rename — which is the whole finding.
#
# THEY ARE WITHHELD BY SHAPE AND NOT BY NAME, WHICH IS WHY ${PUBLISH_STAGE_DIRNAME} IS NOT PASSED
# HERE (o3d-secops r19, Codex CRITICAL). ${APP_USER} owns the directory a staging directory sits in
# and can rename it to an ordinary name before this line runs; the walk would then have met an
# ordinary name and handed over a directory that, after a SIGKILL between the fill and the rename,
# holds a complete root-owned copy of the thing being published. The helper prunes a directory owned
# by the uid running the walk whose mode is exactly 0700 — a shape ${APP_USER} can neither
# manufacture nor alter — so no rename reaches it. ${PUBLISH_STAGE_DIRNAME} remains the name
# publish_durable_file() CREATES; it is no longer the name anything DEFENDS.
#
# AND THE WALK IS FD-RELATIVE, NOT `find -exec chown -h` (o3d-n8xx, Codex CRITICAL). See
# chown_state_tree() above for the finding, the alternative that was weighed, and why the traversal
# is not written in shell. What changes here is that the lock prune is named as a SINGLE COMPONENT —
# resolved against the descriptor of the directory it sits in, never as a pathname.
#
# WHAT IS PRUNED HERE IS THE PRE-RELOCATION LOCK DIRECTORY, AND IT IS STILL PRUNED (o3d-txoe).
# The canonical crontab lock has moved out of ${DATA_DIR} altogether — it is now
# ${CUTOVER_ROOT_DIR}/${CRONTAB_LOCK_DIRNAME}, beneath a parent ${APP_USER} cannot rename within —
# so nothing this walk touches is the lock every writer of THIS build takes. The directory at
# ${DATA_DIR}/${CRONTAB_LOCK_DIRNAME} is where the lock USED to be, and a process running the
# PREDECESSOR build still resolves it there. Handing it to ${APP_USER} would take away the one
# precondition prepare_legacy_crontab_lock() needs to bridge to that process — it locks that inode
# only while the directory is one no other account may write — so the prune stays, and it is the
# legacy path it is checked against.
#
# THE LOCK DIRECTORY'S NAME AND ITS PATH ARE THE SAME FACT, AND THIS SAYS SO. crontab_lock_paths()
# composes ${CRONTAB_LEGACY_LOCK_DIR} as ${DATA_DIR}/${CRONTAB_LOCK_DIRNAME}; the walk prunes the
# single component. If those two ever stop agreeing the prune would silently protect nothing, so
# they are checked against each other here rather than left to be true.
[[ "${CRONTAB_LEGACY_LOCK_DIR}" == "${DATA_DIR%/}/${CRONTAB_LOCK_DIRNAME}" ]] || die \
  "the pre-relocation crontab lock directory is ${CRONTAB_LEGACY_LOCK_DIR}, which is not ${DATA_DIR%/}/${CRONTAB_LOCK_DIRNAME}: the recursive ownership change over the state directory prunes it by its single name component, and a name that does not compose the same path would prune nothing. This is a bug in this script, not an operator error."
# AND THE CANONICAL LOCK IS NOT UNDER THIS TREE AT ALL, which is what makes the paragraph above
# true rather than merely plausible. A future edit that composed it back out of ${DATA_DIR} would
# put it inside the directory this walk hands to ${APP_USER}, which is the defect o3d-txoe fixed.
[[ "${CRONTAB_LOCK_DIR}" != "${DATA_DIR%/}/"* ]] || die \
  "the crontab reconciliation lock directory is ${CRONTAB_LOCK_DIR}, which is inside ${DATA_DIR} — the tree this run hands to '${APP_USER}'. That account could then rename it aside and the application and this run would lock different inodes while both reported exclusion (o3d-txoe). This is a bug in this script, not an operator error."
privileged_spare_running_tree "${DATA_DIR}" "the state directory" || die "${IMS_DRIVER_OVERLAP_REASON}"
chown_state_tree "${DATA_DIR}" "${APP_USER}" "${CRONTAB_LOCK_DIRNAME}" "the state directory"
# ${LOG_DIR}'S OWNERSHIP IS AIMED AT A DESCRIPTOR, NOT AT A NAME (o3d-secops r7 second pass,
# Codex HIGH).
#
# `chown -R "${APP_USER}:${APP_USER}" "${LOG_DIR}"` DEREFERENCES ITS OPERAND, and /var/log is
# `drwxrwxr-x root:syslog` and not sticky on Ubuntu — so the `syslog` account may rename entries in
# it, root-owned ones included, WITH NO SYMLINK ANYWHERE. Between the pre-flight gate and this
# line it could move the real log root aside and rename another /var/log subtree into its name, and
# this `chown -R` would transfer that subtree, recursively, to ${APP_USER}. A pathname check cannot
# see a rename; only an operation aimed at an inode is unaffected by one.
#
# So enter_service_root() re-walks from `/`, re-proves the root's identity and its `..`, enters it
# through the descriptor pre-flight opened on it, and leaves this subshell INSIDE it — and the
# ownership change is then made of `.`. Its subshell is why the installer's own cwd is unaffected.
#
# AND IT IS `chown -Rh .`, NOT `find . -exec chown -h {} +` (o3d-secops r7 fourth pass, Codex HIGH).
# `find -exec` ENUMERATES pathnames and hands them to a chown that resolves them again afterwards;
# `-h` protects only the FINAL component, so on an upgrade — where ${APP_USER} owns this tree — a
# descendant directory renamed into a symlink between the enumeration and the chown redirects a
# root-side ownership change through it. GNU find's own documentation calls `-exec` insecure for
# exactly this. coreutils' chown walks with fts and `fchownat(AT_SYMLINK_NOFOLLOW)` relative to
# directory descriptors it holds, so there is no pathname to re-resolve: `-R` is the recursion, `-h`
# is the no-follow, and `.` is the pinned root. (The ${DATA_DIR} line above still uses `find`
# because it must PRUNE two subtrees by name, which chown cannot express; it carries the same
# residual and is not this round's change.)
privileged_spare_running_tree "${LOG_DIR}" "the log directory" || die "${IMS_DRIVER_OVERLAP_REASON}"
if ! (
  enter_service_root "${LOG_DIR}" 022 "the log directory"
  chown -Rh "${APP_USER}:${APP_USER}" .
); then
  die "The ownership of ${LOG_DIR} could not be set; the reason is above. Nothing has been started."
fi
# AND THE TWO STORAGE ROOTS ARE NOT CHOWNED A SECOND TIME (o3d-n8xx). There used to be a
# `chown -R "${APP_USER}:${APP_USER}" "${UPLOAD_STORAGE_DIR}" "${PUBLIC_UPLOAD_STORAGE_DIR}"` here.
# Both are ${DATA_DIR}/uploads and ${DATA_DIR}/public-uploads — inside the tree the walk above has
# just handed over in full, and pruned by neither name — so it did nothing the walk had not already
# done, and it did it with a `chown -R` that DEREFERENCES ITS OPERAND, at two names inside a
# directory ${APP_USER} owns. That is the shape the ${LOG_DIR} note below is about, at two more
# sites, for no effect. A redundant root-side operation is not free: it is one more name to aim.

# THE CRONTAB RECONCILIATION LOCK, prepared here and defined in scripts/lib/crontab-lock.sh.
#
# Root-owned file inside a root-owned directory beneath /etc/ims-cutover-state (not the service's StateDirectory since o3d-txoe), created with
# primitives that cannot follow a symlink (Codex r24 CRITICAL). It moved into the library in
# o3d-p9dq: deploy.sh and update.sh need the identical preparation, because they now take the
# identical lock, and a rule about a root-side write into a directory the service user owns cannot
# be restated in three scripts and stay one rule.
#
# BEFORE THE SERVICE IS EVER STARTED, and before anything in this run touches the crontab: the
# adoption path in section 10a fences and unfences the crontab, and it must find the lock already
# there.
prepare_crontab_lock

success "Directories created."

if [[ "${GIT_DEPLOY_KEY_ENABLED:-n}" == "y" ]]; then
  header "Configuring GitHub deploy key"

  [[ -n "${GIT_REPO_URL:-}" ]] || die "GIT_REPO_URL is required when GIT_DEPLOY_KEY_ENABLED=y."
  [[ -n "${GITHUB_DEPLOY_KEY_TOKEN:-}" ]] || die "GITHUB_DEPLOY_KEY_TOKEN is required when GIT_DEPLOY_KEY_ENABLED=y."
  [[ -n "${GITHUB_REPO_OWNER:-}" ]] || die "GITHUB_REPO_OWNER is required when GIT_DEPLOY_KEY_ENABLED=y."
  [[ -n "${GITHUB_REPO_NAME:-}" ]] || die "GITHUB_REPO_NAME is required when GIT_DEPLOY_KEY_ENABLED=y."
  git_repo_uses_ssh "${GIT_REPO_URL}" || die "GIT_REPO_URL must use the GitHub SSH form when GIT_DEPLOY_KEY_ENABLED=y."

  # THE DIRECTORY THAT HOLDS THE DEPLOY PRIVATE KEY (o3d-czpy).
  #
  # It was `mkdir -p` + `chown -R` + `chmod 700`, all three of which resolve a path inside
  # ${DATA_DIR} — which the previous run gave to ${APP_USER}. `mkdir -p` accepts a symlink to a
  # directory silently, and the `chmod 700` that followed it therefore made an arbitrary directory
  # of the service account's choosing root-only: a root-side mode change aimed by a symlink.
  #
  # NOW: the walk creates it with a PLAIN mkdir under `umask 077`, so the mode is 0700 from the
  # create and there is nothing to correct afterwards. A mode that is already wrong is REFUSED, not
  # chmod'ed — the same rule prepare_crontab_lock states, for the same reason: chmod has no
  # --no-dereference on Linux. (Every installation that has run any previous version of this script
  # already has 0700 here, because the line above set it on every run, so this refuses only a
  # directory somebody changed by hand.)
  #
  # `chown -h` and NOT `chown -R`: -R's OPERAND is dereferenced, so a symlink that arrived between
  # the mkdir and here would have had its target's ownership changed. There is nothing recursive to
  # do in any case — ssh-keygen creates the key as ${APP_USER} below, and known_hosts is published
  # with its owner applied before the rename.
  mkdir_service_subdir "${DATA_DIR}" 077 "${DEPLOY_SSH_DIR}"
  DEPLOY_SSH_DIR_MODE="$(stat -c '%a' "${DEPLOY_SSH_DIR}" 2>/dev/null || true)"
  [[ "${DEPLOY_SSH_DIR_MODE}" == "700" ]] || die \
    "${DEPLOY_SSH_DIR} is mode ${DEPLOY_SSH_DIR_MODE:-unreadable}, not 700. It holds the deploy private key, and ssh itself refuses a key in a group- or world-accessible directory. This run will not chmod it: chmod has no --no-dereference on Linux, so correcting a path inside a directory '${APP_USER}' owns is the same escalation with a different verb. Set it to 700 by hand and run the installer again."
  chown -h "${APP_USER}:${APP_USER}" "${DEPLOY_SSH_DIR}"

  if [[ ! -f "${DEPLOY_SSH_KEY_PATH}" ]]; then
    run_as_user "${APP_USER}" ssh-keygen -q -t ed25519 -N "" -C "${GITHUB_DEPLOY_KEY_TITLE}" -f "${DEPLOY_SSH_KEY_PATH}"
    success "Generated deploy key at ${DEPLOY_SSH_KEY_PATH}."
  else
    info "Reusing existing deploy key at ${DEPLOY_SSH_KEY_PATH}."
  fi

  # THE HOST KEYS, CAPTURED AND THEN PUBLISHED (o3d-czpy). The redirection wrote into
  # ${DEPLOY_SSH_DIR}, which belongs to ${APP_USER}: `>` follows a symlink at the final component,
  # so a planted `known_hosts.tmp` sent ssh-keyscan's output — and, on the older layout, the mode
  # and owner changes after it — wherever they chose. The rename that followed was the only safe
  # step of the four, and it happened after the write.
  #
  # CAPTURED FIRST, so an ssh-keyscan that fails or that returns nothing cannot publish an EMPTY
  # known_hosts: that file is the only thing standing between this deploy key and a man in the
  # middle, and an empty one makes every later `git` either refuse or prompt.
  KEYSCAN_OUTPUT="$(ssh-keyscan -H github.com 2>/dev/null)" || die \
    "ssh-keyscan could not reach github.com, so this run cannot pin its host keys. ${DEPLOY_SSH_KNOWN_HOSTS} is unchanged and nothing has been started."
  [[ -n "${KEYSCAN_OUTPUT}" ]] || die \
    "ssh-keyscan returned no host keys for github.com. Publishing an empty ${DEPLOY_SSH_KNOWN_HOSTS} would leave every later git fetch unauthenticated, so this run refuses; the existing file is unchanged and nothing has been started."
  printf '%s\n' "${KEYSCAN_OUTPUT}" \
    | publish_durable_file "${DEPLOY_SSH_KNOWN_HOSTS}" "${APP_USER}:${APP_USER}" 600 || die \
    "${DEPLOY_SSH_KNOWN_HOSTS} could not be published. The file at that path is whatever the previous run left there, complete and unchanged — it is published by rename — and nothing has been started."

  DEPLOY_PUBLIC_KEY="$(<"${DEPLOY_SSH_KEY_PATH}.pub")"
  EXISTING_KEYS_JSON="$(github_api GET "/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/keys")"
  EXISTING_KEY_ID="$(jq -r --arg key "${DEPLOY_PUBLIC_KEY}" '.[] | select(.key == $key) | .id' <<<"${EXISTING_KEYS_JSON}" | head -n 1)"
  TITLE_KEY_ID="$(jq -r --arg title "${GITHUB_DEPLOY_KEY_TITLE}" '.[] | select(.title == $title) | .id' <<<"${EXISTING_KEYS_JSON}" | head -n 1)"

  if [[ -n "${EXISTING_KEY_ID}" ]]; then
    info "GitHub deploy key already registered on ${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}."
  else
    if [[ -n "${TITLE_KEY_ID}" ]]; then
      info "Replacing existing GitHub deploy key titled ${GITHUB_DEPLOY_KEY_TITLE}."
      github_api DELETE "/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/keys/${TITLE_KEY_ID}" >/dev/null
    fi
    GITHUB_PAYLOAD="$(jq -nc \
      --arg title "${GITHUB_DEPLOY_KEY_TITLE}" \
      --arg key "${DEPLOY_PUBLIC_KEY}" \
      '{title:$title,key:$key,read_only:true}')"
    github_api POST "/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/keys" "${GITHUB_PAYLOAD}" >/dev/null
    success "Registered deploy key on GitHub."
  fi

  run_git_as_user "${APP_USER}" git ls-remote --heads "${GIT_REPO_URL}" "${GIT_BRANCH:-main}" >/dev/null
  success "Verified Git access to ${GIT_REPO_URL}."
fi

# ---------------------------------------------------------------------------
# 9. Deploy application code
# ---------------------------------------------------------------------------
header "Deploying application"

if [[ "$INSTALL_FROM_GIT" == "y" ]]; then
  if [[ -d "${APP_DIR}/.git" ]]; then
    info "Repository already exists — pulling latest..."
    run_git_as_user "${APP_USER}" git -C "${APP_DIR}" fetch origin
    run_git_as_user "${APP_USER}" git -C "${APP_DIR}" reset --hard "origin/${GIT_BRANCH}"
    success "Repository updated."
  elif [[ -d "${APP_DIR}" ]] && [[ -n "$(find "${APP_DIR}" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]]; then
    info "App directory exists but is not a git checkout — syncing fresh code into place..."
    TMP_CLONE_DIR="$(mktemp -d -t oti-sync.XXXXXX)"
    TMP_CLONE_WORKTREE="${TMP_CLONE_DIR}/repo"
    chown "${APP_USER}:${APP_USER}" "${TMP_CLONE_DIR}"
    run_git_as_user "${APP_USER}" git clone --branch "${GIT_BRANCH}" --depth 1 \
      "${GIT_REPO_URL}" "${TMP_CLONE_WORKTREE}"
    privileged_spare_running_tree "${APP_DIR}" "the application directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    rsync -a --delete \
      --exclude='.git' \
      --exclude='.deploy-meta' \
      --exclude='.env' \
      --exclude='.env.local' \
      --exclude='.env.bak*' \
      --exclude='backups' \
      --exclude='uploads' \
      --exclude='public/uploads' \
      "${TMP_CLONE_WORKTREE%/}/" "${APP_DIR}/"
    privileged_spare_running_tree "${APP_DIR}/.git" "the application git directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    copy_tree_into_new_dir "${TMP_CLONE_WORKTREE}/.git" "${APP_DIR}/.git"
    privileged_spare_running_tree "${APP_DIR}" "the application directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    chown_app_root_tree "${APP_DIR}" "${APP_USER}" "the application directory" || die "The ownership of ${APP_DIR} could not be set; the reason is above."
    rm -rf "${TMP_CLONE_DIR}"
    success "Repository synced into existing directory."
  else
    info "Cloning ${GIT_REPO_URL} (branch: ${GIT_BRANCH})..."
    run_git_as_user "${APP_USER}" git clone --branch "${GIT_BRANCH}" --depth 1 \
      "${GIT_REPO_URL}" "${APP_DIR}"
    success "Repository cloned."
  fi
else
  info "Copying from ${LOCAL_SOURCE_DIR}..."
  privileged_trees_disjoint "${LOCAL_SOURCE_DIR}" "${APP_DIR}" "the local source directory" "the application directory" || die \
    "LOCAL_SOURCE_DIR must be a directory OUTSIDE ${APP_DIR}, and ${APP_DIR} must not be inside it: ${IMS_DRIVER_OVERLAP_REASON}. Nothing has been copied."
  privileged_spare_running_tree "${APP_DIR}" "the application directory" || die "${IMS_DRIVER_OVERLAP_REASON}"
  rsync -a --delete \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='.next' \
    --exclude='.env' \
    --exclude='.env.local' \
    --exclude='.env.bak*' \
    --exclude='backups' \
    --exclude='uploads' \
    --exclude='public/uploads' \
    "${LOCAL_SOURCE_DIR%/}/" "${APP_DIR}/"
  rm -f "${APP_DIR}/.env.local"
  privileged_spare_running_tree "${APP_DIR}" "the application directory" || die "${IMS_DRIVER_OVERLAP_REASON}"
  chown_app_root_tree "${APP_DIR}" "${APP_USER}" "the application directory" || die "The ownership of ${APP_DIR} could not be set; the reason is above."
  success "Files copied."

  if [[ "${GIT_DEPLOY_KEY_ENABLED:-n}" == "y" && -n "${GIT_REPO_URL:-}" ]]; then
    info "Attaching git metadata for future updates..."
    TMP_CLONE_DIR="$(mktemp -d -t oti-gitmeta.XXXXXX)"
    TMP_CLONE_WORKTREE="${TMP_CLONE_DIR}/repo"
    chown "${APP_USER}:${APP_USER}" "${TMP_CLONE_DIR}"
    run_git_as_user "${APP_USER}" git clone --branch "${GIT_BRANCH}" --depth 1 \
      "${GIT_REPO_URL}" "${TMP_CLONE_WORKTREE}"
    privileged_spare_running_tree "${APP_DIR}/.git" "the application git directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    copy_tree_into_new_dir "${TMP_CLONE_WORKTREE}/.git" "${APP_DIR}/.git"
    privileged_spare_running_tree "${APP_DIR}/.git" "the application git directory" || { rm -rf "${TMP_CLONE_DIR}"; die "${IMS_DRIVER_OVERLAP_REASON}"; }
    chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}/.git"
    rm -rf "${TMP_CLONE_DIR}"
    success "Git metadata attached."
  fi
fi

readonly DEPLOY_META_FILE="${APP_DIR}/.deploy-meta"
# PUBLISHED, NOT TRUNCATED-THEN-FILLED (o3d-czpy). ${APP_DIR} belongs to ${APP_USER} by the time an
# upgrade reaches this line, so `cat >` followed by a `chown` and a `chmod 600` was three root-side
# operations on a name they can turn into a symlink — the same shape as the `.env` write, over the
# file update.sh reads GIT_REPO_URL out of. publish_durable_file() stages it in a root-owned 0700
# directory, applies the owner and the mode there, and renames; rename replaces a symlink entry
# instead of following it.
{
  echo "INSTALL_FROM_GIT=${INSTALL_FROM_GIT}"
  echo "GIT_REPO_URL=${GIT_REPO_URL:-}"
  echo "GIT_BRANCH=${GIT_BRANCH:-}"
  echo "GIT_DEPLOY_KEY_ENABLED=${GIT_DEPLOY_KEY_ENABLED:-n}"
} | publish_durable_file "${DEPLOY_META_FILE}" "${APP_USER}:${APP_USER}" 600 || die \
  "${DEPLOY_META_FILE} could not be written. Nothing has been stopped and nothing has been migrated; the file at that path is whatever the previous run left there, complete and unchanged — it is published by rename."

# AND THE SAME FACTS, ROOT-OWNED, WHICH IS THE COPY THAT DECIDES (o3d-z5be).
#
# ${DEPLOY_META_FILE} supplies the RE-CLONE SOURCE of a production update. update.sh reads it as
# root, at startup, as data — so no privilege is crossed at the read and none at the clone, which
# runs as ${APP_USER} — and the account that owns the file still chose where a privileged update
# fetches the code it is about to install. That is not a thing the application may decide, so the
# authoritative copy is ${IMS_DRIVER_DEPLOY_META}: root-owned, mode 0600, in a directory nobody but
# root may write. update.sh prefers it and says so; the file written just above stays for
# installations whose last install.sh run predates this release, and update.sh names it out loud
# when it has to fall back to it.
{
  echo "INSTALL_FROM_GIT=${INSTALL_FROM_GIT}"
  echo "GIT_REPO_URL=${GIT_REPO_URL:-}"
  echo "GIT_BRANCH=${GIT_BRANCH:-}"
  echo "GIT_DEPLOY_KEY_ENABLED=${GIT_DEPLOY_KEY_ENABLED:-n}"
} | publish_privileged_deploy_meta || die \
  "${IMS_DRIVER_DEPLOY_META} could not be written: ${IMS_DRIVER_REASON:-no reason was recorded}. That file is where the NEXT update reads the repository it re-clones from, and the alternative is a file the service account owns. Nothing has been stopped and nothing has been migrated; whatever is at that path is a previous run's copy, complete and unchanged — it is published by rename."

# ---------------------------------------------------------------------------
# 10. Write .env file
# ---------------------------------------------------------------------------
header "Writing .env configuration"

# Minted on a FIRST install and KEPT on every run after it (o3d-tsc0). Re-minting
# these on an upgrade is not a fresh start, it is a break, and a silent one:
# AUTH_SECRET invalidates every existing session, CRON_SECRET makes the crontab this
# same script wrote unauthorised against the app it points at, and a new
# SETTINGS_ENCRYPTION_KEY makes every encrypted Setting already in the database —
# Xero tokens, connector secrets — permanently undecryptable. openssl is still run on
# a first install; existing_env only answers when the previous .env had the line.
AUTH_SECRET="$(existing_env AUTH_SECRET "$(openssl rand -base64 32)")"
SETTINGS_ENCRYPTION_KEY="$(existing_env SETTINGS_ENCRYPTION_KEY "$(openssl rand -base64 32)")"
CRON_SECRET="$(existing_env CRON_SECRET "$(openssl rand -hex 32)")"
# NOT minted, and preserved for the same reason. The privileged connection the cutover
# fence needs is something an operator sets deliberately — a role separate from the
# application's — so all this installer has to do is not LOSE it. The heredoc below
# rewrites .env whole, and a variable this script does not carry forward is one a re-run
# silently deletes; losing this one now makes the NEXT upgrade refuse to migrate at all
# (there is no snapshot-only fallback any more). An explicit value in the environment
# still wins.
# AND THE INVOCATION WINS, WHICH IS SAID HERE RATHER THAN LEFT TO BE READ OFF THE `:-` (o3d-xf9m).
# update.sh states this precedence in words and warns when the two disagree; this line had the same
# behaviour and no sentence. The order is deliberate: the file is application-owned, and the
# privileged connection is the one input a recovery is told to supply by hand.
# (THE ADMIN CREDENTIAL IS NOT CARRIED FORWARD HERE ANY MORE: it is not an application setting and
# is not in this file. db_admin_credential_load() refused a copy of it earlier in this run, and
# write_admin_credential_file() records it root-owned below. Owner decision C3.)
# The last moment before the mint becomes a FACT. Nothing above has been written anywhere — the
# three values are still only shell variables — and the heredoc below is what commits them. A `.env`
# that was read but is missing any of them was truncated or hand-edited rather than absent, and
# `existing_env` cannot tell those apart: it answers "not present" identically for both.
require_preserved_secrets

# THE FILE THIS INSTALLER OWNS, WRITTEN FROM THE VARIABLES IT HOLDS — AND WRITABLE TWICE
# (o3d-2sm1.5 r38, Codex HIGH).
#
# It is a function because a credential rotation happens LATER, after the predecessor has been
# stopped and the database fenced, and the file then has to name the new credential. The obvious
# alternative — reach into ${APP_DIR}/.env and substitute the one line — makes install.sh a
# SECOND READER of an application-owned file, which is the thing tests/scripts/deploy-order.test.ts
# forbids outright and for good reason: the account that owns that file is the account this script
# is protecting the database from. Re-running the write is not a read at all. Every value in it is
# a variable this process is already holding, so the second write differs from the first in
# exactly the bytes the rotation changed.
#
# WHICH IS WHY THE STAMP IS HOISTED. `$(date ...)` inline made the two writes differ in a line
# that has nothing to do with the change, and "exactly one line moved" is an assertion the
# regressions make.
ENV_FILE_GENERATED_AT="$(date -u +"%Y-%m-%d %H:%M:%S UTC")"

# RENDERED WHOLE FROM HELD VARIABLES, THEN PUBLISHED BY RENAME (o3d-2sm1.5 r39, Codex HIGH).
#
# `cat > "${APP_DIR}/.env"` TRUNCATED the application's only environment file and then filled it,
# so every instant of the write was a state in which the file existed and did not say what the
# database needed. That is the same defect publish_durable_file() was written for, in the one file
# that is read by a service the installer has just stopped and is about to start.
#
# The render happens FIRST and INTO A VARIABLE, so a failure while producing the content cannot
# reach the publication at all — a pipeline would have renamed whatever bytes it had received
# before the producer died. Command substitution strips trailing newlines and `printf '%s\n'`
# restores the single one the heredoc ends with, so the published bytes are the rendered bytes.
# The upload scanner settings are written as constants by a first install and are the operator's to
# tune afterwards (a re-run used to put them all back to `disabled`).
FILE_SCAN_MODE="$(existing_env FILE_SCAN_MODE disabled)"
FILE_SCAN_COMMAND_ARGV="$(existing_env FILE_SCAN_COMMAND_ARGV)"
FILE_SCAN_COMMAND="$(existing_env FILE_SCAN_COMMAND)"
FILE_SCAN_NAME="$(existing_env FILE_SCAN_NAME)"
FILE_SCAN_ENV_ALLOWLIST="$(existing_env FILE_SCAN_ENV_ALLOWLIST PATH,HOME,TMPDIR,TEMP,TMP,LANG,LC_ALL)"
FILE_SCAN_TIMEOUT_MS="$(existing_env FILE_SCAN_TIMEOUT_MS 30000)"

render_app_env_file() {
cat <<EOF
# One Two Inventory — generated by install.sh on ${ENV_FILE_GENERATED_AT}

NODE_ENV=production
# What this deployment IS, as opposed to what it was built as. NODE_ENV is set
# by the build and says "production" on stage and on a test rig too, so it
# cannot be the thing that exempts production from a guard (o3d-l89a).
IMS_INSTANCE_ROLE=production
APP_PORT=${APP_PORT}
AUTH_SECRET=${AUTH_SECRET}
SETTINGS_ENCRYPTION_KEY=${SETTINGS_ENCRYPTION_KEY}

DATABASE_URL=${DATABASE_URL}
NEXT_PUBLIC_APP_URL=https://${APP_DOMAIN}
AUTH_URL=https://${APP_DOMAIN}

REDIS_URL=${REDIS_URL}
REDIS_PASSWORD=${REDIS_PASSWORD_ENV}
REDIS_KEY_PREFIX=${REDIS_KEY_PREFIX}

WC_STORE_URL=${WC_STORE_URL}
WC_CONSUMER_KEY=${WC_CONSUMER_KEY}
WC_CONSUMER_SECRET=${WC_CONSUMER_SECRET}
WC_WEBHOOK_SECRET=${WC_WEBHOOK_SECRET}
# Order status filter, webhook-vs-polling and the poll interval are application
# settings (Settings -> Sync -> WooCommerce), not env vars. Writing them here
# produced lines nothing read (o3d-tj6v).

# Xero client id/secret live in the settings table (Settings -> Integrations ->
# Xero). Tokens are encrypted in Postgres, so there is no XERO_TOKEN_PATH.
# XERO_TENANT_ID is DEPRECATED and no longer written by the installer (o3d-9tbz). It is
# still read, as a single-organisation form of XERO_ALLOWED_TENANT_IDS, so that existing
# installs that set it are protected — new installs should use the allow-list below.
# Which Xero organisations this instance may use (o3d-9tbz). Comma-separated, blank =
# unrestricted. Set an ID-based control on every non-production install: it is the only
# tenant control that survives a database reset. A tenantId is an identity; an
# organisation NAME is not (Xero names are neither unique nor fixed), so
# XERO_ALLOWED_TENANT_NAMES only NARROWS the ids and must not be the only control.
# On a test rig connected to Xero's Demo company, XERO_REQUIRE_DEMO_ORG=true is the
# control to set: it is proven from Xero's own IsDemoCompany flag, so it needs no
# maintenance when the Demo organisation is re-created with a new tenantId AND it does
# not have to enumerate organisations in advance the way a deny-list does.
# XERO_ALLOWED_TENANT_IDS=
# XERO_BLOCKED_TENANT_IDS=
# XERO_ALLOWED_TENANT_NAMES=
# XERO_REQUIRE_DEMO_ORG=false

CRON_SECRET=${CRON_SECRET}

NEXT_PUBLIC_TURNSTILE_SITE_KEY=${NEXT_PUBLIC_TURNSTILE_SITE_KEY}
TURNSTILE_SECRET_KEY=${TURNSTILE_SECRET_KEY}

BACKUP_DIR=${BACKUP_DIR}
UPLOAD_STORAGE_DIR=${UPLOAD_STORAGE_DIR}
PUBLIC_UPLOAD_STORAGE_DIR=${PUBLIC_UPLOAD_STORAGE_DIR}
INVOICE_PDF_STORAGE_DIR=${INVOICE_PDF_STORAGE_DIR}
FILE_SCAN_MODE=${FILE_SCAN_MODE}
FILE_SCAN_COMMAND_ARGV=${FILE_SCAN_COMMAND_ARGV}
FILE_SCAN_COMMAND=${FILE_SCAN_COMMAND}
FILE_SCAN_NAME=${FILE_SCAN_NAME}
FILE_SCAN_ENV_ALLOWLIST=${FILE_SCAN_ENV_ALLOWLIST}
FILE_SCAN_TIMEOUT_MS=${FILE_SCAN_TIMEOUT_MS}
EOF
}

# Ownership and mode travel with the publication rather than following it: publish_durable_file()
# applies both to the temporary file, before the barrier and before the rename, so there is no
# instant at which ${APP_DIR}/.env exists as a file the application account cannot read.
#
# IT RETURNS A STATUS AND EVERY CALLER ACTS ON IT. The old writer could not fail visibly — `cat >`
# under `set -e` aborted the script from wherever it stood, and the `chown` and `chmod` after it
# were not checked at all, so a refused chown left the trap claiming the file agreed with the
# server.
# EVERY KEY THE PREVIOUS .env HAD AND THIS TEMPLATE DOES NOT OWN IS CARRIED OVER (D4 re-run).
# The file used to be rewritten from the template alone, so a hand-added TRUSTED_PROXY_IPS (which
# preflight:production asks for) or XERO_ALLOWED_TENANT_IDS vanished on the next re-run with no
# word said. Prints, for the keys the rendered text does not set, `KEY=value` exactly as read.
#
# THE ADMIN CREDENTIAL IS THE ONE THING THAT IS NEVER CARRIED. db_admin_credential_load() already
# refuses a run whose application .env defines DEPLOY_ADMIN_DATABASE_URL, long before this point;
# this is the second lock on the same door, so a future change to that load cannot turn the
# preservation into a way of copying the credential forward.
env_key_is_admin_credential() {
  [[ "$1" == DEPLOY_ADMIN* || "$1" == *ADMIN_DATABASE_URL* ]]
}

# WHICH UNOWNED KEYS MAY BE CARRIED INTO THE APPLICATION'S .env AT ALL (review of the re-run preservation).
# Naming the deploy admin variable was not enough: a hand-added DIRECT_URL, MIGRATION_DATABASE_URL or
# PGPASSWORD holding the admin connection would have gone through. The rule is generic and errs toward
# not carrying: a key whose NAME looks like a database connection, or whose VALUE is a PostgreSQL URL, a
# URL with a password in it, or contains the deploy admin's password or role, is NOT carried over. That
# is reported by key name, line number and reason (never the value) and the old file is in the backup, so
# the cost of a false positive is one line copied back by hand. Sets ENV_REFUSAL_REASON; returns 0 when
# the key may be carried.

ENV_REFUSED_KEYS=()
declare -A ENV_PRESERVED_EFFECTIVE=()
env_key_is_security_control() {
  local k
  for k in "${ENV_PRESERVE_SECURITY_KEYS[@]}"; do
    [[ "${k}" == "$1" ]] && return 0
  done
  return 1
}
render_preserved_env_keys() {
  local rendered="$1" key line i j
  local -A owned=()
  local -a kept=()
  ENV_KEPT_KEYS=()
  ENV_REFUSED_KEYS=()
  ENV_PRESERVED_EFFECTIVE=()
  ENV_PRESERVED_BLOCK=""
  while IFS= read -r line; do
    [[ "${line}" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]] && owned["${BASH_REMATCH[1]}"]=1
  done <<< "${rendered}"
  for key in "${!EXISTING_ENV[@]}"; do
    [[ -z "${owned[${key}]-}" ]] || continue
    if env_key_is_admin_credential "${key}"; then
      error "${APP_DIR}/.env defines ${key}. That file belongs to the application account and must never hold the deploy admin credential, so it is not carried into the new file; move it to ${DB_ADMIN_CREDENTIAL_FILE}."
      return 1
    fi
    # (1) named on the list of settings a re-run carries; (2) a value (as the loader reads it) of the shape that setting
    # can have; (3) no admin material, no escape deeper than the screen looks. Anything else is dropped and reported -- except
    # a security setting, which the up-front gate has already refused the run over, so reaching here with one is a defect.
    if ! env_preserve_decision "${key}" "${EXISTING_ENV[${key}]}"; then
      if env_key_is_security_control "${key}"; then
        error "${key} ${ENV_SECURITY_KEY_UNCARRIABLE_MESSAGE}"
        return 1
      fi
      ENV_REFUSED_KEYS+=("${key} (line ${EXISTING_ENV_LINENO[${key}]:-?}): ${ENV_REFUSAL_REASON}")
      continue
    fi
    ENV_PRESERVED_EFFECTIVE["${key}"]="${ENV_PRESERVE_VALUE}"
    kept+=("${key}")
  done
  ((${#kept[@]} == 0)) && return 0
  # Sorted in bash itself (insertion sort over a handful of names): no subprocess whose failure this
  # errexit-suspended body could not see.
  for ((i = 0; i < ${#kept[@]}; i++)); do
    key="${kept[i]}"
    for ((j = i - 1; j >= 0; j--)); do
      [[ "${ENV_KEPT_KEYS[j]}" > "${key}" ]] || break
      ENV_KEPT_KEYS[j + 1]="${ENV_KEPT_KEYS[j]}"
    done
    ENV_KEPT_KEYS[j + 1]="${key}"
  done
  ENV_PRESERVED_BLOCK=$'\n# Kept from the previous .env by install.sh (not set by the installer)\n'
  local canonical
  for key in "${ENV_KEPT_KEYS[@]}"; do
    env_canonical_value "${ENV_PRESERVED_EFFECTIVE[${key}]}" canonical
    ENV_PRESERVED_BLOCK+="${key}=${canonical}"$'\n'
  done
}

# A TIMESTAMPED, MODE-600, ROOT-OWNED COPY OF WHAT IS ABOUT TO BE REPLACED, in the root-only directory the admin
# credential already lives in (${DB_ADMIN_CREDENTIAL_DIR}, root, 0700) and NOT under the application tree: it
# holds every key the rewrite drops, secrets included, and the application account must not be able to read
# it, replace it, or point its name somewhere else. It is written from the lines this run read at the start
# (not re-read from a path the application account can swap) with the same publication primitive as .env.
# Never pruned by this script: deleting an operator's backup is not the installer's call.
#
# THE NAME IS RESERVED BEFORE ANYTHING IS PUBLISHED TO IT. Second-resolution names collided inside one second
# (two runs, or a retry) and the second publication replaced the first run's backup. The candidate carries the
# second, this process id and a counter, and is created exclusively (noclobber is O_EXCL: it also refuses a
# symlink planted at the name); the first name that is free is the backup.
ENV_BACKUP_FILE=""
write_env_backup() {
  [[ "${ENV_FILE_STATE}" == "read" && "${#EXISTING_ENV_RAW[@]}" -gt 0 ]] || return 0
  local stamp candidate n=0
  stamp="$(date -u +%Y%m%dT%H%M%SZ)" || return 1
  # Created by this root process under umask 077; an EXISTING directory is judged, never re-moded, and a wrong
  # one is refused rather than repaired (the same rule write_admin_credential_file applies to it).
  if [[ ! -d "${DB_ADMIN_CREDENTIAL_DIR}" ]]; then
    ( umask 077; mkdir -p "${DB_ADMIN_CREDENTIAL_DIR}" ) || return 1
  fi
  [[ "$(LC_ALL=C stat -c '%u:%a' -- "${DB_ADMIN_CREDENTIAL_DIR}" 2> /dev/null)" == "$(id -u):700" ]] || {
    error "${DB_ADMIN_CREDENTIAL_DIR} must be owned by root with mode 0700 and is not, so the backup of the previous .env cannot be kept there. Fix its owner and mode as root and re-run."
    return 1
  }
  ENV_BACKUP_FILE=""
  while ((n < 1000)); do
    candidate="${DB_ADMIN_CREDENTIAL_DIR}/previous-app-env-${stamp}-$$-${n}"
    if (set -o noclobber; : > "${candidate}") 2> /dev/null; then
      ENV_BACKUP_FILE="${candidate}"
      break
    fi
    n=$((n + 1))
  done
  [[ -n "${ENV_BACKUP_FILE}" ]] || return 1
  printf '%s\n' "${EXISTING_ENV_RAW[@]}" | publish_durable_file "${ENV_BACKUP_FILE}" "${ENV_BACKUP_OWNER}" 600 || { ENV_BACKUP_FILE=""; return 1; }
}

# WHAT THE REWRITE KEPT AND CHANGED, by NAME ONLY: a value can be a secret.
print_env_rewrite_summary() {
  local rendered="$1" line key entry
  local -a changed=() added=()
  [[ "${ENV_FILE_STATE}" == "read" ]] || return 0
  while IFS= read -r line; do
    [[ "${line}" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    if [[ -z "${EXISTING_ENV[${key}]+x}" ]]; then
      added+=("${key}")
    elif [[ "${EXISTING_ENV[${key}]}" != "${BASH_REMATCH[2]}" ]]; then
      changed+=("${key}")
    fi
  done <<< "${rendered}"
  info "The previous ${APP_DIR}/.env was replaced. Backup (root-only, mode 600): ${ENV_BACKUP_FILE:-<none>}"
  info "  kept as it was, not set by the installer (${#ENV_KEPT_KEYS[@]}): ${ENV_KEPT_KEYS[*]:-none}"
  info "  values this run changed (${#changed[@]}): ${changed[*]:-none}"
  info "  keys this run added (${#added[@]}): ${added[*]:-none}"
  if ((${#ENV_REFUSED_KEYS[@]} > 0)); then
    warn "  ${#ENV_REFUSED_KEYS[@]} key(s) were NOT carried into the new file; they are in the root-only backup, verbatim (values are never printed):"
    for entry in "${ENV_REFUSED_KEYS[@]}"; do
      warn "    ${entry}"
    done
  fi
  if ((${#EXISTING_ENV_UNCLASSIFIED[@]} > 0)); then
    warn "  ${#EXISTING_ENV_UNCLASSIFIED[@]} line(s) of the previous file are not plain KEY=VALUE (line numbers: ${EXISTING_ENV_UNCLASSIFIED[*]}) and were NOT carried over; they are in the backup."
  fi
}

ENV_KEPT_KEYS=()
ENV_PRESERVED_BLOCK=""
ENV_LAST_RENDERED=""
write_app_env_file() {
  local rendered
  rendered="$(render_app_env_file)" || return 1
  [[ -n "${rendered}" ]] || return 1
  render_preserved_env_keys "${rendered}" || return 1
  write_env_backup || return 1
  printf '%s\n%s' "${rendered}" "${ENV_PRESERVED_BLOCK}" | publish_durable_file "${APP_DIR}/.env" "${APP_USER}:${APP_USER}" 600 || return 1
  ENV_LAST_RENDERED="${rendered}"
  return 0
}

write_app_env_file || die "${APP_DIR}/.env could not be written. Nothing has been stopped and nothing has been migrated; the file at that path is whatever the previous run left there, complete and unchanged — it is published by rename, so there is no half-written state to clean up."
success ".env written to ${APP_DIR}/.env"
print_env_rewrite_summary "${ENV_LAST_RENDERED}"
write_admin_credential_file || die "${DB_ADMIN_CREDENTIAL_FILE} could not be written. Nothing has been stopped and nothing has been migrated; the admin credential stays where it was, with root."
# The publication the interrupted-rotation journal was waiting for has now happened, and it named
# DB_PASSWORD_EFFECTIVE — which reconcile_interrupted_role_rotation() has already set to the
# credential the SERVER answered to. Cases (2) and (3) end here; case (1) ends here having changed
# nothing.
resolve_role_rotation_journal_after_env_publication

# ---------------------------------------------------------------------------
# 11. Install dependencies and build
# ---------------------------------------------------------------------------
header "Installing npm dependencies"

# npm 11 (Node 26) only runs a dependency's install script when package.json's allowScripts covers
# it (o3d-0yepo). The "install-scripts" warning is therefore NOT filtered out below: it is the one
# line that says a package was left half-installed.
run_as_user "${APP_USER}" npm ci --include=dev --prefix "${APP_DIR}" 2>&1 | \
  grep -Ev "^npm warn (deprecated|EBADENGINE|cleanup|config|ERESOLVE|peer)" || true
compgen -G "${APP_DIR}/node_modules/@prisma/engines/schema-engine-*" >/dev/null \
  || die "npm ci finished but the Prisma schema engine is not in ${APP_DIR}/node_modules/@prisma/engines: its lifecycle script did not run (npm 11 skips scripts package.json's allowScripts does not cover). Nothing has been migrated. Check allowScripts in package.json, then run: npm rebuild --foreground-scripts @prisma/engines prisma esbuild unrs-resolver ssh2"
success "Dependencies installed."

# ---------------------------------------------------------------------------
# 10a. Detect an upgrade, and adopt any fence a previous run left standing (o3d-2sm1.3)
#
# See "THE UPGRADE CUTOVER FENCE" at the top of this file for why. In short: this
# installer is a supported way to upgrade an existing installation, and it used to
# migrate with the old service and the old crontab still writing. Nothing below starts
# anything again on a failure.
#
# ADOPTION AND THE FENCE PREFLIGHT COME BEFORE THE BUILD, THE STOP COMES AFTER IT
# (o3d-2sm1.5, Codex r4 CRITICAL). This block used to run the stop, the drain, the
# migration and the verification and only THEN seed, bootstrap and build — which inverts
# this branch's founding premise on the one entrypoint the docs say follows the same
# sequence. A TypeScript error costs nothing on deploy.sh; here it left the service
# stopped, cron fenced, the schema migrated and the connection fence held. So: adopt here,
# build here, and stop below.
# ---------------------------------------------------------------------------
MIGRATION_DATABASE_URL="${DATABASE_URL}"

# WHICH PATH THIS RUN TAKES, AND WHAT HAS TO BE TRUE TO SKIP THE FENCE (o3d-2sm1.5 r36, Codex
# CRITICAL). TWO independent questions, and EITHER answer sends this run down the fenced path:
#
#   1. Is there something on THIS HOST to break?      upgrade_in_place()
#   2. Did THIS RUN create the database it will migrate?  first_install_exemption_available()
#
# The second used to be assumed from the first. It is not implied by it and never was: a fresh
# application host pointed at an existing remote database answers "nothing here to break" and
# "someone else's live data" at the same time, and the old branch let that run migrate unfenced.
# So the exemption is granted only when BOTH come back, and anything the installer cannot
# positively establish — every external database, every pre-existing local one, every
# indeterminate result — falls to the fenced path.
if upgrade_in_place; then
  FENCED_CUTOVER=true
  CUTOVER_REASON="an existing installation was found on this host: a service unit, a live crontab, a PM2 instance or a process running in ${APP_DIR}"
elif ! first_install_exemption_available; then
  FENCED_CUTOVER=true
  CUTOVER_REASON="${FIRST_INSTALL_EXEMPTION_REFUSAL}"
fi

if ${FENCED_CUTOVER}; then
  UPGRADE_EXISTING=true
  header "This run is a cutover — the migration window will be fenced"
  info "${CUTOVER_REASON}"

  # Installed before anything is armed, so that a kill or a power cut anywhere below
  # leaves the marker, the drop-in and a stopped service rather than a running one.
  trap on_cutover_exit EXIT

  # BEFORE ANYTHING IS STOPPED, AND BEFORE THE BUILD. A database this run did not create has
  # to be held closed while its schema moves — whether the writer is this host's own previous
  # installation or somebody else's, which is the case the second branch question added — and
  # discovering at the drain step that it cannot be would cost an outage for a missing
  # environment variable, or, once, for a missing node module.
  require_fenceable_database

  CUTOVER_STEP="adopt"
  # A fence a previous run left standing is adopted here, so a rebuild that has to run
  # inside a HELD fence gets MIGRATION_DATABASE_URL before the build needs it.
  acquire_cutover_lock
  import_legacy_cutover_state
  adopt_existing_fence

  # AND ONLY NOW IS THE DATABASE'S ROLE TOUCHED (o3d-2sm1.5 r37, Codex HIGH). Everything above
  # this line either asked a question or created something that did not exist; every refusal
  # above it — no DEPLOY_ADMIN_DATABASE_URL, no fence artefact, a preflight the database itself
  # rejected, a cutover lock somebody else holds — therefore lands on a database whose
  # application role still has the password its existing clients are using, and whose owner is
  # unchanged. The fence has been proved possible, and an adopted one is already standing.
  provision_database_role_and_privileges
else
  # A ROTATION HAS NOWHERE SAFE TO HAPPEN ON THIS PATH (o3d-2sm1.5 r38, Codex HIGH). The exemption
  # says THIS run created THIS database, so nothing is serving it — but the ROLE is cluster-wide
  # and DB_PASSWORD_ROTATION_PENDING is only ever set over a role this run did NOT create. It is
  # therefore somebody else's role, on some other database, with no window to fence and no service
  # to stop. Refused here, before the build and before anything is written to the database.
  if ${DB_PASSWORD_ROTATION_PENDING}; then
    die "A password different from the installed one was supplied for '${DB_USER}', but this run has taken the first-install exemption: it created database '${DB_NAME}' itself and there is no existing installation to stop and no migration window to fence. The role '${DB_USER}' was ALREADY on this server, so rotating it would take the credential away from whatever else uses it, with nothing held closed. Re-run with the password that role already has, or rotate it deliberately on the server first. NOTHING HAS BEEN MIGRATED and the role's password is UNCHANGED."
  fi

  first_install_fence_policy

  # Nothing is serving, no crontab is live, and create_database_and_record_newness() proved this
  # run created the database on the server it is about to migrate — so there is no client whose
  # credentials this can take away.
  provision_database_role_and_privileges
fi

# ---------------------------------------------------------------------------
# 11b. Build — while the existing installation is still serving the OLD schema
#
# The long step, and the one most likely to reject a release. Everything that can say no
# must say it here, where the predecessor is still up and the schema has not moved.
# ---------------------------------------------------------------------------
CUTOVER_STEP="build"
header "Generating Prisma client"

cd "${APP_DIR}"
prisma_generate_rc=0
run_as_user_db \
  npx prisma generate --schema prisma/schema.prisma || prisma_generate_rc=$?
# A BUILD IS A DATABASE CONSUMER TOO, ON THE RECOVERY PATH (o3d-secops r33, Codex HIGH 1). On an
# ordinary run this is a no-op: no fence is standing yet, so pin_migration_window() returns at once.
# On a run that ADOPTED a standing fence it is not -- the migration URL is live by then, the sampler
# is armed, and this step reaches the database through the same movable string as everything below.
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The Prisma client generation"
[[ "${prisma_generate_rc}" -eq 0 ]] || die "prisma generate exited ${prisma_generate_rc} — see above. The existing installation has NOT been stopped and nothing has been migrated."
success "Prisma client generated."

header "Building Next.js application (existing installation still serving)"

# DATABASE_URL is passed explicitly (Next.js does not override an inherited value with
# the one in .env) so that a build inside an ADOPTED, still-held fence goes through the
# privileged connection. Outside one, MIGRATION_DATABASE_URL IS DATABASE_URL and nothing
# changes; inside one, without it, anything the build touches in the database fails with
# "permission denied for database" — the fence working as intended, presenting as a build
# error.
build_rc=0
NODE_OPTIONS="${BUILD_NODE_OPTIONS}" run_as_user_db \
  npm run build --prefix "${APP_DIR}" || build_rc=$?
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The build"
[[ "${build_rc}" -eq 0 ]] || die "Build failed — see above. The existing installation has NOT been stopped and nothing has been migrated."
success "Build complete."

CUTOVER_STEP="validate"
[[ -f "${APP_DIR}/.next/BUILD_ID" ]] || die \
  ".next/BUILD_ID is missing after the build — refusing to stop a working installation for an artefact that is not there."
success "Artefact validated: BUILD_ID $(cat "${APP_DIR}/.next/BUILD_ID")."

# ---------------------------------------------------------------------------
# 10c. Stop and drain every writer — ONLY when there is one
# ---------------------------------------------------------------------------
if ${UPGRADE_EXISTING}; then
  header "Stopping and draining every writer"

  CUTOVER_STEP="fence-writers"
  # BEFORE the stop and long before the migration: a fence installed on the way out
  # does not exist for a run that is killed. Failing to install it HERE costs nothing —
  # the old version is still up, the schema has not moved, and FENCE_ARMED is still
  # false, so no failure banner claims an outage that has not happened.
  #
  # PHASE `arming`: everything between here and the stop is reversible, and the exit trap
  # reverses it — the crontab goes back and the drop-in and marker this run wrote are
  # removed, WITHOUT stopping anything.
  CUTOVER_ARMING=true

  install_reboot_fence "install.sh cutover started $(date -Iseconds)" \
    || die "Refusing to stop the existing service without a verified reboot fence: a reboot mid-migration would start it again against a migrated schema."

  # THE CRON FENCE USED TO BE HERE, AND THAT WAS THE RACE (o3d-p9dq, Codex r26 HIGH).
  #
  # `fence_cron` snapshots the crontab, backs the snapshot up verbatim and replaces the crontab
  # with a commented-out copy. Run at this point, the predecessor is still serving and six server
  # actions can start a reconciliation from a browser at any moment — so a schedule an operator
  # saved between the snapshot and the replacement was written into a crontab this run was about
  # to overwrite, and the verbatim backup restored later did not contain it. The database and the
  # UI went on reporting the job enabled and nothing was scheduled to run it.
  #
  # AND ADDING THE FLOCK HERE WOULD NOT HAVE CLOSED IT. On the rollout that introduces the lock the
  # predecessor was built before the lock existed: it excludes itself with a PostgreSQL advisory
  # lock, or with nothing, and an flock taken here would have serialized this script against no
  # one. The exclusion that reaches a process built before this protocol is that it is not running.
  #
  # So the fence has moved below the stop, the legacy-launcher sweep and the port drain — see
  # "Fencing the cron writers" further down. What stays here is the REBOOT fence, which must be
  # installed before anything is stopped because a fence installed on the way out does not exist
  # for a run that is killed.

  # PHASE `stopping`: from the next statement on, something has been asked to stop and
  # nothing may start it again. Every failure before this point takes the reversible branch
  # in the trap (o3d-2sm1.5, Codex r7 HIGH).
  FENCE_ARMED=true
  # ...and the transition is on disk before `systemctl stop` runs, not after it.
  persist_stop_requested

  info "systemctl stop ${APP_NAME}.service"
  systemctl stop "${APP_NAME}.service" >/dev/null 2>&1 || true

  # AND THE LAUNCHERS THE UNIT DOES NOT COVER. A PM2-managed instance and a stray
  # app-directory node process are writers exactly like the unit is, and this block used to
  # run AFTER the migration — so on a PM2 installation the old binary served the whole
  # window (o3d-2sm1.4, Codex r3 HIGH).
  stop_legacy_launchers

  # AND THE DRAIN IS PROVED, NOT ATTEMPTED (o3d-p9dq, Codex r27 HIGH #3). This block used to run
  # only `if command -v ss` and fall straight through to the fence when it did not — a missing tool
  # read as a proof of absence, at the one proof the fence below now rests on. require_port_drained
  # answers only from a census that actually ran; everything else is fatal here, BEFORE the crontab
  # is fenced and long before anything is migrated.
  require_port_drained "${APP_PORT:-}" || die \
    "The drain could not be PROVED before fencing the cron writers and migrating: ${PORT_DRAIN_REASON}. Since the cron fence moved below the stop, \"nothing is serving\" is the premise it rests on — the exclusion that reaches a predecessor built before the shared lock is that it is not running, and no lock this script takes can substitute for it. Install iproute2, or stop whatever still holds the port, and re-run. NOTHING HAS BEEN MIGRATED."
  success "Nothing is serving ${APP_NAME} any more."

  # ---------------------------------------------------------------------------
  # AND ONLY NOW ARE THE CRON WRITERS FENCED (o3d-p9dq, Codex r26 HIGH).
  #
  # Nothing is serving: the unit is stopped, the legacy launchers are stopped and the port has just
  # been proved free. That is what makes the snapshot below safe against a PREDECESSOR build, which
  # no lock of ours can reach. `fence_cron` additionally holds the shared crontab flock across its
  # own `crontab -l` and `crontab -`, which is what makes it safe against everything that comes
  # after — a reconciliation from a process running this build, and the other two entrypoints.
  #
  # STILL BEFORE THE DRAIN-VERIFY BELOW: a cron tick that opens a database connection is exactly
  # what `check-db-writers.mjs` is about to refuse, so the writers are commented out first and the
  # probe then asks whether the room is empty.
  # ---------------------------------------------------------------------------
  CUTOVER_STEP="fence-cron"
  header "Fencing the cron writers"
  fence_cron

  CUTOVER_STEP="drain-verify"
  # The FENCE shuts the door for the rest of the window; only then does the PROBE
  # assert the room is empty. The probe alone is a snapshot — it closes its connection
  # and the migration opens its own afterwards with nothing holding the gap.
  fence_db_connections
  info "Asking Postgres whether anything else is still connected..."
  drain_probe_rc=0
  run_as_user_db \
      node "${APP_DIR}/scripts/check-db-writers.mjs" \
    || drain_probe_rc=$?
  # Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
  pin_migration_window "The drain probe"
  [[ "${drain_probe_rc}" -eq 0 ]] || die "Another client is still connected to the target database. Stop it and re-run; the migration has NOT been applied."
  success "No other client backends on the target database."

  # AND ONLY NOW MAY A WORKING CREDENTIAL BE TAKEN AWAY (o3d-2sm1.5 r38, Codex HIGH). Nothing is
  # serving, the reboot fence is standing, the crontab is fenced, the port is free, the connection
  # fence is up and the database has just said no other backend is attached. This is a no-op
  # unless the operator supplied a password different from the installed one.
  CUTOVER_STEP="rotate-credential"
  rotate_database_password_in_fenced_window
else
  info "No existing installation: nothing is serving and no crontab is live, so there is"
  info "no writer to stop and no cutover to fence."
fi

header "Running database migrations"

# The Prisma client was generated in the build step above, while the predecessor was still
# serving; regenerating it here would only add work to the stopped window.
cd "${APP_DIR}"
CUTOVER_STEP="migrate"
# FROM HERE THE SCHEMA MAY HAVE MOVED. Recorded ON DISK and flushed BEFORE the command, not
# after it and not from the exit trap: an interrupted, half-applied or SIGKILLed migration
# is exactly what this flag exists for, and one that only ever reached shell memory is false
# for every one of those cases.
mark_schema_touched
migrate_rc=0
run_as_user_db \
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
[[ "${migrate_rc}" -eq 0 ]] || die "prisma migrate deploy exited ${migrate_rc} — see above. THE SCHEMA MAY HAVE PARTLY MOVED: a migration that fails part-way has applied what ran before the statement that failed. The step above has just been placed on the server this run fenced, so what it applied is on that server. Nothing has been started and the connection fence is STILL UP."
success "Database migrations applied."

header "Validating database schema"

drift_rc=0
run_as_user_db \
  node "${APP_DIR}/scripts/check-prisma-drift.mjs" || drift_rc=$?
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The drift check"
[[ "${drift_rc}" -eq 0 ]] || die "The deployed schema does not match prisma/schema.prisma — see above. Nothing has been started."
success "Database schema matches prisma/schema.prisma."

# AND THAT THE APPLICATION CAN ACTUALLY USE WHAT JUST LANDED (o3d-2sm1.5, Codex r4 CRITICAL).
# Everything above — prisma, the drift check — runs on the ADMIN connection, which owns
# whatever the migration created and reads all of it. So an ownership mistake in a fenced
# window was invisible to the entire pipeline: success reported, and every request touching
# the new table failing with "permission denied". This asks the database about the
# APPLICATION role, the one question none of the other steps ask.
header "Checking the application role can use what the migration created"

object_access_rc=0
run_as_user_db \
  node "${DB_OBJECT_ACCESS_SCRIPT}" --require-entry --state-file="${DB_FENCE_STATE}" \
  || object_access_rc=$?
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The object-access check"
[[ "${object_access_rc}" -eq 0 ]] || die "The migration left objects the application role cannot use — see above. Nothing has been started."
success "The application role can use everything in the database."

# ---------------------------------------------------------------------------
# 10b. The migrations' own verification checks
#
# A migration declares them in prisma/migrations/<name>/verify.sql, and they run after
# the schema has moved and BEFORE anything is started. This installer used not to run
# them at all, which meant the one upgrade path most likely to be used by someone who
# does not know the deploy order was also the one with no second line of defence.
# ---------------------------------------------------------------------------
CUTOVER_STEP="verify-migrations"
header "Running the migrations' own verification checks"

verify_hook_rc=0
run_as_user_db \
  node "${APP_DIR}/scripts/run-migration-verifications.mjs" --require-entry \
  || verify_hook_rc=$?
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The verification hook"
[[ "${verify_hook_rc}" -eq 0 ]] || die "A migration's verification check did not return zero. Nothing has been started."
success "Every declared verification check returned zero (the coverage report above says what was NOT declared)."

header "Seeding database"

seed_rc=0
run_as_user_db env SEED_TEST_ADMIN="false" \
  npm run db:seed --prefix "${APP_DIR}" || seed_rc=$?
# Status captured, pin first, failure propagated after it (o3d-secops r34, Codex HIGH 2).
pin_migration_window "The seed"
[[ "${seed_rc}" -eq 0 ]] || die "The database seed exited ${seed_rc} — see above. Nothing has been started."
success "Database seed applied."

# DECLARED OUTSIDE THE BRANCH, because the closing gate below reads them whether or not this
# branch ran (o3d-secops r34, Codex HIGH 2), and `set -u` would kill the run otherwise.
bootstrap_rc=0
bootstrap_ran=0
if [[ -n "${DEFAULT_ADMIN_EMAIL}" || -n "${SMTP_HOST}" || -n "${SMTP_FROM_EMAIL}" || -n "${APP_DOMAIN}" || -n "${WC_STORE_URL}" ]]; then
  header "Bootstrapping default admin and seeded settings"
  BOOTSTRAP_SCRIPT="${APP_DIR}/scripts/provision-instance.mjs"
  [[ -f "${BOOTSTRAP_SCRIPT}" ]] || BOOTSTRAP_SCRIPT="/root/provision-instance.mjs"

  # THE VALUES TRAVEL IN THE ENVIRONMENT, NEVER ON A COMMAND LINE (o3d-kb3dq). `run_as_user_db env NAME=value ... node`
  # puts every value in the argv of the runuser/env processes, which any local account can read out of `ps` for the
  # life of the step: the default administrator's password, the SMTP password and the WooCommerce secret. Exporting
  # them inside a subshell puts them in the environment instead (readable by root and the owner only), and runuser
  # hands that environment to the application account, which is how DATABASE_URL already travels.
  bootstrap_with_env() {
  (
    export DEFAULT_ADMIN_NAME="${DEFAULT_ADMIN_NAME}"
    export DEFAULT_ADMIN_EMAIL="${DEFAULT_ADMIN_EMAIL}"
    export DEFAULT_ADMIN_PASSWORD="${DEFAULT_ADMIN_PASSWORD}"
    export NOTIFICATION_EMAIL="${NOTIFICATION_EMAIL:-}"
    export APP_DOMAIN="${APP_DOMAIN}"
    export PUBLIC_APP_URL="https://${APP_DOMAIN}"
    export SMTP_HOST="${SMTP_HOST}"
    export SMTP_PORT="${SMTP_PORT}"
    export SMTP_USER="${SMTP_USER}"
    export SMTP_PASS="${SMTP_PASS}"
    export SMTP_SECURE="${SMTP_SECURE}"
    export SMTP_FROM_NAME="${SMTP_FROM_NAME}"
    export SMTP_FROM_EMAIL="${SMTP_FROM_EMAIL}"
    export SMTP_REPLY_TO="${SMTP_REPLY_TO}"
    export WC_STORE_URL="${WC_STORE_URL}"
    export WC_CONSUMER_KEY="${WC_CONSUMER_KEY}"
    export WC_CONSUMER_SECRET="${WC_CONSUMER_SECRET}"
    # o3d-djqf1: lets the seed write email_smtp_pass as ciphertext.
    export SETTINGS_ENCRYPTION_KEY="${SETTINGS_ENCRYPTION_KEY}"
    "$@"
  )
  }
  bootstrap_with_env run_as_user_db node "${BOOTSTRAP_SCRIPT}" || bootstrap_rc=$?
  # ITS PLACEMENT IS THE CLOSING GATE BELOW (o3d-secops r34, Codex HIGH 2), so the status is
  # carried past the `fi` and BOTH the refusal and the success line come after it: a
  # bootstrap the gate is about to refuse must not have been reported complete first.
  bootstrap_ran=1
fi

# AND ONLY NOW IS IT ASKED WHERE ALL OF THAT LANDED (o3d-secops r32, Codex HIGH 2 / o3d-mzcp;
# moved below the seed and the bootstrap in r33, Codex HIGH 1).
#
# THE GATE HAS TO SIT AFTER THE LAST DATABASE CONSUMER, AND THERE ARE SEVEN OF THEM ON THIS
# ENTRYPOINT, not the five the r32 comment counted. In order: the drain probe, `prisma migrate
# deploy`, the drift check, the object-access check, the verification hook -- AND THEN `db:seed`
# AND `provision-instance.mjs`, which are the two this gate used to run in front of. Both write,
# both go through the same movable ${MIGRATION_DATABASE_URL}, and nothing looked at either of them
# afterwards: a DNS change, a proxy or a failover taking effect after the old position sent the
# seed, the default administrator, the SMTP configuration and the WooCommerce credentials to
# another cluster and returned, and the run then attested against the original server and started
# the application there.
#
# Each of the seven is also placed individually by pin_migration_window() as it finishes -- see the
# section above that function -- so this is the last link of a chain rather than the only one.
# Still before the application is started, because starting is the first thing that would SERVE a
# schema this run cannot place.
#
# AND BEFORE THE BOOTSTRAP'S OWN FAILURE IS PROPAGATED (o3d-secops r34, Codex HIGH 2). The
# bootstrap is the LAST consumer, so this gate is its placement; exiting on its status before
# the gate ran left the whole window unplaced on exactly the run where the default
# administrator, the SMTP configuration and the WooCommerce credentials may have been written
# to another cluster.
require_migration_landed_on_fenced_server
[[ "${bootstrap_rc}" -eq 0 ]] || die "The bootstrap of the default administrator and the seeded settings exited ${bootstrap_rc} — see above. Nothing has been started."
if [[ "${bootstrap_ran}" == "1" ]]; then success "Bootstrap configuration complete."; fi

# The build does NOT live here any more (o3d-2sm1.5, Codex r4 CRITICAL). It ran above,
# before the stop, with the existing installation still serving the old schema — which is
# the order deploy.sh and update.sh have and the order the docs describe for all three. A
# build in this position spends minutes of a stopped window on the step most likely to fail,
# and a TypeScript error here left the service stopped, cron fenced, the schema migrated and
# the connection fence held.
#
# The SEED and the BOOTSTRAP above deliberately did NOT move with it. They are not
# validations that can reject a release; they are writes, and they need the schema the
# migration has just applied. Running them before the stop would write to the OLD schema from
# the NEW code — the very overlap this order exists to prevent — so their place is here, with
# nothing serving and the new schema in force.

# ---------------------------------------------------------------------------
# 12. Application systemd service
# ---------------------------------------------------------------------------
header "Setting up application service"

cat > "/etc/systemd/system/${APP_NAME}.service" <<EOF
[Unit]
Description=${APP_NAME} app
After=network.target postgresql.service

[Service]
Type=simple
User=${APP_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=-${APP_DIR}/.env
Environment=NODE_ENV=production
ExecStart=${APP_DIR}/node_modules/.bin/next start -p ${APP_PORT}
Restart=always
RestartSec=5

# systemd creates/owns /var/lib/${APP_NAME} for ${APP_USER} and exports its absolute path to the
# service as \$STATE_DIRECTORY. The crontab reconciliation lock NO LONGER lives there (o3d-txoe):
# systemd creates a StateDirectory OWNED BY ${APP_USER}, and that account can rename a root-owned
# subdirectory aside inside it, so the lock moved to ${CUTOVER_ROOT_DIR} where every component is
# root-owned and writable by nobody else. What \$STATE_DIRECTORY is still load-bearing for is the
# listener proof in section 12b — a process without it, or with another unit's, is not this unit's
# child — the application's own backups and uploads, and the PRE-RELOCATION lock a predecessor build
# still resolves. It is also what survives ProtectSystem=strict in the hardened unit at
# deploy/systemd/ims-stage.service, which a lock file in \${APP_DIR} does not.
StateDirectory=${APP_NAME}
StateDirectoryMode=0750

[Install]
WantedBy=multi-user.target
EOF

# ---------------------------------------------------------------------------
# THE `systemctl restart` THIS BRANCH ADDED IS GONE, AND ITS INVARIANT IS NOT (merge of
# o3d-batch-ret r25 into o3d-2sm1.5).
#
# r25 replaced `systemctl enable --now` with `enable` + `restart` because `--now`'s `start` is a
# no-op on an already-running unit, so an upgrade left the PREVIOUS process serving — and
# therefore locking a different crontab file, or none, which makes the flock in section 16
# serialise this script against nothing.
#
# THAT DEFECT DOES NOT EXIST IN THE STRUCTURE BELOW, and re-adding the restart would be a
# regression rather than a fix. On every path where anything is running, `upgrade_in_place`
# returns true (it returns true merely on the unit FILE existing), so `UPGRADE_EXISTING` is true,
# so section 10c has already `systemctl stop`ped the unit, stopped the legacy launchers and
# refused to continue while ${APP_PORT} was still bound. `start` below therefore acts on a stopped
# unit, exactly as `restart` would, and a `restart` here would additionally bounce a process that
# section 12b is about to health-check.
#
# WHAT IS KEPT IS THE INVARIANT, WHICH WAS NEVER "we called restart": it is that the process which
# will contend for the crontab lock is the one this run just built. This structure proves that
# STRICTLY BETTER than r25's `systemctl is-active` did — section 12b fetches
# /_next/static/<BUILD_ID>/ and dies unless the process on the port identifies itself as this
# build, which is the one thing `is-active` could not tell you and the exact case (a predecessor
# still holding the port) that made the check worth having. So the flag is set from THAT proof,
# below, and section 16 still refuses to open the lock without it.
#
# It is also renamed, from APP_SERVICE_RESTARTED to APP_SERVICE_ON_NEW_BUILD, because nothing here
# restarts anything any more and a flag whose name describes a command that is not in the file is
# how the next reader reintroduces the command.
# ---------------------------------------------------------------------------
# BIND THE SERVICE TO THE DATABASE THIS RUN MIGRATED, BEFORE THE RELOAD THAT LOADS THE UNIT
# (o3d-2sm1.5 r23, Codex HIGH). The unit above loads ${APP_DIR}/.env with a leading `-`, and
# systemd does not read it until it EXECS — at the far end of a window that has held a git
# clone, an npm install, a Next build and a migration. Nothing in this script re-read it, and
# re-reading it would not have helped: a read cannot bind a file somebody else can replace.
#
# So the value THIS RUN fenced and migrated with — the shell variable, not a re-read — is
# published under the cutover state directory, root-owned and 0600, and the unit is given a
# drop-in that loads it LAST. systemd keeps the last definition of a variable across environment
# files, so it beats whatever ${APP_DIR}/.env has come to say; and it is loaded with NO leading
# `-`, so if it is gone the start fails instead of falling back.
# AND BIND ITS TRANSPORT THE SAME WAY (o3d-2sm1.5 r45, Codex HIGH). The snapshot below says
# WHICH database; this says HOW the application gets to it — by removing from the service's
# environment the three variables that would otherwise choose a different pg_hba record from the
# one this run probed and rotated against. It is written before the snapshot because both are
# unit-file operations and every one of those must be upstream of remove_reboot_fence()'s
# daemon-reload; the proof that systemd LOADED it is taken after that reload, in
# require_start_identity_bound().
publish_db_route_guarantee || die \
  "The application service could not be made to drop the database transport variables at exec (the reason is printed above). The connection fence is still up and nothing has been started. Without that directive an ambient PGSSLMODE, PGREPLICATION or NODE_PG_FORCE_NATIVE — from the systemd manager's environment block, from a drop-in, or from any environment file the unit loads, including a wildcard one — puts the application on a pg_hba.conf record this run never authenticated against. Fix the cause and re-run; the re-run adopts the standing fence."

publish_db_identity_snapshot || die \
  "The application service could not be bound to the database this run fenced and migrated (the reason is printed above). The connection fence is still up and nothing has been started. Without the binding, the DATABASE_URL systemd reads at exec is whatever ${APP_DIR}/.env says at that instant, which is not something this script can hold still. Fix the cause and re-run; the re-run adopts the standing fence."

# Legacy PM2 instances are stopped, disabled and deleted by stop_legacy_launchers() in the
# cutover above — BEFORE the migration, not here. Removing them at this point meant a
# PM2-run installation kept writing for the whole length of the schema change (o3d-2sm1.4).
# stop_legacy_launchers is idempotent, so run it again on the way past: between the drain
# and here the installer has rewritten the unit file, and a PM2 daemon resurrected by
# anything in between must not be serving when the new unit starts.
stop_legacy_launchers

# ---------------------------------------------------------------------------
# THE FENCES COME DOWN HERE, and in the order that keeps the new build startable:
# the database first (it cannot serve a database it may not connect to), then the
# reboot fence (whose AssertPathExists would otherwise refuse this very start).
#
# THIS IS THE ONLY PLACE A RELEASE FOLLOWS A MIGRATION. Reaching this line means the
# migration applied, the deployed schema matched prisma/schema.prisma and every declared
# verification returned zero. Every other path out of this script either never touched
# the schema or leaves the fence standing.
# ---------------------------------------------------------------------------
CUTOVER_STEP="start"

# THE ENABLE HAPPENS HERE, AHEAD OF THE FINAL RELOAD, AND ONLY THE START COMES AFTER THE PROOF
# (o3d-2sm1.5 r24, Codex HIGH). This used to be one `systemctl enable --now` below
# require_start_identity_bound, and `systemctl enable` RELOADS SYSTEMD IMPLICITLY unless it is
# given --no-reload — so the command that started the service also re-read every unit file and
# every drop-in on disk AFTER the proof that the loaded configuration binds it to this run's
# snapshot, which is the one thing that proof claimed nothing between it and the start could do.
#
# Splitting it puts every unit-file operation upstream of remove_reboot_fence()'s daemon-reload
# and leaves `start` as the only systemctl verb after the verification; `start` acts on the
# loaded configuration and does not re-read unit files. It is done BY CONSTRUCTION rather than
# with --no-reload, which would leave the invariant depending on every future caller remembering
# a flag.
#
# Enabling this early starts nothing — it writes the multi-user.target wants symlink — and the
# reboot fence is still standing, so a machine that reboots in this window still refuses to bring
# the service up.
systemctl enable "${APP_NAME}.service"

release_db_connections \
  || die "Refusing to start the application while it has no CONNECT on its own database."
remove_reboot_fence

# THE COMPOSED UNIT, ASKED OF SYSTEMD AFTER THE LAST daemon-reload (o3d-2sm1.5 r23, Codex HIGH).
# remove_reboot_fence() has just issued it, so this is the first moment the LOADED configuration
# can be read and the last before the start. Three things are proved here and nothing is assumed:
# nothing but ${APP_DIR}/.env and this run's snapshot can define DATABASE_URL for the service
# (no Environment=, PassEnvironment=, UnsetEnvironment=, PAMName= or third environment file — a
# drop-in that survived from some other tool included); the snapshot is loaded LAST and
# MANDATORILY; and ${APP_DIR}/.env still states the value this run migrated with.
#
# It is atomic with respect to the start in the one way that matters: the SET of environment
# files is unit configuration, fixed at daemon-reload and not re-read by `systemctl start`, and
# nothing between this line and the start runs a unit-file command at all. That claim was FALSE
# until r24 — this was `systemctl enable --now`, and `enable` reloads systemd IMPLICITLY unless
# it is given --no-reload, so the command that started the service also re-read every unit file
# and drop-in on disk after the proof. The enable now happens above remove_reboot_fence()'s
# reload and only `start` is left here; the complete list of commands in the window is this
# `success` line and that start.
require_start_identity_bound || die \
  "THE APPLICATION IS NOT BEING STARTED: ${DB_IDENTITY_SOURCE_REASON}. This was checked after the final daemon-reload, so it is the unit's loaded configuration that systemd is about to act on. The migration applied and every verification passed; fix the unit (or ${APP_DIR}/.env) and re-run, which adopts the state this run left. Do NOT start the service by hand first."

systemctl start "${APP_NAME}.service"

success "Application service started and registered with systemd."

# ---------------------------------------------------------------------------
# 12b. HEALTH CHECK (o3d-2sm1.5, Codex r4 MEDIUM)
#
# The cutover had none: it started the unit and declared the upgrade complete, so a new
# build that failed on its first request restored cron and reported success. deploy.sh and
# update.sh both poll before they call it done; this is the entrypoint most likely to be used
# by someone who does not know the deploy order, so it is the last place to leave it out.
#
# A failure here is a post-stop failure like any other: the trap re-stops, re-fences and says
# so. It does NOT restore the old version.
# ---------------------------------------------------------------------------
CUTOVER_STEP="health"
header "Health check"

INSTALL_HEALTH_URL="http://127.0.0.1:${APP_PORT}/api/health"
INSTALL_HEALTHY=false
for _ in $(seq 1 90); do
  if curl -fsS --max-time 3 "${INSTALL_HEALTH_URL}" >/dev/null 2>&1; then
    INSTALL_HEALTHY=true
    break
  fi
  sleep 1
done
if ! ${INSTALL_HEALTHY}; then
  journalctl -u "${APP_NAME}.service" -n 60 --no-pager >&2 || true
  die "The application did not answer ${INSTALL_HEALTH_URL} within 90s. Leaving it stopped rather than declaring the upgrade complete."
fi
success "Health check passed — the application is answering ${INSTALL_HEALTH_URL}."

# ---------------------------------------------------------------------------
# AND WHICH BUILD IS ANSWERING? (o3d-2sm1.5, Codex r5 HIGH)
#
# /api/health is process liveness and touches no database. On an UPGRADE re-run a predecessor
# still holding port ${APP_PORT} answers it exactly as well as the new build does — and the
# point of no return below was armed by that answer alone, after which the trap explicitly
# REFUSES to stop the service. The old build would have been left serving a MIGRATED schema,
# with the installer reporting success.
#
# /_next/static/<BUILD_ID>/ is served only by the process whose own build id is that one, so a
# 200 there is the new code identifying itself. Nothing else available here distinguishes the
# two processes, and "nothing proved it" must not be read as "proven".
# ---------------------------------------------------------------------------
[[ -f "${APP_DIR}/.next/BUILD_ID" ]] \
  || die "No .next/BUILD_ID after the build, so nothing can prove which build answered ${INSTALL_HEALTH_URL}."
NEW_BUILD_ID="$(cat "${APP_DIR}/.next/BUILD_ID")"
BUILD_ASSET="$(ls "${APP_DIR}/.next/static/${NEW_BUILD_ID}" 2>/dev/null | head -1 || true)"
if [[ -n "${BUILD_ASSET}" ]] \
  && curl -fsS --max-time 5 "http://127.0.0.1:${APP_PORT}/_next/static/${NEW_BUILD_ID}/${BUILD_ASSET}" >/dev/null 2>&1; then
  NEW_BUILD_SERVING=true
  success "The process on port ${APP_PORT} serves /_next/static/${NEW_BUILD_ID}/ — it is this build."
else
  die "Something answered ${INSTALL_HEALTH_URL}, but nothing proved it was BUILD_ID ${NEW_BUILD_ID}. A predecessor still holding port ${APP_PORT} answers that route too, and the schema has already moved. Refusing to declare the installation irreversible on the strength of an open port."
fi

# ---------------------------------------------------------------------------
# ...AND IS THAT PROCESS THE UNIT'S? (o3d-p9dq, Codex r26 HIGH)
#
# THE ASSET FETCH ABOVE PROVES A PROPERTY NEXT TO THE ONE THIS RUN NEEDS. A 200 on
# /_next/static/<BUILD_ID>/ proves that whatever holds the port serves the tree this run just
# built. It does not prove that process is systemd's. A same-build process started by hand out of
# ${APP_DIR} — by an operator, by a stale PM2 entry, by a test harness — after the port was drained
# can win the bind while `systemctl start` returns 0 for a unit that then fails to bind at all.
# That process satisfies the fetch and satisfies nothing else.
#
# WHAT THIS CHECK USED TO CARRY, AND NO LONGER DOES (o3d-txoe). Until the crontab lock moved, the
# argument here was about the lock's LOCATION: not being the unit's child, an impostor has no
# $STATE_DIRECTORY, so lib/crontab-reconcile-lock.ts fell through to
# `path.join(process.cwd(), 'locks', '.crontab-reconcile.lock')` — a different inode from the one
# section 16 locks — and the installer and the application each held an exclusion against nobody.
# THAT SENTENCE IS NO LONGER TRUE, and it is corrected rather than left standing: the lock is now
# derived from ${CUTOVER_ROOT_DIR}, a literal both writers carry, so it does not depend on
# $STATE_DIRECTORY at all and an impostor running THIS build takes the very same inode. The
# relocation discharged that half of the argument.
#
# WHY THE CHECK IS STILL A DIE, restated for what it does carry. It is an IDENTITY proof about the
# process serving the port, and three things still rest on it: that the process answering is the
# unit this run wrote (and therefore reads the database this run migrated and the environment file
# this run published, neither of which the asset fetch says anything about); that it is not a
# PREDECESSOR build, which resolves its lock under $STATE_DIRECTORY and is reached only by
# prepare_legacy_crontab_lock()'s conditional bridge; and that `systemctl start` returning 0 was not
# masking a unit that failed to bind while something else held the port.
#
# So four facts are established, and the last one asks the PROCESS which unit's state directory it
# was given rather than taking systemd's word for which process is listening:
#
#   1. systemd reports the unit ACTIVE, and gives a MainPID and a ControlGroup for it.
#   2. Something is listening on :${APP_PORT}, and `ss` can name the pids that hold those sockets.
#   3. Every one of those pids — and MainPID itself — is inside the unit's control group. A
#      cgroup rather than a pid equality because a Next.js unit's listener is routinely a CHILD of
#      the ExecStart process (`npm start` -> `next start` -> the server), and every one of those is
#      in the unit's cgroup while only one of them is MainPID.
#   4. The LISTENER's own effective STATE_DIRECTORY — read out of /proc/<pid>/environ, which is the
#      only place a process's live environment can be read from — has ${DATA_DIR} as its first
#      colon-separated element, which is what the unit this run wrote declares as StateDirectory=.
#      A process with a different one, or with none, is not this unit's child whatever else it
#      serves. (It is no longer what crontabReconcileLockPath() joins onto; see o3d-txoe above.)
#
# WHEN /proc/<pid>/environ CANNOT BE READ. It is mode 0400 owned by the process's real uid, and
# this script has already refused to run as anything but root, so the only realistic failures are
# the process having exited between the `ss` above and the read (ENOENT) and a /proc mounted with
# hidepid= for a reader that is not root. Both are read as PROOF NOT ESTABLISHED and die: an
# unreadable environment is precisely the case where the installer cannot tell the unit's process
# from an impostor, so it must not arm anything. An environ that is readable but has no
# STATE_DIRECTORY at all is the impostor case itself, and is named separately in the message.
# ---------------------------------------------------------------------------

# Exact match or a descendant: a unit with Delegate= puts its processes in sub-cgroups of its own.
process_is_in_cgroup() {
  local pid="$1" want="$2" line path
  [[ -r "/proc/${pid}/cgroup" ]] || return 1
  while IFS= read -r line; do
    # cgroup v2: "0::/system.slice/x.service"   cgroup v1: "N:controller:/system.slice/x.service"
    path="${line#*:}"
    path="${path#*:}"
    [[ "${path}" == "${want}" || "${path}" == "${want}/"* ]] && return 0
  done < "/proc/${pid}/cgroup"
  return 1
}

# The process's OWN view of its environment. Prints the raw STATE_DIRECTORY value (empty when the
# process has none); returns non-zero only when the environment could not be read at all, so the
# caller can tell "no such variable" from "no such answer".
#
# `awk` WITH A FLAG RATHER THAN `sed | head -1`. This script runs under `set -o pipefail`, and a
# `head` that closes the pipe after the first line SIGPIPEs the writer behind it — which makes the
# pipeline's status 141 on a large environment and 0 on a small one, i.e. an unreadable-environ
# refusal that depends on how many variables the service happens to have. awk consumes the whole
# stream and prints at most one line, so the status is the same either way.
effective_state_directory() {
  local pid="$1"
  [[ -r "/proc/${pid}/environ" ]] || return 1
  tr '\0' '\n' < "/proc/${pid}/environ" 2>/dev/null \
    | awk 'found { next } /^STATE_DIRECTORY=/ { sub(/^STATE_DIRECTORY=/, ""); print; found = 1 }'
}

LISTENER_PROOF_REASON=""
LISTENER_PIDS=""
prove_listener_belongs_to_unit() {
  local unit="${APP_NAME}.service" main_pid cgroup rows row_count unattributed pids pid state_dir first
  LISTENER_PROOF_REASON=""
  LISTENER_PIDS=""

  command -v systemctl >/dev/null 2>&1 || {
    LISTENER_PROOF_REASON="systemctl is not available on this host, so nothing can say which process systemd owns"
    return 1
  }
  systemctl is-active --quiet "${unit}" 2>/dev/null || {
    LISTENER_PROOF_REASON="systemd does not report ${unit} active, so the process on the port is not systemd's"
    return 1
  }
  main_pid="$(systemctl show -p MainPID --value "${unit}" 2>/dev/null || true)"
  [[ "${main_pid}" =~ ^[0-9]+$ ]] && [[ "${main_pid}" -gt 0 ]] || {
    LISTENER_PROOF_REASON="systemd reports no MainPID for ${unit} (got '${main_pid}')"
    return 1
  }
  cgroup="$(systemctl show -p ControlGroup --value "${unit}" 2>/dev/null || true)"
  [[ -n "${cgroup}" && "${cgroup}" != "/" ]] || {
    LISTENER_PROOF_REASON="systemd reports no control group for ${unit} (got '${cgroup}'), so this run cannot tell the unit's processes from anything else on the box"
    return 1
  }
  process_is_in_cgroup "${main_pid}" "${cgroup}" || {
    LISTENER_PROOF_REASON="${unit}'s own MainPID ${main_pid} is not in its control group ${cgroup} — systemd's answers do not agree with /proc, so neither can be used to identify the listener"
    return 1
  }

  command -v ss >/dev/null 2>&1 || {
    LISTENER_PROOF_REASON="\`ss\` is not available, so this run cannot find out which process holds the listening socket on :${APP_PORT}"
    return 1
  }
  # EVERY ROW, AND A ROW WITHOUT A PID IS AN UNKNOWN HOLDER RATHER THAN AN ABSENT ONE. Taking the
  # pids `ss` did attribute and ignoring the rows it could not is how "one of them is ours" passes
  # for a question that is which process the fetch above actually reached — and with SO_REUSEPORT
  # the kernel may hand a connection to the socket this run cannot name. update.sh's
  # prove_service_owns_port already refuses on exactly this; the rule is the same one.
  rows="$(ss -ltnp 2>/dev/null | awk -v p=":${APP_PORT}\$" '$4 ~ p')"
  [[ -n "${rows}" ]] || {
    LISTENER_PROOF_REASON="\`ss -ltnp\` reports no listening socket on :${APP_PORT} at all, so the process behind the response cannot be identified"
    return 1
  }
  row_count="$(printf '%s\n' "${rows}" | wc -l)"
  unattributed="$(printf '%s\n' "${rows}" | grep -cv 'pid=[0-9]' || true)"
  [[ "${unattributed}" -eq 0 ]] || {
    LISTENER_PROOF_REASON="\`ss -ltnp\` shows ${row_count} listening socket(s) on :${APP_PORT} and attributes ${unattributed} of them to no pid at all — an unattributable holder is an unknown and not an absent one, so the process behind the response cannot be identified"
    return 1
  }
  pids="$(printf '%s\n' "${rows}" | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u | tr '\n' ' ')"
  pids="${pids% }"
  [[ -n "${pids}" ]] || {
    LISTENER_PROOF_REASON="\`ss -ltnp\` shows ${row_count} listening socket(s) on :${APP_PORT} and no pid could be read out of any of them"
    return 1
  }

  for pid in ${pids}; do
    process_is_in_cgroup "${pid}" "${cgroup}" || {
      LISTENER_PROOF_REASON="pid ${pid} holds a listening socket on :${APP_PORT} but is NOT in ${unit}'s control group ${cgroup} — it serves this build's tree without being this unit's process"
      return 1
    }
    state_dir="$(effective_state_directory "${pid}")" || {
      LISTENER_PROOF_REASON="/proc/${pid}/environ could not be read, so this run cannot establish where the process on :${APP_PORT} resolves its crontab lock. Either it exited while this check ran, or /proc is mounted with hidepid= for this reader"
      return 1
    }
    [[ -n "${state_dir}" ]] || {
      LISTENER_PROOF_REASON="pid ${pid} holds :${APP_PORT} with NO STATE_DIRECTORY in its environment, so it was not started by ${APP_NAME}.service and this run cannot say which build, which database or which environment file it is serving"
      return 1
    }
    # The application takes the FIRST colon-separated entry (lib/crontab-reconcile-lock.ts,
    # systemdStateDirectory), so that is the one compared — not "contains".
    first="${state_dir%%:*}"
    [[ "${first}" == "${DATA_DIR}" ]] || {
      LISTENER_PROOF_REASON="pid ${pid} holds :${APP_PORT} with STATE_DIRECTORY='${state_dir}', whose first entry '${first}' is not ${DATA_DIR}, so it is another unit's process and not the one this run wrote and started"
      return 1
    }
  done

  LISTENER_PIDS="${pids}"
  return 0
}

APP_SERVICE_LISTENER_PROVED=false
if prove_listener_belongs_to_unit; then
  APP_SERVICE_LISTENER_PROVED=true
  success "The listener(s) on :${APP_PORT} (${LISTENER_PIDS}) belong to ${APP_NAME}.service, with ${DATA_DIR} as their state directory, and take ${CRONTAB_LOCK_FILE}."
else
  die "The new build is answering on port ${APP_PORT}, but this run could NOT establish that the process serving it is ${APP_NAME}.service's own: ${LISTENER_PROOF_REASON}. That matters because the crontab this installer is about to rewrite is shared with whatever is serving that port, and the only process this run has proved anything about is the unit it wrote and started: a listener that is not this unit's child may be running the PREDECESSOR build, which resolves its crontab lock under \$STATE_DIRECTORY rather than under ${CUTOVER_ROOT_DIR}, and may be reading a different database and a different environment file from the ones this run just migrated and published. The migration applied and the service was started; fix the listener (stop whatever else holds :${APP_PORT}, check \`systemctl status ${APP_NAME}.service\`) and re-run, which adopts the state this run left."
fi

# THE POINT OF NO RETURN (o3d-2sm1.5, Codex r4 HIGH). The new build is serving and everything
# that could reject this release has passed. Nothing below may stop it, re-fence it or revoke
# CONNECT again: a failure in the cron restore, the nginx config or the log rotation is
# something to fix by hand, not a reason to tear down a working installation.
#
# ARMED ONLY BY THE TWO PROOFS ABOVE, AND BY BOTH (o3d-2sm1.5 Codex r5 HIGH; o3d-p9dq Codex r26
# HIGH). `$NEW_BUILD_SERVING` is false until the build on disk was shown to be the tree the process
# on the port serves; `$APP_SERVICE_LISTENER_PROVED` is false until that process was shown to be
# ${APP_NAME}.service's own, in its control group, with an effective STATE_DIRECTORY that resolves
# ${CRONTAB_LOCK_FILE}. Neither implies the other: a stray same-build listener passes the first and
# fails the second, and a correctly-owned process serving a stale tree does the reverse.
if $NEW_BUILD_SERVING && $APP_SERVICE_LISTENER_PROVED; then
  PAST_POINT_OF_NO_RETURN=true
  # AND THE CRONTAB LOCK MAY NOW BE TAKEN, for the same reason and on the same evidence. The
  # question section 16 asks is "is the process that will contend for this lock the one this run
  # built, holding the lock file this run prepared" — and the conjunction above is the only thing
  # in this script that answers it. Set INSIDE the block rather than beside it, so there is exactly
  # one place where that proof becomes permission.
  APP_SERVICE_ON_NEW_BUILD=true
fi

# The ARMING phase is over on every path that reaches here: the reboot fence came down before
# the start and there is nothing reversible left to reverse. Leaving CUTOVER_ARMING raised
# would send a failure in the rest of the installer into the PRE-STOP branch of the trap,
# which would report a service that was never stopped and unwind a fence that is already
# gone.
CUTOVER_ARMING=false

# THE STOP FLAG COMES DOWN ONLY FOR A RUN THAT NO LONGER NEEDS IT (o3d-2sm1.5, Codex r8).
#
# Past the point of no return the trap is governed by PAST_POINT_OF_NO_RETURN and FENCE_ARMED
# is irrelevant. Any path that reaches here WITHOUT that proof is one where a later failure is
# still supposed to be torn down — and clearing FENCE_ARMED here would leave such a failure
# matching none of the trap's four phase branches, so the trap would do nothing at all and an
# unidentified process would be left serving the migrated schema. deploy.sh has such a path
# today (its dev-responder escape hatch); this script must not grow one silently.
if ${PAST_POINT_OF_NO_RETURN}; then
  FENCE_ARMED=false
fi

# THE BINDING COMES OFF HERE, on the success path (o3d-2sm1.5 r23). The service is running and
# has answered its health check, so it already HAS the environment; the drop-in has nothing left
# to do and everything to break, because from now on it would override ${APP_DIR}/.env for every
# restart, reboot and Restart= until somebody noticed a file in /etc/systemd/system that no
# document mentions. Removing it does not touch the running process.
remove_db_identity_snapshot

# Cron goes back only once the new build is running, and BEFORE the crontab block below
# is spliced in — splicing into a fenced crontab would preserve the commented-out lines
# and leave the queue workers silently off.
unfence_cron

# The cleanup this flag covered is complete, so it stands down — and only now.
FENCE_ARMED=false
if ${UPGRADE_EXISTING}; then
  success "Upgrade cutover complete: every fence is down."
fi

# ---------------------------------------------------------------------------
# 13. nginx configuration
# ---------------------------------------------------------------------------
if [[ "$CONFIGURE_NGINX" == "y" ]]; then
  header "Configuring nginx"

  cat > "${NGINX_CONF}" <<EOF
# One Two Inventory — nginx reverse proxy
# Generated by install.sh on $(date -u +"%Y-%m-%d %H:%M:%S UTC")

upstream ${APP_NAME}_upstream {
    server 127.0.0.1:${APP_PORT};
    keepalive 64;
}

server {
    listen 80;
    listen [::]:80;
    server_name ${APP_DOMAIN};

    add_header X-Frame-Options        "SAMEORIGIN"   always;
    add_header X-Content-Type-Options "nosniff"      always;
    add_header X-XSS-Protection       "1; mode=block" always;
    add_header Referrer-Policy        "strict-origin-when-cross-origin" always;
    add_header Permissions-Policy     "camera=(), microphone=(), geolocation=()" always;
    add_header Cross-Origin-Opener-Policy "same-origin" always;
    add_header Cross-Origin-Resource-Policy "same-origin" always;
    server_tokens off;

    access_log /var/log/nginx/${APP_NAME}-access.log;
    error_log  /var/log/nginx/${APP_NAME}-error.log;

    client_max_body_size 20M;

    location / {
        proxy_pass         http://${APP_NAME}_upstream;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           \$http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              \$host;
        proxy_set_header   X-Real-IP         \$remote_addr;
        proxy_set_header   X-Forwarded-For   \$proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto \$scheme;
        proxy_cache_bypass \$http_upgrade;
        proxy_read_timeout 300s;
        proxy_connect_timeout 75s;
    }

    location /api/webhooks/ {
        proxy_pass         http://${APP_NAME}_upstream;
        proxy_http_version 1.1;
        proxy_set_header   Host              \$host;
        proxy_set_header   X-Real-IP         \$remote_addr;
        proxy_set_header   X-Forwarded-For   \$proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }
}
EOF

  ln -sf "${NGINX_CONF}" "/etc/nginx/sites-enabled/${APP_NAME}"
  rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true

  nginx -t && systemctl reload nginx
  success "nginx configured and reloaded."

  if [[ "$ENABLE_SSL" == "y" ]]; then
    header "Setting up SSL (Let's Encrypt)"
    if ! command -v certbot &>/dev/null; then
      apt-get install -y -qq certbot python3-certbot-nginx
    fi
    certbot --nginx \
      --non-interactive \
      --agree-tos \
      --email "${SSL_EMAIL}" \
      --domains "${APP_DOMAIN}" \
      --redirect
    success "SSL certificate issued and nginx updated."
  fi
fi

# ---------------------------------------------------------------------------
# 14. Security hardening
# ---------------------------------------------------------------------------
header "Configuring security hardening"

cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

cat > /etc/apt/apt.conf.d/52unattended-upgrades-local <<'EOF'
Unattended-Upgrade::Origins-Pattern {
        "origin=${distro_id},archive=${distro_codename}-security";
        "origin=${distro_id},archive=${distro_codename}-updates";
};
Unattended-Upgrade::Remove-Unused-Dependencies "true";
Unattended-Upgrade::Automatic-Reboot "false";
EOF

systemctl enable unattended-upgrades
systemctl restart unattended-upgrades || true
success "Automatic security updates enabled."

mkdir -p /etc/fail2ban/jail.d
cat > /etc/fail2ban/jail.d/${APP_NAME}.local <<EOF
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5
backend = systemd

[sshd]
enabled = true

[sshd-ddos]
enabled = true
EOF

if [[ "$CONFIGURE_NGINX" == "y" ]]; then
  cat >> /etc/fail2ban/jail.d/${APP_NAME}.local <<'EOF'

[nginx-http-auth]
enabled = true

[nginx-badbots]
enabled = true
EOF
fi

systemctl enable fail2ban
systemctl restart fail2ban
success "fail2ban enabled."

# ---------------------------------------------------------------------------
# 15. Log rotation
# ---------------------------------------------------------------------------
header "Configuring log rotation"

cat > "/etc/logrotate.d/${APP_NAME}" <<EOF
${LOG_DIR}/*.log {
    daily
    missingok
    rotate 30
    compress
    delaycompress
    notifempty
}
/var/log/nginx/${APP_NAME}-*.log {
    daily
    missingok
    rotate 30
    compress
    delaycompress
    notifempty
    sharedscripts
    postrotate
        nginx -s reopen 2>/dev/null || true
    endscript
}
EOF

success "Log rotation configured."

# ---------------------------------------------------------------------------
# 16. Cron jobs
# ---------------------------------------------------------------------------
header "Setting up cron jobs"

# The bootstrap jobs are written INSIDE the OTI markers, in the SAME managed
# format the in-app scheduler sync (Settings -> System -> Scheduler) emits, so
# the first in-app save splices/replaces this block in place instead of leaving
# duplicate unmanaged lines that drift on secret rotation (onetwo3d-ims-ryxy).
# Runtime-read secret + [ -n ] guard + managed LOG_DIR log path.
CRON_ENV_FILE="${APP_DIR}/.env"
CRON_LOG_FILE="${LOG_DIR}/cron.log"
CRON_BASE="http://localhost:${APP_PORT}/api/cron"

# schedule|slug|label pairs for the bootstrap set. Each schedule is the job's registry default
# (defaultSchedule in lib/cron-jobs/*.ts), so the first Save & Apply in the scheduler writes the same
# times; tests/security/install-cron-secret.test.ts holds them equal. The success summary below is
# printed from this same array.
CRON_JOBS=(
  "30 0 * * *|xero-chart-sync|Xero Chart of Accounts Refresh"
  "0 1 * * *|account-balance-snapshot|Account Balance Snapshot"
  "0 7 * * *|fx-rates|FX Rate Update"
  "0 3 * * *|activity-cleanup|Activity Log Cleanup"
  "0 1 * * *|backup|Database Backup (if enabled in settings)"
  "0 * * * *|wc-reconcile|WooCommerce Reconciliation"
  "*/15 * * * *|delivery-status|Delivery Status Check"
  "*/15 * * * *|refund-reservation-release|Refund Reservation Release"
  "*/15 * * * *|wc-withdrawal-sweep|WooCommerce Withdrawal Sweep"
  "15 * * * *|wms-watchdog|WMS Silent-Failure Watchdog"
  "25 * * * *|read-sync-liveness|Read-Sync Liveness Alarm"
)

# A cron schedule in words, for the summary: "HH:MM daily", "hourly", "every N min", or the expression.
describe_cron_schedule() {
  local sched="$1" min hour dom mon dow
  read -r min hour dom mon dow <<< "${sched}"
  if [[ "${dom} ${mon} ${dow}" == "* * *" ]]; then
    if [[ "${min}" =~ ^[0-9]+$ && "${hour}" =~ ^[0-9]+$ ]]; then printf '%02d:%02d daily' "${hour}" "${min}"; return; fi
    if [[ "${min}" == "0" && "${hour}" == "*" ]]; then printf 'hourly'; return; fi
    if [[ "${min}" =~ ^\*/([0-9]+)$ && "${hour}" == "*" ]]; then printf 'every %s min' "${BASH_REMATCH[1]}"; return; fi
  fi
  printf '%s' "${sched}"
}

# Build the fresh managed block into a temp file (cleaned up on ANY exit —
# Codex r9: the temp file must not leak if the pipeline below fails).
CRON_BLOCK_FILE="$(mktemp -t oti-cron.XXXXXX)"
# This REPLACES the cutover trap installed for the migration window, deliberately: by
# here the fences are down and the new build is running, so a failure below is an
# ordinary configuration failure with nothing half-migrated behind it.
trap 'rm -f "${CRON_BLOCK_FILE}"' EXIT
{
  echo "# --- OTI CRON START ---"
  echo "# Managed by One Two Inventory — do not edit manually"
  echo "# CRON_SECRET is read from ${CRON_ENV_FILE} at runtime — rotating it needs no crontab re-sync."
  echo "BASE_URL=\"${CRON_BASE}\""
  echo ""
  for job in "${CRON_JOBS[@]}"; do
    IFS='|' read -r sched slug label <<< "$job"
    echo "# ${label}"
    echo "${sched}  $(cron_job_command "${slug}" "${CRON_LOG_FILE}" "${CRON_ENV_FILE}")"
    echo ""
  done
  echo "# --- OTI CRON END ---"
} > "${CRON_BLOCK_FILE}"

# Replace the managed block IN PLACE, preserving the operator's own lines AND
# the block's original position among them (onetwo3d-ims-ryxy / Codex r4-r8).
# Mirrors the app-side computeOtiDrops/spliceOtiBlock (lib/crontab-sync.ts):
#   - drops EVERY complete START..END block (markers tolerant of trailing
#     whitespace/CR); a START..next-START without an END is a malformed tail,
#   - never deletes past an UNCLOSED start marker; within a malformed tail it
#     drops ONLY our own remnants (job/header/BASE_URL), keeping operator lines,
#   - a managed job line is our EXACT generated signature (byte-identical to the
#     TS constant), so an operator line using a different Authorization form is
#     preserved; legacy pre-marker localhost:APP_PORT/api/cron/ lines are cleared,
#   - the fresh block is re-inserted where the first managed marker was (NOT at
#     EOF), so it never jumps past an operator PATH/SHELL/CRON_TZ assignment.
# ---------------------------------------------------------------------------
# ONE EXCLUSION PROTOCOL FOR THIS CRONTAB, AND THIS SCRIPT JOINS IT (Codex r22 HIGH).
#
# The running application rewrites the SAME managed block from six server actions
# (lib/crontab-reconcile.ts). This script is a second read-modify-write of it, it runs as root,
# and by this point the service has already been started above — so an upgrade or a re-run can
# overlap a save an operator is making in the browser, and whichever pipeline writes last silently
# discards the other's block.
#
# The app's exclusion used to be a PostgreSQL session advisory lock, which this script could not
# possibly take: it is shell, and it gets here long before there is an app session to take a lock
# on. So the exclusion moved to where the resource is — an `flock` on a host-local file — and the
# write below performs it through with_crontab_lock(), on the same path, exactly as this script's
# cutover fence and unwind now do and as deploy.sh and update.sh do (o3d-p9dq).
#
# THAT PATH IS NOT ${APP_DIR} (Codex r23 HIGH) AND IT IS NOT THE StateDirectory EITHER (o3d-txoe).
# A lock file beside the app cannot be opened at all under the hardened unit shipped in
# deploy/systemd/ims-stage.service: ProtectSystem=strict remounts everything read-only except the
# few paths that unit names, so the app's very first reconciliation would fail with EROFS on a real
# install. r23 moved it to the service's systemd StateDirectory, which systemd creates and hands to
# the service as $STATE_DIRECTORY — and which systemd creates OWNED BY ${APP_USER}. `rename(2)` asks
# for write permission on the PARENT and nothing at all about what it moves, so that account could
# put the root-owned lock directory aside within it and leave its own at the name; the two writers
# then locked whatever inode each of them found, both reported exclusion, and the loser's schedule
# was discarded after being reported as saved.
#
# SO IT IS NOW DERIVED FROM ${CUTOVER_ROOT_DIR}, WHOSE WHOLE ANCESTRY IS ROOT-OWNED:
#
#   ${CUTOVER_ROOT_DIR}/locks/.crontab-reconcile.lock
#     ==  path.join(CRONTAB_RECONCILE_LOCK_ROOT, 'locks', '.crontab-reconcile.lock')
#
# with CRONTAB_RECONCILE_LOCK_ROOT the identical literal in lib/crontab-reconcile-lock.ts. No
# account but root can create, rename or unlink any component of that pathname, so it resolves to
# ONE inode for every party that utters it — a kernel guarantee and not an agreement about timing.
# Neither side has a path of its own to get wrong, and
# tests/settings/crontab-reconcile-serialization.test.ts RESOLVES both — bash evaluating this
# script's own `readonly CUTOVER_ROOT_DIR=` declaration, the shipped function asked for its own
# answer — and asserts they are equal, rather than comparing basenames.
#
# ${CUTOVER_ROOT_DIR} IS STILL REACHABLE UNDER THE HARDENED UNIT, which is the property r23 moved
# the lock for and which this round had to re-establish rather than assume. ProtectSystem=strict
# makes /etc read-ONLY for the service, not invisible, and `flock(2)` needs no write access at all:
# the lock file is opened READ-ONLY by lib/crontab-reconcile-lock.ts's own fallback, which is the
# normal path on an installed host because the file is root-owned. Section 10 of
# tests/settings/crontab-reconcile-serialization.test.ts checks that against every
# write-constraining directive the shipped unit actually names.
#
# THE FILE IS NOT CREATED HERE, AND NOT WRITTEN HERE (Codex r24 CRITICAL). `prepare_crontab_lock`
# in section 8 made it — root-owned, inside a root-owned directory — before the service was ever
# started, precisely so that no root-side `touch`/`chown`/`chmod` ever lands on a path the service
# user can turn into a symlink. All that is left to do here is OPEN it, which with_crontab_lock()
# does READ-ONLY: `flock(2)` ignores the access mode, so a read-only descriptor takes the same
# exclusive lock, and an fd that cannot write cannot be steered into writing something else either.
# That is the same fallback the application relies on (lib/crontab-reconcile-lock.ts,
# `openLockFile`).
#
# Never rm-and-recreate: the lock lives on the INODE, so replacing the file would hand two writers
# two different locks and look like it worked.
# ---------------------------------------------------------------------------
# SECTION 12b's LISTENER PROOF IS WHAT MAKES THIS LOCK MEAN ANYTHING (Codex r25/r26 HIGH). The
# flock below excludes exactly one thing: an application process locking the SAME inode. That is
# true only of a process that (a) runs the build this run produced and (b) resolves its lock path
# from the $STATE_DIRECTORY of the unit this run wrote. Section 10c stopped the predecessor,
# section 12 started the new unit, and section 12b then proved BOTH halves: it fetched
# /_next/static/<BUILD_ID>/ from the port for the build identity, and it resolved the unit's
# MainPID and control group, established that the process holding the listening socket belongs to
# that unit, and read that process's own effective STATE_DIRECTORY out of /proc/<pid>/environ to
# confirm it resolves THIS lock file. ${APP_SERVICE_ON_NEW_BUILD} records the conjunction. Carried
# here as state rather than as a comment, so reordering the sections fails loudly instead of
# quietly reopening the race.
[[ "${APP_SERVICE_ON_NEW_BUILD:-false}" == "true" ]] || die \
  "the application service was not proved to be running this run's build, under this run's unit, before the crontab section (APP_SERVICE_ON_NEW_BUILD='${APP_SERVICE_ON_NEW_BUILD:-unset}'). Taking the crontab lock now would serialise this script against nothing: a process still running the previous build locks a different file, and a process that is not the unit's own has no STATE_DIRECTORY at all and locks a file under its working directory instead — either way the two writers would silently overwrite each other's managed block. This is an ordering bug in the installer itself, not an operator error — the build and listener proofs are in section 12b and must precede this section."

CRON_BOOTSTRAP_WRITTEN=no
CRON_LEGACY_STATE=none

# THE BOOTSTRAP WRITE, AS A FUNCTION, SO IT GOES THROUGH THE ONE HELPER EVERY OTHER SHELL CRONTAB
# WRITE GOES THROUGH (o3d-p9dq). It used to be an inline `exec 9<lock; flock 9; …; exec 9>&-`, which
# had a second defect nobody had asked about: `acquire_cutover_lock` holds the SHARED CUTOVER LOCK
# on fd 9 for the whole run, so `exec 9<` replaced that descriptor — releasing the cutover lock —
# and `exec 9>&-` then left the run holding no cutover lock at all. with_crontab_lock() flocks the
# descriptor prepare_crontab_lock() pinned, on a number bash allocated above 10, and releases it
# with `flock --unlock` rather than by closing it (o3d-q766, o3d-txoe).
bootstrap_managed_crontab_block_locked() {
  # BOOTSTRAP, NOT RECONCILE (Codex r22 HIGH). The block below carries the INSTALLER's default
  # schedules, not the operator's committed settings, so writing it over an existing managed block
  # would revert every schedule choice made in the app — the same "the crontab disagrees with the
  # committed rows and nothing notices" state this whole protocol exists to prevent, just reached
  # from the outside. If a managed block is already there, the app owns it. This test and the write
  # are both inside the lock, so a save cannot land between them.
  #
  # ONE READ, AND IT FAILS CLOSED (o3d-p9dq, Codex r28 sweep). This function used to read the
  # crontab TWICE with `2>/dev/null || true`, and both readings were load-bearing in the dangerous
  # direction: a failed read holds no START marker, so the test below said "no managed block, the
  # app does not own this" and the awk pipeline below THAT rebuilt the crontab from an empty
  # reading — installing the installer's DEFAULT schedules over the operator's committed ones and
  # dropping every unmanaged line the crontab was the only record of. Now it is read once, and a
  # read that did not resolve writes nothing.
  local existing
  read_crontab_for "${APP_USER}" || return 1
  existing="${CRONTAB_READ_TEXT}"
  if grep -qE '^# --- OTI CRON START ---[ \t\r]*$' <<< "${existing}"; then
    info "A managed crontab block already exists for ${APP_USER} — leaving the app's schedules alone."
    info "Newly registered jobs are scheduled by Settings -> System -> Scheduler -> Save & Apply."
    # EXCEPT FOR THE ONE THING THAT IS NOT A SCHEDULE (o3d-kb3dq, Codex round 2): an earlier release wrote the bearer
    # as a curl `-H` argument, which `ps` shows to every local account while a job runs. Leaving the block alone would
    # complete an upgrade with every old job still exposing the secret, and nothing else rewrites it (starting the
    # service does not reconcile the crontab). So the legacy job lines are rewritten IN PLACE, under this lock, keeping
    # each job's schedule, slug, log path and secret source, and the result is re-read and verified. A block that cannot
    # be rewritten this way ends the run: CRON_LEGACY_STATE=failed, acted on by the caller.
    rewrite_legacy_cron_block_locked "${existing}" || return 1
    if [[ "${CRON_LEGACY_STATE}" == "migrated" ]]; then
      success "Rewrote the managed cron jobs so the secret is no longer on curl's command line (schedules unchanged)."
    fi
  else
    # THE FIFTEENTH `*_locked` BODY, AND IT INHERITED THE SAME SUSPENDED ERREXIT AS THE OTHER
    # FOURTEEN (o3d-p9dq, Codex r30 CRITICAL). The projection below used to run straight into
    # the crontab client with nothing taking its status, so a REJECTED write still set
    # CRON_BOOTSTRAP_WRITTEN=yes, returned 0, and the installer's closing summary told the
    # operator a default schedule had been installed that was never installed.
    #
    # CAPTURED RATHER THAN PIPED, for the reason write_crontab_for documents: every element of a
    # pipeline runs in a SUBSHELL, so a `| write_crontab_for` would set ${CRONTAB_WRITE_REASON} in
    # a child and this function would read an empty string. Capturing also makes the projection's
    # OWN failure visible, which the old pipeline swallowed whenever the write happened to succeed.
    local block
# The crontab as read ABOVE, under this same lock — never a second read, which could disagree with
# the one the marker test was decided on. A box with no crontab at all feeds the awk nothing, which
# is how it appends the block to an empty file.
# The crontab as read ABOVE, under this same lock — never a second read, which could disagree with
# the one the marker test was decided on. A box with no crontab at all feeds the awk nothing, which
# is how it appends the block to an empty file.
#
# THE MARKER RULE COMES FROM ${CRONTAB_MANAGED_BLOCK_AWK} (o3d-p9dq, Codex r29 HIGH #3) — the same
# string scripts/lib/crontab-lock.sh gives its loss check, rather than a second hand-kept copy of
# it. What remains inline is only what is specific to bootstrapping: where the new block goes, and
# the pre-marker legacy line to drop.
block="$(
if [[ -n "${existing}" ]]; then printf '%s\n' "${existing}"; fi \
  | awk -v port="${APP_PORT}" -v blockfile="${CRON_BLOCK_FILE}" "${CRONTAB_MANAGED_BLOCK_AWK}"'
  function emitBlock(  bl) { while ((getline bl < blockfile) > 0) print bl; close(blockfile) }
  { line[NR] = $0 }
  END {
    markManagedDrops(line, NR, drop)
    firstMarker = 0
    for (i = 1; i <= NR; i++) if (isStart(line[i]) || isEnd(line[i])) { firstMarker = i; break }
    legacy = "localhost:" port "/api/cron/"   # pre-r4 bootstrap lines predate the markers
    emitted = 0
    for (i = 1; i <= NR; i++) {
      if (i == firstMarker) { emitBlock(); emitted = 1 }
      if (drop[i]) continue
      if (index(line[i], legacy) > 0) continue
      print line[i]
    }
    if (!emitted) emitBlock()   # no prior block → append at end
  }
'
)" || {
      CRONTAB_WRITE_REASON="the default crontab block could not be composed from the crontab as read - the awk projection failed - so nothing was installed"
      return 1
    }
    write_crontab_for "${APP_USER}" "${block}" || return 1
    CRON_BOOTSTRAP_WRITTEN=yes
  fi
}

CRON_BOOTSTRAP_RC=0
with_crontab_lock bootstrap_managed_crontab_block_locked || CRON_BOOTSTRAP_RC=$?
if [[ "${CRON_BOOTSTRAP_RC}" -ne 0 ]]; then
  # FAIL SAFE, DO NOT ABORT. Writing without the lock is the defect itself, and a held lock means
  # the app is reconciling right now — which also means the block above would have been skipped.
  # This is the ONE crontab site in these three scripts that does not die on a conflict, because
  # the only thing it would have written is a set of DEFAULT schedules the application replaces on
  # its first save. Nothing this run needs to put back is left behind.
  if [[ "${CRON_BOOTSTRAP_RC}" -eq "${CRONTAB_LOCK_CONFLICT}" ]]; then
    warn "Another process is reconciling ${APP_USER}'s crontab; leaving it untouched."
  else
    # EITHER HALF CAN BE THE REASON NOW (o3d-p9dq, Codex r30 CRITICAL). Until this round the only
    # way to reach here other than a lock conflict was a failed READ, because a failed WRITE
    # returned 0. It no longer does, so the message asks the write first.
    warn "No default schedule was written to the ${APP_USER} crontab: ${CRONTAB_WRITE_REASON:-${CRONTAB_READ_REASON:-reason not recorded}}"
  fi
  warn "If scheduled jobs are missing, open Settings -> System -> Scheduler and press Save & Apply."
fi
rm -f "${CRON_BLOCK_FILE}"
trap - EXIT   # risky window over; drop the cleanup trap

# THE ONE CRONTAB OUTCOME THIS RUN WILL NOT WARN ABOUT AND CARRY ON (o3d-kb3dq, Codex round 2). If the managed block still
# holds the old `curl -H "Authorization: Bearer ..."` lines, the production reinstall would finish with the secret readable in
# `ps` on every job run. Either the rewrite above did not happen (a lock conflict, a failed read or write, a shape it cannot
# rewrite) or it could not be verified: look again, and refuse.
die_if_legacy_cron_lines_remain "this installer"

if [[ "${CRON_BOOTSTRAP_WRITTEN}" == "yes" ]]; then
  success "Cron jobs configured:"
  # Printed from CRON_JOBS itself, so the summary cannot drift from what was written.
  for job in "${CRON_JOBS[@]}"; do
    IFS='|' read -r sched slug label <<< "$job"
    echo "  - $(describe_cron_schedule "${sched}"): ${label} (${slug})"
  done
else
  success "Cron jobs left to the application's own scheduler settings."
fi

# ---------------------------------------------------------------------------
# 17. Firewall hints (ufw)
# ---------------------------------------------------------------------------
if command -v ufw &>/dev/null && ufw status | grep -q "Status: active"; then
  header "Firewall"
  if [[ "${INSTALL_SSHD}" == "y" ]]; then
    ufw allow 22/tcp  comment "${APP_NAME} SSH"   2>/dev/null || true
  fi
  ufw allow 80/tcp  comment "${APP_NAME} HTTP"  2>/dev/null || true
  ufw allow 443/tcp comment "${APP_NAME} HTTPS" 2>/dev/null || true
  success "ufw rules added for required public ports."
fi

# ---------------------------------------------------------------------------
# 17b. SUPERSEDED DATABASE CA GENERATIONS (o3d-2sm1.5 r47, Codex HIGH)
#
# HERE AND NOWHERE EARLIER. Every generation under ${DB_CA_PUBLISH_DIR} is a trust root some
# installation may still be verifying against, and a run that has not finished cannot say which. So
# the prune is the last thing this script does before it prints, after the migration, after the
# service was started and after the health check answered — by which point the environment file
# names this run's generation and the box has demonstrably connected through it.
#
# It never removes the generation the PREVIOUS environment file named, whatever its age, so the one
# step back an operator is most likely to want is always there to take. See
# prune_db_ca_generations() for the rest of the rule.
# ---------------------------------------------------------------------------
prune_db_ca_generations

# ---------------------------------------------------------------------------
# 18. Post-install summary
# ---------------------------------------------------------------------------
header "Installation complete!"

echo -e "${GREEN}${BOLD}One Two Inventory has been installed successfully.${RESET}"
echo ""
echo -e "  App directory  : ${BOLD}${APP_DIR}${RESET}"
echo -e "  Config file    : ${BOLD}${APP_DIR}/.env${RESET}"
echo -e "  Logs           : ${BOLD}${LOG_DIR}${RESET}"
echo -e "  Data           : ${BOLD}${DATA_DIR}${RESET}"
echo -e "  Backups        : ${BOLD}${APP_DIR}/backups${RESET}"
echo -e "  Database       : ${BOLD}${DB_NAME}${RESET} @ ${DB_HOST}:${DB_PORT}"
echo -e "  Security       : ${BOLD}fail2ban + unattended-upgrades enabled${RESET}"
if [[ "${INSTALL_SSHD}" == "y" ]]; then
  echo -e "  SSH            : ${BOLD}enabled${RESET}"
fi
echo ""
echo -e "  App URL        : ${BOLD}http${ENABLE_SSL:+s}://${APP_DOMAIN}${RESET}"
echo ""
echo -e "${YELLOW}${BOLD}Next steps:${RESET}"
echo ""
if [[ -n "${DEFAULT_ADMIN_EMAIL}" ]]; then
  echo -e "  1. Default admin:"
  echo -e "     ${BOLD}${DEFAULT_ADMIN_EMAIL}${RESET}"
  echo -e "     Credential email target: ${BOLD}${NOTIFICATION_EMAIL:-not sent}${RESET}"
else
  echo -e "  1. Create the first admin user:"
  echo -e "     ${BOLD}cd ${APP_DIR} && npm run cli -- create-user${RESET}"
fi
echo ""
echo -e "  2. Configure company settings:"
echo -e "     Visit ${BOLD}http${ENABLE_SSL:+s}://${APP_DOMAIN}/settings/company${RESET}"
echo -e "     Set up company name, logos, branding, document templates, email"
echo ""
echo -e "  3. Configure backup strategy:"
echo -e "     Visit ${BOLD}http${ENABLE_SSL:+s}://${APP_DOMAIN}/settings/backup${RESET}"
echo -e "     Set up S3 or SFTP remote storage and enable scheduled backups"
echo ""
echo -e "  4. Configure WooCommerce (optional):"
echo -e "     Set up WC sync in ${BOLD}http${ENABLE_SSL:+s}://${APP_DOMAIN}/sync${RESET}"
echo -e "     Configure webhooks to: ${BOLD}https://${APP_DOMAIN}/api/webhooks/woocommerce${RESET}"
echo ""
echo -e "  5. Import existing data:"
echo -e "     Products, suppliers, BOMs, stock — all via CSV import in the respective modules"
echo ""
echo -e "  6. View application service status:"
echo -e "     ${BOLD}systemctl status ${APP_NAME}.service${RESET}"
echo ""
echo -e "  7. View live logs:"
echo -e "     ${BOLD}journalctl -u ${APP_NAME}.service -f${RESET}"
echo ""

if [[ "$ENABLE_SSL" != "y" ]]; then
  warn "SSL is not enabled. For production use, re-run with SSL or configure manually."
  echo -e "     ${BOLD}certbot --nginx -d ${APP_DOMAIN}${RESET}"
  echo ""
fi

echo -e "${GREEN}Done.${RESET}"
