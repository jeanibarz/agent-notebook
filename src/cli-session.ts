// Place, layout, first-start, project, enabled, and loop session helpers extracted from `src/cli.ts`
// (RFC decompose-cli-dispatcher P2–P3). Sits strictly below `src/cli.ts`; exact internal imports:
// cli-args, enabled, layout, layout-io, loop, notebook, place, place-ops, project, render, usage.

import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { extractSingleOptions, parseBriefArgs, parseNonNegIntFlag, type CommandOutcome } from './cli-args.js';
import { describeSource, resolveEnabled, stateWord, type EnabledState } from './enabled.js';
import { LAYOUT_VALUES, defaultDone, effectiveLayout, layoutJson, layoutLine, renderDefault, type Layout, type LayoutRead } from './layout.js';
import { confirmFirstStart, prepareSessionStart, readLayout, seenExists, writeLayout, writeSeen, type SessionStartPlan } from './layout-io.js';
import { BRIEF_MAX_CHARS_DEFAULT, brief, cleanSessionId, existingAbsoluteDir, placeLine, retro, setupNoteFits, setupNoteText } from './loop.js';
import { acquireLock, escapeDiskName, NbError, releaseLock } from './notebook.js';
import { isWindowsDeviceName, placeRefusal, projectsDirOf, resolvePlace, scanProjects, type Place } from './place.js';
import { allShelves, isGitRepo, isNbOwnFile, placeOwn, placeShared, sharedName, unfinishedMoves, type PlaceMove } from './place-ops.js';
import { describeProject, projectRecordKey, resolveProject, type ProjectState } from './project.js';
import { plural } from './render.js';
import type { UsageMeta } from './usage.js';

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

type EnabledResolver = (env: NodeJS.ProcessEnv, cwd: string) => EnabledState;
type ProjectResolver = (env: NodeJS.ProcessEnv, cwd: string) => ProjectState;

export interface HookMemo {
  enabled?: EnabledResolver;
  project?: ProjectResolver;
}

