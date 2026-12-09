/* Canvify — dibujo de números, leyenda, PDF (tamaño real u hojas) y PNG. */
(function () {
  'use strict';
  const C = (window.Canvify = window.Canvify || {});
  const { CAP_H, PT } = C.placement;

  const NUM_GRAY = '#596173';
  const NUM_RGB = [89, 97, 115];
  const LEADER_RGB = [141, 148, 163];
  const ML_PER_CM2 = 0.03; // acrílico, dos capas (estimación)
  const PAPERS = { a4: { w: 210, h: 297, name: 'A4' }, letter: { w: 215.9, h: 279.4, name: 'Carta' } };

  const fmt = (v, d) => v.toLocaleString('es', { maximumFractionDigits: d || 0, minimumFractionDigits: 0 });
  const cmLabel = (mm) => fmt(mm / 10, 1);

  /* ---------- pintura ---------- */
  function paintFor(pixels, totalPixels, imgMm) {
    const areaCm2 = (pixels / totalPixels) * (imgMm.w * imgMm.h) / 100;
    const ml = Math.max(0.5, Math.ceil(areaCm2 * ML_PER_CM2 * 2) / 2);
    return { areaCm2, ml };
  }
  const mlText = (ml) => fmt(ml, 1) + ' ml';

  /* ---------- números sobre canvas ---------- */
  // style: 'numbers' (normal), 'small' (pequeños y discretos), 'none' (sin números).
  const SMALL_RGB = [150, 156, 170];
  const smallFs = (fs) => Math.max(1.25, fs * 0.55);
  function drawNumbers(ctx, items, k, ox, oy, style) {
    if (style === 'none' || style === 'sketch') return;
    const small = style === 'small';
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgb(' + LEADER_RGB.join(',') + ')';
    ctx.fillStyle = 'rgb(' + LEADER_RGB.join(',') + ')';
    ctx.lineWidth = Math.max(0.6, 0.12 * k);
    for (const it of items) {
      if (!it.leader) continue;
      const l = it.leader;
      ctx.beginPath();
      ctx.moveTo((l.x1 - ox) * k, (l.y1 - oy) * k);
      ctx.lineTo((l.x2 - ox) * k, (l.y2 - oy) * k);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc((l.x1 - ox) * k, (l.y1 - oy) * k, Math.max(0.8, 0.3 * k), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = small ? 'rgb(' + SMALL_RGB.join(',') + ')' : NUM_GRAY;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    let last = '';
    for (const it of items) {
      const fs = (small ? smallFs(it.fs) : it.fs) * k;
      const font = fs.toFixed(2) + 'px Arial, Helvetica, sans-serif';
      if (font !== last) { ctx.font = font; last = font; }
      ctx.fillText(String(it.n), (it.x - ox) * k, (it.y - oy) * k + (CAP_H * fs) / 2);
    }
    ctx.restore();
  }

  /* ---------- leyenda en canvas (PNG) ---------- */
  function legendCanvas(R) {
    const W = 1240, rowH = 64, top = 230;
    const H = Math.max(1754, top + R.palette.length * rowH + 140);
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#1C2333';
    g.font = '700 30px Arial, sans-serif';
    g.fillText('Canvify', 80, 90);
    g.font = '700 54px Arial, sans-serif';
    g.fillText('Leyenda de colores', 80, 160);
    g.font = '26px Arial, sans-serif';
    g.fillStyle = '#4B5468';
    g.fillText(R.summary, 80, 200);
    g.font = '600 22px Arial, sans-serif';
    g.fillStyle = '#6B7383';
    const cols = [80, 190, 640, 860, 1020];
    ['Nº', 'Color', 'HEX', 'Zonas', 'Pintura'].forEach((t, i) => g.fillText(t, cols[i], top + 10));
    R.palette.forEach((p, i) => {
      const y = top + 30 + i * rowH;
      g.fillStyle = '#E1E4EA'; g.fillRect(80, y + rowH - 1, W - 160, 1);
      const cy = y + rowH / 2;
      g.beginPath(); g.arc(110, cy, 24, 0, Math.PI * 2);
      g.fillStyle = C.colors.rgbToHex(p.rgb); g.fill();
      g.strokeStyle = 'rgba(28,35,51,.25)'; g.lineWidth = 1.5; g.stroke();
      g.fillStyle = C.colors.inkFor(p.rgb);
      g.font = '700 22px Arial, sans-serif'; g.textAlign = 'center';
      g.fillText(String(i + 1), 110, cy + 8);
      g.textAlign = 'left';
      g.fillStyle = '#1C2333'; g.font = '26px Arial, sans-serif';
      g.fillText(p.name, cols[1], cy + 9);
      g.fillStyle = '#4B5468'; g.font = '24px Consolas, monospace';
      g.fillText(p.hex, cols[2], cy + 8);
      g.font = '24px Arial, sans-serif';
      g.fillText(String(p.zones), cols[3], cy + 8);
      g.fillText('≈ ' + mlText(p.ml), cols[4], cy + 8);
    });
    g.fillStyle = '#6B7383'; g.font = '22px Arial, sans-serif';
    g.fillText('Pintura estimada para dos capas de acrílico. Conviene tener un poco más de los colores con más zonas.', 80, top + 30 + R.palette.length * rowH + 50);
    return cv;
  }

  /* ---------- leyenda en PDF ---------- */
  function legendPages(doc, R, paper) {
    const m = 16;
    const avail = paper.h - 53 - 24;
    const rowH = Math.max(6, Math.min(9.2, avail / R.palette.length));
    const perPage = Math.floor(avail / rowH);
    const rad = Math.min(3.6, rowH * 0.42);
    const pages = Math.ceil(R.palette.length / perPage);
    for (let pg = 0; pg < pages; pg++) {
      const p = doc.addPage(paper.w, paper.h);
      p.text('Canvify', m, 16, 9, { bold: true, color: [107, 115, 131] });
      p.text(pages > 1 ? `Leyenda de colores (${pg + 1} de ${pages})` : 'Leyenda de colores', m, 28, 20, { bold: true, color: [28, 35, 51] });
      p.text(R.summary, m, 36, 10, { color: [75, 84, 104] });
      const top = 50;
      const cx = [m, m + 13, m + 92, m + 122, m + 146];
      ['Nº', 'Color', 'HEX', 'Zonas', 'Pintura'].forEach((t, i) => p.text(t, cx[i], top, 8.5, { bold: true, color: [107, 115, 131] }));
      const slice = R.palette.slice(pg * perPage, (pg + 1) * perPage);
      slice.forEach((c, j) => {
        const i = pg * perPage + j;
        const y = top + 3 + j * rowH;
        const mid = y + rowH / 2;
        p.fillColor(c.rgb).circle(m + 4.4, mid, rad, 'f');
        p.strokeColor([200, 204, 212]).lineWidth(0.2).circle(m + 4.4, mid, rad, 'S');
        const ink = C.colors.inkFor(c.rgb) === '#FFFFFF' ? [255, 255, 255] : [28, 35, 51];
        p.text(String(i + 1), m + 4.4, mid + 1.1, rowH < 7.5 ? 8 : 9, { bold: true, align: 'center', color: ink });
        p.text(c.name, cx[1], mid + 1.3, 10.5, { color: [28, 35, 51] });
        p.text(c.hex, cx[2], mid + 1.3, 9.5, { color: [75, 84, 104] });
        p.text(String(c.zones), cx[3], mid + 1.3, 9.5, { color: [75, 84, 104] });
        p.text('≈ ' + mlText(c.ml), cx[4], mid + 1.3, 9.5, { color: [75, 84, 104] });
        p.fillColor([225, 228, 234]).rect(m, y + rowH, paper.w - 2 * m, 0.2, 'f');
      });
      if (pg === pages - 1) {
        const y = top + 3 + slice.length * rowH + 9;
        p.text('Pintura estimada para dos capas de acrílico. Conviene tener un poco más de los colores con más zonas.', m, y, 8.5, { color: [107, 115, 131] });
        p.text('Consejo: pinta primero los colores oscuros y grandes, y termina con los claros y los detalles.', m, y + 5, 8.5, { color: [107, 115, 131] });
      }
    }
  }

  /* ---------- plantilla vectorial (números) en PDF ---------- */
  function numbersOnPage(p, items, dx, dy, style) {
    if (style === 'none' || style === 'sketch') return;
    const small = style === 'small';
    p.strokeColor(LEADER_RGB).lineWidth(0.12);
    p.fillColor(LEADER_RGB);
    for (const it of items) {
      if (!it.leader) continue;
      const l = it.leader;
      p.line(l.x1 + dx, l.y1 + dy, l.x2 + dx, l.y2 + dy);
      p.circle(l.x1 + dx, l.y1 + dy, 0.3, 'f');
    }
    p.fillColor(small ? SMALL_RGB : NUM_RGB);
    for (const it of items) {
      const fs = small ? smallFs(it.fs) : it.fs;
      p.text(String(it.n), it.x + dx, it.y + dy + (CAP_H * fs) / 2, fs / PT, { align: 'center' });
    }
  }

  function pxFor(img, dpi, maxPx) {
    const ppm = Math.min(dpi / 25.4, Math.sqrt(maxPx / (img.w * img.h)));
    return { ppm, w: Math.max(1, Math.round(img.w * ppm)), h: Math.max(1, Math.round(img.h * ppm)) };
  }

  /**
   * Construye el PDF. Plantilla y vista coloreada van como dibujos vectoriales
   * (curvas), nítidos a cualquier tamaño de impresión.
   */
  async function buildPdf(R, opts, step) {
    const L = R.layout;
    const doc = new C.PdfDoc('Canvify — ' + R.title);
    const want = opts.include;
    let tplImg = null, colImg = null;
    const mmPerWork = L.img.w / R.w;

    const style = opts.style || 'numbers';
    if (want.template) {
      step('Preparando la plantilla', 0.1);
      tplImg = doc.addForm(R.w, R.h, style === 'sketch' ? C.vector.pdfSketchOps(R, mmPerWork) : C.vector.pdfTemplateOps(R, mmPerWork));
    }
    if (want.color) {
      step('Preparando la vista coloreada', 0.4);
      colImg = doc.addForm(R.w, R.h, C.vector.pdfColorOps(R));
    }
    step('Armando el PDF', 0.7);

    const items = R.placement.items;
    if (opts.paper === 'full') {
      if (tplImg) {
        const p = doc.addPage(L.page.w, L.page.h);
        p.form(tplImg, L.img.x, L.img.y, L.img.w, L.img.h);
        numbersOnPage(p, items, 0, 0, style);
      }
      if (colImg) doc.addPage(L.page.w, L.page.h).form(colImg, L.img.x, L.img.y, L.img.w, L.img.h);
      if (want.legend) legendPages(doc, R, PAPERS.a4);
    } else {
      const base = PAPERS[opts.paper];
      if (tplImg) tiledTemplate(doc, R, base, tplImg, style);
      if (colImg) {
        const paper = L.page.w > L.page.h ? { w: base.h, h: base.w } : base;
        const p = doc.addPage(paper.w, paper.h);
        const m = 14, s = Math.min((paper.w - 2 * m) / L.page.w, (paper.h - 2 * m - 12) / L.page.h);
        const w = L.page.w * s, h = L.page.h * s;
        const x = (paper.w - w) / 2, y = m + 10;
        p.text('Vista coloreada (referencia, a escala reducida)', m, m + 2, 10, { bold: true, color: [28, 35, 51] });
        p.form(colImg, x + L.img.x * s, y + L.img.y * s, L.img.w * s, L.img.h * s);
        p.strokeColor([200, 204, 212]).lineWidth(0.2).rect(x, y, w, h, 'S');
      }
      if (want.legend) legendPages(doc, R, base);
    }
    const blob = await doc.toBlob();
    step('Listo', 1);
    return blob;
  }

  /* ---------- F) plantilla dividida en hojas ---------- */
  function tiledTemplate(doc, R, base, tplImg, style) {
    const L = R.layout;
    const m = 8, foot = 7, ov = 10; // margen, pie, solapa (mm)
    const plan = (paper) => {
      const pw = paper.w - 2 * m, ph = paper.h - 2 * m - foot;
      const cols = Math.max(1, Math.ceil((L.page.w - ov) / (pw - ov)));
      const rows = Math.max(1, Math.ceil((L.page.h - ov) / (ph - ov)));
      return { paper, pw, ph, cols, rows, n: cols * rows };
    };
    const a = plan(base), b = plan({ w: base.h, h: base.w, name: base.name });
    const P = b.n < a.n ? b : a;
    const total = P.n;

    // Página de guía para unir las hojas
    {
      const paper = P.paper;
      const p = doc.addPage(paper.w, paper.h);
      p.text('Cómo unir las hojas', 16, 22, 18, { bold: true, color: [28, 35, 51] });
      p.text(`Lienzo de ${cmLabel(L.page.w)} × ${cmLabel(L.page.h)} cm en ${total} hojas ${base.name} (${P.rows} filas y ${P.cols} columnas).`, 16, 31, 10, { color: [75, 84, 104] });
      p.text('1. Imprime al 100 % (tamaño real), sin "ajustar a la página".', 16, 40, 10, { color: [75, 84, 104] });
      p.text('2. Cada hoja comparte 1 cm con la siguiente (zona punteada): superpón esa franja y pega con cinta.', 16, 46, 10, { color: [75, 84, 104] });
      p.text('3. Calca la plantilla sobre tu lienzo o pégala como guía.', 16, 52, 10, { color: [75, 84, 104] });
      const mw = paper.w - 32, mh = paper.h - 80;
      const s = Math.min(mw / L.page.w, mh / L.page.h);
      const ox = (paper.w - L.page.w * s) / 2, oy = 64;
      p.save().clip(ox, oy, L.page.w * s, L.page.h * s);
      p.form(tplImg, ox + L.img.x * s, oy + L.img.y * s, L.img.w * s, L.img.h * s);
      p.restore();
      p.strokeColor([20, 107, 87]).lineWidth(0.35);
      let k = 1;
      for (let r = 0; r < P.rows; r++) {
        for (let c = 0; c < P.cols; c++) {
          const x0 = c * (P.pw - ov), y0 = r * (P.ph - ov);
          const w = Math.min(P.pw, L.page.w - x0), h = Math.min(P.ph, L.page.h - y0);
          p.rect(ox + x0 * s, oy + y0 * s, w * s, h * s, 'S');
          p.text(String(k++), ox + (x0 + w / 2) * s, oy + (y0 + h / 2) * s + 2.5, 14, { bold: true, align: 'center', color: [20, 107, 87] });
          p.strokeColor([20, 107, 87]);
        }
      }
    }

    let k = 1;
    for (let r = 0; r < P.rows; r++) {
      for (let c = 0; c < P.cols; c++) {
        const paper = P.paper;
        const p = doc.addPage(paper.w, paper.h);
        const x0 = c * (P.pw - ov), y0 = r * (P.ph - ov);
        const w = Math.min(P.pw, L.page.w - x0), h = Math.min(P.ph, L.page.h - y0);
        const dx = m - x0, dy = m - y0;
        p.save().clip(m, m, w, h);
        p.form(tplImg, L.img.x + dx, L.img.y + dy, L.img.w, L.img.h);
        numbersOnPage(p, R.placement.items, dx, dy, style);
        p.restore();
        // Solapas punteadas (derecha y abajo)
        p.strokeColor([20, 107, 87]).lineWidth(0.25).dash(1.5, 1.5);
        if (c < P.cols - 1) p.line(m + w - ov, m, m + w - ov, m + h);
        if (r < P.rows - 1) p.line(m, m + h - ov, m + w, m + h - ov);
        p.dash(0);
        // Marcas de esquina
        p.strokeColor([150, 156, 168]).lineWidth(0.2);
        const cm = 4;
        [[m, m, 1, 1], [m + w, m, -1, 1], [m, m + h, 1, -1], [m + w, m + h, -1, -1]].forEach(([x, y, sx, sy]) => {
          p.line(x - sx * 1, y, x - sx * 1 - sx * cm, y);
          p.line(x, y - sy * 1, x, y - sy * 1 - sy * cm);
        });
        p.text(`Hoja ${k} de ${total}: fila ${r + 1}, columna ${c + 1}`, m, paper.h - m - 1, 8.5, { bold: true, color: [75, 84, 104] });
        p.text(`Canvify, lienzo ${cmLabel(L.page.w)} × ${cmLabel(L.page.h)} cm. Imprime al 100 %.`, m + 70, paper.h - m - 1, 8, { color: [107, 115, 131] });
        k++;
      }
    }
  }

  C.exporter = { drawNumbers, legendCanvas, buildPdf, paintFor, mlText, pxFor, PAPERS };
})();
