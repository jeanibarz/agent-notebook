import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_COMMANDS } from './commands.js';

// Regression tests for bash completion edge cases (issue #662) kept separate
// from src/cli.test.ts so concurrent edits do not collide.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(root, 'dist', 'cli.js');
const SHIPPED_BASH = join(root, 'examples', 'completion', 'nb.bash');

const hasBash = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;
const testBash = hasBash ? test : test.skip;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nb-cli-completion-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runBash(snippet: string): string {
  const script = readFileSync(SHIPPED_BASH, 'utf-8');
  const harness = [
    `nb() { node ${JSON.stringify(CLI)} "$@"; }`,
    script,
    snippet,
  ].join('\n');
  return execFileSync('bash', ['-c', harness], {
    env: { ...process.env, NB_DIR: dir },
    encoding: 'utf-8',
  });
}

describe('bash completion @-splitting and ambient IFS (issue #662)', () => {
  test('shipped examples/completion/nb.bash matches `nb completion bash`', () => {
    const emitted = execFileSync(process.execPath, [CLI, 'completion', 'bash'], { encoding: 'utf-8' });
    expect(readFileSync(SHIPPED_BASH, 'utf-8')).toBe(emitted);
  });

  testBash('completes shelf@project candidates when COMP_WORDBREAKS contains @', () => {
    execFileSync(process.execPath, [CLI, 'add', 'review.tests@my-repo', 'lesson 1'], { env: { ...process.env, NB_DIR: dir } });
    execFileSync(process.execPath, [CLI, 'add', 'review.tests@main', 'lesson 2'], { env: { ...process.env, NB_DIR: dir } });
    execFileSync(process.execPath, [CLI, 'add', 'other', 'lesson 3'], { env: { ...process.env, NB_DIR: dir } });

    const out = runBash([
      'COMP_WORDBREAKS="\\"\\\'@><=;|&(:"',
      'COMP_WORDS=(nb show "review.tests" "@" "m"); COMP_CWORD=4; _nb_complete; printf "split=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@"); COMP_CWORD=3; _nb_complete; printf "at=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@" ""); COMP_CWORD=4; _nb_complete; printf "empty=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb move "review.tests" "@" "my-repo" "o"); COMP_CWORD=5; _nb_complete; printf "move2=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb move "other" "review.tests" "@" "m"); COMP_CWORD=5; _nb_complete; printf "move3=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@" "my-repo" "extra"); COMP_CWORD=5; _nb_complete; printf "extra=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDBREAKS="\\"\\\'><=;|&(:"',
      'COMP_WORDS=(nb show "review.tests@m"); COMP_CWORD=2; _nb_complete; printf "unsplit=%s\\n" "${COMPREPLY[*]}"',
    ].join('\n'));

    const lines = Object.fromEntries(out.trimEnd().split('\n').map((l) => {
      const idx = l.indexOf('=');
      return [l.slice(0, idx), l.slice(idx + 1)];
    }));
    expect(lines.split.split(/\s+/).filter(Boolean).sort()).toEqual(['main', 'my-repo']);
    expect(lines.at.split(/\s+/).filter(Boolean).sort()).toEqual(['@main', '@my-repo']);
    expect(lines.empty.split(/\s+/).filter(Boolean).sort()).toEqual(['main', 'my-repo']);
    expect(lines.move2).toBe('other');
    expect(lines.move3.split(/\s+/).filter(Boolean).sort()).toEqual(['main', 'my-repo']);
    expect(lines.extra).toBe('');
    expect(lines.unsplit.split(/\s+/).filter(Boolean).sort()).toEqual(['review.tests@main', 'review.tests@my-repo']);
  });

  testBash('ignores ambient IFS=":" for both subcommands and shelf names', () => {
    execFileSync(process.execPath, [CLI, 'add', 'alpha', 'a'], { env: { ...process.env, NB_DIR: dir } });
    execFileSync(process.execPath, [CLI, 'add', 'beta', 'b'], { env: { ...process.env, NB_DIR: dir } });

    const out = runBash([
      'IFS=":"',
      'COMP_WORDS=(nb ""); COMP_CWORD=1; _nb_complete; printf "cmds=%d\\n" "${#COMPREPLY[@]}"',
      'COMP_WORDS=(nb show ""); COMP_CWORD=2; _nb_complete; printf "shelves=%d\\n" "${#COMPREPLY[@]}"',
    ].join('\n'));

    expect(out).toContain(`cmds=${KNOWN_COMMANDS.length}\n`);
    expect(out).toContain('shelves=2\n');
  });
});
