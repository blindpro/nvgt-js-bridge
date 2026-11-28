#!/usr/bin/env bash
set -euo pipefail

ENET_VERSION="${ENET_VERSION:-v1.3.18}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENET_DIR="$ROOT/native/enet"
LIB_DIR="$ROOT/native/lib"

if [ ! -d "$ENET_DIR" ]; then
  git clone --depth 1 --branch "$ENET_VERSION" https://github.com/lsalzman/enet.git "$ENET_DIR"
fi

mkdir -p "$LIB_DIR"
cd "$ROOT"

gcc -shared -O2 -fPIC \
  -I native/enet/include \
  native/enet/callbacks.c \
  native/enet/compress.c \
  native/enet/host.c \
  native/enet/list.c \
  native/enet/packet.c \
  native/enet/peer.c \
  native/enet/protocol.c \
  native/enet/unix.c \
  -o native/lib/libenet.so

echo "Built native/lib/libenet.so"
