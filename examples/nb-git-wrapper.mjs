#!/usr/bin/env node
// nb-git-wrapper — run the real `nb` CLI, then record a git commit per change.
//
// WHAT IT ADDS
//   The `agent-notebook` package is deliberately offline and git-unaware: it
//   just edits a plain file. This wrapper layers ONE optional behaviour on top —
//   when your notebooks directory (NB_DIR) is a git repository, each successful
//   *mutating* command (add/vote/merge/rm/split/move/describe) is committed. The
//   result is a reviewable, revertible history of your agent's memory forming
//   over time, and a base the daily backup job (nb-backup.sh) can push.
//
// HOW TO USE IT (pick one)
//   • Put it first on PATH as `nb` (shadowing the global `nb`):
//       mkdir -p ~/.local/bin && cp nb-git-wrapper.mjs ~/.local/bin/nb-git-wrapper.mjs
//       NB_GLOBAL_ROOT="$(npm root -g)"; [ -d "$NB_GLOBAL_ROOT" ] || NB_GLOBAL_ROOT=   # bake the root only if it exists
//       printf '#!/bin/sh\nNODE_PATH="%s" exec node "$(dirname "$0")/nb-git-wrapper.mjs" "$@"\n' "$NB_GLOBAL_ROOT" > ~/.local/bin/nb
//       chmod +x ~/.local/bin/nb         # ensure ~/.local/bin precedes npm's bin
//     (Keep the .mjs name: older Node (e.g. 18, 22.5) cannot run an extensionless
//     ES module and stops at its first `import`. The shim works on all.)
//     (The shim bakes in the global npm root as NODE_PATH, so a call does not spawn
//     `npm root -g` (~120 ms). After a Node-version or npm-prefix change, rewrite the
//     shim; until then the wrapper still works via the per-call npm fallback.)
//   • Or keep the real `nb` as-is and call this explicitly where you want commits.
//
//   Then make NB_DIR a repo once:  (cd "$(nb path)" && git init)
//   On its first commit the wrapper seeds a default .gitignore (only if one is
//   absent — an existing file is never touched) so the churning usage log, lock,
//   and other transient runtime files stay out of history.
//
// PORTABILITY
//   Pure Node, no shell — works on Linux, macOS, and Windows alike. It resolves
//   whichever `agent-notebook` is installed (global or local), so it tracks the
//   package version you actually run; nothing is vendored or forked.
//
// SAFETY / FAIL-OPEN
//   The lesson is written to disk by the real CLI BEFORE any lock or git call. If
//   git is missing, NB_DIR is not a repo, there is no commit identity, a hook
//   hangs, or the lock can't be taken, the commit is quietly skipped — a git
//   problem never fails an `nb` call or loses a lesson (the daily backup sweeps
//   any straggler). Opt out entirely with NB_GIT_AUTOCOMMIT=0.
//
// TASK ATTRIBUTION (opt-in)
//   Set NB_GIT_SESSION_TRAILER=1 and every commit also carries a body line
//   `Nb-Session: <NB_SESSION>` (cleaned and capped exactly as the usage log stores
//   the session), so `git log --grep '^Nb-Session: <id>$'` finds a task's changes.
//   Off by default: it puts session ids into history the backup job may push.
//
// CONCURRENCY
//   Under the parallel-subagent workloads this project anticipates, two wrappers
//   race in the git section: with a plain `git add -A`, one stages the other's
//   already-written .md and bundles both under a single, mislabelled commit while
//   the loser finds nothing staged and drops its commit; and two concurrent git
//   invocations collide on `.git/index.lock`. Two independent guards fix this:
//     • autoCommit stages PER CHANGE — everything except `*.md`, then only the
//       shelves THIS command wrote — so a sibling's concurrently-written shelf is
//       never bundled in (see changedShelfPaths).
//     • a tiny per-NB_DIR mkdir lock (withGitLock) serializes the git section so
//       the invocations never collide on index.lock.
//   The lock guards ONLY the git calls — never the CLI write — so the lesson is
//   written first and is never delayed or lost by a git concern.

import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import {
  existsSync,
  writeFileSync,
  mkdirSync,
  rmdirSync,
  rmSync,
  renameSync,
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  unlinkSync,
  readdirSync,
  constants as fsConstants,
} from 'node:fs';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

