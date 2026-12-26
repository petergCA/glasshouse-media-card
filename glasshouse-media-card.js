/*!
 * Glasshouse Media Card v1.0.1
 * A premium now-playing card: artwork glow, live progress, transport, volume, speaker switching
 * and grouping. Part of the Glasshouse card suite. MIT License (c) 2026 Peter Gray.
 */
(() => {
  'use strict';

  const VERSION = '1.4.0';
  const TAG = 'glasshouse-media-card';

  const HOLD_MS = 500;
  const MOVE_TOLERANCE = 10;
  const TARGET_TTL = 6000; // how long a slider target is shown while waiting for the player
  const VOL_TOL = 0.015;

  // MediaPlayerEntityFeature bit flags
  const F = {
    PAUSE: 1, SEEK: 2, VOLUME_SET: 4, VOLUME_MUTE: 8, PREVIOUS_TRACK: 16, NEXT_TRACK: 32,
    TURN_ON: 128, TURN_OFF: 256, VOLUME_STEP: 1024, STOP: 4096, PLAY: 16384,
    SHUFFLE_SET: 32768, REPEAT_SET: 262144, GROUPING: 524288,
  };

  const ACTIVE_STATES = new Set(['playing', 'paused', 'buffering']);
  const REPEAT_NEXT = { off: 'all', all: 'one', one: 'off' };

  const domainOf = (id) => String(id).split('.')[0];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const isNum = (v) => v !== null && v !== undefined && v !== '' && !Number.isNaN(Number(v));
  const has = (st, bit) => !!st && (Number(st.attributes.supported_features) & bit) === bit;
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

  function fmtTime(sec) {
    if (!isNum(sec) || sec < 0) return '0:00';
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  /** Live playback position in seconds, interpolated from the last report while playing. */
  function livePosition(st, now) {
    if (!st) return 0;
    const a = st.attributes;
    let p = Number(a.media_position) || 0;
    if (st.state === 'playing' && a.media_position_updated_at) {
      const t = Date.parse(a.media_position_updated_at);
      if (!Number.isNaN(t)) p += Math.max(0, ((now === undefined ? Date.now() : now) - t) / 1000);
    }
    const d = Number(a.media_duration);
    return d > 0 ? clamp(p, 0, d) : Math.max(0, p);
  }

  /* --------------------------------------------------------- colour sampling */

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
    if (mx === mn) return [0, 0, l];
    const d = mx - mn;
    const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    let hh;
    if (mx === r) hh = (g - b) / d + (g < b ? 6 : 0);
    else if (mx === g) hh = (b - r) / d + 2;
    else hh = (r - g) / d + 4;
    return [hh * 60, s, l];
  }

  function hslToRgb(hh, s, l) {
    const k = (n) => (n + hh / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
  }

  /**
   * Dominant vivid colour of an RGBA pixel buffer: pixels are binned by hue, weighted by how
   * colourful they are; the heaviest bin is averaged and lifted to a tone that glows on dark glass.
   * Returns [r,g,b] or null when the image is essentially grey.
   */
  function dominantColor(data) {
    const bins = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    let total = 0, n = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const [hh, s, l] = rgbToHsl(r, g, b);
      n += 1;
      if (l < 0.08 || l > 0.94) continue;
      const w = s * s * (1 - Math.abs(l - 0.5));
      if (w < 0.02) continue;
      const bin = bins[Math.floor(hh / 30) % 12];
      bin.w += w; bin.r += r * w; bin.g += g * w; bin.b += b * w;
      total += w;
    }
    if (!n || total / n < 0.012) return null;
    const best = bins.reduce((x, y) => (y.w > x.w ? y : x));
    const [hh, s, l] = rgbToHsl(best.r / best.w, best.g / best.w, best.b / best.w);
    return hslToRgb(hh, clamp(s, 0.5, 0.88), clamp(l, 0.6, 0.7));
  }

  function sampleImage(img) {
    try {
      const c = document.createElement('canvas');
      c.width = 24; c.height = 24;
      const ctx = c.getContext && c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, 24, 24);
      return dominantColor(ctx.getImageData(0, 0, 24, 24).data); // throws when the canvas is tainted
    } catch (e) {
      return null;
    }
  }

  /* ----------------------------------------------------------------- styles */

  const STYLE = `
    :host {
      --gh-font: var(--glasshouse-font, -apple-system, "SF Pro Text", Inter, Roboto, system-ui, sans-serif);
      --gh-surface: var(--glasshouse-surface, rgba(255,255,255,0.045));
      --gh-surface-2: var(--glasshouse-surface-2, rgba(255,255,255,0.075));
      --gh-border: var(--glasshouse-border, rgba(255,255,255,0.09));
      --gh-blur: var(--glasshouse-blur, 18px);
      --gh-radius: var(--glasshouse-radius, 22px);
      --gh-radius-sm: var(--glasshouse-radius-sm, 14px);
      --gh-pad: var(--glasshouse-pad, 16px);
      --gh-gap: var(--glasshouse-gap, 10px);
      --gh-text: var(--glasshouse-text, #e9eef6);
      --gh-text-2: var(--glasshouse-text-2, #93a0b5);
      --gh-text-3: var(--glasshouse-text-3, #5d697d);
      --gh-ok: var(--glasshouse-ok, #3fb950);
      --gh-warn: var(--glasshouse-warn, #e3b341);
      --gh-alert: var(--glasshouse-alert, #ff5c5c);
      --gh-info: var(--glasshouse-info, #58a6ff);
      --gh-light: var(--glasshouse-light, #ffb547);
      --gh-fan: var(--glasshouse-fan, #4dd6e8);
      --gh-cover: var(--glasshouse-cover, #a3a8ff);
      --gh-switch: var(--glasshouse-switch, #7ee08a);
      --gh-heat: var(--glasshouse-heat, #ff7a59);
      --gh-cool: var(--glasshouse-cool, #58a6ff);
      --gh-media: var(--glasshouse-media, #c48cff);
      --gh-lock: var(--glasshouse-lock, #3fb950);
      --gh-security: var(--glasshouse-security, #ff5c5c);
      --gh-energy: var(--glasshouse-energy, #f6d365);
      --gh-water: var(--glasshouse-water, #4aa8ff);
      --gh-neutral: var(--glasshouse-neutral, #93a0b5);
      --gh-ease: 160ms ease;
      display: block;
    }
    * { box-sizing: border-box; }
    ha-card {
      --art: var(--gh-media);
      --gh-accent: var(--art);
      display: block;
      position: relative;
      container: gh-media / inline-size;
      background: var(--gh-surface);
      border: 1px solid var(--gh-border);
      border-radius: var(--gh-radius);
      -webkit-backdrop-filter: blur(var(--gh-blur)) saturate(140%);
      backdrop-filter: blur(var(--gh-blur)) saturate(140%);
      padding: var(--gh-pad);
      color: var(--gh-text);
      font-family: var(--gh-font);
      font-size: 13px;
      font-weight: 500;
      line-height: 1.3;
      -webkit-font-smoothing: antialiased;
      overflow: hidden;
      isolation: isolate;
    }
    button {
      font: inherit; color: inherit; background: none; border: 0; margin: 0; padding: 0;
      cursor: pointer; -webkit-tap-highlight-color: transparent;
    }
    button:focus { outline: none; }
    button:focus-visible, input:focus-visible { outline: 2px solid var(--gh-accent); outline-offset: 2px; }
    button:disabled { cursor: default; }
    ha-icon, ha-state-icon { display: inline-flex; --mdc-icon-size: 22px; }
    [hidden] { display: none !important; }

    /* ---------- artwork-derived backdrop ---------- */
    .bg { position: absolute; inset: 0; z-index: -1; pointer-events: none; overflow: hidden;
      border-radius: inherit; }
    .bg-img {
      position: absolute; inset: -30%; width: 160%; height: 160%; object-fit: cover;
      filter: blur(56px) saturate(1.7); opacity: 0; transform: translateZ(0);
      transition: opacity 600ms ease;
    }
    .bg-img.ready { opacity: 0.36; }
    .bg-glow {
      position: absolute; inset: 0;
      background:
        radial-gradient(120% 80% at 0% 0%, color-mix(in srgb, var(--art) 30%, transparent), transparent 62%),
        radial-gradient(90% 70% at 100% 100%, color-mix(in srgb, var(--art) 14%, transparent), transparent 70%),
        linear-gradient(180deg, rgba(8,11,18,0.10), rgba(8,11,18,0.42));
      transition: background 600ms ease;
    }
    ha-card.is-idle .bg-glow {
      background: radial-gradient(110% 120% at 0% 0%, color-mix(in srgb, var(--gh-media) 12%, transparent), transparent 60%);
    }

    /* ---------- now playing ---------- */
    .now {
      display: grid; grid-template-columns: minmax(0, 1fr); column-gap: 14px;
      grid-template-areas: "art" "top" "meta" "prog" "transport" "vol";
    }
    .art { grid-area: art; } .top { grid-area: top; } .meta { grid-area: meta; }
    .prog { grid-area: prog; } .transport { grid-area: transport; } .vol { grid-area: vol; }
    .main { display: contents; }
    .top, .meta, .prog, .transport, .vol { margin-top: 14px; }
    .top { margin-top: 16px; }
    .prog { margin-top: 10px; }
    ha-card.no-art .now {
      grid-template-columns: 64px minmax(0, 1fr);
      grid-template-areas: "top top" "art meta" "prog prog" "transport transport" "vol vol";
    }
    ha-card.no-art .top { margin-top: 0; }
    ha-card.no-art .art { margin-top: 12px; border-radius: 14px; align-self: center; }
    ha-card.no-art .meta { margin-top: 12px; align-self: center; }
    ha-card.no-art .art-ph ha-icon { --mdc-icon-size: 28px; }
    .art {
      position: relative; display: block; width: 100%; aspect-ratio: 1 / 1;
      border-radius: 18px; overflow: hidden;
      background: linear-gradient(145deg, color-mix(in srgb, var(--art) 38%, #151b29), #0d121c);
      box-shadow: 0 26px 60px -22px color-mix(in srgb, var(--art) 70%, transparent),
        0 10px 30px -12px rgba(0,0,0,0.6), inset 0 0 0 1px rgba(255,255,255,0.08);
      transform-origin: 50% 60%;
      transition: transform 360ms cubic-bezier(.2,.8,.2,1), box-shadow 360ms ease;
    }
    ha-card.is-paused .art { transform: scale(0.94);
      box-shadow: 0 16px 40px -22px color-mix(in srgb, var(--art) 45%, transparent),
        0 8px 24px -14px rgba(0,0,0,0.6), inset 0 0 0 1px rgba(255,255,255,0.08); }
    .art img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0;
      transition: opacity 400ms ease; }
    .art img.ready { opacity: 1; }
    .art-ph { position: absolute; inset: 0; display: grid; place-items: center;
      color: color-mix(in srgb, var(--art) 70%, white 10%); }
    .art-ph ha-icon { --mdc-icon-size: 72px; opacity: .8; }
    .art .sheen { position: absolute; inset: 0; pointer-events: none;
      background: linear-gradient(160deg, rgba(255,255,255,0.10), transparent 38%); }

    .top { display: flex; align-items: center; gap: 8px; min-height: 24px; }
    .who { display: inline-flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 auto;
      font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .09em; color: var(--gh-text-2); }
    .who span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .who ha-icon { --mdc-icon-size: 16px; color: var(--art); }
    .src {
      flex: 0 0 auto; max-width: 50%; display: inline-flex; align-items: center; gap: 5px;
      height: 24px; padding: 0 10px; border-radius: 999px;
      background: rgba(255,255,255,0.08); box-shadow: inset 0 0 0 1px rgba(255,255,255,0.08);
      font-size: 11px; font-weight: 600; color: var(--gh-text); letter-spacing: .02em;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .src::before { content: ""; flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: var(--art);
      box-shadow: 0 0 8px var(--art); }

    .meta { min-width: 0; }
    .title { font-size: 20px; font-weight: 700; letter-spacing: -0.01em; line-height: 1.2;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .sub { margin-top: 4px; font-size: 14px; font-weight: 500; color: var(--gh-text-2);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sub b { font-weight: 600; color: color-mix(in srgb, var(--gh-text) 82%, var(--art)); }

    /* sliders (seek + volume) */
    input[type=range] {
      -webkit-appearance: none; appearance: none; display: block; width: 100%; margin: 0;
      background: transparent; height: 28px; cursor: pointer; --p: 0%; --track: 5px;
      touch-action: pan-y;
    }
    input[type=range]:disabled { cursor: default; }
    input[type=range]::-webkit-slider-runnable-track {
      height: var(--track); border-radius: 999px;
      background: linear-gradient(90deg, var(--fill, var(--art)) var(--p), rgba(255,255,255,0.14) var(--p));
      transition: height var(--gh-ease);
    }
    input[type=range]::-moz-range-track { height: var(--track); border-radius: 999px; background: rgba(255,255,255,0.14); }
    input[type=range]::-moz-range-progress { height: var(--track); border-radius: 999px; background: var(--fill, var(--art)); }
    input[type=range]::-webkit-slider-thumb {
      -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%; border: 0;
      margin-top: calc((var(--track) - 14px) / 2);
      background: #fff; box-shadow: 0 1px 6px rgba(0,0,0,0.45), 0 0 0 4px color-mix(in srgb, var(--art) 0%, transparent);
      transform: scale(0.72); transition: transform var(--gh-ease), box-shadow var(--gh-ease);
    }
    input[type=range]::-moz-range-thumb { width: 14px; height: 14px; border-radius: 50%; border: 0; background: #fff;
      box-shadow: 0 1px 6px rgba(0,0,0,0.45); }
    input[type=range]:hover, input[type=range]:active, input[type=range]:focus-visible { --track: 7px; }
    input[type=range]:hover::-webkit-slider-thumb, input[type=range]:active::-webkit-slider-thumb,
    input[type=range]:focus-visible::-webkit-slider-thumb {
      transform: scale(1); box-shadow: 0 1px 6px rgba(0,0,0,0.45), 0 0 0 5px color-mix(in srgb, var(--art) 28%, transparent);
    }
    input[type=range]:disabled::-webkit-slider-thumb { opacity: 0; }
    input[type=range]:focus-visible { outline-offset: 0; border-radius: 8px; }

    .prog { display: flex; flex-direction: column; gap: 0; }
    .times { display: flex; justify-content: space-between; align-items: center; margin-top: -2px;
      font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--gh-text-2); letter-spacing: .02em; }
    .live { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 700; letter-spacing: .09em;
      color: var(--gh-text-2); text-transform: uppercase; min-height: 28px; }
    .live::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--gh-alert);
      box-shadow: 0 0 8px var(--gh-alert); }

    .transport { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
    .tbtn {
      position: relative; width: 48px; height: 48px; border-radius: 50%; display: grid; place-items: center;
      color: var(--gh-text); transition: background var(--gh-ease), color var(--gh-ease), transform 120ms ease, opacity var(--gh-ease);
    }
    .tbtn ha-icon { --mdc-icon-size: 32px; }
    .tbtn.sm { width: 44px; height: 44px; color: var(--gh-text-2); }
    .tbtn.sm ha-icon { --mdc-icon-size: 21px; }
    .tbtn.sm[aria-pressed="true"] { color: var(--art); }
    .tbtn.sm[aria-pressed="true"]::after { content: ""; position: absolute; bottom: 5px; left: 50%; width: 4px; height: 4px;
      margin-left: -2px; border-radius: 50%; background: var(--art); box-shadow: 0 0 6px var(--art); }
    .tbtn:hover:not(:disabled) { background: rgba(255,255,255,0.07); }
    .tbtn:active:not(:disabled) { transform: scale(0.92); }
    .tbtn.na { visibility: hidden; }
    .play {
      width: 68px; height: 68px; border-radius: 50%; display: grid; place-items: center; flex: 0 0 auto;
      background: var(--art); color: #0b0f18;
      box-shadow: 0 12px 30px -10px var(--art), 0 0 0 1px rgba(255,255,255,0.16) inset, 0 0 26px -8px var(--art);
      transition: transform 120ms ease, box-shadow var(--gh-ease);
    }
    .play ha-icon { --mdc-icon-size: 36px; }
    .play:hover { box-shadow: 0 14px 34px -10px var(--art), 0 0 0 1px rgba(255,255,255,0.22) inset, 0 0 34px -6px var(--art); }
    .play:active { transform: scale(0.94); }
    .play.na { visibility: hidden; }

    .vol { display: flex; align-items: center; gap: 6px; }
    .vol .mute { width: 44px; height: 44px; flex: 0 0 auto; border-radius: 50%; display: grid; place-items: center;
      color: var(--gh-text-2); transition: color var(--gh-ease), background var(--gh-ease); margin-left: -8px; }
    .vol .mute ha-icon { --mdc-icon-size: 20px; }
    .vol .mute:hover:not(:disabled) { background: rgba(255,255,255,0.07); color: var(--gh-text); }
    .vol .mute[aria-pressed="true"] { color: var(--gh-alert); }
    .vol .mute:disabled { opacity: .5; }
    .vol input { flex: 1 1 auto; --fill: rgba(255,255,255,0.86); }
    .vol.muted input { --fill: rgba(255,255,255,0.3); }
    .vol .vv { flex: 0 0 auto; width: 32px; text-align: right; font-size: 11px; font-weight: 600;
      color: var(--gh-text-2); font-variant-numeric: tabular-nums; }
    .vstep { width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center; color: var(--gh-text-2); }
    .vstep:hover { background: rgba(255,255,255,0.07); color: var(--gh-text); }
    .vstep ha-icon { --mdc-icon-size: 20px; }

    /* ---------- idle ---------- */
    .idle { display: flex; align-items: center; gap: 14px; min-height: 64px; }
    .idle-ic {
      flex: 0 0 auto; width: 56px; height: 56px; border-radius: 16px; display: grid; place-items: center;
      background: var(--gh-surface-2); color: var(--gh-text-2);
      box-shadow: inset 0 0 0 1px rgba(255,255,255,0.06);
    }
    .idle-ic ha-icon { --mdc-icon-size: 26px; }
    .idle-txt { flex: 1 1 auto; min-width: 0; text-align: left; }
    .idle-txt .t { font-size: 16px; font-weight: 650; letter-spacing: -0.005em; }
    .idle-txt .s { margin-top: 3px; color: var(--gh-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    /* standby: small artwork + track, the artwork's colour still tints the card, no big panel */
    ha-card.is-standby .bg-img.ready { opacity: 0.22; }
    ha-card.is-standby .bg-glow {
      background: radial-gradient(110% 140% at 0% 50%, color-mix(in srgb, var(--art) 24%, transparent), transparent 65%),
        linear-gradient(180deg, rgba(8,11,18,0.10), rgba(8,11,18,0.42));
    }
    .idle-ic { position: relative; overflow: hidden; }
    .idle-art { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    ha-card.is-standby .idle-ic { width: 64px; height: 64px; border-radius: 14px;
      box-shadow: 0 6px 18px -6px color-mix(in srgb, var(--art) 70%, transparent), inset 0 0 0 1px rgba(255,255,255,0.08); }
    ha-card.is-standby .idle-txt .t { font-size: 16.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    ha-card.is-standby .idle-txt .s b { color: var(--gh-text); font-weight: 600; }
    ha-card.is-standby .idle-txt .s3 { margin-top: 2px; font-size: 12.5px; color: var(--gh-text-3); display: flex; align-items: center; gap: 5px; }
    ha-card.is-standby .idle-txt .s3 ha-icon { --mdc-icon-size: 14px; }
    .idle-txt .s3 { display: none; }
    .pwr {
      flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px; height: 44px; padding: 0 16px 0 12px;
      border-radius: 999px; background: var(--gh-surface-2); color: var(--gh-text);
      box-shadow: inset 0 0 0 1px var(--gh-border); font-weight: 600;
      transition: background var(--gh-ease), box-shadow var(--gh-ease), color var(--gh-ease);
    }
    .pwr ha-icon { --mdc-icon-size: 20px; color: var(--gh-media); }
    .pwr:hover { background: color-mix(in srgb, var(--gh-media) 16%, transparent);
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gh-media) 45%, transparent), 0 0 18px -6px var(--gh-media); }

    /* ---------- speaker chips + grouping ---------- */
    .section { margin-top: 16px; }
    .section-h { display: flex; align-items: center; gap: 8px; margin: 0 2px 8px; font-size: 11px; font-weight: 600;
      text-transform: uppercase; letter-spacing: .09em; color: var(--gh-text-2); }
    .section-h .n { color: var(--gh-text-3); }
    .chips { display: flex; gap: 8px; overflow-x: auto; scrollbar-width: none; margin: -4px -2px; padding: 4px 2px;
      -webkit-mask-image: linear-gradient(90deg, #000 calc(100% - 18px), transparent);
      mask-image: linear-gradient(90deg, #000 calc(100% - 18px), transparent); }
    .chips::-webkit-scrollbar { display: none; }
    .chip {
      --a: var(--gh-media);
      flex: 0 0 auto; position: relative; display: inline-flex; align-items: center; gap: 8px;
      height: 44px; max-width: 200px; padding: 0 14px 0 6px; border-radius: 999px;
      background: var(--gh-surface-2); box-shadow: inset 0 0 0 1px var(--gh-border);
      color: var(--gh-text); transition: background var(--gh-ease), box-shadow var(--gh-ease), color var(--gh-ease);
    }
    .chip:hover { background: rgba(255,255,255,0.1); }
    .chip .ci { flex: 0 0 auto; width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center;
      background: rgba(255,255,255,0.06); color: var(--gh-text-2); transition: background var(--gh-ease), color var(--gh-ease); }
    .chip .ci ha-icon, .chip .ci ha-state-icon { --mdc-icon-size: 20px; }
    .chip .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
    .chip.playing .ci { color: var(--a); background: color-mix(in srgb, var(--a) 16%, transparent); }
    .chip[aria-pressed="true"] {
      --a: var(--art);
      background: color-mix(in srgb, var(--a) 16%, transparent);
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--a) 45%, transparent), 0 0 18px -6px var(--a);
    }
    .chip[aria-pressed="true"] .ci { color: var(--a); background: color-mix(in srgb, var(--a) 20%, transparent); }
    .chip.unavail { opacity: .45; }
    .chip .badge { position: absolute; top: 2px; left: 28px; width: 14px; height: 14px; border-radius: 50%;
      display: grid; place-items: center; background: #1b2232; color: var(--gh-warn); }
    .chip .badge ha-icon { --mdc-icon-size: 14px; }
    .chip .lnk { flex: 0 0 auto; color: var(--gh-text-2); margin-left: -2px; }
    .chip .lnk ha-icon { --mdc-icon-size: 14px; }

    .eq { flex: 0 0 auto; display: inline-flex; align-items: flex-end; gap: 2px; width: 13px; height: 12px; color: var(--a); }
    .eq i { display: block; width: 3px; height: 30%; border-radius: 1.5px; background: currentColor; }
    .eq.on i { height: 60%; animation: gh-eq 1s ease-in-out infinite alternate; }
    .eq.on i:nth-child(2) { height: 100%; }
    .eq.on i:nth-child(3) { height: 40%; }
    .eq.on i:nth-child(2) { animation-duration: .74s; animation-delay: -.4s; }
    .eq.on i:nth-child(3) { animation-duration: 1.18s; animation-delay: -.7s; }
    @keyframes gh-eq { 0% { height: 22%; } 45% { height: 100%; } 100% { height: 48%; } }

    .groups { display: flex; flex-wrap: wrap; gap: 8px; }
    .gtog {
      display: inline-flex; align-items: center; gap: 7px; height: 40px; max-width: 100%; padding: 0 14px 0 10px;
      border-radius: 999px; background: transparent; box-shadow: inset 0 0 0 1px var(--gh-border);
      color: var(--gh-text-2); font-weight: 600;
      transition: background var(--gh-ease), box-shadow var(--gh-ease), color var(--gh-ease);
    }
    .gtog span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .gtog ha-icon { --mdc-icon-size: 18px; }
    .gtog:hover { background: rgba(255,255,255,0.06); color: var(--gh-text); }
    .gtog[aria-pressed="true"] {
      color: var(--gh-text); background: color-mix(in srgb, var(--art) 14%, transparent);
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--art) 42%, transparent);
    }
    .gtog[aria-pressed="true"] ha-icon { color: var(--art); }
    .gtog:disabled { opacity: .45; }

    /* ---------- wide layout: art left, controls right ---------- */
    @container gh-media (min-width: 640px) {
      .now, ha-card.no-art .now { grid-template-columns: minmax(220px, 38%) minmax(0, 1fr); grid-template-areas: "art main";
        column-gap: 26px; align-items: center; }
      ha-card.no-art .now { grid-template-columns: 120px minmax(0, 1fr); align-items: start; }
      ha-card.no-art .art { margin-top: 0; border-radius: 18px; }
      ha-card.no-art .art-ph ha-icon { --mdc-icon-size: 44px; }
      .art { align-self: start; }
      .main { grid-area: main; display: flex; flex-direction: column; min-width: 0; gap: 16px; padding: 2px 4px 0 0; }
      .main > * { margin-top: 0 !important; }
      .title { font-size: 26px; }
      .sub { font-size: 15px; }
      .transport { justify-content: flex-start; gap: 14px; }
      .vol { max-width: 420px; }
      .idle { min-height: 72px; }
    }
    @container gh-media (min-width: 900px) {
      .now { grid-template-columns: 300px minmax(0, 1fr); column-gap: 34px; }
      .title { font-size: 30px; }
    }
    @container gh-media (max-width: 340px) {
      .play { width: 60px; height: 60px; }
      .tbtn { width: 44px; height: 44px; }
      .tbtn ha-icon { --mdc-icon-size: 28px; }
      .title { font-size: 18px; }
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; animation: none !important; }
      ha-card.is-paused .art { transform: none; }
    }
  `;

  /* ---------------------------------------------------------------- helpers */

  function h(tag, attrs, children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'style') el.style.cssText = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    if (children) for (const c of [].concat(children)) if (c) el.append(c);
    return el;
  }

  const icon = (name) => h('ha-icon', { icon: name });
  const setText = (el, t) => { if (el.textContent !== t) el.textContent = t; };
  const setAttr = (el, k, v) => { if (el.getAttribute(k) !== v) el.setAttribute(k, v); };

  /* ------------------------------------------------------------------ card */

  class GlasshouseMediaCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._seen = new Map();
      this._chips = new Map();
      this._gtogs = new Map();
      this._active = null;
      this._userPicked = false;
      this._volDrag = false;
      this._volTarget = null; // { eid, v, until }
      this._seekDrag = false;
      this._seekTarget = null; // { eid, pos, base, until }
      this._artUrl = null;
      this._raf = 0;
      this._visible = true;
      this._built = false;
      this._onVis = () => this._syncTicker();
    }

    static getStubConfig(hass) {
      const ids = Object.keys((hass && hass.states) || {}).filter((id) => domainOf(id) === 'media_player').slice(0, 3);
      return { players: (ids.length ? ids : ['media_player.example']).map((entity) => ({ entity })) };
    }

    setConfig(config) {
      if (!config || typeof config !== 'object') throw new Error('glasshouse-media-card: invalid configuration');
      if (config.layout !== undefined && !['compact', 'full'].includes(config.layout)) throw new Error('glasshouse-media-card: "layout" must be "compact" or "full"');
      if (config.layout === 'full') {
        // the full layout is its own element inside this card; it validates the config itself
        const el = document.createElement('glasshouse-media-full'); el.setConfig(config);
        this._full = el; this._config = config; this._built = false; this.shadowRoot.replaceChildren(el);
        if (this._hass) el.hass = this._hass;
        return;
      }
      if (this._full) { this._full = null; this.shadowRoot.replaceChildren(); }
      let list = config.players;
      if (list === undefined && config.entity) list = [config.entity];
      if (!Array.isArray(list) || !list.length) {
        throw new Error('glasshouse-media-card: "players" must be a non-empty list of media_player entities');
      }
      const players = list.map((p, i) => {
        const o = typeof p === 'string' ? { entity: p } : { ...p };
        if (!o.entity || typeof o.entity !== 'string' || domainOf(o.entity) !== 'media_player' || !o.entity.includes('.')) {
          throw new Error(`glasshouse-media-card: players[${i}] needs a media_player "entity"`);
        }
        return o;
      });
      // standby: minutes with nothing playing before the paused now-playing panel folds into the compact row
      if (config.standby !== undefined && !(typeof config.standby === 'number' && config.standby >= 0)) {
        throw new Error('glasshouse-media-card: "standby" must be a number of minutes (0 = off)');
      }
      const def = config.default === undefined ? 'auto' : config.default;
      if (def !== 'auto' && !players.some((p) => p.entity === def)) {
        throw new Error('glasshouse-media-card: "default" must be "auto" or one of the configured players');
      }
      for (const k of ['show_volume', 'show_group']) {
        if (config[k] !== undefined && typeof config[k] !== 'boolean') {
          throw new Error(`glasshouse-media-card: "${k}" must be true or false`);
        }
      }
      this._config = {
        ...config, players, default: def,
        show_volume: config.show_volume !== false, show_group: config.show_group !== false, standby: Number(config.standby) || 0,
        ignore_sources: (Array.isArray(config.ignore_sources) ? config.ignore_sources : config.ignore_sources ? [config.ignore_sources] : [])
          .map((x) => String(x).toLowerCase()),
      };
      this._built = false;
      this._seen.clear();
      this._active = null;
      this._userPicked = false;
      this._woke = false;
      this._volTarget = null;
      this._seekTarget = null;
      if (this._hass) this.hass = this._hass;
    }

    set hass(hass) {
      this._hass = hass;
      if (this._full) { if (hass) this._full.hass = hass; return; }
      if (!this._config || !hass) return;
      const first = !this._built;
      if (first) this._build();
      if (!this._active) this._active = this._initialActive();
      const ids = this._watchIds();
      let changed = first;
      for (const id of ids) {
        const st = hass.states[id];
        if (!this._seen.has(id) || this._seen.get(id) !== st) { this._seen.set(id, st); changed = true; }
      }
      if (!changed) return;
      this._maybeAutoSwitch();
      this._update();
    }

    get hass() { return this._hass; }

    getCardSize() {
      if (this._full) return this._full.getCardSize();
      const st = this._stateOf(this._active);
      return this._hasMedia(st) ? 9 : 3;
    }

    getGridOptions() {
      if (this._full) return this._full.getGridOptions();
      return { columns: 12, min_columns: 6, rows: 'auto' };
    }

    connectedCallback() {
      document.addEventListener('visibilitychange', this._onVis);
      if (typeof IntersectionObserver === 'function' && !this._io) {
        this._io = new IntersectionObserver((entries) => {
          this._visible = entries.some((e) => e.isIntersecting);
          this._syncTicker();
        });
        this._io.observe(this);
      }
      this._syncTicker();
    }

    disconnectedCallback() {
      document.removeEventListener('visibilitychange', this._onVis);
      if (this._io) { this._io.disconnect(); this._io = null; }
      this._stopTicker();
      clearTimeout(this._sbTimer); this._sbTimer = null;
    }

    /* ------------------------------------------------------------ state */

    /** Standby: nothing has played for `standby` minutes, so a paused/finished player shows the compact row. */
    _standby(st) {
      const mins = this._config.standby;
      clearTimeout(this._sbTimer); this._sbTimer = null;
      if (!mins || !st || st.state === 'playing' || !this._hasMedia(st)) return false;
      if (this._config.players.some((p) => { const x = this._stateOf(p.entity); return x && x.state === 'playing' && !this._ignored(x); })) { this._woke = false; return false; }
      if (this._woke) return false;
      const since = Date.parse(st.last_changed) || Date.now();
      const left = since + mins * 60000 - Date.now();
      if (left > 0) { this._sbTimer = setTimeout(() => this._update(), left + 500); return false; }
      return true;
    }

    _stateOf(id) { return id && this._hass ? this._hass.states[id] : undefined; }

    _watchIds() {
      const ids = new Set(this._config.players.map((p) => p.entity));
      const st = this._stateOf(this._active);
      if (st && Array.isArray(st.attributes.group_members)) st.attributes.group_members.forEach((g) => ids.add(g));
      return [...ids];
    }

    /** ignore_sources: a player on one of these inputs (e.g. a soundbar's "TV") doesn't count as playing music. */
    _ignored(st) {
      const list = this._config.ignore_sources;
      return !!(st && list.length && st.attributes && list.includes(String(st.attributes.source || '').toLowerCase()));
    }

    _hasMedia(st) {
      if (!st || this._ignored(st)) return false;
      if (ACTIVE_STATES.has(st.state)) return true;
      return ['on', 'idle'].includes(st.state) && !!st.attributes.media_title;
    }

    _initialActive() {
      if (this._config.default !== 'auto') return this._config.default;
      return this._mostRecentPlaying() || this._config.players[0].entity;
    }

    _mostRecentPlaying() {
      let best = null, bestT = -Infinity;
      for (const p of this._config.players) {
        const st = this._stateOf(p.entity);
        if (!st || st.state !== 'playing' || this._ignored(st)) continue;
        const t = Date.parse(st.last_changed) || 0;
        if (t > bestT) { bestT = t; best = p.entity; }
      }
      return best;
    }

    /** In auto mode, move to a player that starts playing while the active one has nothing, until the user picks. */
    _maybeAutoSwitch() {
      if (this._userPicked || this._config.default !== 'auto') return;
      const cur = this._stateOf(this._active);
      if (this._hasMedia(cur)) return; // never jump away from something paused or playing
      const next = this._mostRecentPlaying();
      if (next && next !== this._active) this._setActive(next, false);
    }

    _setActive(eid, byUser) {
      if (byUser) this._userPicked = true;
      if (eid === this._active) return;
      this._active = eid;
      this._volTarget = null;
      this._seekTarget = null;
      this._volDrag = false;
      this._seekDrag = false;
      for (const id of this._watchIds()) if (!this._seen.has(id)) this._seen.set(id, this._stateOf(id));
      this._update();
    }

    _playerConf(eid) { return this._config.players.find((p) => p.entity === eid) || { entity: eid }; }

    _nameOf(eid) {
      const c = this._playerConf(eid);
      if (c.name) return c.name;
      const st = this._stateOf(eid);
      return (st && st.attributes.friendly_name) || eid.split('.')[1].replace(/_/g, ' ');
    }

    _call(service, data) {
      if (!this._hass) return undefined;
      const p = this._hass.callService('media_player', service, data);
      if (p && typeof p.catch === 'function') p.catch(() => {});
      return p;
    }

    _haptic(kind) {
      this.dispatchEvent(new CustomEvent('haptic', { detail: kind || 'light', bubbles: true, composed: true }));
    }

    _moreInfo(eid) {
      this.dispatchEvent(new CustomEvent('hass-more-info', { detail: { entityId: eid }, bubbles: true, composed: true }));
    }

    _artUrlFor(st) {
      const pic = st && (st.attributes.entity_picture || st.attributes.entity_picture_local);
      if (!pic) return null;
      if (/^(https?:|data:|blob:)/i.test(pic)) return pic;
      if (this._hass && typeof this._hass.hassUrl === 'function') return this._hass.hassUrl(pic);
      return pic;
    }

    /* ------------------------------------------------------------- build */

    /** Tap = primary, hold (500 ms) = secondary (more-info). Keyboard activation = primary. */
    _press(el, onTap, onHold) {
      let timer = 0, held = false, x0 = 0, y0 = 0;
      const cancel = () => { clearTimeout(timer); timer = 0; };
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        held = false; x0 = e.clientX; y0 = e.clientY;
        cancel();
        timer = setTimeout(() => { timer = 0; held = true; onHold(); }, HOLD_MS);
      });
      el.addEventListener('pointermove', (e) => {
        if (timer && Math.hypot(e.clientX - x0, e.clientY - y0) > MOVE_TOLERANCE) cancel();
      });
      for (const t of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(t, cancel);
      el.addEventListener('contextmenu', (e) => { e.preventDefault(); });
      el.addEventListener('click', (e) => {
        if (held) { held = false; e.preventDefault(); return; }
        onTap();
      });
    }

    _build() {
      const root = this.shadowRoot;
      root.innerHTML = '';
      root.append(h('style', { text: STYLE }));
      const $ = {};
      this._$ = $;

      $.bgImg = h('img', { class: 'bg-img', alt: '', 'aria-hidden': 'true' });
      $.bg = h('div', { class: 'bg' }, [$.bgImg, h('div', { class: 'bg-glow' })]);

      // artwork
      $.artImg = h('img', { alt: '' });
      $.artPh = h('div', { class: 'art-ph' }, icon('mdi:music-note'));
      $.art = h('button', { class: 'art', 'aria-label': 'Play or pause' }, [$.artPh, $.artImg, h('div', { class: 'sheen' })]);
      this._press($.art, () => this._playPause(), () => this._moreInfo(this._active));
      $.artImg.addEventListener('load', () => this._onArtLoad());
      $.artImg.addEventListener('error', () => { $.artImg.classList.remove('ready'); $.artPh.hidden = false; });
      $.bgImg.addEventListener('load', () => $.bgImg.classList.add('ready'));

      // header line
      $.whoIc = icon('mdi:speaker');
      $.whoName = h('span');
      $.src = h('span', { class: 'src' });
      $.who = h('button', { class: 'who', 'aria-label': 'More info' }, [$.whoIc, $.whoName]);
      $.who.addEventListener('click', () => this._moreInfo(this._active));
      $.top = h('div', { class: 'top' }, [$.who, $.src]);

      $.title = h('div', { class: 'title' });
      $.sub = h('div', { class: 'sub' });
      $.meta = h('div', { class: 'meta' }, [$.title, $.sub]);

      // progress
      $.seek = h('input', { type: 'range', min: '0', max: '100', step: '1', 'aria-label': 'Seek' });
      $.el = h('span', { class: 'el' });
      $.dur = h('span', { class: 'dur' });
      $.times = h('div', { class: 'times' }, [$.el, $.dur]);
      $.live = h('div', { class: 'live', text: 'Live' });
      $.prog = h('div', { class: 'prog' }, [$.seek, $.times, $.live]);
      $.seek.addEventListener('input', () => {
        this._seekDrag = true;
        this._paintSeek(Number($.seek.value));
      });
      $.seek.addEventListener('change', () => this._commitSeek(Number($.seek.value)));

      // transport
      const tb = (cls, label, ic) => h('button', { class: cls, 'aria-label': label }, icon(ic));
      $.shuffle = tb('tbtn sm', 'Shuffle', 'mdi:shuffle-variant');
      $.prev = tb('tbtn', 'Previous', 'mdi:skip-previous');
      $.play = tb('play', 'Play', 'mdi:play');
      $.next = tb('tbtn', 'Next', 'mdi:skip-next');
      $.repeat = tb('tbtn sm', 'Repeat', 'mdi:repeat-off');
      $.transport = h('div', { class: 'transport' }, [$.shuffle, $.prev, $.play, $.next, $.repeat]);
      $.play.addEventListener('click', () => this._playPause());
      $.prev.addEventListener('click', () => { this._call('media_previous_track', { entity_id: this._active }); this._haptic('light'); });
      $.next.addEventListener('click', () => { this._call('media_next_track', { entity_id: this._active }); this._haptic('light'); });
      $.shuffle.addEventListener('click', () => {
        const st = this._stateOf(this._active);
        this._call('shuffle_set', { entity_id: this._active, shuffle: !(st && st.attributes.shuffle) });
        this._haptic('light');
      });
      $.repeat.addEventListener('click', () => {
        const st = this._stateOf(this._active);
        const cur = (st && st.attributes.repeat) || 'off';
        this._call('repeat_set', { entity_id: this._active, repeat: REPEAT_NEXT[cur] || 'off' });
        this._haptic('light');
      });

      // volume
      $.mute = h('button', { class: 'mute', 'aria-label': 'Mute' }, icon('mdi:volume-high'));
      $.vol = h('input', { type: 'range', min: '0', max: '100', step: '1', 'aria-label': 'Volume' });
      $.vv = h('span', { class: 'vv' });
      $.vdown = h('button', { class: 'vstep', 'aria-label': 'Volume down' }, icon('mdi:volume-minus'));
      $.vup = h('button', { class: 'vstep', 'aria-label': 'Volume up' }, icon('mdi:volume-plus'));
      $.volRow = h('div', { class: 'vol' }, [$.mute, $.vol, $.vv, $.vdown, $.vup]);
      $.mute.addEventListener('click', () => {
        const st = this._stateOf(this._active);
        this._call('volume_mute', { entity_id: this._active, is_volume_muted: !(st && st.attributes.is_volume_muted) });
        this._haptic('light');
      });
      $.vol.addEventListener('input', () => { this._volDrag = true; this._paintVol(Number($.vol.value)); });
      $.vol.addEventListener('change', () => this._commitVol(Number($.vol.value)));
      $.vdown.addEventListener('click', () => this._call('volume_down', { entity_id: this._active }));
      $.vup.addEventListener('click', () => this._call('volume_up', { entity_id: this._active }));

      $.main = h('div', { class: 'main' }, [$.top, $.meta, $.prog, $.transport, $.volRow]);
      $.now = h('div', { class: 'now' }, [$.art, $.main]);

      // idle
      $.idleIc = icon('mdi:speaker');
      $.idleT = h('div', { class: 't', text: 'Nothing playing' });
      $.idleS = h('div', { class: 's' });
      $.pwr = h('button', { class: 'pwr', 'aria-label': 'Turn on' }, [icon('mdi:power'), h('span', { text: 'Turn on' })]);
      $.pwr.addEventListener('click', () => { this._call('turn_on', { entity_id: this._active }); this._haptic('light'); });
      $.idleArt = h('img', { class: 'idle-art', alt: '', hidden: true });
      $.idleArt.addEventListener('error', () => { $.idleArt.hidden = true; });
      $.idleBox = h('button', { class: 'idle-ic', 'aria-label': 'More info' }, [$.idleIc, $.idleArt]);
      $.idleBox.addEventListener('click', () => this._moreInfo(this._active));
      // standby: resume what was paused, or tap the text to bring the full panel back
      $.resume = h('button', { class: 'pwr', 'aria-label': 'Resume' }, [icon('mdi:play'), h('span', { text: 'Resume' })]);
      $.resume.addEventListener('click', () => { this._woke = true; this._call('media_play', { entity_id: this._active }); this._haptic('light'); this._update(); });
      $.idleS3 = h('div', { class: 's3' });
      $.idleTxt = h('button', { class: 'idle-txt', 'aria-label': 'Show now playing' }, [$.idleT, $.idleS, $.idleS3]);
      $.idleTxt.addEventListener('click', () => { if (this._sleepy) { this._woke = true; this._update(); } else this._moreInfo(this._active); });
      $.idle = h('div', { class: 'idle' }, [$.idleBox, $.idleTxt, $.pwr, $.resume]);

      // speakers + group
      // ha-scrollbar: hass-swipe-navigation leaves horizontally scrollable .ha-scrollbar elements alone
      $.chips = h('div', { class: 'chips ha-scrollbar', role: 'group', 'aria-label': 'Speakers' });
      $.spkN = h('span', { class: 'n' });
      $.speakers = h('div', { class: 'section' }, [h('div', { class: 'section-h' }, [h('span', { text: 'Speakers' }), $.spkN]), $.chips]);
      $.groups = h('div', { class: 'groups', role: 'group', 'aria-label': 'Group speakers' });
      $.grpH = h('span', { text: 'Group' });
      $.group = h('div', { class: 'section' }, [h('div', { class: 'section-h' }, [$.grpH]), $.groups]);

      $.card = h('ha-card', {}, [$.bg, $.now, $.idle, $.speakers, $.group]);
      root.append($.card);

      this._chips.clear();
      this._gtogs.clear();
      for (const p of this._config.players) this._chips.set(p.entity, this._makeChip(p));
      $.chips.append(...this._chips.values());
      this._built = true;
    }

    _makeChip(p) {
      const eid = p.entity;
      let ic;
      if (p.icon) ic = icon(p.icon);
      else { ic = h('ha-state-icon'); }
      const eq = h('span', { class: 'eq', 'aria-hidden': 'true' }, [h('i'), h('i'), h('i')]);
      const nm = h('span', { class: 'nm' });
      const lnk = h('span', { class: 'lnk', hidden: true, 'aria-hidden': 'true' }, icon('mdi:link-variant'));
      const badge = h('span', { class: 'badge', hidden: true }, icon('mdi:alert-circle-outline'));
      const chip = h('button', { class: 'chip', 'data-entity': eid, 'aria-pressed': 'false' },
        [h('span', { class: 'ci' }, ic), badge, nm, lnk, eq]);
      chip._parts = { ic, eq, nm, lnk, badge };
      this._press(chip, () => { this._setActive(eid, true); this._haptic('light'); }, () => this._moreInfo(eid));
      return chip;
    }

    /* ------------------------------------------------------------ update */

    _update() {
      if (!this._built || !this._hass) return;
      const $ = this._$;
      const c = this._config;
      const eid = this._active;
      const st = this._stateOf(eid);
      const a = (st && st.attributes) || {};
      const sleepy = (this._sleepy = this._standby(st));
      const media = this._hasMedia(st) && !sleepy;
      const playing = !!st && st.state === 'playing';
      const unavailable = !st || st.state === 'unavailable';
      $.card.classList.toggle('is-standby', sleepy);

      $.card.classList.toggle('is-idle', !media && !sleepy);
      $.card.classList.toggle('is-paused', media && !playing);
      $.card.classList.toggle('no-art', media && !this._artUrlFor(st));
      $.now.hidden = !media;
      $.idle.hidden = media;

      // artwork + colour
      const url = media || sleepy ? this._artUrlFor(st) : null;
      if (url !== this._artUrl) {
        this._artUrl = url;
        $.artImg.classList.remove('ready');
        $.bgImg.classList.remove('ready');
        if (url) {
          $.artImg.src = url;
          $.bgImg.src = url;
          $.artPh.hidden = true;
          this._sampleColor(url);
        } else {
          $.artImg.removeAttribute('src');
          $.bgImg.removeAttribute('src');
          $.artPh.hidden = false;
          this._setArtColor(null);
        }
      }

      const name = this._nameOf(eid);
      if (media) {
        setText($.whoName, name);
        $.whoIc.setAttribute('icon', playing ? 'mdi:volume-high' : 'mdi:pause');
        const source = a.app_name || a.source || '';
        setText($.src, source);
        $.src.hidden = !source;
        setText($.title, a.media_title || 'Unknown title');
        const lead = a.media_artist || a.media_album_artist || a.media_series_title || a.media_channel || '';
        const tail = a.media_album_name || (a.media_season && a.media_episode ? `S${a.media_season} · E${a.media_episode}` : '');
        $.sub.textContent = '';
        if (lead) $.sub.append(h('b', { text: lead }));
        if (lead && tail) $.sub.append(document.createTextNode(' · '));
        if (tail) $.sub.append(document.createTextNode(tail));
        if (!lead && !tail) $.sub.textContent = cap(st.state);
        setAttr($.art, 'aria-label', `${playing ? 'Pause' : 'Play'} ${a.media_title || ''}`.trim());

        // progress
        const dur = Number(a.media_duration);
        const hasDur = dur > 0;
        $.seek.hidden = !hasDur;
        $.times.hidden = !hasDur;
        $.live.hidden = hasDur || !playing;
        $.prog.hidden = !hasDur && !playing;
        $.seek.disabled = !has(st, F.SEEK);
        if (hasDur) setAttr($.seek, 'max', String(Math.round(dur)));
        setText($.dur, fmtTime(dur));
        if (this._seekTarget && (this._seekTarget.eid !== eid
          || a.media_position_updated_at !== this._seekTarget.base || Date.now() > this._seekTarget.until)) this._seekTarget = null;
        this._tick();

        // transport
        const canPause = has(st, F.PAUSE), canPlay = has(st, F.PLAY) || canPause, canStop = has(st, F.STOP);
        const showPlay = playing ? canPause || canStop : canPlay;
        $.play.classList.toggle('na', !showPlay);
        $.play.disabled = !showPlay;
        const pIcon = playing ? (canPause ? 'mdi:pause' : 'mdi:stop') : 'mdi:play';
        $.play.firstChild.setAttribute('icon', pIcon);
        setAttr($.play, 'aria-label', playing ? (canPause ? 'Pause' : 'Stop') : 'Play');
        this._gate($.prev, has(st, F.PREVIOUS_TRACK));
        this._gate($.next, has(st, F.NEXT_TRACK));
        this._gate($.shuffle, has(st, F.SHUFFLE_SET));
        this._gate($.repeat, has(st, F.REPEAT_SET));
        setAttr($.shuffle, 'aria-pressed', String(!!a.shuffle));
        $.shuffle.firstChild.setAttribute('icon', a.shuffle ? 'mdi:shuffle-variant' : 'mdi:shuffle-disabled');
        const rep = a.repeat || 'off';
        setAttr($.repeat, 'aria-pressed', String(rep !== 'off'));
        $.repeat.firstChild.setAttribute('icon', rep === 'one' ? 'mdi:repeat-once' : rep === 'all' ? 'mdi:repeat' : 'mdi:repeat-off');
        setAttr($.repeat, 'aria-label', `Repeat: ${rep}`);

        // volume
        const canSet = has(st, F.VOLUME_SET) && isNum(a.volume_level);
        const canMute = has(st, F.VOLUME_MUTE);
        const canStep = !canSet && has(st, F.VOLUME_STEP);
        $.volRow.hidden = !c.show_volume || !(canSet || canMute || canStep);
        $.vol.hidden = !canSet;
        $.vv.hidden = !canSet;
        $.vdown.hidden = !canStep;
        $.vup.hidden = !canStep;
        $.mute.disabled = !canMute;
        const muted = !!a.is_volume_muted;
        setAttr($.mute, 'aria-pressed', String(muted));
        setAttr($.mute, 'aria-label', muted ? 'Unmute' : 'Mute');
        $.volRow.classList.toggle('muted', muted);
        if (canSet && !this._volDrag) {
          let v = Number(a.volume_level);
          const t = this._volTarget;
          if (t && t.eid === eid && Date.now() < t.until && Math.abs(v - t.v) > VOL_TOL) v = t.v;
          else this._volTarget = null;
          $.vol.value = String(Math.round(v * 100));
          this._paintVol(Math.round(v * 100));
        } else if (!canSet) {
          this._paintVolIcon(muted ? 0 : 50);
        }
      } else {
        $.idleIc.setAttribute('icon', this._playerConf(eid).icon || 'mdi:speaker');
        const off = !st || ['off', 'standby'].includes(st.state);
        const stateText = !st ? 'Not found' : unavailable ? 'Unavailable' : off ? 'Off' : cap(st.state);
        if (sleepy) {
          // title, then artist · album, then the speaker and state
          setText($.idleT, a.media_title || 'Nothing playing');
          const lead = a.media_artist || a.media_album_artist || a.media_series_title || a.media_channel || '';
          const tail = a.media_album_name || '';
          $.idleS.textContent = '';
          if (lead) $.idleS.append(h('b', { text: lead }));
          if (lead && tail) $.idleS.append(document.createTextNode(' · '));
          if (tail) $.idleS.append(document.createTextNode(tail));
          if (!lead && !tail) $.idleS.textContent = name;
          $.idleS3.replaceChildren(icon('mdi:pause'), document.createTextNode(`${name} · ${cap(st.state)}`));
        } else {
          setText($.idleT, unavailable ? 'Speaker unavailable' : 'Nothing playing');
          setText($.idleS, `${name} · ${stateText}`);
          $.idleS3.textContent = '';
        }
        const artUrl = sleepy ? this._artUrlFor(st) : null;
        if (artUrl) { if ($.idleArt.getAttribute('src') !== artUrl) $.idleArt.src = artUrl; $.idleArt.hidden = false; }
        else { $.idleArt.hidden = true; $.idleArt.removeAttribute('src'); }
        $.idleIc.hidden = !!artUrl;
        $.pwr.hidden = sleepy || !(off && st && has(st, F.TURN_ON));
        $.resume.hidden = !(sleepy && (has(st, F.PLAY) || has(st, F.PAUSE)));
      }

      this._updateChips();
      this._updateGroup();
      this._syncTicker();
    }

    _gate(btn, ok) {
      btn.classList.toggle('na', !ok);
      btn.disabled = !ok;
      if (ok) btn.removeAttribute('aria-hidden'); else btn.setAttribute('aria-hidden', 'true');
    }

    _updateChips() {
      const $ = this._$;
      const act = this._stateOf(this._active);
      const members = (act && Array.isArray(act.attributes.group_members)) ? act.attributes.group_members : [];
      let playingN = 0;
      for (const [eid, chip] of this._chips) {
        const st = this._stateOf(eid);
        const p = chip._parts;
        const playing = !!st && st.state === 'playing' && !this._ignored(st); // a soundbar on its TV input isn't "playing" here
        if (playing) playingN += 1;
        setText(p.nm, this._nameOf(eid));
        if (p.ic.tagName === 'HA-STATE-ICON') { p.ic.hass = this._hass; p.ic.stateObj = st; }
        chip.classList.toggle('playing', playing);
        chip.classList.toggle('unavail', !st || st.state === 'unavailable');
        p.badge.hidden = !(!st || st.state === 'unavailable');
        p.eq.classList.toggle('on', playing);
        p.eq.hidden = !playing && !(st && st.state === 'paused' && !this._ignored(st));
        p.lnk.hidden = !(eid !== this._active && members.includes(eid) && members.length > 1);
        setAttr(chip, 'aria-pressed', String(eid === this._active));
        const stText = !st ? 'not found' : st.state;
        setAttr(chip, 'aria-label', `${this._nameOf(eid)}, ${stText}`);
      }
      setText($.spkN, playingN ? `${playingN} playing` : '');
      $.speakers.hidden = this._config.players.length < 2;
    }

    _updateGroup() {
      const $ = this._$;
      const eid = this._active;
      const st = this._stateOf(eid);
      const members = st && Array.isArray(st.attributes.group_members) ? st.attributes.group_members : null;
      const show = this._config.show_group && !!members && this._hasMedia(st) && !this._sleepy;
      $.group.hidden = !show;
      if (!show) return;
      const candidates = [];
      for (const p of this._config.players) if (p.entity !== eid) candidates.push(p.entity);
      for (const m of members) if (m !== eid && !candidates.includes(m)) candidates.push(m);
      // drop toggles no longer relevant
      for (const [id, el] of this._gtogs) if (!candidates.includes(id)) { el.remove(); this._gtogs.delete(id); }
      candidates.forEach((id, i) => {
        let el = this._gtogs.get(id);
        if (!el) {
          el = h('button', { class: 'gtog', 'data-entity': id, 'aria-pressed': 'false' }, [icon('mdi:plus'), h('span')]);
          el.addEventListener('click', () => this._toggleGroup(id));
          this._gtogs.set(id, el);
        }
        if ($.groups.children[i] !== el) $.groups.insertBefore(el, $.groups.children[i] || null);
        const joined = members.includes(id);
        const other = this._stateOf(id);
        el.disabled = !other || other.state === 'unavailable';
        setAttr(el, 'aria-pressed', String(joined));
        el.firstChild.setAttribute('icon', joined ? 'mdi:check-circle' : 'mdi:plus-circle-outline');
        setText(el.lastChild, this._nameOf(id));
        setAttr(el, 'aria-label', `${joined ? 'Remove' : 'Add'} ${this._nameOf(id)} ${joined ? 'from' : 'to'} the group`);
      });
      const n = members.filter((m) => m !== eid).length;
      setText($.grpH, n ? `Group · ${n + 1} speakers` : 'Group');
      $.group.hidden = !candidates.length;
    }

    /* ----------------------------------------------------------- actions */

    _playPause() {
      const st = this._stateOf(this._active);
      if (!st || !this._hasMedia(st)) return;
      const playing = st.state === 'playing';
      if (playing && !has(st, F.PAUSE) && has(st, F.STOP)) this._call('media_stop', { entity_id: this._active });
      else this._call('media_play_pause', { entity_id: this._active });
      this._haptic('light');
    }

    _toggleGroup(id) {
      const st = this._stateOf(this._active);
      const members = (st && st.attributes.group_members) || [];
      if (members.includes(id)) this._call('unjoin', { entity_id: id });
      else this._call('join', { entity_id: this._active, group_members: [id] });
      this._haptic('light');
    }

    _commitSeek(pos) {
      this._seekDrag = false;
      const st = this._stateOf(this._active);
      if (!st || !has(st, F.SEEK)) return;
      this._seekTarget = {
        eid: this._active, pos, base: st.attributes.media_position_updated_at,
        at: Date.now(), until: Date.now() + TARGET_TTL,
      };
      this._call('media_seek', { entity_id: this._active, seek_position: pos });
      this._tick();
    }

    _commitVol(v) {
      this._volDrag = false;
      const level = Math.round(clamp(v, 0, 100)) / 100;
      this._volTarget = { eid: this._active, v: level, until: Date.now() + TARGET_TTL };
      this._call('volume_set', { entity_id: this._active, volume_level: level });
      this._paintVol(Math.round(level * 100));
    }

    _paintVol(v) {
      const $ = this._$;
      $.vol.style.setProperty('--p', `${v}%`);
      setText($.vv, String(v));
      this._paintVolIcon(v);
    }

    _paintVolIcon(v) {
      const $ = this._$;
      const st = this._stateOf(this._active);
      const muted = !!(st && st.attributes.is_volume_muted);
      const ic = muted || v === 0 ? 'mdi:volume-off' : v < 34 ? 'mdi:volume-low' : v < 67 ? 'mdi:volume-medium' : 'mdi:volume-high';
      $.mute.firstChild.setAttribute('icon', ic);
    }

    _paintSeek(pos) {
      const $ = this._$;
      const max = Number($.seek.max) || 1;
      $.seek.style.setProperty('--p', `${clamp((pos / max) * 100, 0, 100)}%`);
      setText($.el, fmtTime(pos));
      setAttr($.seek, 'aria-valuetext', `${fmtTime(pos)} of ${fmtTime(max)}`);
    }

    /** Current position of the active player (seconds), honouring a pending seek. */
    _position(now) {
      const st = this._stateOf(this._active);
      if (!st) return 0;
      const t = now === undefined ? Date.now() : now;
      const s = this._seekTarget;
      if (s && s.eid === this._active) {
        const d = Number(st.attributes.media_duration);
        const p = s.pos + (st.state === 'playing' ? (t - s.at) / 1000 : 0);
        return d > 0 ? clamp(p, 0, d) : p;
      }
      return livePosition(st, t);
    }

    _tick() {
      if (!this._built || this._seekDrag) return;
      const st = this._stateOf(this._active);
      if (!st || !(Number(st.attributes.media_duration) > 0)) return;
      const pos = this._position();
      this._$.seek.value = String(Math.floor(pos));
      this._paintSeek(pos);
    }

    /* ------------------------------------------------- progress ticker */

    _shouldTick() {
      if (this._full) return false; // the full layout keeps its own clock
      const st = this._stateOf(this._active);
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      return !!(this.isConnected && this._visible && !hidden && st && st.state === 'playing'
        && Number(st.attributes.media_duration) > 0);
    }

    _syncTicker() {
      if (this._shouldTick()) this._startTicker();
      else this._stopTicker();
    }

    _startTicker() {
      if (this._raf) return;
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (f) => setTimeout(f, 250);
      let last = 0;
      const loop = (ts) => {
        if (!this._shouldTick()) { this._raf = 0; return; }
        // repaint ~4x a second: smooth enough for the bar, cheap on battery
        if (!last || (ts || Date.now()) - last > 240) { last = ts || Date.now(); this._tick(); }
        this._raf = raf(loop);
      };
      this._raf = raf(loop);
    }

    _stopTicker() {
      if (!this._raf) return;
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._raf);
      clearTimeout(this._raf);
      this._raf = 0;
    }

    /* --------------------------------------------------- art colour */

    _onArtLoad() {
      const $ = this._$;
      $.artImg.classList.add('ready');
      $.artPh.hidden = true;
    }

    _sampleColor(url) {
      const isSameOrigin = (() => {
        if (/^(data:|blob:)/i.test(url)) return true;
        try { return new URL(url, location.href).origin === location.origin; } catch (e) { return false; }
      })();
      const img = new Image();
      if (!isSameOrigin) img.crossOrigin = 'anonymous'; // works only if the server sends CORS headers
      img.decoding = 'async';
      img.onload = () => { if (this._artUrl === url) this._setArtColor(sampleImage(img)); };
      img.onerror = () => { if (this._artUrl === url) this._setArtColor(null); };
      img.src = url;
    }

    _setArtColor(rgb) {
      const card = this._$.card;
      if (rgb) card.style.setProperty('--art', `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`);
      else card.style.removeProperty('--art');
      this._artColor = rgb;
    }
  }

  GlasshouseMediaCard._internals = { livePosition, dominantColor, fmtTime, F };

  if (!customElements.get(TAG)) {
    customElements.define(TAG, GlasshouseMediaCard);
    window.customCards = window.customCards || [];
    window.customCards.push({
      type: TAG,
      name: 'Glasshouse Media Card',
      description: 'A premium now-playing card with artwork glow, live progress, volume, speaker switching and grouping.',
      preview: true,
      documentationURL: 'https://github.com/petergCA/glasshouse-media-card',
    });
    console.info(
      `%c GLASSHOUSE-MEDIA-CARD %c v${VERSION} `,
      'color:#0a0f18;background:#c48cff;font-weight:700;border-radius:4px 0 0 4px;padding:2px 4px',
      'color:#e9eef6;background:#1b2333;font-weight:600;border-radius:0 4px 4px 0;padding:2px 4px',
    );
  }
})();

