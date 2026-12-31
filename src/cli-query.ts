// Store-wide query, health, path, and listing handlers extracted from `src/cli.ts` (RFC decompose-cli-dispatcher P3).
// Sits strictly below `src/cli.ts`; exact internal imports: cli-args, doctor, enabled, notebook, render, stats, suggest, usage.

import { join } from 'node:path';

import {
  assertOperandCount,
  extractSingleOptions,
  LIST_DEFAULT_LIMIT,
  LIST_MAX_ARGS,
  need,
  parseNonNegIntFlag,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_ARGS,
  warnDefaultedFlag,
  type CommandOutcome,
} from './cli-args.js';
import { doctor, renderDoctor } from './doctor.js';
import { resolveEnabled } from './enabled.js';
import {
  assertSafeShelf,
  escapeDiskName,
  listNotebooks,
  listShelves,
  NbError,
  notebookExists,
  search,
  usageFile,
} from './notebook.js';
import { renderConflicts, renderList, renderSearch, renderSkipped, renderStats } from './render.js';
import { isValidWindow, parseWindowMs, stats } from './stats.js';
import { closestShelf } from './suggest.js';
import type { UsageMeta } from './usage.js';

export interface QueryCall {
  cmd: string;
  dir: string;
  args: string[];
  flagArgs: string[];
  operands: string[];
  json: boolean;
  meta: UsageMeta;
  setShelf: (shelf: string) => void;
}

/**
 * What a text `nb list` prints in place of the index when `nb enabled` says off
 * (slice 2 of issue #514). It starts flush-left, so the completion scripts,
 * which read only indented rows, take no shelf name from it.
 * `NB_ENABLED=1` is the escape hatch: it overrides git config for one command.
 */
export const LIST_OFF_LINE =
  'agent-notebook is switched off for this repository: skip the notebook steps (no `nb show`, no end-of-task retrospective). ' +
  '`nb enabled --why` shows which setting decided; `NB_ENABLED=1 nb list` shows the index anyway.';

export function handleSearch(call: QueryCall): CommandOutcome {
  const { cmd, dir, flagArgs, operands, json, meta } = call;
  // The demoted keyword fallback (issue #82). Spans notebooks, so the usage-log shelf column
  // stays `-` (like `list`). `--json` is already stripped; pull out the
  // boolean `--any` (OR instead of AND), leaving the query at args[1] and an
  // optional positional name prefix at args[2]. Parse flags from `flagArgs`
  // (the pre-`--` region) and re-append `operands`, so a query/prefix that is
  // literally `--any`/`--limit` after `--` stays a positional (issue #277).
  // Parse `--any` and `--limit N` in a single left-to-right pass so a
  // flag-shaped `--limit` value (e.g. `--limit --any`) is consumed as the
  // value instead of stripped first as a boolean flag (issue #655).
  let any = false;
  let limitRaw: string | undefined;
  let sawLimit = false;
  const rest: string[] = [flagArgs[0]!];
  for (let i = 1; i < flagArgs.length; i++) {
    const tok = flagArgs[i]!;
    if (tok === '--any') {
      any = true;
      continue;
    }
    if (tok === '--limit') {
      if (sawLimit) {
        throw new NbError('bad_args', `--limit given more than once for \`nb ${cmd}\` — pass it once`);
      }
      if (i + 1 >= flagArgs.length) throw new NbError('bad_args', '--limit needs a value');
      sawLimit = true;
      limitRaw = flagArgs[++i];
      continue;
    }
    rest.push(tok);
  }
  const searchArgs = rest.concat(operands);
  const { value: limit } = parseNonNegIntFlag(limitRaw, {
    json,
    cmd,
    flag: '--limit',
    defaultVal: SEARCH_DEFAULT_LIMIT,
    verb: 'showing',
  });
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
}

export function handleStats(call: QueryCall): CommandOutcome {
  const { dir, flagArgs, operands, json, setShelf } = call;
  // Flags come from the `--`-aware `flagArgs` (global `--json` already
  // stripped), so tokens after the terminator are never read as flags
  // (issue #302). Parse `--since` and `--exit-code` in one left-to-right pass
  // so `--since --exit-code` and `--since --since` consume the following token
  // as `--since`'s value (issue #655) while preserving bare trailing `--since`.
  const preTerm = flagArgs.slice(1);
  let wantExitCode = false;
  let wantVerbose = false;
  let sawSince = false;
  let sinceVal: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < preTerm.length; i++) {
    const tok = preTerm[i]!;
    if (tok === '--exit-code') {
      wantExitCode = true;
      continue;
    }
    if (tok === '--verbose') {
      wantVerbose = true;
      continue;
    }
    if (tok === '--since') {
      if (sawSince) {
        throw new NbError('bad_args', '--since given more than once for `nb stats` — pass it once');
      }
      sawSince = true;
      sinceVal = i + 1 < preTerm.length ? preTerm[++i] : undefined;
      continue;
    }
    if (!tok.startsWith('--')) positional.push(tok);
  }
  // Share `nb add`'s refusal to silently mislead: a mistyped --since
  // otherwise falls back to 7d while the user believes they filtered.
  // Warn (naming the accepted format and window used), then proceed with
  // the default rather than reject — the least-surprising, forgiving path.
  if (sawSince && !isValidWindow(sinceVal)) {
    warnDefaultedFlag(
      json,
      `nb stats: unrecognized --since '${escapeDiskName(sinceVal ?? '')}' (use Nd/Nh/Nm); showing 7d\n`,
      { command: 'stats', flag: '--since', value: sinceVal ?? '', usedDefault: '7d' },
    );
  }
  const windowMs = sawSince ? parseWindowMs(sinceVal) : undefined;
  const statsOperands = positional.concat(operands);
  if (statsOperands.length > 1) {
    throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(statsOperands[1]!)}" for \`nb stats\``);
  }
  const maybeShelf = statsOperands[0];
  setShelf(maybeShelf ?? '-');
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
      const hint = near ? ` — did you mean "${escapeDiskName(near)}"?` : '';
      process.stderr.write(`nb stats: no shelf named "${escapeDiskName(maybeShelf)}"${hint}\n`);
    }
  }
  // `--json` emits the raw StatsReport (stable, machine-readable) so a
  // supervising agent can act on a loop/went-silent/high-error-rate
  // anomaly without regex-parsing the human table. The --since warning
  // above stays on stderr, keeping stdout pure JSON.
  if (json) {
    process.stdout.write(JSON.stringify(rep) + '\n');
  } else {
    process.stdout.write(renderStats(rep, maybeShelf, { verbose: wantVerbose }) + '\n');
  }
  // Report any shelf the inventory skipped (issue #332) on stderr, so the
  // health scan still succeeds but never hides why a shelf is missing.
  const statsSkip = renderSkipped('stats', rep.skipped);
  if (statsSkip) process.stderr.write(statsSkip);
  // Warn about any shelf holding a merge conflict (issue #333), same rule.
  process.stderr.write(renderConflicts('stats', rep.conflicts));
  // The command itself succeeded (stats read cleanly); the usage log must
  // record that, so return ok: true even on the opt-in anomaly exit.
  if (wantExitCode && rep.anomalies.length > 0) return { code: 3, ok: true };
}

