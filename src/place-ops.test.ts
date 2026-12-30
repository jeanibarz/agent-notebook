import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, renameSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';

const fsErrs = vi.hoisted(() => ({
  lstat: new Map<string, NodeJS.ErrnoException | ((path: string) => NodeJS.ErrnoException | undefined)>(),
  readdir: new Map<string, NodeJS.ErrnoException | ((path: string) => NodeJS.ErrnoException | undefined)>(),
  open: new Map<string, NodeJS.ErrnoException>(),
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const maybeThrow = (
    map: Map<string, NodeJS.ErrnoException | ((path: string) => NodeJS.ErrnoException | undefined)>,
    p: unknown,
  ): void => {
    const key = String(p);
    const entry = map.get(key);
    if (!entry) return;
    const err = typeof entry === 'function' ? entry(key) : entry;
    if (err) throw err;
  };
  return {
    ...actual,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      maybeThrow(fsErrs.lstat, args[0]);
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      maybeThrow(fsErrs.readdir, args[0]);
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const err = fsErrs.open.get(String(args[0]));
      if (err) throw err;
      return actual.openSync(...args);
    }) as typeof actual.openSync,
  };
});
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { allShelves, isNbOwnFile, linkAll, placeOwn, placeShared, projectShelves, sharedBlockers, sharedName, unfinishedMoves, unlinkSame } from './place-ops.js';
import { releaseHeldLock, setLockTestHook } from './notebook.js';

// Issue #548, FR-PLACE-003: `nb place own` and `nb place shared` move whole shelf
// files between the shared notebook and ~/.agent-notebook/projects/<project>/.
const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'dist', 'cli.js');
const WRAPPER = join(here, '..', 'examples', 'nb-git-wrapper.mjs');
const isWin = process.platform === 'win32';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

let tmp: string;
let home: string;
let projects: string;
let shared: string;
let own: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nb place ops ')));
  home = join(tmp, 'home');
  projects = join(home, '.agent-notebook', 'projects');
  shared = join(home, '.agent-notebook', 'notebooks');
  own = join(projects, 'acme-app');
  mkdirSync(shared, { recursive: true });
});
afterEach(() => {
  fsErrs.lstat.clear();
  fsErrs.readdir.clear();
  fsErrs.open.clear();
  rmSync(tmp, { recursive: true, force: true });
});

const shelves = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : []);
const SHELF = '# desc: open when building\n+3 build with npm run build\n+1 run one test file at a time\n';

