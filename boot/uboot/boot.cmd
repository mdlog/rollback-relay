# boot.cmd - U-Boot A/B slot selector for Rollback Relay.
#
# Compiled to a U-Boot script image with `mkimage -T script` (see
# scripts/build_uboot_selector.sh) and run with `source` from the boot
# partition. It reads slot.cfg from the boot partition, decides the slot and
# prints 'Booting slot A' / 'Booting slot B' before loading QNX from it.
#
# The slot is never taken from the U-Boot environment, an extlinux entry or
# the QEMU command line: the on-disk slot.cfg is the only input.
#
# Only hush-builtin commands are used here (test, setenv, echo, load,
# env import): no ${#var} length expansion (not hush), no `fdt` on slot.cfg
# (it is not a device tree) and no busybox applets. That keeps the script
# runnable on any U-Boot build.
#
# What this script can and cannot verify: env import -t stops at the first
# line that is not key=value, so a torn last line is dropped instead of
# imported. The checksum is the BOOT-SECTOR check (boot/stage1.S verifies it
# on the QEMU target); here a slot.cfg without a checksum line is not
# trusted, and slot_b_ok is forced to 0 unless the file carries one.
#
# U-Boot is the only thing that selects the boot slot. HAM supervises relayd
# and, on a health timeout, runs `relay rollback` - which only clears the
# candidate's ok flag in this file. The rollback is visible here as
# slot_b_ok=0 and rollback_reason=<reason>, and U-Boot then boots A.

setenv slot_cfg_file slot.cfg
setenv slot_b_ok 0

if test -e ${devtype} ${devnum}:${distro_bootpart} ${slot_cfg_file}; then
  load ${devtype} ${devnum}:${distro_bootpart} ${loadaddr} ${slot_cfg_file}
  env import -t ${loadaddr} ${filesize}
  # env import -t stops at the first line that is not key=value, so a torn
  # last line arrives here dropped rather than half-imported. A file that
  # still carries a checksum line is structurally complete; the full digest
  # is checked on the device (src/slotcfg.ts) and in the boot sector.
  if test -n "${checksum}"; then
    if test "${checksum}" = "0000000000000000"; then
      echo "slot.cfg checksum is an all-zero placeholder, ignoring it"
      setenv slot_b_ok 0
    else
      echo "slot.cfg checksum=${checksum} (structure ok; full digest checked on the device)"
    fi
  else
    echo "slot.cfg has no checksum, ignoring it"
    setenv slot_b_ok 0
  fi
else
  echo "slot.cfg not found on the boot partition, defaulting to slot A"
fi

# A slot that has been booted MAX_SLOT_BOOTS (3) times is given up on. The
# counter grows by exactly one per boot of the slot, so equality with 3 is the
# complete bound - no numeric comparison is needed. This only changes the
# U-Boot environment for this boot: slot.cfg on disk is not rewritten here.
if test "${slot_b_ok}" = 1; then
  if test "${boot_count_b}" = 3; then
    echo "slot B reached its boot limit (boot_count_b=3), falling back to slot A"
    setenv slot_b_ok 0
  fi
fi

# slot_b_ok=1 means slot B was acked as good; anything else keeps slot A.
if test "${slot_b_ok}" = 1; then
  setenv boot_slot B
else
  setenv boot_slot A
fi

# Boot metadata on the serial console: the slot that was picked, its boot
# count and, after a rollback, why the previous slot was abandoned.
echo "slot metadata: active_slot=${active_slot} boot_count_a=${boot_count_a} boot_count_b=${boot_count_b} rollback_reason=${rollback_reason}"

# QNX slot partitions (partition numbers on the boot disk).
if test "${boot_slot}" = B; then
  setenv qnx_part 3
else
  setenv qnx_part 2
fi

echo "Booting slot ${boot_slot}"
ext2load ${devtype} ${devnum}:${qnx_part} ${loadaddr} /boot/qnx-ifs
bootelf ${loadaddr}
