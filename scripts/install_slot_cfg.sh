#!/usr/bin/env bash
# install_slot_cfg.sh - copy a device's slot.cfg onto the boot disk (LBA 1).
#
# This is the device's own metadata moving from the running system to the
# boot partition, exactly what the write-then-rename store (src/slotcfg.ts)
# leaves behind. Nothing is repaired or reformatted: the bytes are copied as
# they are, so a torn file stays torn and the boot path still has to cope.
#
# Usage: scripts/install_slot_cfg.sh <disk.img> <slot.cfg>
set -euo pipefail

DISK="${1:?usage: install_slot_cfg.sh <disk.img> <slot.cfg>}"
SRC="${2:?usage: install_slot_cfg.sh <disk.img> <slot.cfg>}"

if [ ! -f "$DISK" ]; then
  echo "install_slot_cfg: no such disk image: $DISK" >&2
  exit 1
fi
if [ ! -f "$SRC" ]; then
  echo "install_slot_cfg: no such slot.cfg: $SRC" >&2
  exit 1
fi

python3 - "$DISK" "$SRC" <<'PY'
import os, sys

disk, src = sys.argv[1], sys.argv[2]
with open(src, "rb") as f:
    data = f.read(511)
# One sector, NUL padded: the boot path reads exactly LBA 1.
data += b"\0" * (512 - len(data))

with open(disk, "r+b") as f:
    f.seek(512)  # LBA 1
    f.write(data)
    f.flush()
    os.fsync(f.fileno())
PY

echo "install_slot_cfg: $SRC -> $DISK (LBA 1)" >&2
