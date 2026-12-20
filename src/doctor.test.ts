import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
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
