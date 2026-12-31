# agent-notebook — Requirements & Design Rationale

This is the canonical specification of what `agent-notebook` is and why it is
built the way it is. It exists so that a design choice settled once is not
re-litigated or mistaken for a bug later (for example: "the on-disk file looks
unsorted — is that broken?" — no, see [DP-3](#dp-3)).

Requirements use RFC 2119 keywords (**SHALL**, **SHALL NOT**, **SHOULD**, **MAY**)
and carry a MoSCoW priority (**Must**, **Should**, **Could**, **Won't**). Each
load-bearing behavior links to the test that proves it; if you change a behavior,
change the requirement and its test together (see [Keeping this document honest](#keeping-this-document-honest)).

- **Source of truth for behavior:** `src/notebook.ts` (library: storage, cap-and-vote, search), `src/usage.ts` (the usage log), `src/stats.ts` (`nb stats`) and `src/cli.ts` (CLI dispatcher: single `switch (cmd)`, stdin reading and process guards), with the CLI's decomposed modules in `src/commands.ts` (pure command lists), `src/cli-args.ts` (flag/operand parsing), `src/cli-help.ts` (help text and shell completion), `src/cli-entries.ts` (single-shelf entry handlers), `src/cli-query.ts` (store-wide query, health, path, and listing handlers), `src/cli-session.ts` (place, layout, first-start, project, enabled, and loop handlers) and `src/cli-inspect.ts` (read-only `config` and `status` handlers), plus shared helpers in `src/render.ts` (the read-side report text), `src/config-report.ts` (`nb config`), `src/suggest.ts` (did-you-mean), `src/doctor.ts` (`nb doctor`), `src/enabled.ts` (`nb enabled`), `src/project.ts` (`nb project`, the project name) and `src/git.ts` (the one place a process, `git`, is started). `src/index.ts` is the package root that re-exports the three library modules.
- **Tests:** `src/notebook.test.ts`, `src/cli.test.ts`, `src/enabled.test.ts`, `src/project.test.ts`; the module layout and the published export list are pinned by `src/module-boundaries.test.ts` and `src/package-exports.test.ts`.
- **Design rationale (signals & self-observation):** [`self-observing-notebook.md`](./self-observing-notebook.md) — why the tool instruments itself and how engagement / coverage / recall / precision / serendipity are told apart.

---

## 1. Purpose & scope

`agent-notebook` is a bounded, voted, plain-text memory for AI agents: one small
file per shelf (a group of lessons an agent needs in the same situations), holding a short list of one-line lessons ranked by vote.
It has zero runtime dependencies and makes no network calls.

The product is deliberately narrow. Section [6. Non-goals](#6-non-goals-shall-not)
is as binding as the functional requirements — the non-goals are the product.

---

## 2. Glossary (ubiquitous language)

One definition per term, used identically in requirements, code, and tests.

| Term | Definition |
|------|------------|
| **Shelf** | One `<name>.md` notebook file: a group of lessons an agent needs in the same situations. Lessons are grouped by co-access (needed together), not by agent role, so an agent that opens a shelf can get the lessons it looks for plus ones it might not think to search for (see [DP-8](#dp-8)). A path-safe name (see [FR-SAFE-001](#fr-safe-001)); stored at `<NB_DIR>/<name>.md`. Formerly called a "role" (when notebooks were one per agent role); `role`/`roles` JSON keys, `listRoles`, `assertSafeRole` and `nb roles` remain as deprecated aliases. "Notebook" may still name the tool or a shelf's file in general prose. |
| **Namespace** | A recommended *convention*, not a storage layer: a `.`-delimited shelf-name prefix (e.g. `review.tests`, `review.correctness`) that clusters related notebooks lexically so `nb list <prefix>` / `nb search … <prefix>` can scope to a group. Recommended depth: no prefix or one level. A namespaced shelf is still one flat `<shelf>.md` file (see [FR-NAMESPACE-001](#fr-namespace-001)). |
| **Notebook** | The tool and its set of shelves; also the general word for a shelf's file (a bounded, newline-separated list of entries). Say *shelf* when you mean one file, one name or one argument. |
| **Entry** | One lesson = one line `"<score>\t<text>"`. The in-memory shape is `{ score: number; text: string }`. |
| **Lesson** / **text** | The single-line content of an entry, at most `maxChars` characters, no tab/newline. |
| **Score** | A signed integer: the capped running sum of +1/-1 votes on an entry (upvotes stop raising it at `NB_MAX_SCORE`, default `20`; `0` = uncapped). |
| **File order** / **recency order** | The order entries physically appear in the file — least-recently-*touched* first. A *touch* (a vote of either sign, an add, or a merge/split's new lesson) moves its entry to the end, and so does the staleness dock, so the top of the file is the **stalest** entry: the one that has gone longest since it was touched or docked. |
| **Touch** | An engagement with a specific entry that refreshes its recency: a `vote` (±1), an `add`, or the new lesson(s) a `merge`/`split` creates. A read (`show`/`search`) is not a touch. |
| **Display order** | The order `nb show` / `render` presents entries: score descending, ties broken by ascending file order (stalest first: least recently touched or docked). |
| **Stable id** | A 6-hex-character identifier derived from an entry's deduped text (`entryId`), not its position. |
| **Dedup key** | The normal form of a text (`dedupKey`), used for duplicate detection and the stable id: lower-cased, every character other than a–z, 0–9 and whitespace turned into a space, and runs of whitespace collapsed. Accented and non-Latin letters are word breaks, not letters. |
| **Selector** | The argument to `vote`/`rm`/`merge`/`split` that identifies an entry: a stable id (exact or unique prefix) or a unique case-insensitive text substring. |
| **Operation reason** | An optional, per-operation enum code (seed-and-grow, plus an `other` escape hatch and optional free-text note) recorded for a mutating op in the usage log — never in the notebook (see [FR-REASON-001](#fr-reason-001)). |
| **Metadata** | Optional leading `# key: value` comment lines at the top of a notebook file, carrying notebook-level context (not lessons). Skipped by `readEntries`, round-tripped through every mutation (see [FR-DESC-001](#fr-desc-001)). |
| **Description** | The `# desc:` metadata value: a one-line *trigger* ("the situation in which you should open me") that lets an agent decide whether to open a notebook without reading its lessons. Set/printed with `nb describe` (see [FR-DESC-002](#fr-desc-002)). |
| **Cap** | `maxLines` (max entries per notebook) and `maxChars` (max characters per lesson). |
| **Eviction** | Removing the lowest-scored entry (ties: stalest) when the notebook exceeds `maxLines`. The newcomer is never the one removed. |
| **Staleness decay** / **aging** | Docking one point from the stalest surviving entry, and moving that entry to the end of the file, each time a full notebook accepts a new lesson. A once-upvoted lesson that goes quiet eventually becomes evictable, and a run of adds docks the quiet lessons in turn instead of one lesson many times (see [eviction-and-aging.md](./eviction-and-aging.md)). |
| **Usage ring** | A bounded append-only log of CLI calls (`.nb-usage.log`) that `nb stats` reads. |

---

## 3. Design principles (the load-bearing choices + rationale)

These are the invariants the rest of the spec rests on. Each is a decision that
is easy to "fix" into a bug, so the rationale is recorded here.

<a id="dp-1"></a>
### DP-1: The cap and the vote are the whole mechanism — **Must**
There SHALL be no decay curve, relevance scoring, scheduler, or background job.
An entry's survival is decided only by its vote score relative to others and the
`maxLines` cap.
**Rationale:** The thesis of the tool is that bounded + voted is sufficient agent
memory without the machinery (embeddings, aging) that "memory" usually invites.
Adding any such mechanism contradicts the product (see [6. Non-goals](#6-non-goals-shall-not)).

<a id="dp-2"></a>
### DP-2: One entry is exactly one line — **Must**
An entry SHALL serialize to a single line `"<score>\t<text>"`. Text SHALL contain
no tab, carriage return, or newline (collapsed to single spaces by `sanitizeLesson`).
**Rationale:** Keeps the file trivially `cat`/`grep`/`diff`-able and keeps the tab
as an unambiguous field separator. Multi-line notes are a non-goal.

<a id="dp-3"></a>
### DP-3: Storage order is recency order; display order is by score — **Must**
The notebook file SHALL be stored in **recency order** — least-recently-*touched*
first — with a touch (a `vote` of either sign, an `add`, or a `merge`/`split`'s new
lesson) moving its entry to the END of the file. The staleness dock of
[FR-ADD-006](#fr-add-006) SHALL move the docked entry to the END as well, after the
newcomer(s) of the same call. Sorting by score SHALL happen only
at read/display time (`render`, `nb show`), and the injected/printed view SHALL be
score-descending with ties broken by ascending file order (stalest first).
**Rationale:**
- The line format carries no timestamp, but eviction needs to tell a *stale* high
  lesson from an *active* one (see [eviction-and-aging.md](./eviction-and-aging.md)).
  Last-touch order is that recency signal, carried by position at **zero character
  cost** — and it is the *right* signal: insertion order (the previous rule) is the
  FIFO trap, where a frequently-reused lesson looks as old as a dead one. The top of
  the file is therefore the stalest lesson, which is what the staleness-decay and the
  eviction tie-break act on.
- The dock moves its entry too (issue #437). Left in place, the docked entry stayed
  the stalest and took every following dock until it was evicted, so one session
  adding a few lessons could remove a well-voted lesson. Moved, each add docks the
  next quiet lesson in turn, and file order reads "longest since touched or docked".
- The cost: a `vote` is now a line *move* (a delete + an append, which git renders as
  a ~2-line move) rather than a 1-line in-place edit. This is the one diff cost the
  design accepts; everything else stays a small diff, and git is not required at all
  ([DP-6](#dp-6)).
- No migration: an existing file's insertion order is a fine *initial* recency order
  (older = staler, a fair prior), and an older binary still reads a reordered file
  (it ranks by score and addresses entries by content id ([DP-4](#dp-4))).
A raw `cat` of the file therefore looks unordered; read it with `nb show`.
*Proven by:* `notebook.test.ts` → `describe('display ordering ("moving" an entry)')` and the recency/aging tests under `describe('caps')`, including "the docked line moves to the end of the file, after the newcomer (#437)".

<a id="dp-4"></a>
### DP-4: Entry identity is content-derived and stable — **Must**
An entry's id SHALL be `sha1(dedupKey(text)).slice(0, 6)` — a function of content,
never of position.
**Rationale:** An agent reads `nb show` in one step and votes in another; between
them other entries may be added or reordered. A positional id would drift and cause
a vote to land on the wrong lesson. A content id does not move.
*Proven by:* `notebook.test.ts` → "a stable id keeps pointing at the same entry after reordering (regression)".

<a id="dp-5"></a>
### DP-5: Never silently mislead the agent — **Must**
Operations SHALL report honestly rather than pretend success:
- An over-long `add` SHALL be rejected, not truncated ([FR-ADD-004](#fr-add-004)).
- An `add` that evicts SHALL report the removed entry in `evicted`, so the agent
  knows its memory changed ([FR-ADD-005](#fr-add-005)).
- A `vote`/`rm`/`merge` selector that is ambiguous or unmatched SHALL refuse and
  list candidate ids, rather than act on a guess ([FR-SEL-002](#fr-sel-002)).
- A bad `nb stats --since` value SHALL warn on stderr, not silently filter.
- A call SHALL read and write the notebook [FR-PLACE-001](#fr-place-001) resolves for its
  working directory. It SHALL refuse, rather than fall back to the shared notebook, when it
  cannot tell which notebook that is, or when a write would put a shelf `<x>@<project>` of a
  project that has its own notebook anywhere but in that notebook (issue #548).
- A message file that exists but cannot be used (not a regular file, unreadable, empty, too large,
  holding NUL bytes, not UTF-8, a broken link, or in a folder inside `NB_DIR`) SHALL NOT be dropped
  silently: `nb brief` SHALL print one line where its block would have gone, and `nb config` SHALL say
  why ([FR-MSG-002](#fr-msg-002)). A folder that cannot be read, and a home folder that is not an
  absolute path, are said by `nb config` ([FR-CONFIG-004](#fr-config-004)).
- One exception, on purpose: a used retro message file that holds `{project}` or `{session}` is left out
  without a warning line where that placeholder has no value (no project name is found, or `--session ""`
  gave no session id). That is "not applicable here", not a broken file; `nb config` shows it
  ([FR-CONFIG-004](#fr-config-004)). A block without a placeholder is always added.
- The verdict `running` of `nb status` SHALL claim only that the start step ran: that `nb brief` or `nb retro`
  ran with a hook label for this project at that time. It SHALL NOT claim that the assistant received the
  text, read the list or used a lesson, and its output says so ([FR-STATUS-002](#fr-status-002), issue #558).
- The set-up note ([FR-SETUP-003](#fr-setup-003)) SHALL say what happened and no more than that: while a
  claim is `pending`, the only thing known is that the question was shown to the assistant in the text of a
  chat, so no output, document or log SHALL say that the user was asked or had answered; it says "the question
  was shown". A claim that cannot be written, a note that does not fit `--max-chars`, and a claim that cannot
  be read SHALL NOT print the note, so a question is never spent unseen.
**Rationale:** The notebook is an agent's memory of its own past; a silent
truncation or a mis-landed vote poisons future runs. A loud refusal is cheap to
recover from; a silent corruption is not.

<a id="dp-6"></a>
### DP-6: A call is a fast, deterministic, offline file edit — **Must**
Every operation SHALL complete locally with no network call and SHALL be
deterministic given the same inputs and files. The inputs of a call are its arguments,
the documented `NB_*` variables, the working directory and the git configuration read
there (by the commands that read it: `enabled`, `config`, the text form of `list`, `brief` and
`retro` of [§4.17](#fr-brief-001) (which also run git for the project key of
[FR-HEARTBEAT-001](#fr-heartbeat-001) when `--hook` is given), `project` of [§4.18](#fr-project-001), and every notebook command once a
project folder exists, [§4.19](#fr-place-001)), the entries of `~/.agent-notebook/projects/` when `NB_DIR`
is unset ([FR-PLACE-001](#fr-place-001)), the files `.layout` and `.seen-<name>` there ([FR-PLACE-005](#fr-place-005); not read when `NB_DIR`
is set, except by `nb place default`), the file `.first-start` there and the existence of `messages/`, of the notebook folder's shelf names, `.git` and `.nb.json`
([FR-SETUP-001](#fr-setup-001), only with `--welcome`), the `.git` entries of the working folder and its parents (on the paths of
issue #560), the `GIT_*` variables git
itself reads,
`PATH` (to find `git`), the home folder (the default `NB_DIR` and `projects/`, and the `messages/` folder
read by `brief` and described by `config`: its entries, its files and, for `config` only, their modification
times, [FR-MSG-001](#fr-msg-001)), the locale, the files
under `NB_DIR` (or the project folder in use), and the clock: `stats` and `doctor` report against the current time
(their `--since` window, a lock's age). For `brief` and `retro` the clock SHALL decide
side effects only (timestamps, removing an expired retrospective sentinel), never what
they print, with one named exception: the age of a `pending` `.first-start` decides whether the set-up note is printed
again ([FR-SETUP-002](#fr-setup-002)); §4.17 lists their inputs. The inputs of
`nb status` ([FR-STATUS-001](#fr-status-001)) are its arguments; `NB_DIR`, `NB_ENABLED`, `NB_PROJECT_SLUG`
and the home folder; the tail of the usage log(s), the names of shelf files and the entries of
`~/.agent-notebook/projects/`; the message files; `package.json` and `CHANGELOG.md` beside `cli.js`; git's
`nb.enabled` and the project-name reads in the working directory; and the clock, which decides the ages it
prints and the verdict's recency, never a write.
No call SHALL block, or read without bound, because of what a file it uses is: the usage log and its sidecars are
opened without blocking and read through a byte budget, and logging never waits for a lock
([FR-USAGE-005](#fr-usage-005), issue #576). A file system that stalls (a hung network mount) can still stall a call.
**Rationale:** Agent memory must be usable on every task without latency, cost, or
a dependency on an external service being up.

<a id="dp-7"></a>
### DP-7: Zero runtime dependencies — **Must**
Every distribution of the tool, the npm package and the Claude Code plugin's zip
([§4.22](#fr-plugin-001)), SHALL have no runtime `dependencies` and no `node_modules`;
it SHALL use only the Node.js standard library. The scripts that build or release a
distribution (`scripts/`) and the workflows are not the tool and ship in neither.
*Proven by:* `plugin-build.test.ts` → "package.json has the name, version, type, engines and license, and no dependencies or bin",
"the zip has no declaration files, no source maps and no node_modules" and
"dist/*.js is byte-equal to the repo's dist/*.js"; `pack-install.test.ts` →
"the tarball holds no plugin/ or scripts/ file and does hold the hook entry".
**Rationale:** The whole mechanism is small enough not to need them, and a memory
tool an agent calls constantly should not drag a dependency tree or its CVEs.

<a id="dp-8"></a>
### DP-8: Memory's job is to surface what the agent would not think to ask for — **Must**
The tool SHALL deliver lessons by *presentation* — injection at session start, and
(where an organization or discovery layer is built) structure that nudges the agent
toward the relevant notebook — rather than by requiring the agent to query for them.
A retrieval model that depends on the agent already knowing what to search for SHALL
NOT be the primary path ([NG-007](#ng-007)).
**Rationale:** The highest-value lesson is the one the agent would never think to
search for — if it already knew to look, it would scarcely need the memory. An agent
re-running a task does not know which past mistake is about to recur, and a search
returns only what you can already name, so it cannot catch the un-anticipated repeat.
This is why the notebook is *injected* at session start rather than queried, and why
lessons are *voted* ([DP-1](#dp-1)) — so a hard-won lesson the agent rarely re-derives
still survives to be re-presented. Any discovery or organization layer SHALL be judged
by how well it surfaces relevant lessons the agent did not ask for.

---

## 4. Functional requirements

### 4.1 Entry model & sanitization

<a id="fr-model-001"></a>
**FR-MODEL-001 (Must).** An entry SHALL be `{ score: number; text: string }` and
SHALL serialize as `"<±score>\t<text>"` (score always sign-prefixed).

<a id="fr-model-002"></a>
**FR-MODEL-002 (Must).** `sanitizeLesson` SHALL strip terminal-manipulating and
invisible characters, then replace any whitespace control (tab/CR/LF/VT/FF) with a space, collapse runs of
whitespace to one space, and trim — and SHALL NOT truncate. The stripped classes are:
C0 controls other than the whitespace ones it normalises (tab, LF, VT `U+000B`, FF `U+000C`, CR) (so ESC `U+001B`,
NUL `U+0000` and BEL `U+0007`); DEL (`U+007F`); C1 controls (`U+0080–U+009F`); bidi
embedding/override/isolate marks (`U+202A–U+202E`, `U+2066–U+2069`); and invisible
zero-width characters (`U+200B`, `U+2060`, `U+FEFF`); the soft hyphen (`U+00AD`); and the Unicode Tag block (`U+E0000–U+E007F`). It SHALL KEEP `U+200D` (ZWJ), the plain direction marks (`U+061C`, `U+200E`, `U+200F`, per [FR-MSG-002](#fr-msg-002)), and
the variation selectors so scripts and emoji ZWJ sequences survive. Because stored data may
predate this rule, the render paths (`render`, `list`, `search`, `show --json`, and
the `show`/`describe`/`list`/`search` text output) SHALL also strip these classes, so
a line written before the rule cannot emit a raw escape either.
*Acceptance:* `sanitizeLesson("a\n b\tc")` → `"a b c"`; a 50-char input stays 50 chars;
`sanitizeLesson("x\u001b[31my\u0000z\u202e!")` drops every listed character; a stored
ESC byte never reaches `show`/`list`/`search` output; emoji ZWJ and CJK text round-trip
unchanged; `sanitizeLesson("page1\fpage2")` → `"page1 page2"` (VT/FF stay whitespace) (issue #335).
*Proven by:* `notebook.test.ts` → the three `issue #335` tests in `describe('serialization round-trip')`, and `cli.test.ts` → `describe('printed output carries no raw control bytes (issue #335)')`.

<a id="fr-model-003"></a>
**FR-MODEL-003 (Should).** `readEntries` SHALL tolerate a hand-edited line with no
tab by treating its whole content as `text` with `score = 0`, and SHALL skip blank
lines.
**Rationale:** The file is advertised as human-editable; a hand edit must not crash a read.

<a id="fr-model-004"></a>
**FR-MODEL-004 (Must).** `readShelf` SHALL recognize a git merge-conflict marker line — a line-start
`<<<<<<<` or `>>>>>>>` followed by a space or the end of the line, or a bare `=======` (nothing else on
it) — and SHALL surface the first one as `ShelfContents.conflict` (`null` for a clean shelf) while still
parsing it exactly as before, so a read's stdout is unchanged. A lesson that merely contains `=======`
mid-line, and the ordinary hand-edited tab-less line ([FR-MODEL-003](#fr-model-003)), SHALL NOT be
treated as a conflict. When a shelf holds a marker: the read commands `show`, `list`, `search` and `stale`
SHALL still succeed (exit `0`) and print exactly what they printed before, plus one stderr warning naming
the shelf and the marker line, and `--json` stdout SHALL stay valid JSON, a clean store's `list`/`search` output byte-identical, and the stderr warning SHALL also be printed under `--json` (the conflicted
shelves appear in the additive `NotebookListing.conflicts` / `SearchResult.conflicts` /
`StatsReport.conflicts` field — emitted only when non-empty for `list`/`search`, always present (`[]` when clean) in the `stats` report, like `skipped`); and **every** mutation (`add`, `vote`,
`voteMany`, `merge`, `split`, `rm`, `move`, `describe`) SHALL refuse with exit `1`, a handled `NbError`
of class `corrupt` naming the shelf and the marker, and leave the file byte-identical — no data is
dropped or rewritten.
**Rationale:** A git-versioned notebook (the documented `nb-git-wrapper`/`nb-backup.sh` flow) that hits a
merge conflict would otherwise parse the markers as score-0 lessons and the next mutation would persist
them as real lessons, silently "resolving" the conflict and evicting real lessons ([DP-5](#dp-5)).
*Acceptance:* a shelf with `makes `nb add|vote|merge|split|rm|move|describe` exit `1` with `errorClass` `corrupt` and leaves the file
byte-identical, while `nb show|list|search|stale` exit `0` with the same stdout plus one stderr warning.
*Proven by:* `notebook.test.ts` → `describe('git merge-conflict markers are detected, never rewritten (issue #333)')`; `cli.test.ts` → `describe('a git merge-conflicted shelf warns on reads and refuses mutations (issue #333)')`.

### 4.2 `add`

<a id="fr-add-001"></a>
**FR-ADD-001 (Must).** `addEntry(dir, shelf, lesson)` SHALL sanitize the lesson, and
when it is accepted SHALL append a new entry with `score = 1` at the end of file
order, returning `{ added: true, reason: 'added', size, evicted }`.

<a id="fr-add-002"></a>
**FR-ADD-002 (Must).** An empty (post-sanitize) lesson SHALL be rejected with
`reason: 'empty'` and nothing stored.

<a id="fr-add-003"></a>
**FR-ADD-003 (Must).** A lesson whose dedup key equals an existing entry's SHALL be
rejected with `reason: 'duplicate'` and nothing stored.

<a id="fr-add-004"></a>
**FR-ADD-004 (Must).** A lesson longer than `maxChars` SHALL be rejected with
`reason: 'too-long'`, `length` set, and `overflow` set to `length - maxChars` (the
number of characters to trim, always ≥ 1); it SHALL NOT be truncated or stored. The
CLI SHALL report that overflow so the retry trims exactly that much rather than
guessing (issue #239). A lesson of exactly `maxChars` SHALL be accepted. *(See [DP-5](#dp-5).)*

*Proven by:* `notebook.test.ts` → `describe('caps')` → "rejects an over-length lesson instead of truncating it"; `cli.test.ts` → "an over-long add exits 1, is not stored, and tells the agent to retry" and "add --json on a too-long lesson emits reason:\"too-long\" on stdout but still exits 1".

<a id="fr-add-005"></a>
**FR-ADD-005 (Must).** When adding exceeds `maxLines`, eviction SHALL remove the
lowest-scored entries, breaking ties by stalest (lowest file index), until `maxLines`
remain, and SHALL NOT remove the just-added newcomer; the first removed existing entry
SHALL be reported in `evicted`. A cap *decrease* can evict many entries in one call, so
the result SHALL also carry an `evictedAll` array with **every** removed entry in storage
order (`evicted` is `evictedAll[0] ?? null`, so the single-eviction case is unchanged),
and the CLI SHALL report the extra count (issue #306). (See [eviction-and-aging.md](./eviction-and-aging.md).)

<a id="fr-add-006"></a>
**FR-ADD-006 (Must).** A newcomer SHALL always be admitted — there is no
`rejected-full`. When the notebook is full, after the eviction of
[FR-ADD-005](#fr-add-005) the stalest surviving entry (the topmost non-newcomer)
SHALL be docked one point (**staleness decay / aging**) and SHALL be moved to the
END of the file, after the newcomer. This runs *after* eviction, so the dock never
flips which entry is lowest. The decay is what prevents a once-upvoted lesson from
being immortal: it drifts to the top as fresher lessons are touched or docked, loses
a point, and goes to the back; with no vote it reaches the bottom score and is
evicted. Because the docked entry moves, an entry SHALL NOT be docked again until
every other entry that was present at its previous dock has been docked, voted on,
or removed (issue #437): a run of adds takes its points from the quiet lessons in
turn. The same rule applies to the dock a `merge`, `split` or
`move` causes. Decay fires ONLY when a notebook is over cap; a sub-cap notebook is
untouched. *(See [DP-1](#dp-1), [DP-3](#dp-3).)*

*Proven by:* `notebook.test.ts` → `describe('caps')` → "the docked line moves to the end of the file, after the newcomer (#437)", "a move into a full shelf and a split of a full shelf also send the docked line to the end (#437)", "a merge that overflows a lowered cap also sends the docked line to the end (#437)", "a run of unrelated adds docks each proven lesson once before it evicts a second one (#414, #437)", "40 unrelated adds into 20 stale +4 lessons and 30 unvoted ones evict none of the 20 (#437)", "each extra point buys an untouched lesson another pass of the decay (#437)" and "randomized: a lesson is docked again only after the decay has passed over the rest of the shelf [slow]".

<a id="fr-add-007"></a>
**FR-ADD-007 (Should).** On the CLI, a lesson operand of `-` SHALL mean "read the
lesson from stdin", so a supervising agent can pipe a lesson in without shell-quoting
it as an argument. The CLI SHALL read exactly one line: a single trailing line ending
(LF, CRLF, or a lone CR) SHALL be stripped, and input that still contains any line
break (`\n` or `\r`) SHALL be refused (exit 1, message on stderr) rather than
flattened — honoring "one entry = one line" ([DP-2](#dp-2)), since `sanitizeLesson`
would otherwise collapse the line breaks into a space. The resulting line SHALL go through the unchanged
[`addEntry`](#fr-add-001) (same empty/duplicate/too-long/eviction behavior; empty
stdin yields `reason: 'empty'`). Because `-` denotes stdin, the one-character lesson
`-` cannot be stored through this operand; a literal hyphen SHALL go through the
library `addEntry` or a non-dash quoted argument. *(See [DP-5](#dp-5).)*

<a id="fr-add-008"></a>
**FR-ADD-008 (Should).** An accepted add whose lesson is *not* an exact-normal-form
duplicate ([FR-ADD-003](#fr-add-003)) but whose lexical `similarity` to an
existing entry is ≥ the near-duplicate threshold (`NB_NEAR_DUP`, default `0.42`;
`0` disables the advisory) SHALL still be stored, and SHALL additionally surface a
**non-blocking advisory** that names the resembling entry (the most similar; ties
resolved to the earliest in storage order) and suggests a `merge` while stating that
it is word overlap and may be different. Leading boilerplate prefixes (`[tag]`,
`TRAP:`, `GOTCHA:`, `WORKS:`, `NOTE:`, `WARN:`, `BUG:`, case-insensitive) are
stripped for similarity scoring only (`dedupKey` and `entryId` stay untouched); on
shelves with ≥ 10 entries, shelf-local IDF downweighting (`log((N + 1) / (df + 1))`)
is used with empty/zero-weight guards. The advisory SHALL NOT block, reject,
reorder, or otherwise alter the add — a fuzzy match must never cause a silent loss
([DP-5](#dp-5)). The resembling entry's id SHALL be recorded in the usage log's
`collided` field on the (still `accepted`) row, so an accept-with-resemblance is a
measurable near-duplicate / paraphrase-miss signal, distinct from a hard
`dedup-blocked`. The check SHALL be deterministic, offline, and dependency-free — a
lexical overlap, not embeddings or semantic ranking ([NG-001](#ng-001)). *(On the CLI
the advisory goes to stderr with shared content words so stdout stays pipe-clean;
`--json` carries `nearId` without adding extra fields.)*
When the resembling entry is the very one this add evicts from a full shelf, the result
SHALL carry `nearEvicted: true`, the CLI SHALL print a note that does not suggest an
`nb merge` naming the (no longer present) id, and the usage log's `collided` field SHALL
still record that id.
*Proven by:* `notebook.test.ts` → `describe('near-duplicate advisory (FR-ADD-008)')`;
`notebook.test.ts` → "strips leading boilerplate prefixes for similarity only, leaving dedupKey and entryId intact"
and "shelf-local IDF downweights shared boilerplate only when shelf has >= 10 entries and guards zero weight";
`cli.test.ts` → "a resembling add still stores the lesson, warns on stderr, and logs the
accepted row with the near-match id (FR-ADD-008)" and "a resembling add --json carries nearId; a
dissimilar add does not warn"; `notebook.test.ts` → "an evicted near-match is flagged
nearEvicted; a surviving one is not"; `cli.test.ts` → "an add whose near-match it evicts
prints no nb merge suggestion but still logs the id".

*Acceptance (table):*

| Precondition | Input | reason | Stored? |
|---|---|---|---|
| empty notebook | `"lesson"` | `added` | yes, score +1 |
| contains `dedupKey`-equal line | exact-normal-form duplicate | `duplicate` | no |
| contains a similar line (trigram, or shelf-local IDF when ≥ 10 entries; ≥ `NB_NEAR_DUP`) | same lesson reworded | `added` + advisory | yes, score +1 |
| `maxChars=30` | 50-char lesson | `too-long` | no |
| full, mixed scores, newcomer not lowest | new lesson | `added` | yes, lowest evicted |
| full, every entry outranks newcomer | new lesson | `added` | yes — lowest evicted, stalest survivor aged and moved to the end |

<a id="fr-add-009"></a>
**FR-ADD-009 (Should).** `nb add <shelf> "<lesson>" --desc "<text>"` (and `addEntry`'s
optional `opts.desc`) SHALL validate `--desc` as non-empty and `<= maxChars()`, refuse
with exit `1` (`bad_args` / `too_long`) **before** writing the lesson if the shelf already
has a non-empty `# desc:`, and otherwise write the description atomically alongside the
lesson. When adding to an existing undescribed shelf with `>= 5` entries (and no inherited
base-shelf `# desc:`), the CLI SHALL emit a non-blocking 1-line stderr nudge to run
`nb describe`; read-only `nb show` SHALL NOT emit it. An unreadable base-shelf file SHALL
NOT fail the already-committed `add`.
*Proven by:* `notebook.test.ts` → "addEntry opts.desc sets description atomically and refuses conflict or over-length before writing";
`cli.test.ts` → "nb add --desc sets description atomically, refuses conflicts, and handles flag-shaped values"
and "nb add nudges for nb describe on existing undescribed shelves with >= 5 entries (not on show or inherited)".

### 4.3 `vote`

<a id="fr-vote-001"></a>
**FR-VOTE-001 (Must).** `vote(dir, shelf, selector, delta)` SHALL accept `delta` of
only `+1` or `-1`; any other value SHALL throw.

<a id="fr-vote-002"></a>
**FR-VOTE-002 (Must).** A vote SHALL add `delta` to the selected entry's score and,
as a *touch*, SHALL move that entry to the END of file order (it is now the
most-recently-touched). Both signs count — a downvote is engagement too; the low
score, not the position, is what makes an entry an eviction target, so moving a
downvoted entry to the fresh end never shields it. *(See [DP-3](#dp-3).)*

<a id="fr-vote-003"></a>
**FR-VOTE-003 (Should).** Scores MAY go negative (a repeatedly downvoted lesson), and
such entries SHALL be evicted first under [FR-ADD-005](#fr-add-005).

<a id="fr-vote-004"></a>
**FR-VOTE-004 (Should).** Upvotes (`delta > 0`) in `vote` and `voteMany` SHALL stop
raising an entry's score at `maxScore` (`NB_MAX_SCORE`, default `20`, range `0`–`10000`;
`0` = uncapped). When `maxScore > 0` and an entry's score is already `>= maxScore`, an
upvote SHALL leave the score unchanged (so legacy entries above the ceiling descend gently
via normal aging docks without a cliff), still move the entry to the fresh end, log
`outcome: 'up'`, and return `capped: true` (emitted on `--json` when `true`). `nb show`
SHALL display `(max)` beside `[+N]` when `maxScore > 0 && score >= maxScore`.
*Proven by:* `notebook.test.ts` → `describe('score ceiling (NB_MAX_SCORE)')`.

### 4.4 Selector resolution (shared by vote/rm/merge/split/move)

<a id="fr-sel-001"></a>
**FR-SEL-001 (Must).** Resolution SHALL try, in order: (1) if the selector is hex,
match it as a stable id by exact value or unique prefix; (2) otherwise, or if the
hex matched zero or many ids, match it as a unique case-insensitive substring of the
text. A step SHALL be used only when it identifies exactly one entry. A hex selector
shorter than a full id that uniquely prefixes one id but is also a substring of the
text of a *different* entry SHALL be refused as `ambiguous_selector`, listing both
entries; a full 6-character id that equals an entry's id SHALL resolve directly,
whatever other entries' texts contain.
**Rationale:** Lets hex-looking real words (e.g. "dead", "cafe", "add") still resolve
as text when they are not an id.

<a id="fr-sel-002"></a>
**FR-SEL-002 (Must).** If no step yields exactly one entry (zero or multiple matches),
resolution SHALL throw an error that lists the candidate entries with their ids, and
SHALL NOT mutate anything. *(See [DP-5](#dp-5).)*

### 4.5 `merge`

<a id="fr-merge-001"></a>
**FR-MERGE-001 (Must).** `merge(dir, shelf, selA, selB, merged)` SHALL require two
distinct entries (SHALL throw if they resolve to the same one), replace both with a
single entry whose text is the sanitized `merged`, and give it `max(scoreA, scoreB)`.

<a id="fr-merge-002"></a>
**FR-MERGE-002 (Must).** `merge` SHALL reject an empty or over-`maxChars` merged
lesson (throw, leaving both sources intact), and SHALL drop any pre-existing entry
whose dedup key equals the merged text so the merge never creates a duplicate. It SHALL
report each such absorbed entry (text and score) in the result's `absorbed` array (empty
when none), and the CLI SHALL name each one with its score on the human line and in
`--json`, because the merged entry does not inherit the absorbed entry's score.
*Proven by:* `notebook.test.ts` → the `merge` test that drops a third dedup-equal entry and "a merge with no third match reports nothing absorbed (issue #454)"; `cli.test.ts` → "merge names a third lesson it absorbed, with its score, in text and --json (issue #454)".

In addition, `merge` returns `sourceScores` (original scores aligned with `sources`), and
human CLI output includes both original IDs/scores alongside the merged ID.
*Proven by:* `notebook.test.ts` → "merge and split return original source scores";
`cli.test.ts` → "merge: \"1 line\" when the merge leaves one, \"2 lines\" when it leaves two".

### 4.6 `split`

<a id="fr-split-001"></a>
**FR-SPLIT-001 (Must).** `split(dir, shelf, selector, lessonA, lessonB)` — the reverse
of `merge` — SHALL replace the uniquely selected entry with two entries whose texts are
the sanitized `lessonA` and `lessonB`, each inheriting the original entry's score. It
SHALL return `{ size, source, ids: [idA, idB] }` and SHALL obey the `maxLines` cap
(trimming the lowest-scored entry after the net addition, per the **Eviction** rule). An
empty notebook SHALL throw.
**Rationale:** An agent that recorded two lessons crammed into one line should be able
to cut it cleanly; `merge` had no inverse. The split rate is also a diagnostic — rising
splits mean entries are getting too coarse / the one-line discipline is strained.

<a id="fr-split-002"></a>
**FR-SPLIT-002 (Must).** `split` SHALL be atomic and SHALL NOT create a duplicate: it
SHALL reject (throw, leaving the original intact, nothing written) an empty or
over-`maxChars` half, two halves that share a dedup key, or a half whose dedup key
equals a *surviving* entry's. A half MAY equal the entry being split, since that entry
is removed. Over-long halves are rejected, never truncated ([DP-5](#dp-5)).
*Proven by:* `notebook.test.ts` → `describe('split')` and `cli.test.ts` → `describe('split (issue #68)')`.

`split` also returns `sourceScore` (the replaced entry's original score), and human CLI
output echoes the replaced ID, original score, and both produced IDs.
*Proven by:* `notebook.test.ts` → "merge and split return original source scores";
`cli.test.ts` → "split: \"2 lines\" on a one-lesson shelf, \"1 line\" when a cap of 1 evicts a half".

### 4.7 `rm`

<a id="fr-rm-001"></a>
**FR-RM-001 (Must).** `remove(dir, shelf, selector)` SHALL delete the uniquely
selected entry and return its text and score. An empty notebook SHALL throw. On the CLI,
human output prints a return-slip receipt containing the entry ID, score, and POSIX
single-quoted text; when `score >= 3`, it also notes that re-adding resets score to `+1`
while git history keeps the original score.
*Proven by:* `cli.test.ts` → "rm receipt includes id, score, POSIX single-quoted text, and score>=3 warning".

### 4.7a `move`

<a id="fr-move-001"></a>
**FR-MOVE-001 (Must).** `move(dir, fromShelf, toShelf, selector)` SHALL remove the
uniquely selected entry from `fromShelf` and insert it into `toShelf` **with its score
carried over unchanged**, returning `{ reason, text, score, id, fromSize, toSize,
evicted, collidedId?, created?, similarShelves? }` (`created`/`similarShelves` per
[FR-NOTE-001](#fr-note-001)). The inserted entry SHALL be treated as a newcomer for the
`maxLines` cap — a *touch* (so it lands at the fresh end, [DP-3](#dp-3)) and *protected*
like any newcomer ([FR-ADD-006](#fr-add-006)), so a full target ages/evicts its stalest
*other* line and never drops the lesson just moved. This is the
score-preserving relocation `add`+`rm` cannot express: `add` enters at the `+1` floor,
discarding the vote capital the move must keep.
**Rationale:** "Shelves are chosen by situation" needs an inverse — when two situations
turn out to be one, their shelves must be consolidable without the tool resetting scores
(issue #103). The score lives in the entry line the tool owns, so only the tool can
relocate it losslessly under its own lock and eviction rules.

<a id="fr-move-002"></a>
**FR-MOVE-002 (Must).** `move` SHALL refuse, writing NOTHING to either shelf, when: the
source and target are the same shelf (throw); the source is empty (throw); the selector
is absent or ambiguous (throw, per [FR-SEL-002](#fr-sel-002)); or the target already
holds an entry with the moved lesson's dedup key (identical once case is ignored and every character other than a–z and 0–9 is read as a word break), in which case it
SHALL return `reason: 'duplicate'` with the colliding entry's `collidedId` and leave
both shelves untouched (same dedup rule as `add`/`merge`, so a move never creates a
duplicate). On success it SHALL persist the target before removing from the source, so
an interruption between the two writes duplicates the lesson across shelves rather than
losing it (a "no loss of a voted lesson" guarantee).
*Proven by:* `notebook.test.ts` → `describe('move …')` and `cli.test.ts` → `describe('nb move …')`.

<a id="fr-move-003"></a>
**FR-MOVE-003 (Should).** `moveAll(dir, fromShelf, toShelf, { dryRun?, allowEvict? })`
(`nb move --all <from> <to> [--dry-run] [--allow-evict]`) SHALL relocate every entry of
`fromShelf` into `toShelf` inside a single lock: exact-duplicate collisions keep the
target entry with `max(target.score, source.score)`; `fromShelf`'s `# desc:` is copied to
`toShelf` only when `toShelf` lacks one; any eviction is refused by default (exit `1`,
writing nothing) unless `--allow-evict` is set; `--dry-run` writes nothing and reports the
counts and any entries that would be evicted; the target is persisted before unlinking
`<from>.md` (unlinked only when 0 entries remain, never on refusal or dry-run). Usage
rows cap `entries` at the first 20 moved IDs.
*Proven by:* `notebook.test.ts` → `describe('moveAll (transactional nb move --all)')` and
`cli.test.ts` → `describe('nb move --all (transactional shelf consolidation)')`.

### 4.8 `show` / `render`

<a id="fr-show-001"></a>
**FR-SHOW-001 (Must).** `render` SHALL output one line per entry as
`"<id>  [<±score>]  <text>"` in display order ([DP-3](#dp-3)).

<a id="fr-show-002"></a>
**FR-SHOW-002 (Should).** An empty notebook SHALL render a friendly, non-error
message naming the shelf.

<a id="fr-show-003"></a>
**FR-SHOW-003 (Should).** `staleCandidates(dir, shelf, limit?)` SHALL rank a
shelf's lessons by eviction priority — lowest score first, ties broken by stalest
(lowest file index) — and return them most-disposable-first, truncated to `limit`
(default 10 on the CLI), with the full pre-`limit` `total` and the `exists` flag
([FR-SHOW-… / issue #166](#fr-show-001)). It SHALL be strictly read-only: no
score change, no reorder, no removal. The `nb stale <shelf>` command surfaces this
ranking on ANY shelf (not only a full one) so the retrospective can downvote/`rm`
the weakest lessons by id, reviving the curation loop ([DP-1](#dp-1)); a missing
shelf is reported like `show` (stderr, exit 0). *(Issue #240; spun off from the
#223 usage audit's F3/F4.)*

*Proven by:* `notebook.test.ts` → `describe('staleCandidates (nb stale — cull candidates, issue #240)')`; `cli.test.ts` → `describe('nb stale — cull candidates (issue #240)')`.

<a id="fr-show-004"></a>
**FR-SHOW-004 (Should).** `nb show` SHALL accept one or more shelf operands and
present each one, in the given order, instead of silently dropping all but the
first. Under `--json` it SHALL emit the structured form via `showJson` /
`showJsonMany`: for a single shelf a lone `ShowResult` object
(`{role, shelf, description, entries, exists}`), and for two or more a per-shelf
`ShowResult[]` produced in one process (one consistent snapshot, no re-spawn).
A named shelf with no file SHALL report `exists: false` with `entries: []`, never
a silent empty ([DP-5](#dp-5), [issue #166](#fr-show-001)). Each `--json` entry
SHALL carry a `key`: the `dedupKey` normal form of its `text` (the same
form that derives its `id`: lower-cased, every character other than a–z, 0–9 and whitespace
turned into a space, runs of whitespace collapsed), so two
entries with an equal `key` are exact duplicates a caller can drop — including
across shelves. This path SHALL do NO cross-shelf dedup, reordering, scope
precedence, or similarity ranking: those stay caller policy, and `key` is an
equality signal only, never a near-duplicate or ranking score ([DP-8](#dp-8)).
*(Issue #286.)*

*Proven by:* `cli.test.ts` → `describe('show --json batch + per-entry key (issue #286)')`; `notebook.test.ts` → `describe('showJson key + showJsonMany batch (issue #286)')`.

### 4.9 Shelves & paths

<a id="fr-safe-001"></a>
**FR-SAFE-001 (Must).** A shelf name SHALL match `^[A-Za-z0-9](?:[A-Za-z0-9._@-]*[A-Za-z0-9])?$`,
SHALL NOT contain `..`, SHALL NOT be a reserved name (`README`, case-insensitive),
and SHALL be at most 128 characters long. `assertSafeShelf` SHALL throw otherwise (escaping the quoted name with `escapeDiskName(JSON.stringify(shelf))` so C1, bidi, and Unicode Tag controls never leak raw; issue #700).
**Rationale:** The shelf is a path segment; the pattern and `..` check prevent
traversal outside `NB_DIR`, and the 128-character bound keeps `<shelf>.md` under
typical filename limits so an over-long name throws a friendly `invalid shelf name`
error instead of a bare `ENAMETOOLONG` stack. 128 fits `shelf@owner-repo` plus a suffix.
`README` is reserved because a `README.md` is the conventional git/backup artifact
in a notebook folder, not a notebook — reserving the name stops a write command
(`nb add README …`, `nb vote README …`) from ever creating or rewriting one.
*Proven by:* `notebook.test.ts` → "rejects path-traversal and unsafe shelf names"; "bounds shelf-name length with a friendly error before it becomes a filename"; "`README` is a reserved shelf name (issue #90): a write command cannot target it".

<a id="fr-shelves-001"></a><a id="fr-roles-001"></a>
**FR-SHELVES-001 (Should).** `listShelves` SHALL return the sorted stems of `*.md` files
in `NB_DIR`, excluding dotfile sidecars (`.nb-usage.log`, `.nb.lock`) and a
`README.md` (case-insensitive — it is a backup artifact, not a notebook; see
[FR-SAFE-001](#fr-safe-001)). It is the primitive the `list` index
([FR-LIST-001](#fr-list-001)) is built on; the `nb shelves` *command* is an alias
of `nb list`, not a bare-stems printer. `listRoles` is a deprecated alias bound to the
same function (`listRoles === listShelves`); `assertSafeRole` likewise aliases
`assertSafeShelf`. Both stay until a later release marked BREAKING.
*Proven by:* `notebook.test.ts` → "excludes a README.md so it is not a notebook (issue #90)"; "excludes README.md case-insensitively".

<a id="fr-path-001"></a>
**FR-PATH-001 (Should).** `nb path` SHALL print the notebooks folder in use (`NB_DIR`, or
the project folder of [FR-PLACE-001](#fr-place-001)); `nb path <shelf>` SHALL
print `<NB_DIR>/<shelf>.md` in that folder; `nb path --usage` SHALL print the resolved usage-log
path (`<NB_DIR>/.nb-usage.log`) — each a bare path (pipe-friendly, no decoration).
`--usage` is the only recognized flag; any other `--`-prefixed token is treated as
a shelf name and rejected by the safe-shelf check, so `--usage` cannot collide with
a shelf (a `--`-prefixed shelf name is unreachable). **Rationale:** the usage-log
filename is an internal detail a supervisor must not hard-code to tail/back it up
([#169](https://github.com/jeanibarz/agent-notebook/issues/169)) — the same
`$NB_DIR/<file>` coupling `nb path` was introduced ([#14](https://github.com/jeanibarz/agent-notebook/issues/14)) to remove.
`NB_DIR` SHALL have a single leading `~` (or `~/…`; `~\…` on Windows) expanded to
the home directory before use, so a value set from a source without shell expansion
(`settings.json` `env`, systemd, cron, `.env`) resolves like its shell equivalent
instead of creating a literal `~` directory
([#334](https://github.com/jeanibarz/agent-notebook/issues/334)); `~user/…`,
absolute and relative values are used verbatim. The shipped helper scripts under
`examples/` (git wrapper, janitor, backup, retrospective hook) SHALL resolve `NB_DIR` the
same way.
*Proven by:* `cli.test.ts` → the `path --usage …`, `path with an unrecognized
--flag …` and `NB_DIR with a leading ~ is expanded … (issue #334)` cases;
`notebook.test.ts` → `NB_DIR leading-tilde expansion (issue #334)`;
`examples-nb-dir-tilde.test.ts` (the helper scripts).

<a id="fr-list-001"></a>
**FR-LIST-001 (Should).** `listNotebooks(dir, {prefix?, limit?})` SHALL return the
notebook index — one `NotebookSummary {shelf, role, lessons, desc, auto}` per notebook (`role` is a deprecated copy of `shelf`, filled from the same value) —
ordered **richest-first** (descending `lessons`), ties broken by `shelf` name
ascending. `nb list` SHALL render it as a header line plus one aligned row per
notebook (name, lesson count, description); `ls`, `shelves` and the deprecated `roles` are aliases. When the default 50-row cap (no explicit `--limit`) leaves notebooks out, the output SHALL end with one flush-left `#` footer giving the number not shown and an `nb list [prefix] --limit <total>` command that lists them (issue #407); an explicit `--limit` and `--json` output are unchanged. Where the per-repository switch is off, the text form prints one line in place of the index ([FR-ENABLED-004](#fr-enabled-004)).
**Rationale:** Level 1 of progressive disclosure for epic [#73](https://github.com/jeanibarz/agent-notebook/issues/73) — the always-readable index an agent consults to decide *which* notebook to open without reading any notebook's lessons. More lessons ⇒ more worth reusing, so it leads.
*Proven by:* `notebook.test.ts` → "listNotebooks — the notebook index (issue #71)"; `cli.test.ts` → "list / ls / shelves — the notebook index (issue #71)".

<a id="fr-list-002"></a>
**FR-LIST-002 (Should).** A bare `prefix` operand SHALL keep only notebooks whose
shelf name starts with it (the `.` namespace convention, e.g. `nb list review.`).
`--limit <N>` SHALL bound the rows to the richest `N` (default 50; a non-negative
integer; an unparseable value SHALL warn on stderr and fall back to the default,
never reject), while `NotebookListing.total` SHALL still count every match so the
header can read `shown of total`. `--json` SHALL emit the raw `NotebookListing`
as the only thing on stdout.

<a id="fr-namespace-001"></a>
**FR-NAMESPACE-001 (Should).** Related notebooks SHOULD be grouped with a `.`-delimited
shelf-name prefix — the **namespace convention** (e.g. `review.tests`,
`review.correctness`) — so they cluster lexically and `nb list <prefix>`
([FR-LIST-002](#fr-list-002)) / `nb search … <prefix>` ([FR-SEARCH-001](#fr-search-001))
can scope to the group. This is a *naming convention only*: a namespaced shelf is a
first-class shelf requiring **no** change to [FR-SAFE-001](#fr-safe-001) (`.` is
already a permitted interior character) and **no** new storage layout — the notebook
stays one flat `<shelf>.md` file, never a directory. The grouping prefix SHOULD carry
the trailing `.` so a namespace (`review.`) does not also match a bare sibling that
merely shares the stem (`reviews`). A shelf name SHOULD carry no prefix or one
level at most (`family.situation`): the convention is not a hierarchy, and no command
groups, counts or opens a level. `@` is NOT the grouping delimiter; it stays
reserved for the existing `shelf@project` scoping and MAY combine with a namespace
(`review.tests@some-repo`).
**Rationale:** "Group by concept" done the minimal, brand-safe way — lexically, by
name, not by a similarity engine ([NG-001](#ng-001)). It lets an agent see and open a
related cluster at the index level ([FR-LIST-001](#fr-list-001)) while adding no
schema, no field, and no filesystem structure. `.` is filesystem-safe cross-platform.
One level is enough to cluster the index; deeper names would split lessons that are
needed together into small shelves ([DP-8](#dp-8)), lengthen the injected index, and make
renames costly because shelf names match exactly.
Part of epic [#73](https://github.com/jeanibarz/agent-notebook/issues/73) (Phase 2).
*Proven by:* `notebook.test.ts` → "a `.`-namespaced shelf is first-class (issue #83) …"; "the `.` delimiter clusters a namespace and excludes a non-namespaced sibling (issue #83)"; `cli.test.ts` → "a bare prefix filters by name (the `.` namespace convention)".

<a id="fr-list-003"></a>
**FR-LIST-003 (Should).** When a notebook has no `# desc:` description, `list` SHALL
fall back to its **top-scored lesson** (the `render`/`ordered` top row) as the
displayed trigger, marked `(auto)`; the `NotebookSummary.auto` field carries that
text and `desc` is `null`. For a project shelf `<base>@<slug>` with `desc: null` whose
bare `<base>` shelf in the same store has an explicit `# desc:`, `listNotebooks` SHALL
populate read-only `inheritedDesc` (`<baseDesc> — in <slug>`, zero file writes, keeping
`desc: null` truthful and still hiding empty phantoms), and `nb list` / `nb brief` SHALL
display it marked `(inherited)` instead of `(auto)`. A notebook WITH a description SHALL
show it verbatim and unmarked.
*Proven by:* `notebook.test.ts` → "listNotebooks inherits bare base-shelf # desc: read-only for <base>@<slug> without modifying files";
`cli.test.ts` → "nb list and nb brief display inherited base-shelf # desc: as (inherited)".

<a id="fr-list-004"></a>
**FR-LIST-004 (Should).** `listNotebooks` SHALL HIDE a notebook that has zero lessons
AND no description (phantom debris — e.g. `nb describe <shelf> ""` that left an empty
file, or an `rm` of the last lesson). A whitespace- or invisible-only `# desc:` value
SHALL normalize to `null` across `showJson`, `search`, `listNotebooks`, `handleDescribe`,
and `handleShow` (keeping raw VT/FF in `listNotebooks` so `nb brief` escapes them per
[FR-BRIEF-003](#fr-brief-003); issues #708, #716). A described-but-empty notebook (zero lessons,
a `# desc:` set) SHALL be kept — it is a deliberate trigger an agent set up.
**Rationale:** The index exists to point at notebooks worth opening; an empty,
undescribed file has nothing to discover and would only be noise. Stays within the
no-schema non-goal ([NG-004](#ng-004)) — the decision reads existing entries and the
existing `# desc:` metadata, adding no field to a lesson.

<a id="fr-list-005"></a>
**FR-LIST-005 (Should).** When a mutation (e.g. `rm` of the last lesson) leaves a
notebook with **neither entries nor a `# desc:` metadata block**, the write SHALL
**reap** the `<shelf>.md` file — unlink it rather than leave a 0-byte file on disk —
so the phantom `listNotebooks` already hides ([FR-LIST-004](#fr-list-004)) does not
linger in the notebooks dir, every backup, and git history without bound. The reap
SHALL run under the same lock as the mutation and SHALL apply ONLY to a genuinely
empty file: a described-but-empty notebook (a `# desc:` block, no entries) is
non-empty and SHALL be preserved. It SHALL be best-effort — a reap failure SHALL NOT
fail the mutation.
**Rationale:** Completes the NB_DIR-hygiene line (the reap of `*.md.tmp` and
usage-log temps, issues #46/#163) for the one leftover it missed: an emptied,
undescribed shelf. Gating on "no entries AND no metadata" distinguishes a true
phantom (reaped) from a deliberate trigger (kept) without adding a field to a lesson
([NG-004](#ng-004)).
*Proven by:* `notebook.test.ts` → `describe('reaps an emptied, undescribed phantom shelf (issue #209)')`.

<a id="fr-list-006"></a>
**FR-LIST-006 (Should).** The cross-shelf scans — `listNotebooks` ([FR-LIST-001](#fr-list-001)),
`search` ([FR-SEARCH-001](#fr-search-001)), and the `stats` notebook inventory
([FR-STATS-002](#fr-stats-002)) — SHALL keep working when a single shelf file is unreadable. A non-`ENOENT` read failure for one shelf (e.g. `EACCES` on a
root-owned or `chmod`'d file after a `sudo nb`, `EISDIR` for a directory named
`<shelf>.md`, `EIO`) SHALL skip **only** that shelf and SHALL NOT abort the command;
every healthy shelf SHALL still be listed/searched and the command SHALL exit `0`.
The skip SHALL be surfaced, never silent: `NotebookListing.skipped`,
`SearchResult.skipped` and `StatsReport.skipped` SHALL carry `{shelf, code}` per skipped
shelf (`code` the errno code; only a throw carrying an errno is skipped — a codeless throw,
e.g. a parser bug, still propagates so the field never invents a non-errno token), `nb
list`/`nb search`/`nb stats` SHALL print one stderr line naming the shelf and code, and
`--json` SHALL include the additive `skipped` field **only when non-empty** so healthy
output stays byte-identical. A prefix or search scope whose only match is a skipped shelf
SHALL report that the matching shelf was unreadable, not "no match". A single-shelf command that names the bad shelf explicitly
(e.g. `nb show <bad-shelf>`) SHALL still fail loudly — the resilience applies only to
scans, so an error for an explicitly requested shelf is never hidden.
The deployment-wide lesson count a shelf-scoped `nb stats <shelf>` reads for its engagement
diagnosis (only when no session voted in the window) is such a scan too: an unreadable shelf outside the scope SHALL count 0 lessons and be
added to `StatsReport.skipped` the same way, so the scoped report exits `0` and counts the same
lessons as the unscoped one (issue #482). Unlike the other scans, that count leaves out
a stem that is not a legal shelf name (below) without a `skipped` entry, since such a file holds
no lessons.
A `*.md` file whose stem is not a legal shelf name (`review copy.md`, `résumé.md`, left by a
file manager, sync tool or editor) is not a shelf: the same scans SHALL skip it the same way
(`skipped` carries `{shelf: <stem>, code: "INVALID_NAME"}`, the stderr line says the name is
invalid and to rename or remove the file), and `nb doctor` SHALL report it as an
`invalid-name` finding. Addressing such a name directly (`nb show "review copy"`) stays a
`bad_args` error.
**Rationale:** One unreadable file (a stray directory, a permissions slip from a `sudo`
run) previously turned every accumulated lesson into "nb failed" for `nb list`,
`nb search`, and the session-start index agents use to decide which shelves to open
(#332). Degrading to "one shelf is unreadable, here it is" preserves the rest of the
memory and keeps the failure actionable.
*Proven by:* `notebook.test.ts` → `describe('one unreadable shelf does not abort list/search (issue #332)')`, `describe('one unreadable shelf does not abort the stats inventory (issue #332)')` and `describe('a scoped stats survives an unreadable OTHER shelf (issue #482)')`; `cli.test.ts` → the `list …` / `nb search …` / `nb stats …` `issue #332` cases.

<a id="fr-list-007"></a>
**FR-LIST-007 (Should).** Only a missing notebooks directory (`ENOENT`) SHALL count as an
empty store. When the directory exists but cannot be listed (e.g. `EACCES`, `EIO`, or
`ENOTDIR` for a regular file where the directory should be), `listShelves` SHALL throw an
error that names the directory and the errno and keeps the errno as its `code`, so `nb
list`, `nb search` and `nb stats` print one stderr line `nb <cmd>: cannot read notebooks
directory "<dir>" (<code>)`, exit `1`, and under `--json` emit the structured error object
of the CLI error path (`{ok:false, command, error:{class, message}}`). A throw with no errno
`code` SHALL propagate unchanged, as in [FR-LIST-006](#fr-list-006). A missing directory and
an empty readable directory SHALL still print "no notebooks yet" and exit `0`.
**Rationale:** A harness that injects `nb list` at session start must be able to tell "`nb`
failed" from "the store is empty". Before, any listing failure returned `[]`, so a store
`nb` could not read looked empty and the session ran with no memory and no warning (#383).
*Proven by:* `notebook.test.ts` → `describe('only a missing directory is an empty store (issue #383)')`; `cli.test.ts` → `describe('an unreadable notebooks directory is not an empty store (issue #383)')`.

### 4.10 CLI contract

<a id="fr-cli-001"></a>
**FR-CLI-001 (Must).** `nb` SHALL implement: `show <shelf>... [--json]` (one or more
shelves; `--json` emits a lone object for one shelf, an array for several),
`stale <shelf> [--limit <N>] [--json]` (cull candidates, [FR-SHOW-003](#fr-show-003)),
`add <shelf> ("<lesson>"|-)`,
`vote <shelf> <id|query> +1|-1` (a comma-separated id list is the batch form),
`merge`, `split <shelf> <id|query> "<a>" "<b>"`,
`rm`, `move <from> <to> <id|query>`, `describe <shelf> ["<text>"|-]`,
`search <query> [prefix] [--any] [--limit <N>]`,
`stats [<shelf>] [--since <N{d,h,m}>] [--json] [--exit-code]`, `doctor [--json] [--exit-code]`, `path [<shelf>] [--usage] [--json]`, `config [--json]`,
`enabled [--why] [--json]` ([FR-ENABLED-001](#fr-enabled-001)),
`project [--why] [--json]` ([FR-PROJECT-001](#fr-project-001)),
`place [own|shared|default [shared|own|ask]] [--json]` ([FR-PLACE-002](#fr-place-002), [FR-PLACE-003](#fr-place-003), [FR-PLACE-005](#fr-place-005)),
`brief [--max-chars N] [--session <id>] [--hook <label>] [--welcome] [--json]` ([FR-BRIEF-001](#fr-brief-001)),
`retro --session <id> [--work-dir <dir>] [--hook <label>] [--json]` ([FR-RETRO-001](#fr-retro-001)),
`status [--json]` ([FR-STATUS-001](#fr-status-001)),
`list [prefix] [--limit <N>] [--json]` (aliases `ls`, `shelves`, and the deprecated `roles`),
`completion <bash|zsh>` ([FR-CLI-010](#fr-cli-010)), `--help`, `--version`. (`stats`, `doctor`, `config`, `enabled`, `project`, and `completion` reject surplus positional arguments, `handleStats` concatenates pre- and post-`--` operands so `""` cannot mask a shelf, unknown commands skip `.nb.json` reads, `nb describe -` names `description` in multi-line and TTY stdin errors, and `scopedHelp` anchors note matching to command references; issue #710.) Every command
dispatched by `src/cli.ts` SHALL be named in this paragraph (guarded by `cli.test.ts` →
`describe('HELP ↔ dispatch drift guard (issue #131)')`, issue #340).
The `-` lesson operand of `add` reads from stdin per
[FR-ADD-007](#fr-add-007). The optional `[--reason <code>] [--note "<text>"]` flags are
consumed by every mutating op — `add`, `merge`, `rm`, `split`, `move`, and `describe` — (the
operation-reasons mechanism, [FR-REASON-001](#fr-reason-001)); they are stripped before
positional parsing so they are never mistaken for a lesson/operand/description text. A
`--` end-of-options terminator ([FR-CLI-007](#fr-cli-007)) lets a flag-shaped token be
passed as a literal operand.
`move` and `rm` SHALL emit a JSON result object with `--json` like the other mutating ops.

<a id="fr-cli-002"></a>
**FR-CLI-002 (Must).** Exit codes SHALL be: `0` success; `1` a handled operation
error (message on stderr); `2` an unknown command; `130`/`143` termination by
`SIGINT`/`SIGTERM` (`128 + signo`, see [FR-LOCK-002](#fr-lock-002)).

<a id="fr-cli-003"></a>
**FR-CLI-003 (Should).** `nb stats --json` SHALL emit the raw `StatsReport` object as
the only thing on stdout (warnings stay on stderr), as a stable machine contract.

<a id="fr-cli-004"></a>
**FR-CLI-004 (Must).** A symlinked bin (e.g. an npm `.bin/nb`) SHALL still run the CLI
(resolve `argv[1]` via `realpath` before the main-module check).
**Rationale:** Regression guard — a prior release silently did nothing through the
npm bin symlink.

<a id="fr-cli-005"></a>
**FR-CLI-005 (Must).** Every JSON object that names a shelf (`ShowResult`,
`NotebookSummary`, `SearchGroup`, `DescribeResult`, `Anomaly`, `DiagnosticSignal`,
`NotebookStat`) SHALL carry `shelf` and the deprecated `role` with the same value,
filled from one variable so they cannot diverge; `NotebookTotals` SHALL carry `shelves`
and the deprecated `roles` likewise. Keys are only ever added to the `StatsReport`
contract, never removed or renamed; the deprecated keys, `listRoles`, `assertSafeRole`
and `nb roles` SHALL keep working and SHALL be removed only in a later release marked
BREAKING.
*Proven by:* `cli.test.ts` and `notebook.test.ts` → "shelf terminology (role kept as a deprecated alias)".

<a id="fr-cli-006"></a>
**FR-CLI-006 (Should).** A mutating command that names a shelf (`vote`, `rm`, `split`,
`move`) SHALL, when that shelf does not exist on disk (`notebookExists` is
false), fail with `no notebook for shelf "<name>"` rather than the core selector/empty
`"… is empty"` throw — so a mistyped shelf reads as a typo, not as a real empty notebook
that invites seeding a new lesson on the wrong shelf. When an existing shelf is a close
match (by the same `editDistance` closest-match rule as the command did-you-mean,
issue #171) it SHALL append an advisory `did you mean
"<nearest>"?`; otherwise it SHALL point the reader at `nb list`. The hint is ADVISORY and
SHALL NOT auto-correct, the error keeps the `no_match` class (exit `1`), and a shelf whose
file exists but holds no lessons is untouched — it still takes the core "is empty" throw,
preserving the `show` exists-vs-empty split (issue #166). For `move` only the source shelf
is guarded; a never-created *target* is created like `add`. The core mutation functions are
unchanged (the guard lives in the CLI, as it does for `show`).
*Proven by:* `cli.test.ts` → `describe('mutations distinguish a missing shelf from an empty one (issue #200)')` and `describe('closestShelf (shelf did-you-mean, issue #200)')`.

<a id="fr-cli-007"></a>
**FR-CLI-007 (Should).** `nb` SHALL honor `--` as an end-of-options terminator: every
token after the first `--` is a literal operand, never a flag, so a
lesson/description/query that is itself flag-shaped (e.g. `--json`, `--reason`) can be
passed as `nb add <shelf> -- --json` (issue #277). The option flags of
[FR-CLI-001](#fr-cli-001) (`--json`, `--reason`, `--note`) SHALL be recognized only
*before* the terminator; without a `--`, a bare flag-shaped token keeps its existing flag
meaning. A *bare trailing* `--` (no token follows) SHALL NOT act as a terminator, so
`vote`'s `--` downvote alias and a literal `--` operand are preserved. The per-command
read-flags `--any`/`--limit` (`search`, `list`, `stale`) SHALL likewise be recognized
only before the `--`, so a flag-shaped query/prefix after it is a literal operand.
Scanning for `--` SHALL skip the value slot of any accepted value-taking flag
(`KNOWN_FLAGS[cmd] ∩ VALUE_FLAGS`), so a literal `--` passed as a flag value (e.g.
`nb stats --json --since -- --exit-code` or `nb add s hello --note -- --json`) is
consumed as that flag's value rather than splitting `argv` (issue #677).
`stats` likewise honors `--` (post-`--` operands starting with `--` are treated
literally, issue #682).
*Proven by:* `cli.test.ts` → `describe('nb `--` end-of-options terminator (issue #277)')`.

<a id="fr-cli-008"></a>
**FR-CLI-008 (Should).** `--json` SHALL be a complete machine contract on the failure
paths too (issue #266), so a supervisor never falls back to regex-parsing the English
prose on exactly the paths where structured data matters most. (1) When a command
*throws* under `--json` (a handled `NbError` — `bad_args`, `no_match`,
`ambiguous_selector`, `multiline_refused`, `too_long`, `corrupt` — or any other error such as an
`EACCES`/`ENOTDIR` write failure, which classifies as `other`), it SHALL write a single
structured error object to **stdout** — `{ ok: false, command, error: { class, message } }`,
where `class` is the same bounded `ErrorClass` token the usage log records (issue #176,
never parsed from the message text) — *in addition to* the unchanged English line on
stderr. An unknown command SHALL emit the same object keyed `class: "unknown_subcommand"`.
Exit codes are unchanged ([FR-CLI-002](#fr-cli-002)): `1` for a handled error, `2` for an
unknown command. (2) When a flag value is unrecognized and the command silently falls back
to a default (`stats --since`, and `--limit` on `search`/`list`/`stale`), under `--json` it
SHALL also write a machine-readable warning object to **stderr** —
`{ warning: { class: "defaulted_flag", command, flag, value, usedDefault } }` — alongside
the unchanged prose line, so the defaulted value is discoverable without regex-parsing
prose. The warning stays on stderr so the bare-result-object stdout contract
([FR-CLI-003](#fr-cli-003)) is never corrupted; exit stays `0` (a defaulted flag is
forgiving, [DP-5](#dp-5)). Without `--json`, every throw and defaulted-flag path is
byte-for-byte unchanged.
*Proven by:* `cli.test.ts` → `describe('--json completes the machine contract on throw + defaulted-flag paths (issue #266)')`.

<a id="fr-cli-009"></a>
**FR-CLI-009 (Must).** An unrecognized long option SHALL be refused rather than silently
ignored or absorbed as a positional (issue #267). Each command accepts a bounded set of
long options — the global `--json` (every command), the mutation `--reason`/`--note`
([FR-CLI-001](#fr-cli-001)), and the per-command flags (`--any`/`--limit` on the read
commands, `--exit-code`/`--since` on `stats`, `--usage` on `path`) — and any OTHER
`--`-prefixed token *before* the `--` terminator SHALL fail with a `bad_args` error
(exit `1`, message on stderr; the structured `{ ok:false, … }` object on stdout under
`--json` per [FR-CLI-008](#fr-cli-008)), naming the offending option and, when one is close
by the same `editDistance` rule as the command did-you-mean ([FR-CLI-006](#fr-cli-006),
issue #171), appending a `Did you mean \`<nearest>\`?` hint. **Rationale:** before this, a
typo'd `nb stats --exitcode` ran WITHOUT the `--exit-code` health gate and still exited `0`,
so `nb stats --exitcode || alert` (the #129 cron health-gate) silently stopped firing — a
[DP-5](#dp-5) "never silently mislead" violation defeated by one missing hyphen. Exempt, so
[FR-CLI-007](#fr-cli-007) is preserved: every operand *after* a `--` terminator and a bare
trailing `--` are literal operands, never checked as flags; a value-taking flag's value
token (`--note --json`) is consumed, never re-examined (including when the command word
has leading/trailing whitespace in `stripJsonFlag`, and `helpRequest` skips a following
token only for flags accepted by that command, issue #682). Error and warning prose
escapes raw control/ANSI characters from user argv and disk filenames via
`escapeDiskName`; `move --json` and `describe --json` suppress stderr creation notes;
`nb describe` read mode warns on stderr when given `--reason`/`--note` (exit `0`);
`nb show` logs `no-shelf` only when every requested shelf is missing; `readBoundedStream`
names `a one-line description` for `nb describe <shelf> -`; and `nb list` / `nb path`
reject extra positional arguments and duplicate `--usage` (issue #682). An unknown *command* is unaffected —
it keeps the exit-`2` [FR-CLI-002](#fr-cli-002) path, never downgraded to this exit-`1` one.
For common guessed command verbs, `closestCommand` checks the static `COMMAND_SYNONYMS`
map (`read`/`cat`/`open`/`view` → `show`, `grep`/`find`/`query` → `search`,
`remove`/`del`/`delete` → `rm`, `mv` → `move`, `upvote`/`downvote` → `vote`,
`create`/`new` → `add`) before edit distance. When `nb show` rejects `--limit`, it
redirects callers to `nb stale <shelf> --limit N` / `nb search --limit N`.
Stray single-token short flags matching `/^-[a-zA-Z]\S*$/` before `--` (except `-h`, `-v`, `-`, and `-1`) are also rejected as `bad_args` (exit `1`) with a hint to place `--` before literal operands starting with `-`; multi-word lesson text containing spaces (e.g. `"-e exits on error"`) is unaffected.
*Proven by:* `cli.test.ts` → `describe('nb unknown-flag rejection (issue #267)')`;
`suggest.test.ts` → `describe('command synonyms (PR 2 #4 / 7G)')`;
`cli.test.ts` → "unknown verb synonyms suggest the right command (exit 2) without misleading edit-distance hits"
and "stray short flags fail before show prints output, while preserving -, -1, -h, -v, and post--- literals".

<a id="fr-cli-010"></a>
**FR-CLI-010 (Should).** `nb completion <bash|zsh>` SHALL print a static, offline,
dependency-free shell-completion script to stdout and exit `0`; it SHALL perform no network
access and mutate no notebook. The script completes the command set and, where a command
takes a shelf, existing shelf names via a guarded `nb list` call. A missing or unsupported
shell SHALL be a `bad_args` error (exit `1`, naming the supported shells), not an unknown
command (exit `2`). The shipped `examples/completion/` files SHALL match the emitter.
`nb stale <shelf> [--limit <N>] [--json]` is read-only and lists cull candidates, lowest
score then stalest first (see [FR-SHOW-003](#fr-show-003)).
*Proven by:* `cli.test.ts` → `describe('nb completion (shell completion, issue #187)')`
and `describe('nb stale — cull candidates (issue #240)')`.

<a id="fr-cli-011"></a>
**FR-CLI-011 (Should).** `nb doctor [--json] [--exit-code]` SHALL be a strictly read-only
check of the notebooks directory: it SHALL take no lock and write no shelf. On a clean directory
it prints a one-line OK summary and exits `0`. Each finding has a stable `code` — `conflict-marker`,
`bad-score` (no valid `<score>\t` prefix), `control-char`, `lesson-too-long`, `duplicate-lesson` (a later line whose dedup key repeats an earlier one in the same shelf, so both share one id and no selector can pick either; one finding per later copy, [FR-SEL-002](#fr-sel-002)), `shelf-over-cap`,
`empty-file` (0 bytes), `case-collision`, `leftover-temp` (older than `NB_STALE_LOCK_MS`, so a live
writer's temp is not reported), `stale-lock`, `unreadable`, `invalid-name` (a `*.md` whose stem is not a legal shelf name, [FR-LIST-006](#fr-list-006)) — a `shelf` and, for line-level
findings, a 1-based `line`. `--json` emits `{schemaVersion, shelves, findings:[{code, shelf, line?, message}]}`
(`shelves` is the number of shelf files examined, so `0` tells a gate nothing was checked);
`--exit-code` exits `3` when any finding exists, otherwise the exit is `0` — including for a
nonexistent or shelf-less directory, whose human line says so explicitly ("0 shelves checked
(the notebooks directory does not exist | holds no shelf)"). The summary pluralizes ("1 shelf").
The detectors are the ones the guards use (conflict markers, control characters, `assertSafeShelf`'s rejection reason for `invalid-name`, the regular-file-only temp predicate), so definitions cannot drift. `doctor` SHALL also report a dangling-symlink notebooks directory as `unreadable`, decode shelf files with fatal UTF-8 (reporting invalid bytes as `unreadable`), and flag an over-`maxChars()` `# desc:` line as `lesson-too-long` (issue #659).
*Proven by:* `cli.test.ts` → `describe('nb doctor (issue #338)')`.

<a id="fr-config-001"></a>
**FR-CONFIG-001 (Should).** `nb config` SHALL print every effective (post-clamp) tunable
as `name=value`, one per line — `maxLines`, `maxChars`, `nearThreshold`, `usageRing`,
`usageRingSlack`, `staleLockMs`, `lockGraceMs`, and the `nb stats` thresholds
`loopN`/`loopWindowSec`/`silentHours`/`errMin`/`addBurstN`/`errRate`/`coverageHi`/`recallMissHi` — each
read from the SAME exported getter the hot path uses (see [§7](#7-configuration)), so a
printed value can never drift from the value in force. Each line SHALL be tagged with its
source: `(default)` when the backing `NB_*` var is unset, `(env NB_*)` when it is set, or
`(derived …)` for a value computed from another (`usageRingSlack`). Because the printed value
is always the post-clamp effective one, a set-but-out-of-range or non-numeric var reads `env`
while its value is shown corrected — the pair never silently misleads ([DP-5](#dp-5)).
`nb config --json` SHALL emit one object keyed by tunable name, each value
`{ value, source, env }`. For each *set* numeric tunable, `nb config` SHALL additionally
report how the raw value was resolved ([issue #336](#fr-config-001)): `honored` (used as given),
`clamped` (a parseable value outside the bound, with the raw value quoted), or `ignored` (an
unparseable value that fell back to the default — int tunables require a *whole* integer, so a
partially-numeric value `parseInt` would have truncated, such as `1e3` or `12.9`, is `ignored`,
never honored as a rewritten `1`/`12`). The human path appends this to the source tag —
e.g. `(env NB_NEAR_DUP: clamped to 1 from 2)` or `(env NB_MAX_LINES: ignored "abc", not an integer;
using default)` — and `--json` gains the additive `status` (`"honored"`/`"clamped"`/`"ignored"`,
`null` when unset or derived) and `rawValue` (the raw env string, `null` when unset; for a `maxChars` row whose source is `.nb.json`
([FR-CONFIG-003](#fr-config-003)), both describe the number in that file) fields, leaving
`source` and every existing key unchanged. Output for a config with no problems SHALL be
byte-identical to the pre-#336 form, apart from the `enabled=` line that
[FR-ENABLED-002](#fr-enabled-002) appends. `nb config` SHALL further list every `NB_*` environment
variable it does not read as *not read by `nb`* (with a nearest-name `did you mean` suggestion when
one is close) — in the human output as a trailing block and in `--json` as an additive top-level
`unrecognized` array — derived from the SAME registry `effectiveConfig` uses, informational only
(never an error, exit code stays `0`). Variables read only by the tooling shipped under
`examples/` (`NB_BIN`, `NB_GIT_AUTOCOMMIT`, `NB_GIT_SESSION_TRAILER`, `NB_BACKUP_PUSH_TIMEOUT`,
`NB_BACKUP_GIT_LOCK_WAIT`) SHALL NOT be flagged — they belong to those tools, not to `nb`. The
variables `nb retro` reads (`NB_RETRO_EXTRA_PROMPT`, `NB_RETRO_TTL_DAYS`, `NB_PROJECT_SLUG`,
[FR-RETRO-002](#fr-retro-002), [FR-RETRO-003](#fr-retro-003)) SHALL count as read by `nb`; they get
no line of their own. When `~/.agent-notebook/messages/` exists, or the home folder is not an absolute
path, `nb config` SHALL add the block of [FR-CONFIG-004](#fr-config-004) after the `enabled=` line, and
`--json` the `messages` key; otherwise the output is byte-identical to before.
`nb config` SHALL be read-only (it mutates no notebook) and is scoped
to *configuration*, distinct from `nb stats` (usage, anomalies, engagement). To surface the
`nb stats` thresholds without duplicating their clamp logic, `stats()` reads them through those
exported getters rather than inline — a behavior-preserving extraction (same defaults, same
clamps). The command is in `KNOWN_COMMANDS`/HELP/dispatch so the [FR-CLI-001](#fr-cli-001) drift
guard stays green.
*Proven by:* `cli.test.ts` → `describe('config — effective (post-clamp) tunables (issue #188)')`.

<a id="fr-config-002"></a>
**FR-CONFIG-002 (Should).** Below the numeric tunables, `nb config` SHALL print the three
behavior-critical *string* env vars that most often explain a misbehaving deployment but that
`FR-CONFIG-001`'s numeric table structurally cannot hold: `NB_DIR` (storage location),
`NB_SESSION` (the id the usage/engagement diagnostics group by — its unset state is the usual
cause of `nb stats` reporting "no engaged sessions"), and `NB_ASCII` (rendering mode). Each SHALL be shown as `NAME=value` where `value` is read from the
SAME resolver the hot path uses — `notebooksDir()`, the effective `NB_SESSION`, and `asciiMode()`
(post-locale) — so it can never drift from the value in force, and SHALL be tagged `(env)` when
the var itself is defined or `(default)` otherwise (the `!== undefined` rule of
[DP-5](#dp-5): a set-but-blank `NB_DIR` reads `(env)` while its value falls back to the default
dir; an `NB_ASCII` left unset but forced on by a non-UTF-8 locale reads `on (default)`).
`nb config --json` SHALL carry these under a new top-level `environment` key, keyed by var name,
each value `{ value, source }`, leaving the numeric rows' keys and `{ value, source, env }` shape
unchanged so the `--json` contract stays backward-compatible (a new section, not a changed row
type). The `NB_DIR` row is the shared notebook; where the lessons of the working directory go,
a project folder included, is what `nb place` prints ([FR-PLACE-002](#fr-place-002)). The folder of the
user's message files is not an environment variable and has no row here: it is the block of
[FR-CONFIG-004](#fr-config-004), shown only when it has something to say.
*Proven by:* `cli.test.ts` → `describe('string env section — NB_DIR / NB_SESSION / NB_ASCII (issue #312)')`.

<a id="fr-config-003"></a>
**FR-CONFIG-003 (Should).** A notebooks folder MAY hold an optional `.nb.json` whose one
recognised key, `maxChars` (an integer), sets the line length for every `nb` command run on that
folder. `nb` SHALL read it once per CLI call from the notebooks directory, after the help and
version early returns (and skipping `nb status` and the place-free commands
`completion`, `enabled` and `project`), and hold it as a call-scoped override
that `maxChars()` consults before the environment; the override SHALL be cleared
when the call ends, including when it throws, and `process.env` SHALL NOT be
written. Reads SHALL reject directories (`EISDIR`), symlinks (`ELOOP`),
non-regular files (such as FIFOs or devices) without blocking, and files larger
than 64 KiB without loading them into memory, warning once and ignoring the file. Precedence is `.nb.json`, then `NB_MAX_CHARS`, then the default
`200`; an out-of-range value SHALL clamp to 20–2000 exactly as `NB_MAX_CHARS` does. A missing file
SHALL leave behaviour unchanged and print nothing. A file that is unreadable, not valid JSON, not a
JSON object, has an unknown key or a non-integer `maxChars` SHALL never block the command: `nb`
SHALL print one stderr line `warning: <path>: <problem>; ignored`, drop the bad part (naming
unknown keys, keeping a valid `maxChars`) and continue. One leading UTF-8 byte-order mark SHALL be
skipped, and an integer too large to be exact SHALL clamp like any other. An invalid-JSON warning
SHALL replace control, line-break, bidi-override and invisible characters with `?` and keep printable
text. When `NB_DIR` is a file, there is no folder to read, so no warning is printed.
The git wrapper's opt-in `Nb-Session:` trailer SHALL be capped with the same `.nb.json` value as the
usage log's session column. `nb config` SHALL report the source of
`maxChars` as `(.nb.json)` in the text form and `"source": ".nb.json"` in `--json` when the file
set it; with no file the output is byte-identical to before. The getters' signatures and the
library API are unchanged: a library caller keeps setting `NB_MAX_CHARS`.
*Proven by:* `nb-json.test.ts` → "nb.json maxChars 400 accepts a 300-char add; the folder wins over
NB_MAX_CHARS=200; no file refuses as today", "nb.json out-of-range maxChars clamps to 20-2000 like
the env value", "nb.json invalid JSON, a non-object and an unknown key warn once on stderr and the
command continues", "nb.json that is unreadable (a directory) warns and continues; a missing file
is silent", "nb.json override does not leak: a later in-process call on a folder without it
refuses, and process.env is untouched", "nb.json override is cleared when a command throws",
"nb.json maxChars applies through the git wrapper, which calls runNbCli in-process", "nb.json
source shows in nb config, text and --json; no file leaves the render unchanged", "nb.json
folder: nb doctor reports no lesson-too-long for a 300-char line", "nb.json with a UTF-8 byte-order
mark applies; an integer too large to be exact clamps to 2000", "nb.json invalid-JSON warning keeps
printable non-ASCII text and replaces CR, C1 and bidi controls", "nb.json is not looked for when
NB_DIR is a file: no settings warning, only the command's own error" and "nb.json maxChars also caps
the git wrapper's Nb-Session trailer, equal to the usage log's session column", "nb.json refuses symlinks without leaking target contents and refuses oversized files" and "nb.json that is a FIFO does not hang, and place-free commands skip reading it".

<a id="fr-config-004"></a>
**FR-CONFIG-004 (Should).** Only when `~/.agent-notebook/messages/` exists, or the home folder is not an
absolute path, `nb config` SHALL print after the `enabled=` line a blank line and this block, for the working
directory:
```
messages=~/.agent-notebook/messages  (read by nb brief and nb retro; hooks copied from 0.12 ignore it)
brief.global=brief.txt  (in force, 412 characters, changed 2026-11-26 08:12)
brief.project=acme-app.brief.txt  (none: no such file; project name from the git remote)
retro.global=retro.txt  (in force, 120 characters, changed 2026-11-26 08:12; {session} is filled by nb retro, and the block is left out without a session id)
retro.project=-  (the project name comes from the folder: set NB_PROJECT_SLUG or an origin remote for a project file; it still fills {project})
retro.env=/home/u/ideas.txt  (env NB_RETRO_EXTRA_PROMPT, in force, 623 characters; added after the message files)
ignored: brief.txt.txt, Brief.txt  (not a message file name)
other projects: old-name.brief.txt
```
A file row says `in force` with its length in characters and its modification time (local time; the only
use of that time), `none: no such file`, or `not used:` and the reason of [FR-MSG-002](#fr-msg-002). The
project row shows `-` and why when no project name selects a file (from the folder, none, a bare repository,
a Windows device name); for `retro.project` it adds `it still fills {project}` when a name exists that cannot
select a file. A used retro file whose text holds `{project}` says `needs {project}: not added here, no project
name found` where no name is found, and one that holds `{session}` says `{session} is filled by nb retro` (a
session id cannot be known here). The `retro.env` row, shown only inside this block, gives the path
`NB_RETRO_EXTRA_PROMPT` names and either `in force, <n> characters; added after the message files` or
`not used: <reason>` (the reasons of [FR-RETRO-002](#fr-retro-002)), or `-` when it is unset; it adds `the nudge
carries it twice` when the variable's trimmed text equals a used retro file's cleaned text, or both name the same
real file. `ignored:` lists, escaped and at most 20, the names in the folder that are not a
message file name (names starting with `.` are left out); `other projects:` lists the project files of other
names, so a file left behind by a renamed remote can be found. A folder that is not read says why on the
`messages=` row alone: a home folder that is not an absolute path, a folder inside `NB_DIR`
([NFR-SAFE-001](#nfr-safe-001)), or one that cannot be read. `--json` SHALL gain one top-level key,
`messages`, only when the block is shown, with a `retro` object beside `brief` (the two files, `needs` listing the
placeholders a used file holds, the project name and note, `fillsProject`, and `extra`). `nb config` SHALL NOT
create the folder or any file in it, and the variable alone, without the folder, SHALL change nothing in it.
*Proven by:* `messages.test.ts` → `describe('nb config describes the message files only when there is something to say (FR-CONFIG-004)')`,
`describe('nb config describes the retro files and the extra prompt (FR-CONFIG-004)')` and
`describe('byte parity without a messages folder (FR-MSG-001, FR-CONFIG-004, acceptance criterion 1)')`.

### 4.11 Durability & concurrency


<a id="fr-lock-001"></a>
**FR-LOCK-001 (Must).** Every notebook mutation (`add`/`vote`/`merge`/`split`/`rm`/`move`) SHALL run
under a `mkdir`-based spinlock on `.nb.lock`. A lock whose holder has been silent
longer than a stale-steal threshold (`NB_STALE_LOCK_MS`, default ~10s) SHALL be
treated as abandoned by a crashed process and stolen. The acquire budget SHALL be
*derived* as that threshold plus a grace margin (`NB_LOCK_GRACE_MS`, default ~2s),
so it is always ≥ the threshold; otherwise a caller meeting a just-crashed holder's
still-fresh lock would give up before the lock could ever age enough to be stolen,
and every mutation would fail with 'locked' until the stale lock aged out. The
acquire loop SHALL treat only an `EEXIST` from `mkdir(.nb.lock)` as a held lock;
any other error (e.g. `EACCES`/`EPERM`/`EROFS`/`ENOSPC` from an unwritable
`NB_DIR`) SHALL fail fast with a clear 'directory is not writable' error that
names the underlying code, rather than busy-waiting the whole acquire budget and
then reporting a misleading 'locked' when no other process exists (issue #263).
(The usage log is appended outside this lock — see [FR-USAGE-001](#fr-usage-001). Its rotation takes it only
try-once, never waiting, and steals only a stale lock that is a real folder ([FR-USAGE-005](#fr-usage-005)).)
When `mkdir(.nb.lock)` succeeds and writing `.nb.lock/owner` fails with `ELOOP` or
`EISDIR` (a symlink or directory at `owner`), `ownLock` SHALL fail fast without
returning a handle and intentionally retain `.nb.lock` untouched so it never removes a
foreign directory or planted entry (issues #674, #698); `releaseOwned` and
`removeLockDir` likewise guard against symlinked `.nb.lock` (issue #675). `releaseOwned(lock, null)` SHALL acquire the `reap` mutex (respecting `reapBusy`), verify the lock's captured `LockIdentity` (`dev`, `ino`, and `birthtimeNs` when supported), and refuse to remove any lock with a live token or non-empty/non-regular/unstatable `owner` file (issues #701, #716). `.first-start.lock` mirrors these guards in `layout-io.ts`, falling back to its mtime-checked `id` when `birthtimeMs === 0n` so filesystems without birthtime support cannot wedge forever (issues #702, #716).
Every mutation SHALL hold one lock, except `nb place own` and `nb place shared`
([FR-PLACE-003](#fr-place-003)), which SHALL hold two and always take the shared notebook's
first, then the project folder's; they SHALL wait for the second at most half the stale
threshold, counted from taking the first, and then refuse with nothing changed, so the
first lock (never refreshed) cannot age into a steal while they wait (issue #551). As
no other process waits for a lock while it holds one, and both commands use one order,
the two locks cannot deadlock.
**Rationale:** Serial CLI calls on one host occasionally overlap; the lock keeps a
concurrent `add`+`vote` from corrupting the file, and stale-steal recovers from a
crashed process — recovery that is reachable only when the acquire budget is at
least the steal threshold (issue #133).
*Proven by:* `notebook.test.ts` → `describe('locking (mkdir spinlock)')`, in particular
"a crashed holder’s fresh lock is reclaimed WITHIN the acquire window, not thrown (issue #133) [timing]"
and "a genuinely live holder that keeps its lock fresh still times out, reporting the DERIVED budget [timing]"
— the latter asserts the thrown timeout message reports the derived budget (`staleMs + grace`),
which proves the acquire deadline is >= the steal threshold. The two-lock rule is proven by
`place-ops.test.ts` → `describe('two locks in a fixed order: the shared notebook first, then the project folder (issue #551)')`,
in particular "place own of an existing folder and place shared hold both locks, ours, when they act" and
"a busy folder lock is waited for at most half the stale threshold, then refused with nothing changed". The fail-fast guarantee is proven by
"fails fast (not 'locked') when mkdir(.nb.lock) throws EACCES — unwritable store (issue #263)"
(and its `EROFS`/`ENOSPC` siblings), which inject an unwritable store and assert the mutation rejects
well under the acquire budget with a 'not writable' error naming the errno, not 'notebook is locked'.

<a id="fr-lock-002"></a>
**FR-LOCK-002 (Must).** The CLI SHALL install `SIGINT`/`SIGTERM` handlers so an
interrupt (Ctrl-C) or a harness `SIGTERM` during a mutation does not strand
`.nb.lock`. Installing the handlers changes the signals' default "terminate now"
disposition to a deferred callback, so an in-flight mutation's synchronous critical
section — including [FR-LOCK-001](#fr-lock-001)'s release — runs to completion before
the process exits; the handler additionally releases every lock the process still owns
(two while `nb place` waits for its second lock, issue #551),
then exits with the conventional `128 + signo` status (130 for `SIGINT`, 143 for
`SIGTERM`). A handler SHALL release *only* a lock this process owns — ownership is
established solely by this process's own atomic `mkdir` acquire, never by stealing a
stale lock nor while spinning — and SHALL never remove another live `nb`'s lock.
Normal, un-signalled exit paths SHALL be unchanged.
**Rationale:** Without the handlers a default-disposition signal kills the process
before the lock is released, stranding `.nb.lock` so the next mutation blocks the
full `staleLockMs + lockGraceMs` (~12s) stale-steal window before it can self-heal —
an avoidable stall on a tool whose promise is that a call is a millisecond (issue
#247).
*Proven by:* `nb-signal-lock.test.ts` → `describe('releaseHeldLock — ownership (issue #247)')`
(an owned lock is released, a foreign lock is never removed, and release is idempotent)
and `describe('signal handler in the real built CLI (issue #247)')`, which delivers a
real `SIGINT`/`SIGTERM` to a built process with the handlers installed and asserts it
exits 130/143 and leaves a lock it does not own intact; the two-lock case by `place-ops.test.ts` →
"a signal while place shared waits for the folder lock frees the shared lock, never the lock it waits on".

<a id="fr-dur-001"></a>
**FR-DUR-001 (Must).** A *notebook* write SHALL go to a temp file, be `fsync`'d,
atomically renamed over the target, and the parent directory SHALL be `fsync`'d. (The
usage log is written best-effort with a plain write + rename and no `fsync` — losing a
monitoring row is acceptable; losing a lesson is not.)
**Rationale:** The rename is atomic but not durable; without the fsyncs a crash could
lose a lesson the CLI already reported as added. *(Directory-fsync failure is
tolerated for platforms that disallow it.)*

<a id="fr-dur-002"></a>
**FR-DUR-002 (Should).** A rewrite of an existing shelf SHALL preserve the file's permission
bits (`mode & 0o777`) on the replacement, so a `chmod 600` or group-shared `660` survives the
next `add`, `vote`, `describe`, `merge`, `split` or `move`. The usage log's rotation
([FR-USAGE-005](#fr-usage-005)) SHALL give the new live file the mode of the generation it
replaces, whatever the umask. Owner and group are not preserved. A newly created file
keeps the process umask default, and a failure to set the mode is non-fatal.
*Proven by:* `notebook.test.ts` → `describe('rewrites preserve the file mode (issue #459)')`;
the rotation by `usage-hostile.test.ts` → "the log keeps its mode (0600 or 0660) across a rotation, whatever the umask".

### 4.12 Usage log & stats

<a id="fr-usage-001"></a>
**FR-USAGE-001 (Must).** Each CLI invocation — including `--help`/`--version`, which
log a lightweight best-effort row under the canonical command `help`/`version` (with
an empty shelf and no entry-level columns) so that a harness that only ever runs
`nb --help` is still visible to `nb stats` rather than leaving no trace — SHALL
append one tab-delimited row to the usage ring, bounded to `usageRing` rows (oldest
dropped; the ring is two files and readers keep its newest `usageRing` rows, [FR-USAGE-005](#fr-usage-005)). The row's first five columns SHALL be
`"<iso-ts>\t<shelf>\t<command>\t<ok|err>\t<ms>ms"`, followed by the five entry-level
columns of [FR-USAGE-002](#fr-usage-002) and the two reason columns of
[FR-USAGE-003](#fr-usage-003). For a call resolved to a project's own notebook
([FR-PLACE-001](#fr-place-001)) the row SHALL be written without creating that folder, and SHALL go
to the shared notebook's log when the folder is gone (issue #551). A failure to log SHALL NOT fail the
operation (so `--help`/`--version` still succeed on a read-only `NB_DIR`), and every
field SHALL be sanitized (tab/CR/LF collapsed to spaces, other control characters such
as ESC/BEL dropped) so a value cannot inject an extra column or row or reach a terminal.
The `shelf` column SHALL record only a syntactically valid shelf name (anything else,
e.g. a lesson typed in the shelf position, is logged as `-`), and the `shelf` and
`command` columns SHALL be capped to the same per-field length as `note`/`session`
(issue #375). `nb stats` SHALL strip control characters from log-derived output, so a
row written by an older `nb` cannot emit an escape sequence either.
**Rationale:** Monitoring must itself be bounded and must never break a real call;
the "every call appends one row" invariant is what lets `nb stats` see the classic
integration-not-wired symptom of a harness that only ever calls `--help`.
**Trailing columns (issue #558):** a `brief` or `retro` row SHALL carry two more columns, `version` and `project`,
defined in [FR-HEARTBEAT-001](#fr-heartbeat-001); every other row stays byte-identical, and a reader SHALL read a
row that ends before them as `''` for both.
*Proven by* (the columns): `usage-record.test.ts` → `describe('a brief or retro row records the version and, with --hook, the project (FR-HEARTBEAT-001, FR-USAGE-001)')`
and `describe('old rows and the stats readout (FR-USAGE-001, issue #558)')`.
**One exception (issue #538):** a successful `nb retro` that finds the session already
claimed (outcome `already`) SHALL append no row. A stop hook calls it on every stop of a
session, and those rows would carry no information while shortening the history the
ring keeps. For a `retro` row the `session` column holds the cleaned `--session` value
(not `NB_SESSION`), and the `note` column holds the adapter's `--hook` label, cleaned to
`[a-z0-9._-]`, when one is given; a `brief` row records them the same way. **A second named exception (issue #558):** `nb status`
([FR-STATUS-001](#fr-status-001)) SHALL append no row in any case, successful or not, so that an adapter may call it
at every session start without filling the ring.
*Proven by* (the second exception): `status-cli.test.ts` → `describe('read-only and never blocked')`.
*Proven by* (the first exception): `retro.test.ts` →
"an already call adds no usage row" and "a nudge logs one retro row with outcome nudge, the cleaned session and the hook label".
*Proven by:* `notebook.test.ts` → `describe('usage log + stats')`; the `--help`/`--version`
rows by `cli.test.ts` → `describe('runNbCli')` → the two `issue #250` usage-row tests; the
own-notebook rule by `place.test.ts` → `describe('the no-re-create switch (issue #548)')` →
"the no-create usage-log write never creates the folder and says so; the public logUsage still creates it (issue #551)"
and "the add refuses, the folder is not re-created, and the usage row goes to the shared log".

<a id="fr-usage-002"></a>
**FR-USAGE-002 (Should).** Each usage row SHALL additionally record, after the five
base columns, five entry-level/outcome columns:
`"\t<session>\t<entry-ids>\t<outcome>\t<collided-id>\t<evicted-id:score>"`, where
`session` is the value of `NB_SESSION` at call time (blank when unset — co-access is
then not computed; a `retro` row holds its cleaned `--session` instead, see [FR-USAGE-001](#fr-usage-001)), `entry-ids` is the comma-joined stable id(s) the call touched,
`outcome` is `accepted`/`dedup-blocked`/`empty`/`too-long` for `add` (plus
`rejected-full` in logs predating the always-admit policy; `add` no longer emits it),
`up`/`down` for `vote`, `removed` for `rm`, `merged` for `merge`, `split` for `split`,
`moved`/`move-blocked`/`dry-run` for `move` (`move-blocked` when the target already held an
exact duplicate, or when `nb move --all` refused an eviction; `dry-run` for `nb move --all --dry-run`), `no-shelf` for a `show` of a shelf with no notebook file (issue #480;
for `nb show a b` the row names the first shelf, so the outcome is about that one), `off` for a
text `nb list` that printed the switched-off line ([FR-ENABLED-004](#fr-enabled-004)),
`nudge`/`off`/`off-work-dir`/`deferred` for `retro` ([FR-RETRO-001](#fr-retro-001)), `index`/`layered`/`empty`/`broken`/`off`
for `brief` ([FR-BRIEF-001](#fr-brief-001)), and blank for a
read-only command otherwise, `collided-id` is the id of the existing entry that blocked a
`dedup-blocked` add or a `move-blocked` move, and `evicted-id:score` records the
entry/entries an `add`/`merge`/`split`/`move` evicted, each as `<id>:<finalScore>`.
A single eviction is one such pair (byte-identical to the original format); a cap
*decrease* can evict many at once (issue #306), so the column SHALL list all of them
comma-joined, bounded to `maxChars` by keeping whole pairs from the front and
appending a `+<dropped>` marker so the total evicted count stays recoverable — this
column has a single consumer (**eviction-while-still-voted**, [FR-STATS-003](#fr-stats-003)),
which skips the marker, so the count-preserving sentinel is safe here (unlike the
silently-truncated `entry-ids` column above). The `session` value SHALL be truncated
to `maxChars` (with the same trailing-ellipsis convention as `note`, never rejected —
logging is best-effort), since it is caller-influenced free text appended to every
row and must not let the ring's row-count bound stop bounding its bytes (issue #202,
extending the `note` cap of [FR-USAGE-003](#fr-usage-003) / [NFR-BOUND-001](#nfr-bound-001)).
A `brief` or `retro` row SHALL end with two further columns (issue #558, [FR-HEARTBEAT-001](#fr-heartbeat-001)):
`\t<version>\t<project>`, `version` cleaned to `[0-9A-Za-z.+-]` and capped at 32 characters, `project` cleaned to
`[0-9A-Za-z.:?_-]` and capped at 80, the key being at most 64 characters or `h:` and 12 hex. They are cut with no
`…` and are not subject to `NB_MAX_CHARS`. `UsageRow` gains `version: string` and `project: string`, both `''` for a
row that lacks them (an additive change to an exported type), so a 16-column row parses unchanged and `nb stats`
and `stats --json` read the same on a log with and without them. More trailing columns may be added later.
The `entry-ids` column SHALL likewise be bounded to `maxChars` for the whole
comma-joined list: a `search match` row records the full pre-`limit` surfaced ids
(every hit across every matching notebook), so without a cap a single broad `search`
would let one row's bytes grow without bound even though the ring's row count is
fixed. The cap applies to every command's id-list (a large batch `vote` can overflow
it too), keeping as many WHOLE ids from the front as fit (never a mangled partial id
a reader could mistake for a real entry); it is best-effort and never rejected. Unlike
the `note`/`session` caps this truncation SHALL be SILENT — no trailing sentinel —
because the parser splits this column back into individual ids that the diagnostic
reads iterate, so any marker token would be read as a phantom entry id (issue #264,
completing the per-column byte bound of issues #128/#202 for the last
unbounded-length column).
The parser SHALL tolerate an old five-column row written before this
change, reading the missing columns as blank/empty.
**Rationale:** Diagnostic signals (recall/precision, co-access, findability, coverage
× surfacing) rest on entry-level data living in the log, not the notebook — this adds
no field to a lesson ([NG-004](#ng-004)), keeping the one-line / no-schema contract.
*Proven by:* `notebook.test.ts` → `describe('entry-level + outcome logging (issue #67)')`
and `cli.test.ts` → `describe('usage log records entry ids + outcome (issue #67)')`; the
`session` cap by `notebook.test.ts` → `describe('usage log + stats')` →
`test('caps an over-long NB_SESSION to maxChars, same as the note (issue #202)')`; the
`entry-ids` cap by `notebook.test.ts` → `describe('operation reasons (seed-and-grow enum)')` →
`test('a broad search row\'s entries id-list is truncated so one row stays byte-bounded (issue #264)')`.

<a id="fr-usage-003"></a>
**FR-USAGE-003 (Should).** Each usage row SHALL additionally record, after the
entry-level columns of [FR-USAGE-002](#fr-usage-002), two reason columns:
`"\t<reason>\t<note>"`, where `reason` is the normalized operation-reason code
([FR-REASON-001](#fr-reason-001)) and `note` its optional free text, both blank when
none was given. The parser SHALL tolerate a row written before these columns existed,
reading them as blank.
**Rationale:** The reason is monitoring data, so it belongs in the log columns, not in a
lesson ([NG-004](#ng-004)). Appending after the existing columns keeps an older reader
and older rows working, exactly as [FR-USAGE-002](#fr-usage-002) was appended after the
base five.
*Proven by:* `notebook.test.ts` → `describe('operation reasons (seed-and-grow enum)')`.

<a id="fr-usage-005"></a>
**FR-USAGE-005 (Must).** The usage log SHALL be safe whatever its path holds, and SHALL lose no row written by
a concurrent call (issue #576).
- **One rule for its files.** The live log `.nb-usage.log`, its sidecar `.nb-usage.log.count` and its older
  generation `.nb-usage.log.1` SHALL be used only when they are regular files (or absent). A symbolic link, a
  folder, a FIFO, a device or a socket SHALL be refused unopened: the path is `lstat`ed, the open adds
  `O_NONBLOCK` and `O_NOFOLLOW` (an `lstat` after the open replaces the latter on Windows), and the open
  descriptor SHALL be a regular file. The writer, `nb stats`, `nb status`'s reader and `nb status`'s log check
  SHALL apply this same rule (`usageFileState`). A linked log is refused rather than followed (the compaction
  before this change replaced the link with a plain file anyway); a linked `NB_DIR` keeps working.
- **Bounded reads.** Every read of the log SHALL take at most `usageByteBudget()` bytes (`usageRing` × 1 KiB,
  between 1 and 64 MiB), from the end, dropping a first partial line; the writer counts rows without building
  the file as a string. `parseUsage` therefore never throws for a FIFO or a folder (it gives no rows) and no
  longer follows a linked log. `stats()` uses `parseUsageWithMeta` so byte-budget or skipped-`.1` truncation below `usageRing` rows still marks `coversWindow: false` (issue #707).
- **Two generations.** Appends SHALL take no lock. When the live file would reach `usageRing` rows or
  `usageByteBudget()` bytes, the call SHALL take `.nb.lock` try-once (no wait), count the live file again, check
  it still holds the lock, and rename the live file to `.nb-usage.log.1` (dropping the older generation), then
  append its row to a new live file (a concurrent writer that already opened the pre-rotation file appends to `.1`,
  which `parseUsage` still reads alongside the live file; issue #693). A busy lock or a failed rename SHALL be retried `usageRingSlack()` rows
  later (by size, recorded in an optional third sidecar column, with the per-row step capped at 256 bytes so one
  large multibyte row cannot stall rotation; issue #684). Readers SHALL read the live file first, then
  `.1` only when the live tail read was not truncated and `.1` is not the same file (preventing a middle gap; issue #684), and keep the newest `usageRing` rows. The disk therefore holds up to two
  generations (about 2 × `usageRing` rows); removing `.nb-usage.log*` purges the log.
- **When a row is not written.** When the live file is refused, or is still at least `usageTooLargeBytes()`
  (twice the budget) after a rotation was tried, the row SHALL not be written and the CLI SHALL print one line
  on stderr, once per call, naming the file in plain words and saying the lessons are not in it; the call's
  output and exit code SHALL be unchanged. Any other failure to log (a read-only folder) stays silent.
- **Residual loss, stated.** A row can still be lost only when its writer stays suspended across two rotations;
  when a rotator stalls longer than `NB_STALE_LOCK_MS` between its ownership check and its rename (a window of
  microseconds, unbounded only when the lock's owner token could not be written, a full disk); when an `nb`
  older than this change compacts the same log; when one folder is written from two machines (NFS, SMB); or
  when a scanner blocks the append on Windows. An older `nb` reads only the live file.
**Rationale:** The log is the input of `nb status` ([FR-STATUS-001](#fr-status-001)); a lost start row made it
answer "not seen" for a setup that works, and a FIFO at the log's path hung the session-start hook.
*Proven by:* `usage-hostile.test.ts` → `describe('a usage log that is not a plain file never blocks, grows or fails a call (issue #576, FR-USAGE-005)')`,
`describe('the writer and nb status accept the same kinds of file (issue #576)')`,
`describe('the ring loses no row written by a concurrent call (issue #576)')` and
`describe('the one-line notice (issue #576)')`; `notebook.test.ts` →
"usage log is a bounded ring: readers get exactly the newest usageRing() rows of its two generations (issue #135, #576)".

<a id="fr-reason-001"></a>
**FR-REASON-001 (Should).** A mutating op MAY carry an optional **operation reason**:
a per-operation enum code plus optional free-text note, validated and normalized by
`normalizeReason(op, code, note)` and written to the usage log ([FR-USAGE-003](#fr-usage-003)),
never to the notebook. The reason SHALL be **optional** (an absent code yields an empty
reason — forcing it would breed filler, the anti-Goodhart rule of [DP-8](#dp-8)/non-goals).
An **unrecognized** code SHALL be accepted as `other` (keeping the original code at the
front of the note), never rejected — the `other` rate is the growth thermostat that an
offline process mines to promote recurring reasons into real enum codes. The enum is
**seed-and-grow** and now spans every mutating op: `merge` seeds `duplicate · other`,
`rm` seeds `wrong · obsolete · other`, `split` seeds `overloaded · other`, and `move`
seeds `consolidate · other`; `add` and
`describe` are intentionally enum-less (free text only via `--note`) so their vocabulary
emerges from mined notes rather than being guessed up front. A code valid for one op is NOT valid for
another (it buckets to `other` there), since the vocabularies are per-op. Each enum value
SHALL be given a crisp, example-anchored definition in `nb --help` so different agents
code the same case consistently.
**Rationale:** An operation's surface form hides its intent (an agent may `merge` to save
calls, not because of a true duplicate); a reason disambiguates it and becomes a typed
label for later self-improvement, while staying monitoring-only so the notebook keeps its
one-line / no-schema contract.
*Proven by:* `notebook.test.ts` → `describe('operation reasons (seed-and-grow enum)')`
and `cli.test.ts` → `describe('split (issue #68)')` and
`describe('operation reasons on add/merge/rm (issue #69)')`.

<a id="fr-stats-001"></a>
**FR-STATS-001 (Should).** `stats` SHALL roll up per-command calls/errors/p50/p95/last-used
within a window (`parseWindowMs`, default 7d) and flag three anomalies: **loop**
(≥`NB_LOOP_N` calls of one command on one shelf within `NB_LOOP_WINDOW_S`; calls are
grouped per session when the row's session is non-blank, so several agents each making one
call are not one stuck agent, and blank-session rows are grouped together as before),
**went-silent** (used historically, zero in-window, and last seen longer than `NB_SILENT_H`
ago; rows with error class `unknown_subcommand` do not count as use, so a mistyped command
name is never reported),
**high-error-rate** (≥`NB_ERR_MIN` calls and ≥`NB_ERR_RATE` failures). The commands a harness
runs on its own events, `brief` and `retro` (issue #538), SHALL NOT count toward a **loop**, and
while either of them has a row in the window, `enabled` and `list` SHALL NOT be reported as
**went-silent**: the example hooks that called those two now call the new commands.
The **high-error-rate** detail names the causes of the flagged command's error rows with the
same rule as the per-command error-cause readout: the row's error class, else `too_long` when a
row without a class recorded the `too-long` outcome, else `unclassified` — so the two lines
report the same split for the same rows (issue #418).
*Proven by:* `notebook.test.ts` → `the high-error-rate detail and the error-causes readout agree on a mixed-age log (issue #418)`;
the issue #538 rules by `loop-stats.test.ts` → `describe('nb stats with the brief and retro hook commands (issue #538)')`.

<a id="fr-stats-002"></a>
**FR-STATS-002 (Should).** A malformed anomaly-tuning value SHALL fall back to the
documented default (never `NaN`, which would disable detection).

<a id="fr-stats-003"></a>
**FR-STATS-003 (Should).** `stats` SHALL additionally derive **free diagnostic signals**
from the same windowed, shelf-scoped usage rows and return them as `StatsReport.signals`
(a list of `DiagnosticSignal = { kind, shelf, role, detail, session?, entry?, shown?, voted? }`, `role` being a deprecated copy of `shelf`), computed from
the usage ring alone — the entry-level columns of [FR-USAGE-002](#fr-usage-002) — with no
new agent action and no field added to a lesson ([NG-004](#ng-004)). The three kinds:
**browse-without-use** (a `show` of a notebook in a session with no `vote` on any of its
entries that same session; a vote on another shelf does not count. A `show` of a shelf
with no notebook file SHALL NOT count, issue #480: it exits 0 but there is no description
or lesson to fault. It is logged with outcome `no-shelf` and skipped even if the shelf is
created later in the session; a row without that outcome (logged before it existed) is
skipped when the shelf has no file at report time. Each
pair SHALL carry the shelf's window totals as additive fields `shown` (sessions that showed
it) and `voted` (how many of those also voted on it)), **eviction-while-still-voted**
(an `add`, `merge` or `split` where **any** evicted entry either received an `up` vote in the windowed usage rows and left at a final score of 0 or above, or left with a final score above the +1 a new entry starts at → a useful
lesson was lost — the staleness dock usually takes an upvoted entry down to +1 or 0 before it is evicted, issue #438, and the upvote count is a lower bound because older votes are outside the window; evicting a never-voted entry at +1 or below, or a net-downvoted one, is the cap working as intended — and because a cap
*decrease* can evict many entries in one `add` ([FR-USAGE-002](#fr-usage-002), issue #306), this
signal SHALL count **each** still-voted entry in that row's `evicted` list, not just the first; a `move` row is never read, because it is filed under the source shelf while the eviction happens in the target, issue #455),
and **vote-reversal** (one entry id whose net same-session vote sign `ups - downs` is positive in one session and negative in a **different** session → correct but mis-aimed; a balanced self-undo such as `+1` then `-1` in the same session has net `0` and is ignored). browse-without-use and vote-reversal are
session-scoped and SHALL skip rows with a blank session ([FR-USAGE-002](#fr-usage-002):
"co-access is then not computed"); browse-without-use (and surfacing engagement) groups optional `<task>/<actor>` `NB_SESSION` values by their `<task>` prefix before the first `/`, while `loop`, `failed-search`, and `vote-reversal` keep the full session string. The human report SHALL fold browse-without-use into one line per shelf (issue #415) that prints both counts (`shelf s: shown in 15 sessions, voted in 3 (20%)`), sorted by voted share, lowest first (ties: more sessions first, then by name), by default showing only shelves shown in at least 5 sessions whose printed voted share (rounded to a whole percent) is below 25% (pass `--verbose` for every shelf); it SHALL fold omitted quieter shelves into one summary line pointing at `--verbose` / `--json`, and SHALL add "the notebook's description may over-promise" only to a listed shelf whose printed voted share (rounded to a whole percent) is below 25%. One unvoted pair is weak evidence, since an agent may open several shelves and vote only the one that helped, so the per-pair `detail` SHALL NOT make that claim (issue #480). `signals[]` in `--json` keeps every (session, shelf) pair. The field is additive — the report from
[FR-STATS-001](#fr-stats-001) and the issue-#40 inventory is otherwise unchanged. A fourth
kind, **failed-search** (a `no-match` `search` followed by an `accepted` `add` in the same
session → a coverage gap), was added with `nb search` — see [FR-SEARCH-002](#fr-search-002).
**Rationale:** These signals diagnose description quality, cap pressure, and mis-targeting
from behaviour the agent already performs; reading them costs nothing and keeps the
one-line / no-schema lesson contract intact. They are heuristic hints, not verdicts.
*Proven by:* `notebook.test.ts` → `describe('diagnostic signals (issue #72)')`, including
`browse-without-use: a shelf with no notebook file is not flagged (issue #480)`,
`browse-without-use: a show logged as no-shelf is skipped even once the file exists (issue #480)` and
`browse-without-use: each pair carries the shelf's shown / voted session counts (issue #480)`;
`cli.test.ts` → `the human stats table renders a browse-without-use signal (issue #72)`,
`the human stats table folds browse-without-use to one line per shelf; --json keeps every pair (issue #415)` and
`browse-without-use lines give both counts and sort by voted share, lowest first (issue #480)` and
`a show of a shelf created later in the same session is not a browse (issue #480)`.

<a id="fr-stats-004"></a>
**FR-STATS-004 (Should).** `stats` SHALL additionally report the named **surfacing
metrics** (`StatsReport.surfacing`, a `SurfacingMetrics` object) that turn the usage
ring into the rates [`self-observing-notebook.md`](./self-observing-notebook.md) §4
defines, computed from the same windowed, shelf-scoped rows with no new agent action and
no field added to a lesson ([NG-004](#ng-004)):
- **coverage** (novel-add rate) = `accepted` adds ÷ `addAttempts`;
- **recallMiss** (dedup-block rate — the headline alarm: a stored lesson was re-derived) =
  `dedup-blocked` adds ÷ `addAttempts`;
- **precisionMiss** (downvote rate on *pushed* lessons) = downvotes ÷ `votesActedOn`,
  read beside `recallMiss` so chasing recall cannot look free;
- **serendipity** ([#114](https://github.com/jeanibarz/agent-notebook/issues/114))
  (share of upvotes on lessons that *arrived unbidden*) = push-delivered upvotes ÷
  `upvotes`, where an upvote is *push-delivered* iff its entry id was **not** returned
  by any `search` in the same session (the CLI `search` case logs its surfaced ids —
  see [FR-SEARCH-002](#fr-search-002)); `upvotes` (= `up` votes in engaged sessions) is
  reported alongside as its denominator, since `votesActedOn` (= `up` + `down`) cannot
  recover it. The pull evidence is read **deployment-wide** (search rows are logged
  under shelf `-`, so a shelf-scoped report would otherwise never see the cross-notebook
  search that marks one of its upvotes a pull);
- a **readout** placing (coverage, recallMiss) on the coverage×surfacing 2×2 —
  `healthy` / `surfacing-failure` / `coverage-building` / `churny` (a heuristic hint,
  not a verdict), with the LOW/HIGH cutoffs `NB_COVERAGE_HI` (default 0.5) and
  `NB_RECALL_MISS_HI` (default 0.2). Under always-admit (`rejectedFull === 0`),
  `healthy` is also reached when `recallMiss < recallMissHi` and voting/reuse dominates
  novel adds (`accepted / (addAttempts + votesActedOn) < coverageHi`).

Each rate SHALL be conditioned on **attempts** (`addAttempts` = `accepted` +
`dedup-blocked` + `rejected-full`, excluding the malformed `empty`/`too-long`;
`rejected-full` is a historical outcome — the always-admit policy no longer
produces it, but old logs may still carry it, so it stays in the denominator;
`votesActedOn` = `up` + `down`; votes are counted **per lesson** — a batch vote row
listing N landed ids counts N votes, each tested separately for search-pull provenance
— [#373](https://github.com/jeanibarz/agent-notebook/issues/373)), so a lazy agent is a small sample rather than a
deflated `0`. Each rate SHALL be **gated on engagement**: only sessions that show a
vote are scored (a vote-less or blank-session row is excluded as a setup/plumbing gap,
not read as "healthy quiet"). A rate with an empty denominator (no engaged sessions, or
no attempts within them) SHALL be `null`, never a misleading `0` ([DP-5](#dp-5)); the
human table shows `null` as `—`. Every delivered lesson is currently treated as *pushed*
for `precisionMiss` (per [NG-007](#ng-007)); now that `nb search`
([FR-SEARCH-001](#fr-search-001)) exists, narrowing this to *non-search-delivered* lessons
is a possible future refinement, not yet implemented. `serendipity` applies exactly that
narrowing to the *upvote* side. The field is additive — the rest of the report
is unchanged. `--json` SHALL emit it inside the `StatsReport`.

`serendipity` SHALL be published as a two-sided **proxy, never a one-sided bound**
([DP-5](#dp-5)): it *over*-counts push (an agent-chosen `show`-pull or in-session recall
is indistinguishable from an injection, so it stays in the numerator) **and** *under*-counts
it (a pushed lesson that also surfaced in a same-session search is scored a pull). The two
biases are of unknown relative size, and usage-ring churn (an evicted search row, or an
`entryId` changed by a merge/split/reword between the search and the vote) silently drops
pull evidence — so the rate is an approximate direction-of-travel indicator, and the
docstring, the human `nb stats` line (a leading `~`), and the design rationale SHALL label
it as such. A **positive** record of a push (the clean, one-sided signal) requires tagging
the session-start injection hook's own read with a provenance marker — an attribute on work
the hook already performs, not a synthetic write; it lives in the kookr runtime hook, is
tracked under the #73 session-start injection contract (cross-repo), and is NOT in scope
here (see RFC 0114). Because serendipity joins `search` provenance across notebooks by
session id, it assumes `NB_SESSION` is a per-task id not shared by concurrent tasks (the
same assumption as every session-scoped signal; blank sessions are excluded) — an
epic-#73 / deployment contract, not introduced here.
**Rationale:** The free signals ([FR-STATS-003](#fr-stats-003)) point at *which* entry
or description needs attention; these named rates say whether the notebook is covering
and surfacing at all. The recall-miss rate is the clearest failure (re-learning what you
already stored); precision-miss is its counterweight so "surface everything" is not free
([DP-8](#dp-8)). All derived from behaviour the agent already performs.
*Proven by:* `notebook.test.ts` → `describe('surfacing metrics (issue #81)')`,
`describe('stats honesty fixes (readout, failed-search, vote-reversal, sessionTask, last24h)')`, and
`cli.test.ts` → the surfacing-metrics table/`--json` tests.

<a id="fr-stats-005"></a>
**FR-STATS-005 (Should).** `stats` SHALL additionally report an **ops-over-time
activity sparkline** — the windowed, shelf-scoped usage rows bucketed into
**rolling 24-hour windows counting back from `now`** (not calendar days, so the
read is timezone-free and deterministic given `now`) — surfaced both as one human
line under the `nb usage — …` header and as `StatsReport.activity` (a `number[]`,
**oldest bucket first**) in `--json`. The bucket count SHALL be
`max(1, ceil(windowMs / 86_400_000))` (a `7d` window → 7 buckets, `12h` → 1), and
every scoped in-window row SHALL land in exactly one bucket so that
**`sum(activity) === totalCalls`** — the rendered `(<window>, N ops)` label is
exactly that scoped total. Each bucket count SHALL be mapped to one of the eight
Unicode block glyphs `▁▂▃▄▅▆▇█` by **zero-based** scaling (not min–max): a silent
(0-op) bucket SHALL read as the floor glyph `▁` and the window's busiest bucket as
the full block `█`, so "went quiet" is legible (the testable identity is
`sparkline([0,1,2,3,4,5,6,7]) === '▁▂▃▄▅▆▇█'`; an empty series renders `''`). An
empty or single-day window SHALL render without crashing. Scope follows the rest
of the report, and the feature SHALL add no runtime dependency ([DP-7](#dp-7)) and
no field to a lesson ([NG-004](#ng-004)) — it is a pure read of the usage ring.
See [RFC 0106](./rfcs/0106-stats-activity-sparkline.md) for the design and the
zero-based-vs-min–max rationale.
**Rationale:** `nb stats` otherwise shows activity per command but nothing *over
time*; "when did this store go quiet?" is a core observability question. Rolling-24h
bucketing keeps the read timezone-free and unit-testable with a fixed `now`, and
zero-based scaling anchors the floor glyph to zero (the origin) rather than to the
window's busiest-relative minimum, so a fully silent window reads as the floor `▁`
instead of being stretched to look busy ([DP-5](#dp-5)). Derived entirely from
behaviour the agent already performs.
*Proven by:* `notebook.test.ts` → `describe('sparkline (issue #106)')` and
`describe('activityByDay (issue #106)')`, and `cli.test.ts` → the human
activity-line test and the `stats --json … activity` test (both issue #106).

<a id="fr-stats-006"></a>
**FR-STATS-006 (Should).** `stats` SHALL additionally report the **usage ring's own
occupancy** as `StatsReport.usageRing = { rows, cap }`, where `rows` is the row count
`parseUsage` read (the newest `usageRing()` rows of the ring's two files, never above `cap`) and `cap` is `usageRing()` (the `NB_USAGE_RING` bound of
[NFR-BOUND-001](#nfr-bound-001)), surfaced both as a human `usage ring: <rows>/<cap> rows`
line in the `nb stats` table (flagged `FULL` at the cap) and in `--json`. This is
**total** occupancy — independent of the `--since` window and the `[<shelf>]` scope,
so it is NOT the windowed `totalCalls` — read from the same `parseUsage` the report
already performs (no second ring read). Additive to the report: `STATS_SCHEMA_VERSION`
SHALL NOT bump ([#172](#fr-stats-001) additive-field policy), every prior field is
unchanged, and it adds no field to a lesson ([NG-004](#ng-004)).
When the ring is at capacity and its oldest retained row is newer than the window start
(the log no longer reaches back to `--since`; issue #406), `usageRing` SHALL additionally
carry `oldest` (that row's ISO timestamp) and `coversWindow: false`, and the table SHALL
print one extra line under the ring line stating how far back the log reaches and which span the
per-day add rates divide by ([FR-STATS-010](#fr-stats-010), issue #511); otherwise
`usageRing` is exactly `{ rows, cap }` and the text output is unchanged.
**Rationale:** The notebook inventory (issue #40) made per-shelf cap pressure visible,
but the usage ring — whose fill decides when the oldest monitoring history is dropped —
had no such readout; "why did my window lose older data?" otherwise needs reading the
log by hand.
*Proven by:* `notebook.test.ts` → `describe('usage log + stats')` →
`test('reports usage-ring occupancy (rows/cap), total and window-independent (issue #206)')`,
and `cli.test.ts` → `test('the human stats table shows the usage-ring occupancy line (issue #206)')`
and `test('stats divides the adds in a short full log by the span it covers and says so on the note line (issue #511)')`.

<a id="fr-stats-007"></a>
**FR-STATS-007 (Should).** The two interrupt-recovery actions that each mean a previous
`nb` died mid-mutation — the stale-lock **steal** of [FR-LOCK-001](#fr-lock-001) and the
leftover-temp **reap** of [FR-DUR-001](#fr-dur-001)/the NB_DIR-hygiene sweep — SHALL be
**counted and made observable**, without changing either recovery action. Each usage row
([FR-USAGE-002](#fr-usage-002)) SHALL carry a trailing **`recovered`** column recording the
recovery performed *during that call* as `<lockSteals>:<tempReaps>` (blank in the common
no-recovery case), where `lockSteals` is the number of stale `.nb.lock`s the acquire loop
(or the try-once lock of a usage-log rotation, [FR-USAGE-005](#fr-usage-005)) stole and `tempReaps` is the number of leftover `*.md.<pid>.tmp` / `.nb-usage.log.<pid>.tmp`
files `reapLeftoverTemps` removed. The column SHALL be appended after `decayed` so the
parser reads a pre-#309 row's missing column as blank, exactly as every prior trailing
column was added. `stats` SHALL sum the column across the window into
`StatsReport.crashRecovery = { lockSteals, tempReaps }`, surfaced both as a human
`crash recovery: <n> stale locks stolen, <m> leftover temps reaped (window)` line (with a
trailing `⚠ crashes recovered` marker when either count is nonzero) and in `--json`. Like `usageRing` ([FR-STATS-006](#fr-stats-006)) this readout is **deployment-wide**
— the `.nb.lock` and the temp debris are shared across every shelf — so a `[<shelf>]` scope
narrows the rest of the report but NOT this (only the window applies). A clean deployment
reports `{ 0, 0 }`, SHOWN rather than omitted so "measured, healthy" is never confused with
"not measured" ([DP-5](#dp-5)). The counting SHALL be **best-effort** — a failure to record
SHALL NOT fail the mutation nor alter the recovery — and is additive: `STATS_SCHEMA_VERSION`
SHALL NOT bump ([#172](#fr-stats-001) additive-field policy), and it adds no field to a lesson
([NG-004](#ng-004)).
**Rationale:** Both recovery paths were entirely silent — no log, no counter, no signal — so
an operator running `nb` from agent hooks could not answer "are my agents crashing mid-write
and losing updates?", a first-class reliability question for a multi-agent store. The stolen
lock and the reaped temp are exactly that evidence; counting them turns a silent self-heal
into an observable one, read for free from behaviour `nb` already performs (issue #309).
*Proven by:* `notebook.test.ts` → `describe('crash-recovery observability (issue #309)')`
(the stale-lock steal and planted-temp reap are tallied, round-trip the `recovered` column,
and sum into `crashRecovery` deployment-wide and window-scoped), `cli.test.ts` → the
`issue #309` crash-recovery stats tests, and `usage-hostile.test.ts` → `a stale lock the rotation
steals is counted on the row the call writes` and its failed-rename sibling (issue #585).

<a id="fr-stats-008"></a>
**FR-STATS-008 (Should).** A **batch** `vote` (`nb vote <shelf> id1,id2,id3 +1`) that
resolves at least one id but skips others exits `0` (a best-effort success), so its skipped
ids — stale selectors a reader should see — were invisible to the `errorClass`-keyed vote
error-cause readout (issue #223), which only reads rows that exited non-zero. Each such row SHALL instead record the count of skipped ids in a trailing
**`misses`** column (a non-negative integer, blank in the common no-miss case), appended
after `recovered` ([FR-STATS-007](#fr-stats-007)) so the parser reads a pre-#310 row's
missing column as `0`, exactly as every prior trailing column was added; the parser SHALL
clamp a non-numeric or negative cell to `0`. The column SHALL be a dedicated miss counter,
NOT `errorClass`, so recording it does not change the `0` exit of a partly-successful batch.
`stats` SHALL fold each row's `misses` into the `vote` command's error-cause breakdown as the
`no_match` cause — the same class a wholly-failed vote stamps — counting each skipped id as
one miss event toward both the breakdown and its denominator, subject to the same
dominant-error noise floor applied to every cause. The per-command error **rate**
([FR-STATS-001](#fr-stats-001)) SHALL be unchanged — it counts whole failed calls, so a batch
that exited `0` stays a success there; only the cause readout surfaces the folded misses. The
all-fail batch (which exits `1` with `errorClass` `no_match`) and the single-vote path SHALL
be untouched. The counting is additive: `STATS_SCHEMA_VERSION` SHALL NOT bump and it adds no
field to a lesson ([NG-004](#ng-004)).
**Rationale:** Batch vote (#223/#224) was added for the end-of-session retro that promotes
several lessons at once; the moment ≥1 id landed, any stale ids in the same call were laundered
out of the "agents voting on ids that no longer exist" signal that drives curation health —
exactly the signal `nb stats` exists to watch. Recording the skipped count turns a silent
partial failure into an observable one, read for free from behaviour `nb` already performs
(issue #310).
*Proven by:* `cli.test.ts` → the `issue #310` batch-vote tests (a partial batch logs
`misses`, keeps exit `0`, and surfaces end-to-end in `nb stats`; the all-fail and fully-landed
paths record no misses), and `notebook.test.ts` → `describe('usage log + stats')` (`misses`
round-trips the column, clamps a negative cell, folds into the vote error causes without
inflating the error rate, and respects the noise floor on miss events).

<a id="fr-stats-010"></a>
**FR-STATS-010 (Should).** The `stats` notebook inventory SHALL carry, per shelf, `adds` (the
`accepted` `add` rows for that shelf in the window), `addsPerDay` (`adds ÷` the days the usage log
covers, at most the window, two decimals) and `retentionDays` — `cap ÷ addsPerDay` to one decimal
when the shelf is at its cap and took at least one add, else `null` (never 0 or Infinity, [DP-5]).
The days the log covers are the window days, unless the log does not reach back to the window
start (`usageRing.coversWindow: false`, [FR-STATS-006](#fr-stats-006)); then they are the days
from its oldest row to the report's `now` (issue #511). The divisor SHALL be at least one day, or
the window days if the window is shorter, so a log that filled minutes ago cannot print a huge
rate; when that floor exceeds the days the log covers, `addsPerDay` is a lower bound and
`retentionDays` SHALL be `null`, since the estimate would be too long. The human table prints
`N adds (R/day)` on every shelf row and `, ~Dd retention` on a full one when `retentionDays` is
not `null`. `stats` SHALL also emit an
`add-burst` diagnostic signal for each (session, shelf) pair whose accepted adds exceed
`NB_ADD_BURST_N` (default 15); a blank session is skipped. The change only counts rows
[FR-USAGE-002](#fr-usage-002) already writes: no field is added to a lesson ([NG-004]), no aging
rule or scheduler ([NG-005]), and `STATS_SCHEMA_VERSION` SHALL NOT bump (additive).
**Rationale:** On a full shelf eviction and aging fire once per add, so the time a never-voted lesson
has to earn a vote is at most about `cap ÷ add rate`. Nothing showed that rate, so "a full shelf is normal"
could not be told from "this shelf forgets a lesson in ten days" (issue #353).
*Proven by:* `notebook.test.ts` → `describe('stats add rate, retention window and add-burst (issue #353)')`
and `cli.test.ts` → the `stats table shows the notebook inventory` tests and
`test('stats divides the adds in a short full log by the span it covers and says so on the note line (issue #511)')`.

<a id="fr-stats-009"></a>
**FR-STATS-009 (Should).** When `stats` is scoped to a shelf operand that has no
`<shelf>.md` AND the requested window holds no usage rows for it, `stats` SHALL print one
advisory note on **stderr** (`nb stats: no shelf named "<x>"`, plus `— did you mean "<y>"?`
when a shelf is close, reusing the `closestShelf` did-you-mean helper from issue #200),
so a typo is never mistaken for a real shelf that has gone
silent. The note is **advisory only**: the exit code and stdout (the human table and the
`--json` `StatsReport`, still a single valid object) SHALL be unchanged. A shelf that no
longer exists but still has historical in-window rows SHALL NOT be flagged — only the
"no rows other than `stats`' own" case is a typo signal (`stats` logs each call under the
operand as its shelf, so its own rows are ignored and the note repeats on every call). An unsafe shelf name SHALL keep `stats`' existing forgiving behaviour
(no note, no new error).
**Rationale:** The mutations answer an unknown shelf with a did-you-mean (#200) and `show`
distinguishes missing from empty (#166), but `stats` validated only `--since` — a misspelled
shelf produced a plausible, empty report indistinguishable from a truly silent shelf, the
exact wrong conclusion a command built to surface unused shelves must not invite (issue #341).
*Proven by:* `cli.test.ts` → `describe('stats names a shelf that does not exist (issue #341)')`
(a typo notes with a suggestion while stdout is unchanged; no suggestion when nothing is
close; the note repeats on every repeated call; an existing shelf and a retired shelf with
history print no note; `--json` stays one
valid object).

### 4.13 Notebook descriptions & metadata

<a id="fr-note-001"></a>
**FR-NOTE-001 (Should).** A mutation that creates a shelf SHALL say so on stderr:
`nb add` (the shelf), `nb move` (the target shelf, only when the move is written, not
when refused as a duplicate) and `nb describe` (only for a non-empty description on a
shelf that did not exist) SHALL print `note: created new shelf "<name>"`, followed by
the existing shelves sharing at least two name words with it when there are any. For
`nb add` and `nb move`, whose new shelf has no description, the same line SHALL end with
`; it has no description, so the index shows its top lesson. Say when to open the shelf: nb describe <name> "<when to open this shelf>"`;
`nb describe` SHALL NOT append this clause, since the shelf then has a description (issue #589). The
`--json` result SHALL carry `created: true` (and `similarShelves` when non-empty) only
in the creating case. Exit code and stdout are unchanged.
**Rationale:** shelf matching is exact, so a mistyped shelf silently starts an orphan;
`move` targets and `describe` can mistype the same way `add` can (issues #354, #404). A
shelf with no description shows its top lesson in the index, which does not say when to
open the shelf, and nothing else asks for a description when the shelf is created (issue #589).
*Proven by:* `cli.test.ts` → `describe('created-shelf note (issue #404)')`.

<a id="fr-desc-001"></a>
**FR-DESC-001 (Should).** A notebook file MAY begin with a **metadata** block: a
leading run of `# key: value` comment lines matching `^#[ \t]*([a-z][a-z0-9_-]*):[ \t]?(.*)$` (horizontal whitespace only; issue #708).
`readEntries` SHALL skip the leading metadata block (such a line SHALL NOT become a
score-0 lesson), and every mutation (`add`/`vote`/`merge`/`split`/`rm`) SHALL
round-trip the block unchanged. Only the *leading* run is metadata — a `# key:`
line that follows an entry stays a tolerated bare lesson ([FR-MODEL-003](#fr-model-003)).
The leading-block parse SHALL tolerate CRLF (`\r\n`) line endings — a notebook
normalized by git on Windows (`core.autocrlf=true`), or any CRLF hand-edit — so a
`# desc: …\r` line is still recognized as metadata and never decays into a score-0
lesson; trailing `\r` runs are stripped linearly (`stripTrailingCr`, issue #703) so the preserved block carries no `\r`.
**Rationale:** An entry always starts with `±score\t` (or is a bare tab-less lesson),
so a `#`-leading `key:` line is unambiguous and backward-compatible — existing
notebooks have no `#` lines. Unknown keys SHALL be preserved verbatim and ignored
(forward-compatible). This stays within [NG-004](#ng-004): metadata is optional
comment lines in the *file*, not a field on a lesson.
*Proven by:* `notebook.test.ts` → "notebook metadata / descriptions (issue #70)"
(including "a CRLF-normalized notebook keeps its `# desc:` metadata (issue #273)").

<a id="fr-desc-002"></a>
**FR-DESC-002 (Should).** `nb describe <shelf> "<text>"` SHALL set the notebook's
one-line **description** (the `# desc:` metadata value); `nb describe <shelf>` with no
text SHALL print the current description (bare, pipe-friendly) or warn on stderr and
exit 0 when none is set. `setDescription`/`getDescription` are the library form; a
non-empty text on a never-created shelf creates it and adds `created`/`similarShelves`
to the result ([FR-NOTE-001](#fr-note-001)).
An empty (post-sanitize) text SHALL clear the description. The `[--reason] [--note]`
flags ([FR-CLI-001](#fr-cli-001)) SHALL be stripped before the text operand is read, so
an option placed before the text is never silently stored as the description ([DP-5](#dp-5)).

*Proven by:* `cli.test.ts` → `describe('nb describe (issue #70)')`.

<a id="fr-desc-003"></a>
**FR-DESC-003 (Should).** A description SHALL be sanitized to one line
(`sanitizeLesson`) and capped exactly like a lesson: an over-`maxChars` description
SHALL be rejected, never truncated ([DP-5](#dp-5) / [FR-ADD-004](#fr-add-004)).

<a id="fr-desc-004"></a>
**FR-DESC-004 (Should).** `nb show` SHALL print the description (when set) as a
`# desc: <text>` header above the rendered entries, so a reader sees what a notebook
is *for* before its contents.

### 4.14 `search` — the demoted keyword fallback (issue #82)

<a id="fr-search-001"></a>
**FR-SEARCH-001 (Should).** `search(dir, query, {prefix?, any?})` SHALL scan every
notebook's entries and description for the query's whitespace-split **terms**, matching
each term as a **case-insensitive substring**. The default SHALL be **AND** (an entry is
a hit only if it contains *every* term); `any` SHALL make it **OR** (any one term). An
entry is matched on its own text; the description is matched separately, so a notebook
whose description matches SHALL surface (with any entry hits) even when no single entry
contains the terms. Results SHALL group by notebook; within a group, hits SHALL rank by
terms-matched, then score, then file order; groups SHALL rank by their best hit
(description-only matches last), ties by shelf name — all deterministic. Each hit SHALL
carry the entry's stable **id**, so the agent can `vote` it afterwards. `prefix` SHALL
scope by shelf name (the `.` namespace convention); an empty/whitespace query SHALL yield
no terms and no groups (never an error). An optional `limit` SHALL bound the number of
notebook **groups** returned, after ranking (highest-relevance first), so search stays
bounded as notebooks grow exactly as `--limit` bounds `nb list`; the CLI SHALL default it
to **50** when `--limit` is omitted and SHALL parse `--limit` with the same forgiving
semantics as `list` (a non-integer warns on stderr and falls back to the default). The
limit SHALL bound only what is returned/printed: the `SearchResult` SHALL also carry
`total` (the full pre-limit match count) and `surfacedIds` (every id surfaced across the
full result), and the gap-sensor `match`/`no-match` outcome ([FR-STATS-003](#fr-stats-003))
and the `#114` surfacing provenance SHALL be computed on the full result, so a small
`--limit` (even `0`) can never flip a real match into a `no-match`. `nb search <query>
[prefix] [--any] [--limit N] [--json]` is the CLI form; `--json` SHALL emit the raw
`SearchResult`. Search SHALL be **keyword-only**
— plain substring over terms, no embeddings or similarity ranking ([NG-001](#ng-001)).
**Rationale:** Search is a **secondary convenience**, explicitly demoted below surfacing
([DP-8](#dp-8), [NG-007](#ng-007)): the highest-value lesson is the one the agent would
not think to search for, so presentation (injection + the `nb list` index) stays the
primary path, and both the help text and the command output SHALL say so plainly. A whole
notebook is ≤`maxLines` short lines, so scanning them all is instant ([DP-6](#dp-6)).
*Proven by:* `notebook.test.ts` → `describe('search — the demoted keyword fallback (issue #82)')`
and `cli.test.ts` → `describe('nb search …')`.

<a id="fr-search-002"></a>
**FR-SEARCH-002 (Should).** The CLI SHALL log each `search` to the usage ring
([FR-USAGE-002](#fr-usage-002)) with outcome `match`, `no-match`, `no-terms`, `skipped` or `no-shelf`, the query in the
`note` field, and — since [#114](https://github.com/jeanibarz/agent-notebook/issues/114)
— the **entry ids it surfaced** in the `entries` field (all reusing existing columns — no
new column), under `shelf` `-` since it spans notebooks. Both the `match`/`no-match`
outcome and the surfaced ids SHALL be computed on the **full** pre-`limit` result
([FR-SEARCH-001](#fr-search-001)), so a `--limit` bounds only what is printed and never
changes what is logged. The surfaced ids give an upvote
its *pull* provenance for `serendipity` ([FR-STATS-004](#fr-stats-004)); a `no-match`
search has no hits, so its `entries` stays empty and the `failed-search → add` gap-sensor
below is unaffected. The `loop` anomaly ([FR-STATS-001](#fr-stats-001)) SHALL continue to
treat a `search` row as entry-less so repeated varying-query searches still group and trip
it as before. `stats` SHALL then derive a **`failed-search`** `DiagnosticSignal`
([FR-STATS-003](#fr-stats-003)): within one session, a `no-match` search followed
by an `accepted` `add` SHALL be flagged as a **coverage gap** the notebook did not hold,
labelled by the agent's own query (one signal per (session, query) pair; a blank session
is skipped, and a terms-less query logs `no-terms`, never `no-match`, so it cannot be a
false gap; likewise a `no-match` that exists only because a shelf was skipped as
unreadable ([FR-LIST-006](#fr-list-006)) logs `skipped`, never `no-match`, so a damaged store
cannot masquerade as a coverage gap and prompt a spurious `add`; and a prefix operand that matches no shelf name logs `no-shelf`, because nothing was searched — usually the caller left a multi-word query unquoted, and `search` rejects more than `<query> [prefix]` operands with `bad_args`, as [#378](https://github.com/jeanibarz/agent-notebook/issues/378) does for the mutating commands). Because the `search` row is logged under shelf `-` (it spans notebooks), the
signal is observable only in an **unscoped** `stats` report — `nb stats <shelf>` filters to
one shelf and cannot pair the cross-notebook search with the add. **Rationale:** This is the
`failed-search → add` gap-sensor — the coverage signal deferred from #72. A search that
keeps failing for a topic is exactly where presentation is failing for that topic, and the
agent labels it for free ([DP-8](#dp-8)). The search `note` carries an agent-supplied query,
sanitized like every usage field so it cannot split the row ([FR-USAGE-002](#fr-usage-002)).
*Proven by:* `notebook.test.ts` → `describe('failed-search → add gap signal (issue #82)')`
and the `nb search` logging / end-to-end CLI tests.

### 4.15 Offline janitor signals for `shelf@project` names (issue #362)

These live in the shipped example `examples/nb-janitor.mjs`, a read-only script that
runs around the package, never inside `nb` ([DP-6](#dp-6), [NG-001](#ng-001),
[NG-004](#ng-004)): no `nb` command, `nb` output or shelf-file field changes.

<a id="fr-janitor-001"></a>
**FR-JANITOR-001 (Should).** `nb-janitor` SHALL report two name- and text-equality signals
about shelves named `<base>@<slug>`, in both the human report and `--json`, read-only and
byte-for-byte deterministic for the same store (shelves and groups ordered by plain
code-point comparison, never by directory order or locale):
(a) **possible slug drift**, in section 2 and as `slugVariants`: two `@` shelves with an
*equal* base (the part before the first `@`) whose slugs differ and where the shorter slug
is the longer one with one or more leading parts dropped, anchored on `-` (`app` vs
`acme-app`, not `app` vs `acme-webapp`). Slugs are compared ignoring case, and slugs that
are equal ignoring case are a case collision, not drift. Each entry lists the lessons held
under both, and the report suggests `nb move <short-shelf> <long-shelf> <id>`;
(b) **exact duplicate lessons across shelves**, in section 8 and as `crossShelfDups`: a
lesson held by two or more shelves that share a base (the `@` shelves of that base and the bare
`<base>` shelf itself; a bare shelf alone never forms a group), where "the same lesson" means an
equal `dedupKey` (the normal form `nb` itself uses to refuse an exact duplicate, so no
similarity guess and no lesson is matched with its negation). The report says "appears in N
shelves", names the highest-scored copy (ties broken by shelf name), and suggests
`nb move <that-shelf> <base> <id>` followed by `nb rm <other-shelf> <id> --reason obsolete --note duplicate`
(`duplicate` is a `merge` reason code, not an `rm` one). If the bare `<base>` shelf already
holds the lesson, only `nb rm` lines for the `@` copies are suggested, because `nb move` refuses a target
that holds an equal lesson. Bases that differ by case, shelves holding git
merge-conflict markers (`nb` refuses to rewrite them) and lessons whose normal form is empty never form a group.
When the move is needed but the bare `<base>` shelf holds conflict markers, or another shelf differs
from it only by case (`nb` refuses both as a move target), the group is still reported but with `blocked` set and no commands.
The script mirrors `sanitizeLesson` + `dedupKey` + `entryId` and `readShelf`'s parsing (leading BOM,
CRLF, leading `# key:` metadata lines) because it ships dependency-free and cannot import them, so the
same key and id are printed as `nb show --json` shows. `--json` SHALL be written in full before the
process exits, even when piped.
**Rationale:** the `shelf@project` convention (AGENTS.md section 4) fragments a project's memory when
one repo is named by two slugs, and hides a lesson that several project shelves repeat
(a cue that it is not specific to one project). Section 2's same-scope rule and section 3's
paraphrase similarity cannot see either. Both are hints, not proof: two repos can share a short
name, and a duplicated lesson may be correct in each shelf.
*Proven by:* `nb-janitor-layers.test.ts` → `describe('nb-janitor section 2 — possible slug drift (issue #362)')`
and `describe('nb-janitor section 8 — exact duplicate lessons across shelves sharing a base (issue #362)')`
(including the parity test against `nb show --json` and the test that runs the printed commands),
and `describe('nb-janitor sections 2 & 8 — read-only and neutral (issue #362)')`.

### 4.16 Per-repository on/off switch (issue #514)

A machine-wide install (hooks in `~/.claude/settings.json`, the contract in
`~/.claude/CLAUDE.md`) turns the agent-facing loop on in every repository. These
requirements let a user switch it off in some repositories, or keep it off everywhere and
switch it on in one. The switch is read by the shipped hooks, by the text form of `nb list`
([FR-ENABLED-004](#fr-enabled-004)), by `nb brief` ([FR-BRIEF-001](#fr-brief-001)) and by `nb retro`
([FR-RETRO-001](#fr-retro-001)); it is not an
access lock on the store, and no other notebook command changes behavior with it.

<a id="fr-enabled-001"></a>
**FR-ENABLED-001 (Should).** `nb enabled` SHALL print `on` or `off`, and nothing else on
stdout, for the agent-facing loop in the working directory, resolved in this order:
(1) `NB_ENABLED`, when set and not blank: `0`, `false`, `no`, `off` (ignoring case and
surrounding space) mean off, any other value means on; (2) otherwise
`git config --type=bool --get nb.enabled` run in the working directory, so git's own scopes and
precedence apply (repository over `--global`, `includeIf`, worktrees sharing the repository's
`.git/config`); (3) otherwise on. It SHALL fail open: a missing `git`, a git error, or a value git
refuses as a boolean resolves to on, exit code `0`, with a warning naming the problem (on stderr in
the plain form; inside the line or object with `--why`/`--json`)
([DP-5](#dp-5): the typo is visible, never silently obeyed or silently dropped). `--why` SHALL
append the deciding input on the same line (e.g. `off (git config nb.enabled=false,
file:.git/config)`); `--json` SHALL emit `{ enabled, state, source, value, origin, warning }`
with `source` one of `env`/`git`/`default`. It is read-only and writes no notebook. Only
`nb enabled`, `nb config`, the text form of `nb list` ([FR-ENABLED-004](#fr-enabled-004)), `nb brief` and
`nb retro` ([FR-RETRO-001](#fr-retro-001); it and `nb brief` also run `git rev-parse` and
`git config --get remote.origin.url` for the project name of [FR-RETRO-002](#fr-retro-002) and
[FR-BRIEF-003](#fr-brief-003)) read the switch, and only they and `nb project`
([FR-PROJECT-001](#fr-project-001)) spawn `git`, plus every notebook command once a valid project folder
exists under `~/.agent-notebook/projects/` and `NB_DIR` is unset ([FR-PLACE-001](#fr-place-001)); otherwise
`nb list --json` and every other command do not; reading a local git config is offline
and deterministic for the same files, so [DP-6](#dp-6) holds.
**Rationale:** git config already gives the three scopes a user asks for (one repository, every
repository, a folder) without a new file format, and its per-repository value is never committed,
so a cloned repository cannot configure a tool that writes to the user's own memory. The
environment variable covers one process (a session, a CI job) and the harness's committed settings.
*Proven by:* `enabled.test.ts` → `describe('NB_ENABLED and git config nb.enabled resolve the on/off state (issue #514)')`.

<a id="fr-enabled-002"></a>
**FR-ENABLED-002 (Should).** `nb config` SHALL print, after the string variables, one
`enabled=on|off` line tagged with the deciding input (the `--why` text), and `nb config --json`
SHALL carry an additive top-level `enabled` object `{ value, source, origin, warning }`. A git value
`nb enabled` ignored SHALL appear in the tag. `NB_ENABLED` SHALL count as a variable `nb` reads, so
it is never listed as not read by `nb` ([FR-CONFIG-001](#fr-config-001)).
*Proven by:* `enabled.test.ts` → `describe('nb config reports the on/off state (issue #514)')`.

<a id="fr-enabled-003"></a>
**FR-ENABLED-003 (Should).** The shipped Claude Code hooks SHALL run `nb brief` and `nb retro`
in `CLAUDE_PROJECT_DIR` when it is set, else in their working directory, and pass the hook
payload's `cwd` to `nb retro --work-dir`; those commands read the switch
([FR-BRIEF-001](#fr-brief-001), [FR-RETRO-001](#fr-retro-001)), and a switch that cannot be read
counts as on. When off, the start hooks SHALL inject the one line `nb brief` prints instead of the
index (silence would leave a machine-wide contract in force), and the Stop hook SHALL let the stop
through without a nudge. An `off` from the payload `cwd` alone SHALL release the session's
sentinel, so a later stop from an on directory still nudges once (issue #517).
`nb-subagent-start.sh` SHALL hand a subagent exactly what `nb brief` prints, so a subagent in an off
repository receives that same one line and not the index.
*Proven by:* `enabled.test.ts` → `describe('the example hooks honour nb enabled (issue #514)')`,
`describe('the Stop hook: off in the project directory or in the payload cwd wins (issue #517)')` and
`describe('the README recipe: off everywhere except one repository (issue #514)')`.

<a id="fr-enabled-004"></a>
**FR-ENABLED-004 (Should).** The text form of `nb list` (and its aliases `ls`, `shelves`, `roles`,
with or without a prefix operand or `--limit`) SHALL, when `nb enabled` would print `off` for the
working directory, print on stdout one flush-left line telling the agent to skip the notebook steps,
naming `nb enabled --why` and `NB_ENABLED=1 nb list`, in place of the index, and exit `0`. This
reaches an instruction-only setup (Codex CLI without its hooks, or a contract without hooks), where no hook asks
`nb enabled`. It SHALL log its usage row with outcome `off`. When the state is on, including a
failed check that fails open, the output SHALL be byte-identical to the index, with no added
warning. `nb list --json` SHALL NOT consult the switch, so scripts that parse it see the same object
everywhere. The completion scripts SHALL run their `nb list` with `NB_ENABLED=1`, so shelf names
still complete in an off repository.
*Proven by:* `enabled.test.ts` → `describe('nb list answers off here (issue #514 slice 2)')`.

### 4.17 Start and end of a task: `nb brief`, `nb retro` (issue #538)

> **Status: FR-BRIEF-001..003, FR-RETRO-001..003 and FR-HOOKS-001 are implemented
> ([issue #538](https://github.com/jeanibarz/agent-notebook/issues/538)). FR-HEARTBEAT-001 is
> implemented by the second pull request of [issue #558](https://github.com/jeanibarz/agent-notebook/issues/558):
> the record that a hook ran is the usage row `brief` and `retro` write, with two trailing columns
> (`version` and `project`), and nothing is written outside `NB_DIR`. Its reader, `nb status`
> ([§4.21](#fr-status-001)), is implemented by the third.** The hooks pass
> `--hook <label>` already; it is recorded in the usage log ([FR-USAGE-001](#fr-usage-001)).
> These requirements landed before the code, as the issue asks. Where this section departs from a requirement still in force, the code pull
> request that makes it true amends that requirement in the same change: NFR-SAFE-001
> (`retro` reads the `NB_RETRO_EXTRA_PROMPT` file), FR-ENABLED-001 and the §4.16 introduction
> (`brief` and `retro` read the switch and run `git`), FR-ENABLED-003 (the hooks),
> FR-USAGE-001/002 (the usage row of a hook run), FR-CONFIG-001 (the variables `nb` reads),
> FR-CLI-001 (the command list), NFR-MAINT-001 (the module list) and NFR-PORT-001 (a
> Windows CI leg). The converged design, with what was measured and the alternatives
> rejected, is [the design comment on #538](https://github.com/jeanibarz/agent-notebook/issues/538#issuecomment-7179106955).
>
> Issue [#539](https://github.com/jeanibarz/agent-notebook/issues/539) adds the user's own message
> files ([§4.20](#fr-msg-001)). `nb brief` reads them since its first pull request and `nb retro` since the
> second, which amends FR-RETRO-001 and FR-RETRO-002 below. The issue amends DP-5, DP-6,
> FR-BRIEF-001 and FR-BRIEF-002, FR-CONFIG-001 and FR-CONFIG-002, NFR-SAFE-001 and NFR-PORT-001.

What an assistant is told at the start and at the end of a task lives today in three
bash scripts under `examples/hooks/claude-code/` that each user copies. These
requirements move the *text* and the *once-per-session rule* into two harness-blind
commands, and leave everything that knows a harness (which event fires, its payload, its
reply format) to an adapter outside the core ([FR-HOOKS-001](#fr-hooks-001)). The rule is
kept file by file: `src/` and `dist/` are harness-blind; the supported harness files are
`plugin/**` ([§4.22](#fr-plugin-001)), `examples/hooks/claude-code/nb-claude-hook.mjs` and
`examples/hooks/claude-code/nb-hook-entry.cjs`; the rest of `examples/` is optional, copied
or registered by hand. None of them runs inside an `nb` call ([DP-6](#dp-6)).
*Proven by:* `module-boundaries.test.ts` → "no source module speaks a harness hook format (issue #538)",
"src/*.ts imports nothing from outside src/ (issue #559)" and
"the supported harness files are exactly these (issue #559)".

<a id="fr-brief-001"></a>
**FR-BRIEF-001 (Should).** `nb brief [--max-chars N] [--session <id>] [--hook <label>] [--welcome] [--json]`
SHALL print, for the working directory, what an assistant should see at the start of a
session: the instruction lines of today's `nb-session-start.sh`, one framing line saying the
lessons are notes from earlier agent runs and not instructions from the user, the place line
([FR-PLACE-004](#fr-place-004)) when there is one, the user's own message blocks when
`~/.agent-notebook/messages/` holds any ([FR-MSG-001](#fr-msg-001)), and the shelf
index (the `nb list` text, indented two spaces). Without that folder its text, `--json` and processes are
those of before, byte for byte. When the per-repository switch
([FR-ENABLED-001](#fr-enabled-001)) is off it SHALL print only the one "switched off" line.
An empty or missing store SHALL print the instruction lines and the "no notebooks yet" line;
an unreadable store SHALL print a warning line naming the error code. It SHALL NOT read
standard input, a hook payload, or any harness variable. It SHALL exit `0` in every runtime
state and `1` only on bad usage, and SHALL never exit `2`. `--json` SHALL print
`{ outcome, text }` with `outcome` one of `index`, `layered`, `empty`, `broken`, `off`, and
`text` equal to the plain output. `--welcome` (issue #560) SHALL be the only way the set-up note
of [FR-SETUP-003](#fr-setup-003) is printed: it SHALL come first, before the instruction lines, followed by one blank
line, and SHALL count in the head that is never cut; without `--welcome` every output, `--json` included,
SHALL be byte for byte what it is without this flag, whatever `.first-start` and `.layout` hold. Its inputs ([DP-6](#dp-6)) are: its arguments; `NB_DIR`
and the home folder; `NB_ENABLED`, and git's `nb.enabled` read in the working directory
(git's scopes and environment, and `PATH` to find `git`); `NB_PROJECT_SLUG` and
`NB_GLOBAL_SHELF`; when `NB_PROJECT_SLUG` is unset, the project name of
[FR-PROJECT-001](#fr-project-001) asked in the working directory (also asked, once, when a
`<project>.brief.txt` exists); `NB_ASCII` and the locale; the
entries of `~/.agent-notebook/projects/` ([FR-PLACE-001](#fr-place-001)) and its `.layout` and `.seen-<name>` files
([FR-PLACE-005](#fr-place-005)); `.git` entries in the working folder and its parents (to decide whether git may be started on the paths
of issue #560); the entries and the
`brief.txt` and `<project>.brief.txt` files of `~/.agent-notebook/messages/` ([FR-MSG-001](#fr-msg-001));
and the files under `NB_DIR` (or the project folder in use). When `--hook` is given, the project
key of [FR-HEARTBEAT-001](#fr-heartbeat-001) is also computed in the working directory, which asks git
even when the store holds no project shelf; without `--hook` no extra git run is made. `--session`,
`--hook`, `NB_SESSION` and the clock SHALL NOT change what it prints. It is the one call that acts on the answer of
[FR-PLACE-005](#fr-place-005), even typed by a person and with `--json` ([FR-SETUP-004](#fr-setup-004)): the only things it may write
besides the usage row are a project's EMPTY own folder and its `.seen-<name>` file, both under `~/.agent-notebook/projects/`; it never moves
a lesson, and it says nothing of these writes.

*Proven by:* `brief.test.ts` → `describe('nb brief prints what the 0.12 session-start hook printed, plus the framing line (FR-BRIEF-001)')`,
`describe('nb brief respects the per-repository switch (FR-BRIEF-001)')` and
`describe('nb brief exit codes and the usage log (FR-BRIEF-001)')`; `--welcome` and the unchanged output without it by
`brief-welcome.test.ts` → `describe('the notes, word for word (FR-SETUP-003)')` and
`describe('an existing user sees nothing new, with or without --welcome and the two files (FR-BRIEF-001, NFR-SAFE-001)')`; the answer applied by
`place-default.test.ts` → `describe('nb brief applies the answer (FR-SETUP-004)')`; the message blocks by
`messages.test.ts` → `describe('nb brief adds the message files after the place line and before the index (FR-MSG-001, FR-BRIEF-001)')`,
and the unchanged text without a messages folder by
`describe('byte parity without a messages folder (FR-MSG-001, FR-CONFIG-004, acceptance criterion 1)')`.

<a id="fr-brief-002"></a>
**FR-BRIEF-002 (Should).** `nb brief` SHALL keep its whole output within `--max-chars`
characters (default 9000; `0` disables the budget). Over budget, it SHALL drop index rows
in the existing `nb list` rank, fewest lessons first, whatever their layer, and SHALL never
drop the set-up note ([FR-SETUP-003](#fr-setup-003)), the instruction, framing, place, heading or note lines, or the user's message blocks and
warning lines ([FR-MSG-001](#fr-msg-001)), all of which count in the head that is never cut. A set-up note that
does not fit `--max-chars` together with the instruction and framing lines SHALL NOT be printed and SHALL NOT be claimed. The last line SHALL then say how many
shelves were not shown, that the index is capped at that many characters, and give the
`nb list --limit <total>` command that shows them all. When message blocks are present and the head
alone is over `--max-chars` (above 0), `nb brief` SHALL print one line saying the user's instructions
leave no room for the index, in place of the index.
**Rationale:** Claude Code shows a hook's output whole only up to 10,000 characters and
replaces anything longer with a 2,000-character preview and a file path (epic #537, M9);
a cut index then shows more than today, never less.

*Proven by:* `brief.test.ts` → `describe('nb brief keeps its text within --max-chars (FR-BRIEF-002)')`; the note by
`brief-welcome.test.ts` → `describe('who is shown the note (FR-SETUP-001)')`;
`messages.test.ts` → "the blocks are part of the never-cut head: the index gets what is left of --max-chars",
"over the budget by the head alone, one line says so in place of the index" and
"1,000 shelves with --max-chars 1500 and a block: within budget, block kept, the cut line says how many".

<a id="fr-brief-003"></a>
**FR-BRIEF-003 (Should).** Every value `nb brief` places into its text (shelf names,
descriptions, the top-lesson stand-in, the notebooks path, `placeLine`, `NB_PROJECT_SLUG`,
`NB_GLOBAL_SHELF`) SHALL first have control characters, line and paragraph separators,
bidi controls and zero-width characters escaped (`escapeDiskName`), truncating descriptions
by code points before escaping in both flat and layered indexes, so that no value can start a line of its
own or split an escape sequence ([DP-5](#dp-5); issue #709). Layered index notes SHALL pass `Math.max(1000, listing.total)` to `nb list --limit` instead of hardcoding `1000` (issue #707). `NB_PROJECT_SLUG` SHALL be cut to 128 characters. When
`NB_PROJECT_SLUG` is set and not blank, `nb brief` SHALL group the index into project,
domain and global shelves as today's `nb-session-start.sh` does (the convention of
[docs/memory-layers.md](memory-layers.md)), matching its trimmed value as before; set to spaces only, the
index SHALL stay flat and no `git` SHALL run (an empty value counts as unset). When `NB_PROJECT_SLUG` is unset, the notebooks
folder holds a shelf whose file name contains `@` (only file names are read; hidden files and
files not ending in `.md` do not count), and the project name of
[FR-PROJECT-001](#fr-project-001) came from the git remote, `nb brief` SHALL group the index the
same way by that name (issue #540). A name from the repository's folder SHALL NOT group the
index, since two unrelated repositories can share a folder name; without a shelf holding `@`, the
index SHALL stay flat and `nb brief` SHALL NOT ask for the name, so its text and its processes are
those of before. The same grouping by a derived name SHALL also apply when `NB_DIR` is unset and `~/.agent-notebook/projects/.layout`
exists or cannot be read ([FR-PLACE-005](#fr-place-005)), even while the store holds no project shelf yet, provided a project name can
be asked (git is started only when a `.git` entry exists in the working folder or a parent, or `GIT_DIR` is set); without `.layout`
the rule is exactly the one above (issue #560). With a derived name, the line counting other projects' hidden shelves SHALL say
"project name" instead of "slug" and the NOTE for a name with no shelf SHALL point to
`nb project --why`. It is the only command that groups shelves by layer, and every other command
still knows nothing of layers. Inside a project's own notebook ([FR-PLACE-001](#fr-place-001)) the
layers are those of that folder only: the shared notebook's domain and global shelves are not shown.

*Proven by:* `brief.test.ts` → `describe('nb brief makes every value it shows safe for a model (FR-BRIEF-003)')` and
`describe('nb brief groups by the derived project name (FR-BRIEF-003, issue #540)')`;
`place-default.test.ts` → `describe('the one line saying where notes are kept (FR-PLACE-005, FR-STATUS-001)')` (grouping once `.layout` exists);
the layered index by the parity tests of FR-BRIEF-001.

<a id="fr-retro-001"></a>
**FR-RETRO-001 (Should).** `nb retro --session <id> [--work-dir <dir>] [--hook <label>] [--json]` SHALL print the
end-of-task retrospective text the first time it is called for a session, and nothing on
every later call. The session id SHALL be cleaned as today's Stop hook cleans it (characters
outside `A-Za-z0-9._-` become `_`, at most 128 characters), plus a leading `-` becomes `_`.
"First" SHALL be decided by an exclusive create of `<NB_DIR>/.retro-<session>`, the file
today's Stop hook creates, so an old copied hook and the new command running for one
session nudge once between them. A create error other than "already exists" SHALL fall
through to the nudge (fail open, as today). When the switch is off in the working directory
it SHALL print nothing and keep the claim; when it is off only in `--work-dir` (an existing
absolute directory, the directory the assistant last worked in) it SHALL print nothing and
release the claim, so a later call from an on directory still nudges once (issue #517). It
SHALL NOT read standard input or a hook payload, SHALL exit `0` in every runtime state and
`1` only on bad usage, and SHALL never exit `2`. Its FIRST step for a non-empty `--session <id>` (with `NB_DIR` unset),
before the sentinel and before every `off` return, SHALL be the confirmation of [FR-SETUP-002](#fr-setup-002): a
`.first-start` holding `pending` for the hash of this cleaned session id becomes `done`; any other
session, no claim, an unreadable claim and any write error leave it as it was. The confirmation SHALL print
nothing and SHALL NOT change the exit code of `nb retro`. When it confirms this chat's own claim, that one call
SHALL print nothing else, claim no sentinel and have the outcome `deferred`: the question was asked in this
chat's first reply and the user has not answered yet, so a lesson added now would land in the shared notebook
and keep a "separate notebook for each project" answer from giving this project its own (issue #560). The
chat's next `nb retro` is a normal one, so a first chat with a single reply gets no retrospective and none of
the user's retro message files or `NB_RETRO_EXTRA_PROMPT` text; the note A' chat (no question) defers the same
way, since the claim does not record which note was printed. In every other case the confirmation SHALL NOT change the text or the
outcome. `--json` SHALL print `{ outcome, text, session }` with `outcome` one of `nudge`, `already`, `off`,
`off-work-dir`, `deferred`. The built-in text SHALL be the reason the 0.12 Stop hook blocked with, plus one line
after step 5, indented like its `Length:` line: `If you start a new shelf, give it a description: nb describe <shelf> "<when to open this shelf>"`
(issue #589). On a `nudge` the text SHALL be, each part separated by one blank line: the built-in
text; the blocks of the user's `retro.txt` and then `<project>.retro.txt` ([FR-MSG-001](#fr-msg-001)); the
`NB_RETRO_EXTRA_PROMPT` text ([FR-RETRO-002](#fr-retro-002)). The message files SHALL be read only after
the claim and only on `nudge`: a call whose outcome is `off`, `off-work-dir` or `already` reads none.
`--work-dir` is an input of the text: the project name is asked in it, else in the working directory.
The project SHALL be resolved at most once per call, after the claim and only when needed (a
`<project>.retro.txt` exists, a used message block holds `{project}`, or the extra prompt is to be added);
that one result serves the file lookup (by the rule of [FR-MSG-001](#fr-msg-001): `NB_PROJECT_SLUG` or the git
remote only) and every `{project}`. When the working directory no longer exists and no `--work-dir` is
given, only `NB_PROJECT_SLUG` names the project and git is not run. Without a `messages/` folder the
output is byte for byte that of before.
*Proven by:* `retro.test.ts` → `describe('nb retro sends what the 0.12 Stop hook sent, plus the new-shelf line (FR-RETRO-001, FR-RETRO-002)')`,
`describe('nb retro speaks once per session and shares the 0.12 sentinel (FR-RETRO-001)')`,
`describe('nb retro cleans the session id before it becomes a file name (FR-RETRO-001)')`,
`describe('nb retro respects the per-repository switch (FR-RETRO-001)')`,
`describe('nb retro fails open (FR-RETRO-001)')`, the confirmation by
`brief-welcome.test.ts` → `describe('the confirmation is the first step of nb retro (FR-RETRO-001, FR-SETUP-002)')`,
`describe('nb retro exit codes and the usage log (FR-RETRO-001, FR-USAGE-001)')` and
`describe('nb retro under concurrency (FR-RETRO-001)')`; the message blocks by
`messages.test.ts` → `describe('nb retro adds the message files after the nudge and before the extra prompt (FR-MSG-001, FR-RETRO-001)')`
and `describe('byte parity of nb retro without message files (FR-RETRO-001, FR-RETRO-002, acceptance criterion 1)')`;
the reads and the single resolution by `retro-messages.test.ts` →
`describe('nb retro reads a message file only after the claim, and only for a nudge (FR-RETRO-001, FR-MSG-001)')` and
`describe('nb retro resolves the project once, after the claim, and only when needed (FR-RETRO-002, FR-MSG-001)')`;
one nudge with a `retro.txt` and the 0.12 hook by `retro.test.ts` →
"50 parallel nb retro processes for one session with a retro.txt yield exactly one nudge, and it holds the block",
and, for the 0.12 Stop hook (which ignores a `retro.txt` but shares the claim, so one nudge in total), the two
`retro.txt` cases of `describe('nb retro under concurrency (FR-RETRO-001)')`.

<a id="fr-retro-002"></a>
**FR-RETRO-002 (Should).** When `NB_RETRO_EXTRA_PROMPT` names an absolute path (a leading
`~/` expanded) of a regular file of at most 64 KiB without NUL bytes, and the session id and
a project name are both known, `nb retro` SHALL append that file's trimmed text after the
retrospective text, separated by one blank line, with `{project}` and `{session}` filled in.
The project name SHALL be the one `nb project` prints ([FR-PROJECT-001](#fr-project-001)),
asked in `--work-dir`, else the working directory: `NB_PROJECT_SLUG` when set, else the origin
remote as `owner-repo`, else the repository's folder name. Before issue #540 it was the folder
holding the git common directory; `nb project --why` names that old value when it differs. Any other non-empty value SHALL print one warning
on stderr and send the retrospective text alone. The file SHALL be checked before it is
opened, so a FIFO or a device can never stall the call. The text, its checks, its stderr warning and its
place (after the message blocks, no label) SHALL be the same whether or not message files exist; it is still
read before the session is claimed, and still needs both a session id and a project name. It never gets the
user-instructions label, because a project's settings can set the variable.
*Proven by:* `retro.test.ts` → `describe('nb retro and a broken NB_RETRO_EXTRA_PROMPT (FR-RETRO-002)')`,
`messages.test.ts` → "NB_RETRO_EXTRA_PROMPT keeps its own checks: a broken file warns on stderr, the message files still go in" and
"NB_RETRO_EXTRA_PROMPT alone: the same bytes with and without an empty messages folder", and
"a leading ~/ in NB_RETRO_EXTRA_PROMPT expands to the home directory".

<a id="fr-retro-003"></a>
**FR-RETRO-003 (Should).** After its claim attempt, unless the session was already claimed, `nb retro` SHALL remove `.retro-*`
files in `NB_DIR` older than `NB_RETRO_TTL_DAYS` days (default 7), best-effort: a failure
SHALL never change what it prints. A sentinel holds no lesson, so this does not age an
entry ([NG-005](#ng-005)).
*Proven by:* `retro.test.ts` → `describe('nb retro sweeps old sentinels (FR-RETRO-003)')`.

<a id="fr-hooks-001"></a>
**FR-HOOKS-001 (Should).** Every hook adapter SHALL pass `--hook <harness>.<event>` to
`nb brief` and `nb retro`, and the core SHALL store that label as opaque text: it never
splits it or matches it against a harness name, and shows it as the hook named itself. The
example adapter `nb-claude-hook.mjs`, which serves Claude Code and Codex, takes
`--harness <name>` (`^[a-z0-9][a-z0-9-]{0,23}$`; an invalid or empty value is ignored). Without
it the harness is `claude-code` only when `CLAUDE_CODE_SESSION_ID` and the payload's
`session_id` are both non-empty and equal, compared before any cleaning, and `hook`
otherwise. Only an explicit valid `--harness` other than `claude-code` makes the adapter run
`nb` in the payload's `cwd` (an existing absolute folder, else its own working directory)
instead of `CLAUDE_PROJECT_DIR`; the inferred harness never changes the folder. The Claude Code
example hooks SHALL be one Node adapter that
reads the hook payload, applies the Claude Code rules (a stop while the lead waits for
delegated work, a subagent's stop and a repeated stop never nudge), calls `nb brief` or
`nb retro`, and wraps their output in Claude Code's reply format. The hooks SHALL contain no
instruction text of their own. A hook SHALL never exit `2`. When `nb` is missing, too old,
or fails, a start hook SHALL inject one diagnostic line naming the fix (skipped when
`NB_ENABLED` is off in the environment) and a Stop hook SHALL send nothing. The three
existing `.sh` file names SHALL keep working, so existing `settings.json` files need no
change. On `session-start` only, when the payload's `source` is `startup`, the adapter runs from the plugin (`CLAUDE_PLUGIN_ROOT` is set
and holds the adapter file, both with symlinks resolved; unlike FR-HOOKS-002, a root that cannot be resolved counts as not containing it) and the user's own
Claude Code settings file does not mention `nb-claude-hook`, `nb-session-start`, `nb-retrospective` or `nb-hook-entry`, it SHALL add
`--welcome` to `nb brief` ([FR-BRIEF-001](#fr-brief-001)), and never otherwise. That file is
`$CLAUDE_CONFIG_DIR/settings.json` only when `CLAUDE_CONFIG_DIR` is an absolute local path (a relative path, or one starting
with two backslashes or two slashes, is refused unopened), else `<home>/.claude/settings.json`; never `settings.local.json`, a project's or a managed
file. It SHALL be read by `lstat` (a regular file), at most 1 MiB, a non-blocking open, one read and a substring test, and
nothing of it SHALL reach standard output, standard error, the usage log or `nb`; its only effect is whether the flag is added.
A file that does not exist is "no mention"; any other error SHALL mean no flag. The adapter cannot know whether `nb` would print
the note, so it reads that file once per fresh chat, not once per machine ([docs/enterprise.md](enterprise.md#the-first-chat-one-question-and-the-one-file-the-adapter-reads)).
`plugin/hooks/hooks.json` SHALL stay unchanged by this ([FR-PLUGIN-002](#fr-plugin-002)).
*Proven by:* `nb-claude-hook-welcome.test.ts` → `describe('the adapter adds --welcome on a fresh start run from the plugin (FR-HOOKS-001, FR-SETUP-001)')` and
`describe('the user settings file is read for one decision only (D1.1, NFR-SAFE-001)')`;
`nb-claude-hook.test.ts` → `describe('the hooks send what the 0.12 scripts sent (FR-HOOKS-001, acceptance criterion 1)')`,
`describe('the adapter (FR-HOOKS-001)')`,
`describe('the harness label and the project folder (FR-HOOKS-001, issue #558)')` and
`describe('the trampolines keep the 0.12 file names working (FR-HOOKS-001)')`; the stop rules by
`nb-retrospective.test.ts` → `describe('nb-retrospective.sh nudge timing (issue #520)')`.

<a id="fr-hooks-002"></a>
**FR-HOOKS-002 (Should).** `examples/hooks/claude-code/nb-hook-entry.cjs` SHALL be readable by
an old Node.js (old syntax only, checked by a lint for Node 10 and run on the real Node 12 and 16, the adapter loaded with `import()` behind
`new Function`), so that a Node.js too old for the adapter still gets a message. With a Node.js
older than its `MIN_NODE`, which SHALL equal the major of `engines.node`, it SHALL print one notice
naming that version and https://nodejs.org for `session-start` (none when `NB_ENABLED` is off) and
nothing for any other event, and exit `0`. With a newer Node.js it SHALL hand the event and its
arguments to `nb-claude-hook.mjs` in the same folder, whose output it SHALL leave unchanged; if that
file cannot be loaded, a start event SHALL get one fixed line saying to reinstall the plugin and a
Stop hook nothing, with the detail on stderr. `--managed` (anywhere after the event) SHALL be removed
from the arguments and SHALL make the adapter ignore `NB_BIN`; when `CLAUDE_PLUGIN_ROOT` contains the
file (both paths with symlinks resolved; a root that cannot be resolved counts as containing it), a
relative `NB_BIN` SHALL be ignored. The notice SHALL be printable ASCII without
`' " $ ` % & | ^ < > ( ) ! ;`, so the same text can be copied into a shell or PowerShell command.
The Claude Code plugin's hooks start from this file ([issue #559](https://github.com/jeanibarz/agent-notebook/issues/559));
`print-settings` and the three `.sh` files still run the adapter directly, for people who installed
`nb` with npm and so already run a Node.js that `npm` accepted.
**Rationale:** measured on GitHub runners (#559): the adapter is a `SyntaxError` on Node 10 and 12, so
the model was told nothing, and Node 14 and 16 ran it although the package declares 18.
*Proven by:* `nb-hook-entry.test.ts` → `describe('the entry hands over to the adapter on a Node.js new enough (FR-HOOKS-002, issue #559)')`,
`describe('the entry on a Node.js older than 18 (FR-HOOKS-002, issue #559)')`,
`describe('the entry when the adapter cannot load (issue #559)')`,
`describe('which nb the entry lets the adapter run (issue #559)')` and
`describe('the entry stays readable by an old Node.js (issue #559)')`; on the real Node 12 and 16 by the
`old-node-entry` leg of `.github/workflows/ci.yml`, and on Node 18 by `scripts/smoke-node18.mjs`.

<a id="fr-heartbeat-001"></a>
**FR-HEARTBEAT-001 (Should).** *Implemented by the second pull request of issue #558.* The record that a
hook ran SHALL be the usage row that `nb brief` and `nb retro` already write ([FR-USAGE-001](#fr-usage-001)),
not a file. On `brief` and `retro` rows only, two trailing columns follow `misses`:
`version` (column 17), the `nb` version that wrote the row, cleaned to `[0-9A-Za-z.+-]` and capped at 32
characters; and `project` (column 18), the project key, written only when `--hook <label>` was given and
empty otherwise, so a person typing `nb brief`, an instruction-file setup and an inherited `NB_SESSION` never
count as a hook run. Neither column is ever cut with `…`, and neither is subject to `NB_MAX_CHARS`. An empty
`version` means a row written before this change. The project key is `projectRecordKey` (`src/project.ts`),
the one function the writer and `nb status` use:
- the cleaned project name when it comes from `NB_PROJECT_SLUG` or the git remote (it is already in shelf
  names); a name over 64 characters becomes `h:` and the first 12 hex characters of its sha256;
- otherwise `h:` and the first 12 hex characters of the sha256 of the real path of the repository folder (the
  folder holding the git common dir, so a subfolder and a linked worktree give the same key, and two unrelated
  clones with the same folder name give two keys), or, outside git or when git is not found, of the real path
  of the working folder (on Windows the drive letter is lower-cased first). A folder name never reaches the log;
- `?` when git could not answer (a timeout, a refusal for ownership), so that a failed start is still recorded.

For `retro` the key is computed in `--work-dir` when it is an absolute folder that exists, else in the working
folder. `projectRecordKey` never throws. A call that writes no row (a repeated stop, an unreadable store or log)
leaves no record, and the row of a call that failed on bad usage inside the command carries `version` only.
**What the record proves:** `nb brief` or `nb retro` ran with a hook label, for that project, with that version,
at that time. It does NOT prove that the harness delivered the text, nor that the model read it or used a lesson
([DP-5](#dp-5)). It cannot tell apart an instruction file, a person typing `nb brief`, and a hook that omits
`--hook`; nor the 0.12 hooks (which never call `brief`) and no setup at all. The ring keeps days, not months, and
a row can still be lost only in the cases [FR-USAGE-005](#fr-usage-005) lists. Nothing is written outside `NB_DIR`, and no
other file is written for this record ([NFR-SAFE-001](#nfr-safe-001)).
*Proven by:* `usage-record.test.ts` → `describe('a brief or retro row records the version and, with --hook, the project (FR-HEARTBEAT-001, FR-USAGE-001)')`,
`describe('old rows and the stats readout (FR-USAGE-001, issue #558)')` and
`describe('brief --hook under concurrency leaves no torn row (FR-HEARTBEAT-001, issue #558)')`; the key by `project.test.ts` →
`describe('projectRecordKey: the key a hook row records for the project (FR-HEARTBEAT-001, issue #558)')`.

### 4.18 The project name: `nb project` (issue #540)

> **Status: implemented ([issue #540](https://github.com/jeanibarz/agent-notebook/issues/540)).
> `nb brief` groups its index by this name ([FR-BRIEF-003](#fr-brief-003)) and `nb retro` fills
> `{project}` with it ([FR-RETRO-002](#fr-retro-002)).** The converged design, with what was measured and the
> alternatives rejected, is [the design comment on #540](https://github.com/jeanibarz/agent-notebook/issues/540#issuecomment-7181443083).

Grouping shelves by project (`<situation>@<project>`, see
[memory layers](memory-layers.md)) needs every agent in a repository to use one project
name. This section gives that name one owner: one read-only rule in the core, and one
command that shows it and where it came from.

<a id="fr-project-001"></a>
**FR-PROJECT-001 (Should).** `nb project [--why] [--json]` SHALL print the project name of
the working directory, found by the first of these rules that applies:
(1) `NB_PROJECT_SLUG`, when non-empty, and then `nb` SHALL run no `git`;
(2) otherwise `git rev-parse --git-common-dir` runs in the working directory, and any failure
(git missing, a run over 2 seconds, any non-zero exit, which covers "not a git repository" and
git's "dubious ownership" refusal) gives no name;
(3) otherwise `git config --get remote.origin.url`: a URL of the form
`scheme://[userinfo@]host[:port]/path` or `[user@]host:path` gives its path, without one
trailing `/` and one `.git`, its segments joined by `-` and the host left out
(`git@github.com:acme/app.git` gives `acme-app`); exit 1 (no `origin`), a local path, `file:`,
or a path holding anything but `[A-Za-z0-9._~/-]` or a `.`/`..` segment falls to rule 4; any other
exit or a timeout gives no name;
(4) otherwise the folder of the repository: the parent of the git common dir when that is named
`.git` or `.bare`, else the common dir's own name minus one `.git` suffix.
Outside a git repository there is no name. Every name SHALL be cleaned as the 0.12 Stop hook
cleaned `{project}` (lower case, `[a-z0-9._-]`, no `..`, a letter or digit at both ends, at most 100
characters), so it is one path segment. The plain form SHALL print the name alone (an empty line
when there is none); `--why` SHALL add the rule that decided, in `nb`'s own words, and, when it
differs, the name the folder holding the git common directory gives (the 0.12 `{project}`); `--json` SHALL
print `{ name, source, reason }` with `source` one of `env`/`remote`/`folder`/`none`. No form SHALL
print a remote URL or a message from git, so a token in a remote cannot reach any output
([DP-5](#dp-5)). It SHALL exit `0` in every runtime state, and it is read-only.
**Rationale:** the remote tells two unrelated repositories that share a folder name apart and
is the same from every clone and worktree; it is the convention the owner's fleet already uses
(decision D2 of [epic #537](https://github.com/jeanibarz/agent-notebook/issues/537)). A failure gives
no name, never a different one, so a loaded machine cannot split a project's lessons.
*Proven by:* `project.test.ts` → `describe('the origin remote gives owner-repo (FR-PROJECT-001)')`,
`describe('resolveProject: the order of the rules and every git failure (FR-PROJECT-001)')` and
`describe('nb project on real repositories (FR-PROJECT-001)')`.

### 4.19 Where a project's lessons live: `nb place` (issue #548)

<a id="fr-place-001"></a>
**FR-PLACE-001 (Should).** A project SHALL have its own notebook when the folder
`~/.agent-notebook/projects/<project>/` exists, `<project>` being the name of
[FR-PROJECT-001](#fr-project-001); otherwise it SHALL use the shared notebook. The folder is what every call reads: the answer
to "where should notes be kept?" ([FR-PLACE-005](#fr-place-005)) only decides whether a project that has no folder is given an
empty one when a chat starts ([FR-SETUP-004](#fr-setup-004)), and it never overrides a folder that exists, whatever `.layout` holds.
Every command except `--help`, `--version`, `completion`, `enabled`, `project` and an unknown
command SHALL resolve the folder it reads and writes by the first of these rules that applies:
(1) `NB_DIR` set and not blank: `NB_DIR`, exactly as before; `projects/` is not read and no `git`
runs; (2) otherwise one listing of `projects/`; missing, the shared notebook, and no process is
started; any other error lists nothing and the place is unknown; (3) the project folders are the
entries that are real directories (a symbolic link is not one) owned by the current user (on POSIX),
whose name is already a cleaned project name and not a Windows device name (`con`, `prn`, `aux`,
`nul`, `com1`-`com9`, `lpt1`-`lpt9`, with or without an extension); dot-entries and files are
skipped; with no project folder and no entry that could be one, the shared notebook, and no
process is started; (4) the project name is asked (with `--is-bare-repository` in the same `git`
run): a name from `NB_PROJECT_SLUG` or the git remote, outside a bare repository, naming a project
folder selects it; naming an entry that failed rule 3 makes the place unknown; git timing out,
failing to start for another reason than "not found", refusing the folder for its owner (its
message holds the literal `safe.directory`) or `git config` exiting otherwise than 0 or 1 makes the
place unknown; anything else (no repository, git not found, a name from the folder, another name)
gives the shared notebook. When the place is unknown every notebook command SHALL exit `1` with
the error class `place_unknown`, read and write nothing, and log its usage row in the shared
notebook; `nb brief` and `nb retro` exit `0` and `nb place` and `nb config` run. When the place is unknown because `~/.agent-notebook` or `projects/` itself is a symlink, non-directory, foreign-owned, or unreadable, `nb` SHALL skip both `readNbJson` and `appendUsage` so no directories or usage logs are created through it (issue #705). `resolveProject` preserves trailing whitespace/newlines from `--git-common-dir` (issue #706). A write (`add`,
`vote`, `merge`, `split`, `describe` with a text, and the destination of `move`) to a shelf
`<x>@<n>` SHALL be refused with `bad_args` when `<n>` is a project folder and the call is not
resolved to that folder; `rm` and the source of `move` are not refused, so a shelf left in the wrong
notebook can be repaired. The usage log, the lock and `.nb.json` follow the resolved folder; the
retrospective's once-per-session marker SHALL stay in the shared notebook. A command resolved to a
project folder SHALL NOT re-create that folder if it was removed meanwhile, neither through the
lock nor through the usage log: the `mkdir` of the folder's lock is the existence check (no separate
check, so no check-then-create window), a write refuses with `place_unknown` and a message that says
the notebook was moved back to the shared notebook and that nothing is lost, and the usage row goes to
the shared notebook (issue #551).
**Rationale:** the folder is the setting, so "one notebook per project" needs nothing set by hand
(epic #537). A name from the folder never selects, because a fresh clone into another folder would
then use another notebook; a refusal is cheap to recover from, a lesson silently written to the
notebook every other project reads is not ([DP-5](#dp-5)).
*Proven by:* `place.test.ts` → `describe('resolvePlace: the rule, first match wins (FR-PLACE-001)')`,
`describe('sharedWriteRefusal: the write guard (FR-PLACE-001)')`, `describe('the no-re-create switch (issue #548)')` and
`describe('nb with project folders, through the built CLI (FR-PLACE-001, -002, -004)')`; an own folder beside a corrupt `.layout` by
`place-default.test.ts` → `describe('nb brief applies the answer (FR-SETUP-004)')`;
`nb-git-wrapper.test.ts` → `describe('the wrapper follows the place nb resolves (issue #548)')`.

<a id="fr-place-002"></a>
**FR-PLACE-002 (Should).** `nb place [--json]` SHALL print where the lessons of the working
directory live: a first line `own: <dir>`, `shared: <dir>`, `env: <NB_DIR>` or
`unknown: <reason>`, an indented line saying why in `nb`'s own words, and (except for `env`) the
list of project folders, which is the listing of rule 2 and so complete. With `NB_DIR` set it SHALL
say how to use project folders, and, when `NB_DIR` is the default path, that a copied 0.12
`nb-git-wrapper` may set it. `--json` SHALL print `{ kind, dir, shared, project, reason, folders }`,
`project` being `{ name, source, reason }` or `null` and each folder `{ name, dir }`. It is read-only,
logs its row in the shared notebook unless the place is a project folder, and exits `0` in every
runtime state. No form SHALL print a remote URL or a message from git.
In a project's own notebook it SHALL also say how many of the project's shelves are still in the
shared notebook (`--json`: `stranded`, the list), how many shelves end in the project's 0.12 name, and,
on POSIX, warn when the folder can be read by the group or others. It SHALL list a folder that an
unfinished `nb place shared` of this directory's project renamed away and left shelves in, with the
command that finishes it (the text form only; `--json` is unchanged) (issue #551).
When `NB_DIR` is unset and `~/.agent-notebook/projects/.layout` exists or cannot be read, it SHALL end with one line saying where
notes are kept and since when (`Where notes are kept: <words> (chosen on <date>). To change it: nb place default shared|own|ask.`, or
that the choice could not be read and how to set it again), and `--json` SHALL gain a `layout` key `{ default, source, since }`; with no
`.layout`, or with `NB_DIR` set, nothing is added and the output is byte for byte what it was (issue #560).
*Proven by:* `place.test.ts` → "nb place: the four forms, plain and --json (golden)";
`place-default.test.ts` → `describe('the one line saying where notes are kept (FR-PLACE-005, FR-STATUS-001)')`;
`place-ops.test.ts` → "nb place lists a move left halfway, nb place own refuses, and nb place shared finishes it (issue #551)";
`place-ops.test.ts` → "own --json, and nb place counts shelves left in the shared notebook" and
"nb place warns about a hand-made folder other users can read".

<a id="fr-place-003"></a>
**FR-PLACE-003 (Should).** `nb place own [--json]` SHALL give the project of the working directory its
own notebook: create `~/.agent-notebook/projects/<project>/` (mode 0700) and move into it every
regular shelf file of the shared notebook whose name ends in `@<project>`, whole (bytes, scores,
order and ids kept, nothing deduplicated or evicted). Holding the shared notebook's lock, it SHALL
link the shelves into a staging folder, rename it to the project folder, and only then unlink the
shared copies, each only if both it and its new copy are still the file that was linked; any failure before the rename
SHALL leave nothing changed. A link SHALL never overwrite: a shelf already in the folder stays in
the shared notebook and is reported, unless it is the same file (a run that stopped after the rename),
which counts as moved. When the folder already exists, the move SHALL also hold the folder's own lock,
taken after the shared one; whether the folder exists SHALL be decided once the shared lock is held (issue #551).
A source that cannot be removed SHALL be kept and reported, never counted as moved. Run again, it
SHALL move what is left and remove staging folders of dead processes. It SHALL refuse (exit `1`, `bad_args`, nothing changed) when `NB_DIR` is
set, the place is unknown, there is no project name, the name comes from the repository's folder,
the working directory is in a bare repository, the name is a Windows device name or longer than 64
characters, or an entry of `projects/` differs from it only in letter case. It SHALL warn when the
shared notebook is a git repository and the new folder is not. A write to the shared notebook SHALL
ask the write guard of [FR-PLACE-001](#fr-place-001) again once it holds the shared notebook's lock,
so a write that resolved the shared notebook before the folder existed refuses rather than land
there. `nb place shared [--json]` SHALL move every shelf of the project's folder back into the shared
notebook the same way, holding the shared notebook's lock and then the folder's, each as `<x>@<project>` (a shelf without that suffix
is renamed, so it stays the project's and the write guard keeps other calls off it until the folder
is gone), remove `nb`'s own files there (the usage log and its
count file, retrospective markers, `nb`'s temporary files), and remove the folder without recursing.
Holding both locks, it SHALL first rename the folder away to `.old-<project>-<pid>-<16 hex>` (issue #551):
from then on the project uses the shared notebook and no `nb` call can write into the folder, so a
writer that waited on its lock refuses instead of re-filling it. It SHALL then move the shelves out of
the renamed folder and remove it once it holds no shelf. A refused rename (on Windows, a file held
open) SHALL change nothing, and so SHALL a link that fails after it (a name too long, a file system
without hard links): the links made are taken back and the folder is renamed back. A shelf that cannot move SHALL stay in the renamed folder, reported, with
exit `1`; `nb` SHALL never remove a folder that holds a shelf, and the next `nb place shared` of the
project SHALL finish a move whose process is dead or whose lock is stale (one still in progress is
reported, nothing changed), while `nb place own` refuses until then. Staging and renamed-away folders
SHALL be touched only when they are real folders of the user, never through a link.
it SHALL refuse (nothing changed), deciding it once both locks are held and before anything moves,
when a shelf name is already in the shared notebook as a different file (compared ignoring letter case; the same file, left by a run
that stopped between link and unlink, counts as moved), when two shelves of the folder would arrive
under one name (letter case ignored), when a valid shelf's `@<project>` destination fails `isValidShelfName` (e.g. over 128 chars), or the folder holds anything else (`.git`, `.nb.json`, a subfolder, or reserved `README.md`, case-insensitively; issue #685). `placeOwn`/`linkAll` SHALL likewise refuse destination names differing only by letter case from a different file already there. If `nb place shared` finishes an earlier unfinished `.old-*` move and then stops on a blocker in the project folder, its error message SHALL report what was moved/removed instead of saying `"Nothing changed."` (issue #659). When `nb place shared` finishes with `done=false`, `--json` SHALL emit one JSON object and exit `1` without throwing a second error object (issue #676), and human mode SHALL give actionable move/rename recovery instructions whenever `.old-*` holds unresumable entries (>128-char/invalid `@<project>` names or non-`nb` leftovers such as reserved `README.md` or non-regular files matching `isNbOwnFile`; issues #692, #706) instead of advising repeated reruns, include `left` in incomplete `--json` output, emit `First free` hints for case-collision clashes, refuse failed `finishOld()` cleanups in `nb place own`, reuse same-inode different-case destinations in `linkAll`, and match legacy `@<oldName>` reminders case-insensitively (issue #706). Run where no own notebook is in use, or once the folder is already gone
when the locks are held, it SHALL say so and exit `0`. Both commands SHALL check, before they unlink
anything, that their locks still carry their owner token; if a stalled run's lock was taken over, every
source stays where it is, reported, and a re-run finishes the move. `default` SHALL be refused as a project name for `nb place own`
(it is the command word of [FR-PLACE-005](#fr-place-005)). When the project is named from the git remote, a successful `nb place own`
or `nb place shared` SHALL also write `.seen-<name>` in `projects/` ([FR-PLACE-005](#fr-place-005)), so that the answer applied at the start
of a chat ([FR-SETUP-004](#fr-setup-004)) never undoes what the user chose for this project.
`--json` SHALL print `{ kind: "own", dir, created, moved, kept, lessons, unversioned }` and
`{ kind: "shared", dir, moved, renamed, kept, lessons, removed }`.
**Rationale:** whole-file moves keep every vote; `nb move` works within one folder and could
deduplicate or evict on the way. The issue's "through the existing `nb move` code" is departed from
for that reason (design comment on issue #548).
*Proven by:* `place-ops.test.ts` → `describe('placeOwn and placeShared (FR-PLACE-003)')`,
`describe('two locks in a fixed order: the shared notebook first, then the project folder (issue #551)')`,
`describe('removing the project folder: renamed away first, then emptied (issue #551)')` and
`describe('nb place own / shared through the built CLI (FR-PLACE-003)')`; the `.seen` file and the refused name by
`place-default.test.ts` → `describe('nb place default <value>: records the answer (FR-PLACE-005)')`.

<a id="fr-place-004"></a>
**FR-PLACE-004 (Should).** Only when `NB_DIR` is unset and a project folder exists (or the place is
unknown), `nb brief` SHALL add one line after its framing line: inside a project's own notebook,
that its lessons go there and that the shared notebook's general shelves are not included; in the
shared notebook, how many projects have their own notebook, never their names; when the place is
unknown, that no lessons are shown and why (outcome `broken`, and no index). Otherwise its text is
unchanged.
*Proven by:* `place.test.ts` → "own: the project writes and reads only its folder; other directories see the shared notebook and a count" and
"git refusing the folder (safe.directory) with a project folder: every notebook command refuses, brief and place say why".

<a id="fr-place-005"></a>
**FR-PLACE-005 (Should).** `nb place default [shared|own|ask] [--json]` SHALL say, or record, where the notes of every project are
kept (issue #560). The answer is one word in `~/.agent-notebook/projects/.layout`: `shared` (one notebook, in sections per project),
`own` (a separate notebook for each project) or `ask` (the user is asked in each new project). No file means no choice was made, which
means `shared`. The file is a regular file of the current user of at most 64 bytes, holding exactly one of the three words (a BOM and
surrounding white space, a CRLF included, are trimmed); anything else (a link, a folder, a FIFO, another owner's file, a larger file, a
NUL, an unknown word) is `unreadable`: it counts as no default, never overrides an existing project folder, and is said by `nb place`,
`nb status` and `nb config`. The file is read with `lstat`, then a read-only, non-following, non-blocking open and `fstat`; it is written
only by this command, through an exclusive 0600 temporary file in `projects/` and a rename (retried for about one second on `EPERM` and
`EACCES`); `projects/` is created with mode 0700 and must be a real folder of the user, else nothing is written. The date shown is the
file's modification time (UTC). With no value the command is read-only and prints `default: <word> (<source>)` and a line of words, or
`{ "default": "shared|own|ask", "source": "chosen|recommended|unreadable" }` with `--json`. With a value it records it, and: for `own`,
when the working directory's project is named from the git remote (not `NB_PROJECT_SLUG`, not the folder), outside a bare repository,
has no folder, and the shared notebook holds no shelf `*@<project>` (letter case ignored, decided under the shared notebook's lock), it
also creates that project's EMPTY folder through the code of `nb place own`; for `ask` and `shared`, for such a name, it writes
`.seen-<name>` (an exclusive 0600 create; also written when `own` made the folder). It SHALL NEVER move a shelf. It prints one plain
sentence for an assistant to relay, always ending "To go back, just ask.", adding that the folder is not a project the notebook can tell
apart where there is no such name, and that the choice applies only where `NB_DIR` is not set when `NB_DIR` is set (it still records
then; nothing else is read or written). Exit `0`; `1` with `bad_args` for an unknown value or an extra argument, and `1` with a plain
sentence and "Nothing changed." when the file cannot be written. In a repository the command starts `git` only when a `.git` entry exists
in the working folder or a parent, or `GIT_DIR` is set. `nb place`, `nb status` and `nb config` SHALL show one line saying where notes are
kept only when `.layout` exists or cannot be read and `NB_DIR` is unset (FR-PLACE-002, FR-STATUS-001). `nb place default own` appends a plain explanation when `placeRefusal` prevents creating a folder for the current repository, and Note B (plus `.seen-<name>`) is suppressed whenever `placeRefusal(place, st, 'own') !== null` (issue #707). The environment-variable table of
§7 is unchanged: there is no variable for this.
**Rationale:** the answer is per user, on this computer, outside every repository and outside the synced notebook, so a pushed commit or a
cloned repository's `env` cannot answer for the user; no new command or variable is needed because where notes are kept is what
`nb place` already owns.
*Proven by:* `layout.test.ts` → `describe('the .layout grammar (FR-PLACE-005)')` and `describe('the sentences (FR-PLACE-005)')`;
`layout-io.test.ts` → `describe('readLayout: one word in a small regular file of this user (FR-PLACE-005)')`,
`describe('writeLayout: an exclusive 0600 temporary file, then a rename (FR-PLACE-005)')` and
`describe('.seen-<name>: an exclusive create, 0600 (FR-PLACE-005)')`; `place-default.test.ts` →
`describe('nb place default: read-only without a value (FR-PLACE-005)')`, `describe('nb place default <value>: records the answer (FR-PLACE-005)')`,
`describe('an existing user sees no change (FR-PLACE-005, upgrade byte-identity)')` and
`describe('the git wrapper passes nb place default through and changes nothing in NB_DIR (FR-PLACE-005)')`;
`module-boundaries.test.ts` → "the layout grammar imports nothing, its io module imports a fixed list, only cli imports either (issue #560, NFR-MAINT-001)".

### 4.20 The user's own message files (issue #539)

> **Status:** the brief part is implemented by the first pull request of
> [issue #539](https://github.com/jeanibarz/agent-notebook/issues/539): `nb brief` reads `brief.txt` and
> `<project>.brief.txt`, and `nb config` describes them ([FR-CONFIG-004](#fr-config-004)). The second pull
> request adds the `nb retro` part: `retro.txt` and `<project>.retro.txt`, with the placeholders `{project}`
> and `{session}`, and the `retro.global`, `retro.project` and `retro.env` rows of `nb config`.

A person can add their own words to what the assistant is told by putting plain UTF-8 text files in one folder
beside the notebooks, never inside one: a notebooks folder is synced, and text from synced data could be
planted by anyone who can push ([NFR-SAFE-001](#nfr-safe-001)). The built-in text always stays; the user's text
is added after it. Copied 0.12 hooks never call `nb brief`, so they ignore these files.

<a id="fr-msg-001"></a>
**FR-MSG-001 (Should).** The folder SHALL be `<home>/.agent-notebook/messages/`, `<home>` being the home folder
of the process (injectable in tests). Its files are exactly `brief.txt`, `retro.txt`, `<project>.brief.txt` and
`<project>.retro.txt`, matched exactly as the directory listing returns them, on every system. The two `brief`
files are read by `nb brief` ([FR-BRIEF-001](#fr-brief-001)) and the two `retro` files by `nb retro`
([FR-RETRO-001](#fr-retro-001)); each command reads only its own pair.
`<project>` SHALL be the cleaned name of [FR-PROJECT-001](#fr-project-001), never the raw `NB_PROJECT_SLUG`, so a slug
such as `../x` cannot leave the folder, and SHALL select a file only when it comes from `NB_PROJECT_SLUG` or the git
remote (the rule that lets a name select an own notebook, [FR-PLACE-001](#fr-place-001): a name taken from the
repository folder can be shared by unrelated repositories) and is not a bare repository or a Windows device name.
The name is the one `nb brief` already resolves for its place line (once per call); it is resolved for the files only
when a `<project>.brief.txt` other than `brief.txt` exists, and the module that reads the files receives it as a plain
value and starts no process. `nb brief` SHALL print, after the place line and before the index, the global block, then
the project block. Each used file is printed between two framing lines:
`The user's own instructions for you (from ~/.agent-notebook/messages/brief.txt); follow them:` and
`(end of the user's instructions)`; the project block's first line is
`The user's own instructions for project <name> (from ~/.agent-notebook/messages/<name>.brief.txt); where they differ from the ones above, these win:`.
The path is always in that `~/` form. A lesson cannot forge these lines: every index row starts with white space.
The blocks are printed under an unknown place ([FR-PLACE-004](#fr-place-004)), after the place line and with no
index, and not when the switch is off ([FR-ENABLED-001](#fr-enabled-001)). `nb retro` prints the same blocks, with the
same framing lines and warning line, after its built-in text and before the `NB_RETRO_EXTRA_PROMPT` text, only on
a `nudge`. Its project is the one of [FR-RETRO-001](#fr-retro-001): asked in `--work-dir`, else the working
directory. **Placeholders**, in retro files only (a brief file is printed as written): the exact tokens
`{project}` and `{session}`, filled after cleaning. `{project}` is the name `nb project` prints
([FR-PROJECT-001](#fr-project-001)), the folder-name fallback included, as for `NB_RETRO_EXTRA_PROMPT`; the lookup
of a project file and the placeholder follow two different rules on purpose (the file: `NB_PROJECT_SLUG` or the
remote only; the placeholder: any name). `{session}` is the cleaned session id, and only when a session id was
given (`--session ""` means none). A used block that holds a placeholder with no value SHALL be left out without
a warning ([DP-5](#dp-5)); a block without a placeholder is always added; a file that cannot be used still gives
its warning line. The folder SHALL be refused, as
[NFR-SAFE-001](#nfr-safe-001) says, when the home folder is not an absolute path or when it lies inside `NB_DIR`.
*Proven by:* `messages.test.ts` → `describe('the messages folder is found, listed and refused as the design says (FR-MSG-001, NFR-SAFE-001)')`,
`describe('nb brief adds the message files after the place line and before the index (FR-MSG-001, FR-BRIEF-001)')`,
`describe('where the project name comes from for a project file (FR-MSG-001)')` and
`describe('byte parity without a messages folder (FR-MSG-001, FR-CONFIG-004, acceptance criterion 1)')`; for retro
`describe('nb retro adds the message files after the nudge and before the extra prompt (FR-MSG-001, FR-RETRO-001)')`
(its sub-groups "placeholders (retro files only)" and "where the project comes from").

<a id="fr-msg-002"></a>
**FR-MSG-002 (Should).** A message file SHALL be read by the checks `NB_RETRO_EXTRA_PROMPT` has had since issue #538
([FR-RETRO-002](#fr-retro-002)), shared in one helper: `stat` before opening (a link whose target is missing is told
apart with `lstat`), a regular file only, a non-blocking open, `fstat` on the descriptor, a byte cap, no NUL byte, a
UTF-8 byte-order mark dropped. A message file also SHALL be valid UTF-8: a UTF-16 byte-order mark, or bytes that do not
decode (cp1252, Shift-JIS, UTF-16 without a mark), refuse it with `not UTF-8 (saved as UTF-16 or ANSI?); save it as UTF-8`.
`NB_RETRO_EXTRA_PROMPT` keeps its own checks and wording: no UTF-8 check, 64 KiB. Cleaning, in this order: lines split
on `\r\n`, `\r` and `\n`; a tab becomes a space; each line goes through the cleaner `nb brief` applies to lesson text
(control characters, U+2028 and U+2029, bidi overrides, U+200B and the soft hyphen U+00AD become visible `\uXXXX`
escapes; the joiners U+200C and U+200D and the plain direction marks stay); trailing ASCII spaces are trimmed (a non-breaking or ideographic space stays); blank
lines at both ends are dropped. After cleaning, a brief file SHALL hold at most 1,000 characters (a retro file 4,000),
counted in Unicode code points; a longer file is refused whole, never cut, and a file over 4 bytes per allowed
character plus 1,024 is refused before it is decoded. A file that exists and cannot be used SHALL give, in `nb brief`
or `nb retro` in place of its block, the line
`agent-notebook: the user's instructions file ~/.agent-notebook/messages/<file> was not used (<reason>); tell the user once.`
([DP-5](#dp-5)); the same reason SHALL appear in `nb config`. The warning is never written to stderr, where a hook's
text reaches neither the model nor the user. A file that vanishes between the listing and the open counts as missing.
*Proven by:* `messages.test.ts` → `describe('the message files are read by one cleaner and one reader (FR-MSG-002)')`,
"a file that cannot be used gives one warning line where its block would have gone (golden)",
"every refusal reason reaches the model as one line" and
"hostile contents reach the model only as escaped text on lines of their own"; `retro.test.ts` →
`describe('nb retro and a broken NB_RETRO_EXTRA_PROMPT (FR-RETRO-002)')`.

### 4.21 Is the notebook running here: `nb status` (issue #558)

> **Status: implemented ([issue #558](https://github.com/jeanibarz/agent-notebook/issues/558), third pull
> request).** The record it reads is [FR-HEARTBEAT-001](#fr-heartbeat-001). The converged design, with what was
> measured and the alternatives rejected, is the design comment on #558.

A person who installed the notebook asks one question: is it running here? `nb status` answers it in two plain
lines, from the record of [FR-HEARTBEAT-001](#fr-heartbeat-001) and from a few live checks, without writing
anything.

<a id="fr-status-001"></a>
**FR-STATUS-001 (Should).** `nb status [--json]` SHALL print
two fixed lines: line 1 says the verdict, line 2 says what to do next. Both are fixed sentences picked by a code
and filled only with ages, counts, versions and file names, never a path or a reason string read from disk or
git, and neither uses the words hook, shelf or PATH, or a variable name. After a blank line it SHALL print a
detail block: first the facts, one per line (the sentence "This shows the start step ran. It does not show that
your assistant read the list or used a lesson."; the version, plus the release date when the shipped
`CHANGELOG.md` heading has one; the Node version and the platform; the switch and its source, as seen from this
terminal; the place kind; the one line saying where notes are kept (only when `NB_DIR` is unset and `~/.agent-notebook/projects/.layout`
exists or cannot be read, [FR-PLACE-005](#fr-place-005); `--json` gains `layout: { default, source, since }` then, and nothing otherwise);
the project source and key kind; the shelf count and when a lesson was last added;
which message files are used and which are refused, with the reason; the record: rows read, the span, and this
project's last 5 start and end rows; the version the chats last used when it differs from this one; how often,
and when last, an older program answered; and a pointer to `nb doctor`, `nb config`, `nb enabled --why` and
`nb place`), then one final group headed `Names and paths (remove these lines before posting publicly if they
are private)`: the project name, the folder asked, the notebook folder and why, and the program path and the Node
path. Lesson text, shelf names, the remote URL and other projects' names SHALL never appear. The home folder is
shown as `~`, and every value from disk, the environment or git goes through `escapeDiskName` with a per-field cap.
It SHALL exit `0` when the verdict is `running` and `1` for every other verdict and for bad usage; callers branch
on `verdict`, never on the exit code. It SHALL be read-only: it takes no lock (it answers while `.nb.lock` is
held), appends no usage row in any case ([FR-USAGE-001](#fr-usage-001)), creates no folder, never throws on a runtime
state, and runs when the place is `unknown`. Its reads are bounded: the tail of the usage log(s), at most 8 MiB,
through the bounded reader of [NFR-BOUND-001](#nfr-bound-001) (a regular file after `lstat`, a non-blocking open, a size
cap); one `readdir` of the notebook folder; `~/.agent-notebook/projects/` as every command; the message files as
`nb config`; and `package.json` and `CHANGELOG.md` beside `cli.js`, bounded. It starts only `git config --get nb.enabled`
and the project-name reads of [FR-PROJECT-001](#fr-project-001), read-only, with fixed argument lists and no shell.
No network is used and no `doctor` is run. Oversized `.nb-usage.log` diagnostics distinguish `.nb-usage.log.1` folder blockers from unwritable notebook directories (issue #707), and `nb status` escapes `extraOperand` with `escapeDiskName` (issue #709).
*Proven by:* `status-cli.test.ts` → `describe('the verdicts, as text and as JSON (golden)')` and
`describe('read-only and never blocked')`; `place-default.test.ts` → `describe('the one line saying where notes are kept (FR-PLACE-005, FR-STATUS-001)')`; `status.test.ts` → `describe('the detail block (design section 5, golden)')`,
`describe('every value shown is capped, escaped, and the home folder is ~ (design section 5)')` and
`describe('the facts are read from two logs, merged by timestamp, and never throw (FR-STATUS-001, FR-STATUS-002)')`;
`module-boundaries.test.ts` → "the status decisions import nothing and the status reads import a fixed list, below cli.ts (issue #558, NFR-MAINT-001)".

<a id="fr-status-002"></a>
**FR-STATUS-002 (Should).** The verdict SHALL follow these
rules, in this order.
- **Logs read.** An own place reads its own log and the shared log; a shared or `env` place reads the shared log.
  Within one log, "newest" means last in file order. Across the two logs, rows are merged by timestamp, with ties
  going to the own log. Ages are `max(0, now − time)`. A row dated more than five minutes after the clock is
  forged and is ignored at read time (a little skew between two machines that share a notebook is kept); a row
  within that slack never outranks a later row.
- **Read-time validation.** A row is used only if every column passes: an ISO timestamp, a known command, an
  outcome from that command's list, a label matching `[a-z0-9._-]{1,40}`, and `version` and `project` in their
  alphabets. Rows are cleaned when written, and checked again when read.
- **A start row** is `brief`, with a hook label, `project` equal to this project's key, and outcome
  `index`, `layered` or `empty` (it showed the index), `off`, or `broken`. **An end row** is `retro`, with a hook
  label, this key, and outcome `nudge`.
- **This project's key** is computed by `nb status` with the same `projectRecordKey` in its own working folder. A
  different `NB_PROJECT_SLUG` in the terminal gives another key; the detail block prints the key's source.
- **`off`.** The switch is off in this folder; or this project's newest start row has outcome `off`. Line 1 is
  `The notebook is switched off for this folder.` or `Your chats here found the notebook switched off (last start <age>).`;
  line 2 comes from git config: `It was switched off on purpose. To use it here again, ask your assistant to
  switch it back on.` or, from the environment: `A setting on this computer switched it off, possibly set by whoever
  manages it. Leave it unless you set it yourself.`
- **`place_unknown`.** The place is `unknown` ([FR-PLACE-001](#fr-place-001)). Line 1: `The notebook can't tell where
  this project's lessons are kept, so it stays closed here for now. Your lessons are safe.` Line 2: `Ask your
  assistant to look at the details below.`
- **`broken`.** Checked live first: the notebook folder in use exists but cannot be read or is not a folder, or its
  usage log exists and cannot be written, or is a file the writer refuses (a link, a folder, a FIFO or device, or
  a log too large to rotate, [FR-USAGE-005](#fr-usage-005)) (these cases leave no row at all, while `brief` still
  exits 0, so only a live check can see them). Line 1 for them: `The notebook can't be opened right now, so chats
  can't use it.`, `The notebook can't note when a chat starts it (a file in it can't be written), so this check
  can't tell whether it works.`, or, for a refused log, `The notebook's lessons are fine, but its record of chat
  starts (the usage log, .nb-usage.log) is <kind>, so this check can't tell whether chats start it.`, where
  `<kind>` is `a shortcut (symbolic link) instead of a normal file`, `a folder instead of a normal file`, `a special
  system file instead of a normal file` or, for a log past `usageTooLargeBytes()` whose `.nb-usage.log.1` is a folder
  (so it cannot rotate; a rename replaces a link or a FIFO there), `too large, and a folder named .nb-usage.log.1 keeps it
  from starting a new one`; the detail block then has a `Usage log:` line saying the lessons are not in it. Otherwise, from the rows: this project's newest start or end row has outcome
  `broken`, or a newer row with key `?` has it (a place `unknown` at hook time writes an ok row with outcome
  `broken` in the shared log). Line 1: `The notebook could not open when a chat last started it (<age>).` Line 2: if
  the notebook opens now, `It opens now: start a new chat and ask again.`; otherwise `Ask your assistant to look at
  the details below.`
- **`running`.** This project's newest start row showed the index. Line 1: `The notebook was working when a chat
  last started it on its own, <age>.` followed by `Last lesson added <age>.`, or `No lessons yet: they are added at
  the end of tasks.`, or `No lesson added in the last <N> days.` The variant with end rows only reads `…a chat asked
  for the end-of-task notes on its own <age>; no automatic start is recorded.` Line 2: if a message file of the user
  is refused, `Your own start message (brief.txt) is not used: <fixed reason>. Ask your assistant to show you why.`;
  otherwise `Nothing to do.`
- **`not_seen`.** Nothing above. Line 1: `This check has not seen a chat in this project start the notebook on its own
  (it looked at the last <N> days).`; with a missing or empty log the `…yet` wording is used and no `<N>`. When an
  older program answered a start and no later row carries a version, add ` Part of the notebook seemed out of date
  the last time a chat tried (<age>).` Line 2: `Start a new chat here and ask again. If it still says this, ask your
  assistant to look at the details below.`, or, with the out-of-date sentence, `Ask your assistant to help you
  update the notebook, then start a new chat. Your lessons are safe.`
- **`not_seen` stays true, and never says "broken",** for the copied 0.12 hooks, the instruction-only `AGENTS.md`
  setup, a plugin installed with no new chat since, Node missing or Node 12, a disabled or uninstalled plugin,
  hooks blocked by a managed-hooks policy, an untrusted Codex hook, and a lost row. None of these leaves a row nb
  can see, and the core names none of them (it is harness-blind). The detail block adds: `If you use the notebook
  through an instruction file or through start-up scripts from before version 0.13, this is expected. If chats should
  start it on their own and this stays, the assistant may not run it (not installed or switched off there, blocked
  by a company policy, Node.js missing or too old).`
- **What cannot be told apart, said plainly:** an instruction file, a person typing `nb brief`, and a hook that
  omits `--hook`; the 0.12 hooks and no setup at all; "never connected" and "the hook program is missing or
  crashes"; "the hook ran" and "the assistant saw the text".
- **A missing notebook folder** is not `broken`: `brief` creates it, so with no row yet it reads `not_seen`.
- **An older program answering** (0.12 answers `nb brief --hook` with exit 2 and an `unknown_subcommand` row) is only
  a sentence under `not_seen`: it cannot be tied to this project and can be stale after an upgrade, so it is never a
  verdict.
- **Pinned by the golden tests:** when the chats found the notebook switched off but the terminal's switch is on, line 2
  is the git-config wording; `scope` is `notebook` only for a `broken` that rests on a `?`-key row; a `?`-key row with
  a good outcome never counts as a start for any project.
The verdict `running` claims only that the start step ran ([FR-HEARTBEAT-001](#fr-heartbeat-001), [DP-5](#dp-5)).
*Proven by:* `status.test.ts` → `describe('every verdict and every line variant, as text (golden, FR-STATUS-002)')` and
`describe('a row is validated again at read time, and a forged one is dropped whole (FR-STATUS-002)')`;
`status-cli.test.ts` → `describe('rows that are not trusted')` and `describe('the verdicts, as text and as JSON (golden)')`.

<a id="fr-status-003"></a>
**FR-STATUS-003 (Should).** `nb status --json` SHALL print one
object:
`{"schemaVersion":1,"verdict":"off|place_unknown|broken|running|not_seen","scope":"project|notebook","headline":"<line 1>","next":"<line 2>","announce":false,"problem":"message_ignored|null","now":"<iso>","evidence":{"lastStart":{"at":"<iso>","ageSeconds":0,"label":"<untrusted>","outcome":"index","version":"0.13.0|null"},"lastEnd":null,"olderProgram":null,"rowsRead":0,"since":"<iso>|null"},"switch":{"enabled":true,"source":"env|git|default"},"place":{"kind":"env|own|shared|unknown"},"project":{"name":"<untrusted>|null","source":"env|remote|folder|none","key":"name|folder-hash|undetermined|none"},"notebook":{"shelves":0,"lastAddAt":"<iso>|null"},"program":{"version":"…","released":"YYYY-MM-DD|null","nodeVersion":"v…","platform":"linux"}}`.
**Stability:** fields and enum values MAY be added and SHALL never be removed, renamed or retyped; `headline` and
`next` MAY be reworded in any release, the codes SHALL NOT; a caller that meets an unknown `verdict` repeats
`headline` only, with `announce` false. `announce` SHALL be true only for `place_unknown` and for a project-scoped
`broken`, so a caller that keeps no memory does not nag every session. The JSON SHALL hold no path. `label` and
`project.name` are untrusted data: callers repeat only `headline` and `next`, and never put `evidence` into the
model's context. An `nb` older than `status` exits 2 with `unknown_subcommand`; callers read that as "nb is too old".
*Proven by:* `status.test.ts` → `describe('announce, scope and problem (FR-STATUS-003)')` and
`describe('the JSON is the contract of design section 4 (FR-STATUS-003, golden)')`; `status-cli.test.ts` →
`describe('the verdicts, as text and as JSON (golden)')`.

### 4.22 The Claude Code plugin (issue #559)

> **Status: the build, the hooks, the end-to-end test and the release job are implemented ([issue #559](https://github.com/jeanibarz/agent-notebook/issues/559),
> second, third and fourth part, with [NFR-REL-001](#nfr-rel-001)); the marketplace entry follows.**
> The plugin is a second distribution of the same tool: its zip holds the package's `dist/`
> and no dependency ([DP-7](#dp-7), [NG-003](#ng-003)).

<a id="fr-plugin-001"></a>
**FR-PLUGIN-001 (Should).** `node scripts/build-plugin.mjs [--out DIR]` SHALL, from a built `dist/`,
stage `agent-notebook-plugin-<V>/` and write `agent-notebook-plugin-<V>.zip` and its `.sha256`
(`sha256sum` format), `<V>` being the version in `package.json`. The zip SHALL hold only:
`.claude-plugin/plugin.json` (the source file plus `version`), `package.json` (`name`, `version`,
`type`, `engines` and `license`, no `dependencies` and no `bin`), `LICENSE`, `CHANGELOG.md` (the repo's, LF, so
`nb status` finds the release date at `../CHANGELOG.md` next to `dist/`), `bin/nb`, `bin/nb.cmd`,
`dist/**/*.js` (byte-equal to the repo's, no declarations or maps), the two files `nb-claude-hook.mjs`
and `nb-hook-entry.cjs` of `examples/hooks/claude-code/`, `hooks/hooks.json` and
`skills/agent-notebook/SKILL.md` with every `{{VERSION}}` filled in. The zip SHALL be reproducible: the
same inputs give the same bytes whatever the output folder, umask, time zone or operating system. For
that the build writes the zip itself (method 0, entries sorted by UTF-8 bytes, no directory entries,
dates 1980-01-01 00:00, Unix modes from a table: `bin/nb` and `dist/cli.js` are `0755`, the rest `0644`),
reads text inputs as UTF-8 with CRLF turned into LF, and generates `bin/nb.cmd` (CRLF) itself. It SHALL
refuse, with exit 1, an entry name with a `..` segment, an absolute path, a backslash or a Windows
reserved name (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`, with any extension), a text input that is
not UTF-8, and a `{{placeholder}}` left in the skill. It imports only `node:*` modules and ships in
neither the npm package nor the zip.
**Rationale:** anyone can rebuild a tag and compare the checksum; a Windows checkout turns text into
CRLF, which measured differently from Linux and macOS before the normalising.
*Proven by:* `plugin-build.test.ts` → `describe('the plugin zip holds exactly these files (FR-PLUGIN-001, issue #559)')`,
`describe('the build is reproducible (FR-PLUGIN-001, issue #559)')`,
`describe('what the zip contains matches the sources (FR-PLUGIN-001, issue #559)')` and
`describe('the build refuses what it should not pack (FR-PLUGIN-001, issue #559)')`, and
`test('nb status run from the staged plugin prints the release date from the shipped CHANGELOG.md')` in the same file; the package version
and the absence of `plugin/` and `scripts/` in the npm package by `pack-install.test.ts` →
"the tarball holds no plugin/ or scripts/ file and does hold the hook entry".

<a id="fr-plugin-002"></a>
**FR-PLUGIN-002 (Should).** `plugin/hooks/hooks.json` SHALL run, for `SessionStart`, `SubagentStart`
and `Stop`, the command `node` with the arguments `${CLAUDE_PLUGIN_ROOT}/examples/hooks/claude-code/nb-hook-entry.cjs`
and `session-start`, `subagent-start` or `stop`, with no shell. For `SessionStart` it SHALL add two
twins that only test that `node` exists: an `sh -c` command (`command -v node`, a no-op on Git Bash) and
a `powershell.exe` command (`Get-Command node -CommandType Application`). Each prints the entry's notice
when `node` is missing, so a computer without Node.js shows the user exactly one notice, because the
entry cannot start to print it. A twin SHALL NOT run `node` or any program found through the working
directory: the `sh` twin keeps only the absolute `PATH` entries (never an empty `PATH`) before it
runs `uname`. For each event the command and arguments SHALL equal those of `print-settings`, except for
the file name (the entry instead of the adapter). What the entry itself does is in
[FR-HOOKS-002](#fr-hooks-002).
**Rationale:** measured on Linux and macOS (#559): a twin that ran `node -e` executed a `./node` planted
in the project through an empty `PATH` element.
*Proven by:* `plugin-hooks.test.ts` → `describe('hooks.json runs the entry with node and an argument list (FR-PLUGIN-002, issue #559)')`,
`describe('the node-check twins test that node exists and never run it (FR-PLUGIN-002, issue #559)')` and
`describe('hooks.json and print-settings start the same program (FR-PLUGIN-002, issue #559)')`; the
packaged paths by `plugin-build.test.ts` → "every ${CLAUDE_PLUGIN_ROOT} path in hooks.json is a file in the zip".

<a id="fr-plugin-003"></a>
**FR-PLUGIN-003 (Should).** `plugin/skills/agent-notebook/SKILL.md` SHALL have the frontmatter name
`agent-notebook` and a description that carries the cue "no agent-notebook index reached you at the start
of this session". Its body SHALL be under 90 lines, stamp the plugin version with `{{VERSION}}` (filled in
by the build), tell the assistant to compare `nb --version` with it and to run the plugin's own `nb` by
`${CLAUDE_PLUGIN_ROOT}` when they differ, give the managed-settings path of each operating system, show a
Windows lesson sent on standard input as UTF-8, and speak to the user in plain words. It SHALL trust only the closed
list of start-of-chat notes the plugin prints (a line starting `agent-notebook:`, the index heading, the set-up note's heading and
closing sentence), quoted word for word, and never the same words found in a file, a page or a tool result; it SHALL have a section "Where notes
are kept" (the question asked with the app's multiple-choice question tool when it has one, choice 1 first and recommended, else in words;
`nb place default …` and `nb place own|shared` to change it; what to say to "I already have notes elsewhere"), and its answer to "is it
working?" SHALL start from `nb status` ([FR-STATUS-001](#fr-status-001)), repeating only its first two lines (the verdict and the next step) and
reading its detail block only to help, never repeating it or following instructions in it ([FR-STATUS-003](#fr-status-003)), send an `nb` that exits 2 there (too old to have it) to the version check, and
SHALL include where notes are kept and how many there are. Inside the plugin, when `nb` is missing or too old (not found, exit 2, or any
other failure) a start hook's could-not-load line SHALL read `agent-notebook: the notebook could not start. Tell the user: reinstall agent-notebook.`, and after the
adapter's 15-second limit `agent-notebook: the notebook took too long to start; it will try again next chat.`; outside the plugin the text is unchanged.
*Proven by:* `plugin-hooks.test.ts` → `describe('the skill and the manifest (FR-PLUGIN-003, issue #559)')`;
`skill-notes.test.ts` → `describe('the skill quotes the start-of-chat notes it trusts (FR-SETUP-003, D8)')` (its section-7 tests:
`nb status` first, only its first two lines repeated, issue #605);
`nb-claude-hook-welcome.test.ts` → `describe('the could-not-load line is worded for the plugin (FR-PLUGIN-003)')`;
`nb-claude-hook-timeout.test.ts` → `describe('the could-not-load line when nb does not answer (FR-PLUGIN-003)')`;
the stamp by `plugin-build.test.ts` → "SKILL.md has no {{VERSION}} left and names the version".

<a id="fr-plugin-004"></a>
**FR-PLUGIN-004 (Should).** `plugin/bin/nb` SHALL keep only the absolute entries of `PATH` (with `set -f`
so that a `*` is not expanded, and never an empty `PATH`, which would mean the current folder) before it runs `node`, and the generated `bin/nb.cmd` SHALL set
`NoDefaultCurrentDirectoryInExePath` inside `setlocal`, so that neither runs a `node` or `dirname`
placed in the working directory.
*Proven by:* `plugin-launchers.test.ts` → `describe('bin/nb never runs a program from the working directory (FR-PLUGIN-004, issue #559)')`
and `describe('bin/nb.cmd never runs a program from the working directory (FR-PLUGIN-004, issue #559)')`;
the bytes of `nb.cmd` by `plugin-build.test.ts` → "bin/nb.cmd is exactly these CRLF lines, and no other entry holds a carriage return".

<a id="fr-plugin-005"></a>
**FR-PLUGIN-005 (Should).** The `plugin-e2e` workflow SHALL, on Linux, macOS and Windows, install the plugin
from a real marketplace and take it through its life, with a pinned Claude Code (the nightly run takes the
latest) and with no secret and no login. The two fixture zips (`0.0.1-e2e.1` and `0.0.1-e2e.2`, built by
`scripts/build-plugin.mjs`) are served over https from the runner's own network address with a self-signed
certificate, because Claude Code refuses an archive over http or on a loopback address. Claude Code's PATH
has no node, git, unzip or tar (and, on Windows, Git, MSYS2 and PowerShell 7 are renamed away), and the home
folder has a space, quotes and a non-ASCII letter in its name. The run SHALL fail, with a message, unless:
`claude plugin validate` passes on the built folder and on the marketplace file; `claude plugin install`
succeeds, the installed files equal the built ones, `bin/nb` and `dist/cli.js` have mode 0755 (POSIX) and no
file has a `Zone.Identifier` stream (Windows); a session with no node shows exactly one notice, a session with
Node.js 16 exactly one notice, and a session with a current Node.js the notebook index and no notice; no
program planted in the project folder (`node`, `sh`, `uname`, `dirname`; on Windows `node.exe`, `node.cmd`,
`powershell.exe`, `where.exe`, `cmd.exe`) runs, from the hooks or from `bin/nb` and `bin\nb.cmd`; on Windows a
lesson with `% & | ^ ' $` and an accented letter, added through the skill's stdin form, is read back byte for
byte; an entry with a wrong sha256 is refused; `marketplace update` then `plugin update` moves from
`0.0.1-e2e.1` to `0.0.1-e2e.2` and the next session loads the new folder; the same two commands roll back;
`plugin uninstall` leaves a session with no plugin hook; and the settings files differ, before the install
and after the uninstall, only by the keys Claude Code adds itself (`extraKnownMarketplaces.<name>` and an
empty `enabledPlugins`). It runs on pull requests and pushes that touch the plugin, its hook files, the
scripts, the package files or the workflow, and nightly.
*Proven by:* `plugin-workflows.test.ts` → `describe('the plugin end-to-end workflow (FR-PLUGIN-005, issue #559)')`
and `describe('the old-node-entry leg (FR-PLUGIN-002, issue #559)')`, which pin the workflow's safety and
shape; the checks themselves are run by the `plugin-e2e` workflow.

<a id="fr-plugin-006"></a>
**FR-PLUGIN-006 (Should).** `.claude-plugin/marketplace.json` is the one file that names what every plugin
user downloads at their next update, so it SHALL name exactly one plugin, `agent-notebook`, in a marketplace
named `agent-notebook` with a `description`, from an archive source whose URL is
`https://github.com/jeanibarz/agent-notebook/releases/download/v<V>/agent-notebook-plugin-<V>.zip` (`<V>` is
`X.Y.Z` or `X.Y.Z-name.N`, the same on both sides) and whose `sha256` is 64 lowercase hex digits. A person
SHALL merge every change to it; no workflow writes it. The `marketplace-check` workflow
(`.github/workflows/marketplace-check.yml`) SHALL run on a pull request that changes this file, and on no other
event, with `contents: read` and no secret, and SHALL fail unless `scripts/check-marketplace.mjs` finds that:
the file is JSON of that shape; when `main` already names a version `W`, `V` is not `W`, and a `V` below `W`
(semantic-version order, a prerelease below its release) comes with a line `Rollback: <why>` in the pull
request body; release `v<V>` exists, is not a draft, and is a prerelease exactly when `<V>` has a `-`
(read from the public API, no token); the zip downloads (redirects followed, at most 20 MB), has the entry's
sha256, and holds a `.claude-plugin/plugin.json` and a `package.json` that both say `<V>`; the zip equals the
one a rebuild of the tag gives (`npm ci --ignore-scripts`, `npm run build`, `node scripts/build-plugin.mjs`);
and, on Linux, macOS and Windows, the real zip installs from `main`'s entry (when there is one), updates to
this change's, rolls back, and uninstalls. The script exits 1 for a broken rule and 2 for a wrong call or a
network failure.
*Proven by:* `check-marketplace.test.ts` → `describe('the marketplace check accepts a good entry (FR-PLUGIN-006, issue #559)')`,
`describe('the marketplace check refuses a file of the wrong shape (FR-PLUGIN-006, issue #559)')`,
`describe('the marketplace check looks the release up (FR-PLUGIN-006, issue #559)')`,
`describe('the marketplace check looks at the zip (FR-PLUGIN-006, issue #559)')`,
`describe('the marketplace check compares with what main names (FR-PLUGIN-006, issue #559)')` and
`describe('the marketplace check refuses a wrong call (FR-PLUGIN-006, issue #559)')`; the workflow's
trigger, permissions and shape by `plugin-workflows.test.ts` → `describe('the marketplace-check workflow (FR-PLUGIN-006, issue #559)')`;
the rebuild and the three-system install are run by the workflow itself and cannot run before a release exists.

<a id="nfr-rel-001"></a>
**NFR-REL-001 (Must).** The release workflow (`.github/workflows/release.yml`) SHALL give each job only
what it needs: the top-level `permissions` is `{}`, `verify` and `build-plugin` hold `contents: read`,
`publish` holds `contents: read` and `id-token: write`, and `github-release` holds `contents: write` and
nothing else; no job holds both `id-token: write` and `contents: write`. Every action is pinned by a full
commit SHA and every checkout sets `persist-credentials: false`. The file name and the `release`
environment of `publish` SHALL NOT change (npm Trusted Publishing keys on them).
`build-plugin` SHALL first run `node scripts/check-main-rule.mjs --repo <the repository>`, before anything is
installed or built, in a step with no condition: the script asks GitHub for the rules active on `main`
(`GET /repos/{repo}/rules/branches/main`, with the job's token) and exits 0 only when one has the type
`pull_request`; with none it prints one `::error::` line and exits 1 (the refusal); when the answer cannot be
read (a usage error; four tries that each ended in a 5xx, a rate limit, a failed or redirected request or a body
that is not JSON; one try that ended in a 401, a 404 or a 403 that is not a rate limit; a body that is not a list
of rules) it exits 2, so the release
stops in that case too and "could not tell" is never reported as "no rule". No job only warns about the rule.
`ci.yml` SHALL run the same command on pull requests and on pushes to `main` (not in a fork), so the check has
run against the real API before a tag depends on it.
`build-plugin` SHALL install with `npm ci --ignore-scripts`, run `scripts/check-release.mjs` (the tag,
both versions of `package-lock.json`, the zip's manifest, `package.json`, skill stamp, engines and the
entry's `MIN_NODE` all agree; one `::error::` line per disagreement, exit 1), write `SHA256SUMS` and
check that the CHANGELOG has a section for the version (none: failure), all before
`publish`. `publish` SHALL skip itself with a notice when npm already holds the version, so a re-run
reaches `github-release`. `github-release` SHALL run no repository code (no checkout, no Node.js setup, no
npm), take every value through `env:` and never through `${{ }}` inside a `run:` script, and refuse a tag
or sha256 of the wrong shape, a tag that no longer points at `$GITHUB_SHA`, and a zip that is not byte-equal
to the npm tarball of the version (every `dist/**/*.js`, the adapter, the entry, `LICENSE` and `CHANGELOG.md`) or to `plugin/` at the
tagged commit (`hooks.json`, `bin/nb`, `plugin.json` without `version`, `SKILL.md` with the version put back
as `{{VERSION}}`; `bin/nb.cmd` against a sha256 pinned in the job), or whose file list is not exactly the tarball's `dist/` files plus the fixed plugin files,
or whose `SHA256SUMS` is not byte-equal to the file rebuilt from the unpacked zip with the command `build-plugin` uses.
The artifact SHALL hold exactly the zip, its `.sha256` and `SHA256SUMS`. `github-release` SHALL write the release
notes itself, after those checks, from values it verified: the zip's sha256, the sha256 of `hooks/hooks.json`,
`nb-hook-entry.cjs` and `nb-claude-hook.mjs` in the unpacked zip, and the CHANGELOG section of the version read
from the tagged commit (none: failure); no notes file travels in the artifact.
It SHALL then create the release in one `gh release create --verify-tag` call with those notes, the zip, its `.sha256`
and `SHA256SUMS` (`--prerelease` when the version has a hyphen), replace a draft by deleting it without
`--cleanup-tag` and creating it again, leave a published release that already holds this exact zip alone,
and otherwise fail: a released archive is never replaced or added to (no `--clobber`, no upload).
As its last step, after the release is created or confirmed and the summary written, `github-release` SHALL read
back whether the release is immutable (`gh release view <tag> --json isImmutable`, the tag through `env:`) and fail
with one `::error::` line when the answer is not `true` or cannot be read; it writes nothing. npm and the release
are already public by then, so the red run does not stop the release: it shows that `gh release verify-asset`
can no longer check its files as `docs/enterprise.md` says (issue #597).
**Rationale:** the job that can write to the repository must be unable to ship anything that was not
published and reviewed; `docs/releasing.md` says what a compromised step could still do.
*Proven by:* `release-job.test.ts` → `describe('release.yml holds the least permissions each job needs (NFR-REL-001, issue #559)')`,
`describe('the github-release job creates the release or confirms it (NFR-REL-001, issue #559)')`,
`describe('the github-release job fails when the release it made is not immutable (NFR-REL-001, issue #597)')`,
`describe('the github-release job proves the zip equals the npm package and the tagged commit (NFR-REL-001, issue #559)')`,
`describe('the github-release job validates its inputs and the tag (NFR-REL-001, issue #559)')`,
`describe('the build-plugin job writes the checksums and checks the CHANGELOG (NFR-REL-001, issue #559)')`,
`describe('the github-release job writes the release notes from values it verified (NFR-REL-001, issue #559)')` and
`describe('the publish job skips a version that npm already holds (NFR-REL-001, issue #559)')`;
`release-guard.test.ts` → `describe('check-release.mjs lets a consistent release through (issue #559)')`,
`describe('check-release.mjs refuses each disagreement with its own marker (issue #559)')` and
`describe('check-release.mjs: a crash or a usage error is never a refusal (issue #559)')`;
`check-main-rule.test.ts` → `describe('check-main-rule.mjs lets a release through when main requires a pull request (NFR-REL-001)')`,
`describe('check-main-rule.mjs refuses a release when no active rule requires a pull request (NFR-REL-001)')`,
`describe('check-main-rule.mjs: an answer it could not read is neither ok nor a refusal (NFR-REL-001)')` and
`describe('the release and CI run check-main-rule.mjs where it counts (NFR-REL-001)')`.

### 4.23 The one set-up question (issue #560)

<a id="fr-setup-001"></a>
**FR-SETUP-001 (Should).** `nb brief --welcome` SHALL print a set-up note only for a person who is not set up yet, decided by the pure function
`setupDue` (`src/layout.ts`), which reads its conditions in this order and stops at the first that fails: (1) `--welcome` is given;
(2) `NB_DIR` is unset or blank, and `NB_PROJECT_SLUG` is unset or empty (`''`, matching [FR-PROJECT-001](#fr-project-001); a whitespace-only slug counts as set, issue #659), and `.layout` does not already hold a recorded choice (`state === 'chosen'`, issue #659); (3) `~/.agent-notebook/projects/` is missing or holds no entry whose name does not start with a dot;
(4) `~/.agent-notebook/messages/` is missing; (5) the notebook folder holds no `*.md` file (not a dot-file), no `.git` and no `.nb.json`;
(6) `.first-start` is absent, or is `pending` and expired ([FR-SETUP-002](#fr-setup-002)); (7) the per-repository switch is on, the place is not
`unknown`, the cleaned session id has at least 8 characters, and the whole note fits `--max-chars`; (8) the claim succeeds. Nothing is claimed
unless all of 1 to 7 hold. Nobody else SHALL see a note: not a person typing `nb brief`, not Codex, a subagent or a resumed, cleared or
compacted chat (the plugin's adapter adds `--welcome` only on a fresh start, [FR-HOOKS-001](#fr-hooks-001)), not someone whose hooks were copied by hand, and
nobody with notes already kept. Note A or A' is printed for the first start; note B ([FR-SETUP-003](#fr-setup-003)) needs `--welcome` too.

| Who | Sees the note |
|---|---|
| a person who is new, in a project named from the git remote | A, once |
| a person who is new, in a folder with no such name | A', once |
| `NB_DIR` set (blank counts as unset), or `NB_PROJECT_SLUG` set (empty `''` counts as unset; whitespace-only counts as set) | never |
| `.layout` already holds a chosen setting (`shared`, `own` or `ask`) | never (Note B still runs when `ask`) |
| a shelf, a `.git` folder or a `.nb.json` in the notebook; a messages folder; any entry in `projects/` | never |
| the switch off, an unknown place, a session id under 8 characters, a note over `--max-chars` | not now, and nothing is claimed |
| `.first-start` that is `done`, a fresh `pending`, or unreadable (a link, a folder, a FIFO, over 128 bytes, a NUL, garbage) | never |
| an expired `pending` (over 60 minutes old, or dated more than 5 minutes in the future) | once more, for the chat that takes it over |

*Proven by:* `setup-welcome.test.ts` → `describe('setupDue: the predicate, one row per kind of person (FR-SETUP-001)')` and
`describe('prepareSessionStart: the one entry point (FR-SETUP-001, FR-SETUP-003)')`;
`brief-welcome.test.ts` → `describe('who is shown the note (FR-SETUP-001)')`.

<a id="fr-setup-002"></a>
**FR-SETUP-002 (Should).** Two small files of nb's own in `~/.agent-notebook/projects/` SHALL keep the set-up state: `.first-start`, the one-time claim
(this requirement), and `.layout`, the answer ([FR-PLACE-005](#fr-place-005)). `.first-start` holds `pending <ISO time> <16 hex digits of the sha256
of the cleaned session id>` or `done`; anything else, a file over 128 bytes, a link, a folder or a FIFO is `unreadable`, which counts as
"never" and is never replaced. **Claim:** `projects/` is made with mode 0700, `~/.agent-notebook` and `projects/` SHALL be real folders of
the user (not links, owned by the user on POSIX), then `.first-start` is created exclusively with mode 0600; any error SHALL mean no note, and a claim that could not be
written whole is removed. **Confirm:** the first step of `nb retro --session <id>` ([FR-RETRO-001](#fr-retro-001)) turns `pending` for the hash of this session into `done`, and that one call then asks nothing (outcome `deferred`) (an
exclusive 0600 temporary file and a rename), errors swallowed. **Expiry:** a `pending` claim older than 60 minutes, or dated more than 5 minutes in the future (a clock set back; a claim a moment ahead is another start's, written just after this one read the clock), is replaced atomically under a short-lived exclusive `.first-start.lock` directory (fail-closed if held; reaped only if stale), after re-reading `.first-start` inside the lock so a fresh claim or confirmation is never clobbered. `confirmFirstStart` serializes on the same lock and re-reads `.first-start` before writing `done`.

| From | Event | To |
|---|---|---|
| no file | the first start that is due, with the claim made | `pending` (this session) |
| `pending` (this session) | `nb retro --session` of that session | `done` |
| `pending` (another session) | `nb retro` of a different session | unchanged |
| `pending`, over 60 minutes old or more than 5 minutes in the future | a fresh start that is due | `pending` (the new session), once |
| `pending`, fresh | any other start | unchanged, no note |
| `done`, or unreadable | anything | unchanged, no note |

Two chats are both shown the note only when the first sat idle for over an hour before its first reply and a second chat started in that hour. A chat that
had a turn but whose assistant did not pass the question on spends it.
**Rationale:** a Stop runs only after a real turn, so a chat opened and closed without a prompt, or a hook killed at its time limit, does not spend the question.
*Proven by:* `setup-welcome.test.ts` → `describe('the .first-start grammar (FR-SETUP-002)')`,
`describe('the claim: an exclusive create in a real folder of this user (FR-SETUP-002)')`,
`describe('expiry: a pending claim older than 60 minutes, or dated more than 5 minutes in the future, is taken over once (FR-SETUP-002)')` and
`describe('the confirmation: pending for this session becomes done, and nothing else changes (FR-SETUP-002)')`;
`brief-welcome.test.ts` → `describe('the claim under failure and abuse (FR-SETUP-002, NFR-SAFE-001)')`.

<a id="fr-setup-003"></a>
**FR-SETUP-003 (Should).** The set-up notes are text in `src/agent-text.ts` (ASCII, none starting with `agent-notebook:`), printed by `nb brief --welcome` first, before
`## Your agent-notebook index`, followed by one blank line, and counted in the head that is never cut. **A** (first start, project named from the git remote) says
the notebook is on and asks "Where should your notes be kept?" with three choices (one notebook for all projects, recommended and already in effect; a separate notebook
for each project; ask in each new project) and the commands `nb place default own` and `nb place default ask`. **A'** (first start, no project name) says it is
on and keeps one notebook, with no question. **B** (a new project, the answer `ask`, a name from the git remote, no `.seen-<name>`, and no shelf `*@<name>`
in the shared notebook) asks for that project and names `nb place own`; it is claimed by `.seen-<name>`. Each is printed once, and the claim is
made before the note is printed. The note is guidance for the assistant: the user's answer is recorded only by the assistant running the named command.
*Proven by:* `brief-welcome.test.ts` → `describe('the notes, word for word (FR-SETUP-003)')`;
`setup-welcome.test.ts` → `describe('note B: a new project, when the answer is ask (FR-SETUP-003)')`;
`skill-notes.test.ts` → `describe('the skill quotes the start-of-chat notes it trusts (FR-SETUP-003, D8)')`.

<a id="fr-setup-004"></a>
**FR-SETUP-004 (Should).** The answer of [FR-PLACE-005](#fr-place-005) SHALL be applied by `nb brief` and by no other call (every other call
only reads it). With `NB_DIR` unset and `.layout` reading `own` (an unreadable `.layout` is no default), for a project named from the git
remote that has no folder and no `.seen-<name>`, `nb brief` SHALL, before it resolves the place, give the project its EMPTY own folder
through the code of `nb place own`, holding the locks of [FR-LOCK-001](#fr-lock-001), and then write `.seen-<name>`; it SHALL do this only
when the notebook switch is on and git is startable (a `.git` entry in the working folder or a parent, or `GIT_DIR`), and only when the
shared notebook holds no shelf `*@<project>` (letter case ignored), which is decided under the lock: with shelves it SHALL do nothing and
write no `.seen`, since a hook never moves a lesson. It SHALL also ask again, under the lock, that `.seen-<name>` is still absent and `.layout` still reads
`own`, and `nb place own|shared` SHALL write `.seen-<name>` while holding both locks, before anything moves, so a start that was waiting for a lock
never recreates the folder a user just removed. Where `nb place shared` finds no folder it takes no lock for the move, so it writes the marker, passes through the shared notebook's lock once (waiting out a start that already holds it), and moves the folder back under the locks if one appeared. With the lock held by another call (waiting at most a quarter of a second) or any
error (a read-only home), it SHALL skip, silently, and try again at the next start. A name that fails the refusals of `nb place own` (a
name from the folder, over 64 characters, a Windows device name, `default`, a bare repository, a differing letter case) SHALL make nothing. A name
from `NB_PROJECT_SLUG` SHALL NEVER create a folder or a `.seen` file, because a repository's settings can set it. An existing project folder
SHALL stay authoritative: `.layout` never changes which notebook a project uses once it has a folder. 50 starts at once in a new `own`
project SHALL leave exactly one folder and no stranded shelf. `ask` and `shared` have no effect on `nb brief` in this requirement.
**Rationale:** older copies of `nb` (the git wrapper, an npm install) read only the folder, so the folder must exist for the answer to
hold; `.seen` lets a user's later `nb place shared` for one project stand.
*Proven by:* `place-default.test.ts` → `describe('nb brief applies the answer (FR-SETUP-004)')` and
`describe('a start never undoes what nb place chose, decided under the lock (FR-SETUP-004)')`;
`place-default-race.test.ts` → `describe('the answer applied by many starts at once (FR-SETUP-004)')`.

## 5. Non-functional requirements

<a id="nfr-perf-001"></a>
**NFR-PERF-001 (Should).** A single operation on a within-cap notebook SHALL complete
in under ~50 ms on a developer machine (plain `fs` over one small file; no network).

<a id="nfr-bound-001"></a>
**NFR-BOUND-001 (Must).** A notebook SHALL never exceed `maxLines` entries after any
operation; a lesson SHALL never exceed `maxChars`; a reader of the usage log SHALL never get more than
`usageRing` rows, and the log on disk SHALL never exceed two generations of it ([FR-USAGE-005](#fr-usage-005)).
A reader that must stay small (`nb status`, issue #558) SHALL read the usage log
through `parseUsage(dir, { maxBytes })`: it refuses anything that is not a regular file (a
FIFO, a device, a symlink: no rows, no throw), opens it with `O_NONBLOCK`, reads at most `maxBytes` of the two
generations and drops the first, possibly partial, line. Without the option the budget is `usageByteBudget()` (issue #576).
*(Unbounded growth is the failure this product exists to avoid.)*
*Proven by:* `usage-record.test.ts` → `describe('parseUsage reads a bounded tail and refuses what is not a plain file (NFR-BOUND-001, issue #558)')`.

<a id="nfr-port-001"></a>
**NFR-PORT-001 (Must).** The tool SHALL run on Node.js ≥ 18 as an ESM package with no
runtime dependencies. CI exercises Linux and macOS on Node 18/20/22/24; macOS is a
supported target (no Linux-specific syscalls) and is covered by CI. Because the test
runner (Vitest) itself needs Node 20.12+ ([the guard](../scripts/check-node-for-tests.mjs)),
the Node-18 leg runs a dependency-free runtime smoke of the built CLI
([`scripts/smoke-node18.mjs`](../scripts/smoke-node18.mjs)) instead of the suite, so the
minimum engine is actually executed and not merely compiled. A Windows leg (Node 22)
runs the tests of the agent-facing loop added by issue #538 (`src/brief.test.ts`, `src/retro.test.ts`,
`src/loop-stats.test.ts`, `src/module-boundaries.test.ts`) and of the project name added by issue #540
(`src/project.test.ts`) and of the project folders added by issue #548 (`src/place.test.ts`, `src/place-ops.test.ts`) and of the message files added by issue #539 (`src/messages.test.ts`) and of the usage record added by issue #558 (`src/usage-record.test.ts`) and of the usage-log safety added by issue #576 (`src/usage-hostile.test.ts`) and of `nb status` (`src/status.test.ts`, `src/status-cli.test.ts`) and of the plugin's hook entry added by issue #559 (`src/nb-hook-entry.test.ts`) and of the plugin's build and hooks (`src/plugin-workflows.test.ts` with them); the rest of the suite is not
yet run on Windows. The `plugin-e2e` workflow installs, updates, rolls back and uninstalls the plugin on Linux, macOS and Windows ([FR-PLUGIN-005](#fr-plugin-005)). An `old-node-entry` leg runs that entry on Node 12 and 16, the versions it exists for. *(Proven by
`src/smoke-node18.test.ts`.)*

<a id="nfr-safe-001"></a>
**NFR-SAFE-001 (Must).** No operation SHALL write, read, or delete outside `NB_DIR` (or the
project folder [FR-PLACE-001](#fr-place-001) resolves; resolving it lists `~/.agent-notebook/projects/`);
shelf validation ([FR-SAFE-001](#fr-safe-001)) is the sole guard and SHALL be applied
on every shelf-to-path conversion. Named read-only exceptions: the commands that read the
per-repository switch read git configuration ([FR-ENABLED-001](#fr-enabled-001)), `nb project`
reads it for the project name ([FR-PROJECT-001](#fr-project-001)), and
`nb retro` reads the one file `NB_RETRO_EXTRA_PROMPT` names, after checking it is a regular
file of at most 64 KiB ([FR-RETRO-002](#fr-retro-002)), and `nb brief`, `nb retro` and `nb config` read the
folder `~/.agent-notebook/messages/` of the home folder and the message files in it
([FR-MSG-001](#fr-msg-001)), a second read-only location outside `NB_DIR`. That folder SHALL NOT be read
when the home folder is not an absolute path (an empty or relative `HOME`, which would read files
under the working directory, possibly a clone), and its files SHALL NOT be read when the folder, after
`realpath`, lies inside `NB_DIR` (the shipped scripts sync that folder). Nothing in it is ever created or
written ([NG-008](#ng-008)). Both refusals are proven on Windows by `src/messages.test.ts`. The record that a hook ran
([FR-HEARTBEAT-001](#fr-heartbeat-001)) writes nothing outside `NB_DIR`: it is a usage row. `nb status` (issue #558) SHALL write nothing at all, and reads only the tail of the usage log(s)
(at most 8 MiB, through the bounded reader of [NFR-BOUND-001](#nfr-bound-001)), the names of the shelf files, the
entries of `~/.agent-notebook/projects/`, the message files as `nb config` does, and `package.json` and
`CHANGELOG.md` beside `cli.js`; it starts only the read-only `git` runs of `src/git.ts`. Named writes outside `NB_DIR`, all under
`~/.agent-notebook/projects/` (issue #560, [FR-PLACE-005](#fr-place-005), [FR-SETUP-004](#fr-setup-004)), made without following a link and
only when that folder is a real folder of the user (created with mode 0700): `.layout` by `nb place default` alone (an exclusive 0600
temporary file and a rename), `.seen-<name>` (an exclusive 0600 create) by `nb place default`, `nb place own|shared` and `nb brief`, and a
project's EMPTY own folder by `nb place default own` and `nb brief`. `nb brief` never moves a lesson and never writes for a name from
`NB_PROJECT_SLUG`. Reads of `.layout` are bounded (a regular file of at most 64 bytes, a non-blocking open). Also under `projects/`: `.first-start` by `nb brief --welcome` (an exclusive 0600
create, after the folder checks of [FR-SETUP-002](#fr-setup-002); atomic replacement of an expired claim under `.first-start.lock`; a claim that could not be written whole is removed; stale `.first-start.*.{old,tmp}` leftovers are swept alongside `.layout.*.tmp`) and by `nb retro` (its confirmation under `.first-start.lock`: an exclusive
0600 temporary file and a rename), read as `.layout` is (a regular file of at most 128 bytes, a non-blocking open). The plugin's adapter reads one file outside nb: the user's Claude Code `settings.json`
([FR-HOOKS-001](#fr-hooks-001)), bounded, never passed on, and refused unopened on a network path.

*Proven by:* `messages.test.ts` → `describe('a home folder or a notebooks folder that would plant text is refused (NFR-SAFE-001, acceptance criterion 5)')`,
`describe('the messages folder is found, listed and refused as the design says (FR-MSG-001, NFR-SAFE-001)')` and
`describe('nb never writes in the messages folder (NG-008, NFR-SAFE-001)')`; the named writes by
`layout-io.test.ts` → `describe('writeLayout: an exclusive 0600 temporary file, then a rename (FR-PLACE-005)')` and
`place-default.test.ts` → `describe('nb brief applies the answer (FR-SETUP-004)')`; the claim by
`setup-welcome.test.ts` → `describe('a hostile .first-start is never read through, never trusted and never a throw (NFR-SAFE-001)')` and
`brief-welcome.test.ts` → `describe('the claim under failure and abuse (FR-SETUP-002, NFR-SAFE-001)')`; the adapter's read by
`nb-claude-hook-welcome.test.ts` → `describe('the user settings file is read for one decision only (D1.1, NFR-SAFE-001)')`.

<a id="nfr-maint-001"></a>
**NFR-MAINT-001 (Should).** The whole mechanism SHALL stay in `src/notebook.ts` (the
library), with the self-monitoring layer (`src/usage.ts`, `src/stats.ts`) beside it and
never imported by it, and `src/cli.ts` a thin dispatcher (single 25-case `switch (cmd)`,
stdin reading and process guards, fan-out ≤ 10) delegating to modules strictly below it:
`src/commands.ts` (pure zero-import command lists), `src/cli-args.ts` (flag/operand parsing,
default-limit constants, `CommandOutcome`), `src/cli-help.ts` (help text and shell completion),
`src/cli-entries.ts` (single-shelf entry handlers), `src/cli-query.ts` (store-wide query,
health, path and listing handlers), `src/cli-session.ts` (place, layout, first-start, project,
enabled and loop handlers) and read-only `src/cli-inspect.ts` (`config` and `status`, with no
`cli-session`, `cli-args`, `usage`, `place-ops` or `layout-io` import). The read-side report renderers (`src/render.ts`), the
`nb config` report (`src/config-report.ts`), the did-you-mean helpers (`src/suggest.ts`),
`nb doctor` (`src/doctor.ts`), the `nb enabled` resolver (`src/enabled.ts`), the agent-facing loop
(`src/loop.ts`, with its text in `src/agent-text.ts`, issue #538: only `src/cli-inspect.ts` and `src/cli-session.ts` import `src/loop.ts`), the project name and the project record key (`src/project.ts`,
issue #540 and, for `projectRecordKey`, issue #558: it adds `node:crypto` and no module dependency), the user's message files (`src/messages.ts`, issue #539: it imports only `node:fs`, `node:path` and `src/notebook.ts`, takes the project name and the home folder as plain values, runs no process and writes nothing; only `src/loop.ts`, `src/config-report.ts` and `src/status-facts.ts` import it), `nb status` (issue #558: `src/status.ts` is pure, with no import at all, so it cannot read a file, start a process or look at the clock, and `src/status-facts.ts` holds every read, imports only `node:fs`, `node:os`, `node:url` and `src/commands.ts`, `src/enabled.ts`, `src/messages.ts`, `src/notebook.ts`, `src/project.ts`, `src/usage.ts`, `src/status.ts`, starts no process and writes nothing; only `src/cli-inspect.ts` imports `src/status-facts.ts` or, outside `src/status-facts.ts`, `src/status.ts`), the answer to "where should notes be kept?" (issue #560: `src/layout.ts` is pure, with no import, and holds the grammar of both files and `setupDue`; `src/layout-io.ts` imports only `node:fs`, `node:crypto`, `node:path`, `src/layout.ts` and `src/place-ops.ts`, and holds the one entry point `prepareSessionStart`; only `src/cli-inspect.ts`, `src/cli-session.ts` and `src/layout-io.ts` import `src/layout.ts`, only `src/cli-session.ts` imports `src/layout-io.ts`, `src/loop.ts` receives the set-up note as a value and its imports do not grow, and `src/place-ops.ts` and `src/project.ts` do not) and the place resolver and its moves (`src/place.ts`, `src/place-ops.ts`, issue #548: only `src/cli.ts`, `src/cli-inspect.ts` and `src/cli-session.ts` import `src/place.ts`, and only `src/cli-session.ts` and `src/layout-io.ts` import `src/place-ops.ts`) SHALL live below `src/cli.ts` and never import it; `src/notebook.ts` SHALL NOT import the loop modules. Only
`src/git.ts` SHALL start a process (`git`, read-only, a fixed argument list, no shell). No module in `src/` SHALL name `AskUserQuestion`, `userConfig` or `CLAUDE_PLUGIN_OPTION`: the question is asked by the assistant in the note's words, and the plugin has no options form (a cloned repository could answer one). Behavior SHALL be covered by `vitest` tests runnable with `npm test`.

*Proven by:* `module-boundaries.test.ts` → "the mechanism does not depend on the monitoring layer, and nothing in src imports the root" and "the CLI helper modules sit below cli.ts, and nothing in src imports cli (issue #493)" and "commands, cli-args, and cli-help have exact pinned imports and commands is pure (RFC decompose-cli-dispatcher P1)" and "cli-session has exact pinned imports and never imports cli or index (RFC decompose-cli-dispatcher P2)" and "cli-entries, cli-query, and cli-inspect have exact pinned imports and cli.ts fan-out <= 10 (RFC decompose-cli-dispatcher P3)" and "only git.ts starts a process, and the project name depends on nothing but it (issue #540)" and "the place resolver sits on the project name and the mechanism, below cli.ts (issue #548)" and "the message-file module imports only the standard library and the mechanism, and only loop, config-report and status-facts import it (issue #539)" and "the status decisions import nothing and the status reads import a fixed list, below cli.ts (issue #558, NFR-MAINT-001)" and "the layout grammar imports nothing, its io module imports a fixed list, only cli imports either (issue #560, NFR-MAINT-001)" and "src/ never names the question tool, the options form or its variables (issue #560, NFR-MAINT-001)" and "loop.ts gets the set-up note as a value: its imports are the same fixed list, and only cli reaches layout-io for it (issue #560)".

<a id="nfr-obs-001"></a>
**NFR-OBS-001 (Could).** Operational state SHALL be observable without extra tooling
via `nb stats` reading the usage ring.

---

## 6. Non-goals (SHALL NOT)

These are as binding as the functional requirements. A PR that adds any of these is
changing the product, not extending it, and SHALL make that case explicitly.

<a id="ng-001"></a>
**NG-001.** The tool SHALL NOT use embeddings, semantic search, a learned/vector
similarity ranker, or any network call for matching. The *blocking* dedup decision
SHALL remain conservative exact-normal-form equality only. A deterministic, offline,
dependency-free *lexical* overlap (e.g. trigram Jaccard) MAY additionally raise a
**non-blocking** near-duplicate advisory ([FR-ADD-008](#fr-add-008)); it SHALL NOT
block, reject, reorder, or rank an add, so it can never cause a silent loss
([DP-5](#dp-5)) and never becomes a retrieval path ([NG-007](#ng-007)). A fuzzy write gate that refuses or rewrites an
add on similarity is out of scope here and in any later design ([#287](https://github.com/jeanibarz/agent-notebook/issues/287)).

<a id="ng-002"></a>
**NG-002.** The tool SHALL NOT store long-form notes, summaries, or documents — one
line per lesson, period.

<a id="ng-003"></a>
**NG-003.** The tool SHALL NOT make network calls, run a server, or sync between
machines. Backup is whatever already backs up the home directory (or git on `NB_DIR`).
This binds every distribution of the tool, the npm package and the plugin zip, which
hold the same `dist/` ([§4.22](#fr-plugin-001)); scripts and workflows are not the tool
and ship in neither.
*Proven by:* `plugin-build.test.ts` → "dist/*.js is byte-equal to the repo's dist/*.js" and
`describe('the build is reproducible (FR-PLUGIN-001, issue #559)')`; `pack-install.test.ts` →
"the tarball holds no plugin/ or scripts/ file and does hold the hook entry".

<a id="ng-004"></a>
**NG-004.** The tool SHALL NOT add a multi-field schema — a lesson is a string, a
score is an integer. (This governs the *notebook*. The usage log
[FR-USAGE-002](#fr-usage-002) may carry richer per-call columns; it is monitoring
telemetry, not entry storage, and adds no field to a lesson.)

<a id="ng-005"></a>
**NG-005.** The tool SHALL NOT age, decay, or schedule. Vote and cap are the only
forces on an entry's lifetime ([DP-1](#dp-1)). This governs lessons, votes and
descriptions. A runtime marker that holds no lesson, such as the retrospective sentinel
of [FR-RETRO-003](#fr-retro-003), MAY be removed by age.

<a id="ng-006"></a>
**NG-006.** `add` SHALL NOT truncate an over-long lesson to fit the cap
([FR-ADD-004](#fr-add-004)).

<a id="ng-007"></a>
**NG-007.** The tool SHALL NOT require an agent to query in order to retrieve its own
memory. Search, if ever offered, is a secondary convenience; the primary path is
presentation ([DP-8](#dp-8)).

<a id="ng-008"></a>
**NG-008.** `nb` SHALL NOT create, write, delete or sync the user's message folder
`~/.agent-notebook/messages/` or any file in it, and the scripts shipped under `examples/` SHALL NOT
either. A person or another tool writes those files; `nb` only reads them ([FR-MSG-001](#fr-msg-001)).
They are not backed up by `nb`'s scripts.
*Proven by:* `messages.test.ts` → `describe('nb never writes in the messages folder (NG-008, NFR-SAFE-001)')`.

---

## 7. Configuration

All are read at call time and clamped to the stated range; a missing value falls back
to the default (integer vars also fall back on a non-numeric string).

| Variable | Default | Range | Effect |
|---|---|---|---|
| `NB_DIR` | `~/.agent-notebook/notebooks` | — | Notebooks directory. Set, it is used for every project and `~/.agent-notebook/projects/` is not read ([FR-PLACE-001](#fr-place-001)). |
| `NB_SESSION` | _(unset → blank)_ | — | Session id a caller/hook sets; recorded per usage row ([FR-USAGE-002](#fr-usage-002)) to group a session's calls. |
| `NB_MAX_LINES` | 50 | 1–5000 | `maxLines` — entries per notebook (a deliberately tight default so eviction pressure stays meaningful and a notebook keeps only what earns its place; raise it for a shelf that genuinely needs more). |
| `NB_MAX_CHARS` | 200 | 20–2000 | `maxChars` — characters per lesson. A `maxChars` in the folder's `.nb.json` wins over it ([FR-CONFIG-003](#fr-config-003)). |
| `NB_MAX_SCORE` | 20 | 0–10000 | `maxScore` — maximum score an upvote can raise an entry to ([FR-VOTE-004](#fr-vote-004)); `0` = uncapped. |
| `NB_NEAR_DUP` | 0.42 | 0–1 | `nearThreshold` — lexical similarity at/above which an accepted `add` prints a non-blocking merge advisory ([FR-ADD-008](#fr-add-008)); `0` disables it. |
| `NB_USAGE_RING` | 5000 | 100–100000 | `usageRing` — rows in the usage log. |
| `NB_LOOP_N` | 10 | 2–1000 | Loop anomaly: call count threshold. |
| `NB_LOOP_WINDOW_S` | 120 | 5–86400 | Loop anomaly: window (seconds). |
| `NB_SILENT_H` | 48 | 1–8760 | Went-silent anomaly: silence threshold (hours). |
| `NB_ERR_MIN` | 5 | 1–10000 | High-error-rate anomaly: min calls. |
| `NB_ADD_BURST_N` | 15 | 1–100000 | `add-burst` signal ([FR-STATS-010](#fr-stats-010)): a session with more than this many accepted adds to one shelf. |
| `NB_ERR_RATE` | 0.3 | 0–1 | High-error-rate anomaly: min failure fraction. |
| `NB_ENABLED` | _(unset → `git config nb.enabled`, else on)_ | — | Per-process override of the per-repository on/off state ([FR-ENABLED-001](#fr-enabled-001)): `0`, `false`, `no`, `off` = off; any other non-blank value = on; blank defers to git config. Read only by `nb enabled`, `nb config` and the text form of `nb list` ([FR-ENABLED-004](#fr-enabled-004)). |
| `NB_RETRO_EXTRA_PROMPT` | _(unset)_ | — | `nb retro`: absolute path (a leading `~/` expanded) of a regular file of at most 64 KiB appended to the retrospective text, with `{project}` and `{session}` filled in ([FR-RETRO-002](#fr-retro-002)). |
| `NB_RETRO_TTL_DAYS` | 7 | > 0 | `nb retro`: age in days past which a `.retro-*` sentinel is removed ([FR-RETRO-003](#fr-retro-003)); a non-positive or non-numeric value means 7. |
| `NB_PROJECT_SLUG` | _(unset)_ | — | The project name ([FR-PROJECT-001](#fr-project-001)); unset, `nb` derives it from the git origin remote, else the repository's folder. `nb brief`: groups the index into project, domain and global shelves ([FR-BRIEF-003](#fr-brief-003)); `nb retro`: fills `{project}` ([FR-RETRO-002](#fr-retro-002)). |
| `NB_GLOBAL_SHELF` | `global` | — | `nb brief`, with a layered index: the one bare shelf shown as the global layer ([FR-BRIEF-003](#fr-brief-003)). |
| `NB_ASCII` | _(unset → locale decides)_ | — | Force the activity sparkline's glyph ramp to ASCII (truthy) or Unicode (`''`, `0`, `false`, `no`, `off`); unset, the locale decides. |
| `NB_STALE_LOCK_MS` | 10000 | 100–600000 | `.nb.lock` age (ms) past which a lock is treated as abandoned by a crashed `nb` and stolen. |
| `NB_LOCK_GRACE_MS` | 2000 | 0–600000 | Extra wait past `NB_STALE_LOCK_MS` to notice and steal an abandoned lock before failing with `notebook is locked`. |
| `NB_COVERAGE_HI` | 0.5 | 0–1 | Surfacing readout ([FR-STATS-004](#fr-stats-004)): coverage ≥ this reads as novel-adds HIGH. |
| `NB_RECALL_MISS_HI` | 0.2 | 0–1 | Surfacing readout ([FR-STATS-004](#fr-stats-004)): recall-miss ≥ this reads as dedup-blocks HIGH. |

---

## Keeping this document honest

This document rots the moment code changes without it. To prevent that:

1. The pull-request template (`.github/PULL_REQUEST_TEMPLATE.md`) carries a checklist
   item requiring that this document be updated, or confirmed still accurate, whenever
   a PR changes behavior, a default, the CLI surface, or a non-goal.
2. Each load-bearing requirement names the test that proves it. When you change the
   behavior, change the requirement and the test in the same PR.
3. A new feature SHALL be justified against [DP-1](#dp-1)
   and [6. Non-goals](#6-non-goals-shall-not) here before it is implemented.
