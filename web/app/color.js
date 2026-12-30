// Colour helpers for charts (canvas cannot read CSS variables, so colours are computed in JS).
// Pure: no DOM.

/** @param {string} hex `#rrggbb` @returns {[number,number,number]|null} */
export function hexToRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** @param {number} n */
const clamp255 = (n) => Math.max(0, Math.min(255, Math.round(n)));

/** `rgba(r,g,b,a)` of a hex colour; an unparsable colour falls back to the given neutral. @param {string} hex @param {number} alpha */
export function withAlpha(hex, alpha) {
  const rgb = hexToRgb(hex) ?? [120, 120, 120];
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.max(0, Math.min(1, alpha))})`;
}

/**
 * Mix `a` towards `b` by `t` (0 = a, 1 = b). @param {string} a @param {string} b @param {number} t
 * @returns {string} `#rrggbb`
 */
export function mix(a, b, t) {
  const x = hexToRgb(a) ?? [120, 120, 120];
  const y = hexToRgb(b) ?? [255, 255, 255];
  const c = (i) => clamp255(x[i] + (y[i] - x[i]) * t).toString(16).padStart(2, '0');
  return `#${c(0)}${c(1)}${c(2)}`;
}

/** WCAG relative luminance of a `#rrggbb` colour. @param {string} hex */
function luminance(hex) {
  const rgb = hexToRgb(hex) ?? [120, 120, 120];
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contrast ratio (1..21) of two `#rrggbb` colours. @param {string} a @param {string} b */
export function contrastRatio(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Minimum contrast of a device colour against its surface for lines, bars and dots (WCAG 1.4.11). */
export const MIN_INK_CONTRAST = 3;

/**
 * The device colour as it is drawn on `surface`: unchanged when it already has enough contrast, otherwise
 * moved away from the surface (darker on a light card, lighter on a dark one) by the smallest step that
 * reaches the minimum. The stored colour is never changed; only what is painted.
 * @param {string} hex `#rrggbb` @param {string} surface `#rrggbb` @param {number} [min]
 * @returns {string}
 */
export function readableOn(hex, surface, min = MIN_INK_CONTRAST) {
  if (!hexToRgb(hex) || !hexToRgb(surface)) return hex;
  if (contrastRatio(hex, surface) >= min) return hex;
  const target = luminance(surface) > 0.4 ? '#000000' : '#ffffff';
  for (let i = 1; i <= 50; i++) {
    const c = mix(hex, target, i * 0.02);
    if (contrastRatio(c, surface) >= min) return c;
  }
  return mix(hex, target, 1);
}

/** Card colours of the two themes (kept equal to `--card` in styles/tokens.css; color.test.js checks it). */
export const SURFACES = Object.freeze({ light: '#ffffff', dark: '#181b22' });

/** The colour to paint a device with in the given theme. @param {string} hex @param {'light'|'dark'} theme */
export function deviceInk(hex, theme) {
  return readableOn(hex, theme === 'dark' ? SURFACES.dark : SURFACES.light);
}

/** Dash patterns of the three line variants (shape, not only colour). */
export const VARIANT_DASH = Object.freeze([[], [6, 4], [2, 3]]);

/**
 * Colour of a line variant of a device colour: variant 0 is the device colour itself (made readable on the
 * surface, see `readableOn`), the others are paler tints (mixed towards the surface).
 * @param {string} deviceColor @param {number} variant @param {string} surface `#rrggbb` card colour
 */
export function variantColor(deviceColor, variant, surface) {
  const ink = readableOn(deviceColor, surface);
  if (variant <= 0) return ink;
  return mix(ink, surface, variant === 1 ? 0.3 : 0.5);
}
