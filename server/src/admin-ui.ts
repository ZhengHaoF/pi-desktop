/**
 * Single-file Web Admin Console for the Pi Relay official account service.
 *
 * `renderAdminHtml()` returns one self-contained HTML page (CSS, vanilla JS and
 * SVG icons are all inlined) served from `GET /admin` under the CSP
 * `default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
 * img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'`.
 *
 * Security posture:
 * - No external URL of any kind (no CDN, no webfont, no library, no `xmlns`).
 * - The admin token lives in memory, optionally in `sessionStorage` for the
 *   current tab. It is never written to `localStorage`, to the URL, or to the
 *   returned markup.
 * - Every dynamic value inserted as HTML goes through `escapeHtml()`;
 *   notifications use `textContent`.
 * - All API paths are same-origin `/v1/admin/*` and identify users/devices with
 *   `encodeURIComponent(...)` segments.
 */

/** Inline SVG icon set — stroke-based, `currentColor`, no external files. */
const ICONS = {
  logo: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.1"></circle><path d="M12 2.8v3.5M12 17.7v3.5M2.8 12h3.5M17.7 12h3.5"></path><circle cx="12" cy="2.9" r="1.1" fill="currentColor" stroke="none"></circle><circle cx="12" cy="21.1" r="1.1" fill="currentColor" stroke="none"></circle><circle cx="2.9" cy="12" r="1.1" fill="currentColor" stroke="none"></circle><circle cx="21.1" cy="12" r="1.1" fill="currentColor" stroke="none"></circle></svg>',
  eye: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.3 12S5.9 5.9 12 5.9 21.7 12 21.7 12 18.1 18.1 12 18.1 2.3 12 2.3 12Z"></path><circle cx="12" cy="12" r="2.7"></circle></svg>',
  eyeOff:
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l16 16"></path><path d="M9.8 5.2A9.6 9.6 0 0 1 12 5c6.1 0 9.7 7 9.7 7a17.6 17.6 0 0 1-3.2 4.1"></path><path d="M6.4 7.3A17.5 17.5 0 0 0 2.3 12s3.6 7 9.7 7a9.9 9.9 0 0 0 3.9-.8"></path><path d="M10.3 10.4a2.5 2.5 0 0 0 3.4 3.4"></path></svg>',
  refresh:
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.2 11.2a8.2 8.2 0 1 0-2.6 5.8"></path><path d="M20.2 4.6v6.6h-6.6"></path></svg>',
  broom:
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"></path><path d="M9.6 7V4.9c0-.7.6-1.3 1.3-1.3h2.2c.7 0 1.3.6 1.3 1.3V7"></path><path d="M6.5 7l.9 11.9c.05.9.8 1.6 1.7 1.6h5.8c.9 0 1.65-.7 1.7-1.6L17.5 7"></path><path d="M10.5 11v6M13.5 11v6"></path></svg>',
  logout:
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.8 4.6h3.3c.8 0 1.4.6 1.4 1.4v12c0 .8-.6 1.4-1.4 1.4h-3.3"></path><path d="M10.4 8.4 6.9 12l3.5 3.6"></path><path d="M6.9 12h8"></path></svg>',
  search:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.4"></circle><path d="m15.9 15.9 4.3 4.3"></path></svg>',
  copy: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.4"></rect><path d="M15 6.4V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h.4"></path></svg>',
  close:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6.4 6.4l11.2 11.2M17.6 6.4 6.4 17.6"></path></svg>',
  prev: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.2 5.8 8 12l6.2 6.2"></path></svg>',
  next: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.8 5.8 16 12l-6.2 6.2"></path></svg>',
} as const;

