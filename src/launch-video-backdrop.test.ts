import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const componentsPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'media', 'launch-video', 'components.js');

function loadBackdropHook(): (t: number) => Array<{ x: number; y: number }> {
  const rects: Array<{ x: number; y: number }> = [];
  const ctx = {
    fillStyle: '',
    clearRect() {
      rects.length = 0;
    },
    fillRect(x: number, y: number) {
      rects.push({ x, y });
    },
  };
  const canvas = {
    width: 1920,
    height: 1080,
    id: '',
    getContext: () => ctx,
  };
  const stage = { prepend() {} };
  const film: { W: number; H: number; hooks: Array<(t: number) => void>; Backdrop?: () => void } = {
    W: 1920,
    H: 1080,
    hooks: [],
  };
  const sandbox = {
    FILM: film,
    window: { FILM: film },
    document: {
      createElement: () => canvas,
      getElementById: () => stage,
    },
  };
  vm.runInNewContext(readFileSync(componentsPath, 'utf-8'), sandbox, { filename: componentsPath });
  film.Backdrop!();
  return (t: number) => {
    film.hooks[0]!(t);
    return [...rects];
  };
}

function rowXs(dots: Array<{ x: number; y: number }>): Map<number, number> {
  const out = new Map<number, number>();
  for (const d of dots) {
    const prev = out.get(d.y);
    if (prev === undefined || d.x < prev) out.set(d.y, d.x);
  }
  return out;
}

describe('launch video backdrop dot grid', () => {
  test('keeps staggered row parity on non-multiple-of-8s frames and wraps seamlessly across the 2*step period', () => {
    const draw = loadBackdropHook();
    const at0 = rowXs(draw(0));
    const at1 = rowXs(draw(1));
    const at16 = rowXs(draw(16));

    // At t=0, y=0 starts at x=24 and y=48 starts at x=0 (matching scenes-b.js).
    expect(at0.get(0)).toBe(24);
    expect(at0.get(48)).toBe(0);

    // At t=1 (off=6), adjacent rows must stay staggered (old code snapped every row to x=0).
    expect(at1.get(6)).toBe(24);
    expect(at1.get(54)).toBe(0);

    // Period is 2*step = 96px (16s at 6px/s): t=16 matches t=0 identically with no horizontal snap.
    expect([...at16.entries()]).toEqual([...at0.entries()]);
  });
});
