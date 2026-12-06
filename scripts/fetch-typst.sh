#!/usr/bin/env bash
# Installs the typst named in typst.version to bin/typst. A release ships this binary, and the PDF
# tests render with it [R34] [R66]. The archive must match typst.sha256, the digest listed on
# typst's release page. Linux x86_64 only, the platform that the released binary is built for.
#
#   scripts/fetch-typst.sh   # or: npm run fetch:typst
set -euo pipefail

cd "$(cd "$(dirname "$0")/.." && pwd)"

typst_version="$(tr -d '[:space:]' < typst.version)"
typst_sha256="$(tr -d '[:space:]' < typst.sha256)"
typst_asset="typst-x86_64-unknown-linux-musl"

if [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
  echo "::error::fetch-typst.sh installs typst for linux x86_64 only (this is $(uname -s) $(uname -m))." >&2
  exit 1
fi

if [ "$(bin/typst --version 2>/dev/null | awk '{print $2}')" = "$typst_version" ] \
   && [ -f bin/typst.LICENSE ] && [ -f bin/typst.NOTICE ]; then
  echo "bin/typst is already typst ${typst_version}"
  exit 0
fi

echo "fetching typst ${typst_version} (${typst_asset})"
mkdir -p bin
tmp_typst="$(mktemp -d)"
trap 'rm -rf "$tmp_typst"' EXIT
curl -fsSL -o "$tmp_typst/typst.tar.xz" \
  "https://github.com/typst/typst/releases/download/v${typst_version}/${typst_asset}.tar.xz"
if ! echo "${typst_sha256}  $tmp_typst/typst.tar.xz" | sha256sum -c --quiet; then
  echo "::error::the typst ${typst_version} archive does not match typst.sha256. Update typst.version and typst.sha256 together." >&2
  exit 1
fi
tar -xJf "$tmp_typst/typst.tar.xz" -C "$tmp_typst"
install -m 0755 "$tmp_typst/${typst_asset}/typst" bin/typst
# Apache-2.0 asks that a copy of the binary includes its license and notice.
install -m 0644 "$tmp_typst/${typst_asset}/LICENSE" bin/typst.LICENSE
install -m 0644 "$tmp_typst/${typst_asset}/NOTICE" bin/typst.NOTICE
bin/typst --version
