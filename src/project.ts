/**
 * The project name (issue #540): which project the working directory belongs
 * to, derived once, here, for every command that needs it.
 *
 * The rules, first match wins:
 *   1. `NB_PROJECT_SLUG`, when non-empty: no git runs at all.
 *   2. `git rev-parse --git-common-dir`. Any failure (git missing, a timeout, any
 *      non-zero exit: not a repository, "dubious ownership", anything else)
 *      gives no name. git's own message is never read nor shown.
 *   3. `git config --get remote.origin.url`: its path, segments joined with `-`
 *      (`git@github.com:acme/app.git` gives `acme-app`). Exit 1 (no `origin`), a
 *      local path, or a URL that fails the safety check falls to rule 4. Any
 *      other exit or a timeout gives no name, so a loaded machine never gives a
 *      different name, only none.
 *   4. The folder of the repository: the parent of the common dir when it is
 *      `.git` or `.bare`, else the common dir's own name minus one `.git` suffix
 *      (a bare clone `app.git`, a submodule's `.git/modules/sub`).
 *   Outside a repository there is no name.
 *
 * Every name is cleaned by `cleanProjectName`, so it is always one path segment
 * of `[a-z0-9._-]`. A URL is never returned or printed, so a token in a remote
 * cannot reach any output.
 *
 * Read-only, never throws. It starts processes only through `git.ts`.
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { runGit, type GitRun } from './git.js';

/** Which rule produced the name. `none` means no name (`name` is `''`). */
export type ProjectSource = 'env' | 'remote' | 'folder' | 'none';

export interface ProjectState {
  /** The cleaned name, `''` for `none`. */
  name: string;
  source: ProjectSource;
  /** One sentence written by nb saying why. Never a URL, never git's own words. */
  reason: string;
  /**
   * The name `{project}` had before issue #540 (the folder holding the git common
   * dir), when git answered and it differs from `name`; `''` otherwise. Shown by
   * `nb project --why` so a user can find shelves written under the old name.
   */
  oldName: string;
  /**
   * The working directory is inside a bare repository (`rev-parse
   * --is-bare-repository`, asked in the same run): a repository planted inside a
   * clone, or the folder holding a `.bare` layout. Such a name never selects an
   * own notebook (issue #548). `false` when git did not answer.
   */
  bare: boolean;
  /**
   * git could not answer although this may be a repository: a timeout, git that
   * could not be started for another reason than "not found", a refusal for
   * ownership (`safe.directory`), an unexpected exit of `git config`, or a
   * repository folder that cannot be read. `nb place` then refuses to guess
   * between an own notebook and the shared one (issue #548). Always `false` for
   * a name from `NB_PROJECT_SLUG`, for "git not found" and for "not a repository".
   */
  undetermined: boolean;
  /**
   * The repository folder (issue #558): the folder holding the git common dir
   * (the parent of `.git` or `.bare`; the common dir itself for a bare clone or a
   * submodule), as a real path. Set whenever git answered with a folder; absent
   * otherwise. Read only by `projectRecordKey`.
   */
  repoFolder?: string;
}

/** How long each of the (at most two) git runs may take. */
export const PROJECT_GIT_TIMEOUT_MS = 2000;

/** The runner `resolveProject` uses; tests inject a fake. */
export type ProjectGit = (args: readonly string[], cwd: string) => GitRun;

const defaultGit: ProjectGit = (args, cwd) => runGit(args, cwd, PROJECT_GIT_TIMEOUT_MS);

/**
 * Clean a project name as the 0.12 Stop hook did for `{project}`: lower case,
 * `[a-z0-9._-]` only, no `..`, letter or digit at both ends, at most 100
 * characters. `''` when nothing usable is left.
 */
export function cleanProjectName(raw: string): string {
  const trimEnds = (s: string): string => s.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  return trimEnds(
    trimEnds(
      String(raw)
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '-')
        .replace(/\.{2,}/g, '.'),
    ).slice(0, 100),
  );
}

/**
 * The project name a remote URL gives, cleaned, or `''` when the URL is not an
 * identity (a local path, `file:`) or fails the safety check. The host is left
 * out; every path segment is kept (`group/sub/repo` gives `group-sub-repo`).
 *
 * Fail closed: after the scheme, userinfo, host and port are dropped, the path
 * must be only `[A-Za-z0-9._~/-]` with no `.` or `..` segment. Anything else
 * (`@ : ? # %`, a space, a control character, non-ASCII) gives `''`, so a
 * credential can never become part of the name.
 */