// Commands that write a notebook — only these are worth a commit. Must match the
// package's mutating surface; a read-only command (show/list/search/stats/path)
// never commits.
const MUTATING = new Set(['add', 'vote', 'merge', 'rm', 'split', 'move', 'describe']);

// The transient runtime surface NB_DIR accumulates that must never enter history:
// the churning usage log and its sidecar/temp files (.nb-usage.log*), the lock,
// any *.tmp, retrospective sentinels (.retro-*), backup logs/status (.nb-backup.*),
// and the nightly postcard (.nb-digest.txt).
// Kept in sync with the git-versioning recipe in docs/harness-setup.md.
const DEFAULT_GITIGNORE = ['.nb-usage.log*', '.nb.lock', '*.tmp', '.retro-*', '.nb-backup.*', '.nb-digest.txt'];

// Inherited GIT_* vars pin git to another repo/worktree/index and would override
// our `-C <NB_DIR>`. If `nb` is ever invoked from inside a git hook (e.g. a
// pre-push that runs a tool which calls nb), an unstripped `git -C <NB_DIR> add`
// could commit to the WRONG repo. Strip them so the commit always targets NB_DIR.
const NESTED_GIT_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
  'GIT_INDEX_FILE',
  'GIT_LITERAL_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_WORK_TREE',
];

function cleanGitEnv() {
  const env = { ...process.env };
  for (const name of NESTED_GIT_ENV_VARS) delete env[name];
  return env;
}

/** Expand a leading `~` / `~/…` (and `~\\…` on Windows) exactly like the package's
 *  `expandHomeDir` (issue #334): `NB_DIR` set where no shell expands it (settings.json
 *  `env`, systemd, cron) must not become a literal `~` directory. `~user/…` is left alone. */
function expandHome(value) {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  if (process.platform === 'win32' && value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return value;
}

/** The notebooks directory the CLI will use — mirrors the package's resolution. */
function notebooksDir() {
  const fromEnv = process.env.NB_DIR;
  return fromEnv && fromEnv.trim() !== '' ? expandHome(fromEnv) : join(homedir(), '.agent-notebook', 'notebooks');
}

/** The global npm package root (`npm root -g`), or null if npm cannot report it. */
function globalNpmRoot() {
  try {
    const out = execFileSync('npm', ['root', '-g'], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: process.platform === 'win32', // npm is npm.cmd on Windows
    }).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}

/** Resolve the installed `agent-notebook` package's compiled CLI entry. */
function resolveNbCliEntry() {
  const require = createRequire(import.meta.url);
  // The package only publishes its main export (dist/index.js); the CLI is its
  // sibling dist/cli.js. Resolve main, then import cli.js by absolute path, which
  // bypasses the package `exports` restriction.
  let main;
  const searched = [`the wrapper's own location (${dirname(fileURLToPath(import.meta.url))})`];
  try {
    main = require.resolve('agent-notebook');
  } catch {
    // A copy in ~/.local/bin cannot see a global install by normal resolution, so
    // fall back to the global npm root (one subprocess; skipped when the shim set NODE_PATH).
    const globalRoot = globalNpmRoot();
    if (globalRoot) {
      searched.push(`the global npm root (${globalRoot})`);
      try {
        main = require.resolve('agent-notebook', { paths: [globalRoot] });
      } catch {
        /* fall through to the not-found error below */
      }
    } else {
      searched.push('the global npm root (`npm root -g` failed)');
    }
  }
  if (!main) throw new Error(`Cannot find module 'agent-notebook'; searched ${searched.join(' and ')}`);
  const entry = join(dirname(main), 'cli.js');
  if (!existsSync(entry)) throw new Error(`agent-notebook CLI not found at ${entry}`);
  return entry;
}

/**
 * Seed a default .gitignore in NB_DIR so the churning usage log and other
 * transient runtime files never enter history. Idempotent and non-destructive:
 * writes only when no .gitignore exists, so a user's own file is never clobbered.
 */
function ensureGitignore(dir) {
  const path = join(dir, '.gitignore');
  if (lstatOrNull(path) !== null) return; // respect any existing file, symlink (even dangling), or non-regular entry
  try {
    writeFileSync(path, DEFAULT_GITIGNORE.join('\n') + '\n', { encoding: 'utf-8', flag: 'wx' });
  } catch (e) {
    if (e && (e.code === 'EEXIST' || e.code === 'ELOOP')) return;
    throw e;
  }
}

// How long a waiter spins for the lock before failing open and committing without
// serialization (fail-open — the lesson is already safe, written before the lock).
const GIT_LOCK_WAIT_MS = 12_000;
// Reclaim a lock this old: its holder has crashed. Set safely ABOVE the git-only
// critical section this lock guards (worst-case sum of timed git calls in both
// this wrapper and nb-backup.sh, issue #680) so a live holder is never stolen.
// (The CLI write and its nested `.nb.lock` wait are OUTSIDE this lock, so they
// can't stretch the section, whatever NB_STALE_LOCK_MS is set to.)
const GIT_LOCK_STALE_MS = 95_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const OWNER_FILE = 'owner';
const REAP_DIR = 'reap';

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Read `<lock>/owner` without following symlinks or blocking on a FIFO. */
function readLockOwner(lock) {
  const ownerPath = join(lock, OWNER_FILE);
  let fd;
  try {
    if (!lstatSync(ownerPath).isFile()) return null;
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(ownerPath, flags);
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf-8', 0, n).trim() || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort close */
      }
    }
  }
}