/** All styling. Warm neutral surfaces, terracotta accent, light + dark. */
const ADMIN_STYLES = `
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
:root {
  color-scheme: light;
  --bg: #faf8f5;
  --bg-panel: #ffffff;
  --bg-sunken: #f5f2ed;
  --bg-hover: #f1ece5;
  --border: #e8e2d9;
  --border-strong: #d9d1c5;
  --text: #241f1b;
  --text-muted: #6d655e;
  --text-faint: #948b83;
  --accent: #b85630;
  --accent-hover: #a34a27;
  --accent-soft: rgba(184, 86, 48, 0.1);
  --accent-ring: rgba(184, 86, 48, 0.26);
  --ok: #1c7a58;
  --ok-soft: rgba(28, 122, 88, 0.1);
  --ok-border: rgba(28, 122, 88, 0.24);
  --warn: #9a6a0d;
  --warn-soft: rgba(154, 106, 13, 0.12);
  --warn-border: rgba(154, 106, 13, 0.26);
  --danger: #b23a4b;
  --danger-soft: rgba(178, 58, 75, 0.1);
  --danger-border: rgba(178, 58, 75, 0.24);
  --shadow-sm: 0 1px 2px rgba(36, 31, 27, 0.05);
  --shadow-md: 0 10px 30px -14px rgba(36, 31, 27, 0.22), 0 1px 2px rgba(36, 31, 27, 0.06);
  --drawer-shadow: -18px 0 40px -28px rgba(36, 31, 27, 0.4);
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #14120f;
    --bg-panel: #1c1916;
    --bg-sunken: #221e1a;
    --bg-hover: #292420;
    --border: #2e2925;
    --border-strong: #3d3630;
    --text: #f2ede6;
    --text-muted: #a89f96;
    --text-faint: #857b72;
    --accent: #d3703f;
    --accent-hover: #e08150;
    --accent-soft: rgba(211, 112, 63, 0.14);
    --accent-ring: rgba(211, 112, 63, 0.32);
    --ok: #46b98d;
    --ok-soft: rgba(70, 185, 141, 0.14);
    --ok-border: rgba(70, 185, 141, 0.3);
    --warn: #d9a33f;
    --warn-soft: rgba(217, 163, 63, 0.14);
    --warn-border: rgba(217, 163, 63, 0.3);
    --danger: #e0717f;
    --danger-soft: rgba(224, 113, 127, 0.14);
    --danger-border: rgba(224, 113, 127, 0.3);
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.4);
    --shadow-md: 0 12px 32px -16px rgba(0, 0, 0, 0.75), 0 1px 2px rgba(0, 0, 0, 0.4);
    --drawer-shadow: -18px 0 44px -28px rgba(0, 0, 0, 0.85);
  }
}
[hidden] { display: none !important; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
h1, h2, h3, p { margin: 0; }
button { font: inherit; color: inherit; }
input { font: inherit; }
.mono { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; font-size: 0.95em; }
.tnum { font-variant-numeric: tabular-nums; }
.noscript { margin: 0; padding: 14px 18px; background: var(--warn-soft); color: var(--warn); font-size: 13px; text-align: center; border-bottom: 1px solid var(--warn-border); }

/* ---------- buttons / pills ---------- */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 14px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.12s ease;
}
.btn:hover { background: var(--bg-hover); }
.btn:active { transform: translateY(1px); }
.btn:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 2px; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; transform: none; }
.btn svg { flex: none; }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn-ghost { background: transparent; }
.btn-ghost:hover { background: var(--bg-hover); }
.btn-danger { background: var(--danger); border-color: var(--danger); color: #fff; }
.btn-danger:hover { filter: brightness(1.06); }
.btn.is-danger { background: transparent; border-color: var(--border); color: var(--danger); }
.btn.is-danger:hover { background: var(--danger-soft); border-color: var(--danger-border); }
.btn-sm { height: 30px; padding: 0 10px; font-size: 12.5px; border-radius: 8px; }
.btn-block { width: 100%; height: 38px; }
.icon-btn {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex: none;
  border-radius: 8px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.icon-btn:hover { background: var(--bg-hover); color: var(--text); }
.icon-btn:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 1px; }
.link-btn {
  flex: none;
  border: 0;
  background: none;
  padding: 3px 7px;
  border-radius: 6px;
  color: var(--text-muted);
  font-size: 12.5px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.link-btn:hover { background: var(--bg-hover); color: var(--text); }
.link-btn:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 1px; }
.link-btn.is-danger { color: var(--danger); }
.link-btn.is-danger:hover { background: var(--danger-soft); }
.link-btn.is-ok { color: var(--ok); }
.link-btn.is-ok:hover { background: var(--ok-soft); }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 21px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.01em;
  white-space: nowrap;
}
.pill--ok { color: var(--ok); background: var(--ok-soft); border-color: var(--ok-border); }
.pill--warn { color: var(--warn); background: var(--warn-soft); border-color: var(--warn-border); }
.pill--danger { color: var(--danger); background: var(--danger-soft); border-color: var(--danger-border); }
.pill--neutral { color: var(--text-muted); background: var(--bg-sunken); border-color: var(--border); }
.dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; flex: none; }
.pill--ok .dot { animation: pulse 2.6s ease-in-out infinite; }

/* ---------- token gate ---------- */
.gate {
  min-height: 100vh;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 32px 18px;
  background:
    radial-gradient(60% 46% at 50% 0%, var(--accent-soft), transparent 72%),
    var(--bg);
}
.gate-card {
  width: 100%;
  max-width: 400px;
  padding: 28px 26px 22px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 16px;
  box-shadow: var(--shadow-md);
  animation: rise 0.32s cubic-bezier(0.22, 0.68, 0, 1) both;
}
.gate-mark {
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  margin-bottom: 16px;
  border-radius: 12px;
  border: 1px solid var(--accent-ring);
  background: var(--accent-soft);
  color: var(--accent);
}
.gate-card h1 { font-size: 19px; font-weight: 600; letter-spacing: -0.01em; }
.gate-sub { margin-top: 6px; color: var(--text-muted); font-size: 13px; }
.field { display: block; margin-top: 20px; }
.field-label { display: block; margin-bottom: 6px; font-size: 12px; font-weight: 500; color: var(--text-muted); }
.input-wrap { position: relative; display: block; }
.input-wrap input {
  width: 100%;
  height: 38px;
  padding: 0 42px 0 12px;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--bg);
  color: var(--text);
  font-size: 13.5px;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.input-wrap input::placeholder { color: var(--text-faint); }
.input-wrap input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
.eye {
  position: absolute;
  top: 50%;
  right: 5px;
  transform: translateY(-50%);
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
}
.eye:hover { background: var(--bg-hover); color: var(--text); }
.eye:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 1px; }
.check { display: flex; align-items: center; gap: 8px; margin-top: 14px; font-size: 12.5px; color: var(--text-muted); cursor: pointer; user-select: none; }
.check input { width: 15px; height: 15px; margin: 0; accent-color: var(--accent); cursor: pointer; }
.gate-card .btn-block { margin-top: 18px; }
.err {
  margin-top: 14px;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12.5px;
  line-height: 1.5;
}
.gate-note { margin-top: 16px; color: var(--text-faint); font-size: 11.5px; line-height: 1.55; }

/* ---------- app shell ---------- */
.app { min-height: 100vh; display: flex; flex-direction: column; }
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 9px 22px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
  backdrop-filter: blur(10px);
}
@supports (background: color-mix(in srgb, red 50%, transparent)) {
  .topbar { background: color-mix(in srgb, var(--bg) 86%, transparent); }
}
.brand { display: flex; align-items: center; gap: 9px; font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
.brand-mark { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 8px; background: var(--accent); color: #fff; }
.topbar-flags { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.topbar-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-left: auto; }
.switch {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.switch:hover { background: var(--bg-hover); color: var(--text); }
.switch:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 1px; }
.switch[aria-checked="true"] { color: var(--accent); border-color: var(--accent-ring); background: var(--accent-soft); }
.switch-track { position: relative; width: 28px; height: 16px; flex: none; border-radius: 999px; background: var(--border-strong); transition: background 0.18s ease; }
.switch-knob { position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 999px; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.28); transition: transform 0.2s cubic-bezier(0.32, 0.72, 0, 1); }
.switch[aria-checked="true"] .switch-track { background: var(--accent); }
.switch[aria-checked="true"] .switch-knob { transform: translateX(12px); }
.main { display: flex; flex-direction: column; gap: 16px; width: 100%; max-width: 1180px; margin: 0 auto; padding: 20px 22px 64px; }

/* ---------- KPI strip ---------- */
.kpis { display: flex; flex-wrap: wrap; gap: 12px; }
.kpi {
  display: flex;
  flex: 1 1 150px;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 13px 14px 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-panel);
  box-shadow: var(--shadow-sm);
}
.kpi--smtp { flex: 1 1 280px; }
.kpi-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.kpi-label { font-size: 11.5px; font-weight: 500; color: var(--text-muted); letter-spacing: 0.02em; }
.kpi-value { font-size: 25px; font-weight: 600; line-height: 1.15; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.kpi-value small { margin-left: 5px; font-size: 12px; font-weight: 500; letter-spacing: 0; color: var(--text-faint); }
.kpi-caption { font-size: 11.5px; color: var(--text-faint); font-variant-numeric: tabular-nums; }
.kpi-value--ok { color: var(--ok); }
.kpi-value--warn { color: var(--warn); }
.kpi-value--danger { color: var(--danger); }
.bars { display: flex; flex-direction: column; gap: 6px; }
.bar-row { display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; align-items: center; gap: 8px; font-size: 11px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.bar { height: 6px; border: 1px solid var(--border); border-radius: 999px; background: var(--bg-sunken); overflow: hidden; }
.bar i { display: block; height: 100%; width: 0; border-radius: 999px; background: var(--accent); transition: width 0.45s cubic-bezier(0.32, 0.72, 0, 1); }
.bar.is-warn i { background: var(--warn); }
.bar.is-danger i { background: var(--danger); }
.bar-num { color: var(--text-faint); font-variant-numeric: tabular-nums; }
.skeleton { display: block; height: 12px; border-radius: 6px; background: linear-gradient(90deg, var(--bg-sunken), var(--bg-hover), var(--bg-sunken)); background-size: 220% 100%; animation: shimmer 1.5s linear infinite; }
.skeleton--lg { height: 22px; border-radius: 7px; }

/* ---------- tabs ---------- */
.tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--border); }
.tab {
  margin-bottom: -1px;
  padding: 9px 12px 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}
.tab:hover { color: var(--text); }
.tab:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: -2px; border-radius: 6px 6px 0 0; }
.tab[aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent); }

/* ---------- panel / toolbar ---------- */
.panel { border: 1px solid var(--border); border-radius: 12px; background: var(--bg-panel); box-shadow: var(--shadow-sm); overflow: hidden; }
.toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px 14px; border-bottom: 1px solid var(--border); }
.search-wrap { position: relative; display: inline-flex; align-items: center; flex: 1 1 220px; max-width: 320px; }
.search-wrap svg { position: absolute; left: 9px; color: var(--text-faint); pointer-events: none; }
.search-wrap input {
  width: 100%;
  height: 32px;
  padding: 0 10px 0 29px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.search-wrap input::placeholder { color: var(--text-faint); }
.search-wrap input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
.seg { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-sunken); }
.seg button {
  padding: 4px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  font-size: 12.5px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.seg button:hover { color: var(--text); }
.seg button:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 1px; }
.seg button[aria-selected="true"] { background: var(--bg-panel); color: var(--text); box-shadow: var(--shadow-sm); }
.toolbar-count { margin-left: auto; color: var(--text-faint); font-size: 12px; font-variant-numeric: tabular-nums; }

/* ---------- tables ---------- */
.table-wrap { overflow-x: auto; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th {
  padding: 9px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-sunken);
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.03em;
  text-align: left;
  white-space: nowrap;
}
.table td { padding: 10px 14px; border-bottom: 1px solid var(--border); vertical-align: middle; }
.table tbody tr:last-child td { border-bottom: 0; }
.table tbody tr { transition: background 0.12s ease; }
.table tbody tr:hover { background: var(--bg-hover); }
.table--users { min-width: 840px; }
.table--users tbody tr { cursor: pointer; }
.table--audit { min-width: 720px; }
.cell-email-main { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.email-text { font-weight: 500; word-break: break-all; }
.cell-id { display: block; margin-top: 2px; color: var(--text-faint); font-size: 11px; }
.cell-status { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.cell-time { color: var(--text-muted); font-size: 12.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.cell-target { color: var(--text-muted); font-size: 12.5px; word-break: break-all; }
.cell-detail { max-width: 340px; color: var(--text-muted); font-size: 12.5px; overflow-wrap: anywhere; }
.cell-ip { color: var(--text-faint); font-size: 12px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.th-actions { text-align: right; }
.th-sub { margin-left: 6px; color: var(--text-faint); font-size: 10.5px; font-weight: 400; letter-spacing: 0; opacity: 0.85; }
.row-actions { display: flex; align-items: center; gap: 2px; justify-content: flex-end; flex-wrap: nowrap; }
.devcount { display: inline-flex; align-items: baseline; gap: 4px; color: var(--text-muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.devcount b { color: var(--ok); font-weight: 600; }
.devcount-sep { color: var(--text-faint); }
.empty { padding: 34px 14px; color: var(--text-faint); font-size: 13px; text-align: center; }

/* ---------- pager ---------- */
.pager { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-top: 1px solid var(--border); }
.pager-info { margin-right: auto; color: var(--text-faint); font-size: 12px; font-variant-numeric: tabular-nums; }

/* ---------- drawer ---------- */
.drawer-backdrop { position: fixed; inset: 0; z-index: 40; background: rgba(24, 20, 17, 0.38); opacity: 0; transition: opacity 0.22s ease; }
.drawer-backdrop.is-open { opacity: 1; }
.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 41;
  display: flex;
  flex-direction: column;
  width: min(460px, 100vw);
  border-left: 1px solid var(--border);
  background: var(--bg-panel);
  box-shadow: var(--drawer-shadow);
  transform: translateX(100%);
  transition: transform 0.26s cubic-bezier(0.32, 0.72, 0, 1);
}
.drawer.is-open { transform: none; }
.drawer-inner { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.drawer-head { display: flex; align-items: flex-start; gap: 10px; padding: 16px 18px; border-bottom: 1px solid var(--border); }
.drawer-head-main { min-width: 0; flex: 1; }
.drawer-title { font-size: 15px; font-weight: 600; word-break: break-all; }
.drawer-sub { display: flex; align-items: center; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
.drawer-sub-note { color: var(--text-faint); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.drawer-body { display: flex; flex-direction: column; gap: 16px; padding: 16px 18px 30px; overflow-y: auto; }
.drawer-empty { color: var(--text-faint); font-size: 12.5px; }
.quick { display: flex; flex-wrap: wrap; gap: 6px; }
.section-title { color: var(--text-muted); font-size: 12px; font-weight: 600; letter-spacing: 0.02em; }
.meta { overflow: hidden; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-panel); }
.meta-row { display: grid; grid-template-columns: 78px minmax(0, 1fr); gap: 10px; align-items: center; padding: 8px 12px; font-size: 12.5px; }
.meta-row + .meta-row { border-top: 1px solid var(--border); }
.meta-key { color: var(--text-faint); font-size: 11.5px; }
.meta-val { display: flex; align-items: center; gap: 6px; min-width: 0; word-break: break-all; }
.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  flex: none;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
  color: var(--text-muted);
  font-size: 11px;
  cursor: pointer;
}
.copy-btn:hover { background: var(--bg-hover); color: var(--text); }
.device { display: flex; flex-direction: column; gap: 7px; padding: 11px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-panel); }
.device + .device { margin-top: 8px; }
.device-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.device-id { color: var(--text-muted); font-size: 12px; word-break: break-all; }
.device-meta { display: flex; flex-wrap: wrap; gap: 3px 12px; font-size: 11.5px; color: var(--text-faint); font-variant-numeric: tabular-nums; }
.meta-inline { display: inline-flex; align-items: baseline; gap: 4px; }
.meta-inline-k { color: var(--text-faint); }
.device-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.device-foot-note { color: var(--text-faint); font-size: 11px; }

/* ---------- modal ---------- */
.modal-backdrop { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 20px; background: rgba(24, 20, 17, 0.42); animation: fade-in 0.16s ease both; }
.modal { width: 100%; max-width: 420px; padding: 20px; border: 1px solid var(--border); border-radius: 14px; background: var(--bg-panel); box-shadow: var(--shadow-md); animation: rise 0.2s cubic-bezier(0.22, 0.68, 0, 1) both; }
.modal h2 { font-size: 15.5px; font-weight: 600; }
.modal-body { margin-top: 8px; color: var(--text-muted); font-size: 13px; line-height: 1.6; word-break: break-word; }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
.modal .field { margin-top: 14px; }
.modal .input-wrap input { padding: 0 12px; }
body.modal-open { overflow: hidden; }

/* ---------- toasts ---------- */
.toasts { position: fixed; top: 14px; right: 14px; z-index: 90; display: flex; flex-direction: column; gap: 8px; width: min(340px, calc(100vw - 28px)); pointer-events: none; }
.toast { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-panel); box-shadow: var(--shadow-md); font-size: 12.5px; pointer-events: auto; animation: toast-in 0.22s cubic-bezier(0.22, 0.68, 0, 1) both; }
.toast.is-out { animation: toast-out 0.18s ease both; }
.toast-dot { width: 7px; height: 7px; margin-top: 6px; flex: none; border-radius: 999px; background: var(--accent); }
.toast--ok { border-color: var(--ok-border); }
.toast--ok .toast-dot { background: var(--ok); }
.toast--warn { border-color: var(--warn-border); }
.toast--warn .toast-dot { background: var(--warn); }
.toast--danger { border-color: var(--danger-border); }
.toast--danger .toast-dot { background: var(--danger); }
.toast-text { min-width: 0; word-break: break-word; }

/* ---------- motion ---------- */
@keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
@keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes toast-in { from { opacity: 0; transform: translateY(-6px) scale(0.985); } to { opacity: 1; transform: none; } }
@keyframes toast-out { to { opacity: 0; transform: translateY(-4px); } }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
@keyframes shimmer { from { background-position: 220% 0; } to { background-position: -220% 0; } }

/* ---------- responsive ---------- */
@media (max-width: 880px) {
  .topbar-flags { display: none; }
}
@media (max-width: 700px) {
  .topbar { padding: 9px 13px; }
  .topbar-actions { width: 100%; margin-left: 0; }
  .main { padding: 14px 13px 52px; }
  .kpi-value { font-size: 22px; }
  .search-wrap { max-width: none; }
  .toolbar-count { margin-left: 0; }
}
@media (max-width: 520px) {
  .switch-label { display: none; }
  .switch { padding: 0 8px; }
  .topbar-actions .btn-sm { padding: 0 8px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}
`;

