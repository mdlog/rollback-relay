#!/usr/bin/env bash
# smoke_boot.sh - boot the QNX target image in QEMU and assert the serial
# evidence for the A/B boot baseline.
#
# The boot disk is a persistent raw image built by build_boot_disk.sh. The
# slot decision is made by stage1 reading slot.cfg from that disk - the QEMU
# command line never carries a slot argument.
#
# Usage: scripts/smoke_boot.sh <serial.log> <expected_slot A|B|0|1>
# Exit:  0 when the serial log shows 'Booting slot <expected>' and 'relayd: ready'
#
# The expected slot is what the caller expects the DISK's slot.cfg to select;
# it is 0/1 (slot_b_ok) or A/B. It is an assertion, never a write: this script
# does not touch slot.cfg on an existing disk.
#
# The disk is persistent across boots: set
#   ROLLBACK_RELAY_REBUILD_DISK=1   rebuild the disk first (default)
#   ROLLBACK_RELAY_REBUILD_DISK=0   reboot ROLLBACK_RELAY_DISK unchanged
# With 0, the slot.cfg on the disk is exactly what the caller installed
# (scripts/install_slot_cfg.sh) or what a device left behind - so the boot
# slot is decided by the boot path, not by this script.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERIAL="${1:?usage: smoke_boot.sh <serial.log> <expected_slot A|B|0|1>}"
EXPECTED="${2:-0}"
case "$EXPECTED" in
  0|A|a) EXPECTED_SLOT=A ;;
  1|B|b) EXPECTED_SLOT=B ;;
  *) echo "smoke_boot: expected slot must be A, B, 0 or 1, got '$EXPECTED'" >&2; exit 2 ;;
esac
DISK="${ROLLBACK_RELAY_DISK:-$ROOT/build/boot-disk.img}"
QEMU="${QEMU_SYSTEM_X86_64:-qemu-system-x86_64}"
BOOT_TIMEOUT="${BOOT_TIMEOUT:-20}"
REBUILD_DISK="${ROLLBACK_RELAY_REBUILD_DISK:-1}"

mkdir -p "$(dirname "$SERIAL")" "$(dirname "$DISK")"

# The disk is persistent: rebuild it only when it is missing or the caller
# asked for it. A reboot never rewrites slot.cfg - the boot path must decide
# from what is on the disk.
if [ "$REBUILD_DISK" = "1" ] || [ ! -f "$DISK" ]; then
  bash "$ROOT/scripts/build_boot_disk.sh" "$DISK" "$([ "$EXPECTED_SLOT" = B ] && echo 1 || echo 0)" 1>&2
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