/** Empty and remove a lock dir (throws if already gone or non-empty). */
function removeLockDir(lock) {
  try {
    unlinkSync(join(lock, OWNER_FILE));
  } catch {
    /* legacy lock has none */
  }
  try {
    rmdirSync(join(lock, REAP_DIR));
  } catch {
    /* no reap dir */
  }
  rmdirSync(lock);
}

/**
 * Reclaim a stale `.nb-git.lock` using the same owner-token + `reap`-mutex
 * protocol as `src/notebook.ts` (issue #624):
 *   - Read `owner` before `lstat` so (token, stale) comes from one generation.
 *   - Never follow, rename, or remove a symlink or non-directory at `lock`.
 *   - Acquire `<lock>/reap` via atomic `mkdir`, then re-verify inside `reap`
 *     that `lock` is still a real directory, `owner` still matches `observed`,
 *     and it is still stale (via `owner` mtime, or dev/ino + birthtime identity
 *     for legacy ownerless locks since `mkdir(reap)` bumps the dir mtime).
 *   - Rename aside with a random nonce before removing.
 */
function tryStealStaleGitLock(lock, staleMs) {
  const now = Date.now();
  const observed = readLockOwner(lock);
  const st = lstatOrNull(lock);
  if (!st || !st.isDirectory()) return false;
  if (observed !== null) {
    const ost = lstatOrNull(join(lock, OWNER_FILE));
    if (!ost || !ost.isFile() || now - ost.mtimeMs <= staleMs) return false;
  } else if (now - st.mtimeMs <= staleMs) {
    return false;
  }
  const preDev = st.dev;
  const preIno = st.ino;
  const preBirth = st.birthtimeMs || 0;
  const reap = join(lock, REAP_DIR);
  let haveMutex = false;
  try {
    mkdirSync(reap);
    haveMutex = true;
  } catch (err) {
    const code = err && err.code;
    if (code === 'EEXIST') {
      // Abandoned `reap` from a stealer/releaser that crashed mid-flight.
      const rst = lstatOrNull(reap);
      if (rst && rst.isDirectory() && Date.now() - rst.mtimeMs > staleMs) {
        try {
          rmdirSync(reap);
        } catch {
          /* raced */
        }
      }
    }
    return false;
  }
  try {
    const st2 = lstatOrNull(lock);
    if (!st2 || !st2.isDirectory()) return false;
    if (readLockOwner(lock) !== observed) return false;
    if (observed !== null) {
      const ost2 = lstatOrNull(join(lock, OWNER_FILE));
      if (!ost2 || !ost2.isFile() || Date.now() - ost2.mtimeMs <= staleMs) return false;
    } else {
      if (st2.dev !== preDev || st2.ino !== preIno) return false;
      if (preBirth > 0 && st2.birthtimeMs > 0 && st2.birthtimeMs !== preBirth) return false;
      // Re-prove age via birthtime inside `reap` (mkdir(reap) bumped mtime);
      // fail safe (back off) when birthtime is 0/unsupported (parity with #620, issue #660).
      if (!(st2.birthtimeMs > 0) || Date.now() - st2.birthtimeMs <= staleMs) return false;
    }
    const aside = `${lock}.stale.${process.pid}.${randomBytes(8).toString('hex')}`;
    renameSync(lock, aside);
    haveMutex = false; // `reap` moved with `aside`
    rmSync(aside, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  } finally {
    if (haveMutex) {
      try {
        rmdirSync(reap);
      } catch {
        /* gone */
      }
    }
  }
}

/**
 * Release `.nb-git.lock` only if it is still a real directory carrying our own
 * `owner` token (issue #624). Serializes on `<lock>/reap` so a stealer cannot
 * interleave between our check and removal.
 */
async function releaseGitLock(lock, token) {
  if (token === null) {
    const st = lstatOrNull(lock);
    let ownerAbsent = false;
    try {
      lstatSync(join(lock, OWNER_FILE));
    } catch (oerr) {
      ownerAbsent = Boolean(oerr && oerr.code === 'ENOENT');
    }
    if (st && st.isDirectory() && ownerAbsent) {
      try {
        removeLockDir(lock);
      } catch {
        /* already gone */
      }
    }
    return;
  }
  const reap = join(lock, REAP_DIR);
  let haveMutex = false;
  let cantCreateReap = false;
  for (let i = 0; i < 20 && !haveMutex; i++) {
    try {
      mkdirSync(reap);
      haveMutex = true;
    } catch (err) {
      const code = err && err.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      if (code !== 'EEXIST') {
        cantCreateReap = true;
        break;
      }
      await sleep(10);
    }
  }
  if (!haveMutex && !cantCreateReap) return;
  try {
    const st = lstatOrNull(lock);
    if (!st || !st.isDirectory()) return;
    if (readLockOwner(lock) !== token) return;
    removeLockDir(lock);
    haveMutex = false;
  } catch {
    /* already gone or stolen */
  } finally {
    if (haveMutex) {
      try {
        rmdirSync(reap);
      } catch {
        /* gone */
      }
    }
  }
}

/**
 * Run `fn` while holding a per-NB_DIR lock that serializes the GIT SECTION (never
 * the CLI write) across concurrent wrapper processes, so their `git` invocations
 * cannot collide on `.git/index.lock`.
 *
 * The lock is a `.nb-git.lock` DIRECTORY containing an exclusive `owner` token
 * file (`<pid>.<randhex>`), matching `nb-backup.sh` and `src/notebook.ts`. mkdir
 * is atomic (it succeeds only if the name did not already exist) and it is kept
 * distinct from the package's own `.nb.lock`, which it never touches.
 *
 * Crash recovery: a holder that dies leaves the lock behind, so a lock older than
 * the stale threshold is reclaimed under a `<lock>/reap` mutex after re-checking
 * directory type, owner token, and staleness, then renamed aside with a random
 * nonce before removal. Release verifies the owner token under the same mutex so
 * a slow holder whose lock was stolen never deletes the new holder's lock.
 *
 * FAIL-OPEN: a backup commit must never block or fail a lesson (already on disk
 * before this is ever called). On a non-EEXIST mkdir error (an unwritable store:
 * EACCES/EROFS/ENOSPC) the wait is abandoned at once; on a live holder that
 * outlasts the budget, `fn` runs anyway, unlocked.
 */
async function withGitLock(dir, fn) {
  const lock = join(dir, '.nb-git.lock');
  const deadline = Date.now() + GIT_LOCK_WAIT_MS;
  let held = false;
  let heldToken = null;
  for (;;) {
    try {
      mkdirSync(lock); // atomic dir lock: succeeds only if it did not exist
      const token = `${process.pid}.${randomBytes(8).toString('hex')}`;
      try {
        writeFileSync(join(lock, OWNER_FILE), token, { encoding: 'utf-8', flag: 'wx' });
        heldToken = token;
      } catch (werr) {
        const code = werr && werr.code;
        if (code === 'ENOENT' || code === 'EEXIST') {
          // Lock vanished or a foreign owner appeared before our token landed.
          if (Date.now() > deadline) break;
          continue;
        }
        // Only treat ENOSPC/EDQUOT as an unowned hold after proving `lock` is
        // still a real directory with no owner file (issue #660); other errors
        // (ENOTDIR, ELOOP, EACCES, ...) must never let release remove a foreign lock.
        const st = lstatOrNull(lock);
        let ownerAbsent = false;
        try {
          lstatSync(join(lock, OWNER_FILE));
        } catch (oerr) {
          ownerAbsent = Boolean(oerr && oerr.code === 'ENOENT');
        }
        if (st && st.isDirectory() && ownerAbsent) {
          if (code === 'ENOSPC' || code === 'EDQUOT') {
            heldToken = null;
            held = true;
            break;
          }
          // Non-ENOSPC/EDQUOT failure on the freshly created lock dir: remove it
          // only while empty/ownerless so it cannot linger forever on filesystems
          // without birthtime (issue #697).
          try {
            rmdirSync(lock);
          } catch {
            // ENOTEMPTY/ENOENT/etc.: leave untouched if anything appeared.
          }
        }
        break;
      }
      held = true;
      break;
    } catch (e) {
      if (e && e.code && e.code !== 'EEXIST') break; // fail fast on an unwritable store (#263)
      tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS);
      if (Date.now() > deadline) break; // fail-open: commit WITHOUT serialization
      await sleep(20);
    }
  }
  try {
    return await fn();
  } finally {
    if (held) {
      await releaseGitLock(lock, heldToken);
    }
  }
}

