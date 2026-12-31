import { LIST_DEFAULT_LIMIT, SEARCH_DEFAULT_LIMIT, STALE_DEFAULT_LIMIT } from './cli-args.js';
import { KNOWN_COMMANDS } from './commands.js';
import { escapeDiskName, NbError } from './notebook.js';

/**
 * Row cap the emitted shell-completion scripts pass to `nb list` (issue #456). A
 * bare `nb list` stops at `LIST_DEFAULT_LIMIT` rows, so on a larger store the
 * newest, smallest shelves would never tab-complete. `--limit 0` returns no rows
 * (it cannot mean "all"), so completion asks for an explicit, practically
 * unbounded number instead.
 */
const COMPLETION_LIST_LIMIT = 1000000;

/**
 * Commands whose FIRST operand is a shelf name, so the generated shell
 * completion offers existing shelf names there. `move` is handled on its own in
 * the emitted scripts (both its `from` and `to` operands are shelves). Commands
 * whose first operand is free text — `search`'s query, `list`'s name prefix —
 * are deliberately excluded: completing shelf names there would mislead.
 */
const SHELF_FIRST_COMMANDS = [
  'show', 'stale', 'add', 'vote', 'merge', 'split', 'rm', 'describe', 'stats', 'path',
] as const;

export const HELP = `nb — the Agent Notebook (bounded, voted memory, grouped in shelves)

For developers who run AI agents and want them to carry a few durable lessons across runs.

usage:
  nb show   <shelf>... [--json]            print one or more notebooks (highest-scored first; --json emits {shelf,description,entries} — a lone object for one shelf, an array for several; each entry carries a dedup key)
  nb stale  <shelf> [--limit N] [--json]   list cull candidates to downvote/rm, most disposable first (lowest score, then stalest; default ${STALE_DEFAULT_LIMIT})
  nb add    <shelf> "<lesson>" [--desc "<text>"]  add a lesson (exact dup skipped; a near-dup still adds but warns; rejected if too long, never truncated; --desc sets description only if absent)
  nb add    <shelf> -                      read the lesson from stdin (one line; multi-line is refused)
  nb vote   <shelf> <id|query> +1|-1       upvote/downvote an entry you used
  nb vote   <shelf> <id1,id2,…> +1|-1      batch: vote several ids at once with one delta (one lock, one write)
  nb merge  <shelf> <idA> <idB> "<merged>" consolidate two entries into one
  nb split  <shelf> <id|query> "<a>" "<b>" cut one overloaded entry into two (reverse of merge)
  nb rm     <shelf> <id|query>             delete an entry
  nb move   <from> <to> <id|query>         move an entry to another shelf, keeping its score (consolidate shelves)
  nb move   --all <from> <to> [--dry-run] [--allow-evict]  move every entry transactionally (dedups keeping max score, refuses evictions by default)
  nb describe <shelf> ["<text>"]           set the notebook's one-line description (no text → print the current one)
  nb describe <shelf> -                    read the description from stdin (one line; multi-line is refused)
  nb search <query> [prefix] [--any] [--limit N]  SECONDARY keyword fallback — scan all notebooks (surfacing is the primary path)
  nb stats  [<shelf>] [--since 7d] [--verbose] [--json] [--exit-code] usage analytics + anomaly & diagnostic-signal flags (--json emits the raw StatsReport)
  nb doctor [--json] [--exit-code]         read-only check of the notebooks dir for structural problems (conflict markers, lines without a score, control chars, case-colliding shelves, over-cap, 0-byte files, leftover temps, stale lock); --exit-code exits 3 if any are found
  nb path   [<shelf>] [--json]             print the notebooks dir, or a shelf's resolved file path (--json emits a {dir, shelf, path} object)
  nb path   --usage [--json]               print the resolved usage-log path (to tail -F or back it up)
  nb config [--json]                       print the effective (post-clamp) NB_* tunables + the NB_DIR/NB_SESSION/NB_ASCII string env vars as name=value (--json: tunables keyed by name, string vars under \`environment\`)
  nb enabled [--why] [--json]              print \`on\` or \`off\`: whether the agent-facing loop (hooks, retrospective, text \`nb list\`) is on in this directory
  nb project [--why] [--json]              print the project name of this directory (empty line when there is none)
  nb place  [--json]                       say where this directory's lessons live and why, and list the project folders under ~/.agent-notebook/projects
  nb place  own [--json]                   give this project its own notebook: create ~/.agent-notebook/projects/<project>/ and move its shelves there
  nb place  shared [--json]                move this project's shelves back to the shared notebook and remove its folder
  nb place  default [shared|own|ask] [--json]  say, or record, where the notes of every project are kept (never moves notes)
  nb brief  [--max-chars N] [--session <id>] [--hook <label>] [--welcome] [--json]  print what an assistant should see at the start of a session: instructions, the notebook index (default budget 9000 characters)
  nb retro  --session <id> [--work-dir <dir>] [--hook <label>] [--json]  print the end-of-task retrospective text the first time it is called for a session, nothing afterwards
  nb status [--json]                       say whether chats start the notebook here: two plain lines, then the details (read-only; exit 0 only when it is running)
  nb list   [prefix] [--limit N]          index notebooks richest-first: one line each (name, lesson count, description)
  nb ls     [prefix] [--limit N]          alias of \`nb list\`
  nb shelves [prefix] [--limit N]         alias of \`nb list\`
  nb roles  [prefix] [--limit N]          deprecated alias of \`nb list\` (still works)
  nb completion <bash|zsh>                print a shell-completion script to source (eval "$(nb completion bash)")
  nb --help                               show this help
  nb --version                            print the tool version

notes:
  - <shelf> is a notebook's name: one <shelf>.md file of lessons an agent needs in the
    same situations (see \`nb list\`).
  - add/vote/rm/merge/split/move/describe accept --json (after the subcommand): stdout is one JSON
    result object and nothing else; warnings/errors stay on stderr. Exit codes are
    unchanged (a too-long add still exits 1, a duplicate still exits 0).
  - \`--\` ends option parsing: every token after it is a literal operand, so a
    lesson/description/query that is itself flag-shaped is passed verbatim —
    \`nb add glossary -- --json\` stores the line \`--json\` (a bare trailing \`--\`
    is NOT a terminator, so \`nb vote <shelf> <id> --\` still means downvote).
  - \`nb move <from> <to> <id|query>\` relocates one entry to another shelf WITH ITS
    SCORE INTACT — the score-preserving consolidation \`add\`+\`rm\` cannot do (\`add\`
    resets to +1). It refuses, writing nothing, if source and target are the same
    shelf, the selector is absent/ambiguous, or the target already holds an
    exact duplicate; the moved entry is admitted like a newcomer, so a full target
    ages/evicts its stalest OTHER line, never the lesson you moved.
  - \`nb vote <shelf> <id1,id2,…> +1|-1\` votes SEVERAL entries with one delta in a
    single call — the end-of-session retro promoting/demoting a handful of lessons
    at once (N calls → 1, under one lock and one write). It is BATCH only when the
    operand is a comma-separated list of ≥2 BARE HEX ids (the ids \`nb show\` prints);
    a single token, or any comma-part that is not a bare hex id, stays one
    (possibly text) selector, so \`nb vote s "build, then test" +1\` is unchanged.
    Best-effort: each id is resolved independently, an unresolved one (stale or
    ambiguous) is reported on stderr WITHOUT aborting the rest, and the call exits
    non-zero only if NONE landed. \`--json\` emits the per-id result array.
  - \`nb add <shelf> -\` reads the lesson from stdin (one line, so a supervising agent
    can pipe it in without shell-quoting). It reads exactly one line: a trailing
    newline is stripped and multi-line input is REFUSED (exit 1), never flattened —
    one entry = one line. To store a literal single hyphen, use the library addEntry.
  - \`nb split\` is the reverse of \`merge\`: it replaces one overloaded entry with two,
    each inheriting the original's score. Each half is rejected (not truncated) if too
    long, and a split never creates a duplicate (the two halves must differ from each
    other and from every surviving entry, else the split is refused and nothing changes).
  - add/merge/rm/split/move/describe accept an optional \`--reason <code>\` (+ \`--note "<text>"\`), logged
    (never stored in the notebook) so each op's rate-by-reason becomes a diagnostic
    signal. The reason is always OPTIONAL (omit it rather than invent one — forcing it
    breeds filler), and an unrecognized code is accepted as \`other\` (kept in the note),
    never rejected, so a recurring one can later become its own code. Per-op codes:
      merge  duplicate  the two entries say the same thing — one is a reworded copy of the
                        other (e.g. "run build then test" + "build before running tests")
             other      any other motive (e.g. editing one and deleting the other was
                        cheaper than three calls); add \`--note\` to describe it
      rm     wrong      the lesson is incorrect or misleading — it should not have been
                        stored (e.g. "vitest needs Node 18" when it actually needs 20)
             obsolete   the lesson was true but no longer applies (e.g. a CLI flag the
                        tool has since removed, or a path that was refactored away)
             other      any other motive; add \`--note\` so a recurring one can emerge
      split  overloaded the entry crammed two distinct lessons into one line — cut apart
                        (e.g. "run build, then vitest" → "run build first" + "run vitest")
             other      any other motive; add \`--note\` so a recurring one can emerge
      move   consolidate folding a thin or redundant shelf into a broader one — two
                        situations turned out to be one (the usual reason to move)
             other      any other motive; add \`--note\` so a recurring one can emerge
      add    (no enum yet — free text only: use \`--note "<text>"\`; add's codes will emerge
             from mined notes rather than be guessed up front)
      describe (no enum yet — free text only, like add; the flags are accepted and logged so
             a code learned from the other write commands is never stored as the description)
  - \`nb describe <shelf> "<text>"\` sets the notebook's one-line description, stored as a
    leading \`# desc: <text>\` comment in the file; \`nb describe <shelf>\` (no text) prints the
    current one. The description is a *trigger* — "the situation in which you should open me" —
    so \`nb show\` and a bare list can tell what a notebook is for without reading its lessons.
    It is capped like a lesson (rejected, not truncated, if too long); an empty text clears it.
    A text operand of \`-\` reads the one-line description from stdin (multi-line refused), the
    same escape hatch \`add -\` offers so an agent can pipe it in without shell-quoting.
    The \`# key: value\` block round-trips through every mutation and never becomes a lesson.
  - \`nb list\` (aliases \`ls\`, \`shelves\`; \`roles\` is the deprecated old name) is the notebook index: one richest-first line per notebook —
    name, lesson count, and description — so you can pick which notebook to open WITHOUT reading any
    of them. Richest-first = most lessons first (ties by name). A notebook with no \`# desc:\` falls back
    to its bare base shelf's description marked \`(inherited)\` (when named \`<base>@<slug>\`), else its
    top-scored lesson marked \`(auto)\`. A bare \`prefix\` filters by name (the \`.\` namespace
    convention, e.g. \`nb list review.\`); \`--limit N\` bounds the rows (default ${LIST_DEFAULT_LIMIT}) so discovery
    cost stays flat as notebooks grow; \`--json\` emits the raw NotebookListing. An empty (zero-lesson,
    no-description) notebook is hidden — it is phantom debris with nothing to discover.
    Where \`nb enabled\` says off, the text form prints one line telling the agent to skip the notebook
    steps instead of the index (\`NB_ENABLED=1 nb list\` shows it anyway); \`--json\` is unaffected.
  - \`nb search <query> [prefix]\` is a DEMOTED, SECONDARY keyword fallback — the primary path is
    *surfacing* (a notebook is shown to you at session start, and \`nb list\` helps you pick one),
    because the lesson you most need is the one you would not think to search for. Reach for search
    only for a genuine known-item lookup. It is KEYWORD-ONLY (plain case-insensitive substring over
    the query's terms — no embeddings or semantic ranking): it scans every notebook's lessons and
    descriptions, AND-over-terms by default (\`--any\` for OR), and groups the hits by notebook,
    most-relevant-first, printing each lesson's id so you can \`vote\` it later. A bare \`prefix\` scopes
    by name (the \`.\` convention, e.g. \`nb search lock review.\`); \`--limit N\` bounds the notebook groups
    (default ${SEARCH_DEFAULT_LIMIT}, like \`nb list\`) so a common term can't dump every notebook — the header then
    reads "N of total"; \`--json\` emits the raw SearchResult. The limit shapes only what is shown: a
    \`failed-search\` coverage gap and the surfaced-id provenance are always computed on the full result.
    A search that finds nothing is also a signal: it is logged so a later \`add\` in the same session
    reads back as a \`failed-search\` coverage gap in \`nb stats\`.
  - \`nb stats\` also surfaces free *diagnostic signals* read straight from the usage log (no
    extra agent action): browse-without-use (a notebook shown in a session but no entry voted
    that session; the report ranks shelves by the share of sessions that voted, lowest first,
    and a low share suggests the description may over-promise), eviction-while-still-voted (the cap
    evicted an entry upvoted in the window, or whose score was still
    above the starting +1 — a useful lesson was lost),
    vote-reversal (the same entry upvoted in one session and downvoted in another — correct but
    mis-aimed), and failed-search (a search returned nothing and a lesson was then added in the
    same session — the coverage gap that search just exposed), and add-burst (one session accepted
    more than NB_ADD_BURST_N adds into one shelf — on a full shelf that shortens how long the other
    lessons survive). Each shelf row also shows its adds and, when full, ~retention (cap ÷ adds/day:
    about the most time a never-voted lesson gets; downvotes on other lessons can stretch it). They
    need \`NB_SESSION\` set to attribute calls to a session; \`--json\` includes them as \`signals[]\` in
    the StatsReport.
  - \`nb stats\` also reports the named *surfacing metrics* (as \`surfacing\` in the StatsReport):
    coverage (novel-add rate), recall-miss (dedup-block rate — the headline alarm: a stored lesson
    was re-derived, not surfaced), precision-miss (downvote rate on pushed lessons, read beside
    recall so "surface everything" can't look free), serendipity (share of upvotes on lessons that
    arrived unbidden — not pulled by a same-session search; an approximate proxy, not a bound — #114),
    and a coverage×surfacing readout
    (healthy / surfacing-failure / coverage-building / churny). Every rate is conditioned on add/vote
    *attempts* (robust to a lazy agent) and gated on *engagement* — only sessions with a vote are
    scored, so an uninstrumented session isn't mistaken for "healthy quiet". A rate is \`null\` (shown
    \`—\`) when there's no data. Needs \`NB_SESSION\` set to attribute calls to a session.
  - when NO session is engaged anywhere in the window, \`nb stats\` splits the cause instead of one
    vague line: \`NB_SESSION\` unset, the retrospective nudge not landing (a notebook was opened but
    never voted), or the SessionStart hook not wired (lessons stored but nothing read them). The
    counts are \`surfacing.engagementDiagnosis\` in \`--json\` (\`null\` once any session is engaged).
  - \`nb stats --exit-code\` turns the anomaly detector into a drop-in health gate: it exits 3
    (distinct from 1=handled error, 2=unknown command) when the window holds >=1 anomaly, and 0
    otherwise, so \`nb stats --exit-code >/dev/null || alert\` fires on loop/went-silent/high-error-rate.
    The flag is opt-in — WITHOUT it \`nb stats\` always exits 0 regardless of anomalies. It composes
    with \`--since\`/\`<shelf>\`/\`--json\` (the exit code reflects the same filtered window that is printed).
  - a notebook holds at most 50 lines; each lesson is one line of at most 200 chars.
  - an over-long add is REJECTED (exit 1), never truncated — rewrite shorter and retry.
  - when full, the LOWEST-scored line is evicted (ties: stalest — the least recently touched line).
  - every \`nb show\` line begins with the entry's short stable <id>; pass that id to vote/rm/merge
    (a unique id prefix works too). A unique text substring also selects an entry; an ambiguous one is refused.
  - storage: $NB_DIR or ~/.agent-notebook/notebooks/<shelf>.md (plain text, git-diffable).
  - \`nb config\` prints every effective (post-clamp) tunable as \`name=value\`, each read from the live
    getter the hot path uses, so you never re-derive it by hand from the env var, its default and its
    clamp. Each line is tagged with its source: \`(default)\` (the var is unset), \`(env NB_*)\` (the var is
    set), \`(.nb.json)\` (the notebooks folder's settings file sets maxChars), or \`(derived …)\`.
    A set value that was rewritten or thrown away is annotated: it is still the post-clamp effective value,
    but the tag names \`clamped\`/\`ignored\` (with the raw value) so it never reads
    as if honored. A trailing section then prints the three behavior-critical STRING env vars — \`NB_DIR\`
    (storage), \`NB_SESSION\` (the id the usage/engagement diagnostics group by), and \`NB_ASCII\` (rendering
    mode) — each tagged \`(env)\`/\`(default)\`. Any \`NB_*\` var nb does not read is listed as \`unrecognized\`
    (with a did-you-mean hint when one is close); informational only. \`--json\` emits one object keyed by tunable name, each
    \`{ value, source, env, status, rawValue }\`, plus an \`environment\` key holding the string vars
    (\`{ value, source }\` each) and an \`unrecognized\` array. Read-only — it mutates nothing, and is
    scoped to CONFIGURATION (the knobs), distinct from \`nb stats\` (usage, anomalies, engagement).
  - \`nb enabled\` prints \`on\` or \`off\` for the current directory, so a harness hook can stay quiet in a
    repository where the notebook loop is switched off. \`NB_ENABLED\` decides first (\`0\`/\`false\`/\`no\`/\`off\`
    = off, any other non-blank value = on); otherwise \`git config nb.enabled\` (\`git config nb.enabled false\` in
    one repository, \`--global\` for all of them); otherwise on. A missing \`git\` or an invalid value resolves to
    on, with a warning on stderr. \`--why\` adds which input decided. Read-only; it switches off only the hooks
    that ask it and the text \`nb list\` index, never the other \`nb\` commands.
  - \`nb project\` prints the project name of the current directory: \`NB_PROJECT_SLUG\` when set (no git runs);
    otherwise the git \`origin\` remote's path with its segments joined by \`-\` (\`git@github.com:acme/app.git\` gives
    \`acme-app\`, the host left out); otherwise the name of the repository's folder; outside a git repository, or
    when git is missing, slow or refuses the folder, nothing (an empty line). Every name is lower case
    \`[a-z0-9._-]\`, at most 100 characters. A remote URL is never printed, and one holding anything but
    \`[A-Za-z0-9._~/-]\` in its path (a token, \`%\`, a space) gives the folder name instead. \`--why\` adds which
    rule decided, and the name nb 0.12 gave the retrospective's \`{project}\` when it differs; \`--json\` prints \`{name, source, reason}\` with \`source\` one of \`env\`/\`remote\`/\`folder\`/\`none\`.
    Read-only; exit 0 in every runtime state.
  - \`nb place\` says where the lessons of this directory live. A project has its own notebook when the folder
    \`~/.agent-notebook/projects/<project>/\` exists (\`<project>\` is what \`nb project\` prints, from
    \`NB_PROJECT_SLUG\` or the git remote); otherwise it uses the shared notebook. \`NB_DIR\`, when set, wins and
    project folders are not used. When nb cannot tell (git timed out or refused the folder), every notebook
    command refuses and nothing is read or written. A shelf \`<x>@<project>\` of a project with its own folder
    is written only from that project. Read-only; exit 0. \`nb place own\` creates the folder (mode 0700) and
    moves the project's \`<x>@<project>\` shelves into it, whole files, scores kept; run again, it moves what
    is left. It refuses when \`NB_DIR\` is set or the name comes only from the repository's folder.
    \`nb place shared\` moves every shelf of the folder back and removes it; it refuses when a shelf name is
    already in the shared notebook or the folder holds anything else (\`.git\`, \`.nb.json\`).
    \`nb place default\` says where the notes of every project are kept (shared, own or ask; none chosen means
    shared); \`nb place default own\` records the choice, and the next chat in a project makes its own folder, empty,
    when nothing of it is in the shared notebook yet. Notes are never moved by it. \`--json\` prints \`{default, source}\`.
  - \`nb status\` says whether chats start the notebook here. It prints two plain lines (what is the case, what to do
    next), a blank line, then details: the version, the switch, where the lessons live, the last chat starts it
    saw, and, in a final group you may want to remove before posting, names and paths. The verdict is \`running\`,
    \`not_seen\`, \`off\`, \`place_unknown\` or \`broken\`; \`--json\` prints them as fields (no paths). It reads the
    usage log and shelf names only, writes nothing (not even a usage row) and takes no lock. It shows that the start
    step ran, not that the assistant read the list. Exit 0 only when it is running, else 1.
  - \`nb brief\` prints what an assistant should see at the start of a session: the instruction lines,
    one line framing the lessons as notes from earlier agent runs, and the index (\`nb list\`, indented;
    grouped into project, domain and global shelves by \`NB_PROJECT_SLUG\` or, when it is unset and a shelf
    name holds \`@\`, by the name \`nb project\` derives from the git remote; the global one named
    by \`NB_GLOBAL_SHELF\`, default \`global\`). Where \`nb enabled\` says off it prints one line saying so. Over
    \`--max-chars\` (default 9000; 0 = no budget) the shelves with the fewest lessons are dropped and the
    last line says how many. Every name and description is made safe to show a model (control characters
    and line separators become \`\\uXXXX\`). It reads no hook payload and exits 0 in every runtime state;
    \`--json\` prints \`{outcome, text}\`. \`--welcome\` (the plugin's hook adds it on a fresh start) lets it print the
    one-time set-up note first, for a person who has not set the notebook up; without it nothing changes.
  - \`nb retro --session <id>\` prints the end-of-task retrospective text the first time it is called for that
    session and nothing afterwards, so a harness's stop hook can call it on every stop. "First" is decided by
    creating \`<NB_DIR>/.retro-<id>\` exclusively (the file the 0.12 example Stop hook creates, so an old copied
    hook and this command nudge once between them); \`.retro-*\` files older than \`NB_RETRO_TTL_DAYS\` (7) are
    then removed. It prints nothing where \`nb enabled\` says off, here or in \`--work-dir\` (the directory the
    assistant last worked in; an off there releases the claim). \`NB_RETRO_EXTRA_PROMPT\` (an absolute path to a
    regular file of at most 64 KiB) is appended, with \`{project}\` and \`{session}\` filled in. \`--hook <label>\`
    is set by an adapter and recorded in the usage row's note column. It reads no hook payload and exits 0 in
    every runtime state; \`--json\` prints \`{outcome, text, session}\`.
  - \`nb completion <bash|zsh>\` prints a static, dependency-free completion script to stdout.
    Source it with \`eval "$(nb completion bash)"\` (or the zsh form) to tab-complete the command set
    and, where a command takes a shelf, existing shelf names (looked up via \`nb list\`, guarded so it
    never hangs or errors your shell). The emitted scripts are also shipped under \`examples/completion/\`.

docs: https://github.com/jeanibarz/agent-notebook`;

