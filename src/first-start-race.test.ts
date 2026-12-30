import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Issue #621: deterministic regression tests for `.first-start` takeover TOCTOU,
// `confirmFirstStart` race, `fd` leak on `writeSync` failure, `.first-start.lock`
// fail-closed/stale-reap semantics, and stale `.first-start.*.{old,tmp}` sweeping.
const fsHook = vi.hoisted(() => ({
  onMkdir: null as ((path: string) => void) | null,
  onOpen: null as ((path: string, fd: number) => void) | null,
  onWrite: null as ((fd: number, data: unknown) => void) | null,
  onClose: null as ((fd: number) => void) | null,
  onRename: null as ((from: string, to: string) => void) | null,
  zeroBirthtime: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      const st = actual.lstatSync(...args);
      if (!fsHook.zeroBirthtime) return st;
      const isBig = typeof (st as { mtimeMs: unknown }).mtimeMs === 'bigint';
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        birthtimeMs: isBig ? 0n : 0,
        birthtimeNs: isBig ? 0n : 0,
      });
    }) as typeof actual.lstatSync,
    mkdirSync: ((path: string, opts?: Parameters<typeof actual.mkdirSync>[1]) => {
      const hook = fsHook.onMkdir;
      if (hook !== null) hook(String(path));
      return actual.mkdirSync(path, opts as never);
    }) as typeof actual.mkdirSync,
    openSync: ((path: string, flags?: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) => {
      const fd = actual.openSync(path, flags as never, mode as never);
      const hook = fsHook.onOpen;
      if (hook !== null) hook(String(path), fd);
      return fd;
    }) as typeof actual.openSync,
    writeSync: ((fd: number, data: unknown, ...rest: unknown[]) => {
      const hook = fsHook.onWrite;
      if (hook !== null) hook(fd, data);
      return (actual.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
    }) as typeof actual.writeSync,
    closeSync: ((fd: number) => {
      const hook = fsHook.onClose;
      if (hook !== null) hook(fd);
      return actual.closeSync(fd);
    }) as typeof actual.closeSync,
    renameSync: ((from: string, to: string) => {
      const hook = fsHook.onRename;
      if (hook !== null) hook(String(from), String(to));
      return actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
});

import {
  claimFirstStart,
  confirmFirstStart,
  FIRST_START_LOCK_NAME,
  FIRST_START_LOCK_STALE_MS,
  firstStartPath,
  readFirstStart,
  sessionHash,
} from './layout-io.js';
import { formatPending } from './layout.js';

const isWin = process.platform === 'win32';
const SESSION = 'session-alpha-1234';
const OTHER = 'session-beta-56789';
const THIRD = 'session-gamma-9012';
const T0 = Date.parse('2026-11-27T10:00:00.000Z');
const LATER = T0 + 3_600_001;

let tmp: string;
let projects: string;
const claimFile = (): string => firstStartPath(projects);
const lockDir = (): string => join(projects, FIRST_START_LOCK_NAME);
const text = (): string => readFileSync(claimFile(), 'utf-8');
const files = (): string[] => readdirSync(projects).sort();

beforeEach(() => {
  fsHook.onMkdir = null;
  fsHook.onOpen = null;
  fsHook.onWrite = null;
  fsHook.onClose = null;
  fsHook.onRename = null;
  fsHook.zeroBirthtime = false;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nb-first-start-race-')));
  projects = join(tmp, 'home', '.agent-notebook', 'projects');
});

afterEach(() => {
  vi.restoreAllMocks();
  fsHook.onMkdir = null;
  fsHook.onOpen = null;
  fsHook.onWrite = null;
  fsHook.onClose = null;
  fsHook.onRename = null;
  fsHook.zeroBirthtime = false;
  rmSync(tmp, { recursive: true, force: true });
});

describe('claimFirstStart takeover race and lock serialization (#621)', () => {
  test('takeover does not open an ENOENT window or let a concurrent claim clobber it', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const seen = readFirstStart(projects);
    if (seen.state !== 'pending') throw new Error('expected pending');

    let thirdClaimResult: boolean | null = null;
    let thirdTakeoverResult: boolean | null = null;
    let missingDuringWrite = false;
    let sawTempWrite = false;
    fsHook.onOpen = (p) => {
      if (p.includes('.first-start.') && p.endsWith('.tmp')) {
        sawTempWrite = true;
        fsHook.onOpen = null;
        if (!existsSync(claimFile())) missingDuringWrite = true;
        // Concurrent fresh claim without takeover sees .first-start still present.
        thirdClaimResult = claimFirstStart(projects, THIRD, LATER + 1);
        // Concurrent takeover sees .first-start.lock held and fails closed.
        thirdTakeoverResult = claimFirstStart(projects, THIRD, LATER + 2, seen.raw);
      }
    };
    fsHook.onRename = (_from, to) => {
      if (to.endsWith('.old')) {
        // The pre-#621 rename-aside path opens a transient ENOENT window where a
        // third process wins O_CREAT | O_EXCL right after renameSync(file, aside).
        throw new Error('unexpected rename-aside of .first-start');
      }
    };

    expect(claimFirstStart(projects, OTHER, LATER, seen.raw)).toBe(true);
    expect(sawTempWrite).toBe(true);
    expect(missingDuringWrite).toBe(false);
    expect(thirdClaimResult).toBe(false);
    expect(thirdTakeoverResult).toBe(false);
    expect(text()).toBe(formatPending(LATER, sessionHash(OTHER)));
    expect(files()).toEqual(['.first-start']);
  });

  test('takeover re-reads .first-start inside the lock and refuses to replace a fresh live claim', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const expired = readFirstStart(projects);
    if (expired.state !== 'pending') throw new Error('expected pending');

    const freshText = formatPending(LATER, sessionHash(OTHER));
    let injected = false;
    fsHook.onMkdir = (p) => {
      if (!injected && p === lockDir()) {
        injected = true;
        // Simulate another session finishing its takeover just before we acquire the lock.
        writeFileSync(claimFile(), freshText);
      }
    };

    expect(claimFirstStart(projects, THIRD, LATER + 5, expired.raw)).toBe(false);
    expect(injected).toBe(true);
    expect(text()).toBe(freshText);
    expect(files()).toEqual(['.first-start']);
  });

  test('takeover fails closed when a fresh .first-start.lock is held', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const expired = readFirstStart(projects);
    if (expired.state !== 'pending') throw new Error('expected pending');

    mkdirSync(lockDir(), { mode: 0o700 });
    writeFileSync(join(lockDir(), 'owner'), '99999.deadbeefdeadbeef');

    expect(claimFirstStart(projects, OTHER, LATER, expired.raw)).toBe(false);
    expect(text()).toBe(expired.raw);
    expect(existsSync(lockDir())).toBe(true);
  });

  test('takeover reaps a stale .first-start.lock and leaves a lock with a fresh owner alone', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const expired = readFirstStart(projects);
    if (expired.state !== 'pending') throw new Error('expected pending');

    const old = new Date(Date.now() - FIRST_START_LOCK_STALE_MS - 5_000);
    mkdirSync(lockDir(), { mode: 0o700 });
    writeFileSync(join(lockDir(), 'owner'), '99999.0123456789abcdef');
    // Old dir mtime, fresh owner mtime: must NOT reap.
    utimesSync(lockDir(), old, old);
    expect(claimFirstStart(projects, OTHER, LATER, expired.raw)).toBe(false);
    expect(existsSync(lockDir())).toBe(true);

    // Back-date BOTH owner and dir mtimes: stale lock is reaped and takeover succeeds.
    utimesSync(join(lockDir(), 'owner'), old, old);
    utimesSync(lockDir(), old, old);
    expect(claimFirstStart(projects, OTHER, LATER, expired.raw)).toBe(true);
    expect(text()).toBe(formatPending(LATER, sessionHash(OTHER)));
    expect(files()).toEqual(['.first-start']);
  });

  test('takeover reaps an ownerless stale .first-start.lock', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const expired = readFirstStart(projects);
    if (expired.state !== 'pending') throw new Error('expected pending');

    const now = Date.now();
    const old = new Date(now - FIRST_START_LOCK_STALE_MS - 5_000);
    mkdirSync(lockDir(), { mode: 0o700 });
    utimesSync(lockDir(), old, old);
    // Advance Date.now past FIRST_START_LOCK_STALE_MS so birthtimeMs is aged (utimesSync cannot back-date birthtime).
    vi.spyOn(Date, 'now').mockReturnValue(now + FIRST_START_LOCK_STALE_MS + 5_000);

    expect(claimFirstStart(projects, OTHER, LATER, expired.raw)).toBe(true);
    expect(text()).toBe(formatPending(LATER, sessionHash(OTHER)));
    expect(files()).toEqual(['.first-start']);
  });

  test('stealStaleFirstStartLock refuses a replacement or fresh ownerless lock (issue #702)', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const old = new Date(Date.now() - FIRST_START_LOCK_STALE_MS - 5_000);

    // 1. Fresh ownerless lock is refused on every platform.
    mkdirSync(lockDir(), { mode: 0o700 });
    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(existsSync(lockDir())).toBe(true);
    // Back-date mtime only (simulating recycled inode/birthtimeNs). On macOS APFS/HFS+,
    // utimes(2) also lowers birthtime to mtime when mtime < birthtime, so only assert
    // the birthtime-fresh guard when the filesystem actually kept birthtime fresh.
    utimesSync(lockDir(), old, old);
    const st1 = lstatSync(lockDir(), { bigint: true });
    if (st1.birthtimeMs > 0n && Date.now() - Number(st1.birthtimeMs) <= FIRST_START_LOCK_STALE_MS) {
      expect(confirmFirstStart(projects, SESSION)).toBe(false);
      expect(existsSync(lockDir())).toBe(true);
      expect(existsSync(join(lockDir(), 'reap'))).toBe(false);
    }

    // 2. Identity swap: gen-1 ownerless lock aged past staleMs is replaced by fresh gen-2 before mkdirSync(reap).
    const now = Date.now();
    let gen2Ino = 0n;
    let swapped = false;
    fsHook.onMkdir = (p) => {
      if (!swapped && p === join(lockDir(), 'reap')) {
        swapped = true;
        // Keep gen-1 alive via renameSync so POSIX cannot recycle its inode.
        renameSync(lockDir(), join(projects, '.first-start.lock.gen1'));
        mkdirSync(lockDir(), { mode: 0o700 });
        gen2Ino = lstatSync(lockDir(), { bigint: true }).ino;
      }
    };
    vi.spyOn(Date, 'now').mockReturnValue(now + FIRST_START_LOCK_STALE_MS + 5_000);
    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(swapped).toBe(true);
    expect(existsSync(lockDir())).toBe(true);
    expect(lstatSync(lockDir(), { bigint: true }).ino).toBe(gen2Ino);
    expect(existsSync(join(lockDir(), 'reap'))).toBe(false);
    expect(text()).toBe(formatPending(T0, sessionHash(SESSION)));
  });

  test('releaseFirstStartLock yields when reap stays EEXIST across all retries (issue #702)', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    let planted = false;
    fsHook.onMkdir = (p) => {
      if (!planted && p === join(lockDir(), 'reap')) {
        planted = true;
        // Clear hook before recursive mkdirSync call so actual creates reap once.
        fsHook.onMkdir = null;
        mkdirSync(p, { mode: 0o700 });
      }
    };

    expect(confirmFirstStart(projects, SESSION)).toBe(true);
    expect(planted).toBe(true);
    expect(existsSync(lockDir())).toBe(true);
    expect(existsSync(join(lockDir(), 'reap'))).toBe(true);
    expect(existsSync(join(lockDir(), 'owner'))).toBe(true);
  });

  test('removeFirstStartLockDir preserves owner when an unexpected entry sits in .first-start.lock (issue #702)', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const old = new Date(Date.now() - FIRST_START_LOCK_STALE_MS - 5_000);
    mkdirSync(lockDir(), { mode: 0o700 });
    writeFileSync(join(lockDir(), 'owner'), 'dead.token');
    writeFileSync(join(lockDir(), 'stray'), 'keep me');
    utimesSync(join(lockDir(), 'owner'), old, old);
    utimesSync(lockDir(), old, old);

    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(existsSync(join(lockDir(), 'owner'))).toBe(true);
    expect(existsSync(join(lockDir(), 'stray'))).toBe(true);
    expect(existsSync(join(lockDir(), 'reap'))).toBe(false);
  });

  test.skipIf(isWin)('a symlink at .first-start.lock is never followed or removed', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const expired = readFirstStart(projects);
    if (expired.state !== 'pending') throw new Error('expected pending');

    const target = join(tmp, 'elsewhere-lock');
    mkdirSync(target);
    writeFileSync(join(target, 'owner'), 'old-owner');
    const old = new Date(Date.now() - FIRST_START_LOCK_STALE_MS - 5_000);
    utimesSync(join(target, 'owner'), old, old);
    utimesSync(target, old, old);
    symlinkSync(target, lockDir(), 'dir');
    lutimesSync(lockDir(), old, old);

    expect(claimFirstStart(projects, OTHER, LATER, expired.raw)).toBe(false);
    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(readFileSync(join(target, 'owner'), 'utf-8')).toBe('old-owner');
    expect(text()).toBe(expired.raw);
  });
});

