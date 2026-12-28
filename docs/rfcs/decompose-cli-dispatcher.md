# RFC — Decompose `src/cli.ts` and its `runNbCli` dispatcher

- Finding key: `decompose-cli-dispatcher-f7642eafb023`
- Status: Converged (v4 — post-Round-3 + consensus attack; ready for review & delivery)
- Date: 2026-12-28
- Author: Jean Ibarz (with Antigravity)
- Baseline commit: `cc781b5` (`origin/main`)
- Source reference: `/tmp/arch-health-report.md` (originated at commit `13594a7`, architecture-health-check run `2026-12-28T18:57:46Z`; all counts, churn, and locations re-verified on `cc781b5`)
- Out of scope: changing any CLI flag, stdout/stderr wording, exit code, JSON shape, help text, shell completion output, usage-log column/timing semantics, `examples/nb-git-wrapper.mjs` runtime behavior, `src/index.ts` package root exports, `src/render.ts` read-side-only contract, or `src/notebook.ts` / `src/usage.ts` / `src/stats.ts` behavior.

---

## Problem

`src/cli.ts` is the largest and highest-churn production file in `src/`:

- **2,964 total lines** (**1,941** non-blank, non-comment lines) — slightly larger than `src/notebook.ts` (2,903 lines).
- **84 of the last 200 commits** touching `src/` modified `src/cli.ts` (vs. **62 of 200** for `src/notebook.ts`).
- **Fan-out of 16 of the 20 other production modules** (`config-report`, `doctor`, `enabled`, `layout`, `layout-io`, `loop`, `notebook`, `place`, `place-ops`, `project`, `render`, `stats`, `status`, `status-facts`, `suggest`, `usage`) — above the FP006 >15 watch threshold.
- `docs/requirements.md:2890` (`NFR-MAINT-001`) and `docs/programmatic-use.md:132` describe `src/cli.ts` as a "thin wrapper", yet it mixes seven concerns in one file:
  1. Static manual text (`HELP`) and `scopedHelp`
  2. Command registries (`KNOWN_COMMANDS`, `MUTATING_COMMANDS`, `SHELF_FIRST_COMMANDS`) and bash/zsh completion script generators
  3. Flag/operand validation and argument helpers (`KNOWN_FLAGS`, `VALUE_FLAGS`, `MAX_ARGS`, `assertKnownFlags`, `assertOperandCount`, `closestCommand`, `helpRequest`, `extractOption`, `need`, `parseVoteIdList`, `tryParseDelta`, `parseDelta`, `warnDefaultedFlag`, `briefArgsValid`)
  4. A 1,342-line `runNbCli` function containing a 1,124-line `switch (cmd)` (25 `case` labels across 22 blocks + `default:`)
  5. `place`/`layout`/first-start orchestration and renderers (`briefPlace`..`renderMove`, `src/cli.ts:2206-2617`)
  6. Stdin reading (`readOneLine` at `:2760`, `readStdinDefault`, `stdinByteBudget`, `readBoundedStream`)
  7. Process lifecycle guards (`settleCliExit`, `installPipeGuards`, `installSignalLockRelease`, `isMainModule`)

The file also carries verified internal and cross-module duplication:

1. **Forgiving non-negative integer flag parsing (4×):** `stale` (`--limit`), `search` (`--limit`), `brief` (`--max-chars`), and `list` (`--limit`). Two subtle invariants must survive: `stale`/`search`/`list` emit `showing ${N}` while `brief` emits `using ${N}`, and `list` tracks `explicitLimitGiven` (`src/render.ts:192`) to suppress the `# N more notebooks not shown` footer on explicit valid `--limit`.
2. **Eviction/decay prose formatting (4×):** `add`, `merge`, `split`, and `move`. Note `move` says `from "${to}"` / `in "${to}"`.
3. **Repeated-flag error checks (8 sites, 3 distinct semantics):**
   - **3 multi-flag groups** (`--reason`/`--note` at `src/cli.ts:971-978`, `brief` at `:1897-1903`, `retro` at `:1953-1959`) extract **all** flags in the group first, and only then check `rest.includes(flag)` for each — so a later flag's value equal to an earlier flag's name (e.g. `nb add s x --reason other --note --reason`, empirically confirmed EXIT `0`) is consumed as a value rather than rejected.
   - **3 single-flag sites** (`stale --limit` `:1100`, `search --limit` `:1460`, `list --limit` `:2050`) extract one flag and check `rest.includes(flag)`.
   - **1 boolean duplicate check:** `brief --welcome` (`rest.indexOf('--welcome') !== rest.lastIndexOf('--welcome')`, `:1906`).
   - **1 unextracted value-flag check:** `stats --since` (`sinceIdx >= 0 && rest.indexOf('--since', sinceIdx + 1) >= 0`, `:1552-1554`), which deliberately does NOT call `extractOption` because a bare trailing `nb stats --since` warns and defaults to `7d` (exit `0`) instead of throwing `--since needs a value` (exit `1`).
4. **Mirrored `brief` parsing:** `briefArgsValid` (`:2354-2367`) re-implements `case 'brief'` (`:1892-1921`) — and already diverges slightly by checking `rest.includes(flag)` *inside* the loop instead of *after* extracting all 3 flags.
5. **Duplicated command list:** `KNOWN_COMMANDS` (`src/cli.ts:442`) is manually copied as `ROW_COMMANDS` (`src/status-facts.ts:36`) and kept in sync by `src/status.test.ts:593`, because `src/module-boundaries.test.ts` forbids importing `cli.ts`.

Separating these concerns reduces per-file size and isolates quiet entry/query code from high-churn onboarding/place/session code, while closing five verified duplication/drift sites (`ROW_COMMANDS`, `extractSingleOptions`, `parseNonNegIntFlag`, `parseBriefArgs`, `formatCapSideEffects`). Note the empirical limit learned from issue `#493`: `#493` already extracted `suggest.ts`, `config-report.ts`, and `render.ts` (`2,770 → 1,950 LOC`), yet over the next 61 `src/` commits `cli.ts` rebounded `+1,014` net LOC to `2,964` — roughly `~92–94%` from the single session/place/onboarding/project/enabled/status/messages/memoize wave (vs. `+27` entry, `+0/+25` query). Splitting `cli.ts` alone increases total internal edge count across the CLI layer (from `16` direct imports on `cli.ts` to `~49` across 8 files) and does not eliminate multi-file edits when adding a new command; it is a bounded structural reset plus deduplication, with `cli-session.ts` explicitly flagged as the hot cluster to watch (see Deferred follow-ups & growth trigger below).

---

## Requirements