export interface SessionCall {
  dir: string;
  sharedDir: string;
  place: Place | null;
  args: string[];
  flagArgs: string[];
  operands: string[];
  head: string[];
  json: boolean;
  meta: UsageMeta;
  memo: HookMemo;
  getVersion: () => string;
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
  let resolved: ProjectState | null | undefined;
  const projectState = (): ProjectState | null => (resolved === undefined ? (resolved = projectForLayout(place, project)) : resolved);
  const projectName = (): string | null => {
    const st = projectState();
    return remoteNamed(st) ? st.name : null;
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
    canOwn: (n) => {
      const st = projectState();
      return remoteNamed(st) && st.name === n && placeRefusal(place, st, 'own') === null;
    },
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
 * Returns the usage-log `outcome` string; `handlePlace` assigns it to `meta.outcome`.
 */
export async function placeDefault(p: Place, value: string | undefined, extra: string | undefined, json: boolean): Promise<string> {
  if (extra !== undefined) throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extra)}" for \`nb place default\``);
  const nbDirSet = p.kind === 'env';
  if (value === undefined) {
    const r = readLayout(p.projectsDir);
    process.stdout.write(json ? JSON.stringify(effectiveLayout(r)) + '\n' : renderDefault(r, nbDirSet));
    return 'default';
  }
  if (!(LAYOUT_VALUES as readonly string[]).includes(value)) {
    throw new NbError('bad_args', `unknown choice "${escapeDiskName(value)}" for \`nb place default\` (use shared, own or ask)`);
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
  let ownRefused: string | null = null;
  if (!nbDirSet && p.kind !== 'unknown') {
    const st = projectForLayout(p);
    noProject = st === null || st.name === '' || st.source === 'folder' || st.bare;
    if (choice === 'own') {
      if (p.kind === 'own') here = true;
      else if (remoteNamed(st)) {
        ownRefused = placeRefusal(p, st, 'own');
        if (ownRefused === null) {
          try {
            const r = await placeOwn(p.shared, p.projectsDir, st.name, {}, { onlyIfNoShelves: true });
            shelvesStay = r.skipped === true;
            here = !shelvesStay;
            if (here) markSeen(p.projectsDir, st);
          } catch (e) {
            if (e instanceof NbError && e.errorClass === 'bad_args') throw e;
            // The choice is recorded; the folder is made by the next chat that starts here.
          }
        }
      }
    } else {
      markSeen(p.projectsDir, st);
    }
  }
  process.stdout.write(json ? JSON.stringify({ default: choice, source: 'chosen' }) + '\n' : defaultDone(choice, { nbDirSet, here, shelvesStay, noProject, ownRefused }));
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
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw e;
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

function leftoverNonShelfEntries(dir: string, kept: readonly { shelf: string }[] = []): string[] {
  const isRegular = (p: string): boolean => {
    try {
      return lstatSync(p).isFile();
    } catch {
      return false;
    }
  };
  try {
    return readdirSync(dir)
      .filter((n) => n !== '.nb.lock' && !(isNbOwnFile(n) && isRegular(join(dir, n))) && !kept.some((k) => `${k.shelf}.md` === n))
      .sort();
  } catch {
    return [];
  }
}

/** The plain `nb place` text (FR-PLACE-002). Folder names are already `[a-z0-9._-]`; paths are cleaned of control characters. */
export function renderPlace(p: Place, layout: LayoutRead): string {
  const clean = escapeDiskName;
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
        oldLeft = allShelves(p.shared).filter((x) => x.toLowerCase().endsWith(`@${old}`)).length;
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
    if (u.inProgress) {
      lines.push(`  a move of this project is in progress: ${escapeDiskName(u.dir)}`);
    } else if (u.shelves.length > 0) {
      lines.push(
        `  an earlier \`nb place shared\` stopped halfway and left ${shelfCount(u.shelves.length)} in ${escapeDiskName(u.dir)}; nothing is lost. Do not delete that folder; run \`nb place shared\` to finish.`,
      );
    } else {
      const extra = leftoverNonShelfEntries(u.dir);
      lines.push(
        extra.length > 0
          ? `  an earlier \`nb place shared\` stopped halfway and left ${extra.map(escapeDiskName).join(', ')} in ${escapeDiskName(u.dir)}; move or remove those entries, then run \`nb place shared\` to finish.`
          : `  an earlier \`nb place shared\` left an empty folder ${escapeDiskName(u.dir)}; run \`nb place shared\` to remove it.`,
      );
    }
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
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw e;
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
    return unfinishedMoves(p.projectsDir, st.name);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw e;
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
  const clean = escapeDiskName;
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

/**
 * The project key a `--hook` row records (issue #558): `projectRecordKey` of the
 * folder asked, from the state the call already resolved when there is one, else
 * from one fresh `resolveProject`. A removed working directory has no git to ask:
 * the `NB_PROJECT_SLUG` name when set, else `?`. Never throws.
 */
function hookProjectKey(cwd: string | null, known: ProjectState | null, project: ProjectResolver = resolveProject): string {
  try {
    if (cwd === null) return process.env.NB_PROJECT_SLUG ? projectRecordKey('.', project(process.env, '.')) : '?';
    return projectRecordKey(cwd, known ?? project(process.env, cwd));
  } catch {
    return '?';
  }
}

/** An adapter's hook label, cleaned to `[a-z0-9._-]`, at most 40 characters (`-` when nothing is left). */
function cleanHookLabel(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 40);
  return s === '' ? '-' : s;
}

export function handleEnabled(call: SessionCall): CommandOutcome {
  const { flagArgs, operands, json } = call;
  const extraOperand = flagArgs.slice(1).filter((a) => a !== '--why').concat(operands)[0];
  if (extraOperand !== undefined) {
    throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb enabled\``);
  }
  // Per-repository on/off (issue #514): resolve NB_ENABLED, then
  // `git config nb.enabled` in the working directory, then the default (on).
  // Read-only and fail-open. The hooks compare stdout to the literal word
  // `off`, so the plain output is exactly `on` or `off`; `--why` appends the
  // deciding input on the same line. Exit 0 either way.
  const st = resolveEnabled();
  if (json) {
    process.stdout.write(
      JSON.stringify({ enabled: st.enabled, state: stateWord(st), source: st.source, value: st.value, origin: st.origin, warning: st.warning }) + '\n',
    );
  } else {
    const why = flagArgs.slice(1).includes('--why');
    process.stdout.write(why ? `${stateWord(st)} (${describeSource(st)})\n` : `${stateWord(st)}\n`);
    if (!why && st.warning !== null) process.stderr.write(`nb enabled: warning: ${escapeDiskName(st.warning)}\n`);
  }
}

export function handleProject(call: SessionCall): CommandOutcome {
  const { flagArgs, operands, json } = call;
  const extraOperand = flagArgs.slice(1).filter((a) => a !== '--why').concat(operands)[0];
  if (extraOperand !== undefined) {
    throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb project\``);
  }
  // The project name of this directory (issue #540, FR-PROJECT-001):
  // NB_PROJECT_SLUG, then the origin remote, then the repository folder.
  // Read-only; exit 0 in every runtime state. The plain output is the name
  // alone (an empty line when there is none) so `$(nb project)` works; the
  // reason is shown by --why and --json, never on stderr.
  // A removed working directory cannot be asked, but NB_PROJECT_SLUG still wins
  // (rule 1 runs no git), as it does for `nb retro`.
  const cwd = currentDir();
  const st =
    cwd === null && !process.env.NB_PROJECT_SLUG
      ? { name: '', source: 'none' as const, reason: 'the working directory no longer exists', oldName: '', bare: false, undetermined: false }
      : resolveProject(process.env, cwd ?? '.');
  if (json) {
    process.stdout.write(JSON.stringify({ name: st.name, source: st.source, reason: st.reason }) + '\n');
  } else {
    const why = flagArgs.slice(1).includes('--why');
    process.stdout.write(why ? `${describeProject(st)}\n` : `${st.name}\n`);
  }
}

