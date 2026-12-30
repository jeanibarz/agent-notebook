import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  chmodSync,
  mkdirSync,
  rmdirSync,
  utimesSync,
  symlinkSync,
  lstatSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

// Guards issue #210: nb-backup.sh must NOT open its single-instance lock on a
// fixed, world-writable `/tmp/agent-notebook-backup.lock` (CWE-377). On a
// multi-user host that shared path lets any other user squat the lock (denying
// your backup) or plant a symlink that `exec 9>` follows and truncates. The
// lock must be user-scoped: the per-user `$XDG_RUNTIME_DIR` (0700, private) when
// it points at a writable dir, else the user-owned `$NB_DIR`. We drive the REAL
// script and assert its behavior, and pin that the fixed shared path is gone.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const script = join(root, 'examples', 'nb-backup.sh');
const source = readFileSync(script, 'utf-8');

const hasFlock = spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0;
const hasTimeout = spawnSync('timeout', ['--version'], { stdio: 'ignore' }).status === 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dir: string;
let xdg: string;

/** A throwaway NB_DIR that is a git repo with no remote, so the script creates
 *  its lock, finds nothing to push, and exits 0 without touching the network. */
function seedRepo(): void {
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 't@t'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 't'], { stdio: 'ignore' });
}

/** Run the real script; `xdgDir === null` removes XDG_RUNTIME_DIR from the env,
 *  a string (including '') sets it. Returns the script's exit code. */
function run(xdgDir: string | null): number {
  const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir };
  if (xdgDir === null) delete env.XDG_RUNTIME_DIR;
  else env.XDG_RUNTIME_DIR = xdgDir;
  const r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
  return r.status ?? 1;
}

/** The lock patterns the shipped git-versioning recipe tells users to gitignore. */
function recipeGitignoreLine(): string {
  const doc = readFileSync(join(root, 'docs', 'harness-setup.md'), 'utf-8');
  const line = doc.split('\n').find((l) => l.includes('printf') && l.includes('> .gitignore'));
  expect(line, 'recipe should contain a `printf ... > .gitignore` line').toBeTruthy();
  return line!;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-nbdir-'));
  xdg = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-xdg-'));
  seedRepo();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(xdg, { recursive: true, force: true });
});

describe('nb-backup.sh lock path is user-scoped (issue #210, CWE-377)', () => {
  test('the fixed world-writable /tmp lock path is gone from the source', () => {
    expect(source).not.toContain('/tmp/agent-notebook-backup.lock');
    // The lock dir must be derived from a per-user location, never a fixed /tmp
    // name, and the lock file hangs off it.
    expect(source).toMatch(/LOCK_DIR="\$\{XDG_RUNTIME_DIR:-\$\{?NB_DIR\}?\}"/);
    expect(source).toMatch(/LOCK_FILE="\$\{?LOCK_DIR\}?\/\.nb-backup\.lock"/);
  });

  test.skipIf(!hasFlock)('with a writable XDG_RUNTIME_DIR, the lock lands in that private per-user dir', () => {
    expect(run(xdg)).toBe(0);
    expect(existsSync(join(xdg, '.nb-backup.lock'))).toBe(true);
    // Not inside the repo, and not the old shared /tmp name.
    expect(existsSync(join(dir, '.nb-backup.lock'))).toBe(false);
  });

  test.skipIf(!hasFlock)('without XDG_RUNTIME_DIR, the lock falls back to the user-owned NB_DIR', () => {
    expect(run(null)).toBe(0);
    expect(existsSync(join(dir, '.nb-backup.lock'))).toBe(true);
  });

  test.skipIf(!hasFlock)('an empty XDG_RUNTIME_DIR is treated as unset, not as "/" (pins `:-`, not `-`)', () => {
    // A `-` instead of `:-` would make XDG_RUNTIME_DIR="" expand to "" and write
    // the lock at `/.nb-backup.lock`; `:-` must fall back to NB_DIR instead.
    expect(run('')).toBe(0);
    expect(existsSync(join(dir, '.nb-backup.lock'))).toBe(true);
    expect(existsSync('/.nb-backup.lock')).toBe(false);
  });

  test.skipIf(!hasFlock)('XDG_RUNTIME_DIR set to a non-writable/absent dir falls back to NB_DIR (no silent skip)', () => {
    // If `exec 9>` targeted an unwritable XDG dir it would fail and the run would
    // silently skip. The guard must fall back to the user-owned NB_DIR instead.
    const gone = join(xdg, 'does-not-exist');
    expect(run(gone)).toBe(0);
    expect(existsSync(join(dir, '.nb-backup.lock'))).toBe(true);
    expect(existsSync(join(gone, '.nb-backup.lock'))).toBe(false);
  });

  test.skipIf(!hasFlock)('the NB_DIR fallback lock is gitignored by the shipped recipe, so it is never committed', () => {
    // Use the exact patterns the git-versioning recipe writes, not a local guess,
    // so this test fails if the recipe ever stops covering the lock file.
    const recipeLine = recipeGitignoreLine();
    expect(recipeLine).toContain('.nb-backup.*'); // the pattern that must cover the lock
    const patterns = [...recipeLine.matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((t) => t !== '%s\\n');
    writeFileSync(join(dir, '.gitignore'), patterns.join('\n') + '\n', 'utf-8');

    expect(run(null)).toBe(0);
    // The lock must actually have been created — otherwise the status check below
    // is vacuous.
    expect(existsSync(join(dir, '.nb-backup.lock'))).toBe(true);
    const tracked = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf-8' });
    expect(tracked).not.toContain('.nb-backup.lock');

    // Control: without the recipe's .gitignore, git WOULD see the lock — proving
    // the assertion above can fail, so it is the gitignore doing the work.
    unlinkSync(join(dir, '.gitignore'));
    const bare = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf-8' });
    expect(bare).toContain('.nb-backup.lock');
  });

  test.skipIf(!hasFlock)('a second run skips (exit 0) while another holds the lock — the lock still works', async () => {
    const lockPath = join(dir, '.nb-backup.lock');
    const ready = join(dir, '.holder-ready');
    const release = join(dir, '.holder-release');
    writeFileSync(release, '', 'utf-8'); // holder waits while this exists
    // Holder: acquire the exact lock path the script will use, signal readiness,
    // hold until the test deletes `release`. Marker-file sync, no timing races.
    const holder = spawn(
      'bash',
      ['-c', `exec 9>"${lockPath}"; flock -x -n 9 || exit 3; : > "${ready}"; while [ -e "${release}" ]; do sleep 0.02; done`],
      { stdio: 'ignore' },
    );
    try {
      for (let i = 0; i < 250 && !existsSync(ready); i++) await sleep(20); // up to ~5s
      expect(existsSync(ready), 'holder should have acquired the lock').toBe(true);

      expect(run(null)).toBe(0); // contended run skips cleanly, not errors
      const logTxt = readFileSync(join(dir, '.nb-backup.log'), 'utf-8');
      expect(logTxt).toContain('another nb-backup run is in progress');
    } finally {
      unlinkSync(release); // let the holder exit and release the lock
      await new Promise<void>((res) => holder.on('exit', () => res()));
    }
  });
});

// Shell source with comment-only lines stripped, so the static checks below match
// real code — not the explanatory comments that happen to mention the same flags.
// Without this, a commented-out guard (`# export GIT_TERMINAL_PROMPT=0`) or the
// header ENV docs would satisfy the assertions even if the real line were deleted.
const codeOnly = source
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

/** True once a lock file can be re-acquired with a non-blocking flock — i.e. the
 *  previous holder has released fd 9. This is the real "the lock is free again"
 *  probe, as opposed to merely checking the lock FILE exists (it is never
 *  deleted, so its existence proves nothing about whether fd 9 is still held). */
function lockIsFree(lockPath: string): boolean {
  return spawnSync('bash', ['-c', `exec 9>"${lockPath}"; flock -n 9`]).status === 0;
}

describe('nb-backup.sh push fails fast instead of hanging on a credential prompt (issue #272)', () => {
  test('the push suppresses interactive git/ssh prompts (real code, not comments)', () => {
    // Without these, an expired credential, an SSH passphrase, or an unknown-host
    // prompt makes an unattended push block forever; because the push holds the
    // lock (fd 9) for its whole life, a hung push wedges every later run. Pin the
    // real guard lines (comments stripped) so a refactor can't silently drop them.
    expect(codeOnly).toMatch(/^\s*export GIT_TERMINAL_PROMPT=0\s*$/m);
    // GIT_SSH_COMMAND is defaulted to batch mode + a bounded connect, and only
    // when the user has not set it, so a custom ssh wrapper still wins.
    expect(codeOnly).toMatch(/^\s*if\s+\[\s+-z\s+"\$\{GIT_SSH_COMMAND:-\}"\s+\]/m);
    expect(codeOnly).toMatch(/^\s*export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=\d+"/m);
  });

  test('the push is wrapped in `timeout` when available, as a hard backstop', () => {
    // A finite ceiling guarantees the lock is released even if a credential helper
    // hangs some other way. It must be conditional on `timeout` existing (absent on
    // stock macOS) so the script never wedges where the command is missing.
    expect(codeOnly).toMatch(/command\s+-v\s+timeout/);
    expect(codeOnly).toMatch(/timeout\s+"\$PUSH_TIMEOUT"\s+git\s+push/);
    // The operator override is the real assignment, not just a mention in the docs.
    expect(codeOnly).toMatch(/PUSH_TIMEOUT="\$\{NB_BACKUP_PUSH_TIMEOUT:-\d+\}"/);
  });

  // Behavioral coverage of the DEFAULT (user has not set GIT_SSH_COMMAND): the
  // script must hand ssh `-o BatchMode=yes` (so passphrase/host-key prompts become
  // an immediate error) and export GIT_TERMINAL_PROMPT=0, then fail fast and
  // release the lock. We stub `ssh` first on PATH to capture what git actually ran.
  test.skipIf(!hasFlock)(
    'with GIT_SSH_COMMAND unset, the default passes ssh BatchMode and sets GIT_TERMINAL_PROMPT=0, then releases the lock',
    () => {
      writeFileSync(join(dir, 'note.txt'), 'x', 'utf-8');
      execFileSync('git', ['-C', dir, 'add', 'note.txt'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'git@nb-backup.invalid:repo.git'], {
        stdio: 'ignore',
      });

      const binDir = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-bin-'));
      const record = join(dir, 'ssh-invocation.txt');
      const stubSsh = join(binDir, 'ssh');
      // Record the argv git passed and the terminal-prompt env it exported, then
      // fail like a real ssh connection error (255) so the push returns at once.
      writeFileSync(
        stubSsh,
        `#!/bin/sh\n{ echo "ARGS: $*"; echo "GIT_TERMINAL_PROMPT=\${GIT_TERMINAL_PROMPT-<unset>}"; } > "${record}"\nexit 255\n`,
        'utf-8',
      );
      chmodSync(stubSsh, 0o755);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NB_DIR: dir,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      };
      delete env.XDG_RUNTIME_DIR; // lock falls back into NB_DIR
      delete env.GIT_SSH_COMMAND; // force the script's default branch

      const r = spawnSync('bash', [script], { env, stdio: 'ignore', timeout: 30_000 });

      expect(r.status).toBe(1); // a failed push keeps the existing retry-next-run path
      const rec = readFileSync(record, 'utf-8');
      expect(rec).toContain('BatchMode=yes'); // the default actually reaches ssh
      expect(rec).toContain('ConnectTimeout=30');
      expect(rec).toContain('GIT_TERMINAL_PROMPT=0'); // exported for git's own prompts
      // The stub exited, so the push released fd 9: the lock is genuinely free again.
      expect(lockIsFree(join(dir, '.nb-backup.lock'))).toBe(true);

      rmSync(binDir, { recursive: true, force: true });
    },
    30_000,
  );

  // Backstop: even a transport that NEVER responds (not merely one that errors)
  // must not hang the run. GNU `timeout` runs the push in its own process group
  // and kills the whole group on expiry, so the script exits, logs, and releases
  // the lock instead of holding fd 9 forever and wedging every subsequent run.
  test.skipIf(!hasTimeout || !hasFlock)(
    'a push that stalls on the SSH transport is killed by the timeout wrapper, releasing the lock',
    () => {
      writeFileSync(join(dir, 'note.txt'), 'x', 'utf-8');
      execFileSync('git', ['-C', dir, 'add', 'note.txt'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'git@nb-backup.invalid:repo.git'], {
        stdio: 'ignore',
      });
      // Fake ssh: ignore git's args and block far longer than the push timeout, so
      // the push can only end by being killed — proving the timeout wrapper fires.
      const fakeSsh = join(dir, 'slow-ssh.sh');
      writeFileSync(fakeSsh, '#!/bin/sh\nexec sleep 30\n', 'utf-8');
      chmodSync(fakeSsh, 0o755);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NB_DIR: dir,
        NB_BACKUP_PUSH_TIMEOUT: '2',
        GIT_SSH_COMMAND: fakeSsh, // the script must respect a user-set GIT_SSH_COMMAND
      };
      delete env.XDG_RUNTIME_DIR; // lock falls back into NB_DIR

      const started = Date.now();
      // `stdio: 'ignore'` so no inherited pipe can stall this spawn past the exit.
      const r = spawnSync('bash', [script], { env, stdio: 'ignore', timeout: 30_000 });
      const elapsedMs = Date.now() - started;

      // The run returned on its own (not force-killed by the spawn timeout) and
      // near the 2s push cap — nowhere near the 30s fake-ssh sleep.
      expect(r.signal, 'script should exit on its own, not be force-killed').toBeNull();
      expect(elapsedMs).toBeLessThan(20_000);
      // A killed push is a failed push: exit 1 and the existing retry-next-run log.
      expect(r.status).toBe(1);
      expect(readFileSync(join(dir, '.nb-backup.log'), 'utf-8')).toContain('PUSH FAILED');
      // The whole process group was killed, so fd 9 is released — not held by a
      // lingering transport child. A fresh contender can now acquire the lock.
      expect(lockIsFree(join(dir, '.nb-backup.lock'))).toBe(true);
    },
    30_000,
  );
});

