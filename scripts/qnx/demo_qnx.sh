#!/usr/bin/env bash
# demo_qnx.sh - the Rollback Relay demo on a real QNX 8.0 target (QEMU VM).
#
#   scripts/qnx/demo_qnx.sh [--no-build] [--out demo/qnx-out]
#
# From a factory-new device (fresh disk every run):
#   1. QNX 8.0 boots; slotsel picks slot A; firmware 1.0.0 runs under HAM
#   2. a tampered manifest is pushed: relayd rejects it (attestation mismatch)
#   3. a signed update is pushed: streamed into slot B, re-verified, acked
#   4. the device reboots into slot B (firmware 2.0.0-bad)
#   5. the firmware stops heartbeating: HAM runs `relay rollback`, the device
#      reboots by itself
#   6. slotsel boots slot A again; firmware 1.0.0 is healthy
#   7. the device's attestation record is pulled and the fleet report is built
#
# Every step is checked against the serial console or the device's own
# output; the script exits 1 on the first step that does not hold.
# Artifacts: console.log, attestation JSON, fleet report, step timings.
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
vm="$root/qnx/build/vm"
ota="$root/qnx/build/ota"
log="$vm/console.log"
run="$root/scripts/qnx/run_vm.sh"
out="$root/demo/qnx-out"
build=1
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) build=0 ;;
    --out) out="$2"; shift ;;
  esac
  shift
