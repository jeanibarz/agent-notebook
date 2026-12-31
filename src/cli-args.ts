import { KNOWN_COMMANDS } from './commands.js';
import { escapeDiskName, NbError } from './notebook.js';
import { closestMatch, synonymCommand } from './suggest.js';

/**
 * Default row cap for `nb list` when `--limit` is not given. The index is meant
 * to be read (even injected) whole, so the default is generous enough to show a
 * normal working set in full, while still bounding a pathologically large
 * notebooks dir — the header then reads "showing N of total".
 */
export const LIST_DEFAULT_LIMIT = 50;

/**
 * Default notebook-group cap for `nb search` when `--limit` is not given (issue
 * #186). Mirrors `LIST_DEFAULT_LIMIT`: search groups ARE notebooks, so the same
 * generous bound keeps a normal result set whole while capping a common term (or
 * `--any`) that would otherwise dump every notebook on a large deployment. The
 * bound shapes only what is printed — the gap-sensor outcome and #114 surfacing
 * provenance are always computed on the full, unbounded result.
 */
export const SEARCH_DEFAULT_LIMIT = 50;

/**
 * Default number of cull candidates `nb stale` lists when `--limit` is not
 * given. The retrospective only needs the weakest handful to review, not the
 * whole shelf, so this stays small; `--limit N` widens it (and `--json` returns
 * exactly what `--limit` selects).
 */
export const STALE_DEFAULT_LIMIT = 10;

export const VOTE_USAGE = 'usage: nb vote <shelf> <id[,id...]|query> +1|-1';

/** Result returned by a decomposed command handler, or void for exit 0 / ok. */
export type CommandOutcome = { code: number; ok: boolean; skipUsageRow?: boolean } | void;

export function tryParseDelta(arg: string): number | null {
  const t = arg.trim();
  if (t === '+1' || t === '1' || t === '++') return 1;
  if (t === '-1' || t === '--') return -1;
  return null;
}

export function parseDelta(arg: string): number {
  const delta = tryParseDelta(arg);
  if (delta !== null) return delta;
  throw new NbError('bad_args', `vote direction must be +1 or -1 — ${VOTE_USAGE}`);
}

/**
 * Nearest known command to an unknown input, or `undefined` when nothing is
 * close enough to suggest confidently (issue #171). See `closestMatch`.
 */
export function closestCommand(
  input: string,
  commands: readonly string[] = KNOWN_COMMANDS,
): string | undefined {
  if (commands === KNOWN_COMMANDS) {
    const syn = synonymCommand(input);
    if (syn !== undefined && commands.includes(syn)) return syn;
  }
  return closestMatch(input, commands);
}

/**
 * The long options each command accepts, so a typo'd or misplaced flag is
 * REFUSED loudly instead of silently ignored or absorbed as a positional (issue
 * #267). Before this, `nb stats --exitcode` (a typo of `--exit-code`) ran
 * WITHOUT the health gate and still exited 0 — so `nb stats --exitcode || alert`
 * silently stopped firing, the #129 use case defeated by one missing hyphen.
 *
 * `--json` is accepted everywhere (it is parsed globally for every command), so
 * it is folded in by `assertKnownFlags` rather than repeated in each row. A row
 * is required for every dispatched command except `help`/`version` (which return
 * before the switch); a drift guard in cli.test.ts fails loudly if a
 * `KNOWN_COMMANDS` entry is missing one, so a new command cannot quietly opt out
 * of flag validation. An unknown COMMAND has no row and is left to the dispatch
 * default (exit 2) — never masked by a flag error here.
 */
export const KNOWN_FLAGS: Record<string, readonly string[]> = {
  show: [],
  stale: ['--limit'],
  add: ['--reason', '--note', '--desc'],
  vote: [],
  merge: ['--reason', '--note'],
  split: ['--reason', '--note'],
  rm: ['--reason', '--note'],
  move: ['--reason', '--note', '--all', '--dry-run', '--allow-evict'],
  describe: ['--reason', '--note'],
  search: ['--any', '--limit'],
  stats: ['--exit-code', '--since', '--verbose'],
  doctor: ['--exit-code'],
  path: ['--usage'],
  config: [],
  enabled: ['--why'],
  project: ['--why'],
  place: [],
  brief: ['--max-chars', '--session', '--hook', '--welcome'],
  retro: ['--session', '--work-dir', '--hook'],
  status: [],
  list: ['--limit'],
  ls: ['--limit'],
  shelves: ['--limit'],
  roles: ['--limit'],
  completion: [],
};

