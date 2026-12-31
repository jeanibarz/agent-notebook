import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, symlinkSync, chmodSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { KNOWN_FLAGS } from './cli-args.js';
import { MUTATING_COMMANDS, KNOWN_COMMANDS } from './commands.js';

// Guards issue #244: nb-git-wrapper.mjs commits a notebook on every *mutating*
// nb command, but its hard-coded MUTATING set once omitted `move` — a fully
// shipped command that rewrites two shelves — so a move was silently left
// uncommitted, breaking the one-commit-per-change contract for that command.
// These are the wrapper's first behavioral tests: we drive the REAL wrapper
// against throwaway git repos and assert commit behavior, exit-code fidelity,
// GIT_* stripping, and fail-open on git error.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const wrapper = join(root, 'examples', 'nb-git-wrapper.mjs');
const source = readFileSync(wrapper, 'utf-8');

let nbDir: string;

/** A throwaway git repo seeded with one empty commit, so HEAD exists and commit
 *  counting starts from a known baseline. Identity lives in the repo config so no
 *  GIT_AUTHOR / GIT_COMMITTER env is needed (and the wrapper is free to strip
 *  env without starving `git commit` of an author). */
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

function lastSubject(dir: string): string {
  return execFileSync('git', ['-C', dir, 'log', '-1', '--format=%s'], { encoding: 'utf-8' }).trim();
}

/** Drive the real wrapper. `env` overlays the base env (which pins NB_DIR). The
 *  wrapper resolves `agent-notebook` by self-reference to this repo's own
 *  freshly-built dist/cli.js (the pretest build guarantees it exists). */
function runWrapper(args: string[], env: NodeJS.ProcessEnv = {}): { status: number; stderr: string } {
  const r = spawnSync('node', [wrapper, ...args], {
    env: { ...process.env, NB_DIR: nbDir, ...env },
    encoding: 'utf-8',
    timeout: 20000, // a hung wrapper must not stall the suite
  });
  return { status: r.status ?? 1, stderr: r.stderr ?? '' };
}

beforeEach(() => {
  nbDir = mkdtempSync(join(tmpdir(), 'nb-git-wrapper-'));
  seedRepo(nbDir);
});
afterEach(() => {
  rmSync(nbDir, { recursive: true, force: true });
});

