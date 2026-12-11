#!/usr/bin/env bash
# build_uboot_selector.sh - compile boot/uboot/boot.cmd into a U-Boot script
# image (uImage, type "script") with mkimage.
#
# Usage: scripts/build_uboot_selector.sh <out.img>
#
# Env: MKIMAGE  path to mkimage (default: mkimage on PATH, else the one from
#               the QNX/BSP toolchain). If mkimage is not installed the script
#               still writes the plain script text and exits 0 with a warning,
#               so the local boot fixture keeps working on any machine.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:?usage: build_uboot_selector.sh <out.img>}"
MKIMAGE="${MKIMAGE:-$(command -v mkimage || true)}"

if [ -z "$MKIMAGE" ] || [ ! -x "$MKIMAGE" ]; then
  echo "build_uboot_selector: mkimage not found, writing the plain U-Boot script" >&2
  cp "$ROOT/boot/uboot/boot.cmd" "$OUT"
  exit 0
fi

"$MKIMAGE" -A x86 -O linux -T script -C none \
  -n "Rollback Relay A/B slot selector" \
  -d "$ROOT/boot/uboot/boot.cmd" "$OUT" >/dev/null

echo "built $OUT ($(stat -c%s "$OUT") bytes)" >&2
