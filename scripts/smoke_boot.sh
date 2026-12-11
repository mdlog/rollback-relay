#!/usr/bin/env bash
# smoke_boot.sh - boot the QNX target image in QEMU and assert the serial
# evidence for the A/B boot baseline.
#
# The boot disk is a persistent raw image built by build_boot_disk.sh. The
# slot decision is made by stage1 reading slot.cfg from that disk - the QEMU
# command line never carries a slot argument.
#
# Usage: scripts/smoke_boot.sh <serial.log> <slot_b_ok>
# Exit:  0 when the serial log shows 'Booting slot A' and 'relayd: ready'
#
# The disk is persistent across boots: set ROLLBACK_RELAY_REBUILD_DISK=0 with
# ROLLBACK_RELAY_DISK pointing at an existing image to reboot the same disk.
# In that mode slot.cfg is rewritten on the disk (scripts/set_slot_cfg.sh)
# before booting, which is exactly what an A/B update does on a real device.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERIAL="${1:?usage: smoke_boot.sh <serial.log> <slot_b_ok>}"
SLOT_B_OK="${2:-0}"
DISK="${ROLLBACK_RELAY_DISK:-$ROOT/build/boot-disk.img}"
QEMU="${QEMU_SYSTEM_X86_64:-qemu-system-x86_64}"
BOOT_TIMEOUT="${BOOT_TIMEOUT:-20}"
REBUILD_DISK="${ROLLBACK_RELAY_REBUILD_DISK:-1}"

mkdir -p "$(dirname "$SERIAL")" "$(dirname "$DISK")"

# The disk is persistent: rebuild it only when it is missing or the caller
# asked for it. Otherwise rewrite slot.cfg in place and reboot it.
if [ "$REBUILD_DISK" = "1" ] || [ ! -f "$DISK" ]; then
  bash "$ROOT/scripts/build_boot_disk.sh" "$DISK" "$SLOT_B_OK" 1>&2
else
  bash "$ROOT/scripts/set_slot_cfg.sh" "$DISK" "$SLOT_B_OK" 1>&2
fi

"$QEMU" \
  -drive "file=$DISK,format=raw,if=ide" \
  -display none -serial "file:$SERIAL" -monitor none -no-reboot \
  -device isa-debug-exit,iobase=0xf4,iosize=0x04 \
  &
QEMU_PID=$!
stop_qemu() {
  kill "$QEMU_PID" 2>/dev/null || true
  wait "$QEMU_PID" 2>/dev/null || true
}
trap stop_qemu EXIT

# Wait for relayd readiness, then stop the VM. The VM is always stopped: a
# guest that never becomes ready must fail the smoke test, not hang it.
deadline=$(( $(date +%s) + BOOT_TIMEOUT ))
while ! grep -q 'relayd: ready' "$SERIAL" 2>/dev/null; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "smoke_boot: timed out waiting for 'relayd: ready'" >&2
    break
  fi
  if ! kill -0 "$QEMU_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
done
stop_qemu
trap - EXIT

# slot_b_ok=0 selects slot A, slot_b_ok=1 selects slot B (see stage1.S).
if [ "$SLOT_B_OK" = "0" ]; then EXPECTED_SLOT=A; else EXPECTED_SLOT=B; fi

status=0
if ! grep -q "Booting slot $EXPECTED_SLOT" "$SERIAL"; then
  echo "smoke_boot: serial is missing 'Booting slot $EXPECTED_SLOT'" >&2
  status=1
fi
if ! grep -q 'relayd: ready' "$SERIAL"; then
  echo "smoke_boot: serial is missing 'relayd: ready'" >&2
  status=1
fi
if [ "$status" -ne 0 ]; then
  echo "smoke_boot: serial log follows" >&2
  od -c "$SERIAL" >&2 || true
fi
exit "$status"
