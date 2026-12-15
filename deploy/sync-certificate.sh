#!/usr/bin/env bash
# 仅供主机上的 1Panel OpenResty 使用。专用 Certbot 配置目录与其他站点隔离。
set -euo pipefail
umask 077
domain=${ADMIN_WEB_ORIGIN#https://}
[[ $ADMIN_WEB_ORIGIN == https://* && $domain =~ ^[a-z0-9.-]+$ && $domain != *..* ]]
src=/etc/auth-system/acme/live/$domain
site=/opt/1panel/www/sites/auth-system
vhost=/opt/1panel/www/conf.d/zz-auth-system.conf
cd "$site/ssl"
exec 9>.sync-lock
flock -w 15 9

openssl x509 -in "$src/fullchain.pem" -noout -checkend 86400 >/dev/null
openssl verify -verify_hostname "$domain" -untrusted "$src/chain.pem" "$src/cert.pem" >/dev/null
pubkey=$(openssl pkey -in "$src/privkey.pem" -pubout)
[[ -n $pubkey && $pubkey == "$(openssl x509 -in "$src/cert.pem" -pubkey -noout)" ]]
expected=$(openssl x509 -in "$src/fullchain.pem" -noout -fingerprint -sha256)
served() {
  timeout 6 openssl s_client -connect 127.0.0.1:443 -servername "$domain" -verify_hostname "$domain" -verify_return_error < /dev/null 2>/dev/null |
    openssl x509 -noout -fingerprint -sha256 2>/dev/null
}
previous=$(readlink active || true)
if [[ -n $previous ]]; then
  [[ $previous =~ ^cert\.[[:alnum:]]+$ ]]
  if cmp -s active/fullchain.pem "$src/fullchain.pem" && cmp -s active/privkey.pem "$src/privkey.pem" &&
    [[ $(served) == "$expected" ]]; then
    echo 'HTTPS certificate is current'
    exit 0
  fi
elif [[ -e active ]]; then
  echo 'Refusing to replace non-symlink active' >&2
  exit 1
fi

# 确认实际运行的主进程与当前站点使用相同的文件，再进行语法检查和热加载。
mapfile -t masters < <(ps -C openresty -o pid=,args= | awk '$2=="nginx:" && $3=="master" && $4=="process" {print $1}')
[[ ${#masters[@]} -eq 1 ]]
pid=${masters[0]}
[[ $(readlink "/proc/$pid/exe") == /usr/local/openresty/nginx/sbin/nginx ]]
[[ "$site" -ef "/proc/$pid/root/www/sites/auth-system" ]]
[[ "$vhost" -ef "/proc/$pid/root/usr/local/openresty/nginx/conf/conf.d/zz-auth-system.conf" ]]
check_config() {
  local log
  log=$(mktemp)
  if ! nsenter --target "$pid" --mount --pid --root --wd -- /usr/local/openresty/bin/openresty -t -e stderr > "$log" 2>&1 ||
     grep -qE '\[(warn|emerg|alert|crit|error)\]' "$log"; then
    cat "$log" >&2
    rm "$log"
    return 1
  fi
  rm "$log"
}
switch_to() {
  ln -s "$1" ".next-$$"
  mv -Tf ".next-$$" active
}
next=$(mktemp -d cert.XXXXXXXX)
install -m600 "$src/privkey.pem" "$next/privkey.pem"
install -m644 "$src/fullchain.pem" "$next/fullchain.pem"
rollback() {
  if [[ $(readlink active) == "$next" ]]; then
    if [[ -n $previous ]]; then
      switch_to "$previous"
      if check_config; then kill -HUP "$pid"; fi
    else
      unlink active
    fi
  fi
}
trap rollback EXIT
switch_to "$next"
check_config
kill -HUP "$pid"
for ((i=0;i<10;i++)); do
  sleep 1
  if [[ $(served) == "$expected" ]]; then
    trap - EXIT
    echo 'HTTPS certificate activated'
    exit 0
  fi
done
echo 'Served certificate does not match the renewed certificate' >&2
exit 1
