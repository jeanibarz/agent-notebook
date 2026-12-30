import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  lutimesSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendUsage, logUsage, parseUsage, parseUsageWithMeta, setUsageTestHook, usageByteBudget, usageFileState, usageNotice, usageTooLargeBytes } from './usage.js';
import { stats } from './stats.js';
import { drainPendingRecovery, isLeftoverTemp, noteRecovery } from './notebook.js';
import { isNbOwnFile } from './place-ops.js';
import { runNbCli } from './cli.js';

// Issue #576, FR-USAGE-005: what the usage-log path is (a FIFO, a device, a folder, a
// link, a huge file) can no longer block a call, grow its memory or fail it; the
// writer and `nb status` accept the same kinds of file; and the ring loses no row
// written by a concurrent call, because it rotates to `.nb-usage.log.1` instead of
// rewriting the log.
//
// Every spawn below runs under a hard 10 s timeout that ends in SIGKILL and asserts
// that no signal ended it, so a regression that blocks fails in seconds instead of
// hanging the suite (a task before this one left `nb status --json` blocked on a FIFO
// for 26 minutes).

// A seam on node:fs for the deterministic interleavings: it lets a test act at the
// exact moment the writer renames the log or takes `.nb.lock`, on this code and on
// the code before it (whose compaction renamed a temp over the log).
const fsHook = vi.hoisted(() => ({
  onRename: null as ((from: string, to: string, real: () => void) => void) | null,
  onMkdir: null as ((path: string) => void) | null,
  onOpen: null as ((path: string) => void) | null,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: ((from: string, to: string) => {
      const hook = fsHook.onRename;
      if (hook !== null) {
        fsHook.onRename = null; // one shot
        let done = false;
        hook(String(from), String(to), () => {
          done = true;
          actual.renameSync(from, to);
        });
        if (!done) actual.renameSync(from, to);
        return;
      }
      actual.renameSync(from, to);
    }) as typeof actual.renameSync,
    mkdirSync: ((path: string, opts?: Parameters<typeof actual.mkdirSync>[1]) => {
      const hook = fsHook.onMkdir;
      if (hook !== null && String(path).endsWith('.nb.lock')) {
        fsHook.onMkdir = null;
        hook(String(path));
      }
      return actual.mkdirSync(path, opts as never);
    }) as typeof actual.mkdirSync,
    openSync: ((path: string, flags?: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) => {
      const hook = fsHook.onOpen;
      if (hook !== null) hook(String(path));
      return actual.openSync(path, flags as never, mode as never);
    }) as typeof actual.openSync,
  };
});

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'dist', 'cli.js');
const isWin = process.platform === 'win32';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

let tmp: string; // contains a space on purpose
let store: string;
let home: string;
let work: string;
let globalCfg: string;
const ENV_KEYS = ['NB_USAGE_RING', 'NB_MAX_CHARS', 'NB_SESSION', 'NB_DIR', 'HOME', 'USERPROFILE'] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nb hostile ')));
  store = join(tmp, 'store');
  home = join(tmp, 'home');
  work = join(tmp, 'work');
  for (const d of [store, home, work]) mkdirSync(d);
  globalCfg = join(tmp, 'global.gitconfig');
  writeFileSync(globalCfg, '');
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  delete process.env.NB_USAGE_RING;
  delete process.env.NB_MAX_CHARS;
  delete process.env.NB_SESSION;
});
afterEach(() => {
  fsHook.onRename = null;
  fsHook.onMkdir = null;
  fsHook.onOpen = null;
  setUsageTestHook(undefined);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

function childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('NB_') || k.startsWith('GIT_')) delete env[k];
  delete env.CLAUDE_PROJECT_DIR;
  const out: NodeJS.ProcessEnv = {
    ...env,
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: tmp,
    NB_DIR: store,
    ...extra,
  };
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete out[k];
  return out;
}

interface Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  err: string;
  ms: number;
}
/** The built CLI, killed with SIGKILL after 10 s so a call that blocks fails fast. */
function nb(args: string[], env: Record<string, string | undefined> = {}): Run {
  const t = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: work, env: childEnv(env), encoding: 'utf-8', timeout: 10_000, killSignal: 'SIGKILL' });
  return { code: r.status, signal: r.signal, out: r.stdout, err: r.stderr, ms: Date.now() - t };
}