describe('placeOwn and placeShared (FR-PLACE-003)', () => {
  test('own creates the folder (0700), moves only the project shelves byte for byte, and leaves no staging folder', async () => {
    writeFileSync(join(shared, 'build@acme-app.md'), SHELF);
    writeFileSync(join(shared, 'review@acme-app.md'), '+1 one lesson\n');
    writeFileSync(join(shared, 'review@other.md'), '+1 not ours\n');
    writeFileSync(join(shared, 'testing.md'), '+1 general\n');
    const r = await placeOwn(shared, projects, 'acme-app');
    expect(r).toMatchObject({ dir: own, created: true, moved: ['build@acme-app', 'review@acme-app'], kept: [], lessons: 3 });
    expect(shelves(own)).toEqual(['build@acme-app.md', 'review@acme-app.md']);
    expect(readFileSync(join(own, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
    expect(shelves(shared)).toEqual(['review@other.md', 'testing.md']);
    expect(readdirSync(projects)).toEqual(['acme-app']);
    if (!isWin) expect(statSync(own).mode & 0o777).toBe(0o700);
  });

  test('own with nothing to move still creates the folder; run again it moves what is left and keeps a name already there', async () => {
    expect(await placeOwn(shared, projects, 'acme-app')).toMatchObject({ created: true, moved: [] });
    writeFileSync(join(shared, 'late@acme-app.md'), '+1 written before the rename\n');
    writeFileSync(join(shared, 'dup@acme-app.md'), '+1 shared copy\n');
    writeFileSync(join(own, 'dup@acme-app.md'), '+1 own copy\n');
    const r = await placeOwn(shared, projects, 'acme-app');
    expect(r).toMatchObject({ created: false, moved: ['late@acme-app'], kept: [{ shelf: 'dup@acme-app', why: 'a shelf of that name is already there' }] });
    expect(readFileSync(join(own, 'dup@acme-app.md'), 'utf-8')).toBe('+1 own copy\n');
    expect(readFileSync(join(shared, 'dup@acme-app.md'), 'utf-8')).toBe('+1 shared copy\n');
  });

  test('own removes a staging folder of a dead process, and never one of a live process', async () => {
    mkdirSync(join(projects, '.new-acme-app-2147483646'), { recursive: true });
    writeFileSync(join(projects, '.new-acme-app-2147483646', 'x@acme-app.md'), '+1 a copy\n');
    mkdirSync(join(projects, `.new-acme-app-${process.ppid}`));
    await placeOwn(shared, projects, 'acme-app');
    expect(readdirSync(projects).sort()).toEqual([`.new-acme-app-${process.ppid}`, 'acme-app']);
  });

  test('shared moves every shelf back (an unscoped one as <x>@<project>), removes nb files and the folder; refuses clashes and foreign files', async () => {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'build@acme-app.md'), SHELF);
    writeFileSync(join(own, 'testing.md'), '+1 unscoped, written in the project\n');
    writeFileSync(join(shared, 'testing.md'), '+1 the general shelf of the same name\n');
    writeFileSync(join(own, '.nb-usage.log'), 'x\n');
    writeFileSync(join(own, '.nb-usage.log.count'), '1');
    expect(sharedBlockers(shared, own, 'acme-app')).toEqual({ foreign: [], clashes: [] });
    const r = await placeShared(shared, own, 'acme-app');
    expect(r).toMatchObject({ moved: ['build@acme-app', 'testing'], renamed: [{ from: 'testing', to: 'testing@acme-app' }], kept: [], removed: true, lessons: 3 });
    expect(existsSync(own)).toBe(false);
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
    expect(readFileSync(join(shared, 'testing@acme-app.md'), 'utf-8')).toBe('+1 unscoped, written in the project\n');
    expect(readFileSync(join(shared, 'testing.md'), 'utf-8')).toBe('+1 the general shelf of the same name\n');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'testing.md'), '+1 clash\n');
    mkdirSync(join(own, '.git'));
    writeFileSync(join(own, '.nb.json'), '{}');
    expect(sharedBlockers(shared, own, 'acme-app')).toEqual({ foreign: ['.git', '.nb.json'], clashes: ['testing@acme-app'] });
  });

  test('two shelves of the folder that would arrive under one name are a clash, found before anything moves', () => {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'review.md'), '+1 unscoped\n');
    writeFileSync(join(own, 'review@acme-app.md'), '+1 scoped\n');
    writeFileSync(join(own, 'other.md'), '+1 alone\n');
    expect(sharedBlockers(shared, own, 'acme-app')).toEqual({ foreign: [], clashes: ['review@acme-app', 'review@acme-app'] });
  });

  test('sharedBlockers rejects shelves whose @<project> name exceeds MAX_SHELF_LEN and catches case-insensitive clashes (#659)', () => {
    const longProj = 'p'.repeat(64);
    const longShelf = 's'.repeat(65);
    const longOwn = join(projects, longProj);
    mkdirSync(longOwn, { recursive: true });
    writeFileSync(join(longOwn, `${longShelf}.md`), '+1 too long once scoped\n');
    expect(sharedBlockers(shared, longOwn, longProj)).toEqual({
      foreign: [],
      clashes: [],
      invalid: [`${longShelf}@${longProj}`],
    });

    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'review.md'), '+1 own\n');
    writeFileSync(join(shared, 'Review@acme-app.md'), '+1 shared variant\n');
    const res = sharedBlockers(shared, own, 'acme-app');
    if (process.platform !== 'win32') {
      expect(res.clashes).toEqual(['review@acme-app']);
    }

    // Same-inode self-link is still allowed.
    rmSync(join(shared, 'Review@acme-app.md'));
    const kept: { shelf: string; why: string }[] = [];
    const linked = linkAll(own, shared, ['review'], kept, (s) => sharedName(s, 'acme-app'));
    expect(linked.size).toBe(1);
    expect(sharedBlockers(shared, own, 'acme-app')).toEqual({ foreign: [], clashes: [] });
  });

  test('linkAll keeps case-insensitive destination collisions instead of creating both files (#659)', (ctx) => {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(shared, 'Review@acme-app.md'), '+1 upper\n');
    writeFileSync(join(shared, 'review@acme-app.md'), '+1 lower\n');
    if (readdirSync(shared).filter((n) => n.endsWith('.md')).length < 2) ctx.skip();
    const kept: { shelf: string; why: string }[] = [];
    const linked = linkAll(shared, own, ['Review@acme-app', 'review@acme-app'], kept);
    expect(linked.size).toBe(1);
    expect(kept).toHaveLength(1);
    expect(kept[0].why).toContain('differing only by case');
  });

  test('a destination replaced after the link (a writer that bypasses the guard) keeps the source in place', () => {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'x@acme-app.md'), '+1 the project lesson\n');
    const kept: { shelf: string; why: string }[] = [];
    const linked = linkAll(own, shared, ['x@acme-app'], kept);
    writeFileSync(join(shared, 'x.tmp'), '+1 written over the link\n');
    renameSync(join(shared, 'x.tmp'), join(shared, 'x@acme-app.md'));
    expect(unlinkSame(own, linked, kept, (s) => join(shared, `${s}.md`))).toEqual([]);
    expect(kept).toEqual([{ shelf: 'x@acme-app', why: 'it changed during the move; run the command again' }]);
    expect(readFileSync(join(own, 'x@acme-app.md'), 'utf-8')).toBe('+1 the project lesson\n');
  });

  test('sharedName', () => {
    expect([sharedName('testing', 'acme-app'), sharedName('x@acme-app', 'acme-app'), sharedName('x@Acme-App', 'acme-app'), sharedName('x@beta', 'acme-app')]).toEqual([
      'testing@acme-app',
      'x@acme-app',
      'x@Acme-App',
      'x@beta@acme-app',
    ]);
  });

  test('a re-run after a crash between the rename and the unlinks finishes the move (the same file on both sides counts as linked)', async () => {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(shared, 'x@acme-app.md'), '+1 left by a crash\n');
    linkSync(join(shared, 'x@acme-app.md'), join(own, 'x@acme-app.md'));
    const r = await placeOwn(shared, projects, 'acme-app');
    expect(r).toMatchObject({ created: false, moved: ['x@acme-app'], kept: [] });
    expect(existsSync(join(shared, 'x@acme-app.md'))).toBe(false);
    expect(readFileSync(join(own, 'x@acme-app.md'), 'utf-8')).toBe('+1 left by a crash\n');
  });

  test.skipIf(isWin || isRoot)('a source that cannot be removed is kept and reported, never counted as moved', () => {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(shared, 'x@acme-app.md'), '+1 a lesson\n');
    const kept: { shelf: string; why: string }[] = [];
    const linked = linkAll(shared, own, ['x@acme-app'], kept);
    chmodSync(shared, 0o500);
    try {
      expect(unlinkSame(shared, linked, kept)).toEqual([]);
    } finally {
      chmodSync(shared, 0o755);
    }
    expect(kept).toEqual([{ shelf: 'x@acme-app', why: 'it could not be removed from its old place (EACCES); run the command again' }]);
  });

  test('a source replaced after it was linked (a write under a stolen lock) is not unlinked: its lesson stays, reported', () => {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(shared, 'a@acme-app.md'), '+1 linked\n');
    writeFileSync(join(shared, 'b@acme-app.md'), '+1 linked too\n');
    const kept: { shelf: string; why: string }[] = [];
    const linked = linkAll(shared, own, ['a@acme-app', 'b@acme-app'], kept);
    // The way nb writes a shelf: a temporary file renamed over it, so a new inode.
    writeFileSync(join(shared, 'a@acme-app.md.tmp'), '+1 linked\n+1 written meanwhile\n');
    renameSync(join(shared, 'a@acme-app.md.tmp'), join(shared, 'a@acme-app.md'));
    expect(unlinkSame(shared, linked, kept)).toEqual(['b@acme-app']);
    expect(kept).toEqual([{ shelf: 'a@acme-app', why: 'it changed during the move; run the command again' }]);
    expect(readFileSync(join(shared, 'a@acme-app.md'), 'utf-8')).toContain('written meanwhile');
    expect(existsSync(join(shared, 'b@acme-app.md'))).toBe(false);
  });

  test.each([
    ['.nb-usage.log', true],
    ['.nb-usage.log.count', true],
    ['.nb-usage.log.123.tmp', true],
    ['.nb-usage.log.tmp', true],
    ['.nb-usage.log.abc.tmp', true],
    ['.retro-abc', true],
    ['x@y.md.42.tmp', true],
    ['foo.md.tmp', true],
    ['.secret.md.999.tmp', false],
    ['.secret.md.tmp', false],
    ['.md.tmp', false],
    ['.md.999.tmp', false],
    ['.nb.json', false],
    ['.git', false],
    ['notes.txt', false],
    ['x.md', false],
  ])('isNbOwnFile(%s) is %s', (name, yes) => {
    expect(isNbOwnFile(name)).toBe(yes);
  });

  test('README.md is treated as foreign and never promoted to README@<project>, and dotfiles are not deleted (#685)', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'README.md'), '# Not a shelf\n');
    writeFileSync(join(own, 'readme.md'), '# Also not a shelf\n');
    writeFileSync(join(own, 'notes.md'), '+1 keep me\n');
    writeFileSync(join(own, '.secret.md.999.tmp'), 'secret\n');
    expect(allShelves(own)).toEqual(['notes']);
    const blk = sharedBlockers(shared, own, 'acme-app');
    const readmeForeign = blk.foreign.filter((n) => n.toLowerCase() === 'readme.md');
    expect(readmeForeign.length).toBeGreaterThanOrEqual(1);
    expect(blk.foreign).toContain('.secret.md.999.tmp');
    const refused = await placeShared(shared, own, 'acme-app');
    expect(refused.blocked?.foreign).toContain('.secret.md.999.tmp');
    expect(refused.removed).toBe(false);
    expect(existsSync(join(own, '.secret.md.999.tmp'))).toBe(true);
    expect(existsSync(join(own, 'README.md'))).toBe(true);
    expect(shelves(shared)).toEqual([]);

    // Also guard .old-* resume against promoting README.md.
    rmSync(own, { recursive: true, force: true });
    const oldDir = join(projects, '.old-acme-app-999999-0123456789abcdef');
    mkdirSync(oldDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(oldDir, 'README.md'), '# Reserved\n');
    const res = await placeShared(shared, own, 'acme-app');
    expect(res.removed).toBe(false);
    expect(res.left).toBe(oldDir);
    expect(res.moved).toEqual([]);
    expect(existsSync(join(oldDir, 'README.md'))).toBe(true);
    expect(shelves(shared)).toEqual([]);
  });

  test('resuming .old-* keeps valid shelves whose @<project> name exceeds 128 chars instead of creating invalid files (#685)', async () => {
    const oldDir = join(projects, '.old-acme-proj-999999-0123456789abcdef');
    const projOwn = join(projects, 'acme-proj');
    mkdirSync(oldDir, { recursive: true, mode: 0o700 });
    const longName = 'a'.repeat(126);
    writeFileSync(join(oldDir, `${longName}.md`), '+1 too long once scoped\n');
    writeFileSync(join(oldDir, 'good.md'), '+1 fine\n');
    const r = await placeShared(shared, projOwn, 'acme-proj');
    expect(r.removed).toBe(false);
    expect(r.left).toBe(oldDir);
    expect(r.moved).toEqual(['good']);
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0]!.shelf).toBe(longName);
    expect(r.kept[0]!.why).toContain('136 chars');
    expect(existsSync(join(oldDir, `${longName}.md`))).toBe(true);
    expect(shelves(shared)).toEqual(['good@acme-proj.md']);
  });
});

