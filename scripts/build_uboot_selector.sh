#!/usr/bin/env bash
# build_uboot_selector.sh - compile boot/uboot/boot.cmd into a U-Boot script
# image (uImage, type "script") with mkimage.
#
# Usage: scripts/build_uboot_selector.sh <out.img>
#
# Env: MKIMAGE  path to mkimage (default: mkimage on PATH, else the one from
#               the QNX/BSP toolchain).
#
# mkimage is part of the U-Boot host tools (u-boot-tools). Without it there is
# no U-Boot script image, so this fails loudly instead of writing something
# that looks like one but is not: the plain text is not a loadable boot.scr.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:?usage: build_uboot_selector.sh <out.img>}"
MKIMAGE="${MKIMAGE:-$(command -v mkimage || true)}"

if [ -z "$MKIMAGE" ] || [ ! -x "$MKIMAGE" ]; then
  echo "build_uboot_selector: mkimage not found (install u-boot-tools, or set MKIMAGE)" >&2
  exit 1
fi

"$MKIMAGE" -A x86 -O linux -T script -C none \
  -n "Rollback Relay A/B slot selector" \
  -d "$ROOT/boot/uboot/boot.cmd" "$OUT" >/dev/null

echo "built $OUT ($(stat -c%s "$OUT") bytes)" >&2