/** All behaviour. Plain ES5-flavoured JS: no dependencies, no template literals. */
const ADMIN_SCRIPT = `
(function () {
  "use strict";

  var STORAGE_KEY = "pi.relay.admin.token";
  var PAGE_SIZE = 50;
  var AUTO_REFRESH_MS = 30000;
  var SEARCH_DEBOUNCE_MS = 280;
  var TOAST_MS = 3400;
  var ICON_COPY = '${ICONS.copy}';
  var ICON_CLOSE = '${ICONS.close}';

  var state = {
    token: "",
    overview: null,
    users: [],
    usersTotal: 0,
    limit: PAGE_SIZE,
    offset: 0,
    search: "",
    filter: "all",
    tab: "users",
    audit: [],
    detail: null,
    detailUserId: null,
    autoRefresh: false,
    autoTimer: null,
    searchTimer: null,
    busy: false
  };

  var PATHS = {
    overview: "/v1/admin/overview",
    audit: "/v1/admin/audit?limit=100",
    prune: "/v1/admin/prune",
    users: function () {
      return "/v1/admin/users?search=" + encodeURIComponent(state.search) +
        "&filter=" + encodeURIComponent(state.filter) +
        "&limit=" + state.limit +
        "&offset=" + state.offset;
    },
    user: function (userId) { return "/v1/admin/users/" + encodeURIComponent(userId); },
    verify: function (userId) { return "/v1/admin/users/" + encodeURIComponent(userId) + "/verify"; },
    disable: function (userId) { return "/v1/admin/users/" + encodeURIComponent(userId) + "/disable"; },
    enable: function (userId) { return "/v1/admin/users/" + encodeURIComponent(userId) + "/enable"; },
    kick: function (userId) { return "/v1/admin/users/" + encodeURIComponent(userId) + "/kick"; },
    revoke: function (userId, deviceId) {
      return "/v1/admin/users/" + encodeURIComponent(userId) + "/devices/" + encodeURIComponent(deviceId) + "/revoke";
    }
  };

  /* ---------- tiny utils ---------- */

  function byId(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toNumber(value) {
    if (typeof value === "number" && isFinite(value)) return value;
    var parsed = Number(value);
    return isFinite(parsed) ? parsed : 0;
  }

  function formatNumber(value) {
    var number = toNumber(value);
    var negative = number < 0;
    var digits = String(Math.abs(Math.round(number)));
    var out = "";
    var count = 0;
    for (var i = digits.length - 1; i >= 0; i -= 1) {
      out = digits.charAt(i) + out;
      count += 1;
      if (count % 3 === 0 && i > 0) out = "," + out;
    }
    return (negative ? "-" : "") + out;
  }

  function pad2(value) {
    return value < 10 ? "0" + value : String(value);
  }

  function formatTime(value) {
    if (value === null || value === undefined || value === "") return "—";
    var date = new Date(value);
    if (isNaN(date.getTime())) return String(value);
    return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) +
      " " + pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  }

  function percent(used, max) {
    if (!max || max <= 0) return 0;
    var value = (used / max) * 100;
    if (!isFinite(value) || value < 0) return 0;
    return value > 100 ? 100 : value;
  }

  function shortId(id) {
    var text = String(id === null || id === undefined ? "" : id);
    return text.length > 14 ? text.slice(0, 8) + "…" + text.slice(-4) : text;
  }

  function UiError(code, message) {
    var error = new Error(message || "请求失败");
    error.code = code || "error";
    return error;
  }

  function errorMessage(error) {
    if (!error) return "操作失败，请重试";
    if (error.code === "rate_limited") return "请求过于频繁，已触发限流，请稍后再试";
    if (error.code === "network") return "网络异常，无法连接 Relay 服务";
    return error.message || "操作失败，请重试";
  }

  /* ---------- HTTP ---------- */

  function api(path, options) {
    var opts = options || {};
    var headers = { Authorization: "Bearer " + state.token, Accept: "application/json" };
    var init = { method: opts.method || "GET", headers: headers, cache: "no-store", credentials: "same-origin" };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).then(
      function (response) {
        return response.text().then(function (text) {
          var data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (parseError) {
              data = null;
            }
          }
          if (response.status === 401) {
            handleUnauthorized();
            throw UiError("unauthorized", "登录状态已失效，请重新输入管理口令");
          }
          if (response.status === 429) {
            throw UiError("rate_limited", "请求过于频繁，已触发限流，请稍后再试");
          }
          if (!response.ok) {
            var info = (data && data.error) || {};
            throw UiError(info.code || "http_" + response.status, info.message || "请求失败（HTTP " + response.status + "）");
          }
          return data;
        });
      },
      function () {
        throw UiError("network", "网络异常，无法连接 Relay 服务");
      }
    );
  }

  function reportError(error) {
    if (!error) return;
    if (error.code === "unauthorized") return;
    toast(errorMessage(error), error.code === "rate_limited" ? "warn" : "danger");
  }

  /* ---------- toasts ---------- */

  function toast(message, kind) {
    var host = byId("toasts");
    if (!host) return;
    var node = document.createElement("div");
    node.className = "toast toast--" + (kind || "ok");
    var dot = document.createElement("span");
    dot.className = "toast-dot";
    var text = document.createElement("span");
    text.className = "toast-text";
    text.textContent = String(message);
    node.appendChild(dot);
    node.appendChild(text);
    host.appendChild(node);
    window.setTimeout(function () {
      node.className += " is-out";
      window.setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, 220);
    }, TOAST_MS);
  }

  /* ---------- token gate ---------- */

  function showGateError(message) {
    var box = byId("gate-error");
    if (!box) return;
    box.textContent = message || "";
    box.hidden = !message;
  }

  function hideGateError() {
    showGateError("");
  }

  function setGateBusy(busy) {
    var button = byId("gate-submit");
    button.disabled = busy;
    button.textContent = busy ? "验证中…" : "解锁";
  }

  function toggleTokenVisibility() {
    var input = byId("token");
    var button = byId("toggle-token");
    var reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    button.setAttribute("aria-pressed", reveal ? "true" : "false");
    button.setAttribute("aria-label", reveal ? "隐藏口令" : "显示口令");
    byId("eye-on").hidden = reveal;
    byId("eye-off").hidden = !reveal;
  }

  function readStoredToken() {
    try {
      return window.sessionStorage.getItem(STORAGE_KEY) || "";
    } catch (error) {
      return "";
    }
  }

  function rememberToken(token, remember) {
    try {
      if (remember) window.sessionStorage.setItem(STORAGE_KEY, token);
      else window.sessionStorage.removeItem(STORAGE_KEY);
    } catch (error) {
      /* private mode / disabled storage: keep the in-memory token only */
    }
  }

  function submitGate(event) {
    if (event && event.preventDefault) event.preventDefault();
    var input = byId("token");
    var remember = byId("remember");
    var token = (input.value || "").trim();
    hideGateError();
    if (!token) {
      showGateError("请输入管理口令");
      input.focus();
      return;
    }
    setGateBusy(true);
    state.token = token;
    api(PATHS.overview)
      .then(function () {
        rememberToken(token, Boolean(remember && remember.checked));
        setGateBusy(false);
        input.value = "";
        openApp();
        refreshAll(false);
      })
      .catch(function (error) {
        state.token = "";
        setGateBusy(false);
        if (error && error.code === "unauthorized") showGateError("口令无效或已过期，请重新输入");
        else showGateError(errorMessage(error));
        input.focus();
        input.select();
      });
  }

  function handleUnauthorized() {
    var app = byId("app");
    var wasOpen = app && !app.hidden;
    state.token = "";
    state.overview = null;
    state.users = [];
    state.usersTotal = 0;
    state.audit = [];
    state.detail = null;
    state.detailUserId = null;
    state.offset = 0;
    state.autoRefresh = false;
    stopAutoRefresh();
    byId("auto-refresh").setAttribute("aria-checked", "false");
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch (error) {
      /* ignore */
    }
    if (!wasOpen) return;
    closeDrawer();
    closeModal();
    app.hidden = true;
    byId("gate").hidden = false;
    byId("remember").checked = false;
    var input = byId("token");
    input.value = "";
    showGateError("登录已失效，请重新输入管理口令");
    input.focus();
  }

  function openApp() {
    byId("gate").hidden = true;
    byId("app").hidden = false;
    hideGateError();
    byId("search").value = state.search;
    applyTab(state.tab);
    applyFilter(state.filter);
    renderKpis();
    renderRelayState();
  }

  function logout(announce) {
    var app = byId("app");
    app.hidden = true;
    byId("gate").hidden = false;
    state.token = "";
    state.overview = null;
    state.users = [];
    state.usersTotal = 0;
    state.audit = [];
    state.detail = null;
    state.detailUserId = null;
    state.offset = 0;
    state.search = "";
    state.filter = "all";
    state.tab = "users";
    state.autoRefresh = false;
    stopAutoRefresh();
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch (error) {
      /* ignore */
    }
    closeDrawer();
    closeModal();
    byId("auto-refresh").setAttribute("aria-checked", "false");
    byId("search").value = "";
    applyTab("users");
    applyFilter("all");
    byId("remember").checked = false;
    byId("token").value = "";
    byId("token").type = "password";
    byId("toggle-token").setAttribute("aria-pressed", "false");
    byId("toggle-token").setAttribute("aria-label", "显示口令");
    byId("eye-on").hidden = false;
    byId("eye-off").hidden = true;
    hideGateError();
    byId("token").focus();
    if (announce) toast("已退出管理后台", "ok");
  }

  /* ---------- data loading ---------- */

  function loadOverview() {
    return api(PATHS.overview).then(function (data) {
      state.overview = data || {};
      renderKpis();
      renderRelayState();
      return data;
    });
  }

  function loadUsers() {
    return api(PATHS.users()).then(function (data) {
      state.users = (data && data.users) || [];
      state.usersTotal = data && typeof data.total === "number" ? data.total : state.users.length;
      renderUsers();
      return data;
    });
  }

  function loadAudit() {
    return api(PATHS.audit).then(function (data) {
      state.audit = (data && data.events) || [];
      renderAudit();
      return data;
    });
  }

  function loadDetail(userId) {
    return api(PATHS.user(userId)).then(function (data) {
      if (state.detailUserId !== userId) return data;
      state.detail = data || {};
      renderDrawer();
      return data;
    });
  }

  function refreshAll(announce) {
    var tasks = [loadOverview()];
    if (state.tab === "users") tasks.push(loadUsers());
    else tasks.push(loadAudit());
    if (state.detailUserId) tasks.push(loadDetail(state.detailUserId));
    return Promise.all(tasks).then(
      function () {
        if (announce) toast("数据已刷新", "ok");
      },
      function (error) {
        reportError(error);
      }
    );
  }

  /* ---------- KPI strip ---------- */

  function skeletonKpis() {
    var out = "";
    var widths = ["52%", "58%", "46%", "54%", "60%", "50%"];
    for (var i = 0; i < 6; i += 1) {
      out += '<article class="kpi"><span class="kpi-label skeleton" style="width:' + widths[i] + '"></span>' +
        '<span class="kpi-value skeleton skeleton--lg" style="width:38%"></span>' +
        '<span class="kpi-caption skeleton" style="width:' + widths[(i + 3) % 6] + '"></span></article>';
    }
    return out;
  }

  function kpiCard(options) {
    var tone = options.tone ? " kpi-value--" + options.tone : "";
    return '<article class="kpi"><span class="kpi-label">' + escapeHtml(options.label) + "</span>" +
      '<span class="kpi-value' + tone + '">' + formatNumber(options.value) + "</span>" +
      (options.caption ? '<span class="kpi-caption">' + escapeHtml(options.caption) + "</span>" : "") +
      "</article>";
  }

  function barRow(label, used, max, value) {
    var tone = value >= 90 ? " is-danger" : value >= 75 ? " is-warn" : "";
    return '<div class="bar-row"><span class="bar-label">' + escapeHtml(label) + "</span>" +
      '<div class="bar' + tone + '"><i style="width:' + value.toFixed(1) + '%"></i></div>' +
      '<span class="bar-num">' + formatNumber(used) + " / " + (max ? formatNumber(max) : "∞") + "</span></div>";
  }

  function smtpCard(smtp) {
    var dayUsed = toNumber(smtp.sentLastDay);
    var dayMax = toNumber(smtp.maxPerDay);
    var hourUsed = toNumber(smtp.sentLastHour);
    var hourMax = toNumber(smtp.maxPerHour);
    var failed = toNumber(smtp.failedTotal);
    var dayPct = percent(dayUsed, dayMax);
    var hourPct = percent(hourUsed, hourMax);
    return '<article class="kpi kpi--smtp">' +
      '<div class="kpi-head"><span class="kpi-label">SMTP 发信</span>' +
      '<span class="kpi-caption">' + limitsCaption(dayMax, hourMax) + "</span></div>" +
      '<div class="bars">' +
      barRow("今日", dayUsed, dayMax, dayPct) +
      barRow("本小时", hourUsed, hourMax, hourPct) +
      "</div>" +
      '<span class="kpi-caption">累计失败 ' + formatNumber(failed) + " 封" +
      (dayMax || hourMax ? "" : " · 未配置 SMTP") + "</span>" +
      "</article>";
  }

  function limitsCaption(dayMax, hourMax) {
    if (!dayMax && !hourMax) return "发信配额";
    var parts = [];
    if (dayMax) parts.push(formatNumber(dayMax) + "/日");
    if (hourMax) parts.push(formatNumber(hourMax) + "/时");
    return "上限 " + parts.join(" · ");
  }

  function renderKpis() {
    var host = byId("kpis");
    var overview = state.overview;
    if (!overview) {
      host.innerHTML = skeletonKpis();
      return;
    }
    var stats = overview.stats || {};
    var relay = overview.relay || {};
    var smtp = overview.smtp || {};
    var onlineDevices = toNumber(relay.onlineDevices);
    var onlineHosts = toNumber(relay.onlineHosts);
    var phones = Math.max(0, onlineDevices - onlineHosts);
    var unverified = toNumber(stats.unverifiedUsers);
    var disabled = toNumber(stats.disabledUsers);
    host.innerHTML =
      kpiCard({ label: "总用户", value: stats.totalUsers }) +
      kpiCard({ label: "已验证", value: stats.verifiedUsers, tone: "ok" }) +
      kpiCard({ label: "未验证", value: unverified, tone: unverified > 0 ? "warn" : "" }) +
      kpiCard({ label: "已封禁", value: disabled, tone: disabled > 0 ? "danger" : "" }) +
      kpiCard({
        label: "在线设备",
        value: onlineDevices,
        caption: "主机 " + formatNumber(onlineHosts) + " · 手机 " + formatNumber(phones)
      }) +
      smtpCard(smtp);
  }

  function chipHtml(text, tone) {
    return '<span class="pill pill--' + (tone || "neutral") + '">' + escapeHtml(text) + "</span>";
  }

  function renderRelayState() {
    var overview = state.overview || {};
    var relay = overview.relay || {};
    var stats = overview.stats || {};
    var status = byId("relay-status");
    status.innerHTML = '<i class="dot"></i>' + escapeHtml(relay.cipherRequired === false ? "运行中 · 明文" : "运行中");
    var chips = [];
    chips.push(chipHtml(relay.cipherRequired ? "端到端加密" : "允许明文", relay.cipherRequired ? "ok" : "warn"));
    chips.push(
      chipHtml(relay.authEnabled ? (relay.authRequired ? "账号强制" : "账号可选") : "账号未启用", relay.authEnabled ? "neutral" : "warn")
    );
    chips.push(chipHtml(relay.mailerEnabled ? "邮件已启用" : "邮件未配置", relay.mailerEnabled ? "neutral" : "warn"));
    chips.push(chipHtml("活跃会话 " + formatNumber(stats.activeSessions)));
    chips.push(chipHtml("传输中 " + formatNumber(relay.activeTransfers)));
    byId("relay-flags").innerHTML = chips.join("");
  }

  /* ---------- users ---------- */

  function pillHtml(text, tone) {
    return '<span class="pill pill--' + tone + '">' + (tone === "ok" ? '<i class="dot"></i>' : "") + escapeHtml(text) + "</span>";
  }

  function actionLink(label, action, userId, tone) {
    return (
      '<button type="button" class="link-btn' + (tone ? " is-" + tone : "") + '" data-action="' + escapeHtml(action) +
      '" data-user="' + escapeHtml(userId) + '">' + escapeHtml(label) + "</button>"
    );
  }

  function deviceCountHtml(user) {
    return (
      '<div class="devcount" title="在线 / 活跃 / 总计"><b>' + formatNumber(user.onlineDeviceCount) + "</b>" +
      '<span class="devcount-sep">/</span>' + formatNumber(user.activeDeviceCount) +
      '<span class="devcount-sep">/</span>' + formatNumber(user.deviceCount) + "</div>"
    );
  }

  function userRowHtml(user) {
    var pills = [];
    if (user.disabled) {
      pills.push(pillHtml("已封禁", "danger"));
      if (user.emailVerified) pills.push(pillHtml("已验证", "ok"));
    } else {
      pills.push(user.emailVerified ? pillHtml("已验证", "ok") : pillHtml("未验证", "warn"));
    }
    var actions = [actionLink("详情", "detail", user.id, "")];
    if (!user.emailVerified) actions.push(actionLink("过验", "verify", user.id, ""));
    actions.push(user.disabled ? actionLink("解封", "enable", user.id, "ok") : actionLink("封禁", "disable", user.id, "danger"));
    actions.push(actionLink("踢线", "kick", user.id, ""));
    actions.push(actionLink("删除", "delete", user.id, "danger"));
    return (
      '<tr data-action="detail" data-user="' + escapeHtml(user.id) + '">' +
      "<td>" +
      '<div class="cell-email-main"><span class="email-text">' + escapeHtml(user.email || "—") + "</span>" +
      '<span class="cell-status">' + pills.join("") + "</span></div>" +
      '<span class="cell-id mono">' + escapeHtml(shortId(user.id)) + "</span>" +
      "</td>" +
      '<td class="tnum">' + deviceCountHtml(user) + "</td>" +
      '<td class="cell-time">' + escapeHtml(formatTime(user.createdAt)) + "</td>" +
      '<td><div class="row-actions">' + actions.join("") + "</div></td>" +
      "</tr>"
    );
  }

  function renderUsers() {
    var body = byId("users-body");
    var empty = byId("users-empty");
    body.innerHTML = state.users.map(userRowHtml).join("");
    if (state.users.length) {
      empty.hidden = true;
    } else {
      empty.textContent = state.search || state.filter !== "all" ? "没有匹配的用户" : "暂无用户";
      empty.hidden = false;
    }
    byId("users-total").textContent = "共 " + formatNumber(state.usersTotal) + " 位用户";
    renderPager();
  }

  function renderPager() {
    var total = state.usersTotal;
    var start = state.users.length ? state.offset + 1 : 0;
    var end = state.users.length ? state.offset + state.users.length : 0;
    byId("page-info").textContent =
      "第 " + formatNumber(start) + "–" + formatNumber(end) + " 条，共 " + formatNumber(total) + " 条";
    byId("page-prev").disabled = state.offset <= 0;
    byId("page-next").disabled = state.offset + state.limit >= total;
  }

  function goPage(delta) {
    var next = state.offset + delta * state.limit;
    if (next < 0 || next >= state.usersTotal || next === state.offset) return;
    state.offset = next;
    loadUsers().catch(reportError);
  }

  function onSearchInput(event) {
    var value = (event.target.value || "").trim();
    state.search = value;
    if (state.searchTimer) window.clearTimeout(state.searchTimer);
    state.searchTimer = window.setTimeout(function () {
      state.searchTimer = null;
      state.offset = 0;
      loadUsers().catch(reportError);
    }, SEARCH_DEBOUNCE_MS);
  }

  function onFilterClick(event) {
    var node = event.target;
    if (!node || !node.closest) return;
    var button = node.closest("[data-filter]");
    if (!button) return;
    var filter = button.getAttribute("data-filter") || "all";
    if (filter === state.filter) return;
    applyFilter(filter);
    state.offset = 0;
    loadUsers().catch(reportError);
  }

  function applyFilter(filter) {
    state.filter = filter;
    var buttons = byId("filters").querySelectorAll("[data-filter]");
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].setAttribute("aria-selected", buttons[i].getAttribute("data-filter") === filter ? "true" : "false");
    }
  }

  /* ---------- audit ---------- */

  function auditRowHtml(event) {
    return (
      "<tr>" +
      '<td class="cell-time">' + escapeHtml(formatTime(event.createdAt)) + "</td>" +
      '<td><span class="pill pill--neutral mono">' + escapeHtml(event.action || "—") + "</span></td>" +
      '<td class="cell-target">' + escapeHtml(event.target || "—") + "</td>" +
      '<td class="cell-detail">' + escapeHtml(event.detail || "—") + "</td>" +
      '<td class="cell-ip">' + escapeHtml(event.actorIp || "—") + "</td>" +
      "</tr>"
    );
  }

  function renderAudit() {
    var body = byId("audit-body");
    var empty = byId("audit-empty");
    body.innerHTML = state.audit.map(auditRowHtml).join("");
    empty.hidden = state.audit.length > 0;
  }

  function selectTab(tab) {
    applyTab(tab);
    if (tab === "users") loadUsers().catch(reportError);
    else loadAudit().catch(reportError);
  }

  function applyTab(tab) {
    state.tab = tab;
    var isUsers = tab === "users";
    byId("tab-users").setAttribute("aria-selected", isUsers ? "true" : "false");
    byId("tab-audit").setAttribute("aria-selected", isUsers ? "false" : "true");
    byId("panel-users").hidden = !isUsers;
    byId("panel-audit").hidden = isUsers;
  }

  /* ---------- detail drawer ---------- */

  var drawerHideTimer = null;

  function openDrawer() {
    if (drawerHideTimer) {
      window.clearTimeout(drawerHideTimer);
      drawerHideTimer = null;
    }
    var drawer = byId("drawer");
    var backdrop = byId("drawer-backdrop");
    backdrop.hidden = false;
    drawer.hidden = false;
    void drawer.offsetWidth;
    drawer.className = "drawer is-open";
    backdrop.className = "drawer-backdrop is-open";
  }

  function closeDrawer() {
    var drawer = byId("drawer");
    var backdrop = byId("drawer-backdrop");
    if (!drawer || drawer.hidden) {
      state.detail = null;
      state.detailUserId = null;
      return;
    }
    drawer.className = "drawer";
    backdrop.className = "drawer-backdrop";
    if (drawerHideTimer) window.clearTimeout(drawerHideTimer);
    drawerHideTimer = window.setTimeout(function () {
      drawer.hidden = true;
      backdrop.hidden = true;
      drawerHideTimer = null;
    }, 240);
    state.detail = null;
    state.detailUserId = null;
  }

  function metaRow(key, valueHtml) {
    return '<div class="meta-row"><span class="meta-key">' + escapeHtml(key) + '</span><span class="meta-val">' + valueHtml + "</span></div>";
  }

  function copyButton(value) {
    return (
      '<button type="button" class="copy-btn" data-action="copy" data-copy="' + escapeHtml(value) + '">' +
      ICON_COPY + "复制</button>"
    );
  }

  function metaInline(key, valueHtml) {
    return '<span class="meta-inline"><span class="meta-inline-k">' + escapeHtml(key) + "</span>" + valueHtml + "</span>";
  }

  function quickButton(label, action, userId, deviceId, danger) {
    return (
      '<button type="button" class="btn btn-sm' + (danger ? " is-danger" : "") + '" data-action="' + escapeHtml(action) +
      '" data-user="' + escapeHtml(userId) + '"' +
      (deviceId ? ' data-device="' + escapeHtml(deviceId) + '"' : "") + ">" + escapeHtml(label) + "</button>"
    );
  }

  function deviceCard(userId, device) {
    var online = device.online === true;
    var revoked = Boolean(device.revokedAt);
    var key = typeof device.e2eePublicKey === "string" ? device.e2eePublicKey : "";
    var meta = [];
    if (device.label) meta.push(metaInline("标签", escapeHtml(device.label)));
    meta.push(metaInline("最近在线", escapeHtml(formatTime(device.lastSeenAt))));
    meta.push(metaInline("注册", escapeHtml(formatTime(device.createdAt))));
    if (revoked) meta.push(metaInline("撤销于", escapeHtml(formatTime(device.revokedAt))));
    if (key) meta.push(metaInline("公钥", '<span class="mono">' + escapeHtml(key.slice(0, 18)) + "…</span>"));
    return (
      '<div class="device">' +
      '<div class="device-head">' +
      '<span class="pill pill--neutral mono">' + escapeHtml(device.role || "device") + "</span>" +
      (online ? '<span class="pill pill--ok"><i class="dot"></i>在线</span>' : '<span class="pill pill--neutral">离线</span>') +
      (revoked ? pillHtml("已撤销", "danger") : "") +
      "</div>" +
      '<div class="device-id mono" title="' + escapeHtml(device.deviceId) + '">' + escapeHtml(device.deviceId) + "</div>" +
      '<div class="device-meta">' + meta.join("") + "</div>" +
      '<div class="device-foot"><span class="device-foot-note">' +
      (revoked ? "该设备权限已撤销" : online ? "当前在线" : "当前离线") +
      "</span>" +
      (revoked ? "" : quickButton("撤销", "revoke", userId, device.deviceId, true)) +
      "</div></div>"
    );
  }

  function drawerShell(titleHtml, subHtml, bodyHtml) {
    return (
      '<div class="drawer-head"><div class="drawer-head-main">' +
      '<div class="drawer-title">' + titleHtml + "</div>" +
      '<div class="drawer-sub">' + subHtml + "</div>" +
      '</div><button type="button" class="icon-btn" data-action="close-drawer" aria-label="关闭详情">' +
      ICON_CLOSE +
      "</button></div>" +
      '<div class="drawer-body">' + bodyHtml + "</div>"
    );
  }

  function renderDrawer() {
    var host = byId("drawer-inner");
    var payload = state.detail;
    if (!payload || !payload.user) return;
    var user = payload.user;
    var devices = payload.devices || [];
    var status = user.disabled ? pillHtml("已封禁", "danger") : user.emailVerified ? pillHtml("已验证", "ok") : pillHtml("未验证", "warn");
    var quick = [];
    if (!user.emailVerified) quick.push(quickButton("标记已验证", "verify", user.id, "", false));
    quick.push(user.disabled ? quickButton("解封", "enable", user.id, "", false) : quickButton("封禁", "disable", user.id, "", true));
    quick.push(quickButton("踢下线", "kick", user.id, "", false));
    quick.push(quickButton("删除账号", "delete", user.id, "", true));
    var meta = '<div class="meta">' +
      metaRow("用户 ID", '<span class="mono">' + escapeHtml(user.id) + "</span>" + copyButton(user.id)) +
      metaRow("邮箱", escapeHtml(user.email || "—")) +
      metaRow("状态", status) +
      metaRow("注册时间", escapeHtml(formatTime(user.createdAt))) +
      (user.disabledAt ? metaRow("封禁时间", escapeHtml(formatTime(user.disabledAt))) : "") +
      "</div>";
    var deviceList = devices.length
      ? devices
          .map(function (device) {
            return deviceCard(user.id, device);
          })
          .join("")
      : '<p class="drawer-empty">该账号还没有注册设备</p>';
    var body =
      '<div class="quick">' + quick.join("") + "</div>" +
      meta +
      '<div class="section-title">设备（' + formatNumber(devices.length) + "）</div>" +
      deviceList;
    host.innerHTML = drawerShell(escapeHtml(user.email || "未知邮箱"), status + '<span class="drawer-sub-note">' +
      formatNumber(devices.length) + " 台设备</span>", body);
  }

  function openDetail(userId) {
    if (!userId) return;
    state.detailUserId = userId;
    state.detail = null;
    byId("drawer-inner").innerHTML = drawerShell(
      "加载中…",
      '<span class="drawer-sub-note">读取账号与设备信息</span>',
      '<div class="kpi"><span class="skeleton" style="width:60%"></span><span class="skeleton" style="width:80%"></span></div>'
    );
    openDrawer();
    loadDetail(userId).catch(reportError);
  }

  function copyText(value) {
    if (!value) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(
        function () {
          toast("已复制到剪贴板", "ok");
        },
        function () {
          toast("复制失败，请手动选择文本", "danger");
        }
      );
      return;
    }
    toast("当前环境不支持自动复制", "warn");
  }

  /* ---------- confirmation modal ---------- */

  var confirmState = null;

  function openConfirm(options) {
    return new Promise(function (resolve) {
      var modal = byId("modal");
      confirmState = { resolve: resolve, options: options || {} };
      byId("modal-title").textContent = options.title || "确认操作";
      byId("modal-body").textContent = options.body || "";
      var reasonWrap = byId("modal-reason-wrap");
      var reasonInput = byId("modal-reason");
      reasonInput.value = "";
      reasonWrap.hidden = !options.reason;
      var confirmBtn = byId("modal-confirm");
      confirmBtn.textContent = options.confirmLabel || "确认";
      confirmBtn.className = "btn " + (options.tone === "danger" ? "btn-danger" : "btn-primary");
      modal.hidden = false;
      document.body.classList.add("modal-open");
      if (options.reason) reasonInput.focus();
      else confirmBtn.focus();
    });
  }

  function closeModal() {
    var modal = byId("modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove("modal-open");
    var pending = confirmState;
    confirmState = null;
    if (pending) pending.resolve(null);
  }

  function resolveConfirm(confirmed) {
    var pending = confirmState;
    if (!pending) return;
    var reasonInput = byId("modal-reason");
    var reason = reasonInput ? (reasonInput.value || "").trim() : "";
    confirmState = null;
    closeModal();
    if (!confirmed) {
      pending.resolve(null);
      return;
    }
    pending.resolve({ reason: pending.options.reason ? reason : "" });
  }

  /* ---------- mutations ---------- */

  function findUser(userId) {
    var i;
    for (i = 0; i < state.users.length; i += 1) {
      if (state.users[i] && state.users[i].id === userId) return state.users[i];
    }
    if (state.detail && state.detail.user && state.detail.user.id === userId) return state.detail.user;
    return null;
  }

  function deviceLabel(deviceId) {
    var devices = state.detail && state.detail.devices ? state.detail.devices : [];
    for (var i = 0; i < devices.length; i += 1) {
      if (devices[i] && devices[i].deviceId === deviceId) {
        return devices[i].label ? devices[i].label + "（" + deviceId + "）" : deviceId;
      }
    }
    return deviceId;
  }

  function actionPlan(action, email) {
    if (action === "verify") {
      return {
        path: PATHS.verify,
        method: "POST",
        done: "已标记为已验证",
        confirm: {
          title: "标记邮箱已验证",
          body: "将 " + email + " 的邮箱标记为已验证，该账号即可立即登录。",
          confirmLabel: "确认过验",
          tone: "primary"
        }
      };
    }
    if (action === "disable") {
      return {
        path: PATHS.disable,
        method: "POST",
        done: "账号已封禁",
        body: function (result) {
          return result && result.reason ? { reason: result.reason } : {};
        },
        confirm: {
          title: "封禁账号",
          body: "封禁后该账号的所有在线设备会立即下线，且无法继续登录。目标：" + email,
          confirmLabel: "确认封禁",
          tone: "danger",
          reason: true
        }
      };
    }
    if (action === "enable") {
      return {
        path: PATHS.enable,
        method: "POST",
        done: "账号已解封",
        confirm: {
          title: "解除封禁",
          body: "解封后 " + email + " 可以重新登录并连接 Relay。",
          confirmLabel: "确认解封",
          tone: "primary"
        }
      };
    }
    if (action === "kick") {
      return {
        path: PATHS.kick,
        method: "POST",
        done: "已踢下线",
        confirm: {
          title: "踢下线",
          body: "立即断开 " + email + " 的全部在线设备，令牌保持有效，设备可重新连接。",
          confirmLabel: "确认踢线",
          tone: "danger"
        }
      };
    }
    if (action === "delete") {
      return {
        path: PATHS.user,
        method: "DELETE",
        done: "账号已删除",
        confirm: {
          title: "删除账号",
          body: "删除 " + email + " 的账号及其全部设备记录，该操作不可撤销。",
          confirmLabel: "确认删除",
          tone: "danger"
        }
      };
    }
    return null;
  }

  function runUserAction(action, userId) {
    if (state.busy) return;
    var user = findUser(userId);
    var email = (user && user.email) || userId;
    var plan = actionPlan(action, email);
    if (!plan) return;
    openConfirm(plan.confirm).then(function (result) {
      if (!result) return;
      state.busy = true;
      var options = { method: plan.method };
      if (plan.body) options.body = plan.body(result);
      api(plan.path(userId), options)
        .then(function () {
          toast(plan.done, "ok");
          if (action === "delete") {
            if (state.detailUserId === userId) closeDrawer();
            if (state.users.length === 1 && state.offset > 0) state.offset = Math.max(0, state.offset - state.limit);
          }
          return refreshAll(false);
        })
        .catch(reportError)
        .then(function () {
          state.busy = false;
        });
    });
  }

  function runRevoke(userId, deviceId) {
    if (state.busy) return;
    openConfirm({
      title: "撤销设备",
      body: "撤销后该设备需要重新登录才能继续使用。目标：" + deviceLabel(deviceId),
      confirmLabel: "确认撤销",
      tone: "danger"
    }).then(function (result) {
      if (!result) return;
      state.busy = true;
      api(PATHS.revoke(userId, deviceId), { method: "POST" })
        .then(function () {
          toast("设备已撤销", "ok");
          var tasks = [loadOverview(), loadUsers()];
          if (state.detailUserId === userId) tasks.push(loadDetail(userId));
          return Promise.all(tasks);
        })
        .catch(reportError)
        .then(function () {
          state.busy = false;
        });
    });
  }

  function pruneTokens() {
    openConfirm({
      title: "清理过期令牌",
      body: "删除所有已过期的访问令牌与刷新令牌记录，不影响当前在线会话。",
      confirmLabel: "开始清理",
      tone: "primary"
    }).then(function (result) {
      if (!result) return;
      api(PATHS.prune, { method: "POST" })
        .then(function (data) {
          var removed = data && typeof data.removed === "number" ? data.removed : null;
          toast(removed === null ? "已清理过期令牌" : "已清理 " + formatNumber(removed) + " 条过期令牌", "ok");
          return refreshAll(false);
        })
        .catch(reportError);
    });
  }

  /* ---------- events ---------- */

  function onDocumentClick(event) {
    var node = event.target;
    if (!node || !node.closest) return;
    var trigger = node.closest("[data-action]");
    if (!trigger) return;
    var action = trigger.getAttribute("data-action");
    var userId = trigger.getAttribute("data-user") || "";
    var deviceId = trigger.getAttribute("data-device") || "";
    if (action === "copy") {
      copyText(trigger.getAttribute("data-copy") || "");
      return;
    }
    if (action === "close-drawer") {
      closeDrawer();
      return;
    }
    if (action === "detail") {
      openDetail(userId);
      return;
    }
    if (action === "revoke") {
      runRevoke(userId, deviceId);
      return;
    }
    if (action === "verify" || action === "disable" || action === "enable" || action === "kick" || action === "delete") {
      runUserAction(action, userId);
    }
  }

  function onKeydown(event) {
    if (event.key === "Escape") {
      var modal = byId("modal");
      if (modal && !modal.hidden) {
        resolveConfirm(false);
        return;
      }
      if (!byId("drawer").hidden) closeDrawer();
      return;
    }
    if (event.key === "Enter") {
      var modal = byId("modal");
      if (modal && !modal.hidden) {
        var active = document.activeElement;
        if (active && active.id === "modal-reason") {
          event.preventDefault();
          resolveConfirm(true);
        }
      }
    }
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    state.autoTimer = window.setInterval(function () {
      if (document.hidden || !state.token || byId("app").hidden) return;
      if (confirmState) return;
      refreshAll(false);
    }, AUTO_REFRESH_MS);
  }

  function stopAutoRefresh() {
    if (state.autoTimer) {
      window.clearInterval(state.autoTimer);
      state.autoTimer = null;
    }
  }

  function toggleAutoRefresh() {
    state.autoRefresh = !state.autoRefresh;
    byId("auto-refresh").setAttribute("aria-checked", state.autoRefresh ? "true" : "false");
    if (state.autoRefresh) {
      startAutoRefresh();
      toast("已开启 30 秒自动刷新", "ok");
    } else {
      stopAutoRefresh();
      toast("已关闭自动刷新", "ok");
    }
  }

  function bindEvents() {
    byId("gate-form").addEventListener("submit", submitGate);
    byId("toggle-token").addEventListener("click", toggleTokenVisibility);
    byId("btn-refresh").addEventListener("click", function () {
      refreshAll(true);
    });
    byId("btn-prune").addEventListener("click", pruneTokens);
    byId("btn-logout").addEventListener("click", function () {
      logout(true);
    });
    byId("auto-refresh").addEventListener("click", toggleAutoRefresh);
    byId("search").addEventListener("input", onSearchInput);
    byId("filters").addEventListener("click", onFilterClick);
    byId("page-prev").addEventListener("click", function () {
      goPage(-1);
    });
    byId("page-next").addEventListener("click", function () {
      goPage(1);
    });
    byId("tab-users").addEventListener("click", function () {
      selectTab("users");
    });
    byId("tab-audit").addEventListener("click", function () {
      selectTab("audit");
    });
    byId("btn-audit-refresh").addEventListener("click", function () {
      loadAudit().then(
        function () {
          toast("审计日志已刷新", "ok");
        },
        function (error) {
          reportError(error);
        }
      );
    });
    byId("drawer-backdrop").addEventListener("click", closeDrawer);
    byId("modal-cancel").addEventListener("click", function () {
      resolveConfirm(false);
    });
    byId("modal-confirm").addEventListener("click", function () {
      resolveConfirm(true);
    });
    byId("modal").addEventListener("click", function (event) {
      if (event.target === byId("modal")) resolveConfirm(false);
    });
    document.addEventListener("click", onDocumentClick);
    document.addEventListener("keydown", onKeydown);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && state.autoRefresh && state.token) refreshAll(false);
    });
  }

  function bootstrap() {
    bindEvents();
    renderKpis();
    var stored = readStoredToken();
    if (stored) {
      byId("token").value = stored;
      byId("remember").checked = true;
      submitGate(null);
      return;
    }
    byId("token").focus();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootstrap);
  else bootstrap();
})();
`;