// Issue #551: the lock-order rule. Each race is forced at an exact step by a hook
// (no sleep): the place commands' own `hooks` argument, or the lock test hook.
describe('two locks in a fixed order: the shared notebook first, then the project folder (issue #551)', () => {
  const lockOf = (d: string): string => join(d, '.nb.lock');
  const ownerOf = (d: string): string | null => {
    try {
      return readFileSync(join(lockOf(d), 'owner'), 'utf-8');
    } catch {
      return null;
    }
  };
  /** Whether `d`'s lock is held by this process (the owner token starts with our pid). */
  const ours = (d: string): boolean => (ownerOf(d) ?? '').startsWith(`${process.pid}.`);
  /** One attempt to take `d`'s lock the way nb does (`mkdir`): true when it was free. */
  const tryLock = (d: string): boolean => {
    try {
      mkdirSync(lockOf(d));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    }
    rmSync(lockOf(d), { recursive: true, force: true });
    return true;
  };
  /** A fresh lock held by another (fake) process. */
  const holdFake = (d: string): void => {
    mkdirSync(lockOf(d), { recursive: true });
    writeFileSync(join(lockOf(d), 'owner'), '1.fake');
  };
  const SAVED = { NB_STALE_LOCK_MS: process.env.NB_STALE_LOCK_MS, NB_LOCK_GRACE_MS: process.env.NB_LOCK_GRACE_MS };
  afterEach(() => {
    setLockTestHook(undefined);
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('place shared links into the shared notebook while holding its lock: a writer that takes the lock is kept out (defect 1)', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    const seen: { won: boolean; sharedOurs: boolean; ownGone: boolean }[] = [];
    const r = await placeShared(shared, own, 'acme-app', {
      // The links are made out of the folder renamed away (issue #551, part 3).
      beforeLink: () => seen.push({ won: tryLock(shared), sharedOurs: ours(shared), ownGone: !existsSync(own) }),
    });
    expect(seen).toEqual([{ won: false, sharedOurs: true, ownGone: true }]);
    expect(r).toMatchObject({ moved: ['build'], kept: [], removed: true });
    expect(existsSync(lockOf(shared))).toBe(false);
  });

  test('a second place own that started before the first created the folder takes the folder lock too (defect 2)', async () => {
    writeFileSync(join(shared, 'build@acme-app.md'), SHELF);
    holdFake(shared);
    const seen: { ownOurs: boolean; sharedOurs: boolean }[] = [];
    // Not awaited: placeOwn runs synchronously up to its wait on the held shared lock,
    // so it has looked at the folder (absent) before the first run's result appears.
    const p = placeOwn(shared, projects, 'acme-app', { beforeLink: () => seen.push({ ownOurs: ours(own), sharedOurs: ours(shared) }) });
    expect(existsSync(own)).toBe(false);
    // What the first `nb place own` leaves: the folder, with a shelf of its own.
    mkdirSync(own, { mode: 0o700 });
    writeFileSync(join(own, 'testing@acme-app.md'), '+1 a lesson moved by the first run\n');
    rmSync(lockOf(shared), { recursive: true, force: true });
    const r = await p;
    expect(seen).toEqual([{ ownOurs: true, sharedOurs: true }]);
    expect(r).toMatchObject({ created: false, moved: ['build@acme-app'], kept: [] });
    expect(shelves(own)).toEqual(['build@acme-app.md', 'testing@acme-app.md']);
  });

  test('a clash that appears after the command started is found under the locks, before anything moves (defect 4)', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    writeFileSync(join(own, 'testing.md'), '+1 one test file at a time\n');
    let calls = 0;
    const r = await placeShared(shared, own, 'acme-app', {
      // A concurrent add (another project's, or one that bypasses the guard) lands the name now.
      onLocked: () => {
        calls++;
        writeFileSync(join(shared, 'testing@acme-app.md'), '+1 written meanwhile\n');
      },
    });
    expect(calls).toBe(1);
    expect(r.blocked).toEqual({ foreign: [], clashes: ['testing@acme-app'] });
    expect(r).toMatchObject({ moved: [], kept: [], removed: false });
    expect(shelves(own)).toEqual(['build.md', 'testing.md']);
    expect(shelves(shared)).toEqual(['testing@acme-app.md']);
  });

  test('place own of an existing folder and place shared hold both locks, ours, when they act', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(shared, 'build@acme-app.md'), SHELF);
    const seen: boolean[] = [];
    const check = (): number => seen.push(ours(shared) && ours(own));
    await placeOwn(shared, projects, 'acme-app', { onLocked: check, beforeLink: check });
    // At beforeLink the folder (and its lock, still ours) has been renamed away.
    await placeShared(shared, own, 'acme-app', { onLocked: check, beforeLink: () => seen.push(ours(shared) && !existsSync(own)) });
    expect(seen).toEqual([true, true, true, true]);
  });

  test('a signal while place shared waits for the folder lock frees the shared lock, never the lock it waits on', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    holdFake(own);
    const seen: { sharedFreed: boolean; fakeKept: boolean }[] = [];
    setLockTestHook((point, dir) => {
      if (point !== 'spin' || dir !== own) return;
      const before = ours(shared);
      releaseHeldLock(); // what the SIGINT/SIGTERM handler does
      seen.push({ sharedFreed: before && !existsSync(lockOf(shared)), fakeKept: ownerOf(own) === '1.fake' });
      throw new Error('the process exits here');
    });
    await expect(placeShared(shared, own, 'acme-app')).rejects.toThrow('the process exits here');
    expect(seen).toEqual([{ sharedFreed: true, fakeKept: true }]);
    expect(shelves(own)).toEqual(['build.md']);
  });

  test('a busy folder lock is waited for at most half the stale threshold, then refused with nothing changed', async () => {
    process.env.NB_STALE_LOCK_MS = '400';
    process.env.NB_LOCK_GRACE_MS = '0';
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    holdFake(own);
    let spins = 0;
    setLockTestHook((point, dir) => {
      if (point !== 'spin' || dir !== own) return;
      spins++;
    });
    // Start at the real lock's mtime. Advance the wait deadline and the lock's
    // age together so a scheduling pause cannot turn a fresh lock into a stale one.
    vi.useFakeTimers({ now: statSync(lockOf(own)).mtimeMs, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const refused = expect(placeShared(shared, own, 'acme-app')).rejects.toThrow(
        /another assistant session \(or nb command\) is using this project's notebook .*nothing changed\. Run `nb place shared` again in about 1 seconds\./,
      );
      await vi.runAllTimersAsync();
      await refused;
    } finally {
      vi.useRealTimers();
    }
    expect(spins).toBeGreaterThan(0);
    expect(ownerOf(own)).toBe('1.fake');
    expect(existsSync(lockOf(shared))).toBe(false);
    expect(shelves(own)).toEqual(['build.md']);
    expect(shelves(shared)).toEqual([]);
  });

  test('a lock taken over during the move (a stalled run) unlinks nothing; a re-run finishes the move', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    let calls = 0;
    const r = await placeShared(shared, own, 'acme-app', {
      beforeLink: () => {
        calls++;
        writeFileSync(join(lockOf(shared), 'owner'), '1.thief');
      },
    });
    expect(calls).toBe(1);
    expect(r.moved).toEqual([]);
    expect(r.kept).toEqual([{ shelf: 'build', why: 'a lock of this move was taken over (a stalled run); run the command again' }]);
    expect(r.removed).toBe(false);
    // Both copies are the same file; nothing is lost. The shelf stays in the folder
    // renamed away; once the thief is gone, a re-run finishes that move, counting the
    // shared copy as linked, not as a clash.
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
    expect(r.left).toMatch(/[\\/]\.old-acme-app-\d+-[0-9a-f]{16}$/);
    expect(readFileSync(join(r.left!, 'build.md'), 'utf-8')).toBe(SHELF);
    rmSync(lockOf(shared), { recursive: true, force: true });
    const again = await placeShared(shared, own, 'acme-app');
    expect(again).toMatchObject({ moved: ['build'], kept: [], gone: true, resumed: [r.left] });
    expect(existsSync(r.left!)).toBe(false);
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
  });
});

