# native

`enet-js` loads a shared ENet library at runtime. It does not ship one. Build
ENet 1.3.x here and point `ENET_LIB_PATH` at the result, or let `src/enet.js`
find `native/lib/enet.dll` automatically.

## Windows

```powershell
npm run build:enet
```

Requires `git` and a MinGW-w64 `gcc` on `PATH`. Produces `native/lib/enet.dll`.

## Linux

```bash
./scripts/build-enet.sh
```

Requires `git` and `gcc`. Produces `native/lib/libenet.so`.

## Why 1.3.x

NVGT's `network` class is ENet. The ENet 1.3 wire protocol is stable across patch
releases, and `enet-js` 1.3.x tracks the same protocol. The compatibility spike
in `scripts/check-enet.mjs` and the NVGT end-to-end test in
`scripts/e2e-nvgt.mjs` verify interoperability with the actual NVGT build in use.

If a future NVGT changes its ENet revision, rebuild this library from the matching
source and rerun both checks before deploying.

## macOS

ENet has no separate macOS socket file in the upstream tree; use the `unix.c`
build as on Linux, producing `libenet.dylib`:

```bash
gcc -shared -O2 -fPIC -I native/enet/include \
  native/enet/callbacks.c native/enet/compress.c native/enet/host.c \
  native/enet/list.c native/enet/packet.c native/enet/peer.c \
  native/enet/protocol.c native/enet/unix.c \
  -o native/lib/libenet.dylib
```
