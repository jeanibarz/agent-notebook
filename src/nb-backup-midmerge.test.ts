import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Issue #399: nb-backup.sh must not stage/commit/push a store that is mid-merge
// or mid-rebase (`git add -A` would mark conflicts resolved and publish markers).
const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'nb-backup.sh');

let tmp: string;
let remote: string;
let a: string;

function git(cwd: string, ...args: string[]) {
  return spawnSync('git', args, { cwd, encoding: 'utf-8' });
}

function conflict(mode: 'merge' | 'rebase'): void {
  const b = join(tmp, 'B');
  writeFileSync(join(a, 'review.md'), '+1\tbase\n');
  git(a, 'add', '-A');
  git(a, 'commit', '-qm', 'init');
  git(a, 'push', '-q', 'origin', 'main');
  git(tmp, 'clone', '-q', remote, b);
  git(b, 'config', 'user.email', 't@t');
  git(b, 'config', 'user.name', 't');
  writeFileSync(join(b, 'review.md'), '+1\tbase\n+1\tfrom B\n');
  git(b, 'commit', '-qam', 'b');
  git(b, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(join(a, 'review.md'), '+1\tbase\n+1\tfrom A\n');
  git(a, 'commit', '-qam', 'a');
  git(a, 'fetch', '-q', 'origin');
  if (mode === 'merge') git(a, 'merge', 'origin/main');
  else git(a, 'rebase', 'origin/main');
}

function isolatedEnv(nbDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: nbDir, ...extra };
  // Isolate XDG_RUNTIME_DIR so parallel Vitest suites do not contend on one host-wide flock file (issue #673).
  delete env.XDG_RUNTIME_DIR;
  return env;
}

function run() {
  const r = spawnSync('bash', [script], { env: isolatedEnv(a), encoding: 'utf-8' });
  return { status: r.status, log: readFileSync(join(a, '.nb-backup.log'), 'utf-8') };
}

