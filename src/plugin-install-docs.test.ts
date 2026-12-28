import { describe, test, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

// Guards issue #606: once the Claude Code plugin shipped (0.13.0-beta.3), the harness
// setup guide must stop calling it unreleased, and the agent-facing examples/SETUP.md must
// offer it, with the README's exact command, before its hand-copied hook steps.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p: string[]): string => readFileSync(join(root, ...p), 'utf-8');

/** The `claude plugin install ...` line from a document; there must be exactly one. */
function installCommand(doc: string): string {
  const lines = doc.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('claude plugin install '));
  expect(lines).toHaveLength(1);
  return lines[0];
}

describe('plugin install docs (#606)', () => {
  test('docs/harness-setup.md no longer says the plugin is coming or unreleased, and links the README install section', () => {
    const doc = read('docs', 'harness-setup.md');
    expect(doc).not.toMatch(/plugin is coming/i);
    expect(doc).not.toMatch(/not released yet/i);
    expect(doc).not.toMatch(/a plugin later/i);
    expect(doc).toContain('(../README.md#claude-code-one-command)');
    // The heading lost "(beta)" with 0.13.0; the old anchor is kept for links already published.
    expect(read('README.md')).toMatch(/^<a id="claude-code-one-command-beta"><\/a>\n### Claude Code: one command$/m);
    expect(doc).not.toMatch(/as a beta|is a beta|@beta\b/i);
  });

  test('examples/SETUP.md offers the README plugin command before the manual hook steps', () => {
    const setup = read('examples', 'SETUP.md');
    expect(installCommand(setup)).toBe(installCommand(read('README.md')));
    const offer = setup.indexOf('claude plugin install ');
    expect(offer).toBeLessThan(setup.indexOf('## 0. Pick a path'));
    expect(offer).toBeLessThan(setup.indexOf('Merge the `hooks` block'));
    const section = setup.slice(setup.indexOf('## Claude Code: offer the plugin first\n'), setup.indexOf('## 0. Pick a path'));
    expect(section).not.toMatch(/\bbeta\b/);
    expect(section).not.toBe('');
    expect(section).toMatch(/run it only if they agree/);
    expect(section).toMatch(/settings\.json/);
    expect(section).toMatch(/start a new chat/);
    expect(section).toContain('harness-setup.md#moving-to-the-plugin');
  });
});

describe('README copy-paste AI install prompt (#617)', () => {
  test('README offers a copy-paste AI install prompt carrying the exact marketplace command', () => {
    const readme = read('README.md');
    const start = readme.indexOf('### Claude Code: one command\n');
    const end = readme.indexOf('### The `nb` command alone, or another agent');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const section = readme.slice(start, end);
    const blocks = [...section.matchAll(/^```text\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
    expect(blocks).toHaveLength(1);
    const prompt = blocks[0];
    const cmd = installCommand(readme);
    const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(prompt).toMatch(new RegExp(`\`${escaped}\``));
    expect(prompt).toContain('node --version');
    expect(prompt).toMatch(/\b(?:do not|never)\b[\s\S]{0,30}\bsettings file/i);
    expect(prompt).toContain('docs/enterprise.md#claude-code-plugin');
    expect(prompt).toContain('"is agent-notebook working?"');
  });
});

/** The body of the ```sh block that contains `needle`; there must be exactly one. */
function shBlock(doc: string, needle: string): string {
  const blocks = [...doc.matchAll(/^ *```sh\n([\s\S]*?)^ *```$/gm)].map((m) => m[1]).filter((b) => b.includes(needle));
  expect(blocks).toHaveLength(1);
  return blocks[0].split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

/**
 * The inherited environment without the host's own NB_*, plugin or git settings (a GIT_DIR from a
 * git hook, or a url.insteadOf rewrite in the user's config, would change the repository or its name),
 * with `extra` on top.
 */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(NB_|CLAUDE_|GIT_)/.test(k)) env[k] = v;
  }
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra };
}

