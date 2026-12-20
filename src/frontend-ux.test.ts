import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { renderList } from './render.js';
import { vote } from './notebook.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

describe('UTF-16 surrogate-safe CLI truncation', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nb-utf16-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('renderList truncates by code points without splitting an emoji surrogate pair', () => {
    // 78 ASCII chars + rocket emoji (2 UTF-16 units) + trailing text straddles DESC_COL_WIDTH (80).
    writeFileSync(join(dir, 'emo.md'), `# desc: ${'a'.repeat(78)}🚀tail\n1\tone\n`, 'utf-8');
    const prev = process.env.NB_ASCII;
    process.env.NB_ASCII = '0';
    try {
      const { out } = renderList(dir, undefined, 50);
      expect(out).toContain(`${'a'.repeat(78)}🚀…`);
      expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    } finally {
      if (prev === undefined) delete process.env.NB_ASCII;
      else process.env.NB_ASCII = prev;
    }
  });

  test('listHint in selector error truncates by code points without splitting an emoji', async () => {
    // Emoji at code point 60 (UTF-16 indices 59..60).
    const lesson = `${'b'.repeat(59)}🚀trailing`;
    writeFileSync(join(dir, 'emo.md'), `1\t${lesson}\n`, 'utf-8');
    await expect(vote(dir, 'emo', 'missing-selector', 1)).rejects.toSatisfy((e: Error) => {
      expect(e.message).toContain(`${'b'.repeat(59)}🚀…`);
      expect(e.message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      return true;
    });
  });
});

describe('docs/visual-explainer.html print visibility', () => {
  test('@media print makes unrevealed .reveal sections visible', () => {
    const html = readFileSync(join(root, 'docs', 'visual-explainer.html'), 'utf-8');
    const printBlock = /@media\s+print\s*\{[\s\S]*?\}\s*\}/i.exec(html)?.[0] ?? '';
    const revealRule = /\.js\s+\.reveal:not\(\.in\)\s*\{[^}]*\}/.exec(printBlock)?.[0] ?? '';
    expect(revealRule).toContain('opacity: 1');
    expect(revealRule).toContain('transform: none');
  });
});