export function handleDoctor(call: QueryCall): CommandOutcome {
  const { dir, flagArgs, operands, json } = call;
  const extraOperand = flagArgs.slice(1).filter((a) => a !== '--exit-code').concat(operands)[0];
  if (extraOperand !== undefined) {
    throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(extraOperand)}" for \`nb doctor\``);
  }
  // Strictly read-only (issue #338): no lock, no shelf write; the shared
  // `finally` still appends its one standard usage row (shelf column `-`).
  // Like `stats --exit-code`, the gate is opt-in: without the flag the
  // command exits 0 even with findings.
  const rep = doctor(dir);
  if (json) process.stdout.write(JSON.stringify({ schemaVersion: rep.schemaVersion, shelves: rep.shelves, findings: rep.findings }) + '\n');
  else process.stdout.write(renderDoctor(rep, dir) + '\n');
  if (flagArgs.slice(1).includes('--exit-code') && rep.findings.length > 0) return { code: 3, ok: true };
}

export function handlePath(call: QueryCall): CommandOutcome {
  const { dir, flagArgs, operands, json, setShelf } = call;
  // Read-only on notebook state (like `show`/`stats`, it still appends one
  // usage row via the shared `finally`): expose the file layout the
  // plain-text promise relies on, so nobody has to hard-code
  // `$NB_DIR | ~/.agent-notebook/notebooks/<shelf>.md`. Output is a BARE path
  // (no decoration) so it pipes into `cat`/`$(...)`.
  //
  // Check `--usage` only in `flagArgs` (pre-`--`), never in post-`--`
  // operands, so `nb path -- --usage` is validated as a shelf name and
  // combining `--usage` with a shelf operand is rejected (issue #655).
  const preTerm = flagArgs.slice(1);
  const usageCount = preTerm.filter((a) => a === '--usage').length;
  if (usageCount > 1) {
    throw new NbError('bad_args', '--usage given more than once for `nb path` — pass it once');
  }
  const wantUsage = usageCount === 1;
  const pathOperands = preTerm.filter((a) => a !== '--usage').concat(operands);
  const maybeShelf = pathOperands[0];
  if (wantUsage && maybeShelf !== undefined) {
    throw new NbError('bad_args', `unexpected argument "${escapeDiskName(maybeShelf)}" with \`nb path --usage\``);
  }
  if (pathOperands.length > 1) {
    throw new NbError('bad_args', `unexpected extra argument "${escapeDiskName(pathOperands[1]!)}" for \`nb path\``);
  }
  // The resolved FILE this invocation points at, or null when it resolves to
  // the notebooks dir itself (the no-shelf case). `dir` is always the
  // notebooks dir; `shelfName` is the shelf, or null when none.
  let file: string | null = null;
  let shelfName: string | null = null;
  if (wantUsage) {
    // `--usage` resolves the internal usage-log path (issue #169) so a
    // supervisor can tail/rotate/back-up it without hard-coding
    // `.nb-usage.log`. Still a bare path (no decoration), so it pipes into tail/$(...).
    file = usageFile(dir);
  } else if (maybeShelf == null || maybeShelf === '') {
    // No shelf — resolves to the notebooks dir itself (file stays null).
  } else {
    setShelf(maybeShelf);
    shelfName = maybeShelf;
    assertSafeShelf(maybeShelf); // reuse the existing escape-proof shelf check
    file = join(dir, `${maybeShelf}.md`);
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
}

export function handleList(call: QueryCall): CommandOutcome {
  const { cmd, dir, flagArgs, operands, json, meta } = call;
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
  const { values: listFlags, rest: listRest } = extractSingleOptions(flagArgs, ['--limit'], cmd);
  const limitRaw = listFlags['--limit'];
  const listArgs = listRest.concat(operands);
  assertOperandCount(cmd, listArgs, LIST_MAX_ARGS);
  // Forgiving like `stats --since`: an unparseable --limit warns on
  // stderr (stdout/JSON stays clean) and falls back to the default,
  // rather than rejecting — the least-surprising path.
  const { value: limit, explicit: explicitLimitGiven } = parseNonNegIntFlag(limitRaw, {
    json,
    cmd,
    flag: '--limit',
    defaultVal: LIST_DEFAULT_LIMIT,
    verb: 'showing',
  });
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
}
