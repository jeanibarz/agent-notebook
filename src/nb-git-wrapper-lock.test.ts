import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  rmdirSync,
  mkdirSync,
  utimesSync,
  existsSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  lstatSync,
  readdirSync,
  renameSync,
  unlinkSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  chmodSync,
  constants as fsConstants,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

// Guards issue #271: the wrapper's git section used to run with no lock of its
// own, AFTER the package had already released its `.nb.lock`. Under the parallel
// subagent workloads this project anticipates, two wrapper processes interleave:
// process 1's `git add -A` stages BOTH its own and process 2's already-written
// .md, so one commit carries two changes under a single, mislabelled message and
// process 2 finds nothing staged — its commit silently dropped (or the two git
// invocations collide on index.lock). The fix wraps the whole read-modify-write
// (CLI write AND commit) in a per-NB_DIR `.nb-git.lock` mkdir spinlock that is
// fail-open. We drive the REAL wrapper against throwaway git repos and assert
// the serialization behavior end to end.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const wrapper = join(root, 'examples', 'nb-git-wrapper.mjs');
const source = readFileSync(wrapper, 'utf-8');

let nbDir: string;

/** A throwaway git repo seeded with one empty commit, so HEAD exists and commit
 *  counting starts from a known baseline. Identity lives in the repo config so no
 *  GIT_* env is needed. */
function seedRepo(dir: string): void {
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 't@t'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 't'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '--allow-empty', '-m', 'seed'], { stdio: 'ignore' });
}

