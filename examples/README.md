# Examples — the harness layer around `agent-notebook`

The `agent-notebook` package is deliberately a dumb, offline file editor: it
never touches git, never phones home, never runs anything clever inside an `nb`
call ([DP-6](https://github.com/jeanibarz/agent-notebook/blob/main/docs/requirements.md#dp-6)). Everything that makes it feel like a
*system* — a one-line instruction, optional convenience hooks, per-change history, off-machine backup, trend
diagnostics — lives *around* the package, as the optional, copy-pasteable pieces
in this directory. (Since [issue #538](https://github.com/jeanibarz/agent-notebook/issues/538) the package also holds the text an agent is told at the start and end of a task, through `nb brief` and `nb retro`; the hooks here keep only what knows Claude Code.) Use the ones you want; skip the rest. To have an agent set them up for you, for lessons, ideas or both, point it at [`SETUP.md`](SETUP.md).

| File | What it adds | Depends on |
|---|---|---|
| [`nb-git-wrapper.mjs`](nb-git-wrapper.mjs) | a git commit per notebook change (reviewable, revertible memory) | Node, git |
| [`nb-backup.sh`](nb-backup.sh) | daily push of that history to a remote | bash, git |
| [`nb-janitor.mjs`](nb-janitor.mjs) | read-only diagnostics: near-duplicate lessons and near-duplicate shelf names (including the same base under two `@project` slugs), the same lesson held by several project shelves, lessons lost to eviction, growth trends, shelf co-access (which shelves are shown together) | Node (git optional) |
| [`hooks/claude-code/`](hooks/claude-code/) | optional hooks: inject the `nb list` index at session start and into each subagent + nudge the retrospective once per session | Claude Code |
| [`hooks/ideas-end-prompt.txt`](hooks/ideas-end-prompt.txt) | the end-of-task question for the ideas use case: the text `nb retro` (run by `nb-retrospective.sh`) appends to its nudge when `NB_RETRO_EXTRA_PROMPT` points at a copy of it (with `{project}` and `{session}` filled in), or that you append to `AGENTS.md` | Claude Code, or any harness that reads `AGENTS.md` |
| [`hooks/codex-cli/`](hooks/codex-cli/) | the AGENTS.md contract, the PATH wrapper and notes on Codex's own hooks, for Codex CLI | Codex CLI |
| [`completion/`](completion/) | tab-completion scripts for bash & zsh, as emitted by `nb completion <bash\|zsh>` (source them, or install into your completion dir) | bash or zsh |

Full, OS-by-OS wiring instructions are in the
**[harness setup guide](https://github.com/jeanibarz/agent-notebook/blob/main/docs/harness-setup.md)**. For a company rollout with
security or data-sovereignty constraints, see the
**[enterprise guide](https://github.com/jeanibarz/agent-notebook/blob/main/docs/enterprise.md)**.

These scripts are examples to adapt, not a published API — they are intentionally
short and commented so you can read and modify them. Each is standalone.

## Environment knobs

Each script reads the environment variable(s) it needs; the knob is documented
where the script that reads it lives. A CI drift guard
(`src/env-docs.test.ts`) fails the build if a shipped example script reads an
`NB_*` variable that no shipped doc mentions, so a new knob can't ship
undocumented (issue #207, extending the `src/*.ts` guard of #164).

| Var | Default | Read by | Purpose |
|---|---|---|---|
| `NB_DIR` | `~/.agent-notebook/notebooks` | all | the notebooks (and backup/history) directory |
| `NB_BACKUP_PUSH_TIMEOUT` | `300` (seconds) | [`nb-backup.sh`](nb-backup.sh) | caps the `git push` (any `timeout` duration, e.g. `5m`; `0` disables) so a hung credential/askpass prompt can't hold the single-instance lock forever and wedge later runs — needs `timeout` (GNU/coreutils) |
| `NB_BACKUP_GIT_LOCK_WAIT` | `12` (seconds) | [`nb-backup.sh`](nb-backup.sh) | how long the straggler commit waits for the git-wrapper's `.nb-git.lock` before skipping the commit this run (a lock older than 95 s is treated as a crashed holder's and reclaimed) |
| `NB_BACKUP_DIGEST` | `1` (on) | [`nb-backup.sh`](nb-backup.sh) | set to `0` to disable writing the plain-English 24h postcard `$NB_DIR/.nb-digest.txt` after backup |
| `NB_BACKUP_PRINT_DIGEST` | — (off) | [`nb-backup.sh`](nb-backup.sh) | set to `1` to print the 24h postcard to stdout even on healthy non-TTY cron runs |
| `NB_GIT_AUTOCOMMIT` | `1` (on) | [`nb-git-wrapper.mjs`](nb-git-wrapper.mjs) | set to `0` to skip the auto-commit for a single `nb` call (e.g. a scripted bulk edit you'll commit yourself) |
| `NB_GIT_SESSION_TRAILER` | — (off) | [`nb-git-wrapper.mjs`](nb-git-wrapper.mjs) | set to `1` to add a `Nb-Session: <NB_SESSION>` line to each auto-commit body (cleaned and capped like the usage log's session column; skipped when `NB_SESSION` is blank). Off by default because session ids then enter history the backup job may push |
| `NB_MAX_LINES` | `50` | [`nb-janitor.mjs`](nb-janitor.mjs) | the per-shelf line cap the diagnostics report against, read exactly as the package reads its own [`NB_MAX_LINES`](https://github.com/jeanibarz/agent-notebook/blob/main/README.md#nb-max-lines): a whole integer clamped to 1–5000, anything else (`1e3`, `abc`) ignored in favour of the default |
| `NB_SESSION` | — | [`nb-janitor.mjs`](nb-janitor.mjs) | the session id that unlocks per-session [surfacing metrics](https://github.com/jeanibarz/agent-notebook/blob/main/docs/operating.md#surfacing-metrics) |
| `NB_USAGE_RING` | `5000` | [`nb-janitor.mjs`](nb-janitor.mjs) | the usage-log row cap, read like the package's own (a whole integer clamped to 100–100000); the report warns when a `--days` window reaches past the rows the ring still holds |

The `hooks/claude-code/` scripts (`NB_BIN`, `NB_RETRO_TTL_DAYS`, `NB_RETRO_EXTRA_PROMPT`, `NB_SESSION`)
are documented in their own [README](hooks/claude-code/README.md#configuration-environment).

## Status of these examples

- **Claude Code is the primary target** — the [`hooks/claude-code/`](hooks/claude-code/)
  example is written against it. The [Codex CLI](hooks/codex-cli/) pieces and any
  other harness are a lighter-touch starting point: adapt and **test them in your
  own setup** before relying on them. They are reference integrations, not a
  certified, supported matrix.
- **There is no MCP server.** `nb` is a plain, offline CLI; integrate it through
  the hooks or the [AGENTS.md / CLAUDE.md contract](https://github.com/jeanibarz/agent-notebook/blob/main/AGENTS.md) above, not an
  MCP endpoint.
