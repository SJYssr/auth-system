#!/usr/bin/env bash
# Exercise the shipping Compose stack and restore into a second disposable MySQL instance.
set -euo pipefail
cd "$(dirname "$0")/.."
project="auth-drill-$(openssl rand -hex 8)"
restore="${project}-restore"
compose=(docker compose --env-file /dev/null -f docker-compose.yml -p "$project")
export DB_NAME=auth_restore_source DB_USER=drill_user INITIAL_ADMIN_USERNAME=drill_admin
export APP_BIND_ADDRESS=127.0.0.1 PORT=0 DB_HOST_PORT=0 TRUST_PROXY=false
export SMTP_HOST='' SMTP_USER='' SMTP_PASS='' BACKUP_RETENTION_DAYS=7
DB_PASSWORD=$(openssl rand -hex 24)
MYSQL_ROOT_PASSWORD=$(openssl rand -hex 24)
INITIAL_ADMIN_PASSWORD=$(openssl rand -hex 24)
CARD_PEPPER=$(openssl rand -hex 32)
LICENSE_SIGNING_KEY=$(openssl genpkey -algorithm Ed25519 | openssl pkcs8 -topk8 -nocrypt -outform DER | od -An -v -tx1 | tr -d ' \n')
export DB_PASSWORD MYSQL_ROOT_PASSWORD INITIAL_ADMIN_PASSWORD CARD_PEPPER LICENSE_SIGNING_KEY
export MYSQL_DATABASE="$DB_NAME" MYSQL_USER="$DB_USER" MYSQL_PASSWORD="$DB_PASSWORD"

cleanup() {
  if [[ $? -ne 0 ]]; then
    "${compose[@]}" logs --tail 35 db app backup >&2 || true
    docker logs --tail 20 "${restore}-app" >&2 2>/dev/null || true
  fi
  docker rm -fv "${restore}-app" "$restore" >/dev/null 2>&1 || true
  "${compose[@]}" down --volumes --remove-orphans --rmi local >/dev/null
}
trap cleanup EXIT

"${compose[@]}" up --wait --wait-timeout 240 --build -d
"${compose[@]}" exec -T app node - seed < e2e-test/restore-fixture.js
archive=$("${compose[@]}" exec -T backup bash /usr/local/bin/mysql-backup.sh once)
"${compose[@]}" exec -T backup bash /usr/local/bin/mysql-backup.sh health

# A failed dump must leave completed archives intact and make the backup worker unhealthy.
expired=/backups/auth-backup-retention-test.sql.gz
"${compose[@]}" exec -T backup bash -c 'cp "$1" "$2" && touch -d "10 days ago" "$2"' drill "$archive" "$expired"
if "${compose[@]}" exec -T -e MYSQLDUMP_BIN=false backup bash /usr/local/bin/mysql-backup.sh once; then exit 1; fi
if "${compose[@]}" exec -T backup bash /usr/local/bin/mysql-backup.sh health; then exit 1; fi
"${compose[@]}" exec -T backup test -f "$archive"
"${compose[@]}" exec -T backup test -f "$expired"
"${compose[@]}" exec -T backup bash /usr/local/bin/mysql-backup.sh once >/dev/null
"${compose[@]}" exec -T backup test ! -f "$expired"
"${compose[@]}" exec -T backup bash /usr/local/bin/mysql-backup.sh health

docker run -d --name "$restore" --network "${project}_default" --network-alias restore-db \
  -e MYSQL_ROOT_PASSWORD -e MYSQL_DATABASE -e MYSQL_USER -e MYSQL_PASSWORD mysql:8.0 >/dev/null
ready=false
for ((i=0; i<120; i++)); do
  if docker exec "$restore" sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h127.0.0.1 -u"$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT 1"' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" = true ]]
"${compose[@]}" exec -T backup gzip -dc "$archive" | \
  docker exec -i "$restore" sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysql --default-character-set=utf8mb4 -u"$MYSQL_USER" "$MYSQL_DATABASE"'
"${compose[@]}" run -d --no-deps --name "${restore}-app" -e DB_HOST=restore-db app >/dev/null
for ((i=0; i<120; i++)); do
  if docker exec "${restore}-app" wget -qO /dev/null http://127.0.0.1:3000/health 2>/dev/null; then break; fi
  sleep 1
done
docker exec -i "${restore}-app" node - verify < e2e-test/restore-fixture.js
