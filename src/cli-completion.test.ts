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
const SHIPPED_ZSH = join(root, 'examples', 'completion', 'nb.zsh');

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
  test('shipped examples/completion/nb.bash and nb.zsh match `nb completion`', () => {
    const bash = execFileSync(process.execPath, [CLI, 'completion', 'bash'], { encoding: 'utf-8' });
    const zsh = execFileSync(process.execPath, [CLI, 'completion', 'zsh'], { encoding: 'utf-8' });
    expect(readFileSync(SHIPPED_BASH, 'utf-8')).toBe(bash);
    expect(readFileSync(SHIPPED_ZSH, 'utf-8')).toBe(zsh);
  });

  testBash('completes shelf@project candidates when COMP_WORDBREAKS contains @', () => {
    execFileSync(process.execPath, [CLI, 'add', 'review.tests@my-repo', 'lesson 1'], { env: { ...process.env, NB_DIR: dir } });
    execFileSync(process.execPath, [CLI, 'add', 'review.tests@main', 'lesson 2'], { env: { ...process.env, NB_DIR: dir } });
    execFileSync(process.execPath, [CLI, 'add', 'foo@proj', 'lesson 3'], { env: { ...process.env, NB_DIR: dir } });
    execFileSync(process.execPath, [CLI, 'add', 'other', 'lesson 4'], { env: { ...process.env, NB_DIR: dir } });

    const out = runBash([
      'COMP_WORDBREAKS="\\"\\\'@><=;|&(:"',
      'COMP_WORDS=(nb show "review.tests" "@" "m"); COMP_CWORD=4; _nb_complete; printf "split=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@"); COMP_CWORD=3; _nb_complete; printf "at=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "foo" "@" "p"); COMP_CWORD=3; _nb_complete; printf "at_mid=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@" "m"); COMP_CWORD=2; _nb_complete; printf "before_at=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@" ""); COMP_CWORD=4; _nb_complete; printf "empty=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb move "review.tests" "@" ""); COMP_CWORD=4; _nb_complete; printf "move_empty=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@" "" "bar"); COMP_CWORD=5; _nb_complete; printf "after_empty=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb move "review.tests" "@" "my-repo" "o"); COMP_CWORD=5; _nb_complete; printf "move2=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb move "other" "review.tests" "@" "m"); COMP_CWORD=5; _nb_complete; printf "move3=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "review.tests" "@" "my-repo" "extra"); COMP_CWORD=5; _nb_complete; printf "extra=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDBREAKS=""',
      'COMP_WORDS=(nb show "foo" "@"); COMP_CWORD=3; _nb_complete; printf "empty_wb=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDBREAKS="\\"\\\'><=;|&(:"',
      'COMP_WORDS=(nb show "review.tests@m"); COMP_CWORD=2; _nb_complete; printf "unsplit=%s\\n" "${COMPREPLY[*]}"',
    ].join('\n'));

    const lines = Object.fromEntries(out.trimEnd().split('\n').map((l) => {
      const idx = l.indexOf('=');
      return [l.slice(0, idx), l.slice(idx + 1)];
    }));
    expect(lines.split.split(/\s+/).filter(Boolean).sort()).toEqual(['main', 'my-repo']);
    expect(lines.at.split(/\s+/).filter(Boolean).sort()).toEqual(['main', 'my-repo']);
    expect(lines.at_mid).toBe('proj');
    expect(lines.before_at.split(/\s+/).filter(Boolean).sort()).toEqual(['review.tests@main', 'review.tests@my-repo']);
    expect(lines.empty).toBe('');
    expect(lines.move_empty.split(/\s+/).filter(Boolean).sort()).toEqual(['foo@proj', 'other', 'review.tests@main', 'review.tests@my-repo']);
    expect(lines.after_empty).toBe('');
    expect(lines.move2).toBe('other');
    expect(lines.move3.split(/\s+/).filter(Boolean).sort()).toEqual(['main', 'my-repo']);
    expect(lines.extra).toBe('');
    expect(lines.empty_wb).toBe('');
    expect(lines.unsplit.split(/\s+/).filter(Boolean).sort()).toEqual(['review.tests@main', 'review.tests@my-repo']);
  });

  testBash('does not execute command substitutions, expand globs, or leak awk stderr (#688)', () => {
    const marker = join(dir, 'pwn');
    const script = readFileSync(SHIPPED_BASH, 'utf-8');
    const harness = [
      `nb() { printf 'header\\n  $(>%s)  1\\n  a*b  1\\n  alpha  1\\n' ${JSON.stringify(marker)}; }`,
      script,
      `cd ${JSON.stringify(dir)} && : > axb && : > ayb`,
      'COMP_WORDBREAKS="\\"\\\'@><=;|&(:"',
      'COMP_WORDS=(nb show ""); COMP_CWORD=2; _nb_complete; printf "all=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "a*"); COMP_CWORD=2; _nb_complete; printf "globcur=%s\\n" "${COMPREPLY[*]}"',
    ].join('\n');
    const res = spawnSync('bash', ['-c', harness], { env: { ...process.env, NB_DIR: dir }, encoding: 'utf-8' });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout).toContain(`all=$(>${marker}) a*b alpha\n`);
    expect(res.stdout).toContain('globcur=a*b\n');
    expect(spawnSync('test', ['-e', marker]).status).not.toBe(0);

    // When awk is missing from PATH, completion degrades silently with no stderr leak.
    const noAwk = spawnSync('bash', ['-c', [
      'nb() { printf "header\\n  alpha  1\\n"; }',
      script,
      'PATH=/nonexistent',
      'COMP_WORDS=(nb show ""); COMP_CWORD=2; _nb_complete; printf "count=%d\\n" "${#COMPREPLY[@]}"',
    ].join('\n')], { env: { ...process.env, NB_DIR: dir }, encoding: 'utf-8' });
    expect(noAwk.status).toBe(0);
    expect(noAwk.stderr).toBe('');
    expect(noAwk.stdout).toBe('count=0\n');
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

  testBash('prefix matching stays case-sensitive under shopt -s nocasematch (#713)', () => {
    execFileSync(process.execPath, [CLI, 'add', 'Alpha@main', 'upper'], { env: { ...process.env, NB_DIR: dir } });

    const out = runBash([
      'shopt -s nocasematch',
      'COMP_WORDBREAKS="\\"\\\'@><=;|&(:"',
      'COMP_WORDS=(nb show "alpha" "@" "m"); COMP_CWORD=4; _nb_complete; printf "match=%s\\n" "${COMPREPLY[*]}"',
      'COMP_WORDS=(nb show "Alpha" "@" "m"); COMP_CWORD=4; _nb_complete; printf "exact=%s\\n" "${COMPREPLY[*]}"',
    ].join('\n'));
    expect(out.trim().split('\n')).toEqual(['match=', 'exact=main']);
  });
});