/** The admin console page. */
export function renderAdminHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<meta name="robots" content="noindex, nofollow" />
<title>Pi Relay 管理后台</title>
<style>${ADMIN_STYLES}</style>
</head>
<body>
<noscript><div class="noscript">管理后台需要 JavaScript，请在浏览器中启用后刷新页面。</div></noscript>

<div class="gate" id="gate">
  <form class="gate-card" id="gate-form" autocomplete="off" novalidate>
    <div class="gate-mark">${ICONS.logo}</div>
    <h1>Pi Relay 管理后台</h1>
    <p class="gate-sub">输入 RELAY_ADMIN_TOKEN 解锁用户与设备管理</p>

    <label class="field" for="token">
      <span class="field-label">管理口令</span>
      <span class="input-wrap">
        <input id="token" name="token" type="password" autocomplete="current-password" spellcheck="false" autocapitalize="off" placeholder="RELAY_ADMIN_TOKEN" />
        <button type="button" class="eye" id="toggle-token" aria-label="显示口令" aria-pressed="false">
          <span id="eye-on">${ICONS.eye}</span>
          <span id="eye-off" hidden>${ICONS.eyeOff}</span>
        </button>
      </span>
    </label>

    <label class="check" for="remember">
      <input type="checkbox" id="remember" />
      <span>在当前标签页记住口令</span>
    </label>

    <button type="submit" class="btn btn-primary btn-block" id="gate-submit">解锁</button>
    <div class="err" id="gate-error" role="alert" hidden></div>
    <p class="gate-note">口令只保存在本页内存；勾选后写入当前标签页的 sessionStorage，关闭标签页即清除，不会写入任何持久化存储或链接参数。</p>
  </form>