done
mkdir -p "$out"
# Only this script's own artifacts, never anything else under --out.
rm -rf "$out/fleet" "$out"/*.txt "$out"/*.log "$out"/*.md "$out"/*.json

t0=$(date +%s%N)
ms() { echo $(( ($(date +%s%N) - t0) / 1000000 )); }
step=0
fail() {
  echo "step $step FAIL: $1" | tee -a "$out/steps.txt"
  cp "$log" "$out/console.log" 2> /dev/null
  bash "$run" stop > /dev/null
  exit 1
}
pass() {
  echo "step $step PASS ($(ms) ms) $1" | tee -a "$out/steps.txt"
}
# Console lines after the given line number, CRs and terminal escapes stripped.
since() { tr -d '\r' < "$log" | sed 's/\x1b\[[0-9;?]*[A-Za-z]//g' | tail -n +"$1"; }
# Wait until the console, after line $1, matches $2.
await() {
  local from=$1 pattern=$2 limit=${3:-120}
  for _ in $(seq "$limit"); do
    if since "$from" | grep -q -E "$pattern"; then
      return 0
    fi
    sleep 1
  done
  return 1
}
dev() { bash "$run" ssh "$@"; }
# Show what the operator runs and what it printed, indented under the step.
show_cmd() { echo "  $1"; }
show_out() { sed 's/^/    /' "$1"; }

echo "Rollback Relay on QNX 8.0 (QNX SDP 8.0, x86_64, QEMU/KVM)"
if [ "$build" = 1 ]; then
  echo "  build: qcc cross-compile + mkqnximage image (log: build.log)"
  bash "$root/scripts/qnx/build_vm.sh" > "$out/build.log" 2>&1 || { echo "build failed, see $out/build.log"; exit 1; }
fi
bash "$run" stop > /dev/null
cp "$vm/output/disk-qemu.factory" "$vm/output/disk-qemu"

step=1
echo "  boot: QNX VM from a factory-new disk, serial console -> console.log"
bash "$run" start > /dev/null
await 1 "fwapp 1.0.0: heartbeat 2" 120 || fail "QNX did not boot slot A"
since 1 | grep -q "^QNX relay-qnx-01 8.0.0 " || fail "no QNX 8.0 banner on the console"
since 1 | grep -q "^relay_boot: first boot, factory firmware 1.0.0 installed in slot A$" ||
  fail "the device is not factory-new (rebuild it: scripts/qnx/build_vm.sh)"
since 1 | grep -q "^Booting slot A$" || fail "slotsel did not boot slot A"
for _ in $(seq 30); do dev true 2> /dev/null && break; sleep 1; done
for f in tampered.json fwapp-v2-bad.json fwapp-v2-bad.img; do
  bash "$run" put "$ota/$f" "/data/relay/inbox/$f" || fail "cannot copy $f to the device"
done
pass "QNX 8.0 booted slot A, firmware 1.0.0 under HAM"

step=2
show_cmd "qnx# relay push --manifest tampered.json --payload fwapp-v2-bad.img"
dev 'cd /data/relay/inbox && relay push --manifest tampered.json --payload fwapp-v2-bad.img' 2>&1 | tee "$out/push-tampered.txt" | sed -u 's/^/    /'
grep -q "state=rejected signature_status=FAIL" "$out/push-tampered.txt" || fail "tampered manifest was not rejected"
grep -q "^slot_b_ok=0" "$out/push-tampered.txt" || fail "slot B left bootable after a rejection"
since 1 | grep -q "attestation mismatch" || fail "relayd did not report the mismatch"
pass "tampered manifest rejected: attestation mismatch, slot_b_ok=0"

step=3
show_cmd "qnx# relay push --manifest fwapp-v2-bad.json --payload fwapp-v2-bad.img"
dev 'cd /data/relay/inbox && relay push --manifest fwapp-v2-bad.json --payload fwapp-v2-bad.img' 2>&1 | tee "$out/push-signed.txt" | sed -u 's/^/    /'
grep -q "state=ready signature_status=PASS" "$out/push-signed.txt" || fail "signed update not applied"
grep -q "^slot_b_ok=1" "$out/push-signed.txt" || fail "slot B not acked"
steps=$(grep -c "^progress bytes_written=" "$out/push-signed.txt")
pass "signed update streamed ($steps progress steps), re-verified, slot_b_ok=1"

step=4
mark=$(( $(tr -d '\r' < "$log" | wc -l) + 1 ))
show_cmd "qnx# shutdown -S reboot"
dev '/system/bin/shutdown -S reboot' > /dev/null 2>&1
await "$mark" "fwapp 2.0.0-bad: heartbeat 1" 120 || fail "device did not boot slot B"
since "$mark" | grep -q "^Booting slot B$" || fail "slotsel did not pick slot B"
pass "rebooted into slot B, firmware 2.0.0-bad running"

step=5
await "$mark" "relay rollback: rebooting" 60 || fail "HAM did not trigger the rollback"
since "$mark" | grep -q "^rollback from_slot=B to_slot=A reason=health_timeout" || fail "no rollback record"
pass "heartbeat lost: HAM ran relay rollback (B -> A, health_timeout), device rebooting"

step=6
mark2=$(( $(since "$mark" | grep -n "relay rollback: rebooting" | head -1 | cut -d: -f1) + mark ))
await "$mark2" "fwapp 1.0.0: heartbeat 2" 120 || fail "device did not come back on slot A"
since "$mark2" | grep -q "^Booting slot A$" || fail "slotsel did not boot slot A after the rollback"
since "$mark2" | grep -q "last_boot_result=rollback:health_timeout" || fail "boot record missing the rollback"
for _ in $(seq 30); do dev true 2> /dev/null && break; sleep 1; done
pass "back on slot A: firmware 1.0.0 healthy, last_boot_result=rollback:health_timeout"

step=7
mkdir -p "$out/fleet"
show_cmd "qnx# relay attest"
dev 'relay attest' > "$out/fleet/relay-qnx-01.json" || fail "relay attest failed on the device"
show_out "$out/fleet/relay-qnx-01.json"
dev 'relay status' > "$out/status.txt"
dev 'cat /data/relay/rollback.log' > "$out/rollback.log"
(cd "$root" && bash bin/relay attest --fleet "${out#"$root"/}/fleet") > "$out/fleet-report.md" 2>&1 ||
  fail "fleet report verdict is not PASS"
show_cmd "host\$ relay attest --fleet fleet/"
grep -E '^[0-9]+ records|^\| ' "$out/fleet-report.md" | sed 's/^/    /'
grep -q '"rolled_back_from": "B"' "$out/fleet/relay-qnx-01.json" || fail "attestation does not record the rollback"
pass "attestation pulled from QNX; fleet report: $(grep -o '[0-9]* records: [0-9]* PASS, [0-9]* FAIL' "$out/fleet-report.md")"

cp "$log" "$out/console.log"
bash "$run" stop > /dev/null
echo "7 steps in $(ms) ms on QNX 8.0; artifacts in ${out#"$root"/}"
