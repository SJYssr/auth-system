#!/usr/bin/env bash
# Run on a host with restic and read access to the dump directory. Never initializes or prunes a repository.
set -euo pipefail
umask 077
: "${RESTIC_REPOSITORY:?Set RESTIC_REPOSITORY}" "${RESTIC_PASSWORD_FILE:?Set RESTIC_PASSWORD_FILE}" "${BACKUP_SOURCE_ID:?Use a unique, stable name for this deployment}"
[[ "$BACKUP_SOURCE_ID" =~ ^[A-Za-z0-9_.-]+$ ]] || exit 2
unset MYSQL_PWD DB_PASSWORD CARD_PEPPER LICENSE_SIGNING_KEY RESTIC_PASSWORD
repo_tag="auth-$BACKUP_SOURCE_ID"
file=auth-system.sql.gz
case "${1:-upload}" in
  upload)
    directory=${BACKUP_PATH:-/tmp/auth-backups}
    bash "$(dirname "$0")/mysql-backup.sh" health || { echo '本地备份过期或失败' >&2; exit 1; }
    latest=
    for path in "$directory"/auth-backup-*.sql.gz; do
      [[ -f "$path" && ! -L "$path" ]] || continue
      if [[ -z "$latest" || "$path" -nt "$latest" ]]; then latest=$path; fi
    done
    [[ -n "$latest" ]] || exit 1
    gzip -t "$latest"
    restic backup --quiet --host "$BACKUP_SOURCE_ID" --tag "$repo_tag" --stdin --stdin-filename "$file" < "$latest"
    # Confirm the actual archived bytes, not just the exit status of the upload.
    restic dump --host "$BACKUP_SOURCE_ID" --tag "$repo_tag" latest "/$file" | cmp - "$latest"
    ;;
  restore)
    : "${2:?Specify a new local .sql.gz filename for the isolated restore}"
    [[ ! -e "$2" && ! -L "$2" ]] || { echo '拒绝覆盖现有文件' >&2; exit 1; }
    partial=$(mktemp "$2.partial.XXXXXXXX")
    trap 'rm -f "$partial"' EXIT
    restic dump --host "$BACKUP_SOURCE_ID" --tag "$repo_tag" latest "/$file" > "$partial"
    gzip -t "$partial"
    ln "$partial" "$2"
    ;;
  check) restic check --read-data ;;
  *) echo 'usage: offsite-backup.sh upload | restore OUTPUT.sql.gz | check' >&2; exit 2 ;;
esac