// Issue #551, part 3: nb place shared renames the folder away first, then moves the
// shelves out of the renamed folder, so no writer can re-fill the folder it removes.
describe('removing the project folder: renamed away first, then emptied (issue #551)', () => {
  /** A dead process id: far above any pid the OS hands out. */
  const DEAD = 999_999_999;
  /** A folder an earlier `nb place shared` renamed away and left, as a crash leaves it. */
  function leftover(pid: number, opts: { stale: boolean }): string {
    const d = join(projects, `.old-acme-app-${pid}-0123456789abcdef`);
    mkdirSync(join(d, '.nb.lock'), { recursive: true, mode: 0o700 });
    writeFileSync(join(d, '.nb.lock', 'owner'), `${pid}.0123456789abcdef`);
    writeFileSync(join(d, 'build.md'), SHELF);
    writeFileSync(join(d, '.nb-usage.log'), 'a row\n');
    if (opts.stale) {
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(join(d, '.nb.lock'), old, old);
    }
    return d;
  }
  afterEach(() => setLockTestHook(undefined));

  test('when the folder lock is released the folder is already gone: no waiting writer can re-fill it (defect 3)', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    writeFileSync(join(own, '.nb-usage.log'), 'a row\n');
    const atRelease: boolean[] = [];
    setLockTestHook((point, dir) => {
      if (point === 'released' && dir === own) atRelease.push(existsSync(own));
    });
    const r = await placeShared(shared, own, 'acme-app');
    expect(atRelease).toEqual([false]);
    expect(r).toMatchObject({ moved: ['build'], kept: [], removed: true });
    expect(existsSync(own)).toBe(false);
    expect(readdirSync(projects)).toEqual([]);
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
  });

  test('a refused rename (Windows: a file held open) changes nothing', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    let calls = 0;
    const refuse = (): void => {
      calls++;
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    };
    await expect(placeShared(shared, own, 'acme-app', { rename: refuse })).rejects.toThrow(
      /could not move .* aside \(EPERM\): something may hold a file open in it\. Nothing changed; run `nb place shared` again\./,
    );
    expect(calls).toBe(1);
    expect(shelves(own)).toEqual(['build.md']);
    expect(shelves(shared)).toEqual([]);
    expect(existsSync(join(own, '.nb.lock'))).toBe(false);
    expect(await placeShared(shared, own, 'acme-app')).toMatchObject({ moved: ['build'], removed: true });
  });

  test('a move a crash left halfway is finished by the next place shared, and place own refuses until then', async () => {
    const d = leftover(DEAD, { stale: true });
    expect(unfinishedMoves(projects, 'acme-app')).toEqual([{ dir: d, pid: DEAD, shelves: ['build'], inProgress: false }]);
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toThrow(/an earlier `nb place shared` of this project did not finish .*nothing changed\. Run `nb place shared` to finish it first\./);
    expect(existsSync(own)).toBe(false);
    const r = await placeShared(shared, own, 'acme-app');
    expect(r).toMatchObject({ moved: ['build'], kept: [], gone: true, resumed: [d] });
    expect(r.left).toBeUndefined();
    expect(existsSync(d)).toBe(false);
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
    expect((await placeOwn(shared, projects, 'acme-app')).moved).toEqual(['build@acme-app']);
  });

  test('a move still in progress (its process alive, its lock fresh) is left alone', async () => {
    const d = leftover(process.pid, { stale: false });
    await expect(placeShared(shared, own, 'acme-app')).rejects.toThrow(/a move of this project is in progress .*nothing changed\. Wait a few seconds, then run `nb place shared` again\./);
    expect(shelves(d)).toEqual(['build.md']);
    expect(shelves(shared)).toEqual([]);
  });

  test('a shelf that cannot leave the renamed folder stays there, never removed, and the next run finishes it', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    writeFileSync(join(own, '.nb-usage.log'), 'usage-row\n');
    const r = await placeShared(shared, own, 'acme-app', {
      // A different file takes the name after the check (a writer that ignores the lock).
      beforeLink: () => writeFileSync(join(shared, 'build@acme-app.md'), '+1 another file\n'),
    });
    expect(r.kept).toEqual([{ shelf: 'build', why: 'a shelf of that name is already there' }]);
    expect(r.removed).toBe(false);
    expect(readFileSync(join(r.left!, 'build.md'), 'utf-8')).toBe(SHELF);
    expect(readFileSync(join(r.left!, '.nb-usage.log'), 'utf-8')).toBe('usage-row\n');
    expect(existsSync(join(r.left!, '.nb.lock'))).toBe(false);
    // The user frees the name (`nb move`), then runs place shared again.
    renameSync(join(shared, 'build@acme-app.md'), join(shared, 'other@acme-app.md'));
    expect(await placeShared(shared, own, 'acme-app')).toMatchObject({ moved: ['build'], gone: true, resumed: [r.left] });
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
  });

  test('a link that fails after the rename takes back what it linked and puts the folder back: nothing changed', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    let calls = 0;
    const fail = (): void => {
      calls++;
      throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
    };
    await expect(placeShared(shared, own, 'acme-app', { beforeLink: fail })).rejects.toThrow(
      /could not move the shelves to the shared notebook \(EPERM\); nothing changed, the project keeps its own notebook/,
    );
    expect(calls).toBe(1);
    expect(shelves(own)).toEqual(['build.md']);
    expect(readdirSync(projects)).toEqual(['acme-app']);
    expect(existsSync(join(own, '.nb.lock'))).toBe(false);
    expect(shelves(shared)).toEqual([]);
    expect(await placeShared(shared, own, 'acme-app')).toMatchObject({ moved: ['build'], removed: true });
  });

  test.skipIf(isWin)('a shelf whose shared name is too long for the file system: the links made are taken back, nothing changed', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    // A valid file whose name plus `@acme-app` passes the 255-byte limit of a name.
    writeFileSync(join(own, `${'x'.repeat(250)}.md`), '+1 a long one\n');
    await expect(placeShared(shared, own, 'acme-app')).rejects.toThrow(/could not move the shelves to the shared notebook \(ENAMETOOLONG\); nothing changed/);
    expect(shelves(own)).toEqual(['build.md', `${'x'.repeat(250)}.md`]);
    expect(readdirSync(projects)).toEqual(['acme-app']);
    expect(shelves(shared)).toEqual([]);
  });

  test.skipIf(isWin)('a resumed move whose link fails puts the folder back as the own notebook, nothing lost', async () => {
    const d = leftover(DEAD, { stale: true });
    writeFileSync(join(d, `${'x'.repeat(250)}.md`), '+1 a long one\n');
    await expect(placeShared(shared, own, 'acme-app')).rejects.toThrow(
      /could not move the shelves to the shared notebook \(ENAMETOOLONG\); nothing changed, the project keeps its own notebook/,
    );
    expect(existsSync(d)).toBe(false);
    expect(shelves(own)).toEqual(['build.md', `${'x'.repeat(250)}.md`]);
    expect(existsSync(join(own, '.nb.lock'))).toBe(false);
    expect(shelves(shared)).toEqual([]);
  });

  test.skipIf(isWin)('the sweep never follows a link named like a staging or renamed-away folder', async () => {
    const victim = join(tmp, 'victim');
    mkdirSync(victim);
    writeFileSync(join(victim, 'keep.md'), '+1 not nb\'s\n');
    mkdirSync(projects, { recursive: true, mode: 0o700 });
    symlinkSync(victim, join(projects, `.new-acme-app-${DEAD}`));
    symlinkSync(victim, join(projects, `.old-acme-app-${DEAD}-0123456789abcdef`));
    expect(unfinishedMoves(projects, 'acme-app')).toEqual([]);
    await placeOwn(shared, projects, 'acme-app');
    await placeShared(shared, own, 'acme-app');
    expect(readFileSync(join(victim, 'keep.md'), 'utf-8')).toBe("+1 not nb's\n");
  });
});

