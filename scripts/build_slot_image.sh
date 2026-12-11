#!/usr/bin/env bash
# build_slot_image.sh - build one slot image (the QNX-side startup+relayd
# stand-in) as a flat 16-bit binary at 0x1000:0.
#
# Usage: scripts/build_slot_image.sh <out.bin>
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:?usage: build_slot_image.sh <out.bin>}"

gcc -m16 -ffreestanding -fno-pic -fno-pie -fno-stack-protector \
    -fno-asynchronous-unwind-tables -Os \
    -o "$OUT" "$ROOT/boot/target.c" \
    -T "$ROOT/boot/target.ld" \
    -Wl,--build-id=none -Wl,-e,0 -Wl,--oformat=binary -nostdlib

echo "built $OUT ($(stat -c%s "$OUT") bytes)" >&2