/**
 * The flags that take a following value token. Listed so `assertKnownFlags`
 * consumes that token and never re-examines it — a value may itself be
 * flag-shaped (e.g. `--note --exitcode`, recording a note that is literally
 * `--exitcode`), and treating it as an option would be a false rejection. A
 * literal `--json` value in an accepted value-flag slot is likewise kept by
 * `stripJsonFlag` instead of being stripped as the global flag (issue #655).
 */
const VALUE_FLAGS = new Set(['--reason', '--note', '--desc', '--limit', '--since', '--session', '--work-dir', '--hook', '--max-chars']);

/**
 * Refuse an unknown or misplaced long option rather than silently swallowing it
 * (issue #267). Scans only `head` — the region BEFORE a `--` terminator —
 * because every token after `--` is a deliberate literal operand (issue #277)
 * and must never be read as a flag. A bare `--` within `head` is likewise a
 * literal operand (e.g. `vote`'s trailing-`--` downvote alias), not a flag.
 * Value-taking flags consume their following token (see `VALUE_FLAGS`). On an
 * unknown flag, throws `bad_args` — the FR-CLI-002 "handled operation error"
 * path (exit 1, message on stderr; a structured `{ok:false,…}` on stdout under
 * `--json`) — with a nearest-option hint (reusing `closestCommand`) when one is
 * close, so `--exitcode` points at `--exit-code` in one line.
 */
export function assertKnownFlags(cmd: string, head: string[]): void {
  // Own-property lookup: a plain-object table also "contains" every inherited
  // member (`constructor`, `toString`, `__proto__`, …), which would otherwise be
  // read as a known command and crash `new Set` with a TypeError (issue #483).
  const known = Object.hasOwn(KNOWN_FLAGS, cmd) ? KNOWN_FLAGS[cmd] : undefined;
  if (!known) return; // unknown command → handled by the dispatch default (exit 2)
  const accepted = new Set<string>(known);
  accepted.add('--json'); // parsed globally for every command (see `json` below)
  for (let i = 1; i < head.length; i++) {
    const tok = head[i];
    // A literal operand or positional (incl. a bare `--`, the `-` stdin sentinel,
    // a `-1` vote delta, and `-h`/`-v`): never an unknown option.
    if (tok === '--' || tok === '-' || tok === '-h' || tok === '-v') continue;
    if (/^-[a-zA-Z]\S*$/.test(tok)) {
      throw new NbError(
        'bad_args',
        `unknown short option "${escapeDiskName(tok)}" for \`nb ${cmd}\` (use \`--\` before a literal operand starting with "-")`,
      );
    }
    if (!tok.startsWith('--')) continue;
    if (accepted.has(tok)) {
      if (VALUE_FLAGS.has(tok)) i++; // skip its value token (may be flag-shaped)
      continue;
    }
    if (cmd === 'show' && tok === '--limit') {
      throw new NbError(
        'bad_args',
        `unknown option "--limit" for \`nb show\`. Try \`nb stale <shelf> --limit N\` or \`nb search --limit N\`.`,
      );
    }
    const near = closestCommand(tok, [...accepted]);
    const hint = near ? ` Did you mean \`${near}\`?` : '';
    throw new NbError('bad_args', `unknown option "${escapeDiskName(tok)}" for \`nb ${cmd}\`.${hint}`);
  }
}

/**
 * Max tokens (command word included) each command reads. A longer argv means
 * the caller left a multi-word lesson/description unquoted, and the fixed
 * positional reads would silently store only its first word (issue #378).
 * `show` and the read commands are deliberately absent, and so is `search`: it
 * builds its own operand list (it extracts `--any`/`--limit` itself) and applies
 * the same check there, capped at `SEARCH_MAX_ARGS` (issue #402).
 */