describe('nb-git-wrapper MUTATING set (issue #244)', () => {
  test('the source lists `move` in the MUTATING set and the doc comment', () => {
    // Pin the literal change so a future edit that drops `move` from either the
    // commit-gating set or the documented surface fails here, independent of the
    // behavioral tests below.
    expect(source).toMatch(/const MUTATING = new Set\(\[[^\]]*'move'[^\]]*\]\);/);
    expect(source).toContain('add/vote/merge/rm/split/move/describe');
  });

  test('REASON_COMMANDS matches KNOWN_FLAGS rows listing --reason', () => {
    const m = source.match(/const REASON_COMMANDS = new Set\(\[([^\]]+)\]\);/);
    expect(m).not.toBeNull();
    const wrapperReason = [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
    const expected = Object.keys(KNOWN_FLAGS).filter((k) => KNOWN_FLAGS[k].includes('--reason')).sort();
    expect(wrapperReason).toEqual(expected);
  });

  test('`nb move` through the wrapper produces exactly one commit naming the move', () => {
    // A lesson must exist in the source shelf before it can be moved.
    expect(runWrapper(['add', 'src-shelf', 'remember to feed the hamster']).status).toBe(0);
    const before = commitCount(nbDir);

    const moved = runWrapper(['move', 'src-shelf', 'dst-shelf', 'hamster']);
    expect(moved.status).toBe(0);

    // Exactly one new commit — not zero (the bug), not two.
    expect(commitCount(nbDir)).toBe(before + 1);
    // The commit names the move (message is `nb <cmd> <source-shelf>`).
    expect(lastSubject(nbDir)).toBe('nb move src-shelf');
  });

  test('a mutating command (`add`) commits', () => {
    const before = commitCount(nbDir);
    expect(runWrapper(['add', 'notes', 'a durable lesson']).status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(lastSubject(nbDir)).toBe('nb add notes');
  });

  test("the wrapper's MUTATING literal equals the CLI's MUTATING_COMMANDS (issue #411)", () => {
    const m = source.match(/const MUTATING = new Set\(\[([^\]]*)\]\);/);
    expect(m).not.toBeNull();
    const literal = [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
    expect(literal).toEqual([...MUTATING_COMMANDS].sort());
    // Every mutating command must also be a command the CLI actually dispatches.
    for (const c of MUTATING_COMMANDS) expect(KNOWN_COMMANDS as readonly string[]).toContain(c);
  });

  test.each(MUTATING_COMMANDS)('`%s` through the wrapper yields exactly one commit', (cmd) => {
    // Seed two lessons in a source shelf (merge needs two ids; move/split/rm/vote one).
    expect(runWrapper(['add', 'src-shelf', 'alpha lesson one']).status).toBe(0);
    expect(runWrapper(['add', 'src-shelf', 'beta lesson two']).status).toBe(0);
    const shown = execFileSync('node', [join(root, 'dist', 'cli.js'), 'show', 'src-shelf'], {
      encoding: 'utf-8',
      env: { ...process.env, NB_DIR: nbDir },
    });
    const ids = [...shown.matchAll(/^([0-9a-f]{6})\s/gm)].map((x) => x[1]);
    expect(ids).toHaveLength(2);
    const args: Record<string, string[]> = {
      add: ['add', 'src-shelf', 'gamma lesson three'],
      vote: ['vote', 'src-shelf', ids[0], '+1'],
      merge: ['merge', 'src-shelf', ids[0], ids[1], 'alpha and beta merged'],
      rm: ['rm', 'src-shelf', ids[0]],
      split: ['split', 'src-shelf', ids[0], 'alpha part one', 'alpha part two'],
      move: ['move', 'src-shelf', 'dst-shelf', ids[0]],
      describe: ['describe', 'src-shelf', 'a shelf description'],
    };
    const before = commitCount(nbDir);
    expect(runWrapper(args[cmd]).status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(lastSubject(nbDir)).toBe(`nb ${cmd} src-shelf`);
  });

  test('a read-only command (`show`) produces no commit', () => {
    // Seed a shelf so `show` has something to read, committed as its own step.
    expect(runWrapper(['add', 'notes', 'a durable lesson']).status).toBe(0);
    const before = commitCount(nbDir);

    const shown = runWrapper(['show', 'notes']);
    expect(shown.status).toBe(0);
    // The wrapper never calls autoCommit for a non-mutating command.
    expect(commitCount(nbDir)).toBe(before);
  });

  test('the wrapper preserves the CLI exit code and does not commit on a failed mutating command', () => {
    // Dirty the tree with an untracked file FIRST, so that a wrapper which ran
    // autoCommit regardless of the exit code would stage and commit it — making
    // this a real test of the `code === 0` gate, not a vacuous one (a failing
    // `move` writes nothing, so a clean tree would show no commit either way).
    writeFileSync(join(nbDir, 'stray.txt'), 'uncommitted\n', 'utf-8');
    const before = commitCount(nbDir);

    // `move` with no selector → the CLI exits 1 (a handled argument error).
    const failed = runWrapper(['move', 'src-shelf', 'dst-shelf']);
    expect(failed.status).toBe(1);
    // code !== 0 ⇒ autoCommit is never invoked, so history is untouched despite
    // the dirty tree.
    expect(commitCount(nbDir)).toBe(before);
    expect(existsSync(join(nbDir, 'stray.txt'))).toBe(true); // still uncommitted/working-tree only
  });

  test('GIT_* env is stripped so the commit targets NB_DIR, not an inherited repo', () => {
    // A decoy repo whose GIT_DIR would hijack `git -C <NB_DIR>` if the wrapper did
    // not strip nested GIT_* vars: the commit would land in the decoy instead.
    const decoy = mkdtempSync(join(tmpdir(), 'nb-git-wrapper-decoy-'));
    try {
      seedRepo(decoy);
      const nbBefore = commitCount(nbDir);
      const decoyBefore = commitCount(decoy);

      const r = runWrapper(['add', 'notes', 'a durable lesson'], {
        GIT_DIR: join(decoy, '.git'),
        GIT_WORK_TREE: decoy,
      });
      expect(r.status).toBe(0);

      // The commit landed in NB_DIR (stripping worked) and NOT in the decoy.
      expect(commitCount(nbDir)).toBe(nbBefore + 1);
      expect(commitCount(decoy)).toBe(decoyBefore);
    } finally {
      rmSync(decoy, { recursive: true, force: true });
    }
  });

  test('a git error never fails an nb call (fail-open)', () => {
    // Replace .git with a plain file: `existsSync(.git)` still passes, so the
    // wrapper attempts the commit, but every `git -C <dir>` call fails. The nb
    // command must still succeed (exit 0) and the lesson must still be written.
    rmSync(join(nbDir, '.git'), { recursive: true, force: true });
    writeFileSync(join(nbDir, '.git'), 'not a git repo\n', 'utf-8');

    const r = runWrapper(['add', 'notes', 'a durable lesson']);
    expect(r.status).toBe(0);
    // The real CLI wrote the lesson before any git call — a git failure loses nothing.
    expect(existsSync(join(nbDir, 'notes.md'))).toBe(true);
    expect(readFileSync(join(nbDir, 'notes.md'), 'utf-8')).toContain('a durable lesson');
  });
});

