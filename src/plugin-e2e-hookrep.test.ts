import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Issue #595: scripts/plugin-e2e/hookrep.mjs reads the stream-json log of a `claude -p` session and
// checks what the plugin's SessionStart hooks did. These tests feed it hand-built streams shaped like
// the ones Claude Code 2.1.332 writes: a `hook_progress` event that is an early copy of a hook's output
// is not a second notice, any other event that holds the notice is, and a miss lists every such event.
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'plugin-e2e', 'hookrep.mjs');
const NOTICE = 'agent-notebook: the notebook needs Node.js 18 or later (test notice).';
const INDEX = '## Your agent-notebook index';

let dir: string;
let entry: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'nb-hookrep-'));
  entry = join(dir, 'nb-hook-entry.cjs');
  writeFileSync(entry, `'use strict';\nvar NOTICE = '${NOTICE}';\n`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Ev = Record<string, unknown>;
const init: Ev = { type: 'system', subtype: 'init', plugins: [{ name: 'agent-notebook', version: '0.0.1-e2e.1', path: 'C:\\h\\0.0.1-e2e.1' }] };
const started = (id: string): Ev => ({ type: 'system', subtype: 'hook_started', hook_id: id, hook_name: 'SessionStart:startup', hook_event: 'SessionStart' });
const progress = (id: string, stdout: string, more: Ev = {}): Ev => ({ type: 'system', subtype: 'hook_progress', hook_id: id, hook_name: 'SessionStart:startup', hook_event: 'SessionStart', stdout, stderr: '', output: stdout, ...more });
const withoutId = (e: Ev): Ev => Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'hook_id'));
const response = (id: string, exit: number, stdout: string, stderr = ''): Ev => ({
  type: 'system', subtype: 'hook_response', hook_id: id, hook_name: 'SessionStart:startup', hook_event: 'SessionStart',
  output: stdout + stderr, stdout, stderr, exit_code: exit, outcome: exit === 0 ? 'success' : 'error',
});
const notFound = (id: string, exe: string): Ev => response(id, 1, '', `Executable not found in $PATH: "${exe}"`);
const result: Ev = { type: 'result', subtype: 'error_during_execution', is_error: true };

// Windows, no node on PATH: node and sh cannot start, the PowerShell twin prints the notice.
const winNoNode = (extra: Ev[] = [], twin: Ev = response('ps', 0, `${NOTICE}\r\n`)): Ev[] => [
  started('node'), started('sh'), started('ps'),
  ...extra,
  notFound('node', 'node'), notFound('sh', 'sh'), twin,
  init, result,
];
// Windows, Node.js 16: the entry prints the notice, sh cannot start, the twin is silent.
const winOldNode = (extra: Ev[] = []): Ev[] => [
  ...extra,
  response('node', 0, `${NOTICE}\n`), notFound('sh', 'sh'), response('ps', 0, ''),
  init, result,
];
// Windows, Node.js 22: the entry prints the index, sh cannot start, the twin is silent.
const winNewNode = (extra: Ev[] = []): Ev[] => [
  response('node', 0, `${INDEX}\nshelves\n`), notFound('sh', 'sh'), response('ps', 0, ''),
  init, ...extra, result,
];

