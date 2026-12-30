import { describe, test, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as root from './index.js';
import * as notebook from './notebook.js';
import * as usage from './usage.js';
import * as stats from './stats.js';
// Compile-time pin of the 38 TYPE names the package root published before
// issue #478 split notebook.ts. Object.keys cannot see types, so the golden
// test in package-exports.test.ts covers only runtime names; dropping a type
// from src/index.ts fails `npm run typecheck` here instead.
import type {
  AddResult,
  Anomaly,
  CommandStat,
  ConflictShelf,
  DescribeResult,
  DiagnosticSignal,
  EngagementDiagnosis,
  Entry,
  ErrorCause,
  ErrorClass,
  IntTunable,
  ListOptions,
  MergeResult,
  MoveResult,
  NotebookListing,
  NotebookStat,
  NotebookSummary,
  NotebookTotals,
  RateTunable,
  ResolvedInt,
  SearchGroup,
  SearchHit,
  SearchOptions,
  SearchResult,
  ShelfContents,
  ShowEntry,
  ShowResult,
  SkippedShelf,
  SplitResult,
  StaleEntry,
  StaleResult,
  StatsReport,
  SurfacingMetrics,
  TunableStatus,
  UsageMeta,
  UsageRow,
  VoteManyItem,
  VoteResult,
} from './index.js';

// Guards the module layout of issue #478: notebook.ts is the mechanism,
// usage.ts and stats.ts are the self-monitoring layer on top of it, and
// index.ts is the package root that re-exports all three.
const srcDir = dirname(fileURLToPath(import.meta.url));

/** Relative imports of each non-test src/*.ts file, as module basenames (`./usage.js` -> `usage`). */
function importGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f.endsWith('.d.ts')) continue;
    const text = readFileSync(join(srcDir, f), 'utf-8');
    // Static `import … from` / `export … from`, bare side-effect `import './x.js'`,
    // and dynamic `import('./x.js')`: any of them makes x a load-time dependency.
    const deps = [
      ...text.matchAll(/^(?:import|export)\b[^;]*?\bfrom '\.\/([\w-]+)\.js'/gm),
      ...text.matchAll(/^import '\.\/([\w-]+)\.js'/gm),
      ...text.matchAll(/\bimport\(\s*'\.\/([\w-]+)\.js'\s*\)/g),
    ].map((m) => m[1]);
    graph.set(f.replace(/\.ts$/, ''), [...new Set(deps)]);
  }
  return graph;
}

/** Internals exported by a module for the other src modules, deliberately NOT on the package root. */
const INTERNAL = ['preserveMode', 'skipUnreadable', 'readNbJson', 'readShelfFile', 'setCallMaxChars', 'resolveIntTunableStatus', 'setCallNoCreateDir', 'setCallLockCheck', 'withCallContext', 'setLockTestHook', 'appendUsage', 'acquireLock', 'releaseLock', 'tryAcquireLock', 'usageFileState', 'usageByteBudget', 'usageTooLargeBytes', 'usagePrevFile', 'usageNotice', 'setUsageTestHook', 'stripLineControls', 'stripTrailingCr', 'parseUsageWithMeta']; // readNbJson..resolveIntTunableStatus: RFC 0530's call-scoped .nb.json override; readShelfFile: issue #626; setCallNoCreateDir: issue #548; withCallContext: issue #655; setLockTestHook, appendUsage, acquireLock, releaseLock: issue #551; tryAcquireLock..setUsageTestHook: issue #576; stripLineControls: issue #627; stripTrailingCr: issue #703; parseUsageWithMeta: issue #707

