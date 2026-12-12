/**
 * A tiny interpreter for the subset of U-Boot script commands used by
 * boot/uboot/boot.cmd: setenv, if/test, echo, load, ext2load, bootelf,
 * setexpr, fdt, env import.
 *
 * It is not U-Boot: it exists so the real boot.cmd is executed (branching and
 * all) in tests, instead of being asserted on as text. Anything outside the
 * subset throws, so a new U-Boot command in boot.cmd cannot silently pass.
 */
export interface UbootRun {
  stdout: string;
  env: Record<string, string>;
  loaded: string[];
}

interface Ctx {
  env: Record<string, string>;
  out: string[];
  loaded: string[];
  files: Record<string, string>;
}

function expand(token: string, env: Record<string, string>): string {
  return token
    .replace(/\$\{#([a-zA-Z0-9_]+)\}/g, (_, name: string) => String((env[name] ?? '').length))
    .replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, name: string) => env[name] ?? '');
}

function tokenize(line: string): string[] {
  const tokens: string[] = [];
  const re = /"[^"]*"|\S+/g;
  for (const match of line.match(re) ?? []) {
    tokens.push(match.startsWith('"') ? match.slice(1, -1) : match);
  }
  return tokens;
}

/** Split a script into commands, joining "\" continuations. */
function commands(script: string): string[] {
  const lines: string[] = [];
  let pending = '';
  for (const raw of script.split('\n')) {
    const line = raw.trimEnd();
    if (line.endsWith('\\')) {
      pending += line.slice(0, -1) + ' ';
      continue;
    }
    const full = (pending + line).trim();
    pending = '';
    if (full === '' || full.startsWith('#')) {
      continue;
    }
    lines.push(full);
  }
  return lines;
}

function execCtx(ctx: Ctx, command: string): void {
  const tokens = tokenize(command);
  const cmd = tokens[0];
  const args = tokens.slice(1);

  switch (cmd) {
    case 'setenv': {
      const name = expand(args[0] ?? '', ctx.env);
      if (args.length === 1) {
        delete ctx.env[name];
      } else {
        ctx.env[name] = expand(args.slice(1).join(' '), ctx.env);
      }
      return;
    }
    case 'echo':
      ctx.out.push(expand(args.join(' '), ctx.env));
      return;
    case 'test': {
      const expandedArgs = args.map((a) => expand(a, ctx.env));
      if (expandedArgs[0] === '-e') {
        // test -e <devtype> <devnum:part> <file>
        const file = expandedArgs[expandedArgs.length - 1];
        if (!(file in ctx.files)) {
          throw new TestFailed();
        }
        return;
      }
      if (expandedArgs[0] === '-n') {
        // test -n <value>: true when the value is non-empty.
        if (expandedArgs.length !== 2) {
          throw new Error(`uboot-script: test -n needs one argument in: ${command}`);
        }
        if (expandedArgs[1] === '') {
          throw new TestFailed();
        }
        return;
      }
      const [lhs, op, rhs] = expandedArgs;
      if (op === '=') {
        if (lhs !== rhs) {
          throw new TestFailed();
        }
        return;
      }
      if (op === '!=') {
        if (lhs === rhs) {
          throw new TestFailed();
        }
        return;
      }
      throw new Error(`uboot-script: unsupported test expression '${op}' in: ${command}`);
    }
    case 'load': {
      // load <devtype> <devnum:part> <addr> <file>
      const file = expand(args[3] ?? '', ctx.env);
      if (!(file in ctx.files)) {
        throw new TestFailed();
      }
      // U-Boot publishes the load address and size as environment variables.
      ctx.env.fileaddr = expand(args[2], ctx.env);
      ctx.env.filesize = String(ctx.files[file].length);
      ctx.loaded.push(file);
      return;
    }
    case 'ext2load':
    case 'fatload':
      ctx.loaded.push(expand(args[args.length - 1], ctx.env));
      return;
    case 'bootelf':
    case 'bootm':
      ctx.out.push(`boot ${expand(args[0] ?? '', ctx.env)}`.trim());
      return;
    case 'setexpr': {
      const name = args[0];
      const value = args.slice(1).map((a) => expand(a, ctx.env)).join(' ');
      const m = /^(\S+)\s*-\s*(\d+)$/.exec(value);
      if (!m) {
        throw new Error(`uboot-script: unsupported setexpr: ${value}`);
      }
      const base = Number(ctx.env[m[1]] ?? m[1]);
      ctx.env[name] = String(base - Number(m[2]));
      return;
    }
    case 'fdt':
      return;
    case 'env': {
      if (args[0] !== 'import') {
        throw new Error(`uboot-script: unsupported env subcommand '${args[0]}'`);
      }
      // U-Boot's `env import -t` reads NUL-terminated strings and stops at
      // the first line that is not key=value - a torn write therefore drops
      // the truncated last line instead of importing half of it. A last line
      // with no terminating newline is exactly that truncated line: it is
      // not imported.
      const text = (ctx.files['slot.cfg'] ?? '').replace(/\0+$/g, '');
      const lines = text.split('\n');
      const last = lines.length - 1;
      if (last >= 0 && lines[last] !== '') {
        lines.pop();
      }
      for (const line of lines) {
        if (line === '') {
          continue;
        }
        const m = /^([a-zA-Z0-9_]+)=(.*)$/.exec(line);
        if (!m) {
          break;
        }
        ctx.env[m[1]] = m[2];
      }
      return;
    }
    default:
      throw new Error(`uboot-script: unsupported U-Boot command '${cmd}' in: ${command}`);
  }
}

