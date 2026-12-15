#!/usr/bin/env bash
set -euo pipefail
[[ $BIND_HOST == 127.0.0.1 && $PORT =~ ^[1-9][0-9]{0,4}$ && $PORT -le 65535 ]]
[[ $APP_REVISION =~ ^[0-9a-f]{40}$ ]]
for ((i=0; i<25; i++)); do
  if body=$(curl -qfs --noproxy '*' --max-time 2 "http://127.0.0.1:$PORT/health") &&
    [[ $body == *'"status":"ok"'* && $body == *'"db":"ok"'* && $body == *"\"revision\":\"$APP_REVISION\""* ]]; then
    exit 0
  fi
  sleep 1
done
echo '服务未在预期版本通过数据库就绪检查' >&2
exit 1
