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

**The QEMU guest is not QNX.** `boot/target.c` is a 16-bit freestanding fixture
that prints a QNX-style banner; the QNX 8.0 SDP is not installed on this
machine, so `target/qnx/aa.build` (the real SDP recipe for the same source)
cannot be built here. `stage1.S` is a stand-in for the U-Boot selector, and
U-Boot itself is not executed on the QEMU path: `boot/uboot/boot.cmd` is
exercised by a test interpreter of the U-Boot command subset it uses
(`test/helpers/uboot-script.ts`). `mkimage` is not installed either, so
`scripts/build_uboot_selector.sh` fails loudly instead of pretending to
produce a U-Boot script image.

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

## Durable slot.cfg (S3)

`src/slotcfg.ts` is the metadata store that writes `slot.cfg`:

- every write goes to `slot.cfg.tmp`, is `fsync`ed, then `rename`d over
  `slot.cfg`, followed by a directory `fsync` - a power cut leaves either the
  old complete file or the new complete file, never a half-written one;
- the file ends with `checksum=<16 hex>` (first 16 hex digits of the SHA-256
  of the payload), so a torn or truncated file is detected on read;
- a reader that finds no checksum, a bad checksum or garbage falls back to the
  safe default: slot A.

`boot/uboot/boot.cmd` applies the same rule on the boot path: a `slot.cfg`
without a checksum line is ignored (`slot_b_ok` forced to 0) and U-Boot prints
`Booting slot A`. Nothing repairs the file at boot - the stale `slot.cfg.tmp`
from an interrupted write is simply unlinked.

The 512-byte boot sector (`boot/stage1.S`) checks slot.cfg **structurally**:
a key only counts at the start of its line, `slot_b_ok=1` must appear exactly
once, and the last non-empty line must be `checksum=<16 hex>`. A torn write
loses the tail of the file - the checksum line - so a torn slot.cfg never
selects B. It does not recompute the SHA-256: that is done by `src/slotcfg.ts`
on the device before the rename (and the U-Boot script only checks that a
checksum line is present). Neither is a full digest check in the bootloader;
the digest is the device's check.

The power-loss test (`test/slotcfg`) rewrites `slot.cfg` in a child process
and SIGKILLs it 100 times at random points, then verifies the checksum on
"restart" and asserts U-Boot boots A on every torn/unreadable result.

## relayd PPS resource manager (S4)

`src/relayd.ts` is the update daemon and `src/pps.ts` is the PPS object it
serves at `/pps/relay/update`:

- the object exposes `state`, `bytes_written`, `signature_status` and `slot`
  as attributes - reading one is reading one attribute file, exactly as on a
  QNX target (the local implementation keeps them in memory; the QNX build
  swaps in the resource-manager implementation behind the same API);
- a write to the object (`manifest=...`, `payload=...`) drives the state
  machine `idle -> writing -> verifying -> ready`, publishing only changed
  attributes and logging every transition as `relayd: state <from> -> <to>`.
  The manifest is verified while the update is still `writing`, so every
  `bytes_written` progress delta is published as `writing`; `verifying` is the
  post-write re-read and re-hash of the slot, entered only after the image is
  completely written. A power cut mid-write therefore leaves `writing` on
  disk, never `verifying`;
- `bytes_written` tracks the payload size, `signature_status` goes
  `NONE -> PENDING -> PASS` (the real SHA-256 + ed25519 verdict arrives in S5),
  and a write missing `manifest` or `payload` ends in `rejected`.

## Manifest verification (S5)

`src/manifest.ts` is the verifier both `relayd` and the `relay` CLI use:

- a manifest is `{version, slot, image_hash, ed25519_signature, signer_key_id,
  timestamp}`; parsing is strict (unknown or missing fields, a non
  `sha256:<64 hex>` hash, a signature that is not 64 base64 bytes, a bad
  timestamp or key id are all rejected);
- `image_hash` is the SHA-256 of the payload image, `signer_key_id` is the
  first 16 hex digits of the SHA-256 of the signer's SPKI public key, and the
  ed25519 signature covers the canonical bytes: every field except the
  signature, sorted by name, JSON without whitespace;
- verification is fail-closed and ordered: parse -> pinned key lookup ->
  signature -> payload hash. There is no partially accepted manifest.

`keys/signer.pub` is the checked-in **dev** ed25519 public key (the private
half is deliberately not in the repo; production would use an HSM - an
explicit non-goal). `manifests/` holds the deterministic fixtures:
`good.json` (PASS), `tampered-hash.json` and `bad-signature.json` (both
rejected), plus `slot_b.img`, the payload they describe.