const MAX_ARGS: Record<string, number> = {
  add: 3,
  merge: 5,
  split: 5,
  rm: 3,
  vote: 4,
  describe: 3,
};

/** `search <query> [prefix]`: command word + query + optional prefix. */
export const SEARCH_MAX_ARGS = 3;

/** `list [prefix]` (and aliases `ls`/`shelves`/`roles`): command word + optional prefix. */
export const LIST_MAX_ARGS = 2;

export function assertOperandCount(
  cmd: string,
  args: string[],
  // Own-property lookup, as in `assertKnownFlags` (issue #483).
  max: number | undefined = Object.hasOwn(MAX_ARGS, cmd) ? MAX_ARGS[cmd] : undefined,
): void {
  if (max === undefined || args.length <= max) return;
  if (cmd === 'vote' && args.length > 4) {
    const middle = args.slice(2, args.length - 1);
    const tail = args[args.length - 1]!;
    if (
      middle.length >= 2 &&
      middle.every((m) => /^[0-9a-f]+$/i.test(m)) &&
      tryParseDelta(tail) !== null
    ) {
      throw new NbError(
        'bad_args',
        `separate multiple ids with commas, not spaces — usage: nb vote ${escapeDiskName(args[1]!)} ${middle.map(escapeDiskName).join(',')} ${escapeDiskName(tail)}`,
      );
    }
  }
  throw new NbError(
    'bad_args',
    `unexpected extra argument "${escapeDiskName(args[max]!)}" for \`nb ${cmd}\` — quote multi-word text as one argument`,
  );
}

/**
 * Remove `--json` flag occurrences from a pre-`--` argv slice (`head`) without
 * stripping a literal `--json` that sits in an accepted value-taking flag's
 * value slot (e.g. `--reason --json`, `--session --json`).
 */
export function stripJsonFlag(head: string[]): { json: boolean; args: string[] } {
  const cmd = (head[0] ?? '').trim();
  const known = Object.hasOwn(KNOWN_FLAGS, cmd) ? KNOWN_FLAGS[cmd] : undefined;
  const accepted = known ? new Set<string>(known) : undefined;
  let json = false;
  const args: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const tok = head[i]!;
    if (i > 0 && tok === '--json') {
      json = true;
      continue;
    }
    args.push(tok);
    if (i > 0 && accepted?.has(tok) && VALUE_FLAGS.has(tok) && i + 1 < head.length) {
      args.push(head[++i]!);
    }
  }
  return { json, args };
}

/**
 * Find the index of the first `--` end-of-options terminator (a `--` with at
 * least one token after it), scanning left-to-right and skipping the value slot
 * of any flag accepted by `cmd` that takes a value (`KNOWN_FLAGS[cmd] ∩ VALUE_FLAGS`).
 * A literal `--` passed as a value (e.g. `nb stats --json --since -- --exit-code`,
 * `nb add s lesson --note -- --json`) is consumed as that flag's value rather
 * than splitting `argv` (issue #677). Returns `-1` when no terminator exists.
 */
export function findTerminatorIndex(argv: string[]): number {
  const cmd = (argv[0] ?? '').trim();
  const known = Object.hasOwn(KNOWN_FLAGS, cmd) ? KNOWN_FLAGS[cmd] : undefined;
  const accepted = known ? new Set<string>(known) : undefined;
  for (let i = 1; i < argv.length - 1; i++) {
    const tok = argv[i]!;
    if (tok === '--') return i;
    if (accepted?.has(tok) && VALUE_FLAGS.has(tok)) i++;
  }
  return -1;
}

/**
 * Which command's help a call asks for, or undefined when it is not a help
 * request (issue #370). `nb help <command>` and a `--help`/`-h` token after the
 * command word (before a `--` terminator, and never as a value-flag's value)
 * scope help to that command; `null` means the full help text.
 */
