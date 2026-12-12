import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serializeSlotCfg } from '../../src/slotcfg';
import { repoRoot } from '../helpers/boot';
import { runUbootScript } from '../helpers/uboot-script';

/**
 * boot/uboot/boot.cmd is the U-Boot side of the selector. On the QNX target
 * U-Boot runs it from the boot partition; here a small interpreter runs the
 * subset of U-Boot commands it uses (see test/helpers/uboot-script.ts), so the
 * real script's branching is executed, not just grepped.
 */

const script = readFileSync(join(repoRoot, 'boot', 'uboot', 'boot.cmd'), 'utf8');

/** slot.cfg as relayd writes it: checked key=value text. */
function slotCfg(slotBOk: '0' | '1'): string {
  return serializeSlotCfg({ slot_a_ok: '1', slot_b_ok: slotBOk, active_slot: 'A' });
}

describe('U-Boot slot selector script', () => {
  it('prints "Booting slot B" and loads the slot B partition when slot_b_ok=1', () => {
    const run = runUbootScript(script, { 'slot.cfg': slotCfg('1') });

    expect(run.stdout).toContain('Booting slot B');
    expect(run.stdout).not.toContain('Booting slot A');
    expect(run.env.qnx_part).toBe('3');
  });

  it('prints "Booting slot A" and loads the slot A partition when slot_b_ok=0', () => {
    const run = runUbootScript(script, { 'slot.cfg': slotCfg('0') });

    expect(run.stdout).toContain('Booting slot A');
    expect(run.stdout).not.toContain('Booting slot B');
    expect(run.env.qnx_part).toBe('2');
  });

  it('defaults to slot A when the boot partition has no slot.cfg', () => {
    const run = runUbootScript(script, {});

    expect(run.stdout).toContain('Booting slot A');
    expect(run.env.qnx_part).toBe('2');
  });

  it('takes the slot from slot.cfg, not from a pre-set environment', () => {
    const run = runUbootScript(script, { 'slot.cfg': slotCfg('0') }, { boot_slot: 'B', qnx_part: '3' });

    expect(run.stdout).toContain('Booting slot A');
    expect(run.env.qnx_part).toBe('2');
  });

  it('drops a torn last line: env import never imports half a checksum', () => {
    // A file cut inside the checksum line has no terminating newline: env
    // import -t stops there, so the truncated checksum is not imported.
    const good = slotCfg('1');
    const torn = good.slice(0, good.length - 3);
    const run = runUbootScript(script, { 'slot.cfg': torn });

    expect(run.env.checksum).toBeUndefined();
    expect(run.stdout).toContain('Booting slot A');
    expect(run.env.qnx_part).toBe('2');
  });

  it('does not re-verify the digest: U-Boot checks structure, the boot sector checks it', () => {
    // A well-formed file with a WRONG checksum value still reaches B here:
    // that is the documented limit of the U-Boot side. The digest is
    // verified on the device (src/slotcfg.ts) and by stage1.S, whose
    // structural test is exercised in test/slot-selector/selector.test.ts.
    const bad: string = serializeSlotCfg({ slot_a_ok: '1', slot_b_ok: '1', active_slot: 'A' }).replace(
      /checksum=[0-9a-f]+/,
      'checksum=0123456789abcdef',
    );
    const run = runUbootScript(script, { 'slot.cfg': bad });

    expect(run.stdout).toContain('Booting slot B');
  });

  it('boots slot A when slot.cfg has no checksum', () => {
    const run = runUbootScript(script, { 'slot.cfg': 'slot_a_ok=1\nslot_b_ok=1\nactive_slot=A\n' });

    expect(run.stdout).toContain('slot.cfg has no checksum');
    expect(run.stdout).toContain('Booting slot A');
    expect(run.env.qnx_part).toBe('2');
  });

  it('boots slot A when slot.cfg is unreadable garbage', () => {
    const run = runUbootScript(script, { 'slot.cfg': '\u0000\u0000\u0000garbage-bytes\u0000' });

    expect(run.stdout).toContain('Booting slot A');
    expect(run.env.qnx_part).toBe('2');
  });

  it('compiles to a U-Boot script image when mkimage is installed, and says so when it is not', () => {
    const out = join(execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim(), 'boot.scr.uimg');
    let result: { status: number | null; stderr: string };
    try {
      execFileSync('bash', [join(repoRoot, 'scripts', 'build_uboot_selector.sh'), out], { stdio: 'pipe' });
      result = { status: 0, stderr: '' };
    } catch (err) {
      const e = err as { status: number | null; stderr: Buffer };
      result = { status: e.status, stderr: String(e.stderr) };
    }
    if (result.status === 0) {
      // A real uImage: the mkimage header, then the script text.
      const image = readFileSync(out);
      expect(image.subarray(0, 4).toString('hex')).toBe('27051956');
      expect(image.toString('latin1')).toContain('Booting slot');
      return;
    }
    // Without mkimage there is no script image: the build fails loudly
    // instead of writing plain text that only looks like one.
    expect(result.stderr).toContain('mkimage not found');
  });
});
