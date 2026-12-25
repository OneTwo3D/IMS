#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

# PRECEDENCE: a variable already set (non-empty) in the caller's environment ALWAYS wins. The env
# files only fill variables the caller left unset, so an explicit DATABASE_URL (a rehearsal, a
# scratch database) is never silently replaced by the checkout's .env.local / .env.
# IMS_SKIP_ENV_FILE=1 skips the env files altogether (the fresh-install rehearsal sets it).
declare -A _caller_env=()
for _name in $(compgen -e); do
  if [[ -n "${!_name:-}" ]]; then _caller_env["${_name}"]="${!_name}"; fi
done
_url_source="environment"
_env_file=""
if [[ "${IMS_SKIP_ENV_FILE:-}" == "1" ]]; then
  :
elif [[ -f ".env.local" ]]; then
  _env_file=".env.local"
elif [[ -f ".env" ]]; then
  _env_file=".env"
fi
if [[ -n "${_env_file}" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${_env_file}"
  set +a
  for _name in "${!_caller_env[@]}"; do
    export "${_name}=${_caller_env[${_name}]}" 2>/dev/null || true
  done
  if [[ -z "${_caller_env[DATABASE_URL]:-}" ]]; then _url_source="${_env_file}"; fi
fi

# Name the database this run will use, host and database only: never the credentials.
if [[ -n "${DATABASE_URL:-}" ]]; then
  _target="${DATABASE_URL#*://}"
  _target="${_target##*@}"
  _target="${_target%%\?*}"
  echo "prisma-dev-db: DATABASE_URL from ${_url_source}: ${_target}" >&2
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is not set. Define it in .env.local or .env." >&2
  exit 1
fi

if [[ "${PRISMA_DEV_DB_CONFIRM:-}" != "1" ]]; then
  if [[ "${DATABASE_URL}" != *"localhost"* && "${DATABASE_URL}" != *"127.0.0.1"* && "${DATABASE_URL}" != *"onetwo3d_ims_dev"* ]]; then
    echo "Refusing to run against a non-local DATABASE_URL without PRISMA_DEV_DB_CONFIRM=1." >&2
    exit 1
  fi
fi

command="${1:-}"
shift || true

case "${command}" in
  status)
    exec npx prisma migrate status "$@"
    ;;
  deploy)
    exec npx prisma migrate deploy "$@"
    ;;
  diff)
    exec npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code "$@"
    ;;
  db-pull)
    exec npx prisma db pull --print "$@"
    ;;
  generate)
    # IMS_GENERATE_OUTPUT_DIR=<dir> generates the client into <dir> instead of app/generated, through a
    # temporary copy of the schema whose generator output points there. The generation still runs and
    # still fails on a bad schema, but the shared app/generated tree is left alone (a test run that
    # imports it must not see it rewritten mid-run).
    if [[ -n "${IMS_GENERATE_OUTPUT_DIR:-}" ]]; then
      _tmp_schema_dir="$(mktemp -d)"
      trap 'rm -rf "${_tmp_schema_dir}"' EXIT
      mkdir -p "${IMS_GENERATE_OUTPUT_DIR}"
      _out="$(cd "${IMS_GENERATE_OUTPUT_DIR}" && pwd)"
      sed -E "s|^([[:space:]]*output[[:space:]]*=[[:space:]]*)\"[^\"]*\"|\1\"${_out}\"|" prisma/schema.prisma > "${_tmp_schema_dir}/schema.prisma"
      if ! grep -qF "\"${_out}\"" "${_tmp_schema_dir}/schema.prisma"; then
        echo "IMS_GENERATE_OUTPUT_DIR: could not rewrite the generator output in prisma/schema.prisma" >&2
        exit 1
      fi
      npx prisma generate --schema "${_tmp_schema_dir}/schema.prisma" "$@"
      exit $?
    fi
    exec npx prisma generate "$@"
    ;;
  *)
    cat >&2 <<'EOF'
Usage: bash scripts/prisma-dev-db.sh <command>

Commands:
  status    Run prisma migrate status against the configured dev database
  deploy    Run prisma migrate deploy against the configured dev database
  diff      Compare the configured dev database against prisma/schema.prisma
  db-pull   Print the live schema from the configured dev database
  generate  Regenerate the Prisma client
EOF
    exit 1
    ;;
esac