// Mutating commands that accept `--reason <code>` / `--note <text>` BEFORE their
// shelf (cli.ts only strips these for this set). `vote` takes neither.
const REASON_COMMANDS = new Set(['add', 'merge', 'rm', 'split', 'describe', 'move']);

// Accepted value-taking flags per command (mirrors KNOWN_FLAGS ∩ VALUE_FLAGS in src/cli-args.ts).
const COMMAND_VALUE_FLAGS = {
  stale: new Set(['--limit']),
  add: new Set(['--reason', '--note', '--desc']),
  merge: new Set(['--reason', '--note']),
  split: new Set(['--reason', '--note']),
  rm: new Set(['--reason', '--note']),
  move: new Set(['--reason', '--note']),
  describe: new Set(['--reason', '--note']),
  search: new Set(['--limit']),
  stats: new Set(['--since']),
  brief: new Set(['--max-chars', '--session', '--hook']),
  retro: new Set(['--session', '--work-dir', '--hook']),
  list: new Set(['--limit']),
  ls: new Set(['--limit']),
  shelves: new Set(['--limit']),
  roles: new Set(['--limit']),
};

/**
 * Find the first `--` end-of-options terminator (with at least one token after
 * it), skipping the value slot of accepted value-taking flags for `cmd`
 * (mirrors `findTerminatorIndex` in src/cli-args.ts, issue #677).
 */
