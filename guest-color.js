// The show colour is data (any #RRGGBB). This turns it into the few CSS values the page needs, each one
// contrast-checked, with no DOM: guest.js writes the result onto :root, tests/js/guest-color.test.js pins it.
// Rules: docs/guest-experience/redesign/DESIGN_SYSTEM.md section 2.
(function (root) {
  'use strict';
  var INK = '#1F1D1B', WHITE = '#FFFFFF', PAPER = '#FAF9F7', NIGHT = '#16181A';

  function valid(c) { return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c); }
  function hex2rgb(h) { return [1, 3, 5].map(function (i) { return parseInt(h.slice(i, i + 2), 16); }); }
  function rgb2hex(c) {
    return '#' + c.map(function (v) { return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'); }).join('').toUpperCase();
  }
  function lum(c) {
    var f = c.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2];
  }
  // WCAG contrast ratio of two #RRGGBB colours.
  function contrast(a, b) {
    var x = lum(hex2rgb(a)), y = lum(hex2rgb(b));
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  function rgb2hsl(c) {
    var r = c[0] / 255, g = c[1] / 255, b = c[2] / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), h = 0, s = 0, l = (mx + mn) / 2;
    if (mx !== mn) {
      var d = mx - mn; s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h /= 6;
    }
    return [h, s, l];
  }
  function hsl2rgb(h, s, l) {
    function f(p, q, t) { if (t < 0) t += 1; if (t > 1) t -= 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; }
    if (s === 0) return [l * 255, l * 255, l * 255];
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    return [f(p, q, h + 1 / 3) * 255, f(p, q, h) * 255, f(p, q, h - 1 / 3) * 255];
  }
  // Move the lightness of a colour (darker: dir -1, lighter: +1) until it reaches a contrast ratio against a background.
  function shade(hex, bg, ratio, dir) {
    if (contrast(hex, bg) >= ratio) return hex;
    var hsl = rgb2hsl(hex2rgb(hex)), l = hsl[2], c = hex;
    for (var i = 0; i < 100; i++) {
      l += dir * 0.01; if (l < 0 || l > 1) { l = Math.max(0, Math.min(1, l)); c = rgb2hex(hsl2rgb(hsl[0], hsl[1], l)); break; }
      c = rgb2hex(hsl2rgb(hsl[0], hsl[1], l));
      if (contrast(c, bg) >= ratio) break;
    }
    return c;
  }
  function mixHex(a, b, w) {   // w of b, the rest a
    var x = hex2rgb(a), y = hex2rgb(b);
    return rgb2hex(x.map(function (v, i) { return v * (1 - w) + y[i] * w; }));
  }

  // derive('#6FAA9F') -> { '--accent', '--accent-fill', '--accent-on', '--accent-fill-hover', '--accent-line', '--accent-night' }
  function derive(color, fallback) {
    var given = (valid(color) ? color : valid(fallback) ? fallback : '#6FAA9F').toUpperCase();
    var fill = given, on;
    if (contrast(INK, fill) >= 4.5) on = INK;
    else if (contrast(WHITE, fill) >= 4.5) on = WHITE;
    else { fill = shade(given, WHITE, 4.5, -1); on = WHITE; }
    var out = {};
    out['--accent'] = given;
    out['--accent-fill'] = fill;
    out['--accent-on'] = on;
    var hover = mixHex(fill, on, 0.1);
    out['--accent-fill-hover'] = contrast(on, hover) >= 4.5 ? hover : fill;   // never let hover cost the text its contrast
    out['--accent-line'] = shade(given, PAPER, 3, -1);
    out['--accent-night'] = shade(given, NIGHT, 3, 1);
    return out;
  }

  var api = { derive: derive, contrast: contrast, valid: valid, INK: INK, PAPER: PAPER, NIGHT: NIGHT };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.GuestColor = api;
})(typeof window !== 'undefined' ? window : globalThis);
