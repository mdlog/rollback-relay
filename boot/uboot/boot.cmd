# boot.cmd - U-Boot A/B slot selector for Rollback Relay.
#
# Compiled to a U-Boot script image with `mkimage -T script` (see
# scripts/build_uboot_selector.sh) and run with `source` from the boot
# partition. It reads slot.cfg from the boot partition, decides the slot and
# prints 'Booting slot A' / 'Booting slot B' before loading QNX from that slot.
#
# The slot is never taken from the U-Boot environment, an extlinux entry or
# the QEMU command line: the on-disk slot.cfg is the only input.

setenv slot_cfg_file slot.cfg
setenv slot_cfg_loaded 0

if test -e ${devtype} ${devnum}:${distro_bootpart} ${slot_cfg_file}; then
  load ${devtype} ${devnum}:${distro_bootpart} ${loadaddr} ${slot_cfg_file}
  setexpr slot_cfg_len ${filesize} - 1
  fdt addr ${loadaddr}
  fdt size ${slot_cfg_len}
  env import -t ${loadaddr} ${filesize}
  setenv slot_cfg_loaded 1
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
