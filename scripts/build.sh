#!/usr/bin/env bash
# 构建插件二进制并打成宿主可安装的 .tar.gz
#
# 用法：
#   scripts/build.sh            本机已有 Rust 1.99.1 与 C 链接器（gcc/cc）时直接构建
#   scripts/build.sh --docker   本机只有 Docker 时，在 rust:1.99.1-bookworm 容器里构建
#
# 环境变量：
#   HOST_REPO  codex-proxy-rs 源码目录，默认与本项目同级
#   TARGET     目标平台，默认 x86_64-unknown-linux-gnu（宿主 Docker 镜像为 Debian bookworm）
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
HOST_REPO=$(cd "${HOST_REPO:-$ROOT/../codex-proxy-rs}" && pwd)
TARGET=${TARGET:-x86_64-unknown-linux-gnu}

if [[ "${1:-}" == "--docker" ]]; then
  PARENT=$(cd "$ROOT/.." && pwd)
  if [[ "$(dirname "$HOST_REPO")" != "$PARENT" ]]; then
    echo "Docker 模式要求 codex-proxy-rs 与本项目位于同一父目录" >&2
    exit 1
  fi
  exec docker run --rm \
    -u "$(id -u):$(id -g)" \
    -e CARGO_HOME=/work/.cargo-docker \
    -e HOST_REPO="/work/$(basename "$HOST_REPO")" \
    -e TARGET="$TARGET" \
    -v "$PARENT:/work" \
    -w "/work/$(basename "$ROOT")" \
    rust:1.99.1-bookworm \
    bash scripts/build.sh
fi

echo "==> 单元测试"
cargo test --manifest-path "$ROOT/backend/Cargo.toml"

echo "==> 构建插件 ($TARGET)"
cargo build --manifest-path "$ROOT/backend/Cargo.toml" --release --target "$TARGET"

echo "==> 打包"
cargo run --manifest-path "$HOST_REPO/backend/Cargo.toml" -p codex-proxy-plugin-cli --release --locked -- \
  package \
  --manifest "$ROOT/plugin.json" \
  --binary "$ROOT/backend/target/$TARGET/release/plugin" \
  --target "$TARGET" \
  --output-dir "$ROOT/dist"

ls -l "$ROOT/dist"