function run(events: Ev[], expectMode: string): { code: number | null; out: string } {
  const file = join(dir, `stream-${Math.random().toString(36).slice(2)}.jsonl`);
  // CRLF and a BOM, as PowerShell 5.1 writes the log on Windows.
  writeFileSync(file, '\ufeff' + events.map((e) => JSON.stringify(e)).join('\r\n') + '\r\n');
  const r = spawnSync(process.execPath, [script, file, '--expect', expectMode, '--os', 'windows', '--entry', entry], { encoding: 'utf-8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('hookrep.mjs counts the notice once per hook (issue #595)', () => {
  test('nonode passes when the twin printed the notice once', () => {
    const r = run(winNoNode(), 'nonode');
    expect(r.out).toContain('ok: nonode');
    expect(r.code).toBe(0);
  });

  test('a hook_progress event that is an early copy of the twin\'s output is printed and not counted', () => {
    const r = run(winNoNode([progress('ps', `${NOTICE}\r\n`)]), 'nonode');
    expect(r.out).toContain('ok: nonode');
    expect(r.code).toBe(0);
    expect(r.out).toContain("hook SessionStart progress (an early copy of its hook's output) | stdout: agent-notebook: the notebook needs");
  });

  test('an early copy that holds only the start of the output is not counted either, also for the entry with Node.js 16', () => {
    // "Output so far": the line ending has not come yet.
    const r = run(winNoNode([progress('ps', NOTICE)]), 'nonode');
    expect(r.out).toContain('ok: nonode');
    expect(r.code).toBe(0);
    const old = run(winOldNode([progress('node', NOTICE)]), 'oldnode');
    expect(old.out).toContain('ok: oldnode');
    expect(old.code).toBe(0);
  });

  test('an early copy is listed as not counted when another event fails the check', () => {
    const r = run(winNoNode([progress('ps', `${NOTICE}\r\n`), { type: 'system', subtype: 'status', text: NOTICE }]), 'nonode');
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: 2 event(s) hold the notice and 1 hook(s) printed it as a line');
    expect(r.out).toMatch(/^ {2}event system\/hook_progress SessionStart hook ps \(early copy, not counted\), in \[/m);
    expect(r.out).toMatch(/^ {2}event system\/status, in \[text\]: /m);
  });

  test('a progress event is counted when it has no hook_id, even next to a response with none', () => {
    const r = run(winNoNode([withoutId(progress('ps', `${NOTICE}\r\n`))], withoutId(response('ps', 0, `${NOTICE}\r\n`))), 'nonode');
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: 2 event(s) hold the notice');
  });

  test('a progress event is counted when its stderr is not the start of its hook\'s stderr', () => {
    const r = run(winNoNode([progress('ps', `${NOTICE}\r\n`, { stderr: 'warning\n' })]), 'nonode');
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: 2 event(s) hold the notice');
  });

  test('a progress event is counted when it holds the notice outside its output fields', () => {
    const r = run(winNoNode([progress('ps', '', { message: NOTICE })]), 'nonode');
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^ {2}event system\/hook_progress SessionStart hook ps, in \[message\]: /m);
  });

  test('a progress event of another hook event is counted and is not printed as a SessionStart progress', () => {
    const r = run(winNoNode([progress('ps', `${NOTICE}\r\n`, { hook_event: 'PreToolUse', hook_name: 'PreToolUse:Bash' })]), 'nonode');
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('hook SessionStart progress');
    expect(r.out).toMatch(/^ {2}event system\/hook_progress PreToolUse hook ps, in \[/m);
  });

  test('a hook_progress event of another hook is counted, and the failure names both events', () => {
    const r = run(winNoNode([progress('sh', `${NOTICE}\r\n`)]), 'nonode');
    expect(r.code).toBe(1);
    expect(r.out).toContain('hook SessionStart progress (matches no hook response)');
    expect(r.out).toContain('FAIL: 2 event(s) hold the notice and 1 hook(s) printed it as a line, expected exactly one of each');
    expect(r.out).toMatch(/^ {2}event system\/hook_progress SessionStart hook sh, in \[[^\]]*stdout[^\]]*\]: .*agent-notebook: the notebook needs/m);
    expect(r.out).toMatch(/^ {2}event system\/hook_response SessionStart hook ps, in \[[^\]]*stdout[^\]]*\]: .*agent-notebook: the notebook needs/m);
  });

  test('a progress event whose output is not the start of its hook\'s response is counted', () => {
    // One field at a time: stdout, then output, is not the start of the response's.
    const twice = `${NOTICE}\r\n${NOTICE}\r\n`;
    for (const p of [progress('ps', twice, { output: `${NOTICE}\r\n` }), progress('ps', `${NOTICE}\r\n`, { output: twice })]) {
      const r = run(winNoNode([p]), 'nonode');
      expect(r.code).toBe(1);
      expect(r.out).toContain('FAIL: 2 event(s) hold the notice');
    }
  });

  test('the notice in another kind of event fails and the failure names its type, subtype and a clip', () => {
    const r = run(winNoNode([{ type: 'system', subtype: 'hook_additional_context', content: [`Context: ${NOTICE}`] }]), 'nonode');
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: 2 event(s) hold the notice and 1 hook(s) printed it as a line, expected exactly one of each');
    // The clip starts just before the notice, so it shows where the notice sits in the event.
    expect(r.out).toMatch(/^ {2}event system\/hook_additional_context, in \[content\]: .*"content":\["Context: agent-notebook: the notebook needs/m);
    expect(r.out).toMatch(/^ {2}event system\/hook_response SessionStart hook ps, in \[[^\]]*stdout[^\]]*\]: /m);
  });

  test('a notice in a session with Node.js 22 fails and lists the event that holds it, even an event with no subtype', () => {
    expect(run(winNewNode(), 'newnode').code).toBe(0);
    const r = run(winNewNode([{ type: 'assistant', message: { content: [{ type: 'text', text: NOTICE }] } }]), 'newnode');
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: a Node.js notice appeared in a session that has Node.js 22 or later');
    expect(r.out).toMatch(/^ {2}event assistant\/no subtype, in \[message\]: /m);
  });

  test('enforces --plugin-root-contains, exact version folder name, and tolerates missing stdout (#663)', () => {
    const file = join(dir, 'extra-663.jsonl');
    const write = (evs: Ev[]) => writeFileSync(file, evs.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const runWith = (extra: string[]) =>
      spawnSync(process.execPath, [script, file, '--expect', 'newnode', '--os', 'windows', '--entry', entry, ...extra], { encoding: 'utf-8' });

    write([
      { type: 'system', subtype: 'init', plugins: [{ name: 'agent-notebook', version: '0.13.0', path: '/tmp/plugins/1.0.13.0' }] },
      response('node', 0, `${INDEX}\n`), notFound('sh', 'sh'), response('ps', 0, ''),
      result,
    ]);
    expect(runWith(['--plugin-version', '0.13.0']).status).toBe(1);

    write([
      { type: 'system', subtype: 'init', plugins: [{ name: 'agent-notebook', version: '0.13.0', path: '/tmp/good-root/0.13.0' }] },
      response('node', 0, `${INDEX}\n`), notFound('sh', 'sh'), response('ps', 0, ''),
      result,
    ]);
    expect(runWith(['--plugin-version', '0.13.0', '--plugin-root-contains', 'wrong-root']).status).toBe(1);
    expect(runWith(['--plugin-version', '0.13.0', '--plugin-root-contains', 'good-root']).status).toBe(0);

    // Missing stdout property must not crash with TypeError on .split().
    write([
      init,
      { type: 'system', subtype: 'hook_response', hook_id: 'node', hook_event: 'SessionStart', exit_code: 0, outcome: 'success', stdout: `${INDEX}\n` },
      { type: 'system', subtype: 'hook_response', hook_id: 'sh', hook_event: 'SessionStart', exit_code: 1, outcome: 'error', stderr: 'Executable not found in $PATH: "sh"' },
      { type: 'system', subtype: 'hook_response', hook_id: 'ps', hook_event: 'SessionStart', exit_code: 0, outcome: 'success' },
      result,
    ]);
    const missingStdout = runWith([]);
    expect(missingStdout.stderr).not.toContain('TypeError');
    expect(missingStdout.status).toBe(0);
  });

  test('check.mjs handles missing installed field, missing same-tree dirs, and uppercase acronyms in validate (#663)', () => {
    const checkScript = join(here, '..', 'scripts', 'plugin-e2e', 'check.mjs');
    const listFile = join(dir, 'list.json');
    writeFileSync(listFile, JSON.stringify([{ id: 'agent-notebook@mkt', version: '1.0.0' }]));
    const inst = spawnSync(process.execPath, [checkScript, 'installed', listFile, 'agent-notebook@mkt', 'missingField'], { encoding: 'utf-8' });
    expect(inst.status).toBe(0);
    expect(inst.stdout.trim()).toBe('absent');

    const emptyDir = join(dir, 'empty-staged');
    mkdirSync(emptyDir, { recursive: true });
    const st = spawnSync(process.execPath, [checkScript, 'same-tree', emptyDir, join(dir, 'does-not-exist')], { encoding: 'utf-8' });
    expect(st.status).toBe(1);

    const valOk = join(dir, 'val-ok.txt');
    writeFileSync(valOk, 'Validation passed (POSIX) (JSON) (ICON_MISSING)\n');
    expect(spawnSync(process.execPath, [checkScript, 'validate', valOk], { encoding: 'utf-8' }).status).toBe(0);

    const valBad = join(dir, 'val-bad.txt');
    writeFileSync(valBad, 'Validation passed (BAD_CODE)\n');
    const rBad = spawnSync(process.execPath, [checkScript, 'validate', valBad], { encoding: 'utf-8' });
    expect(rBad.status).toBe(1);
    expect(rBad.stdout).toContain('BAD_CODE');

    // settings-diff strips UTF-8 BOM from both snapshot files and embedded settings text (#689).
    const beforeBom = join(dir, 'before-bom.json');
    const afterBom = join(dir, 'after-bom.json');
    const sPath = join(dir, 'settings.json');
    writeFileSync(beforeBom, `\ufeff${JSON.stringify({ [sPath]: { sha256: 'a', text: '\ufeff{}' } })}`);
    writeFileSync(afterBom, `\ufeff${JSON.stringify({ [sPath]: { sha256: 'b', text: '\ufeff{"extraKnownMarketplaces":{"mkt":{"source":{}}}}' } })}`);
    const diffRes = spawnSync(process.execPath, [checkScript, 'settings-diff', beforeBom, afterBom, 'mkt'], { encoding: 'utf-8' });
    expect(diffRes.status, diffRes.stdout + diffRes.stderr).toBe(0);
    expect(diffRes.stdout).toContain('ok: settings differ only by Claude Code\'s own keys');

    // settings-diff avoids prototype lookups (toString) and handles non-plain before values (#714).
    const beforeEmpty = join(dir, 'before-empty.json');
    const afterEmptyMkt = join(dir, 'after-empty-mkt.json');
    writeFileSync(beforeEmpty, JSON.stringify({ [sPath]: { sha256: 'a', text: '{}' } }));
    writeFileSync(afterEmptyMkt, JSON.stringify({ [sPath]: { sha256: 'b', text: '{"extraKnownMarketplaces":{}}' } }));
    const protoDiff = spawnSync(process.execPath, [checkScript, 'settings-diff', beforeEmpty, afterEmptyMkt, 'toString'], { encoding: 'utf-8' });
    expect(protoDiff.status).toBe(1);

    const beforeBad = join(dir, 'before-bad.json');
    const afterAddMkt = join(dir, 'after-add-mkt.json');
    writeFileSync(beforeBad, JSON.stringify({ [sPath]: { sha256: 'a', text: '{"extraKnownMarketplaces":"oops"}' } }));
    writeFileSync(afterAddMkt, JSON.stringify({ [sPath]: { sha256: 'b', text: '{"extraKnownMarketplaces":{"nb":{"source":{}}}}' } }));
    const badBeforeDiff = spawnSync(process.execPath, [checkScript, 'settings-diff', beforeBad, afterAddMkt, 'nb'], { encoding: 'utf-8' });
    expect(badBeforeDiff.status).toBe(1);
    expect(badBeforeDiff.stderr).not.toContain('TypeError');

    // installed strips UTF-8 BOM and fails cleanly on non-array JSON (#714).
    const instBom = join(dir, 'inst-bom.json');
    writeFileSync(instBom, `\ufeff${JSON.stringify([{ id: 'nb', version: '1.0.0' }])}`);
    const instBomRes = spawnSync(process.execPath, [checkScript, 'installed', instBom, 'nb', 'version'], { encoding: 'utf-8' });
    expect(instBomRes.status, instBomRes.stderr).toBe(0);
    expect(instBomRes.stdout.trim()).toBe('1.0.0');

    const instNull = join(dir, 'inst-null.json');
    writeFileSync(instNull, 'null');
    const instNullRes = spawnSync(process.execPath, [checkScript, 'installed', instNull, 'nb', 'version'], { encoding: 'utf-8' });
    expect(instNullRes.status).toBe(1);
    expect(instNullRes.stderr).not.toContain('TypeError');
  });

  test.skipIf(process.platform === 'win32')('check.mjs refuses symlinks and symlink cycles in same-tree and modes (#689)', () => {
    const checkScript = join(here, '..', 'scripts', 'plugin-e2e', 'check.mjs');
    const staged = join(dir, 'staged-sym');
    const installed = join(dir, 'installed-sym');
    const outside = join(dir, 'outside.txt');
    mkdirSync(staged, { recursive: true });
    mkdirSync(installed, { recursive: true });
    writeFileSync(outside, 'same');
    writeFileSync(join(staged, 'a.txt'), 'same');
    symlinkSync(outside, join(installed, 'a.txt'));
    const symTree = spawnSync(process.execPath, [checkScript, 'same-tree', staged, installed], { encoding: 'utf-8' });
    expect(symTree.status).toBe(1);
    expect(symTree.stdout).toContain('refusing symlink');

    const cycleDir = join(dir, 'cycle-sym');
    mkdirSync(cycleDir, { recursive: true });
    symlinkSync(cycleDir, join(cycleDir, 'self'));
    const cycRes = spawnSync(process.execPath, [checkScript, 'same-tree', staged, cycleDir], { encoding: 'utf-8' });
    expect(cycRes.status).toBe(1);
    expect(cycRes.stdout).toContain('refusing symlink');
    expect(cycRes.stderr).not.toContain('ELOOP');

    const modesDir = join(dir, 'modes-sym');
    mkdirSync(join(modesDir, 'bin'), { recursive: true });
    mkdirSync(join(modesDir, 'dist'), { recursive: true });
    const execTarget = join(dir, 'real-nb');
    writeFileSync(execTarget, '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync(execTarget, join(modesDir, 'bin', 'nb'));
    writeFileSync(join(modesDir, 'dist', 'cli.js'), '', { mode: 0o755 });
    const modesRes = spawnSync(process.execPath, [checkScript, 'modes', modesDir], { encoding: 'utf-8' });
    expect(modesRes.status).toBe(1);
    expect(modesRes.stdout).toContain('symlink');
  });

  test('hookrep.mjs accepts CRLF output for newnode-first (#689)', () => {
    const NOTE = '## Set-up note from the agent-notebook program';
    const r = run([
      response('node', 0, `${NOTE}\r\nwelcome body\r\n${INDEX}\r\nshelves\r\n`),
      notFound('sh', 'sh'),
      response('ps', 0, ''),
      init,
      result,
    ], 'newnode-first');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('ok: newnode-first');
  });

  test.skipIf(process.platform === 'win32')('serve.mjs answers HTTP 400 on malformed percent-encoding without crashing (#663)', async () => {
    const serveScript = join(here, '..', 'scripts', 'plugin-e2e', 'serve.mjs');
    const srvDir = join(dir, 'srv');
    mkdirSync(srvDir, { recursive: true });
    writeFileSync(join(srvDir, 'ok.json'), '{}');
    const cert = join(dir, 'cert.pem');
    const key = join(dir, 'key.pem');
    const ready = join(dir, 'ready');
    const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' });
    if (gen.status !== 0) return;

    const child = spawn(process.execPath, [serveScript, srvDir, '127.0.0.1', '0', cert, key, ready], { stdio: 'pipe' });
    try {
      let port = 0;
      for (let i = 0; i < 50; i++) {
        try {
          const line = readFileSync(ready, 'utf-8').trim();
          port = Number(line.split(':')[1]);
          if (port > 0) break;
        } catch { /* not ready yet */ }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(port).toBeGreaterThan(0);
      const getStatus = (path: string) =>
        new Promise<number>((resolve, reject) => {
          const req = request({ host: '127.0.0.1', port, path, rejectUnauthorized: false }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          });
          req.on('error', reject);
          req.end();
        });
      expect(await getStatus('/%E0%A4%A')).toBe(400);
      expect(await getStatus('/%00')).toBe(400);
      expect(await getStatus('/ok.json')).toBe(200);
    } finally {
      child.kill();
    }
  });
});