describe('nb place own / shared through the built CLI (FR-PLACE-003)', { timeout: 60_000 }, () => {
  let globalCfg: string;
  let repo: string;
  beforeEach(() => {
    globalCfg = join(tmp, 'global.gitconfig');
    writeFileSync(globalCfg, '');
    repo = join(tmp, 'app');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
  });
  function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('NB_') || k.startsWith('GIT_')) delete env[k];
    return { ...env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: globalCfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: tmp, NB_ASCII: '0', ...extra };
  }
  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: childEnv(), encoding: 'utf-8' });
  }
  function nb(args: string[], cwd = repo, extra: Record<string, string> = {}) {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: childEnv(extra), encoding: 'utf-8', timeout: 20_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  test('own then shared: the goldens, and the lessons come back where they were', () => {
    expect(nb(['add', 'build@acme-app', 'build with npm run build']).code).toBe(0);
    expect(nb(['add', 'build@acme-app', 'run one test file at a time']).code).toBe(0);
    expect(nb(['add', 'testing', 'a general lesson']).code).toBe(0);
    const before = readFileSync(join(shared, 'build@acme-app.md'), 'utf-8');
    expect(nb(['place', 'own'])).toEqual({
      code: 0,
      out:
        `own: ${own} (created)\n` +
        '  moved 2 lessons (1 shelf) from the shared notebook: build@acme-app\n' +
        "  This project now reads and writes only this folder. It is kept on this computer, and does not include the shared notebook's general shelves.\n",
      err: '',
    });
    expect(readFileSync(join(own, 'build@acme-app.md'), 'utf-8')).toBe(before);
    expect(nb(['place']).out).toBe(
      `own: ${own}\n` +
        "  project acme-app (git remote origin) has its own notebook. It is kept on this computer, separate from the notebook your other projects share, and does not include that notebook's general shelves.\n" +
        'project folders (1): acme-app\n',
    );
    expect(nb(['place', 'own']).out).toBe(
      `own: ${own}\n  nothing to move: the shared notebook holds no shelf ending in @acme-app\n` +
        "  This project now reads and writes only this folder. It is kept on this computer, and does not include the shared notebook's general shelves.\n",
    );
    const back = nb(['place', 'shared', '--json']);
    expect(back.code).toBe(0);
    expect(JSON.parse(back.out)).toEqual({ kind: 'shared', dir: shared, moved: ['build@acme-app'], renamed: [], kept: [], lessons: 2, removed: true });
    expect(existsSync(own)).toBe(false);
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(before);
    expect(nb(['place', 'shared'])).toEqual({
      code: 0,
      out: `shared: ${shared}\n  this directory does not use an own notebook (no project folders); nothing to move.\n`,
      err: '',
    });
    expect(shelves(shared)).toEqual(['build@acme-app.md', 'testing.md']);
  });

  test('own --json, and nb place counts shelves left in the shared notebook', () => {
    nb(['add', 'build@acme-app', 'a lesson']);
    const r = JSON.parse(nb(['place', 'own', '--json']).out);
    expect(r).toEqual({ kind: 'own', dir: own, created: true, moved: ['build@acme-app'], kept: [], lessons: 1, unversioned: false });
    writeFileSync(join(shared, 'late@acme-app.md'), '+1 written by a call that resolved before the folder existed\n');
    expect(nb(['place']).out).toContain('  1 shelf of acme-app is still in the shared notebook; `nb place own` moves them.\n');
    expect(JSON.parse(nb(['place', '--json']).out).stranded).toEqual(['late@acme-app']);
    expect(nb(['place', 'own']).out).toContain('moved 1 lesson (1 shelf) from the shared notebook: late@acme-app');
  });

  test('own warns when the shared notebook is a git repository and the folder is not', () => {
    git(shared, 'init', '-q');
    nb(['add', 'build@acme-app', 'a lesson']);
    expect(nb(['place', 'own']).out).toContain('warning: the shared notebook is a git repository and this folder is not');
  });

  test('nb place warns about a hand-made folder other users can read', () => {
    if (isWin) return; // POSIX modes only
    mkdirSync(own, { recursive: true, mode: 0o755 });
    expect(nb(['place']).out).toContain('warning: other users of this computer can read this folder');
  });

  test.each<[string, () => Record<string, string>, () => void, string]>([
    ['NB_DIR set', () => ({ NB_DIR: join(tmp, 'mine') }), () => {}, 'NB_DIR is set'],
    ['a device name', () => ({ NB_PROJECT_SLUG: 'con' }), () => {}, 'cannot be a folder name on Windows'],
    ['a name over 64 characters', () => ({ NB_PROJECT_SLUG: 'a'.repeat(65) }), () => {}, 'over 64'],
    ['a folder differing in case', () => ({}), () => mkdirSync(join(projects, 'Acme-App'), { recursive: true }), 'only in letter case'],
  ])('own refuses: %s, and changes nothing', (_label, envOf, setup, msg) => {
    const env = envOf();
    setup();
    nb(['add', 'build@acme-app', 'a lesson'], repo, env.NB_DIR ? env : {});
    const r = nb(['place', 'own', '--json'], repo, env);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).error.class).toBe('bad_args');
    expect(r.err).toContain(msg);
    expect(r.err).toContain('Nothing changed.');
    // readdir, not existsSync: on a case-insensitive disk `acme-app` is the hand-made `Acme-App`.
    expect(existsSync(projects) ? readdirSync(projects).filter((n) => n.toLowerCase() === 'acme-app' && n !== 'Acme-App') : []).toEqual([]);
  });

  test('own refuses a name from the folder, and outside a repository', () => {
    const noRemote = join(tmp, 'lonely');
    mkdirSync(noRemote);
    git(noRemote, 'init', '-q');
    expect(nb(['place', 'own'], noRemote).err).toContain('comes from its folder, which another copy of it may not share. Add an origin remote (it uploads nothing)');
    const plain = join(tmp, 'plain');
    mkdirSync(plain);
    expect(nb(['place', 'own'], plain).err).toContain('no project name here');
    expect(existsSync(projects)).toBe(false);
  });

  test('shared refuses two shelves that would arrive under one name, and changes nothing', () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    nb(['add', 'review', 'unscoped']);
    nb(['add', 'review@acme-app', 'scoped']);
    const r = nb(['place', 'shared']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('review@acme-app');
    expect(shelves(own)).toEqual(['review.md', 'review@acme-app.md']);
    expect(shelves(shared)).toEqual([]);
  });

  test('shared refuses a clash and a foreign file, and keeps the folder', () => {
    mkdirSync(own, { recursive: true });
    nb(['add', 'testing', 'own copy']);
    writeFileSync(join(shared, 'testing@acme-app.md'), '+1 shared copy\n');
    expect(nb(['place', 'shared']).err).toContain('testing@acme-app would clash in the shared notebook');
    rmSync(join(shared, 'testing@acme-app.md'));
    mkdirSync(join(own, '.git'));
    expect(nb(['place', 'shared']).err).toContain('holds files that are not lessons (.git)');
    expect(existsSync(join(own, 'testing.md'))).toBe(true);
  });

  test.skipIf(isWin)('a write that waited on the shared lock while the project got its folder refuses, and writes nothing (the guard asked again under the lock) [timing]', async () => {
    // Hold the shared notebook's lock the way nb does: a fresh `.nb.lock` folder.
    mkdirSync(join(shared, '.nb.lock'));
    writeFileSync(join(shared, '.nb.lock', 'owner'), '1.test');
    const p = spawn(process.execPath, [CLI, 'add', 'x@acme-app', 'a lesson that must not land', '--json'], { cwd: repo, env: childEnv() });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    const done = new Promise<number | null>((res) => p.on('close', res));
    // The add resolved the shared notebook (no folder yet) and now waits on the lock.
    await new Promise((r) => setTimeout(r, 1500));
    mkdirSync(own, { recursive: true, mode: 0o700 });
    rmSync(join(shared, '.nb.lock'), { recursive: true, force: true });
    const code = await done;
    // Never in the shared notebook. Normally the add was waiting and refuses; on a very
    // slow runner it may start after the folder exists and write to it, which is right too.
    expect(existsSync(join(shared, 'x@acme-app.md'))).toBe(false);
    if (code === 0) expect(readFileSync(join(own, 'x@acme-app.md'), 'utf-8')).toContain('must not land');
    else expect(JSON.parse(out).error.class).toBe('bad_args');
  });

  test('nb place lists a move left halfway, nb place own refuses, and nb place shared finishes it (issue #551)', () => {
    const d = join(projects, '.old-acme-app-999999999-0123456789abcdef');
    mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(join(d, 'build.md'), SHELF);
    expect(nb(['place']).out).toContain(`an earlier \`nb place shared\` stopped halfway and left 1 shelf in ${d}; nothing is lost. Do not delete that folder; run \`nb place shared\` to finish.`);
    expect(nb(['place', 'own'])).toMatchObject({ code: 1, err: expect.stringContaining('did not finish') });
    const r = nb(['place', 'shared', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ kind: 'shared', moved: ['build'], removed: true });
    expect(existsSync(d)).toBe(false);
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
    expect(nb(['place']).out).not.toContain('stopped halfway');
  });

  test('shared refuses >128-char destination and reports resumed .old-* work instead of "Nothing changed." (#659)', () => {
    const longProj = 'p'.repeat(64);
    const longShelf = 's'.repeat(65);
    const longOwn = join(projects, longProj);
    mkdirSync(longOwn, { recursive: true, mode: 0o700 });
    writeFileSync(join(longOwn, `${longShelf}.md`), '+1 long\n');
    const tooLong = nb(['place', 'shared'], repo, { NB_PROJECT_SLUG: longProj });
    expect(tooLong.code).toBe(1);
    expect(tooLong.err).toContain('130 chars');
    expect(tooLong.err).toContain('Nothing changed.');
    expect(existsSync(join(longOwn, `${longShelf}.md`))).toBe(true);

    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, '.nb.json'), '{}');
    const oldDir = join(projects, '.old-acme-app-999999999-0123456789abcdef');
    mkdirSync(oldDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(oldDir, 'rescued.md'), SHELF);
    const r = nb(['place', 'shared']);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain('Nothing changed.');
    expect(r.err).toContain('rescued');
    expect(r.err).toContain(oldDir);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(join(shared, 'rescued@acme-app.md'))).toBe(true);

    // Partially resumed `.old-*` (one shelf kept due to clash) + blocked `own` reports kept/left too.
    const partialOld = join(projects, '.old-acme-app-999999998-0123456789abcdef');
    mkdirSync(partialOld, { recursive: true, mode: 0o700 });
    writeFileSync(join(partialOld, 'rescued.md'), '+1 duplicate still in old\n');
    writeFileSync(join(partialOld, 'moved2.md'), '+1 moved ok\n');
    const r2 = nb(['place', 'shared']);
    expect(r2.code).toBe(1);
    expect(r2.err).toContain('Partially resumed');
    expect(r2.err).toContain('kept rescued');
    expect(r2.err).toContain(partialOld);
    expect(existsSync(join(partialOld, 'rescued.md'))).toBe(true);
    expect(existsSync(join(shared, 'moved2@acme-app.md'))).toBe(true);
  });

  test('shared --json emits one valid JSON object and exits 1 when incomplete (#676)', () => {
    const oldDir = join(projects, '.old-acme-app-999999-0123456789abcdef');
    mkdirSync(oldDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(shared, 'dup@acme-app.md'), '+1 shared\n');
    writeFileSync(join(oldDir, 'dup@acme-app.md'), '+1 old\n');
    const r = nb(['place', 'shared', '--json'], repo, { NB_PROJECT_SLUG: 'acme-app' });
    expect(r.code).toBe(1);
    expect(r.out.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(r.out)).toEqual({
      kind: 'shared',
      dir: shared,
      moved: [],
      renamed: [],
      kept: [{ shelf: 'dup@acme-app', why: 'a shelf of that name is already there' }],
      lessons: 0,
      removed: false,
      left: oldDir,
    });
    expect(existsSync(join(oldDir, 'dup@acme-app.md'))).toBe(true);
  });

  test('shared gives actionable recovery guidance for unresumable .old-* entries (#692)', () => {
    const oldLong = join(projects, '.old-acme-app-999999997-0123456789abcdef');
    mkdirSync(oldLong, { recursive: true, mode: 0o700 });
    const longName = 'a'.repeat(126);
    writeFileSync(join(oldLong, `${longName}.md`), '+1 too long\n');
    const rLong = nb(['place', 'shared'], repo, { NB_PROJECT_SLUG: 'acme-app' });
    expect(rLong.code).toBe(1);
    expect(rLong.err).toContain('cannot finish automatically');
    expect(rLong.err).toContain(`${longName}.md`);
    expect(rLong.err).toContain(oldLong);
    expect(rLong.err).not.toContain('run `nb place shared` again to finish');
    rmSync(oldLong, { recursive: true, force: true });

    const oldReadme = join(projects, '.old-acme-app-999999996-0123456789abcdef');
    mkdirSync(oldReadme, { recursive: true, mode: 0o700 });
    writeFileSync(join(oldReadme, 'README.md'), '# Reserved\n');
    const rReadme = nb(['place', 'shared'], repo, { NB_PROJECT_SLUG: 'acme-app' });
    expect(rReadme.code).toBe(1);
    expect(rReadme.err).toContain('cannot finish automatically');
    expect(rReadme.err).toContain('README.md');
    expect(rReadme.err).toContain(oldReadme);
    expect(rReadme.err).not.toContain('run `nb place shared` again to finish');
  });

  test.skipIf(isWin)('a place shared killed while it waits for the folder lock is finished by the next one [timing]', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    mkdirSync(join(own, '.nb.lock'));
    writeFileSync(join(own, '.nb.lock', 'owner'), '1.fake');
    const env = childEnv({ NB_STALE_LOCK_MS: '60000' });
    const child = spawn(process.execPath, [CLI, 'place', 'shared'], { cwd: repo, env, stdio: 'ignore' });
    const exited = new Promise((res) => child.on('exit', res));
    // The barrier: the child owns the shared lock (its pid in the owner file), so it is
    // now waiting for the folder's lock. Polled, never a fixed sleep.
    const ownerOfShared = (): string => {
      try {
        return readFileSync(join(shared, '.nb.lock', 'owner'), 'utf-8');
      } catch {
        return '';
      }
    };
    for (let i = 0; i < 1000 && !ownerOfShared().startsWith(`${child.pid}.`); i++) await new Promise((r) => setTimeout(r, 10));
    expect(ownerOfShared().startsWith(`${child.pid}.`)).toBe(true);
    child.kill('SIGKILL');
    await exited;
    rmSync(join(own, '.nb.lock'), { recursive: true, force: true });
    // The killed run's shared lock is left behind; a re-run steals it once stale (its folder
    // and its owner file both aged, as an hour after the kill).
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(shared, '.nb.lock', 'owner'), old, old);
    utimesSync(join(shared, '.nb.lock'), old, old);
    const r = nb(['place', 'shared']);
    expect(r.code).toBe(0);
    expect(existsSync(own)).toBe(false);
    expect(readFileSync(join(shared, 'build@acme-app.md'), 'utf-8')).toBe(SHELF);
  });

  test('a bad action is refused', () => {
    expect(nb(['place', 'mine'])).toMatchObject({ code: 1, err: expect.stringContaining('unknown action "mine"') });
    expect(nb(['place', 'own', 'extra']).code).toBe(1);
  });

  test.skipIf(isWin)('20 adds running during nb place own lose no lesson, counted across both notebooks [timing]', async () => {
    for (let i = 0; i < 30; i++) writeFileSync(join(shared, `s${i}@acme-app.md`), `+1 seed lesson ${i}\n`);
    const run = (args: string[]) =>
      new Promise<number | null>((res) => {
        const p = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: childEnv(), stdio: 'ignore' });
        p.on('close', res);
      });
    const adds = Array.from({ length: 20 }, (_, i) => run(['add', 'live@acme-app', `concurrent lesson ${i}`]));
    const codes = await Promise.all([run(['place', 'own']), ...adds]);
    expect(codes[0]).toBe(0);
    // A refused add (the guard, once the folder exists) is a loud failure, not a lost lesson.
    const read = (d: string): string => shelves(d).map((f) => readFileSync(join(d, f), 'utf-8')).join('');
    const all = read(shared) + read(own);
    const landed = Array.from({ length: 20 }, (_, i) => all.includes(`concurrent lesson ${i}\n`));
    landed.forEach((ok, i) => {
      if (!ok) expect(codes[i + 1], `add ${i} exited 0 but its lesson is nowhere`).not.toBe(0);
    });
    for (let i = 0; i < 30; i++) expect(all).toContain(`seed lesson ${i}\n`);
    expect(nb(['place', 'own']).code).toBe(0);
    expect(shelves(shared).filter((f) => f.endsWith('@acme-app.md'))).toEqual([]);
  });

  test.skipIf(isWin)('through the git wrapper, nb place own commits the shelves leaving the shared notebook', () => {
    git(shared, 'init', '-q');
    git(shared, 'config', 'user.email', 't@t');
    git(shared, 'config', 'user.name', 't');
    git(shared, 'config', 'commit.gpgsign', 'false');
    nb(['add', 'build@acme-app', 'a lesson']);
    git(shared, 'add', '-A');
    git(shared, 'commit', '-q', '-m', 'seed');
    const r = spawnSync(process.execPath, [WRAPPER, 'place', 'own'], { cwd: repo, env: childEnv(), encoding: 'utf-8', timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(git(shared, 'log', '-1', '--format=%s').trim()).toBe('nb place own');
    expect(git(shared, 'status', '--porcelain', '--', '*.md').trim()).toBe('');
    expect(git(shared, 'ls-files').split('\n')).not.toContain('build@acme-app.md');
  });
});