/*
 * layout: full — a big now-playing pane (cover, controls, up next, favorites, find music) over a speaker list where checks choose
 * which Sonos speakers play together, every speaker has its own volume, and a do-not-disturb row opens a sheet of switches.
 * `part: now` / `part: speakers` with a shared `link` splits it into two cards that stay in step.
 */
(() => {
  const TAG = 'glasshouse-media-full'; // internal: drawn inside glasshouse-media-card when layout: full
  const MP = 'media_player';
  const SEEK = 2, PREV = 16, NEXT = 32, SHUFFLE = 32768, REPEATS = 262144;

  // ------------------------------------------------------------------ helpers
  const h = (tag, attrs, kids) => {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v; else if (k === 'text') el.textContent = v; else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of [].concat(kids || [])) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  };
  const icon = (name) => { const el = document.createElement('ha-icon'); el.setAttribute('icon', name); return el; };
  const setIcon = (el, name) => { if (el && el.getAttribute('icon') !== name) el.setAttribute('icon', name); };
  const setText = (el, t) => { t = t == null ? '' : String(t); if (el && el.textContent !== t) el.textContent = t; };
  const setCls = (el, cls, on) => { if (el) el.classList.toggle(cls, !!on); };
  const isUn = (st) => !st || st.state === 'unavailable' || st.state === 'unknown';
  const has = (s, bit) => !!s && (Number(s.attributes.supported_features) & bit) === bit;
  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const mins = (ms) => { const m = Math.max(1, Math.round(ms / 60e3)); if (m < 60) return `${m} min`; const hh = Math.floor(m / 60), mm = m % 60; return mm ? `${hh} h ${mm} min` : `${hh} h`; };
  const moreInfo = (node, id) => node.dispatchEvent(new CustomEvent('hass-more-info', { detail: { entityId: id }, bubbles: true, composed: true }));
  const haptic = (node) => node.dispatchEvent(new CustomEvent('haptic', { detail: 'light', bubbles: true, composed: true }));
  // tap vs. hold (500 ms); a swipe or cancelled gesture is not a tap, the click after a hold is swallowed
  const press = (el, onTap, onHold) => {
    let t = null, pid = null, sx = 0, sy = 0, moved = false, until = 0;
    const clear = () => { if (t) { clearTimeout(t); t = null; } };
    el.addEventListener('pointerdown', (e) => { if (!e.isPrimary) return; pid = e.pointerId; sx = e.clientX; sy = e.clientY; moved = false; clear(); if (onHold) t = setTimeout(() => { t = null; until = Date.now() + 800; onHold(e); }, 500); });
    el.addEventListener('pointermove', (e) => { if (e.pointerId === pid && (Math.abs(e.clientX - sx) > 12 || Math.abs(e.clientY - sy) > 12)) { moved = true; clear(); } });
    el.addEventListener('pointerup', clear);
    el.addEventListener('pointercancel', () => { moved = true; clear(); });
    el.addEventListener('contextmenu', (e) => { if (onHold) e.preventDefault(); });
    el.addEventListener('click', (e) => { if (Date.now() < until) { until = 0; return; } if (moved && e.detail) { moved = false; return; } onTap(e); });
  };

  // ------------------------------------------------------------------ logic (pure, exported for tests)
  const L = {};
  // music worth showing: not an ignored input (a soundbar on its TV input), not a spoken announcement
  L.music = (s, ignore) => !!s && !isUn(s) && !(ignore || []).includes(s.attributes.source) && !/tts_proxy/.test(String(s.attributes.media_content_id || ''));
  L.lead = (states, id) => { const g = states[id] && states[id].attributes.group_members; return (g && g.length > 1 && states[g[0]]) ? g[0] : id; };
  // which player Now playing follows: a playing speaker, then another playing player, then whatever was paused last
  L.nowPlayer = (states, speakers, others, ignore) => {
    const st = (id) => states[id]; const play = (id) => L.music(st(id), ignore) && st(id).state === 'playing';
    const p = speakers.find(play); if (p) return L.lead(states, p);
    const o = others.find(play); if (o) return o;
    const z = [...speakers, ...others].filter((id) => L.music(st(id), ignore) && st(id).state === 'paused' && st(id).attributes.media_title);
    z.sort((a, b) => String(st(b).last_changed).localeCompare(String(st(a).last_changed)));
    return z.length ? L.lead(states, z[0]) : null;
  };
  // steps that leave exactly the wanted speakers grouped. src = the leader whose music comes along (or null to start fresh).
  // Others join before the leader leaves, so the speakers that stay inherit its music.
  L.speakerPlan = (states, want, src) => {
    const mem = (id) => { const g = states[id] && states[id].attributes.group_members; return g && g.length ? g : [id]; }; const steps = [];
    let at = src || want.find((x) => L.lead(states, x) === x) || want[0]; let g = mem(at);
    if (!src && L.lead(states, at) !== at) { steps.push(['unjoin', { entity_id: [at] }]); g = [at]; }
    const miss = want.filter((x) => !g.includes(x)), extra = g.filter((x) => !want.includes(x));
    if (miss.length) steps.push(['join', { entity_id: at, group_members: miss }]);
    if (extra.length) steps.push(['unjoin', { entity_id: extra }]);
    if (!want.includes(at)) at = want.find((x) => g.includes(x)) || want[0];
    return { steps, lead: at };
  };
  // [id, x] pairs in the order of `order`; ids not in it keep their place after the listed ones
  L.orderBy = (rows, order) => { const o = order || [], at = (id) => { const i = o.indexOf(id); return i < 0 ? o.length : i; }; return rows.map((r, i) => [r, i]).sort((a, b) => at(a[0][0]) - at(b[0][0]) || a[1] - b[1]).map((x) => x[0]); };
  // master volume: every playing speaker keeps its share of the loudest one, so the balance holds. Volumes are whole percents,
  // so while the speakers still sit where the last move put them, the remembered ratio is reused instead of re-reading it.
  L.masterPlan = (levels, target, memo) => {
    const ids = Object.keys(levels).sort(); const same = !!memo && memo.ids.join() === ids.join() && ids.every((k) => Math.abs(levels[k] - memo.last[k]) <= 0.015);
    let ratio;
    if (same) ratio = memo.ratio;
    else { const top = Math.max(0, ...ids.map((k) => levels[k])); ratio = Object.fromEntries(ids.map((k) => [k, top > 0 ? levels[k] / top : 1])); }
    const set = Object.fromEntries(ids.map((k) => [k, Math.round(Math.min(1, Math.max(0, ratio[k] * target)) * 100) / 100]));
    return { set, memo: { ids, ratio, last: set } };
  };
  L.dndSummary = (names) => (!names.length ? 'Off everywhere' : names.length <= 2 ? `On: ${names.join(', ')}` : `On in ${names.length} rooms`);
  L.favorites = (s) => ((s && s.attributes.source_list) || []).filter((x) => x && !/^(line-in|tv)$/i.test(x));
  // any SpotifyPlus item as { kind, uri, id, name, sub, img }; null for things that can't be played
  L.spItem = (x) => {
    if (!x) return null;
    const o = x.type ? x : x.track || x.album; if (!o || !o.uri) return null;
    const by = (a) => (a || []).map((p) => p.name).filter(Boolean).join(', ');
    const img = o.image_url || (o.images && o.images[0] && o.images[0].url) || (o.album && o.album.image_url) || '';
    const kind = o.type, name = String(o.name || '').trim();
    const sub = kind === 'track' || kind === 'album' ? by(o.artists) : kind === 'playlist' ? (o.owner && o.owner.display_name) || '' : kind === 'artist' ? 'Artist' : '';
    return name && ['track', 'album', 'playlist', 'artist'].includes(kind) ? { kind, uri: o.uri, id: o.id, name, sub, img } : null;
  };

  // ------------------------------------------------------------------ config
  const ent = (x, what) => {
    const o = typeof x === 'string' ? { entity: x } : Object.assign({}, x || {});
    if (!o.entity || typeof o.entity !== 'string' || !o.entity.includes('.')) throw new Error(`glasshouse-media-card (layout: full): every ${what} needs an entity`);
    return o;
  };
  function normalize(c) {
    if (!c || !Array.isArray(c.speakers) || !c.speakers.length) throw new Error('glasshouse-media-card (layout: full): `speakers` (a list of Sonos media_player entities) is required');
    if (c.part && c.part !== 'both' && !c.link) throw new Error('glasshouse-media-card (layout: full): `part: now` or `part: speakers` needs a `link` name shared by both cards');
    const dnd = c.dnd ? (Array.isArray(c.dnd) ? { items: c.dnd } : c.dnd) : null;
    return {
      part: ['now', 'speakers', 'both'].includes(c.part) ? c.part : 'both', link: c.link ? String(c.link) : null,
      title: c.title || 'Now playing', speakers_title: c.speakers_title === undefined ? 'Speakers' : c.speakers_title,
      speakers: c.speakers.map((x) => ent(x, 'speaker')),
      zones: (c.zones || []).map((x) => { const o = ent(x, 'zone'); if (!o.follows) throw new Error('glasshouse-media-card (layout: full): every zone needs `follows` (the speaker it plays with)'); return o; }),
      extra: (c.extra || []).map((x) => ent(x, 'extra speaker')),
      order: Array.isArray(c.order) ? c.order : null,
      players: (c.players || []).map((x) => (typeof x === 'string' ? x : x.entity)).filter(Boolean),
      spotify: c.spotify || null, ignore_sources: c.ignore_sources || ['TV'], queue: c.queue === undefined ? 20 : Math.max(0, Number(c.queue) || 0),
      dnd: dnd && Array.isArray(dnd.items) && dnd.items.length ? { title: dnd.title || 'Do not disturb', items: dnd.items.map((x) => { if (!x || !x.entity) throw new Error('glasshouse-media-card (layout: full): every dnd item needs an entity (its switch)'); return x; }) } : null,
    };
  }

  // ------------------------------------------------------------------ style
  const STYLE = `
    :host {
      --gh-font: var(--glasshouse-font, -apple-system, "SF Pro Text", Inter, Roboto, system-ui, sans-serif);
      --gh-surface: var(--glasshouse-surface, rgba(255,255,255,0.045));
      --gh-surface-2: var(--glasshouse-surface-2, rgba(255,255,255,0.075));
      --gh-border: var(--glasshouse-border, rgba(255,255,255,0.09));
      --gh-blur: var(--glasshouse-blur, 18px);
      --gh-radius: var(--glasshouse-radius, 22px);
      --gh-radius-sm: var(--glasshouse-radius-sm, 14px);
      --gh-pad: var(--glasshouse-pad, 16px);
      --gh-gap: var(--glasshouse-gap, 10px);
      --gh-text: var(--glasshouse-text, #e9eef6);
      --gh-text-2: var(--glasshouse-text-2, #93a0b5);
      --gh-text-3: var(--glasshouse-text-3, #5d697d);
      --gh-alert: var(--glasshouse-alert, #ff5c5c);
      --gh-warn: var(--glasshouse-warn, #e3b341);
      --gh-accent: var(--glasshouse-media, #c48cff);
      display: block; font-family: var(--gh-font); color: var(--gh-text);
    }
    ha-card { display: flex; flex-direction: column; gap: var(--gh-gap); background: none; border: 0; box-shadow: none; padding: 0; overflow: visible; color: var(--gh-text); font-family: var(--gh-font); -webkit-tap-highlight-color: transparent; }
    .pane { position: relative; overflow: hidden; box-sizing: border-box; padding: var(--gh-pad); background: var(--gh-surface); border: 1px solid var(--gh-border); border-radius: var(--gh-radius);
      backdrop-filter: blur(var(--gh-blur)) saturate(140%); -webkit-backdrop-filter: blur(var(--gh-blur)) saturate(140%); display: flex; flex-direction: column; gap: 12px; }
    .pane > * { position: relative; }
    button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; -webkit-tap-highlight-color: transparent; touch-action: manipulation; user-select: none; -webkit-user-select: none; text-align: inherit; }
    button:focus-visible { outline: 2px solid var(--gh-accent); outline-offset: 2px; }
    button:disabled { opacity: .35; cursor: default; }
    [hidden] { display: none !important; }
    .lbl { font-size: 11px; font-weight: 650; letter-spacing: .09em; text-transform: uppercase; color: var(--gh-text-2); }
    .head { display: flex; align-items: center; gap: 10px; min-height: 34px; }
    .head > ha-icon { --mdc-icon-size: 20px; color: var(--gh-accent); }
    .head .t { flex: 1; font-size: 16px; font-weight: 650; }
    .head .meta { font-size: 12px; color: var(--gh-text-2); }
    .pill { display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 13px; border-radius: 999px; font-size: 13px; font-weight: 600; white-space: nowrap;
      background: color-mix(in srgb, var(--gh-surface-2) 80%, transparent); box-shadow: inset 0 0 0 1px var(--gh-border); }
    .pill ha-icon { --mdc-icon-size: 17px; color: var(--gh-accent); }
    .pill:active { transform: scale(.96); }

    /* now playing: the cover tints the pane */
    .np-bg { position: absolute !important; inset: -15%; background: center / cover; filter: blur(34px) saturate(1.3); opacity: .22; pointer-events: none; }
    .np.idle .np-bg { display: none; }
    .np-art { align-self: center; width: min(100%, 300px); aspect-ratio: 1; border-radius: var(--gh-radius-sm); overflow: hidden; display: grid; place-items: center;
      background: var(--gh-surface-2); box-shadow: 0 14px 34px -16px rgba(0,0,0,.6); }
    .np-art img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .np-art ha-icon { --mdc-icon-size: 56px; color: var(--gh-text-3); }
    .np.idle .np-art { width: 96px; }
    .np.idle .np-art ha-icon { --mdc-icon-size: 40px; }
    .np-info { display: flex; flex-direction: column; gap: 3px; text-align: center; min-width: 0; }
    .np-t { font-size: 20px; font-weight: 700; line-height: 1.2; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .np-a { font-size: 14px; color: var(--gh-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .np-a:empty { display: none; }
    .np-on { display: flex; justify-content: center; align-items: center; gap: 5px; font-size: 13px; font-weight: 600; color: var(--gh-accent); white-space: nowrap; overflow: hidden; }
    .np-on ha-icon { --mdc-icon-size: 17px; flex: none; } .np-on span { overflow: hidden; text-overflow: ellipsis; }
    .np.err .np-on { color: var(--gh-alert); }
    .np-pr { display: grid; grid-template-columns: 38px minmax(0, 1fr) 38px; align-items: center; gap: 6px; font-size: 11.5px; color: var(--gh-text-2); font-variant-numeric: tabular-nums; }
    .np-pr > span:last-child { text-align: right; }
    .np-bar { height: 24px; display: grid; align-items: center; background: linear-gradient(var(--gh-surface-2), var(--gh-surface-2)) center / 100% 5px no-repeat; }
    .np-bar i { display: block; height: 5px; border-radius: 3px; background: var(--gh-accent); }
    .np-ctl { display: flex; justify-content: center; align-items: center; gap: 10px; }
    .np-b { width: 46px; height: 46px; border-radius: 50%; display: grid; place-items: center; background: color-mix(in srgb, var(--gh-surface-2) 85%, transparent); box-shadow: inset 0 0 0 1px var(--gh-border); }
    .np-b ha-icon { --mdc-icon-size: 24px; }
    .np-b.go { width: 58px; height: 58px; background: var(--gh-accent); color: #fff; box-shadow: 0 0 24px -6px var(--gh-accent); }
    .np-b.go ha-icon { --mdc-icon-size: 30px; }
    .np-b.sm { width: 40px; height: 40px; background: none; box-shadow: none; color: var(--gh-text-2); }
    .np-b.sm ha-icon { --mdc-icon-size: 21px; }
    .np-b.sm.sel { color: var(--gh-accent); background: color-mix(in srgb, var(--gh-accent) 16%, transparent); }
    .np-b:active { transform: scale(.93); }
    .np.idle .np-ctl, .np.idle .np-pr { display: none; }
    .np-q { display: none; } .np.q .np-q { display: flex; flex-direction: column; gap: 6px; }
    .np-ql { display: flex; flex-direction: column; gap: 5px; max-height: 292px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none; }
    .np-ql::-webkit-scrollbar { display: none; }
    .np-ql.below { -webkit-mask-image: linear-gradient(#000 calc(100% - 28px), transparent); mask-image: linear-gradient(#000 calc(100% - 28px), transparent); }
    .np-qi { flex: none; display: grid; grid-template-columns: 22px minmax(0, 1fr); align-items: center; gap: 9px; min-height: 46px; padding: 5px 12px; box-sizing: border-box;
      border-radius: var(--gh-radius-sm); background: color-mix(in srgb, var(--gh-surface-2) 70%, transparent); box-shadow: inset 0 0 0 1px var(--gh-border); text-align: left; }
    .np-qi:active { background: var(--gh-surface-2); }
    .np-qn { font-size: 12px; font-weight: 700; color: var(--gh-text-2); text-align: center; font-variant-numeric: tabular-nums; }
    .np-qt { display: flex; flex-direction: column; min-width: 0; } .np-qt b, .np-qt span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .np-qt b { font-weight: 600; font-size: 13.5px; } .np-qt span { font-size: 12px; color: var(--gh-text-2); } .np-qt span:empty { display: none; }
    .np-idle { display: none; } .np.idle .np-idle { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
    .fv { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 10px; height: 46px; padding: 0 14px; border-radius: var(--gh-radius-sm);
      background: var(--gh-surface-2); box-shadow: inset 0 0 0 1px var(--gh-border); font-size: 13.5px; font-weight: 600; text-align: left; }
    .fv span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .fv ha-icon { --mdc-icon-size: 19px; color: var(--gh-accent); } .fv:active { transform: scale(.97); }

    /* speakers */
    .vol { -webkit-appearance: none; appearance: none; margin: 0; min-width: 0; width: 100%; height: 30px; background: transparent; --p: 0%; cursor: pointer; }
    .vol::-webkit-slider-runnable-track { height: 6px; border-radius: 3px; background: linear-gradient(90deg, var(--gh-accent) var(--p), var(--gh-surface-2) var(--p)); }
    .vol::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 20px; margin-top: -7px; border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.35); }
    .vol::-moz-range-track { height: 6px; border-radius: 3px; background: var(--gh-surface-2); } .vol::-moz-range-progress { height: 6px; border-radius: 3px; background: var(--gh-accent); }
    .vol::-moz-range-thumb { width: 20px; height: 20px; border: 0; border-radius: 50%; background: #fff; }
    .vol:disabled { opacity: .35; pointer-events: none; } .vol:disabled::-webkit-slider-thumb { visibility: hidden; }
    .sp-list { display: flex; flex-direction: column; }
    .spk { container-type: inline-size; } .spk-in { display: flex; flex-direction: column; gap: 12px; }
    @container (min-width: 760px) {
      .sp-list { display: grid; grid-auto-flow: column; grid-template-rows: repeat(var(--rows), auto); grid-template-columns: 1fr 1fr; column-gap: 36px; }
      .spr.top2 { border-top: 0; }
      .spr { grid-template-columns: minmax(150px, 34%) minmax(0, 1fr) 40px; }
    }
    .spr { display: grid; grid-template-columns: minmax(152px, 42%) minmax(0, 1fr) 40px; align-items: center; gap: 8px; min-height: 52px; }
    .spr + .spr { border-top: 1px solid var(--gh-border); }
    .spr.un { opacity: .5; }
    .sp-x { display: flex; align-items: center; gap: 10px; min-width: 0; height: 100%; text-align: left; }
    .sp-i { width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center; flex: none; background: var(--gh-surface-2); color: var(--gh-text-2); transition: background 160ms, color 160ms; }
    .sp-i ha-icon { --mdc-icon-size: 20px; }
    .spr.cur .sp-i { background: color-mix(in srgb, var(--gh-accent) 22%, transparent); color: var(--gh-accent); }
    .spr.playing .sp-i { background: var(--gh-accent); color: #fff; }
    .sp-pw { position: relative; } .sp-pw::after { content: ''; position: absolute; inset: -6px; }
    .spr:not(.playing) .sp-pw.on { background: color-mix(in srgb, var(--gh-accent) 22%, transparent); color: var(--gh-accent); }
    .sp-txt { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; }
    .sp-n { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sp-s { font-size: 12px; color: var(--gh-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .spr.playing .sp-s { color: var(--gh-accent); font-weight: 600; }
    .sp-b { width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; color: var(--gh-text-2); }
    .sp-b ha-icon { --mdc-icon-size: 26px; } .sp-b:active { background: var(--gh-surface-2); } .sp-b.sel { color: var(--gh-accent); } .sp-b.fix { pointer-events: none; }
    .mvh { flex: 0 1 260px; min-width: 150px; display: grid; grid-template-columns: auto minmax(0, 1fr) 40px; align-items: center; gap: 6px; height: 36px; padding: 0 8px 0 12px; border-radius: 999px;
      background: color-mix(in srgb, var(--gh-accent) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gh-accent) 34%, transparent); }
    .mvh > ha-icon { --mdc-icon-size: 18px; color: var(--gh-accent); } .mvh .vol { height: 26px; }
    .mv-p { font-size: 12px; font-weight: 700; color: var(--gh-accent); text-align: right; font-variant-numeric: tabular-nums; }
    .dn { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: 9px; height: 48px; padding: 0 10px 0 14px; margin-top: 4px; border-radius: var(--gh-radius-sm);
      background: var(--gh-surface-2); box-shadow: inset 0 0 0 1px var(--gh-border); font-weight: 600; text-align: left; }
    .dn > ha-icon { --mdc-icon-size: 20px; color: var(--gh-text-3); }
    .dn-n { font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .dn-v { font-size: 12.5px; color: var(--gh-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 190px; }
    .dn.on { background: color-mix(in srgb, var(--gh-alert) 13%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gh-alert) 32%, transparent); }
    .dn.on > ha-icon:first-child { color: var(--gh-alert); } .dn.on .dn-v { color: var(--gh-text); } .dn:active { transform: scale(.98); }

    /* sheets */
    .scrim { position: fixed; inset: 0; z-index: 9; display: grid; place-items: center; padding: 16px; box-sizing: border-box; background: rgba(4,8,16,.55);
      backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); animation: fade .15s ease; }
    @keyframes fade { from { opacity: 0; } }
    .sheet { width: min(560px, 100%); max-height: min(88vh, 900px); display: flex; flex-direction: column; overflow: hidden; border-radius: var(--gh-radius);
      background: var(--glasshouse-sheet, #111827); border: 1px solid var(--gh-border); box-shadow: 0 30px 80px -20px rgba(0,0,0,.6); color: var(--gh-text); font-family: var(--gh-font); }
    .sheet.wide { width: min(980px, 100%); height: min(88vh, 900px); }
    .sh-head { display: flex; align-items: center; padding: 14px 14px 6px 20px; } .sh-title { flex: 1; font-size: 19px; font-weight: 700; }
    .sh-close { width: 42px; height: 42px; border-radius: 50%; display: grid; place-items: center; background: var(--gh-surface-2); }
    .sh-body { flex: 1; min-height: 0; padding: 8px 20px 20px; display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
    .ec-g { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .ec { display: flex; align-items: center; gap: 9px; height: 52px; padding: 0 14px; border-radius: var(--gh-radius-sm); background: var(--gh-surface-2); box-shadow: inset 0 0 0 1px var(--gh-border); min-width: 0; font-weight: 600; text-align: left; }
    .ec ha-icon { --mdc-icon-size: 20px; color: var(--gh-text-3); flex: none; }
    .ec-n { font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ec-v { margin-left: auto; font-size: 12px; color: var(--gh-text-2); white-space: nowrap; } .ec-v.live { color: var(--gh-accent); }
    .ec.on { background: color-mix(in srgb, var(--gh-alert) 13%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gh-alert) 32%, transparent); } .ec.on ha-icon { color: var(--gh-alert); }
    .ec.un { opacity: .5; } .ec:active { transform: scale(.97); }
    @media (max-width: 420px) { .ec-g { grid-template-columns: 1fr; } }

    /* find music */
    .mu-top { display: flex; align-items: center; gap: 12px; flex: none; flex-wrap: wrap; }
    .mu-s { flex: 1 1 260px; display: flex; align-items: center; gap: 8px; height: 44px; padding: 0 8px 0 14px; border-radius: var(--gh-radius-sm); background: var(--gh-surface-2); box-shadow: inset 0 0 0 1px var(--gh-border); }
    .mu-s > ha-icon { color: var(--gh-text-3); --mdc-icon-size: 20px; }
    .mu-q { flex: 1; min-width: 0; height: 100%; border: 0; outline: 0; background: none; color: var(--gh-text); font: inherit; font-size: 15px; -webkit-appearance: none; }
    .mu-q::placeholder { color: var(--gh-text-3); } .mu-q::-webkit-search-cancel-button { display: none; }
    .mu-x { width: 34px; height: 34px; display: grid; place-items: center; color: var(--gh-text-3); }
    .mu-to { display: flex; align-items: center; gap: 6px; max-width: 100%; font-size: 13px; font-weight: 600; color: var(--gh-accent); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mu-to ha-icon { --mdc-icon-size: 18px; } .mu-to.none { color: var(--gh-warn); }
    .seg { display: flex; gap: 4px; padding: 3px; border-radius: 999px; background: var(--gh-surface); box-shadow: inset 0 0 0 1px var(--gh-border); flex: none; overflow-x: auto; scrollbar-width: none; }
    .seg::-webkit-scrollbar { display: none; }
    .seg button { flex: 1 0 auto; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; padding: 0 12px; border-radius: 999px; font-size: 13px; font-weight: 600; color: var(--gh-text-2); white-space: nowrap; }
    .seg button ha-icon { --mdc-icon-size: 17px; } .seg button.sel { background: var(--glasshouse-raise, rgba(255,255,255,.16)); color: var(--gh-text); }
    .mu-b { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; overscroll-behavior: contain; padding-bottom: 6px; }
    .mu-msg { padding: 40px 0; text-align: center; color: var(--gh-text-2); font-size: 14px; }
    .mu-g { display: grid; grid-template-columns: repeat(auto-fill, minmax(124px, 1fr)); gap: 12px; }
    .mu-c { display: flex; flex-direction: column; gap: 4px; min-width: 0; text-align: left; }
    .mu-c .mu-art { width: 100%; height: auto; aspect-ratio: 1; border-radius: var(--gh-radius-sm); }
    .mu-art { flex: none; width: 44px; height: 44px; border-radius: 10px; overflow: hidden; display: grid; place-items: center; background: var(--gh-surface-2); color: var(--gh-text-3); }
    .mu-art img { width: 100%; height: 100%; object-fit: cover; } .mu-art.round { border-radius: 50%; } .mu-art ha-icon { --mdc-icon-size: 24px; }
    .mu-n { font-weight: 600; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .mu-u { font-size: 12px; color: var(--gh-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .mu-l { display: grid; gap: 6px; } .mu-l.two { grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
    .mu-r { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 6px 14px 6px 6px; border-radius: var(--gh-radius-sm); background: var(--gh-surface-2); box-shadow: inset 0 0 0 1px var(--gh-border); text-align: left; }
    .mu-r > ha-icon { color: var(--gh-accent); flex: none; --mdc-icon-size: 20px; }
    .mu-t { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .mu-as { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 12px; }
    .mu-a { display: flex; flex-direction: column; align-items: center; gap: 6px; min-width: 0; } .mu-a .mu-art { width: 100%; max-width: 96px; height: auto; aspect-ratio: 1; } .mu-a .mu-n { max-width: 100%; }
    .mu-ar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; } .mu-ar .mu-art { width: 60px; height: 60px; }
    .mu-an { flex: 1; font-size: 20px; font-weight: 700; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mu-all { background: var(--gh-accent); color: #fff; box-shadow: none; } .mu-all ha-icon { color: #fff; }
    .mu-c:active, .mu-r:active, .mu-a:active { transform: scale(.97); }
    @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
  `;

  // ------------------------------------------------------------------ card
  class GlasshouseMediaFull extends HTMLElement {
    constructor() { super(); this.attachShadow({ mode: 'open' }); this._subs = []; this._hass = null; this._sheet = null; }

    setConfig(config) { this._cfg = normalize(config); this._raw = config; if (this._built) this._build(); }
    getCardSize() { return 14; }
    // the speakers part fills a wide section (two columns of rows); the others take a normal column
    getGridOptions() { return { columns: this._cfg && this._cfg.part === 'speakers' ? 'full' : 12, min_columns: 6, rows: 'auto' }; }

    // cards with the same `link` (part: now + part: speakers) share one speaker focus, so checks and Now playing stay in step
    _store() {
      if (!this._cfg.link) return this._own || (this._own = { cards: new Set(), f: null });
      const all = (window.__ghMediaStores = window.__ghMediaStores || {});
      return all[this._cfg.link] || (all[this._cfg.link] = { cards: new Set(), f: null });
    }
    connectedCallback() {
      if (this._built) { this._st.cards.add(this); }
      if (!this._tick) this._tick = setInterval(() => { if (this._hass && this.isConnected) this._ticks.forEach((t) => t()); }, 1000);
    }
    disconnectedCallback() { clearInterval(this._tick); this._tick = null; this._closeSheet(); if (this._st) this._st.cards.delete(this); }

    set hass(hass) {
      const first = !this._hass; this._hass = hass;
      if (!this._built) { this._build(); return; }
      // repaint only when something we show changed
      const ids = this._watch; let changed = first;
      if (!changed && this._seen) for (const id of ids) if (hass.states[id] !== this._seen[id]) { changed = true; break; }
      if (!changed) return;
      this._seen = Object.fromEntries(ids.map((id) => [id, hass.states[id]]));
      this._paint();
      if (this._sheetUpdate) this._sheetUpdate();
    }

    _call(domain, service, data) { return this._hass.callService(domain, service, data).catch((e) => console.warn(`${TAG}: ${domain}.${service} failed`, e)); }

    _build() {
      if (!this._hass || !this._cfg) return;
      this._built = true; this._subs = []; this._ticks = [];
      const cfg = this._cfg; const root = this.shadowRoot; root.innerHTML = '';
      root.append(h('style', { text: STYLE }));
      const st = this._store(); this._st = st; st.cards.add(this);
      const f = st.f || (st.f = this._focus(cfg, st)); this._f = f;
      const np = cfg.part !== 'speakers' ? this._nowPane(f) : null;
      const sp = cfg.part !== 'now' ? this._speakerPane(f) : null;
      this._card = h('ha-card', {}, [np, sp]);
      this._ov = h('div', { class: 'ov' });
      root.append(this._card, this._ov);
      this._watch = [...new Set([...f.all, ...cfg.zones.map((z) => z.entity), ...cfg.extra.map((x) => x.entity), ...(cfg.dnd ? cfg.dnd.items.flatMap((d) => [d.entity, d.timer]).filter(Boolean) : [])])];
      this._seen = Object.fromEntries(this._watch.map((id) => [id, this._hass.states[id]]));
      this._paint();
    }
    _paintAll() { this._st.cards.forEach((c) => { if (c._built) c._paint(); }); }
    _paint() { this._f.settle(); for (const s of this._subs) { try { s(this._hass); } catch (e) { console.warn(`${TAG}: paint`, e); } } }

    // ------------------------------------------------ which speakers the card is about
    _focus(cfg, store) {
      // hass and repaint go through every linked card, so either card can act and both redraw
      const me = { get _hass() { const c = [...store.cards].find((x) => x._hass); return c && c._hass; }, _paint() { store.cards.forEach((c) => { if (c._built) c._paint(); }); },
        _call(d, s, data) { return this._hass.callService(d, s, data).catch((e) => console.warn(`${TAG}: ${d}.${s} failed`, e)); } };
      const ids = cfg.speakers.map((s) => s.entity); const others = [...cfg.players, cfg.spotify].filter((x) => x && !ids.includes(x));
      const st = () => me._hass.states; const ign = cfg.ignore_sources;
      const f = { pick: null, ids, spotify: cfg.spotify, sel: null, until: 0, busy: false, err: '' };
      f.now = () => (f.pick ? L.lead(st(), f.pick) : L.nowPlayer(st(), ids, others, ign));
      f.target = () => { const n = f.now(); return ids.includes(n) ? n : ids[0]; };
      f.choose = (id) => { f.pick = id; f.sel = null; me._paint(); };
      const names = new Map([...cfg.speakers, ...cfg.zones, ...cfg.extra].filter((x) => x.name).map((x) => [x.entity, x.name]));
      f.name = (id) => names.get(id) || (id === cfg.spotify ? 'Spotify' : (st()[id] && st()[id].attributes.friendly_name) || id);
      f.members = (id) => { const g = st()[id] && st()[id].attributes.group_members; return g && g.length ? g : [id]; };
      // checked speakers mirror the group that's on; a tap shows at once and holds until Sonos has caught up.
      // With nothing playing, taps only choose where the next play or favorite goes.
      f.live = () => { const n = f.now(); return ids.includes(n) && st()[n].state === 'playing'; };
      f.settle = () => { if (!f.sel || f.busy) return; const g = f.members(f.target()); if ((g.length === f.sel.size && g.every((x) => f.sel.has(x))) || (f.live() && Date.now() > f.until)) f.sel = null; };
      f.checked = () => (f.sel ? ids.filter((x) => f.sel.has(x)) : f.members(f.target()).filter((x) => ids.includes(x)));
      f.toggle = (id) => {
        if (f.busy) return; const was = f.checked(), on = was.includes(id), live = f.live(), n = f.now(); const next = on ? was.filter((x) => x !== id) : [...was, id];
        f.err = ''; f.sel = new Set(next); f.until = Date.now() + 8000;
        if (live) {
          if (!on) me._call(MP, 'join', { entity_id: was.includes(n) ? n : was[0] || n, group_members: [id] });
          else if (next.length) { me._call(MP, 'unjoin', { entity_id: id }); if (f.pick) f.pick = next[0]; } else me._call(MP, 'media_pause', { entity_id: id });
        }
        me._paint();
      };
      // regroup to the checked speakers, then play there; one step at a time, stop if Sonos refuses one
      f.run = async (src, svc, data, why) => {
        const want = f.checked(); if (f.busy || !want.length) return; const p = L.speakerPlan(st(), want, src);
        f.busy = true; f.err = ''; f.sel = new Set(want); me._paint();
        try { for (const [s, d] of p.steps) await me._hass.callService(MP, s, d); await me._hass.callService(MP, svc, Object.assign({ entity_id: p.lead }, data)); f.pick = p.lead; }
        catch (e) { console.warn(`${TAG}: speakers`, e); f.err = why || 'Sonos did not respond. Try again.'; }
        f.busy = false; f.until = Date.now() + 8000; me._paint();
      };
      f.favorite = (x) => { const n = f.now(), w = f.checked(); return f.run(ids.includes(n) && w.includes(n) ? n : null, 'select_source', { source: x }); };
      f.where = () => { const l = f.checked(); return !l.length ? 'Check a speaker' : l.length > 2 ? `${f.name(l[0])} + ${l.length - 1} more` : l.map(f.name).join(' + '); };
      f.all = [...ids, ...others];
      return f;
    }

    // ------------------------------------------------ now playing
    _nowPane(f) {
      const me = this, cfg = this._cfg, S = () => me._hass.states; const paintAll = () => me._paintAll();
      const bg = h('div', { class: 'np-bg' }), art = h('button', { class: 'np-art', 'aria-label': 'Details' });
      const title = h('div', { class: 'np-t' }), artist = h('div', { class: 'np-a' }), where = h('span'), wi = icon('mdi:speaker');
      const at = h('span'), len = h('span'), fill = h('i'), bar = h('button', { class: 'np-bar', 'aria-label': 'Position' }, fill); const prog = h('div', { class: 'np-pr' }, [at, bar, len]);
      const svc = (s, d) => { const id = f.now(); if (id) me._call(MP, s, Object.assign({ entity_id: id }, d)); };
      // some stations refuse to skip and Home Assistant swallows that: check the song really changed and say so if not.
      // Back on the first song of a queue restarts it, which Sonos would refuse too.
      let wait = null; const sig = (id) => { const a = (S()[id] || { attributes: {} }).attributes; return [a.media_content_id, a.media_title, a.queue_position].join('|'); };
      const skip = (s) => {
        const id = f.now(); if (!id) return; const a = S()[id].attributes; clearTimeout(wait); f.err = '';
        if (s === 'media_previous_track' && Number(a.queue_position) === 1 && a.media_duration && has(S()[id], SEEK)) return void svc('media_seek', { seek_position: 0 });
        const was = sig(id); svc(s); paintAll();
        wait = setTimeout(() => { if (f.now() !== id || sig(id) !== was) return; f.err = 'This music can\u2019t be skipped here'; paintAll(); wait = setTimeout(() => { f.err = ''; paintAll(); }, 6000); }, 4000);
      };
      const B = (ic, s, name) => { const b = h('button', { class: 'np-b', 'aria-label': name }, icon(ic)); b.addEventListener('click', () => skip(s)); return b; };
      const prev = B('mdi:skip-previous', 'media_previous_track', 'Previous'), next = B('mdi:skip-next', 'media_next_track', 'Next');
      const play = h('button', { class: 'np-b go', 'aria-label': 'Play or pause' }, icon('mdi:play'));
      const shuf = h('button', { class: 'np-b sm' }, icon('mdi:shuffle')), rep = h('button', { class: 'np-b sm' }, icon('mdi:repeat'));
      const a0 = () => (S()[f.now()] || { attributes: {} }).attributes;
      shuf.addEventListener('click', () => svc('shuffle_set', { shuffle: !a0().shuffle }));
      rep.addEventListener('click', () => svc('repeat_set', { repeat: { off: 'all', all: 'one', one: 'off' }[a0().repeat] || 'all' }));
      play.addEventListener('click', () => { const n = f.now(); if (!n) return; haptic(play); if (!f.ids.includes(n)) svc('media_play_pause'); else if (f.live()) svc('media_pause'); else f.run(n, 'media_play'); });
      const find = h('button', { class: 'pill' }, [icon('mdi:magnify'), h('span', { text: 'Find music' })]);
      find.addEventListener('click', () => me._musicSheet(f));
      const idle = h('div', { class: 'np-idle' });
      // Up next: the Sonos queue after the current song (sonos.get_queue); hidden with shuffle on or with no queue. Scrolls on its own.
      const qList = h('div', { class: 'np-ql' }), qBox = h('div', { class: 'np-q' }, [h('div', { class: 'lbl', text: 'Up next' }), qList]);
      let qKey = '', qItems = null, qFor = '', qGen = 0;
      const fitQ = () => setCls(qList, 'below', qList.scrollTop + qList.clientHeight < qList.scrollHeight - 2);
      qList.addEventListener('scroll', fitQ, { passive: true });
      const drawQ = (id, a) => {
        const pos = Number(a.queue_position) || 0, list = qItems || []; const cur = list[pos - 1];
        const ok = cfg.queue > 0 && id === qFor && pos > 0 && !a.shuffle && cur && cur.media_title === a.media_title && list.length > pos;
        setCls(el, 'q', !!ok); if (!ok) { qList.replaceChildren(); return; }
        qList.replaceChildren(...list.slice(pos, pos + cfg.queue).map((x, i) => {
          const b = h('button', { class: 'np-qi' }, [h('span', { class: 'np-qn', text: String(i + 1) }), h('span', { class: 'np-qt' }, [h('b', { text: x.media_title || 'Song' }), h('span', { text: x.media_artist || '' })])]);
          b.addEventListener('click', () => me._call('sonos', 'play_queue', { entity_id: id, queue_position: pos + i }));
          return b;
        }));
        if (qList.dataset.first !== String(pos)) { qList.dataset.first = String(pos); qList.scrollTop = 0; }
        requestAnimationFrame(fitQ);
      };
      const loadQ = (id, a) => {
        const key = [id, a.queue_size, a.media_content_id, a.queue_position, a.shuffle].join('|'); if (key === qKey) return; qKey = key;
        if (!cfg.queue || !id || !(Number(a.queue_size) > 1) || a.shuffle) { qItems = null; qFor = ''; drawQ(id, a); return; }
        const g = ++qGen;
        me._hass.connection.sendMessagePromise({ type: 'call_service', domain: 'sonos', service: 'get_queue', target: { entity_id: id }, return_response: true })
          .then((r) => { if (g !== qGen) return; const resp = (r && r.response) || {}; qItems = Array.isArray(resp[id]) ? resp[id] : null; qFor = id; drawQ(id, a0()); })
          .catch((e) => { if (g !== qGen) return; console.warn(`${TAG}: queue`, e); qItems = null; qFor = ''; drawQ(id, a0()); });
      };
      art.addEventListener('click', () => { const id = f.now(); if (id) moreInfo(el, id); });
      const el = h('div', { class: 'pane np' }, [bg, h('div', { class: 'head' }, [icon('mdi:music'), h('span', { class: 't', text: cfg.title }), cfg.spotify ? find : null]),
        art, h('div', { class: 'np-info' }, [title, artist, h('div', { class: 'np-on' }, [wi, where])]), idle, prog, h('div', { class: 'np-ctl' }, [shuf, prev, play, next, rep]), qBox]);
      const pos = () => {
        const s = S()[f.now()]; const a = (s && s.attributes) || {}; const d = Number(a.media_duration) || 0; prog.hidden = !d; if (!d) return;
        let p = Number(a.media_position) || 0; if (s.state === 'playing' && a.media_position_updated_at) p += Math.max(0, (Date.now() - Date.parse(a.media_position_updated_at)) / 1000); p = Math.min(d, p);
        setText(at, clock(p)); setText(len, clock(d)); fill.style.width = `${(p / d) * 100}%`;
      };
      bar.addEventListener('click', (e) => { const s = S()[f.now()]; const r = bar.getBoundingClientRect(); if (has(s, SEEK) && r.width) svc('media_seek', { seek_position: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * Number(s.attributes.media_duration)) }); });
      const favRow = (x) => { const b = h('button', { class: 'fv' }, [icon('mdi:playlist-music'), h('span', { text: x }), icon('mdi:play')]); b.addEventListener('click', () => { if (f.checked().length) f.favorite(x); }); return b; };
      this._subs.push((hass) => {
        const id = f.now(), s = id && hass.states[id], a = (s && s.attributes) || {}; const act = !!s && ['playing', 'paused', 'buffering'].includes(s.state) && L.music(s, cfg.ignore_sources);
        setCls(el, 'idle', !act);
        const z = !id || f.ids.includes(id), g = z ? f.checked() : [id];
        setText(title, act ? a.media_title || a.media_channel || a.source || 'Music' : 'Nothing playing');
        setText(artist, act ? [a.media_artist, a.media_channel && a.media_channel !== a.media_title ? a.media_channel : a.media_album_name].filter(Boolean).join(' · ') : '');
        setText(where, f.busy ? 'Starting…' : f.err || `${z ? f.where() : f.name(id)}${act && s.state === 'paused' ? ' · Paused' : ''}`); setIcon(wi, g.length > 1 ? 'mdi:speaker-multiple' : 'mdi:speaker'); setCls(el, 'err', !!f.err && !f.busy);
        setIcon(play.firstChild, act && s.state === 'playing' ? 'mdi:pause' : 'mdi:play');
        prev.disabled = !act || !has(s, PREV) || !!f.sel; next.disabled = !act || !has(s, NEXT) || !!f.sel; play.disabled = !act || f.busy || (z && !g.length);
        shuf.disabled = !act || !has(s, SHUFFLE) || !!f.sel; rep.disabled = !act || !has(s, REPEATS) || !!f.sel; setCls(shuf, 'sel', act && !!a.shuffle); setCls(rep, 'sel', act && !!a.repeat && a.repeat !== 'off');
        shuf.setAttribute('aria-label', `Shuffle ${a.shuffle ? 'on' : 'off'}`); rep.setAttribute('aria-label', `Repeat ${a.repeat || 'off'}`); setIcon(rep.firstChild, a.repeat === 'one' ? 'mdi:repeat-once' : 'mdi:repeat');
        const pic = (act && a.entity_picture) || '';
        if (art.dataset.pic !== pic) {
          art.dataset.pic = pic; art.replaceChildren(pic ? h('img', { src: pic, alt: '' }) : icon('mdi:music-note'));
          if (pic) art.firstChild.addEventListener('error', () => art.replaceChildren(icon('mdi:music-note')));
          bg.style.backgroundImage = pic ? `url("${pic.replace(/"/g, '%22')}")` : '';
        }
        const fl = act ? [] : L.favorites(hass.states[f.target()]); const k = fl.join('|');
        if (idle._k !== k) { idle._k = k; idle.replaceChildren(...fl.map(favRow)); }
        if (act && f.ids.includes(id)) loadQ(id, a); else { qKey = ''; qItems = null; qFor = ''; setCls(el, 'q', false); }
        pos();
      });
      this._ticks.push(pos);
      return el;
    }

    // ------------------------------------------------ speakers
    _slider(onSet, name) {
      const r = h('input', { type: 'range', min: '0', max: '100', step: '1', class: 'vol', 'aria-label': name || 'Volume' });
      let busy = 0;
      r.addEventListener('input', () => { busy = Date.now(); r.style.setProperty('--p', `${r.value}%`); });
      r.addEventListener('change', () => { busy = Date.now(); onSet(parseInt(r.value, 10)); });
      return { el: r, set(v) { if (Date.now() - busy < 2500) return; r.value = String(v); r.style.setProperty('--p', `${v}%`); } };
    }
    _speakerPane(f) {
      const me = this, cfg = this._cfg; const rows = [];
      const vol = (id, name) => this._slider((v) => me._call(MP, 'volume_set', { entity_id: id, volume_level: v / 100 }), `${name} volume`);
      const nameBtn = (o, sub, ic) => h('button', { class: 'sp-x' }, [h('span', { class: 'sp-i' }, ic || icon(o.icon || 'mdi:speaker')), h('span', { class: 'sp-txt' }, [h('span', { class: 'sp-n', text: o.name || o.entity }), sub])]);
      // a Sonos speaker: volume, and a check for whether it plays along
      for (const o of cfg.speakers) {
        const id = o.entity, sub = h('span', { class: 'sp-s' }), name = nameBtn(o, sub);
        press(name, () => { const s = me._hass.states[id]; if (s && s.state === 'playing' && L.lead(me._hass.states, id) !== f.now()) f.choose(id); else f.toggle(id); haptic(name); }, () => moreInfo(name, id));
        const link = h('button', { class: 'sp-b', role: 'checkbox', 'aria-label': o.name || id }, icon('mdi:circle-outline')); link.addEventListener('click', () => { haptic(link); f.toggle(id); });
        const v = vol(id, o.name || id); const el = h('div', { class: 'spr' }, [name, v.el, link]); rows.push([id, el]);
        this._subs.push((hass) => {
          const s = hass.states[id], a = (s && s.attributes) || {}; const on = f.checked().includes(id), pl = !!s && s.state === 'playing';
          setCls(el, 'playing', pl); setCls(el, 'un', isUn(s)); setCls(el, 'cur', on);
          setText(sub, isUn(s) ? 'Offline' : pl ? (cfg.ignore_sources.includes(a.source) ? `${a.source} sound` : 'Playing') : on && s.state === 'paused' ? 'Paused' : on ? 'Ready' : 'Off');
          setIcon(link.firstChild, on ? 'mdi:check-circle' : 'mdi:circle-outline'); setCls(link, 'sel', on); link.setAttribute('aria-checked', String(on)); link.disabled = isUn(s) || f.busy;
          if (a.volume_level != null) v.set(Math.round(a.volume_level * 100));
        });
      }
      // a zone fed by a speaker (a receiver's second zone): own volume and power; its check only mirrors the speaker it follows
      for (const o of cfg.zones) {
        const sub = h('span', { class: 'sp-s' }), ck = icon('mdi:circle-outline');
        const pw = h('button', { class: 'sp-i sp-pw', role: 'switch', 'aria-label': `${o.name || o.entity} power` }, icon(o.icon || 'mdi:power'));
        pw.addEventListener('click', () => { const s = me._hass.states[o.entity]; if (s && !isUn(s)) { haptic(pw); me._call(MP, s.state === 'off' ? 'turn_on' : 'turn_off', { entity_id: o.entity }); } });
        const v = vol(o.entity, o.name || o.entity); const link = h('span', { class: 'sp-b fix', role: 'img' }, ck);
        const el = h('div', { class: 'spr zn' }, [h('span', { class: 'sp-x' }, [pw, h('span', { class: 'sp-txt' }, [h('span', { class: 'sp-n', text: o.name || o.entity }), sub])]), v.el, link]); rows.push([o.entity, el]);
        this._subs.push((hass) => {
          const s = hass.states[o.entity], on = !!s && !isUn(s) && s.state !== 'off'; const m = hass.states[o.follows], sel = on && f.checked().includes(o.follows), pl = on && !!m && m.state === 'playing'; const lv = on ? s.attributes.volume_level : null;
          setCls(el, 'un', isUn(s)); setCls(el, 'cur', sel); setCls(el, 'playing', pl); setIcon(ck, sel ? 'mdi:check-circle' : 'mdi:circle-outline'); setCls(link, 'sel', sel);
          link.setAttribute('aria-label', sel ? `Plays with ${f.name(o.follows)}` : 'Not playing');
          setText(sub, isUn(s) ? 'Offline' : !on ? 'Off' : pl ? 'Playing' : 'On'); setCls(pw, 'on', on); pw.setAttribute('aria-checked', String(on)); pw.disabled = isUn(s);
          v.el.disabled = lv == null; v.set(lv == null ? 0 : Math.round(lv * 100));
        });
      }
      // a speaker from another system (an Echo): its own volume only, no check
      for (const o of cfg.extra) {
        const sub = h('span', { class: 'sp-s' }), name = nameBtn(o, sub);
        press(name, () => moreInfo(name, o.entity), () => moreInfo(name, o.entity));
        const v = vol(o.entity, o.name || o.entity); const el = h('div', { class: 'spr ext' }, [name, v.el, h('span')]); rows.push([o.entity, el]);
        const label = o.label || 'Echo';
        this._subs.push((hass) => {
          const s = hass.states[o.entity], a = (s && s.attributes) || {}, pl = !!s && s.state === 'playing';
          setCls(el, 'un', isUn(s)); setCls(el, 'playing', pl); setText(sub, isUn(s) ? 'Offline' : pl ? `${label} · Playing` : label);
          v.el.disabled = isUn(s); if (a.volume_level != null) v.set(Math.round(a.volume_level * 100));
        });
      }
      const ordered = L.orderBy(rows, cfg.order).map((r) => r[1]); const half = Math.ceil(ordered.length / 2);
      ordered.forEach((el, i) => setCls(el, 'top2', i === half)); // first row of the second column when the list splits
      const list = h('div', { class: 'sp-list' }, ordered); list.style.setProperty('--rows', String(half));
      // master volume over every playing speaker (Sonos, a zone that plays along, an extra), shown for 2 or more; it takes the
      // place of the "Check where to play" hint in the header
      const zoneOf = Object.fromEntries(cfg.zones.map((z) => [z.entity, z.follows]));
      const allIds = [...cfg.speakers, ...cfg.zones, ...cfg.extra].map((x) => x.entity);
      const playingNow = (hass) => allIds.filter((id) => { const s = hass.states[id]; if (!s || isUn(s) || s.attributes.volume_level == null) return false;
        if (zoneOf[id]) { const m = hass.states[zoneOf[id]]; return s.state !== 'off' && !!m && m.state === 'playing'; } return s.state === 'playing'; });
      let memo = null; const pct = h('span', { class: 'mv-p' });
      const mvol = this._slider((v) => {
        const hass = me._hass, on = playingNow(hass); if (on.length < 2) return;
        const plan = L.masterPlan(Object.fromEntries(on.map((id) => [id, Number(hass.states[id].attributes.volume_level)])), v / 100, memo); memo = plan.memo;
        for (const [id, lv] of Object.entries(plan.set)) me._call(MP, 'volume_set', { entity_id: id, volume_level: lv });
      }, 'Volume of every playing speaker');
      mvol.el.addEventListener('input', () => setText(pct, `${mvol.el.value}%`));
      const mv = h('div', { class: 'mvh', title: 'All playing speakers, same balance' }, [icon('mdi:volume-high'), mvol.el, pct]);
      const meta = h('span', { class: 'meta', text: 'Check where to play' });
      this._subs.push((hass) => {
        const on = playingNow(hass); mv.hidden = on.length < 2; meta.hidden = !mv.hidden; if (mv.hidden) return;
        const top = Math.max(...on.map((id) => Number(hass.states[id].attributes.volume_level)));
        mv.setAttribute('aria-label', `${on.length} playing speakers`); mvol.set(Math.round(top * 100)); if (this.shadowRoot.activeElement !== mvol.el) setText(pct, `${Math.round(top * 100)}%`);
      });
      const kids = [cfg.speakers_title ? h('div', { class: 'head' }, [icon('mdi:speaker-multiple'), h('span', { class: 't', text: cfg.speakers_title }), meta, mv]) : mv, list];
      if (cfg.dnd) kids.push(this._dndRow(cfg.dnd));
      return h('div', { class: 'pane spk' }, [h('div', { class: 'spk-in' }, kids)]);
    }

    // ------------------------------------------------ do not disturb: one summary row, a sheet of switches
    _dndRow(d) {
      const me = this; const ic = icon('mdi:bell-outline'), v = h('span', { class: 'dn-v' });
      const el = h('button', { class: 'dn' }, [ic, h('span', { class: 'dn-n', text: d.title }), v, icon('mdi:chevron-right')]);
      el.addEventListener('click', () => {
        const tiles = d.items.map((e) => {
          const ti = icon('mdi:bell-outline'), tv = h('span', { class: 'ec-v' }); const b = h('button', { class: 'ec', role: 'switch' }, [ti, h('span', { class: 'ec-n', text: e.name || e.entity }), tv]);
          press(b, () => { haptic(b); me._call('homeassistant', 'toggle', { entity_id: e.entity }); }, () => moreInfo(b, e.player || e.entity));
          return () => {
            const S = me._hass.states, s = e.player && S[e.player], sw = S[e.entity], t = e.timer && S[e.timer]; const on = !!sw && sw.state === 'on', pl = !!s && s.state === 'playing';
            const ms = t && !isUn(t) ? new Date(t.state) - Date.now() : 0;
            setCls(b, 'on', on); setCls(b, 'un', isUn(sw)); b.setAttribute('aria-checked', String(on)); setIcon(ti, on ? 'mdi:bell-off' : 'mdi:bell-outline');
            setText(tv, isUn(sw) ? 'Offline' : ms > 0 ? mins(ms) : pl ? 'Playing' : ''); setCls(tv, 'live', ms > 0 || pl);
            return b;
          };
        });
        const els = tiles.map((t) => t()); const paint = () => tiles.forEach((t) => t());
        const iv = setInterval(paint, 1000);
        me._openSheet(d.title, [h('div', { class: 'ec-g' }, els)], { update: paint, cleanup: () => clearInterval(iv) });
      });
      this._subs.push((hass) => {
        const on = d.items.filter((e) => hass.states[e.entity] && hass.states[e.entity].state === 'on').map((e) => e.name || e.entity);
        setText(v, L.dndSummary(on)); setCls(el, 'on', on.length > 0); setIcon(ic, on.length ? 'mdi:bell-off' : 'mdi:bell-outline');
      });
      return el;
    }

    // ------------------------------------------------ sheets (outside ha-card so its blur can't trap position: fixed)
    _openSheet(title, body, opts) {
      opts = opts || {}; this._closeSheet();
      const close = h('button', { class: 'sh-close', 'aria-label': 'Close' }, icon('mdi:close')); close.addEventListener('click', () => this._closeSheet());
      const sheet = h('div', { class: `sheet${opts.wide ? ' wide' : ''}`, role: 'dialog', 'aria-label': title }, [h('div', { class: 'sh-head' }, [h('div', { class: 'sh-title', text: title }), close]), h('div', { class: 'sh-body' }, body)]);
      const scrim = h('div', { class: 'scrim' }, sheet); scrim.addEventListener('click', (e) => { if (e.target === scrim) this._closeSheet(); });
      this._esc = (e) => { if (e.key === 'Escape') this._closeSheet(); }; window.addEventListener('keydown', this._esc);
      this._ov.replaceChildren(scrim); this._sheet = scrim; this._sheetUpdate = opts.update || null; this._sheetCleanup = opts.cleanup || null;
    }
    _closeSheet() {
      if (!this._sheet) return; this._sheet.remove(); this._sheet = null; this._sheetUpdate = null;
      if (this._sheetCleanup) this._sheetCleanup(); this._sheetCleanup = null; window.removeEventListener('keydown', this._esc);
    }

    // ------------------------------------------------ find music (SpotifyPlus search and library, Sonos favorites)
    _musicSheet(f) {
      const me = this, account = this._cfg.spotify;
      const sp = (service, data) => me._hass.connection.sendMessagePromise({ type: 'call_service', domain: 'spotifyplus', service, service_data: Object.assign({ entity_id: account }, data), return_response: true }).then((r) => (r && r.response && r.response.result) || null);
      const items = (l) => (l || []).map(L.spItem).filter(Boolean); const uniq = (l) => { const s = new Set(); return l.filter((x) => !s.has(x.uri) && s.add(x.uri)); };
      let seq = 0, tab = 'playlists', timer = null; const cache = {};
      const where = h('span'); const target = h('div', { class: 'mu-to' }, [icon('mdi:speaker'), where]);
      const q = h('input', { class: 'mu-q', type: 'search', placeholder: 'Search artists, songs, albums, playlists', enterkeyhint: 'search', autocomplete: 'off' });
      const clear = h('button', { class: 'mu-x', 'aria-label': 'Clear search', hidden: true }, icon('mdi:close-circle'));
      const box = h('div', { class: 'mu-s' }, [icon('mdi:magnify'), q, clear]); const tabs = h('div', { class: 'seg' }); const body = h('div', { class: 'mu-b' });
      const TABS = [['playlists', 'Playlists', 'mdi:playlist-music'], ['recent', 'Recently played', 'mdi:history'], ['albums', 'Albums', 'mdi:album'], ['favorites', 'Sonos favorites', 'mdi:star-outline']];
      const tb = TABS.map(([k, n, ic]) => { const b = h('button', {}, [icon(ic), h('span', { text: n })]); b.addEventListener('click', () => { q.value = ''; show(k); }); tabs.append(b); return [k, b]; });
      const paintTo = () => { const ok = f.checked().length > 0; setText(where, ok ? `Plays on ${f.where()}` : 'Check a speaker first'); setCls(target, 'none', !ok); };
      const busy = (t) => body.replaceChildren(h('div', { class: 'mu-msg', text: t }));
      const fail = (e) => { console.warn(`${TAG}: music`, e); busy('Spotify did not answer. Try again in a moment.'); };
      // a song plays first, then the songs listed with it; an artist plays their top songs
      const play = async (it, list) => {
        if (!f.checked().length) { paintTo(); return; }
        let uris = [it.uri];
        if (it.kind === 'artist') { try { uris = items(await sp('get_artist_top_tracks', { artist_id: it.id })).map((x) => x.uri); } catch (e) { return fail(e); } }
        else if (it.kind === 'track' && list) { const i = list.indexOf(it); uris = list.slice(i).concat(list.slice(0, i)).filter((x) => x.kind === 'track').map((x) => x.uri); }
        if (!uris.length) return;
        me._closeSheet();
        await f.run(null, 'play_media', { media_content_type: 'music', media_content_id: uris[0] }, 'Sonos couldn\u2019t play that. Is Spotify added in the Sonos app?');
        if (f.err || !f.pick) return;
        for (const u of uris.slice(1, 25)) { try { await me._hass.callService(MP, 'play_media', { entity_id: f.pick, media_content_type: 'music', media_content_id: u, enqueue: 'add' }); } catch (e) { console.warn(`${TAG}: queue`, e); break; } }
      };
      const art = (it, round) => h('span', { class: `mu-art${round ? ' round' : ''}` }, it.img ? h('img', { src: it.img, alt: '', loading: 'lazy' }) : icon(it.kind === 'artist' ? 'mdi:account-music' : it.kind === 'track' ? 'mdi:music-note' : 'mdi:playlist-music'));
      const card = (it) => { const b = h('button', { class: 'mu-c' }, [art(it), h('span', { class: 'mu-n', text: it.name }), h('span', { class: 'mu-u', text: it.sub })]); b.addEventListener('click', () => (it.kind === 'artist' ? artist(it) : play(it))); return b; };
      const row = (it, list) => { const b = h('button', { class: 'mu-r' }, [art(it), h('span', { class: 'mu-t' }, [h('span', { class: 'mu-n', text: it.name }), h('span', { class: 'mu-u', text: it.sub })]), icon('mdi:play')]); b.addEventListener('click', () => play(it, list)); return b; };
      const section = (t, kids, cls) => (kids.length ? [h('div', { class: 'lbl', text: t }), h('div', { class: cls }, kids)] : []);
      const load = async (k) => {
        if (cache[k] && Date.now() - cache[k].at < 300e3) return cache[k].l;
        const s = { playlists: ['get_playlist_favorites', { limit_total: 100 }], recent: ['get_player_recent_tracks', { limit_total: 30 }], albums: ['get_album_favorites', { limit_total: 50 }] }[k];
        const r = await sp(s[0], s[1]); const l = uniq(items(r && r.items)); cache[k] = { at: Date.now(), l }; return l;
      };
      const show = async (k) => {
        tab = k; const my = ++seq; clear.hidden = true; tabs.hidden = false; tb.forEach(([n, b]) => setCls(b, 'sel', n === k));
        if (k === 'favorites') {
          const l = L.favorites(me._hass.states[f.target()]);
          body.replaceChildren(l.length ? h('div', { class: 'mu-l' }, l.map((x) => { const b = h('button', { class: 'mu-r' }, [h('span', { class: 'mu-art' }, icon('mdi:star')), h('span', { class: 'mu-t' }, h('span', { class: 'mu-n', text: x })), icon('mdi:play')]); b.addEventListener('click', () => { if (!f.checked().length) return paintTo(); me._closeSheet(); f.favorite(x); }); return b; })) : h('div', { class: 'mu-msg', text: 'No favorites saved in the Sonos app' }));
          return;
        }
        busy('Loading\u2026');
        try { const l = await load(k); if (my !== seq) return; body.replaceChildren(...(!l.length ? [h('div', { class: 'mu-msg', text: 'Nothing here yet' })] : k === 'recent' ? [h('div', { class: 'mu-l' }, l.map((x) => row(x, l)))] : [h('div', { class: 'mu-g' }, l.map(card))])); body.scrollTop = 0; } catch (e) { if (my === seq) fail(e); }
      };
      const search = async (text) => {
        const my = ++seq; clear.hidden = !text; if (!text) return show(tab);
        tabs.hidden = true; busy('Searching\u2026');
        try {
          const r = await sp('search_all', { criteria: text, criteria_type: 'artist,track,album,playlist', limit_total: 8 }); if (my !== seq) return;
          const g = (k) => uniq(items(r && r[k] && r[k].items)); const songs = g('tracks');
          const out = [...section('Artists', g('artists').slice(0, 6).map((a) => { const b = h('button', { class: 'mu-a' }, [art(a, true), h('span', { class: 'mu-n', text: a.name })]); b.addEventListener('click', () => artist(a)); return b; }), 'mu-as'),
            ...section('Songs', songs.map((x) => row(x, songs)), 'mu-l two'), ...section('Albums', g('albums').map(card), 'mu-g'), ...section('Playlists', g('playlists').map(card), 'mu-g')];
          body.replaceChildren(...(out.length ? out : [h('div', { class: 'mu-msg', text: `Nothing found for \u201c${text}\u201d` })])); body.scrollTop = 0;
        } catch (e) { if (my === seq) fail(e); }
      };
      const artist = async (a) => {
        const my = ++seq; tabs.hidden = true; busy('Loading\u2026');
        try {
          const l = items(await sp('get_artist_top_tracks', { artist_id: a.id })); if (my !== seq) return;
          const back = h('button', { class: 'pill' }, [icon('mdi:chevron-left'), h('span', { text: q.value ? 'Results' : 'Back' })]); back.addEventListener('click', () => (q.value ? search(q.value.trim()) : show(tab)));
          const all = h('button', { class: 'pill mu-all' }, [icon('mdi:play'), h('span', { text: 'Play top songs' })]); all.addEventListener('click', () => play(a));
          body.replaceChildren(h('div', { class: 'mu-ar' }, [back, art(a, true), h('span', { class: 'mu-an', text: a.name }), all]), h('div', { class: 'lbl', text: 'Top songs' }), h('div', { class: 'mu-l two' }, l.map((x) => row(x, l)))); body.scrollTop = 0;
        } catch (e) { if (my === seq) fail(e); }
      };
      q.addEventListener('input', () => { clearTimeout(timer); const t = q.value.trim(); clear.hidden = !t; timer = setTimeout(() => search(t), 600); });
      q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(timer); q.blur(); search(q.value.trim()); } });
      clear.addEventListener('click', () => { q.value = ''; clearTimeout(timer); search(''); });
      paintTo();
      this._openSheet('Find music', [h('div', { class: 'mu-top' }, [box, target]), tabs, body], { wide: true, update: paintTo, cleanup: () => { clearTimeout(timer); seq++; } });
      show(tab);
    }
  }

  GlasshouseMediaFull.logic = L;
  if (!customElements.get(TAG)) customElements.define(TAG, GlasshouseMediaFull);
})();
