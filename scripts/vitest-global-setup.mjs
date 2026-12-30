// Vitest global setup (issue #420): the suites exec the built `dist/cli.js`, so a
// bare `npx vitest run` after editing `src/` used to test a stale build. This
// rebuilds `dist/` only when it is missing or older than a source file, so a
// current `dist/` (e.g. right after `npm test`'s own `pretest` build) costs nothing.
import { execFileSync } from 'node:child_process';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Collect relative POSIX paths -> mtimeMs for matching files under `dir`.
function collectFiles(dir, include, prefix = '', out = new Map(), visited = new Set()) {
  const realDir = realpathSync(dir);
  if (visited.has(realDir)) return out;
  visited.add(realDir);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(path, include, rel, out, visited);
    else if (entry.isSymbolicLink()) {
      let st;
      try {
        st = statSync(path);
      } catch (err) {
        if (err?.code === 'ENOENT' && !include(entry.name)) continue;
        throw err;
      }
      if (st.isDirectory()) collectFiles(path, include, rel, out, visited);
      else if (st.isFile() && include(entry.name)) out.set(rel, st.mtimeMs);
    } else if (include(entry.name)) out.set(rel, statSync(path).mtimeMs);
  }
  visited.delete(realDir);
  return out;
}

// True when `dist/` is missing outputs, contains outputs for deleted sources, or has any
// compiled file older than or equal in mtime to its corresponding source under `src/`.
export function isDistStale(rootDir = root) {
  const srcDir = join(rootDir, 'src');
  const distDir = join(rootDir, 'dist');
  let distCliMtime;
  try {
    distCliMtime = statSync(join(distDir, 'cli.js')).mtimeMs;
  } catch {
    return true;
  }
  let srcFiles;
  let distJs;
  try {
    srcFiles = collectFiles(srcDir, (name) => !name.endsWith('.test.ts') && !name.endsWith('.d.ts'));
    distJs = collectFiles(distDir, (name) => name.endsWith('.js'));
  } catch {
    return true;
  }
  const expectedJs = new Set();
  for (const [rel, srcMtime] of srcFiles) {
    if (rel.endsWith('.ts')) {
      const jsRel = rel.slice(0, -3) + '.js';
      expectedJs.add(jsRel);
      const outMtime = distJs.get(jsRel);
      if (outMtime === undefined || srcMtime >= outMtime) return true;
    } else if (srcMtime >= distCliMtime) {
      return true;
    }
  }
  for (const jsRel of distJs.keys()) {
    if (!expectedJs.has(jsRel)) return true;
  }
  return false;
}

// Issue #481: delete every inherited `GIT_*` and `NB_*` variable from `env`.
// Git exports `GIT_DIR` (and friends) to hooks, so `npm test` run from a
// pre-commit/pre-push hook used to make the fixtures' `git init`/`config`/
// `commit` act on the caller's repository; an ambient `NB_*` tunable changed
// the notebook under test the same way. Tests that need one of these set it
// themselves, after this runs. Returns the removed names, for the test.
export function scrubInheritedEnv(env = process.env) {
  const removed = Object.keys(env).filter((k) => k.startsWith('GIT_') || k.startsWith('NB_'));
  for (const k of removed) delete env[k];
  return removed;
}

// Issue #514: `nb enabled` and `nb config` read `git config nb.enabled`, and the
// example hooks call `nb enabled`, so a developer's own `git config --global
// nb.enabled false` (the per-repository recipe in docs/harness-setup.md) would flip what those suites
// see. Point git at an empty global config and skip the system one, after the
// scrub above removed any inherited GIT_*. Tests that need a git setting set it
// in their own fixture repository, which still applies.
export function isolateGitConfig(env = process.env) {
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_CONFIG_NOSYSTEM = '1';
}

export default function setup() {
  scrubInheritedEnv();
  isolateGitConfig();
  if (!isDistStale()) return;
  console.log('dist/ is missing, stale, or has orphaned outputs; running `npm run build` first');
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}
