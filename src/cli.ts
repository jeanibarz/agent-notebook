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
//   nb move   --all <from> <to> [--dry-run] [--allow-evict]  move every entry transactionally
//   (add/vote/rm/merge/move take --json: one structured result object on stdout)
//   nb describe <shelf> ["<text>"]          set the notebook's one-line description (or print it)
//   nb describe <shelf> -                   read the one-line description from stdin (multi-line refused)
//   nb search <query> [prefix] [--any] [--limit N]  SECONDARY keyword fallback: scan all notebooks (surfacing is primary)
//   nb stats  [<shelf>] [--since 7d] [--verbose] [--json] [--exit-code]  usage analytics + anomaly & diagnostic-signal flags (--json = raw StatsReport; --exit-code = exit 3 when anomalies present)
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

import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertKnownFlags,
  assertOperandCount,
  briefArgsValid,
  closestCommand,
  extractSingleOptions,
  findTerminatorIndex,
  helpRequest,
  KNOWN_FLAGS,
  need,
  stripJsonFlag,
  type CommandOutcome,
} from './cli-args.js';
import {
  handleAdd,
  handleDescribe,
  handleMerge,
  handleMove,
  handleRm,
  handleShow,
  handleSplit,
  handleStale,
  handleVote,
  type EntryCall,
} from './cli-entries.js';
import { completionScript, HELP, scopedHelp } from './cli-help.js';
import { handleConfig, handleStatus } from './cli-inspect.js';
import { handleDoctor, handleList, handlePath, handleSearch, handleStats, type QueryCall } from './cli-query.js';
import {
  applyLayoutAtStart,
  createHookMemo,
  currentDir,
  handleBrief,
  handleEnabled,
  handlePlace,
  handleProject,
  handleRetro,
  layoutOf,
  presentFolders,
  type SessionCall,
} from './cli-session.js';
import { KNOWN_COMMANDS } from './commands.js';
import {
  classifyError,
  escapeDiskName,
  maxChars,
  NbError,
  notebooksDir,
  readNbJson,
  releaseHeldLock,
  setCallLockCheck,
  setCallMaxChars,
  setCallNoCreateDir,
  withCallContext,
} from './notebook.js';
import { canWriteSharedUsage, resolvePlace, sharedWriteRefusal, type Place } from './place.js';
import { appendUsage, usageNotice, type AppendResult, type UsageMeta } from './usage.js';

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

