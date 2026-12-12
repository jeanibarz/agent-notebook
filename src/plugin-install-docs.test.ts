import { describe, test, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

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
    expect(doc).toContain('(../README.md#claude-code-one-command-beta)');
    expect(read('README.md')).toMatch(/^### Claude Code: one command \(beta\)$/m);
  });

  test('examples/SETUP.md offers the README plugin command, as a beta, before the manual hook steps', () => {
    const setup = read('examples', 'SETUP.md');
    expect(installCommand(setup)).toBe(installCommand(read('README.md')));
    const offer = setup.indexOf('claude plugin install ');
    expect(offer).toBeLessThan(setup.indexOf('## 0. Pick a path'));
    expect(offer).toBeLessThan(setup.indexOf('Merge the `hooks` block'));
    const section = setup.slice(setup.indexOf('## Claude Code: offer the plugin first (beta)'), setup.indexOf('## 0. Pick a path'));
    expect(section).toMatch(/\bbeta\b/);
    expect(section).toMatch(/run it only if they agree/);
    expect(section).toMatch(/settings\.json/);
    expect(section).toMatch(/start a new chat/);
    expect(section).toContain('harness-setup.md#moving-to-the-plugin');
  });
});

/** The body of the ```sh block that contains `needle`; there must be exactly one. */
function shBlock(doc: string, needle: string): string {
  const blocks = [...doc.matchAll(/^ *```sh\n([\s\S]*?)^ *```$/gm)].map((m) => m[1]).filter((b) => b.includes(needle));
  expect(blocks).toHaveLength(1);
  return blocks[0].split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

/** The inherited environment without the host's own NB_* or plugin settings, with `extra` on top. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('NB_') && !k.startsWith('CLAUDE_')) env[k] = v;
  }
  return { ...env, ...extra };
}

describe('examples/SETUP.md with the plugin (#612)', () => {
  const setup = read('examples', 'SETUP.md');
  const pluginSection = setup.slice(setup.indexOf('## Claude Code: offer the plugin first (beta)'), setup.indexOf('## 0. Pick a path'));
  const listCmd = shBlock(pluginSection, 'claude plugin list --json');

  test('the plugin section prints the plugin version and folder from `claude plugin list --json`', () => {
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
    expect(pluginSection).toMatch(/In section 1 step 2, install the npm package at the plugin's version/);
    expect(pluginSection).not.toMatch(/The rest of the guide still applies/);
  });

  test("path B step 6 checks the plugin's own Stop hook, the command hooks.json registers, and it prints the ideas text once", () => {
    const step6 = setup.slice(setup.indexOf('6. Ask for an idea at the end of a task.'), setup.indexOf('7. Hand the curator recipe'));
    expect(step6).not.toMatch(/does not apply/);
    const check = shBlock(step6, 'nb-hook-entry.cjs');
    const stop = JSON.parse(read('plugin', 'hooks', 'hooks.json')).hooks.Stop[0].hooks[0];
    const entry = `"${stop.args[0].replace('${CLAUDE_PLUGIN_ROOT}', '$R')}"`;
    expect(check).toContain(`${stop.command} ${entry} ${stop.args[1]} |`);

    // Run the documented command with this checkout as the plugin folder (it has the same
    // examples/ and dist/ layout as the plugin zip), in a git repository, with a scratch HOME.
    const tmp = mkdtempSync(join(tmpdir(), 'nb-setup-612-'));
    try {
      const home = join(tmp, 'home');
      const repo = join(tmp, 'repo');
      mkdirSync(join(home, '.agent-notebook', 'hooks'), { recursive: true });
      mkdirSync(repo);
      copyFileSync(join(root, 'examples', 'hooks', 'ideas-end-prompt.txt'), join(home, '.agent-notebook', 'hooks', 'ideas-end-prompt.txt'));
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/my-app.git'], { cwd: repo });
      expect(check.split('\n')[0]).toBe('R="<plugin folder>"');
      const script = check.replace('R="<plugin folder>"', 'R="$PLUGIN_ROOT"').replace('T=$(mktemp -d)', 'T="$SENTINEL_DIR"');
      const env = cleanEnv({ HOME: home, PLUGIN_ROOT: root, SENTINEL_DIR: join(tmp, 't'), NB_ENABLED: '1' });
      mkdirSync(join(tmp, 't'));
      const out = execFileSync('bash', ['-c', script], { cwd: repo, env, encoding: 'utf-8' });
      const lines = out.split('\n');
      expect(lines[0]).toBe('');
      expect(lines[1]).toBe('One more check before you stop, on the project acme-my-app (not the notebooks):');
      expect(out).toContain('  NB_SESSION=test-1 nb-ideas add <category>@acme-my-app "<file or command>: <problem> -> <change> (keeps: <behaviour that must keep working>)"');
      expect(out.trimEnd().split('\n').pop()).toBe('Do not read the ideas shelves first.');
      // Asked once per session: the hook itself prints nothing the second time.
      const hookOnly = script.slice(0, script.lastIndexOf(' | node -pe'));
      expect(execFileSync('bash', ['-c', hookOnly], { cwd: repo, env, encoding: 'utf-8' })).toBe('');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