function findTerminatorIndex(argv) {
  const cmd = (argv[0] ?? '').trim();
  const valueFlags = Object.hasOwn(COMMAND_VALUE_FLAGS, cmd) ? COMMAND_VALUE_FLAGS[cmd] : undefined;
  for (let i = 1; i < argv.length - 1; i++) {
    const tok = argv[i];
    if (tok === '--') return i;
    if (valueFlags && valueFlags.has(tok)) i++;
  }
  return -1;
}

/**
 * The CLI's positional args, resolved exactly as cli.ts does, so we read the SAME
 * shelf it wrote. The global flags `--json` / `--reason <v>` / `--note <v>` (and
 * `--desc <v>` on `add`) may precede the shelf (`nb add --json beta "…"`), so
 * reading raw argv[1] would miss it and leave the change uncommitted. Mirror the
 * CLI parse: split at the `--` end-of-options terminator (a `--` with a token
 * after it, skipping accepted value-flag slots), strip `--json` from the head,
 * strip `--reason`/`--note` (plus `--desc` for `add`) and their values for the
 * commands that take them, then re-append the post-`--` operands. Kept in
 * lockstep with cli.ts.
 */
function cliPositionals(argv) {
  const cmd = (argv[0] ?? '').trim();
  const termIdx = findTerminatorIndex(argv);
  const head = termIdx === -1 ? argv : argv.slice(0, termIdx);
  const operands = termIdx === -1 ? [] : argv.slice(termIdx + 1);
  const takesReason = REASON_COMMANDS.has(cmd);
  const args = [];
  for (let i = 0; i < head.length; i++) {
    const tok = head[i];
    if (i > 0 && tok === '--json') continue;
    if (i > 0 && cmd === 'move' && (tok === '--all' || tok === '--dry-run' || tok === '--allow-evict')) continue;
    if (
      i > 0 &&
      takesReason &&
      (tok === '--reason' || tok === '--note' || (cmd === 'add' && tok === '--desc')) &&
      i + 1 < head.length
    ) {
      i++;
      continue;
    }
    args.push(tok);
  }
  return args.concat(operands);
}

