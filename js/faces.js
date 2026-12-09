/* Canvify — detección de caras en el navegador.
 * Usa MediaPipe Face Detection (BlazeFace de corto alcance, licencia Apache-2.0), servido desde
 * vendor/mediapipe: funciona sin conexión y la foto no sale del dispositivo. Se carga solo cuando
 * hace falta (unos 5 MB comprimidos la primera vez; después queda en la caché de la app).
 *
 * BlazeFace está pensado para caras que ocupan buena parte de la imagen. Para encontrar también
 * caras pequeñas del fondo se busca en la imagen entera y en mosaicos de 2×2 y 3×3 que se solapan,
 * y luego se quitan los duplicados (supresión de no máximos).
 */
(function () {
  const C = (window.Canvify = window.Canvify || {});
  let detPromise = null;

  // Cede el hilo sin setTimeout (que el navegador frena en pestañas en segundo plano).
  const ch = new MessageChannel(), waiting = [];
  ch.port1.onmessage = () => { const r = waiting.shift(); if (r) r(); };
  const yieldNow = () => new Promise((r) => { waiting.push(r); ch.port2.postMessage(0); });

  function base(p) { return new URL(p, document.baseURI).href; }

  function loadDetector() {
    if (!detPromise) {
      detPromise = (async () => {
        const mp = await import(base('vendor/mediapipe/vision_bundle.mjs'));
        const files = await mp.FilesetResolver.forVisionTasks(base('vendor/mediapipe/wasm'));
        const make = (delegate) => mp.FaceDetector.createFromOptions(files, {
          baseOptions: { modelAssetPath: base('vendor/mediapipe/blaze_face_short_range.tflite'), delegate },
          runningMode: 'IMAGE',
          minDetectionConfidence: 0.45,
          minSuppressionThreshold: 0.3,
        });
        try { return await make('GPU'); } catch (_) { return await make('CPU'); }
      })();
      detPromise.catch(() => { detPromise = null; });
    }
    return detPromise;
  }

  const iou = (a, b) => {
    const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
    const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
    const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
    return { iou: inter / (a.w * a.h + b.w * b.h - inter), inSmall: inter / Math.min(a.w * a.h, b.w * b.h) };
  };

  // Busca caras en un canvas (o imagen) y devuelve cajas en sus píxeles:
  // [{x, y, w, h, score, kp: [[x,y] ojo der., ojo izq., punta de nariz, boca, oreja der., oreja izq.]}]
  async function detect(src, onStep) {
    const det = await loadDetector();
    const W = src.width, H = src.height;
    const found = [];
    const run = (sx, sy, sw, sh, minScore) => {
      // Cada pasada trabaja sobre un recorte de 1024 px como mucho (BlazeFace reduce a 128×128 por dentro).
      const s = Math.min(1, 1024 / Math.max(sw, sh));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(sw * s)); c.height = Math.max(1, Math.round(sh * s));
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
      const res = det.detect(c);
      for (const d of res.detections || []) {
        const b = d.boundingBox;
        if (!b || b.width < 4) continue;
        const kp = (d.keypoints || []).map((k) => [sx + k.x * sw, sy + k.y * sh]);
        const score = d.categories && d.categories[0] ? d.categories[0].score : 0.5;
        if (score < minScore) continue;
        // Comprobación de forma: ojos a una distancia razonable y la nariz entre ellos.
        if (d.keypoints && d.keypoints.length >= 4) {
          const [re, le, no] = d.keypoints.map((k) => [k.x * c.width, k.y * c.height]);
          const ed = Math.hypot(le[0] - re[0], le[1] - re[1]) / b.width;
          const nx = (no[0] - Math.min(re[0], le[0])) / Math.max(1, Math.abs(le[0] - re[0]));
          if (ed < 0.2 || ed > 0.75 || nx < -0.35 || nx > 1.35) continue;
        }
        found.push({
          x: sx + b.originX / s, y: sy + b.originY / s, w: b.width / s, h: b.height / s,
          score, kp: kp.length >= 4 ? kp : null,
        });
      }
    };
    // Rejillas cada vez más finas (mosaicos de 256 px como mínimo) para las caras pequeñas.
    const passes = [[1, 0]];
    for (const n of [2, 3, 5, 8]) if (Math.max(W, H) / (n - (n - 1) * 0.25) >= 256) passes.push([n, 0.25]);
    const total = passes.reduce((t, [n]) => t + n * n, 0);
    let done = 0, lastYield = performance.now();
    for (const [n, ov] of passes) {
      const tw = W / (n - (n - 1) * ov), th = H / (n - (n - 1) * ov);
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const x = Math.round(i * tw * (1 - ov)), y = Math.round(j * th * (1 - ov));
        // En los mosaicos hay más falsos positivos (libros, cuadros, texturas): se exige más confianza.
        run(x, y, Math.min(W - x, Math.round(tw)), Math.min(H - y, Math.round(th)), n === 1 ? 0.5 : n <= 3 ? 0.66 : 0.72);
        done++;
        if (onStep) onStep(done / total);
        if (performance.now() - lastYield > 60) { await yieldNow(); lastYield = performance.now(); }
      }
    }
    // Quita duplicados: mismas caras halladas en varias pasadas, o una caja dentro de otra.
    found.sort((a, b) => b.score - a.score);
    const keep = [];
    for (const f of found) {
      let dup = false;
      for (const k of keep) {
        const o = iou(f, k);
        if (o.iou > 0.3 || o.inSmall > 0.6) { dup = true; break; }
      }
      if (!dup) keep.push(f);
    }
    return keep.map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, score: f.score, kp: f.kp, auto: true }));
  }

  /* ---------- Puntos de la cara (MediaPipe Face Landmarker, 478 puntos) ---------- */
  // Índices de la malla para cada rasgo; de cada grupo se usa su envolvente convexa.
  const LM = {
    oval: [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109],
    eyeR: [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
    eyeL: [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
    browR: [46, 53, 52, 65, 55, 107, 66, 105, 63, 70],
    browL: [276, 283, 282, 295, 285, 336, 296, 334, 293, 300],
    nose: [168, 6, 197, 195, 5, 4, 1, 2, 98, 327, 129, 358, 49, 279, 64, 294],
    lips: [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185],
  };
  function hull(pts) {
    const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (p.length < 3) return p;
    const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }
  let lmPromise = null;
  function loadLandmarker() {
    if (!lmPromise) {
      lmPromise = (async () => {
        const mp = await import(base('vendor/mediapipe/vision_bundle.mjs'));
        const files = await mp.FilesetResolver.forVisionTasks(base('vendor/mediapipe/wasm'));
        const make = (delegate) => mp.FaceLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: base('vendor/mediapipe/face_landmarker.task'), delegate },
          runningMode: 'IMAGE', numFaces: 1, minFaceDetectionConfidence: 0.3, minFacePresenceConfidence: 0.3,
        });
        try { return await make('GPU'); } catch (_) { return await make('CPU'); }
      })();
      lmPromise.catch(() => { lmPromise = null; });
    }
    return lmPromise;
  }
  // Añade a cada cara f.lm = { oval, eyeR, eyeL, browR, browL, nose, lips } (polígonos en px de la foto).
  async function landmarks(src, faces) {
    if (!faces.length) return faces;
    const lmk = await loadLandmarker();
    for (const f of faces) {
      // Recorte cuadrado holgado alrededor de la caja: el modelo necesita ver la cabeza entera.
      const side = Math.max(f.w, f.h) * 2;
      const sx = Math.max(0, f.x + f.w / 2 - side / 2), sy = Math.max(0, f.y + f.h / 2 - side / 2);
      const sw = Math.min(src.width - sx, side), sh = Math.min(src.height - sy, side);
      const s = Math.min(1, 512 / Math.max(sw, sh)) || 1;
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(sw * s)); c.height = Math.max(1, Math.round(sh * s));
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
      g.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
      let res = null;
      try { res = lmk.detect(c); } catch (_) { res = null; }
      const pts = res && res.faceLandmarks && res.faceLandmarks[0];
      f.lm = null;
      if (!pts || pts.length < 468) continue;
      const P = pts.map((q) => [sx + q.x * sw, sy + q.y * sh]);
      // Se acepta solo si la malla cae sobre la cara marcada (no sobre otra cara del recorte).
      const cx = P.reduce((t, q) => t + q[0], 0) / P.length, cy = P.reduce((t, q) => t + q[1], 0) / P.length;
      if (cx < f.x || cx > f.x + f.w || cy < f.y || cy > f.y + f.h) continue;
      f.lm = {};
      for (const k in LM) f.lm[k] = hull(LM[k].map((i) => P[i]));
      await yieldNow();
    }
    return faces;
  }

  /* ---------- Persona u objeto principal frente al fondo (DeepLab v3) ---------- */
  let segPromise = null;
  function loadSegmenter() {
    if (!segPromise) {
      segPromise = (async () => {
        const mp = await import(base('vendor/mediapipe/vision_bundle.mjs'));
        const files = await mp.FilesetResolver.forVisionTasks(base('vendor/mediapipe/wasm'));
        const make = (delegate) => mp.ImageSegmenter.createFromOptions(files, {
          baseOptions: { modelAssetPath: base('vendor/mediapipe/deeplab_v3.tflite'), delegate },
          runningMode: 'IMAGE', outputCategoryMask: true, outputConfidenceMasks: false,
        });
        try { return await make('GPU'); } catch (_) { return await make('CPU'); }
      })();
      segPromise.catch(() => { segPromise = null; });
    }
    return segPromise;
  }
  // { mask (1 = sujeto, del tamaño de src; null si no hay un sujeto claro), frac }.
  async function subject(src) {
    const seg = await loadSegmenter();
    const s = Math.min(1, 513 / Math.max(src.width, src.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(src.width * s)); c.height = Math.max(1, Math.round(src.height * s));
    const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, c.width, c.height);
    let cat = null;
    const res = seg.segment(c);
    try { cat = res.categoryMask.getAsUint8Array().slice(); } finally { if (res.close) res.close(); }
    const n = c.width * c.height;
    const id = g.createImageData(c.width, c.height);
    let on = 0;
    for (let i = 0; i < n; i++) { const v = cat[i] ? 255 : 0; if (v) on++; id.data[i * 4 + 3] = v; }
    const frac = on / n;
    if (frac < 0.04 || frac > 0.92) return { mask: null, frac };
    g.clearRect(0, 0, c.width, c.height); g.putImageData(id, 0, 0);
    const o = document.createElement('canvas'); o.width = src.width; o.height = src.height;
    const og = o.getContext('2d', { willReadFrequently: true }); og.imageSmoothingQuality = 'high';
    og.drawImage(c, 0, 0, o.width, o.height);
    const d = og.getImageData(0, 0, o.width, o.height).data;
    const m = new Uint8Array(o.width * o.height);
    for (let i = 0; i < m.length; i++) m[i] = d[i * 4 + 3] >= 128 ? 1 : 0;
    return { mask: m, frac };
  }

  C.faces = { detect, loadDetector, landmarks, subject };
})();