// Guards issue #274: the straggler step used a bare `git add -A`, and LOG_FILE
// (`$NB_DIR/.nb-backup.log`) lives inside the worktree. A store set up WITHOUT the
// git-versioning recipe has no .gitignore, so every run staged the log line the
// PREVIOUS run had just written — an unbroken chain of "nb-backup <date>" commits
// that each carry only the last run's log, never the idempotent no-op the header
// promises. The fix seeds/tops up NB_DIR/.gitignore with the shipped recipe's
// patterns before `git add -A`. These tests drive the REAL script and pin that
// behavior end to end; none of them need `flock` (the script runs lockless when
// it is absent and the result is the same).
describe('nb-backup.sh seeds .gitignore so the straggler commit is idempotent (issue #274)', () => {
  /** Commit count on HEAD; 0 before the first commit (git errors on an unborn HEAD). */
  function commitCount(): number {
    const r = spawnSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf-8' });
    return r.status === 0 ? parseInt(r.stdout.trim() || '0', 10) : 0;
  }

  /** The patterns the shipped recipe's `printf ... > .gitignore` writes. */
  function recipePatterns(): string[] {
    return [...recipeGitignoreLine().matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((t) => t !== '%s\\n');
  }

  test('a store set up without the recipe stops churning a commit of its own log every run', () => {
    // No .gitignore (the recipe was never run) and a real shelf to back up.
    writeFileSync(join(dir, 'build-and-test.md'), 'first lesson\n', 'utf-8');

    // Run 1: seeds .gitignore, commits the straggler shelf + the ignore file.
    expect(run(null)).toBe(0);
    const afterFirst = commitCount();
    expect(afterFirst).toBeGreaterThan(0);

    // The script wrote its own log into NB_DIR...
    const logPath = join(dir, '.nb-backup.log');
    expect(existsSync(logPath)).toBe(true);
    // ...but the seeded ignore keeps it out of git, so there is nothing new to
    // stage next time. Without the fix the log line this run wrote would be an
    // uncommitted change the next run commits, and so on without end.
    expect(execFileSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf-8' })).not.toContain('.nb-backup.log');

    // Runs 2 and 3 are genuine no-ops: the commit count must not grow.
    expect(run(null)).toBe(0);
    expect(run(null)).toBe(0);
    expect(commitCount()).toBe(afterFirst);

    // The no-op is real, not vacuous: the log IS on disk and git reports it
    // ignored (`!!`), not untracked — so it is the seeded ignore doing the work,
    // and without it this file would be the churning uncommitted change.
    const ignored = execFileSync('git', ['-C', dir, 'status', '--porcelain', '--ignored'], {
      encoding: 'utf-8',
    });
    expect(ignored).toMatch(/^!! \.nb-backup\.log$/m);
  });

  test('a .gitignore missing only some patterns gets exactly the missing ones appended (migration case)', () => {
    // A recipe-era store created before `.nb-backup.*` was added to the recipe: it
    // already ignores most transient files but not this script's own log, so it
    // kept churning until this run tops it up.
    const partial = ['.nb-usage.log*', '.nb.lock', '*.tmp', '.retro-*'];
    writeFileSync(join(dir, '.gitignore'), partial.join('\n') + '\n', 'utf-8');
    expect(run(null)).toBe(0);

    const lines = readFileSync(join(dir, '.gitignore'), 'utf-8').split('\n').filter(Boolean);
    // The previously-missing pattern was added...
    expect(lines).toContain('.nb-backup.*');
    // ...and every recipe pattern now appears EXACTLY once: only the missing one
    // is appended, the already-present ones are not re-added as duplicates.
    for (const pat of recipePatterns()) {
      expect(lines.filter((l) => l === pat)).toHaveLength(1);
    }
  });

  test('the auto-seeded .gitignore uses the shipped recipe patterns (kept in one place)', () => {
    writeFileSync(join(dir, 'build-and-test.md'), 'x\n', 'utf-8');
    expect(existsSync(join(dir, '.gitignore'))).toBe(false); // recipe never run
    expect(run(null)).toBe(0);

    const seeded = readFileSync(join(dir, '.gitignore'), 'utf-8').split('\n');
    // Every pattern the recipe would write is present, so the script and the doc
    // never drift into covering different transient files.
    const patterns = recipePatterns();
    for (const pat of patterns) expect(seeded).toContain(pat);
    // The pattern that actually covers this script's own log must be among them.
    expect(patterns).toContain('.nb-backup.*');
  });

  test('a pre-existing custom .gitignore is preserved and topped up without gluing lines', () => {
    // User's own ignore, with NO trailing newline and none of our patterns.
    writeFileSync(join(dir, '.gitignore'), 'node_modules', 'utf-8');
    expect(run(null)).toBe(0);

    const lines = readFileSync(join(dir, '.gitignore'), 'utf-8').split('\n');
    expect(lines).toContain('node_modules'); // user content kept verbatim
    expect(lines).toContain('.nb-backup.*'); // our pattern appended
    // The absent trailing newline must not glue our first pattern onto the user's
    // last line (that would both corrupt their ignore and never match).
    expect(lines).not.toContain('node_modules.nb-usage.log*');
  });

  test('an already-complete .gitignore is left byte-for-byte unchanged (no duplicate patterns)', () => {
    const initial = recipePatterns().join('\n') + '\n';
    writeFileSync(join(dir, '.gitignore'), initial, 'utf-8');
    expect(run(null)).toBe(0);
    // ensure_gitignore appended nothing because every pattern was already present.
    expect(readFileSync(join(dir, '.gitignore'), 'utf-8')).toBe(initial);
  });
});

// Guards issue #305: the straggler `git add`/`git commit` must run under the
// SAME `.nb-git.lock` mkdir-dir lock the git-wrapper takes (withGitLock), else a
// scheduled backup can collide with a live wrapper commit on `.git/index.lock`.
describe('nb-backup.sh serializes its commit on the wrapper\'s .nb-git.lock (issue #305)', () => {
  const gitLock = () => join(dir, '.nb-git.lock');
  const commitCount = () => {
    const r = spawnSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf-8' });
    return r.status === 0 ? parseInt(r.stdout.trim() || '0', 10) : 0;
  };
  const logText = () => (existsSync(join(dir, '.nb-backup.log')) ? readFileSync(join(dir, '.nb-backup.log'), 'utf-8') : '');
  const envWith = (extra: Record<string, string>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, ...extra };
    delete env.XDG_RUNTIME_DIR;
    return env;
  };

  test('a held lock blocks add/commit (no concurrent commit) and is left untouched', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock()); // a live wrapper commit is in flight
    const r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1' }), encoding: 'utf-8' });
    expect(r.status).toBe(1);
    expect(commitCount()).toBe(0); // did not commit under the holder's feet
    expect(execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf-8' })).toBe(''); // nor stage
    expect(existsSync(gitLock())).toBe(true); // not ours: never released by the backup
    expect(logText()).toContain('git lock');
    expect(logText()).toContain('BACKUP INCOMPLETE — commit failed (no git remote configured)');
  });

  test('waits for the holder, then commits and releases the lock cleanly', async () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock());
    const child = spawn('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '15' }), stdio: 'ignore' });
    const exited = new Promise<number>((res) => child.on('exit', (c) => res(c ?? 1)));
    await sleep(700);
    expect(commitCount()).toBe(0); // still waiting while the lock is held
    rmdirSync(gitLock()); // wrapper finishes
    expect(await exited).toBe(0);
    expect(commitCount()).toBe(1);
    expect(existsSync(gitLock())).toBe(false); // released after our section
  });

  // A `mkdir` shim that fails for the lock path WITHOUT creating it for the first
  // `failures` calls (-1 = always), then defers to the real mkdir. This is exactly
  // what a backup sees when the holder releases between its failed mkdir and its
  // existence check (issue #371) — deterministic, no timing involved.
  const shimMkdir = (failures: number): string => {
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-shim-'));
    const real = execFileSync('bash', ['-c', 'command -v mkdir'], { encoding: 'utf-8' }).trim();
    writeFileSync(
      join(bin, 'mkdir'),
      `#!/bin/bash
for a in "$@"; do last="$a"; done
if [ "$last" = "${gitLock()}" ]; then
  n=$(cat "${bin}/count" 2>/dev/null || echo 0)
  if [ "${failures}" -lt 0 ] || [ "$n" -lt "${failures}" ]; then
    echo $((n + 1)) > "${bin}/count"
    exit 1
  fi
fi
exec "${real}" "$@"
`,
      { mode: 0o755 },
    );
    return bin;
  };

  test('a lock released between the failed mkdir and the existence check is retried, not given up on (issue #371)', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    const bin = shimMkdir(2); // two "holder just released" misses, then free
    try {
      const r = spawnSync('bash', [script], {
        env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '15', PATH: `${bin}:${process.env.PATH}` }),
        encoding: 'utf-8',
      });
      expect(r.status).toBe(0);
      expect(commitCount()).toBe(1);
      expect(logText()).not.toContain('busy after');
      expect(existsSync(gitLock())).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('a lock dir that can never be created fails fast with an "unwritable" message, not a fake "busy after Ns"', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    const bin = shimMkdir(-1);
    try {
      const t0 = Date.now();
      const r = spawnSync('bash', [script], {
        env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '15', PATH: `${bin}:${process.env.PATH}` }),
        encoding: 'utf-8',
        timeout: 10_000,
      });
      expect(r.status).toBe(1);
      expect(Date.now() - t0).toBeLessThan(8_000); // did not sit out the 15 s budget
      expect(commitCount()).toBe(0);
      expect(logText()).toContain('not writable');
      expect(logText()).not.toContain('busy after');
      expect(logText()).toContain('BACKUP INCOMPLETE — commit failed (no git remote configured)');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('"busy after Ns" reports the time actually waited', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock());
    const r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1' }), encoding: 'utf-8' });
    expect(r.status).toBe(1);
    expect(logText()).toMatch(/busy after [1-2]s;/);
    expect(logText()).toContain('BACKUP INCOMPLETE — commit failed (no git remote configured)');
  });

  test('a stale lock (crashed holder) is reclaimed so the backup is never wedged', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock());
    writeFileSync(join(gitLock(), 'owner'), '99999.0000000000000000');
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(gitLock(), 'owner'), old, old);
    utimesSync(gitLock(), old, old);
    const r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '2' }), encoding: 'utf-8' });
    expect(r.status).toBe(0);
    expect(commitCount()).toBe(1);
    expect(existsSync(gitLock())).toBe(false);
  });

  test.skipIf(process.getuid?.() === 0)('an undeletable stale lock cannot spin the backup forever (bounded by the wait)', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock());
    writeFileSync(join(gitLock(), 'owner'), '99999.0000000000000000');
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(gitLock(), 'owner'), old, old);
    utimesSync(gitLock(), old, old);
    chmodSync(dir, 0o555); // mv/rm of the lock fails
    try {
      const r = spawnSync('bash', [script], {
        env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1', XDG_RUNTIME_DIR: xdg }),
        encoding: 'utf-8',
        timeout: 20_000,
      });
      expect(r.signal).toBeNull(); // exited on its own, not killed
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test('a non-integer NB_BACKUP_GIT_LOCK_WAIT falls back to the default instead of breaking', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    const r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: 'abc' }), encoding: 'utf-8' });
    expect(r.status).toBe(0);
    expect(commitCount()).toBe(1);
  });

  test('an uncontended run takes and releases the lock (nothing left behind)', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    expect(run(null)).toBe(0);
    expect(commitCount()).toBe(1);
    expect(existsSync(gitLock())).toBe(false);
  });
});

