/**
 * Did-you-mean suggestions for the CLI (issue #493 moved them here from
 * `cli.ts`): a zero-dependency Levenshtein distance plus a prefix match, used to
 * point a mistyped command, shelf or `NB_*` variable at the nearest real one.
 * Purely advisory: nothing here auto-corrects an input.
 *
 * It imports nothing from `src/`, so the command, shelf and config-report paths
 * can all share it without an import cycle. `closestCommand` lives in `cli-args.ts`
 * because its default candidate list is `KNOWN_COMMANDS` from `commands.ts`.
 */

/** Levenshtein edit distance between two strings (zero-dependency, O(a·b)). */
function editDistance(a: string, b: string): number {
  // Single rolling row keeps it allocation-light; command names are tiny.
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1, // deletion
        curr[j - 1] + 1, // insertion
        prev[j - 1] + cost, // substitution
      );
    }
    prev = curr;
  }
  return prev[b.length];
}

/**
 * Nearest candidate to an unknown input, or `undefined` when nothing is close
 * enough to suggest confidently. Two cheap, zero-dependency signals: a small
 * Levenshtein distance (≤ 2, and strictly under the input length so a 1–2 char
 * stub can't match half the set), or `input` being a prefix of a candidate
 * (≥ 3 chars, catching abbreviations like `desc` → `describe` that edit distance
 * alone would miss). The Levenshtein match wins when both fire; a far-off input
 * matches neither and yields no suggestion. Ties resolve to the EARLIER
 * candidate (strict `<`), so a caller that wants a canonical form preferred over
 * an alias lists it first. Shared by `closestCommand` (over commands, issue
 * #171) and `closestShelf` (over existing shelf names, issue #200).
 */
export function closestMatch(input: string, candidates: readonly string[]): string | undefined {
  const needle = input.trim().toLowerCase();
  if (needle === '') return undefined;
  // An exact candidate is not a typo to recover from (and never reaches the
  // recovery path anyway) — never "suggest" the input back to itself.
  if (candidates.includes(input.trim())) return undefined;

  let best: string | undefined;
  let bestDist = Infinity;
  for (const cand of candidates) {
    const d = editDistance(needle, cand.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  // A close typo: within a small edit budget AND not so short that the distance
  // swamps the input (keeps `x`/`ab` from matching an unrelated 2-letter name).
  if (best !== undefined && bestDist <= 2 && bestDist < needle.length) return best;

  // Otherwise an abbreviation: `input` is a prefix of a candidate (first match
  // wins under the caller's ordering), e.g. `desc` → `describe`.
  if (needle.length >= 3) {
    const prefixHit = candidates.find((cand) => cand.toLowerCase().startsWith(needle));
    if (prefixHit) return prefixHit;
  }
  return undefined;
}

/**
 * Safe static synonym map from common guessed verbs to real `nb` commands.
 * Checked BEFORE edit-distance matching so e.g. `remove` → `rm` (never `move`),
 * `del` → `rm` (never `help`), and `cat` → `show` (never `path`). Advisory only.
 */
export const COMMAND_SYNONYMS: Readonly<Record<string, string>> = {
  read: 'show',
  cat: 'show',
  open: 'show',
  view: 'show',
  grep: 'search',
  find: 'search',
  query: 'search',
  remove: 'rm',
  del: 'rm',
  delete: 'rm',
  mv: 'move',
  upvote: 'vote',
  downvote: 'vote',
  create: 'add',
  new: 'add',
};

/**
 * Look up a safe static synonym for an unknown command word (own-property only,
 * case-insensitive). Returns `undefined` when no synonym is defined.
 */
export function synonymCommand(input: string): string | undefined {
  const needle = input.trim().toLowerCase();
  if (needle === '' || !Object.hasOwn(COMMAND_SYNONYMS, needle)) return undefined;
  return COMMAND_SYNONYMS[needle];
}

/**
 * Nearest existing shelf to a mistyped one, or `undefined` when none is close
 * (issue #200). The shelf sibling of `closestCommand`: a mutation that names a
 * shelf which was never created is almost always a typo, so — exactly as an
 * unknown command points at the nearest real command — we point at the nearest
 * real shelf. Purely advisory: it never auto-corrects. Callers pass the live
 * shelf set, `listShelves(dir)` (already sorted, so ties resolve alphabetically).
 */
export function closestShelf(input: string, shelves: readonly string[]): string | undefined {
  return closestMatch(input, shelves);
}

/** Structured advisory suggestion for a missing shelf name. */
export type ShelfSuggestion =
  | { kind: 'match'; suggestions: [string] }
  | { kind: 'base'; suggestions: [string] }
  | { kind: 'projects'; suggestions: string[] }
  | { kind: 'glued'; prefix: string; hex: string };

/**
 * Advisory suggestions for a shelf name that does not exist in `shelves`:
 *   1. Glued `<shelf><6-hex>` (e.g. `build3f9a2c` when `build` exists).
 *   2. Bare `<situation>` when `<situation>@*` project shelves exist (up to 3).
 *   3. Edit-distance / prefix match via `closestMatch` (preserving case).
 *   4. `<situation>@<project>` falling back to bare `<situation>` when it exists.
 * Purely advisory — callers never auto-redirect reads or writes.
 */
export function shelfSuggestions(input: string, shelves: readonly string[]): ShelfSuggestion | undefined {
  const trimmed = input.trim();
  if (trimmed === '' || shelves.includes(trimmed)) return undefined;

  const glued = /^(.+)([0-9a-f]{6})$/i.exec(trimmed);
  if (glued && shelves.includes(glued[1]!)) {
    return { kind: 'glued', prefix: glued[1]!, hex: glued[2]! };
  }

  if (!trimmed.includes('@')) {
    const projects = shelves.filter((s) => s.startsWith(`${trimmed}@`));
    if (projects.length > 0) {
      return { kind: 'projects', suggestions: projects.slice(0, 3) };
    }
  }

  const near = closestMatch(trimmed, shelves);
  if (near !== undefined) return { kind: 'match', suggestions: [near] };

  const at = trimmed.lastIndexOf('@');
  if (at > 0) {
    const base = trimmed.slice(0, at);
    if (shelves.includes(base)) return { kind: 'base', suggestions: [base] };
  }

  return undefined;
}
