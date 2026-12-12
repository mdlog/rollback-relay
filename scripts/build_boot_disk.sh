#!/usr/bin/env bash
# build_boot_disk.sh - build the stage1 boot sector and the slot images, and
# assemble them into a raw A/B boot disk consumed by QEMU.
#
# Disk layout (512-byte sectors):
#   LBA 0        stage1 (A/B selector, reads slot.cfg)
#   LBA 1        slot.cfg (key=value + checksum line)
#   LBA 2..33    slot A image
#   LBA 34..65   slot B image
#
# Usage: scripts/build_boot_disk.sh <out.img> [slot_b_ok]
#   slot_b_ok  0 or 1, written into slot.cfg (default 0 -> boots slot A)
#
# Env: QNX_SLOT_A_IMAGE / QNX_SLOT_B_IMAGE override the slot images with QNX
#      target binaries (see target/qnx/aa.build).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:?usage: build_boot_disk.sh <out.img> [slot_b_ok]}"
SLOT_B_OK="${2:-0}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

SECTOR=512
SLOT_SECTORS=32

# --- stage1 boot sector -----------------------------------------------------
as --32 -o "$WORK/stage1.o" "$ROOT/boot/stage1.S"
ld -m elf_i386 -Ttext 0x7c00 --oformat binary -o "$WORK/stage1.bin" "$WORK/stage1.o"
STAGE1_SIZE=$(stat -c%s "$WORK/stage1.bin")
if [ "$STAGE1_SIZE" -ne 512 ]; then
  echo "stage1 must be exactly 512 bytes, got $STAGE1_SIZE" >&2
  exit 1
fi

# --- slot images ------------------------------------------------------------
build_slot() {
  local name="$1" out="$2"
  gcc -m16 -ffreestanding -fno-pic -fno-pie -fno-stack-protector \
      -fno-asynchronous-unwind-tables -Os \
      -o "$out" "$ROOT/boot/target.c" \
      -T "$ROOT/boot/target.ld" \
      -Wl,--build-id=none -Wl,-e,0 -Wl,--oformat=binary -nostdlib
  local size
  size=$(stat -c%s "$out")
  if [ "$size" -gt $((SLOT_SECTORS * SECTOR)) ]; then
    echo "$name image is ${size} bytes, exceeds $((SLOT_SECTORS * SECTOR))" >&2
    exit 1
  fi
  echo "built $name image: ${size} bytes" >&2
}

if [ -n "${QNX_SLOT_A_IMAGE:-}" ]; then cp "$QNX_SLOT_A_IMAGE" "$WORK/slot_a.bin"; else build_slot A "$WORK/slot_a.bin"; fi
if [ -n "${QNX_SLOT_B_IMAGE:-}" ]; then cp "$QNX_SLOT_B_IMAGE" "$WORK/slot_b.bin"; else build_slot B "$WORK/slot_b.bin"; fi

# --- assemble the disk ------------------------------------------------------
{
  cat "$WORK/stage1.bin"
  # slot.cfg: one full sector of key=value text plus the checksum line, the
  # exact format src/slotcfg.ts writes and stage1/boot.cmd verify, NUL padded.
  python3 - "$SLOT_B_OK" <<'PY'
import hashlib, sys
ok = sys.argv[1]
payload = (f"slot_a_ok=1\nslot_b_ok={ok}\nactive_slot=A\n"
           "boot_count_a=1\nboot_count_b=0\nlast_boot_result=ok\n")
cfg = (payload + "checksum=" + hashlib.sha256(payload.encode()).hexdigest()[:16] + "\n").encode()
sys.stdout.buffer.write(cfg + b"\0" * (512 - len(cfg)))
PY
  # slot A, padded to SLOT_SECTORS
  cat "$WORK/slot_a.bin"
  head -c $((SLOT_SECTORS * SECTOR)) /dev/zero | tail -c +$(($(stat -c%s "$WORK/slot_a.bin") + 1))
  # slot B, padded to SLOT_SECTORS
  cat "$WORK/slot_b.bin"
  head -c $((SLOT_SECTORS * SECTOR)) /dev/zero | tail -c +$(($(stat -c%s "$WORK/slot_b.bin") + 1))
} > "$OUT"

echo "wrote $OUT ($(stat -c%s "$OUT") bytes, slot_b_ok=$SLOT_B_OK)" >&2
