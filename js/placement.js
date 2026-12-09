/*
 * Canvify — colocación de números.
 * Trabaja en milímetros del lienzo, así el mismo resultado sirve para pantalla, PNG y PDF.
 * Cada número va en el punto más interior de su zona (máximo de la transformada de distancia).
 * Si no cabe ni en tamaño mínimo, se coloca fuera con una línea guía sin taparse con otros.
 */
(function () {
  'use strict';
  const C = (window.Canvify = window.Canvify || {});

  const PT = 0.3528; // mm por punto tipográfico
  const DIGIT_W = 0.556; // ancho de una cifra en Helvetica/Arial (em)
  const CAP_H = 0.716; // altura de las cifras (em)

  /**
   * @param regions {x,y,r,label,n} en píxeles de trabajo
   * @param mmPerPx escala de píxel de trabajo a mm
   * @param offset {x,y} posición de la imagen en la página (mm)
   * @param bounds {w,h} tamaño de la imagen en mm
   * @param opts {maxPt, minPt, tinyPt}
   */
  function placeNumbers(regions, mmPerPx, offset, bounds, opts) {
    const o = Object.assign({ maxPt: 9, minPt: 5, tinyPt: 4 }, opts || {});
    const gap = 0.25; // separación mínima a contornos y entre números (mm)
    const items = [];
    const tight = [];
    const n = regions.n;

    const boxOf = (cx, cy, nd, fs) => {
      const w = DIGIT_W * fs * nd, h = CAP_H * fs;
      return { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 };
    };
    const halfDiag = (nd) => 0.5 * Math.hypot(DIGIT_W * nd, CAP_H);

    // Rejilla espacial para detectar choques entre números.
    const cell = 6;
    const grid = new Map();
    const key = (i, j) => i * 100003 + j;
    const addBox = (b) => {
      for (let i = Math.floor(b.x0 / cell); i <= Math.floor(b.x1 / cell); i++)
        for (let j = Math.floor(b.y0 / cell); j <= Math.floor(b.y1 / cell); j++) {
          const k = key(i, j);
          let a = grid.get(k); if (!a) grid.set(k, (a = []));
          a.push(b);
        }
    };
    const collides = (b, pad) => {
      for (let i = Math.floor((b.x0 - pad) / cell); i <= Math.floor((b.x1 + pad) / cell); i++)
        for (let j = Math.floor((b.y0 - pad) / cell); j <= Math.floor((b.y1 + pad) / cell); j++) {
          const a = grid.get(key(i, j));
          if (!a) continue;
          for (const q of a) {
            if (b.x0 - pad < q.x1 && b.x1 + pad > q.x0 && b.y0 - pad < q.y1 && b.y1 + pad > q.y0) return true;
          }
        }
      return false;
    };

    const maxFs = o.maxPt * PT, minFs = o.minPt * PT, tinyFs = o.tinyPt * PT;
    let small = 0;

    for (let i = 0; i < n; i++) {
      const num = regions.label[i] + 1;
      const nd = num >= 10 ? 2 : 1;
      const cx = regions.x[i] * mmPerPx, cy = regions.y[i] * mmPerPx;
      // Radio libre real: distancia al borde menos medio píxel y un margen de seguridad.
      const R = (regions.r[i] + 0.5) * mmPerPx - gap;
      // El motor ya calculó el ajuste exacto de la caja (en píxeles); se usa el mayor de los dos.
      const fit = Math.max(R / halfDiag(nd), regions.fit ? regions.fit[i] * mmPerPx : 0);
      if (fit >= tinyFs) {
        const fs = Math.min(maxFs, fit);
        if (fs < minFs) small++;
        const b = boxOf(cx, cy, nd, fs);
        b.zone = i;
        items.push({ zone: i, n: num, x: cx, y: cy, fs, leader: null });
        addBox(b);
      } else {
        tight.push({ zone: i, n: num, nd, cx, cy, R: Math.max(0, R) });
      }
    }

    // Los puntos de las zonas estrechas también se reservan para que nada los tape.
    for (const t of tight) {
      const d = 0.45;
      addBox({ x0: t.cx - d, y0: t.cy - d, x1: t.cx + d, y1: t.cy + d, dot: true });
    }

    let unresolved = 0;
    const ANG = 16;
    tight.sort((a, b) => a.R - b.R);
    for (const t of tight) {
      const fs = minFs;
      const w = DIGIT_W * fs * t.nd, h = CAP_H * fs;
      let placed = null;
      for (let ring = 0; ring < 14 && !placed; ring++) {
        const dist = Math.max(t.R, 0.4) + 0.9 + h * 0.5 + ring * h * 0.75;
        for (let a = 0; a < ANG; a++) {
          const ang = (-Math.PI / 4) + (a * 2 * Math.PI) / ANG;
          const bx = t.cx + Math.cos(ang) * (dist + w * 0.3 * Math.abs(Math.cos(ang)));
          const by = t.cy + Math.sin(ang) * dist;
          const b = boxOf(bx, by, t.nd, fs);
          if (b.x0 < 0.5 || b.y0 < 0.5 || b.x1 > bounds.w - 0.5 || b.y1 > bounds.h - 0.5) continue;
          if (collides(b, gap)) continue;
          placed = { bx, by, b };
          break;
        }
      }
      if (!placed) {
        unresolved++;
        items.push({ zone: t.zone, n: t.n, x: t.cx, y: t.cy, fs: tinyFs, leader: null, forced: true });
        continue;
      }
      addBox(placed.b);
      // Línea desde el borde de la caja hasta el punto de la zona.
      const ex = Math.max(placed.b.x0 - 0.2, Math.min(t.cx, placed.b.x1 + 0.2));
      const ey = Math.max(placed.b.y0 - 0.2, Math.min(t.cy, placed.b.y1 + 0.2));
      items.push({ zone: t.zone, n: t.n, x: placed.bx, y: placed.by, fs, leader: { x1: t.cx, y1: t.cy, x2: ex, y2: ey } });
    }

    for (const it of items) {
      it.x += offset.x; it.y += offset.y;
      if (it.leader) { it.leader.x1 += offset.x; it.leader.x2 += offset.x; it.leader.y1 += offset.y; it.leader.y2 += offset.y; }
    }
    return { items, stats: { inside: n - tight.length, small, leaders: tight.length - unresolved, unresolved } };
  }

  // Comprobación usada en las pruebas: ¿algún par de números se pisa?
  function countOverlaps(items) {
    const boxes = items.map((it) => {
      const nd = it.n >= 10 ? 2 : 1;
      const w = DIGIT_W * it.fs * nd, h = CAP_H * it.fs;
      return { x0: it.x - w / 2, y0: it.y - h / 2, x1: it.x + w / 2, y1: it.y + h / 2 };
    });
    boxes.sort((a, b) => a.x0 - b.x0);
    let c = 0;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length && boxes[j].x0 < boxes[i].x1; j++) {
        const a = boxes[i], b = boxes[j];
        if (a.y0 < b.y1 && a.y1 > b.y0) c++;
      }
    }
    return c;
  }

  C.placement = { placeNumbers, countOverlaps, DIGIT_W, CAP_H, PT };
})();