const LOG = (d: string): string => join(d, '.nb-usage.log');
const NOTICE = 'nb (the notebook): this use of the notebook was not recorded in its usage log';
const noticeLines = (err: string): string[] => err.split('\n').filter((l) => l.startsWith(NOTICE));
const withoutNotice = (err: string): string => err.split('\n').filter((l) => !l.startsWith(NOTICE)).join('\n');
const rowsOf = (f: string): string[] => (existsSync(f) ? readFileSync(f, 'utf-8').split('\n').filter((l) => l !== '') : []);
const seedRow = (i: number, cmd = `c${i}`): string => `${new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()}\tseed\t${cmd}\tok\t1ms`;
/** A ready store with `.nb-usage.log` replaced by `make`; returns the store. */
function storeWith(name: string, make: (log: string) => void): string {
  const d = join(tmp, name);
  mkdirSync(d);
  make(LOG(d));
  return d;
}
/** Whether this machine can make a symbolic link (Windows needs a privilege), probed once. */
const canLink = ((): boolean => {
  const d = mkdtempSync(join(tmpdir(), 'nb-link-probe-'));
  try {
    writeFileSync(join(d, 'f'), '');
    symlinkSync(join(d, 'f'), join(d, 'l'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();

/** Each command, run against a normal store and against `hostile`: same exit, same stdout, one notice. */
function expectSameAsWithoutLog(hostile: string, commands: string[][], kind: RegExp): void {
  for (const args of commands) {
    const ref = nb(args, { NB_DIR: join(tmp, `ref-${args[0]}`) });
    const got = nb(args, { NB_DIR: hostile });
    expect(got.signal, `nb ${args.join(' ')} was killed`).toBeNull();
    expect(got.code, `nb ${args.join(' ')}: ${got.err}`).toBe(ref.code);
    expect(got.out.split(hostile).join('<dir>')).toBe(ref.out.split(join(tmp, `ref-${args[0]}`)).join('<dir>'));
    const lines = noticeLines(got.err);
    expect(lines, `nb ${args.join(' ')} stderr: ${got.err}`).toHaveLength(1);
    expect(lines[0]).toMatch(kind);
    expect(withoutNotice(got.err).split(hostile).join('<dir>')).toBe(ref.err.split(join(tmp, `ref-${args[0]}`)).join('<dir>'));
  }
}

const COMMANDS = [['brief'], ['list'], ['stats'], ['path'], ['show', 'build'], ['add', 'build', 'run the build before the tests']];

describe('a usage log that is not a plain file never blocks, grows or fails a call (issue #576, FR-USAGE-005)', () => {
  test.skipIf(isWin).each(COMMANDS)('a FIFO as the log: nb %s returns as without a log, with one notice', (...args: string[]) => {
    const d = storeWith('fifo', (log) => execFileSync('mkfifo', [log]));
    expectSameAsWithoutLog(d, [args], /is a special system file instead of a normal file\. Your lessons are not in it; delete it/);
    expect(lstatSync(LOG(d)).isFIFO()).toBe(true); // never replaced, never written
  });

  test.skipIf(isWin)('a FIFO as the log with a sidecar that sends the writer straight to the append still returns', () => {
    const d = storeWith('fifo-fast', (log) => execFileSync('mkfifo', [log]));
    writeFileSync(join(d, '.nb-usage.log.count'), '0\t0\n');
    expectSameAsWithoutLog(d, [['path']], /special system file/);
  });

  test.skipIf(isWin)('a FIFO as the .count sidecar: the row is still written, and no notice', () => {
    mkdirSync(join(tmp, 'side'));
    const d = join(tmp, 'side');
    execFileSync('mkfifo', [join(d, '.nb-usage.log.count')]);
    const r = nb(['path'], { NB_DIR: d });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(r.err).toBe('');
    expect(rowsOf(LOG(d)).join('\n')).toContain('\t-\tpath\tok\t');
  });

  test.skipIf(isWin)('a link to /dev/zero: every command returns as without a log, with one notice', () => {
    const d = storeWith('zero', (log) => symlinkSync('/dev/zero', log));
    expectSameAsWithoutLog(d, [['brief'], ['stats'], ['path']], /is a shortcut \(symbolic link\) instead of a normal file\. Your lessons are not in that file\. Delete the link itself, not what it points to/);
  });

  test.each(COMMANDS)('a folder as the log: nb %s returns as without a log (nb stats exited 1 with EISDIR), with one notice', (...args: string[]) => {
    const d = storeWith('folder', (log) => mkdirSync(log));
    writeFileSync(join(LOG(d), 'keep.txt'), 'not ours');
    expectSameAsWithoutLog(d, [args], /is a folder instead of a normal file\. Your lessons are not in it; look inside it before you delete it/);
    expect(readFileSync(join(LOG(d), 'keep.txt'), 'utf-8')).toBe('not ours');
  });

  test.skipIf(!canLink)('a link to a regular file: the target is never written, and the writer and nb status both refuse it', () => {
    const target = join(tmp, 'elsewhere.log');
    writeFileSync(target, 'TARGET\n');
    const d = storeWith('link', (log) => symlinkSync(target, log));
    expectSameAsWithoutLog(d, [['path'], ['brief']], /symbolic link/);
    process.env.NB_USAGE_RING = '100';
    for (let i = 0; i < 130; i++) logUsage(d, 'p', 'show', true, 1);
    expect(readFileSync(target, 'utf-8')).toBe('TARGET\n'); // before: written until the first compaction replaced the link
    expect(lstatSync(LOG(d)).isSymbolicLink()).toBe(true); // the link is not replaced either
    const st = nb(['status', '--json'], { NB_DIR: d });
    expect(st.signal).toBeNull();
    const j = JSON.parse(st.out) as { verdict: string; headline: string };
    expect(j.verdict).toBe('broken');
    expect(j.headline).toContain('is a shortcut (symbolic link) instead of a normal file');
  });

  test.skipIf(!canLink)('a sidecar planted as a link never overwrites what it points to', () => {
    const victim = join(tmp, 'victim.txt');
    writeFileSync(victim, 'precious\n');
    const d = join(tmp, 'side-link');
    mkdirSync(d);
    symlinkSync(victim, join(d, '.nb-usage.log.count'));
    const r = nb(['list'], { NB_DIR: d });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(readFileSync(victim, 'utf-8')).toBe('precious\n'); // before: overwritten with "1\t<bytes>"
    expect(rowsOf(LOG(d))).toHaveLength(1); // the row itself is still written
  });

  test.skipIf(isWin)('a 3 GiB sparse log: a call writes its row, and nb stats reads it quickly', () => {
    const d = storeWith('huge', (log) => {
      writeFileSync(log, '');
      truncateSync(log, 3 * 1024 ** 3);
    });
    const p = nb(['path'], { NB_DIR: d });
    expect(p.signal).toBeNull();
    expect(p.code).toBe(0);
    expect(p.err).toBe('');
    const s = nb(['stats', '--json'], { NB_DIR: d });
    expect(s.signal).toBeNull();
    expect(s.code).toBe(0);
    const j = JSON.parse(s.out) as { perCommand: { command: string; calls: number }[] };
    expect(j.perCommand.find((c) => c.command === 'path')?.calls).toBe(1); // before: no row was ever written
    expect(statSync(LOG(d)).size).toBeLessThan(10_000); // the huge file is now the older generation
  });
});

describe('the writer and nb status accept the same kinds of file (issue #576)', () => {
  test('for an absent log, a plain file, a link, a FIFO and a folder, nb status says what the writer did', () => {
    const kinds: [string, (log: string) => void][] = [
      ['absent', () => {}],
      ['file', (log) => writeFileSync(log, '')],
      ['folder', (log) => mkdirSync(log)],
    ];
    if (!isWin) kinds.push(['fifo', (log) => execFileSync('mkfifo', [log])]);
    if (canLink) kinds.push(['link', (log) => {
      writeFileSync(join(tmp, 'link-target'), '');
      symlinkSync(join(tmp, 'link-target'), log);
    }]);
    // A plain file past the size cap: rotated and written, unless `.1` blocks the rotation.
    const oversized = (log: string): void => {
      writeFileSync(log, '');
      truncateSync(log, usageTooLargeBytes() + 1024);
    };
    kinds.push(['oversized', oversized]);
    kinds.push(['oversized, .1 a folder', (log) => {
      oversized(log);
      mkdirSync(`${log}.1`);
    }]);
    if (canLink) kinds.push(['oversized, .1 a link', (log) => {
      oversized(log);
      writeFileSync(join(tmp, 'prev-target'), 'TARGET\n');
      symlinkSync(join(tmp, 'prev-target'), `${log}.1`);
    }]);
    if (!isWin) kinds.push(['oversized, .1 a fifo', (log) => {
      oversized(log);
      execFileSync('mkfifo', [`${log}.1`]);
    }]);
    for (const [name, make] of kinds) {
      const d = storeWith(`agree-${name.replace(/[^a-z]+/g, '-')}`, make);
      const st = nb(['status', '--json'], { NB_DIR: d });
      expect(st.signal).toBeNull();
      const j = JSON.parse(st.out) as { verdict: string; headline: string };
      // The writer runs in a child under the SIGKILL timeout too: a FIFO must never be opened in this process.
      const w = nb(['path'], { NB_DIR: d });
      expect(w.signal).toBeNull();
      expect(w.code).toBe(0);
      const writerRefuses = noticeLines(w.err).length === 1;
      const statusRefuses = j.verdict === 'broken' && j.headline.includes('record of chat starts');
      expect(statusRefuses, `${name}: writer ${w.err}, status ${j.headline}`).toBe(writerRefuses);
      expect(writerRefuses, name).toBe(!['absent', 'file', 'oversized', 'oversized, .1 a link', 'oversized, .1 a fifo'].includes(name));
    }
  });

  test('usageFileState is the single rule: only a regular file (or nothing) is used', () => {
    const st = (over: Partial<Record<'isFile' | 'isDirectory' | 'isSymbolicLink', boolean>>) => ({
      isFile: () => over.isFile ?? false,
      isDirectory: () => over.isDirectory ?? false,
      isSymbolicLink: () => over.isSymbolicLink ?? false,
      size: 0,
    });
    expect(usageFileState(null)).toBe('absent');
    expect(usageFileState(st({ isFile: true }))).toBe('file');
    expect(usageFileState(st({ isSymbolicLink: true }))).toEqual({ refused: 'link' });
    expect(usageFileState(st({ isDirectory: true }))).toEqual({ refused: 'folder' });
    expect(usageFileState(st({}))).toEqual({ refused: 'special' });
  });
});

describe('the ring loses no row written by a concurrent call (issue #576)', () => {
  /** A ring of 100 already past every threshold (116 rows, no sidecar), so the next call rotates (or, before, compacted). */
  function fullRing(d: string): void {
    process.env.NB_USAGE_RING = '100';
    writeFileSync(LOG(d), Array.from({ length: 116 }, (_, i) => seedRow(i)).join('\n') + '\n');
  }
  const commands = (d: string): string[] => parseUsage(d).map((r) => r.command);

  test('a row appended, and a row from a call that opened the log before the rename and writes after it, both survive', () => {
    fullRing(store);
    let fired = false;
    fsHook.onRename = (_from, to, real) => {
      if (to !== LOG(store) && to !== `${LOG(store)}.1`) return;
      fired = true;
      appendFileSync(LOG(store), `${seedRow(500, 'concurrent')}\n`); // another call's append, just before the rename
      const straggler = openSync(LOG(store), 'a'); // a call that opened the log before the rename…
      real();
      writeSync(straggler, `${seedRow(501, 'straggler')}\n`); // …and writes after it
      closeSync(straggler);
    };
    logUsage(store, 'p', 'mine', true, 1);
    expect(fired).toBe(true);
    const got = commands(store);
    expect(got).toContain('concurrent'); // before: the compaction's rename dropped it
    expect(got).toContain('straggler'); // before: written into the replaced file
    expect(got[got.length - 1]).toBe('mine');
  });

  test('two rotators: the second, which counted the full file, re-counts under the lock and does not rotate the fresh one', () => {
    fullRing(store);
    let fired = false;
    fsHook.onMkdir = () => {
      fired = true;
      logUsage(store, 'p', 'first', true, 1); // rotates first, while the outer call is about to take the lock
    };
    logUsage(store, 'p', 'second', true, 1);
    expect(fired).toBe(true); // before: the writer took no lock, so this seam never fired
    expect(rowsOf(`${LOG(store)}.1`).length).toBe(116); // the full generation is kept, not replaced by a 1-row file
    const got = commands(store);
    expect(got.slice(-2)).toEqual(['first', 'second']);
    expect(got).toContain('c115'); // the newest seed row is still read
  });

  test('a rotator whose lock was taken from it as stale does not rename', () => {
    fullRing(store);
    setUsageTestHook((point) => {
      if (point === 'locked') writeFileSync(join(store, '.nb.lock', 'owner'), 'someone-else');
    });
    logUsage(store, 'p', 'mine', true, 1);
    setUsageTestHook(undefined);
    expect(existsSync(`${LOG(store)}.1`)).toBe(false); // holds() said no: no rename
    expect(existsSync(join(store, '.nb.lock'))).toBe(true); // and the thief's lock is left to the thief
    expect(commands(store)).toContain('mine'); // the row is still written, to the live file
  });

  test('a busy lock skips the rotation, writes the row, and tries again a slack of rows later', () => {
    fullRing(store);
    mkdirSync(join(store, '.nb.lock')); // a fresh lock held by a running mutation
    writeFileSync(join(store, '.nb.lock', 'owner'), 'busy');
    logUsage(store, 'p', 'one', true, 1);
    expect(existsSync(`${LOG(store)}.1`)).toBe(false);
    expect(readFileSync(join(store, '.nb-usage.log.count'), 'utf-8')).toMatch(/^117\t\d+\t\d+\n$/); // the next try, by size
    rmSync(join(store, '.nb.lock'), { recursive: true });
    logUsage(store, 'p', 'two', true, 1); // within the back-off: appended, not rotated
    expect(existsSync(`${LOG(store)}.1`)).toBe(false);
    for (let i = 0; i < 20; i++) logUsage(store, 'p', `later${i}`, true, 1);
    expect(existsSync(`${LOG(store)}.1`)).toBe(true); // tried again and rotated
    expect(commands(store).slice(-3)).toEqual(['later17', 'later18', 'later19']);
  });

  test('a sidecar that can never be written does not stop rotation', () => {
    process.env.NB_USAGE_RING = '100';
    mkdirSync(join(store, '.nb-usage.log.count')); // a folder where the sidecar goes
    for (let i = 0; i < 250; i++) logUsage(store, 'p', `c${i}`, true, 1);
    expect(existsSync(`${LOG(store)}.1`)).toBe(true);
    expect(rowsOf(LOG(store)).length).toBeLessThan(100);
    expect(commands(store)[99]).toBe('c249');
  });

  test('a log past the size cap names the folder that blocks its rotation, and logs again once that is gone', () => {
    process.env.NB_USAGE_RING = '100';
    const filler = 'x'.repeat(1000);
    const rows = Array.from({ length: Math.ceil(usageTooLargeBytes() / 1000) + 10 }, (_, i) => `${seedRow(i)}\t${filler}`);
    writeFileSync(LOG(store), rows.join('\n') + '\n');
    mkdirSync(`${LOG(store)}.1`); // the rename to .1 fails
    for (let i = 0; i < 3; i++) {
      expect(appendUsage(store, 'p', 'blocked', true, 1)).toEqual({ refused: 'folder', path: `${LOG(store)}.1` });
    }
    rmSync(`${LOG(store)}.1`, { recursive: true });
    expect(appendUsage(store, 'p', 'free', true, 1)).toBe('written'); // tried again at once, not a slack later
    expect(rowsOf(`${LOG(store)}.1`).length).toBe(rows.length);
    expect(rowsOf(LOG(store))).toHaveLength(1);
    expect(parseUsage(store).at(-1)?.command).toBe('free');
  });

  test('a log past the size cap whose rotation finds the lock busy is not written, and the CLI says it has grown too large', () => {
    process.env.NB_USAGE_RING = '100';
    const rows = Array.from({ length: Math.ceil(usageTooLargeBytes() / 1000) + 10 }, (_, i) => `${seedRow(i)}\t${'x'.repeat(1000)}`);
    writeFileSync(LOG(store), rows.join('\n') + '\n');
    mkdirSync(join(store, '.nb.lock')); // a fresh lock, held by a running mutation
    writeFileSync(join(store, '.nb.lock', 'owner'), 'busy');
    expect(appendUsage(store, 'p', 'blocked', true, 1)).toEqual({ tooLarge: true, path: LOG(store) });
    const r = nb(['path'], { NB_USAGE_RING: '100' });
    expect(r.code).toBe(0);
    expect(noticeLines(r.err)).toHaveLength(1);
    expect(r.err).toMatch(/has grown past 2 MB and the notebook could not start a new one/);
  });

  test('a rename that fails on a ring of normal size still writes the row and records when to try again', () => {
    fullRing(store);
    mkdirSync(`${LOG(store)}.1`); // a folder where the older generation goes: the rename fails
    expect(appendUsage(store, 'p', 'mine', true, 1)).toBe('written');
    expect(rowsOf(LOG(store)).at(-1)).toContain('\tp\tmine\tok\t');
    expect(readFileSync(join(store, '.nb-usage.log.count'), 'utf-8')).toMatch(/^117\t\d+\t\d+\n$/);
  });

  test('a stale lock is taken over for the rotation; a stale link at .nb.lock is never followed', () => {
    const old = new Date(Date.now() - 3600_000);
    fullRing(store);
    mkdirSync(join(store, '.nb.lock'));
    writeFileSync(join(store, '.nb.lock', 'owner'), 'crashed');
    utimesSync(join(store, '.nb.lock', 'owner'), old, old);
    utimesSync(join(store, '.nb.lock'), old, old);
    logUsage(store, 'p', 'mine', true, 1);
    expect(existsSync(`${LOG(store)}.1`)).toBe(true); // rotated: the crashed holder's lock was stolen…
    expect(existsSync(join(store, '.nb.lock'))).toBe(false); // …and released
    if (!canLink) return;
    const d = join(tmp, 'linked-lock');
    mkdirSync(d);
    fullRing(d);
    const elsewhere = join(tmp, 'elsewhere-lock');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'owner'), 'theirs');
    utimesSync(join(elsewhere, 'owner'), old, old);
    utimesSync(elsewhere, old, old);
    symlinkSync(elsewhere, join(d, '.nb.lock'), 'dir');
    lutimesSync(join(d, '.nb.lock'), old, old); // the link itself looks stale too: only the real-folder check refuses it
    logUsage(d, 'p', 'mine', true, 1);
    expect(readFileSync(join(elsewhere, 'owner'), 'utf-8')).toBe('theirs'); // its target is untouched
    expect(lstatSync(join(d, '.nb.lock')).isSymbolicLink()).toBe(true);
    expect(existsSync(`${LOG(d)}.1`)).toBe(false); // no rotation without the lock
    expect(rowsOf(LOG(d)).at(-1)).toContain('\tp\tmine\tok\t'); // the row is still written
  });

  // Issue #585: the row was built, and the crash-recovery tally drained, before the
  // rotation stole the lock, so the steal reached no row.
  const staleLock = (d: string): void => {
    const old = new Date(Date.now() - 3600_000);
    mkdirSync(join(d, '.nb.lock'));
    writeFileSync(join(d, '.nb.lock', 'owner'), 'crashed');
    utimesSync(join(d, '.nb.lock', 'owner'), old, old);
    utimesSync(join(d, '.nb.lock'), old, old);
  };
  const recoveredOf = (d: string): string[] => parseUsage(d).map((r) => r.recovered);

  test('a stale lock the rotation steals is counted on the row the call writes', () => {
    drainPendingRecovery(); // a steal left by an earlier test
    fullRing(store);
    staleLock(store);
    expect(appendUsage(store, 'p', 'mine', true, 1)).toBe('written');
    expect(existsSync(`${LOG(store)}.1`)).toBe(true);
    expect(rowsOf(LOG(store))).toHaveLength(1);
    expect(rowsOf(LOG(store))[0]).toContain('\tp\tmine\tok\t');
    expect(recoveredOf(store).at(-1)).toBe('1:0');
    expect(recoveredOf(store).filter((r) => r !== '')).toEqual(['1:0']); // once
    expect(drainPendingRecovery()).toEqual({ lockSteals: 0, tempReaps: 0 }); // nothing left for a later row
  });

  test('a steal by a rotation whose rename fails is counted too, with what the command recovered before', () => {
    drainPendingRecovery();
    fullRing(store);
    staleLock(store);
    mkdirSync(`${LOG(store)}.1`); // a folder where the older generation goes: the rename fails
    noteRecovery('temp-reap', 2); // the command's own recovery, drained before the rotation
    expect(appendUsage(store, 'p', 'mine', true, 1)).toBe('written');
    expect(rowsOf(LOG(store)).at(-1)).toContain('\tp\tmine\tok\t');
    expect(recoveredOf(store).at(-1)).toBe('1:2');
    expect(drainPendingRecovery()).toEqual({ lockSteals: 0, tempReaps: 0 });
  });

  test.skipIf(isWin)('a log swapped for a FIFO between the check and the open is refused by the check on the open file', () => {
    process.env.NB_USAGE_RING = '100';
    writeFileSync(LOG(store), `${seedRow(0)}\n`);
    let swapped = false;
    fsHook.onOpen = (path) => {
      if (swapped || path !== LOG(store)) return;
      swapped = true;
      rmSync(path);
      execFileSync('mkfifo', [path]);
    };
    expect(appendUsage(store, 'p', 'mine', true, 1)).toEqual({ refused: 'special', path: LOG(store) });
    expect(swapped).toBe(true);
  });

  test('a reader that meets a rotation between its two opens reads every row once', () => {
    process.env.NB_USAGE_RING = '100';
    for (let i = 0; i < 50; i++) logUsage(store, 'p', `c${i}`, true, 1);
    writeFileSync(`${LOG(store)}.1`, `${seedRow(0, 'older')}\n`);
    let rotated = false;
    fsHook.onOpen = (path) => {
      if (rotated || path !== `${LOG(store)}.1`) return;
      rotated = true; // the live file is open; now another call rotates it
      fsHook.onOpen = null;
      renameSync(LOG(store), `${LOG(store)}.1`);
    };
    const got = commands(store);
    expect(rotated).toBe(true);
    expect(got).toEqual(Array.from({ length: 50 }, (_, i) => `c${i}`)); // no row twice, none missed of the file it opened
  });

  test('rows that are large in bytes rotate by size, and logging never stops', () => {
    process.env.NB_USAGE_RING = '100';
    process.env.NB_MAX_CHARS = '2000';
    const wide = '漢'.repeat(2000); // 6 KB in UTF-8 for 2000 characters
    const results = new Set<string>();
    let largest = 0;
    for (let i = 0; i < 400; i++) {
      const r = appendUsage(store, 'p', `c${i}`, true, 1, { session: wide, note: wide, entries: [] });
      results.add(typeof r === 'string' ? r : JSON.stringify(r));
      largest = Math.max(largest, statSync(LOG(store)).size);
    }
    expect([...results]).toEqual(['written']);
    expect(existsSync(`${LOG(store)}.1`)).toBe(true);
    // Rotated by size before reaching the row cap (100 rows of 12 KB would be 1.2 MB): the live file never
    // passed the byte budget by more than one row.
    expect(largest).toBeLessThan(usageByteBudget() + 20_000);
    expect(statSync(`${LOG(store)}.1`).size).toBeLessThan(usageTooLargeBytes());
    const got = commands(store);
    expect(got[got.length - 1]).toBe('c399');
  });

  test('the log keeps its mode (0600 or 0660) across a rotation, whatever the umask', (ctx) => {
    if (isWin) ctx.skip(); // POSIX modes and umask (a plain title, so docs/requirements.md can cite it)
    for (const mode of [0o600, 0o660]) {
      const d = join(tmp, `mode-${mode.toString(8)}`);
      mkdirSync(d);
      process.env.NB_USAGE_RING = '100';
      logUsage(d, 'p', 'first', true, 1);
      chmodSync(LOG(d), mode);
      const old = process.umask(0o022);
      try {
        for (let i = 0; i < 150; i++) logUsage(d, 'p', 'show', true, 1);
      } finally {
        process.umask(old);
      }
      expect(existsSync(`${LOG(d)}.1`)).toBe(true);
      expect(statSync(LOG(d)).mode & 0o777).toBe(mode);
    }
  });

  test('the older generation is nb\'s own file for nb place, and is never reaped as a temp', () => {
    expect(isNbOwnFile('.nb-usage.log.1')).toBe(true);
    expect(isLeftoverTemp(store, '.nb-usage.log.1')).toBe(false);
    const r = nb(['path', '--usage']);
    expect(r.out).toBe(`${LOG(store)}\n`); // still one line, the live file
  });

  test('a burst of 50 parallel calls at the rotation point keeps every row, 10 times [timing]', async () => {
    for (let t = 0; t < 10; t++) {
      const d = join(tmp, `burst-${t}`);
      mkdirSync(d);
      writeFileSync(LOG(d), Array.from({ length: 110 }, (_, i) => seedRow(i)).join('\n') + '\n');
      await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          new Promise<void>((resolve) => {
            const c = spawn(process.execPath, [CLI, 'path'], {
              cwd: work,
              env: childEnv({ NB_DIR: d, NB_USAGE_RING: '100', NB_SESSION: `burst-${i}` }),
              stdio: 'ignore',
              timeout: 30_000,
              killSignal: 'SIGKILL',
            });
            c.on('close', () => resolve());
          }),
        ),
      );
      const sessions = new Set([...rowsOf(LOG(d)), ...rowsOf(`${LOG(d)}.1`)].map((l) => l.split('\t')[5]));
      const missing = Array.from({ length: 50 }, (_, i) => `burst-${i}`).filter((s) => !sessions.has(s));
      expect(missing, `burst ${t}`).toEqual([]); // before: 59 of 100 such bursts lost a row
      expect(readdirSync(d).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    }
  }, 120_000);
});

describe('the one-line notice (issue #576)', () => {
  async function inProcess(args: string[], dir: string): Promise<{ code: number; err: string }> {
    const saved = { NB_DIR: process.env.NB_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.NB_DIR = dir;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const we = process.stderr.write.bind(process.stderr);
    const wo = process.stdout.write.bind(process.stdout);
    let err = '';
    process.stderr.write = ((x: string) => ((err += x), true)) as typeof process.stderr.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      const code = await runNbCli(args);
      return { code, err };
    } finally {
      process.stderr.write = we;
      process.stdout.write = wo;
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  test('is printed once by each call, also when runNbCli runs twice in one process (no module-wide latch)', async () => {
    const d = storeWith('notice', (log) => mkdirSync(log));
    for (let i = 0; i < 2; i++) {
      const r = await inProcess(['path'], d);
      expect(r.code).toBe(0);
      expect(noticeLines(r.err)).toHaveLength(1);
    }
    const h = await inProcess(['--help'], d);
    expect(noticeLines(h.err)).toHaveLength(1); // the help row goes through the same rule
  });

  test.skipIf(isWin || isRoot)('a read-only notebook folder stays silent, as before', () => {
    const d = join(tmp, 'ro');
    mkdirSync(d);
    chmodSync(d, 0o555);
    try {
      const r = nb(['path'], { NB_DIR: d });
      expect(r.code).toBe(0);
      expect(r.err).toBe('');
    } finally {
      chmodSync(d, 0o755);
    }
  });

  test('shows the home folder as ~ and escapes a control character in the path', () => {
    const res = { refused: 'folder' as const, path: join(home, 'a\u001b[2Jb', '.nb-usage.log') };
    const line = usageNotice(res, home)!;
    expect(line).toContain(`because ~${sep}a\\u001b[2Jb${sep}.nb-usage.log is a folder`);
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain(home);
    expect(usageNotice('written', home)).toBeNull();
    expect(usageNotice('failed', home)).toBeNull();
    expect(usageNotice({ tooLarge: true, path: '/x/.nb-usage.log' }, home)).toMatch(/has grown past \d+ MB and the notebook could not start a new one/);
  });

  test('countRows streams across 64 KiB chunks accurately (with and without trailing newline) and short-circuits at ring', () => {
    const d = join(tmp, 'chunked');
    mkdirSync(d);
    const log = join(d, '.nb-usage.log');
    const countFile = join(d, '.nb-usage.log.count');
    // Build a >70 KiB file of 400 rows (each >175 bytes) — crosses the 65536-byte chunk boundary.
    const pad = 'x'.repeat(150);
    const rows = Array.from({ length: 400 }, (_, i) => `2026-01-01T00:00:00.000Z\tshelf\tshow\tok\t1ms\t\t\t\t\t${pad}-${i}`);
    // With trailing newline and no sidecar: appendUsage counts 400, appends 1 -> sidecar records 401.
    writeFileSync(log, rows.join('\n') + '\n', 'utf-8');
    expect(statSync(log).size).toBeGreaterThan(65536);
    expect(appendUsage(d, 'shelf', 'show', true, 1)).toBe('written');
    expect(Number(readFileSync(countFile, 'utf-8').split('\t')[0])).toBe(401);
    // Without trailing newline and no sidecar: final unterminated row counts as 400 -> 401 after append.
    rmSync(countFile);
    writeFileSync(log, rows.join('\n'), 'utf-8');
    expect(appendUsage(d, 'shelf', 'show', true, 1)).toBe('written');
    expect(Number(readFileSync(countFile, 'utf-8').split('\t')[0])).toBe(401);
    // Ring cap reached mid-file: triggers rotation even with size well under budget.
    const prevRing = process.env.NB_USAGE_RING;
    process.env.NB_USAGE_RING = '200';
    try {
      rmSync(countFile);
      writeFileSync(log, rows.join('\n') + '\n', 'utf-8');
      expect(appendUsage(d, 'shelf', 'show', true, 1)).toBe('written');
      expect(existsSync(join(d, '.nb-usage.log.1'))).toBe(true);
      expect(Number(readFileSync(countFile, 'utf-8').split('\t')[0])).toBe(1);
    } finally {
      if (prevRing === undefined) delete process.env.NB_USAGE_RING;
      else process.env.NB_USAGE_RING = prevRing;
    }
  });

  // Issue #657: deleting or truncating the log leaves .nb-usage.log.count holding
  // the old retryAt; gating retryAt on trusted clears it so rotation resumes.
  test('stale retryAt in .nb-usage.log.count is ignored after the log is deleted or shrunk', () => {
    const prevRing = process.env.NB_USAGE_RING;
    process.env.NB_USAGE_RING = '100';
    try {
      const d = join(tmp, 'stale-retry');
      mkdirSync(d);
      writeFileSync(join(d, '.nb-usage.log.count'), '100\t2097152\t2098000\n', 'utf-8');
      for (let i = 0; i < 120; i++) {
        expect(appendUsage(d, 'p', `c${i}`, true, 1)).toBe('written');
      }
      expect(existsSync(join(d, '.nb-usage.log.1'))).toBe(true);
    } finally {
      if (prevRing === undefined) delete process.env.NB_USAGE_RING;
      else process.env.NB_USAGE_RING = prevRing;
    }
  });

  // Issue #657: recovery counts must not be drained when openLive refuses the log or size >= tooLarge.
  test('drainPendingRecovery is preserved when the log is refused or too large', () => {
    drainPendingRecovery();
    const refusedDir = join(tmp, 'refused-rec');
    mkdirSync(refusedDir);
    mkdirSync(LOG(refusedDir));
    noteRecovery('lock-steal', 2);
    expect(appendUsage(refusedDir, 'p', 'mine', true, 1)).toEqual({ refused: 'folder', path: LOG(refusedDir) });
    expect(drainPendingRecovery()).toEqual({ lockSteals: 2, tempReaps: 0 });

    const prevRing = process.env.NB_USAGE_RING;
    process.env.NB_USAGE_RING = '100';
    try {
      const bigDir = join(tmp, 'big-rec');
      mkdirSync(bigDir);
      mkdirSync(`${LOG(bigDir)}.1`);
      writeFileSync(LOG(bigDir), Buffer.alloc(2 * 1024 * 1024, 0x61));
      noteRecovery('temp-reap', 3);
      expect(appendUsage(bigDir, 'p', 'mine', true, 1)).toEqual({ refused: 'folder', path: `${LOG(bigDir)}.1` });
      expect(drainPendingRecovery()).toEqual({ lockSteals: 0, tempReaps: 3 });
    } finally {
      if (prevRing === undefined) delete process.env.NB_USAGE_RING;
      else process.env.NB_USAGE_RING = prevRing;
    }
  });

  // Issue #657: capNote and usageNotice must not split UTF-16 surrogate pairs.
  test('capNote and usageNotice do not split emoji surrogate pairs', () => {
    const prevMax = process.env.NB_MAX_CHARS;
    process.env.NB_MAX_CHARS = '20';
    try {
      const d = join(tmp, 'emoji-cap');
      mkdirSync(d);
      expect(appendUsage(d, 'p', 'add', true, 1, { note: 'a'.repeat(18) + '😀' + 'b' })).toBe('written');
      const raw = readFileSync(LOG(d), 'utf-8');
      expect(raw).not.toContain('\uFFFD');
      const row = parseUsage(d)[0]!;
      expect(row.note.length).toBeLessThanOrEqual(20);
      expect(row.note).toBe('a'.repeat(18) + '…');
      const longEmojiPath = '/' + 'a'.repeat(510) + '😀' + 'z';
      const notice = usageNotice({ refused: 'folder', path: longEmojiPath }, '');
      expect(notice).not.toBeNull();
      expect(notice).toContain('/' + 'a'.repeat(510) + '...');
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(notice!)).toBe(false);
    } finally {
      if (prevMax === undefined) delete process.env.NB_MAX_CHARS;
      else process.env.NB_MAX_CHARS = prevMax;
    }
  });

  test('parseUsage does not splice .nb-usage.log.1 rows before a truncated live tail (issue #684)', () => {
    const d = join(tmp, 'gap-splice');
    mkdirSync(d);
    const ts = new Date().toISOString();
    writeFileSync(
      `${LOG(d)}.1`,
      `${ts}\tp\tadd\tok\t1ms\ts1\te1\taccepted\n${ts}\tp\tadd\tok\t1ms\ts1\te2\taccepted\n`,
      'utf-8',
    );
    writeFileSync(
      LOG(d),
      `${ts}\tp\tadd\tok\t1ms\ts1\tdropped\taccepted\t\t\t\t${'x'.repeat(200)}\n${ts}\tp\tadd\tok\t1ms\ts1\tnew\taccepted\n`,
      'utf-8',
    );
    const rows = parseUsage(d, { maxBytes: 300 });
    expect(rows.flatMap((r) => r.entries)).toEqual(['new']);
  });

  test('one large multibyte row hitting a busy lock does not stall rotation via retryAt inflation (issue #684)', () => {
    const prevRing = process.env.NB_USAGE_RING;
    const prevMax = process.env.NB_MAX_CHARS;
    process.env.NB_USAGE_RING = '100';
    process.env.NB_MAX_CHARS = '2000';
    try {
      const d = join(tmp, 'retry-inflate');
      mkdirSync(d);
      for (let i = 0; i < 99; i++) {
        expect(appendUsage(d, 'p', 'show', true, 1)).toBe('written');
      }
      mkdirSync(join(d, '.nb.lock'));
      expect(appendUsage(d, 'p', 'add', true, 1, { note: '中'.repeat(2000) })).toBe('written');
      rmSync(join(d, '.nb.lock'), { recursive: true, force: true });
      for (let i = 0; i < 200; i++) {
        expect(appendUsage(d, 'p', 'show', true, 1)).toBe('written');
      }
      expect(existsSync(`${LOG(d)}.1`)).toBe(true);
    } finally {
      if (prevRing === undefined) delete process.env.NB_USAGE_RING;
      else process.env.NB_USAGE_RING = prevRing;
      if (prevMax === undefined) delete process.env.NB_MAX_CHARS;
      else process.env.NB_MAX_CHARS = prevMax;
    }
  });

  test('byte-budget truncation below NB_USAGE_RING sets truncated and marks stats coversWindow false (#707)', () => {
    const prevRing = process.env.NB_USAGE_RING;
    const prevMax = process.env.NB_MAX_CHARS;
    const prevLines = process.env.NB_MAX_LINES;
    process.env.NB_USAGE_RING = '100';
    process.env.NB_MAX_CHARS = '2000';
    process.env.NB_MAX_LINES = '50';
    try {
      const d = join(tmp, 'multibyte-overflow');
      mkdirSync(d);
      writeFileSync(join(d, 's.md'), Array.from({ length: 50 }, (_, i) => `+1\tlesson ${i}`).join('\n') + '\n');
      const note = '中'.repeat(1999);
      for (let i = 0; i < 120; i++) {
        expect(appendUsage(d, 's', 'add', true, 1, { outcome: 'accepted', note, session: note })).toBe('written');
      }
      const meta = parseUsageWithMeta(d);
      expect(meta.rows.length).toBeLessThan(100);
      expect(meta.truncated).toBe(true);
      const rep = stats(d, { shelf: 's' });
      expect(rep.usageRing.cap).toBe(100);
      expect(rep.usageRing.rows).toBeLessThan(100);
      expect(rep.usageRing.coversWindow).toBe(false);
      expect(rep.usageRing.oldest).toBeDefined();
      expect(rep.notebooks[0]?.retentionDays).toBeNull();
    } finally {
      if (prevRing === undefined) delete process.env.NB_USAGE_RING;
      else process.env.NB_USAGE_RING = prevRing;
      if (prevMax === undefined) delete process.env.NB_MAX_CHARS;
      else process.env.NB_MAX_CHARS = prevMax;
      if (prevLines === undefined) delete process.env.NB_MAX_LINES;
      else process.env.NB_MAX_LINES = prevLines;
    }
  });
});