export async function runNbCli(
  argv: string[],
  readStdin: (label?: string) => Promise<string> = readStdinDefault,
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

  const termIdx = findTerminatorIndex(argv);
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
  return withCallContext(async () => {
    const memo = createHookMemo();
    if (cmd === 'brief' && briefArgsValid(head, operands)) await applyLayoutAtStart(process.env, memo);
  const knownCmd = (KNOWN_COMMANDS as readonly string[]).includes(cmd);
  const place: Place | null =
    PLACE_FREE_COMMANDS.has(cmd) || !knownCmd
      ? null
      : resolvePlace(process.env, currentDir(), { project: memo.project });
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
    const { json, args: strippedArgs } = stripJsonFlag(head);
    let args = strippedArgs;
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
  let descArg: string | undefined;
  // The folder's `.nb.json` `maxChars` (RFC 0530): read once per call, held as a
  // call-scoped override (never `process.env`) and cleared in the `finally` below.
  // `nb status` and place-free commands never use `.nb.json`; skipping it keeps them
  // bounded and non-blocking (FR-STATUS-001) even if `.nb.json` is hostile or unreadable.
  const nbJson = cmd === 'status' || PLACE_FREE_COMMANDS.has(cmd) || !knownCmd || place?.kind === 'unknown' ? {} : readNbJson(dir);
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
      // Two-phase extraction removes all flags before checking repeats so a
      // later flag's value (e.g. `--note --reason`) is accepted (issue #378).
      if (cmd === 'add') {
        const { values: addFlags, rest: afterAdd } = extractSingleOptions(args, ['--reason', '--note', '--desc'], cmd);
        reasonArg = addFlags['--reason'];
        noteArg = addFlags['--note'];
        descArg = addFlags['--desc'];
        args = afterAdd;
      } else {
        const { values: reasonFlags, rest: afterReason } = extractSingleOptions(args, ['--reason', '--note'], cmd);
        reasonArg = reasonFlags['--reason'];
        noteArg = reasonFlags['--note'];
        args = afterReason;
      }
    }
    // `flagArgs` is the flag-eligible region: the command plus the pre-`--`
    // positionals, with the global `--json`/`--reason`/`--note` already removed.
    // The per-command flag parsers run on THIS slice and re-append `operands`
    // afterwards, so a flag-shaped token after `--` (e.g. `nb search -- --limit`)
    // is read as a positional, never consumed as a flag — the same shielding the
    // global parse above gets by running on `head` (issue #277).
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
    const guardArgs =
      cmd === 'move'
        ? [
            cmd,
            ...flagArgs.slice(1).filter((t) => t !== '--all' && t !== '--dry-run' && t !== '--allow-evict'),
            ...operands,
          ]
        : [cmd, ...args.slice(1)];
    const refusal = place === null ? null : sharedWriteRefusal(place, guardArgs);
    if (refusal !== null) throw new NbError('bad_args', refusal);
    // Asked again under the shared notebook's lock (issue #548): `nb place own` creates
    // the project folder while holding that lock, so a write that resolved the shared
    // notebook before it and waited on the lock refuses instead of landing there.
    if (place !== null && place.kind === 'shared') {
      const p = place;
      setCallLockCheck((locked) => {
        if (locked !== p.shared) return;
        const late = sharedWriteRefusal({ ...p, folders: presentFolders(p) }, guardArgs);
        if (late !== null) throw new NbError('bad_args', late);
      });
    }
    const entryCall = (): EntryCall => ({
      dir,
      args,
      flagArgs,
      operands,
      json,
      reasonArg,
      noteArg,
      descArg,
      meta,
      readStdinLine: async (label?: string) => readOneLine(await readStdin(label), label),
      setShelf: (s) => { shelf = s; },
    });
    const queryCall = (): QueryCall => ({
      cmd,
      dir,
      args,
      flagArgs,
      operands,
      json,
      meta,
      setShelf: (s) => { shelf = s; },
    });
    const sessionCall = (): SessionCall => ({
      dir,
      sharedDir,
      place,
      args,
      flagArgs,
      operands,
      head,
      json,
      meta,
      memo,
      getVersion: pkgVersion,
    });
    let outcome: CommandOutcome = undefined;
    switch (cmd) {
      case 'show': outcome = handleShow(entryCall()); break;
      case 'stale': outcome = handleStale(entryCall()); break;
      case 'add': outcome = await handleAdd(entryCall()); break;
      case 'vote': outcome = await handleVote(entryCall()); break;
      case 'merge': outcome = await handleMerge(entryCall()); break;
      case 'split': outcome = await handleSplit(entryCall()); break;
      case 'rm': outcome = await handleRm(entryCall()); break;
      case 'move': outcome = await handleMove(entryCall()); break;
      case 'describe': outcome = await handleDescribe(entryCall()); break;
      case 'search': outcome = handleSearch(queryCall()); break;
      case 'stats': outcome = handleStats(queryCall()); break;
      case 'doctor': outcome = handleDoctor(queryCall()); break;
      case 'path': outcome = handlePath(queryCall()); break;
      case 'config':
        outcome = handleConfig({
          sharedDir, place: place!, args, json,
          cwd: currentDir(), layout: layoutOf(place!),
          programFile: fileURLToPath(import.meta.url), getVersion: pkgVersion,
        });
        break;
      case 'enabled': outcome = handleEnabled(sessionCall()); break;
      case 'project': outcome = handleProject(sessionCall()); break;
      case 'place': outcome = await handlePlace(sessionCall()); break;
      case 'brief': outcome = handleBrief(sessionCall()); break;
      case 'retro': outcome = handleRetro(sessionCall()); break;
      case 'status':
        outcome = handleStatus({
          sharedDir, place: place!, args, json,
          cwd: currentDir(), layout: layoutOf(place!),
          programFile: fileURLToPath(import.meta.url), getVersion: pkgVersion,
        });
        break;
      case 'list':
      case 'ls':
      case 'shelves':
      case 'roles':
        outcome = handleList(queryCall());
        break;
      case 'completion':
        // Print a static, dependency-free shell-completion script to stdout
        // (issue #187). Missing or unknown shell is a handled exit-1 error.
        if (args.length > 2) {
          throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(args[2]!)}" for \`nb completion\``);
        }
        process.stdout.write(completionScript(need(args[1], 'shell')));
        break;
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
        const message = `unknown command "${escapeDiskName(cmd)}". ${hint}Try \`nb --help\`.`;
        if (json) {
          process.stdout.write(
            JSON.stringify({ ok: false, command: cmd, error: { class: 'unknown_subcommand', message } }) + '\n',
          );
        }
        process.stderr.write(`nb: ${message}\n`);
        return 2;
      }
    }
    if (outcome !== undefined) {
      ok = outcome.ok;
      if (outcome.skipUsageRow) skipUsageRow = true;
      return outcome.code;
    }
    ok = true;
    return 0;
  } catch (e) {
    // Record the error class for the usage log unless a non-throwing failure
    // path above already set one (e.g. a too-long add). `classifyError` reads the
    // class off an `NbError` and falls back to `other` for anything else — never
    // parsing the message (issue #176). Resolve it into a local so the --json
    // error object below reports the SAME bounded class the usage log records.
    const errorClass = meta.errorClass ?? classifyError(e);
    meta.errorClass = errorClass;
    const message = e instanceof Error ? e.message : String(e);
    // Complete the --json machine contract (issue #266). Emit a structured
    // error object on stdout discriminated by `ok:false` + `error.class`, while
    // keeping the English stderr line byte-for-byte unchanged and exit 1.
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
      if (cmd !== 'status' && !(ok && skipUsageRow) && (place === null || canWriteSharedUsage(place))) {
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
  });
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

