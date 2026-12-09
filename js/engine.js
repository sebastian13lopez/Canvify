/*
 * Canvify — motor de procesamiento.
 * Esta función entera se convierte en el código de un Web Worker (ver app.js),
 * así el trabajo pesado nunca congela la página y la foto no sale del dispositivo.
 */
function canvifyEngine() {
  'use strict';

  const post = (msg, transfer) => self.postMessage(msg, transfer || []);
  let curId = 0;
  const progress = (stage, pct) => post({ type: 'progress', id: curId, stage, pct });

  self.onmessage = async (e) => {
    const m = e.data;
    curId = m.id;
    try {
      if (m.type === 'process') (m.params && m.params.engine === 'v1' ? processImage : processImageV2)(m);
    } catch (err) {
      post({ type: 'error', id: m.id, message: String((err && err.message) || err) });
    }
  };

  /* ---------- utilidades ---------- */

  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const SRGB_LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    SRGB_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  const fLab = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

  function rgbToLab(r, g, b, out) {
    const R = SRGB_LIN[r], G = SRGB_LIN[g], B = SRGB_LIN[b];
    const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    const z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const fx = fLab(x), fy = fLab(y), fz = fLab(z);
    out[0] = 116 * fy - 16; out[1] = 500 * (fx - fy); out[2] = 200 * (fy - fz);
  }

  /* ---------- a) suavizado bilateral ---------- */

  function bilateral(src, w, h, radius, sigmaS, sigmaC, mask, keep, onRow) {
    const dst = new Uint8ClampedArray(src.length);
    // Tipos fijos (máscara Uint8Array, tabla Float32Array) para que el bucle no se desoptimice.
    const mk = mask || new Uint8Array(w * h);
    const kt = new Float32Array(4).fill(1);
    for (let v = 1; v < 4; v++) kt[v] = typeof keep === 'number' ? keep : keep && keep[v] !== undefined ? keep[v] : 1;
    const dxs = [], dys = [], sws = [];
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const d2 = dx * dx + dy * dy;
        if (d2 > radius * radius + 0.5) continue;
        // Radios grandes (resolución alta): basta la mitad de las muestras, en damero.
        if (radius >= 5 && d2 > 0 && ((dx + dy) & 1)) continue;
        dxs.push(dx); dys.push(dy); sws.push(Math.exp(-d2 / (2 * sigmaS * sigmaS)));
      }
    }
    const n = sws.length;
    const off = new Int32Array(n), sw = new Float32Array(sws);
    for (let k = 0; k < n; k++) off[k] = (dys[k] * w + dxs[k]) * 3;
    const SH = 4;
    const lut = new Float32Array(((3 * 255 * 255) >> SH) + 2);
    const inv = 1 / (2 * sigmaC * sigmaC);
    for (let i = 0; i < lut.length; i++) lut[i] = Math.exp(-(i << SH) * inv);

    for (let y = 0; y < h; y++) {
      const inY = y >= radius && y < h - radius;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        const r0 = src[i], g0 = src[i + 1], b0 = src[i + 2];
        let sr = 0, sg = 0, sb = 0, st = 0;
        if (inY && x >= radius && x < w - radius) {
          for (let k = 0; k < n; k++) {
            const j = i + off[k];
            const dr = src[j] - r0, dg = src[j + 1] - g0, db = src[j + 2] - b0;
            const wt = sw[k] * lut[(dr * dr + dg * dg + db * db) >> SH];
            sr += src[j] * wt; sg += src[j + 1] * wt; sb += src[j + 2] * wt; st += wt;
          }
        } else {
          for (let k = 0; k < n; k++) {
            let xx = x + dxs[k], yy = y + dys[k];
            if (xx < 0) xx = 0; else if (xx >= w) xx = w - 1;
            if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1;
            const j = (yy * w + xx) * 3;
            const dr = src[j] - r0, dg = src[j + 1] - g0, db = src[j + 2] - b0;
            const wt = sw[k] * lut[(dr * dr + dg * dg + db * db) >> SH];
            sr += src[j] * wt; sg += src[j + 1] * wt; sb += src[j + 2] * wt; st += wt;
          }
        }
        const kp = kt[mk[y * w + x]], is = 1 / st;
        dst[i] = r0 + (sr * is - r0) * kp;
        dst[i + 1] = g0 + (sg * is - g0) * kp;
        dst[i + 2] = b0 + (sb * is - b0) * kp;
      }
      if (onRow && (y & 31) === 0) onRow(y / h);
    }
    return dst;
  }

  /* ---------- a2) Non-Local Means (versión rápida) ----------
   * Cada píxel se promedia con los de su vecindario cuyo "parche" (ventana alrededor) se parece.
   * Las distancias entre parches se calculan por desplazamiento con sumas de caja, así el costo
   * no depende del tamaño del parche. hParam: fuerza (como el "h" de OpenCV). */
  function nlmeans(src, w, h, hParam, patchR, searchR, mask, keep, onStep) {
    const N = w * h;
    const acc = new Float32Array(N * 3), ws = new Float32Array(N), wm = new Float32Array(N);
    const d = new Float32Array(N), t = new Float32Array(N);
    const P = 2 * patchR + 1;
    const inv = 1 / (P * P * 3 * hParam * hParam);
    const LUTN = 4096, LMAX = 8, lk = LUTN / LMAX;
    const lut = new Float32Array(LUTN + 1);
    for (let i = 0; i <= LUTN; i++) lut[i] = Math.exp(-i / lk);
    const BIG = 2e5;
    const total = (2 * searchR + 1) * (2 * searchR + 1) - 1;
    let step = 0;
    for (let oy = -searchR; oy <= searchR; oy++) {
      for (let ox = -searchR; ox <= searchR; ox++) {
        if (!ox && !oy) continue;
        const x0 = Math.max(0, -ox), x1 = Math.min(w, w - ox);
        for (let y = 0; y < h; y++) {
          const yy = y + oy, row = y * w;
          if (yy < 0 || yy >= h) { d.fill(BIG, row, row + w); continue; }
          for (let x = 0; x < x0; x++) d[row + x] = BIG;
          for (let x = x1; x < w; x++) d[row + x] = BIG;
          const jrow = yy * w + ox;
          for (let x = x0; x < x1; x++) {
            const i = (row + x) * 3, j = (jrow + x) * 3;
            const a = src[i] - src[j], b = src[i + 1] - src[j + 1], c = src[i + 2] - src[j + 2];
            d[row + x] = a * a + b * b + c * c;
          }
        }
        // Suma de caja horizontal (d → t) y vertical (t → d), con bordes repetidos.
        for (let y = 0; y < h; y++) {
          const row = y * w;
          let s = 0;
          for (let k = -patchR; k <= patchR; k++) s += d[row + (k < 0 ? 0 : k >= w ? w - 1 : k)];
          for (let x = 0; x < w; x++) {
            t[row + x] = s;
            const a = x + patchR + 1, b = x - patchR;
            s += d[row + (a >= w ? w - 1 : a)] - d[row + (b < 0 ? 0 : b)];
          }
        }
        for (let x = 0; x < w; x++) {
          let s = 0;
          for (let k = -patchR; k <= patchR; k++) s += t[(k < 0 ? 0 : k >= h ? h - 1 : k) * w + x];
          for (let y = 0; y < h; y++) {
            d[y * w + x] = s;
            const a = y + patchR + 1, b = y - patchR;
            s += t[(a >= h ? h - 1 : a) * w + x] - t[(b < 0 ? 0 : b) * w + x];
          }
        }
        for (let y = Math.max(0, -oy), ye = Math.min(h, h - oy); y < ye; y++) {
          const row = y * w, jrow = (y + oy) * w + ox;
          for (let x = x0; x < x1; x++) {
            const p = row + x;
            let e = d[p] * inv * lk;
            if (e >= LUTN) continue;
            const wt = lut[e | 0];
            const j = (jrow + x) * 3, q = p * 3;
            acc[q] += wt * src[j]; acc[q + 1] += wt * src[j + 1]; acc[q + 2] += wt * src[j + 2];
            ws[p] += wt;
            if (wt > wm[p]) wm[p] = wt;
          }
        }
        if (onStep) onStep(++step / total);
      }
    }
    const out = new Uint8ClampedArray(N * 3);
    for (let p = 0; p < N; p++) {
      const q = p * 3, c = wm[p] || 1, s = ws[p] + c;
      const kp = mask && mask[p] ? keep[mask[p]] : 1;
      for (let k = 0; k < 3; k++) {
        const v = (acc[q + k] + c * src[q + k]) / s;
        out[q + k] = src[q + k] + (v - src[q + k]) * kp;
      }
    }
    return out;
  }

  /* ---------- b0) degradados limpios ---------- */
  // Media móvil separable (bordes repetidos).
  function boxBlur(src, w, h, r) {
    const t = new Float32Array(w * h), out = new Float32Array(w * h);
    const inv = 1 / (2 * r + 1);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let s = 0;
      for (let k = -r; k <= r; k++) s += src[row + (k < 0 ? 0 : k >= w ? w - 1 : k)];
      for (let x = 0; x < w; x++) {
        t[row + x] = s * inv;
        const a = x + r + 1, b = x - r;
        s += src[row + (a >= w ? w - 1 : a)] - src[row + (b < 0 ? 0 : b)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += t[(k < 0 ? 0 : k >= h ? h - 1 : k) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s * inv;
        const a = y + r + 1, b = y - r;
        s += t[(a >= h ? h - 1 : a) * w + x] - t[(b < 0 ? 0 : b) * w + x];
      }
    }
    return out;
  }
  // En zonas lisas (piel, cielo, sombras suaves) el color se promedia en un radio amplio antes de
  // asignar la paleta: así cada tono queda en una banda limpia que sigue el degradado, en vez de
  // manchas irregulares por el grano. Cerca de un borde o de una línea protegida no se toca nada.
  function smoothGradients(L, A, B, w, h, det, scale) {
    const N = w * h;
    const R = Math.max(2, Math.round(4 * scale));
    const g = new Float32Array(N);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        const gx = L[x < w - 1 ? p + 1 : p] - L[x > 0 ? p - 1 : p];
        const gy = L[y < h - 1 ? p + w : p] - L[y > 0 ? p - w : p];
        g[p] = Math.hypot(gx, gy) * 0.5 * scale; // L* por píxel, en la escala de 1600 px
      }
    }
    const gs = boxBlur(g, w, h, 1);
    const flat = new Float32Array(N);
    for (let p = 0; p < N; p++) {
      const v = det && det[p] ? 0 : 1 - (gs[p] - 1.2) / 2.3; // < 1,2: liso; > 3,5: borde
      flat[p] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
    const near = boxBlur(flat, w, h, R);
    const blur = (ch) => boxBlur(boxBlur(ch, w, h, R), w, h, R);
    const Lb = blur(L), Ab = blur(A), Bb = blur(B);
    let n = 0;
    for (let p = 0; p < N; p++) {
      // Peso 0 si más de un 20 % de la ventana es borde (el promedio mezclaría los dos lados).
      let wt = (near[p] - 0.8) / 0.2;
      if (wt <= 0) continue;
      if (wt > 1) wt = 1;
      wt *= flat[p];
      L[p] += (Lb[p] - L[p]) * wt; A[p] += (Ab[p] - A[p]) * wt; B[p] += (Bb[p] - B[p]) * wt;
      if (wt > 0.5) n++;
    }
    return n / N;
  }

  /* ---------- b) k-means en LAB ---------- */

  function kmeans(L, A, B, nPix, k, mask, rnd, onIter) {
    // Muestra de píxeles (los protegidos pesan el triple para que sus tonos tengan color propio).
    const maxS = 90000;
    const idx = [];
    const step = Math.max(1, nPix / maxS);
    for (let f = rnd() * step; f < nPix; f += step) idx.push(f | 0);
    if (mask) {
      const prot = [];
      for (let i = 0; i < nPix; i++) if (mask[i]) prot.push(i);
      const extra = Math.min(prot.length * 2, maxS * 0.5);
      for (let t = 0; t < extra; t++) idx.push(prot[(rnd() * prot.length) | 0]);
    }
    const n = idx.length;
    const sL = new Float32Array(n), sA = new Float32Array(n), sB = new Float32Array(n);
    for (let t = 0; t < n; t++) { const i = idx[t]; sL[t] = L[i]; sA[t] = A[i]; sB[t] = B[i]; }

    // k-means++
    const cL = new Float32Array(k), cA = new Float32Array(k), cB = new Float32Array(k);
    const d2 = new Float32Array(n).fill(Infinity);
    let first = (rnd() * n) | 0;
    cL[0] = sL[first]; cA[0] = sA[first]; cB[0] = sB[first];
    for (let c = 1; c < k; c++) {
      let sum = 0;
      for (let t = 0; t < n; t++) {
        const dl = sL[t] - cL[c - 1], da = sA[t] - cA[c - 1], db = sB[t] - cB[c - 1];
        const d = dl * dl + da * da + db * db;
        if (d < d2[t]) d2[t] = d;
        sum += d2[t];
      }
      let r = rnd() * sum, pick = n - 1;
      for (let t = 0; t < n; t++) { r -= d2[t]; if (r <= 0) { pick = t; break; } }
      cL[c] = sL[pick]; cA[c] = sA[pick]; cB[c] = sB[pick];
    }

    const asg = new Uint8Array(n);
    const accL = new Float64Array(k), accA = new Float64Array(k), accB = new Float64Array(k), cnt = new Int32Array(k);
    for (let it = 0; it < 40; it++) {
      accL.fill(0); accA.fill(0); accB.fill(0); cnt.fill(0);
      for (let t = 0; t < n; t++) {
        let best = 0, bd = Infinity;
        for (let c = 0; c < k; c++) {
          const dl = sL[t] - cL[c], da = sA[t] - cA[c], db = sB[t] - cB[c];
          const d = dl * dl + da * da + db * db;
          if (d < bd) { bd = d; best = c; }
        }
        asg[t] = best; d2[t] = bd;
        accL[best] += sL[t]; accA[best] += sA[t]; accB[best] += sB[t]; cnt[best]++;
      }
      let shift = 0;
      for (let c = 0; c < k; c++) {
        if (cnt[c] === 0) {
          // Grupo vacío: se vuelve a sembrar en el punto peor representado.
          let far = 0;
          for (let t = 1; t < n; t++) if (d2[t] > d2[far]) far = t;
          cL[c] = sL[far]; cA[c] = sA[far]; cB[c] = sB[far]; d2[far] = 0;
          shift += 100;
          continue;
        }
        const nl = accL[c] / cnt[c], na = accA[c] / cnt[c], nb = accB[c] / cnt[c];
        shift += Math.abs(nl - cL[c]) + Math.abs(na - cA[c]) + Math.abs(nb - cB[c]);
        cL[c] = nl; cA[c] = na; cB[c] = nb;
      }
      if (onIter) onIter(it / 40);
      if (shift / k < 0.02) break;
    }
    return { cL, cA, cB };
  }

  /* ---------- d) filtro de moda ---------- */

  function modeFilter(lab, w, h, k, r, mask) {
    const out = new Uint8Array(lab.length);
    const hist = new Int32Array(k);
    for (let y = 0; y < h; y++) {
      hist.fill(0);
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      const addCol = (x, v) => { for (let yy = y0; yy <= y1; yy++) hist[lab[yy * w + x]] += v; };
      for (let x = 0; x <= Math.min(r, w - 1); x++) addCol(x, 1);
      for (let x = 0; x < w; x++) {
        if (x > 0) {
          if (x + r < w) addCol(x + r, 1);
          if (x - r - 1 >= 0) addCol(x - r - 1, -1);
        }
        const i = y * w + x;
        const cur = lab[i];
        if (mask && mask[i]) { out[i] = cur; continue; }
        let best = cur, bc = hist[cur];
        for (let c = 0; c < k; c++) if (hist[c] > bc) { bc = hist[c]; best = c; }
        out[i] = best;
      }
    }
    return out;
  }

  /* ---------- zonas conectadas ---------- */

  function components(lab, w, h) {
    const N = w * h;
    const reg = new Int32Array(N).fill(-1);
    const stack = new Int32Array(N);
    const sizes = [], regLab = [];
    let n = 0;
    for (let s = 0; s < N; s++) {
      if (reg[s] >= 0) continue;
      const l = lab[s];
      let sp = 0, size = 0;
      stack[sp++] = s; reg[s] = n;
      while (sp > 0) {
        const p = stack[--sp]; size++;
        const x = p % w;
        if (x > 0 && reg[p - 1] < 0 && lab[p - 1] === l) { reg[p - 1] = n; stack[sp++] = p - 1; }
        if (x < w - 1 && reg[p + 1] < 0 && lab[p + 1] === l) { reg[p + 1] = n; stack[sp++] = p + 1; }
        if (p >= w && reg[p - w] < 0 && lab[p - w] === l) { reg[p - w] = n; stack[sp++] = p - w; }
        if (p < N - w && reg[p + w] < 0 && lab[p + w] === l) { reg[p + w] = n; stack[sp++] = p + w; }
      }
      sizes.push(size); regLab.push(l); n++;
    }
    return { reg, n, sizes: Int32Array.from(sizes), regLab: Uint8Array.from(regLab) };
  }

  /* ---------- e) fusión de zonas pequeñas (con protección por contraste) ---------- */

  function mergeSmall(cc, w, h, pal, opt) {
    const { reg, n } = cc;
    const sizes = cc.sizes, regLab = cc.regLab;
    const N = w * h;
    const adj = new Array(n);
    for (let i = 0; i < n; i++) adj[i] = new Map();
    const inc = (a, b) => { const m = adj[a]; m.set(b, (m.get(b) || 0) + 1); };
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w - 1; x++) {
        const a = reg[row + x], b = reg[row + x + 1];
        if (a !== b) { inc(a, b); inc(b, a); }
      }
    }
    for (let p = 0; p < N - w; p++) {
      const a = reg[p], b = reg[p + w];
      if (a !== b) { inc(a, b); inc(b, a); }
    }
    const prot = new Int32Array(n);
    if (opt.mask) for (let p = 0; p < N; p++) if (opt.mask[p]) prot[reg[p]]++;
    // Caras: zona mínima mucho menor dentro de la cara y aún menor en ojos, cejas, nariz y boca.
    const fCnt = opt.face ? new Int32Array(n) : null, fFeat = opt.face ? new Int32Array(n) : null;
    if (opt.face) for (let p = 0; p < N; p++) { const f = opt.face[p]; if (f) { fCnt[reg[p]]++; if (f === 2) fFeat[reg[p]]++; } }
    // Sujeto principal frente al fondo: algo más de detalle en el sujeto y un fondo más sencillo.
    const sCnt = opt.subject ? new Int32Array(n) : null;
    if (sCnt) for (let p = 0; p < N; p++) if (opt.subject[p]) sCnt[reg[p]]++;
    const subjF = (r) => !sCnt ? 1 : sCnt[r] * 2 >= sizes[r] ? opt.subjFactor : opt.bgFactor;
    const areaF = (r) => (!fCnt ? 1 : fFeat[r] * 2 >= sizes[r] ? opt.featFactor : fCnt[r] * 2 >= sizes[r] ? opt.faceFactor : 1) * subjF(r);
    // Zonas fijadas: la mayoría de sus píxeles son líneas o detalles detectados. Nunca se fusionan.
    const pinned = new Uint8Array(n);
    if (opt.pin) {
      const pc = new Int32Array(n);
      for (let p = 0; p < N; p++) if (opt.pin[p]) pc[reg[p]]++;
      // Un detalle diminuto solo se fija si contrasta mucho con lo que lo rodea (opt.pinMin / opt.pinContrast).
      const pinMin = opt.pinMin || 0, pinC = opt.pinContrast || 0;
      for (let r = 0; r < n; r++) {
        if (pc[r] * 2 < sizes[r]) continue;
        if (sizes[r] >= pinMin * areaF(r)) { pinned[r] = 1; continue; }
        let mx = 0;
        for (const nb of adj[r].keys()) {
          const dl = pal.L[regLab[r]] - pal.L[regLab[nb]], da = pal.A[regLab[r]] - pal.A[regLab[nb]], db = pal.B[regLab[r]] - pal.B[regLab[nb]];
          const d = Math.sqrt(dl * dl + da * da + db * db);
          if (d > mx) mx = d;
        }
        if (mx >= pinC) pinned[r] = 1;
      }
    }

    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const alive = new Uint8Array(n).fill(1);
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => sizes[a] - sizes[b]);

    const dE = (a, b) => {
      const dl = pal.L[a] - pal.L[b], da = pal.A[a] - pal.A[b], db = pal.B[a] - pal.B[b];
      return Math.sqrt(dl * dl + da * da + db * db);
    };

    let kept = 0;
    for (let oi = 0; oi < n; oi++) {
      const r = order[oi];
      if (!alive[r] || pinned[r]) continue;
      const isProt = prot[r] * 2 >= sizes[r] && prot[r] > 0;
      const af = areaF(r);
      const minA = (isProt ? opt.minArea * opt.protFactor : opt.minArea) * af;
      const forced = opt.force && opt.force[r] && !isProt && af > (opt.featFactor || 0);
      if (!forced && sizes[r] >= minA) continue;
      const m = adj[r];
      if (m.size === 0) continue;

      let best = -1, bc = -1, bd = Infinity, minDE = Infinity;
      let hasFree = false;
      if (opt.pin) for (const nb of m.keys()) if (!pinned[nb]) { hasFree = true; break; }
      for (const [nb, c] of m) {
        const d = dE(regLab[r], regLab[nb]);
        if (d < minDE) minDE = d;
        if (hasFree && pinned[nb]) continue; // preferir no engordar las líneas
        if (c > bc || (c === bc && d < bd)) { best = nb; bc = c; bd = d; }
      }

      if (opt.keepDetails) {
        const keepMin = Math.max(opt.keepAbs, minA * 0.22);
        const thr = (isProt ? opt.contrastProt : opt.contrast) * (forced ? 1.5 : 1);
        if (sizes[r] >= keepMin && minDE >= thr) { kept++; continue; }
      }

      // Fusiona r dentro de best.
      const mb = adj[best];
      for (const [nb, c] of m) {
        if (nb === best) continue;
        const mn = adj[nb];
        mn.delete(r);
        mn.set(best, (mn.get(best) || 0) + c);
        mb.set(nb, (mb.get(nb) || 0) + c);
      }
      mb.delete(r);
      adj[r] = null;
      parent[r] = best;
      sizes[best] += sizes[r];
      prot[best] += prot[r];
      if (fCnt) { fCnt[best] += fCnt[r]; fFeat[best] += fFeat[r]; }
      alive[r] = 0;
    }

    const find = (a) => {
      let root = a;
      while (parent[root] !== root) root = parent[root];
      while (parent[a] !== root) { const nx = parent[a]; parent[a] = root; a = nx; }
      return root;
    };
    const newId = new Int32Array(n).fill(-1);
    let count = 0;
    for (let i = 0; i < n; i++) if (alive[i]) newId[i] = count++;
    const lab = new Uint8Array(N);
    if (opt.reshape) {
      // Reparto píxel a píxel (idea de paintbynumbersgenerator): cada píxel de una zona eliminada
      // pasa a la zona superviviente más cercana, así los bordes de las vecinas no se deforman.
      const done = new Uint8Array(N), q = new Int32Array(N);
      for (let p = 0; p < N; p++) { const r = reg[p]; if (alive[r]) { lab[p] = regLab[r]; done[p] = 1; } }
      for (let phase = 0; phase < 2; phase++) {
        let qh = 0, qt = 0;
        for (let p = 0; p < N; p++) {
          if (!done[p] || (phase === 0 && pinned[reg[p]])) continue;
          const x = p % w;
          if ((x > 0 && !done[p - 1]) || (x < w - 1 && !done[p + 1]) || (p >= w && !done[p - w]) || (p < N - w && !done[p + w])) q[qt++] = p;
        }
        while (qh < qt) {
          const p = q[qh++], l = lab[p], x = p % w;
          if (x > 0 && !done[p - 1]) { done[p - 1] = 1; lab[p - 1] = l; q[qt++] = p - 1; }
          if (x < w - 1 && !done[p + 1]) { done[p + 1] = 1; lab[p + 1] = l; q[qt++] = p + 1; }
          if (p >= w && !done[p - w]) { done[p - w] = 1; lab[p - w] = l; q[qt++] = p - w; }
          if (p < N - w && !done[p + w]) { done[p + w] = 1; lab[p + w] = l; q[qt++] = p + w; }
        }
      }
      for (let p = 0; p < N; p++) if (!done[p]) lab[p] = regLab[find(reg[p])];
      return { reg: null, lab, nReg: count, kept };
    }
    for (let p = 0; p < N; p++) {
      const root = find(reg[p]);
      reg[p] = newId[root];
      lab[p] = regLab[root];
    }
    return { reg, lab, nReg: count, kept };
  }

  /* ---------- h) transformada de distancia (Felzenszwalb) ---------- */

  function edt1d(f, n, d, v, z) {
    let k = 0;
    v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
    for (let q = 1; q < n; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      const dq = q - v[k];
      d[q] = dq * dq + f[v[k]];
    }
  }

  function distanceMap(reg, w, h) {
    const W = w + 2, H = h + 2;
    const INF = 1e20;
    const f = new Float64Array(W * H).fill(INF);
    for (let x = 0; x < W; x++) { f[x] = 0; f[(H - 1) * W + x] = 0; }
    for (let y = 0; y < H; y++) { f[y * W] = 0; f[y * W + W - 1] = 0; }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x, r = reg[p];
        if ((x > 0 && reg[p - 1] !== r) || (x < w - 1 && reg[p + 1] !== r) ||
            (y > 0 && reg[p - w] !== r) || (y < h - 1 && reg[p + w] !== r)) {
          f[(y + 1) * W + x + 1] = 0;
        }
      }
    }
    const mx = Math.max(W, H);
    const col = new Float64Array(mx), d = new Float64Array(mx), v = new Int32Array(mx), z = new Float64Array(mx + 1);
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) col[y] = f[y * W + x];
      edt1d(col, H, d, v, z);
      for (let y = 0; y < H; y++) f[y * W + x] = d[y];
    }
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) col[x] = f[y * W + x];
      edt1d(col, W, d, v, z);
      for (let x = 0; x < W; x++) f[y * W + x] = d[x];
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = Math.sqrt(f[(y + 1) * W + x + 1]);
    return out;
  }

  /* ---------- proceso principal ---------- */

  function processImage(m) {
    const t0 = performance.now();
    const { w, h, params } = m;
    const N = w * h;
    const rgba = m.rgba;
    const mask = m.mask || null;
    const scale = Math.max(w, h) / 1600; // relativo a la resolución de referencia
    const areaScale = scale * scale;
    const rnd = mulberry32(20261208);

    progress('Preparando la foto', 0.02);
    let rgb = new Uint8ClampedArray(N * 3);
    for (let p = 0, q = 0; p < N; p++, q += 3) { rgb[q] = rgba[p * 4]; rgb[q + 1] = rgba[p * 4 + 1]; rgb[q + 2] = rgba[p * 4 + 2]; }

    // a) Suavizado
    const SM = params.smoothCfg || [null,
      { r: 4, s: 4, c: 50, passes: 2 },
      { r: 5, s: 5, c: 60, passes: 3 },
      { r: 6, s: 6, c: 70, passes: 3 }][params.smooth | 0];
    if (SM) {
      const rad = Math.max(2, Math.round(SM.r * scale));
      for (let pass = 0; pass < SM.passes; pass++) {
        rgb = bilateral(rgb, w, h, rad, SM.s * scale, SM.c, mask, 0.65, (f) =>
          progress('Suavizando el grano', 0.04 + 0.3 * (pass + f) / SM.passes));
      }
    }

    // b) A LAB y k-means
    progress('Buscando los colores', 0.36);
    const L = new Float32Array(N), A = new Float32Array(N), B = new Float32Array(N);
    const tmp = [0, 0, 0];
    for (let p = 0, q = 0; p < N; p++, q += 3) {
      rgbToLab(rgb[q], rgb[q + 1], rgb[q + 2], tmp);
      L[p] = tmp[0]; A[p] = tmp[1]; B[p] = tmp[2];
    }
    const k = Math.max(2, Math.min(64, params.k | 0));
    const km = kmeans(L, A, B, N, k, mask, rnd, (f) => progress('Buscando los colores', 0.38 + 0.2 * f));

    progress('Asignando colores', 0.6);
    let lab = new Uint8Array(N);
    const { cL, cA, cB } = km;
    for (let p = 0; p < N; p++) {
      let best = 0, bd = Infinity;
      const l = L[p], a = A[p], b = B[p];
      for (let c = 0; c < k; c++) {
        const dl = l - cL[c], da = a - cA[c], db = b - cB[c];
        const d = dl * dl + da * da + db * db;
        if (d < bd) { bd = d; best = c; }
      }
      lab[p] = best;
    }

    // c) Orden de claro a oscuro
    let ord = Array.from({ length: k }, (_, i) => i).sort((a, b) => cL[b] - cL[a]);
    let remap = new Uint8Array(k);
    ord.forEach((c, i) => { remap[c] = i; });
    for (let p = 0; p < N; p++) lab[p] = remap[lab[p]];
    const pal = { L: ord.map((c) => cL[c]), A: ord.map((c) => cA[c]), B: ord.map((c) => cB[c]) };

    // d) Filtro de moda
    const CL = params.cleanCfg || [[0, 0], [1, 2], [2, 1], [2, 2]][params.clean | 0];
    for (let it = 0; it < CL[1]; it++) {
      progress('Quitando puntitos sueltos', 0.64 + 0.06 * it);
      lab = modeFilter(lab, w, h, k, CL[0], null);
    }

    // e) Fusión de zonas pequeñas
    progress('Uniendo zonas pequeñas', 0.74);
    const cc = components(lab, w, h);
    const initialZones = cc.n;
    const merged1 = mergeSmall(cc, w, h, pal, {
      minArea: Math.max(1, params.minArea * areaScale),
      protFactor: 0.45,
      mask,
      keepDetails: !!params.keepDetails,
      keepAbs: 12 * areaScale,
      contrast: 30,
      contrastProt: 22,
    });
    lab = merged1.lab;

    // e2) Tiras finas: zonas largas pero tan estrechas que no se pueden pintar ni numerar
    //     (suelen aparecer en los bordes de los degradados). Se fusionan igual que las pequeñas.
    progress('Uniendo tiras demasiado finas', 0.8);
    const cc2 = components(lab, w, h);
    const d2 = distanceMap(cc2.reg, w, h);
    const rmax = new Float32Array(cc2.n);
    for (let p = 0; p < N; p++) { const r = cc2.reg[p]; if (d2[p] > rmax[r]) rmax[r] = d2[p]; }
    const force = new Uint8Array(cc2.n);
    const thinR = 1.01 * scale, thinMaxArea = params.minArea * areaScale * 10;
    for (let r = 0; r < cc2.n; r++) if (rmax[r] <= thinR && cc2.sizes[r] < thinMaxArea) force[r] = 1;
    const merged2 = mergeSmall(cc2, w, h, pal, {
      minArea: Math.max(1, params.minArea * areaScale),
      protFactor: 0.45,
      mask,
      force,
      keepDetails: !!params.keepDetails,
      keepAbs: 12 * areaScale,
      contrast: 30,
      contrastProt: 22,
    });
    lab = merged2.lab;
    const reg = merged2.reg;
    const nReg = merged2.nReg;

    // Paleta final: solo colores usados, con el color medio real, ordenada de claro a oscuro.
    progress('Ordenando la paleta', 0.86);
    const sumR = new Float64Array(k), sumG = new Float64Array(k), sumB = new Float64Array(k), cnt = new Float64Array(k);
    for (let p = 0, q = 0; p < N; p++, q += 3) { const c = lab[p]; sumR[c] += rgb[q]; sumG[c] += rgb[q + 1]; sumB[c] += rgb[q + 2]; cnt[c]++; }
    const used = [];
    for (let c = 0; c < k; c++) if (cnt[c] > 0) {
      const r = Math.round(sumR[c] / cnt[c]), g = Math.round(sumG[c] / cnt[c]), b = Math.round(sumB[c] / cnt[c]);
      rgbToLab(r, g, b, tmp);
      used.push({ old: c, rgb: [r, g, b], lab: [tmp[0], tmp[1], tmp[2]], pixels: cnt[c] });
    }
    used.sort((a, b) => b.lab[0] - a.lab[0]);
    remap = new Uint8Array(k);
    used.forEach((u, i) => { remap[u.old] = i; });
    for (let p = 0; p < N; p++) lab[p] = remap[lab[p]];

    // h) Punto más interior de cada zona
    progress('Buscando dónde va cada número', 0.9);
    const dist = distanceMap(reg, w, h);
    const rx = new Float32Array(nReg), ry = new Float32Array(nReg), rr = new Float32Array(nReg).fill(-1);
    const rl = new Uint8Array(nReg), rs = new Int32Array(nReg);
    for (let p = 0; p < N; p++) {
      const r = reg[p];
      rs[r]++;
      if (dist[p] > rr[r]) { rr[r] = dist[p]; rx[r] = (p % w) + 0.5; ry[r] = ((p / w) | 0) + 0.5; rl[r] = lab[p]; }
    }
    const zonesPerColor = new Int32Array(used.length);
    for (let r = 0; r < nReg; r++) zonesPerColor[rl[r]]++;

    // Ajuste exacto de la caja del número (las zonas alargadas admiten números más grandes
    // que su círculo inscrito). fit = tamaño de letra máximo en píxeles de trabajo.
    progress('Ajustando el tamaño de los números', 0.94);
    const fit = boxFit(reg, w, h, dist, nReg, rx, ry, rr, rl, (params.maxEmPx || 12));

    const merged = { kept: merged1.kept + merged2.kept };
    let geo;

    const palette = used.map((u, i) => ({ rgb: u.rgb, lab: u.lab, pixels: u.pixels, zones: zonesPerColor[i] }));
    progress('Listo', 1);
    post({
      type: 'result', id: m.id, w, h, palette,
      regions: { x: rx, y: ry, r: rr, fit, label: rl, size: rs, n: nReg },
      geo: (geo = traceGeometry(reg, w, h, nReg, 0.55)),
      stats: { engine: 'v1', initialZones, zones: nReg, keptDetails: merged.kept, ms: Math.round(performance.now() - t0) },
    }, [rx.buffer, ry.buffer, rr.buffer, rl.buffer, rs.buffer, fit.buffer, ...geoTransfer(geo)]);
  }

  // Para cada zona pequeña busca, entre sus puntos más interiores, dónde cabe el número más grande
  // (caja rectangular de las cifras, con un pequeño margen al contorno).
  function boxFit(reg, w, h, dist, n, rx, ry, rr, rl, maxEm) {
    const DW = 0.556, CH = 0.716, PAD = 0.45;
    const fit = new Float32Array(n);
    const need = new Uint8Array(n);
    const thr = new Float32Array(n);
    for (let r = 0; r < n; r++) {
      const nd = rl[r] + 1 >= 10 ? 2 : 1;
      const circ = Math.max(0, rr[r] + 0.5 - PAD) / (0.5 * Math.hypot(DW * nd, CH));
      fit[r] = circ;
      if (circ < maxEm) { need[r] = 1; thr[r] = Math.max(0, rr[r] - 1.6); }
    }
    // Candidatos: píxeles casi tan interiores como el mejor.
    const candP = [], candR = [];
    for (let p = 0; p < w * h; p++) {
      const r = reg[p];
      if (need[r] && dist[p] >= thr[r]) { candP.push(p); candR.push(r); }
    }
    const order = Array.from(candR.keys()).sort((a, b) => candR[a] - candR[b]);
    const inside = (r, cx, cy, hw, hh) => {
      const x0 = Math.floor(cx - hw), x1 = Math.ceil(cx + hw) - 1;
      const y0 = Math.floor(cy - hh), y1 = Math.ceil(cy + hh) - 1;
      if (x0 < 0 || y0 < 0 || x1 >= w || y1 >= h) return false;
      for (let y = y0; y <= y1; y++) {
        const row = y * w;
        for (let x = x0; x <= x1; x++) if (reg[row + x] !== r) return false;
      }
      return true;
    };
    const sizeAt = (r, cx, cy, nd, lo) => {
      if (!inside(r, cx, cy, (DW * nd * lo) / 2 + PAD, (CH * lo) / 2 + PAD)) return 0;
      let a = lo, b = maxEm;
      for (let it = 0; it < 9; it++) {
        const mid = (a + b) / 2;
        if (inside(r, cx, cy, (DW * nd * mid) / 2 + PAD, (CH * mid) / 2 + PAD)) a = mid; else b = mid;
      }
      return a;
    };
    let i = 0;
    while (i < order.length) {
      const r = candR[order[i]];
      let j = i;
      while (j < order.length && candR[order[j]] === r) j++;
      const cnt = j - i, step = Math.max(1, Math.floor(cnt / 24));
      const nd = rl[r] + 1 >= 10 ? 2 : 1;
      let best = fit[r], bx = rx[r], by = ry[r];
      for (let t = i; t < j; t += step) {
        const p = candP[order[t]];
        const px = p % w, py = (p / w) | 0;
        for (const [ox, oy] of [[0.5, 0.5], [1, 0.5], [0.5, 1], [1, 1]]) {
          const s = sizeAt(r, px + ox, py + oy, nd, best + 0.05);
          if (s > best) { best = s; bx = px + ox; by = py + oy; }
        }
      }
      fit[r] = best; rx[r] = bx; ry[r] = by;
      i = j;
    }
    return fit;
  }

  /* =====================================================================
   * MOTOR 2: suavizado adaptativo, máscara de líneas y brillos, paleta
   * sin duplicados. El motor 1 (processImage) queda para comparar.
   * ===================================================================== */

  // Filtro de mínimo / máximo en un cuadrado de radio r (separable).
  function morph(src, w, h, r, isMax) {
    if (r <= 0) return src.slice();
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let v = src[row + x];
        const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
        for (let xx = x0; xx <= x1; xx++) { const u = src[row + xx]; if (isMax ? u > v : u < v) v = u; }
        tmp[row + x] = v;
      }
    }
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      for (let x = 0; x < w; x++) {
        let v = tmp[y * w + x];
        for (let yy = y0; yy <= y1; yy++) { const u = tmp[yy * w + x]; if (isMax ? u > v : u < v) v = u; }
        out[y * w + x] = v;
      }
    }
    return out;
  }
  const closing = (L, w, h, r) => morph(morph(L, w, h, r, true), w, h, r, false);
  const opening = (L, w, h, r) => morph(morph(L, w, h, r, false), w, h, r, true);

  function binMorph(m, w, h, r, dilate) {
    const f = new Float32Array(w * h);
    for (let i = 0; i < f.length; i++) f[i] = m[i] ? 1 : 0;
    const o = morph(f, w, h, r, dilate);
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = o[i] > 0.5 ? 1 : 0;
    return out;
  }

  // Ruido (Immerkær 1996): respuesta a una laplaciana de 3×3, estimada con la mediana (robusta a bordes).
  function analyzeImage(rgb, w, h) {
    const Y = new Float32Array(w * h);
    for (let p = 0, q = 0; p < w * h; p++, q += 3) Y[p] = 0.299 * rgb[q] + 0.587 * rgb[q + 1] + 0.114 * rgb[q + 2];
    const vals = [];
    let flat = 0, tot = 0;
    for (let y = 1; y < h - 1; y += 2) {
      for (let x = 1; x < w - 1; x += 2) {
        const i = y * w + x;
        const c = Y[i - w - 1] - 2 * Y[i - w] + Y[i - w + 1] - 2 * Y[i - 1] + 4 * Y[i] - 2 * Y[i + 1] + Y[i + w - 1] - 2 * Y[i + w] + Y[i + w + 1];
        vals.push(Math.abs(c));
        const g = Math.abs(Y[i + 1] - Y[i - 1]) + Math.abs(Y[i + w] - Y[i - w]);
        if (g < 4) flat++;
        tot++;
      }
    }
    const arr = Float32Array.from(vals).sort();
    const sigma = arr[arr.length >> 1] / 0.6745 / 6;
    const flatFrac = flat / tot;
    const type = sigma < 2.2 && flatFrac > 0.45 ? 'ilustracion' : 'foto';
    return { sigma, flatFrac, type };
  }

  // Elige el suavizado. 'auto' según el ruido medido; 0..3 manual.
  function smoothConfig(mode, sigma, bias, type) {
    const MAN = [null, { r: 4, s: 4, c: 45, passes: 2 }, { r: 5, s: 5, c: 55, passes: 3 }, { r: 6, s: 6, c: 65, passes: 3 }];
    const NAMES = ['sin suavizado', 'suave', 'medio', 'fuerte'];
    if (mode !== 'auto') return { cfg: MAN[mode | 0], name: NAMES[mode | 0] };
    if (type === 'ilustracion') {
      // Ilustraciones: casi nada; solo un retoque si el escaneo o el JPG tienen grano.
      if (sigma < 1.2 && !bias) return { cfg: null, name: 'sin suavizado' };
      return { cfg: { r: 3, s: 2.5, c: Math.max(20, sigma * 8), passes: 1 }, name: 'suave' };
    }
    // Fotos: siempre algo de suavizado (la textura fina produce zonas impintables);
    // más fuerza cuanto más grano se mide.
    let lvl = sigma < 2.5 ? 1 : sigma < 4.5 ? 2 : 3;
    lvl = Math.min(3, lvl + (bias | 0));
    const base = MAN[lvl];
    return { cfg: { r: base.r, s: base.s, c: Math.min(75, base.c + sigma * 3), passes: base.passes }, name: NAMES[lvl] };
  }

  // Máscara de detalles: 1 = línea oscura fina, 2 = brillo pequeño.
  function detailMask(rgb, w, h, sigma, level, areaScale) {
    const N = w * h;
    const scaleLen = Math.sqrt(areaScale);
    // Antes de buscar líneas, un bilateral muy ligero quita el grano sin tocar trazos.
    const pre = sigma > 1.2 ? bilateral(rgb, w, h, 2, 1.5, Math.max(12, 3 * sigma), null, 1) : rgb;
    const L = new Float32Array(N);
    const tmp = [0, 0, 0];
    for (let p = 0, q = 0; p < N; p++, q += 3) { rgbToLab(pre[q], pre[q + 1], pre[q + 2], tmp); L[p] = tmp[0]; }
    const c2 = closing(L, w, h, 2), c4 = closing(L, w, h, 4);
    const o2 = opening(L, w, h, 2);
    const BH = new Float32Array(N), TH = new Float32Array(N);
    for (let p = 0; p < N; p++) {
      BH[p] = Math.max(c2[p] - L[p], 0.85 * (c4[p] - L[p]));
      TH[p] = L[p] - o2[p];
    }
    const sens = [0, 1, 2].includes(level) ? level : 1;
    const sigL = sigma * 0.42; // grano en unidades L*
    const quant = (arr, frac) => {
      const st = Math.max(1, Math.floor(N / 120000));
      const smp = [];
      for (let p = 0; p < N; p += st) smp.push(arr[p]);
      const a = Float32Array.from(smp).sort();
      return a[Math.min(a.length - 1, Math.floor(a.length * (1 - frac)))];
    };
    // Umbral fijo por sensibilidad, nunca por debajo del grano, y con tope de superficie
    // para que fotos con mucha textura no se llenen de "líneas".
    const tLine = Math.max([30, 22, 15][sens], 5 * sigL, quant(BH, [0.035, 0.07, 0.12][sens]));
    const tBright = Math.max([34, 26, 19][sens], 5 * sigL, quant(TH, [0.006, 0.012, 0.02][sens]));
    const m = new Uint8Array(N);
    for (let p = 0; p < N; p++) {
      if (BH[p] >= tLine) m[p] = 1;
      else if (TH[p] >= tBright) m[p] = 2;
    }
    // Quita motas sueltas (ruido) y trozos de línea demasiado cortos: no son líneas ni brillos útiles
    // y cada uno acabaría siendo una zona diminuta con su propio número.
    const minLine = Math.max(8, Math.round(14 * scaleLen)), minBright = Math.max(3, Math.round(4 * areaScale));
    const seen = new Uint8Array(N), st = new Int32Array(N), comp = new Int32Array(N);
    for (let s = 0; s < N; s++) {
      if (!m[s] || seen[s]) continue;
      const v = m[s];
      let sp = 0, cn = 0;
      st[sp++] = s; seen[s] = 1;
      while (sp) {
        const p = st[--sp]; comp[cn++] = p;
        const x = p % w;
        if (x > 0 && !seen[p - 1] && m[p - 1] === v) { seen[p - 1] = 1; st[sp++] = p - 1; }
        if (x < w - 1 && !seen[p + 1] && m[p + 1] === v) { seen[p + 1] = 1; st[sp++] = p + 1; }
        if (p >= w && !seen[p - w] && m[p - w] === v) { seen[p - w] = 1; st[sp++] = p - w; }
        if (p < N - w && !seen[p + w] && m[p + w] === v) { seen[p + w] = 1; st[sp++] = p + w; }
      }
      if (cn < (v === 1 ? minLine : minBright)) for (let t = 0; t < cn; t++) m[comp[t]] = 0;
    }
    let cnt = 0;
    for (let p = 0; p < N; p++) if (m[p]) cnt++;
    return { mask: m, frac: cnt / N, tLine, tBright };
  }

  // ΔE 2000 entre dos colores LAB.
  function de2000(L1, a1, b1, L2, a2, b2) {
    const rad = Math.PI / 180;
    const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cm = (C1 + C2) / 2;
    const G = 0.5 * (1 - Math.sqrt(Math.pow(Cm, 7) / (Math.pow(Cm, 7) + 6103515625)));
    const a1p = a1 * (1 + G), a2p = a2 * (1 + G);
    const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
    const h1 = (Math.atan2(b1, a1p) / rad + 360) % 360, h2 = (Math.atan2(b2, a2p) / rad + 360) % 360;
    const dL = L2 - L1, dC = C2p - C1p;
    let dh = h2 - h1;
    if (C1p * C2p === 0) dh = 0; else if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
    const dH = 2 * Math.sqrt(C1p * C2p) * Math.sin((dh / 2) * rad);
    const Lm = (L1 + L2) / 2, Cmp = (C1p + C2p) / 2;
    let hm = h1 + h2;
    if (C1p * C2p !== 0) hm = Math.abs(h1 - h2) > 180 ? (h1 + h2 + 360) / 2 : (h1 + h2) / 2;
    const T = 1 - 0.17 * Math.cos((hm - 30) * rad) + 0.24 * Math.cos(2 * hm * rad) + 0.32 * Math.cos((3 * hm + 6) * rad) - 0.2 * Math.cos((4 * hm - 63) * rad);
    const SL = 1 + (0.015 * (Lm - 50) * (Lm - 50)) / Math.sqrt(20 + (Lm - 50) * (Lm - 50));
    const SC = 1 + 0.045 * Cmp, SH = 1 + 0.015 * Cmp * T;
    const dT = 30 * Math.exp(-Math.pow((hm - 275) / 25, 2));
    const RC = 2 * Math.sqrt(Math.pow(Cmp, 7) / (Math.pow(Cmp, 7) + 6103515625));
    const RT = -RC * Math.sin(2 * dT * rad);
    return Math.sqrt(Math.pow(dL / SL, 2) + Math.pow(dC / SC, 2) + Math.pow(dH / SH, 2) + RT * (dC / SC) * (dH / SH));
  }

  // k-means en LAB + limpieza de paleta: une tonos casi iguales (ΔE2000) y usa los huecos
  // para colores poco frecuentes pero distintos (los peor representados).
  function kmeansV2(L, A, B, nPix, k, weightMask, rnd, onIter, dup, subj) {
    const maxS = 90000;
    const idx = [];
    const step = Math.max(1, nPix / maxS);
    for (let f = rnd() * step; f < nPix; f += step) idx.push(f | 0);
    // Muestras extra del sujeto principal: sus tonos pesan más al elegir la paleta.
    if (subj) {
      const sp = [];
      for (let i = 0; i < nPix; i += 3) if (subj[i]) sp.push(i);
      const extra = Math.min(sp.length, maxS * 0.35);
      for (let t = 0; t < extra; t++) idx.push(sp[(rnd() * sp.length) | 0]);
    }
    if (weightMask) {
      const prot = [];
      for (let i = 0; i < nPix; i++) if (weightMask[i]) prot.push(i);
      const extra = Math.min(prot.length * 2, maxS * 0.4);
      for (let t = 0; t < extra; t++) idx.push(prot[(rnd() * prot.length) | 0]);
    }
    const n = idx.length;
    const sL = new Float32Array(n), sA = new Float32Array(n), sB = new Float32Array(n);
    for (let t = 0; t < n; t++) { const i = idx[t]; sL[t] = L[i]; sA[t] = A[i]; sB[t] = B[i]; }

    let cL = [], cA = [], cB = [];
    const d2 = new Float32Array(n).fill(Infinity);
    let first = (rnd() * n) | 0;
    cL.push(sL[first]); cA.push(sA[first]); cB.push(sB[first]);
    for (let c = 1; c < k; c++) {
      let sum = 0;
      for (let t = 0; t < n; t++) {
        const dl = sL[t] - cL[c - 1], da = sA[t] - cA[c - 1], db = sB[t] - cB[c - 1];
        const d = dl * dl + da * da + db * db;
        if (d < d2[t]) d2[t] = d;
        sum += d2[t];
      }
      let r = rnd() * sum, pick = n - 1;
      for (let t = 0; t < n; t++) { r -= d2[t]; if (r <= 0) { pick = t; break; } }
      cL.push(sL[pick]); cA.push(sA[pick]); cB.push(sB[pick]);
    }
    const asg = new Uint8Array(n);
    let cnt = [];
    const lloyd = (iters) => {
      for (let it = 0; it < iters; it++) {
        const K = cL.length;
        const aL = new Float64Array(K), aA = new Float64Array(K), aB = new Float64Array(K);
        cnt = new Array(K).fill(0);
        for (let t = 0; t < n; t++) {
          let best = 0, bd = Infinity;
          for (let c = 0; c < K; c++) {
            const dl = sL[t] - cL[c], da = sA[t] - cA[c], db = sB[t] - cB[c];
            const d = dl * dl + da * da + db * db;
            if (d < bd) { bd = d; best = c; }
          }
          asg[t] = best; d2[t] = bd;
          aL[best] += sL[t]; aA[best] += sA[t]; aB[best] += sB[t]; cnt[best]++;
        }
        let shift = 0;
        for (let c = 0; c < K; c++) {
          if (!cnt[c]) continue;
          const nl = aL[c] / cnt[c], na = aA[c] / cnt[c], nb = aB[c] / cnt[c];
          shift += Math.abs(nl - cL[c]) + Math.abs(na - cA[c]) + Math.abs(nb - cB[c]);
          cL[c] = nl; cA[c] = na; cB[c] = nb;
        }
        // quita grupos vacíos
        for (let c = K - 1; c >= 0; c--) if (!cnt[c]) { cL.splice(c, 1); cA.splice(c, 1); cB.splice(c, 1); cnt.splice(c, 1); }
        if (onIter) onIter(Math.min(1, it / iters));
        if (shift / K < 0.02) break;
      }
    };
    lloyd(30);

    const DUP = dup || 5.5, RESID = 12, SUPPORT = Math.max(6, n * 0.0004);
    let merged = 0, added = 0;
    for (let round = 0; round < 3; round++) {
      // 1) unir tonos casi iguales
      let changed = true;
      while (changed && cL.length > 2) {
        changed = false;
        let bi = -1, bj = -1, bd = DUP;
        for (let i = 0; i < cL.length; i++) for (let j = i + 1; j < cL.length; j++) {
          const d = de2000(cL[i], cA[i], cB[i], cL[j], cA[j], cB[j]);
          if (d < bd) { bd = d; bi = i; bj = j; }
        }
        if (bi >= 0) {
          const wi = cnt[bi] || 1, wj = cnt[bj] || 1, ws = wi + wj;
          cL[bi] = (cL[bi] * wi + cL[bj] * wj) / ws; cA[bi] = (cA[bi] * wi + cA[bj] * wj) / ws; cB[bi] = (cB[bi] * wi + cB[bj] * wj) / ws;
          cnt[bi] = ws;
          cL.splice(bj, 1); cA.splice(bj, 1); cB.splice(bj, 1); cnt.splice(bj, 1);
          merged++; changed = true;
        }
      }
      if (cL.length >= k) break;
      // 2) rellenar huecos con colores distintos y con suficiente presencia
      lloyd(3);
      const order = Array.from({ length: n }, (_, t) => t).sort((a, b) => d2[b] - d2[a]);
      let free = k - cL.length, tried = 0;
      for (let oi = 0; oi < order.length && free > 0 && tried < 400; oi++) {
        const t = order[oi];
        if (d2[t] < RESID * RESID) break;
        tried++;
        let sup = 0;
        for (let u = 0; u < n && sup < SUPPORT; u++) {
          const dl = sL[u] - sL[t], da = sA[u] - sA[t], db = sB[u] - sB[t];
          if (dl * dl + da * da + db * db < 36) sup++;
        }
        if (sup < SUPPORT) continue;
        cL.push(sL[t]); cA.push(sA[t]); cB.push(sB[t]); cnt.push(sup);
        // este punto y sus vecinos ya quedan representados
        for (let u = 0; u < n; u++) {
          const dl = sL[u] - sL[t], da = sA[u] - sA[t], db = sB[u] - sB[t];
          const d = dl * dl + da * da + db * db;
          if (d < d2[u]) d2[u] = d;
        }
        free--; added++;
      }
      if (!added) break;
      lloyd(8);
    }
    return { cL: Float32Array.from(cL), cA: Float32Array.from(cA), cB: Float32Array.from(cB), k: cL.length, merged, added };
  }

  // Cada línea o brillo detectado toma UN color: el de la paleta más cercano a su color real
  // (medido en su núcleo: la mitad más oscura de la línea, o la más clara del brillo).
  function colorDetails(lab, det, w, h, Lr, Ar, Br, pal) {
    const N = w * h, seen = new Uint8Array(N), st = new Int32Array(N), comp = new Int32Array(N);
    const K = pal.L.length;
    for (let s = 0; s < N; s++) {
      if (!det[s] || seen[s]) continue;
      const v = det[s];
      let sp = 0, cn = 0;
      st[sp++] = s; seen[s] = 1;
      while (sp) {
        const p = st[--sp]; comp[cn++] = p;
        const x = p % w;
        if (x > 0 && !seen[p - 1] && det[p - 1] === v) { seen[p - 1] = 1; st[sp++] = p - 1; }
        if (x < w - 1 && !seen[p + 1] && det[p + 1] === v) { seen[p + 1] = 1; st[sp++] = p + 1; }
        if (p >= w && !seen[p - w] && det[p - w] === v) { seen[p - w] = 1; st[sp++] = p - w; }
        if (p < N - w && !seen[p + w] && det[p + w] === v) { seen[p + w] = 1; st[sp++] = p + w; }
      }
      const ls = new Float32Array(cn);
      for (let t = 0; t < cn; t++) ls[t] = Lr[comp[t]];
      const sorted = ls.slice().sort();
      // Color de la tinta: el cuarto más oscuro de una línea (o más claro de un brillo). Con la mitad,
      // los píxeles del borde mezclados con el fondo aclaraban la media y una línea negra salía café.
      const q = v === 1 ? sorted[cn >> 2] : sorted[cn - 1 - (cn >> 2)];
      let mL = 0, mA = 0, mB = 0, c = 0;
      for (let t = 0; t < cn; t++) {
        const p = comp[t];
        if (v === 1 ? Lr[p] <= q : Lr[p] >= q) { mL += Lr[p]; mA += Ar[p]; mB += Br[p]; c++; }
      }
      mL /= c; mA /= c; mB /= c;
      let best = 0, bd = Infinity;
      for (let q = 0; q < K; q++) {
        const d = de2000(mL, mA, mB, pal.L[q], pal.A[q], pal.B[q]);
        if (d < bd) { bd = d; best = q; }
      }
      // Solo el núcleo de la línea lleva la tinta: el halo borroso (más claro que la mitad entre
      // tinta y fondo) vuelve a ser zona normal; si no, todas las líneas salen más gruesas.
      const lo = sorted[cn >> 3], hi = sorted[cn - 1 - (cn >> 3)];
      const thr = hi - lo > 15 ? (lo + hi) / 2 : (v === 1 ? Infinity : -Infinity);
      for (let t = 0; t < cn; t++) {
        const p = comp[t];
        if (v === 1 ? Lr[p] <= thr : Lr[p] >= thr) lab[p] = best; else det[p] = 0;
      }
    }
  }

  // Engrosa las partes de líneas y brillos más finas que el mínimo pintable (medido en el lienzo).
  function thickenDetails(lab, det, w, h, minWpx) {
    const N = w * h;
    const grow = Math.ceil((minWpx - 1) / 2);
    if (grow <= 0) return det;
    const e = Math.max(1, Math.floor((Math.ceil(minWpx) - 1) / 2));
    const op = binMorph(binMorph(det, w, h, e, false), w, h, e, true);
    const out = det.slice();
    const dist = new Uint8Array(N).fill(255), q = new Int32Array(N);
    let qh = 0, qt = 0;
    for (let p = 0; p < N; p++) if (det[p] && !op[p]) { dist[p] = 0; q[qt++] = p; }
    while (qh < qt) {
      const p = q[qh++];
      const d = dist[p];
      if (d >= grow) continue;
      const x = p % w;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < N - w ? p + w : -1];
      for (const r of nb) {
        if (r < 0 || det[r] || dist[r] <= d + 1) continue;
        dist[r] = d + 1; lab[r] = lab[p]; out[r] = det[p]; q[qt++] = r;
      }
    }
    return out;
  }

  /* ---------- C) caras ----------
   * Cada cara llega como caja (y, si el detector los dio, 6 puntos: ojos, nariz, boca y orejas) en
   * píxeles de trabajo. Se marca 1 = cara (elipse algo más alta que la caja, para incluir la frente)
   * y 2 = rasgos: ojos con sus cejas, nariz y boca.
   */
  function faceMask(faces, w, h) {
    const fm = new Uint8Array(w * h);
    const ell = (cx, cy, rx, ry, v) => {
      if (rx < 0.5 || ry < 0.5) return;
      const x0 = Math.max(0, Math.floor(cx - rx)), x1 = Math.min(w - 1, Math.ceil(cx + rx));
      const y0 = Math.max(0, Math.floor(cy - ry)), y1 = Math.min(h - 1, Math.ceil(cy + ry));
      for (let y = y0; y <= y1; y++) {
        const dy = (y + 0.5 - cy) / ry;
        for (let x = x0; x <= x1; x++) {
          const dx = (x + 0.5 - cx) / rx;
          if (dx * dx + dy * dy <= 1 && fm[y * w + x] < v) fm[y * w + x] = v;
        }
      }
    };
    // Polígono convexo agrandado desde su centro (factor g) y un margen fijo (px).
    const poly = (P, v, g, pad) => {
      if (!P || P.length < 3) return;
      let cx = 0, cy = 0;
      for (const q of P) { cx += q[0]; cy += q[1]; }
      cx /= P.length; cy /= P.length;
      const Q = P.map(([x, y]) => { const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy) || 1; const k = (d * g + pad) / d; return [cx + dx * k, cy + dy * k]; });
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [x, y] of Q) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      x0 = Math.max(0, Math.floor(x0)); x1 = Math.min(w - 1, Math.ceil(x1)); y0 = Math.max(0, Math.floor(y0)); y1 = Math.min(h - 1, Math.ceil(y1));
      // La envolvente sale en un sentido fijo: el punto está dentro si queda del mismo lado de todas las aristas.
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5;
        let pos = 0, neg = 0;
        for (let i = 0; i < Q.length; i++) {
          const a = Q[i], b = Q[(i + 1) % Q.length];
          const c = (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
          if (c > 0) pos++; else if (c < 0) neg++;
          if (pos && neg) break;
        }
        if (!(pos && neg) && fm[y * w + x] < v) fm[y * w + x] = v;
      }
    };
    let n = 0;
    for (const f of faces) {
      if (!(f.w > 2 && f.h > 2)) continue;
      n++;
      if (f.lm && f.lm.oval) {
        // Malla de la cara: rasgos exactos (con un pequeño margen para sombras y pestañas).
        const lm = f.lm;
        const eyeW = Math.max(2, ...[lm.eyeR, lm.eyeL].map((P) => P ? Math.max(...P.map((q) => q[0])) - Math.min(...P.map((q) => q[0])) : 0));
        poly(lm.oval, 1, 1.06, 0);
        for (const k of ['eyeR', 'eyeL']) poly(lm[k], 2, 1.25, eyeW * 0.08);
        for (const k of ['browR', 'browL']) poly(lm[k], 2, 1.1, eyeW * 0.06);
        poly(lm.nose, 2, 1.05, eyeW * 0.05);
        poly(lm.lips, 2, 1.1, eyeW * 0.06);
        continue;
      }
      const cx = f.x + f.w / 2;
      ell(cx, f.y + f.h * 0.42, f.w * 0.62, f.h * 0.72, 1);
      // Puntos del detector o, si la caja la dibujó la persona, proporciones típicas de una cara.
      const kp = f.kp && f.kp.length >= 4 ? f.kp : [
        [f.x + f.w * 0.32, f.y + f.h * 0.4], [f.x + f.w * 0.68, f.y + f.h * 0.4],
        [f.x + f.w * 0.5, f.y + f.h * 0.6], [f.x + f.w * 0.5, f.y + f.h * 0.78]];
      const eyeD = Math.max(f.w * 0.25, Math.hypot(kp[1][0] - kp[0][0], kp[1][1] - kp[0][1]));
      for (const e of [kp[0], kp[1]]) {
        ell(e[0], e[1], eyeD * 0.36, eyeD * 0.2, 2);                  // ojo
        ell(e[0], e[1] - eyeD * 0.28, eyeD * 0.42, eyeD * 0.16, 2);   // ceja
      }
      ell(kp[2][0], kp[2][1] - eyeD * 0.12, eyeD * 0.3, eyeD * 0.36, 2); // nariz
      ell(kp[3][0], kp[3][1], eyeD * 0.55, eyeD * 0.24, 2);             // boca
    }
    return n ? fm : null;
  }

  function processImageV2(m) {
    const t0 = performance.now();
    const { w, h, params } = m;
    const N = w * h;
    const rgba = m.rgba;
    const brush = m.mask || null;
    const scale = Math.max(w, h) / 1600;
    const areaScale = scale * scale;
    const rnd = mulberry32(20261208);
    const tmp = [0, 0, 0];

    progress('Analizando la imagen', 0.02);
    const rgb0 = new Uint8ClampedArray(N * 3);
    for (let p = 0, q = 0; p < N; p++, q += 3) { rgb0[q] = rgba[p * 4]; rgb0[q + 1] = rgba[p * 4 + 1]; rgb0[q + 2] = rgba[p * 4 + 2]; }
    const info = analyzeImage(rgb0, w, h);
    const fm = m.faces && m.faces.length ? faceMask(m.faces, w, h) : null;

    // Máscara de líneas y brillos (sobre la imagen original, antes de suavizar).
    progress('Buscando líneas y detalles', 0.06);
    const D = detailMask(rgb0, w, h, info.sigma, params.detail, areaScale);
    let det = D.mask;
    // En las caras se buscan líneas con la sensibilidad más alta (pestañas, comisuras, aletas de la nariz).
    if (fm) {
      let added = 0;
      for (const f of m.faces) {
        const x0 = Math.max(0, Math.floor(f.x - f.w * 0.15)), y0 = Math.max(0, Math.floor(f.y - f.h * 0.35));
        const x1 = Math.min(w, Math.ceil(f.x + f.w * 1.15)), y1 = Math.min(h, Math.ceil(f.y + f.h * 1.2));
        const cw = x1 - x0, ch = y1 - y0;
        if (cw < 16 || ch < 16) continue;
        const crop = new Uint8ClampedArray(cw * ch * 3);
        for (let y = 0; y < ch; y++) crop.set(rgb0.subarray(((y0 + y) * w + x0) * 3, ((y0 + y) * w + x1) * 3), y * cw * 3);
        const Df = detailMask(crop, cw, ch, info.sigma, 2, areaScale * 0.5);
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
          const q = (y0 + y) * w + x0 + x, v = Df.mask[y * cw + x];
          if (v && !det[q] && fm[q] === 2) { det[q] = v; added++; }
        }
      }
      if (added) D.frac += added / N;
    }

    // Máscara para el suavizado: 1 = pincel del usuario, 2 = línea/brillo.
    let smask = null;
    if (brush || D.frac > 0 || fm) {
      smask = new Uint8Array(N);
      for (let p = 0; p < N; p++) smask[p] = det[p] || (fm && fm[p] === 2) ? 2 : (brush && brush[p]) || (fm && fm[p]) ? 1 : 0;
    }

    // a) Suavizado adaptativo
    const SM = smoothConfig(params.smooth === undefined ? 'auto' : params.smooth, info.sigma, params.autoBias, info.type);
    let rgb = rgb0;
    if (SM.cfg && params.denoise === 'nlm') {
      // Non-Local Means + una pasada bilateral (como el script de referencia).
      rgb = nlmeans(rgb, w, h, params.nlmH || 7, Math.max(1, Math.round(2 * scale / 1.5)), Math.round(3 * scale), smask, [1, 0.65, 0.12],
        (f) => progress('Suavizando el grano', 0.1 + 0.2 * f));
      const rad = Math.max(2, Math.round(SM.cfg.r * scale));
      rgb = bilateral(rgb, w, h, rad, SM.cfg.s * scale, SM.cfg.c, smask, [1, 0.65, 0.12], (f) => progress('Suavizando el grano', 0.3 + 0.06 * f));
    } else if (SM.cfg) {
      const rad = Math.max(2, Math.round(SM.cfg.r * scale));
      for (let pass = 0; pass < SM.cfg.passes; pass++) {
        rgb = bilateral(rgb, w, h, rad, SM.cfg.s * scale, SM.cfg.c, smask, [1, 0.65, 0.12], (f) =>
          progress('Suavizando el grano', 0.1 + 0.26 * (pass + f) / SM.cfg.passes));
      }
    }

    // b) LAB y paleta
    progress('Buscando los colores', 0.38);
    const L = new Float32Array(N), A = new Float32Array(N), B = new Float32Array(N);
    for (let p = 0, q = 0; p < N; p++, q += 3) { rgbToLab(rgb[q], rgb[q + 1], rgb[q + 2], tmp); L[p] = tmp[0]; A[p] = tmp[1]; B[p] = tmp[2]; }
    let gdet = det;
    if (fm) { gdet = new Uint8Array(N); for (let p = 0; p < N; p++) gdet[p] = det[p] || fm[p] === 2 ? 1 : 0; }
    const flatFrac = params.gradients === false ? 0 : smoothGradients(L, A, B, w, h, gdet, scale);
    const kReq = Math.max(2, Math.min(64, params.k | 0));
    let wmask = null;
    if (brush || D.frac > 0) { wmask = new Uint8Array(N); for (let p = 0; p < N; p++) wmask[p] = det[p] || (brush && brush[p]) ? 1 : 0; }
    // Colores reservados para la piel y sus sombras: una paleta aparte con los píxeles de las caras.
    let fPix = 0;
    if (fm) for (let p = 0; p < N; p++) if (fm[p]) fPix++;
    const kFace = fPix > 400 ? Math.max(3, Math.min(10, Math.round(kReq * 0.18))) : 0;
    // Sujeto principal (persona, animal, objeto) que separó la IA, si ocupa una parte razonable.
    let subj = m.subject && m.subject.length === N ? m.subject : null, subjPct = 0;
    if (subj) {
      let c = 0;
      for (let p = 0; p < N; p++) c += subj[p];
      subjPct = Math.round((100 * c) / N);
      if (subjPct < 4 || subjPct > 92) { subj = null; subjPct = 0; }
    }
    const km = kmeansV2(L, A, B, N, kReq - kFace, wmask, rnd, (f) => progress('Buscando los colores', 0.4 + (kFace ? 0.12 : 0.16) * f), params.dup, subj);
    let skinColors = 0;
    if (kFace) {
      const fL = new Float32Array(fPix), fA = new Float32Array(fPix), fB = new Float32Array(fPix);
      let fwm = null;
      if (wmask) fwm = new Uint8Array(fPix);
      for (let p = 0, t = 0; p < N; p++) if (fm[p]) { fL[t] = L[p]; fA[t] = A[p]; fB[t] = B[p]; if (fwm) fwm[t] = wmask[p] || fm[p] === 2 ? 1 : 0; t++; }
      const kf = kmeansV2(fL, fA, fB, fPix, kFace, fwm, rnd, (f) => progress('Buscando los colores de la piel', 0.52 + 0.04 * f));
      const gL = Array.from(km.cL), gA = Array.from(km.cA), gB = Array.from(km.cB), nG = gL.length;
      for (let c = 0; c < kf.k; c++) {
        let near = false;
        for (let j = 0; j < nG; j++) if (de2000(kf.cL[c], kf.cA[c], kf.cB[c], gL[j], gA[j], gB[j]) < 3) { near = true; break; }
        if (near || gL.length >= 64) continue;
        gL.push(kf.cL[c]); gA.push(kf.cA[c]); gB.push(kf.cB[c]);
        skinColors++;
      }
      km.cL = Float32Array.from(gL); km.cA = Float32Array.from(gA); km.cB = Float32Array.from(gB);
      km.k = gL.length;
    }
    const k = km.k;

    progress('Asignando colores', 0.58);
    let lab = new Uint8Array(N);
    for (let p = 0; p < N; p++) {
      let best = 0, bd = Infinity;
      const l = L[p], a = A[p], b = B[p];
      for (let c = 0; c < k; c++) {
        const dl = l - km.cL[c], da = a - km.cA[c], db = b - km.cB[c];
        const d = dl * dl + da * da + db * db;
        if (d < bd) { bd = d; best = c; }
      }
      lab[p] = best;
    }
    // c) claro → oscuro
    let ord = Array.from({ length: k }, (_, i) => i).sort((a, b) => km.cL[b] - km.cL[a]);
    let remap = new Uint8Array(k);
    ord.forEach((c, i) => { remap[c] = i; });
    for (let p = 0; p < N; p++) lab[p] = remap[lab[p]];
    const pal = { L: ord.map((c) => km.cL[c]), A: ord.map((c) => km.cA[c]), B: ord.map((c) => km.cB[c]) };

    // Color de cada línea/brillo: el de la paleta más cercano a su color real.
    if (D.frac > 0) {
      const Lr = new Float32Array(N), Ar = new Float32Array(N), Br = new Float32Array(N);
      for (let p = 0, q = 0; p < N; p++, q += 3) { if (!det[p]) continue; rgbToLab(rgb0[q], rgb0[q + 1], rgb0[q + 2], tmp); Lr[p] = tmp[0]; Ar[p] = tmp[1]; Br[p] = tmp[2]; }
      colorDetails(lab, det, w, h, Lr, Ar, Br, pal);
      if (gdet !== det) for (let p = 0; p < N; p++) gdet[p] = det[p] || fm[p] === 2 ? 1 : 0;
    }

    // d) Filtro de moda (no toca líneas ni brillos)
    const CL = params.cleanCfg || [[0, 0], [1, 2], [2, 1], [2, 2]][params.clean | 0];
    for (let it = 0; it < CL[1]; it++) {
      progress('Quitando puntitos sueltos', 0.62 + 0.04 * it);
      lab = modeFilter(lab, w, h, k, CL[0], gdet);
    }

    // Ancho mínimo pintable de líneas, medido en el lienzo real.
    const mmPerPx = params.mmPerPx || 0.3;
    const minWpx = (params.minLineMm === undefined ? 0.4 : params.minLineMm) / mmPerPx;
    if (D.frac > 0) det = thickenDetails(lab, det, w, h, minWpx);

    // e) Fusión de zonas pequeñas, sin tocar líneas ni brillos y repartiendo píxel a píxel.
    progress('Uniendo zonas pequeñas', 0.72);
    const mopt = {
      minArea: Math.max(1, params.minArea * areaScale), protFactor: 0.45, mask: brush, pin: det, reshape: true,
      keepDetails: !!params.keepDetails, keepAbs: 12 * areaScale, contrast: 30, contrastProt: 22,
      // En fotos, los detalles muy pequeños y de poco contraste (textura de piel, pelo) sí pueden unirse.
      pinMin: info.type === 'foto' ? params.minArea * areaScale * [1, 0.7, 0.35][params.detail === undefined ? 1 : params.detail] : 0,
      pinContrast: [38, 32, 26][params.detail === undefined ? 1 : params.detail],
      face: fm, faceFactor: 0.45, featFactor: 0.22,
      subject: subj, subjFactor: params.subjFactor || 0.8, bgFactor: params.bgFactor || 1.5,
    };
    const cc = components(lab, w, h);
    const initialZones = cc.n;
    const m1 = mergeSmall(cc, w, h, pal, mopt);
    lab = m1.lab;

    progress('Uniendo tiras demasiado finas', 0.8);
    const cc2 = components(lab, w, h);
    const d2m = distanceMap(cc2.reg, w, h);
    const rmax = new Float32Array(cc2.n);
    for (let p = 0; p < N; p++) { const r = cc2.reg[p]; if (d2m[p] > rmax[r]) rmax[r] = d2m[p]; }
    const force = new Uint8Array(cc2.n);
    const thinR = 1.01 * scale, thinMaxArea = params.minArea * areaScale * 10;
    for (let r = 0; r < cc2.n; r++) if (rmax[r] <= thinR && cc2.sizes[r] < thinMaxArea) force[r] = 1;
    const m2 = mergeSmall(cc2, w, h, pal, Object.assign({}, mopt, { force }));
    lab = m2.lab;
    const cc3 = components(lab, w, h);
    const reg = cc3.reg, nReg = cc3.n;
    let pinnedZones = 0;
    if (D.frac > 0) {
      const pc = new Int32Array(nReg);
      for (let p = 0; p < N; p++) if (det[p]) pc[reg[p]]++;
      for (let r = 0; r < nReg; r++) if (pc[r] * 2 >= cc3.sizes[r]) pinnedZones++;
    }

    return finishV2({ m, t0, w, h, N, rgb, lab, reg, nReg, k, initialZones,
      kept: m1.kept + m2.kept, extra: {
        engine: 'v2', noise: Math.round(info.sigma * 10) / 10, imageType: info.type, smoothing: SM.name,
        detailPct: Math.round(D.frac * 1000) / 10, paletteMerged: km.merged, paletteAdded: km.added, colorsRequested: kReq,
        minLinePx: Math.round(minWpx * 10) / 10, pinnedZones, gradientPct: Math.round(flatFrac * 100),
        faces: fm ? m.faces.length : 0, skinColors, subjectPct: subjPct,
      } });
  }

  // Paleta final, punto interior de cada zona, ajuste de números y envío del resultado.
  function finishV2(o) {
    const { m, w, h, N, rgb, lab, reg, nReg, k } = o;
    const tmp = [0, 0, 0];
    progress('Ordenando la paleta', 0.86);
    const sumR = new Float64Array(k), sumG = new Float64Array(k), sumB = new Float64Array(k), cnt = new Float64Array(k);
    for (let p = 0, q = 0; p < N; p++, q += 3) { const c = lab[p]; sumR[c] += rgb[q]; sumG[c] += rgb[q + 1]; sumB[c] += rgb[q + 2]; cnt[c]++; }
    const used = [];
    for (let c = 0; c < k; c++) if (cnt[c] > 0) {
      const r = Math.round(sumR[c] / cnt[c]), g = Math.round(sumG[c] / cnt[c]), b = Math.round(sumB[c] / cnt[c]);
      rgbToLab(r, g, b, tmp);
      used.push({ old: c, rgb: [r, g, b], lab: [tmp[0], tmp[1], tmp[2]], pixels: cnt[c] });
    }
    used.sort((a, b) => b.lab[0] - a.lab[0]);
    const remap = new Uint8Array(k);
    used.forEach((u, i) => { remap[u.old] = i; });
    for (let p = 0; p < N; p++) lab[p] = remap[lab[p]];

    progress('Buscando dónde va cada número', 0.88);
    const R0 = regionInfo(reg, w, h, nReg, lab, m.params.maxEmPx || 12);
    const zonesPerColor = new Int32Array(used.length);
    for (let r = 0; r < nReg; r++) zonesPerColor[R0.label[r]]++;
    const palette = used.map((u, i) => ({ rgb: u.rgb, lab: u.lab, pixels: u.pixels, zones: zonesPerColor[i] }));
    const geo = traceGeometry(reg, w, h, nReg, 0.55);
    // Capa base para pintar por capas: la misma paleta, solo las formas grandes.
    progress('Preparando la capa base', 0.93);
    const B = baseLayer(lab, reg, nReg, w, h, used, m.params);
    progress('Listo', 1);
    const transfer = [R0.x.buffer, R0.y.buffer, R0.r.buffer, R0.label.buffer, R0.size.buffer, R0.fit.buffer, ...geoTransfer(geo)];
    transfer.push(B.regions.x.buffer, B.regions.y.buffer, B.regions.r.buffer, B.regions.label.buffer, B.regions.size.buffer, B.regions.fit.buffer, B.detail.buffer, ...geoTransfer(B.geo));
    post({
      type: 'result', id: m.id, w, h, palette,
      regions: R0, geo, base: B,
      stats: Object.assign({ initialZones: o.initialZones, zones: nReg, keptDetails: o.kept, ms: Math.round(performance.now() - o.t0) }, o.extra),
    }, transfer);
  }

  // Punto interior (el más alejado del borde), color, tamaño y ajuste del número de cada zona.
  function regionInfo(reg, w, h, nReg, lab, maxEm) {
    const N = w * h;
    const dist = distanceMap(reg, w, h);
    const rx = new Float32Array(nReg), ry = new Float32Array(nReg), rr = new Float32Array(nReg).fill(-1);
    const rl = new Uint8Array(nReg), rs = new Int32Array(nReg);
    for (let p = 0; p < N; p++) {
      const r = reg[p];
      rs[r]++;
      if (dist[p] > rr[r]) { rr[r] = dist[p]; rx[r] = (p % w) + 0.5; ry[r] = ((p / w) | 0) + 0.5; rl[r] = lab[p]; }
    }
    const fit = boxFit(reg, w, h, dist, nReg, rx, ry, rr, rl, maxEm);
    return { x: rx, y: ry, r: rr, fit, label: rl, size: rs, n: nReg };
  }

  /* Capa 1 (base): las zonas pequeñas se funden con sus vecinas hasta quedar solo las formas
   * grandes, con los mismos colores. Capa 2 (detalles): las zonas de la plantilla completa cuyo
   * color no coincide con la base que queda debajo; son las únicas que hay que pintar encima. */
  function baseLayer(lab, reg, nReg, w, h, used, params) {
    const N = w * h, K = used.length;
    const scale = Math.max(w, h) / 1600, areaScale = scale * scale;
    const pal = { L: used.map((u) => u.lab[0]), A: used.map((u) => u.lab[1]), B: used.map((u) => u.lab[2]) };
    let bl = modeFilter(lab, w, h, K, Math.max(2, Math.round(2 * scale)), null);
    const minA = Math.max(250, (params.minArea || 25) * 10) * areaScale;
    const opt = { minArea: minA, protFactor: 1, mask: null, pin: null, reshape: true, keepDetails: false, keepAbs: 0, contrast: 999, contrastProt: 999 };
    bl = mergeSmall(components(bl, w, h), w, h, pal, opt).lab;
    // Tiras finas que quedaron (menos de ~3 mm de ancho en un lienzo típico).
    const cc2 = components(bl, w, h);
    const d2 = distanceMap(cc2.reg, w, h), rmax = new Float32Array(cc2.n);
    for (let p = 0; p < N; p++) { const r = cc2.reg[p]; if (d2[p] > rmax[r]) rmax[r] = d2[p]; }
    const force = new Uint8Array(cc2.n);
    for (let r = 0; r < cc2.n; r++) if (rmax[r] <= 2.5 * scale && cc2.sizes[r] < minA * 10) force[r] = 1;
    bl = mergeSmall(cc2, w, h, pal, Object.assign({}, opt, { force })).lab;
    const cc3 = components(bl, w, h);
    const info = regionInfo(cc3.reg, w, h, cc3.n, bl, params.maxEmPx || 12);
    const geo = traceGeometry(cc3.reg, w, h, cc3.n, 0.55);
    const diffPx = new Int32Array(nReg), size = new Int32Array(nReg);
    for (let p = 0; p < N; p++) { const r = reg[p]; size[r]++; if (bl[p] !== lab[p]) diffPx[r]++; }
    const detail = new Uint8Array(nReg);
    let nd = 0;
    for (let r = 0; r < nReg; r++) if (diffPx[r] * 2 > size[r]) { detail[r] = 1; nd++; }
    return { regions: info, geo, detail, detailZones: nd };
  }

  /* ---------- E) contornos vectoriales ----------
   * Cada borde compartido entre dos zonas se recorre una sola vez sobre la retícula de esquinas
   * de píxel, se pasa a los puntos medios de cada arista (eso ya quita los escalones de 1 px),
   * se simplifica (Douglas-Peucker) y se dibuja como curva cuadrática que pasa por los puntos
   * medios de los segmentos. Como las dos zonas vecinas usan exactamente la misma curva,
   * no quedan huecos ni bordes dobles. Los extremos (donde se juntan 3 o más zonas) quedan fijos. */
  function traceGeometry(reg, w, h, nReg, tol) {
    const W1 = w + 1;
    const hE = new Uint8Array((h + 1) * w), vE = new Uint8Array(h * W1);
    let nEdges = 0;
    for (let y = 0; y <= h; y++) {
      for (let x = 0; x < w; x++) {
        const a = y > 0 ? reg[(y - 1) * w + x] : -1, b = y < h ? reg[y * w + x] : -1;
        if (a !== b) { hE[y * w + x] = 1; nEdges++; }
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x <= w; x++) {
        const a = x > 0 ? reg[y * w + x - 1] : -1, b = x < w ? reg[y * w + x] : -1;
        if (a !== b) { vE[y * W1 + x] = 1; nEdges++; }
      }
    }
    const px = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? -1 : reg[y * w + x]);
    // Arista que sale del vértice (x,y) en la dirección d (0 der, 1 abajo, 2 izq, 3 arriba): [arreglo, índice] o null.
    const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
    const edgeArr = (x, y, d) => (d === 0 ? (x < w ? hE : null) : d === 2 ? (x > 0 ? hE : null) : d === 1 ? (y < h ? vE : null) : (y > 0 ? vE : null));
    const edgeIdx = (x, y, d) => (d === 0 ? y * w + x : d === 2 ? y * w + x - 1 : d === 1 ? y * W1 + x : (y - 1) * W1 + x);
    const deg = (x, y) => {
      let n = 0;
      for (let d = 0; d < 4; d++) { const A = edgeArr(x, y, d); if (A && A[edgeIdx(x, y, d)]) n++; }
      return n;
    };
    const isNode = (x, y) => {
      const n = deg(x, y);
      return n >= 3 || ((x === 0 || x === w) && (y === 0 || y === h) && n > 0);
    };
    const sides = (x, y, d) => (d === 0 ? [px(x, y - 1), px(x, y)] : d === 1 ? [px(x, y), px(x - 1, y)]
      : d === 2 ? [px(x - 1, y), px(x - 1, y - 1)] : [px(x - 1, y - 1), px(x, y - 1)]);

    // Puntos crudos (puntos medios de aristas) de la cadena actual.
    const raw = new Float32Array((nEdges + 8) * 2);
    let outPts = new Float32Array(Math.max(1024, nEdges));
    let nOut = 0;
    const cs = [], cn = [], cl = [], cr = [], cc = [], ca = [], cb = [];
    const keep = new Uint8Array(nEdges + 8);
    const stack = new Int32Array((nEdges + 8) * 2);
    const tol2 = tol * tol;

    function dp(first, last) {
      // Douglas-Peucker iterativo sobre raw[first..last]
      let sp = 0;
      stack[sp++] = first; stack[sp++] = last;
      keep[first] = 1; keep[last] = 1;
      while (sp > 0) {
        const b = stack[--sp], a = stack[--sp];
        const ax = raw[a * 2], ay = raw[a * 2 + 1], bx = raw[b * 2], by = raw[b * 2 + 1];
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        let best = -1, bd = tol2;
        for (let i = a + 1; i < b; i++) {
          const qx = raw[i * 2] - ax, qy = raw[i * 2 + 1] - ay;
          let d2;
          if (L2 === 0) d2 = qx * qx + qy * qy;
          else { const c = qx * dy - qy * dx; d2 = (c * c) / L2; }
          if (d2 > bd) { bd = d2; best = i; }
        }
        if (best >= 0) {
          keep[best] = 1;
          stack[sp++] = a; stack[sp++] = best;
          stack[sp++] = best; stack[sp++] = b;
        }
      }
    }
    function emit(n, closed, left, right, va, vb) {
      for (let i = 0; i < n; i++) keep[i] = 0;
      if (closed) {
        // Lazo sin nudos: se parte en el punto más lejano al primero.
        let far = 0, fd = -1;
        for (let i = 1; i < n; i++) { const dx = raw[i * 2] - raw[0], dy = raw[i * 2 + 1] - raw[1]; const d = dx * dx + dy * dy; if (d > fd) { fd = d; far = i; } }
        raw[n * 2] = raw[0]; raw[n * 2 + 1] = raw[1];
        dp(0, far); dp(far, n);
        keep[n] = 0;
      } else dp(0, n - 1);
      let cnt = 0;
      for (let i = 0; i < n; i++) if (keep[i]) cnt++;
      if (closed && cnt < 3) { for (let i = 0; i < n && cnt < 3; i++) if (!keep[i]) { keep[i] = 1; cnt++; } }
      // Los tramos rectos largos se parten cada ~2,5 px: así la curva final solo redondea ~1 px
      // alrededor de cada esquina (sin esto, un rectángulo sin vecinos acabaría como una elipse).
      const kx = [], ky = [];
      for (let i = 0; i < n; i++) if (keep[i]) { kx.push(raw[i * 2]); ky.push(raw[i * 2 + 1]); }
      const dx_ = [], dy_ = [];
      const segs = closed ? kx.length : kx.length - 1;
      for (let i = 0; i < kx.length; i++) {
        dx_.push(kx[i]); dy_.push(ky[i]);
        if (i >= segs) continue;
        const j = (i + 1) % kx.length, len = Math.hypot(kx[j] - kx[i], ky[j] - ky[i]);
        const parts = Math.ceil(len / 2.5);
        for (let t = 1; t < parts; t++) { dx_.push(kx[i] + ((kx[j] - kx[i]) * t) / parts); dy_.push(ky[i] + ((ky[j] - ky[i]) * t) / parts); }
      }
      cnt = dx_.length;
      if ((nOut + cnt) * 2 > outPts.length) { const t = new Float32Array(Math.max(outPts.length * 2, (nOut + cnt) * 2 + 1024)); t.set(outPts); outPts = t; }
      cs.push(nOut); cn.push(cnt); cl.push(left); cr.push(right); cc.push(closed ? 1 : 0); ca.push(va); cb.push(vb);
      const o0 = nOut;
      for (let i = 0; i < cnt; i++) { outPts[nOut * 2] = dx_[i]; outPts[nOut * 2 + 1] = dy_[i]; nOut++; }
      // Dos pasadas de suavizado (1-2-1) sobre los vértices: quita las ondulaciones de medio píxel.
      // Los extremos de las cadenas abiertas (uniones de 3 o más zonas) no se mueven.
      if (cnt >= 3) {
        const tx = new Float32Array(cnt), ty = new Float32Array(cnt);
        for (let it = 0; it < 2; it++) {
          for (let i = 0; i < cnt; i++) { tx[i] = outPts[(o0 + i) * 2]; ty[i] = outPts[(o0 + i) * 2 + 1]; }
          for (let i = closed ? 0 : 1; i < (closed ? cnt : cnt - 1); i++) {
            const a = (i - 1 + cnt) % cnt, b = (i + 1) % cnt;
            // Se mueve como máximo medio píxel por pasada: las esquinas reales no se redondean de más.
            let mx = 0.25 * (tx[a] + tx[b]) - 0.5 * tx[i], my = 0.25 * (ty[a] + ty[b]) - 0.5 * ty[i];
            const ml = Math.hypot(mx, my);
            if (ml > 0.5) { mx *= 0.5 / ml; my *= 0.5 / ml; }
            outPts[(o0 + i) * 2] = tx[i] + mx;
            outPts[(o0 + i) * 2 + 1] = ty[i] + my;
          }
        }
      }
    }
    // Recorre desde (x,y) en dirección d hasta llegar a un nudo (o volver al inicio en un lazo).
    function walk(x0, y0, d0, closedLoop) {
      const [left, right] = sides(x0, y0, d0);
      let n = 0;
      if (!closedLoop) { raw[0] = x0; raw[1] = y0; n = 1; }
      let x = x0, y = y0, d = d0;
      for (;;) {
        const A = edgeArr(x, y, d);
        A[edgeIdx(x, y, d)] = 2; // visitada
        raw[n * 2] = x + DX[d] * 0.5; raw[n * 2 + 1] = y + DY[d] * 0.5; n++;
        x += DX[d]; y += DY[d];
        if (closedLoop ? (x === x0 && y === y0) : isNode(x, y)) break;
        // Siguiente arista (vértice de grado 2): la que no es la de regreso.
        const back = (d + 2) & 3;
        let nd = -1;
        for (let t = 0; t < 4; t++) {
          if (t === back) continue;
          const B = edgeArr(x, y, t);
          if (B && B[edgeIdx(x, y, t)] === 1) { nd = t; break; }
        }
        if (nd < 0) break;
        d = nd;
      }
      if (!closedLoop) { raw[n * 2] = x; raw[n * 2 + 1] = y; n++; }
      emit(n, closedLoop, left, right, y0 * W1 + x0, y * W1 + x);
    }
    for (let y = 0; y <= h; y++) {
      for (let x = 0; x <= w; x++) {
        if (!isNode(x, y)) continue;
        for (let d = 0; d < 4; d++) {
          const A = edgeArr(x, y, d);
          if (A && A[edgeIdx(x, y, d)] === 1) walk(x, y, d, false);
        }
      }
      if ((y & 255) === 0) progress('Trazando contornos', 0.95 + 0.03 * y / h);
    }
    // Lazos cerrados sin nudos (islas dentro de una sola zona).
    for (let y = 0; y <= h; y++) for (let x = 0; x < w; x++) if (hE[y * w + x] === 1) walk(x, y, 0, true);

    // Anillos de cada zona: cadenas orientadas con la zona a la izquierda, enlazadas por sus extremos.
    const nC = cs.length;
    const refCount = new Int32Array(nReg + 1);
    for (let c = 0; c < nC; c++) { if (cl[c] >= 0) refCount[cl[c]]++; if (cr[c] >= 0) refCount[cr[c]]++; }
    const refStart = new Int32Array(nReg + 1);
    for (let r = 0, s = 0; r < nReg; r++) { refStart[r] = s; s += refCount[r]; refStart[r + 1] = s; }
    const refs = new Int32Array(refStart[nReg]);
    const fillPos = refStart.slice();
    for (let c = 0; c < nC; c++) {
      if (cl[c] >= 0) refs[fillPos[cl[c]]++] = c * 2;      // tal cual
      if (cr[c] >= 0) refs[fillPos[cr[c]]++] = c * 2 + 1;  // al revés
    }
    const ringStart = new Int32Array(nReg + 1);
    const rings = [];
    const used = new Uint8Array(refs.length);
    const startV = (ref) => ((ref & 1) ? cb[ref >> 1] : ca[ref >> 1]);
    const endV = (ref) => ((ref & 1) ? ca[ref >> 1] : cb[ref >> 1]);
    for (let r = 0; r < nReg; r++) {
      ringStart[r] = rings.length;
      const a = refStart[r], b = refStart[r + 1];
      const byStart = new Map();
      for (let i = a; i < b; i++) {
        const ref = refs[i];
        if (cc[ref >> 1]) continue;
        const v = startV(ref);
        const list = byStart.get(v);
        if (list) list.push(i); else byStart.set(v, [i]);
      }
      for (let i = a; i < b; i++) {
        if (used[i]) continue;
        const ref = refs[i];
        used[i] = 1;
        if (cc[ref >> 1]) { rings.push(1, ref); continue; }
        const pos = rings.length;
        rings.push(0, ref);
        let cnt = 1;
        const v0 = startV(ref);
        let v = endV(ref);
        let guard = b - a + 2;
        while (v !== v0 && guard-- > 0) {
          const list = byStart.get(v);
          let nx = -1;
          if (list) for (const j of list) if (!used[j]) { nx = j; break; }
          if (nx < 0) break;
          used[nx] = 1;
          rings.push(refs[nx]); cnt++;
          v = endV(refs[nx]);
        }
        rings[pos] = cnt;
      }
    }
    ringStart[nReg] = rings.length;
    return {
      pts: outPts.slice(0, nOut * 2), cs: Int32Array.from(cs), cn: Int32Array.from(cn), cc: Uint8Array.from(cc),
      cl: Int32Array.from(cl), cr: Int32Array.from(cr),
      ringStart, rings: Int32Array.from(rings), nChains: nC,
    };
  }
  const geoTransfer = (g) => [g.pts.buffer, g.cs.buffer, g.cn.buffer, g.cc.buffer, g.cl.buffer, g.cr.buffer, g.ringStart.buffer, g.rings.buffer];
}
