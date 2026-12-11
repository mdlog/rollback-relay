import { describe, expect, it } from 'vitest';
import { bootQemu, qemuArgsFor } from '../helpers/boot';

describe('QNX/QEMU boot baseline', () => {
  it('boots slot A and reaches relayd ready', () => {
    const { serial } = bootQemu(0);

    expect(serial).toContain('Booting slot A');
    expect(serial).toContain('relayd: ready');
  });

  it('boots slot B when slot.cfg says slot_b_ok=1', () => {
    const { serial } = bootQemu(1);

    expect(serial).toContain('Booting slot B');
    expect(serial).toContain('relayd: ready');
  });

  it('never passes the slot as a QEMU launcher argument', () => {
    const args = qemuArgsFor('/tmp/boot-disk.img');

    for (const arg of args) {
      expect(arg).not.toMatch(/slot[=_ ]?[ab]/i);
    }
  });
});
