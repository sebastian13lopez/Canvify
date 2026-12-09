/*
 * Canvify — qué tanto se parece el resultado a la foto.
 * ΔE (CIE76) promedio en LAB mide el color; SSIM sobre la luminancia (ventanas de 8×8 px)
 * mide la estructura (formas, bordes, sombras). También arma el mapa de diferencias por celdas.
 */
(function () {
  'use strict';
  const C = (window.Canvify = window.Canvify || {});
  const CELL = 8;

  // sRGB 8 bits → LAB con tablas (rápido para millones de píxeles).
  const LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  function lab(r, g, b, o) {
    const R = LIN[r], G = LIN[g], B = LIN[b];
    const x = f((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047);
    const y = f(R * 0.2126 + G * 0.7152 + B * 0.0722);
    const z = f((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
    o[0] = 116 * y - 16; o[1] = 500 * (x - y); o[2] = 200 * (y - z);
  }

  /** a, c: datos RGBA del mismo tamaño W×H. */
  function analyze(a, c, W, H) {
    const cw = Math.floor(W / CELL), ch = Math.floor(H / CELL);
    const heat = new Float32Array(cw * ch);
    const A = [0, 0, 0], B = [0, 0, 0];
    let de = 0, n = 0, ss = 0, m = 0;
    const C1 = 6.5025, C2 = 58.5225;
    for (let cy = 0; cy < ch; cy++) {
      for (let cx = 0; cx < cw; cx++) {
        let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, cd = 0, cn = 0;
        for (let j = 0; j < CELL; j++) {
          for (let i = 0; i < CELL; i++) {
            const p = ((cy * CELL + j) * W + cx * CELL + i) * 4;
            const u = 0.299 * a[p] + 0.587 * a[p + 1] + 0.114 * a[p + 2];
            const v = 0.299 * c[p] + 0.587 * c[p + 1] + 0.114 * c[p + 2];
            sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v;
            if (((i | j) & 1) === 0) { // ΔE en 1 de cada 4 píxeles
              lab(a[p], a[p + 1], a[p + 2], A); lab(c[p], c[p + 1], c[p + 2], B);
              cd += Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]); cn++;
            }
          }
        }
        const k = CELL * CELL;
        const ma = sa / k, mb = sb / k, va = saa / k - ma * ma, vb = sbb / k - mb * mb, cv = sab / k - ma * mb;
        ss += ((2 * ma * mb + C1) * (2 * cv + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2)); m++;
        heat[cy * cw + cx] = cd / cn;
        de += cd; n += cn;
      }
    }
    const dE = de / Math.max(1, n), ssim = ss / Math.max(1, m);
    // Fidelidad: mitad color (ΔE 0 → 100 %, ΔE 20 o más → 0 %), mitad estructura (SSIM).
    const pct = Math.round(100 * (0.5 * Math.max(0, 1 - dE / 20) + 0.5 * Math.max(0, ssim)));
    return { dE, ssim, pct, heat, cw, ch, cell: CELL };
  }

  /** Centro (en px) de la zona que más difiere: suma de la diferencia en ventanas de ~6 % del lado. */
  function worstSpot(R, skip) {
    const { heat, cw, ch, cell } = R;
    const r = Math.max(2, Math.round(Math.min(cw, ch) * 0.03));
    let best = -1, bx = 0, by = 0;
    for (let y = r; y < ch - r; y += 1) {
      for (let x = r; x < cw - r; x += 1) {
        if (skip && skip.some((s) => Math.abs(s.x - (x + 0.5) * cell) < 2 * r * cell && Math.abs(s.y - (y + 0.5) * cell) < 2 * r * cell)) continue;
        let s = 0;
        for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) s += heat[(y + j) * cw + x + i];
        if (s > best) { best = s; bx = x; by = y; }
      }
    }
    return { x: (bx + 0.5) * cell, y: (by + 0.5) * cell, size: (2 * r + 1) * cell };
  }

  /** Mapa de calor (canvas del tamaño de la imagen): transparente donde se parece, rojo donde difiere. */
  function heatCanvas(R, W, H) {
    const { heat, cw, ch } = R;
    const small = document.createElement('canvas');
    small.width = cw; small.height = ch;
    const g = small.getContext('2d');
    const img = g.createImageData(cw, ch);
    for (let i = 0; i < cw * ch; i++) {
      const t = Math.min(1, Math.max(0, (heat[i] - 4) / 22)); // ΔE ≤ 4 casi invisible, ≥ 26 máximo
      // amarillo → rojo
      img.data[i * 4] = 230; img.data[i * 4 + 1] = Math.round(200 - 170 * t); img.data[i * 4 + 2] = 40;
      img.data[i * 4 + 3] = Math.round(230 * Math.pow(t, 0.8));
    }
    g.putImageData(img, 0, 0);
    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    const o = out.getContext('2d');
    o.imageSmoothingEnabled = true; o.imageSmoothingQuality = 'high';
    o.drawImage(small, 0, 0, W, H);
    return out;
  }

  C.compare = { analyze, worstSpot, heatCanvas };
})();