1. **100% behavior preservation** (with the one pre-existing `briefArgsValid` vs `case 'brief'` inconsistency explicitly noted in Edge Cases #3). Every exit code (`0`, `1`, `2`, `3`), stdout/stderr string (including `showing` vs `using`, `move`'s `from "${to}"` / `in "${to}"`, `stats --since` bare trailing default, `list` footer suppression on explicit valid `--limit`, `nb ls:` vs `nb list:`, and warning ordering relative to `.nb.json` warnings), JSON shape (including stderr `defaulted_flag` warnings and `{ok:false, error:{class, message}}`), `--help` / scoped help output, `nb completion bash|zsh` output, error classes, `nb status` `Program:` path (`dist/cli.js`), and usage-log row timing/fields (written in `finally` outside `.nb.lock`, skipped on `status` and repeated `retro` `already`, keeping `meta.version` on failing `brief`/`retro` rows) MUST remain byte-for-byte identical.
2. **Runtime wrapper compatibility.** `examples/nb-git-wrapper.mjs:625-639` imports `dist/cli.js` and calls `mod.installPipeGuards?.()`, `mod.installSignalLockRelease?.()`, and `await mod.runNbCli(argv)`. Those three exports remain on `src/cli.ts`. `src/nb-signal-lock.test.ts` also imports `installSignalLockRelease` from `./cli.js`.
3. **Acyclic, pinned module graph with real headroom.** Zero import cycles across all non-test `src/*.ts`. Every new module sits strictly below `src/cli.ts` and never imports `cli.ts` or `index.ts`. `src/module-boundaries.test.ts` pins every new module's exact allowed sorted import list (note: `importGraph()` counts `import type` as real dependencies and ignores `node:*` imports) plus explicit pure-module assertions on `src/commands.ts` (no `node:*`, `import(`, `require(`, `Date.now`, `new Date(`, `process.`) and a `cli.ts ≤ 10` fan-out ceiling. Every new module stays at ≤ 11 imports (≥ 4 below FP006's >15 threshold).
4. **Repository invariants preserved.**
   - Zero third-party runtime dependencies.
   - `src/` stays harness-blind (no Claude hook payload fields, `CLAUDE_PLUGIN_ROOT`, `AskUserQuestion`, `userConfig`, `CLAUDE_PLUGIN_OPTION`).
   - Only `src/git.ts` imports `node:child_process`.
   - `src/*.ts` imports nothing from `../`.
   - No non-test `src/*.ts` contains `<role>` (`src/cli.test.ts:4474`).
   - `src/index.ts` public runtime and type exports do not change.
   - `src/render.ts` stays strictly read-side report renderers only (`src/render.ts:1-14`).
   - `src/cli.test.ts:4648-4771` and `:4811-4812` continue to inspect `src/cli.ts`'s single `switch (cmd)`, its 25 unique `case '<cmd>':` labels, and the pre-switch region from `const cmd = (argv[0]` to `const sharedDir = notebooksDir()`.
5. **Sequential, independently verifiable delivery.** Three ordered PRs (P1 → P2 → P3), each depending only on its adjacent predecessor being merged to `main`, each passing `env -u NB_DIR -u NB_SESSION npm run typecheck && env -u NB_DIR -u NB_SESSION npm test`.
6. **Clean leaf command registry.** `KNOWN_COMMANDS` moves to a zero-import leaf module (`src/commands.ts`), allowing `src/status-facts.ts` to import it directly in P3 while keeping `status-facts.ts` read-only, non-blocking, and process-free.

---

## Design

### Target module layout (after P3)

| Module | Internal imports | Approx. LOC | Responsibility |
|--------|-----------------:|------------:|----------------|
| `src/commands.ts` | 0 | ~25 | Pure leaf: `KNOWN_COMMANDS`, `MUTATING_COMMANDS` (no `node:*`, no globals) |
| `src/cli-args.ts` | 3 | ~320 | Flag/operand parsing, `extractSingleOptions`, `parseNonNegIntFlag`, `parseBriefArgs`, `briefArgsValid`, `LIST_DEFAULT_LIMIT`, `SEARCH_DEFAULT_LIMIT`, `STALE_DEFAULT_LIMIT`, `closestCommand`, `helpRequest`, delta/vote-id helpers, `warnDefaultedFlag`, `CommandOutcome` type |
| `src/cli-help.ts` | 3 | ~430 | `HELP`, `scopedHelp`, `completionScript`/`bash`/`zsh`, `SHELF_FIRST_COMMANDS`, `COMPLETION_LIST_LIMIT` |
| `src/cli-entries.ts` | 5 | ~510 | Single-shelf entry handlers: `show`, `stale`, `add`, `vote`, `merge`, `split`, `rm`, `move`, `describe` + `requireExistingShelf`, `writeCreatedNote`, `recordEvictionUsage`, `recordReasonUsage`, `agedVisibly`, `formatCapSideEffects` |
| `src/cli-query.ts` | 8 | ~325 | Store-wide query/health/path handlers: `search`, `stats`, `doctor`, `path`, `list`/`ls`/`shelves`/`roles` + `LIST_OFF_LINE` |
| `src/cli-session.ts` | 11 | ~660 | Project/place/loop handlers (`enabled`, `project`, `place`, `brief`, `retro`) + `place`/`layout`/first-start orchestration & renderers + `currentDir`, `createHookMemo`, `cleanHookLabel`, `hookProjectKey` |
| `src/cli-inspect.ts` | 9 | ~135 | Read-only introspection/diagnostic handlers: `config`, `status` + `statusLayout` (no `cli-session`, `place-ops`, or `layout-io` — even transitively) |
| `src/status-facts.ts` | 7 | ~440 | Imports `KNOWN_COMMANDS` from `./commands.js` (removes manual `ROW_COMMANDS` copy) |
| `src/cli.ts` | 10 | ~525 | Thin dispatcher: `pkgVersion`, `PLACE_FREE_COMMANDS`, `PLACE_REPORTING_COMMANDS`, `runNbCli` (single 25-case `switch`), `sayUsage`, stdin helpers (`readOneLine`, `readStdinDefault`, `stdinByteBudget`, `readBoundedStream`), pipe/signal/exit guards, `isMainModule` |