function remoteReview(): string {
  return git(remote, 'show', 'main:review.md').stdout;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nb-midmerge-'));
  remote = join(tmp, 'r.git');
  a = join(tmp, 'A');
  git(tmp, 'init', '-q', '-b', 'main', '--bare', remote);
  git(tmp, 'init', '-q', '-b', 'main', a);
  git(a, 'config', 'user.email', 't@t');
  git(a, 'config', 'user.name', 't');
  git(a, 'remote', 'add', 'origin', remote);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('nb-backup.sh refuses to conclude a conflicted merge/rebase (issue #399)', () => {
  test('mid-merge: no commit, no push, MERGE_HEAD kept, exits non-zero, one log line', () => {
    conflict('merge');
    expect(existsSync(join(a, '.git', 'MERGE_HEAD'))).toBe(true);
    const before = remoteReview();
    const { status, log } = run();
    expect(status).not.toBe(0);
    expect(log).toContain('MERGE IN PROGRESS');
    expect(log).not.toContain('committed straggler');
    expect(log).not.toContain('pushed');
    expect(existsSync(join(a, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(git(a, 'ls-files', '-u').stdout).not.toBe('');
    expect(remoteReview()).toBe(before);
    expect(remoteReview()).not.toMatch(/^<<<<<<<|^=======|^>>>>>>>/m);
    // lock released
    expect(existsSync(join(a, '.nb-git.lock'))).toBe(false);
  });

  test('mid-rebase: exits before the push step', () => {
    conflict('rebase');
    const before = remoteReview();
    const { status, log } = run();
    expect(status).not.toBe(0);
    expect(log).toContain('MERGE IN PROGRESS');
    expect(remoteReview()).toBe(before);
  });

  test('mid-merge with a busy .nb-git.lock: still exits before push and leaves lock intact', () => {
    conflict('merge');
    const lock = join(a, '.nb-git.lock');
    mkdirSync(lock);
    const before = remoteReview();
    const r = spawnSync('bash', [script], {
      env: isolatedEnv(a, { NB_BACKUP_GIT_LOCK_WAIT: '0' }),
      encoding: 'utf-8',
    });
    const log = readFileSync(join(a, '.nb-backup.log'), 'utf-8');
    expect(r.status).not.toBe(0);
    expect(log).toContain('MERGE IN PROGRESS');
    expect(log).not.toContain('pushed');
    expect(existsSync(lock)).toBe(true);
    expect(remoteReview()).toBe(before);
  });

  test('git add -A failure skips commit and push, unstages partial staging, and releases lock', () => {
    writeFileSync(join(a, 'review.md'), '+1\tbase\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-qm', 'init');
    git(a, 'push', '-q', 'origin', 'main');
    const before = remoteReview();
    writeFileSync(join(a, 'review.md'), '+1\tchanged\n');
    writeFileSync(join(a, 'partial.md'), '+1\tpartial\n');
    const binDir = join(tmp, 'bin-add');
    mkdirSync(binDir);
    const realGit = git(tmp, '--exec-path').stdout.trim() ? spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout.trim() : 'git';
    // Stage one file first, then exit 128 to simulate partial staging before git add -A fails (#724).
    writeFileSync(join(binDir, 'git'), `#!/bin/sh\nif [ "$1" = "add" ] && [ "$2" = "-A" ]; then "${realGit}" add partial.md; exit 128; fi\nexec "${realGit}" "$@"\n`);
    chmodSync(join(binDir, 'git'), 0o755);
    const r = spawnSync('bash', [script], {
      env: isolatedEnv(a, { PATH: `${binDir}:${process.env.PATH ?? ''}` }),
      encoding: 'utf-8',
    });
    const log = readFileSync(join(a, '.nb-backup.log'), 'utf-8');
    expect(r.status).toBe(1);
    expect(log).toContain('ADD FAILED');
    expect(log).not.toContain('committed straggler');
    expect(log).not.toContain('pushed');
    expect(git(a, 'diff', '--cached', '--name-only').stdout.trim()).toBe('');
    expect(existsSync(join(a, '.nb-git.lock'))).toBe(false);
    expect(remoteReview()).toBe(before);
  });

  test('git diff --cached --quiet non-1 exit skips commit and push, unstages changes, and releases lock', () => {
    writeFileSync(join(a, 'review.md'), '+1\tbase\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-qm', 'init');
    git(a, 'push', '-q', 'origin', 'main');
    const before = remoteReview();
    writeFileSync(join(a, 'review.md'), '+1\tchanged\n');
    const binDir = join(tmp, 'bin-diff');
    mkdirSync(binDir);
    const realGit = spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout.trim();
    writeFileSync(join(binDir, 'git'), `#!/bin/sh\ncase "$*" in *"diff --cached --quiet"*) exit 128;; esac\nexec "${realGit}" "$@"\n`);
    chmodSync(join(binDir, 'git'), 0o755);
    const r = spawnSync('bash', [script], {
      env: isolatedEnv(a, { PATH: `${binDir}:${process.env.PATH ?? ''}` }),
      encoding: 'utf-8',
    });
    const log = readFileSync(join(a, '.nb-backup.log'), 'utf-8');
    expect(r.status).toBe(1);
    expect(log).toContain('DIFF FAILED (exit 128)');
    expect(log).not.toContain('committed straggler');
    expect(log).not.toContain('pushed');
    expect(git(a, 'diff', '--cached', '--name-only').stdout.trim()).toBe('');
    expect(existsSync(join(a, '.nb-git.lock'))).toBe(false);
    expect(remoteReview()).toBe(before);
  });

  test('detached HEAD with a remote refuses to push', () => {
    writeFileSync(join(a, 'review.md'), '+1\tbase\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-qm', 'init');
    git(a, 'push', '-q', 'origin', 'main');
    git(a, 'checkout', '-q', '--detach', 'HEAD');
    const { status, log } = run();
    expect(status).not.toBe(0);
    expect(log).toContain('DETACHED HEAD');
    expect(log).not.toContain('pushed');
  });

  test('control: ordinary uncommitted changes still commit and push', () => {
    writeFileSync(join(a, 'review.md'), '+1\tbase\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-qm', 'init');
    writeFileSync(join(a, 'review.md'), '+1\tfine\n');
    const { status, log } = run();
    expect(status).toBe(0);
    expect(log).toContain('committed straggler changes');
    expect(remoteReview()).toContain('fine');
  });

  test.each(['main', 'master'])('empty repo on unborn %s branch pushes initial commit cleanly (issue #650)', (branch) => {
    const r2 = join(tmp, `r-${branch}.git`);
    const nb = join(tmp, `nb-${branch}`);
    git(tmp, 'init', '-q', '-b', branch, '--bare', r2);
    git(tmp, 'init', '-q', '-b', branch, nb);
    git(nb, 'config', 'user.email', 't@t');
    git(nb, 'config', 'user.name', 't');
    git(nb, 'remote', 'add', 'origin', r2);
    writeFileSync(join(nb, 'a.md'), '+1\thello\n');
    const r = spawnSync('bash', [script], { env: isolatedEnv(nb), encoding: 'utf-8' });
    const log = readFileSync(join(nb, '.nb-backup.log'), 'utf-8');
    expect(r.status).toBe(0);
    expect(log).toContain(`pushed ${branch} OK`);
    expect(log).not.toContain('invalid refspec');
    expect(git(r2, 'show', `${branch}:a.md`).stdout).toBe('+1\thello\n');
  });

  test.each(['CHERRY_PICK_HEAD', 'REVERT_HEAD'])('%s in progress: exits non-zero, preserves marker, does not commit or push (issue #660)', (marker) => {
    writeFileSync(join(a, 'review.md'), '+1\tbase\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-qm', 'init');
    git(a, 'push', '-q', 'origin', 'main');
    const before = remoteReview();
    writeFileSync(join(a, '.git', marker), '0'.repeat(40) + '\n');
    writeFileSync(join(a, 'new.md'), '+1\tstraggler\n');
    const { status, log } = run();
    expect(status).not.toBe(0);
    expect(log).toContain(`MERGE IN PROGRESS (${marker} present)`);
    expect(log).not.toContain('committed straggler');
    expect(log).not.toContain('pushed');
    expect(existsSync(join(a, '.git', marker))).toBe(true);
    expect(remoteReview()).toBe(before);
  });
});
