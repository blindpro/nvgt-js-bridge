param(
  [string]$EnetVersion = "v1.3.18"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$enetDir = Join-Path $root "native/enet"
$libDir = Join-Path $root "native/lib"

if (-not (Test-Path $enetDir)) {
  git clone --depth 1 --branch $EnetVersion https://github.com/lsalzman/enet.git $enetDir
}

New-Item -ItemType Directory -Force -Path $libDir | Out-Null

Push-Location $root
try {
  $arguments = @(
    "-shared", "-O2", "-DWIN32", "-DENET_DLL",
    "-I", "native/enet/include",
    "native/enet/callbacks.c",
    "native/enet/compress.c",
    "native/enet/host.c",
    "native/enet/list.c",
    "native/enet/packet.c",
    "native/enet/peer.c",
    "native/enet/protocol.c",
    "native/enet/win32.c",
    "-o", "native/lib/enet.dll",
    "-Wl,--out-implib,native/lib/libenet.dll.a",
    "-lws2_32", "-lwinmm"
  )
  & gcc @arguments
  if ($LASTEXITCODE -ne 0) { throw "gcc failed with exit code $LASTEXITCODE" }
  Write-Output "Built native/lib/enet.dll"
}
finally {
  Pop-Location
}