describe('placeOwn trusts only plain directories of this user (#622)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.skipIf(isWin)('projectsDir as a symbolic link is refused with NbError and target is untouched', async () => {
    const real = join(tmp, 'real-projects');
    mkdirSync(real);
    mkdirSync(join(home, '.agent-notebook'), { recursive: true });
    symlinkSync(real, projects);
    writeFileSync(join(shared, 'build@acme-app.md'), SHELF);
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({
      errorClass: 'bad_args',
      message: expect.stringContaining('not a plain folder of yours'),
    });
    expect(readdirSync(real)).toEqual([]);
    expect(shelves(shared)).toEqual(['build@acme-app.md']);
  });

  test.skipIf(isWin)('dangling projectsDir symbolic link is refused with NbError', async () => {
    mkdirSync(join(home, '.agent-notebook'), { recursive: true });
    symlinkSync(join(tmp, 'nowhere'), projects);
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({
      errorClass: 'bad_args',
      message: expect.stringContaining('not a plain folder of yours'),
    });
    expect(existsSync(join(tmp, 'nowhere'))).toBe(false);
  });

  test.skipIf(isWin)('parent of projectsDir as a symbolic link is refused before mkdirSync', async () => {
    const altHome = join(tmp, 'alt-home');
    const altProjects = join(altHome, '.agent-notebook', 'projects');
    const real = join(tmp, 'real-parent');
    mkdirSync(real);
    mkdirSync(altHome, { recursive: true });
    symlinkSync(real, dirname(altProjects));
    await expect(placeOwn(shared, altProjects, 'acme-app')).rejects.toMatchObject({
      errorClass: 'bad_args',
      message: expect.stringContaining('not a plain folder of yours'),
    });
    expect(readdirSync(real)).toEqual([]);
  });

  test('projectsDir as a regular file is refused with NbError', async () => {
    mkdirSync(dirname(projects), { recursive: true });
    writeFileSync(projects, 'not a dir');
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({
      errorClass: 'bad_args',
      message: expect.stringContaining('not a plain folder of yours'),
    });
    expect(readFileSync(projects, 'utf-8')).toBe('not a dir');
  });

  test.skipIf(isWin)('projectsDir owned by another user is refused with NbError', async () => {
    mkdirSync(projects, { recursive: true, mode: 0o700 });
    writeFileSync(join(shared, 'build@acme-app.md'), SHELF);
    vi.spyOn(process, 'getuid').mockReturnValue(4_000_000);
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({
      errorClass: 'bad_args',
      message: expect.stringContaining('not a plain folder of yours'),
    });
    expect(readdirSync(projects)).toEqual([]);
    expect(shelves(shared)).toEqual(['build@acme-app.md']);
  });
});