export async function handlePlace(call: SessionCall): Promise<CommandOutcome> {
  const { place, args, json, meta } = call;
  // Where this directory's lessons live (issue #548). `nb place` is read-only and
  // exits 0 in every runtime state, `unknown` included (FR-PLACE-002); `nb place
  // own` and `nb place shared` move the project's shelves (FR-PLACE-003). The
  // usage row goes to the shared notebook unless the place is an existing own folder.
  const action = args[1];
  if (action === 'default') {
    meta.outcome = await placeDefault(place!, args[2], args[3], json);
    return;
  }
  if (action !== undefined && action !== 'own' && action !== 'shared') {
    throw new NbError('bad_args', `unknown action "${escapeDiskName(action)}" for \`nb place\` (use \`nb place\`, \`nb place own\`, \`nb place shared\` or \`nb place default\`)`);
  }
  const extraOperand = args.slice(2)[0];
  if (extraOperand !== undefined) throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb place\``);
  const p = place!;
  if (action === undefined) {
    const layout = layoutOf(p);
    if (json) process.stdout.write(JSON.stringify(placeJson(p, layout)) + '\n');
    else process.stdout.write(renderPlace(p, layout));
    return;
  }
  const cwd = currentDir();
  const st = p.project ?? (cwd === null && !process.env.NB_PROJECT_SLUG ? null : resolveProject(process.env, cwd ?? '.'));
  const refused = placeRefusal(p, st, action);
  if (refused !== null) throw new NbError('bad_args', `${refused} Nothing changed.`);
  if (action === 'own') {
    // `.seen` is written while the locks are held, before anything moves, so a start that waits for them sees it.
    const r = await placeOwn(p.shared, p.projectsDir, st!.name, { whenLocked: () => markSeen(p.projectsDir, st) });
    meta.outcome = r.created ? 'own-created' : 'own';
    meta.entries = r.moved.slice(0, 20);
    const unversioned = isGitRepo(p.shared) && !isGitRepo(r.dir);
    const old = st!.oldName === '' ? [] : allShelves(p.shared).filter((x) => x.toLowerCase().endsWith(`@${st!.oldName}`));
    if (json) {
      process.stdout.write(JSON.stringify({ kind: 'own', dir: r.dir, created: r.created, moved: r.moved, kept: r.kept, lessons: r.lessons, unversioned }) + '\n');
    } else {
      process.stdout.write(renderMove('own', r, st!.name, unversioned, old.length, st!.oldName));
    }
  } else if (p.kind !== 'own' && !hasUnfinished(p, st) && !(await ownFolderAppeared(p, st))) {
    // Nothing to move back: this directory does not use an own notebook.
    meta.outcome = 'shared';
    if (json) process.stdout.write(JSON.stringify({ kind: 'shared', dir: p.shared, moved: [], renamed: [], kept: [], lessons: 0, removed: false }) + '\n');
    else process.stdout.write(`shared: ${escapeDiskName(p.shared)}\n  this directory does not use an own notebook (${escapeDiskName(p.reason)}); nothing to move.\n`);
  } else {
    // In an own notebook, or where an earlier `nb place shared` stopped halfway (its
    // folder renamed away, so the project already resolves to the shared notebook).
    const own = p.kind === 'own' ? p.dir! : join(p.projectsDir, st!.name);
    // What stops the move is decided under both locks, before anything moves
    // (issue #551), so each refusal below means nothing changed.
    const r = await placeShared(p.shared, own, st!.name, { whenLocked: () => markSeen(p.projectsDir, st) });
    const b = r.blocked;
    const prior = (() => {
      const parts = [
        r.moved.length > 0 ? `moved ${r.moved.map(escapeDiskName).join(', ')} (${plural(r.lessons, 'lesson')})` : '',
        r.resumed.length > 0 ? `removed ${r.resumed.map(escapeDiskName).join(', ')}` : '',
        r.kept.length > 0 ? `kept ${r.kept.map((k) => `${escapeDiskName(k.shelf)} (${escapeDiskName(k.why)})`).join(', ')}` : '',
        r.left !== undefined ? `left ${escapeDiskName(r.left)} in place` : '',
      ].filter(Boolean);
      if (parts.length === 0) return ' Nothing changed.';
      const status = r.left !== undefined || r.kept.length > 0 ? 'Partially resumed' : 'Finished';
      return ` ${status} an earlier \`nb place shared\` first (${parts.join(' and ')}), then stopped; ${escapeDiskName(own)} was left in place.`;
    })();
    if (b !== undefined && b.foreign.length > 0) {
      throw new NbError(
        'bad_args',
        `${escapeDiskName(own)} holds files that are not lessons (${b.foreign.map(escapeDiskName).join(', ')}); move or remove them first.${prior}`,
      );
    }
    if (b !== undefined && b.invalid !== undefined && b.invalid.length > 0) {
      const bad = [...new Set(b.invalid)].map((n) => `${escapeDiskName(n)} (${n.length} chars)`).join(', ');
      throw new NbError(
        'bad_args',
        `${bad} would not be a valid shelf name in the shared notebook (max 128 chars after appending @${st!.name}); rename or shorten first (\`nb move\` within one notebook).${prior}`,
      );
    }
    if (b !== undefined && b.clashes.length > 0) {
      throw new NbError(
        'bad_args',
        `${[...new Set(b.clashes)].map(escapeDiskName).join(', ')} would clash in the shared notebook (a shelf there already has the name, or two shelves of this project would arrive under it: a shelf without @<project> comes back as <x>@<project>); rename one first (\`nb move\` within one notebook).${prior}`,
      );
    }
    if (r.gone === true && r.moved.length === 0 && r.resumed.length === 0 && r.left === undefined) {
      meta.outcome = 'shared';
      if (json) process.stdout.write(JSON.stringify({ kind: 'shared', dir: p.shared, moved: [], renamed: [], kept: [], lessons: 0, removed: false }) + '\n');
      else process.stdout.write(`shared: ${escapeDiskName(p.shared)}\n  nothing to move: this project already uses the shared notebook.\n`);
      return;
    }
    // Done when this run's folder is removed, or (the folder already gone) when every
    // unfinished move it found is finished.
    const done = r.left === undefined && (r.removed || r.gone === true);
    meta.outcome = done ? 'shared' : 'shared-partial';
    meta.entries = r.moved.slice(0, 20);
    if (json) {
      process.stdout.write(
        JSON.stringify({
          kind: 'shared',
          dir: p.shared,
          moved: r.moved,
          renamed: r.renamed,
          kept: r.kept,
          lessons: r.lessons,
          removed: done,
          ...(r.left !== undefined ? { left: r.left } : {}),
        }) + '\n',
      );
    } else {
      process.stdout.write(renderMove('shared', r, st!.name, false, 0, ''));
      for (const x of r.renamed) process.stdout.write(`  renamed ${x.from} to ${x.to}, so it stays this project's\n`);
      for (const d of r.resumed) process.stdout.write(`  finished a move an earlier \`nb place shared\` left halfway (${escapeDiskName(d)})\n`);
    }
    if (!done) {
      if (json) return { code: 1, ok: false };
      const rawWhere = r.left ?? own;
      const where = escapeDiskName(rawWhere);
      // A name already taken in the shared notebook needs the user: say how to free it.
      const taken = r.kept.flatMap((k) => {
        if (k.why === 'a shelf of that name is already there') return [escapeDiskName(sharedName(k.shelf, st!.name))];
        const m = /^a shelf differing only by case \((.+)\) is already there$/.exec(k.why);
        return m ? [m[1]!] : [];
      });
      const free = taken.length === 0 ? '' : ` First free ${taken.join(', ')} in the shared notebook: move its lessons to another shelf (\`nb move ${taken[0]} <other shelf> <id>\`, one lesson at a time) or remove the file.`;
      // Detect entries that rerunning `nb place shared` can never move: valid shelves
      // whose `@<project>` name is invalid/over 128 chars, or non-nb leftovers (such
      // as a reserved `README.md`) left inside the hidden `.old-*` folder (issue #692).
      const unresumableKept = r.kept.filter(
        (k) =>
          k.why.startsWith('would be too long in the shared notebook') ||
          k.why === 'would not be a valid shelf name in the shared notebook',
      );
      const leftoverEntries = r.left !== undefined ? leftoverNonShelfEntries(rawWhere, r.kept) : [];
      if (unresumableKept.length > 0 || leftoverEntries.length > 0) {
        const fixes: string[] = [];
        if (unresumableKept.length > 0) {
          const names = unresumableKept.map((k) => `${escapeDiskName(k.shelf)}.md`).join(', ');
          fixes.push(`move or rename ${names} out of the hidden folder ${where} into ${escapeDiskName(p.shared)} with a shorter valid name (max 128 chars before .md)`);
        }
        if (leftoverEntries.length > 0) {
          const names = leftoverEntries.map(escapeDiskName).join(', ');
          const hasReadme = leftoverEntries.some((n) => n.toLowerCase() === 'readme.md');
          const what = hasReadme ? `reserved/non-shelf entry ${names}` : `file(s) ${names}`;
          fixes.push(`move or remove ${what} from the hidden folder ${where}`);
        }
        const afterFix = r.kept.length > unresumableKept.length
          ? ' Then run `nb place shared` again to finish.'
          : ' Once cleared, run `nb place shared` again (or remove the empty hidden folder).';
        throw new Error(
          `cannot finish automatically because ${where} contains entries that \`nb place shared\` cannot move; nothing is lost. Do not delete the whole folder. ${fixes.join('; ')}.${free}${afterFix}`,
        );
      }
      throw new Error(
        r.kept.length > 0
          ? `${r.kept.length} shelf(s) could not be moved (listed above) and stay in ${where}; nothing is lost. Do not delete that folder; run \`nb place shared\` again to finish.${free}`
          : `${where} could not be removed; nothing is lost. Do not delete that folder; run \`nb place shared\` again to finish.`,
      );
    }
  }
}