// Guards issue #624: nb-backup.sh aligns `.nb-git.lock` with nb-git-wrapper.mjs
// and src/notebook.ts (owner token + `reap` mutex + lstat/symlink guard + random
// aside nonce + owner-verified release), runs ensure_gitignore inside the lock,
// and wraps `git add -A` / `git commit` with `timeout` when available.
describe('nb-backup.sh owner-token + reap-mutex protocol, locked ensure_gitignore, and git timeouts (issue #624)', () => {
  const gitLock = () => join(dir, '.nb-git.lock');
  const commitCount = () => {
    const r = spawnSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf-8' });
    return r.status === 0 ? parseInt(r.stdout.trim() || '0', 10) : 0;
  };
  const logText = () => (existsSync(join(dir, '.nb-backup.log')) ? readFileSync(join(dir, '.nb-backup.log'), 'utf-8') : '');
  const envWith = (extra: Record<string, string>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, ...extra };
    delete env.XDG_RUNTIME_DIR;
    return env;
  };

  test('writes an owner token matching <pid>.<16 hex> while holding the lock and removes it on exit', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-owner-'));
    const observed = join(dir, '.observed-owner.txt');
    try {
      const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
if [ "$1" = "add" ] && [ "$2" = "-A" ]; then
  if [ -f "${gitLock()}/owner" ] && [ ! -L "${gitLock()}/owner" ]; then
    cat "${gitLock()}/owner" > "${observed}"
  fi
fi
exec "${realGit}" "$@"
`,
        { mode: 0o755 },
      );
      const r = spawnSync('bash', [script], { env: envWith({ PATH: `${bin}:${process.env.PATH ?? ''}` }), encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(commitCount()).toBe(1);
      expect(existsSync(observed)).toBe(true);
      expect(readFileSync(observed, 'utf-8')).toMatch(/^\d+\.[0-9a-f]{16}$/);
      expect(existsSync(gitLock())).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('stale-steal TOCTOU: a delayed waiter does NOT delete a replacement live holder lock', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock());
    const oldToken = '111.0000000000000001';
    const newToken = '222.0000000000000002';
    writeFileSync(join(gitLock(), 'owner'), oldToken);
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(gitLock(), 'owner'), old, old);
    utimesSync(gitLock(), old, old);

    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-toctou-'));
    const swappedFlag = join(bin, 'swapped');
    const inoFile = join(bin, 'new-ino');
    try {
      const realMkdir = execFileSync('bash', ['-c', 'command -v mkdir'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'mkdir'),
        `#!/bin/bash
for a in "$@"; do last="$a"; done
if [ "$last" = "${gitLock()}/reap" ] && [ ! -e "${swappedFlag}" ]; then
  : > "${swappedFlag}"
  rm -rf "${gitLock()}"
  "${realMkdir}" "${gitLock()}"
  printf '%s' "${newToken}" > "${gitLock()}/owner"
  (stat -c %i "${gitLock()}" 2>/dev/null || stat -f %i "${gitLock()}" 2>/dev/null) > "${inoFile}"
fi
exec "${realMkdir}" "$@"
`,
        { mode: 0o755 },
      );
      const r = spawnSync('bash', [script], {
        env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1', PATH: `${bin}:${process.env.PATH ?? ''}` }),
        encoding: 'utf-8',
      });
      expect(r.status).toBe(1);
      expect(existsSync(swappedFlag)).toBe(true);
      expect(commitCount()).toBe(0);
      expect(existsSync(gitLock())).toBe(true);
      expect(readFileSync(join(gitLock(), 'owner'), 'utf-8')).toBe(newToken);
      expect(String(lstatSync(gitLock()).ino)).toBe(readFileSync(inoFile, 'utf-8').trim());
      expect(existsSync(join(gitLock(), 'reap'))).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('owner-verified release: a backup whose lock was stolen does NOT remove the new holder lock', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    const newToken = '999.thieftoken123456';
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-stolen-'));
    const inoFile = join(bin, 'thief-ino');
    try {
      const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
if [ "$1" = "add" ] && [ "$2" = "-A" ]; then
  rm -rf "${gitLock()}"
  mkdir "${gitLock()}"
  printf '%s' "${newToken}" > "${gitLock()}/owner"
  (stat -c %i "${gitLock()}" 2>/dev/null || stat -f %i "${gitLock()}" 2>/dev/null) > "${inoFile}"
fi
exec "${realGit}" "$@"
`,
        { mode: 0o755 },
      );
      const r = spawnSync('bash', [script], {
        env: envWith({ PATH: `${bin}:${process.env.PATH ?? ''}` }),
        encoding: 'utf-8',
      });
      expect(r.status).toBe(0);
      expect(existsSync(gitLock())).toBe(true);
      expect(readFileSync(join(gitLock(), 'owner'), 'utf-8')).toBe(newToken);
      expect(String(lstatSync(gitLock()).ino)).toBe(readFileSync(inoFile, 'utf-8').trim());
      expect(existsSync(join(gitLock(), 'reap'))).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('a lock with aged dir mtime but fresh owner mtime is NOT stolen', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock());
    const token = '222.liveowner0000000';
    writeFileSync(join(gitLock(), 'owner'), token);
    const old = new Date(Date.now() - 120_000);
    utimesSync(gitLock(), old, old); // dir aged; owner stays fresh
    const r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1' }), encoding: 'utf-8' });
    expect(r.status).toBe(1);
    expect(commitCount()).toBe(0);
    expect(existsSync(gitLock())).toBe(true);
    expect(readFileSync(join(gitLock(), 'owner'), 'utf-8')).toBe(token);
  });

  test.skipIf(process.platform === 'win32')('symlink at .nb-git.lock is not followed, stolen, or removed', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    const target = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-symtarget-'));
    try {
      const old = new Date(Date.now() - 120_000);
      utimesSync(target, old, old);
      symlinkSync(target, gitLock(), 'dir');
      const r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1' }), encoding: 'utf-8' });
      expect(r.status).toBe(1);
      expect(commitCount()).toBe(0);
      expect(existsSync(join(dir, '.gitignore'))).toBe(false);
      expect(lstatSync(gitLock()).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(true);
      expect(readdirSync(target)).toEqual([]);
      expect(logText()).toContain('busy after');
      expect(logText()).not.toContain('not writable');
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  test('ensure_gitignore runs only inside .nb-git.lock (does not create or modify .gitignore when lock is busy)', () => {
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(gitLock());
    // Case A: absent .gitignore stays absent while lock is held.
    let r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1' }), encoding: 'utf-8' });
    expect(r.status).toBe(1);
    expect(existsSync(join(dir, '.gitignore'))).toBe(false);

    // Case B: partial .gitignore stays untouched while lock is held.
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n', 'utf-8');
    r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '1' }), encoding: 'utf-8' });
    expect(r.status).toBe(1);
    expect(readFileSync(join(dir, '.gitignore'), 'utf-8')).toBe('node_modules\n');

    // Control: once lock is free, .gitignore is topped up and committed.
    rmdirSync(gitLock());
    r = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '2' }), encoding: 'utf-8' });
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, '.gitignore'), 'utf-8')).toContain('.nb-backup.*');
    expect(commitCount()).toBe(1);
  });

  test.skipIf(!hasTimeout).each([
    { op: 'add', match: 'add -A', expectedLog: 'ADD TIMED OUT' },
    { op: 'commit', match: 'commit --quiet', expectedLog: 'COMMIT TIMED OUT' },
  ])('timeout (exit 124) on git $op aborts cleanly without pushing and releases .nb-git.lock', ({ match, expectedLog }) => {
    const remote = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-tremote-'));
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-timeout-'));
    const callsFile = join(bin, 'calls.log');
    try {
      execFileSync('git', ['init', '--bare', '-q', remote]);
      writeFileSync(join(dir, 'note.txt'), 'x\n', 'utf-8');
      execFileSync('git', ['-C', dir, 'add', 'note.txt'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remote], { stdio: 'ignore' });
      writeFileSync(join(dir, 'shelf.md'), 'new lesson\n', 'utf-8');

      const realTimeout = execFileSync('bash', ['-c', 'command -v timeout'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'timeout'),
        `#!/bin/sh
dur="$1"
shift
echo "$dur $*" >> "${callsFile}"
case "$*" in
  *"${match}"*) exit 124 ;;
esac
exec "${realTimeout}" "$dur" "$@"
`,
        { mode: 0o755 },
      );

      const r = spawnSync('bash', [script], {
        env: envWith({ PATH: `${bin}:${process.env.PATH ?? ''}` }),
        encoding: 'utf-8',
      });
      expect(r.status).toBe(1);
      expect(logText()).toContain(expectedLog);
      expect(logText()).not.toContain('pushed');
      expect(existsSync(gitLock())).toBe(false);
      // Verify the duration passed for add/commit is strictly below GIT_LOCK_STALE_S (30s).
      const callLine = readFileSync(callsFile, 'utf-8')
        .split('\n')
        .find((l) => l.includes(match));
      expect(callLine, `expected timeout call for ${match}`).toBeTruthy();
      const dur = Number(callLine!.split(' ')[0]);
      expect(dur).toBeGreaterThan(0);
      expect(dur).toBeLessThan(30);
    } finally {
      rmSync(remote, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

// Guards issue #311: NB_BACKUP_PUSH_TIMEOUT was only checked against the literal
// "0", never validated. A malformed duration (e.g. "5min", "abc") makes
// `timeout "$PUSH_TIMEOUT" git push` exit 125 ("invalid time interval"), which
// the push step logs as the generic "PUSH FAILED — will retry next run" on EVERY
// run — indistinguishable from a real transient failure. So a single typo
// permanently disables the off-machine backup while the operator believes it is
// retrying. The fix validates the value against the documented `timeout` grammar
// and, on a mismatch, logs a DISTINCT config error and falls back to the default.
describe('nb-backup.sh validates NB_BACKUP_PUSH_TIMEOUT (issue #311)', () => {
  /** Seed a commit + a REACHABLE local bare remote, then run the real script with
   *  the given NB_BACKUP_PUSH_TIMEOUT. With a reachable remote the ONLY thing that
   *  can fail the push is a malformed timeout, so the log distinguishes the fix
   *  (push succeeds after fallback) from the bug (`timeout bad …` → exit 125 →
   *  "PUSH FAILED"). The bare remote is always cleaned up, even if a later
   *  assertion throws, so a failing test can't leak a temp dir. */
  function runWithRemote(timeoutVal: string): { status: number; log: string } {
    const remote = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-remote-'));
    try {
      execFileSync('git', ['init', '--bare', '-q', remote]);
      writeFileSync(join(dir, 'note.txt'), 'x', 'utf-8');
      execFileSync('git', ['-C', dir, 'add', 'note.txt'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remote], { stdio: 'ignore' });

      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, NB_BACKUP_PUSH_TIMEOUT: timeoutVal };
      delete env.XDG_RUNTIME_DIR;
      const r = spawnSync('bash', [script], { env, encoding: 'utf-8', timeout: 30_000 });
      return { status: r.status ?? 1, log: readFileSync(join(dir, '.nb-backup.log'), 'utf-8') };
    } finally {
      rmSync(remote, { recursive: true, force: true });
    }
  }

  test('the duration is validated against the `timeout` grammar before use (real code, not comments)', () => {
    // Pin the real guard (comments stripped) so a refactor can't silently drop it
    // and let a malformed value reach `timeout` again. The pattern is anchored to
    // the s/m/h/d grammar but loose between the number and the suffix, so the
    // decimal group can evolve without re-pinning its exact spelling.
    expect(codeOnly).toMatch(/PUSH_TIMEOUT_RE=.*\^\[0-9\]\+.*\[smhd\]\?\$/);
    // The validator actually applies that pattern to the value.
    expect(codeOnly).toMatch(/\$PUSH_TIMEOUT"?\s*=~\s*\$PUSH_TIMEOUT_RE/);
    // The fallback is the documented default, not a disable (0).
    expect(codeOnly).toMatch(/PUSH_TIMEOUT=300/);
  });

  // Malformed values: each must be rejected with a DISTINCT config error, fall
  // back to the default 300 (not a disable), and still push — so one typo can no
  // longer masquerade as a permanent transient "PUSH FAILED". `5min` is the
  // issue's own example; `abc` a non-numeric typo.
  test.skipIf(!hasTimeout).each(['5min', 'abc', 'bad'])(
    'an invalid value (%s) logs a distinct config error, falls back to 300, and still pushes',
    (bad) => {
      const { status, log } = runWithRemote(bad);
      expect(status).toBe(0); // the backup is NOT wedged by the typo
      // A DISTINCT config-error diagnostic that names the offending variable...
      expect(log).toMatch(/CONFIG ERROR.*NB_BACKUP_PUSH_TIMEOUT/);
      // ...and explicitly falls back to 300 — proving the default, not a disable.
      expect(log).toMatch(/falling back to 300/);
      // ...NOT the generic transient-failure line it used to masquerade as.
      expect(log).not.toContain('PUSH FAILED');
      // The fallback actually pushed: the remote received the branch.
      expect(log).toMatch(/pushed .* OK/);
    },
    30_000,
  );

  // Valid durations must behave exactly as before: push cleanly, no config error.
  // `5m` is the documented example; `30.5` / `1.5m` are decimals GNU `timeout`
  // accepts, so the validator must NOT reject them (they are "any timeout
  // duration" per the header) — a regression guard on the grammar's breadth,
  // covering a bare decimal and a decimal-with-unit. The decimals are kept large
  // on purpose: they still wrap the real push in `timeout`, but with a generous
  // ceiling so the local-remote push can't flake under a tight sub-second bound.
  test.skipIf(!hasTimeout).each(['300', '5m', '30.5', '1.5m'])(
    'a valid duration (%s) pushes with no config error',
    (good) => {
      const { status, log } = runWithRemote(good);
      expect(status).toBe(0);
      expect(log).toMatch(/pushed .* OK/);
      expect(log).not.toContain('CONFIG ERROR');
      expect(log).not.toContain('PUSH FAILED');
    },
    30_000,
  );

  test.skipIf(!hasTimeout)('"0" is a valid value: it disables the wrapper and is not flagged as a config error', () => {
    // The header documents "0" as "disables the cap". It matches the grammar, so
    // it must NOT trip the config-error guard, and the push (unwrapped) succeeds.
    const { status, log } = runWithRemote('0');
    expect(status).toBe(0);
    expect(log).not.toContain('CONFIG ERROR');
    expect(log).not.toContain('PUSH FAILED');
    expect(log).toMatch(/pushed .* OK/);
  });
});

// Guards issue #308: the documented versioning setup is `git init` only and never
// sets a commit identity. On a host with no global user.email/user.name (common
// in CI images and containers) every straggler commit fails with git's "Please
// tell me who you are" — and swallowing that into a bare, cause-less `COMMIT
// FAILED` makes versioning look configured while it silently records nothing. The
// backup must map that specific cause to one actionable diagnostic naming the fix.
describe('nb-backup.sh git-identity diagnostic (issue #308)', () => {
  // The script's OWN actionable line (examples/nb-backup.sh). It must be asserted
  // on specifically, NOT a loose `user.email`/`user.name` substring: git's native
  // "Please tell me who you are" stderr — which also prints those tokens — is teed
  // into this same log via `git commit ... 2>>"$LOG_FILE"`, so a token match would
  // pass even if the script's diagnostic were deleted. This phrase appears only in
  // the script, so it genuinely pins the mapped diagnostic.
  const DIAGNOSTIC =
    /COMMIT FAILED: no git identity — set user\.email and user\.name to enable versioning/;

  /** Run the script against `dir` with EVERY ambient source of a git identity
   *  neutralized — the global/system config FILES (HOME to an empty temp dir,
   *  GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME) AND the GIT_AUTHOR,
   *  GIT_COMMITTER, and EMAIL env OVERRIDES git honours before config — so the
   *  repo's own local config is the only identity git sees. Without this a
   *  host/CI that supplies an identity by any of those routes would let the commit
   *  succeed and silently un-test the diagnostic. Returns the exit code and log. */
  function runWithoutAmbientIdentity(): { status: number; log: string } {
    const home = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-home-'));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NB_DIR: dir,
        HOME: home, // no ~/.gitconfig here, so no global identity
        GIT_CONFIG_NOSYSTEM: '1', // ignore /etc/gitconfig
        GIT_CONFIG_GLOBAL: '/dev/null', // ignore global config on git >= 2.32
      };
      // git reads these before config/auto-detect; a CI that sets them would
      // otherwise let the commit succeed and skip the diagnostic. XDG_CONFIG_HOME
      // too, since git also reads $XDG_CONFIG_HOME/git/config.
      for (const v of [
        'GIT_AUTHOR_NAME',
        'GIT_AUTHOR_EMAIL',
        'GIT_COMMITTER_NAME',
        'GIT_COMMITTER_EMAIL',
        'EMAIL',
        'XDG_CONFIG_HOME',
        'XDG_RUNTIME_DIR',
      ]) {
        delete env[v];
      }
      const r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      const logPath = join(dir, '.nb-backup.log');
      const log = existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '';
      return { status: r.status ?? 1, log };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // The runtime guard is a two-arm OR — `[ -z user.email ] || [ -z user.name ]`
  // (nb-backup.sh) — so EACH arm must be isolated, or a `||`→`&&` mutation (or
  // dropping one arm) survives: a real misconfiguration like "user.email set,
  // user.name missing" would then fall through to the cause-less `COMMIT FAILED —
  // see log`, re-introducing issue #308 with no test catching it. Cover all three
  // unversioned shapes; each must still produce the actionable diagnostic.
  test.each([
    { label: 'neither user.email nor user.name set', unset: ['user.email', 'user.name'] },
    { label: 'user.email set but user.name missing', unset: ['user.name'] },
    { label: 'user.name set but user.email missing', unset: ['user.email'] },
  ])('a repo with $label logs the actionable fix, not a bare COMMIT FAILED', ({ unset }) => {
    // seedRepo() (beforeEach) set both fields; drop the one(s) this case tests so
    // the matching arm of the guard is empty.
    for (const key of unset) {
      execFileSync('git', ['-C', dir, 'config', '--unset', key], { stdio: 'ignore' });
    }
    // Disable git's gecos/hostname identity AUTO-DETECTION in this repo, so a
    // missing user.email/user.name deterministically FAILS the commit on EVERY
    // host. Otherwise a host whose hostname yields a valid-looking address (and
    // whose GECOS yields a name) lets git synthesise the missing field and commit
    // succeeds — the diagnostic never fires and the test flakes across the
    // ubuntu+macOS CI matrix. `useConfigOnly` leaves explicit config untouched.
    execFileSync('git', ['-C', dir, 'config', 'user.useConfigOnly', 'true'], { stdio: 'ignore' });
    // A tracked change so `git add -A` stages something and the straggler commit
    // is actually ATTEMPTED (and fails for lack of identity) — not a no-op.
    writeFileSync(join(dir, 'build-and-test.md'), 'first lesson\n', 'utf-8');

    const { status, log } = runWithoutAmbientIdentity();
    // Commit failure is no longer silently reported as exit 0 (#725).
    expect(status).toBe(1);
    expect(log).toContain('BACKUP INCOMPLETE — commit failed (no git remote configured)');
    // The script's own actionable phrase fired (its full text, not a token git's
    // stderr also prints)...
    expect(log).toMatch(DIAGNOSTIC);
    // ...and it REPLACED the old cause-less line the issue calls out.
    expect(log).not.toContain('COMMIT FAILED — see log');
  });

  test('control: a repo WITH an identity commits the straggler and shows no identity diagnostic', () => {
    // seedRepo() (beforeEach) already set user.email/user.name; a tracked change
    // must commit cleanly, proving the diagnostic is gated on the missing identity
    // and not emitted on the normal path.
    writeFileSync(join(dir, 'build-and-test.md'), 'first lesson\n', 'utf-8');
    expect(run(null)).toBe(0);
    const log = readFileSync(join(dir, '.nb-backup.log'), 'utf-8');
    expect(log).toContain('committed straggler changes');
    expect(log).not.toContain('COMMIT FAILED');
    expect(log).not.toMatch(/no git identity/i);
  });
});

describe('nb-backup.sh relative NB_DIR canonicalization (issue #651)', () => {
  test('relative NB_DIR commits, logs, releases lock, and pushes without <NB_DIR>/<NB_DIR> errors', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-rel-'));
    const nb = join(base, 'nb');
    const rem = join(base, 'rem.git');
    try {
      mkdirSync(nb);
      execFileSync('git', ['init', '-q', '-b', 'main', '--bare', rem]);
      execFileSync('git', ['init', '-q', '-b', 'main', nb]);
      execFileSync('git', ['-C', nb, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', nb, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'origin', rem]);
      writeFileSync(join(nb, 'init.md'), '+1\tinit\n');
      execFileSync('git', ['-C', nb, 'add', '.']);
      execFileSync('git', ['-C', nb, 'commit', '-qm', 'init']);
      writeFileSync(join(nb, 'a.md'), '+1\tnew\n');

      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: 'nb' };
      delete env.XDG_RUNTIME_DIR;
      const r = spawnSync('bash', [script], {
        cwd: base,
        env,
        encoding: 'utf-8',
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      expect(existsSync(join(nb, 'nb'))).toBe(false);
      expect(existsSync(join(nb, '.nb-git.lock'))).toBe(false);
      const log = readFileSync(join(nb, '.nb-backup.log'), 'utf-8');
      expect(log).toContain('committed straggler changes');
      expect(log).toContain('pushed main OK');
      expect(execFileSync('git', ['-C', rem, 'show', 'main:a.md'], { encoding: 'utf-8' })).toBe('+1\tnew\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('nb-backup.sh scrubs inherited GIT_* env vars (issue #652)', () => {
  test('ignores inherited GIT_DIR, GIT_WORK_TREE, and GIT_INDEX_FILE pointing at another repo', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-gitenv-'));
    const nb = join(base, 'nb');
    const decoy = join(base, 'decoy');
    try {
      for (const r of [nb, decoy]) {
        mkdirSync(r);
        execFileSync('git', ['init', '-q', '-b', 'main', r]);
        execFileSync('git', ['-C', r, 'config', 'user.email', 't@t']);
        execFileSync('git', ['-C', r, 'config', 'user.name', 't']);
        writeFileSync(join(r, 'init.md'), 'x\n');
        execFileSync('git', ['-C', r, 'add', '.']);
        execFileSync('git', ['-C', r, 'commit', '-qm', 'init']);
      }
      writeFileSync(join(nb, 'a.md'), '+1\tnb\n');
      writeFileSync(join(decoy, 'secret.txt'), 'decoy\n');

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NB_DIR: nb,
        GIT_DIR: join(decoy, '.git'),
        GIT_WORK_TREE: decoy,
        GIT_INDEX_FILE: join(decoy, '.git', 'index'),
      };
      delete env.XDG_RUNTIME_DIR;
      const r = spawnSync('bash', [script], {
        env,
        encoding: 'utf-8',
      });
      expect(r.status).toBe(0);
      expect(execFileSync('git', ['-C', nb, 'rev-list', '--count', 'HEAD'], { encoding: 'utf-8' }).trim()).toBe('2');
      expect(execFileSync('git', ['-C', nb, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf-8' })).toContain('a.md');
      expect(execFileSync('git', ['-C', decoy, 'rev-list', '--count', 'HEAD'], { encoding: 'utf-8' }).trim()).toBe('1');
      expect(execFileSync('git', ['-C', decoy, 'status', '--porcelain'], { encoding: 'utf-8' }).trim()).toBe('?? secret.txt');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('scrubs inherited GIT_*_PATHSPECS env vars so :(exclude) pathspecs work (issue #679)', () => {
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-pathspec-'));
    const seenEnv = join(bin, 'env.txt');
    try {
      const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "\${GIT_LITERAL_PATHSPECS-<unset>}" "\${GIT_NOGLOB_PATHSPECS-<unset>}" "\${GIT_GLOB_PATHSPECS-<unset>}" "\${GIT_ICASE_PATHSPECS-<unset>}" >> "${seenEnv}"\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      writeFileSync(join(dir, 's.md'), '+1\tlesson\n');
      const staleDir = join(dir, '.nb-git.lock.stale.123.deadbeef');
      mkdirSync(staleDir);
      writeFileSync(join(staleDir, 'owner'), '123.deadbeef\n');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NB_DIR: dir,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        GIT_LITERAL_PATHSPECS: '1',
        GIT_NOGLOB_PATHSPECS: '1',
        GIT_GLOB_PATHSPECS: '1',
        GIT_ICASE_PATHSPECS: '1',
      };
      delete env.XDG_RUNTIME_DIR;
      const r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      const tracked = execFileSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf-8' }).trim().split('\n').sort();
      expect(tracked).toEqual(['.gitignore', 's.md']);
      const envLines = readFileSync(seenEnv, 'utf-8').trim().split('\n');
      expect(envLines.length).toBeGreaterThan(0);
      for (const line of envLines) expect(line).toBe('<unset>|<unset>|<unset>|<unset>');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('nb-backup.sh security and portability edge cases (issue #660)', () => {
  test('ownerless lock with fresh or zero birthtime is NOT stolen', () => {
    const lock = join(dir, '.nb-git.lock');
    writeFileSync(join(dir, 'shelf.md'), 'lesson\n', 'utf-8');
    mkdirSync(lock);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);

    const envWith = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, ...extra };
      delete env.XDG_RUNTIME_DIR;
      return env;
    };

    // On Linux (where utimesSync leaves birthtime fresh), verify the unmocked path refuses to steal.
    if (lstatSync(lock).birthtimeMs > 0 && Date.now() - lstatSync(lock).birthtimeMs < 10_000) {
      const r0 = spawnSync('bash', [script], { env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '0' }), encoding: 'utf-8' });
      expect(r0.status).toBe(1);
      expect(existsSync(lock)).toBe(true);
      expect(existsSync(join(lock, 'reap'))).toBe(false);
    }

    // Shim stat so both Linux and macOS (APFS utimes back-dates st_birthtime) deterministically
    // exercise fresh birthtime (now) and zero/unsupported birthtime (0).
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-stat-'));
    const gnuFMarker = join(bin, 'gnu-f-called');
    const birthCalls = join(bin, 'birth-calls');
    try {
      const realStat = execFileSync('bash', ['-c', 'command -v stat'], { encoding: 'utf-8' }).trim();
      const isGnuStat = spawnSync(realStat, ['--version'], { stdio: 'ignore' }).status === 0;
      const nowSec = Math.floor(Date.now() / 1000);
      writeFileSync(
        join(bin, 'stat'),
        `#!/bin/sh
if [ "$1" = "--version" ]; then exec "${realStat}" "$@"; fi
if [ "${isGnuStat ? '1' : '0'}" = "1" ] && [ "$1" = "-f" ]; then : > "${gnuFMarker}"; exit 1; fi
if [ "$1" = "-c" ] && [ "$2" = "%W" ]; then echo "$FAKE_BIRTH" >> "${birthCalls}"; echo "$FAKE_BIRTH"; exit 0; fi
if [ "$1" = "-f" ] && [ "$2" = "%B" ]; then echo "$FAKE_BIRTH" >> "${birthCalls}"; echo "$FAKE_BIRTH"; exit 0; fi
exec "${realStat}" "$@"
`,
        { mode: 0o755 },
      );

      for (const fakeBirth of [String(nowSec), '0']) {
        // Re-age lock mtime before each run because the prior mkdir/rmdir of `reap` bumped it to now.
        utimesSync(lock, old, old);
        const r = spawnSync('bash', [script], {
          env: envWith({ NB_BACKUP_GIT_LOCK_WAIT: '0', FAKE_BIRTH: fakeBirth, PATH: `${bin}:${process.env.PATH ?? ''}` }),
          encoding: 'utf-8',
        });
        expect(r.status).toBe(1);
        expect(existsSync(gnuFMarker)).toBe(false);
        expect(existsSync(lock)).toBe(true);
        expect(existsSync(join(lock, 'reap'))).toBe(false);
      }
      // Prove both iterations (fresh nowSec and 0) genuinely reached lock_birthtime inside `reap` (pre-check + inside reap = >= 2 each).
      const seen = readFileSync(birthCalls, 'utf-8').trim().split('\n');
      expect(seen.filter((x) => x === String(nowSec)).length).toBeGreaterThanOrEqual(2);
      expect(seen.filter((x) => x === '0').length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('refuses symlinked .gitignore and deduplicates CRLF .gitignore entries', () => {
    const outside = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-gi-'));
    try {
      const victim = join(outside, 'victim.txt');
      writeFileSync(victim, 'untouched\n');
      symlinkSync(victim, join(dir, '.gitignore'));
      writeFileSync(join(dir, 'a.md'), 'lesson\n');
      const rSym = spawnSync('bash', [script], { env: { ...process.env, NB_DIR: dir, XDG_RUNTIME_DIR: xdg }, encoding: 'utf-8' });
      expect(rSym.status).toBe(0);
      expect(readFileSync(victim, 'utf-8')).toBe('untouched\n');
      expect(readFileSync(join(dir, '.nb-backup.log'), 'utf-8')).toContain('symlink');

      unlinkSync(join(dir, '.gitignore'));
      const crlf = ['.nb-usage.log*', '.nb.lock', '*.tmp', '.retro-*', '.nb-backup.*', '.nb-digest.txt'].join('\r\n') + '\r\n';
      writeFileSync(join(dir, '.gitignore'), crlf);
      writeFileSync(join(dir, 'b.md'), 'lesson2\n');
      const rCrlf = spawnSync('bash', [script], { env: { ...process.env, NB_DIR: dir, XDG_RUNTIME_DIR: xdg }, encoding: 'utf-8' });
      expect(rCrlf.status).toBe(0);
      const after = readFileSync(join(dir, '.gitignore'), 'utf-8');
      expect(after).toBe(crlf);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('supports linked git worktree (.git file), non-origin sole remote, and fails loudly when lock fd cannot open', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-wt-'));
    const mainRepo = join(base, 'main');
    const wt = join(base, 'wt');
    const rem = join(base, 'backup.git');
    try {
      mkdirSync(mainRepo);
      execFileSync('git', ['init', '-q', '-b', 'main', '--bare', rem]);
      execFileSync('git', ['init', '-q', '-b', 'main', mainRepo]);
      execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 't']);
      writeFileSync(join(mainRepo, 'init.md'), 'init\n');
      execFileSync('git', ['-C', mainRepo, 'add', '.']);
      execFileSync('git', ['-C', mainRepo, 'commit', '-qm', 'init']);
      execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-q', '-b', 'wt', wt]);
      execFileSync('git', ['-C', wt, 'remote', 'add', 'backup', rem]);
      writeFileSync(join(wt, 'wt.md'), 'worktree lesson\n');

      const wtEnv: NodeJS.ProcessEnv = { ...process.env, NB_DIR: wt, XDG_RUNTIME_DIR: xdg };
      const r = spawnSync('bash', [script], { env: wtEnv, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain('is not a git repo');
      expect(execFileSync('git', ['-C', rem, 'show', 'wt:wt.md'], { encoding: 'utf-8' })).toBe('worktree lesson\n');

      if (hasFlock) {
        const lockDir = join(wt, '.nb-backup.lock');
        mkdirSync(lockDir);
        const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: wt };
        delete env.XDG_RUNTIME_DIR;
        const rLock = spawnSync('bash', [script], { env, encoding: 'utf-8' });
        expect(rLock.status).toBe(1);
        expect(readFileSync(join(wt, '.nb-backup.log'), 'utf-8')).toContain('cannot open lock file');
        expect(readFileSync(join(wt, '.nb-backup.log'), 'utf-8')).not.toContain('another nb-backup run is in progress');
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('nb-backup.sh lock staleness exceeds worst-case git op timeouts (issue #680)', () => {
  test('a 35s-old live backup lock is NOT stolen by concurrent nb-git-wrapper (no cross-commit bundling)', () => {
    const wrapper = join(root, 'examples', 'nb-git-wrapper.mjs');
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-680-'));
    const wrapperRan = join(bin, 'wrapper-ran');
    try {
      const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
if [ "$1" = "add" ] && [ "$2" = "-A" ] && [ -f "$PWD/.nb-git.lock/owner" ]; then
  node -e "const fs=require('node:fs'),t=new Date(Date.now()-35000);fs.utimesSync(process.argv[1],t,t);" "$PWD/.nb-git.lock/owner"
fi
if [ "$1" = "commit" ] && [ ! -e "${wrapperRan}" ]; then
  : > "${wrapperRan}"
  # Launch wrapper concurrently while backup still holds the 35s-old lock; wait
  # until concurrent.md lands (CLI finished, wrapper now spinning on .nb-git.lock)
  # plus a brief beat so stale-steal would fire if GIT_LOCK_STALE_MS were 30s.
  (PATH="${process.env.PATH ?? ''}" NB_DIR="$PWD" node "${wrapper}" add concurrent "during backup" >/dev/null 2>&1) &
  echo $! > "${bin}/wrapper.pid"
  i=0; while [ ! -e "$PWD/concurrent.md" ] && [ "$i" -lt 100 ]; do sleep 0.02; i=$((i + 1)); done
  sleep 0.2
fi
exec "${realGit}" "$@"
`,
        { mode: 0o755 },
      );
      writeFileSync(join(dir, 's.md'), '+1\tbackup lesson\n');
      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, PATH: `${bin}:${process.env.PATH ?? ''}` };
      delete env.XDG_RUNTIME_DIR;
      const r = spawnSync('bash', [script], { env, encoding: 'utf-8', timeout: 30_000 });
      expect(r.status).toBe(0);
      expect(existsSync(wrapperRan)).toBe(true);
      // Wait for the concurrent wrapper process to acquire the released lock and exit cleanly.
      const wpid = readFileSync(join(bin, 'wrapper.pid'), 'utf-8').trim();
      if (wpid) {
        for (let i = 0; i < 200; i++) {
          try {
            process.kill(Number(wpid), 0);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          } catch {
            break;
          }
        }
      }
      const backupSha = execFileSync('git', ['-C', dir, 'log', '--format=%H', '--grep', '^nb-backup ', '-1'], { encoding: 'utf-8' }).trim();
      expect(backupSha).not.toBe('');
      const backupFiles = execFileSync('git', ['-C', dir, 'show', '--name-only', '--format=', backupSha], { encoding: 'utf-8' })
        .trim()
        .split('\n')
        .sort();
      expect(backupFiles).toEqual(['.gitignore', 's.md']);
      const concSha = execFileSync('git', ['-C', dir, 'log', '--format=%H', '--grep', '^nb add concurrent$', '-1'], { encoding: 'utf-8' }).trim();
      expect(concSha).not.toBe('');
      const concFiles = execFileSync('git', ['-C', dir, 'show', '--name-only', '--format=', concSha], { encoding: 'utf-8' })
        .trim()
        .split('\n');
      expect(concFiles).toEqual(['concurrent.md']);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasTimeout)('timeout (exit 124) during in_progress_reason aborts safely and releases lock', () => {
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-inp-'));
    try {
      const realTimeout = execFileSync('bash', ['-c', 'command -v timeout'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'timeout'),
        `#!/bin/sh
case "$*" in
  *"ls-files -u"*) exit 124 ;;
esac
exec "${realTimeout}" "$@"
`,
        { mode: 0o755 },
      );
      writeFileSync(join(dir, 's.md'), '+1\tlesson\n');
      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, PATH: `${bin}:${process.env.PATH ?? ''}` };
      delete env.XDG_RUNTIME_DIR;
      const r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(1);
      expect(readFileSync(join(dir, '.nb-backup.log'), 'utf-8')).toContain('IN-PROGRESS CHECK TIMED OUT');
      expect(existsSync(join(dir, '.nb-git.lock'))).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('nb-backup.sh remote resolution, ownerless lock parity, and log safety (issue #687)', () => {
  test('ownerless release_git_lock does not delete a foreign owner lock, and write_lock_owner only returns 2 on ENOSPC/EDQUOT', () => {
    const lock = join(dir, '.nb-git.lock');
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), '99999.deadbeefdeadbeef');
    // Extract just the helper functions from nb-backup.sh and source them in bash.
    const start = source.indexOf('is_real_dir()');
    const end = source.indexOf('count_dirty_files()');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const snippet = source.slice(start, end);
    const r = spawnSync(
      'bash',
      [
        '-c',
        `set -uo pipefail
GIT_LOCK="${lock}"
GIT_LOCK_HELD=1
GIT_LOCK_OWNER=""
${snippet}
release_git_lock
test -f "${lock}/owner" || exit 10
chmod 555 "${lock}" 2>/dev/null || true
# Test write_lock_owner returns 3 (not 2) on a non-ENOSPC error if non-root.
`,
      ],
      { encoding: 'utf-8' },
    );
    expect(r.status).toBe(0);
    chmodSync(lock, 0o755);
    expect(readFileSync(join(lock, 'owner'), 'utf-8')).toBe('99999.deadbeefdeadbeef');

    // Non-ENOSPC write error (Permission denied) returns 3, not 2, for non-root.
    if (process.getuid?.() !== 0) {
      const roLock = join(dir, '.ro-lock');
      mkdirSync(roLock, { mode: 0o555 });
      try {
        const rWrite = spawnSync(
          'bash',
          [
            '-c',
            `set -uo pipefail
${snippet}
rc=0
write_lock_owner "${roLock}" "123.abcdef" || rc=$?
echo "rc=$rc"`,
          ],
          { encoding: 'utf-8' },
        );
        expect(rWrite.stdout.trim()).toBe('rc=3');
      } finally {
        chmodSync(roLock, 0o755);
      }
    }

    // issue #697: acquire_git_lock removes a freshly created ownerless lock on wrc=3,
    // while leaving it intact if an owner entry appeared before cleanup.
    const acqStart = source.indexOf('acquire_git_lock() {');
    const acqEnd = source.indexOf('# Never stage, commit or push');
    expect(acqStart).toBeGreaterThan(0);
    expect(acqEnd).toBeGreaterThan(acqStart);
    const acqSnippet = source.slice(acqStart, acqEnd);
    const lock697 = join(dir, '.lock-697');
    const rRm = spawnSync(
      'bash',
      [
        '-c',
        `set -uo pipefail
GIT_LOCK="${lock697}"
GIT_LOCK_HELD=0
GIT_LOCK_OWNER=""
GIT_LOCK_FAIL=""
GIT_LOCK_WAIT_S=1
GIT_LOCK_STALE_S=95
is_real_dir() { [ -d "$1" ] && [ ! -L "$1" ]; }
rand_hex() { printf '0123456789abcdef'; }
write_lock_owner() { return 3; }
${acqSnippet}
rc=0
acquire_git_lock || rc=$?
printf 'rc=%s fail=%s held=%s exists=%s' "$rc" "$GIT_LOCK_FAIL" "$GIT_LOCK_HELD" "$([ -e "$GIT_LOCK" ] && echo yes || echo no)"`,
      ],
      { encoding: 'utf-8' },
    );
    expect(rRm.stdout).toBe('rc=1 fail=unwritable held=0 exists=no');

    const rKeep = spawnSync(
      'bash',
      [
        '-c',
        `set -uo pipefail
GIT_LOCK="${lock697}"
GIT_LOCK_HELD=0
GIT_LOCK_OWNER=""
GIT_LOCK_FAIL=""
GIT_LOCK_WAIT_S=1
GIT_LOCK_STALE_S=95
is_real_dir() { [ -d "$1" ] && [ ! -L "$1" ]; }
rand_hex() { printf '0123456789abcdef'; }
write_lock_owner() { printf '999.foreign' > "$1/owner"; return 3; }
${acqSnippet}
rc=0
acquire_git_lock || rc=$?
printf 'rc=%s fail=%s held=%s exists=%s' "$rc" "$GIT_LOCK_FAIL" "$GIT_LOCK_HELD" "$([ -e "$GIT_LOCK" ] && echo yes || echo no)"`,
      ],
      { encoding: 'utf-8' },
    );
    expect(rKeep.stdout).toBe('rc=1 fail=unwritable held=0 exists=yes');
    rmSync(lock697, { recursive: true, force: true });
  });

  test('tag-shadowed branch, remote.pushDefault, branch.<branch>.pushRemote, and leading-dash branch push to the right remote', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-687-'));
    try {
      const orig = join(base, 'orig.git');
      const bak = join(base, 'bak.git');
      const pr = join(base, 'pr.git');
      const nb = join(base, 'nb');
      for (const r of [orig, bak, pr]) execFileSync('git', ['init', '-q', '-b', 'main', '--bare', r]);
      execFileSync('git', ['init', '-q', '-b', 'main', nb]);
      execFileSync('git', ['-C', nb, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', nb, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'origin', orig]);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'backup', bak]);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'pushrem', pr]);
      writeFileSync(join(nb, 's.md'), '+1\tv1\n');
      execFileSync('git', ['-C', nb, 'add', '.']);
      execFileSync('git', ['-C', nb, 'commit', '-qm', 'init']);
      execFileSync('git', ['-C', nb, 'tag', 'main']);
      execFileSync('git', ['-C', nb, 'config', 'branch.main.remote', 'backup']);

      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: nb };
      delete env.XDG_RUNTIME_DIR;
      let r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(spawnSync('git', ['-C', bak, 'rev-parse', '--verify', 'refs/heads/main'], { encoding: 'utf-8' }).status).toBe(0);
      expect(spawnSync('git', ['-C', orig, 'rev-parse', '--verify', 'refs/heads/main'], { encoding: 'utf-8' }).status).not.toBe(0);

      // remote.pushDefault takes precedence over branch.main.remote.
      execFileSync('git', ['-C', nb, 'config', 'remote.pushDefault', 'origin']);
      writeFileSync(join(nb, 's.md'), '+1\tv2\n');
      r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(execFileSync('git', ['-C', orig, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv2\n');

      // branch.main.pushRemote takes precedence over remote.pushDefault.
      execFileSync('git', ['-C', nb, 'config', 'branch.main.pushRemote', 'pushrem']);
      writeFileSync(join(nb, 's.md'), '+1\tv3\n');
      r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(execFileSync('git', ['-C', pr, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv3\n');

      // Leading-dash branch name (`-bad`) pushes cleanly without flag parsing.
      execFileSync('git', ['-C', nb, 'config', '--unset', 'remote.pushDefault']);
      const headSha = execFileSync('git', ['-C', nb, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
      execFileSync('git', ['-C', nb, 'update-ref', 'refs/heads/-bad', headSha]);
      execFileSync('git', ['-C', nb, 'symbolic-ref', 'HEAD', 'refs/heads/-bad']);
      execFileSync('git', ['-C', nb, 'config', 'branch.-bad.remote', 'backup']);
      r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(spawnSync('git', ['-C', bak, 'rev-parse', '--verify', 'refs/heads/-bad'], { encoding: 'utf-8' }).status).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('refuses symlinked .nb-backup.log, does not rotate while locked, logs diff stderr, and unstages on commit failure', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-logsym-'));
    const bin = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-difflog-'));
    try {
      const victim = join(outside, 'victim.txt');
      writeFileSync(victim, 'untouched\n');
      symlinkSync(victim, join(dir, '.nb-backup.log'));
      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir };
      delete env.XDG_RUNTIME_DIR;
      const rSym = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(rSym.status).toBe(1);
      expect(readFileSync(victim, 'utf-8')).toBe('untouched\n');
      unlinkSync(join(dir, '.nb-backup.log'));

      // DIFF FAILED captures stderr in .nb-backup.log rather than caller stderr.
      writeFileSync(join(dir, 's.md'), '+1\tlesson\n');
      const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase "$*" in *"diff --cached --quiet"*) echo "boom-diff-stderr" >&2; exit 128;; esac\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const rDiff = spawnSync('bash', [script], {
        env: { ...env, PATH: `${bin}:${process.env.PATH ?? ''}` },
        encoding: 'utf-8',
      });
      expect(rDiff.status).toBe(1);
      expect(rDiff.stderr).not.toContain('boom-diff-stderr');
      expect(readFileSync(join(dir, '.nb-backup.log'), 'utf-8')).toContain('boom-diff-stderr');

      // Overlapping run exiting on flock does not rotate an >1 MiB active log.
      if (hasFlock) {
        const logPath = join(dir, '.nb-backup.log');
        writeFileSync(logPath, 'x'.repeat(1048577));
        const lockPath = join(dir, '.nb-backup.lock');
        const ready = join(dir, '.ready');
        const rel = join(dir, '.rel');
        writeFileSync(rel, '');
        const holder = spawn('bash', ['-c', `exec 9>"${lockPath}"; flock -x -n 9 || exit 3; : > "${ready}"; while [ -e "${rel}" ]; do sleep 0.02; done`], { stdio: 'ignore' });
        try {
          for (let i = 0; i < 200 && !existsSync(ready); i++) await sleep(20);
          const rBusy = spawnSync('bash', [script], { env, encoding: 'utf-8' });
          expect(rBusy.status).toBe(0);
          expect(existsSync(`${logPath}.1`)).toBe(false);
        } finally {
          unlinkSync(rel);
          await new Promise<void>((res) => holder.on('exit', () => res()));
        }
      }

      // COMMIT FAILED (no git identity) exits 1 (#725) and unstages changes.
      execFileSync('git', ['-C', dir, 'config', '--unset', 'user.email']);
      execFileSync('git', ['-C', dir, 'config', '--unset', 'user.name']);
      execFileSync('git', ['-C', dir, 'config', 'user.useConfigOnly', 'true']);
      const home = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-noid-'));
      try {
        const noIdEnv: NodeJS.ProcessEnv = {
          ...env,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        };
        for (const v of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL', 'XDG_CONFIG_HOME']) delete noIdEnv[v];
        const rNoId = spawnSync('bash', [script], { env: noIdEnv, encoding: 'utf-8' });
        expect(rNoId.status).toBe(1);
        expect(execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf-8' }).trim()).toBe('');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32' || !hasFlock)('refuses symlink, dangling symlink, and FIFO at .nb-backup.lock without truncating or hanging (#704)', () => {
    const outside = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-locksym-'));
    try {
      const lockPath = join(dir, '.nb-backup.lock');
      const victim = join(outside, 'victim.txt');
      writeFileSync(victim, 'SENSITIVE\n');
      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, XDG_RUNTIME_DIR: '/nonexistent' };

      // Symlink pointing at an existing file must fail without truncating the target.
      symlinkSync(victim, lockPath);
      const rSym = spawnSync('bash', [script], { env, encoding: 'utf-8', timeout: 5000 });
      expect(rSym.status).toBe(1);
      expect(rSym.stderr).toContain('refusing to open lock file');
      expect(readFileSync(victim, 'utf-8')).toBe('SENSITIVE\n');
      unlinkSync(lockPath);

      // Dangling symlink must fail without creating the target.
      const dangling = join(outside, 'missing.txt');
      symlinkSync(dangling, lockPath);
      const rDang = spawnSync('bash', [script], { env, encoding: 'utf-8', timeout: 5000 });
      expect(rDang.status).toBe(1);
      expect(rDang.stderr).toContain('refusing to open lock file');
      expect(existsSync(dangling)).toBe(false);
      unlinkSync(lockPath);

      // FIFO must fail promptly instead of blocking forever on open.
      execFileSync('mkfifo', [lockPath]);
      const rFifo = spawnSync('bash', [script], { env, encoding: 'utf-8', timeout: 3000 });
      expect(rFifo.signal).toBeNull();
      expect(rFifo.status).toBe(1);
      expect(rFifo.stderr).toContain('refusing to open lock file');
      unlinkSync(lockPath);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('scrubs GIT_CONFIG, honors URL/path pushRemote without silent origin fallback, and silences unreadable lock owner (#711)', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-711-'));
    try {
      const orig = join(base, 'orig.git');
      const evil = join(base, 'evil.git');
      const dest = join(base, 'dest.git');
      const nb = join(base, 'nb');
      for (const r of [orig, evil, dest]) execFileSync('git', ['init', '-q', '-b', 'main', '--bare', r]);
      execFileSync('git', ['init', '-q', '-b', 'main', nb]);
      execFileSync('git', ['-C', nb, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', nb, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'origin', orig]);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'evil', evil]);
      writeFileSync(join(nb, 's.md'), '+1\tv1\n');
      execFileSync('git', ['-C', nb, 'add', '.']);
      execFileSync('git', ['-C', nb, 'commit', '-qm', 'init']);

      // Inherited GIT_CONFIG must not divert push from origin to evil.
      const cfg = join(base, 'evil.gitconfig');
      writeFileSync(cfg, '[branch "main"]\n\tpushRemote = evil\n');
      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: nb, GIT_CONFIG: cfg };
      delete env.XDG_RUNTIME_DIR;
      let r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(spawnSync('git', ['-C', orig, 'rev-parse', '--verify', 'refs/heads/main'], { encoding: 'utf-8' }).status).toBe(0);
      expect(spawnSync('git', ['-C', evil, 'rev-parse', '--verify', 'refs/heads/main'], { encoding: 'utf-8' }).status).not.toBe(0);

      // Configured filesystem path pushRemote pushes directly to dest.git, not origin.
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env, NB_DIR: nb };
      delete cleanEnv.XDG_RUNTIME_DIR;
      execFileSync('git', ['-C', nb, 'config', 'branch.main.pushRemote', dest]);
      writeFileSync(join(nb, 's.md'), '+1\tv2\n');
      r = spawnSync('bash', [script], { env: cleanEnv, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(execFileSync('git', ['-C', dest, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv2\n');
      expect(execFileSync('git', ['-C', orig, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv1\n');

      // Missing/typo'd configured pushRemote fails loudly instead of silently pushing to origin.
      execFileSync('git', ['-C', nb, 'config', 'branch.main.pushRemote', 'no-such-remote']);
      writeFileSync(join(nb, 's.md'), '+1\tv3\n');
      r = spawnSync('bash', [script], { env: cleanEnv, encoding: 'utf-8' });
      expect(r.status).toBe(1);
      expect(execFileSync('git', ['-C', orig, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv1\n');

      // Unreadable <lock>/owner does not leak "Permission denied" to stderr.
      const src = readFileSync(script, 'utf-8');
      const fnStart = src.indexOf('is_real_file()');
      const fnEnd = src.indexOf('# Write `<lock>/owner`');
      const lockDir = join(base, 'lock');
      mkdirSync(lockDir);
      const ownerPath = join(lockDir, 'owner');
      writeFileSync(ownerPath, '123.deadbeef\n');
      chmodSync(ownerPath, 0o000);
      try {
        const ownRes = spawnSync(
          'bash',
          ['-c', `set -uo pipefail\n${src.slice(fnStart, fnEnd)}\nread_lock_owner ${JSON.stringify(lockDir)}`],
          { encoding: 'utf-8' },
        );
        expect(ownRes.stderr).toBe('');
      } finally {
        chmodSync(ownerPath, 0o600);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('zero named remotes still pushes when branch.<branch>.pushRemote, remote.pushDefault, or branch.<branch>.remote is configured (#718)', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-718-'));
    try {
      const dest1 = join(base, 'dest1.git');
      const dest2 = join(base, 'dest2.git');
      const dest3 = join(base, 'dest3.git');
      const nb = join(base, 'nb');
      for (const r of [dest1, dest2, dest3]) execFileSync('git', ['init', '-q', '-b', 'main', '--bare', r]);
      execFileSync('git', ['init', '-q', '-b', 'main', nb]);
      execFileSync('git', ['-C', nb, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', nb, 'config', 'user.name', 't']);
      writeFileSync(join(nb, 's.md'), '+1\tv1\n');
      execFileSync('git', ['-C', nb, 'add', '.']);
      execFileSync('git', ['-C', nb, 'commit', '-qm', 'init']);

      // Confirm zero named remotes exist throughout.
      expect(execFileSync('git', ['-C', nb, 'remote'], { encoding: 'utf-8' }).trim()).toBe('');

      const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: nb };
      delete env.XDG_RUNTIME_DIR;

      // branch.main.pushRemote with no named remotes.
      execFileSync('git', ['-C', nb, 'config', 'branch.main.pushRemote', dest1]);
      let r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(execFileSync('git', ['-C', dest1, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv1\n');

      // remote.pushDefault with no named remotes.
      execFileSync('git', ['-C', nb, 'config', '--unset', 'branch.main.pushRemote']);
      execFileSync('git', ['-C', nb, 'config', 'remote.pushDefault', dest2]);
      writeFileSync(join(nb, 's.md'), '+1\tv2\n');
      r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(execFileSync('git', ['-C', dest2, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv2\n');

      // branch.main.remote with no named remotes.
      execFileSync('git', ['-C', nb, 'config', '--unset', 'remote.pushDefault']);
      execFileSync('git', ['-C', nb, 'config', 'branch.main.remote', dest3]);
      writeFileSync(join(nb, 's.md'), '+1\tv3\n');
      r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(execFileSync('git', ['-C', dest3, 'show', 'refs/heads/main:s.md'], { encoding: 'utf-8' })).toBe('+1\tv3\n');

      // Detached HEAD with zero named remotes and no pushDefault still exits 0 (no remote configured).
      execFileSync('git', ['-C', nb, 'config', '--unset', 'branch.main.remote']);
      execFileSync('git', ['-C', nb, 'checkout', '-q', '--detach', 'HEAD']);
      r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      expect(readFileSync(join(nb, '.nb-backup.log'), 'utf-8')).toContain('no git remote configured');

      // Detached HEAD with remote.pushDefault set refuses to push (exit 1).
      execFileSync('git', ['-C', nb, 'config', 'remote.pushDefault', dest2]);
      r = spawnSync('bash', [script], { env, encoding: 'utf-8' });
      expect(r.status).toBe(1);
      expect(readFileSync(join(nb, '.nb-backup.log'), 'utf-8')).toContain('DETACHED HEAD');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32' || !hasFlock)('O_NOFOLLOW lock helper blocks dangling symlink, existing symlink, and FIFO swapped after check_lock_file, with pure-bash fallback (#719)', () => {
    const hasPython3 = spawnSync('python3', ['-I', '-c', 'import os; raise SystemExit(0 if hasattr(os, "O_NOFOLLOW") else 1)'], { stdio: 'ignore' }).status === 0;
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-719-'));
    try {
      const outside = join(base, 'outside');
      const bin = join(base, 'bin');
      mkdirSync(outside);
      mkdirSync(bin);
      const lockPath = join(dir, '.nb-backup.lock');
      const baseEnv: NodeJS.ProcessEnv = { ...process.env, NB_DIR: dir, XDG_RUNTIME_DIR: '/nonexistent' };

      if (hasPython3) {
        const realPython3 = execFileSync('bash', ['-c', 'command -v python3'], { encoding: 'utf-8' }).trim();
        const dangling = join(outside, 'created-via-race.txt');
        const victim = join(outside, 'victim.txt');
        writeFileSync(victim, 'UNTOUCHED\n');

        // Race simulation: plant a dangling symlink right AFTER bash's check_lock_file
        // passed on an absent LOCK_FILE, then exec the real python3 O_NOFOLLOW opener.
        writeFileSync(
          join(bin, 'python3'),
          `#!/bin/sh
if [ ! -e "${lockPath}" ] && [ ! -L "${lockPath}" ]; then
  ln -s "${dangling}" "${lockPath}"
fi
exec "${realPython3}" "$@"
`,
          { mode: 0o755 },
        );
        const rDang = spawnSync('bash', [script], {
          env: { ...baseEnv, PATH: `${bin}:${process.env.PATH ?? ''}` },
          encoding: 'utf-8',
          timeout: 5000,
        });
        expect(rDang.status).toBe(1);
        expect(rDang.stderr).toContain('refusing to open lock file');
        expect(existsSync(dangling)).toBe(false);
        unlinkSync(lockPath);

        // Same race with symlink to an existing file: must never modify or truncate target.
        writeFileSync(
          join(bin, 'python3'),
          `#!/bin/sh
if [ ! -e "${lockPath}" ] && [ ! -L "${lockPath}" ]; then
  ln -s "${victim}" "${lockPath}"
fi
exec "${realPython3}" "$@"
`,
          { mode: 0o755 },
        );
        const rSym = spawnSync('bash', [script], {
          env: { ...baseEnv, PATH: `${bin}:${process.env.PATH ?? ''}` },
          encoding: 'utf-8',
          timeout: 5000,
        });
        expect(rSym.status).toBe(1);
        expect(rSym.stderr).toContain('refusing to open lock file');
        expect(readFileSync(victim, 'utf-8')).toBe('UNTOUCHED\n');
        unlinkSync(lockPath);

        // Same race with FIFO: must refuse promptly without hanging.
        writeFileSync(
          join(bin, 'python3'),
          `#!/bin/sh
if [ ! -e "${lockPath}" ] && [ ! -L "${lockPath}" ]; then
  mkfifo "${lockPath}"
fi
exec "${realPython3}" "$@"
`,
          { mode: 0o755 },
        );
        const rFifo = spawnSync('bash', [script], {
          env: { ...baseEnv, PATH: `${bin}:${process.env.PATH ?? ''}` },
          encoding: 'utf-8',
          timeout: 5000,
        });
        expect(rFifo.signal).toBeNull();
        expect(rFifo.status).toBe(1);
        expect(rFifo.stderr).toContain('refusing to open lock file');
        unlinkSync(lockPath);

        // Same race with dangling LOCK_FILE AND readerless FIFO swapped at LOG_FILE:
        // write_log must use O_NONBLOCK so it fails open instead of hanging on open.
        const logPath = join(dir, '.nb-backup.log');
        const logDangling = join(outside, 'created-via-log-race.txt');
        writeFileSync(
          join(bin, 'python3'),
          `#!/bin/sh
if [ ! -e "${lockPath}" ] && [ ! -L "${lockPath}" ]; then
  ln -s "${logDangling}" "${lockPath}"
  rm -f "${logPath}"
  mkfifo "${logPath}"
fi
exec "${realPython3}" "$@"
`,
          { mode: 0o755 },
        );
        const rLogFifo = spawnSync('bash', [script], {
          env: { ...baseEnv, PATH: `${bin}:${process.env.PATH ?? ''}` },
          encoding: 'utf-8',
          timeout: 5000,
        });
        expect(rLogFifo.signal).toBeNull();
        expect(rLogFifo.status).toBe(1);
        expect(rLogFifo.stderr).toContain('refusing to open lock file');
        expect(existsSync(logDangling)).toBe(false);
        unlinkSync(lockPath);
        unlinkSync(logPath);

        // Normal uncontended run succeeds, creates a regular 0600 lock file, and leaves lock free.
        const rOk = spawnSync('bash', [script], { env: baseEnv, encoding: 'utf-8', timeout: 5000 });
        expect(rOk.status).toBe(0);
        const st = lstatSync(lockPath);
        expect(st.isFile()).toBe(true);
        expect(st.mode & 0o077).toBe(0);
        expect(lockIsFree(lockPath)).toBe(true);
        unlinkSync(lockPath);
      }

      // Pure-bash fallback when python3 is unavailable/unusable (e.g. macOS xcrun stub exiting 1):
      // still acquires lock and exits 0 normally, and still refuses an existing dangling symlink.
      writeFileSync(join(bin, 'python3'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const fallbackEnv: NodeJS.ProcessEnv = { ...baseEnv, PATH: `${bin}:${process.env.PATH ?? ''}` };
      const rFbOk = spawnSync('bash', [script], { env: fallbackEnv, encoding: 'utf-8', timeout: 5000 });
      expect(rFbOk.status).toBe(0);
      expect(existsSync(lockPath)).toBe(true);
      expect(lockIsFree(lockPath)).toBe(true);
      unlinkSync(lockPath);

      const fbDangling = join(outside, 'fb-missing.txt');
      symlinkSync(fbDangling, lockPath);
      const rFbDang = spawnSync('bash', [script], { env: fallbackEnv, encoding: 'utf-8', timeout: 5000 });
      expect(rFbDang.status).toBe(1);
      expect(rFbDang.stderr).toContain('refusing to open lock file');
      expect(existsSync(fbDangling)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('nb-backup.sh honest backup outcomes, status receipt, and nightly postcard (#725, #6)', () => {
  const envWith = (nbDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, NB_DIR: nbDir, ...extra };
    delete env.XDG_RUNTIME_DIR;
    return env;
  };

  test('stale .git/HEAD.lock: exits 1, never logs pushed OK, writes failing .nb-backup.status, pushes prior commits', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-725-'));
    const nb = join(base, 'nb');
    const rem = join(base, 'rem.git');
    try {
      mkdirSync(nb);
      execFileSync('git', ['init', '-q', '-b', 'main', '--bare', rem]);
      execFileSync('git', ['init', '-q', '-b', 'main', nb]);
      execFileSync('git', ['-C', nb, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', nb, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'origin', rem]);
      writeFileSync(join(nb, 'init.md'), '+1\tbase\n');
      execFileSync('git', ['-C', nb, 'add', '.']);
      execFileSync('git', ['-C', nb, 'commit', '-qm', 'init']);

      // Add a new straggler file and block commit with a stale HEAD.lock.
      writeFileSync(join(nb, 'straggler.md'), '+1\tunsaved\n');
      writeFileSync(join(nb, '.git', 'HEAD.lock'), 'stale\n');

      const r = spawnSync('bash', [script], { env: envWith(nb), encoding: 'utf-8' });
      const log = readFileSync(join(nb, '.nb-backup.log'), 'utf-8');
      expect(r.status).toBe(1);
      expect(log).toContain('COMMIT FAILED');
      expect(log).toContain('BACKUP INCOMPLETE — commit failed (prior commits pushed)');
      expect(log).not.toContain('pushed main OK');
      // Prior commit reached remote, straggler stayed unstaged locally.
      expect(execFileSync('git', ['-C', rem, 'show', 'main:init.md'], { encoding: 'utf-8' })).toBe('+1\tbase\n');
      expect(execFileSync('git', ['-C', nb, 'diff', '--cached', '--name-only'], { encoding: 'utf-8' }).trim()).toBe('');

      // Status receipt written and gitignored.
      const status = readFileSync(join(nb, '.nb-backup.status'), 'utf-8');
      expect(status).toMatch(/^\d{4}-\d{2}-\d{2}T\S+\tcommit_rc=[1-9]\d*\tpush_rc=0\tdirty=\d+\n$/);
      const ignored = execFileSync('git', ['-C', nb, 'status', '--porcelain', '--ignored'], { encoding: 'utf-8' });
      expect(ignored).toMatch(/^!! \.nb-backup\.status$/m);
      expect(ignored).toMatch(/^!! \.nb-digest\.txt$/m);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('COMMIT_FAILED=1 && PUSH_FAILED=1 logs both failures and writes both non-zero rcs', () => {
    const base = mkdtempSync(join(tmpdir(), 'agent-notebook-backup-725-both-'));
    const nb = join(base, 'nb');
    try {
      mkdirSync(nb);
      execFileSync('git', ['init', '-q', '-b', 'main', nb]);
      execFileSync('git', ['-C', nb, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', nb, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', nb, 'remote', 'add', 'origin', join(base, 'missing-remote.git')]);
      writeFileSync(join(nb, 'init.md'), '+1\tbase\n');
      execFileSync('git', ['-C', nb, 'add', '.']);
      execFileSync('git', ['-C', nb, 'commit', '-qm', 'init']);
      writeFileSync(join(nb, 'straggler.md'), '+1\tunsaved\n');
      writeFileSync(join(nb, '.git', 'HEAD.lock'), 'stale\n');

      const r = spawnSync('bash', [script], { env: envWith(nb), encoding: 'utf-8' });
      const log = readFileSync(join(nb, '.nb-backup.log'), 'utf-8');
      expect(r.status).toBe(1);
      expect(log).toContain('BACKUP INCOMPLETE — commit failed and push failed');
      expect(log).not.toContain('pushed main OK');
      const status = readFileSync(join(nb, '.nb-backup.status'), 'utf-8');
      expect(status).toMatch(/^\d{4}-\d{2}-\d{2}T\S+\tcommit_rc=[1-9]\d*\tpush_rc=[1-9]\d*\tdirty=\d+\n$/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('writes safe nightly .nb-digest.txt postcard, strips control chars, honors NB_BACKUP_DIGEST=0 and symlink guard', async () => {
    const { createHash } = await import('node:crypto');
    const idOf = (t: string) =>
      createHash('sha1').update(t.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 6);

    const goodText = 'run npm run build before vitest';
    const goodId = idOf(goodText);
    const badText = 'old tip \x1b[31mRED\x1b[0m\x07INJECT';
    const badId = idOf(badText);
    const goneId = 'dead00';
    const nowIso = new Date().toISOString();

    writeFileSync(join(dir, 'build.md'), `# desc: build tips\n+3\t${goodText}\n-1\t${badText}\n`);
    writeFileSync(
      join(dir, '.nb-usage.log'),
      [
        `${nowIso}\tbuild\tadd\tok\t5ms\ts1\t${goodId}\taccepted\t\t\t\t\t\t\t\t0\t\t`,
        `${nowIso}\tbuild\tvote\tok\t2ms\ts1\t${goodId}\tup\t\t\t\t\t\t\t\t0\t\t`,
        `${nowIso}\tbuild\tvote\tok\t2ms\ts1\t${badId}\tdown\t\t\t\t\t\t\t\t0\t\t`,
        `${nowIso}\tbuild\tvote\tok\t2ms\ts1\t${goneId}\tdown\t\t\t\t\t\t\t\t0\t\t`,
        `${nowIso}\tbuild\tadd\tok\t3ms\ts1\t\tdedup-blocked\t${goodId}\t\t\t\t\t\t\t0\t\t`,
      ].join('\n') + '\n',
    );

    // Healthy non-TTY cron run: quiet stdout, writes postcard.
    const r = spawnSync('bash', [script], { env: envWith(dir), encoding: 'utf-8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    const digest = readFileSync(join(dir, '.nb-digest.txt'), 'utf-8');
    expect(digest).toMatch(/^What your AI learned \(\d{4}-\d{2}-\d{2}\):/);
    expect(digest).toContain('1 added, 3 votes (1 up, 2 down)');
    expect(digest).toContain(`[+3] build: ${goodText}`);
    expect(digest).toContain(`[${badId}] build: old tip RED INJECT`);
    expect(digest).not.toContain('\x1b');
    expect(digest).not.toContain('\x07');
    expect(digest).toContain(`[${goneId}] (evicted/moved)`);
    expect(digest).toContain('Near-duplicates flagged: 1.');
    expect(digest).toContain('Backup: OK');
    // Digest never dirties git status.
    expect(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf-8' }).trim()).toBe('');

    // NB_BACKUP_PRINT_DIGEST=1 prints postcard to stdout.
    const rPrint = spawnSync('bash', [script], { env: envWith(dir, { NB_BACKUP_PRINT_DIGEST: '1' }), encoding: 'utf-8' });
    expect(rPrint.status).toBe(0);
    expect(rPrint.stdout).toBe(digest);

    // NB_BACKUP_DIGEST=0 skips writing postcard.
    unlinkSync(join(dir, '.nb-digest.txt'));
    const rOff = spawnSync('bash', [script], { env: envWith(dir, { NB_BACKUP_DIGEST: '0' }), encoding: 'utf-8' });
    expect(rOff.status).toBe(0);
    expect(existsSync(join(dir, '.nb-digest.txt'))).toBe(false);

    // Symlinked .nb-digest.txt is never followed and never fails the backup exit code.
    const outside = mkdtempSync(join(tmpdir(), 'agent-notebook-digest-sym-'));
    try {
      const victim = join(outside, 'victim.txt');
      writeFileSync(victim, 'KEEP\n');
      symlinkSync(victim, join(dir, '.nb-digest.txt'));
      const rSym = spawnSync('bash', [script], { env: envWith(dir), encoding: 'utf-8' });
      expect(rSym.status).toBe(0);
      expect(readFileSync(victim, 'utf-8')).toBe('KEEP\n');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