describe('unreadable folders abort instead of looking empty (#623)', () => {
  test('missing directory (ENOENT) still returns empty lists', () => {
    const missing = join(tmp, 'does-not-exist');
    expect(projectShelves(missing, 'acme-app')).toEqual([]);
    expect(allShelves(missing)).toEqual([]);
    expect(sharedBlockers(shared, missing, 'acme-app')).toEqual({ foreign: [], clashes: [] });
  });

  test.skipIf(isWin || isRoot)('chmod 0o300 on shelf helpers throws with directory and EACCES', () => {
    const locked = join(tmp, 'unreadable');
    mkdirSync(locked, { mode: 0o700 });
    writeFileSync(join(locked, 'build@acme-app.md'), SHELF);
    chmodSync(locked, 0o300);
    try {
      expect(() => projectShelves(locked, 'acme-app')).toThrow(new RegExp(`${locked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*EACCES`));
      expect(() => allShelves(locked)).toThrow(new RegExp(`${locked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*EACCES`));
      expect(() => sharedBlockers(shared, locked, 'acme-app')).toThrow(new RegExp(`${locked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*EACCES`));
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test.skipIf(isWin || isRoot)('placeOwn aborts without creating own or staging folder when shared is unreadable', async () => {
    writeFileSync(join(shared, 'build@acme-app.md'), SHELF);
    mkdirSync(projects, { recursive: true, mode: 0o700 });
    chmodSync(shared, 0o300);
    try {
      await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({ code: 'EACCES', message: expect.stringContaining(shared) });
      await expect(placeOwn(shared, projects, 'acme-app', {}, { onlyIfNoShelves: true })).rejects.toMatchObject({
        code: 'EACCES',
        message: expect.stringContaining(shared),
      });
    } finally {
      chmodSync(shared, 0o700);
    }
    expect(readdirSync(projects)).toEqual([]);
    expect(shelves(shared)).toEqual(['build@acme-app.md']);
  });

  test.skipIf(isWin || isRoot)('placeShared aborts before renaming when own is unreadable', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'build.md'), SHELF);
    chmodSync(own, 0o300);
    try {
      await expect(placeShared(shared, own, 'acme-app')).rejects.toMatchObject({ code: 'EACCES', message: expect.stringContaining(own) });
    } finally {
      chmodSync(own, 0o700);
    }
    expect(readdirSync(projects)).toEqual(['acme-app']);
    expect(shelves(own)).toEqual(['build.md']);
    expect(shelves(shared)).toEqual([]);
  });

  test.skipIf(isWin || isRoot)('unreadable leftover .old folder aborts placeOwn and placeShared without deleting it', async () => {
    const oldDir = join(projects, '.old-acme-app-999999999-0123456789abcdef');
    mkdirSync(oldDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(oldDir, 'build.md'), SHELF);
    chmodSync(oldDir, 0o300);
    try {
      await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({ code: 'EACCES', message: expect.stringContaining(oldDir) });
      await expect(placeShared(shared, own, 'acme-app')).rejects.toMatchObject({ code: 'EACCES', message: expect.stringContaining(oldDir) });
    } finally {
      chmodSync(oldDir, 0o700);
    }
    expect(existsSync(oldDir)).toBe(true);
    expect(shelves(oldDir)).toEqual(['build.md']);
    expect(shelves(shared)).toEqual([]);
  });
});