/**
 * Per-command help (issue #370): the usage line(s) for `cmd` plus the `notes:`
 * bullets whose first line names it, sliced out of `HELP` so the scoped text can
 * never drift from the full one. Aliases share their canonical command's lines
 * (`ls`/`shelves`/`roles` → `list`; `help`/`version` → the `--help`/`--version`
 * lines). Returns null for a word that is not a known command.
 */
export function scopedHelp(cmd: string): string | null {
  if (!(KNOWN_COMMANDS as readonly string[]).includes(cmd)) return null;
  const tokens = cmd === 'help' ? ['--help'] : cmd === 'version' ? ['--version']
    : ['list', 'ls', 'shelves', 'roles'].includes(cmd) ? ['list', 'ls', 'shelves', 'roles'] : [cmd];
  const usageStart = HELP.indexOf('usage:');
  const notesStart = HELP.indexOf('notes:');
  const docsStart = HELP.indexOf('\ndocs:');
  const usage = HELP.slice(usageStart, notesStart).split('\n').filter((l) => {
    const m = /^ {2}nb (\S+)/.exec(l);
    return m !== null && tokens.includes(m[1]);
  });
  const bullets = HELP.slice(notesStart + 'notes:\n'.length, docsStart).split(/\n(?= {2}- )/);
  const esc = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match command references (`` `nb <cmd> ``, `` `<cmd>` ``, or slash-joined
  // command lists like `add/vote/rm/merge/...`) rather than bare English words
  // such as "path" in `nb search`'s note (#710).
  const cmdRef = new RegExp(`\`nb ${esc}(?=[\\s\`])|\`${esc}(?=[\\s\`])|(?:^|[\\s/])${esc}/|/${esc}(?=[\\s/]|$)`);
  const notes = bullets.filter((b) => cmdRef.test(b.split('\n')[0]!));
  return [
    `nb ${cmd} — usage:`,
    ...usage,
    ...(notes.length ? ['', 'notes:', ...notes] : []),
    '',
    'nb --help shows every command.',
  ].join('\n');
}