describe('confirmFirstStart race, lock serialization, and fd hygiene (#621)', () => {
  test('confirmFirstStart re-reads inside the lock and does not overwrite a different session claim', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const freshOther = formatPending(LATER, sessionHash(OTHER));

    let swapped = false;
    // Hook mkdirSync (after confirmFirstStart's pre-read saw SESSION pending) and
    // also openSync of .tmp (so pre-#621 code without the lock also hits the swap).
    fsHook.onMkdir = (p) => {
      if (!swapped && p === lockDir()) {
        swapped = true;
        writeFileSync(claimFile(), freshOther);
      }
    };
    fsHook.onOpen = (p) => {
      if (!swapped && p.includes('.first-start.') && p.endsWith('.tmp')) {
        swapped = true;
        writeFileSync(claimFile(), freshOther);
      }
    };

    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(swapped).toBe(true);
    expect(text()).toBe(freshOther);
    expect(files()).toEqual(['.first-start']);
  });

  test('confirmFirstStart fails closed when .first-start.lock is held and reaps it once stale', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    mkdirSync(lockDir(), { mode: 0o700 });
    writeFileSync(join(lockDir(), 'owner'), '99999.abcdef0123456789');

    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(text()).toBe(formatPending(T0, sessionHash(SESSION)));

    const old = new Date(Date.now() - FIRST_START_LOCK_STALE_MS - 5_000);
    utimesSync(join(lockDir(), 'owner'), old, old);
    utimesSync(lockDir(), old, old);

    expect(confirmFirstStart(projects, SESSION)).toBe(true);
    expect(text()).toBe('done\n');
    expect(files()).toEqual(['.first-start']);
  });

  test('confirmFirstStart closes fd in finally when writeSync throws', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);

    let tmpFd: number | null = null;
    let writeThrew = false;
    const closedAfterWrite: number[] = [];
    fsHook.onOpen = (p, fd) => {
      if (p.includes('.first-start.') && p.endsWith('.tmp')) tmpFd = fd;
    };
    fsHook.onWrite = (fd) => {
      if (tmpFd !== null && fd === tmpFd) {
        writeThrew = true;
        closedAfterWrite.length = 0;
        throw new Error('ENOSPC simulated');
      }
    };
    fsHook.onClose = (fd) => {
      if (writeThrew) closedAfterWrite.push(fd);
    };

    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(tmpFd).not.toBeNull();
    expect(writeThrew).toBe(true);
    expect(closedAfterWrite).toContain(tmpFd);
    expect(text()).toBe(formatPending(T0, sessionHash(SESSION)));
    expect(files()).toEqual(['.first-start']);
  });

  test('confirmFirstStart and takeover sweep stale .first-start.*.{old,tmp} files and keep fresh ones', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const oldTmp = join(projects, `.first-start.111.${'a'.repeat(16)}.tmp`);
    const oldAside = join(projects, `.first-start.112.${'b'.repeat(16)}.old`);
    const freshTmp = join(projects, `.first-start.113.${'c'.repeat(16)}.tmp`);
    const freshAside = join(projects, `.first-start.114.${'d'.repeat(16)}.old`);
    const past = new Date(Date.now() - 3_600_000);
    for (const f of [oldTmp, oldAside, freshTmp, freshAside]) writeFileSync(f, 'x');
    utimesSync(oldTmp, past, past);
    utimesSync(oldAside, past, past);

    expect(confirmFirstStart(projects, SESSION)).toBe(true);
    expect(text()).toBe('done\n');
    expect(files()).toEqual([
      '.first-start',
      `.first-start.113.${'c'.repeat(16)}.tmp`,
      `.first-start.114.${'d'.repeat(16)}.old`,
    ]);
  });

  test('stealStaleFirstStartLock reaps a stale ownerless lock when birthtimeMs is 0n (#716)', () => {
    expect(claimFirstStart(projects, SESSION, T0)).toBe(true);
    const old = new Date(Date.now() - FIRST_START_LOCK_STALE_MS - 5_000);
    mkdirSync(lockDir(), { mode: 0o700 });
    fsHook.zeroBirthtime = true;

    // Fresh mtime must still be refused even when birthtime is unsupported.
    expect(confirmFirstStart(projects, SESSION)).toBe(false);
    expect(existsSync(lockDir())).toBe(true);

    // Aged mtime ownerless lock is reaped instead of wedging forever.
    utimesSync(lockDir(), old, old);
    expect(confirmFirstStart(projects, SESSION)).toBe(true);
    expect(text()).toBe('done\n');
    expect(files()).toEqual(['.first-start']);
  });
});