export function ownerRepo(url: string): string {
  const u = String(url).trim();
  if (u === '') return '';
  // Local: an absolute or relative path, a home path, a drive letter, file:.
  // A single letter before the colon is a drive (`C:repo`, `C:\x`), as git on Windows reads it.
  if (/^(\/|\.{1,2}([/\\]|$)|~|[A-Za-z]:|\\)/.test(u) || /^file:/i.test(u)) return '';
  let path: string;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(u);
  if (scheme) {
    const rest = u.slice(scheme[0].length);
    const slash = rest.indexOf('/');
    if (slash < 0) return '';
    path = rest.slice(slash + 1);
  } else {
    // scp form `[user@]host:path`: a colon before any slash, and no scheme.
    const colon = u.indexOf(':');
    const slash = u.indexOf('/');
    if (colon <= 0 || (slash >= 0 && slash < colon)) return '';
    path = u.slice(colon + 1);
  }
  path = path.replace(/\/$/, '').replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9._~/-]+$/.test(path)) return '';
  const segments = path.split('/').filter((s) => s !== '');
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return '';
  return cleanProjectName(segments.join('-'));
}

/** The folder rule on a resolved common dir. */
function folderOf(commonDir: string): string {
  const b = basename(commonDir);
  if (b === '.git' || b === '.bare') return cleanProjectName(basename(dirname(commonDir)));
  return cleanProjectName(b.replace(/\.git$/i, ''));
}

/** Whether a name from this source groups the start-of-session index: only a name the user set or the remote gives. */
export function groupsIndex(state: ProjectState): boolean {
  return state.source === 'env' || state.source === 'remote';
}

const none = (reason: string, undetermined = false): ProjectState => ({ name: '', source: 'none', reason, oldName: '', bare: false, undetermined });

/** Why a failed git run gave no name, in nb's words. */
function failure(r: GitRun): string {
  if (r.error === 'ENOENT') return 'git not found';
  if (r.error === 'ETIMEDOUT') return 'git timed out';
  if (r.error !== undefined) return 'git could not be run';
  if (r.status === null && r.signal) return `git killed by signal ${r.signal}`;
  if (r.status === null) return 'git failed (no exit status)';
  return `git failed (exit ${r.status})`;
}

/**
 * The project name of `cwd`. `git` is injectable for tests; the CLI uses the
 * real one with a 2-second timeout per run.
 */