/**
 * Emit a static, dependency-free shell-completion script for `nb completion
 * <bash|zsh>` (issue #187). The script is plain text printed to stdout — no
 * runtime dependency — and completes the fixed command set plus, for commands
 * that take a shelf, shelf names enumerated by shelling out to `nb list`. That
 * dynamic lookup is guarded in the emitted script so it can never hang or error
 * the user's shell: `nb list` is a local, offline, read-only call, its stderr is
 * swallowed, and any failure degrades quietly to no suggestions. The command set
 * is interpolated from `KNOWN_COMMANDS`, so a new command is completed the moment
 * it is added (a test pins the shipped `examples/completion/` scripts to this
 * output so they cannot drift). An unknown shell is a handled bad-args error.
 */
export function completionScript(shell: string): string {
  const commands = KNOWN_COMMANDS.join(' ');
  const shelfCase = SHELF_FIRST_COMMANDS.join('|');
  if (shell === 'bash') return bashCompletion(commands, shelfCase);
  if (shell === 'zsh') return zshCompletion(commands, shelfCase);
  throw new NbError('bad_args', `unknown shell "${escapeDiskName(shell)}" for \`nb completion\` — supported shells: bash, zsh`);
}

/** The bash completion script, with the command set and shelf-command case interpolated. */
function bashCompletion(commands: string, shelfCase: string): string {
  return `# nb (agent-notebook) bash completion — generated by \`nb completion bash\`.
# Load it into the current shell:   eval "$(nb completion bash)"
# Or install it where your shell sources completions, e.g. /etc/bash_completion.d/nb
# on many Linux distros, or "$(brew --prefix)/etc/bash_completion.d/nb" under Homebrew.
#
# Completes the fixed command set, and for commands that take a shelf it
# completes shelf names from \`nb list\`. The dynamic lookup is guarded so it can
# never hang or error your shell: \`nb list\` is a local, offline, read-only call,
# its stderr is discarded, and any failure degrades quietly to no suggestions.
_nb_complete() {
  local IFS=$' \\t\\n'
  local cur raw_cur trim cword orig_cword i w prev_was_at
  local -a words=()
  # Reset first: a path that offers nothing (e.g. a free-text operand) must clear
  # the reply, never leak stale candidates from the previous completion.
  COMPREPLY=()
  orig_cword=$COMP_CWORD
  raw_cur="\${COMP_WORDS[orig_cword]-}"

  # Reconstruct logical words split on \`@\` when COMP_WORDBREAKS contains \`@\`,
  # so \`shelf@project\` stays a single word at the right operand index.
  cur=""
  if [[ "\${COMP_WORDBREAKS-@}" == *@* ]]; then
    cword=-1
    prev_was_at=0
    i=0
    while [ "$i" -lt "\${#COMP_WORDS[@]}" ]; do
      w="\${COMP_WORDS[i]}"
      if [ "$w" = "@" ] && [ "\${#words[@]}" -gt 2 ]; then
        words[\${#words[@]}-1]="\${words[\${#words[@]}-1]}@"
        prev_was_at=1
      elif [ "$prev_was_at" -eq 1 ] && [ -n "$w" ]; then
        words[\${#words[@]}-1]="\${words[\${#words[@]}-1]}$w"
        prev_was_at=0
      else
        words+=( "$w" )
        if [ "$w" = "@" ] && [ "\${#words[@]}" -eq 3 ]; then
          prev_was_at=1
        else
          prev_was_at=0
        fi
      fi
      if [ "$i" -eq "$orig_cword" ]; then
        cword=$(( \${#words[@]} - 1 ))
        cur="\${words[cword]-}"
      fi
      i=$(( i + 1 ))
    done
    [ "$cword" -ge 0 ] || cword=\${#words[@]}
  else
    words=( "\${COMP_WORDS[@]}" )
    cword=$orig_cword
    cur="\${words[cword]-}"
  fi

  trim=""
  if [ "$raw_cur" = "@" ] && [[ "\${COMP_WORDBREAKS-@}" == *@* ]]; then
    trim="$cur"
  elif [ "$cur" != "$raw_cur" ] && [[ "$cur" == *"$raw_cur" ]]; then
    trim="\${cur%"$raw_cur"}"
  fi

  # Position 1: the subcommand itself.
  if [ "$cword" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${commands}" -- "$cur") )
    return 0
  fi

  # Later positions: offer shelf names only where an operand is a shelf.
  local cmd="\${words[1]-}"
  case "$cmd" in
    ${shelfCase})
      [ "$cword" -eq 2 ] || return 0 ;;
    move)
      [ "$cword" -eq 2 ] || [ "$cword" -eq 3 ] || return 0 ;;
    place)
      # \`nb place own|shared|default\`, then the choices of \`nb place default\`.
      if [ "$cword" -eq 2 ]; then
        COMPREPLY=( $(compgen -W "own shared default" -- "$cur") )
      elif [ "$cword" -eq 3 ] && [ "\${words[2]-}" = default ]; then
        COMPREPLY=( $(compgen -W "shared own ask" -- "$cur") )
      fi
      return 0 ;;
    *)
      return 0 ;;
  esac

  # Shelf names = the first field of each indented row of \`nb list\` (its header
  # line is flush-left, so the leading-space match skips it). stderr and any
  # failure are swallowed, so a broken or absent \`nb\` yields no completions
  # rather than an error.
  # NB_ENABLED=1 keeps the index on in a repository where the notebook is switched
  # off (\`nb enabled\`), so shelf names still complete there.
  local shelves cand
  shelves="$({ NB_ENABLED=1 nb list --limit ${COMPLETION_LIST_LIMIT} 2>/dev/null | awk '/^[[:space:]]/ {print $1}'; } 2>/dev/null)" || return 0
  while IFS= read -r cand; do
    [ -n "$cand" ] || continue
    [ "\${cand:0:\${#cur}}" = "$cur" ] && COMPREPLY+=( "\${cand#"$trim"}" )
  done <<< "$shelves"
  return 0
}
complete -F _nb_complete nb
`;
}

