import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fsHook = vi.hoisted(() => ({
  readdirFail: null as { onCall: number; code: string | null } | null,
  readdirCalls: 0,
  lstatLockCode: null as string | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((path: Parameters<typeof actual.readdirSync>[0], opts?: Parameters<typeof actual.readdirSync>[1]) => {
      fsHook.readdirCalls++;
      if (fsHook.readdirFail !== null && fsHook.readdirCalls === fsHook.readdirFail.onCall) {
        const code = fsHook.readdirFail.code;
        fsHook.readdirFail = null;
        if (code === null) throw new TypeError('simulated codeless readdir bug');
        throw Object.assign(new Error(`${code}: injected readdir error`), { code });
      }
      return actual.readdirSync(path, opts as never);
    }) as typeof actual.readdirSync,
    lstatSync: ((path: Parameters<typeof actual.lstatSync>[0], opts?: Parameters<typeof actual.lstatSync>[1]) => {
      if (fsHook.lstatLockCode !== null && String(path).endsWith('.nb.lock')) {
        const code = fsHook.lstatLockCode;
        fsHook.lstatLockCode = null;
        if (code === '') throw new TypeError('simulated codeless lstat bug');
        throw Object.assign(new Error(`${code}: injected lstat error`), { code });
      }
      return actual.lstatSync(path, opts as never);
    }) as typeof actual.lstatSync,
  };
});

import { doctor } from './doctor.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nb-doctor-test-'));
  fsHook.readdirFail = null;
  fsHook.readdirCalls = 0;
  fsHook.lstatLockCode = null;
});

afterEach(() => {
  fsHook.readdirFail = null;
  fsHook.readdirCalls = 0;
  fsHook.lstatLockCode = null;
  rmSync(dir, { recursive: true, force: true });
});

describe('doctor non-ENOENT error reporting (issue #626)', () => {
  test('reports an unreadable finding when the initial directory listing fails with EIO', () => {
    fsHook.readdirFail = { onCall: 1, code: 'EIO' };
    const rep = doctor(dir);
    expect(rep.shelves).toBe(0);
    expect(rep.findings).toEqual([
      expect.objectContaining({ code: 'unreadable', shelf: dir, message: 'cannot read notebooks directory (EIO)' }),
    ]);
  });

  test('reports an unreadable finding when the second readdirSync fails with EACCES', () => {
    fsHook.readdirFail = { onCall: 2, code: 'EACCES' };
    const rep = doctor(dir);
    expect(rep.findings).toEqual([
      expect.objectContaining({ code: 'unreadable', shelf: dir, message: 'cannot read notebooks directory (EACCES)' }),
    ]);
  });

  test('reports an unreadable finding when lstatSync(.nb.lock) fails with EIO', () => {
    fsHook.lstatLockCode = 'EIO';
    const rep = doctor(dir);
    expect(rep.findings).toEqual([
      expect.objectContaining({ code: 'unreadable', shelf: '.nb.lock', message: 'cannot stat .nb.lock (EIO)' }),
    ]);
  });

  test('ignores ENOENT on lstatSync(.nb.lock) (healthy absent lock)', () => {
    fsHook.lstatLockCode = 'ENOENT';
    const rep = doctor(dir);
    expect(rep.findings).toEqual([]);
  });

  test('still propagates codeless errors instead of turning them into unreadable findings', () => {
    fsHook.readdirFail = { onCall: 2, code: null };
    expect(() => doctor(dir)).toThrow(TypeError);
    fsHook.lstatLockCode = '';
    expect(() => doctor(dir)).toThrow(TypeError);
  });
});

describe('doctor reporting gaps (issue #659)', () => {
  test.skipIf(process.platform === 'win32')('reports dangling symlink NB_DIR as unreadable', () => {
    const link = join(dir, 'dangling');
    symlinkSync(join(dir, 'missing-target'), link);
    const rep = doctor(link);
    expect(rep.shelves).toBe(0);
    expect(rep.findings).toEqual([
      expect.objectContaining({ code: 'unreadable', shelf: link, message: 'notebooks directory is a dangling symbolic link' }),
    ]);
  });

  test('reuses assertSafeShelf reason for Windows device names and >128-char stems', () => {
    writeFileSync(join(dir, 'con.md'), '+1\tok\n');
    const longName = 'a'.repeat(130);
    writeFileSync(join(dir, `${longName}.md`), '+1\tok\n');
    const rep = doctor(dir);
    expect(rep.findings.find((f) => f.shelf === 'con')?.message).toContain('Windows device name');
    expect(rep.findings.find((f) => f.shelf === longName)?.message).toContain('too long: 130 chars, max 128');
  });

  test('ignores stale directory matching leftover-temp filename pattern', () => {
    const staleDir = join(dir, 'fake.md.99999.tmp');
    mkdirSync(staleDir);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(staleDir, old, old);
    expect(doctor(dir).findings).toEqual([]);
  });

  test('reports invalid UTF-8 bytes as unreadable and over-cap # desc: as lesson-too-long', () => {
    writeFileSync(join(dir, 'badutf8.md'), Buffer.from([0x80, 0xff]));
    writeFileSync(join(dir, 'bomonly.md'), Buffer.from([0xef, 0xbb, 0xbf]));
    writeFileSync(join(dir, 'longdesc.md'), `# desc: ${'x'.repeat(201)}\n+1\tok\n`);
    const rep = doctor(dir);
    expect(rep.findings).toContainEqual(
      expect.objectContaining({ code: 'unreadable', shelf: 'badutf8', message: 'badutf8.md is not valid UTF-8' }),
    );
    expect(rep.findings.filter((f) => f.shelf === 'bomonly')).toEqual([]);
    expect(rep.findings).toContainEqual(
      expect.objectContaining({ code: 'lesson-too-long', shelf: 'longdesc', line: 1 }),
    );
  });
});

describe('doctor linear CR trimming (issue #703)', () => {
  test('handles long CR runs without O(n^2) stall and reports stripped CRLFCRLF conflict markers', () => {
    writeFileSync(join(dir, 'cr.md'), '\r'.repeat(40_000) + 'x\n', 'utf-8');
    writeFileSync(join(dir, 'conf.md'), '=======\r\r\n+1\tok\n', 'utf-8');
    const t0 = performance.now();
    const rep = doctor(dir);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
    expect(rep.findings).toContainEqual(
      expect.objectContaining({
        code: 'conflict-marker',
        shelf: 'conf',
        line: 1,
        message: 'git merge-conflict marker "======="',
      }),
    );
  });
});

describe('doctor out-of-range integer scores (issue #708)', () => {
  test('flags scores outside safe integer range as bad-score and accepts bounds', () => {
    writeFileSync(
      join(dir, 'scores.md'),
      [
        `${Number.MAX_SAFE_INTEGER}\tmax ok`,
        `-${Number.MAX_SAFE_INTEGER}\tmin ok`,
        '9007199254740992\ttoo high',
        '-9007199254740992\ttoo low',
        '1000000000000000000000\tsci high',
      ].join('\n') + '\n',
      'utf-8',
    );
    const bad = doctor(dir).findings.filter((f) => f.code === 'bad-score');
    expect(bad.map((f) => f.line)).toEqual([3, 4, 5]);
    expect(bad[0]?.message).toContain('safe integer range');
  });
});