In `relayd`, a rejected manifest prints `attestation mismatch`, publishes
`signature_status=FAIL`, ends in state `rejected`, and clears `slot_b_ok`
(never leaves a bootable B behind). A verified manifest publishes
`signature_status=PASS` and moves to `ready`; slot B is only marked bootable
after the full write is re-verified (S6).

The `relay` CLI (`src/cli.ts`, entry point `bin/relay`) runs the same
verifier on the host: `relay verify --manifest <m> --payload <p>` exits 0 on
PASS, 1 on FAIL with `attestation mismatch`, 2 on usage errors; `relay push`
writes to `/pps/relay/update` through an in-process relayd and prints every
`bytes_written` progress line; `relay sign` signs with a private key file you
manage; `relay status` prints `slot.cfg` (active slot, manifest hash,
signature status, boot counts, update state and the last rollback reason).
A non-final `update_state` (`writing`, `verifying`) is reported as
`incomplete_write` - the update did not finish - and `boot_info` names the
slot the boot path would pick from the same flags (B only when acked and under
its boot limit), which is not always `active_slot`.

`bin/relay` is a bash shim: it runs the TypeScript sources through the local
vite-node (`bin/relay.ts` is the entry), because plain `node` cannot import
`.ts` on every supported Node version. On a QNX target the CLI is compiled
ahead of time.

`relay attest --fleet <dir> [--json]` reads one AttestationRecord per device
(`<device_id>.json`) plus `rollback.log` and prints the fleet report as
Markdown (default) or JSON. Exit codes: 0 every record PASS, 1 any FAIL (or
no records), 2 usage error. A record is PASS only when its signature
verified, its update finished `ready` and the device is not running the
unproven candidate; records captured from saved runs carry `source: replay`
and are labeled as such in both outputs. A record whose device just rolled
back off a slot carries `rolled_back_from`, so a PASS right after a rollback
still shows why the candidate is not running. The fixtures in
`test/fixtures/attestations/` are the labeled captures (all-pass,
bad-signature, incomplete-write).

## Power-fail harness (S7)

`test/helpers/powerfail.ts` cuts the power of a running update at 0, 50 and
90 % of the slot B write and restarts the device:

- the device is a writer process (`powerfail-writer.ts`) running relayd on a
  disk-backed `slot.cfg` and slot B; the power cut is a `SIGKILL` - no
  cleanup, no flush, no chance to finish;
- the harness polls the progress journal and the durable `slot.cfg` copy and
  kills at the first byte count at or past the target, then waits for the
  process to exit before reading the disk;
- the write of a 4 KiB image finishes in milliseconds, so a cut can land
  late: each attempt is retried on a slower device (a pause before every
  chunk) until the target is actually hit, and every attempt is kept;