</div>

<div class="app" id="app" hidden>
  <header class="topbar">
    <div class="brand"><span class="brand-mark">${ICONS.logo}</span><span>Pi Relay 管理后台</span></div>
    <span class="pill pill--ok" id="relay-status"><i class="dot"></i>运行中</span>
    <div class="topbar-flags" id="relay-flags"></div>
    <div class="topbar-actions">
      <button type="button" class="switch" id="auto-refresh" role="switch" aria-checked="false" aria-label="自动刷新 (30s)" title="每 30 秒自动刷新概览与当前列表">
        <span class="switch-track"><span class="switch-knob"></span></span>
        <span class="switch-label">自动刷新 (30s)</span>
      </button>
      <button type="button" class="btn btn-ghost btn-sm" id="btn-refresh">${ICONS.refresh}刷新</button>
      <button type="button" class="btn btn-ghost btn-sm" id="btn-prune">${ICONS.broom}清理过期令牌</button>
      <button type="button" class="btn btn-ghost btn-sm" id="btn-logout">${ICONS.logout}退出</button>
    </div>
  </header>

  <main class="main">
    <section class="kpis" id="kpis" aria-label="关键指标"></section>

    <nav class="tabs" role="tablist" aria-label="管理视图">
      <button type="button" class="tab" role="tab" id="tab-users" data-tab="users" aria-selected="true" aria-controls="panel-users">用户管理</button>
      <button type="button" class="tab" role="tab" id="tab-audit" data-tab="audit" aria-selected="false" aria-controls="panel-audit">操作审计</button>
    </nav>

    <section class="panel" id="panel-users" role="tabpanel" aria-labelledby="tab-users">
      <div class="toolbar">
        <span class="search-wrap">${ICONS.search}<input id="search" type="search" placeholder="搜索邮箱或用户 ID…" aria-label="搜索邮箱或用户 ID" autocomplete="off" spellcheck="false" /></span>
        <div class="seg" id="filters" role="group" aria-label="状态筛选">
          <button type="button" data-filter="all" aria-selected="true">全部</button>
          <button type="button" data-filter="verified" aria-selected="false">已验证</button>
          <button type="button" data-filter="unverified" aria-selected="false">未验证</button>
          <button type="button" data-filter="disabled" aria-selected="false">已封禁</button>
        </div>
        <span class="toolbar-count" id="users-total">共 0 位用户</span>
      </div>
      <div class="table-wrap">
        <table class="table table--users">
          <thead>
            <tr>
              <th scope="col">邮箱</th>
              <th scope="col">设备数<span class="th-sub">在线 / 活跃 / 总计</span></th>
              <th scope="col">注册时间</th>
              <th scope="col" class="th-actions">操作</th>
            </tr>
          </thead>
          <tbody id="users-body"></tbody>
        </table>
        <div class="empty" id="users-empty" hidden>暂无用户</div>
      </div>
      <div class="pager">
        <span class="pager-info" id="page-info">第 0–0 条，共 0 条</span>
        <button type="button" class="btn btn-ghost btn-sm" id="page-prev">${ICONS.prev}上一页</button>
        <button type="button" class="btn btn-ghost btn-sm" id="page-next">下一页${ICONS.next}</button>
      </div>
    </section>

    <section class="panel" id="panel-audit" role="tabpanel" aria-labelledby="tab-audit" hidden>
      <div class="toolbar">
        <span class="toolbar-count" style="margin-left:0">最近 100 条管理操作</span>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-audit-refresh" style="margin-left:auto">${ICONS.refresh}刷新</button>
      </div>
      <div class="table-wrap">
        <table class="table table--audit">
          <thead>
            <tr>
              <th scope="col">时间</th>
              <th scope="col">动作</th>
              <th scope="col">目标</th>
              <th scope="col">详情</th>
              <th scope="col">操作 IP</th>
            </tr>
          </thead>
          <tbody id="audit-body"></tbody>
        </table>
        <div class="empty" id="audit-empty" hidden>暂无审计记录</div>
      </div>
    </section>
  </main>
</div>

<div class="drawer-backdrop" id="drawer-backdrop" hidden></div>
<aside class="drawer" id="drawer" hidden role="dialog" aria-modal="true" aria-label="用户详情">
  <div class="drawer-inner" id="drawer-inner"></div>
</aside>

<div class="modal-backdrop" id="modal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
    <h2 id="modal-title">确认操作</h2>
    <p class="modal-body" id="modal-body"></p>
    <label class="field" id="modal-reason-wrap" for="modal-reason" hidden>
      <span class="field-label">原因（可选，写入审计日志）</span>
      <span class="input-wrap">
        <input id="modal-reason" type="text" maxlength="200" placeholder="例如：异常登录、滥用发送邮件…" autocomplete="off" />
      </span>
    </label>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" id="modal-cancel">取消</button>
      <button type="button" class="btn btn-primary" id="modal-confirm">确认</button>
    </div>
  </div>
</div>

<div class="toasts" id="toasts" aria-live="polite" aria-atomic="false"></div>

<script>${ADMIN_SCRIPT}</script>
</body>
</html>
`;
}