/**
 * The shelf files THIS command wrote — the only `*.md` paths its commit may
 * stage, so a sibling's concurrently-written shelf is never bundled in. A shelf
 * `<name>` is the file `<name>.md` (notebook.ts `shelfFile`); every mutating
 * command's primary shelf is the first positional, and `move` also writes its
 * destination shelf (the second). `args` is the CLI-resolved positionals.
 */
function changedShelfPaths(cmd, args) {
  const names = [];
  const primary = (args[1] ?? '').trim();
  if (primary) names.push(primary);
  if (cmd === 'move') {
    const dst = (args[2] ?? '').trim();
    if (dst) names.push(dst);
  }
  return names.map((name) => `${name}.md`);
}

/** The `*.md` file names of a folder (none when it cannot be read). */
function shelfFiles(dir) {
  try {
    return new Set(readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('.')));
  } catch {
    return new Set();
  }
}

/** True when argv asks for help (mirrors src/cli-args.ts `helpRequest`, issues #660, #677). */
function isHelpRequest(argv) {
  const cmd = (argv[0] ?? '').trim();
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return true;
  const valueFlags = Object.hasOwn(COMMAND_VALUE_FLAGS, cmd) ? COMMAND_VALUE_FLAGS[cmd] : undefined;
  const termIdx = findTerminatorIndex(argv);
  const limit = termIdx === -1 ? argv.length : termIdx;
  for (let i = 1; i < limit; i++) {
    const tok = argv[i];
    if (valueFlags && valueFlags.has(tok)) { i++; continue; }
    if (tok === '--help' || tok === '-h') return true;
  }
  return false;
}

/** True when `dir` holds unmerged index paths or an in-progress merge/rebase/cherry-pick/revert (mirrors nb-backup.sh #399, #660). */
function isGitInProgress(dir, env) {
  const read = (args) =>
    execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, env, encoding: 'utf-8' }).trim();
  if (read(['ls-files', '-u']) !== '') return true;
  for (const gp of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    let gpath = '';
    try {
      gpath = read(['rev-parse', '--git-path', gp]);
    } catch (e) {
      if (e && e.code === 'ETIMEDOUT') throw e;
      continue;
    }
    if (gpath !== '' && existsSync(resolve(dir, gpath))) return true;
  }
  return false;
}

/** Whether this invocation may auto-commit (skips read-only commands, help requests, bare `nb describe <shelf>`, and NB_GIT_AUTOCOMMIT=0). */
function shouldAutoCommit(argv) {
  if (process.env.NB_GIT_AUTOCOMMIT === '0') return false;
  if (isHelpRequest(argv)) return false;
  const cmd = (argv[0] ?? '').trim();
  if (!MUTATING.has(cmd)) return false;
  if (cmd === 'describe' && cliPositionals(argv).length < 3) return false;
  if (cmd === 'move') {
    const termIdx = findTerminatorIndex(argv);
    const limit = termIdx === -1 ? argv.length : termIdx;
    const valueFlags = COMMAND_VALUE_FLAGS.move;
    for (let i = 1; i < limit; i++) {
      const tok = argv[i];
      if (valueFlags.has(tok)) { i++; continue; }
      if (tok === '--dry-run') return false;
    }
  }
  return true;
}

/** Keep paths that exist on disk or are tracked in git's index, so a phantom-reaped
 *  untracked source shelf (e.g. `nb move` or `nb place own`) does not fail `git add -A --`
 *  with exit 128 and leave the destination shelf uncommitted (issue #687). */