No `src/cli-context.ts`, no `src/cli-place.ts`, and no edits to `src/render.ts`. Every new module stays between 0 and 11 internal imports (≥ 4 below FP006's >15 threshold) and ~25–660 LOC.

### Dependency direction (strictly acyclic — CLI-layer edges)

```mermaid
flowchart TD
    cli["cli.ts (10)"]
    entries["cli-entries.ts (5)"]
    query["cli-query.ts (8)"]
    inspect["cli-inspect.ts (9)"]
    session["cli-session.ts (11)"]
    help["cli-help.ts (3)"]
    args["cli-args.ts (3)"]
    cmds["commands.ts (0)"]
    sf["status-facts.ts (7)"]

    cli --> entries
    cli --> query
    cli --> inspect
    cli --> session
    cli --> help
    cli --> args
    cli --> cmds
    entries --> args
    query --> args
    inspect --> sf
    session --> args
    help --> args
    help --> cmds
    args --> cmds
    sf --> cmds
```

Exact `importGraph()` pins (including `import type`):

- `commands`: `[]` *(plus pure-module regex check forbidding `^import\b`, `\bimport\(`, `\brequire\(`, `Date\.now`, `new Date\(`, `process\.` — strictly stronger on `new Date\(` than `status.ts`/`layout.ts`'s `new Date\(\)`)*
- `cli-args`: `['commands', 'notebook', 'suggest']` *(3)*
- `cli-help`: `['cli-args', 'commands', 'notebook']` *(3)*
- `cli-entries` (P3): `['cli-args', 'notebook', 'render', 'suggest', 'usage']` *(5)*
- `cli-query` (P3): `['cli-args', 'doctor', 'enabled', 'notebook', 'render', 'stats', 'suggest', 'usage']` *(8)*
- `cli-session` (P2): `['enabled', 'layout', 'layout-io', 'loop', 'notebook', 'place', 'place-ops', 'project', 'render']` *(9 — no `cli-args`, no `status`, no `usage` in P2!)*
- `cli-session` (P3): `['cli-args', 'enabled', 'layout', 'layout-io', 'loop', 'notebook', 'place', 'place-ops', 'project', 'render', 'usage']` *(11 — no `config-report`, no `status`, no `status-facts`!)*
- `cli-inspect` (P3): `['config-report', 'enabled', 'layout', 'loop', 'notebook', 'place', 'project', 'status', 'status-facts']` *(9 — no `cli-session`, `cli-args`, `usage`, `place-ops`, or `layout-io`!)*
- `status-facts` (P3): `['commands', 'enabled', 'messages', 'notebook', 'project', 'status', 'usage']` *(7)*
- `cli` (P3): `['cli-args', 'cli-entries', 'cli-help', 'cli-inspect', 'cli-query', 'cli-session', 'commands', 'notebook', 'place', 'usage']` *(10)*

### Key design decisions

1. **Zero-import `src/commands.ts` introduced in P1, wired into `status-facts.ts` in P3.**
   - Holds only `KNOWN_COMMANDS` and `MUTATING_COMMANDS` (no `node:*`, no globals — enforced by pure-module regex assertions in `module-boundaries.test.ts`, matching `status.ts`/`layout.ts` and slightly stricter on `new Date\(`).
   - `SHELF_FIRST_COMMANDS` and `COMPLETION_LIST_LIMIT` stay private in `src/cli-help.ts`.
   - `src/status-facts.ts` stays untouched until P3. In P3, `status-facts.ts` deletes `ROW_COMMANDS`, imports `KNOWN_COMMANDS` from `./commands.js`, and uses `(KNOWN_COMMANDS as readonly string[]).includes(u.command)` at `:185` (preserving `as const` typing). `src/status.test.ts:3,593-594` is updated to drop the `ROW_COMMANDS` import and assert `validateRow` accepts every command in `KNOWN_COMMANDS`.
   - Update the stale comment on `MUTATING_COMMANDS` (`src/cli.ts:450`, which falsely claims `examples/nb-git-wrapper.mjs` cannot import from the package; `:625` dynamically imports `dist/cli.js`).

2. **Exact, bug-free P1 helper contracts in `src/cli-args.ts` and `src/cli-help.ts`.**
   - **`extractSingleOptions<const F extends readonly string[]>(args: string[], flags: F, cmd: string): { values: Record<F[number], string | undefined>; rest: string[] }`** runs **two phases**: first calls `extractOption` for every flag in `flags` (in order), and **only afterwards** checks `if (rest.includes(flag)) throw new NbError('bad_args', \`${flag} given more than once for \\\`nb ${cmd}\\\` — pass it once\`)` for each flag in `flags`.
     - Handles all **3 multi-flag groups** (`['--reason', '--note']`, `['--max-chars', '--session', '--hook']`, `['--session', '--work-dir', '--hook']`) AND all **3 single-flag sites** (`['--limit']` for `stale`, `search`, `list`) with 100% parity — preserving exit `0` when a later flag's value equals an earlier flag's name (e.g. `nb add s x --reason other --note --reason`).
     - The remaining 2 distinct checks stay explicit inline one-liners: `stats --since` (`sinceIdx >= 0 && rest.indexOf('--since', sinceIdx + 1) >= 0`, `:1552-1554`, preserving exit `0` + default `7d` on bare trailing `--since` and exit `1` on `--since --since`) and boolean `brief --welcome` (`rest.indexOf('--welcome') !== rest.lastIndexOf('--welcome')`, `:1906`).
   - **`parseNonNegIntFlag(raw: string | undefined, opts: { json: boolean; cmd: string; flag: string; defaultVal: number; verb: 'showing' | 'using' }): { value: number; explicit: boolean }`** preserves `showing` vs `using` wording and `list`'s `explicitLimitGiven` bit (`explicit = true` iff `raw !== undefined && /^\d+$/.test(raw.trim())`, `src/render.ts:192`).
   - **`parseBriefArgs(head: string[], operands: string[]): { maxRaw?: string; sessionRaw?: string; hook?: string; welcome: boolean }`** is strictly pure: calls `assertKnownFlags('brief', head)`, strips `--json`, calls `extractSingleOptions(rest, ['--max-chars', '--session', '--hook'], 'brief')`, checks duplicate `--welcome`, rejects extra operands, and throws `NbError('bad_args', ...)` directly. It takes NO `json`, emits NO warning, and imports NO `BRIEF_MAX_CHARS_DEFAULT` (so `cli-args.ts` never imports `loop.ts`).
     - `briefArgsValid(head, operands)` becomes `try { parseBriefArgs(head, operands); return true; } catch { return false; }`.
     - `handleBrief` calls `parseBriefArgs(call.flagArgs, call.operands)` (`assertKnownFlags('brief', head)` already ran and `--json` was stripped globally before dispatch; `brief` has no `--reason`/`--note` extraction) then `parseNonNegIntFlag(parsed.maxRaw, { json, cmd: 'brief', flag: '--max-chars', defaultVal: BRIEF_MAX_CHARS_DEFAULT, verb: 'using' })`.
     - Note the one intentional alignment with `case 'brief'`: today `briefArgsValid` (`:2358-2361`) checks duplicates inside its loop, whereas `case 'brief'` (`:1897-1903`) checks after extracting all 3; sharing `extractSingleOptions` aligns `briefArgsValid` with what `case 'brief'` actually executes (documented in Edge Cases #3).
   - **`LIST_DEFAULT_LIMIT` (`50`), `SEARCH_DEFAULT_LIMIT` (`50`), and `STALE_DEFAULT_LIMIT` (`10`)** live in `src/cli-args.ts`, so neither `cli-entries.ts` nor `cli-query.ts` imports `cli-help.ts`! `cli-help.ts` imports those 3 numbers from `cli-args.ts` (natural direction: help text quotes parsing defaults).
   - **`CommandOutcome`** lives in `src/cli-args.ts`:
     ```ts
     export type CommandOutcome = { code: number; ok: boolean; skipUsageRow?: boolean } | void;
     ```
     (Zero new files, zero new `importGraph()` edges — every handler module that returns `CommandOutcome` already imports `cli-args`; `cli-inspect.ts` does NOT import `cli-args`, so `handleConfig` returns `Promise<void>` and `handleStatus` returns `Promise<{ code: number; ok: boolean }>` — plain structural types compatible with `CommandOutcome`, zero extra edge on `cli-inspect.ts`).
   - **`helpRequest`** lives in `src/cli-args.ts`. **`VOTE_USAGE`** is exported from `src/cli-args.ts` (used by `parseDelta` and `handleVote`). **`currentDir()`** moves into `src/cli-session.ts` in P2 (10 calls in `cli-session`, 3 in `cli.ts` — preamble + `config` + `status` — 0 in `cli-inspect`, 0 in `cli-query`; v4 passes `cwd` into `InspectCall` from `src/cli.ts`). **`LIST_OFF_LINE`** moves into `src/cli-query.ts` in P3.
   - Stdin helpers (`readOneLine` at `:2760`, `readStdinDefault`, `stdinByteBudget`, `readBoundedStream`) stay together in `src/cli.ts`, matching `NFR-MAINT-001`.

3. **Keep `src/render.ts` untouched; consolidate cap side-effects next to its 4 callers.**
   In P2, extract `formatCapSideEffects(r, target?)` beside `agedVisibly` (`src/cli.ts:2837`) inside `src/cli.ts`. In P3, move both straight into `src/cli-entries.ts` alongside all 4 callers (`add`, `merge`, `split`, `move`).

4. **Balanced `cli-session.ts` (11 imports) + `cli-inspect.ts` (9 imports).**
   - P2 creates `src/cli-session.ts` (9 imports) with `gitMayExist`, `HookMemo`, `memoizeByEnvAndCwd`, **new** `createHookMemo(): Required<HookMemo>` (returns fresh per-invocation `WeakMap`-backed `{ enabled, project }`, preserving issue #628 — never module-global!), `currentDir`, `briefPlace`, `projectForLayout`, `layoutOf`, `startPlan`, `ownFolderAppeared`, `remoteNamed`, `markSeen`, `START_LOCK_WAIT_MS`, `applyLayoutAtStart`, `placeDefault` (keeps direct `process.stdout.write` and returns `Promise<string>` — the `outcome` string — so `cli-session.ts` needs NO `usage` import and NO temporary stdout buffer in P2; caller sets `meta.outcome = await placeDefault(...)`), `presentFolders`, `strandedShelves`, `readableByOthers`, `placeJson`, `renderPlace`, `unfinishedOf`, `hasUnfinished`, `shelfCount`, `renderMove`.
   - P3 adds `handleEnabled`, `handleProject`, `handlePlace`, `handleBrief`, `handleRetro`, `cleanHookLabel`, `hookProjectKey` to `src/cli-session.ts` (11 imports, ~660 LOC).
   - P3 creates `src/cli-inspect.ts` (9 imports, ~135 LOC) with `handleConfig`, `handleStatus`, and `statusLayout`. Passing `cwd: string | null` and `layout: LayoutRead` from `src/cli.ts` eliminates any `cli-inspect -> cli-session` edge, so `cli-inspect.ts` never pulls `place-ops`, `layout-io`, `render`, or `usage` even transitively (for `config`, `cwd` is evaluated eagerly in `src/cli.ts` rather than lazily inside `messagesReport`'s `project` thunk; behavior is identical). Isolating read-only diagnostics from stateful session/place orchestration gives **both** modules ≥ 4 imports of headroom below FP006 >15 and keeps every file concise.
   - `PLACE_FREE_COMMANDS` and `PLACE_REPORTING_COMMANDS` stay in `src/cli.ts` (their sole reader).

5. **Explicit, narrow per-group handler interfaces & three-channel reporting rules (P3).**
   All handlers mutate `meta: UsageMeta` in place (where applicable, matching today's `runNbCli`), call `setShelf(s)` at the exact same point `shelf = …` executes today, and return `CommandOutcome` (disallowing bare `number` so exit-3 gates cannot silently log `ok=false`). Exact signatures:
   ```ts
   // src/cli-entries.ts
   export interface EntryCall {
     dir: string; args: string[]; flagArgs: string[]; operands: string[];
     json: boolean; reasonArg: string | undefined; noteArg: string | undefined;
     meta: UsageMeta; readStdinLine: () => Promise<string>; setShelf: (shelf: string) => void;
   }
   // src/cli-query.ts
   export interface QueryCall {
     cmd: string; dir: string; args: string[]; flagArgs: string[]; operands: string[];
     json: boolean; meta: UsageMeta; setShelf: (shelf: string) => void;
   }
   // src/cli-session.ts
   export interface SessionCall {
     dir: string; sharedDir: string; place: Place | null;
     args: string[]; flagArgs: string[]; operands: string[];
     json: boolean; meta: UsageMeta; memo: HookMemo; getVersion: () => string;
   }
   // src/cli-inspect.ts
   export interface InspectCall {
     sharedDir: string; place: Place; args: string[]; json: boolean;
     cwd: string | null; layout: LayoutRead;
     programFile: string; getVersion: () => string;
   }
   ```
   - **`readStdinLine`** (solves `readOneLine` seam): `src/cli.ts` passes `readStdinLine: async () => readOneLine(await readStdin())` to `handleAdd`/`handleDescribe`.
   - **`programFile`** (solves `import.meta.url` seam): `src/cli.ts` computes `fileURLToPath(import.meta.url)` and passes it into `handleStatus` (`src/status.ts:423` `Program:` stays `dist/cli.js`).
   - **`getVersion`** (solves `pkgVersion` seam): lazy thunk `pkgVersion` passed from `src/cli.ts` into `handleBrief`, `handleRetro`, and `handleStatus` (called **before** flag parsing in `handleBrief`/`handleRetro` so error rows retain `meta.version`, FR-HEARTBEAT-001).
   - **`setShelf` call sites (exact parity with today):**
     - After `need()` / `maybeShelf`: `show` (`shelves[0]`), `stale`, `add`, `vote`, `merge`, `split`, `rm`, `move` (`from`), `describe`, `stats` (`maybeShelf ?? '-'`). (A missing `<shelf>` throwing inside `need()` leaves `shelf === '-'`, unchanged.)
     - Before `assertSafeShelf`: `path` (`maybeShelf`, `:1662-1664`).
   - **`cmd` passed to `QueryCall`:** preserves `nb ls:` / `nb shelves:` / `nb roles:` and JSON `command` field in `handleList` (`:2065-2066`).
   - **`flagArgs` + `operands` passed to `QueryCall`:** preserves `handleStats`'s post-`--` shelf fallback (`:1571`).
   - **`cmd !== 'status'`** stays guarded directly in `runNbCli`'s `finally`, so `status` never logs a usage row even on throw. `handleRetro` returns `{ code: 0, ok: true, skipUsageRow: true }` on `outcome === 'already'`.

6. **Handling the 10 exports of `src/cli.ts`.**
   - `runNbCli`, `installPipeGuards`, `installSignalLockRelease` stay defined and exported on `src/cli.ts` (`examples/nb-git-wrapper.mjs:625-639`, `src/nb-signal-lock.test.ts:10`).
   - `readBoundedStream`, `settleCliExit` stay defined and exported on `src/cli.ts`.
   - `KNOWN_COMMANDS`, `MUTATING_COMMANDS`, `closestCommand`, `KNOWN_FLAGS`, `scopedHelp` are temporarily re-exported from `src/cli.ts` in P1–P2, then migrated to owning modules (`commands.js`, `cli-args.js`, `cli-help.js`) across `cli.test.ts`, `skills.test.ts`, `status.test.ts`, and `nb-git-wrapper.test.ts` and dropped from `src/cli.ts` in P3.

7. **Exact source-scan & `module-boundaries.test.ts` plan.**
   - `src/cli.test.ts:4648-4771` and `:4811-4812` pass **unmodified** because `src/cli.ts` keeps the single `switch (cmd)`, all 25 `case '<cmd>':` labels, and the `const cmd = (argv[0]` … `const sharedDir = notebooksDir()` pre-switch region.
   - `src/cli.test.ts:4474-4476` is updated in P1 to assert `src/cli-help.ts` contains `notebooks/<shelf>.md` (and update its test title accordingly).
   - Update stale comments: `src/cli.ts:450` (moved to `commands.ts`), `src/cli.ts:860-862` (`const dir = notebooksDir()` → `const sharedDir = notebooksDir()` at `:882`), and `src/suggest.ts:8-9`.
   - Exact `src/module-boundaries.test.ts` updates:
     - **P1:** pin `commands` (`[]` + pure-module regex assertions), `cli-args` (`['commands', 'notebook', 'suggest']`), `cli-help` (`['cli-args', 'commands', 'notebook']`); assert none imports `cli` or `index`.
     - **P2:** pin `cli-session` (9 imports); update negative guards to allow `cli-session` alongside `cli` for `loop` (`:135`), `place` (`:161`), `layout` (`:226`), `layout-io` (`:227`).
     - **P3:** pin `cli-entries` (5), `cli-query` (8), `cli-session` (11), `cli-inspect` (9), `status-facts` (7, adding `commands`); update all **7** positive `graph.get('cli')` `arrayContaining` assertions (`:116,132,158,159,200,222,247` — leaving only `place` at `:159` on `cli`, and `messages` excluded at `:179`); replace single-importer negative guards with exact allowed-importer sets: `loop` (`['cli-inspect', 'cli-session']`), `place` (`['cli', 'cli-inspect', 'cli-session']`), `status` (`['cli-inspect', 'status-facts']`), `status-facts` (`['cli-inspect']`), `layout` (`['cli-inspect', 'cli-session', 'layout-io']`), `layout-io` (`['cli-session']`); add a **new** negative guard for `place-ops` (`['cli-session', 'layout-io']`); assert `cli.ts` fan-out ≤ 10.
   - Add a 4-line `REASON_COMMANDS` parity assertion in `src/nb-git-wrapper.test.ts` in P3 (already open for import migration) pinning sorted `examples/nb-git-wrapper.mjs:444` `REASON_COMMANDS` to sorted `Object.keys(KNOWN_FLAGS).filter((k) => KNOWN_FLAGS[k].includes('--reason'))`. `examples/nb-git-wrapper.mjs` itself stays untouched.

---

## Ordered Phase Plan

Strictly sequential: each phase after P1 depends only on its adjacent predecessor being merged to `main`.

### P1 (`dependsOn: []`) — Extract `commands.ts`, `cli-args.ts`, and `cli-help.ts`

*Recommended internal commit order: (1) verbatim extraction of `commands.ts`, `cli-help.ts`, `cli-args.ts`; (2) the three helper unifications (`extractSingleOptions`, `parseNonNegIntFlag`, `parseBriefArgs`).*

- **Create:**
  - `src/commands.ts` — `KNOWN_COMMANDS`, `MUTATING_COMMANDS` (0 imports).
  - `src/cli-args.ts` — `LIST_DEFAULT_LIMIT`, `SEARCH_DEFAULT_LIMIT`, `STALE_DEFAULT_LIMIT`, `VOTE_USAGE`, `KNOWN_FLAGS`, `VALUE_FLAGS`, `MAX_ARGS`, `SEARCH_MAX_ARGS`, `closestCommand`, `tryParseDelta`, `parseDelta`, `assertKnownFlags`, `assertOperandCount`, `helpRequest`, `need`, `extractOption` (internal), `extractSingleOptions`, `parseNonNegIntFlag`, `parseBriefArgs`, `briefArgsValid`, `parseVoteIdList`, `warnDefaultedFlag`, `CommandOutcome` type.
  - `src/cli-help.ts` — `COMPLETION_LIST_LIMIT`, `SHELF_FIRST_COMMANDS`, `HELP`, `scopedHelp`, `completionScript`, `bashCompletion`, `zshCompletion`.
- **Edit:**
  - `src/cli.ts` — import from `./commands.js`, `./cli-args.js`, `./cli-help.js`; replace the 3 multi-flag groups + 3 single-flag sites with `extractSingleOptions` (keeping `stats --since` and `brief --welcome` inline), the 4 integer-limit parses with `parseNonNegIntFlag` (`showing`/`using` + `explicit`), and `briefArgsValid` + `case 'brief'` parsing with `parseBriefArgs`; temporarily re-export `KNOWN_COMMANDS`, `MUTATING_COMMANDS`, `closestCommand`, `KNOWN_FLAGS`, `scopedHelp`; fix stale comments at `:450` (moved to `commands.ts`) and `:860-862`.
  - `src/cli.test.ts` — update `:4474-4476` to check `src/cli-help.ts` for `notebooks/<shelf>.md`; add tests for:
    - multi-flag cross-value acceptance: `nb add s x --reason other --note --reason`, `nb brief --max-chars 100 --session --max-chars` (also pinning that `applyLayoutAtStart` now matches `case 'brief'`), `nb retro --session s1 --work-dir --session` (all exit `0`)
    - duplicate flag rejection (exit `1`) for `--reason`, `--note`, `--limit`, `--max-chars`, `--session`, `--work-dir`, `--hook`, and `--welcome` (1 ok, 2 fail)
    - `nb brief --max-chars abc --json` (single prose + JSON warning on stderr, after `.nb.json` warning)
    - `nb stats --since` (exit `0` + warning) vs `nb stats --since --since` (exit `1`)
    - `nb list` vs `nb list --limit 50` vs `nb list --limit abc` footer with >50 shelves
  - `src/suggest.ts:8-9` — update comment pointing to `cli-args.ts`.
  - `src/module-boundaries.test.ts` — pin `commands` (`[]` + pure-module regex checks), `cli-args` (3), `cli-help` (3); assert none imports `cli` or `index`.
- **Do not touch in P1:** `src/status-facts.ts`, `src/render.ts`, `src/cli-session.ts`, `src/cli-inspect.ts`, `examples/`.
- **Testable outcome:** `src/cli.ts` drops by **~740–760 LOC** (2,964 → ~2,210 LOC). `env -u NB_DIR -u NB_SESSION npm run typecheck && env -u NB_DIR -u NB_SESSION npm test` passes with identical `--help`, scoped help, `nb completion bash|zsh` (`examples/completion/`), flag-error, defaulted-flag stderr/JSON, and `list` footer outputs.

### P2 (`dependsOn: ["P1"]`) — Extract `place`/`layout`/first-start helpers to `cli-session.ts` and deduplicate cap side-effect formatting locally

- **Create:**
  - `src/cli-session.ts` — move: `gitMayExist`, `HookMemo`, `memoizeByEnvAndCwd`, `currentDir`, `briefPlace`, `projectForLayout`, `layoutOf`, `startPlan`, `ownFolderAppeared`, `remoteNamed`, `markSeen`, `START_LOCK_WAIT_MS`, `applyLayoutAtStart`, `placeDefault` (direct stdout, returns `Promise<string>` outcome), `presentFolders`, `strandedShelves`, `readableByOthers`, `placeJson`, `renderPlace`, `unfinishedOf`, `hasUnfinished`, `shelfCount`, `renderMove`. Add **new** `createHookMemo(): Required<HookMemo>` returning fresh per-invocation memoizers (preserving issue #628).
- **Edit:**
  - `src/cli.ts` — import moved helpers and `createHookMemo` from `./cli-session.js`; keep `PLACE_FREE_COMMANDS`, `PLACE_REPORTING_COMMANDS`, and `statusLayout` in `cli.ts`; extract `formatCapSideEffects(r, target?)` beside `agedVisibly` (`:2837`) inside `src/cli.ts` to replace the 4 inline eviction/decay prose blocks. Do **not** edit `src/render.ts`.
  - `src/module-boundaries.test.ts` — pin `cli-session` (9 imports); update negative guards for `loop` (`:135`), `place` (`:161`), `layout` (`:226`), `layout-io` (`:227`) to allow `cli-session` alongside `cli`.
  - `docs/requirements.md` (`NFR-MAINT-001`) — note `src/cli-session.ts` alongside `src/cli.ts` for `loop`, `place`, `layout`, and `layout-io`.
- **Testable outcome:** `src/cli.ts` drops by **~440–470 LOC** (~2,210 → ~1,750 LOC). `env -u NB_DIR -u NB_SESSION npm run typecheck && env -u NB_DIR -u NB_SESSION npm test` passes (all `place*`, `layout*`, `first-start-race`, `brief*`, `setup-welcome`, `cli.test.ts` suites) with byte-identical stdout/stderr/JSON.

### P3 (`dependsOn: ["P2"]`) — Split `switch (cmd)` into `cli-entries.ts`, `cli-query.ts`, `cli-session.ts`, and `cli-inspect.ts`, deduplicate `ROW_COMMANDS`, add `REASON_COMMANDS` parity test, and drop temporary re-exports

*Recommended internal commit order: (1) handler split + `module-boundaries.test.ts` + `status-cli.test.ts` + usage-log tests; (2) `status-facts.ts` `ROW_COMMANDS` removal + 4 test import migrations + `REASON_COMMANDS` parity test; (3) `docs/requirements.md` and `docs/programmatic-use.md`.*

- **Create:**
  - `src/cli-entries.ts` (5 imports, ~510 LOC) — `EntryCall`, `handleShow`, `handleStale`, `handleAdd`, `handleVote`, `handleMerge`, `handleSplit`, `handleRm`, `handleMove`, `handleDescribe`, plus `requireExistingShelf`, `writeCreatedNote`, `recordEvictionUsage`, `recordReasonUsage`, `agedVisibly`, `formatCapSideEffects`.
  - `src/cli-query.ts` (8 imports, ~325 LOC) — `QueryCall`, `LIST_OFF_LINE`, `handleSearch`, `handleStats`, `handleDoctor`, `handlePath`, `handleList`.
  - `src/cli-inspect.ts` (9 imports, ~135 LOC) — `InspectCall` (receives `cwd` and `layout` from `src/cli.ts`), `handleConfig`, `handleStatus`, `statusLayout`.
- **Edit:**
  - `src/cli-session.ts` (11 imports, ~660 LOC) — add `SessionCall`, `handleEnabled`, `handleProject`, `handlePlace`, `handleBrief`, `handleRetro`, `cleanHookLabel`, `hookProjectKey`.
  - `src/cli.ts` (10 imports, ~525 LOC) — keep the single 25-case `switch (cmd)` delegating in 1–2 lines per case; apply `CommandOutcome`; keep `default:`, `help`/`version` fast-exit, `cmd !== 'status'` usage-log guard, `catch`/`finally`, `sayUsage`, `PLACE_FREE_COMMANDS`, `PLACE_REPORTING_COMMANDS`, stdin helpers (`readOneLine`, `readStdinDefault`, `stdinByteBudget`, `readBoundedStream`), and process guards (`settleCliExit`, `installPipeGuards`, `installSignalLockRelease`, `isMainModule`); pass `readStdinLine`, `programFile = fileURLToPath(import.meta.url)`, and `getVersion = pkgVersion`. Drop the 5 temporary re-exports.
  - `src/status-facts.ts` — delete manual `ROW_COMMANDS`, import `KNOWN_COMMANDS` from `./commands.js`, cast `(KNOWN_COMMANDS as readonly string[]).includes(u.command)` at `:185`.
  - `src/status.test.ts:3,593-594` — remove `ROW_COMMANDS` import; import `KNOWN_COMMANDS` from `./commands.js` and assert `validateRow` accepts every entry.
  - `src/cli.test.ts`, `src/skills.test.ts`, `src/nb-git-wrapper.test.ts` — import `KNOWN_COMMANDS`, `MUTATING_COMMANDS`, `closestCommand`, `KNOWN_FLAGS`, `scopedHelp` from their owning modules (`commands.js`, `cli-args.js`, `cli-help.js`).
  - `src/nb-git-wrapper.test.ts` — add 4-line parity test pinning sorted `examples/nb-git-wrapper.mjs:444` `REASON_COMMANDS` to sorted `Object.keys(KNOWN_FLAGS).filter((k) => KNOWN_FLAGS[k].includes('--reason'))`.
  - `src/status-cli.test.ts` — assert `Program:` output names `dist/cli.js` and NOT `cli-inspect.js` / `cli-session.js`.
  - `src/cli.test.ts` — verify:
    - usage-log `ok` and `shelf` for `stats --exit-code` (exit `3`, `ok=true`), `doctor --exit-code` (exit `3`, `ok=true`), `status` (no row even on throw), `add --json` `too-long` (exit `1`, `ok=false`, `errorClass='too_long'`), `vote` batch 0-landed (exit `1`, `ok=false`, blank `outcome`/`entries`), `path` invalid shelf (exit `1`, `shelf` populated), and missing-`<shelf>` throws (exit `1`, `shelf='-'`)
    - failing `nb brief` / `nb retro` still log `meta.version`
    - `nb ls --limit abc` (and `--json`) emits `nb ls:` / `command: "ls"`
    - `nb stats -- <shelf>` resolves post-`--` shelf positional
  - `src/module-boundaries.test.ts` — exact pins for `cli-entries` (5), `cli-query` (8), `cli-session` (11), `cli-inspect` (9), `status-facts` (7); update all **7** positive `graph.get('cli')` `arrayContaining` assertions (`:116,132,158,159,200,222,247`, keeping only `place` on `cli` and `messages` excluded at `:179`); exact allowed-importer sets for `loop` (`['cli-inspect', 'cli-session']`), `place` (`['cli', 'cli-inspect', 'cli-session']`), `status` (`['cli-inspect', 'status-facts']`), `status-facts` (`['cli-inspect']`), `layout` (`['cli-inspect', 'cli-session', 'layout-io']`), `layout-io` (`['cli-session']`); **new** negative guard for `place-ops` (`['cli-session', 'layout-io']`); assert `cli.ts` fan-out ≤ 10.
  - `docs/requirements.md` (L13, `NFR-MAINT-001` L2888–2899), `docs/programmatic-use.md:132` — list the decomposed CLI modules and add `src/commands.ts` to `status-facts.ts`'s allowed import contract.
- **Testable outcome:** `src/cli.ts` is **~525 LOC (<550 LOC)** with **10 imports** (down from 16), every new module is **≤ 11 imports**, zero import cycles, zero manual `ROW_COMMANDS` copy, `REASON_COMMANDS` parity pinned, `nb status` `Program:` points at `dist/cli.js`, `examples/nb-git-wrapper.mjs` tests green, and `env -u NB_DIR -u NB_SESSION npm run typecheck && env -u NB_DIR -u NB_SESSION npm test` green.

---

## Files to change

- **P1:** `src/commands.ts` (new), `src/cli-args.ts` (new), `src/cli-help.ts` (new), `src/cli.ts`, `src/cli.test.ts`, `src/suggest.ts`, `src/module-boundaries.test.ts`
- **P2:** `src/cli-session.ts` (new), `src/cli.ts`, `src/module-boundaries.test.ts`, `docs/requirements.md`
- **P3:** `src/cli-entries.ts` (new), `src/cli-query.ts` (new), `src/cli-inspect.ts` (new), `src/cli-session.ts`, `src/cli.ts`, `src/status-facts.ts`, `src/status.test.ts`, `src/status-cli.test.ts`, `src/cli.test.ts`, `src/skills.test.ts`, `src/nb-git-wrapper.test.ts`, `src/module-boundaries.test.ts`, `docs/requirements.md`, `docs/programmatic-use.md`

---

## Edge cases & Rollback

### Edge cases verified explicitly
1. **Defaulted-flag stderr phrasing & `explicitLimitGiven`:** `stale`/`search`/`list` emit `showing ${N}`, `brief` emits `using ${N}`; `parseNonNegIntFlag` returns `{ value, explicit }` (`src/render.ts:192`).
2. **Multi-flag cross-value shielding:** `extractSingleOptions` extracts **all** flags in the group before checking `rest.includes(flag)`, preserving exit `0` for `nb add s x --reason other --note --reason`, `nb brief --max-chars 100 --session --max-chars`, and `nb retro --session s1 --work-dir --session`. `stats --since` stays unextracted; `brief --welcome` checks `indexOf !== lastIndexOf`.
3. **Pre-existing `briefArgsValid` vs `case 'brief'` divergence:** today `briefArgsValid` (`:2358-2361`) checks duplicates inside the loop while `case 'brief'` (`:1897-1903`) checks after extracting all 3. Sharing `extractSingleOptions` intentionally aligns `briefArgsValid` with what `case 'brief'` accepts (so `applyLayoutAtStart` matches `case 'brief'`).
4. **`parseBriefArgs` purity:** runs before `readNbJson` and outside `try`; emits no warning and needs no `json` or `BRIEF_MAX_CHARS_DEFAULT`.
5. **`move` cap-side-effect phrasing:** `formatCapSideEffects(r, target)` preserves `from "${to}"` / `in "${to}"`.
6. **Non-zero exits & usage log:** `add --json` `too-long` → `{ code: 1, ok: false }`, `errorClass = 'too_long'`; `vote` batch 0-landed → `{ code: 1, ok: false }`, `errorClass = 'no_match'`, blank `outcome`/`entries`; `stats`/`doctor` `--exit-code` → `{ code: 3, ok: true }`; `retro` `already` → `{ code: 0, ok: true, skipUsageRow: true }`; `status` → guarded by `cmd !== 'status'` in `finally`, receives `programFile` from `cli.ts`, returns `{ code: 0 | 1, ok: true }`.
7. **`meta.version` on error rows:** `getVersion()` is called at the top of `handleBrief` and `handleRetro` before flag parsing throws (FR-HEARTBEAT-001).
8. **`readStdinLine` & `setShelf` timing:** `readOneLine` stays in `cli.ts` (`readStdinLine` passed to `handleAdd`/`handleDescribe`); `setShelf` runs at the exact same point `shelf = …` executes today (before `assertSafeShelf` in `path`, after `need()` in mutations/`show`/`stale`).
9. **Per-invocation memoization (issue #628):** `createHookMemo()` creates fresh `WeakMap` memoizers per `runNbCli` call (never module-global).
10. **Hostile/prototype keys & `--` terminator:** `flagArgs`/`operands` split stays in `cli.ts`; `Object.hasOwn` guards stay in `cli-args.ts`; `stats` receives `flagArgs` and `operands`.
11. **`nb ls`/`shelves`/`roles`:** `QueryCall.cmd` preserves exact warning prefix and JSON `command` field.
12. **`examples/nb-git-wrapper.mjs` & `cli.test.ts` source scans:** `runNbCli`/`installPipeGuards`/`installSignalLockRelease`, `preSwitchRegion`, and single 25-case `switch (cmd)` stay in `src/cli.ts`; `isMainModule()` symlink resolution unchanged.

### Rollback & failure handling
- Pure code reorganization with **zero on-disk format, config, API, or CLI changes**.
- Each phase is one revertable PR. After a local `git revert <merge-sha>`, run `rm -rf dist && npm run build` because `package.json`'s `build` runs `tsc` without cleaning `dist/` (and `scripts/build-plugin.mjs:180` packs every `dist/**/*.js`). CI builds from a clean checkout, so releases are unaffected.
- Stopping after P1 or P2 leaves a valid, strictly smaller, tested repository with accurate `docs/requirements.md` and `module-boundaries.test.ts`.

---

## Alternatives considered & Deferred follow-ups

1. **Unified declarative command registry in `src/commands.ts`.**
   Deferred: combines a structural split with a cross-cutting rewrite of `HELP`, flag validation, and completion generation. Four existing drift guards (`cli.test.ts:783-850, 4553-4592, 4648-4771, 4810-4825`) already cover `KNOWN_COMMANDS`, `KNOWN_FLAGS`, and `HELP` — **not** `VALUE_FLAGS`, `MAX_ARGS`, `SHELF_FIRST_COMMANDS`, `PLACE_FREE_COMMANDS`, or `PLACE_REPORTING_COMMANDS` (now noted honestly; `REASON_COMMANDS` is pinned in P3). **Concrete trigger:** because issue `#493`'s horizontal split rebounded `+1,014` net LOC in 6 weeks (`~92–94%` in the session/place/onboarding wave), if `src/cli-session.ts` crosses **1,000 LOC or 13 internal imports**, follow up with a split of `place` (storage migration) from `brief`/`retro`/`enabled`/`project` (session hooks & project identity) and/or a declarative command-registry RFC rather than letting `cli-session.ts` grow back into a monolith.
2. **Pure handlers returning ordered `{ stream, text }` events or injected I/O sinks.**
   Deferred: avoids rewriting stdout/stderr interleaving during a verbatim extraction.
3. **Replace `switch (cmd)` with a `Map<string, Handler>` dispatch table & retire regex source-scans (`cli.test.ts:4648-4771`).**
   Rejected for P1–P3 solely to keep the existing source-scan drift guards unmodified during the split (a `Map` would avoid prototype-key risk, so that is not the objection).
4. **Merge `cli-entries.ts` and `cli-query.ts` into one `cli-commands.ts` (~835 LOC, 8 imports).**
   Rejected: keeping single-shelf entry ops (`cli-entries.ts`, ~510 LOC, 5 imports) separate from store-wide queries/health/paths (`cli-query.ts`, ~325 LOC, 8 imports) isolates mutation logic from read-only diagnostics and avoids a name close to `src/commands.ts`.
5. **Decompose `src/notebook.ts` (2,903 LOC) in the same initiative.**
   Rejected: `src/cli.ts` carries higher churn (**84** vs **62** of the last 200 `src/` commits) and higher fan-out (**16/20**), while `notebook.ts` is locked by `package-exports.test.ts` and 38 root types.

---

## Critic feedback incorporated

### Round 1 (2026-12-28) — `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`, `delivery-pragmatist` (`N = 5`, cap satisfied)

Invocation log:
- `ambition-amplifier` 2026-12-28 (R1): novel finding (declarative command registry, pure-I/O handlers, `REASON_COMMANDS` drift gap, stale `cli.ts:450` comment, fan-out fitness gates, placeholder contracts).

Key R1 changes incorporated into v2: removed `cli-context.ts` and `cli-place.ts`; kept `src/render.ts` untouched; made `parseBriefArgs` pure; changed `parseNonNegIntFlag` to `{ value, explicit }`; resolved `readStdinLine` and `programFile` seams; disallowed bare `number` in `CommandOutcome`; re-baselined citations to `cc781b5`; added `rm -rf dist && npm run build` rollback note.

### Round 2 (2026-12-28) — `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`, `socratic-challenger` (`N = 5`, cap satisfied)

Invocation log:
- `ambition-amplifier` 2026-12-28 (R2): novel finding (unspecified P3 handler interfaces and `pkgVersion` seam, `cli-session.ts` 0-headroom / ~840–900 LOC, `commands.ts` missing pure-module regex check, overstated drift-guard coverage, `Map` vs `Record` rationale, `notebook.ts` 62/200 churn figure).

**Incorporated in v3**
- *`socratic-challenger` #9, `boundary-critic`, `failure-mode-analyst`:* Replaced single-flag `extractSingleOption` with two-phase `extractSingleOptions(args, flags, cmd)` (extracts all flags in the group before checking `rest.includes(flag)`), preserving exit `0` on `--reason other --note --reason`, `brief --max-chars 100 --session --max-chars`, and `retro --session s1 --work-dir --session`. Explicitly documented the pre-existing `briefArgsValid` vs `case 'brief'` loop-placement divergence.
- *`boundary-critic`, `failure-mode-analyst`, `design-minimalist`:* Marked `createHookMemo()` explicitly as a **new** factory in `src/cli-session.ts` returning fresh per-invocation `WeakMap` memoizers (issue #628), keeping `cli.ts` at 10 imports.
- *`boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`:* Assigned `CommandOutcome` to `src/cli-args.ts`, wrote out all four exact handler input interfaces (`EntryCall`, `QueryCall`, `SessionCall`, `InspectCall`), added lazy `getVersion: () => string` (called before flag parsing in `brief`/`retro`), listed exact `setShelf` timing (11 commands), preserved `QueryCall.cmd` and `flagArgs`/`operands` for `stats`.
- *`design-minimalist`, `socratic-challenger` #6:* Moved `LIST_DEFAULT_LIMIT`, `SEARCH_DEFAULT_LIMIT`, `STALE_DEFAULT_LIMIT` into `src/cli-args.ts`, eliminating both inverted handler→`cli-help` edges (`cli-entries`: 6→5, `cli-query`: 9→8, `cli-help`: 2→3). Moved `currentDir()` into `src/cli-session.ts` (0 calls in `cli-query`, 12 in `cli-session`, 1 in `cli.ts`).
- *`design-minimalist`, `boundary-critic`, `failure-mode-analyst`, `socratic-challenger` #5:* Fixed `placeDefault` contradiction — keeps direct stdout write and returns `Promise<string>` (`outcome`) with no temporary buffering.
- *`ambition-amplifier`, `boundary-critic`, `socratic-challenger` #4:* Split `config`, `status`, and `statusLayout` into `src/cli-inspect.ts` (10 imports, ~135 LOC), dropping `cli-session.ts` from 14 → **11 imports** (~660 LOC) with ≥ 4 imports of headroom below FP006 >15 across every new module.
- *`ambition-amplifier`, `failure-mode-analyst`:* Added pure-module regex checks (`^import\b`, `import(`, `require(`, `Date.now`, `new Date(`, `process.`) for `src/commands.ts`; added `ROW_COMMANDS` `as const` cast (`status-facts.ts:185`) and `src/status.test.ts:3,593-594` update; promoted the 4-line `REASON_COMMANDS` parity test into P3 (`src/nb-git-wrapper.test.ts`); fixed `:116..:247` count (7 assertions), added new `place-ops` negative guard, corrected `:2646`/`:2760` citations and `cli.test.ts:4474` title note, replaced redundant `≤ 14` ceiling checks on exact-pinned modules with `cli.ts ≤ 10`, added `notebook.ts` churn figure (62 vs 84), and corrected Alternatives #1 and #3 caveats.

**Rejected or deferred, with reasons**
- *Adversarial pair (`ambition-amplifier` vs `design-minimalist`) — `cli-entries` + `cli-query` merge:* Agreed to keep `cli-entries.ts` (5 imports, ~510 LOC) and `cli-query.ts` (8 imports, ~325 LOC) separate — isolates single-shelf mutations from store-wide read/health commands and avoids confusion with `src/commands.ts`.
- *`socratic-challenger` #1–#3 (stop after P1?):* Stopping after P1 leaves `src/cli.ts` at ~2,210 LOC and **16/20** fan-out (zero fan-out relief, zero `ROW_COMMANDS` dedup). P2 and P3 are what actually satisfy `NFR-MAINT-001` and reduce fan-out below FP006 >15.
- *`socratic-challenger` #7 (replace regex source-scans now):* Deferred — keeping the 25-case `switch` preserves all existing drift guards without weakening tests during a behavior-preserving split.
- *Declarative command registry & pure `{ stream, text }` handlers:* Stay deferred (same reasoning as R1; `REASON_COMMANDS` parity test was promoted into P3).

### Round 3 (2026-12-28) — `boundary-critic`, `failure-mode-analyst`, `design-minimalist` (`N = 3`, cap satisfied — **converged**)

All three critics reported convergence with no substantive architectural, security, or simplification flaws remaining (`boundary-critic`: **Strong**; `failure-mode-analyst`: **Low**; `design-minimalist`: **simple enough to proceed**). Applied the four surgical doc/test-spec corrections caught in Round 3:
- Fixed P3 `place-ops` negative guard allowed list from `['cli-session']` to `['cli-session', 'layout-io']` (`src/layout-io.ts:24`), and enumerated all P3 exact allowed-importer sets (`loop`, `place`, `status`, `status-facts`, `layout`, `layout-io`, `place-ops`).
- Aligned `handleBrief` wording to `parseBriefArgs(call.flagArgs, call.operands)` matching `SessionCall`.
- Added `.sort()` on both sides of the P3 `REASON_COMMANDS` parity assertion, typed `createHookMemo(): Required<HookMemo>`, noted `VOTE_USAGE` is exported from `src/cli-args.ts`, and corrected `currentDir()` counts (v3 had `10` in `cli-session`, `2` in `cli-inspect`, `1` in `cli.ts`, `0` in `cli-query`; superseded in v4 below to `10`/`0`/`3`/`0` after `cwd` moved to `cli.ts`) plus `src/cli.ts:882` and `:1662-1664`.

**Intent preservation check:** All three ordered phases (`P1 → P2 → P3`), all five duplication consolidations, and `src/cli.ts` decomposition targets are preserved in full. No slice was cut or gated on measurement; `REASON_COMMANDS` parity test was promoted into P3.

### Consensus attack (2026-12-28 — single terminal run)

`general-purpose` 2026-12-28: consensus-attack — framing blind spot found (post-`#493` rebound evidence + hollow `cli-inspect -> cli-session` transitive load edge); zero runtime/seam/test-pin defects found in P1–P3 mechanics.

- **Shared blind spot exposed:** Issue `#493` already split `src/cli.ts` (`2,770 → 1,950 LOC` on 2026-11-16), and the next 61 `src/` commits added `+1,014` net LOC (`~92–94%` from the onboarding/place/project/enabled/status wave, vs. `+27` entry, `+0/+25` query). Treating `cli.ts`'s growth purely as a file-cohabitation problem (analogous to RFC 0478) overclaimed how durably a horizontal split alone stops churn, while `cli-inspect.ts` statically importing `cli-session.ts` for `currentDir()`/`layoutOf()` pulled `place-ops` and `layout-io` in transitively.
- **Triage (single terminal edit, v4):**
  - *Incorporated:* Passed `cwd` and `layout` into `InspectCall` from `src/cli.ts`, removing the `cli-inspect -> cli-session` edge (`cli-inspect.ts`: `10 → 9` imports, genuinely free of `place-ops`/`layout-io`/`render`/`usage` transitively).
  - *Incorporated:* Replaced the overstated RFC 0478 analogy in Problem with the post-`#493` rebound numbers and total-edge honesty (`16 → ~49` internal edges across 8 files), and added a concrete follow-up trigger (`cli-session.ts` > 1,000 LOC or > 13 internal imports → split `place` from session hooks and/or pursue the declarative command-registry RFC).
  - *Accepted trade-off (no further round):* P1–P3 proceed as designed because they still deliver a verified, behavior-preserving reduction of `src/cli.ts`, fix 5 concrete duplication/drift sites (`ROW_COMMANDS`, `extractSingleOptions`, `parseNonNegIntFlag`, `parseBriefArgs`, `formatCapSideEffects`), and give `cli-inspect.ts` a clean read-only boundary.
