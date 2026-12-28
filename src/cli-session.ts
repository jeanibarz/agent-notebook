// Place, layout, and first-start session helpers extracted from `src/cli.ts` (RFC decompose-cli-dispatcher P2).
// Sits strictly below `src/cli.ts` and has no `cli-args`, `status`, or `usage` imports in P2.

import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { resolveEnabled, type EnabledState } from './enabled.js';
import { LAYOUT_VALUES, defaultDone, effectiveLayout, layoutJson, layoutLine, renderDefault, type Layout, type LayoutRead } from './layout.js';
import { prepareSessionStart, readLayout, seenExists, writeLayout, writeSeen, type SessionStartPlan } from './layout-io.js';
import { cleanSessionId, placeLine, setupNoteFits, setupNoteText } from './loop.js';
import { acquireLock, escapeDiskName, NbError, releaseLock, stripControlChars } from './notebook.js';
import { placeRefusal, projectsDirOf, resolvePlace, scanProjects, type Place } from './place.js';
import { allShelves, placeOwn, unfinishedMoves, type PlaceMove } from './place-ops.js';
import { resolveProject, type ProjectState } from './project.js';
import { plural } from './render.js';

/**
 * Whether git may be asked about `cwd` (issue #560): a `.git` entry in the folder or a
 * parent, or `GIT_DIR` set. On a Mac without the developer tools `/usr/bin/git` is a stub
 * that can open an install dialog, so the paths of issue #560 never start it in a folder
 * that is plainly not a repository.
 */