export function helpRequest(argv: string[]): string | null | undefined {
  const cmd = (argv[0] ?? '').trim();
  const known = (KNOWN_COMMANDS as readonly string[]);
  if (cmd === 'help') return known.includes((argv[1] ?? '').trim()) ? argv[1]!.trim() : null;
  if (!known.includes(cmd) || cmd === 'version') return undefined;
  // Share `findTerminatorIndex` with `cli.ts` so `--` inside an accepted
  // value-flag slot neither truncates option parsing nor hides `--help`.
  const accepted = Object.hasOwn(KNOWN_FLAGS, cmd) ? new Set<string>(KNOWN_FLAGS[cmd]) : undefined;
  const termIdx = findTerminatorIndex(argv);
  const limit = termIdx === -1 ? argv.length : termIdx;
  for (let i = 1; i < limit; i++) {
    const tok = argv[i]!;
    if (accepted?.has(tok) && VALUE_FLAGS.has(tok)) { i++; continue; }
    if (tok === '--help' || tok === '-h') return cmd;
  }
  return undefined;
}

export function need(v: string | undefined, name: string): string {
  if (v == null || v === '') throw new NbError('bad_args', `missing <${name}> argument`);
  return v;
}

/**
 * Decide whether a `vote` selector is a BATCH of ids or a single selector.
 * Returns the trimmed id list only when the argument is a comma-separated run of
 * ≥2 bare hex tokens (the shape `nb show` prints, e.g. `3f9a2c,8bd7fe,ee5c9e`);
 * otherwise `null`, so one token OR any non-hex comma-part (a text substring that
 * happens to contain a comma) falls through to the unchanged single-selector
 * path. Id-only on purpose: batch voting by fuzzy text would reintroduce exactly
 * the ambiguity the id selector exists to avoid.
 */
export function parseVoteIdList(selector: string): string[] | null {
  if (!selector.includes(',')) return null;
  const parts = selector
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (parts.length < 2) return null;
  if (!parts.every((p) => /^[0-9a-f]+$/i.test(p))) return null;
  return parts;
}

/**
 * Pull a `--flag <value>` pair out of an argv slice, returning the value (if the
 * flag was present) and the remaining args with the pair removed. A flag at the
 * very end with no following token throws, so a missing value is a loud error
 * rather than a silently dropped reason (DP-5: never silently mislead).
 */
function extractOption(args: string[], flag: string): { value?: string; rest: string[] } {
  const i = args.indexOf(flag);
  if (i === -1) return { rest: args };
  if (i + 1 >= args.length) throw new NbError('bad_args', `${flag} needs a value`);
  return { value: args[i + 1], rest: args.slice(0, i).concat(args.slice(i + 2)) };
}

/**
 * Extract a group of single-use value flags in two phases: remove ALL flags in
 * `flags` first (in order), and only afterwards reject any flag name that still
 * remains in `rest`. The two-phase check preserves exit 0 when a later flag's
 * value happens to equal an earlier flag's name (e.g. `--reason other --note
 * --reason`), while still rejecting genuine duplicates (`--limit 1 --limit 2`).
 */
export function extractSingleOptions<const F extends readonly string[]>(
  args: string[],
  flags: F,
  cmd: string,
): { values: Record<F[number], string | undefined>; rest: string[] } {
  let rest = args;
  const values = {} as Record<F[number], string | undefined>;
  for (const flag of flags) {
    const extracted = extractOption(rest, flag);
    values[flag as F[number]] = extracted.value;
    rest = extracted.rest;
  }
  for (const flag of flags) {
    if (rest.includes(flag)) {
      throw new NbError('bad_args', `${flag} given more than once for \`nb ${cmd}\` — pass it once`);
    }
  }
  return { values, rest };
}

/**
 * Forgiving parse of a non-negative integer flag (`--limit`, `--max-chars`).
 * Unrecognized values warn on stderr (prose, plus JSON under `--json`) and fall
 * back to `defaultVal` with `explicit: false`. `verb` preserves `showing`
 * (`stale`/`search`/`list`) vs `using` (`brief`); `explicit` lets `list`
 * suppress its overflow footer only on an explicit valid `--limit`.
 */
