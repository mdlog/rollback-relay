import { describe, expect, it } from 'vitest';
import { bootQemu, bootSession, qemuArgsFor } from '../helpers/boot';

/**
 * S2 - U-Boot slot.cfg selector gate (the kill-switch gate).
 *
 * The selector reads slot.cfg from the boot partition and picks A or B before
 * loading QNX. The slot must come from that on-disk file only - never from the
 * QEMU launcher command line.
 */
describe('slot selector: slot.cfg decides the boot slot', () => {
  it('boots slot B when slot.cfg says slot_b_ok=1', () => {
    const { serial } = bootQemu(1);

    expect(serial).toContain('Booting slot B');
    expect(serial).not.toContain('Booting slot A');
  });

  it('boots slot A when slot.cfg says slot_b_ok=0', () => {
    const { serial } = bootQemu(0);

    expect(serial).toContain('Booting slot A');
    expect(serial).not.toContain('Booting slot B');
  });

  it('re-reads slot.cfg on every reboot of the same disk', () => {
    const session = bootSession();

    const first = session.reboot(1);
    expect(first.serial).toContain('Booting slot B');

    // Same disk image, same QEMU command line - only slot.cfg changed.
    const second = session.reboot(0);
    expect(second.serial).toContain('Booting slot A');
    expect(second.serial).not.toContain('Booting slot B');

    const third = session.reboot(1);
    expect(third.serial).toContain('Booting slot B');

    expect(first.qemuArgs).toEqual(third.qemuArgs);
  });

  it('never passes the slot as a QEMU launcher argument', () => {
    const args = qemuArgsFor('/tmp/boot-disk.img');

    for (const arg of args) {
      expect(arg).not.toMatch(/slot[=_ ]?[ab]/i);
    }
  });
});