describe('examples/SETUP.md with the plugin (#612)', () => {
  const setup = read('examples', 'SETUP.md');
  const pluginSection = setup.slice(setup.indexOf('## Claude Code: offer the plugin first\n'), setup.indexOf('## 0. Pick a path'));

  test('the plugin section prints the plugin version and folder from `claude plugin list --json`', () => {
    const listCmd = shBlock(pluginSection, 'claude plugin list --json');
    // The fixture has the fields `claude plugin list --json` prints (id, version, installPath), as
    // scripts/plugin-e2e reads them; a decoy plugin comes first.
    const tail = listCmd.slice(listCmd.indexOf('|') + 1).trim();
    const list = JSON.stringify([
      { id: 'other@x', version: '9.9.9', installPath: '/elsewhere' },
      { id: 'agent-notebook@agent-notebook', version: '0.13.0-beta.3', installPath: '/c/agent-notebook/0.13.0-beta.3' },
    ]);
    expect(execFileSync('sh', ['-c', tail], { input: list, encoding: 'utf-8' })).toBe('0.13.0-beta.3\n/c/agent-notebook/0.13.0-beta.3\n');
    expect(execFileSync('sh', ['-c', tail], { input: '[]', encoding: 'utf-8' })).toBe('not installed\n');
  });

  test('section 1 tells a plugin user to install the plugin version of the npm package and to check it', () => {
    const step2 = setup.slice(setup.indexOf('2. Install the package.'), setup.indexOf('3. Check that the shipped files'));
    expect(shBlock(step2, 'agent-notebook@')).toBe('npm install -g agent-notebook@<version>');
    expect(step2).toMatch(/version printed in step 3 of the plugin section/);
    expect(step2).toMatch(/`nb --version` prints `nb \(agent-notebook\) ` followed by the plugin's version/);
    // The summary of what changes with the plugin points at this step, and no longer says the rest applies as is.
    expect(pluginSection).toMatch(/^3\. Print the plugin's version and folder\./m);
    expect(pluginSection).toMatch(/^- Section 1 step 2: install the npm package at the plugin's version/m);
    expect(pluginSection).not.toMatch(/The rest of the guide still applies/);
  });

  test("path B step 6 checks the plugin's own Stop hook, the command hooks.json registers, and it prints the ideas text once", () => {
    const step6 = setup.slice(setup.indexOf('6. Ask for an idea at the end of a task.'), setup.indexOf('7. Hand the curator recipe'));
    expect(step6).not.toMatch(/does not apply/);
    const check = shBlock(step6, 'nb-hook-entry.cjs');
    // What the test expects is what the guide's Check paragraph promises.
    const project = 'One more check before you stop, on the project acme-my-app (not the notebooks):';
    const addLine = 'NB_SESSION=test-1 nb-ideas add <category>@acme-my-app "<file or command>: <problem> -> <change> (keeps: <behaviour that must keep working>)"';
    const lastLine = 'Do not read the ideas shelves first.';
    for (const text of [project, addLine, lastLine]) expect(step6).toContain(text);
    const stop = JSON.parse(read('plugin', 'hooks', 'hooks.json')).hooks.Stop[0].hooks[0];
    const entry = `"${stop.args[0].replace('${CLAUDE_PLUGIN_ROOT}', '$R')}"`;
    expect(check).toContain(`CLAUDE_PLUGIN_ROOT="$R" ${stop.command} ${entry} ${stop.args[1]} |`);

    // Run the documented command with this checkout as the plugin folder (it has the same
    // examples/ and dist/ layout as the plugin zip), in a git repository, with a scratch HOME.
    // The hook falls back to the `nb` on PATH without a build; this test must run this checkout's.
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true);
    const tmp = mkdtempSync(join(tmpdir(), 'nb-setup-612-'));
    let tDir = '';
    try {
      const home = join(tmp, 'home');
      const repo = join(tmp, 'repo');
      mkdirSync(join(home, '.agent-notebook', 'hooks'), { recursive: true });
      mkdirSync(repo);
      copyFileSync(join(root, 'examples', 'hooks', 'ideas-end-prompt.txt'), join(home, '.agent-notebook', 'hooks', 'ideas-end-prompt.txt'));
      const env = cleanEnv({ HOME: home, PLUGIN_ROOT: root, TMPDIR: tmp, NB_ENABLED: '1' });
      execFileSync('git', ['init', '-q'], { cwd: repo, env });
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/my-app.git'], { cwd: repo, env });
      const tLine = 'T=$(mktemp -d); echo "T=$T" >&2';
      expect(check.split('\n').slice(0, 2)).toEqual(['R="<plugin folder>"', tLine]);
      // The first run is the block as written, with the plugin folder filled in. Where mktemp puts T
      // differs by system (macOS's need not honour TMPDIR), so the folder is removed below wherever it is.
      const script = check.replace('R="<plugin folder>"', 'R="$PLUGIN_ROOT"');
      const first = spawnSync('bash', ['-c', script], { cwd: repo, env, encoding: 'utf-8' });
      expect(first.status).toBe(0);
      tDir = /^T=(.+)$/m.exec(first.stderr)?.[1] ?? '';
      expect(tDir).not.toBe('');
      expect(existsSync(tDir)).toBe(true);
      const out = first.stdout;
      const lines = out.split('\n');
      expect(lines[0]).toBe('');
      expect(lines[1]).toBe(project);
      expect(out).toContain(`  ${addLine}\n`);
      expect(out.trimEnd().split('\n').pop()).toBe(lastLine);
      // Asked once per session: the sentinel is in T, and the hook itself prints nothing the second time.
      expect(existsSync(join(tDir, '.retro-test-1'))).toBe(true);
      // The second run as the Check says: in one shell call, T set to the printed folder, no node filter.
      const rerun = script.replace(tLine, `T="${tDir}"`);
      const again = spawnSync('bash', ['-c', rerun.slice(0, rerun.lastIndexOf(' | node -pe'))], { cwd: repo, env, encoding: 'utf-8' });
      expect(again.status).toBe(0);
      expect(again.stdout).toBe('');
      expect(again.stderr).toBe('');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      if (tDir !== '') rmSync(tDir, { recursive: true, force: true });
    }
  }, 30_000);
});