function commitCount(dir: string): number {
  return Number(execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf-8' }).trim());
}

/** Subjects of the most recent `n` commits, newest first. */
function recentSubjects(dir: string, n: number): string[] {
  return execFileSync('git', ['-C', dir, 'log', `-${n}`, '--format=%s'], { encoding: 'utf-8' })
    .split('\n')
    .filter((l) => l.length > 0);
}

/** The files a single commit (by subject) changed — used to prove no bundling. */
function filesInCommitBySubject(dir: string, subject: string): string[] {
  const sha = execFileSync('git', ['-C', dir, 'log', '--format=%H', '--grep', `^${subject}$`, '-1'], {
    encoding: 'utf-8',
  }).trim();
  if (!sha) return [];
  return execFileSync('git', ['-C', dir, 'show', '--name-only', '--format=', sha], { encoding: 'utf-8' })
    .split('\n')
    .filter((l) => l.length > 0);
}

/** Drive the real wrapper synchronously. The wrapper resolves `agent-notebook`
 *  by self-reference to this repo's freshly-built dist/cli.js (pretest builds it). */
function runWrapper(args: string[], env: NodeJS.ProcessEnv = {}): number {
  const r = spawnSync('node', [wrapper, ...args], {
    env: { ...process.env, NB_DIR: nbDir, ...env },
    encoding: 'utf-8',
    timeout: 20000,
  });
  return r.status ?? 1;
}

/** Drive the real wrapper asynchronously, resolving with its exit code. */
function runWrapperAsync(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('node', [wrapper, ...args], {
      env: { ...process.env, NB_DIR: nbDir },
      stdio: 'ignore',
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  nbDir = mkdtempSync(join(tmpdir(), 'nb-git-wrapper-lock-'));
  seedRepo(nbDir);
});
afterEach(() => {
  rmSync(nbDir, { recursive: true, force: true });
});

describe('nb-git-wrapper git-section lock (issue #271)', () => {
  test('the source serializes the git section with a per-NB_DIR `.nb-git.lock`, distinct from `.nb.lock`', () => {
    // Pin the literal mechanism so a refactor that drops the lock fails here,
    // independent of the behavioral tests below.
    expect(source).toContain('withGitLock');
    expect(source).toContain('.nb-git.lock');
    // Atomic mkdir spinlock, not a flag file or a plain writeFile.
    expect(source).toMatch(/mkdirSync\(lock\)/);
    // Per-change staging is the bundling fix: stage everything except shelves,
    // then add back only this command's. Pin the exclude so a regression to a
    // bare `git add -A` (which bundles siblings' .md) fails here.
    expect(source).toContain(':(exclude)*.md');
    // The git lock must NOT reuse the package's own write lock name — sharing
    // `.nb.lock` would starve the CLI's write lock.
    expect(source).not.toMatch(/join\(\s*dir\s*,\s*['"]\.nb\.lock['"]\s*\)/);
    // Lesson-first: the lock lives in autoCommit (the git section), never around
    // the CLI write. The behavioral test below proves the lesson is written even
    // while the commit lock is held; here we pin that withGitLock is called from
    // autoCommit, not from main's run of the CLI.
    expect(source).toMatch(/async function autoCommit[\s\S]*?withGitLock\(/);
  });

  test('concurrent mutating commands each produce their own one-change commit (no bundling, no dropped commit) [timing]', async () => {
    // Warm up so `.gitignore` is already seeded and committed: a clean tree means
    // each later commit adds exactly ONE shelf file, making the no-bundling
    // assertion sharp.
    expect(runWrapper(['add', 'warmup', 'a baseline lesson'])).toBe(0);
    const before = commitCount(nbDir);

    // Fire several wrappers at once. This exercises BOTH guards end to end: the
    // per-change staging (so no commit bundles a sibling's already-written .md)
    // and the lock (so the concurrent git invocations don't collide on index.lock
    // and drop a commit). A wider fan-out raises the odds of a real interleave.
    const shelves = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota'];
    const codes = await Promise.all(shelves.map((s) => runWrapperAsync(['add', s, `lesson for ${s}`])));
    expect(codes.every((c) => c === 0)).toBe(true);

    // 1) No dropped commit: exactly one new commit per concurrent change.
    expect(commitCount(nbDir)).toBe(before + shelves.length);

    // 2) Accurate messages: the new commit subjects are exactly one per shelf.
    const expected = shelves.map((s) => `nb add ${s}`).sort();
    expect(recentSubjects(nbDir, shelves.length).sort()).toEqual(expected);

    // 3) No bundling: each commit changed exactly its own single shelf file.
    for (const s of shelves) {
      expect(filesInCommitBySubject(nbDir, `nb add ${s}`)).toEqual([`${s}.md`]);
    }
    // 10 wrapper runs (node + several git spawns each), 9 of them at once: over
    // Vitest's 5 s default on a loaded macOS runner (issue #485), so size the
    // timeout for it.
  }, 30_000);

  test('a global flag before the shelf (--json / --reason) still commits exactly that shelf, never dropped [timing]', () => {
    // Per-change staging must resolve the shelf the way the CLI does: --json,
    // --reason <code>, and --note <text> may precede the shelf, so reading raw
    // argv[1] would miss it, stage nothing, and DROP the commit (the file stays
    // untracked). Warm up first so each later commit is a clean, single-file one.
    expect(runWrapper(['add', 'warmup', 'a baseline lesson'])).toBe(0);

    // --json: a valueless global flag before the shelf.
    let before = commitCount(nbDir);
    expect(runWrapper(['add', '--json', 'viajson', 'a lesson added json-first'])).toBe(0);
    expect(existsSync(join(nbDir, 'viajson.md'))).toBe(true);
    expect(commitCount(nbDir)).toBe(before + 1); // committed, not dropped
    expect(filesInCommitBySubject(nbDir, 'nb add viajson')).toEqual(['viajson.md']);

    // --reason <code>: a global flag that CONSUMES its next token, before the shelf.
    before = commitCount(nbDir);
    expect(runWrapper(['add', '--reason', 'other', 'viareason', 'a lesson added reason-first'])).toBe(0);
    expect(existsSync(join(nbDir, 'viareason.md'))).toBe(true);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(filesInCommitBySubject(nbDir, 'nb add viareason')).toEqual(['viareason.md']);
    // Three sequential wrapper runs took 7.9 s on a loaded macOS runner, past
    // Vitest's 5 s default (issue #485).
  }, 30_000);

  test("a crashed wrapper's stale lock is reclaimed, so one dead process cannot wedge commits", () => {
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock); // an abandoned, stale lock dir from a crashed holder
    writeFileSync(join(lock, 'owner'), '99999.0000000000000000');
    // Age both lock and owner past the stale threshold (30s) so it reads as a crashed holder's.
    const past = new Date(Date.now() - 120_000);
    utimesSync(join(lock, 'owner'), past, past);
    utimesSync(lock, past, past);
    const before = commitCount(nbDir);

    // The wrapper must reclaim the stale lock and still commit — not give up, not
    // hang for the full budget.
    expect(runWrapper(['add', 'recovered', 'a lesson after a crash'])).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    // The lock is reclaimed, used, and released — never left behind.
    expect(existsSync(lock)).toBe(false);
  });

  test('a held `.nb-git.lock` blocks the COMMIT but NOT the lesson write (lesson-first invariant) [timing]', async () => {
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock); // a fresh (not stale) holder, so the wrapper waits rather than stealing
    const before = commitCount(nbDir);

    const done = runWrapperAsync(['add', 'blocked', 'a lesson that must survive']);
    // The lesson is written FIRST, before the git lock is ever taken, so it lands
    // on disk even while we hold the lock. Wait for it to appear (node boot + CLI).
    for (let i = 0; i < 100 && !existsSync(join(nbDir, 'blocked.md')); i++) await sleep(20);
    expect(existsSync(join(nbDir, 'blocked.md')), 'the lesson must be written despite the held lock').toBe(true);

    // ...but the COMMIT is serialized behind the lock: it must not land while we
    // hold it. Assert that as a sustained invariant for a spell.
    for (let i = 0; i < 10; i++) {
      await sleep(100);
      expect(commitCount(nbDir)).toBe(before);
    }

    // Release the lock; the wrapper then acquires it and commits.
    rmdirSync(lock);
    expect(await done).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    // Real-clock polling (up to 2 s for the lesson, 1 s of held lock) on top of a
    // wrapper run: wall-clock sensitive on a loaded runner (issue #485).
  }, 30_000);
});

// Guards issue #624: `.nb-git.lock` must use the same owner-token + `reap`-mutex
// protocol as `src/notebook.ts` and `examples/nb-backup.sh` — lstat (never follow
// symlinks), re-check directory type / owner token / staleness inside `reap`,
// random nonce on rename-aside, and owner-verified release.
describe('nb-git-wrapper owner-token + reap-mutex protocol (issue #624)', () => {
  /** Load the wrapper's lock helpers directly from source with injectable fs hooks
   *  so interleavings (stale-steal TOCTOU, rename nonce) are 100% deterministic. */
  function loadLockHelpers(overrides: {
    mkdirSync?: typeof mkdirSync;
    renameSync?: typeof renameSync;
    writeFileSync?: typeof writeFileSync;
    lstatSync?: typeof lstatSync;
  } = {}) {
    const start = source.indexOf('const GIT_LOCK_WAIT_MS =');
    const end = source.indexOf('// Mutating commands that accept');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const slice = source.slice(start, end);
    const fn = new Function(
      'deps',
      `const { join, randomBytes, writeFileSync, mkdirSync, rmdirSync, rmSync, renameSync, lstatSync, openSync, fstatSync, readSync, closeSync, unlinkSync, fsConstants } = deps;
${slice}
return { OWNER_FILE, REAP_DIR, GIT_LOCK_STALE_MS, readLockOwner, tryStealStaleGitLock, releaseGitLock, withGitLock };`,
    );
    return fn({
      join,
      randomBytes,
      writeFileSync: overrides.writeFileSync ?? writeFileSync,
      mkdirSync: overrides.mkdirSync ?? mkdirSync,
      rmdirSync,
      rmSync,
      renameSync: overrides.renameSync ?? renameSync,
      lstatSync: overrides.lstatSync ?? lstatSync,
      openSync,
      fstatSync,
      readSync,
      closeSync,
      unlinkSync,
      fsConstants,
    }) as {
      OWNER_FILE: string;
      REAP_DIR: string;
      GIT_LOCK_STALE_MS: number;
      readLockOwner: (lock: string) => string | null;
      tryStealStaleGitLock: (lock: string, staleMs: number) => boolean;
      releaseGitLock: (lock: string, token: string | null) => Promise<void>;
      withGitLock: <T>(dir: string, fn: () => Promise<T> | T) => Promise<T>;
    };
  }

  test('end-to-end: wrapper writes an owner token matching <pid>.<16 hex> and removes its lock cleanly', () => {
    const binDir = mkdtempSync(join(tmpdir(), 'nb-wrap-owner-bin-'));
    const observed = join(nbDir, '.observed-owner.txt');
    try {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
      const fakeGit = join(binDir, 'git');
      writeFileSync(
        fakeGit,
        `#!/bin/sh\nif [ -f "${join(nbDir, '.nb-git.lock', 'owner')}" ] && [ ! -L "${join(nbDir, '.nb-git.lock', 'owner')}" ]; then cat "${join(nbDir, '.nb-git.lock', 'owner')}" > "${observed}"; fi\nexec "${realGit}" "$@"\n`,
      );
      chmodSync(fakeGit, 0o755);
      expect(runWrapper(['add', 'alpha', 'check owner'], { PATH: `${binDir}:${process.env.PATH ?? ''}` })).toBe(0);
      expect(existsSync(observed)).toBe(true);
      expect(readFileSync(observed, 'utf-8')).toMatch(/^\d+\.[0-9a-f]{16}$/);
      expect(existsSync(join(nbDir, '.nb-git.lock'))).toBe(false);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('stale-steal TOCTOU (token-bearing): delayed waiter does NOT delete a replacement live holder lock', () => {
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock);
    const oldToken = '111.0000000000000001';
    const newToken = '222.0000000000000002';
    writeFileSync(join(lock, 'owner'), oldToken);
    const past = new Date(Date.now() - 120_000);
    utimesSync(join(lock, 'owner'), past, past);
    utimesSync(lock, past, past);

    let swapped = false;
    const { tryStealStaleGitLock, GIT_LOCK_STALE_MS } = loadLockHelpers({
      mkdirSync: ((p: Parameters<typeof mkdirSync>[0], opts?: Parameters<typeof mkdirSync>[1]) => {
        if (!swapped && String(p) === join(lock, 'reap')) {
          swapped = true;
          // Another stealer removed the stale lock and a live holder replaced it.
          rmSync(lock, { recursive: true, force: true });
          mkdirSync(lock);
          writeFileSync(join(lock, 'owner'), newToken);
        }
        return mkdirSync(p, opts);
      }) as typeof mkdirSync,
    });

    expect(tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS)).toBe(false);
    expect(swapped).toBe(true);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, 'owner'), 'utf-8')).toBe(newToken);
    expect(existsSync(join(lock, 'reap'))).toBe(false);
  });

  test('stale-steal TOCTOU (ownerless): delayed waiter does NOT delete a brand-new ownerless replacement dir', () => {
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock);
    const past = new Date(Date.now() - 120_000);
    utimesSync(lock, past, past);

    let swapped = false;
    let newIno = -1;
    const { tryStealStaleGitLock, GIT_LOCK_STALE_MS } = loadLockHelpers({
      mkdirSync: ((p: Parameters<typeof mkdirSync>[0], opts?: Parameters<typeof mkdirSync>[1]) => {
        if (!swapped && String(p) === join(lock, 'reap')) {
          swapped = true;
          const staleAside = `${lock}.pre`;
          renameSync(lock, staleAside);
          mkdirSync(lock); // keep staleAside so OS cannot reuse its inode
          newIno = lstatSync(lock).ino;
        }
        return mkdirSync(p, opts);
      }) as typeof mkdirSync,
    });

    expect(tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS)).toBe(false);
    expect(swapped).toBe(true);
    expect(existsSync(lock)).toBe(true);
    expect(lstatSync(lock).ino).toBe(newIno);
    expect(existsSync(join(lock, 'reap'))).toBe(false);
  });

  test('a lock with aged dir mtime but fresh owner mtime is NOT stolen', () => {
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock);
    const token = '222.abcdef0123456789';
    writeFileSync(join(lock, 'owner'), token);
    const past = new Date(Date.now() - 120_000);
    utimesSync(lock, past, past); // only dir aged; owner stays fresh

    const { tryStealStaleGitLock, GIT_LOCK_STALE_MS } = loadLockHelpers();
    expect(tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, 'owner'), 'utf-8')).toBe(token);
  });

  test('owner-verified release: a holder whose lock was stolen does NOT remove the new holder lock', async () => {
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock);
    const newToken = '222.newtoken11111111';
    writeFileSync(join(lock, 'owner'), newToken);

    const { releaseGitLock } = loadLockHelpers();
    await releaseGitLock(lock, '111.oldtoken00000000');
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, 'owner'), 'utf-8')).toBe(newToken);
    expect(existsSync(join(lock, 'reap'))).toBe(false);

    // Control: the real owner releases cleanly.
    await releaseGitLock(lock, newToken);
    expect(existsSync(lock)).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('symlink at .nb-git.lock (and owner) is not followed, stolen, or removed', async () => {
    const target = mkdtempSync(join(tmpdir(), 'nb-git-lock-symtarget-'));
    const lock = join(nbDir, '.nb-git.lock');
    const past = new Date(Date.now() - 120_000);
    try {
      utimesSync(target, past, past);
      symlinkSync(target, lock, 'dir');

      const { tryStealStaleGitLock, releaseGitLock, readLockOwner, GIT_LOCK_STALE_MS } = loadLockHelpers();
      expect(tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS)).toBe(false);
      await releaseGitLock(lock, '111.0000000000000001');
      expect(lstatSync(lock).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(true);
      expect(readdirSync(target)).toEqual([]);

      // Symlink planted at `<real-lock>/owner` is ignored by readLockOwner.
      unlinkSync(lock);
      mkdirSync(lock);
      const secret = join(target, 'secret.txt');
      writeFileSync(secret, '999.0000000000000000');
      symlinkSync(secret, join(lock, 'owner'));
      expect(readLockOwner(lock)).toBeNull();
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  test('stale rename-aside uses a random nonce per steal', () => {
    const lock = join(nbDir, '.nb-git.lock');
    const asides: string[] = [];
    const { tryStealStaleGitLock, GIT_LOCK_STALE_MS } = loadLockHelpers({
      renameSync: ((from: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) => {
        asides.push(String(to));
        return renameSync(from, to);
      }) as typeof renameSync,
    });
    const past = new Date(Date.now() - 120_000);
    for (let i = 0; i < 2; i++) {
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner'), `${100 + i}.000000000000000${i}`);
      utimesSync(join(lock, 'owner'), past, past);
      utimesSync(lock, past, past);
      expect(tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS)).toBe(true);
    }
    expect(asides).toHaveLength(2);
    expect(asides[0]).toMatch(/\.nb-git\.lock\.stale\.\d+\.[0-9a-f]{16}$/);
    expect(asides[1]).toMatch(/\.nb-git\.lock\.stale\.\d+\.[0-9a-f]{16}$/);
    expect(asides[0]).not.toBe(asides[1]);
  });

  test('ownerless stale-steal checks birthtime inside reap and backs off when fresh or unsupported (issue #660)', async () => {
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock);
    const past = new Date(Date.now() - 120_000);
    utimesSync(lock, past, past);

    // Fresh birthtime (mocked so macOS APFS — where utimesSync back-dates st_birthtime —
    // also exercises the guard) must NOT be stolen.
    const real = loadLockHelpers();
    const freshBirthMs = Date.now();
    const freshBirth = loadLockHelpers({
      lstatSync: ((p: Parameters<typeof lstatSync>[0]) => {
        const st = lstatSync(p);
        if (String(p) === lock) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { birthtimeMs: freshBirthMs });
        return st;
      }) as typeof lstatSync,
    });
    expect(freshBirth.tryStealStaleGitLock(lock, freshBirth.GIT_LOCK_STALE_MS)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(join(lock, 'reap'))).toBe(false);

    // Unsupported birthtime (0) fails safe (does not steal). Re-age mtime because
    // the prior mkdir/rmdir of `reap` bumped lock mtime to now.
    utimesSync(lock, past, past);
    let noBirthLockStats = 0;
    const noBirth = loadLockHelpers({
      lstatSync: ((p: Parameters<typeof lstatSync>[0]) => {
        const st = lstatSync(p);
        if (String(p) === lock) {
          noBirthLockStats++;
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { birthtimeMs: 0 });
        }
        return st;
      }) as typeof lstatSync,
    });
    expect(noBirth.tryStealStaleGitLock(lock, noBirth.GIT_LOCK_STALE_MS)).toBe(false);
    expect(noBirthLockStats).toBeGreaterThanOrEqual(2); // reached re-check inside `reap`
    expect(existsSync(lock)).toBe(true);

    // Also confirm the unmocked path refuses to steal when the OS kept birthtime fresh.
    const realBirth = lstatSync(lock).birthtimeMs;
    if (realBirth > 0 && Date.now() - realBirth < 10_000) {
      utimesSync(lock, past, past);
      expect(real.tryStealStaleGitLock(lock, real.GIT_LOCK_STALE_MS)).toBe(false);
      expect(existsSync(lock)).toBe(true);
      expect(existsSync(join(lock, 'reap'))).toBe(false);
    }

    // Genuinely aged birthtime IS still stolen.
    await new Promise((r) => setTimeout(r, 80));
    if (lstatSync(lock).birthtimeMs > 0) {
      expect(real.tryStealStaleGitLock(lock, 40)).toBe(true);
      expect(existsSync(lock)).toBe(false);
    }
  });

  test('withGitLock only claims ownerless hold on ENOSPC/EDQUOT without owner file (issue #660)', async () => {
    const lock = join(nbDir, '.nb-git.lock');
    const mkErr = (code: string) => Object.assign(new Error(code), { code });

    // Non-ENOSPC/EDQUOT errors on an empty ownerless lock we just created remove it
    // via rmdir (issue #697) without claiming held=true.
    for (const code of ['ENOTDIR', 'ELOOP', 'EACCES']) {
      const h = loadLockHelpers({
        writeFileSync: (() => {
          throw mkErr(code);
        }) as typeof writeFileSync,
      });
      await h.withGitLock(nbDir, () => 'ok');
      expect(existsSync(lock), code).toBe(false);
    }

    // Non-ENOSPC/EDQUOT error with an owner entry present must NOT remove the lock.
    const hOwnerPresent = loadLockHelpers({
      writeFileSync: (() => {
        writeFileSync(join(lock, 'owner'), '888.foreign000000000');
        throw mkErr('ELOOP');
      }) as typeof writeFileSync,
    });
    await hOwnerPresent.withGitLock(nbDir, () => 'ok');
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, 'owner'), 'utf-8')).toBe('888.foreign000000000');
    rmSync(lock, { recursive: true, force: true });

    // ENOSPC with an owner file present must NOT delete the foreign lock.
    const hForeign = loadLockHelpers({
      writeFileSync: (() => {
        writeFileSync(join(lock, 'owner'), '999.foreign000000000');
        throw mkErr('ENOSPC');
      }) as typeof writeFileSync,
    });
    await hForeign.withGitLock(nbDir, () => 'ok');
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, 'owner'), 'utf-8')).toBe('999.foreign000000000');
    rmSync(lock, { recursive: true, force: true });

    // ENOSPC on a genuine ownerless dir falls back to unowned hold and releases cleanly.
    const hSpc = loadLockHelpers({
      writeFileSync: (() => {
        throw mkErr('ENOSPC');
      }) as typeof writeFileSync,
    });
    await hSpc.withGitLock(nbDir, () => 'ok');
    expect(existsSync(lock)).toBe(false);
  });

  test('GIT_LOCK_STALE_MS exceeds worst-case git op timeouts and does not steal a 35s-old live lock (issue #680)', () => {
    const { tryStealStaleGitLock, GIT_LOCK_STALE_MS } = loadLockHelpers();
    expect(GIT_LOCK_STALE_MS).toBeGreaterThanOrEqual(60_000);
    const lock = join(nbDir, '.nb-git.lock');
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), '333.live000000000000');
    const thirtyFiveSecAgo = new Date(Date.now() - 35_000);
    utimesSync(join(lock, 'owner'), thirtyFiveSecAgo, thirtyFiveSecAgo);
    utimesSync(lock, thirtyFiveSecAgo, thirtyFiveSecAgo);
    expect(tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });
});
