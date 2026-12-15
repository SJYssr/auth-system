#!/usr/bin/env bash
# Full logical backup of the application database using matching MySQL client tools.
set -euo pipefail
umask 077

directory=${BACKUP_PATH:-/tmp/auth-backups}
retention=${BACKUP_RETENTION_DAYS:-7}

case "${1:-once}" in
  loop)
    while true; do
      if bash "$0" once; then
        sleep 86400
      else
        echo '数据库备份失败，5 分钟后重试' >&2
        sleep 300
      fi
    done
    ;;
  health)
    [[ -d "$directory" && ! -f "$directory/last-failure" ]] || exit 1
    [[ -n "$(find "$directory" -maxdepth 1 -type f -name 'auth-backup-*.sql.gz' -mmin -1560 -print -quit)" ]] || exit 1
    ;;
  once)
    [[ "$retention" =~ ^[1-9][0-9]{0,3}$ ]] || { echo 'BACKUP_RETENTION_DAYS 必须为 1 至 9999 的整数' >&2; exit 1; }
    : "${DB_NAME:?}" "${DB_USER:?}" "${DB_PASSWORD:?}"
    mkdir -p "$directory"
    partial=$(mktemp "$directory/.partial.XXXXXXXX")
    trap 'code=$?; rm -f "$partial"; if ((code != 0)); then touch "$directory/last-failure"; fi' EXIT
    export MYSQL_PWD="$DB_PASSWORD"
    "${MYSQLDUMP_BIN:-mysqldump}" --host="${DB_HOST:-127.0.0.1}" --port="${DB_PORT:-3306}" --user="$DB_USER" \
      --single-transaction --quick --no-tablespaces --set-gtid-purged=OFF --hex-blob \
      --routines --events --triggers --default-character-set=utf8mb4 -- "$DB_NAME" | gzip -c > "$partial"
    gzip -t "$partial"
    final="$directory/auth-backup-$(date -u +%Y%m%dT%H%M%SZ)-${partial##*.}.sql.gz"
    mv "$partial" "$final"
    rm -f "$directory/last-failure"
    # Retain earlier good archives on failure; rotate only after publishing this dump.
    find "$directory" -maxdepth 1 -type f -name 'auth-backup-*.sql.gz' -mmin "+$((retention * 1440))" -delete
    echo "$final"
    ;;
  *)
    echo '使用 mysql-backup.sh once | loop | health' >&2
    exit 2
    ;;
esac