class TestFailed extends Error {}

/** Execute an `if`/`else`/`fi` block (and plain commands) from a token list. */
function execBlock(ctx: Ctx, lines: string[], start: number, stopAtElse: boolean): number {
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const word = line.split(/\s+/)[0];
    if (word === 'fi') {
      return i + 1;
    }
    if (word === 'else' && stopAtElse) {
      return i; // caller handles the else branch
    }
    if (word === 'if') {
      // `if <cond>; then` / `if <cond>; else` - the condition is what precedes
      // the separator.
      const cond = line.slice(2).replace(/;\s*(then|else|do)\s*$/, '').trim();
      let ok = true;
      try {
        execCtx(ctx, cond);
      } catch (err) {
        if (!(err instanceof TestFailed)) throw err;
        ok = false;
      }
      if (ok) {
        i = execBlock(ctx, lines, i + 1, true);
        // skip the else branch up to fi
        if (lines[i]?.trim().startsWith('else')) {
          let depth = 0;
          i += 1;
          while (i < lines.length) {
            const w = lines[i].split(/\s+/)[0];
            if (w === 'if') depth += 1;
            if (w === 'fi') {
              if (depth === 0) { i += 1; break; }
              depth -= 1;
            }
            i += 1;
          }
        }
      } else {
        // skip the then branch to else/fi
        let depth = 0;
        i += 1;
        while (i < lines.length) {
          const w = lines[i].split(/\s+/)[0];
          if (w === 'if') depth += 1;
          if (w === 'fi') {
            if (depth === 0) { i += 1; break; }
            depth -= 1;
          }
          if (w === 'else' && depth === 0) { i += 1; break; }
          i += 1;
        }
        if (lines[i - 1]?.trim() === 'else' || lines.slice(start, i).some((l) => l.trim() === 'else')) {
          i = execBlock(ctx, lines, i, false);
        }
      }
      continue;
    }
    execCtx(ctx, line);
    i += 1;
  }
  return i;
}

/** Run a U-Boot script against a fake boot partition. */
export function runUbootScript(
  script: string,
  files: Record<string, string>,
  env: Record<string, string> = {},
): UbootRun {
  const ctx: Ctx = {
    env: { devtype: 'ide', devnum: '0', distro_bootpart: '1', loadaddr: '0x4000000', ...env },
    out: [],
    loaded: [],
    files,
  };
  execBlock(ctx, commands(script), 0, false);
  return { stdout: ctx.out.join('\n'), env: ctx.env, loaded: ctx.loaded };
}