describe('media/launch-video/player.js playback resilience', () => {
  function bootPlayer(audioOverrides: Partial<{ src: string; error: object | null; readyState: number; paused: boolean; currentTime: number }> = {}) {
    const makeEl = <T extends Record<string, unknown>>(extra: T = {} as T) => {
      const listeners = new Map<string, Array<(e?: unknown) => void>>();
      const attrs = new Map<string, string>();
      return {
        value: '0',
        textContent: '',
        checked: true,
        clientWidth: 640,
        style: { transform: '' },
        addEventListener(name: string, fn: (e?: unknown) => void) {
          const list = listeners.get(name) ?? [];
          list.push(fn);
          listeners.set(name, list);
        },
        emit(name: string, ev?: unknown) {
          for (const fn of listeners.get(name) ?? []) fn(ev);
        },
        setAttribute(k: string, v: string) {
          attrs.set(k, v);
        },
        getAttribute(k: string) {
          return attrs.get(k);
        },
        ...extra,
      };
    };

    let playCalls = 0;
    let pauseCalls = 0;
    let nextRaf = 1;
    const rafs = new Map<number, (now: number) => void>();
    const cancelled: number[] = [];
    let nowMs = 1000;
    const sought: number[] = [];

    const audio = makeEl<{
      src: string;
      error: object | null;
      readyState: number;
      paused: boolean;
      currentTime: number;
      play: () => Promise<void>;
      pause: () => void;
    }>({
      src: 'out/mix-final.mp3',
      error: null,
      readyState: 0,
      paused: true,
      currentTime: 0,
      play() {
        playCalls++;
        this.paused = false;
        return Promise.resolve();
      },
      pause() {
        pauseCalls++;
        this.paused = true;
      },
      ...audioOverrides,
    });
    const btn = makeEl();
    const bar = makeEl({ value: '0' });
    const clock = makeEl();
    const frame = makeEl();
    const stage = makeEl();
    const cc = makeEl();
    const docListeners = new Map<string, Array<(e?: unknown) => void>>();
    const byId = new Map<string, object>([
      ['audio', audio],
      ['play', btn],
      ['scrub', bar],
      ['clock', clock],
      ['frame', frame],
      ['stage', stage],
      ['cc', cc],
    ]);

    const document = {
      readyState: 'complete',
      hidden: false,
      body: {},
      documentElement: { classList: { toggle() {} } },
      getElementById: (id: string) => byId.get(id) ?? null,
      addEventListener(name: string, fn: (e?: unknown) => void) {
        const list = docListeners.get(name) ?? [];
        list.push(fn);
        docListeners.set(name, list);
      },
      emit(name: string, ev?: unknown) {
        for (const fn of docListeners.get(name) ?? []) fn(ev);
      },
    };
    const sandbox = {
      location: { search: '' },
      document,
      window: { addEventListener() {} },
      performance: { now: () => nowMs },
      requestAnimationFrame(fn: (now: number) => void) {
        const id = nextRaf++;
        rafs.set(id, fn);
        return id;
      },
      cancelAnimationFrame(id: number) {
        cancelled.push(id);
        rafs.delete(id);
      },
      FILM: {
        W: 1280,
        duration: 10,
        poster: 0,
        ready() {},
        seek(t: number) {
          sought.push(t);
        },
      },
    };
    const code = readFileSync(join(root, 'media', 'launch-video', 'player.js'), 'utf-8');
    vm.runInNewContext(code, sandbox);

    return {
      audio,
      btn,
      bar,
      clock,
      document,
      rafs,
      cancelled,
      sought,
      playCalls: () => playCalls,
      pauseCalls: () => pauseCalls,
      setNow: (v: number) => {
        nowMs = v;
      },
      stepRaf(ts: number) {
        const entries = [...rafs.entries()];
        rafs.clear();
        for (const [, fn] of entries) fn(ts);
      },
    };
  }

  test('plays audio even when readyState is 0, cancels duplicate rAF loops, clamps clock/hidden jumps, resets Replay label, and sets aria-valuetext', () => {
    const p = bootPlayer({ readyState: 0, paused: true });
    expect(p.bar.getAttribute('aria-valuetext')).toBe('0:00 of 0:10');

    // Rapid play/pause/play must cancel prior rAF and leave only one active chain.
    p.btn.emit('click');
    expect(p.playCalls()).toBe(1);
    expect(p.rafs.size).toBe(1);
    p.btn.emit('click');
    expect(p.pauseCalls()).toBe(1);
    expect(p.rafs.size).toBe(0);
    p.btn.emit('click');
    expect(p.rafs.size).toBe(1);
    expect(p.cancelled.length).toBeGreaterThanOrEqual(1);

    // vsync timestamp earlier than last must never produce negative "-1:-1" clock.
    p.stepRaf(950);
    expect(p.clock.textContent).toBe('0:00 / 0:10');

    // Hidden tab returning after 60s must clamp wall-clock delta rather than jumping to end.
    p.setNow(61000);
    p.stepRaf(61000);
    expect(p.clock.textContent).toBe('0:00 / 0:10');
    expect(p.sought.at(-1)).toBeCloseTo(0.1, 5);

    // Ready metadata syncs audio currentTime while playing.
    p.audio.readyState = 1;
    p.audio.emit('loadedmetadata');
    expect(p.audio.currentTime).toBeCloseTo(0.1, 5);

    // Scrubbing back from end while paused resets "Replay" to "Play" and updates aria-valuetext.
    p.bar.value = '1000';
    p.bar.emit('input');
    p.audio.currentTime = 10;
    p.stepRaf(61050);
    expect(p.btn.textContent).toBe('Replay');
    p.bar.value = '500';
    p.bar.emit('input');
    expect(p.btn.textContent).toBe('Play');
    expect(p.bar.getAttribute('aria-valuetext')).toBe('0:05 of 0:10');
  });
});