export function handleBrief(call: SessionCall): CommandOutcome {
  const { dir, sharedDir, place, head, operands, json, meta, memo, getVersion } = call;
  // What an assistant sees at the start of a session (issue #538,
  // FR-BRIEF-001..003). Harness-blind; exit 0 in every runtime state.
  meta.version = getVersion(); // the record that a hook ran (issue #558, FR-HEARTBEAT-001)
  // Pass `head` (not `--json`-stripped `flagArgs`) so `assertKnownFlags`
  // inside `parseBriefArgs` sees the same token alignment as `briefArgsValid`
  // and the pre-switch check (e.g. `--hook --json --max-chars --zz 5`).
  const { maxRaw, sessionRaw, hook, welcome } = parseBriefArgs(head, operands);
  const { value: maxChars } = parseNonNegIntFlag(maxRaw, {
    json,
    cmd: 'brief',
    flag: '--max-chars',
    defaultVal: BRIEF_MAX_CHARS_DEFAULT,
    verb: 'using',
  });
  const plan = startPlan(place!, welcome, sessionRaw, maxChars, memo);
  const r = brief({
    dir,
    cwd: currentDir(),
    maxChars,
    nbDir: sharedDir,
    isDeviceName: isWindowsDeviceName,
    enabled: memo.enabled,
    project: memo.project,
    ...briefPlace(place),
    ...(plan.group ? { layoutGroup: true } : {}),
    ...(plan.note !== null ? { note: setupNoteText(plan.note.kind, plan.note.name) } : {}),
  });
  if (r.err) process.stderr.write(r.err);
  meta.outcome = r.outcome;
  if (sessionRaw !== undefined) meta.session = cleanSessionId(sessionRaw);
  if (hook !== undefined) {
    meta.note = cleanHookLabel(hook);
    meta.project = hookProjectKey(currentDir(), place?.project ?? null, memo.project);
  }
  process.stdout.write(json ? JSON.stringify({ outcome: r.outcome, text: r.text }) + '\n' : r.text);
}