// Reduce piped stdin to the single lesson line it must be. One trailing line
// ending (LF, CRLF, or a lone CR) is stripped — a well-formed `printf '%s\n'
// '...'` or editor line ends with one — and any line break that remains means
// the caller piped more than one line, which is refused (exit 1) rather than
// silently flattened into one entry. We test for a bare `\r` too, not just
// `\n`: `sanitizeLesson` collapses `\r` to a space exactly like `\n`, so an
// old-Mac CR line break would otherwise flatten just as silently. An empty
// stream yields '' and falls through to `addEntry`'s `empty`.
function stdinKind(label?: string): { noun: string; sample: string; example: string } {
  if (label === 'a one-line description') {
    return { noun: 'description', sample: 'open when debugging builds', example: 'nb describe demo -' };
  }
  return { noun: 'lesson', sample: 'run lint first', example: 'nb add reviewer -' };
}

function readOneLine(raw: string, label?: string): string {
  const body = raw.replace(/\r\n$|\r$|\n$/, '');
  if (/[\r\n]/.test(body)) {
    const { noun } = stdinKind(label);
    throw new NbError(
      'multiline_refused',
      `refusing multi-line stdin — a ${noun} is one line (one entry = one line). ` +
        `Pipe exactly one line, or pass the ${noun} as a single quoted argument.`,
    );
  }
  return body;
}

/* c8 ignore start */
// The real stdin reader for `nb add <shelf> -` / `nb describe <shelf> -`. Drains stdin to a string. Guards
// against a TTY: with no pipe, reading would block forever waiting for the user,
// so we fail fast with a message that shows the intended pipe form instead. The
// test suite injects its own reader, so this branch is excluded from coverage.
async function readStdinDefault(label?: string): Promise<string> {
  if (process.stdin.isTTY) {
    const { noun, sample, example } = stdinKind(label);
    throw new Error(
      `${noun} '-' reads from stdin, but stdin is a terminal — pipe the ${noun} in, ` +
        `e.g. \`printf '%s\\n' '${sample}' | ${example}\``,
    );
  }
  return readBoundedStream(process.stdin, stdinByteBudget(), label);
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
  label = 'a one-line lesson',
): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk;
    bytes += buf.length;
    if (bytes > maxBytes) {
      throw new NbError(
        'too_long',
        `stdin input exceeds the ${maxBytes}-byte limit for ${label} — it was NOT read in full or stored. ` +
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