describe('non-ENOENT FS errors propagate in place-ops catch blocks (issue #638)', () => {
  const mkErr = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: injected`), { code });

  test('lessonsIn propagates EACCES/EFBIG from readShelf during placeOwn', async () => {
    const file = join(shared, 'build@acme-app.md');
    writeFileSync(file, SHELF);
    fsErrs.open.set(file, mkErr('EACCES'));
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({ code: 'EACCES' });
    expect(existsSync(own)).toBe(false);
    expect(existsSync(file)).toBe(true);

    fsErrs.open.set(file, mkErr('EFBIG'));
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toMatchObject({ code: 'EFBIG' });
  });

  test('freshLock propagates non-ENOENT lstatSync errors and returns false on ENOENT', () => {
    const oldDir = join(projects, `.old-acme-app-${process.pid}-0123456789abcdef`);
    mkdirSync(oldDir, { recursive: true, mode: 0o700 });
    const lockPath = join(oldDir, '.nb.lock');
    fsErrs.lstat.set(lockPath, mkErr('ENOENT'));
    expect(unfinishedMoves(projects, 'acme-app')).toEqual([{ dir: oldDir, pid: process.pid, shelves: [], inProgress: false }]);

    fsErrs.lstat.set(lockPath, mkErr('EACCES'));
    expect(() => unfinishedMoves(projects, 'acme-app')).toThrow(expect.objectContaining({ code: 'EACCES' }));
  });

  test('unfinishedMoves propagates non-ENOENT readdirSync errors and tolerates ENOENT/ENOTDIR', () => {
    fsErrs.readdir.set(projects, mkErr('ENOENT'));
    expect(unfinishedMoves(projects, 'acme-app')).toEqual([]);
    fsErrs.readdir.set(projects, mkErr('ENOTDIR'));
    expect(unfinishedMoves(projects, 'acme-app')).toEqual([]);
    fsErrs.readdir.set(projects, mkErr('EACCES'));
    expect(() => unfinishedMoves(projects, 'acme-app')).toThrow(expect.objectContaining({ code: 'EACCES' }));
  });

  test('linkAll propagates non-ENOENT lstatSync(src) errors and skips ENOENT', () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    const kept: { shelf: string; why: string }[] = [];
    const missingSrc = join(shared, 'gone.md');
    fsErrs.lstat.set(missingSrc, mkErr('ENOENT'));
    expect(linkAll(shared, own, ['gone'], kept).size).toBe(0);
    expect(kept).toEqual([]);

    const badSrc = join(shared, 'unreadable.md');
    writeFileSync(badSrc, SHELF);
    fsErrs.lstat.set(badSrc, mkErr('EIO'));
    expect(() => linkAll(shared, own, ['unreadable'], kept)).toThrow(expect.objectContaining({ code: 'EIO' }));
  });
});

describe('issue #706 place-ops regressions', () => {
  test('sharedBlockers flags a directory named .nb-usage.log and placeOwn refuses unremovable empty .old-*', async () => {
    mkdirSync(join(own, '.nb-usage.log'), { recursive: true, mode: 0o700 });
    writeFileSync(join(own, 'notes.md'), SHELF);
    expect(sharedBlockers(shared, own, 'acme-app')).toEqual({ foreign: ['.nb-usage.log'], clashes: [] });

    const r = await placeShared(shared, own, 'acme-app');
    expect(r.blocked).toEqual({ foreign: ['.nb-usage.log'], clashes: [] });
    expect(readdirSync(projects)).toEqual(['acme-app']);

    // If an empty .old-* already holds a .nb-usage.log directory, placeOwn refuses instead of ignoring finishOld() === false.
    rmSync(own, { recursive: true, force: true });
    const oldDir = join(projects, '.old-acme-app-999999-0123456789abcdef');
    mkdirSync(join(oldDir, '.nb-usage.log'), { recursive: true, mode: 0o700 });
    await expect(placeOwn(shared, projects, 'acme-app')).rejects.toThrow(/did not finish/);
    expect(existsSync(oldDir)).toBe(true);
  });

  test.skipIf(isWin)('linkAll and placeShared reuse a same-inode different-case destination without creating a duplicate hardlink', async () => {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    const src = join(own, 'foo.md');
    const existing = join(shared, 'FOO@acme-app.md');
    writeFileSync(src, SHELF);
    linkSync(src, existing);

    const r = await placeShared(shared, own, 'acme-app');
    expect(r).toMatchObject({ moved: ['foo'], kept: [], removed: true });
    expect(shelves(shared)).toEqual(['FOO@acme-app.md']);
    expect(existsSync(own)).toBe(false);
  });
});
