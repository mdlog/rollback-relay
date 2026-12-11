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

## Commands

```sh
npm install
npx vitest run test/boot     # acceptance: boot QEMU, assert the serial log
```

Scripts:

- `scripts/smoke_boot.sh <serial.log> <slot_b_ok>` - build the disk, boot QEMU,
  wait for `relayd: ready`, assert `Booting slot A|B` and `relayd: ready`.
- `scripts/build_boot_disk.sh <out.img> [slot_b_ok]` - assemble the boot disk.
- `scripts/build_slot_image.sh <out.bin>` - build one slot image.

Requirements: `qemu-system-x86_64`, `gcc`, `as`, `ld`, `python3`, Node 20+.
