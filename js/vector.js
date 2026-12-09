/*
 * Canvify — dibujo vectorial de las zonas.
 * El motor entrega cada borde compartido una sola vez (cadenas de puntos) y, para cada zona,
 * los anillos que la rodean. Aquí se convierten en curvas suaves para la pantalla (Path2D),
 * el PNG y el PDF, siempre con las mismas formas: la plantilla traza las cadenas y la vista
 * coloreada rellena los anillos.
 */
(function () {
  'use strict';
  const C = (window.Canvify = window.Canvify || {});

  // Recorre una cadena (en su sentido o al revés) como curva cuadrática que pasa por los
  // puntos medios de sus segmentos; los extremos quedan fijos.
  function chain(sink, g, ref, move) {
    const c = ref >> 1, rev = ref & 1, s = g.cs[c], n = g.cn[c], P = g.pts;
    const ix = (i) => 2 * (s + (rev ? n - 1 - i : i));
    let a = ix(0);
    if (move) sink.moveTo(P[a], P[a + 1]);
    if (n === 2) { a = ix(1); sink.lineTo(P[a], P[a + 1]); return; }
    for (let i = 1; i <= n - 2; i++) {
      const p = ix(i), q = ix(i + 1);
      if (i < n - 2) sink.quadTo(P[p], P[p + 1], (P[p] + P[q]) / 2, (P[p + 1] + P[q + 1]) / 2);
      else sink.quadTo(P[p], P[p + 1], P[q], P[q + 1]);
    }
  }
  // Lazo cerrado sin extremos fijos. rev lo recorre al revés: la zona de adentro y la que la
  // rodea comparten el lazo y necesitan sentidos opuestos para que el agujero quede vacío.
  function loop(sink, g, c, rev) {
    const s = g.cs[c], n = g.cn[c], P = g.pts;
    const at = (i) => { const k = ((i % n) + n) % n; return 2 * (s + (rev ? n - 1 - k : k)); };
    const m0 = at(n - 1), f0 = at(0);
    sink.moveTo((P[m0] + P[f0]) / 2, (P[m0 + 1] + P[f0 + 1]) / 2);
    for (let i = 0; i < n; i++) {
      const p = at(i), q = at(i + 1);
      sink.quadTo(P[p], P[p + 1], (P[p] + P[q]) / 2, (P[p + 1] + P[q + 1]) / 2);
    }
    sink.close();
  }

  // Todos los bordes, cada uno una vez (plantilla). Con only (capa de detalles), solo los bordes
  // que tocan alguna de esas zonas.
  function strokeAll(sink, g, only) {
    for (let c = 0; c < g.nChains; c++) {
      if (only && !((g.cl[c] >= 0 && only[g.cl[c]]) || (g.cr[c] >= 0 && only[g.cr[c]]))) continue;
      if (g.cc[c]) loop(sink, g, c);
      else chain(sink, g, c * 2, true);
    }
  }
  // Anillos de una zona (relleno con la regla "nonzero").
  function regionRings(sink, g, r) {
    const R = g.rings;
    for (let i = g.ringStart[r], e = g.ringStart[r + 1]; i < e;) {
      const cnt = R[i];
      const first = R[i + 1];
      if (cnt === 1 && g.cc[first >> 1]) { loop(sink, g, first >> 1, first & 1); i += 2; continue; }
      for (let j = 0; j < cnt; j++) chain(sink, g, R[i + 1 + j], j === 0);
      sink.close();
      i += cnt + 1;
    }
  }

  const path2dSink = (p) => ({
    moveTo: (x, y) => p.moveTo(x, y), lineTo: (x, y) => p.lineTo(x, y),
    quadTo: (cx, cy, x, y) => p.quadraticCurveTo(cx, cy, x, y), close: () => p.closePath(),
  });

  // Prepara (una vez por resultado) los Path2D en coordenadas de trabajo.
  function paths(R) {
    if (R._paths) return R._paths;
    const g = R.geo;
    const all = new Path2D();
    strokeAll(path2dSink(all), g, R.only);
    const byColor = R.palette.map(() => new Path2D());
    const lab = R.regions.label;
    for (let r = 0; r < R.regions.n; r++) regionRings(path2dSink(byColor[lab[r]]), g, r);
    R._paths = { all, byColor };
    return R._paths;
  }

  const LINE_GRAY = 'rgb(140,140,140)';
  const LINE_MM = 0.2;

  /** Dibuja la vista coloreada. ctx ya debe tener la transformación de px de trabajo → px del canvas. scale = px de canvas por px de trabajo. */
  function drawColor(ctx, R, scale) {
    const P = paths(R);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineWidth = 0.9 / scale; // tapa la costura antialias entre zonas vecinas
    R.palette.forEach((c, i) => {
      const col = `rgb(${c.rgb[0]},${c.rgb[1]},${c.rgb[2]})`;
      ctx.fillStyle = col; ctx.strokeStyle = col;
      ctx.fill(P.byColor[i]);
      ctx.stroke(P.byColor[i]);
    });
    ctx.restore();
  }
  /** Contornos (plantilla). mmPerWork = mm del lienzo por px de trabajo. */
  function drawTemplate(ctx, R, scale, mmPerWork, lineMm) {
    const P = paths(R);
    ctx.save();
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.strokeStyle = LINE_GRAY;
    ctx.lineWidth = Math.max(0.75 / scale, (lineMm || LINE_MM) / mmPerWork);
    ctx.stroke(P.all);
    ctx.restore();
  }

  /* ---------- PDF: contenido de formularios (XObject) en unidades de trabajo, y hacia arriba ---------- */
  function pdfSink(out, H) {
    const f = (v) => (Math.round(v * 100) / 100).toString();
    let cx = 0, cy = 0;
    return {
      moveTo(x, y) { out.push(`${f(x)} ${f(H - y)} m`); cx = x; cy = y; },
      lineTo(x, y) { out.push(`${f(x)} ${f(H - y)} l`); cx = x; cy = y; },
      quadTo(qx, qy, x, y) {
        const c1x = cx + (2 / 3) * (qx - cx), c1y = cy + (2 / 3) * (qy - cy);
        const c2x = x + (2 / 3) * (qx - x), c2y = y + (2 / 3) * (qy - y);
        out.push(`${f(c1x)} ${f(H - c1y)} ${f(c2x)} ${f(H - c2y)} ${f(x)} ${f(H - y)} c`);
        cx = x; cy = y;
      },
      close() { out.push('h'); },
    };
  }
  function pdfTemplateOps(R, mmPerWork) {
    const out = [];
    const lw = LINE_MM / mmPerWork;
    out.push('0.549 G', `${(Math.round(lw * 1000) / 1000)} w`, '1 J', '1 j');
    strokeAll(pdfSink(out, R.h), R.geo, R.only);
    out.push('S');
    return out.join('\n');
  }
  function pdfColorOps(R) {
    const out = [];
    const g = R.geo, lab = R.regions.label;
    const sink = pdfSink(out, R.h);
    const byColor = R.palette.map(() => []);
    for (let r = 0; r < R.regions.n; r++) byColor[lab[r]].push(r);
    out.push('1 j', '0.6 w');
    R.palette.forEach((c, i) => {
      if (!byColor[i].length) return;
      const v = c.rgb.map((x) => (Math.round((x / 255) * 1000) / 1000).toString()).join(' ');
      out.push(`${v} rg`, `${v} RG`);
      for (const r of byColor[i]) regionRings(sink, g, r);
      out.push('B'); // relleno + trazo del mismo color (sin costuras)
    });
    return out.join('\n');
  }

  /* ---------- modo boceto: solo las líneas principales ----------
   * Se dibujan los bordes entre zonas cuyos colores son muy distintos (ΔE), con trazo más
   * oscuro y grueso cuanto mayor es el contraste, como un dibujo a lápiz. */
  const SKETCH = [
    { min: 11, gray: 165, mm: 0.12, minPts: 5 },
    { min: 19, gray: 110, mm: 0.18, minPts: 3 },
    { min: 32, gray: 60, mm: 0.28, minPts: 2 },
  ];
  function sketchBuckets(R) {
    if (R._sketchIdx) return R._sketchIdx;
    const g = R.geo, lab = R.regions.label, P = R.palette.map((p) => p.lab);
    const buckets = SKETCH.map(() => []);
    for (let c = 0; c < g.nChains; c++) {
      const l = g.cl[c], r = g.cr[c];
      if (l < 0 || r < 0) continue;
      const a = P[lab[l]], b = P[lab[r]];
      // Como un lápiz: cuenta sobre todo la diferencia de claridad; el cambio de tono pesa la mitad.
      const d = Math.hypot(a[0] - b[0], 0.5 * (a[1] - b[1]), 0.5 * (a[2] - b[2]));
      for (let k = SKETCH.length - 1; k >= 0; k--) {
        if (d >= SKETCH[k].min) { if (g.cn[c] >= SKETCH[k].minPts || g.cc[c]) buckets[k].push(c); break; }
      }
    }
    R._sketchIdx = buckets;
    return buckets;
  }
  function sketchChains(sink, g, list) {
    for (const c of list) { if (g.cc[c]) loop(sink, g, c); else chain(sink, g, c * 2, true); }
  }
  function drawSketch(ctx, R, scale, mmPerWork) {
    const B = sketchBuckets(R);
    if (!R._sketchPaths) R._sketchPaths = B.map((list) => { const p = new Path2D(); sketchChains(path2dSink(p), R.geo, list); return p; });
    ctx.save();
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    SKETCH.forEach((s, k) => {
      ctx.strokeStyle = `rgb(${s.gray},${s.gray},${s.gray})`;
      ctx.lineWidth = Math.max(0.6 / scale, s.mm / mmPerWork);
      ctx.stroke(R._sketchPaths[k]);
    });
    ctx.restore();
  }
  function pdfSketchOps(R, mmPerWork) {
    const out = ['1 J', '1 j'];
    const B = sketchBuckets(R);
    SKETCH.forEach((s, k) => {
      if (!B[k].length) return;
      out.push(`${(s.gray / 255).toFixed(3)} G`, `${(Math.round((s.mm / mmPerWork) * 1000) / 1000)} w`);
      sketchChains(pdfSink(out, R.h), R.geo, B[k]);
      out.push('S');
    });
    return out.join('\n');
  }

  C.vector = { drawColor, drawTemplate, drawSketch, pdfTemplateOps, pdfColorOps, pdfSketchOps, paths, LINE_MM };
})();