export function parseNonNegIntFlag(
  raw: string | undefined,
  opts: { json: boolean; cmd: string; flag: string; defaultVal: number; verb: 'showing' | 'using' },
): { value: number; explicit: boolean } {
  if (raw === undefined) return { value: opts.defaultVal, explicit: false };
  if (/^\d+$/.test(raw.trim())) {
    return { value: Number.parseInt(raw, 10), explicit: true };
  }
  warnDefaultedFlag(
    opts.json,
    `nb ${opts.cmd}: unrecognized ${opts.flag} '${escapeDiskName(raw)}' (use a non-negative integer); ${opts.verb} ${opts.defaultVal}\n`,
    { command: opts.cmd, flag: opts.flag, value: raw, usedDefault: opts.defaultVal },
  );
  return { value: opts.defaultVal, explicit: false };
}

/**
 * Pure structural parser for `nb brief` args: validates flags, rejects
 * duplicate flags and unexpected operands, and throws `NbError('bad_args', ...)`
 * on failure. Deliberately takes no `json`, emits no warnings, and does not
 * import `BRIEF_MAX_CHARS_DEFAULT` so `cli-args.ts` stays free of `loop.ts`.
 */
export function parseBriefArgs(
  head: string[],
  operands: string[],
): { maxRaw?: string; sessionRaw?: string; hook?: string; welcome: boolean } {
  assertKnownFlags('brief', head);
  const { args: stripped } = stripJsonFlag(head);
  const { values, rest: afterValueFlags } = extractSingleOptions(
    stripped,
    ['--max-chars', '--session', '--hook'],
    'brief',
  );
  let rest = afterValueFlags;
  // `--welcome` (issue #560): the plugin's adapter adds it on a fresh start only; it lets the
  // set-up note be printed. Without it the output is what it always was.
  const welcome = rest.includes('--welcome');
  if (rest.indexOf('--welcome') !== rest.lastIndexOf('--welcome')) {
    throw new NbError('bad_args', '--welcome given more than once for `nb brief` — pass it once');
  }
  rest = rest.filter((a) => a !== '--welcome');
  const extraOperand = rest.slice(1).concat(operands)[0];
  if (extraOperand !== undefined) {
    throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb brief\``);
  }
  return {
    maxRaw: values['--max-chars'],
    sessionRaw: values['--session'],
    hook: values['--hook'],
    welcome,
  };
}

/** Pure structural check for `nb brief` args so malformed calls skip `applyLayoutAtStart`. */
export function briefArgsValid(head: string[], operands: string[]): boolean {
  try {
    parseBriefArgs(head, operands);
    return true;
  } catch {
    return false;
  }
}

/**
 * Report that a flag value was unrecognized, so the command silently fell back to
 * a default (issue #266 — the defaulted-flag half of the --json machine
 * contract). The human prose line is ALWAYS written to stderr, byte-for-byte as
 * before. Under `--json` a one-line JSON object is written to stderr *as well*,
 * so a supervisor branching on structured output learns — without regex-parsing
 * the prose — that the value it passed was ignored and which default took its
 * place (`class: 'defaulted_flag'`, the flag, the offending value, the default).
 *
 * It stays on stderr (never stdout) on purpose: these commands' `--json` stdout
 * is a single bare result object (StatsReport, search result, StaleResult, the
 * notebook index) whose shape is the documented contract, and a defaulted flag is
 * a warning, not a result — folding it into stdout would corrupt that stream and
 * break every consumer that parses the bare object. stderr is already where the
 * prose warning goes; this makes that same channel machine-readable. Exit codes
 * are unchanged (a defaulted flag is forgiving, not an error). DP-5: a mistyped
 * flag must never silently mislead — now the machine consumer is told too.
 */
export function warnDefaultedFlag(
  json: boolean,
  prose: string,
  w: { command: string; flag: string; value: string; usedDefault: string | number },
): void {
  process.stderr.write(prose);
  if (json) {
    process.stderr.write(
      JSON.stringify({
        warning: {
          class: 'defaulted_flag',
          command: w.command,
          flag: w.flag,
          value: w.value,
          usedDefault: w.usedDefault,
        },
      }) + '\n',
    );
  }
}
