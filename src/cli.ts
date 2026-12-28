#!/usr/bin/env node
// `nb` — the Agent Notebook CLI. A shelf is a bounded, voted memory: local plain
// text, no embeddings, no network, so every call is a fast, deterministic,
// offline file edit.
//
// Commands:
//   nb show   <shelf>... [--json]           print the notebook(s) (--json → structured {shelf,description,entries}; one shelf → object, many → array, each entry has a `key`)
//   nb add    <shelf> "<lesson>"            dedup-skip, score +1, write, trim (lowest-score out)
//   nb add    <shelf> -                     read the one-line lesson from stdin (multi-line refused)
//   nb vote   <shelf> <id|query> +1|-1      adjust an entry's score (id-list <id1,id2,…> votes several at once)
//   nb merge  <shelf> <idA> <idB> "<merged>"  consolidate two entries into one
//   nb split  <shelf> <id|query> "<a>" "<b>"   cut one overloaded entry into two
//   nb rm     <shelf> <id|query>            delete an entry judged useless
//   nb move   <from> <to> <id|query>        relocate an entry across shelves, score intact
//   (add/vote/rm/merge/move take --json: one structured result object on stdout)
//   nb describe <shelf> ["<text>"]          set the notebook's one-line description (or print it)
//   nb describe <shelf> -                   read the one-line description from stdin (multi-line refused)
//   nb search <query> [prefix] [--any] [--limit N]  SECONDARY keyword fallback: scan all notebooks (surfacing is primary)
//   nb stats  [<shelf>] [--since 7d] [--json] [--exit-code]  usage analytics + anomaly & diagnostic-signal flags (--json = raw StatsReport; --exit-code = exit 3 when anomalies present)
//   nb doctor [--json] [--exit-code]        read-only structural check of the notebooks dir (conflict markers, bad lines, control chars, case collisions, over-cap, 0-byte, temps, stale lock; --exit-code = exit 3 when any found)
//   nb path   [<shelf> | --usage] [--json]   print the notebooks dir, a shelf's file path, or the usage-log path (--json = {dir, shelf, path} object)
//   nb config [--json]                      print the effective (post-clamp) NB_* tunables + the NB_DIR/NB_SESSION/NB_ASCII string env vars as name=value (--json = object keyed by name, string vars under `environment`)
//   nb enabled [--why] [--json]             print `on` or `off`: whether the agent-facing loop (hooks, retrospective, text `nb list`) is on here (NB_ENABLED, then git config nb.enabled, default on)
//   nb project [--why] [--json]             print the project name of this directory (NB_PROJECT_SLUG, then the git origin remote as owner-repo, then the repository's folder; issue #540)
//   nb place  [--json]                      say where this directory's lessons live (own project notebook, shared, NB_DIR) and why, and list the project folders (issue #548)
//   nb place  own|shared [--json]           move this project's shelves into its own folder, or back to the shared notebook (issue #548)
//   nb place  default [shared|own|ask] [--json]  say, or record, where notes of every project are kept (issue #560)
//   nb brief  [--max-chars N] [--session <id>] [--hook <label>] [--welcome] [--json]  what an assistant sees at the start of a session (issue #538)
//   nb retro  --session <id> [--work-dir <dir>] [--hook <label>] [--json]  the end-of-task retrospective text, once per session (issue #538)
//   nb status [--json]                      say whether chats start the notebook here: two plain lines, then the details; read-only, writes no usage row, exit 0 only when it is running (issue #558)
//   nb list   [prefix] [--limit N]         index notebooks: one richest-first line each (name, lessons, desc)
//   nb ls / nb shelves / nb roles          aliases of `nb list` (`roles` is deprecated)
//   nb completion <bash|zsh>               print a static shell-completion script to source
//   nb --help                              this help
//
// Every call — including `nb --help` and `nb --version` — appends one line to
// the usage ring (except `nb status`, which writes nothing, and a repeated `nb retro` stop) so `nb stats` can surface loop / went-silent / high-error-rate
// anomalies (and so a harness that only ever runs `--help` is still visible).

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  acquireLock,
  addEntry,
  assertSafeShelf,
  classifyError,
  DESC_KEY,
  entryId,
  getDescription,
  releaseLock,
  getMetaValue,
  listNotebooks,
  listShelves,
  maxChars,
  merge,
  move,
  NbError,
  notebookExists,
  notebooksDir,
  readNbJson,
  setCallMaxChars,
  setCallNoCreateDir,
  setCallLockCheck,
  escapeDiskName,
  readShelf,
  releaseHeldLock,
  remove,
  renderEntries,
  search,
  setDescription,
  showJson,
  showJsonMany,
  staleCandidates,
  split,
  stripControlChars,
  stripLineControls,
  usageFile,
  vote,
  voteMany,
  type Entry,
} from './notebook.js';
import { appendUsage, formatEvictedUsage, normalizeReason, usageNotice, type AppendResult, type UsageMeta } from './usage.js';
import {
  isValidWindow,
  parseWindowMs,
  stats,
} from './stats.js';
import { doctor, renderDoctor } from './doctor.js';
import {
  configSource,
  effectiveConfig,
  environmentRows,
  messagesReport,
  renderConfig,
  unknownEnvVars,
  type ConfigSource,
  type ConfigStatus,
} from './config-report.js';
import { describeSource, resolveEnabled, stateWord, type EnabledState } from './enabled.js';
import { describeProject, projectRecordKey, resolveProject, type ProjectState } from './project.js';
import { isWindowsDeviceName, placeRefusal, projectsDirOf, resolvePlace, scanProjects, sharedWriteRefusal, type Place } from './place.js';
import { LAYOUT_VALUES, defaultDone, effectiveLayout, layoutJson, layoutLine, renderDefault, type Layout, type LayoutRead } from './layout.js';
import { confirmFirstStart, prepareSessionStart, readLayout, seenExists, writeLayout, writeSeen, type SessionStartPlan } from './layout-io.js';
import { allShelves, isGitRepo, placeOwn, placeShared, sharedName, unfinishedMoves, type PlaceMove } from './place-ops.js';
import { BRIEF_MAX_CHARS_DEFAULT, brief, cleanSessionId, existingAbsoluteDir, extraPromptStatus, messageProjectName, placeLine, projectOfCall, retro, setupNoteFits, setupNoteText } from './loop.js';
import { closestShelf } from './suggest.js';
import { KNOWN_COMMANDS, MUTATING_COMMANDS } from './commands.js';
import {
  LIST_DEFAULT_LIMIT,
  SEARCH_DEFAULT_LIMIT,
  STALE_DEFAULT_LIMIT,
  VOTE_USAGE,
  KNOWN_FLAGS,
  SEARCH_MAX_ARGS,
  closestCommand,
  tryParseDelta,
  parseDelta,
  assertKnownFlags,
  assertOperandCount,
  helpRequest,
  need,
  parseVoteIdList,
  extractOption,
  warnDefaultedFlag,
} from './cli-args.js';
import { HELP, scopedHelp, completionScript } from './cli-help.js';

// Temporary P1–P2 re-exports (dropped in P3 once tests import the owning modules directly).
export { KNOWN_COMMANDS, MUTATING_COMMANDS, closestCommand, KNOWN_FLAGS, scopedHelp };
import { decideStatus, renderStatus, statusJson, type StatusLayout } from './status.js';
import { gatherFacts } from './status-facts.js';
import {
  fmt,
  plural,
  renderConflict,
  renderConflicts,
  renderList,
  renderSearch,
  renderSkipped,
  renderStats,
} from './render.js';

/**
 * What a text `nb list` prints in place of the index when `nb enabled` says off
 * (slice 2 of issue #514). It starts flush-left, so the completion scripts,
 * which read only indented rows, take no shelf name from it.
 * `NB_ENABLED=1` is the escape hatch: it overrides git config for one command.
 */
const LIST_OFF_LINE =
  'agent-notebook is switched off for this repository: skip the notebook steps (no `nb show`, no end-of-task retrospective). ' +
  '`nb enabled --why` shows which setting decided; `NB_ENABLED=1 nb list` shows the index anyway.';