describe('nb-git-wrapper installed outside the package (issue #376)', () => {
  // The documented install copies the wrapper to ~/.local/bin, where normal module
  // resolution cannot see a global npm install. Simulate that: a copy in a temp dir
  // with a fake `npm` on PATH whose global root holds a symlink to this repo.
  function installCopy(): { dir: string; env: NodeJS.ProcessEnv } {
    const dir = mkdtempSync(join(tmpdir(), 'nb-wrapper-copy-'));
    const globalRoot = join(dir, 'global', 'node_modules');
    mkdirSync(globalRoot, { recursive: true });
    symlinkSync(root, join(globalRoot, 'agent-notebook'), 'dir');
    mkdirSync(join(dir, 'bin'));
    const fakeNpm = join(dir, 'bin', 'npm');
    writeFileSync(fakeNpm, `#!/bin/sh\necho "${globalRoot}"\n`);
    chmodSync(fakeNpm, 0o755);
    copyFileSync(wrapper, join(dir, 'nb-git-wrapper.mjs'));
    writeFileSync(join(dir, 'nb'), '#!/bin/sh\nexec node "$(dirname "$0")/nb-git-wrapper.mjs" "$@"\n');
    chmodSync(join(dir, 'nb'), 0o755);
    return { dir, env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}` } };
  }

  test.skipIf(process.platform === 'win32')('the documented shim + .mjs copy runs via the global npm root', () => {
    const { dir, env } = installCopy();
    try {
      const r = spawnSync(join(dir, 'nb'), ['--version'], {
        env: { ...process.env, NB_DIR: nbDir, ...env },
        encoding: 'utf-8',
        timeout: 20000,
      });
      expect(r.stderr).not.toContain('Cannot find module');
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Issue #405: the documented recipe bakes the global root into the shim as NODE_PATH,
  // so a call does not spawn `npm root -g`. The fake npm logs every invocation.
  function installDocumentedShim(npmRoot: (globalRoot: string) => string): { dir: string; log: string; env: NodeJS.ProcessEnv } {
    const { dir } = installCopy();
    const globalRoot = join(dir, 'global', 'node_modules');
    const log = join(dir, 'npm-calls.log');
    const fakeNpm = join(dir, 'bin', 'npm');
    writeFileSync(fakeNpm, `#!/bin/sh\necho called >> "${log}"\necho "${npmRoot(globalRoot)}"\n`);
    chmodSync(fakeNpm, 0o755);
    const home = join(dir, 'home');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    copyFileSync(wrapper, join(home, '.local', 'bin', 'nb-git-wrapper.mjs'));
    const env = { ...process.env, HOME: home, PATH: `${join(dir, 'bin')}:${process.env.PATH}` };
    // Run the install lines of the documented recipe verbatim (docs/harness-setup.md).
    const doc = readFileSync(join(root, 'docs', 'harness-setup.md'), 'utf-8');
    const recipe = doc.split('\n').filter((l) => l.startsWith('NB_GLOBAL_ROOT=') || l.startsWith("printf '#!/bin/sh")).join('\n');
    expect(recipe).toContain('NODE_PATH');
    const w = spawnSync('sh', ['-c', recipe], { env, encoding: 'utf-8' });
    expect(w.status).toBe(0);
    chmodSync(join(home, '.local', 'bin', 'nb'), 0o755);
    writeFileSync(log, ''); // forget the install-time lookup; only call-time invocations count
    return { dir, log, env: { ...env, NB_DIR: nbDir } };
  }

  test.skipIf(process.platform === 'win32')('a shim written by the documented recipe does not spawn npm at call time', () => {
    const { dir, log, env } = installDocumentedShim((g) => g);
    try {
      const r = spawnSync(join(dir, 'home', '.local', 'bin', 'nb'), ['--version'], { env, encoding: 'utf-8', timeout: 20000 });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);
      expect(readFileSync(log, 'utf-8')).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('a shim without NODE_PATH does spawn npm (the two paths are distinct)', () => {
    const { dir, env } = installCopy();
    const log = join(dir, 'npm-calls.log');
    try {
      const globalRoot = join(dir, 'global', 'node_modules');
      writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/sh\necho called >> "${log}"\necho "${globalRoot}"\n`);
      chmodSync(join(dir, 'bin', 'npm'), 0o755);
      const r = spawnSync(join(dir, 'nb'), ['--version'], { env: { ...process.env, NB_DIR: nbDir, ...env }, encoding: 'utf-8', timeout: 20000 });
      expect(r.status).toBe(0);
      expect(readFileSync(log, 'utf-8')).toContain('called');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('a baked root that no longer exists falls back to npm and still runs', () => {
    const { dir, log, env } = installDocumentedShim((g) => g);
    try {
      const shim = join(dir, 'home', '.local', 'bin', 'nb');
      const baked = join(dir, 'global', 'node_modules');
      writeFileSync(shim, readFileSync(shim, 'utf-8').replace(baked, join(dir, 'gone')));
      const r = spawnSync(shim, ['--version'], { env, encoding: 'utf-8', timeout: 20000 });
      expect(r.status).toBe(0);
      expect(readFileSync(log, 'utf-8')).toContain('called');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('the recipe bakes nothing when npm reports a directory that does not exist', () => {
    const { dir, env } = installDocumentedShim((g) => join(g, 'missing'));
    try {
      expect(readFileSync(join(dir, 'home', '.local', 'bin', 'nb'), 'utf-8')).toContain('NODE_PATH=""');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('when the package cannot be found the message says what was searched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nb-wrapper-missing-'));
    try {
      mkdirSync(join(dir, 'bin'));
      writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/sh\necho "${join(dir, 'empty')}"\n`);
      chmodSync(join(dir, 'bin', 'npm'), 0o755);
      copyFileSync(wrapper, join(dir, 'nb-git-wrapper.mjs'));
      const r = spawnSync('node', [join(dir, 'nb-git-wrapper.mjs'), '--version'], {
        env: { ...process.env, NB_DIR: nbDir, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
        encoding: 'utf-8',
        timeout: 20000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("searched the wrapper's own location");
      expect(r.stderr).toContain(`the global npm root (${join(dir, 'empty')})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Issue #401: the CLI installs its broken-pipe and signal-lock-release guards only
// when it is the main module, so the wrapper (which imports runNbCli) must install
// them itself. These drive the real wrapper under a real pipe / real signal.
describe('nb-git-wrapper process guards (issue #401)', () => {
  test.skipIf(process.platform === 'win32')('`show | head -1` through the wrapper exits 0 with no EPIPE', () => {
    // Output must exceed the ~64 KiB pipe buffer, or head closing early never
    // produces EPIPE and the test would pass without the fix.
    const lines: string[] = [];
    for (let i = 0; i < 3000; i++) lines.push(`+1\t#${i} ${'x'.repeat(180)}`);
    writeFileSync(join(nbDir, 'big.md'), lines.join('\n') + '\n');
    const r = spawnSync(
      'bash',
      ['-c', `set -o pipefail; node ${JSON.stringify(wrapper)} show big | head -1`],
      { env: { ...process.env, NB_DIR: nbDir }, encoding: 'utf-8', timeout: 20000 },
    );
    expect(r.stderr).not.toMatch(/EPIPE/);
    expect(r.status).toBe(0);
    expect(r.stdout.split('\n').filter(Boolean)).toHaveLength(1);
  });

  test.skipIf(process.platform === 'win32')('a SIGTERM while `.nb.lock` is held leaves no lock behind', async () => {
    const lock = join(nbDir, '.nb.lock');
    for (let trial = 0; trial < 5; trial++) {
      const child = spawn('node', [wrapper, 'add', 'sig-shelf', `lesson ${trial}`], {
        env: { ...process.env, NB_DIR: nbDir },
        stdio: 'ignore',
      });
      const exited = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
        child.on('exit', (code, sig) => resolve({ code, sig }));
        child.on('error', reject);
      });
      // Send the signal the moment the lock appears (or give up once it exits).
      let done = false;
      void exited.then(() => {
        done = true;
      });
      const deadline = Date.now() + 15000;
      while (!done && !existsSync(lock) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1));
      }
      if (!done) child.kill('SIGTERM');
      const { sig } = await exited;
      // Without the handler the default disposition kills it outright (sig set).
      expect(sig).toBeNull();
      expect(existsSync(lock)).toBe(false);
    }
  }, 60000);
});

// Issue #548: with NB_DIR unset the wrapper must not pin the shared notebook (it used
// to set NB_DIR itself), and it commits the folder the CLI wrote.
describe('the wrapper follows the place nb resolves (issue #548)', () => {
  let tmp: string;
  let home: string;
  let shared: string;
  let own: string;
  let project: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nb wrapper place '));
    home = join(tmp, 'home');
    shared = join(home, '.agent-notebook', 'notebooks');
    own = join(home, '.agent-notebook', 'projects', 'acme-app');
    project = join(tmp, 'app');
    mkdirSync(shared, { recursive: true });
    mkdirSync(project);
    execFileSync('git', ['init', '-q', project]);
    execFileSync('git', ['-C', project, 'remote', 'add', 'origin', 'git@github.com:acme/app.git']);
    seedRepo(shared);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function run(args: string[]): number {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    for (const k of Object.keys(env)) if (k.startsWith('NB_') || k.startsWith('GIT_')) delete env[k];
    const r = spawnSync('node', [wrapper, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 20000 });
    return r.status ?? 1;
  }

  test('the package ships place.js beside cli.js, where the wrapper loads it', () => {
    expect(existsSync(join(root, 'dist', 'place.js'))).toBe(true);
    expect(source).toContain("join(dirname(entry), 'place.js')");
  });

  test('NB_DIR unset and no project folder: the commit goes to the shared default, as before', () => {
    const before = commitCount(shared);
    expect(run(['add', 'x@acme-app', 'a shared lesson'])).toBe(0);
    expect(commitCount(shared)).toBe(before + 1);
  });

  test('NB_DIR unset and a project folder: the lesson and its commit go to the own folder, the shared repository is untouched', () => {
    mkdirSync(own, { recursive: true });
    seedRepo(own);
    const sharedBefore = commitCount(shared);
    const ownBefore = commitCount(own);
    expect(run(['add', 'x@acme-app', 'an own lesson'])).toBe(0);
    expect(existsSync(join(own, 'x@acme-app.md'))).toBe(true);
    expect(existsSync(join(shared, 'x@acme-app.md'))).toBe(false);
    expect(commitCount(own)).toBe(ownBefore + 1);
    expect(commitCount(shared)).toBe(sharedBefore);
  });

  test('non-mutating commands and NB_GIT_AUTOCOMMIT=0 skip wrapper resolvePlace git spawns', () => {
    mkdirSync(own, { recursive: true });
    const binDir = join(tmp, 'fake-bin');
    const logFile = join(tmp, 'git-calls.log');
    mkdirSync(binDir);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
    const fakeGit = join(binDir, 'git');
    writeFileSync(fakeGit, `#!/bin/sh\necho "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`);
    chmodSync(fakeGit, 0o755);
    const runWithLog = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
      rmSync(logFile, { force: true });
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, PATH: `${binDir}:${process.env.PATH ?? ''}`, ...extra };
      for (const k of Object.keys(env)) if (k.startsWith('NB_') && !(k in extra)) delete env[k];
      for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
      const r = spawnSync('node', [wrapper, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 20000 });
      const calls = existsSync(logFile) ? readFileSync(logFile, 'utf-8').trim().split('\n').filter(Boolean).length : 0;
      return { status: r.status ?? 1, calls };
    };
    // `completion` is place-free inside runNbCli, so any git call here came from the wrapper's placeDir.
    const r = runWithLog(['completion', 'bash']);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(0);
    // Read-only `describe <shelf>` skips autoCommit too.
    seedRepo(own);
    expect(run(['add', 'x@acme-app', 'desc check'])).toBe(0);
    const ownBefore = commitCount(own);
    writeFileSync(join(own, 'extra.txt'), 'untracked\n');
    expect(run(['describe', 'x@acme-app'])).toBe(0);
    expect(commitCount(own)).toBe(ownBefore);
  });
});

