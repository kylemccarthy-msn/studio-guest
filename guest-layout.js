// Where the call tiles go. Pure geometry, no DOM (UMD like guest-core.js, so node can require it and the tests run
// without a browser). Both functions take the size of the area the tiles may use (the stage minus its padding) and
// return integer rectangles {x, y, w, h} relative to that area. Every rectangle is 16:9 (height = round(width * 9 / 16)),
// nothing overlaps, everything is inside the area, gaps between neighbours are exactly `gap`.
//
//   layoutWide(W, H, n, opts)  one big studio tile (never cropped: contain) and n remote tiles (the other guests, then
//                              self last), each 16:9. Landscape: the remote tiles in a column right of the studio, k =
//                              clamp(n, 2, 3) of them stacked to exactly the studio tile's height, top-aligned; a fourth
//                              tile starts a second column of the same size. Portrait (phones held upright): the studio
//                              across the full width and the remote tiles under it, two per row, (width - gap) / 2 each,
//                              an odd last one centred. Either way the group is scaled to the largest size that fits
//                              and centred. n = 0: the studio alone, as large as fits.
//   layoutGrid(W, H, n, opts)  n equal tiles in the largest 16:9 grid that fits, row by row in the given order, an
//                              unfinished last row centred.
//
// opts: { phone: bool (gap 8 instead of 12), gap, maxTileW (layoutGrid only: no tile wider than this) }.
// layoutWide returns { studio, tiles, mode: 'solo' | 'columns' | 'rows', lines, relaxed }; `relaxed` is true when the remote
// tiles had to be narrower than MIN (200; phone 120).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GuestLayout = factory();
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';
  var R = 9 / 16;
  var GAP = 12, GAP_PHONE = 8, MIN = 200, MIN_PHONE = 120, PAD = 16, PAD_PHONE = 8;

  function hOf(w) { return Math.round(w * R); }
  function rect(x, y, w) { return { x: Math.round(x), y: Math.round(y), w: w, h: hOf(w) }; }
  // The largest 16:9 rectangle in an aw x ah box (never taller than the box after rounding).
  function fit(aw, ah) {
    var w = Math.floor(Math.min(aw, ah / R));
    while (w > 0 && hOf(w) > ah) w--;
    return w > 0 ? w : 0;
  }
  function settings(opts) {
    opts = opts || {};
    var phone = !!opts.phone;
    return { phone: phone, gap: opts.gap != null ? opts.gap : (phone ? GAP_PHONE : GAP), maxTileW: opts.maxTileW || 0 };
  }

  // Landscape: the remote tiles in a column right of the studio. k = clamp(n, 2, 3) tiles stack to the studio tile's
  // height (within a few pixels of rounding); more than three make a second column of the same size. The whole group is
  // scaled to the largest studio tile that fits, top-aligned, and centred in the area.
  function wideColumns(W, H, n, o) {
    var g = o.gap, k = Math.min(3, Math.max(2, n)), c = Math.ceil(n / k), s, sh, th0, tw, total, found = null;
    for (s = fit(W, H); s >= 16 && !found; s--) {
      sh = hOf(s); th0 = Math.floor((sh - (k - 1) * g) / k); tw = Math.floor(th0 / R);
      while (tw > 0 && hOf(tw) > th0) tw--;
      if (tw < 8) continue;
      total = s + g + c * tw + (c - 1) * g;
      if (total <= W) found = { s: s, tw: tw, total: total };
    }
    if (!found) { var t8 = 16; found = { s: 32, tw: t8, total: 32 + g + c * t8 + (c - 1) * g }; }   // a sliver of a window: still no overlap
    var sw = found.s, th = hOf(found.tw), tiles = [], i, x0 = Math.floor((W - found.total) / 2), y0 = Math.floor((H - hOf(sw)) / 2);
    for (i = 0; i < n; i++) tiles.push(rect(x0 + sw + g + Math.floor(i / k) * (found.tw + g), y0 + (i % k) * (th + g), found.tw));
    return { studio: rect(x0, y0, sw), tiles: tiles, mode: 'columns', lines: c, relaxed: found.tw < (o.phone ? MIN_PHONE : MIN) };
  }
  // Portrait (and phones held upright): the studio across the full width, the remote tiles under it two to a row, each
  // (width - gap) / 2 wide, an odd last one centred; the group is centred vertically. Scaled down when it would not fit.
  function wideRows(W, H, n, o) {
    var g = o.gap, nr = Math.ceil(n / 2), s, tw, total, found = null;
    for (s = Math.floor(W); s >= 16 && !found; s--) {
      tw = Math.floor((s - g) / 2); total = hOf(s) + g + nr * hOf(tw) + (nr - 1) * g;
      if (total <= H) found = { s: s, tw: tw, total: total };
    }
    if (!found) found = { s: 32, tw: 12, total: hOf(32) + g + nr * hOf(12) + (nr - 1) * g };
    var sw = found.s, tiles = [], i, x0 = Math.floor((W - sw) / 2), y0 = Math.floor((H - found.total) / 2), th = hOf(found.tw);
    for (i = 0; i < n; i++) {
      var row = Math.floor(i / 2), inRow = Math.min(2, n - row * 2), ci = i - row * 2, rowW = inRow * found.tw + (inRow - 1) * g;
      tiles.push(rect(x0 + Math.floor((sw - rowW) / 2) + ci * (found.tw + g), y0 + hOf(sw) + g + row * (th + g), found.tw));
    }
    return { studio: rect(x0, y0, sw), tiles: tiles, mode: 'rows', lines: nr, relaxed: found.tw < (o.phone ? MIN_PHONE : MIN) };
  }

  function layoutWide(W, H, n, opts) {
    W = Math.floor(W); H = Math.floor(H); n = Math.max(0, n | 0);
    var o = settings(opts);
    if (n === 0) {
      var s0 = fit(W, H);
      return { studio: rect((W - s0) / 2, (H - hOf(s0)) / 2, s0), tiles: [], mode: 'solo', lines: 0, relaxed: false };
    }
    return W >= H ? wideColumns(W, H, n, o) : wideRows(W, H, n, o);
  }

  function layoutGrid(W, H, n, opts) {
    W = Math.floor(W); H = Math.floor(H); n = Math.max(0, n | 0);
    if (n === 0) return [];
    var o = settings(opts), g = o.gap, best = null, cols;
    for (cols = 1; cols <= n; cols++) {
      var rws = Math.ceil(n / cols);
      var tw = Math.min(Math.floor((W - (cols - 1) * g) / cols), fit(W, (H - (rws - 1) * g) / rws));
      while (tw > 0 && rws * hOf(tw) + (rws - 1) * g > H) tw--;
      if (o.maxTileW > 0 && tw > o.maxTileW) tw = Math.floor(o.maxTileW);      // a cap (individual view): never larger than the pictures are sharp
      if (tw > 0 && (!best || tw > best.tw || (tw === best.tw && rws < best.rows))) best = { cols: cols, rows: rws, tw: tw };
    }
    if (!best) best = { cols: 1, rows: n, tw: Math.max(16, Math.floor(fit(W, (H - (n - 1) * g) / n))) };
    var th = hOf(best.tw), gh = best.rows * th + (best.rows - 1) * g, y0 = Math.floor((H - gh) / 2), out = [], i;
    for (i = 0; i < n; i++) {
      var row = Math.floor(i / best.cols), inRow = Math.min(best.cols, n - row * best.cols), ci = i - row * best.cols;
      var rowW = inRow * best.tw + (inRow - 1) * g;
      out.push(rect(Math.floor((W - rowW) / 2) + ci * (best.tw + g), y0 + row * (th + g), best.tw));
    }
    return out;
  }

  // A phone-sized call screen: narrow, or a landscape phone (very short).
  function isPhone(w, h) { return w <= 760 || h <= 520; }

  // ── studio close-ups (individual view) ──────────────────────────────────────────────────────
  // The studio's wide picture is ONE video; each person's close-up is the same video drawn larger inside an
  // overflow-hidden tile. cropCentres: where each person is in the wide (0..1 of its width), from the desk's own
  // numbers where it sent them, else equal division (i + 0.5) / n. The two lists have one entry per person.
  var CROP_CY = 0.38;    // faces sit above the middle of a seated wide shot (checked on the 1/2/3-person test pictures)
  function cropCentres(people) {
    var n = people ? people.length : 0, out = [], i;
    for (i = 0; i < n; i++) {
      var c = people[i] && typeof people[i].cx === 'number' && isFinite(people[i].cx) ? people[i].cx : null;
      out.push(c === null ? (i + 0.5) / n : Math.max(0, Math.min(1, c)));
    }
    return out;
  }
  // Where to draw the whole source video (srcW x srcH) inside a tile (tw x th) so that a window of width
  // srcW / max(n, 2), at the tile's aspect, centred on (cx, cy) fills the tile. The window never leaves the frame.
  function cropRect(tw, th, srcW, srcH, cx, n, cy) {
    if (!(tw > 0 && th > 0 && srcW > 0 && srcH > 0)) return { left: 0, top: 0, width: tw, height: th };
    if (typeof cy !== 'number') cy = CROP_CY;
    var win = srcW / Math.max(n, 2), wh = win * th / tw;
    if (wh > srcH) { wh = srcH; win = wh * tw / th; }
    var k = tw / win;
    var x0 = Math.max(0, Math.min(srcW - win, cx * srcW - win / 2)), y0 = Math.max(0, Math.min(srcH - wh, cy * srcH - wh / 2));
    return { left: -x0 * k, top: -y0 * k, width: srcW * k, height: srcH * k };
  }

  return { layoutWide: layoutWide, layoutGrid: layoutGrid, isPhone: isPhone, cropCentres: cropCentres, cropRect: cropRect, CROP_CY: CROP_CY, GAP: GAP, GAP_PHONE: GAP_PHONE, MIN: MIN, MIN_PHONE: MIN_PHONE, PAD: PAD, PAD_PHONE: PAD_PHONE };
});