function filterStageablePaths(dir, paths, env) {
  if (paths.length === 0) return [];
  const keep = [];
  const missing = [];
  for (const p of paths) {
    if (lstatOrNull(join(dir, p)) !== null) keep.push(p);
    else missing.push(p);
  }
  if (missing.length > 0) {
    const out = execFileSync('git', ['-C', dir, 'ls-files', '-z', '--', ...missing], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      env,
      encoding: 'utf-8',
    });
    const tracked = new Set(out.split('\0').filter(Boolean));
    for (const p of missing) {
      if (tracked.has(p)) keep.push(p);
    }
  }
  return keep;
}

/** Commit a notebook change when NB_DIR is a git repo. Best-effort, fail-open.
 *  Runs AFTER the lesson is already on disk; only the git calls are serialized. */
async function autoCommit(dir, argv, sessionTrailer = '', paths = null) {
  if (process.env.NB_GIT_AUTOCOMMIT === '0') return;
  if (!existsSync(join(dir, '.git'))) return;
  const env = cleanGitEnv();
  // Bounded + non-interactive: a hung pre-commit hook or a credential prompt must
  // never wedge this inline path. stdin is ignored; each git call has a timeout;
  // on timeout execFileSync throws and the catch below makes it fail-open.
  const run = (args) =>
    execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 5000, env });
  const cmd = (argv[0] ?? '').trim();
  const args = cliPositionals(argv); // the CLI's view of the positionals (flags stripped)
  const shelf = (args[1] ?? '').trim();
  await withGitLock(dir, () => {
    try {
      if (isGitInProgress(dir, env)) return; // never stage/commit a conflicted merge or rebase (issue #399)
      ensureGitignore(dir); // seed the ignore file BEFORE staging so the log is never added
      // Stage ONLY the shelves THIS command wrote FIRST, so a failed shelf
      // `git add` (e.g. shelf matched by .gitignore) cannot leave .gitignore and
      // stray files staged (issue #660).
      const rawShelves = paths ?? changedShelfPaths(cmd, args);
      const shelves = filterStageablePaths(dir, rawShelves, env);
      if (shelves.length) {
        try {
          run(['add', '-A', '--', ...shelves]);
        } catch (e) {
          try { run(['reset', '-q']); } catch { /* fail-open */ }
          throw e;
        }
      }
      // ...then stage every NON-shelf change (the seeded .gitignore, and whatever
      // a bare `git add -A` would sweep), excluding the transient lock dir/owner
      // file and any stale-lock rename-aside debris so they are never committed.
      // Unstage on failure so a partial add leaves the index clean.
      try {
        run(['add', '-A', '--', '.', ':(exclude)*.md', ':(exclude).nb-git.lock', ':(exclude).nb-git.lock.stale.*']);
      } catch (e) {
        try { run(['reset', '-q']); } catch { /* fail-open */ }
        throw e;
      }
      try {
        run(['diff', '--cached', '--quiet']); // exit 0 → nothing staged → nothing to commit
        return;
      } catch (e) {
        if (e?.status !== 1) {
          try { run(['reset', '-q']); } catch { /* fail-open */ }
          return; // only exit 1 means staged changes; timeout/error/ENOENT must not commit
        }
      }
      const msg = `nb ${cmd}${shelf ? ` ${shelf}` : ''}`.slice(0, 72);
      try {
        run(['commit', '--quiet', '-m', msg, ...(sessionTrailer ? ['-m', sessionTrailer] : [])]);
      } catch (e) {
        try { run(['reset', '-q']); } catch { /* fail-open */ }
        throw e;
      }
    } catch {
      /* fail-open: never fail an nb call because the backup commit failed */
    }
  });
}

