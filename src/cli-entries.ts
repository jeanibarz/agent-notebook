// Single-shelf entry handlers extracted from `src/cli.ts` (RFC decompose-cli-dispatcher P3).
// Sits strictly below `src/cli.ts`; exact internal imports: cli-args, notebook, render, suggest, usage.

import {
  extractSingleOptions,
  need,
  parseDelta,
  parseNonNegIntFlag,
  parseVoteIdList,
  STALE_DEFAULT_LIMIT,
  tryParseDelta,
  VOTE_USAGE,
  type CommandOutcome,
} from './cli-args.js';
import {
  addEntry,
  DESC_KEY,
  entryId,
  escapeDiskName,
  getDescription,
  getMetaValue,
  listShelves,
  maxChars,
  merge,
  move,
  NbError,
  notebookExists,
  readShelf,
  remove,
  renderEntries,
  setDescription,
  showJson,
  showJsonMany,
  split,
  staleCandidates,
  stripLineControls,
  vote,
  voteMany,
  type Entry,
} from './notebook.js';
import { fmt, plural, renderConflict } from './render.js';
import { closestShelf } from './suggest.js';
import { formatEvictedUsage, normalizeReason, type UsageMeta } from './usage.js';

export interface EntryCall {
  dir: string;
  args: string[];
  flagArgs: string[];
  operands: string[];
  json: boolean;
  reasonArg: string | undefined;
  noteArg: string | undefined;
  meta: UsageMeta;
  readStdinLine: (label?: string) => Promise<string>;
  setShelf: (shelf: string) => void;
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
    ? ` — did you mean "${escapeDiskName(near)}"? (run \`nb list\` to see existing shelves)`
    : ' — run `nb list` to see existing shelves';
  throw new NbError('no_match', `no notebook for shelf "${escapeDiskName(shelf)}"${hint}`);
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
  const safeShelf = escapeDiskName(shelf);
  const safeSim = sim.map(escapeDiskName);
  process.stderr.write(
    `note: created new shelf "${safeShelf}"` +
      (safeSim.length > 0
        ? `; existing shelves with overlapping names: ${safeSim.join(', ')}` +
          (consolidateId ? ` — if it is the same subject, consolidate with: nb move ${safeShelf} ${safeSim[0]} ${consolidateId}` : '')
        : '') +
      (undescribed
        ? `; it has no description, so the index shows its top lesson. Say when to open the shelf: nb describe ${safeShelf} "<when to open this shelf>"`
        : '') +
      '\n',
  );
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

/**
 * Whether an aging dock is worth printing (issue #293). `decayed.score` is the
 * POST-dock score, so the pre-dock score was `score + 1`; we print only when that
 * was above the +1 floor (a line that still carried vote capital). A routine
 * +1 → 0 dock on an already-unproven line stays silent (it is still logged).
 */
function agedVisibly(decayed: { score: number } | null): decayed is { score: number; text: string } {
  return decayed !== null && decayed.score > 0;
}

/**
 * Format a mutation's visible cap side effects (evictions and aging dock) for
 * human stdout output. Pass `target` for cross-shelf `move` so the prose names
 * the destination shelf (`from "${target}"` / `in "${target}"`).
 */
function formatCapSideEffects(
  r: { evicted: Entry | null; evictedAll: Entry[]; decayed: Entry | null },
  target?: string,
): string {
  let out = '';
  if (r.evicted) {
    // A cap decrease trims the shelf all the way down in one call, so
    // report the extra evictions rather than hiding them (issue #306).
    const more = r.evictedAll.length - 1;
    const from = target === undefined ? '' : ` from "${target}"`;
    out += ` (evicted lowest-scored${from}: [${fmt(r.evicted.score)}] ${r.evicted.text}${more > 0 ? ` +${plural(more, 'more line')}` : ''})`;
  }
  if (agedVisibly(r.decayed)) {
    const inside = target === undefined ? '' : ` in "${target}"`;
    out += ` (aged stalest${inside} −1 → [${fmt(r.decayed.score)}] ${r.decayed.text})`;
  }
  return out;
}

export function handleShow(call: EntryCall): CommandOutcome {
  const { dir, args, json, meta, setShelf } = call;
  // Resolve EVERY shelf positional from the --json-stripped args so
  // `nb show <a> <b> <c>` reads them all in one process (batch read, issue
  // #286) instead of silently dropping all but the first, and so
  // `nb show --json <shelf>` still works (the flag is never a shelf). `need`
  // still rejects a bare `nb show` with no shelf.
  const shelves = args.slice(1);
  need(shelves[0], 'shelf');
  const shelf = shelves[0]; // usage-log field: the first shelf (single-shelf behavior unchanged)
  setShelf(shelf);
  // Record a show of a shelf with no notebook file as `no-shelf` (issue #480),
  // so `nb stats` does not read it as a browse — even after a later `add` in
  // the same session creates the file. Exit stays 0 (see below).
  if (shelves.every((s) => !notebookExists(dir, s))) meta.outcome = 'no-shelf';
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
      const desc = descRaw === null ? null : stripLineControls(descRaw).trim() || null;
      if (desc) process.stdout.write(`# desc: ${desc}\n`);
      // A shelf that was never created (e.g. a typo) must not read as a real
      // empty notebook — that would mislead (DP-5, issue #166). Say "no
      // notebook" on stderr, matching the empty-state convention `list` and
      // `describe` use, and reserve render()'s "(... is empty)" on stdout for
      // a shelf whose file exists but holds no lessons. Not found is not an
      // error, so exit stays 0 (like `describe`'s read path).
      if (!notebookExists(dir, s)) {
        process.stderr.write(`no notebook for shelf "${escapeDiskName(s)}" — run \`nb list\` to see existing shelves\n`);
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
}

export function handleStale(call: EntryCall): CommandOutcome {
  const { dir, flagArgs, operands, json, setShelf } = call;
  // Read-only curation aid (issue #240, #223-F3): list the lessons
  // eviction would drop first — lowest score, ties → stalest — so the
  // retrospective can downvote/`rm` the weakest by id. It never writes.
  // Pull out `--limit N` BEFORE positionals (forgiving parse, identical to
  // `search`/`list`): an unparseable value warns on stderr and falls back
  // to the default rather than rejecting, keeping stdout/JSON clean. Parse
  // from the pre-`--` region and re-append `operands` so a flag-shaped
  // operand after `--` is not consumed as the flag (issue #277).
  const { values: staleFlags, rest: staleRest } = extractSingleOptions(flagArgs, ['--limit'], 'stale');
  const limitRaw = staleFlags['--limit'];
  const staleArgs = staleRest.concat(operands);
  const { value: limit } = parseNonNegIntFlag(limitRaw, {
    json,
    cmd: 'stale',
    flag: '--limit',
    defaultVal: STALE_DEFAULT_LIMIT,
    verb: 'showing',
  });
  const shelf = need(staleArgs[1], 'shelf');
  setShelf(shelf);
  const staleConflict = readShelf(dir, shelf).conflict;
  if (staleConflict !== null) process.stderr.write(renderConflict('stale', shelf, staleConflict));
  const result = staleCandidates(dir, shelf, limit);
  if (json) {
    // Lone StaleResult object on stdout (same contract as `show --json`).
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (!result.exists) {
    // A never-created shelf must not read as a real empty notebook (DP-5,
    // issue #166) — mirror `show`'s stderr message; not found is exit 0.
    process.stderr.write(`no notebook for shelf "${escapeDiskName(shelf)}" — run \`nb list\` to see existing shelves\n`);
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
}

export async function handleAdd(call: EntryCall): Promise<CommandOutcome> {
  const { dir, args, json, reasonArg, noteArg, meta, readStdinLine, setShelf } = call;
  const shelf = need(args[1], 'shelf');
  setShelf(shelf);
  // A lesson operand of `-` means "read the lesson from stdin" so a
  // supervising agent that wrote a lesson into a pipe can hand it over
  // without shell-quoting it. We read exactly one line (see
  // `readOneLine`): multi-line input is refused rather than flattened,
  // because `sanitizeLesson` would otherwise collapse the newlines into a
  // single space and silently store a run-together lesson — violating the
  // "one entry = one line" contract. The result still goes through the
  // unchanged `addEntry`, so caps, dedup, and eviction behave identically.
  let lesson = need(args[2], 'lesson');
  if (lesson === '-') lesson = await readStdinLine();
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
    if (r.reason === 'too-long') return { code: 1, ok: false };
  } else if (r.reason === 'duplicate') process.stdout.write(`skipped (exact duplicate already present) — ${plural(r.size, 'line')}\n`);
  else if (r.reason === 'empty') process.stdout.write('skipped (empty lesson)\n');
  else if (r.reason === 'too-long') throw new Error(`lesson too long: ${r.length} chars, ${r.overflow} over the ${maxChars()} limit — trim at least ${r.overflow} and retry as ONE complete line; it was NOT truncated or stored.`);
  else {
    process.stdout.write(`added — ${plural(r.size, 'line')}${formatCapSideEffects(r)}\n`);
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
}

export async function handleVote(call: EntryCall): Promise<CommandOutcome> {
  const { dir, args, json, meta, setShelf } = call;
  const shelf = need(args[1], 'shelf');
  setShelf(shelf);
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
      return { code: 1, ok: false };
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
    return;
  }
  const r = await vote(dir, shelf, selector, delta);
  meta.entries = [entryId(r.text)];
  meta.outcome = delta > 0 ? 'up' : 'down';
  if (json) process.stdout.write(JSON.stringify(r) + '\n');
  else process.stdout.write(`${delta > 0 ? '+1' : '-1'} → [${fmt(r.score)}] ${r.text}\n`);
}

export async function handleMerge(call: EntryCall): Promise<CommandOutcome> {
  const { dir, args, json, reasonArg, noteArg, meta, setShelf } = call;
  const shelf = need(args[1], 'shelf');
  setShelf(shelf);
  const a = need(args[2], 'idA');
  const b = need(args[3], 'idB');
  const merged = need(args[4], 'merged lesson');
  requireExistingShelf(dir, shelf);
  const r = await merge(dir, shelf, a, b, merged);
  meta.entries = [...(r.sources ?? []), ...(r.id ? [r.id] : [])];
  meta.outcome = 'merged';
  recordEvictionUsage(meta, r);
  // Reason lives in the usage log only (merge enum: duplicate · other).
  recordReasonUsage(meta, 'merge', reasonArg, noteArg);
  if (json) process.stdout.write(JSON.stringify(r) + '\n');
  else {
    process.stdout.write(`merged two entries into one — ${plural(r.size, 'line')}${formatCapSideEffects(r)}`);
    // A third lesson identical to the merged text was dropped; say so, with
    // the score it held (the merged entry does not inherit it — issue #454).
    for (const ab of r.absorbed) {
      process.stdout.write(` (also absorbed [${fmt(ab.score)}] ${ab.text}, identical to the merged lesson)`);
    }
    process.stdout.write('\n');
  }
}

export async function handleSplit(call: EntryCall): Promise<CommandOutcome> {
  const { dir, args, json, reasonArg, noteArg, meta, setShelf } = call;
  const shelf = need(args[1], 'shelf');
  setShelf(shelf);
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
    process.stdout.write(`split one entry into two — ${plural(r.size, 'line')}${formatCapSideEffects(r)}\n`);
  }
}

export async function handleRm(call: EntryCall): Promise<CommandOutcome> {
  const { dir, args, json, reasonArg, noteArg, meta, setShelf } = call;
  const shelf = need(args[1], 'shelf');
  setShelf(shelf);
  const selector = need(args[2], 'id|query');
  requireExistingShelf(dir, shelf);
  const r = await remove(dir, shelf, selector);
  meta.entries = [entryId(r.text)];
  meta.outcome = 'removed';
  // Reason lives in the usage log only (rm enum: wrong · obsolete · other).
  recordReasonUsage(meta, 'rm', reasonArg, noteArg);
  if (json) process.stdout.write(JSON.stringify(r) + '\n');
  else process.stdout.write(`removed — [${fmt(r.score)}] ${r.text}\n`);
}

export async function handleMove(call: EntryCall): Promise<CommandOutcome> {
  const { dir, args, json, reasonArg, noteArg, meta, setShelf } = call;
  const from = need(args[1], 'from-shelf');
  const to = need(args[2], 'to-shelf');
  const selector = need(args[3], 'id|query');
  // Usage log: attribute the call to the SOURCE shelf (the one the entry
  // leaves); the moved id is in `meta.entries`, so a reader sees which
  // lesson relocated even though the op spans two shelves.
  setShelf(from);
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
      `moved [${fmt(r.score)}] ${r.text} — "${from}" now ${plural(r.fromSize, 'line')}, "${to}" now ${plural(r.toSize, 'line')}${formatCapSideEffects(r, to)}\n`,
    );
  }
  if (!json && r.created) writeCreatedNote(to, r.similarShelves ?? [], r.id, true);
}

export async function handleDescribe(call: EntryCall): Promise<CommandOutcome> {
  const { dir, args, json, reasonArg, noteArg, meta, readStdinLine, setShelf } = call;
  const shelf = need(args[1], 'shelf');
  setShelf(shelf);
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
    if (text === '-') text = await readStdinLine('a one-line description');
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
    if (!json && r.created) writeCreatedNote(shelf, r.similarShelves ?? []);
  } else {
    if (reasonArg !== undefined || noteArg !== undefined) {
      const ignored = [reasonArg !== undefined ? '--reason' : '', noteArg !== undefined ? '--note' : ''].filter(Boolean).join('/');
      process.stderr.write(`nb describe: ignoring ${ignored} in read mode (pass a description to set it)\n`);
    }
    const descRaw = getDescription(dir, shelf);
    const desc = descRaw === null ? null : stripLineControls(descRaw).trim() || null;
    if (json) process.stdout.write(JSON.stringify({ role: shelf, shelf, desc, set: false }) + '\n');
    else if (desc) process.stdout.write(desc + '\n');
    else process.stderr.write(`no description set for shelf "${escapeDiskName(shelf)}" — set one with \`nb describe ${escapeDiskName(shelf)} "<text>"\`\n`);
  }
}
