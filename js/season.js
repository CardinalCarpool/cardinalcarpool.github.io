// Seasonal theme ("holiday": string lights + snow, or "default"), switched from the admin dashboard.
// Loaded in <head> so the theme is applied before the page paints. The last theme the backend sent
// is remembered on this device; the ride list response carries the current one.
(function () {
  const KEY = 'cc_season';
  const THEMES = ['holiday', 'default'];
  const DEFAULT = 'holiday';
  const root = document.documentElement;
  let snow = null;

  function stored() {
    try { const v = localStorage.getItem(KEY); return THEMES.includes(v) ? v : DEFAULT; } catch (e) { return DEFAULT; }
  }

  function set(theme) {
    if (!THEMES.includes(theme)) theme = DEFAULT;
    try { localStorage.setItem(KEY, theme); } catch (e) { /* storage unavailable */ }
    root.dataset.season = theme;
    if (document.body) decorate();
  }

  // ---------- decorations ----------
  function decorate() {
    const on = root.dataset.season === 'holiday';
    const header = document.querySelector('.site-header');
    let lights = document.querySelector('.holiday-lights');
    if (on && header && !lights) {
      lights = document.createElement('div');
      lights.className = 'holiday-lights';
      lights.setAttribute('aria-hidden', 'true');
      const n = Math.max(12, Math.min(40, Math.round(window.innerWidth / 42)));
      lights.innerHTML = Array.from({ length: n }, (_, i) => `<i style="--i:${i}"></i>`).join('');
      header.prepend(lights);
    } else if (!on && lights) {
      lights.remove();
    }
    if (on) startSnow(); else stopSnow();
  }

  function startSnow() {
    if (snow || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'snow';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    let w = 0, h = 0, flakes = [], raf = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    function size() {
      w = window.innerWidth; h = window.innerHeight;
      canvas.width = w * dpr; canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.round(Math.min(90, Math.max(30, (w * h) / 16000)));
      while (flakes.length < count) flakes.push(flake(true));
      flakes.length = count;
    }
    function flake(anywhere) {
      return {
        x: Math.random() * w, y: anywhere ? Math.random() * h : -10,
        r: 1 + Math.random() * 2.6, vy: 0.35 + Math.random() * 0.9,
        drift: Math.random() * Math.PI * 2, o: 0.45 + Math.random() * 0.5,
      };
    }
    function frame() {
      ctx.clearRect(0, 0, w, h);
      for (const f of flakes) {
        f.y += f.vy; f.drift += 0.01; f.x += Math.sin(f.drift) * 0.4;
        if (f.y > h + 10) Object.assign(f, flake(false));
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255,255,255,${f.o})`;
        ctx.shadowColor = 'rgba(90,110,140,0.75)'; // keeps flakes visible over the white cards
        ctx.shadowBlur = 3;
        ctx.fill();
      }
      raf = requestAnimationFrame(frame);
    }
    const onVis = () => { cancelAnimationFrame(raf); if (!document.hidden) raf = requestAnimationFrame(frame); };
    window.addEventListener('resize', size);
    document.addEventListener('visibilitychange', onVis);
    size();
    raf = requestAnimationFrame(frame);
    snow = () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', size);
      document.removeEventListener('visibilitychange', onVis);
      canvas.remove();
    };
  }

  function stopSnow() {
    if (snow) { snow(); snow = null; }
  }

  root.dataset.season = stored();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorate);
  else decorate();

  window.Season = { set, get: () => root.dataset.season, THEMES };
})();