export function gitMayExist(cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (env.GIT_DIR) return true;
  let dir = resolve(cwd);
  for (;;) {
    try {
      lstatSync(join(dir, '.git'));
      return true;
    } catch {
      // not here
    }
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

export type EnabledResolver = (env: NodeJS.ProcessEnv, cwd: string) => EnabledState;
export type ProjectResolver = (env: NodeJS.ProcessEnv, cwd: string) => ProjectState;

export interface HookMemo {
  enabled?: EnabledResolver;
  project?: ProjectResolver;
}

/**
 * Memoize an `(env, cwd)` lookup for one `runNbCli` invocation. Keyed by `env`
 * identity and `resolve(cwd)`; if `cwd` cannot be resolved (deleted folder),
 * falls through without caching so env-only paths still succeed.
 */
export function memoizeByEnvAndCwd<T>(fn: (env: NodeJS.ProcessEnv, cwd: string) => T): (env: NodeJS.ProcessEnv, cwd: string) => T {
  const cache = new WeakMap<NodeJS.ProcessEnv, Map<string, T>>();
  return (env, cwd) => {
    let key: string;
    try {
      key = resolve(cwd);
    } catch {
      return fn(env, cwd);
    }
    let byCwd = cache.get(env);
    if (byCwd === undefined) {
      byCwd = new Map<string, T>();
      cache.set(env, byCwd);
    }
    if (byCwd.has(key)) return byCwd.get(key)!;
    const value = fn(env, cwd);
    byCwd.set(key, value);
    return value;
  };
}

/**
 * Fresh per-invocation memoizers for git-backed lookups (issue #628): never
 * module-global, keyed by `env` identity and `resolve(cwd)`. Layout/folder
 * writes never affect `enabled` or `project`.
 */
export function createHookMemo(): Required<HookMemo> {
  return {
    enabled: memoizeByEnvAndCwd(resolveEnabled),
    project: memoizeByEnvAndCwd(resolveProject),
  };
}

/** The working directory, or `null` when it no longer exists (`process.cwd()` then throws). */
export function currentDir(): string | null {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

/** What `nb brief` adds for the place (issue #548): nothing unless a project folder exists. */
export function briefPlace(place: Place | null): { placeLine?: string; placeUnknown?: boolean; project?: () => NonNullable<Place['project']> } {
  if (place === null || place.kind === 'env') return {};
  if (place.kind !== 'unknown' && place.folders.length === 0) return {};
  const project = place.project === null ? {} : { project: () => place.project! };
  if (place.kind === 'unknown') return { placeLine: placeLine({ kind: 'unknown', reason: place.reason }), placeUnknown: true };
  if (place.kind === 'own') return { ...project, placeLine: placeLine({ kind: 'own', name: place.project!.name, dir: place.dir! }) };
  return { ...project, placeLine: placeLine({ kind: 'shared', folders: place.folders.length }) };
}

/** The project of the working directory for the paths of issue #560: no git process unless `gitMayExist`; `null` when there is none to ask. */
export function projectForLayout(place: Place, project: ProjectResolver = resolveProject): ProjectState | null {
  if (place.project !== null) return place.project;
  const cwd = currentDir();
  const slug = process.env.NB_PROJECT_SLUG;
  if (cwd === null && !slug) return null;
  if (!slug && !gitMayExist(cwd!, process.env)) return null;
  return project(process.env, cwd ?? '.');
}

/** What `.layout` says for a call: nothing when `NB_DIR` is set (project folders and the answer are not read then). */
export function layoutOf(p: Place): LayoutRead {
  return p.kind === 'env' ? { state: 'none' } : readLayout(p.projectsDir);
}

/**
 * What a chat's start does about the set-up (issue #560): the note to print, and whether the
 * index is grouped by the derived project name. The one place `nb brief` reads or writes
 * `.first-start` and `.seen-<name>`; never throws.
 */
export function startPlan(place: Place, welcome: boolean, sessionRaw: string | undefined, maxChars: number, memo: HookMemo = {}): SessionStartPlan {
  const env = process.env;
  const cwd = currentDir();
  const enabled = memo.enabled ?? resolveEnabled;
  const project = memo.project ?? resolveProject;
  const home = dirname(dirname(place.projectsDir));
  let name: string | null | undefined;
  const projectName = (): string | null => {
    if (name === undefined) {
      const st = projectForLayout(place, project);
      name = remoteNamed(st) ? st.name : null;
    }
    return name;
  };
  return prepareSessionStart({
    welcome,
    env,
    projectsDir: place.projectsDir,
    messagesDir: join(home, '.agent-notebook', 'messages'),
    sharedDir: place.shared,
    session: sessionRaw === undefined || sessionRaw === '' ? '' : cleanSessionId(sessionRaw),
    nowMs: Date.now(),
    placeKind: place.kind,
    projectName,
    canName: () => cwd !== null && (env.NB_PROJECT_SLUG ? true : gitMayExist(cwd, env)),
    switchOn: () => cwd === null || enabled(env, cwd).enabled,
    fits: (n) => setupNoteFits(setupNoteText(n.kind, n.name), maxChars),
  });
}

/**
 * `nb place shared` where the place resolved to the shared notebook: record `.seen-<name>`, then wait out any
 * start that already passed its own check (it holds the shared lock while it makes the folder), and report whether
 * the folder exists now. Then the command goes on to move it back under the locks instead of saying "nothing to move".
 */
export async function ownFolderAppeared(p: Place, st: ProjectState | null): Promise<boolean> {
  if (!remoteNamed(st)) return false;
  markSeen(p.projectsDir, st);
  try {
    releaseLock(await acquireLock(p.shared));
  } catch {
    // The lock stayed busy: look anyway.
  }
  return presentFolders(p).includes(st.name);
}

/** A project named from the git remote, outside a bare repository: the only kind that gets a folder or a `.seen` file. */
export function remoteNamed(st: ProjectState | null): st is ProjectState {
  return st !== null && st.source === 'remote' && st.name !== '' && !st.bare && !st.undetermined;
}

/** Record that this project is settled (`.seen-<name>`), for a name from the git remote only. Never throws. */
export function markSeen(projectsDir: string, st: ProjectState | null): void {
  if (remoteNamed(st)) writeSeen(projectsDir, st.name);
}

/** How long a start-of-session hook waits for the shared notebook's lock before it leaves the folder for the next chat. */
const START_LOCK_WAIT_MS = 250;

/**
 * The answer applied when a chat starts (issue #560, FR-SETUP-004). With `NB_DIR` unset
 * and `.layout` reading `own`, a project named from the git remote that has no folder and
 * no `.seen-<name>` gets its own EMPTY folder, through `placeOwn` under both locks, and
 * only when the shared notebook holds no shelf of it (decided under the lock): a hook
 * never moves a lesson. A name from `NB_PROJECT_SLUG` never makes a folder or a `.seen`
 * file. A lock that is held, an unreadable or odd `.layout`, a read-only home: nothing
 * happens and nothing is said. Never throws.
 */
export async function applyLayoutAtStart(env: NodeJS.ProcessEnv, memo: HookMemo = {}): Promise<void> {
  const enabled = memo.enabled ?? resolveEnabled;
  const project = memo.project ?? resolveProject;
  try {
    if (env.NB_DIR && env.NB_DIR.trim() !== '') return;
    if (env.NB_PROJECT_SLUG) return;
    const projectsDir = projectsDirOf();
    const lay = readLayout(projectsDir);
    if (lay.state !== 'chosen' || lay.value !== 'own') return;
    const cwd = currentDir();
    if (cwd === null || !gitMayExist(cwd, env)) return;
    if (!enabled(env, cwd).enabled) return;
    const st = project(env, cwd);
    if (!remoteNamed(st) || seenExists(projectsDir, st.name)) return;
    const p = resolvePlace(env, cwd, { project: () => st });
    // `own`: the folder exists, nothing to do. `unknown`: nb cannot tell, so it does nothing.
    if (p.kind !== 'shared' || placeRefusal(p, st, 'own') !== null) return;
    // Asked again under the lock: a `nb place shared` (or `own`) that wrote `.seen` meanwhile, or a changed answer, stands.
    const stillOwn = (): boolean => {
      const l = readLayout(projectsDir);
      return !seenExists(projectsDir, st.name) && l.state === 'chosen' && l.value === 'own';
    };
    const r = await placeOwn(p.shared, projectsDir, st.name, {}, { onlyIfNoShelves: true, waitMs: START_LOCK_WAIT_MS, precondition: stillOwn });
    if (!r.skipped) writeSeen(projectsDir, st.name);
  } catch {
    // A start-of-session hook never fails, and never says why, because of this.
  }
}

/**
 * `nb place default [shared|own|ask]` (issue #560, FR-PLACE-005). With no value it only
 * reads. With one it records the answer in `projects/.layout` and, for `own`, makes the
 * current project's empty folder when nothing of it is in the shared notebook; for
 * `ask` and `shared` it marks the current project settled. It never moves a lesson.
 * Returns the usage-log `outcome` string so this module needs no `usage` import in P2.
 */
export async function placeDefault(p: Place, value: string | undefined, extra: string | undefined, json: boolean): Promise<string> {
  if (extra !== undefined) throw new NbError('bad_args', `unexpected extra argument "${extra}" for \`nb place default\``);
  const nbDirSet = p.kind === 'env';
  if (value === undefined) {
    const r = readLayout(p.projectsDir);
    process.stdout.write(json ? JSON.stringify(effectiveLayout(r)) + '\n' : renderDefault(r, nbDirSet));
    return 'default';
  }
  if (!(LAYOUT_VALUES as readonly string[]).includes(value)) {
    throw new NbError('bad_args', `unknown choice "${value}" for \`nb place default\` (use shared, own or ask)`);
  }
  const choice = value as Layout;
  try {
    await writeLayout(p.projectsDir, choice);
  } catch (e) {
    throw new NbError('bad_args', `${(e as Error).message} Nothing changed.`);
  }
  let here = false;
  let shelvesStay = false;
  let noProject = false;
  if (!nbDirSet && p.kind !== 'unknown') {
    const st = projectForLayout(p);
    noProject = st === null || st.name === '' || st.source === 'folder' || st.bare;
    if (choice === 'own') {
      if (p.kind === 'own') here = true;
      else if (remoteNamed(st) && placeRefusal(p, st, 'own') === null) {
        try {
          const r = await placeOwn(p.shared, p.projectsDir, st.name, {}, { onlyIfNoShelves: true });
          shelvesStay = r.skipped === true;
          here = !shelvesStay;
          if (here) markSeen(p.projectsDir, st);
        } catch {
          // The choice is recorded; the folder is made by the next chat that starts here.
        }
      }
    } else {
      markSeen(p.projectsDir, st);
    }
  }
  process.stdout.write(json ? JSON.stringify({ default: choice, source: 'chosen' }) + '\n' : defaultDone(choice, { nbDirSet, here, shelvesStay, noProject }));
  return `default-${choice}`;
}

/** The project folders now (`nb place own` may have made one since the call resolved its place). */
export function presentFolders(p: Place): string[] {
  return scanProjects(p.projectsDir).folders;
}

/** The shelves of an own project still in the shared notebook (written there before the folder existed). */
export function strandedShelves(p: Place): string[] {
  if (p.kind !== 'own') return [];
  try {
    return allShelves(p.shared).filter((x) => x.toLowerCase().endsWith(`@${p.project!.name}`));
  } catch {
    return [];
  }
}

/** Whether a folder can be read or entered by the group or by others (POSIX only). */
export function readableByOthers(dir: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    return (lstatSync(dir).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

/** `nb place --json` (FR-PLACE-002). */
export function placeJson(p: Place, layout: LayoutRead): object {
  const lj = layoutJson(layout);
  return {
    kind: p.kind,
    dir: p.dir,
    shared: p.shared,
    project: p.project === null ? null : { name: p.project.name, source: p.project.source, reason: p.project.reason },
    reason: p.reason,
    folders: p.folders.map((name) => ({ name, dir: join(p.projectsDir, name) })),
    stranded: strandedShelves(p),
    ...(lj ? { layout: lj } : {}),
  };
}

/** The plain `nb place` text (FR-PLACE-002). Folder names are already `[a-z0-9._-]`; paths are cleaned of control characters. */
export function renderPlace(p: Place, layout: LayoutRead): string {
  const clean = stripControlChars;
  const lines: string[] = [];
  if (p.kind === 'env') {
    lines.push(`env: ${clean(p.dir!)}`);
    lines.push('  NB_DIR is set, so project folders are not used. To use them, unset NB_DIR, or set NB_DIR for one project only.');
    if (resolve(p.dir!) === resolve(join(homedir(), '.agent-notebook', 'notebooks'))) {
      lines.push('  NB_DIR is the default path: if you did not set it, a copied nb-git-wrapper from nb 0.12 may set it; update the wrapper.');
    }
  } else if (p.kind === 'unknown') {
    lines.push(`unknown: ${clean(p.reason)}`);
    lines.push('  nb reads and writes no lessons here; your lessons are untouched. If it persists, set NB_PROJECT_SLUG or NB_DIR.');
  } else if (p.kind === 'own') {
    lines.push(`own: ${clean(p.dir!)}`);
    lines.push(`  ${clean(p.reason)}. It is kept on this computer, separate from the notebook your other projects share, and does not include that notebook's general shelves.`);
    const name = p.project!.name;
    const left = strandedShelves(p);
    if (left.length > 0) lines.push(`  ${shelfCount(left.length)} of ${name} ${left.length === 1 ? 'is' : 'are'} still in the shared notebook; \`nb place own\` moves them.`);
    const old = p.project!.oldName;
    let oldLeft = 0;
    if (old !== '') {
      try {
        oldLeft = allShelves(p.shared).filter((x) => x.endsWith(`@${old}`)).length;
      } catch {
        oldLeft = 0;
      }
    }
    if (oldLeft > 0) lines.push(`  ${shelfCount(oldLeft)} ending in @${old} (this project's name before nb 0.13, \`nb project --why\`) ${oldLeft === 1 ? 'is' : 'are'} in the shared notebook.`);
    if (readableByOthers(p.dir!)) lines.push('  warning: other users of this computer can read this folder; `chmod 700` it to keep its lessons private.');
  } else {
    lines.push(`shared: ${clean(p.dir!)}`);
    lines.push(`  ${clean(p.reason)}.`);
  }
  if (p.kind !== 'env') {
    lines.push(p.folders.length === 0 ? `project folders: none (in ${clean(p.projectsDir)})` : `project folders (${p.folders.length}): ${p.folders.join(', ')}`);
  }
  for (const u of unfinishedOf(p)) {
    lines.push(
      u.inProgress
        ? `  a move of this project is in progress: ${escapeDiskName(u.dir)}`
        : `  an earlier \`nb place shared\` stopped halfway and left ${shelfCount(u.shelves.length)} in ${escapeDiskName(u.dir)}; nothing is lost. Do not delete that folder; run \`nb place shared\` to finish.`,
    );
  }
  const ll = layoutLine(layout);
  if (ll !== null) lines.push(ll);
  return lines.join('\n') + '\n';
}

/**
 * The moves an earlier `nb place shared` of this directory's project left unfinished
 * (issue #551). Costs nothing unless `projects/` holds a `.old-` entry; only then is
 * the project name asked, when the place did not already ask it.
 */
export function unfinishedOf(p: Place): ReturnType<typeof unfinishedMoves> {
  if (p.kind === 'env' || p.kind === 'unknown') return [];
  let names: string[];
  try {
    names = readdirSync(p.projectsDir);
  } catch {
    return [];
  }
  if (!names.some((n) => n.startsWith('.old-'))) return [];
  let st: ProjectState | null = p.project;
  if (st === null) {
    const cwd = currentDir();
    if (cwd !== null || process.env.NB_PROJECT_SLUG) st = resolveProject(process.env, cwd ?? '.');
  }
  // The same rule as `hasUnfinished`, so a folder listed here is one `nb place shared` finishes.
  if (st === null || st.name === '' || (st.source !== 'env' && st.source !== 'remote')) return [];
  try {
    return unfinishedMoves(p.projectsDir, st.name).filter((u) => u.inProgress || u.shelves.length > 0);
  } catch {
    return [];
  }
}

/** Whether `nb place shared` has an unfinished move of this project to finish, outside an own notebook. */
export function hasUnfinished(p: Place, st: ProjectState | null): boolean {
  if (st === null || st.name === '' || (st.source !== 'env' && st.source !== 'remote')) return false;
  return unfinishedMoves(p.projectsDir, st.name).length > 0;
}

const shelfCount = (n: number): string => `${n} ${n === 1 ? 'shelf' : 'shelves'}`;

/** The text of `nb place own` and `nb place shared` (FR-PLACE-003). */
export function renderMove(action: 'own' | 'shared', r: PlaceMove, name: string, unversioned: boolean, oldCount: number, oldName: string): string {
  const clean = stripControlChars;
  const lines: string[] = [];
  const list = (xs: string[]): string => (xs.length > 10 ? `${xs.slice(0, 10).join(', ')}, and ${xs.length - 10} more` : xs.join(', '));
  if (action === 'own') {
    lines.push(`own: ${clean(r.dir)}${r.created ? ' (created)' : ''}`);
    lines.push(
      r.moved.length === 0
        ? `  nothing to move: the shared notebook holds no shelf ending in @${name}`
        : `  moved ${plural(r.lessons, 'lesson')} (${shelfCount(r.moved.length)}) from the shared notebook: ${list(r.moved)}`,
    );
  } else {
    lines.push(`shared: ${clean(r.dir)}`);
    lines.push(
      r.moved.length === 0
        ? `  nothing to move back`
        : `  moved ${plural(r.lessons, 'lesson')} (${shelfCount(r.moved.length)}) back to the shared notebook: ${list(r.moved)}`,
    );
  }
  for (const k of r.kept) lines.push(`  kept ${k.shelf}: ${k.why}`);
  if (action === 'own') {
    lines.push("  This project now reads and writes only this folder. It is kept on this computer, and does not include the shared notebook's general shelves.");
    if (oldCount > 0) {
      lines.push(`  ${shelfCount(oldCount)} ending in @${oldName} (this project's name before nb 0.13, \`nb project --why\`) stay in the shared notebook.`);
    }
    if (unversioned) lines.push('  warning: the shared notebook is a git repository and this folder is not, so its lessons are not versioned; run `git init` in it to version them.');
  } else if (r.moved.length > 0 || r.kept.length === 0) {
    lines.push(`  This project now uses the shared notebook again.`);
  }
  return lines.join('\n') + '\n';
}
