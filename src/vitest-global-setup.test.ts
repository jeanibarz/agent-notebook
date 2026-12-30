import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, readFileSync, symlinkSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDistStale, isolateGitConfig, scrubInheritedEnv } from '../scripts/vitest-global-setup.mjs';

// Issue #420: bare `npx vitest run` must not test a stale `dist/`. The global
// setup rebuilds only when dist/cli.js is missing or older than a src/ file.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

let root: string;
const touch = (rel: string, secondsAgo: number) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '');
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(p, t, t);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nb-dist-stale-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('isDistStale', () => {
  test('stale when dist/cli.js is missing', () => {
    touch('src/cli.ts', 10);
    expect(isDistStale(root)).toBe(true);
  });

  test('stale when a src file (also nested) is newer than dist/cli.js', () => {
    touch('dist/cli.js', 100);
    touch('src/cli.ts', 200);
    touch('src/lib/deep.ts', 5);
    expect(isDistStale(root)).toBe(true);
  });

  test('current when every compiled output is newer than its src file', () => {
    touch('src/cli.ts', 200);
    touch('src/lib/deep.ts', 150);
    touch('dist/cli.js', 100);
    touch('dist/lib/deep.js', 100);
    expect(isDistStale(root)).toBe(false);
  });

  test('stale when src and dist share the exact same mtime (#663)', () => {
    const now = Date.now() - 5000;
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'src/cli.ts'), '');
    writeFileSync(join(root, 'dist/cli.js'), '');
    utimesSync(join(root, 'src/cli.ts'), now / 1000, now / 1000);
    utimesSync(join(root, 'dist/cli.js'), now / 1000, now / 1000);
    expect(isDistStale(root)).toBe(true);
  });

  test('stale when a non-cli.js output is missing or a deleted source leaves an orphan js (#663)', () => {
    touch('src/cli.ts', 200);
    touch('src/lib/deep.ts', 200);
    touch('dist/cli.js', 100);
    expect(isDistStale(root)).toBe(true);

    touch('dist/lib/deep.js', 100);
    expect(isDistStale(root)).toBe(false);

    touch('dist/removed.js', 100);
    expect(isDistStale(root)).toBe(true);
  });

  test('package.json build script cleans dist/ before tsc so orphaned outputs do not persist (#669)', () => {
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { scripts: { build: string } };
    expect(pkg.scripts.build).toMatch(/rmSync\(['"]dist['"]/);
    expect(pkg.scripts.build.indexOf('rmSync')).toBeLessThan(pkg.scripts.build.indexOf('tsc'));
  });

  test('editing only a *.test.ts file does not make dist stale (tsc excludes tests)', () => {
    touch('src/cli.ts', 200);
    touch('dist/cli.js', 100);
    touch('src/cli.test.ts', 1);
    expect(isDistStale(root)).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('handles symlinked directories and cycles under src/ (#689)', () => {
    touch('src/cli.ts', 200);
    touch('dist/cli.js', 100);
    const emptyTarget = join(root, 'ext-empty');
    mkdirSync(emptyTarget);
    symlinkSync(emptyTarget, join(root, 'src', 'sub'));
    expect(isDistStale(root)).toBe(false);

    const extSrc = join(root, 'ext-src');
    mkdirSync(extSrc);
    const extFile = join(extSrc, 'extra.ts');
    writeFileSync(extFile, '');
    const old = new Date(Date.now() - 200_000);
    utimesSync(extFile, old, old);
    symlinkSync(extSrc, join(root, 'src', 'linked'));
    expect(isDistStale(root)).toBe(true); // missing dist/linked/extra.js
    touch('dist/linked/extra.js', 100);
    expect(isDistStale(root)).toBe(false);

    // Cycle back to src/ must terminate without ELOOP or infinite recursion.
    symlinkSync(join(root, 'src'), join(root, 'src', 'loop'));
    expect(isDistStale(root)).toBe(false);

    // Dangling symlink on an excluded file (*.test.ts / *.d.ts) must not mark dist stale (#714).
    symlinkSync(join(root, 'does-not-exist.ts'), join(root, 'src', 'broken.test.ts'));
    expect(isDistStale(root)).toBe(false);
  });
});

describe('vitest config wiring', () => {
  test('the root config registers the global setup', () => {
    const cfg = readFileSync(join(repo, 'vitest.config.ts'), 'utf8');
    expect(cfg).toMatch(/globalSetup:\s*\[?\s*['"]\.\/scripts\/vitest-global-setup\.mjs['"]/);
  });

  test('the fast config registers it too (npm run test:fast is a bare vitest call)', () => {
    const cfg = readFileSync(join(repo, 'vitest.fast.config.ts'), 'utf8');
    expect(cfg).toMatch(/globalSetup/);
  });
});

// Issue #481: the global setup deletes inherited GIT_* and NB_* variables before
// any worker starts, so a hook's GIT_DIR or an ambient NB_MAX_LINES cannot reach
// the fixtures. The end-to-end decoy check lives in test-env-scrub.test.ts.
describe('scrubInheritedEnv', () => {
  test('removes every GIT_* and NB_* variable and keeps the rest', () => {
    const env: NodeJS.ProcessEnv = {
      GIT_DIR: '/x/.git',
      GIT_WORK_TREE: '/x',
      GIT_INDEX_FILE: '/x/.git/index',
      GIT_CONFIG_GLOBAL: '/x/gitconfig',
      NB_DIR: '/nb',
      NB_MAX_LINES: '3',
      PATH: '/bin',
      HOME: '/home/u',
      MY_GIT_DIR: 'kept',
      NBX: 'kept',
      git_dir: 'kept',
    };
    expect(scrubInheritedEnv(env).sort()).toEqual(
      ['GIT_CONFIG_GLOBAL', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'NB_DIR', 'NB_MAX_LINES'],
    );
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/u', MY_GIT_DIR: 'kept', NBX: 'kept', git_dir: 'kept' });
  });

  test('the default export scrubs process.env before the dist check', () => {
    const src = readFileSync(join(repo, 'scripts', 'vitest-global-setup.mjs'), 'utf8');
    const body = src.slice(src.indexOf('export default function setup'));
    expect(body.indexOf('scrubInheritedEnv()')).toBeGreaterThan(-1);
    expect(body.indexOf('scrubInheritedEnv()')).toBeLessThan(body.indexOf('isDistStale()'));
  });
});

// Issue #514: the suites must not see the developer's own `git config --global
// nb.enabled`, so the setup points git at an empty global config.
describe('isolateGitConfig', () => {
  test('points git at an empty global config and skips the system one', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin' };
    isolateGitConfig(env);
    expect(env).toEqual({ PATH: '/bin', GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' });
  });

  test('the default export isolates git config after the scrub', () => {
    const src = readFileSync(join(repo, 'scripts', 'vitest-global-setup.mjs'), 'utf8');
    const body = src.slice(src.indexOf('export default function setup'));
    expect(body.indexOf('isolateGitConfig()')).toBeGreaterThan(body.indexOf('scrubInheritedEnv()'));
  });

  test('a test worker reads no global git config', () => {
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(devNull);
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('1');
  });
});