describe('nb-git-wrapper commit safety guards', () => {
  test('mid-merge: writes the clean shelf but leaves MERGE_HEAD, unmerged paths, and HEAD untouched', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'nb-git-wrap-merge-'));
    try {
      const remote = join(tmp, 'r.git');
      const b = join(tmp, 'B');
      execFileSync('git', ['init', '-q', '-b', 'main', '--bare', remote]);
      execFileSync('git', ['-C', nbDir, 'branch', '-M', 'main']);
      execFileSync('git', ['-C', nbDir, 'remote', 'add', 'origin', remote]);
      writeFileSync(join(nbDir, 'conflict.md'), '+1\tbase\n');
      execFileSync('git', ['-C', nbDir, 'add', '-A']);
      execFileSync('git', ['-C', nbDir, 'commit', '-qm', 'base']);
      execFileSync('git', ['-C', nbDir, 'push', '-q', 'origin', 'main']);
      execFileSync('git', ['clone', '-q', remote, b]);
      execFileSync('git', ['-C', b, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', b, 'config', 'user.name', 't']);
      writeFileSync(join(b, 'conflict.md'), '+1\tfrom B\n');
      execFileSync('git', ['-C', b, 'commit', '-qam', 'b']);
      execFileSync('git', ['-C', b, 'push', '-q', 'origin', 'HEAD:main']);
      writeFileSync(join(nbDir, 'conflict.md'), '+1\tfrom A\n');
      execFileSync('git', ['-C', nbDir, 'commit', '-qam', 'a']);
      execFileSync('git', ['-C', nbDir, 'fetch', '-q', 'origin']);
      spawnSync('git', ['-C', nbDir, 'merge', 'origin/main']);
      expect(existsSync(join(nbDir, '.git', 'MERGE_HEAD'))).toBe(true);
      const before = commitCount(nbDir);
      const r = runWrapper(['add', 'clean', 'new lesson during merge']);
      expect(r.status).toBe(0);
      expect(readFileSync(join(nbDir, 'clean.md'), 'utf-8')).toContain('new lesson during merge');
      expect(commitCount(nbDir)).toBe(before);
      expect(existsSync(join(nbDir, '.git', 'MERGE_HEAD'))).toBe(true);
      expect(execFileSync('git', ['-C', nbDir, 'ls-files', '-u'], { encoding: 'utf-8' }).trim()).not.toBe('');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('non-1 exit from `git diff --cached --quiet` does not fall through to commit', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'nb-git-wrap-diffrc-'));
    try {
      const binDir = join(tmp, 'bin');
      mkdirSync(binDir);
      const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
      const fakeGit = join(binDir, 'git');
      writeFileSync(fakeGit, `#!/bin/sh\ncase "$*" in *"diff --cached --quiet"*) exit 128;; esac\nexec "${realGit}" "$@"\n`);
      chmodSync(fakeGit, 0o755);
      // Pre-stage an unrelated file so a fall-through `git commit` would succeed.
      writeFileSync(join(nbDir, 'staged.txt'), 'staged\n');
      execFileSync('git', ['-C', nbDir, 'add', 'staged.txt']);
      const before = commitCount(nbDir);
      const r = runWrapper(['add', 'notes', 'lesson'], { PATH: `${binDir}:${process.env.PATH ?? ''}` });
      expect(r.status).toBe(0);
      expect(commitCount(nbDir)).toBe(before);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.each(['CHERRY_PICK_HEAD', 'REVERT_HEAD'])('%s in progress: writes clean shelf, keeps marker, does not commit (issue #660)', (marker) => {
    writeFileSync(join(nbDir, '.git', marker), '0'.repeat(40) + '\n');
    const before = commitCount(nbDir);
    const r = runWrapper(['add', 'clean', `lesson during ${marker}`]);
    expect(r.status).toBe(0);
    expect(readFileSync(join(nbDir, 'clean.md'), 'utf-8')).toContain(`lesson during ${marker}`);
    expect(commitCount(nbDir)).toBe(before);
    expect(existsSync(join(nbDir, '.git', marker))).toBe(true);
  });

  test('help flags (--help / -h) skip auto-commit; --note --help and -- --help still commit (issue #660)', () => {
    const before = commitCount(nbDir);
    expect(runWrapper(['describe', 'alpha', '--help']).status).toBe(0);
    expect(runWrapper(['add', 'alpha', '-h']).status).toBe(0);
    expect(commitCount(nbDir)).toBe(before);
    expect(execFileSync('git', ['-C', nbDir, 'diff', '--cached', '--name-only'], { encoding: 'utf-8' }).trim()).toBe('');

    expect(runWrapper(['add', 'alpha', 'lesson with flag value', '--note', '--help']).status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(runWrapper(['add', 'alpha', '--', '--help']).status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 2);
  });

  test('sessionTrailerFor scrubs \\v, \\f, U+2028, and U+2029 in Nb-Session trailer (#656)', () => {
    const r = runWrapper(['add', 'alpha', 'lesson with trailer'], {
      NB_GIT_SESSION_TRAILER: '1',
      NB_SESSION: 's1\v\f\u2028\u2029tail',
    });
    expect(r.status).toBe(0);
    const body = execFileSync('git', ['-C', nbDir, 'log', '-1', '--format=%B'], { encoding: 'utf-8' });
    expect(body).toContain('Nb-Session: s1 tail');
    expect(body).not.toMatch(/[\v\f\u2028\u2029]/);
  });

  test('cliPositionals preserves --json inside --note/--reason value slots and scans left-to-right (issue #678)', async () => {
    writeFileSync(join(nbDir, 'wrong.md'), '+1\tunrelated\n');
    let before = commitCount(nbDir);
    const rAdd = runWrapper(['add', '--note', '--json', 'alpha', 'wrong']);
    expect(rAdd.status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(lastSubject(nbDir)).toBe('nb add alpha');
    const porcelainAfterAdd = execFileSync('git', ['-C', nbDir, 'status', '--porcelain'], { encoding: 'utf-8' });
    expect(porcelainAfterAdd).toContain('?? wrong.md');
    expect(porcelainAfterAdd).not.toContain('alpha.md');

    before = commitCount(nbDir);
    const rDesc = runWrapper(['describe', '--reason', '--json', 'alpha2', 'my desc']);
    expect(rDesc.status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(lastSubject(nbDir)).toBe('nb describe alpha2');

    // Left-to-right: `--reason --note` passes core today; also extract `cliPositionals` directly to pin `--note --reason`.
    before = commitCount(nbDir);
    const rLtr = runWrapper(['add', '--reason', '--note', 'beta', 'ltr lesson']);
    expect(rLtr.status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(lastSubject(nbDir)).toBe('nb add beta');

    const start = source.indexOf('const REASON_COMMANDS =');
    const end = source.indexOf('/**\n * The shelf files THIS command wrote');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const cliPositionals = new Function(`${source.slice(start, end)}\nreturn cliPositionals;`)() as (argv: string[]) => string[];
    expect(cliPositionals(['add', '--note', '--reason', 'beta', 'ltr lesson'])).toEqual(['add', 'beta', 'ltr lesson']);
    expect(cliPositionals(['add', '--note', '--json', 'alpha', 'wrong'])).toEqual(['add', 'alpha', 'wrong']);
    expect(cliPositionals(['add', '--note', '--', 'beta', 'ltr lesson'])).toEqual(['add', 'beta', 'ltr lesson']);
    expect(cliPositionals(['add', '--desc', '--json', 'alpha', 'desc value'])).toEqual(['add', 'alpha', 'desc value']);
    expect(cliPositionals(['add', '--desc', 'open when building', 'delta', 'lesson'])).toEqual(['add', 'delta', 'lesson']);
    expect(cliPositionals(['add', '--desc', '--', 'delta', 'lesson'])).toEqual(['add', 'delta', 'lesson']);

    // `--desc` before the shelf on `nb add` must commit the shelf file, not `--desc.md`.
    before = commitCount(nbDir);
    const rAddDesc = runWrapper(['add', '--desc', 'open when building', 'delta', 'desc before shelf']);
    expect(rAddDesc.status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(lastSubject(nbDir)).toBe('nb add delta');
    const descFiles = execFileSync('git', ['-C', nbDir, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf-8' })
      .trim()
      .split('\n');
    expect(descFiles).toContain('delta.md');
    expect(descFiles).not.toContain('--desc.md');

    // Verify isHelpRequest matches cli-args.ts helpRequest on literal -- inside value-flag slots (issue #677).
    const helpStart = source.indexOf('/** True when argv asks for help');
    const helpEnd = source.indexOf('/** True when `dir` holds unmerged');
    expect(helpStart).toBeGreaterThan(0);
    expect(helpEnd).toBeGreaterThan(helpStart);
    const isHelpRequest = new Function(`${source.slice(start, end)}\n${source.slice(helpStart, helpEnd)}\nreturn isHelpRequest;`)() as (argv: string[]) => boolean;
    expect(isHelpRequest(['add', 's', 't', '--note', '--', '--help'])).toBe(true);
    expect(isHelpRequest(['add', 's', 't', '--note', '--', '--', '--help'])).toBe(false);
    expect(isHelpRequest(['add', 's', 't', '--limit', '--help'])).toBe(true);

    // Drift guard: COMMAND_VALUE_FLAGS matches KNOWN_FLAGS ∩ VALUE_FLAGS in src/cli-args.ts.
    const cliArgsSrc = readFileSync(join(root, 'src', 'cli-args.ts'), 'utf-8');
    const vfMatch = cliArgsSrc.match(/const VALUE_FLAGS = new Set\(\[([^\]]+)\]\);/);
    expect(vfMatch).not.toBeNull();
    const coreValueFlags = new Set([...vfMatch![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!));
    const { KNOWN_FLAGS } = await import('./cli-args.js');
    const expected: Record<string, string[]> = {};
    for (const [cmd, flags] of Object.entries(KNOWN_FLAGS)) {
      const vf = flags.filter((f) => coreValueFlags.has(f)).sort();
      if (vf.length > 0) expected[cmd] = vf;
    }
    const wrapperMap = new Function(`${source.slice(start, end)}\nreturn COMMAND_VALUE_FLAGS;`)() as Record<string, Set<string>>;
    const actual: Record<string, string[]> = {};
    for (const [cmd, s] of Object.entries(wrapperMap)) actual[cmd] = [...s].sort();
    expect(actual).toEqual(expected);

    // `--json` in flag position before the shelf is still stripped, and `--json` after `--` stays literal.
    before = commitCount(nbDir);
    const rFlag = runWrapper(['add', '--json', 'gamma', '--', '--json']);
    expect(rFlag.status).toBe(0);
    expect(commitCount(nbDir)).toBe(before + 1);
    expect(lastSubject(nbDir)).toBe('nb add gamma');
  });

  test('scrubs inherited GIT_*_PATHSPECS env vars so :(exclude) pathspecs work (issue #679)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'nb-git-wrap-pathspec-'));
    try {
      const binDir = join(tmp, 'bin');
      const seenEnv = join(tmp, 'env.txt');
      mkdirSync(binDir);
      const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(binDir, 'git'),
        `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "\${GIT_LITERAL_PATHSPECS-<unset>}" "\${GIT_NOGLOB_PATHSPECS-<unset>}" "\${GIT_GLOB_PATHSPECS-<unset>}" "\${GIT_ICASE_PATHSPECS-<unset>}" >> "${seenEnv}"\nexec "${realGit}" "$@"\n`,
      );
      chmodSync(join(binDir, 'git'), 0o755);
      writeFileSync(join(nbDir, 'other.md'), '+1\tunrelated\n');
      const staleDir = join(nbDir, '.nb-git.lock.stale.123.deadbeef');
      mkdirSync(staleDir);
      writeFileSync(join(staleDir, 'owner'), '123.deadbeef\n');
      const before = commitCount(nbDir);
      const r = runWrapper(['add', 'mine', 'my lesson'], {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        GIT_LITERAL_PATHSPECS: '1',
        GIT_NOGLOB_PATHSPECS: '1',
        GIT_GLOB_PATHSPECS: '1',
        GIT_ICASE_PATHSPECS: '1',
      });
      expect(r.status).toBe(0);
      expect(commitCount(nbDir)).toBe(before + 1);
      const files = execFileSync('git', ['-C', nbDir, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf-8' })
        .trim()
        .split('\n')
        .sort();
      expect(files).toEqual(['.gitignore', 'mine.md']);
      const envLines = readFileSync(seenEnv, 'utf-8').trim().split('\n');
      expect(envLines.length).toBeGreaterThan(0);
      for (const line of envLines) expect(line).toBe('<unset>|<unset>|<unset>|<unset>');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('nb move phantom-reaping an untracked source shelf still commits dst.md (issue #687)', () => {
    writeFileSync(join(nbDir, 'src.md'), '+1\tmoving untracked lesson\n');
    const shown = execFileSync('node', [join(root, 'dist', 'cli.js'), 'show', 'src', '--json'], {
      env: { ...process.env, NB_DIR: nbDir },
      encoding: 'utf-8',
    });
    const id = (JSON.parse(shown) as { entries: { id: string }[] }).entries[0].id;
    const before = commitCount(nbDir);
    const r = runWrapper(['move', 'src', 'dst', id]);
    expect(r.status).toBe(0);
    expect(existsSync(join(nbDir, 'src.md'))).toBe(false);
    expect(existsSync(join(nbDir, 'dst.md'))).toBe(true);
    expect(commitCount(nbDir)).toBe(before + 1);
    const files = execFileSync('git', ['-C', nbDir, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf-8' })
      .trim()
      .split('\n')
      .sort();
    expect(files).toContain('dst.md');
    expect(files).not.toContain('src.md');
  });

  test('autoCommit unstages on commit or non-1 diff failure and sessionTrailerFor does not split surrogate pairs (#711)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'nb-git-wrap-711-'));
    try {
      // Pre-commit hook failure must not leave alpha.md or .gitignore staged for the next command.
      const hookDir = join(nbDir, '.git', 'hooks');
      mkdirSync(hookDir, { recursive: true });
      const hook = join(hookDir, 'pre-commit');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const rFail = runWrapper(['add', 'alpha', 'alpha lesson']);
      expect(rFail.status).toBe(0);
      const stagedAfterFail = execFileSync('git', ['-C', nbDir, 'diff', '--cached', '--name-only'], { encoding: 'utf-8' }).trim();
      expect(stagedAfterFail).toBe('');
      rmSync(hook);

      // Non-1 exit from `git diff --cached --quiet` must also unstage changes.
      const binDir = join(tmp, 'bin');
      mkdirSync(binDir);
      const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(binDir, 'git'),
        `#!/bin/sh\ncase "$*" in *"diff --cached --quiet"*) exit 128;; esac\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const rDiff = runWrapper(['add', 'gamma', 'gamma lesson'], { PATH: `${binDir}:${process.env.PATH ?? ''}` });
      expect(rDiff.status).toBe(0);
      expect(execFileSync('git', ['-C', nbDir, 'diff', '--cached', '--name-only'], { encoding: 'utf-8' }).trim()).toBe('');

      // Next normal command commits only beta.md, not previously failed alpha.md/gamma.md.
      // Also exercise sessionTrailerFor surrogate-pair boundary when capping NB_SESSION.
      const rBeta = runWrapper(['add', 'beta', 'beta lesson'], {
        NB_GIT_SESSION_TRAILER: '1',
        NB_MAX_CHARS: '20',
        NB_SESSION: `${'a'.repeat(18)}😀x`,
      });
      expect(rBeta.status).toBe(0);
      const body = execFileSync('git', ['-C', nbDir, 'log', '-1', '--format=%B'], { encoding: 'utf-8' });
      expect(body).toContain(`Nb-Session: ${'a'.repeat(18)}…`);
      expect(body).not.toContain('\uFFFD');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('autoCommit runs git reset -q when the first shelf git add fails after partial staging (#720)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'nb-git-wrap-720-'));
    try {
      const binDir = join(tmp, 'bin');
      const marker = join(tmp, 'first-add-failed');
      mkdirSync(binDir);
      const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
      writeFileSync(
        join(binDir, 'git'),
        `#!/bin/sh
if [ "$3" = "add" ] && [ "$4" = "-A" ] && [ "$5" = "--" ] && [ "$6" = "alpha.md" ]; then
  if [ ! -e "${marker}" ]; then
    : > "${marker}"
    "${realGit}" -C "$2" add -A -- alpha.md >/dev/null 2>&1 || true
    exit 128
  fi
fi
exec "${realGit}" "$@"
`,
        { mode: 0o755 },
      );
      const before = commitCount(nbDir);
      const rFail = runWrapper(['add', 'alpha', 'alpha lesson'], { PATH: `${binDir}:${process.env.PATH ?? ''}` });
      expect(rFail.status).toBe(0);
      expect(existsSync(marker)).toBe(true);
      expect(commitCount(nbDir)).toBe(before);
      expect(execFileSync('git', ['-C', nbDir, 'diff', '--cached', '--name-only'], { encoding: 'utf-8' }).trim()).toBe('');

      // Next command commits only beta.md, not alpha.md left behind from the failed add.
      const rBeta = runWrapper(['add', 'beta', 'beta lesson']);
      expect(rBeta.status).toBe(0);
      expect(commitCount(nbDir)).toBe(before + 1);
      const files = execFileSync('git', ['-C', nbDir, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf-8' })
        .trim()
        .split('\n');
      expect(files).toContain('beta.md');
      expect(files).not.toContain('alpha.md');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('nb move --all --allow-evict commits real shelves and --dry-run creates no commit', () => {
    expect(runWrapper(['add', 'old-src', 'lesson one']).status).toBe(0);
    expect(runWrapper(['add', 'new-dst', 'lesson two']).status).toBe(0);

    const beforeDry = commitCount(nbDir);
    const dry = runWrapper(['move', '--all', '--dry-run', 'old-src', 'new-dst']);
    expect(dry.status).toBe(0);
    expect(commitCount(nbDir)).toBe(beforeDry);

    const moved = runWrapper(['move', '--all', '--allow-evict', 'old-src', 'new-dst']);
    expect(moved.status).toBe(0);
    expect(commitCount(nbDir)).toBe(beforeDry + 1);
    expect(lastSubject(nbDir)).toBe('nb move old-src');
    const files = execFileSync('git', ['-C', nbDir, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf-8' })
      .trim()
      .split('\n');
    expect(files).toContain('new-dst.md');
    expect(files).toContain('old-src.md'); // tracked deletion
    expect(files).not.toContain('--all.md');
    expect(files).not.toContain('--allow-evict.md');
  });
});
