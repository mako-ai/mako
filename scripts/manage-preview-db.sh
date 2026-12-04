#!/usr/bin/env bash
# manage-preview-db.sh
#
# Manages migration-gated ephemeral Postgres databases for Kubernetes PR previews
# on mako-dev (`mako-pg-rw.mako.svc.cluster.local`).
#
# Strategy:
#   - PRs WITHOUT Postgres migration/schema changes reuse `mako_dev_shared` directly
#     (0 extra DB creation, 0 extra disk, instant boot).
#   - PRs WITH Postgres migration/schema changes clone `mako_pr_<N>` from
#     `mako_dev_template` using `STRATEGY FILE_COPY` (~1-2s on NVMe, zero WAL bloat).
#
# Usage:
#   ./scripts/manage-preview-db.sh detect-migrations <base_ref> [head_ref]
#   ./scripts/manage-preview-db.sh create <pr_number>
#   ./scripts/manage-preview-db.sh delete <pr_number>
#   ./scripts/manage-preview-db.sh list
#   ./scripts/manage-preview-db.sh cleanup
#
# Environment:
#   PG_ADMIN_URL    - Postgres superuser connection string (required for create/delete/list)
#   PG_TEMPLATE_DB  - Template database name (default: mako_dev_template)
#   PG_APP_USER     - Owner role for cloned preview databases (default: mako)

set -euo pipefail

ACTION="${1:-}"
ARG2="${2:-}"
ARG3="${3:-HEAD}"

PG_TEMPLATE_DB="${PG_TEMPLATE_DB:-mako_dev_template}"
PG_APP_USER="${PG_APP_USER:-mako}"

# Paths that require an isolated per-PR Postgres database clone + `pnpm pg:migrate`.
# Unit test files (*.test.ts) under these paths are excluded to avoid false positives.
PG_MIGRATION_PATHS=(
  "api/src/database/pg/migrations/"
  "api/src/database/pg/schema/"
  "api/src/database/pg/drizzle.config.ts"
  "api/src/database/pg/migrate.ts"
)

log_info() {
  echo "[INFO] $*" >&2
}

log_warn() {
  echo "[WARN] $*" >&2
}

log_error() {
  echo "[ERROR] $*" >&2
}

require_pr_number() {
  local pr_num="$1"
  if [[ ! "$pr_num" =~ ^[0-9]+$ ]]; then
    log_error "PR number must be a positive integer (got: '${pr_num}')"
    exit 1
  fi
}

require_pg_env() {
  if [[ -z "${PG_ADMIN_URL:-}" ]]; then
    log_error "PG_ADMIN_URL environment variable is not set"
    exit 1
  fi
  if ! command -v psql >/dev/null 2>&1; then
    log_error "psql is not installed (install postgresql-client)"
    exit 1
  fi
}

get_db_name() {
  echo "mako_pr_${1}"
}

detect_migrations() {
  local base_ref="$1"
  local head_ref="$2"
  if [[ -z "$base_ref" ]]; then
    log_error "Base git ref is required for detect-migrations"
    exit 1
  fi

  local changed
  changed=$(git diff --name-only "${base_ref}...${head_ref}" -- "${PG_MIGRATION_PATHS[@]}" \
    | grep -v '\.test\.ts$' || true)

  if [[ -n "$changed" ]]; then
    echo "$changed"
    return 0
  fi
  return 1
}

create_database() {
  local pr_num="$1"
  require_pr_number "$pr_num"
  require_pg_env

  local db_name
  db_name="$(get_db_name "$pr_num")"
  local start_ts
  start_ts="$(date +%s)"

  log_info "Cloning ${PG_TEMPLATE_DB} -> ${db_name} (STRATEGY FILE_COPY, owner ${PG_APP_USER})..."
  psql "$PG_ADMIN_URL" -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"${db_name}\" WITH (FORCE);"
  psql "$PG_ADMIN_URL" -v ON_ERROR_STOP=1 \
    -c "CREATE DATABASE \"${db_name}\" WITH TEMPLATE \"${PG_TEMPLATE_DB}\" STRATEGY FILE_COPY OWNER \"${PG_APP_USER}\";"

  local elapsed=$(( $(date +%s) - start_ts ))
  log_info "Created ${db_name} from ${PG_TEMPLATE_DB} in ${elapsed}s"
  echo "$db_name"
}

delete_database() {
  local pr_num="$1"
  require_pr_number "$pr_num"
  require_pg_env

  local db_name
  db_name="$(get_db_name "$pr_num")"
  log_info "Dropping ephemeral preview database (if present): ${db_name}"
  psql "$PG_ADMIN_URL" -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"${db_name}\" WITH (FORCE);"
  log_info "Cleaned up ${db_name}"
}

list_databases() {
  require_pg_env
  log_info "Listing ephemeral PR preview Postgres databases..."
  psql "$PG_ADMIN_URL" -v ON_ERROR_STOP=1 -c "
    SELECT datname AS database,
           pg_get_userbyid(datdba) AS owner,
           pg_size_pretty(pg_database_size(datname)) AS size
    FROM pg_database
    WHERE datname LIKE 'mako_pr_%'
    ORDER BY datname;
  "
}

cleanup_stale() {
  list_databases
  log_warn "Manual cleanup: run '$0 delete <pr_number>' for any stale PR database above."
}

show_usage() {
  cat <<EOF
Usage: $0 <action> [args...]

Actions:
  detect-migrations <base_ref> [head_ref]  - Exit 0 and print changed PG migration/schema files; exit 1 if none
  create <pr_number>                       - Clone mako_pr_<N> from \${PG_TEMPLATE_DB:-mako_dev_template}
  delete <pr_number>                       - Drop mako_pr_<N> (WITH FORCE)
  list                                     - List all mako_pr_* preview databases
  cleanup                                  - List preview databases for manual cleanup

Environment:
  PG_ADMIN_URL    - Postgres superuser URL (required for create/delete/list/cleanup)
  PG_TEMPLATE_DB  - Template database (default: mako_dev_template)
  PG_APP_USER     - Owner role for preview databases (default: mako)
EOF
}

case "$ACTION" in
  detect-migrations)
    detect_migrations "$ARG2" "$ARG3"
    ;;
  create)
    create_database "$ARG2"
    ;;
  delete)
    delete_database "$ARG2"
    ;;
  list)
    list_databases
    ;;
  cleanup)
    cleanup_stale
    ;;
  *)
    show_usage
    exit 1
    ;;
esac
