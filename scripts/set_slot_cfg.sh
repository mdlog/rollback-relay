#!/usr/bin/env bash
# set_slot_cfg.sh - rewrite slot.cfg (LBA 1) in place on an existing boot
# disk, so a reboot of the same persistent disk sees new slot metadata.
#
# This is what a device does between boots: the A/B metadata changes on disk,
# the next boot re-reads it. Nothing on the QEMU command line changes.
#
# Usage: scripts/set_slot_cfg.sh <disk.img> <slot_b_ok>
#   slot_b_ok  0 or 1
set -euo pipefail

DISK="${1:?usage: set_slot_cfg.sh <disk.img> <slot_b_ok>}"
SLOT_B_OK="${2:?usage: set_slot_cfg.sh <disk.img> <slot_b_ok>}"

case "$SLOT_B_OK" in
  0|1) ;;
  *) echo "set_slot_cfg: slot_b_ok must be 0 or 1, got '$SLOT_B_OK'" >&2; exit 1 ;;
esac

if [ ! -f "$DISK" ]; then
  echo "set_slot_cfg: no such disk image: $DISK" >&2
  exit 1
fi

python3 - "$DISK" "$SLOT_B_OK" <<'PY'
import os, sys

disk, ok = sys.argv[1], sys.argv[2]
cfg = (f"slot_a_ok=1\nslot_b_ok={ok}\nactive_slot=A\n"
       "boot_count_a=1\nboot_count_b=0\nlast_boot_result=ok\n").encode()
cfg += b"\0" * (512 - len(cfg))

with open(disk, "r+b") as f:
    f.seek(512)  # LBA 1
    f.write(cfg)
    f.flush()
    os.fsync(f.fileno())
PY

echo "set_slot_cfg: $DISK slot_b_ok=$SLOT_B_OK" >&2
