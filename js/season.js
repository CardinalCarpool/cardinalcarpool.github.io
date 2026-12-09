// Seasonal theme ("holiday": string lights, or "default"), switched from the admin dashboard.
// Loaded in <head> so the theme is applied before the page paints. The last theme the backend sent
// is remembered on this device; the ride list response carries the current one.
(function () {
  const KEY = 'cc_season';
  const THEMES = ['holiday', 'default'];
  const DEFAULT = 'holiday';
  const root = document.documentElement;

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
      lights.style.setProperty('--n', n); // the wire repeats once per bulb
      lights.innerHTML = Array.from({ length: n }, (_, i) => `<i style="--i:${i}"></i>`).join('');
      header.prepend(lights);
    } else if (!on && lights) {
      lights.remove();
    }
  }

  root.dataset.season = stored();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorate);
  else decorate();

  window.Season = { set, get: () => root.dataset.season, THEMES };
})();
