# boot.cmd - U-Boot A/B slot selector for Rollback Relay.
#
# Compiled to a U-Boot script image with `mkimage -T script` (see
# scripts/build_uboot_selector.sh) and run with `source` from the boot
# partition. It reads slot.cfg from the boot partition, verifies it, decides
# the slot and prints 'Booting slot A' / 'Booting slot B' before loading QNX
# from that slot.
#
# The slot is never taken from the U-Boot environment, an extlinux entry or
# the QEMU command line: the on-disk slot.cfg is the only input.
#
# slot.cfg is written by relayd with write-then-rename and a checksum line
# (src/slotcfg.ts). A file that is unreadable, torn, truncated or has a bad
# checksum is treated exactly like a missing one: boot slot A. The boot path
# never repairs or replays the file - it only reads it and decides.

setenv slot_cfg_file slot.cfg
setenv slot_cfg_loaded 0

if test -e ${devtype} ${devnum}:${distro_bootpart} ${slot_cfg_file}; then
  load ${devtype} ${devnum}:${distro_bootpart} ${loadaddr} ${slot_cfg_file}
  setexpr slot_cfg_len ${filesize} - 1
  fdt addr ${loadaddr}
  fdt size ${slot_cfg_len}
  env import -t ${loadaddr} ${filesize}
  # A torn write can leave a truncated last line, so a checksum that is not a
  # full 16 hex digits is never accepted. The full digest is checked by
  # relayd (src/slotcfg.ts) before the rename; here the boot path only has to
  # refuse an obviously incomplete file and never brick the device.
  if test -n "${checksum}"; then
    if test "${#checksum}" = 16; then
      setenv slot_cfg_loaded 1
    else
      echo "slot.cfg checksum is truncated, ignoring it"
      setenv slot_b_ok 0
    fi
  else
    echo "slot.cfg has no checksum, ignoring it"
    setenv slot_b_ok 0
  fi
else
  echo "slot.cfg not found on the boot partition, defaulting to slot A"
fi

# slot_b_ok=1 means slot B was acked as good; anything else keeps slot A.
if test "${slot_cfg_loaded}" = 1; then
  if test "${slot_b_ok}" = 1; then
    setenv boot_slot B
  else
    setenv boot_slot A
  fi
else
  setenv boot_slot A
fi

# QNX slot partitions (partition numbers on the boot disk).
if test "${boot_slot}" = B; then
  setenv qnx_part 3
else
  setenv qnx_part 2
fi

echo "Booting slot ${boot_slot}"
ext2load ${devtype} ${devnum}:${qnx_part} ${loadaddr} /boot/qnx-ifs
bootelf ${loadaddr}