export function handleRetro(call: SessionCall): CommandOutcome {
  const { sharedDir, place, flagArgs, operands, json, meta, memo, getVersion } = call;
  // The end-of-task retrospective, once per session (issue #538,
  // FR-RETRO-001). Harness-blind: the adapter passes the session id, the
  // directory the assistant last worked in, and its hook label. Exit 0 in
  // every runtime state; only bad usage (a missing --session) exits 1.
  meta.version = getVersion(); // the record that a hook ran (issue #558, FR-HEARTBEAT-001)
  const { values: retroFlags, rest } = extractSingleOptions(flagArgs, ['--session', '--work-dir', '--hook'], 'retro');
  const sessionRaw = retroFlags['--session'];
  const workDir = retroFlags['--work-dir'];
  const hook = retroFlags['--hook'];
  // No positional operand: anything left besides the command word was
  // unexpected (a stray word, or an operand after a `--` terminator).
  const extraOperand = rest.slice(1).concat(operands)[0];
  if (extraOperand !== undefined) throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb retro\``);
  if (sessionRaw === undefined) throw new NbError('bad_args', 'missing --session <id> (the harness session id; pass --session "" when there is none)');
  // The marker lives in the shared notebook whatever the place (issue #548), so a
  // session that changes project, or a project that gets its own notebook, is
  // asked once, and the copied 0.12 bash Stop hook agrees on where it is.
  // The first step: a Stop is a real turn, so it confirms the set-up note's claim (issue #560,
  // FR-SETUP-002), before the sentinel and every "off" return. It prints nothing and never fails.
  // When it confirms this very chat's claim, the user has not answered the question yet
  // (it was asked in this chat's first reply): a lesson added now would land in the shared
  // notebook before a "separate notebook for each project" answer, which could then not
  // give this project its own. So this one Stop asks nothing, claims no sentinel, and the
  // end-of-task request comes at the chat's next Stop. A brand-new notebook has nothing to vote on.
  const confirmed = sessionRaw !== '' && !(process.env.NB_DIR && process.env.NB_DIR.trim() !== '') && confirmFirstStart(projectsDirOf(), cleanSessionId(sessionRaw));
  const r = confirmed
    ? { outcome: 'deferred' as const, text: '', session: cleanSessionId(sessionRaw), err: '' }
    : retro({
        session: sessionRaw,
        workDir,
        dir: sharedDir,
        cwd: currentDir(),
        nbDir: sharedDir,
        isDeviceName: isWindowsDeviceName,
        enabled: memo.enabled,
        project: memo.project,
      });
  if (r.err) process.stderr.write(r.err);
  meta.outcome = r.outcome;
  meta.session = r.session;
  if (hook !== undefined) {
    meta.note = cleanHookLabel(hook);
    // In `--work-dir` when it is a valid absolute folder, else in the working folder.
    const work = existingAbsoluteDir(workDir);
    meta.project = work !== null ? hookProjectKey(work, null, memo.project) : hookProjectKey(currentDir(), place?.project ?? null, memo.project);
  }
  if (json) {
    process.stdout.write(JSON.stringify({ outcome: r.outcome, text: r.text, session: r.session }) + '\n');
  } else if (r.text !== '') {
    process.stdout.write(r.text + '\n');
  }
  // A repeated stop logs no row (FR-USAGE-001's named exception): every
  // later stop of a session would otherwise add one and shorten the
  // history `nb stats` reads.
  if (r.outcome === 'already') return { code: 0, ok: true, skipUsageRow: true };
}