/** The zsh completion script, with the command set and shelf-command case interpolated. */
function zshCompletion(commands: string, shelfCase: string): string {
  return `#compdef nb
# nb (agent-notebook) zsh completion — generated by \`nb completion zsh\`.
# Load it into the current shell:   eval "$(nb completion zsh)"
# Or install it as an autoloaded function on your \$fpath, named \`_nb\`:
#   nb completion zsh > "\${fpath[1]}/_nb"   # pick a writable \$fpath dir; then restart zsh
# Both work: the trailing guard registers the function when the file is sourced
# (eval) and runs it directly when compinit autoloads it as \`_nb\`.
#
# Requires compinit (run \`autoload -U compinit && compinit\` once in ~/.zshrc).
# Completes the fixed command set, and shelf names (via \`nb list\`) where an
# operand is a shelf. The dynamic lookup is guarded so it can never hang or error
# your shell: \`nb list\` is a local, offline, read-only call, its stderr is
# discarded, and any failure degrades quietly to no suggestions.
_nb() {
  local -a _nb_commands
  _nb_commands=(${commands})

  # Position 1 (CURRENT counts from 1, with words[1] = "nb"): the subcommand.
  if (( CURRENT == 2 )); then
    compadd -a _nb_commands
    return 0
  fi

  local cmd=\${words[2]}
  local want_shelf=0
  case $cmd in
    ${shelfCase}) (( CURRENT == 3 )) && want_shelf=1 ;;
    move)         (( CURRENT == 3 || CURRENT == 4 )) && want_shelf=1 ;;
    place)
      # \`nb place own|shared|default\`, then the choices of \`nb place default\`.
      if (( CURRENT == 3 )); then
        compadd own shared default
      elif (( CURRENT == 4 )) && [[ \${words[3]} == default ]]; then
        compadd shared own ask
      fi ;;
  esac

  if (( want_shelf )); then
    # Shelf names = the first field of each indented row of \`nb list\` (its header
    # line is flush-left, so the leading-space match skips it). Only split and add
    # when the lookup produced output, so an empty list adds no empty candidate.
    # NB_ENABLED=1 keeps the index on in a repository where the notebook is switched
    # off (\`nb enabled\`), so shelf names still complete there.
    local _nb_list
    _nb_list="$({ NB_ENABLED=1 nb list --limit ${COMPLETION_LIST_LIMIT} 2>/dev/null | awk '/^[[:space:]]/ {print $1}'; } 2>/dev/null)"
    if [[ -n $_nb_list ]]; then
      local -a _nb_shelves
      _nb_shelves=(\${(f)_nb_list})
      compadd -a _nb_shelves
    fi
  fi
  return 0
}

# Dual-mode registration (the kubectl/helm idiom): when compinit autoloads this
# file as the \`_nb\` completion function, funcstack[1] is \`_nb\`, so just run it;
# when the file is sourced/eval'd instead, funcstack is empty, so register with
# compdef (the leading \`#compdef nb\` tag is then an inert comment).
if [[ "\${funcstack[1]}" == _nb ]]; then
  _nb "$@"
else
  compdef _nb nb
fi
`;
}