describe('module boundaries (issue #478)', () => {
  test('src/*.ts has no import cycle', () => {
    const graph = importGraph();
    // Sanity: the parser sees the edges this layout relies on.
    expect(graph.get('stats')).toEqual(expect.arrayContaining(['notebook', 'usage']));
    expect(graph.get('index')).toEqual(expect.arrayContaining(['notebook', 'usage', 'stats']));
    const state = new Map<string, 'visiting' | 'done'>();
    const cycles: string[] = [];
    const visit = (n: string, path: string[]): void => {
      if (state.get(n) === 'done') return;
      if (state.get(n) === 'visiting') {
        cycles.push([...path.slice(path.indexOf(n)), n].join(' -> '));
        return;
      }
      state.set(n, 'visiting');
      for (const d of graph.get(n) ?? []) visit(d, [...path, n]);
      state.set(n, 'done');
    };
    for (const n of graph.keys()) visit(n, []);
    expect(cycles).toEqual([]);
  });

  test('the mechanism does not depend on the monitoring layer, and nothing in src imports the root', () => {
    const graph = importGraph();
    expect(graph.has('notebook')).toBe(true);
    expect(graph.get('notebook')).toEqual([]);
    expect(graph.get('usage')).toEqual(['notebook']);
    for (const [mod, deps] of graph) {
      if (mod !== 'index') expect(deps, `${mod}.ts imports the package root`).not.toContain('index');
    }
  });

  // Issue #493 moved the CLI's non-dispatch code out of cli.ts; RFC decompose-cli-dispatcher
  // P3 splits the command handlers below cli.ts as well. Each helper module sits below the
  // dispatcher: cli.ts imports the handlers, never the reverse.
  test('the CLI helper modules sit below cli.ts, and nothing in src imports cli (issue #493)', () => {
    const graph = importGraph();
    expect(graph.get('cli-entries')?.slice().sort()).toEqual(expect.arrayContaining(['render', 'suggest']));
    expect(graph.get('cli-query')?.slice().sort()).toEqual(expect.arrayContaining(['enabled', 'render', 'suggest']));
    expect(graph.get('cli-inspect')?.slice().sort()).toEqual(expect.arrayContaining(['config-report', 'enabled']));
    expect(graph.get('cli-session')?.slice().sort()).toEqual(expect.arrayContaining(['enabled', 'render']));
    expect(graph.get('cli')).toEqual(expect.arrayContaining(['cli-args', 'cli-entries', 'cli-help', 'cli-inspect', 'cli-query', 'cli-session', 'commands']));
    expect(graph.get('suggest')).toEqual([]);
    expect(graph.get('enabled')).toEqual(['git']);
    expect(graph.get('config-report')?.slice().sort()).toEqual(['enabled', 'messages', 'notebook', 'stats', 'suggest']);
    expect(graph.get('render')?.slice().sort()).toEqual(['notebook', 'stats']);
    for (const [mod, deps] of graph) {
      expect(deps, `${mod}.ts imports the CLI entry point`).not.toContain('cli');
    }
  });

  // Decompose cli.ts (P1): commands.ts is a pure zero-import leaf; cli-args.ts
  // and cli-help.ts sit strictly below cli.ts and never import cli or index.
  test('commands, cli-args, and cli-help have exact pinned imports and commands is pure (RFC decompose-cli-dispatcher P1)', () => {
    const graph = importGraph();
    expect(graph.get('commands')).toEqual([]);
    const pure = readFileSync(join(srcDir, 'commands.ts'), 'utf-8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(/^import\b/m.test(pure)).toBe(false);
    expect(/\bimport\(|\brequire\(|Date\.now|new Date\(|process\./.test(pure)).toBe(false);
    expect(graph.get('cli-args')?.slice().sort()).toEqual(['commands', 'notebook', 'suggest']);
    expect(graph.get('cli-help')?.slice().sort()).toEqual(['cli-args', 'commands', 'notebook']);
    for (const mod of ['commands', 'cli-args', 'cli-help']) {
      expect(graph.get(mod), `${mod}.ts imports cli`).not.toContain('cli');
      expect(graph.get(mod), `${mod}.ts imports index`).not.toContain('index');
    }
  });

  // Decompose cli.ts (P2–P3): cli-session.ts holds place/layout/first-start and
  // project/enabled/loop session handlers; cli-entries, cli-query, and cli-inspect
  // hold the remaining command handlers strictly below cli.ts.
  test('cli-session has exact pinned imports and never imports cli or index (RFC decompose-cli-dispatcher P2)', () => {
    const graph = importGraph();
    expect(graph.get('cli-session')?.slice().sort()).toEqual([
      'cli-args',
      'enabled',
      'layout',
      'layout-io',
      'loop',
      'notebook',
      'place',
      'place-ops',
      'project',
      'render',
      'usage',
    ]);
    expect(graph.get('cli-session')).not.toContain('cli');
    expect(graph.get('cli-session')).not.toContain('index');
    expect(graph.get('cli')).toEqual(expect.arrayContaining(['cli-session']));
  });

  test('cli-entries, cli-query, and cli-inspect have exact pinned imports and cli.ts fan-out <= 10 (RFC decompose-cli-dispatcher P3)', () => {
    const graph = importGraph();
    expect(graph.get('cli-entries')?.slice().sort()).toEqual([
      'cli-args',
      'notebook',
      'render',
      'suggest',
      'usage',
    ]);
    expect(graph.get('cli-query')?.slice().sort()).toEqual([
      'cli-args',
      'doctor',
      'enabled',
      'notebook',
      'render',
      'stats',
      'suggest',
      'usage',
    ]);
    expect(graph.get('cli-inspect')?.slice().sort()).toEqual([
      'config-report',
      'enabled',
      'layout',
      'loop',
      'notebook',
      'place',
      'project',
      'status',
      'status-facts',
    ]);
    for (const forbidden of ['cli-session', 'cli-args', 'usage', 'place-ops', 'layout-io']) {
      expect(graph.get('cli-inspect'), `cli-inspect.ts imports ${forbidden}`).not.toContain(forbidden);
    }
    for (const mod of ['cli-entries', 'cli-query', 'cli-inspect']) {
      expect(graph.get(mod), `${mod}.ts imports cli`).not.toContain('cli');
      expect(graph.get(mod), `${mod}.ts imports index`).not.toContain('index');
    }
    expect(graph.get('cli')?.slice().sort()).toEqual([
      'cli-args',
      'cli-entries',
      'cli-help',
      'cli-inspect',
      'cli-query',
      'cli-session',
      'commands',
      'notebook',
      'place',
      'usage',
    ]);
    expect(graph.get('cli')!.length).toBeLessThanOrEqual(10);
  });

  // Issue #538: the agent-facing loop (`nb brief`, `nb retro`) and its text sit below cli.ts.
  // The mechanism never learns about them, and only the CLI session/inspect handlers reach them.
  test('the agent-facing loop modules sit below cli.ts and the mechanism never imports them (issue #538)', () => {
    const graph = importGraph();
    expect(graph.get('agent-text')).toEqual([]);
    expect(graph.get('loop')?.slice().sort()).toEqual(['agent-text', 'enabled', 'messages', 'notebook', 'project', 'render']);
    expect(graph.get('cli-inspect')).toEqual(expect.arrayContaining(['loop']));
    expect(graph.get('cli-session')).toEqual(expect.arrayContaining(['loop']));
    expect(graph.get('notebook')).toEqual([]);
    for (const [mod, deps] of graph) {
      if (mod !== 'cli-inspect' && mod !== 'cli-session') expect(deps, `${mod}.ts imports loop`).not.toContain('loop');
      if (mod !== 'loop') expect(deps, `${mod}.ts imports agent-text`).not.toContain('agent-text');
    }
  });

  // Issue #540: one module starts processes, and the project name sits below it.
  test('only git.ts starts a process, and the project name depends on nothing but it (issue #540)', () => {
    const graph = importGraph();
    expect(graph.get('git')).toEqual([]);
    expect(graph.get('project')).toEqual(['git']);
    for (const f of readdirSync(srcDir)) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'git.ts') continue;
      const text = readFileSync(join(srcDir, f), 'utf-8');
      expect(/from 'node:child_process'/.test(text), `${f} imports node:child_process`).toBe(false);
    }
  });

  // Issue #548: where a call's lessons live is decided by one module, on top of the
  // project name and the mechanism; only the CLI and its session/inspect handlers reach it,
  // and only cli-session and layout-io reach place-ops.
  test('the place resolver sits on the project name and the mechanism, below cli.ts (issue #548)', () => {
    const graph = importGraph();
    expect(graph.get('place')?.slice().sort()).toEqual(['notebook', 'project']);
    expect(graph.get('place-ops')).toEqual(['notebook']);
    expect(graph.get('cli-session')).toEqual(expect.arrayContaining(['place-ops']));
    expect(graph.get('cli')).toEqual(expect.arrayContaining(['place']));
    expect(graph.get('cli-inspect')).toEqual(expect.arrayContaining(['place']));
    expect(graph.get('cli-session')).toEqual(expect.arrayContaining(['place']));
    for (const [mod, deps] of graph) {
      if (mod !== 'cli' && mod !== 'cli-inspect' && mod !== 'cli-session') expect(deps, `${mod}.ts imports place`).not.toContain('place');
      if (mod !== 'cli-session' && mod !== 'layout-io') expect(deps, `${mod}.ts imports place-ops`).not.toContain('place-ops');
    }
  });

  // Issue #539: the user's message files. The module reads a folder and takes plain values (the home
  // folder, a project name): it never runs git, never writes, and knows no project or place module,
  // so the rules about who selects a file stay in the commands that call it.
  test('the message-file module imports only the standard library and the mechanism, and only loop, config-report and status-facts import it (issue #539)', () => {
    const graph = importGraph();
    expect(graph.get('messages')).toEqual(['notebook']);
    const text = readFileSync(join(srcDir, 'messages.ts'), 'utf-8');
    const external = [...text.matchAll(/^import\b[^;]*?\bfrom '([^']+)'/gm)].map((m) => m[1]).filter((m) => !m!.startsWith('./'));
    expect(new Set(external)).toEqual(new Set(['node:fs', 'node:path']));
    expect(/from 'node:child_process'|\bimport\(/.test(text)).toBe(false);
    expect(/\b(writeFileSync|appendFileSync|mkdirSync|renameSync|unlinkSync|rmSync|copyFileSync|openSync\([^)]*['"]w)/.test(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))).toBe(false);
    for (const [mod, deps] of graph) {
      if (mod !== 'loop' && mod !== 'config-report' && mod !== 'status-facts') expect(deps, `${mod}.ts imports messages`).not.toContain('messages');
    }
    expect(graph.get('cli')).not.toContain('messages');
  });

  // Issue #558: `nb status` is two modules. The decisions and the text are pure: no import at all, so no
  // read, no process and no clock. The reads sit in one module, on the mechanism and the helpers it needs,
  // and only the CLI reaches either.
  test('the status decisions import nothing and the status reads import a fixed list, below cli.ts (issue #558, NFR-MAINT-001)', () => {
    const graph = importGraph();
    expect(graph.get('status')).toEqual([]);
    const pure = readFileSync(join(srcDir, 'status.ts'), 'utf-8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(/^import\b/m.test(pure)).toBe(false);
    expect(/\bimport\(|\brequire\(|Date\.now|new Date\(\)|process\./.test(pure)).toBe(false);
    expect(graph.get('status-facts')?.slice().sort()).toEqual(['commands', 'enabled', 'messages', 'notebook', 'project', 'status', 'usage']);
    const facts = readFileSync(join(srcDir, 'status-facts.ts'), 'utf-8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    const external = [...facts.matchAll(/^import\b[^;]*?\bfrom '([^']+)'/gm)].map((m) => m[1]).filter((m) => !m!.startsWith('./'));
    expect(new Set(external)).toEqual(new Set(['node:fs', 'node:os', 'node:url']));
    expect(/from 'node:child_process'|\bimport\(/.test(facts)).toBe(false);
    expect(/\b(writeFileSync|appendFileSync|mkdirSync|renameSync|unlinkSync|rmSync|copyFileSync|writeSync)\b/.test(facts)).toBe(false);
    // An open is allowed only read-only and non-blocking (the bounded release-date read).
    const opens = [...facts.matchAll(/\bopenSync\(([^;]*)\);/g)].map((m) => m[1]!);
    for (const o of opens) expect(o, 'openSync in status-facts.ts').toMatch(/O_RDONLY \| \(fsConstants\.O_NONBLOCK \?\? 0\)\)?$/);
    expect(graph.get('cli-inspect')).toEqual(expect.arrayContaining(['status', 'status-facts']));
    for (const [mod, deps] of graph) {
      if (mod !== 'cli-inspect' && mod !== 'status-facts') expect(deps, `${mod}.ts imports status`).not.toContain('status');
      if (mod !== 'cli-inspect') expect(deps, `${mod}.ts imports status-facts`).not.toContain('status-facts');
    }
  });

  // Issue #560: the answer to "where should notes be kept?" is two modules. The grammar and the
  // sentences are pure (no import, no read, no clock, no process). The reads and writes sit in one
  // module on that grammar and on the folder check of the place commands, and only the CLI reaches
  // either. Moving shelves (place-ops) and the project name (project) never learn about the answer.
  test('the layout grammar imports nothing, its io module imports a fixed list, only cli imports either (issue #560, NFR-MAINT-001)', () => {
    const graph = importGraph();
    expect(graph.get('layout')).toEqual([]);
    const pure = readFileSync(join(srcDir, 'layout.ts'), 'utf-8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(/^import\b/m.test(pure)).toBe(false);
    expect(/\bimport\(|\brequire\(|Date\.now|new Date\(\)|process\./.test(pure)).toBe(false);
    expect(graph.get('layout-io')?.slice().sort()).toEqual(['layout', 'place-ops']);
    const io = readFileSync(join(srcDir, 'layout-io.ts'), 'utf-8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    const external = [...io.matchAll(/^import\b[^;]*?\bfrom '([^']+)'/gm)].map((m) => m[1]).filter((m) => !m!.startsWith('./'));
    expect(new Set(external)).toEqual(new Set(['node:fs', 'node:crypto', 'node:path']));
    expect(/from 'node:child_process'|\bimport\(/.test(io)).toBe(false);
    expect(graph.get('cli-inspect')).toEqual(expect.arrayContaining(['layout']));
    expect(graph.get('cli-session')).toEqual(expect.arrayContaining(['layout', 'layout-io']));
    expect(graph.get('place-ops')).toEqual(['notebook']);
    expect(graph.get('project')).toEqual(['git']);
    for (const [mod, deps] of graph) {
      if (mod !== 'cli-inspect' && mod !== 'cli-session' && mod !== 'layout-io') expect(deps, `${mod}.ts imports layout`).not.toContain('layout');
      if (mod !== 'cli-session') expect(deps, `${mod}.ts imports layout-io`).not.toContain('layout-io');
    }
  });

  // Issue #560, D6: the question is asked by the assistant, in words the note gives; nothing in src/ names a
  // harness's question tool or the plugin's options form (a cloned repository could answer that form, R2).
  test('src/ never names the question tool, the options form or its variables (issue #560, NFR-MAINT-001)', () => {
    for (const f of readdirSync(srcDir)) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
      const text = readFileSync(join(srcDir, f), 'utf-8');
      for (const term of ['AskUserQuestion', 'userConfig', 'CLAUDE_PLUGIN_OPTION']) {
        expect(text.includes(term), `${f} mentions ${term}`).toBe(false);
      }
    }
  });

  test('loop.ts gets the set-up note as a value: its imports are the same fixed list, and only cli reaches layout-io for it (issue #560)', () => {
    const graph = importGraph();
    expect(graph.get('loop')?.slice().sort()).toEqual(['agent-text', 'enabled', 'messages', 'notebook', 'project', 'render']);
    expect(graph.get('layout-io')?.slice().sort()).toEqual(['layout', 'place-ops']);
    expect(graph.get('cli-session')).toEqual(expect.arrayContaining(['layout-io', 'loop']));
  });

  test('no source module speaks a harness hook format (issue #538)', () => {
    // The core stays harness-blind: the Claude Code reply and payload fields live
    // in the adapter under examples/, never in src/.
    for (const f of readdirSync(srcDir)) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
      const text = readFileSync(join(srcDir, f), 'utf-8');
      for (const term of ['hookSpecificOutput', 'stop_hook_active', 'additionalContext', 'hook_event_name', 'background_tasks', 'CLAUDE_PLUGIN_ROOT']) {
        expect(text.includes(term), `${f} mentions ${term}`).toBe(false);
      }
    }
  });

  // Issue #559: src/ and dist/ know no harness. The files that do are listed here; everything
  // else under examples/ is optional, copied or registered by hand, and runs in neither the
  // package nor the plugin. Neither group runs inside an `nb` call (DP-6).
  test('src/*.ts imports nothing from outside src/ (issue #559)', () => {
    for (const f of readdirSync(srcDir)) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
      const text = readFileSync(join(srcDir, f), 'utf-8');
      const outside = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.\.\/[^'"]*)['"]/g)].map((m) => m[1]);
      expect(outside, `${f} imports a path above src/`).toEqual([]);
    }
  });

  test('the supported harness files are exactly these (issue #559)', () => {
    const repo = join(srcDir, '..');
    const files = (dir: string, prefix = ''): string[] =>
      readdirSync(join(repo, dir)).flatMap((n) => (statSync(join(repo, dir, n)).isDirectory() ? files(`${dir}/${n}`, `${prefix}${n}/`) : [`${prefix}${n}`]));
    expect(files('plugin').sort()).toEqual(['.claude-plugin/plugin.json', 'bin/nb', 'hooks/hooks.json', 'skills/agent-notebook/SKILL.md']);
    for (const f of ['nb-claude-hook.mjs', 'nb-hook-entry.cjs']) expect(existsSync(join(repo, 'examples', 'hooks', 'claude-code', f)), f).toBe(true);
  });

  test('the root re-exports every module export except the named internals', () => {
    // index.ts lists notebook.ts names explicitly (so the internals stay off the
    // root). This catches the other direction: a new public export in a module
    // that was never added to the root, or an internal that reached it.
    const all = new Set([...Object.keys(notebook), ...Object.keys(usage), ...Object.keys(stats)]);
    for (const n of INTERNAL) expect(all.has(n), `${n} is no longer exported; drop it from INTERNAL`).toBe(true);
    const expected = [...all].filter((n) => !INTERNAL.includes(n)).sort();
    expect(Object.keys(root).sort()).toEqual(expected);
  });
});