// Resolve the shipped package.json relative to this module (not the cwd):
// `../package.json` is the tarball root both from src/ (tests) and dist/
// (the published bin). npm always includes package.json at the tarball root.
function pkgVersion(): string {
  try {
    const pkg = createRequire(import.meta.url)('../package.json') as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Guard a mutation (`vote`/`split`/`rm`/`move`) that names a shelf: if the shelf
 * was never created, the op cannot run, but letting the core selector/empty
 * throw call it an *empty* notebook mislabels a typo — and so sends an agent to
 * seed a brand-new lesson onto the wrong (nonexistent) shelf, silently
 * fragmenting memory across typo shelves (issue #200). Mirror `show`'s
 * exists-vs-empty split (issue #166): say `no notebook for shelf "X"` and,
 * unlike the generic empty-state error, point at the nearest existing shelf when
 * one is close (did-you-mean). A shelf whose file exists but holds no lessons is
 * NOT intercepted here — it still reaches the core "is empty" throw, so the #166
 * distinction is preserved. Advisory only; keeps the `no_match` class (exit 1).
 * An unsafe shelf name still throws `bad_args` first (via `notebookExists` →
 * `shelfFile` → `assertSafeShelf`), exactly as the core call would.
 */
function requireExistingShelf(dir: string, shelf: string): void {
  if (notebookExists(dir, shelf)) return;
  const near = closestShelf(shelf, listShelves(dir));
  const hint = near
    ? ` — did you mean "${near}"? (run \`nb list\` to see existing shelves)`
    : ' — run `nb list` to see existing shelves';
  throw new NbError('no_match', `no notebook for shelf "${shelf}"${hint}`);
}

/**
 * Non-blocking new-shelf advisory (issues #354, #404) printed by `add`, `move`
 * (to its target) and `describe`. stderr, so stdout stays pipe-clean; the exit
 * code is unchanged. `consolidateId` is the lesson a `nb move` suggestion would
 * carry; absent (describe) means the new shelf has no lesson to move.
 * `undescribed` (add and move, issue #589): the new shelf has no `# desc:` line,
 * so the index shows its top lesson instead of when to open it; the note asks
 * for one. It comes last, since consolidating would make the shelf moot. One
 * line, so a reader filtering on the `note: created new shelf` prefix drops it all.
 */
function writeCreatedNote(shelf: string, sim: string[], consolidateId?: string, undescribed = false): void {
  process.stderr.write(
    `note: created new shelf "${shelf}"` +
      (sim.length > 0
        ? `; existing shelves with overlapping names: ${sim.join(', ')}` +
          (consolidateId ? ` — if it is the same subject, consolidate with: nb move ${shelf} ${sim[0]} ${consolidateId}` : '')
        : '') +
      (undescribed
        ? `; it has no description, so the index shows its top lesson. Say when to open the shelf: nb describe ${shelf} "<when to open this shelf>"`
        : '') +
      '\n',
  );
}

export async function runNbCli(
  argv: string[],
  readStdin: () => Promise<string> = readStdinDefault,
): Promise<number> {
  const cmd = (argv[0] ?? '').trim();
  // `help` and `version` return before the main switch and its shared
  // `finally { logUsage(...) }`, so they would otherwise append NO usage row —
  // breaking the header invariant that every call appends one line, and hiding
  // the classic not-wired symptom (a harness that only ever runs `nb --help`,
  // never a real command, would leave no trace in `nb stats`). Emit a lightweight
  // row here so both the invariant and that diagnostic hold. The logged command
  // is canonicalised to `help`/`version` so every alias (`-h`, no-args, `-v`, …)
  // aggregates under one name in stats. `logUsage` is best-effort (it swallows
  // its own write failures), so logging never requires a writable NB_DIR and
  // never breaks `nb --help`/`--version` on a read-only system. `notebooksDir()`
  // is resolved inline here (not hoisted above these branches) so the `const sharedDir
  // = notebooksDir()` below still marks the end of the pre-switch region the #131
  // HELP-drift guard scans.
  const scoped = helpRequest(argv);
  if (cmd === '' || cmd === '--help' || cmd === '-h' || cmd === 'help' || scoped) {
    const t0 = Date.now();
    process.stdout.write((scoped ? scopedHelp(scoped)! : HELP) + '\n');
    sayUsage(appendUsage(notebooksDir(), '-', 'help', true, Date.now() - t0));
    return 0;
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    const t0 = Date.now();
    process.stdout.write(`nb (agent-notebook) ${pkgVersion()}\n`);
    sayUsage(appendUsage(notebooksDir(), '-', 'version', true, Date.now() - t0));
    return 0;
  }

  const termIdx = argv.findIndex((a, i) => a === '--' && i < argv.length - 1);
  const head = termIdx === -1 ? argv : argv.slice(0, termIdx);
  const operands = termIdx === -1 ? [] : argv.slice(termIdx + 1);
  // The shared notebook: `NB_DIR`, or the default folder. It also holds the
  // retrospective's once-per-session marker, whatever the place (issue #548).
  const sharedDir = notebooksDir();
  // Where this call's lessons live (issue #548, FR-PLACE-001). Asked for every
  // notebook command; not for the commands that never read a notebook, nor for an
  // unknown command, so neither can start git for it.
  // The answer to "where should notes be kept?" is applied by `nb brief` only (issue #560,
  // FR-SETUP-004), before the place is resolved so this very start already uses the folder.
  // Only valid `nb brief` invocations apply it so malformed flags/operands never mutate disk.
  // Per-invocation memoizers for git-backed lookups (issue #628): never module-global,
  // keyed by `env` identity and `resolve(cwd)`. Layout/folder writes never affect
  // `enabled` or `project`; `resolvePlace` still re-runs after `applyLayoutAtStart`.
  const memoEnabled = memoizeByEnvAndCwd(resolveEnabled);
  const memoProject = memoizeByEnvAndCwd(resolveProject);
  if (cmd === 'brief' && briefArgsValid(head, operands)) await applyLayoutAtStart(process.env, { enabled: memoEnabled, project: memoProject });
  const place: Place | null =
    PLACE_FREE_COMMANDS.has(cmd) || !(KNOWN_COMMANDS as readonly string[]).includes(cmd)
      ? null
      : resolvePlace(process.env, currentDir(), { project: memoProject });
  // `unknown` has no folder: the call refuses below, and its usage row goes to the shared log.
  const dir = place?.dir ?? sharedDir;
  const started = Date.now();
  let shelf = '-';
  let ok = false;
  // Richer usage-log fields for this call (entry-level + outcome logging, #67).
  // Each command fills what it produced; `show`/`path`/`shelves`/`stats` leave it
  // empty and `logUsage` writes blanks. `session` is filled by `logUsage` from
  // `NB_SESSION`, so it is not set here.
  const meta: UsageMeta = {};
  // Set by a command whose call must leave no usage row (`nb retro` on a
  // repeated stop, FR-USAGE-001's one exception).
  let skipUsageRow = false;
  // `--` is an end-of-options terminator (issue #277): every token after the
  // first `--` is a literal operand, never a flag. Without it, the unconditional
  // `--json` strip below removed a `--json` token *anywhere* in argv — including
  // an operand the user plainly typed, e.g. `nb add flags "--json"` (recording a
  // glossary line that is literally `--json`) — and `add` then threw a baffling
  // `missing <lesson>` for the lesson they typed (a DP-5 'never mislead'
  // violation). With the terminator a flag-shaped operand is passed explicitly:
  // `nb add flags -- --json`. The terminator and the operands after it are also
  // shielded from the `--reason`/`--note` extraction below.
  //
  // A *trailing* `--` (nothing after it) is NOT a terminator: it escapes nothing,
  // and `vote`'s `--` downvote alias (parseDelta) relies on a bare trailing `--`
  // staying a literal operand. So only a `--` with at least one token after it
  // ends options; `operands` holds the shielded literals, appended after flag
  // parsing so positional indices are unchanged.
  // `--json` on a mutation (add/vote/rm/merge) emits the library's structured
  // result object on stdout and nothing else, so a supervisor can branch on
  // `reason`/`score` without regex-parsing the English line. `show` also honors
  // it (emitting a ShowResult); `stats` reads it from its own arg slice; `path`
  // emits a `{dir, shelf, path}` object (issue #185). Strip it before positional
  // parsing (like `stats`, it is a flag, not a shelf/lesson); `shelves` ignores
  // it. Only `head` (pre-`--`) is scanned, so a literal `--json` operand after
  // the terminator is kept. Exit codes are unchanged (a too-long add still exits 1).
  const json = head.includes('--json');
  let args = json ? head.filter((a) => a !== '--json') : head;
  // `--reason <code>` / `--note "<text>"` attach an optional, never-required
  // reason to a mutating op, logged (never stored in the notebook). The ops
  // that take them are the `KNOWN_FLAGS` rows listing `--reason` (see the gate
  // below); the per-op codes are e.g. `merge` (duplicate · other), `rm` (wrong ·
  // obsolete · other), `split` (overloaded · other), `move` (consolidate ·
  // other), while `add` and `describe` take free text only. Pulling them out
  // of `args` BEFORE positional parsing keeps them from being mistaken for a
  // lesson/operand — otherwise `nb describe <shelf> --reason x "text"` would
  // silently store `--reason` as the description (issue #91, a DP-5 violation);
  // `normalizeReason` validates the code against the op's seed-and-grow enum.
  let reasonArg: string | undefined;
  let noteArg: string | undefined;
  // The folder's `.nb.json` `maxChars` (RFC 0530): read once per call, held as a
  // call-scoped override (never `process.env`) and cleared in the `finally` below.
  // `nb status` never uses it, and it must stay bounded and non-blocking (FR-STATUS-001):
  // a `.nb.json` that is a FIFO would block a plain read, so status does not read it.
  // `nb status` and place-free commands never use `.nb.json`; skipping it keeps them
  // bounded and non-blocking (FR-STATUS-001) even if `.nb.json` is hostile or unreadable.
  const nbJson = cmd === 'status' || PLACE_FREE_COMMANDS.has(cmd) ? {} : readNbJson(dir);
  if (nbJson.warning !== undefined) process.stderr.write(nbJson.warning + '\n');
  setCallMaxChars(nbJson.maxChars);
  setCallNoCreateDir(place?.kind === 'own' ? dir : undefined);
  try {
    // Refuse a typo'd/misplaced flag (e.g. `nb stats --exitcode`) before any
    // parsing consumes it, so it can never degrade silently (issue #267). Scans
    // `head` only — operands after a `--` terminator stay literals (issue #277).
    assertKnownFlags(cmd, head);
    // The commands that take `--reason`/`--note` are exactly those whose own
    // `KNOWN_FLAGS` row lists `--reason` — one source of truth, so a command
    // cannot pass validation yet have the flag stored as text (issue #487).
    // Own-property lookup, as in `assertKnownFlags` (issue #483).
    if (Object.hasOwn(KNOWN_FLAGS, cmd) && KNOWN_FLAGS[cmd].includes('--reason')) {
      // Inside the try so a malformed flag (e.g. `--reason` with no value)
      // becomes a handled exit-1 error, not an uncaught rejection.
      ({ value: reasonArg, rest: args } = extractOption(args, '--reason'));
      ({ value: noteArg, rest: args } = extractOption(args, '--note'));
      // `extractOption` removes only the FIRST occurrence; a repeat would stay in
      // the positional list and be stored as a lesson/description (issue #378).
      for (const flag of ['--reason', '--note']) {
        if (args.includes(flag)) throw new NbError('bad_args', `${flag} given more than once for \`nb ${cmd}\` — pass it once`);
      }
    }
    // `flagArgs` is the flag-eligible region: the command plus the pre-`--`
    // positionals, with the global `--json`/`--reason`/`--note` already removed.
    // The per-command flag parsers below (`--limit`, `--any` on the read
    // commands) run on THIS slice and re-append `operands` afterwards, so a
    // flag-shaped token after `--` (e.g. `nb search -- --limit`) is read as a
    // positional, never consumed as a flag — the same shielding the global parse
    // above gets by running on `head` (issue #277).
    const flagArgs = args;
    // Append the post-`--` literal operands now, after the global flags have been
    // parsed out of `head`, so a flag-shaped operand reaches its positional slot
    // untouched. A no-op when no `--` terminator was present (`operands` is
    // empty), keeping every existing path byte-for-byte unchanged.
    args = args.concat(operands);
    assertOperandCount(cmd, args);
    if (place !== null && place.kind === 'unknown' && !PLACE_REPORTING_COMMANDS.has(cmd)) {
      throw new NbError(
        'place_unknown',
        `could not tell which notebook this project uses (${place.reason}); your lessons are untouched and nothing was read or written. If it persists, set NB_PROJECT_SLUG or NB_DIR (see \`nb place\`).`,
      );
    }
    const refusal = place === null ? null : sharedWriteRefusal(place, [cmd, ...args.slice(1)]);
    if (refusal !== null) throw new NbError('bad_args', refusal);
    // Asked again under the shared notebook's lock (issue #548): `nb place own` creates
    // the project folder while holding that lock, so a write that resolved the shared
    // notebook before it and waited on the lock refuses instead of landing there.
    if (place !== null && place.kind === 'shared') {
      const p = place;
      setCallLockCheck((locked) => {
        if (locked !== p.shared) return;
        const late = sharedWriteRefusal({ ...p, folders: presentFolders(p) }, [cmd, ...args.slice(1)]);
        if (late !== null) throw new NbError('bad_args', late);
      });
    }
    switch (cmd) {
      case 'show': {
        // Resolve EVERY shelf positional from the --json-stripped args so
        // `nb show <a> <b> <c>` reads them all in one process (batch read, issue
        // #286) instead of silently dropping all but the first, and so
        // `nb show --json <shelf>` still works (the flag is never a shelf). `need`
        // still rejects a bare `nb show` with no shelf.
        const shelves = args.slice(1);
        need(shelves[0], 'shelf');
        shelf = shelves[0]; // usage-log field: the first shelf (single-shelf behavior unchanged)
        // Record a show of a shelf with no notebook file as `no-shelf` (issue #480),
        // so `nb stats` does not read it as a browse — even after a later `add` in
        // the same session creates the file. Exit stays 0 (see below).
        if (!notebookExists(dir, shelf)) meta.outcome = 'no-shelf';
        if (json) {
          // One shelf → a lone ShowResult object ({ shelf, description, entries })
          // so an agent reads each entry's id/score/text/key without regex-parsing
          // the human output (backward-compatible with issue #87). Two or more →
          // a per-shelf ShowResult[] in one consistent snapshot (issue #286), each
          // entry carrying its `key` so the caller drops exact cross-shelf dupes
          // itself; nb does no cross-shelf dedup or ordering here. Same per-shelf
          // ordering as `render()`.
          // Warn on stderr about a conflicted shelf (issue #333); the JSON on
          // stdout is unchanged and still valid.
          for (const s of shelves) {
            const { conflict } = readShelf(dir, s);
            if (conflict !== null) process.stderr.write(renderConflict('show', s, conflict));
          }
          const out = shelves.length === 1 ? showJson(dir, shelves[0]) : showJsonMany(dir, shelves);
          process.stdout.write(JSON.stringify(out) + '\n');
        } else {
          // Human mode renders each shelf block in order, blank-line separated for
          // a batch, so `nb show a b` never silently drops `b`. A single shelf is
          // byte-for-byte identical to before.
          shelves.forEach((s, i) => {
            if (i > 0) process.stdout.write('\n');
            // One read for both the description header and the rendered lessons
            // (issue #201): this branch used to read the shelf twice
            // (getDescription then render→readEntries).
            const { metaLines, entries, conflict } = readShelf(dir, s);
            // Warn (stderr only) that the shelf needs a merge resolved (issue
            // #333) — the lessons below still render exactly as stored, stdout
            // unchanged, but the reader is told the file is not clean.
            if (conflict !== null) process.stderr.write(renderConflict('show', s, conflict));
            // Print the one-line description (if any) as a header above the lessons,
            // so a reader sees what the notebook is *for* before its contents.
            const descRaw = getMetaValue(metaLines, DESC_KEY);
            const desc = descRaw === null ? null : stripLineControls(descRaw).trim();
            if (desc) process.stdout.write(`# desc: ${desc}\n`);
            // A shelf that was never created (e.g. a typo) must not read as a real
            // empty notebook — that would mislead (DP-5, issue #166). Say "no
            // notebook" on stderr, matching the empty-state convention `list` and
            // `describe` use, and reserve render()'s "(... is empty)" on stdout for
            // a shelf whose file exists but holds no lessons. Not found is not an
            // error, so exit stays 0 (like `describe`'s read path).
            if (!notebookExists(dir, s)) {
              process.stderr.write(`no notebook for shelf "${s}" — run \`nb list\` to see existing shelves\n`);
            } else {
              process.stdout.write(renderEntries(s, entries) + '\n');
              // Copy-paste vote hint (issue #223): the usage audit found ~1 in 5
              // votes failing on a fuzzy TEXT selector while the id was printed
              // right there. Echo a ready-to-run command with the shelf already
              // filled, so the reflect step votes by id (the stable token above)
              // — and can batch several — instead of by ambiguous substring. It is
              // a `#` comment line (never a lesson, never written to the file) and
              // is suppressed under `--json`, which stays a lone ShowResult object.
              // Only shown when there is something to vote on.
              if (entries.length > 0) {
                process.stdout.write(
                  `# vote by id: nb vote ${s} <id> +1|-1  ·  several at once: nb vote ${s} <id1,id2,…> +1\n`,
                );
              }
            }
          });
        }
        break;
      }
      case 'stale': {
        // Read-only curation aid (issue #240, #223-F3): list the lessons
        // eviction would drop first — lowest score, ties → stalest — so the
        // retrospective can downvote/`rm` the weakest by id. It never writes.
        // Pull out `--limit N` BEFORE positionals (forgiving parse, identical to
        // `search`/`list`): an unparseable value warns on stderr and falls back
        // to the default rather than rejecting, keeping stdout/JSON clean. Parse
        // from the pre-`--` region and re-append `operands` so a flag-shaped
        // operand after `--` is not consumed as the flag (issue #277).
        const { value: limitRaw, rest: staleRest } = extractOption(flagArgs, '--limit');
        if (staleRest.includes('--limit')) {
          throw new NbError('bad_args', `--limit given more than once for \`nb ${cmd}\` — pass it once`);
        }
        const staleArgs = staleRest.concat(operands);
        let limit = STALE_DEFAULT_LIMIT;
        if (limitRaw !== undefined) {
          if (/^\d+$/.test(limitRaw.trim())) {
            limit = Number.parseInt(limitRaw, 10);
          } else {
            warnDefaultedFlag(
              json,
              `nb ${cmd}: unrecognized --limit '${limitRaw}' (use a non-negative integer); showing ${STALE_DEFAULT_LIMIT}\n`,
              { command: cmd, flag: '--limit', value: limitRaw, usedDefault: STALE_DEFAULT_LIMIT },
            );
          }
        }
        shelf = need(staleArgs[1], 'shelf');
        const staleConflict = readShelf(dir, shelf).conflict;
        if (staleConflict !== null) process.stderr.write(renderConflict('stale', shelf, staleConflict));
        const result = staleCandidates(dir, shelf, limit);
        if (json) {
          // Lone StaleResult object on stdout (same contract as `show --json`).
          process.stdout.write(JSON.stringify(result) + '\n');
        } else if (!result.exists) {
          // A never-created shelf must not read as a real empty notebook (DP-5,
          // issue #166) — mirror `show`'s stderr message; not found is exit 0.
          process.stderr.write(`no notebook for shelf "${shelf}" — run \`nb list\` to see existing shelves\n`);
        } else if (result.total === 0) {
          process.stdout.write(`(notebook for shelf "${shelf}" has no lessons to cull)\n`);
        } else {
          process.stdout.write(
            `# stale: cull candidates on "${shelf}" — most disposable first (lowest score, then stalest)\n`,
          );
          for (const e of result.entries) {
            const s = e.score >= 0 ? `+${e.score}` : `${e.score}`;
            process.stdout.write(`${e.id}  [${s}]  ${e.text}\n`);
          }
          // Actionable footer: a ready-to-run downvote/rm with the shelf filled,
          // so the reflect step acts by id (printed above) instead of a fuzzy
          // text selector. Says "N of M" so a truncated list is never mistaken
          // for the whole shelf. A `#` comment line (never a lesson); suppressed
          // under `--json`, which stays a lone StaleResult object.
          process.stdout.write(
            `# showing ${result.entries.length} of ${result.total} · cull by id: nb vote ${shelf} <id> -1  ·  nb rm ${shelf} <id> --reason obsolete\n`,
          );
        }
        break;
      }
      case 'add': {
        shelf = need(args[1], 'shelf');
        // A lesson operand of `-` means "read the lesson from stdin" so a
        // supervising agent that wrote a lesson into a pipe can hand it over
        // without shell-quoting it. We read exactly one line (see
        // `readOneLine`): multi-line input is refused rather than flattened,
        // because `sanitizeLesson` would otherwise collapse the newlines into a
        // single space and silently store a run-together lesson — violating the
        // "one entry = one line" contract. The result still goes through the
        // unchanged `addEntry`, so caps, dedup, and eviction behave identically.
        let lesson = need(args[2], 'lesson');
        if (lesson === '-') lesson = readOneLine(await readStdin());
        const r = await addEntry(dir, shelf, lesson);
        // Record which entry was touched and how it landed BEFORE the output
        // branch below, which can `throw`/`return` on 'too-long' — the finally
        // still logs, so meta must already be set.
        meta.entries = r.id ? [r.id] : [];
        meta.outcome = r.reason === 'added' ? 'accepted' : r.reason === 'duplicate' ? 'dedup-blocked' : r.reason;
        // A too-long add exits non-zero on BOTH paths below (the `--json` branch
        // returns 1, the human branch throws), so record its error class here —
        // before either path — so the shared `finally` logs it (issue #176). An
        // `empty` add is NOT an error (it exits 0), so it gets no class.
        if (r.reason === 'too-long') meta.errorClass = 'too_long';
        if (r.collidedId) meta.collided = r.collidedId;
        // An accepted add that resembled an existing entry records that entry id
        // in the same `collided` column; `outcome` stays `accepted`, so the pair
        // (outcome=accepted ∧ collided≠'') is the measurable near-duplicate /
        // paraphrase-miss signal, distinct from a hard `dedup-blocked`.
        else if (r.nearId) meta.collided = r.nearId;
        recordEvictionUsage(meta, r);
        // `add` has no seeded enum yet (free text only): a `--note` records
        // free text, and a stray `--reason` buckets to `other` so its vocabulary
        // can emerge from mined notes. Set BEFORE the output branch below, which
        // can `throw`/`return` on 'too-long' — the finally still logs meta.
        recordReasonUsage(meta, 'add', reasonArg, noteArg);
        if (json) {
          // One result object on stdout; `too-long` keeps exit 1 (below) while
          // still emitting its `reason`, so a supervisor sees why it failed.
          process.stdout.write(JSON.stringify(r) + '\n');
          if (r.reason === 'too-long') return 1;
        } else if (r.reason === 'duplicate') process.stdout.write(`skipped (exact duplicate already present) — ${plural(r.size, 'line')}\n`);
        else if (r.reason === 'empty') process.stdout.write('skipped (empty lesson)\n');
        else if (r.reason === 'too-long') throw new Error(`lesson too long: ${r.length} chars, ${r.overflow} over the ${maxChars()} limit — trim at least ${r.overflow} and retry as ONE complete line; it was NOT truncated or stored.`);
        else {
          process.stdout.write(`added — ${plural(r.size, 'line')}`);
          if (r.evicted) {
            // A cap decrease trims the shelf all the way down in one call, so
            // report the extra evictions rather than hiding them (issue #306).
            const more = r.evictedAll.length - 1;
            process.stdout.write(
              ` (evicted lowest-scored: [${fmt(r.evicted.score)}] ${r.evicted.text}${more > 0 ? ` +${plural(more, 'more line')}` : ''})`,
            );
          }
          if (agedVisibly(r.decayed)) process.stdout.write(` (aged stalest −1 → [${fmt(r.decayed.score)}] ${r.decayed.text})`);
          process.stdout.write('\n');
          // Non-blocking near-duplicate advisory: the lesson WAS stored (stdout
          // above), and this hint goes to stderr so stdout stays pipe-clean. It
          // surfaces the resembling lesson at the moment of re-derivation, so the
          // agent can consolidate if it is the same lesson reworded.
          if (r.nearId && r.nearEvicted) {
            // The resembling lesson is the one this add just evicted, so it is no
            // longer on the shelf: a `nb merge` naming it would fail (issue #451).
            process.stderr.write(`note: resembles a lesson this add evicted: "${r.nearText}"\n`);
          } else if (r.nearId) {
            process.stderr.write(
              `note: resembles ${r.nearId} "${r.nearText}" — if that is the same lesson reworded, ` +
                `consolidate with: nb merge ${shelf} ${r.nearId} ${r.id} "<combined>"\n`,
            );
          }
          // Non-blocking new-shelf advisory (issue #354): the one outcome of
          // `add` the agent is not otherwise told about. stderr, so stdout stays
          // pipe-clean; the exit code is unchanged.
          if (r.created) writeCreatedNote(shelf, r.similarShelves ?? [], r.id, true);
        }
        break;
      }
      case 'vote': {
        shelf = need(args[1], 'shelf');
        const selector = need(args[2], 'id|query');
        const rawDelta = args[3];
        if (rawDelta == null || rawDelta === '') {
          // Catch the common shelf-less invocation (`nb vote <id> +1`) without
          // guessing a shelf across notebooks: point callers at the full usage.
          const hint = args.length === 3 && /^[0-9a-f]{6}$/i.test(shelf) && tryParseDelta(selector) !== null
            ? ` ("${shelf}" looks like an entry id; <shelf> must come first)`
            : '';
          throw new NbError('bad_args', `missing <+1|-1> argument${hint} — ${VOTE_USAGE}`);
        }
        const delta = parseDelta(rawDelta);
        requireExistingShelf(dir, shelf);
        // Batch form: a comma-separated list of ≥2 BARE HEX ids votes them all
        // with one delta, one lock, one write — the end-of-session retro
        // promoting several lessons at once (N calls → 1). It is id-only on
        // purpose: a single token, or any comma-part that is not a bare hex id,
        // stays a single (possibly text) selector, so `nb vote s "build, then
        // test" +1` still resolves as one substring and the old behavior is
        // untouched.
        const ids = parseVoteIdList(selector);
        if (ids) {
          const sign = delta > 0 ? '+1' : '-1';
          const results = await voteMany(dir, shelf, ids, delta);
          const landed = results.filter((r) => r.id !== undefined);
          const failed = results.filter((r) => r.error !== undefined);
          if (json) {
            process.stdout.write(JSON.stringify(results) + '\n');
          } else {
            for (const r of landed) process.stdout.write(`${sign} → [${fmt(r.score as number)}] ${r.text}\n`);
            // Failures go to stderr so stdout stays a clean list of the votes
            // that landed; the first line of each selector's error is enough.
            for (const r of failed) {
              process.stderr.write(`✗ ${r.selector}: ${(r.error as string).split('\n')[0]}\n`);
            }
          }
          if (landed.length === 0) {
            // Nothing landed — surface it as an error (non-zero, logged as err)
            // like a single failed vote, so a wholly-wrong batch is not silent.
            // CRUCIAL: leave meta.outcome/entries BLANK here. `stats()` keys vote
            // engagement on `outcome` alone (not the ok flag), so stamping
            // 'up'/'down' on a row where no vote landed would mark the session
            // "engaged", count a phantom upvote, and suppress the zero-engagement
            // diagnosis — exactly the single-vote failure path's blank-outcome
            // behavior must be matched. So outcome/entries are set only below.
            meta.errorClass = 'no_match';
            return 1;
          }
          // At least one vote landed → best-effort success (exit 0). Record the
          // touched ids and outcome ONLY now (a no-match above logs neither), so
          // the usage row mirrors the single-vote success path.
          meta.entries = landed.map((r) => r.id as string);
          meta.outcome = delta > 0 ? 'up' : 'down';
          // A ≥1-landed batch still exits 0, but any stale ids it skipped are real
          // selector misses the err-rate table (keyed on ok=false) can't see.
          // Record the count so `nb stats` folds them into the vote error-cause
          // readout instead of laundering them out (issue #310). It is a dedicated
          // miss counter, NOT errorClass, so the partial success keeps exit 0.
          if (failed.length > 0) meta.misses = failed.length;
          // Any per-id failures were already reported on stderr above.
          break;
        }
        const r = await vote(dir, shelf, selector, delta);
        meta.entries = [entryId(r.text)];
        meta.outcome = delta > 0 ? 'up' : 'down';
        if (json) process.stdout.write(JSON.stringify(r) + '\n');
        else process.stdout.write(`${delta > 0 ? '+1' : '-1'} → [${fmt(r.score)}] ${r.text}\n`);
        break;
      }
      case 'merge': {
        shelf = need(args[1], 'shelf');
        const a = need(args[2], 'idA');
        const b = need(args[3], 'idB');
        const merged = need(args[4], 'merged lesson');
        const r = await merge(dir, shelf, a, b, merged);
        meta.entries = [...(r.sources ?? []), ...(r.id ? [r.id] : [])];
        meta.outcome = 'merged';
        recordEvictionUsage(meta, r);
        // Reason lives in the usage log only (merge enum: duplicate · other).
        recordReasonUsage(meta, 'merge', reasonArg, noteArg);
        if (json) process.stdout.write(JSON.stringify(r) + '\n');
        else {
          process.stdout.write(`merged two entries into one — ${plural(r.size, 'line')}`);
          if (r.evicted) {
            // A cap decrease trims the shelf all the way down in one call, so
            // report the extra evictions rather than hiding them (issue #306).
            const more = r.evictedAll.length - 1;
            process.stdout.write(
              ` (evicted lowest-scored: [${fmt(r.evicted.score)}] ${r.evicted.text}${more > 0 ? ` +${plural(more, 'more line')}` : ''})`,
            );
          }
          if (agedVisibly(r.decayed)) process.stdout.write(` (aged stalest −1 → [${fmt(r.decayed.score)}] ${r.decayed.text})`);
          // A third lesson identical to the merged text was dropped; say so, with
          // the score it held (the merged entry does not inherit it — issue #454).
          for (const a of r.absorbed) {
            process.stdout.write(` (also absorbed [${fmt(a.score)}] ${a.text}, identical to the merged lesson)`);
          }
          process.stdout.write('\n');
        }
        break;
      }
      case 'split': {
        shelf = need(args[1], 'shelf');
        const selector = need(args[2], 'id|query');
        const lessonA = need(args[3], 'lessonA');
        const lessonB = need(args[4], 'lessonB');
        requireExistingShelf(dir, shelf);
        const r = await split(dir, shelf, selector, lessonA, lessonB);
        // Log the source + both produced ids, the outcome, and the reason/note —
        // the reason lives in the usage log only, never in the notebook.
        meta.entries = [r.source, ...r.ids];
        meta.outcome = 'split';
        recordEvictionUsage(meta, r);
        recordReasonUsage(meta, 'split', reasonArg, noteArg);
        if (json) process.stdout.write(JSON.stringify(r) + '\n');
        else {
          process.stdout.write(`split one entry into two — ${plural(r.size, 'line')}`);
          if (r.evicted) {
            // A cap decrease trims the shelf all the way down in one call, so
            // report the extra evictions rather than hiding them (issue #306).
            const more = r.evictedAll.length - 1;
            process.stdout.write(
              ` (evicted lowest-scored: [${fmt(r.evicted.score)}] ${r.evicted.text}${more > 0 ? ` +${plural(more, 'more line')}` : ''})`,
            );
          }
          if (agedVisibly(r.decayed)) process.stdout.write(` (aged stalest −1 → [${fmt(r.decayed.score)}] ${r.decayed.text})`);
          process.stdout.write('\n');
        }
        break;
      }
      case 'rm': {
        shelf = need(args[1], 'shelf');
        const selector = need(args[2], 'id|query');
        requireExistingShelf(dir, shelf);
        const r = await remove(dir, shelf, selector);
        meta.entries = [entryId(r.text)];
        meta.outcome = 'removed';
        // Reason lives in the usage log only (rm enum: wrong · obsolete · other).
        recordReasonUsage(meta, 'rm', reasonArg, noteArg);
        if (json) process.stdout.write(JSON.stringify(r) + '\n');
        else process.stdout.write(`removed — [${fmt(r.score)}] ${r.text}\n`);
        break;
      }
      case 'move': {
        const from = need(args[1], 'from-shelf');
        const to = need(args[2], 'to-shelf');
        const selector = need(args[3], 'id|query');
        // Usage log: attribute the call to the SOURCE shelf (the one the entry
        // leaves); the moved id is in `meta.entries`, so a reader sees which
        // lesson relocated even though the op spans two shelves.
        shelf = from;
        // Only the SOURCE is guarded: `move` auto-creates the target like `add`,
        // so a never-created target is intentional, but a never-created source is
        // the same typo the core would mislabel "is empty" (issue #200).
        requireExistingShelf(dir, from);
        const r = await move(dir, from, to, selector);
        meta.entries = [r.id];
        meta.outcome = r.reason === 'moved' ? 'moved' : 'move-blocked';
        if (r.collidedId) meta.collided = r.collidedId;
        recordEvictionUsage(meta, r);
        // Reason lives in the usage log only (move enum: consolidate · other).
        recordReasonUsage(meta, 'move', reasonArg, noteArg);
        if (json) process.stdout.write(JSON.stringify(r) + '\n');
        else if (r.reason === 'duplicate') {
          process.stdout.write(
            `skipped (a near-duplicate already lives in "${to}") — "${from}" unchanged, "${to}" still ${plural(r.toSize, 'line')}\n`,
          );
        } else {
          process.stdout.write(
            `moved [${fmt(r.score)}] ${r.text} — "${from}" now ${plural(r.fromSize, 'line')}, "${to}" now ${plural(r.toSize, 'line')}`,
          );
          if (r.evicted) {
            const more = r.evictedAll.length - 1;
            process.stdout.write(
              ` (evicted lowest-scored from "${to}": [${fmt(r.evicted.score)}] ${r.evicted.text}${more > 0 ? ` +${plural(more, 'more line')}` : ''})`,
            );
          }
          if (agedVisibly(r.decayed)) process.stdout.write(` (aged stalest in "${to}" −1 → [${fmt(r.decayed.score)}] ${r.decayed.text})`);
          process.stdout.write('\n');
        }
        if (r.created) writeCreatedNote(to, r.similarShelves ?? [], r.id, true);
        break;
      }
      case 'describe': {
        shelf = need(args[1], 'shelf');
        // With a text operand → set the description; without one → print the
        // current description. Use `args` (the `--json` flag already stripped),
        // so `nb describe <shelf> --json` reads rather than setting the
        // description to the literal "--json". An empty string is still a
        // *present* operand (clears the description), so we branch on presence
        // (args.length), not on emptiness.
        if (args.length > 2) {
          // A text operand of `-` means "read the description from stdin" — the
          // same escape hatch `add -` offers (issue #38), so a supervising agent
          // can pipe a long or punctuation-heavy description without
          // shell-quoting it. Read exactly one line via `readOneLine`
          // (multi-line input is refused, not flattened), identical to `add -`.
          // `-` is distinct from the present-but-empty operand `""`, which still
          // clears — so we only reach stdin when the operand is literally `-`.
          let text = args[2]!;
          if (text === '-') text = readOneLine(await readStdin());
          const r = await setDescription(dir, shelf, text);
          meta.outcome = r.desc === null ? 'desc-cleared' : 'described';
          // `--reason`/`--note` are stripped above (so they can't be mistaken
          // for the description text); record them in the usage log, never in
          // the notebook — `describe` has no seeded enum, so a stray code
          // buckets to `other` with its text kept in the note (like `add`).
          recordReasonUsage(meta, 'describe', reasonArg, noteArg);
          if (json) process.stdout.write(JSON.stringify(r) + '\n');
          else if (r.desc === null) process.stdout.write(`description cleared for shelf "${shelf}"\n`);
          else process.stdout.write(`description set for shelf "${shelf}": ${r.desc}\n`);
          if (r.created) writeCreatedNote(shelf, r.similarShelves ?? []);
        } else {
          const descRaw = getDescription(dir, shelf);
          const desc = descRaw === null ? null : stripLineControls(descRaw).trim();
          if (json) process.stdout.write(JSON.stringify({ role: shelf, shelf, desc, set: false }) + '\n');
          else if (desc) process.stdout.write(desc + '\n');
          else process.stderr.write(`no description set for shelf "${shelf}" — set one with \`nb describe ${shelf} "<text>"\`\n`);
        }
        break;
      }
      case 'search': {
        // The demoted keyword fallback (issue #82). Spans notebooks, so the usage-log shelf column
        // stays `-` (like `list`). `--json` is already stripped; pull out the
        // boolean `--any` (OR instead of AND), leaving the query at args[1] and an
        // optional positional name prefix at args[2]. Parse flags from `flagArgs`
        // (the pre-`--` region) and re-append `operands`, so a query/prefix that is
        // literally `--any`/`--limit` after `--` stays a positional (issue #277).
        const any = flagArgs.includes('--any');
        const withoutAny = any ? flagArgs.filter((a) => a !== '--any') : flagArgs;
        // Pull out `--limit N` BEFORE reading positionals, so its value token is
        // never mistaken for the name prefix. Forgiving parse, identical to
        // `list`: an unparseable value warns on stderr (stdout/JSON stays clean)
        // and falls back to the default rather than rejecting.
        const { value: limitRaw, rest } = extractOption(withoutAny, '--limit');
        if (rest.includes('--limit')) {
          throw new NbError('bad_args', `--limit given more than once for \`nb ${cmd}\` — pass it once`);
        }
        const searchArgs = rest.concat(operands);
        let limit = SEARCH_DEFAULT_LIMIT;
        if (limitRaw !== undefined) {
          if (/^\d+$/.test(limitRaw.trim())) {
            limit = Number.parseInt(limitRaw, 10);
          } else {
            warnDefaultedFlag(
              json,
              `nb ${cmd}: unrecognized --limit '${limitRaw}' (use a non-negative integer); showing ${SEARCH_DEFAULT_LIMIT}\n`,
              { command: cmd, flag: '--limit', value: limitRaw, usedDefault: SEARCH_DEFAULT_LIMIT },
            );
          }
        }
        assertOperandCount('search', searchArgs, SEARCH_MAX_ARGS);
        const query = need(searchArgs[1], 'query');
        const prefix = searchArgs[2]; // optional positional prefix (undefined → all notebooks)
        // A prefix that no shelf name starts with scans nothing, which is not a coverage
        // gap (issue #402): usually the caller dropped the quotes around a multi-word
        // query. Detect it here so it is logged as `no-shelf`, not `no-match`.
        const noShelf =
          prefix !== undefined && !listShelves(dir).some((r) => r.startsWith(prefix));
        const result = search(dir, query, { prefix, any, limit });
        // Log the search so the `failed-search → add` gap-sensor can read it back:
        // outcome `match`/`no-match` plus the query in `note` (no new log column).
        // A no-match is NOT an error — the command succeeded, it just found
        // nothing (exit 0, like a dedup-blocked add), so `ok` is set below. A query
        // with no searchable terms (e.g. all whitespace) is logged as `no-terms`,
        // NOT `no-match`, so an empty query can never masquerade as a coverage gap
        // (the `failed-search` signal keys on `no-match`) — DP-5, never mislead.
        // `result.total` is the FULL pre-`limit` match count, so `--limit` (even
        // `0`) never flips a real match into a `no-match` coverage gap (issue #186).
        // A no-match that exists only because a shelf was skipped is NOT a
        // coverage gap (issue #332): a skipped shelf may hold the hit, so log it
        // as `skipped` (never `no-match`, which the `failed-search` signal keys
        // on) rather than prompting a spurious `nb add`. A real match still logs
        // `match`; an empty query still logs `no-terms`.
        meta.outcome =
          result.terms.length === 0
            ? 'no-terms'
            : result.total > 0
              ? 'match'
              : result.skipped.length > 0
                ? 'skipped'
                : noShelf
                  ? 'no-shelf'
                  : 'no-match';
        meta.note = query;
        // Record WHICH entry ids this search surfaced (issue #114 — surfacing
        // provenance). Reuses the existing `entries` column (no new column), so a
        // later upvote on one of these ids in the same session reads back as a
        // PULL (the agent reached it by search), distinguishing it from a PUSH
        // (arrived unbidden) for the serendipity metric. A `no-match` has no hits,
        // so `entries` stays empty and the `failed-search → add` gap-sensor is
        // untouched. The loop anomaly detector deliberately keeps treating a
        // `search` as entry-less (see `stats()`), so this does not change it.
        // `surfacedIds` is the FULL pre-`limit` set, so the provenance (and the
        // serendipity proxy that joins on it) stays independent of `--limit`.
        meta.entries = result.surfacedIds;
        if (json) {
          // Keep healthy `--json` output byte-identical: the additive `skipped`
          // field (issue #332) is emitted only when a shelf was actually skipped.
          process.stdout.write(
            JSON.stringify(
              result.skipped.length > 0 || result.conflicts.length > 0
                ? result
                : { terms: result.terms, groups: result.groups, total: result.total, surfacedIds: result.surfacedIds },
            ) + '\n',
          );
          // Same stderr warning as the text path (issue #333); stdout stays JSON.
          process.stderr.write(renderConflicts('search', result.conflicts));
        } else {
          const { out, err } = renderSearch(query, any, result, prefix, noShelf);
          if (out) process.stdout.write(out);
          if (err) process.stderr.write(err);
        }
        break;
      }
      case 'stats': {
        // Flags come from the `--`-aware `flagArgs` (global `--json` already
        // stripped), so tokens after the terminator are never read as flags
        // (issue #302). Post-`--` operands stay eligible as the shelf positional.
        const rest = flagArgs.slice(1);
        // Opt-in health gate (#129): with --exit-code, a window holding >=1
        // anomaly exits non-zero (3 — distinct from 1=handled error /
        // 2=unknown command) so `nb stats --exit-code >/dev/null || alert` is a
        // drop-in cron/CI check. Without the flag the command always exits 0,
        // exactly as before (no breaking change). `--exit-code` starts with
        // `--`, so it is never mistaken for the shelf positional below, and it
        // takes no value, so it never shifts the `--since` value index.
        const wantExitCode = rest.includes('--exit-code');
        const sinceIdx = rest.indexOf('--since');
        if (sinceIdx >= 0 && rest.indexOf('--since', sinceIdx + 1) >= 0) {
          throw new NbError('bad_args', '--since given more than once for `nb stats` — pass it once');
        }
        const sinceVal = sinceIdx >= 0 ? rest[sinceIdx + 1] : undefined;
        // Share `nb add`'s refusal to silently mislead: a mistyped --since
        // otherwise falls back to 7d while the user believes they filtered.
        // Warn (naming the accepted format and window used), then proceed with
        // the default rather than reject — the least-surprising, forgiving path.
        if (sinceIdx >= 0 && !isValidWindow(sinceVal)) {
          warnDefaultedFlag(
            json,
            `nb stats: unrecognized --since '${sinceVal ?? ''}' (use Nd/Nh/Nm); showing 7d\n`,
            { command: 'stats', flag: '--since', value: sinceVal ?? '', usedDefault: '7d' },
          );
        }
        const windowMs = sinceIdx >= 0 ? parseWindowMs(sinceVal) : undefined;
        const maybeShelf =
          rest.find((a, i) => !a.startsWith('--') && (sinceIdx < 0 || i !== sinceIdx + 1)) ??
          operands.find((a) => !a.startsWith('--'));
        shelf = maybeShelf ?? '-';
        // Compute the report once: both the --json dump and the human render
        // consume it, and the --exit-code gate reads its anomaly count.
        const rep = stats(dir, { shelf: maybeShelf, windowMs });
        // A shelf operand that names a shelf never created is almost always a
        // typo, yet `stats` (unlike the mutations, #200, and `show`, #166) never
        // validated it — a misspelling produced a plausible, empty report that
        // reads exactly like a real shelf gone silent, a wrong conclusion in a
        // command whose job is to surface unused shelves (issue #341). Keep the
        // exit code and stdout byte-identical (this is advisory only) and print
        // one stderr note. "No rows for this shelf" must ignore the rows `stats`
        // itself logs (the shared `finally` records every call under the operand
        // as its shelf), or the note would fire only on the first run and a
        // repeat of the same typo would go quiet. So count only non-`stats`
        // commands: a retired shelf with real history (add/vote/...) has such rows
        // and is never flagged.
        // An unsafe shelf name makes `notebookExists` throw; skip the note so the
        // advisory check can't turn a tolerated bad operand into a new error.
        if (maybeShelf && !rep.perCommand.some((c) => c.command !== 'stats' && c.calls > 0)) {
          let exists = true;
          try {
            exists = notebookExists(dir, maybeShelf);
          } catch {
            // unsafe shelf name — leave stats' existing forgiving behavior alone
          }
          if (!exists) {
            const near = closestShelf(maybeShelf, listShelves(dir));
            const hint = near ? ` — did you mean "${near}"?` : '';
            process.stderr.write(`nb stats: no shelf named "${maybeShelf}"${hint}\n`);
          }
        }
        // `--json` emits the raw StatsReport (stable, machine-readable) so a
        // supervising agent can act on a loop/went-silent/high-error-rate
        // anomaly without regex-parsing the human table. The --since warning
        // above stays on stderr, keeping stdout pure JSON.
        if (json) {
          process.stdout.write(JSON.stringify(rep) + '\n');
        } else {
          process.stdout.write(renderStats(rep, maybeShelf) + '\n');
        }
        // Report any shelf the inventory skipped (issue #332) on stderr, so the
        // health scan still succeeds but never hides why a shelf is missing.
        const statsSkip = renderSkipped('stats', rep.skipped);
        if (statsSkip) process.stderr.write(statsSkip);
        // Warn about any shelf holding a merge conflict (issue #333), same rule.
        process.stderr.write(renderConflicts('stats', rep.conflicts));
        // The command itself succeeded (stats read cleanly); the usage log must
        // record that, so set `ok` before the opt-in anomaly exit returns early.
        ok = true;
        if (wantExitCode && rep.anomalies.length > 0) return 3;
        break;
      }
      case 'doctor': {
        // Strictly read-only (issue #338): no lock, no shelf write; the shared
        // `finally` still appends its one standard usage row (shelf column `-`).
        // Like `stats --exit-code`, the gate is opt-in: without the flag the
        // command exits 0 even with findings.
        const rep = doctor(dir);
        if (json) process.stdout.write(JSON.stringify({ schemaVersion: rep.schemaVersion, shelves: rep.shelves, findings: rep.findings }) + '\n');
        else process.stdout.write(renderDoctor(rep, dir) + '\n');
        ok = true;
        if (flagArgs.slice(1).includes('--exit-code') && rep.findings.length > 0) return 3;
        break;
      }
      case 'path': {
        // Read-only on notebook state (like `show`/`stats`, it still appends one
        // usage row via the shared `finally`): expose the file layout the
        // plain-text promise relies on, so nobody has to hard-code
        // `$NB_DIR | ~/.agent-notebook/notebooks/<shelf>.md`. Output is a BARE path
        // (no decoration) so it pipes into `cat`/`$(...)`.
        //
        // Read from `args` (the `--json` flag already stripped upstream), NOT the
        // raw `argv` — otherwise `nb path --json` is silently taken as a shelf
        // *named* `--json` and prints `<dir>/--json.md` (issue #185).
        const maybeShelf = args[1];
        // The resolved FILE this invocation points at, or null when it resolves to
        // the notebooks dir itself (the no-shelf case). `dir` is always the
        // notebooks dir; `shelfName` is the shelf, or null when none.
        let file: string | null = null;
        let shelfName: string | null = null;
        if (maybeShelf === '--usage') {
          // `--usage` resolves the internal usage-log path (issue #169) so a
          // supervisor can tail/rotate/back-up it without hard-coding
          // `.nb-usage.log`. A `--`-prefixed flag can never be a shelf name
          // (assertSafeShelf rejects it), so it can't collide with the branch
          // below. Still a bare path (no decoration), so it pipes into tail/$(...).
          file = usageFile(dir);
        } else if (maybeShelf == null || maybeShelf === '') {
          // No shelf — resolves to the notebooks dir itself (file stays null).
        } else {
          shelf = maybeShelf;
          shelfName = maybeShelf;
          assertSafeShelf(shelf); // reuse the existing escape-proof shelf check
          file = join(dir, `${shelf}.md`);
        }
        if (json) {
          // Mirror `describe --json` / `list --json`: one object on stdout so a
          // supervisor can read the notebooks dir (and resolved file) as stable
          // fields instead of special-casing `path`, the one read command that
          // used to emit only a bare string (issue #185).
          process.stdout.write(JSON.stringify({ dir, shelf: shelfName, path: file }) + '\n');
        } else {
          // Bare path, byte-for-byte unchanged: the resolved file, or the dir.
          process.stdout.write((file ?? dir) + '\n');
        }
        break;
      }
      case 'config': {
        // Read-only introspection (issue #188): print every effective, post-clamp
        // tunable as `name=value`, each read from the SAME live getter the hot
        // path uses, so an operator never has to re-derive a value by hand from
        // the env var + its default + its clamp. Then a string env section (issue
        // #312) surfaces the three behavior-critical NB_* vars — NB_DIR,
        // NB_SESSION, NB_ASCII — that the numeric table structurally can't hold
        // but that most often explain a misbehaving deployment. Scoped to
        // CONFIGURATION (the knobs), deliberately distinct from `nb stats`
        // (usage/anomalies/engagement). The shared `finally` appends its one usage
        // row; the shelf column stays `-` because the command reads global config,
        // not a shelf.
        const rows = effectiveConfig();
        const envRows = environmentRows();
        const unknown = unknownEnvVars();
        // Per-repository on/off state (issue #514), resolved for the working directory.
        const enabledState = resolveEnabled();
        // The user's message files (issue #539): described only when `messages/` exists or the
        // home folder is not absolute; the project name is asked only then.
        const messages = messagesReport({
          home: homedir(),
          nbDir: sharedDir,
          project: () => {
            const st = place?.project ?? projectOfCall(process.env, currentDir(), resolveProject);
            return { ...messageProjectName(st, isWindowsDeviceName), fills: st.name };
          },
          extra: () => {
            const x = extraPromptStatus(process.env);
            let real: string | null = null;
            if (x.set) {
              try {
                real = realpathSync(x.path);
              } catch {
                // unreadable: nothing to compare
              }
            }
            return { ...x, real };
          },
        });
        if (json) {
          // One object keyed by tunable name; each carries the effective value,
          // its source (env/default/derived), and the env var that overrides it,
          // so a supervisor can branch on the live value without regex-parsing
          // the human lines. The value is always the post-clamp effective value.
          // Issue #336 adds two ADDITIVE fields: `status` (honored/clamped/
          // ignored/how the env value was resolved — `null` when the var is unset)
          // and `rawValue` (the raw env string, `null` when unset), so a consumer
          // can tell an in-force override from one that was rewritten or dropped.
          const obj: Record<string, { value: number; source: ConfigSource; env: string | null; status: ConfigStatus | null; rawValue: string | null }> = {};
          for (const r of rows) {
            obj[r.name] = { value: r.value, source: r.source ?? configSource(r.env), env: r.env, status: r.status, rawValue: r.rawValue };
          }
          // The string env vars live under a dedicated `environment` key, keyed by
          // the var name, so the 14 numeric rows keep their exact shape and keys —
          // the --json contract stays backward-compatible (a NEW section, not a
          // changed type on an existing row; issue #312). Issue #336 adds a second
          // new top-level `unrecognized` array (informational only) alongside it.
          const environment: Record<string, { value: string; source: ConfigSource }> = {};
          for (const r of envRows) environment[r.name] = { value: r.value, source: configSource(r.name) };
          const unrecognized = unknown.map((u) => ({ name: u.name, suggestion: u.suggestion ?? null }));
          // Issue #514 adds a third top-level key, `enabled`, with the on/off state
          // for this directory and the input that decided it.
          const enabled = {
            value: stateWord(enabledState),
            source: enabledState.source,
            origin: enabledState.origin,
            warning: enabledState.warning,
          };
          const layout = layoutJson(layoutOf(place!));
          process.stdout.write(JSON.stringify({ ...obj, environment, enabled, unrecognized, ...(messages ? { messages: messages.json } : {}), ...(layout ? { layout } : {}) }) + '\n');
        } else {
          const { out } = renderConfig(rows, envRows, unknown, enabledState, messages, layoutLine(layoutOf(place!)));
          process.stdout.write(out);
        }
        break;
      }
      case 'enabled': {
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
          if (!why && st.warning !== null) process.stderr.write(`nb enabled: warning: ${st.warning}\n`);
        }
        break;
      }
      case 'project': {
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
        break;
      }
      case 'place': {
        // Where this directory's lessons live (issue #548). `nb place` is read-only and
        // exits 0 in every runtime state, `unknown` included (FR-PLACE-002); `nb place
        // own` and `nb place shared` move the project's shelves (FR-PLACE-003). The
        // usage row goes to the shared notebook unless the place is an existing own folder.
        const action = args[1];
        if (action === 'default') {
          await placeDefault(place!, args[2], args[3], json, meta);
          break;
        }
        if (action !== undefined && action !== 'own' && action !== 'shared') {
          throw new NbError('bad_args', `unknown action "${action}" for \`nb place\` (use \`nb place\`, \`nb place own\`, \`nb place shared\` or \`nb place default\`)`);
        }
        const extraOperand = args.slice(2)[0];
        if (extraOperand !== undefined) throw new NbError('bad_args', `unexpected extra argument "${extraOperand}" for \`nb place\``);
        const p = place!;
        if (action === undefined) {
          const layout = layoutOf(p);
          if (json) process.stdout.write(JSON.stringify(placeJson(p, layout)) + '\n');
          else process.stdout.write(renderPlace(p, layout));
          break;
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
          const old = st!.oldName === '' ? [] : allShelves(p.shared).filter((x) => x.endsWith(`@${st!.oldName}`));
          if (json) {
            process.stdout.write(JSON.stringify({ kind: 'own', dir: r.dir, created: r.created, moved: r.moved, kept: r.kept, lessons: r.lessons, unversioned }) + '\n');
          } else {
            process.stdout.write(renderMove('own', r, st!.name, unversioned, old.length, st!.oldName));
          }
        } else if (p.kind !== 'own' && !hasUnfinished(p, st) && !(await ownFolderAppeared(p, st))) {
          // Nothing to move back: this directory does not use an own notebook.
          meta.outcome = 'shared';
          if (json) process.stdout.write(JSON.stringify({ kind: 'shared', dir: p.shared, moved: [], renamed: [], kept: [], lessons: 0, removed: false }) + '\n');
          else process.stdout.write(`shared: ${stripControlChars(p.shared)}\n  this directory does not use an own notebook (${stripControlChars(p.reason)}); nothing to move.\n`);
        } else {
          // In an own notebook, or where an earlier `nb place shared` stopped halfway (its
          // folder renamed away, so the project already resolves to the shared notebook).
          const own = p.kind === 'own' ? p.dir! : join(p.projectsDir, st!.name);
          // What stops the move is decided under both locks, before anything moves
          // (issue #551), so each refusal below means nothing changed.
          const r = await placeShared(p.shared, own, st!.name, { whenLocked: () => markSeen(p.projectsDir, st) });
          const b = r.blocked;
          if (b !== undefined && b.foreign.length > 0) {
            throw new NbError(
              'bad_args',
              `${own} holds files that are not lessons (${b.foreign.map(escapeDiskName).join(', ')}); move or remove them first. Nothing changed.`,
            );
          }
          if (b !== undefined && b.clashes.length > 0) {
            throw new NbError(
              'bad_args',
              `${[...new Set(b.clashes)].join(', ')} would clash in the shared notebook (a shelf there already has the name, or two shelves of this project would arrive under it: a shelf without @<project> comes back as <x>@<project>); rename one first (\`nb move\` within one notebook). Nothing changed.`,
            );
          }
          if (r.gone === true && r.moved.length === 0 && r.resumed.length === 0 && r.left === undefined) {
            meta.outcome = 'shared';
            if (json) process.stdout.write(JSON.stringify({ kind: 'shared', dir: p.shared, moved: [], renamed: [], kept: [], lessons: 0, removed: false }) + '\n');
            else process.stdout.write(`shared: ${stripControlChars(p.shared)}\n  nothing to move: this project already uses the shared notebook.\n`);
            break;
          }
          // Done when this run's folder is removed, or (the folder already gone) when every
          // unfinished move it found is finished.
          const done = r.left === undefined && (r.removed || r.gone === true);
          meta.outcome = done ? 'shared' : 'shared-partial';
          meta.entries = r.moved.slice(0, 20);
          if (json) {
            process.stdout.write(JSON.stringify({ kind: 'shared', dir: p.shared, moved: r.moved, renamed: r.renamed, kept: r.kept, lessons: r.lessons, removed: done }) + '\n');
          } else {
            process.stdout.write(renderMove('shared', r, st!.name, false, 0, ''));
            for (const x of r.renamed) process.stdout.write(`  renamed ${x.from} to ${x.to}, so it stays this project's\n`);
            for (const d of r.resumed) process.stdout.write(`  finished a move an earlier \`nb place shared\` left halfway (${escapeDiskName(d)})\n`);
          }
          if (!done) {
            const where = escapeDiskName(r.left ?? own);
            // A name already taken in the shared notebook needs the user: say how to free it.
            const taken = r.kept.filter((k) => k.why === 'a shelf of that name is already there').map((k) => sharedName(k.shelf, st!.name));
            const free = taken.length === 0 ? '' : ` First free ${taken.join(', ')} in the shared notebook: move its lessons to another shelf (\`nb move ${taken[0]} <other shelf> <id>\`, one lesson at a time) or remove the file.`;
            throw new Error(
              r.kept.length > 0
                ? `${r.kept.length} shelf(s) could not be moved (listed above) and stay in ${where}; nothing is lost. Do not delete that folder; run \`nb place shared\` again to finish.${free}`
                : `${where} could not be removed; nothing is lost. Do not delete that folder; run \`nb place shared\` again to finish.`,
            );
          }
        }
        break;
      }
      case 'brief': {
        // What an assistant sees at the start of a session (issue #538,
        // FR-BRIEF-001..003). Harness-blind; exit 0 in every runtime state.
        meta.version = pkgVersion(); // the record that a hook ran (issue #558, FR-HEARTBEAT-001)
        let rest = flagArgs;
        let maxRaw: string | undefined;
        let sessionRaw: string | undefined;
        let hook: string | undefined;
        ({ value: maxRaw, rest } = extractOption(rest, '--max-chars'));
        ({ value: sessionRaw, rest } = extractOption(rest, '--session'));
        ({ value: hook, rest } = extractOption(rest, '--hook'));
        for (const flag of ['--max-chars', '--session', '--hook']) {
          if (rest.includes(flag)) throw new NbError('bad_args', `${flag} given more than once for \`nb brief\` — pass it once`);
        }
        // `--welcome` (issue #560): the plugin's adapter adds it on a fresh start only; it lets the
        // set-up note be printed. Without it the output is what it always was.
        const welcome = rest.includes('--welcome');
        if (rest.indexOf('--welcome') !== rest.lastIndexOf('--welcome')) throw new NbError('bad_args', '--welcome given more than once for `nb brief` — pass it once');
        rest = rest.filter((a) => a !== '--welcome');
        const extraOperand = rest.slice(1).concat(operands)[0];
        if (extraOperand !== undefined) throw new NbError('bad_args', `unexpected extra argument "${extraOperand}" for \`nb brief\``);
        let maxChars = BRIEF_MAX_CHARS_DEFAULT;
        if (maxRaw !== undefined) {
          if (/^\d+$/.test(maxRaw.trim())) maxChars = Number.parseInt(maxRaw, 10);
          else
            warnDefaultedFlag(
              json,
              `nb brief: unrecognized --max-chars '${maxRaw}' (use a non-negative integer); using ${BRIEF_MAX_CHARS_DEFAULT}\n`,
              { command: cmd, flag: '--max-chars', value: maxRaw, usedDefault: BRIEF_MAX_CHARS_DEFAULT },
            );
        }
        const plan = startPlan(place!, welcome, sessionRaw, maxChars, { enabled: memoEnabled, project: memoProject });
        const r = brief({
          dir,
          cwd: currentDir(),
          maxChars,
          nbDir: sharedDir,
          isDeviceName: isWindowsDeviceName,
          enabled: memoEnabled,
          project: memoProject,
          ...briefPlace(place),
          ...(plan.group ? { layoutGroup: true } : {}),
          ...(plan.note !== null ? { note: setupNoteText(plan.note.kind, plan.note.name) } : {}),
        });
        if (r.err) process.stderr.write(r.err);
        meta.outcome = r.outcome;
        if (sessionRaw !== undefined) meta.session = cleanSessionId(sessionRaw);
        if (hook !== undefined) {
          meta.note = cleanHookLabel(hook);
          meta.project = hookProjectKey(currentDir(), place?.project ?? null, memoProject);
        }
        process.stdout.write(json ? JSON.stringify({ outcome: r.outcome, text: r.text }) + '\n' : r.text);
        break;
      }
      case 'retro': {
        // The end-of-task retrospective, once per session (issue #538,
        // FR-RETRO-001). Harness-blind: the adapter passes the session id, the
        // directory the assistant last worked in, and its hook label. Exit 0 in
        // every runtime state; only bad usage (a missing --session) exits 1.
        meta.version = pkgVersion(); // the record that a hook ran (issue #558, FR-HEARTBEAT-001)
        let rest = flagArgs;
        let sessionRaw: string | undefined;
        let workDir: string | undefined;
        let hook: string | undefined;
        ({ value: sessionRaw, rest } = extractOption(rest, '--session'));
        ({ value: workDir, rest } = extractOption(rest, '--work-dir'));
        ({ value: hook, rest } = extractOption(rest, '--hook'));
        for (const flag of ['--session', '--work-dir', '--hook']) {
          if (rest.includes(flag)) throw new NbError('bad_args', `${flag} given more than once for \`nb retro\` — pass it once`);
        }
        // No positional operand: anything left besides the command word was
        // unexpected (a stray word, or an operand after a `--` terminator).
        const extraOperand = rest.slice(1).concat(operands)[0];
        if (extraOperand !== undefined) throw new NbError('bad_args', `unexpected extra argument "${extraOperand}" for \`nb retro\``);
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
              enabled: memoEnabled,
              project: memoProject,
            });
        if (r.err) process.stderr.write(r.err);
        meta.outcome = r.outcome;
        meta.session = r.session;
        if (hook !== undefined) {
          meta.note = cleanHookLabel(hook);
          // In `--work-dir` when it is a valid absolute folder, else in the working folder.
          const work = existingAbsoluteDir(workDir);
          meta.project = work !== null ? hookProjectKey(work, null, memoProject) : hookProjectKey(currentDir(), place?.project ?? null, memoProject);
        }
        // A repeated stop logs no row (FR-USAGE-001's named exception): every
        // later stop of a session would otherwise add one and shorten the
        // history `nb stats` reads.
        if (r.outcome === 'already') skipUsageRow = true;
        if (json) {
          process.stdout.write(JSON.stringify({ outcome: r.outcome, text: r.text, session: r.session }) + '\n');
        } else if (r.text !== '') {
          process.stdout.write(r.text + '\n');
        }
        break;
      }
      case 'status': {
        // Is the notebook running here (issue #558, FR-STATUS-001..003). Read-only: no
        // lock, no folder created, no usage row (see the `finally`); runs when the place
        // is `unknown`. Exit 0 only for `running`; callers branch on `verdict`.
        const extraOperand = args.slice(1)[0];
        if (extraOperand !== undefined) throw new NbError('bad_args', `unexpected extra argument "${extraOperand}" for \`nb status\``);
        const cwd = currentDir();
        const st = place?.project ?? projectOfCall(process.env, cwd, resolveProject);
        const now = Date.now();
        const facts = gatherFacts({
          now,
          env: process.env,
          cwd,
          place: { kind: place!.kind, dir: place!.dir, shared: sharedDir, reason: place!.reason },
          layout: statusLayout(layoutOf(place!)),
          project: st,
          messageProject: messageProjectName(st, isWindowsDeviceName).name,
          programFile: fileURLToPath(import.meta.url),
          argv1: process.argv[1],
          version: pkgVersion(),
        });
        const decision = decideStatus(facts, now);
        process.stdout.write(json ? JSON.stringify(statusJson(facts, decision, now)) + '\n' : renderStatus(facts, decision, now));
        ok = true;
        return decision.verdict === 'running' ? 0 : 1;
      }
      case 'list':
      case 'ls':
      case 'shelves':
      case 'roles': {
        // The notebook index (issue #71): one richest-first line per notebook —
        // name, lesson count, and description — so a caller can pick WHICH
        // notebook to open without reading any of them. `ls`, `shelves` and `roles` are
        // aliases (`roles`, now deprecated, replaced the old plain-stems listing, matching the
        // richer format the kookr `nb` shim already bolted on). Read-only — it
        // still appends one usage row via the shared `finally`; the logged shelf stays `-`
        // because the command spans notebooks rather than acting on one.
        // `--json` is already stripped; pull out `--limit` from the pre-`--`
        // region and re-append `operands`, leaving an optional positional name
        // prefix as args[1] (a literal `--limit` prefix after `--` is not consumed
        // as the flag — issue #277).
        const { value: limitRaw, rest: listRest } = extractOption(flagArgs, '--limit');
        if (listRest.includes('--limit')) {
          throw new NbError('bad_args', `--limit given more than once for \`nb ${cmd}\` — pass it once`);
        }
        const listArgs = listRest.concat(operands);
        let limit = LIST_DEFAULT_LIMIT;
        let explicitLimitGiven = false;
        if (limitRaw !== undefined) {
          // Forgiving like `stats --since`: an unparseable --limit warns on
          // stderr (stdout/JSON stays clean) and falls back to the default,
          // rather than rejecting — the least-surprising path.
          if (/^\d+$/.test(limitRaw.trim())) {
            limit = Number.parseInt(limitRaw, 10);
            explicitLimitGiven = true;
          } else {
            warnDefaultedFlag(
              json,
              `nb ${cmd}: unrecognized --limit '${limitRaw}' (use a non-negative integer); showing ${LIST_DEFAULT_LIMIT}\n`,
              { command: cmd, flag: '--limit', value: limitRaw, usedDefault: LIST_DEFAULT_LIMIT },
            );
          }
        }
        const prefix = listArgs[1]; // optional positional name prefix (undefined → all)
        if (json) {
          // Keep healthy `--json` output byte-identical: the additive `skipped`
          // field (issue #332) is emitted only when a shelf was actually skipped.
          const listing = listNotebooks(dir, { prefix, limit });
          process.stdout.write(
            JSON.stringify(
              listing.skipped.length > 0 || listing.conflicts.length > 0
                ? listing
                : { dir: listing.dir, total: listing.total, rows: listing.rows },
            ) + '\n',
          );
          process.stderr.write(renderConflicts('list', listing.conflicts));
        } else if (!resolveEnabled().enabled) {
          // Slice 2 of issue #514: an instruction-only setup (Codex CLI, or a
          // contract with no hooks) has no hook to ask `nb enabled`, so the
          // agent's own `nb list` answers "off here" in place of the index. One
          // unindented line (shell completion reads only indented rows), exit 0.
          // `--json` is left out of this on purpose: it is the scripts' surface.
          // A failed check is not printed here: it fails open, so the index shows.
          meta.outcome = 'off';
          process.stdout.write(`${LIST_OFF_LINE}\n`);
        } else {
          const { out, err } = renderList(dir, prefix, limit, explicitLimitGiven);
          if (out) process.stdout.write(out);
          if (err) process.stderr.write(err);
        }
        break;
      }
      case 'completion': {
        // Print a static, dependency-free shell-completion script to stdout
        // (issue #187). The shell (`bash`/`zsh`) is a required operand, so a
        // missing one is a handled bad-args error (exit 1) and an unknown shell
        // is likewise exit 1 — never the exit-2 unknown-command path. Read-only
        // on notebook state; the shared `finally` appends its one usage row.
        const shell = need(args[1], 'shell');
        process.stdout.write(completionScript(shell));
        break;
      }
      default: {
        // Forgiving-not-rejecting (like a bad --since/--limit): if the input is
        // an obvious typo of a real command, point at the nearest one so a `nb
        // stat` recovers in one line instead of a round-trip to --help. Exit
        // stays 2 and the --help pointer stays put (issue #171).
        const suggestion = closestCommand(cmd);
        const hint = suggestion ? `Did you mean \`${suggestion}\`? ` : '';
        // An unknown command — commonly an agent guessing a subcommand name
        // (e.g. `nb upvote`, `nb +1`). Record it so `nb stats` can tell these
        // apart from genuine misuse of a real command (issue #176).
        meta.errorClass = 'unknown_subcommand';
        // Same structured-error contract as the throw path (issue #266): under
        // --json a supervisor gets a parseable `{ok:false, error:{class,…}}` on
        // stdout keyed on `unknown_subcommand`, instead of the previously-empty
        // stdout. The stderr line is byte-for-byte unchanged — note its bare `nb:`
        // prefix (there is no real command to name) — and exit stays 2 (distinct
        // from the 1 the handled-error catch returns).
        const message = `unknown command "${cmd}". ${hint}Try \`nb --help\`.`;
        if (json) {
          process.stdout.write(
            JSON.stringify({ ok: false, command: cmd, error: { class: 'unknown_subcommand', message } }) + '\n',
          );
        }
        process.stderr.write(`nb: ${message}\n`);
        return 2;
      }
    }
    ok = true;
    return 0;
  } catch (e) {
    // Record the error class for the usage log unless a non-throwing failure
    // path above already set one (e.g. a too-long add). `classifyError` reads the
    // class off an `NbError` and falls back to `other` for anything else — never
    // parsing the message (issue #176). Resolve it into a local so the --json
    // error object below reports the SAME bounded class the usage log records
    // (`??=` is preserved as `?? …` then assigned back — behaviour is identical).
    const errorClass = meta.errorClass ?? classifyError(e);
    meta.errorClass = errorClass;
    const message = e instanceof Error ? e.message : String(e);
    // Complete the --json machine contract (issue #266). A throwing command
    // (bad_args / no_match / ambiguous_selector / EACCES / …) used to put the
    // English sentence on stderr and write NOTHING to stdout — so the one
    // consumer --json was built for (issue #41: branch on a structured field,
    // never regex-parse the prose line) was thrown back to parsing prose exactly
    // on the failure paths where structured data matters most. Emit a structured
    // error object on stdout — the same machine channel the success and too-long
    // results already use — discriminated by `ok:false` + an `error` object, and
    // keyed on the bounded `errorClass` (never the drift-prone message text) so a
    // supervisor branches on `error.class`. The English line still goes to stderr
    // UNCHANGED, so human output and every existing stderr test stay byte-for-byte
    // identical; only the previously-empty stdout gains content. Exit stays 1.
    if (json) {
      process.stdout.write(
        JSON.stringify({ ok: false, command: cmd, error: { class: errorClass, message } }) + '\n',
      );
    }
    process.stderr.write(`nb ${cmd}: ${message}\n`);
    return 1;
  } finally {
    // The `stats` read of the usage log happens above; logging it afterwards is fine.
    try {
      // An own folder removed meanwhile is never re-created by the log (issue #548,
      // #551): the row is written there without `mkdir -p`, else to the shared log.
      // `nb status` writes no usage row in any case, an error included (FR-STATUS-001, FR-USAGE-001).
      if (cmd !== 'status' && !(ok && skipUsageRow)) {
        const ms = Date.now() - started;
        // The notice of issue #576 is built from the final result only: at most one line a call.
        let res: AppendResult = place?.kind === 'own' ? appendUsage(dir, shelf, cmd, ok, ms, meta, { noCreate: true }) : 'no-folder';
        if (res === 'no-folder') res = appendUsage(place?.kind === 'own' ? sharedDir : dir, shelf, cmd, ok, ms, meta);
        sayUsage(res);
      }
    } finally {
      setCallMaxChars(undefined);
      setCallNoCreateDir(undefined);
      setCallLockCheck(undefined);
    }
  }
}

/**
 * Print the one stderr line of issue #576 when a usage row was not written because
 * of what a usage file is (a link, a folder, a FIFO or device, a log too large to
 * rotate). Logging stays best effort: the call's output and exit code are unchanged,
 * and any other failure to log (a read-only folder) stays silent, as before.
 */
function sayUsage(res: AppendResult): void {
  const line = usageNotice(res, homedir());
  if (line !== null) process.stderr.write(`${line}\n`);
}

/** The commands that never read a notebook, so never ask where it is (issue #548). */
const PLACE_FREE_COMMANDS = new Set(['completion', 'enabled', 'project']);

/** The commands that still run when the place is `unknown`, to say so (issue #548). */
const PLACE_REPORTING_COMMANDS = new Set(['place', 'brief', 'retro', 'config', 'status']);

/** What `nb brief` adds for the place (issue #548): nothing unless a project folder exists. */
function briefPlace(place: Place | null): { placeLine?: string; placeUnknown?: boolean; project?: () => NonNullable<Place['project']> } {
  if (place === null || place.kind === 'env') return {};
  if (place.kind !== 'unknown' && place.folders.length === 0) return {};
  const project = place.project === null ? {} : { project: () => place.project! };
  if (place.kind === 'unknown') return { placeLine: placeLine({ kind: 'unknown', reason: place.reason }), placeUnknown: true };
  if (place.kind === 'own') return { ...project, placeLine: placeLine({ kind: 'own', name: place.project!.name, dir: place.dir! }) };
  return { ...project, placeLine: placeLine({ kind: 'shared', folders: place.folders.length }) };
}

/**
 * Whether git may be asked about `cwd` (issue #560): a `.git` entry in the folder or a
 * parent, or `GIT_DIR` set. On a Mac without the developer tools `/usr/bin/git` is a stub
 * that can open an install dialog, so the paths of issue #560 never start it in a folder
 * that is plainly not a repository.
 */
function gitMayExist(cwd: string, env: NodeJS.ProcessEnv): boolean {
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

interface HookMemo {
  enabled?: EnabledResolver;
  project?: ProjectResolver;
}

/**
 * Memoize an `(env, cwd)` lookup for one `runNbCli` invocation. Keyed by `env`
 * identity and `resolve(cwd)`; if `cwd` cannot be resolved (deleted folder),
 * falls through without caching so env-only paths still succeed.
 */
function memoizeByEnvAndCwd<T>(fn: (env: NodeJS.ProcessEnv, cwd: string) => T): (env: NodeJS.ProcessEnv, cwd: string) => T {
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

/** The project of the working directory for the paths of issue #560: no git process unless `gitMayExist`; `null` when there is none to ask. */
function projectForLayout(place: Place, project: ProjectResolver = resolveProject): ProjectState | null {
  if (place.project !== null) return place.project;
  const cwd = currentDir();
  const slug = process.env.NB_PROJECT_SLUG;
  if (cwd === null && !slug) return null;
  if (!slug && !gitMayExist(cwd!, process.env)) return null;
  return project(process.env, cwd ?? '.');
}

/** What `.layout` says for a call: nothing when `NB_DIR` is set (project folders and the answer are not read then). */
function layoutOf(p: Place): LayoutRead {
  return p.kind === 'env' ? { state: 'none' } : readLayout(p.projectsDir);
}

function statusLayout(r: LayoutRead): StatusLayout | null {
  const j = layoutJson(r);
  const line = layoutLine(r);
  return j === null || line === null ? null : { line, ...j };
}

/**
 * What a chat's start does about the set-up (issue #560): the note to print, and whether the
 * index is grouped by the derived project name. The one place `nb brief` reads or writes
 * `.first-start` and `.seen-<name>`; never throws.
 */
function startPlan(place: Place, welcome: boolean, sessionRaw: string | undefined, maxChars: number, memo: HookMemo = {}): SessionStartPlan {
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
async function ownFolderAppeared(p: Place, st: ProjectState | null): Promise<boolean> {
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
function remoteNamed(st: ProjectState | null): st is ProjectState {
  return st !== null && st.source === 'remote' && st.name !== '' && !st.bare && !st.undetermined;
}

/** Record that this project is settled (`.seen-<name>`), for a name from the git remote only. Never throws. */
function markSeen(projectsDir: string, st: ProjectState | null): void {
  if (remoteNamed(st)) writeSeen(projectsDir, st.name);
}

/** Pure structural check for `nb brief` args so malformed calls skip `applyLayoutAtStart`. */
function briefArgsValid(head: string[], operands: string[]): boolean {
  try {
    assertKnownFlags('brief', head);
    let rest = head.filter((a) => a !== '--json');
    for (const flag of ['--max-chars', '--session', '--hook']) {
      ({ rest } = extractOption(rest, flag));
      if (rest.includes(flag)) return false;
    }
    if (rest.indexOf('--welcome') !== rest.lastIndexOf('--welcome')) return false;
    rest = rest.filter((a) => a !== '--welcome');
    return rest.slice(1).concat(operands)[0] === undefined;
  } catch {
    return false;
  }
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
async function applyLayoutAtStart(env: NodeJS.ProcessEnv, memo: HookMemo = {}): Promise<void> {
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
 */
async function placeDefault(p: Place, value: string | undefined, extra: string | undefined, json: boolean, meta: UsageMeta): Promise<void> {
  if (extra !== undefined) throw new NbError('bad_args', `unexpected extra argument "${extra}" for \`nb place default\``);
  const nbDirSet = p.kind === 'env';
  if (value === undefined) {
    const r = readLayout(p.projectsDir);
    meta.outcome = 'default';
    process.stdout.write(json ? JSON.stringify(effectiveLayout(r)) + '\n' : renderDefault(r, nbDirSet));
    return;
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
  meta.outcome = `default-${choice}`;
  process.stdout.write(json ? JSON.stringify({ default: choice, source: 'chosen' }) + '\n' : defaultDone(choice, { nbDirSet, here, shelvesStay, noProject }));
}

/** The project folders now (`nb place own` may have made one since the call resolved its place). */
function presentFolders(p: Place): string[] {
  return scanProjects(p.projectsDir).folders;
}

/** The shelves of an own project still in the shared notebook (written there before the folder existed). */
function strandedShelves(p: Place): string[] {
  if (p.kind !== 'own') return [];
  try {
    return allShelves(p.shared).filter((x) => x.toLowerCase().endsWith(`@${p.project!.name}`));
  } catch {
    return [];
  }
}

/** Whether a folder can be read or entered by the group or by others (POSIX only). */
function readableByOthers(dir: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    return (lstatSync(dir).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

/** `nb place --json` (FR-PLACE-002). */
function placeJson(p: Place, layout: LayoutRead): object {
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
function renderPlace(p: Place, layout: LayoutRead): string {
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
function unfinishedOf(p: Place): ReturnType<typeof unfinishedMoves> {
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
function hasUnfinished(p: Place, st: ProjectState | null): boolean {
  if (st === null || st.name === '' || (st.source !== 'env' && st.source !== 'remote')) return false;
  return unfinishedMoves(p.projectsDir, st.name).length > 0;
}

const shelfCount = (n: number): string => `${n} ${n === 1 ? 'shelf' : 'shelves'}`;

/** The text of `nb place own` and `nb place shared` (FR-PLACE-003). */
function renderMove(action: 'own' | 'shared', r: PlaceMove, name: string, unversioned: boolean, oldCount: number, oldName: string): string {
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

/** The working directory, or `null` when it no longer exists (`process.cwd()` then throws). */
function currentDir(): string | null {
  try {
    return process.cwd();
  } catch {
    return null;
  }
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

/**
 * Record a mutation's cap side effects in its usage-log row: every evicted
 * entry and the entry the aging step docked. Shared by add, merge, split and
 * move so the `evicted`/`decayed` columns `nb stats` reads have one format.
 */
function recordEvictionUsage(meta: UsageMeta, r: { evictedAll: Entry[]; decayed: Entry | null }): void {
  // Record EVERY evicted entry (a cap decrease can evict many at once —
  // issue #306), not just the first, so the usage log never undercounts.
  if (r.evictedAll.length) meta.evicted = formatEvictedUsage(r.evictedAll);
  if (r.decayed) meta.decayed = `${entryId(r.decayed.text)}:${r.decayed.score}`;
}

/** The mutations that accept `--reason`/`--note`; a typo in a call site is a compile error. */
type ReasonOp = 'add' | 'merge' | 'split' | 'rm' | 'move' | 'describe';

/**
 * Record the normalized `--reason`/`--note` of a mutation `op` in its usage-log
 * row (the reason lives in the usage log only, never in the notebook). An empty
 * reason or note leaves its column blank.
 */
function recordReasonUsage(meta: UsageMeta, op: ReasonOp, reasonArg: string | undefined, noteArg: string | undefined): void {
  const { reason, note } = normalizeReason(op, reasonArg, noteArg);
  if (reason) meta.reason = reason;
  if (note) meta.note = note;
}

// Reduce piped stdin to the single lesson line it must be. One trailing line
// ending (LF, CRLF, or a lone CR) is stripped — a well-formed `printf '%s\n'
// '...'` or editor line ends with one — and any line break that remains means
// the caller piped more than one line, which is refused (exit 1) rather than
// silently flattened into one entry. We test for a bare `\r` too, not just
// `\n`: `sanitizeLesson` collapses `\r` to a space exactly like `\n`, so an
// old-Mac CR line break would otherwise flatten just as silently. An empty
// stream yields '' and falls through to `addEntry`'s `empty`.
function readOneLine(raw: string): string {
  const body = raw.replace(/\r\n$|\r$|\n$/, '');
  if (/[\r\n]/.test(body)) {
    throw new NbError(
      'multiline_refused',
      'refusing multi-line stdin — a lesson is one line (one entry = one line). ' +
        'Pipe exactly one line, or pass the lesson as a single quoted argument.',
    );
  }
  return body;
}

/* c8 ignore start */
// The real stdin reader for `nb add <shelf> -`. Drains stdin to a string. Guards
// against a TTY: with no pipe, reading would block forever waiting for the user,
// so we fail fast with a message that shows the intended pipe form instead. The
// test suite injects its own reader, so this branch is excluded from coverage.
async function readStdinDefault(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error(
      "lesson '-' reads from stdin, but stdin is a terminal — pipe the lesson in, " +
        "e.g. `printf '%s\\n' 'run lint first' | nb add reviewer -`",
    );
  }
  return readBoundedStream(process.stdin);
}
/* c8 ignore stop */

/**
 * Byte budget for the piped `-` read (issue #304): a lesson is one line of at
 * most `maxChars()` chars, i.e. at most 4 bytes/char in UTF-8; the 8x multiple
 * leaves generous room for a trailing newline and CRLF without letting a
 * runaway pipe buffer more than a few KB. Floor of 4096 keeps a tiny
 * `NB_MAX_CHARS` from rejecting a legitimate line.
 */
function stdinByteBudget(): number {
  return Math.max(4096, maxChars() * 8);
}

/**
 * Drain a stream incrementally, never holding more than the byte budget. Stops
 * reading as soon as the input is already a multi-line rejection (a line break
 * with more content after it, judged exactly as `readOneLine` will), and throws
 * `too_long` the moment the budget is exceeded — so a huge pipe or a single
 * enormous newline-less line fails fast instead of being buffered into memory.
 * Exported for tests; the caller still passes the result through `readOneLine`.
 */
export async function readBoundedStream(
  stream: AsyncIterable<Buffer | string>,
  maxBytes: number = stdinByteBudget(),
): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk;
    bytes += buf.length;
    if (bytes > maxBytes) {
      throw new NbError(
        'too_long',
        `stdin input exceeds the ${maxBytes}-byte limit for a one-line lesson — it was NOT read in full or stored. ` +
          'Pipe exactly one short line.',
      );
    }
    chunks.push(buf);
    // Multi-line already (a break that is not just the trailing terminator):
    // readOneLine will refuse it, so stop consuming the stream now.
    if (/[\r\n]/.test(Buffer.concat(chunks).toString('utf-8').replace(/\r\n$|\r$|\n$/, ''))) break;
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * Whether an aging dock is worth printing (issue #293). `decayed.score` is the
 * POST-dock score, so the pre-dock score was `score + 1`; we print only when that
 * was above the +1 floor (a line that still carried vote capital). A routine
 * +1 → 0 dock on an already-unproven line stays silent (it is still logged).
 */
function agedVisibly(decayed: { score: number } | null): decayed is { score: number; text: string } {
  return decayed !== null && decayed.score > 0;
}

// Settle the process exit status from the `runNbCli` promise. On resolve, the
// returned code becomes `process.exitCode`. On *rejection* — an unexpected bug
// in the CLI wrapper, not a handled command error (`runNbCli` try/catches those
// and resolves with a code) — write the error to stderr and force exit 1.
// Without this `.catch`, a rejection left `exitCode` unset (often 0) plus an
// `unhandledRejection` warning, so a crashing CLI looked like success to an
// orchestrator that only checks the exit code (DP-5: never silently mislead).
// We set `process.exitCode` rather than calling `process.exit(1)`, which would
// abort synchronously before `runNbCli`'s `finally` (logUsage) could run.
export function settleCliExit(result: Promise<number>): Promise<void> {
  return result.then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      // Set the failing exit code *before* touching stderr: if `stderr.write`
      // itself throws (e.g. EPIPE on a closed pipe) the code is already set, so
      // the crash can never leak back out as a success exit (0).
      process.exitCode = 1;
      const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
      process.stderr.write(`nb: fatal: ${detail}\n`);
    },
  );
}

// Guard `stdout`/`stderr` against broken-pipe (`EPIPE`) errors. When a reader
// closes the pipe early — `nb show <shelf> | head -1`, `… | grep -q foo`, or
// quitting a pager before it drains — a write to the now-closed pipe emits an
// async `error` event on the stream. Node installs no default listener for it,
// so without this it surfaces as an uncaught `Error: write EPIPE` with a stack
// trace on stderr and an abnormal (non-zero) exit — noisy for interactive use
// and liable to trip scripts and hooks that pipe `nb` output (issue #246).
//
// The handler exits cleanly on `EPIPE`: the reader we were writing to is gone,
// so there is nothing left to say and nothing to flush. It uses `process.exit()`
// with no argument — which honors any already-set `process.exitCode` — rather
// than a hard `exit(0)`: a broken pipe during normal output leaves `exitCode`
// unset and so exits 0 (the benign case), but `settleCliExit`'s fatal path sets
// `exitCode = 1` *before* its stderr write, so an EPIPE on *that* write still
// exits 1 and a crash can never leak out as success (DP-5). Any *other* stream
// error is re-thrown so a genuine write failure still surfaces loudly and is
// never silently swallowed. `.then(onFulfilled, onRejected)` in `settleCliExit`
// catches a `runNbCli` *rejection* but not an async `error` event on the stdout
// stream, so that guard and this one are complementary.
//
// `streams`/`onEpipe` are injectable so the EPIPE-vs-other branch is unit
// testable without tearing down the test runner's real stdout.
export function installPipeGuards(
  streams: ReadonlyArray<NodeJS.EventEmitter> = [process.stdout, process.stderr],
  onEpipe: () => void = () => process.exit(),
): void {
  const onError = (err: NodeJS.ErrnoException): void => {
    if (err.code === 'EPIPE') {
      onEpipe();
      return;
    }
    throw err;
  };
  for (const stream of streams) stream.on('error', onError);
}

// Install SIGINT/SIGTERM handlers so an interrupt during a mutation does not
// strand the `.nb.lock`. Without a handler these signals have a default "terminate
// now" disposition: one delivered while a mutation holds the mkdir lock kills the
// process before withLock's `finally` can run, stranding `.nb.lock` so the NEXT nb
// call blocks up to staleLockMs + lockGraceMs (~12s by default) before it can steal
// it — an avoidable stall on a tool whose whole promise is "a call is a
// millisecond" (issue #247).
//
// The load-bearing fix is the disposition change itself: installing ANY handler
// turns the signal into a deferred JS callback, so the synchronous critical section
// of an in-flight mutation (withLock's `fn` + its `finally`) runs to completion and
// releases the lock normally before we exit. The explicit `releaseHeldLock()` is
// cover for the case of still owning a lock when the handler runs: `nb place own`
// and `nb place shared` hold the shared notebook's lock across the `await` of the
// project folder's acquire (issue #551), and a signal there would otherwise strand
// it. It removes ONLY locks THIS process owns — never another live `nb`'s, never a
// fresh lock we are merely spinning on — and is a harmless no-op otherwise.
//
// After releasing, exit with the conventional 128+signo code (130 for SIGINT, 143
// for SIGTERM) so shells and callers see a normal signal-terminated status. Normal,
// un-signalled exits are untouched: the handler fires only on an actual signal.
//
// `release`/`onExit`/`target`/`signals` are injectable so the wiring is unit
// testable without delivering real signals to the test runner. `onExit` receives
// the computed exit *code* (128 + signo), not the raw signal number.
export function installSignalLockRelease(
  release: () => void = releaseHeldLock,
  onExit: (code: number) => void = (code) => process.exit(code),
  target: NodeJS.EventEmitter = process,
  signals: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
    ['SIGINT', 2],
    ['SIGTERM', 15],
  ],
): void {
  for (const [name, signo] of signals) {
    target.on(name, () => {
      release();
      onExit(128 + signo);
    });
  }
}

/* c8 ignore start */
// `process.argv[1]` is the invoked path (e.g. an npm bin symlink such as
// node_modules/.bin/nb); `import.meta.url` resolves through that symlink to
// the real file. Comparing them directly never matches for a symlinked bin,
// which silently skips this block (the CLI exits 0 having done nothing) —
// resolve argv[1]'s realpath first so the comparison works either way.
function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  installPipeGuards();
  installSignalLockRelease();
  void settleCliExit(runNbCli(process.argv.slice(2)));
}
/* c8 ignore stop */
