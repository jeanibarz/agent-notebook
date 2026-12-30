import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { formatListing, renderList, renderSearch, renderStats } from './render.js';
import { search, showJson, stripLineControls, vote } from './notebook.js';
import { logUsage, parseUsage } from './usage.js';
import { stats } from './stats.js';
import { runNbCli } from './cli.js';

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

describe('terminal-spoofing control chars (issue #627)', () => {
  const SPOOF_RE = /[\r\v\f\u2028\u2029]/;
  const EVIL_RUN = 'a\rb\vc\fd\u2028e\u2029f\t\ng';

  let dir: string;
  let savedDir: string | undefined;
  let savedSession: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nb-ctrl-627-'));
    savedDir = process.env.NB_DIR;
    savedSession = process.env.NB_SESSION;
    process.env.NB_DIR = dir;
    delete process.env.NB_SESSION;
  });

  afterEach(() => {
    if (savedDir === undefined) delete process.env.NB_DIR;
    else process.env.NB_DIR = savedDir;
    if (savedSession === undefined) delete process.env.NB_SESSION;
    else process.env.NB_SESSION = savedSession;
    rmSync(dir, { recursive: true, force: true });
  });

  async function runCaptured(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      err += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      const code = await runNbCli(argv);
      return { code, out, err };
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
  }

  test('stripLineControls collapses tab, CR, LF, VT, FF, U+2028, and U+2029 to spaces', () => {
    expect(stripLineControls(EVIL_RUN)).toBe('a b c d e f g');
    expect(stripLineControls('x\u001b[31m\vy\u2028\u2029z')).toBe('x[31m y z');
    expect(stripLineControls('plain ASCII 123')).toBe('plain ASCII 123');
  });

  test('logUsage sanitizes VT, FF, CR, U+2028, and U+2029 in command, session, and note', () => {
    logUsage(dir, 'alpha', `add\v\f\u2028\u2029x`, true, 1, {
      session: EVIL_RUN,
      note: `note\v\f\r\u2028\u2029end`,
    });
    const rows = parseUsage(dir);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.command).toBe('add x');
    expect(row.session).toBe('a b c d e f g');
    expect(row.note).toBe('note end');
    expect(row.command + row.session + row.note).not.toMatch(SPOOF_RE);
  });

  test('parseUsage splits CRLF and trailing bare CR while renderStats scrubs legacy control chars', () => {
    const ts = new Date().toISOString();
    const logPath = join(dir, '.nb-usage.log');
    // Row 1: CRLF ending with bare CR, VT, FF, U+2028, U+2029 inside session/command.
    // Row 2: trailing bare CR at EOF without LF.
    const row1 = `${ts}\talpha\tadd\v\f\u2028x\tok\t2ms\tsess\r\u2029y\t\t\t\t\t\tnote\r\n`;
    const row2 = `${ts}\talpha\tshow\tok\t3ms\tsess2\t\t\t\t\t\tnote2\t\t\t\t\t1.0.0\tproj\r`;
    writeFileSync(logPath, row1 + row2, 'utf-8');

    const rows = parseUsage(dir);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.note).toBe('note');
    expect(rows[1]!.project).toBe('proj');

    const rep = stats(dir);
    const rendered = renderStats(rep, undefined);
    expect(rendered).toContain('\n');
    expect(rendered).not.toMatch(SPOOF_RE);
    expect(rendered).toContain('add x');
  });

  test('renderStats scrubs CR, VT, FF, U+2028, and U+2029 in anomalies and signals while preserving newlines', () => {
    const rep = stats(dir);
    rep.anomalies.push({
      kind: 'loop',
      command: `add\r\v`,
      shelf: `s\f`,
      detail: `d\u2028e\u2029f`,
    });
    rep.signals.push({
      kind: 'vote-reversal',
      role: `t\v`,
      shelf: `t\v`,
      session: `sess\r\u2028`,
      detail: `rev\f\u2029x`,
    });
    const out = renderStats(rep, undefined);
    expect(out).toContain('\n');
    expect(out).not.toMatch(SPOOF_RE);
    expect(out).toContain('[loop] add  (shelf s ): d e f');
    expect(out).toContain('[vote-reversal] shelf t  session "sess ": rev x');
  });

  test('description reads and CLI show/describe/list/search emit no raw VT, FF, CR, U+2028, or U+2029', async () => {
    writeFileSync(join(dir, 'ctrl.md'), '# desc: hello\vworld\fnext\n+1\tsome lesson\n', 'utf-8');
    writeFileSync(join(dir, 'sep.md'), '# desc: line\u2028break\u2029para\rret\n+1\tother lesson\n', 'utf-8');
    writeFileSync(join(dir, 'onlyctrl.md'), '# desc: \v\f\n+1\tthird lesson\n', 'utf-8');

    expect(showJson(dir, 'ctrl').description).toBe('hello world next');
    expect(showJson(dir, 'onlyctrl').description).toBeNull();
    expect(search(dir, 'world').groups[0]?.desc).toBe('hello world next');

    const showOut = await runCaptured(['show', 'ctrl']);
    expect(showOut.code).toBe(0);
    expect(showOut.out).toContain('# desc: hello world next\n');
    expect(showOut.out).not.toMatch(SPOOF_RE);

    const showOnlyCtrl = await runCaptured(['show', 'onlyctrl']);
    expect(showOnlyCtrl.code).toBe(0);
    expect(showOnlyCtrl.out).not.toContain('# desc:');

    const showSep = await runCaptured(['show', 'sep']);
    expect(showSep.code).toBe(0);
    expect(showSep.out).not.toMatch(SPOOF_RE);

    const descText = await runCaptured(['describe', 'ctrl']);
    expect(descText.code).toBe(0);
    expect(descText.out).toBe('hello world next\n');

    const descJson = await runCaptured(['describe', 'ctrl', '--json']);
    expect(descJson.code).toBe(0);
    expect(JSON.parse(descJson.out).desc).toBe('hello world next');

    const listOut = await runCaptured(['list']);
    expect(listOut.code).toBe(0);
    expect(listOut.out).toContain('hello world next');
    expect(listOut.out).not.toMatch(SPOOF_RE);
  });

  test('formatListing and renderList escape control chars in opts.dir and clean prefix', () => {
    const evilDir = `/tmp/nb\x1b[31m\r\v\f\n\u2028\u2029dir`;
    const lines = formatListing([{ role: 'a', shelf: 'a', lessons: 1, desc: 'ok\vdesc', auto: null }], 1, {
      dir: evilDir,
      prefix: `p\v\u2028`,
      clean: stripLineControls,
    });
    expect(lines[0]).toContain('matching "p "');
    expect(lines[0]).toContain('\\u001b[31m\\u000d\\u000b\\u000c\\u000a\\u2028\\u2029dir');
    expect(lines[0]).not.toMatch(/[\x1b\r\v\f\n\u2028\u2029]/);

    // Default-capped footer also cleans prefix.
    const capped = formatListing([{ role: 'a', shelf: 'a', lessons: 1, desc: 'd', auto: null }], 2, {
      dir: '/tmp/nb',
      prefix: 'p\x1b[31m\u009b\u202e\r\n',
      clean: stripLineControls,
    });
    expect(capped.at(-1)).not.toMatch(/[\x1b\u009b\u202e\r\n]/);

    // renderList also cleans row desc/auto and prefix while escaping dir.
    const specialDir = mkdtempSync(join(tmpdir(), 'nb-dir-\v\f-'));
    try {
      writeFileSync(join(specialDir, 'a.md'), '# desc: one\vtwo\ftri\n+1\tlesson\n', 'utf-8');
      const { out } = renderList(specialDir, undefined, 50);
      expect(out).toContain('\\u000b\\u000c');
      expect(out).toContain('one two tri');
      expect(out).not.toMatch(SPOOF_RE);

      const empty = renderList(specialDir, '\x1b[31m\u009b\u202e\r\nSPOOF', 50);
      expect(empty.err).not.toMatch(/[\x1b\u009b\u202e\r]/);
      expect(empty.err.trimEnd().split('\n')).toHaveLength(1);
    } finally {
      rmSync(specialDir, { recursive: true, force: true });
    }
  });

  test('renderSearch cleans ANSI/OSC, C1, bidi, and line-break controls in query and prefix (#656)', () => {
    const q = '\x1b]0;TITLE\x07\u009b\u202e\r\nhello';
    const p = '\u009b31m\u202e\r\npref';
    const hitRes = renderSearch(q, true, {
      terms: ['hello'],
      total: 1,
      groups: [{ role: 'a', shelf: 'a', desc: null, descMatched: false, hits: [{ id: 'abc123', score: 1, text: 'hello', matched: 1 }] }],
      surfacedIds: ['abc123'],
      skipped: [],
      conflicts: [],
    });
    expect(hitRes.out).not.toMatch(/[\x1b\x07\u009b\u202e\r]/);
    expect(hitRes.out.trimEnd().split('\n')).toHaveLength(3);

    const noShelf = renderSearch(q, false, { terms: ['hello'], total: 0, groups: [], surfacedIds: [], skipped: [], conflicts: [] }, p, true);
    expect(noShelf.err).not.toMatch(/[\x1b\x07\u009b\u202e\r]/);
    expect(noShelf.err.trimEnd().split('\n')).toHaveLength(1);

    const noTerms = renderSearch(q, false, { terms: [], total: 0, groups: [], surfacedIds: [], skipped: [], conflicts: [] }, p, false);
    expect(noTerms.err).not.toMatch(/[\x1b\x07\u009b\u202e\r]/);

    const miss = renderSearch(q, false, { terms: ['hello'], total: 0, groups: [], surfacedIds: [], skipped: [], conflicts: [] }, p, false);
    expect(miss.err).not.toMatch(/[\x1b\x07\u009b\u202e\r]/);

    const hidden = renderSearch(q, false, { terms: ['hello'], total: 2, groups: [], surfacedIds: [], skipped: [], conflicts: [] }, p, false);
    expect(hidden.err).not.toMatch(/[\x1b\x07\u009b\u202e\r]/);
  });

  test('renderSearch cleans control and bidi override chars in group shelf, desc, and hit text (#683)', () => {
    const res = renderSearch('hello', false, {
      terms: ['hello'],
      total: 1,
      groups: [{
        role: 'a\r\x1b[31m',
        shelf: 'a\r\x1b[31m',
        desc: 'd\x1b[31m\r\u2028x',
        descMatched: false,
        hits: [{ id: 'abc123', score: 1, text: 'h\x1b[31m\r\u2028\u202ez', matched: 1 }],
      }],
      surfacedIds: ['abc123'],
      skipped: [],
      conflicts: [],
    });
    expect(res.out).not.toMatch(/[\x1b\r\u2028\u202e]/);
    expect(res.out).toContain('a [31m');
    expect(res.out).toContain('d[31m x');
    expect(res.out).toContain('h[31m z');
  });
});
