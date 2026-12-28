/**
 * Every command `nb` dispatches — the switch `case` labels plus the two
 * pre-switch word commands (`help`/`version`). Canonical names come first so a
 * tie in `closestCommand` resolves to the preferred form (e.g. `lis` → `list`,
 * not the `ls` alias). Kept in sync with the dispatch by a drift guard in
 * cli.test.ts, so a new command missing here fails the suite loudly rather than
 * silently dropping out of the did-you-mean suggestions (issue #171).
 */
export const KNOWN_COMMANDS = [
  'show', 'stale', 'add', 'vote', 'merge', 'split', 'rm', 'move', 'describe',
  'search', 'stats', 'doctor', 'path', 'config', 'enabled', 'project', 'place', 'brief', 'retro', 'status', 'completion', 'list', 'ls', 'shelves', 'roles',
  'help', 'version',
] as const;

/**
 * The commands that write a notebook. `examples/nb-git-wrapper.mjs` keeps a
 * literal copy of this list (it dynamically imports `dist/cli.js` for
 * `runNbCli` and guards, but classifies `argv` before importing so it does not
 * depend on an export older installed versions lack); a test compares the two
 * so they cannot drift apart (issue #411). Deliberately NOT derived from
 * `MAX_ARGS`, whose keys are operand caps, not a write surface.
 */
export const MUTATING_COMMANDS = ['add', 'vote', 'merge', 'rm', 'split', 'move', 'describe'] as const;
