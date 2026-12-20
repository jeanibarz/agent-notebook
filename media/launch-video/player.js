/* Live playback shell. In render mode (?render=1) it does nothing: the frame grabber calls
 * film.seek(t) itself. Otherwise the audio element is the clock, so picture and sound cannot
 * drift apart; without audio it falls back to the performance clock. */
(function () {
  const render = /[?&]render=1/.test(location.search);
  document.documentElement.classList.toggle('render', render);
  const stage = document.getElementById('stage');
  const frame = document.getElementById('frame');

  function fit() {
    if (render) { stage.style.transform = 'none'; return; }
    const s = frame.clientWidth / FILM.W;
    stage.style.transform = 'scale(' + s + ')';
  }
  window.addEventListener('resize', fit);
  if (window.ResizeObserver) new ResizeObserver(fit).observe(frame);

  let booted = false;
  window.addEventListener('DOMContentLoaded', boot);
  if (document.readyState !== 'loading') boot();
  function boot() {
    if (booted) return; booted = true;
    FILM.ready();
    fit();
    if (render) return;

    const audio = document.getElementById('audio');
    const btn = document.getElementById('play');
    const bar = document.getElementById('scrub');
    const clock = document.getElementById('clock');
    const cc = document.getElementById('cc');
    const audioSourceReady = () => Boolean(audio && audio.src && !audio.error);
    const hasAudio = () => audioSourceReady() && audio.readyState > 0;
    let playing = false, t = 0, last = 0, rafId = 0, pendingSync = false;

    const fmt = (s) => {
      const c = Math.max(0, s);
      return Math.floor(c / 60) + ':' + String(Math.floor(c % 60)).padStart(2, '0');
    };
    const playLabel = () => (playing ? 'Pause' : (t >= FILM.duration ? 'Replay' : 'Play'));
    function cancelLoop() {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    }
    function scheduleLoop() {
      cancelLoop();
      if (playing) rafId = requestAnimationFrame(loop);
    }
    function paint() {
      t = Math.max(0, Math.min(FILM.duration, t));
      FILM.seek(t);
      bar.value = String(Math.round((t / FILM.duration) * 1000));
      bar.setAttribute('aria-valuetext', fmt(t) + ' of ' + fmt(FILM.duration));
      clock.textContent = fmt(t) + ' / ' + fmt(FILM.duration);
    }
    function loop(now) {
      rafId = 0;
      if (!playing) return;
      if (hasAudio() && !audio.paused) t = audio.currentTime;
      else {
        const dt = Math.max(0, Math.min(0.1, (now - last) / 1000));
        t += dt;
      }
      last = now;
      if (t >= FILM.duration) { t = FILM.duration; setPlaying(false); }
      paint();
      scheduleLoop();
    }
    function syncReadyAudio() {
      if (!hasAudio()) return;
      pendingSync = false;
      audio.currentTime = t;
      if (playing && audio.paused) audio.play().catch(() => {});
    }
    function setPlaying(on) {
      playing = on;
      btn.textContent = playLabel();
      btn.setAttribute('aria-pressed', String(on));
      document.documentElement.classList.toggle('playing', on);
      if (on) {
        if (t >= FILM.duration) t = 0;
        if (audioSourceReady()) {
          if (audio.readyState > 0) audio.currentTime = t;
          else pendingSync = true;
          audio.play().catch(() => {});
        }
        last = performance.now();
        scheduleLoop();
      } else {
        cancelLoop();
        pendingSync = false;
        if (audioSourceReady()) audio.pause();
      }
    }
    if (audio) {
      audio.addEventListener('loadedmetadata', () => { if (pendingSync) syncReadyAudio(); });
      audio.addEventListener('canplay', () => { if (pendingSync) syncReadyAudio(); });
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && playing) last = performance.now();
    });
    btn.addEventListener('click', () => setPlaying(!playing));
    frame.addEventListener('click', () => setPlaying(!playing));
    bar.addEventListener('input', () => {
      t = (Number(bar.value) / 1000) * FILM.duration;
      if (hasAudio()) audio.currentTime = t;
      btn.textContent = playLabel();
      paint();
    });
    if (cc) cc.addEventListener('change', () => document.documentElement.classList.toggle('nocc', !cc.checked));
    document.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && e.target === document.body) { e.preventDefault(); setPlaying(!playing); }
    });
    // Poster frame: open on a representative still instead of an empty first frame.
    t = FILM.poster || 0; paint(); t = 0;
  }
})();
