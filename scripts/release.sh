#!/usr/bin/env bash
# 发布新版本：改 plugin.json 版本号 → 提交 → 打标签 → 推送
# GitHub Actions 会自动构建并发布，之后在宿主后台点「检查更新」
#
# 用法：scripts/release.sh 0.1.2
set -euo pipefail

VERSION=${1:-}
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "用法：scripts/release.sh <版本号>，例如 scripts/release.sh 0.1.2" >&2
  exit 1
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then
  echo "标签 v$VERSION 已存在，请换一个更高的版本号" >&2
  exit 1
fi

# 只替换第一处字符串形式的 version（插件版本），不动 contributes 里的数字版本
sed -i "0,/\"version\": *\"[^\"]*\"/s//\"version\": \"$VERSION\"/" plugin.json
grep -m1 '"version": "' plugin.json

git add -A
git commit -m "release v$VERSION"
git tag "v$VERSION"
git push origin HEAD
git push origin "v$VERSION"

echo "已推送 v$VERSION，几分钟后在 GitHub 的 Actions / Releases 页面可以看到构建结果"
