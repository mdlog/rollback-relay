#!/usr/bin/env bash
# set_slot_cfg.sh - change slot_b_ok (LBA 1) in place on an existing boot disk,
# so a reboot of the same persistent disk sees new slot metadata.
#
# This is a stand-in for the device changing one flag between boots. It is
# NOT part of the normal boot path: scripts/smoke_boot.sh never calls it, and
# the demo and power-fail harness install the device's own slot.cfg with
# scripts/install_slot_cfg.sh. Use it only to set up a scenario on purpose.
#
# Every other key - boot counts, active_slot, rollback_reason - is preserved.
# A checksum line, when present, is recomputed over the new payload
# (src/slotcfg.ts format).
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
import hashlib, os, sys

disk, ok = sys.argv[1], sys.argv[2]

with open(disk, "r+b") as f:
    f.seek(512)  # LBA 1
    raw = f.read(512)
    text = raw.split(b"\0")[0].decode("ascii", "replace")
    lines = [line for line in text.split("\n") if line.strip() != ""]

    if not lines:
        # No metadata yet: the safe default.
        lines = ["slot_a_ok=1", "active_slot=A", "boot_count_a=1",
                 "boot_count_b=0", "last_boot_result=ok"]

    has_checksum = any(line.startswith("checksum=") for line in lines)
    payload = [line for line in lines if not line.startswith("checksum=")]

    replaced = False
    for i, line in enumerate(payload):
        if line.startswith("slot_b_ok="):
            payload[i] = f"slot_b_ok={ok}"
            replaced = True
    if not replaced:
        payload.append(f"slot_b_ok={ok}")

    out = "".join(line + "\n" for line in payload)
    if has_checksum:
        digest = hashlib.sha256(out.encode()).hexdigest()[:16]
        out += f"checksum={digest}\n"

    data = out.encode()[:512]
    data += b"\0" * (512 - len(data))
    f.seek(512)
    f.write(data)
    f.flush()
    os.fsync(f.fileno())
PY

echo "set_slot_cfg: $DISK slot_b_ok=$SLOT_B_OK" >&2