- restart is the same persistent QEMU disk: the `slot.cfg` the cut left
  behind is installed on the disk unchanged and the disk is booted - the
  expected banner is *derived* from that slot.cfg, never forced. The serial
  log plus a `status-N.log` (the real `relay status` CLI output, the
  restarted relayd's PPS status, `slot.cfg` lines, serial) are kept per
  attempt.

Each accepted attempt asserts `Booting slot A` on serial (because the ack was
really gone), relay status `incomplete_write` from the restarted relayd,
`slot_b_ok=0`, and a `slot.cfg` that still verifies - no manual fsck and no
reflash. relayd persists `update_state`, `bytes_written` and
`signature_status` to `slot.cfg` (`persistProgress`), so a device that starts
with a non-final `update_state` reports `incomplete_write` instead of
pretending the update never happened.

The device is the writer process on the host (relayd, a disk-backed slot and
slot.cfg), not the QEMU guest: the power cut is a SIGKILL of that process,
and the QEMU boot is the *restart* that proves what the persisted metadata
selects. The image is 4 KiB and the writer is slowed on purpose so the cut
can land on an exact byte count; the retry loop above is the honest part of
that.

## The demo (S10)

`src/demo.ts` scripts the 7-step demo end to end; `scripts/demo.ts` plays it:

```sh
npx vite-node scripts/demo.ts                 # live: every step on QEMU, artifacts in demo/out
npx vite-node scripts/demo.ts --mode fallback # every step from its recording (no QEMU)
npx vite-node scripts/demo.ts --capture 1,2,3 # play live and save the fallback recordings
```

The seven steps: boot A with the signed manifest accepted, push the good
manifest to B over PPS with `bytes_written` progress, cut the power at 50 %
of the B write and boot A with `incomplete_write`, reject a bad-signature
manifest and stay on A, boot the verified B while relayd is beating,
roll back after exactly 3 missed heartbeats, then attest the fleet. One run
takes a few seconds (the budget is 90 s) and writes `serial.log`, `demo.md`
and `demo.json`.

Each step has a **fallback recording** in `demo/fallbacks/<step>.json`,
captured from a real passing run and labeled `source: fallback`. If a live
step fails at the venue, its recording is played instead and labeled as such
in the artifact - a replay is never presented as a live step. `--capture`
only ever saves a real capture: a failing step aborts the capture.

**The limitations, stated up front** (they are in every artifact, see
`DEMO_LIMITATIONS`):

- the QEMU guest is **not QNX**: it is the 16-bit fixture in `boot/target.c`
  that prints a QNX-style banner, and U-Boot is not executed on the QEMU path;
- there is **one live QEMU device**, so the fleet attestation has exactly one
  live record; the bad-signature and incomplete-write records are replay
  captures labeled `source: replay` in both the Markdown and the JSON;
- the report is a CLI, not a fleet server or dashboard;
- the signer is a per-run dev ed25519 key (the checked-in `keys/signer.pub` has
  no private half; step 1 accepts the checked-in `manifests/good.json` with
  it); production would use an HSM;
- HAM is the supervisor in `src/ham.ts` on a fake clock, not the QNX HAM
  process, and the boot chain is the local QEMU fixture, not Raspberry Pi
  hardware.

Every beat drives a real module or the real CLI: the console lines showing
`relay push`, `relay status`, `relay rollback` and `relay attest` are the
actual output of `bin/relay` run through vite-node - including the HAM
rollback in step 6, which is the CLI, not a string. Boots are never pre-forced:
the demo installs the device's slot.cfg on the disk and the expected banner is
derived from it with the boot rule. The heartbeat in step 5 is relayd's real
1 s heartbeat (the demo measures the spacing), and HAM in step 6 is wired to
that same beat: relayd's `onHeartbeat` is HAM's `beat()`, the heartbeat is
stopped, and the watchdog is ticked once per period until exactly 3 misses
trigger the rollback.

The serial artifact keeps both kinds of evidence: the boot log and, after a
`--- console ---` marker, the console lines of the beat (relayd's own log,
HAM's `misses=1/3..3/3`, the rollback event, the attest report). A beat with a
serial log never loses its console.

The demo is the real slice of the product: it drives relayd and its PPS
object, the manifest verifier, HAM, the slot state store and the attestation
report. It imports no mock-data module - `findMockDataImports` scans the
source trees for `mock-data` imports and the demo test asserts there are
none.

## Commands

```sh
npm install
npx vitest run test/boot           # boot baseline
npx vitest run test/slot-selector  # acceptance: A/B selector gate
npx vitest run test/slotcfg       # acceptance: durable slot.cfg + power loss
npx vitest run test/pps           # acceptance: relayd PPS object + state machine
npx vitest run test/manifest     # acceptance: SHA-256 + ed25519 verifier
npx vitest run test/power-fail   # acceptance: power cut at 0/50/90 %, restart
npx vitest run test/cli         # acceptance: status/rollback/attest + p95 benchmark
npx vitest run test/demo        # acceptance: the 7-step demo, fallbacks, no mock data
npx vitest run                  # everything
```

Scripts:

- `scripts/smoke_boot.sh <serial.log> <expected_slot>` - build (or reuse) the
  disk, boot QEMU, wait for `relayd: ready`, assert `Booting slot <expected>`
  and `relayd: ready`. The expected slot is an assertion of what the disk's
  slot.cfg selects, never a write: with `ROLLBACK_RELAY_REBUILD_DISK=0` the
  disk is rebooted exactly as it is.
- `scripts/build_boot_disk.sh <out.img> [slot_b_ok]` - assemble the boot disk
  (slot.cfg with a checksum line, as relayd writes it).
- `scripts/install_slot_cfg.sh <disk.img> <slot.cfg>` - copy a device's
  slot.cfg onto LBA 1, unchanged (this is what a reboot of the demo does).
- `scripts/set_slot_cfg.sh <disk.img> <slot_b_ok>` - change one flag on an
  existing disk. A scenario setup tool, not part of the boot path.
- `scripts/build_slot_image.sh <out.bin>` - build one slot image.
- `scripts/build_uboot_selector.sh <out.img>` - compile `boot/uboot/boot.cmd`
  to a U-Boot script image with `mkimage` (fails when it is not installed).

Requirements: `qemu-system-x86_64`, `gcc`, `as`, `ld`, `python3`, Node 20+
(optional: `mkimage` from u-boot-tools for the U-Boot script image).