export function resolveProject(env: NodeJS.ProcessEnv, cwd: string, git: ProjectGit = defaultGit): ProjectState {
  const slug = env.NB_PROJECT_SLUG;
  if (slug) {
    const name = cleanProjectName(slug);
    return {
      name,
      source: 'env',
      reason: name === '' ? 'env NB_PROJECT_SLUG has no usable character' : 'env NB_PROJECT_SLUG',
      oldName: '',
      bare: false,
      undetermined: false,
    };
  }

  // `--is-bare-repository` rides in the same run (no extra process): its answer is the last line,
  // so a repository path containing a newline stays intact.
  const top = git(['rev-parse', '--git-common-dir', '--is-bare-repository'], cwd);
  if (top.error !== undefined) return none(failure(top), top.error !== 'ENOENT');
  // git's message is read for one thing only: the literal config key of its
  // ownership refusal (`safe.directory`), which git does not translate. A signal kill
  // (`status === null`) is undetermined; every other non-zero exit means "not a repository" (issue #548).
  if (top.status !== 0) {
    if (top.status === null) return none(failure(top), true);
    if (top.stderr.includes('safe.directory')) return none('git refused this folder (safe.directory)', true);
    return none('not in a git repository, or git refused this folder');
  }
  const hasCrLf = top.stdout.endsWith('\r\n');
  const stripped = hasCrLf ? top.stdout.slice(0, -2) : top.stdout.endsWith('\n') ? top.stdout.slice(0, -1) : top.stdout;
  const lines = stripped.split('\n');
  const lastLineRaw = lines.length > 1 ? lines[lines.length - 1]! : '';
  const lastLine = hasCrLf ? lastLineRaw.replace(/\r$/, '') : lastLineRaw;
  const hasBareFlag = lines.length > 1 && (lastLine === 'true' || lastLine === 'false');
  const rawOut = hasBareFlag ? lines.slice(0, -1).join('\n') : stripped;
  const out = hasCrLf ? rawOut.replace(/\r$/, '') : rawOut;
  const bare = hasBareFlag && lastLine === 'true';
  if (out === '') return none('git gave no repository folder', true);
  let folder: string;
  let old: string;
  let repoFolder: string;
  try {
    const common = realpathSync(resolve(cwd, out));
    // The native realpath, so a linked worktree (git gives an absolute path) and the main
    // checkout (a relative `.git`) spell the folder alike on Windows (8.3 names, letter case).
    repoFolder = repoFolderOf(nativeReal(common));
    folder = folderOf(common);
    old = cleanProjectName(basename(dirname(common)));
  } catch {
    return none('the repository folder could not be read', true);
  }
  const oldName = (name: string): string => (old !== name ? old : '');
  // Every answer from here on is inside a repository: carry its folder, additively.
  const inRepo = (st: ProjectState): ProjectState => ({ ...st, repoFolder });

  const remote = git(['config', '--get', 'remote.origin.url'], cwd);
  if (remote.error !== undefined) return none(failure(remote), true);
  const fromFolder = (reason: string): ProjectState =>
    inRepo(
      folder === ''
        ? none(`${reason}, and the folder name has no usable character`)
        : { name: folder, source: 'folder', reason, oldName: oldName(folder), bare, undetermined: false },
    );
  if (remote.status === 1) return fromFolder('folder of the git repository (no origin remote)');
  if (remote.status !== 0) return none(failure(remote), true);
  // The whole value, never its first line: a URL holding a newline fails the safety check.
  const name = ownerRepo(remote.stdout.replace(/\r?\n$/, ''));
  if (name === '') return fromFolder('folder of the git repository (the origin remote is a local path or not usable as a name)');
  return inRepo({ name, source: 'remote', reason: 'git remote origin', oldName: oldName(name), bare, undetermined: false });
}

/** The folder holding the common dir: its parent for `.git` / `.bare`, the common dir itself otherwise. */
function repoFolderOf(commonDir: string): string {
  const b = basename(commonDir);
  return b === '.git' || b === '.bare' ? dirname(commonDir) : commonDir;
}

const sha12 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 12);

/** A real path as it is hashed: on Windows the drive letter is lower-cased, so `C:\x` and `c:\x` agree. */
function hashedPath(p: string): string {
  return process.platform === 'win32' ? p.replace(/^[A-Za-z]:/, (d) => d.toLowerCase()) : p;
}

/** `realpathSync.native`, else the JS realpath: the spelling the key hashes. */
function nativeReal(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return realpathSync(p);
  }
}

/** The realpath of a folder, or its resolved path when it cannot be read (a folder that is gone). */
function realOrResolved(p: string): string {
  try {
    return nativeReal(resolve(p));
  } catch {
    return resolve(p);
  }
}

/**
 * The project key written to the usage log on a hook row, and compared by
 * `nb status` (issue #558, FR-HEARTBEAT-001): one function for the writer and
 * the reader. `st` is `resolveProject`'s answer for `cwd`.
 *   - `?` when git could not answer (`undetermined`);
 *   - the cleaned name for `NB_PROJECT_SLUG` or the remote, or `h:` + 12 hex of
 *     its sha256 when the name is over 64 characters;
 *   - else `h:` + 12 hex of a sha256 of the repository folder (a subfolder gives
 *     the same key, two clones named alike give two), or, outside git, of the
 *     working folder. A folder name never reaches the log.
 * Never throws.
 */
export function projectRecordKey(cwd: string, st: ProjectState): string {
  try {
    if (st.undetermined) return '?';
    if ((st.source === 'env' || st.source === 'remote') && st.name !== '') {
      return st.name.length > 64 ? `h:${sha12(st.name)}` : st.name;
    }
    const folder = st.repoFolder !== undefined && st.repoFolder !== '' ? st.repoFolder : realOrResolved(cwd);
    return `h:${sha12(hashedPath(folder))}`;
  } catch {
    return '?';
  }
}

/** The one-line explanation `nb project --why` prints after the name. */
export function describeProject(s: ProjectState): string {
  if (s.name === '') return `(none: ${s.reason})`;
  const was = s.oldName !== '' ? `; nb 0.12 filled the retrospective's {project} with "${s.oldName}"` : '';
  return `${s.name} (${s.reason}${was})`;
}
