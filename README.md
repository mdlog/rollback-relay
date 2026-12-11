# Rollback Relay

Signed A/B OTA with automatic rollback and a one-command fleet attestation
report for QNX devices.

Target: QNX 8.0 (QNX SDP 8.0) under QEMU, x86_64 guest.

## Boot baseline (S1)

QEMU boots a persistent raw A/B disk:

| LBA | Contents |
|-----|----------|
| 0 | `stage1` boot sector - the A/B selector |
| 1 | `slot.cfg` (`key=value`, NUL padded) |
| 2..33 | slot A image |
| 34..65 | slot B image |

`stage1.S` reads `slot.cfg` from the disk and prints `Booting slot A` or
`Booting slot B`; it loads that slot's image and jumps to it with the chosen
slot in `BX`. **The slot is never a QEMU launcher argument** - the QEMU command
line only names the disk.

The slot image (`boot/target.c`) stands in for the QNX startup + `relayd` boot:
it prints the QNX boot banner, the slot it was loaded as, and `relayd: ready`,
then exits QEMU through the test-exit device.

`boot/` is a local boot-chain fixture. `stage1.S` is the U-Boot selector's
stand-in; `target/qnx/aa.build` is the QNX 8.0 SDP target recipe for the same
slot image source (the SDP is not installed on this machine).

## Slot selector (S2)

`boot/uboot/boot.cmd` is the U-Boot A/B selector: it loads `slot.cfg` from the
boot partition, imports it into the U-Boot environment and prints
`Booting slot A` or `Booting slot B` before loading QNX from that slot's
partition. `slot_b_ok=1` selects B; anything else (or a missing `slot.cfg`)
stays on A. The slot never comes from a U-Boot variable that was not read
from disk, nor from the QEMU command line.

The QEMU-side fixture (`boot/stage1.S`) implements the same rule, so the whole
chain is testable locally: `test/slot-selector` boots a persistent disk, flips
`slot_b_ok` on the disk between reboots, and asserts the banner flips with it
while the QEMU argv stays identical.

## Commands

```sh
npm install
npx vitest run test/boot           # boot baseline
npx vitest run test/slot-selector  # acceptance: A/B selector gate
```

Scripts:

- `scripts/smoke_boot.sh <serial.log> <slot_b_ok>` - build (or reuse) the disk,
  boot QEMU, wait for `relayd: ready`, assert `Booting slot A|B` and
  `relayd: ready`. With `ROLLBACK_RELAY_REBUILD_DISK=0` it reboots an existing
  disk image after rewriting `slot.cfg` in place.
- `scripts/build_boot_disk.sh <out.img> [slot_b_ok]` - assemble the boot disk.
- `scripts/set_slot_cfg.sh <disk.img> <slot_b_ok>` - rewrite `slot.cfg` (LBA 1)
  on an existing disk, as an A/B update does on a device.
- `scripts/build_slot_image.sh <out.bin>` - build one slot image.
- `scripts/build_uboot_selector.sh <out.img>` - compile `boot/uboot/boot.cmd`
  to a U-Boot script image with `mkimage`.

Requirements: `qemu-system-x86_64`, `gcc`, `as`, `ld`, `python3`, Node 20+.