// The `Nb-Session:` trailer (opt-in via NB_GIT_SESSION_TRAILER=1), or '' when off, the
// session is blank, or the package's helpers cannot be loaded (fail-open). The value is
// cleaned and capped with the package's own helpers, matching the usage log's session column.
// That column is capped while `runNbCli` holds the folder's `.nb.json` `maxChars`, and
// `runNbCli` has cleared it by now, so the cap here applies the same file value again
// (its warning was already printed by the CLI). An older package without these helpers
// falls back to `NB_MAX_CHARS`.
async function sessionTrailerFor(entry, dir) {
  if (process.env.NB_GIT_SESSION_TRAILER !== '1') return '';
  try {
    const nbm = await import(pathToFileURL(join(dirname(entry), 'notebook.js')).href);
    const rawSession = String(process.env.NB_SESSION ?? '');
    let session =
      typeof nbm.stripLineControls === 'function'
        ? nbm.stripLineControls(rawSession)
        : nbm.stripControlChars(rawSession.replace(/[\t\r\n\v\f\u2028\u2029]+/g, ' '));
    let cap;
    nbm.setCallMaxChars?.(nbm.readNbJson?.(dir)?.maxChars);
    try {
      cap = nbm.maxChars();
    } finally {
      nbm.setCallMaxChars?.(undefined);
    }
    if (session.length > cap) {
      let end = cap - 1;
      if (end > 0) {
        const prev = session.charCodeAt(end - 1);
        const next = session.charCodeAt(end);
        if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
      }
      session = session.slice(0, end) + '…';
    }
    return session.trim() ? `Nb-Session: ${session}` : '';
  } catch {
    return '';
  }
}

/**
 * The folder the CLI writes for this call, so the commit goes where the lesson went.
 * A set `NB_DIR` wins, as in the CLI. Otherwise the package's own resolver decides
 * (issue #548: a project with a folder under ~/.agent-notebook/projects/ has its own
 * notebook), loaded from beside cli.js like notebook.js above. An older package
 * without it, or a place nb cannot tell, gives the shared default, as before.
 */
async function placeDir(entry) {
  if (process.env.NB_DIR && process.env.NB_DIR.trim() !== '') return process.env.NB_DIR;
  try {
    const place = await import(pathToFileURL(join(dirname(entry), 'place.js')).href);
    return place.resolvePlace(process.env, process.cwd()).dir ?? notebooksDir();
  } catch {
    return notebooksDir();
  }
}

async function main() {
  // Normalise a set NB_DIR only (expands a leading `~`, issue #334), so the git
  // section and the CLI agree on one directory. An unset NB_DIR stays unset: setting
  // it here would pin every call to the shared notebook and switch off project
  // folders (issue #548); the CLI resolves the same default itself.
  if (process.env.NB_DIR && process.env.NB_DIR.trim() !== '') process.env.NB_DIR = notebooksDir();
  let entry;
  try {
    entry = resolveNbCliEntry();
  } catch (e) {
    console.error(`[nb] ${e instanceof Error ? e.message : String(e)}`);
    console.error('[nb] Install the package: `npm install -g agent-notebook`.');
    process.exit(1);
  }
  const mod = await import(pathToFileURL(entry).href);
  // The CLI installs these only when it is the main module, so a wrapper that imports
  // `runNbCli` must install them itself (issue #401): without them `nb show | head -1`
  // dies with an EPIPE stack trace and a SIGTERM strands `.nb.lock`. Optional calls
  // keep the wrapper working against an older installed package that lacks the exports.
  mod.installPipeGuards?.();
  mod.installSignalLockRelease?.();
  const argv = process.argv.slice(2);
  const wantCommit = shouldAutoCommit(argv);
  const dir = wantCommit ? await placeDir(entry) : '';

  // Lesson first: the CLI writes it before any lock or git call, so a git problem
  // can never delay or lose it. Only AFTER it is on disk do we commit a successful
  // mutating command — that git section is where the lock lives (see autoCommit).
  // `nb place own` and `nb place shared` (issue #548) move whole shelf files out of
  // or back into the shared notebook: commit there the shelves that appeared or went.
  const placeMove = !isHelpRequest(argv) && (argv[0] ?? '').trim() === 'place' && ['own', 'shared'].includes(cliPositionals(argv)[1] ?? '');
  const shared = notebooksDir();
  const before = placeMove ? shelfFiles(shared) : null;
  const code = await mod.runNbCli(argv);
  process.exitCode = code;
  if (before !== null) {
    const after = shelfFiles(shared);
    const changed = [...before].filter((f) => !after.has(f)).concat([...after].filter((f) => !before.has(f)));
    if (changed.length > 0) await autoCommit(shared, argv, await sessionTrailerFor(entry, shared), changed);
    return;
  }
  if (code === 0 && wantCommit) {
    await autoCommit(dir, argv, await sessionTrailerFor(entry, dir));
  }
}

main().catch((e) => {
  console.error(`nb: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
