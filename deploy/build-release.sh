#!/usr/bin/env bash
# 仅打包已提交的文件。当前服务端依赖都是 JS，在构建机安装 Linux x64 生产依赖。
set -euo pipefail
out=${1:?Use deploy/build-release.sh /path/to/release.tgz}
[[ ! -e $out && ! -L $out ]] || { echo '输出已存在' >&2; exit 1; }
dest=$(cd "$(dirname "$out")" && pwd -P)/$(basename "$out")
cd "$(dirname "$0")/.."
sha=$(git rev-parse --verify 'HEAD^{commit}')
build=$(mktemp -d)
trap 'rm -r -- "$build"' EXIT
export COPYFILE_DISABLE=1
umask 022
git archive "$sha" server/package.json server/package-lock.json server/migrations server/scripts server/src \
    docs/openapi.json client deploy | tar -xf - -C "$build"
(
  cd -P "$build/server"
  npm ci --omit=dev --ignore-scripts --no-fund --no-audit --os=linux --cpu=x64
  [[ -z $(find node_modules -name '*.node' -print -quit) ]] || {
    echo '检测到原生扩展，请在匹配的 Linux 环境核对二进制兼容性' >&2
    exit 1
  }
)
(
  cd -P "$build/client"
  npm ci --no-fund --no-audit --include=dev
  VITE_API_BASE_URL=/api/ npm run build
)
(
  cd -P "$build"
  test -s client/dist/index.html
  printf 'APP_REVISION=%s\n' "$sha" > revision.env
  opts=()
  if [[ $(uname) == Darwin ]]; then opts=(--no-mac-metadata --no-xattrs); fi
  tar "${opts[@]}" -czf package.tgz revision.env server client/dist docs/openapi.json deploy
  if tar -tzf package.tgz | grep -E '(^|/)(\.env|\.git|\.npmrc)(/|$)'; then
    echo '发布包包含本地配置，停止导出' >&2
    exit 1
  fi
  (set -C; cat package.tgz > "$dest")
  printf 'APP_REVISION=%s\n' "$sha"
  if command -v sha256sum >/dev/null; then sha256sum "$dest"; else shasum -a 256 "$dest"; fi
)
