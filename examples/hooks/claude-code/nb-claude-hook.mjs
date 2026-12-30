#!/usr/bin/env node
// Claude Code hooks for agent-notebook (issue #538): one adapter for the three events.
//
//   node nb-claude-hook.mjs session-start [--max-chars N]   SessionStart: inject `nb brief`
//   node nb-claude-hook.mjs subagent-start [--max-chars N]  SubagentStart: the same, wrapped for a subagent
//   node nb-claude-hook.mjs stop                            Stop: block once with `nb retro`
//   node nb-claude-hook.mjs print-settings                  print the `hooks` block for settings.json
//
// On a fresh start (session-start, payload `source` startup) run from the plugin, it adds
// `--welcome` to `nb brief` so the set-up note can be printed, unless the user's Claude Code
// settings file mentions hooks copied by hand (see `mentionsCopiedHooks`).
//
// Any start or stop event also takes `--harness <name>` (a-z, 0-9 and -, at most 24
// characters), which names the tool running the hook: the usage log then records
// `<name>.<event>`, e.g. `codex.session-start`. Without it the label is `claude-code`
// when Claude Code's own session id (CLAUDE_CODE_SESSION_ID) equals the payload's,
// and `hook` otherwise.
//
// It holds what knows Claude Code and nothing else: the payload on stdin, which
// stops must not nudge, and the reply format. The words the model reads, and the
// once-per-session rule, belong to `nb brief` and `nb retro`. It never exits 2:
// a Stop hook that exits 2 blocks the stop and feeds its stderr to the model.
// Node only, no shell, so it runs the same on Linux, macOS and Windows.
import { spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

// The exit status is left at 0 by returning, never by process.exit(): on macOS a
// write to a pipe is asynchronous, and exiting right after it cut the reply short.
main();

function main() {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const [event = '', ...extra] = process.argv.slice(2);

  if (event === 'print-settings') {
    const adapter = join(HERE, 'nb-claude-hook.mjs').replace(/\\/g, '/');
    const hook = (name) => [{ hooks: [{ type: 'command', command: 'node', args: [adapter, name] }] }];
    const hooks = { SessionStart: hook('session-start'), SubagentStart: hook('subagent-start'), Stop: hook('stop') };
    process.stdout.write(JSON.stringify({ hooks }, null, 2) + '\n');
    return;
  }
  if (!['session-start', 'subagent-start', 'stop'].includes(event)) {
    const safeEvent = event.replace(/[\x00-\x1f\x7f]/g, '?');
    process.stderr.write(`nb-claude-hook: unknown event "${safeEvent}" (session-start, subagent-start, stop, print-settings)\n`);
    return;
  }

  const stdin = readStdinBounded();
  let data = {};
  if (event === 'stop') {
    if (stdin.truncated) {
      process.stderr.write('nb-claude-hook: stdin exceeded 1 MiB; skipping stop hook\n');
      return;
    }
    if (stdin.readErr) {
      const code = String(stdin.readErr.code ?? stdin.readErr.message ?? 'unknown').replace(/[\x00-\x1f\x7f]/g, ' ');
      process.stderr.write(`nb-claude-hook: could not read stdin (${code}); skipping stop hook\n`);
      return;
    }
    try {
      const parsed = JSON.parse(stdin.text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        process.stderr.write('nb-claude-hook: invalid JSON payload on stdin; skipping stop hook\n');
        return;
      }
      data = parsed;
    } catch {
      process.stderr.write('nb-claude-hook: invalid JSON payload on stdin; skipping stop hook\n');
      return;
    }
  } else if (!stdin.truncated && !stdin.readErr) {
    try {
      const parsed = JSON.parse(stdin.text || '{}');
      data = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      data = {};
    }
  }

  // Stops that must not nudge (the rules of the 0.12 Stop hook, issue #520): a stop
  // the hook already blocked, a subagent's stop, and a lead waiting for delegated work.
  if (event === 'stop') {
    if (data.stop_hook_active) return;
    if (data.hook_event_name === 'SubagentStop') return;
    if (typeof data.agent_id === 'string' && data.agent_id !== '') return;
    const delegated = new Set(['subagent', 'workflow', 'teammate', 'cloud session']);
    const inFlight = new Set(['running', 'pending']);
    if (
      Array.isArray(data.background_tasks) &&
      data.background_tasks.some((t) => t !== null && typeof t === 'object' && delegated.has(t.type) && inFlight.has(t.status))
    ) {
      return;
    }
  }

  /** An existing absolute directory, else null. */
  function dirOrNull(p) {
    try {
      return typeof p === 'string' && isAbsolute(p) && statSync(p).isDirectory() ? p : null;
    } catch {
      return null;
    }
  }

  // The session id becomes one argument: clean it as `nb` does, and never let it
  // start with `-`, so it cannot be read as a flag (`--json`, `--`).
  const session = (typeof data.session_id === 'string' ? data.session_id : '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128).replace(/^-/, '_');
  const env = { ...process.env };
  // A relative NB_DIR names a folder under this hook's working directory, as it did
  // for the 0.12 scripts; `nb` runs in the project directory, so make it absolute.
  if (env.NB_DIR && env.NB_DIR.trim() !== '') {
    const isHomeTilde =
      env.NB_DIR === '~' ||
      env.NB_DIR.startsWith('~/') ||
      (process.platform === 'win32' && env.NB_DIR.startsWith('~\\'));
    if (!isHomeTilde && !isAbsolute(env.NB_DIR)) env.NB_DIR = resolve(env.NB_DIR);
  }

  // The tool's name for the label. An explicit valid `--harness` wins. Without one,
  // Claude Code is recognised by its own session id in the environment equalling the
  // payload's (the raw values, before the cleaning above); any other tool gets `hook`.
  const flag = (name) => {
    const i = extra.indexOf(name);
    if (i === -1) return undefined;
    const v = extra[i + 1];
    return typeof v === 'string' && v !== '' && !v.startsWith('-') ? v : undefined;
  };
  const named = flag('--harness');
  const harness = typeof named === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/.test(named) ? named : null;
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  const inferred = typeof sid === 'string' && sid !== '' && typeof data.session_id === 'string' && sid === data.session_id ? 'claude-code' : 'hook';
  const label = `${harness ?? inferred}.${event}`;
  // The project folder. CLAUDE_PROJECT_DIR is Claude Code's, and a Codex session started
  // from a Claude Code shell inherits it, so only an explicit other `--harness` looks at
  // the payload's `cwd` instead. The inferred label never moves the folder.
  const projectDir =
    harness !== null && harness !== 'claude-code'
      ? (dirOrNull(data.cwd) ?? process.cwd())
      : (dirOrNull(process.env.CLAUDE_PROJECT_DIR) ?? process.cwd());
  const maxChars = flag('--max-chars');
  // The plugin's own start-of-chat step, on a fresh start only, asks `nb brief` for the set-up note
  // (issue #560, D1.1). A person with hooks copied by hand who adds the plugin is not new.
  const inPlugin = insidePlugin();
  const welcome = event === 'session-start' && data.source === 'startup' && inPlugin && !mentionsCopiedHooks();
  const args =
    event === 'stop'
      ? ['retro', '--session', session, '--hook', label, ...(dirOrNull(data.cwd) ? ['--work-dir', data.cwd] : [])]
      : ['brief', '--session', session, '--hook', label, ...(maxChars ? ['--max-chars', maxChars] : []), ...(welcome ? ['--welcome'] : [])];

  const resolved = resolveNbCommand({ here: HERE });
  const nb = resolved.cmd;
  const r = nb ? spawnSync(nb[0], [...nb.slice(1), ...args], { cwd: projectDir, env, encoding: 'utf-8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, input: '' }) : null;
  // `nb`'s own warnings (a bad NB_RETRO_EXTRA_PROMPT, a skipped shelf) go to the hook log.
  if (r && r.stderr) process.stderr.write(r.stderr);
  let text = r && !r.error && r.status === 0 ? r.stdout : '';
  const off = /^(0|false|no|off)$/i.test((process.env.NB_ENABLED ?? '').trim());
  if (!r || r.error || r.status !== 0) {
    const why = !nb
      ? (resolved.error ?? 'nb was not found')
      : r.error
        ? `nb could not run (${r.error.code ?? r.error.message})`
        : r.status === 2
          ? `this nb is older than the hooks (it has no "${args[0]}" command)`
          : r.signal
            ? `nb killed by ${r.signal}`
            : `nb exited ${r.status}`;
    process.stderr.write(`nb-claude-hook: ${why}\n`);
    // A start hook says so to the model, which can tell the user; a Stop hook stays quiet.
    if (event !== 'stop' && !off) {
      // Inside the plugin the program ships with it: the user is told to reinstall, or that it was slow.
      // Outside, the text is what it always was.
      text = inPlugin
        ? r && r.error && r.error.code === 'ETIMEDOUT'
          ? 'agent-notebook: the notebook took too long to start; it will try again next chat.\n'
          : 'agent-notebook: the notebook could not start. Tell the user: reinstall agent-notebook.\n'
        : `agent-notebook: the ${event} hook could not load the notebook index (${why}). Tell the user: install or update agent-notebook (npm i -g agent-notebook), or point NB_BIN at nb.\n`;
    }
  }

  if (event === 'session-start' && !off) {
    const warning = checkBackupHealth(env);
    if (warning !== '') {
      text = text === '' ? warning : `${text.replace(/\r?\n$/, '')}\n${warning}`;
    }
  }

  if (text !== '') {
    if (event === 'session-start') process.stdout.write(text);
    else if (event === 'subagent-start') {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text.replace(/\r?\n$/, '') } }));
    } else process.stdout.write(JSON.stringify({ decision: 'block', reason: text.replace(/\r?\n$/, '') }));
  }
}

function defaultIsFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function defaultIsExecutable(file) {
  try {
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultReadJson(file) {
  return JSON.parse(readFileSync(file, 'utf-8'));
}

/**
 * Read stdin up to `maxBytes` bytes without loading an unbounded payload into memory.
 * Reads up to `maxBytes + 1` bytes so an exact-limit payload succeeds while anything
 * larger is marked `truncated`. Retries `EAGAIN`/`EINTR` briefly and never hangs.
 */
function readStdinBounded(maxBytes = 1024 * 1024, read = readSync, fd = 0) {
  const chunks = [];
  let total = 0;
  let truncated = false;
  let readErr = null;
  let eagainRetries = 0;
  let eintrRetries = 0;
  let sleepBuf = null;
  const MAX_RETRIES = 100;
  const CHUNK = 65536;
  try {
    while (true) {
      const want = Math.min(CHUNK, maxBytes + 1 - total);
      if (want <= 0) {
        truncated = true;
        break;
      }
      const buf = Buffer.allocUnsafe(want);
      let n;
      try {
        n = read(fd, buf, 0, want, null);
      } catch (err) {
        if (err && err.code === 'EAGAIN') {
          if (++eagainRetries > MAX_RETRIES) {
            readErr = err;
            break;
          }
          if (sleepBuf === null) sleepBuf = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(sleepBuf, 0, 0, 1);
          continue;
        }
        if (err && err.code === 'EINTR') {
          if (++eintrRetries > MAX_RETRIES) {
            readErr = err;
            break;
          }
          continue;
        }
        readErr = err;
        break;
      }
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        truncated = true;
        break;
      }
      chunks.push(n === buf.length ? buf : buf.subarray(0, n));
    }
  } catch (err) {
    readErr = err;
  }
  if (truncated) return { text: '', truncated: true, readErr: null };
  if (readErr) return { text: '', truncated: false, readErr };
  return { text: Buffer.concat(chunks, total).toString('utf-8'), truncated: false, readErr: null };
}

/**
 * How to run `nb`: NB_BIN, else the package this file ships in, else `nb` on PATH.
 * On Windows, `.cmd`/`.bat` shims are never passed to a shell (CVE-2024-27980); they are
 * mapped to a sibling `agent-notebook` `dist/cli.js` and run with Node, or refused with
 * an error pointing `NB_BIN` at `dist/cli.js`.
 */
function resolveNbCommand({
  platform = process.platform,
  env = process.env,
  here = '',
  cwd = process.cwd(),
  execPath = process.execPath,
  isFile = defaultIsFile,
  isExecutable = defaultIsExecutable,
  readJson = defaultReadJson,
} = {}) {
  const isWin = platform === 'win32';
  const p = isWin ? win32 : posix;
  const pathDelim = isWin ? ';' : ':';
  const isJs = (file) => (isWin ? /\.[cm]?js$/i : /\.[cm]?js$/).test(file);
  const isCmdShim = (file) => /\.(cmd|bat)$/i.test(file);
  const asCommand = (file) => (isJs(file) ? [execPath, file] : [file]);
  const cleanName = (file) => p.basename(file).replace(/[\x00-\x1f\x7f]/g, '?');
  const unmappedMsg = (file) =>
    `Windows shim "${cleanName(file)}" cannot run without a shell and has no sibling agent-notebook dist/cli.js; point NB_BIN at dist/cli.js`;

  const resolveWinCmdShim = (shimPath) => {
    const dir = p.dirname(shimPath);
    const candidates = [
      p.join(dir, 'node_modules', 'agent-notebook', 'dist', 'cli.js'),
      p.join(dir, '..', 'agent-notebook', 'dist', 'cli.js'),
      p.join(dir, '..', 'dist', 'cli.js'),
    ];
    for (const cliJs of candidates) {
      try {
        if (!isFile(cliJs)) continue;
        const pkg = readJson(p.join(p.dirname(cliJs), '..', 'package.json'));
        if (pkg !== null && typeof pkg === 'object' && pkg.name === 'agent-notebook') return cliJs;
      } catch {
        // try next layout
      }
    }
    return null;
  };

  const pathValue = isWin ? (env.PATH || env.Path || '') : (env.PATH ?? '');
  const pathDirs = pathValue.split(pathDelim).filter((d) => p.isAbsolute(d));

  const bin = (env.NB_BIN ?? '').trim();
  if (bin !== '') {
    const hasPathSep = isWin ? /[\\/]|^[A-Za-z]:/.test(bin) : bin.includes('/');
    if (hasPathSep) {
      const full = p.resolve(cwd, bin);
      if (isWin && isCmdShim(full)) {
        if (!isFile(full)) return { cmd: null, error: 'nb could not run (ENOENT)' };
        const cliJs = resolveWinCmdShim(full);
        return cliJs ? { cmd: [execPath, cliJs], error: null } : { cmd: null, error: unmappedMsg(full) };
      }
      return { cmd: asCommand(full), error: null };
    }
    if (!isWin) {
      // Bare NB_BIN on POSIX: search only absolute PATH entries with X_OK, never a relative dir.
      for (const d of pathDirs) {
        const candidate = p.join(d, bin);
        if (!isFile(candidate) || !isExecutable(candidate)) continue;
        return { cmd: asCommand(candidate), error: null };
      }
      return { cmd: null, error: null };
    }
    // Bare NB_BIN on Windows: search only absolute PATH entries, never a shell or relative dir.
    const names = isCmdShim(bin) || /\.(exe|com|[cm]?js)$/i.test(bin) ? [bin] : [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`];
    let unmapped = null;
    for (const d of pathDirs) {
      for (const name of names) {
        const candidate = p.join(d, name);
        if (!isFile(candidate)) continue;
        if (isCmdShim(candidate)) {
          const cliJs = resolveWinCmdShim(candidate);
          if (cliJs) return { cmd: [execPath, cliJs], error: null };
          if (unmapped === null) unmapped = candidate;
          continue;
        }
        return { cmd: asCommand(candidate), error: null };
      }
    }
    if (unmapped !== null) return { cmd: null, error: unmappedMsg(unmapped) };
    return { cmd: null, error: null };
  }

  try {
    const root = p.join(here, '..', '..', '..');
    const pkg = readJson(p.join(root, 'package.json'));
    const cliJs = p.join(root, 'dist', 'cli.js');
    if (pkg !== null && typeof pkg === 'object' && pkg.name === 'agent-notebook' && isFile(cliJs)) {
      return { cmd: [execPath, cliJs], error: null };
    }
  } catch {
    // not inside the installed package (a copied adapter)
  }

  let unmapped = null;
  for (const d of pathDirs) {
    const names = isWin ? ['nb.exe', 'nb.cmd', 'nb.bat'] : ['nb'];
    for (const name of names) {
      const candidate = p.join(d, name);
      if (!isFile(candidate)) continue;
      if (!isWin && !isExecutable(candidate)) continue;
      if (isWin && isCmdShim(candidate)) {
        const cliJs = resolveWinCmdShim(candidate);
        if (cliJs) return { cmd: [execPath, cliJs], error: null };
        if (unmapped === null) unmapped = candidate;
        continue;
      }
      return { cmd: [candidate], error: null };
    }
  }
  if (unmapped !== null) return { cmd: null, error: unmappedMsg(unmapped) };
  return { cmd: null, error: null };
}

/**
 * Whether this file runs from the installed plugin: `CLAUDE_PLUGIN_ROOT` is set and holds this
 * file (the test `nb-hook-entry.cjs` makes, with symlinks resolved). Unlike that file, a root
 * that cannot be resolved counts as "not inside": here being strict only withholds the note.
 */
function insidePlugin() {
  const root = process.env.CLAUDE_PLUGIN_ROOT;
  if (!root) return false;
  try {
    const rel = relative(realpathSync(resolve(root)), realpathSync(dirname(fileURLToPath(import.meta.url))));
    return rel.split(sep)[0] !== '..' && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Whether a `CLAUDE_CONFIG_DIR` value must not be opened: anything that is not an absolute local path by the
 * rules of this system AND by the Windows rules (so a drive-relative `C:foo` is refused on every system), and any
 * value that starts with two slashes of either kind (`\\host`, `//host`, `\/`, `/\`, `\\?\`, `\\.\`, `//?/`) or
 * with one slash and `?` or `.` and a slash (`\?\`, the NT form). Opening a network path on Windows can hand the
 * user's credential to that server. `isAbs` is the system's `isAbsolute`; a test gives the POSIX one.
 */
function configDirRefused(cfg, isAbs = isAbsolute) {
  if (typeof cfg !== 'string' || cfg === '') return true;
  if (/^[\\/]{2}/.test(cfg) || /^[\\/][?.][\\/]/.test(cfg)) return true;
  if (isAbs === win32.isAbsolute) return !/^[A-Za-z]:[\\/]/.test(cfg);
  return !(isAbs(cfg) && win32.isAbsolute(cfg));
}

/**
 * Whether the user's own Claude Code settings file mentions one of the four names of a hook
 * copied by hand (issue #560, D1.1): such a person already has the notebook, so no set-up note.
 * The file is `$CLAUDE_CONFIG_DIR/settings.json` only when that is an absolute local path (one
 * that is relative, or starts with two slashes or two backslashes, a network path, is refused:
 * on Windows opening one can hand the user's credential to that server), else
 * `<home>/.claude/settings.json`. Never `settings.local.json`, a project's or a managed file.
 * Bounded: `lstat`, a regular file of at most 1 MiB, a non-blocking open, one read, a substring
 * test; nothing is parsed, written, printed or passed on. No file is "no": a new user has none.
 * Any other error means `true`, so a failure can only withhold the note, never cause one.
 */
function mentionsCopiedHooks() {
  // The names a hand-copied hook leaves in the settings (inside the function: main() runs before this file's constants are set).
  const names = ['nb-claude-hook', 'nb-session-start', 'nb-retrospective', 'nb-hook-entry'];
  try {
    const cfg = process.env.CLAUDE_CONFIG_DIR;
    let dir;
    if (cfg === undefined || cfg === '') dir = join(homedir(), '.claude');
    else if (configDirRefused(cfg)) return true;
    else dir = cfg;
    const file = join(dir, 'settings.json');
    let st;
    try {
      st = lstatSync(file);
    } catch (e) {
      return !(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR'));
    }
    const MAX = 1024 * 1024;
    if (!st.isFile() || st.size > MAX) return true;
    const fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.size > MAX) return true;
      const buf = Buffer.alloc(fst.size);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, got);
        if (n === 0) break;
        got += n;
      }
      const text = buf.toString('utf-8', 0, got);
      return names.some((name) => text.includes(name));
    } finally {
      closeSync(fd);
    }
  } catch {
    return true;
  }
}

/**
 * Quiet SessionStart smoke alarm for git-backed notebooks: reads only local files
 * (`.git` lockfiles and `.nb-backup.status`), never spawns subprocesses or hits the
 * network, emits nothing when healthy or unconfigured, and returns one calm
 * fixed-template sentence with validated numbers/dates when stuck.
 */
function checkBackupHealth(env = process.env, nowMs = Date.now()) {
  try {
    const rawDir = (env.NB_DIR ?? '').trim();
    let nbDir;
    if (rawDir === '') {
      nbDir = join(homedir(), '.agent-notebook', 'notebooks');
    } else if (rawDir === '~') {
      nbDir = homedir();
    } else if (rawDir.startsWith('~/') || (process.platform === 'win32' && rawDir.startsWith('~\\'))) {
      nbDir = join(homedir(), rawDir.slice(2));
    } else {
      nbDir = isAbsolute(rawDir) ? rawDir : resolve(rawDir);
    }

    // Read a small regular file safely without following symlinks or blocking on FIFOs.
    const readSmallRegular = (file, maxBytes) => {
      let st;
      try {
        st = lstatSync(file);
      } catch {
        return null;
      }
      if (!st.isFile() || st.size > maxBytes) return null;
      const fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const fst = fstatSync(fd);
        if (!fst.isFile() || fst.size > maxBytes) return null;
        const buf = Buffer.alloc(fst.size);
        let got = 0;
        while (got < buf.length) {
          const n = readSync(fd, buf, got, buf.length - got, got);
          if (n === 0) break;
          got += n;
        }
        return buf.toString('utf-8', 0, got);
      } finally {
        closeSync(fd);
      }
    };

    // Resolve .git directory (handles both directory and linked-worktree gitdir: file).
    const dotGit = join(nbDir, '.git');
    let gitSt;
    try {
      gitSt = lstatSync(dotGit);
    } catch {
      return '';
    }
    let gitDir = null;
    if (gitSt.isDirectory()) {
      gitDir = dotGit;
    } else if (gitSt.isFile()) {
      const content = readSmallRegular(dotGit, 4096);
      if (content === null) return '';
      const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
      const m = /^gitdir:\s*(.+?)\s*$/.exec(firstLine);
      if (!m) return '';
      const candidate = isAbsolute(m[1]) ? m[1] : resolve(nbDir, m[1]);
      try {
        if (statSync(candidate).isDirectory()) gitDir = candidate;
      } catch {
        return '';
      }
    } else {
      return '';
    }

    // 1. Check stale git lockfiles (>15 min untouched).
    if (gitDir !== null) {
      const STALE_MS = 15 * 60 * 1000;
      let oldest = null;
      for (const rel of ['index.lock', 'HEAD.lock', 'logs/HEAD.lock']) {
        const lockPath = join(gitDir, ...rel.split('/'));
        let st;
        try {
          st = lstatSync(lockPath);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const ageMs = nowMs - st.mtimeMs;
        if (ageMs > STALE_MS && (oldest === null || ageMs > oldest.ageMs)) {
          oldest = { name: `.git/${rel}`, mins: Math.floor(ageMs / 60000), ageMs };
        }
      }
      if (oldest !== null) {
        return `Backup warning: a leftover lock file (${oldest.name}, untouched for ${oldest.mins} min) may be blocking notebook backups. Verify no git process is running before removing it.\n`;
      }
    }

    // 2. Check .nb-backup.status receipt (strictly validated; never echo raw free text).
    const statusText = readSmallRegular(join(nbDir, '.nb-backup.status'), 1024);
    if (statusText === null) return '';
    const match = /^(\d{4}-\d{2}-\d{2})T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})\tcommit_rc=(-?\d+)\tpush_rc=(-?\d+)\tdirty=(\d+)\r?\n?$/.exec(statusText);
    if (!match) return '';
    const date = match[1];
    const commitRc = Number.parseInt(match[2], 10);
    const pushRc = Number.parseInt(match[3], 10);
    const dirty = Number.parseInt(match[4], 10);
    if (!Number.isFinite(commitRc) || !Number.isFinite(pushRc) || !Number.isFinite(dirty) || dirty < 0) return '';
    if (commitRc !== 0 || pushRc !== 0) {
      const safeLogPath = join(nbDir, '.nb-backup.log').replace(/[\x00-\x1f\x7f]/g, '?');
      const fileWord = dirty === 1 ? 'file' : 'files';
      return `Backup warning: your notebook has not saved changes cleanly (last backup failed on ${date}; ${dirty} unsaved ${fileWord}). Check ${safeLogPath}.\n`;
    }
    return '';
  } catch {
    return '';
  }
}
