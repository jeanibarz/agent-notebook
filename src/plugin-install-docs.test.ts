import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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
