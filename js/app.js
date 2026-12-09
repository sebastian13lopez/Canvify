/* Canvify — interfaz y flujo de la app. */
(function () {
  'use strict';
  const C = window.Canvify;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];

  const LEVELS = {
    // dup: dos tonos más parecidos que esto (CIEDE2000) se unen en uno. En Máximo detalle se
    // conservan tonos más cercanos (el gris azulado de un cielo junto al beige del papel, por ejemplo).
    facil: { k: 18, minArea: 150, smooth: 'auto', autoBias: 1, clean: 2, detail: 1, dup: 5.5 },
    intermedio: { k: 30, minArea: 50, smooth: 'auto', autoBias: 0, clean: 1, detail: 1, dup: 5.5 },
    alto: { k: 36, minArea: 25, smooth: 'auto', autoBias: 0, clean: 1, detail: 1, dup: 4.5 },
    maximo: { k: 48, minArea: 12, smooth: 'auto', autoBias: 0, clean: 1, detail: 2, dup: 3.5 },
  };
  const CLEAN_T = ['Nada', 'Ligera', 'Media', 'Fuerte'];
  const PHOTO_LONG = 3200; // la foto se guarda a este tamaño máximo
  const WORK_LONG = 2400; // resolución de trabajo (las zonas mínimas se escalan desde 1600 px)
  const PREVIEW_LONG = 2000; // resolución de las vistas en pantalla

  const st = {
    photo: null, photoName: '', mask: null, maskUsed: false,
    level: 'intermedio',
    params: Object.assign({ keepDetails: true, detail: 1, engine: 'v2' }, LEVELS.intermedio),
    size: { a: 40, b: 50, preset: '40x50' }, orient: 'portrait', fit: 'cover',
    // Encuadre: tamaño relativo al ajuste base (1 = llenar o caber justo) y centro de la foto
    // desplazado respecto al centro del lienzo, en fracciones del lienzo.
    frame: { zoom: 1, fx: 0, fy: 0 },
    paper: 'full', tplStyle: 'numbers', cmp: 'slide', resultVersion: 0, faces: null, facesOn: true, faceToken: 0, aiSharp: false, aiSubject: true, aiCache: {}, layer: 'all',
    layout: null, result: null, dirty: false, tab: 'photo',
    lastJob: null, workerLost: false,
  };

  /* ---------- Web Worker ---------- */
  let worker = null, reqId = 0;
  const pending = new Map();
  function getWorker() {
    if (worker) return worker;
    const src = '(' + canvifyEngine.toString() + ')()';
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    worker = new Worker(url);
    worker.onmessage = (e) => {
      const m = e.data, p = pending.get(m.id);
      if (!p) return;
      if (m.type === 'progress') { if (p.onProgress) p.onProgress(m.stage, m.pct); return; }
      pending.delete(m.id);
      if (m.type === 'error') p.reject(new Error(m.message)); else p.resolve(m);
    };
    worker.onerror = (e) => {
      e.preventDefault();
      for (const p of pending.values()) p.reject(new Error('El procesamiento se detuvo (posible falta de memoria). Prueba con un nivel más fácil o una foto más pequeña.'));
      pending.clear();
      worker = null; st.workerLost = true;
    };
    return worker;
  }
  function call(msg, transfer, onProgress) {
    const id = ++reqId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, onProgress });
      getWorker().postMessage(Object.assign({}, msg, { id }), transfer || []);
    });
  }
  function cancelWorker() {
    if (worker) { worker.terminate(); worker = null; }
    st.workerLost = true;
    for (const p of pending.values()) { const e = new Error('Cancelado'); e.cancelled = true; p.reject(e); }
    pending.clear();
  }

  /* ---------- progreso y avisos ---------- */
  const prog = { el: $('#progress'), stage: $('#progress-stage'), fill: $('#progress-fill'), bar: $('#progress-bar') };
  function showProgress(stage, pct) {
    prog.el.hidden = false;
    if (stage) prog.stage.textContent = stage + '…';
    const v = Math.round(Math.max(0, Math.min(1, pct || 0)) * 100);
    prog.fill.style.width = v + '%';
    prog.bar.setAttribute('aria-valuenow', v);
  }
  const hideProgress = () => { prog.el.hidden = true; };
  const sub = (a, b) => (stage, pct) => showProgress(stage, a + (b - a) * pct);
  let toastT = 0;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(() => { t.hidden = true; }, ms || 3200);
  }
  $('#progress-cancel').addEventListener('click', () => { cancelWorker(); hideProgress(); toast('Proceso cancelado.'); });

  /* ---------- pasos ---------- */
  // Panel lateral: "Ajustes" o "Resultado y descargas" (este solo existe cuando hay plantilla).
  function setPanel(which) {
    const has = !!st.result && !$('.tab[data-tab="template"]').disabled;
    if (!has) which = 'settings';
    $('#panel-tabs').hidden = !has;
    $('#settings').hidden = which !== 'settings';
    $('#results').hidden = which !== 'results';
    $$('[data-ptab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.ptab === which)));
    st.panel = which;
    setStep(which === 'results' ? 3 : 2);
  }
  function setStep(n) {
    $$('.steps li').forEach((li) => {
      const s = +li.dataset.step;
      if (s === n) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
      li.classList.toggle('done', s < n);
    });
  }

  /* ---------- carga de la foto ---------- */
  const uploadError = $('#upload-error');
  async function decode(file) {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (_) {
      return await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
        img.src = url;
      });
    }
  }
  async function loadFile(file) {
    if (!file) return;
    uploadError.hidden = true;
    let src;
    try {
      showProgress('Abriendo la foto', 0.1);
      src = await decode(file);
    } catch (_) {
      hideProgress();
      uploadError.textContent = /heic|heif/i.test(file.type + file.name)
        ? 'Este navegador no puede abrir fotos HEIC. Elige la foto desde la galería (se convierte a JPG) o expórtala como JPG.'
        : 'No se pudo abrir ese archivo. Elige una foto en formato JPG, PNG o WebP.';
      uploadError.hidden = false;
      return;
    }
    const sw = src.width, sh = src.height;
    const s = Math.min(1, PHOTO_LONG / Math.max(sw, sh));
    const cv = document.createElement('canvas');
    cv.width = Math.round(sw * s); cv.height = Math.round(sh * s);
    const g = cv.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, cv.width, cv.height);
    if (src.close) src.close();
    hideProgress();

    if (framing) setFraming(false);
    st.photo = cv;
    st.photoName = file.name || 'foto';
    st.mask = document.createElement('canvas');
    st.mask.width = cv.width; st.mask.height = cv.height;
    st.maskUsed = false;
    st.orient = cv.width > cv.height ? 'landscape' : 'portrait';
    st.frame = { zoom: 1, fx: 0, fy: 0 };
    st.result = null; st.dirty = false;
    $('#photo-name').textContent = st.photoName;
    $('#view-upload').hidden = true;
    $('#view-work').hidden = false;
    updateMaskState();
    syncControls();
    relayout(true);
    setTab('photo');
    $('#stale-r').hidden = true;
    setPanel('settings');
    if (Math.max(sw, sh) < 900) toast('La foto es pequeña: el resultado tendrá menos detalle.', 4500);
    window.scrollTo(0, 0);
    findFaces();
  }

  /* ---------- C) caras ---------- */
  // Las caras se guardan en píxeles de la foto (no del recorte), así sobreviven a cambios de tamaño o encuadre.
  async function findFaces() {
    const token = ++st.faceToken;
    st.faces = null;
    renderFaces();
    if (!st.facesOn) return;
    try {
      const faces = await C.faces.detect(st.photo, (f) => {
        if (token === st.faceToken) $('#faces-state').textContent = `Buscando caras… ${Math.round(f * 100)} %`;
      });
      if (token !== st.faceToken) return;
      // Puntos de ojos, cejas, nariz y boca para proteger justo esos rasgos (si falla, quedan las cajas).
      if (faces.length) {
        $('#faces-state').textContent = 'Ubicando ojos y boca…';
        try { await C.faces.landmarks(st.photo, faces); } catch (err) { console.warn('Puntos de la cara', err); }
        if (token !== st.faceToken) return;
      }
      st.faces = faces;
    } catch (err) {
      console.warn('Detector de caras', err);
      if (token !== st.faceToken) return;
      st.faces = [];
      st.facesFailed = true;
    }
    renderFaces();
    if (st.result) markDirty();
  }
  const faceToPrev = (f, L) => {
    const s = L.preview.w / L.crop.w;
    return { x: (f.x - L.crop.x) * s, y: (f.y - L.crop.y) * s, w: f.w * s, h: f.h * s };
  };
  const facesInCrop = (L) => (st.facesOn && st.faces ? st.faces : []).filter((f) =>
    f.x + f.w * 0.5 > L.crop.x && f.x + f.w * 0.5 < L.crop.x + L.crop.w && f.y + f.h * 0.5 > L.crop.y && f.y + f.h * 0.5 < L.crop.y + L.crop.h);
  function renderFaces() {
    const box = $('#face-boxes'), L = st.layout;
    const state = $('#faces-state');
    if (!st.facesOn) state.textContent = 'Desactivado';
    else if (!st.faces) state.textContent = 'Buscando caras…';
    else {
      const n = st.faces.length;
      state.textContent = n ? `${n} ${n === 1 ? 'cara' : 'caras'}` : st.facesFailed ? 'No se pudo cargar el detector' : 'Ninguna cara encontrada';
    }
    state.classList.toggle('on', !!(st.facesOn && st.faces && st.faces.length));
    $('#face-add').disabled = !st.facesOn;
    box.hidden = !(L && st.tab === 'photo' && st.facesOn && st.faces && st.faces.length && !brushing);
    box.textContent = '';
    if (box.hidden) return;
    st.faces.forEach((f, i) => {
      const r = faceToPrev(f, L);
      const el = document.createElement('div');
      el.className = 'face-box' + (f.auto ? '' : ' manual');
      Object.assign(el.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
      el.innerHTML = `<span class="face-tag">Cara ${i + 1}${f.auto ? '' : ' (a mano)'}</span>` +
        `<button type="button" class="face-del" aria-label="Quitar la cara ${i + 1}">×</button><span class="face-handle" aria-hidden="true"></span>`;
      el.querySelector('.face-del').addEventListener('click', (e) => {
        e.stopPropagation();
        st.faces.splice(i, 1);
        renderFaces(); if (st.result) markDirty();
      });
      el.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.face-del')) return;
        e.preventDefault(); e.stopPropagation();
        el.setPointerCapture(e.pointerId);
        const rb = el.getBoundingClientRect();
        const resize = !!e.target.closest('.face-handle') || (rb.right - e.clientX < 22 && rb.bottom - e.clientY < 22);
        const s0 = { x: e.clientX, y: e.clientY, f: Object.assign({}, f) };
        const k = L.crop.w / L.preview.w / vw.s; // px de pantalla → px de la foto
        const mv = (ev) => {
          const dx = (ev.clientX - s0.x) * k, dy = (ev.clientY - s0.y) * k;
          if (resize) { f.w = Math.max(12, s0.f.w + dx); f.h = Math.max(12, s0.f.h + dy); }
          else { f.x = s0.f.x + dx; f.y = s0.f.y + dy; }
          // Al mover o cambiar el tamaño a mano, los puntos del detector ya no sirven.
          if (f.kp && (dx || dy)) { if (resize) f.kp = null; else f.kp = s0.f.kp.map(([a, b]) => [a + dx, b + dy]); }
          if (s0.f.lm && (dx || dy)) {
            if (resize) f.lm = null;
            else { f.lm = {}; for (const k in s0.f.lm) f.lm[k] = s0.f.lm[k].map(([a, b]) => [a + dx, b + dy]); }
          }
          const r2 = faceToPrev(f, L);
          Object.assign(el.style, { left: r2.x + 'px', top: r2.y + 'px', width: r2.w + 'px', height: r2.h + 'px' });
        };
        const up = () => {
          el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
          if (f.x !== s0.f.x || f.y !== s0.f.y || f.w !== s0.f.w || f.h !== s0.f.h) { f.auto = false; renderFaces(); if (st.result) markDirty(); }
        };
        el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
      });
      box.appendChild(el);
    });
  }
  $('#ai-sharp').addEventListener('change', (e) => { st.aiSharp = e.target.checked; if (st.result) markDirty(); });
  $('#ai-subject').addEventListener('change', (e) => { st.aiSubject = e.target.checked; if (st.result) markDirty(); });
  if (!C.upscale || !C.upscale.supported()) {
    st.aiSharp = false;
    $('#ai-sharp').checked = false; $('#ai-sharp').disabled = true;
    $('#ai-sharp-help').textContent = 'Este navegador no tiene WebGPU, que hace falta para la nitidez con IA. Prueba con Chrome o Edge actualizados.';
  }
  $('#faces-on').addEventListener('change', (e) => {
    st.facesOn = e.target.checked;
    if (st.facesOn && !st.faces && st.photo) findFaces(); else renderFaces();
    if (st.result) markDirty();
  });
  $('#face-add').addEventListener('click', () => {
    if (!st.layout) return;
    if (!st.faces) st.faces = [];
    const L = st.layout, P = pane();
    const cx = (P.w / 2 - vw.x) / vw.s, cy = (P.h / 2 - vw.y) / vw.s;
    const s = L.crop.w / L.preview.w, size = Math.min(L.preview.w, L.preview.h) * 0.22 * Math.min(1, vw.fit / vw.s * 1.6);
    st.faces.push({ x: L.crop.x + (cx - size / 2) * s, y: L.crop.y + (cy - size * 0.6) * s, w: size * s, h: size * 1.2 * s, kp: null, auto: false });
    setTab('photo');
    renderFaces();
    if (st.result) markDirty();
  });
  function renderFaceChips() {
    const R = st.result, el = $('#face-chips');
    el.textContent = '';
    if (!R) return;
    const L = R.layout;
    facesInCrop(L).forEach((f, i) => {
      const r = faceToPrev(f, L);
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'face-chip'; b.textContent = `Cara ${i + 1}`;
      b.addEventListener('click', () => goTo(r.x + r.w / 2, r.y + r.h / 2, Math.max(r.w, r.h) * 1.3));
      el.appendChild(b);
    });
  }

  const fileInput = $('#file-input'), camInput = $('#camera-input');
  fileInput.addEventListener('change', () => { loadFile(fileInput.files[0]); fileInput.value = ''; });
  camInput.addEventListener('change', () => { loadFile(camInput.files[0]); camInput.value = ''; });
  const dz = $('#dropzone');
  dz.addEventListener('click', (e) => { if (!e.target.closest('label')) fileInput.click(); });
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  ['dragenter', 'dragover'].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => dz.addEventListener(t, () => dz.classList.remove('over')));
  dz.addEventListener('drop', (e) => { e.preventDefault(); loadFile(e.dataTransfer.files[0]); });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files[0] && !$('#view-work').hidden) loadFile(e.dataTransfer.files[0]);
  });
  $('#change-photo').addEventListener('click', () => fileInput.click());

  /* ---------- geometría: página, recorte, resolución ---------- */
  function computeLayout() {
    const short = Math.min(st.size.a, st.size.b) * 10, long = Math.max(st.size.a, st.size.b) * 10;
    const pw = st.orient === 'landscape' ? long : short;
    const ph = st.orient === 'landscape' ? short : long;
    const P = st.photo;
    // La foto ocupa un rectángulo del lienzo (en mm); lo que cae dentro del lienzo es lo que se pinta.
    const pl = placement(pw, ph);
    const x0 = Math.max(0, pl.x), y0 = Math.max(0, pl.y);
    const x1 = Math.min(pw, pl.x + pl.w), y1 = Math.min(ph, pl.y + pl.h);
    const img = { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
    const crop = { x: (x0 - pl.x) / pl.s, y: (y0 - pl.y) / pl.s, w: img.w / pl.s, h: img.h / pl.s };
    crop.w = Math.min(crop.w, P.width - crop.x); crop.h = Math.min(crop.h, P.height - crop.y);
    // Las fotos pequeñas también se trabajan a resolución completa (hasta ×4): los contornos salen
    // más finos y precisos. Con la nitidez con IA, esa ampliación la hace la red en vez de un filtro.
    const ws = Math.min(4, WORK_LONG / Math.max(crop.w, crop.h));
    const work = { w: Math.round(crop.w * ws), h: Math.round(crop.h * ws) };
    const ps = PREVIEW_LONG / Math.max(work.w, work.h);
    const preview = { w: Math.round(work.w * ps), h: Math.round(work.h * ps) };
    return { page: { w: pw, h: ph }, img, crop, work, preview };
  }
  // Posición de la foto en el lienzo según el encuadre (ya limitado): escala en mm por px y rectángulo.
  function placement(pw, ph) {
    const P = st.photo, f = clampFrame(st.frame, pw, ph);
    const base = st.fit === 'cover' ? Math.max(pw / P.width, ph / P.height) : Math.min(pw / P.width, ph / P.height);
    const s = base * f.zoom, w = P.width * s, h = P.height * s;
    return { s, w, h, x: pw / 2 + f.fx * pw - w / 2, y: ph / 2 + f.fy * ph - h / 2 };
  }
  // "Llenar lienzo": la foto siempre cubre todo el lienzo (sin bordes blancos).
  // "Foto completa": se puede achicar o mover libremente, pero su centro no sale del lienzo.
  function clampFrame(f, pw, ph) {
    const P = st.photo, cover = st.fit === 'cover';
    const zoom = Math.max(cover ? 1 : 0.3, Math.min(4, f.zoom));
    const base = cover ? Math.max(pw / P.width, ph / P.height) : Math.min(pw / P.width, ph / P.height);
    const w = P.width * base * zoom, h = P.height * base * zoom;
    const lim = (v, a, b) => Math.max(a, Math.min(b, v));
    const mx = cover ? Math.max(0, (w - pw) / 2) / pw : 0.5, my = cover ? Math.max(0, (h - ph) / 2) / ph : 0.5;
    return { zoom, fx: lim(f.fx, -mx, mx), fy: lim(f.fy, -my, my) };
  }
  const pageMm = () => {
    const short = Math.min(st.size.a, st.size.b) * 10, long = Math.max(st.size.a, st.size.b) * 10;
    return st.orient === 'landscape' ? { w: long, h: short } : { w: short, h: long };
  };
  const sameGeometry = (a, b) => a && b && a.work.w === b.work.w && a.work.h === b.work.h &&
    Math.abs(a.crop.x - b.crop.x) < 0.5 && Math.abs(a.crop.y - b.crop.y) < 0.5 && Math.abs(a.crop.w - b.crop.w) < 0.5;

  const cvPhoto = $('#cv-photo'), cvMask = $('#cv-mask'), cvTpl = $('#cv-template'), cvCol = $('#cv-color');
  const wrap = $('#canvas-wrap'), viewport = $('#viewport');

  function relayout(force) {
    const prev = st.layout;
    const L = computeLayout();
    st.layout = L;
    const geomChanged = !sameGeometry(prev, L);
    if (geomChanged || force) {
      cvPhoto.width = L.preview.w; cvPhoto.height = L.preview.h;
      const g = cvPhoto.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(st.photo, L.crop.x, L.crop.y, L.crop.w, L.crop.h, 0, 0, L.preview.w, L.preview.h);
      cvMask.width = L.preview.w; cvMask.height = L.preview.h;
      drawMaskOverlay();
      wrap.style.width = L.preview.w + 'px';
      wrap.style.height = L.preview.h + 'px';
      fitView();
      renderFaces();
    }
    if (st.result) {
      if (sameGeometry(st.result.layout, L)) {
        // Mismo recorte: solo cambia el tamaño físico → se recolocan los números sin reprocesar.
        const oldMm = st.result.layout.img.w, newMm = L.img.w;
        st.result.layout = L;
        finishResult(st.result);
        // El ancho mínimo de las líneas se mide en el lienzo: si el tamaño cambió, conviene actualizar.
        if (st.result.stats.engine === 'v2' && Math.abs(newMm / oldMm - 1) > 0.05) markDirty();
      } else {
        markDirty(true);
      }
    }
    updateMinHelp();
    if (framing) drawFrame();
  }

  /* ---------- controles de ajustes ---------- */
  const inputs = { k: $('#p-k'), min: $('#p-min'), clean: $('#p-clean') };
  function syncControls() {
    inputs.k.value = st.params.k; $('#o-k').textContent = st.params.k;
    inputs.min.value = st.params.minArea; $('#o-min').textContent = st.params.minArea + ' px';
    $$('[data-smooth]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.smooth === String(st.params.smooth))));
    $$('[data-detail]').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.detail === st.params.detail)));
    updateDetailSum();
    $$('[data-engine]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.engine === st.params.engine)));
    inputs.clean.value = st.params.clean; $('#o-clean').textContent = CLEAN_T[st.params.clean];
    $$('input[name="level"]').forEach((r) => { r.checked = r.value === st.level; });
    $('#level-note').hidden = st.level !== 'custom';
    $('#keep-details').checked = st.params.keepDetails;
    $$('#size-chips .chip').forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.size === st.size.preset)));
    $('#custom-size').hidden = st.size.preset !== 'custom';
    $$('[data-orient]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.orient === st.orient)));
    $$('[data-fit]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.fit === st.fit)));
    $('#fit-help').textContent = st.fit === 'cover'
      ? 'La foto se recorta un poco para llenar todo el lienzo.'
      : 'Se ve la foto entera; sobra un margen blanco en el lienzo.';
    updateMinHelp();
  }
  function updateMinHelp() {
    const L = st.layout;
    if (!L) return;
    const mmPerPx = L.img.w / L.work.w;
    const area = st.params.minArea * Math.pow(Math.max(L.work.w, L.work.h) / 1600, 2) * mmPerPx * mmPerPx;
    $('#min-help').textContent = `Equivale a unos ${area.toLocaleString('es', { maximumFractionDigits: 1 })} mm² en tu lienzo. Las zonas más pequeñas se unen a su vecina.`;
  }
  function markDirty(geometry) {
    if (!st.result) return;
    st.dirty = true;
    $('#stale').hidden = false;
    $('#stale-r').hidden = false;
    $('#run-btn').textContent = 'Actualizar plantilla';
    if (geometry) {
      // El recorte cambió: los resultados anteriores ya no coinciden con la foto.
      ['template', 'color', 'compare', 'legend'].forEach((t) => { $(`.tab[data-tab="${t}"]`).disabled = true; });
      setPanel('settings');
      setTab('photo');
    }
  }

  $$('input[name="level"]').forEach((r) => r.addEventListener('change', () => {
    st.level = r.value;
    Object.assign(st.params, LEVELS[r.value]);
    syncControls(); markDirty();
  }));
  const onSlider = (key, el, fn) => el.addEventListener('input', () => {
    st.params[key] = +el.value; st.level = 'custom'; fn(); syncControls(); markDirty();
  });
  onSlider('k', inputs.k, () => {});
  onSlider('minArea', inputs.min, () => {});
  $$('[data-smooth]').forEach((b) => b.addEventListener('click', () => {
    st.params.smooth = b.dataset.smooth === 'auto' ? 'auto' : +b.dataset.smooth;
    if (st.params.smooth !== 'auto') st.level = 'custom';
    syncControls(); markDirty();
  }));
  $('#detail-block').addEventListener('change', updateDetailSum);
  $$('[data-detail]').forEach((b) => b.addEventListener('click', () => { st.params.detail = +b.dataset.detail; syncControls(); markDirty(); }));
  $$('[data-engine]').forEach((b) => b.addEventListener('click', () => { st.params.engine = b.dataset.engine; syncControls(); markDirty(); }));
  // Interruptor de desarrollo: abre la app con ?dev=1 para elegir el motor anterior y comparar.
  if (new URLSearchParams(location.search).has('dev')) $('#dev-engine').hidden = false;
  onSlider('clean', inputs.clean, () => {});
  $('#keep-details').addEventListener('change', (e) => { st.params.keepDetails = e.target.checked; markDirty(); });

  $$('#size-chips .chip').forEach((c) => c.addEventListener('click', () => {
    st.size.preset = c.dataset.size;
    if (c.dataset.size !== 'custom') {
      const [a, b] = c.dataset.size.split('x').map(Number);
      st.size.a = a; st.size.b = b;
    } else {
      st.size.a = +$('#cw').value || 40; st.size.b = +$('#ch').value || 50;
    }
    syncControls(); relayout();
  }));
  ['#cw', '#ch'].forEach((s) => $(s).addEventListener('change', () => {
    const a = Math.max(10, Math.min(200, +$('#cw').value || 40));
    const b = Math.max(10, Math.min(200, +$('#ch').value || 50));
    $('#cw').value = a; $('#ch').value = b;
    st.size.a = a; st.size.b = b;
    st.orient = a > b ? 'landscape' : 'portrait';
    syncControls(); relayout();
  }));
  $$('[data-orient]').forEach((b) => b.addEventListener('click', () => { st.orient = b.dataset.orient; syncControls(); relayout(); }));
  $$('[data-fit]').forEach((b) => b.addEventListener('click', () => {
    if (st.fit !== b.dataset.fit) st.frame = { zoom: 1, fx: 0, fy: 0 };
    st.fit = b.dataset.fit; syncControls(); relayout(); if (framing) drawFrame();
  }));

  /* ---------- acomodar la foto en el lienzo ---------- */
  const frameCv = $('#frame-cv');
  let framing = false, frameRaf = 0;
  const isDefaultFrame = () => { const f = st.frame; return Math.abs(f.zoom - 1) < 0.01 && Math.abs(f.fx) < 0.002 && Math.abs(f.fy) < 0.002; };
  function frameGeom() {
    const r = viewport.getBoundingClientRect(), pg = pageMm();
    const pad = 28, k = Math.min((r.width - pad * 2) / pg.w, (r.height - pad * 2) / pg.h);
    return { r, pg, k, ox: (r.width - pg.w * k) / 2, oy: (r.height - pg.h * k) / 2 };
  }
  function drawFrame() {
    if (!framing) return;
    cancelAnimationFrame(frameRaf);
    frameRaf = requestAnimationFrame(() => {
      const G = frameGeom(), dpr = window.devicePixelRatio || 1;
      frameCv.width = Math.round(G.r.width * dpr); frameCv.height = Math.round(G.r.height * dpr);
      const g = frameCv.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = '#E9EBEF'; g.fillRect(0, 0, G.r.width, G.r.height);
      st.frame = clampFrame(st.frame, G.pg.w, G.pg.h);
      const pl = placement(G.pg.w, G.pg.h);
      const px = G.ox + pl.x * G.k, py = G.oy + pl.y * G.k, pw = pl.w * G.k, ph = pl.h * G.k;
      const cx = G.ox, cy = G.oy, cw = G.pg.w * G.k, ch = G.pg.h * G.k;
      g.imageSmoothingQuality = 'high';
      // Lo que queda fuera del lienzo se ve atenuado: no se pintará.
      g.globalAlpha = 0.28; g.drawImage(st.photo, px, py, pw, ph); g.globalAlpha = 1;
      g.save();
      g.shadowColor = 'rgba(28,35,51,.35)'; g.shadowBlur = 24; g.shadowOffsetY = 8;
      g.fillStyle = '#fff'; g.fillRect(cx, cy, cw, ch);
      g.restore();
      g.save(); g.beginPath(); g.rect(cx, cy, cw, ch); g.clip();
      g.drawImage(st.photo, px, py, pw, ph);
      // Guías de tercios para ayudar a encuadrar.
      g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = 1;
      g.beginPath();
      for (let i = 1; i < 3; i++) { g.moveTo(cx + (cw * i) / 3, cy); g.lineTo(cx + (cw * i) / 3, cy + ch); g.moveTo(cx, cy + (ch * i) / 3); g.lineTo(cx + cw, cy + (ch * i) / 3); }
      g.stroke();
      g.restore();
      g.strokeStyle = '#1C2333'; g.lineWidth = 1.5; g.strokeRect(cx - 0.75, cy - 0.75, cw + 1.5, ch + 1.5);
      const label = `Lienzo ${fmtCm(G.pg.w)} × ${fmtCm(G.pg.h)} cm`;
      g.font = '600 12px system-ui, sans-serif';
      const tw = g.measureText(label).width + 16;
      g.fillStyle = 'rgba(28,35,51,.75)'; g.beginPath(); g.roundRect(cx, Math.max(4, cy - 24), tw, 20, 10); g.fill();
      g.fillStyle = '#fff'; g.fillText(label, cx + 8, Math.max(4, cy - 24) + 14);
      $('#frame-zoom').value = String(Math.round(st.frame.zoom * 100));
      $('#frame-zoom').min = st.fit === 'cover' ? '100' : '30';
    });
  }
  function setFraming(on) {
    if (on && !st.photo) return;
    if (on && brushing) setBrushing(false);
    framing = on;
    if (on) setTab('photo');
    frameCv.hidden = !on;
    $('#framebar').hidden = !on;
    wrap.hidden = on;
    $('#viewport-hint').hidden = on;
    $$('.zoom .icon-btn').forEach((b) => { b.disabled = on; });
    $$('.tab').forEach((b) => { b.disabled = on || (b.dataset.tab !== 'photo' && !st.result); });
    if (on) {
      $('#frame-help').textContent = st.fit === 'cover'
        ? 'Arrastra la foto para elegir qué parte llena el lienzo. Acerca con la rueda, pellizcando o con el control.'
        : 'Arrastra la foto para colocarla en el lienzo. Puedes achicarla para dejar margen o agrandarla para recortarla.';
      drawFrame(); frameCv.focus({ preventScroll: true });
    } else {
      relayout();
      updateFrameState();
    }
  }
  function updateFrameState() {
    const el = $('#frame-state');
    el.textContent = isDefaultFrame() ? 'Centrada' : 'Acomodada a mano';
    el.classList.toggle('on', !isDefaultFrame());
  }
  // Cambia el tamaño manteniendo fijo el punto del lienzo que está bajo el cursor (en px del visor).
  function frameZoom(z, sx, sy) {
    const G = frameGeom(), f = st.frame;
    const nz = clampFrame({ zoom: z, fx: 0, fy: 0 }, G.pg.w, G.pg.h).zoom;
    const mx = sx === undefined ? G.pg.w / 2 : (sx - G.ox) / G.k, my = sy === undefined ? G.pg.h / 2 : (sy - G.oy) / G.k;
    const cxm = G.pg.w / 2 + f.fx * G.pg.w, cym = G.pg.h / 2 + f.fy * G.pg.h;
    const r = nz / f.zoom;
    st.frame = { zoom: nz, fx: (mx + (cxm - mx) * r - G.pg.w / 2) / G.pg.w, fy: (my + (cym - my) * r - G.pg.h / 2) / G.pg.h };
    drawFrame();
  }
  const framePtrs = new Map();
  let framePinch = null;
  frameCv.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    frameCv.setPointerCapture(e.pointerId);
    framePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    frameCv.classList.add('dragging');
    if (framePtrs.size === 2) { const [a, b] = [...framePtrs.values()]; framePinch = Math.hypot(a.x - b.x, a.y - b.y); }
  });
  frameCv.addEventListener('pointermove', (e) => {
    const p = framePtrs.get(e.pointerId);
    if (!p) return;
    const G = frameGeom();
    if (framePtrs.size === 2 && framePinch) {
      p.x = e.clientX; p.y = e.clientY;
      const [a, b] = [...framePtrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      frameZoom(st.frame.zoom * (d / framePinch), (a.x + b.x) / 2 - G.r.left, (a.y + b.y) / 2 - G.r.top);
      framePinch = d;
      return;
    }
    st.frame = { zoom: st.frame.zoom, fx: st.frame.fx + (e.clientX - p.x) / G.k / G.pg.w, fy: st.frame.fy + (e.clientY - p.y) / G.k / G.pg.h };
    p.x = e.clientX; p.y = e.clientY;
    drawFrame();
  });
  const frameUp = (e) => {
    framePtrs.delete(e.pointerId);
    if (framePtrs.size < 2) framePinch = null;
    if (!framePtrs.size) frameCv.classList.remove('dragging');
  };
  frameCv.addEventListener('pointerup', frameUp);
  frameCv.addEventListener('pointercancel', frameUp);
  frameCv.addEventListener('wheel', (e) => {
    e.preventDefault(); e.stopPropagation();
    const r = frameCv.getBoundingClientRect();
    frameZoom(st.frame.zoom * Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  frameCv.addEventListener('keydown', (e) => {
    const G = frameGeom(), step = (e.shiftKey ? 20 : 4) / G.k;
    const mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (mv) st.frame = { zoom: st.frame.zoom, fx: st.frame.fx + mv[0] / G.pg.w, fy: st.frame.fy + mv[1] / G.pg.h };
    else if (e.key === '+' || e.key === '=') frameZoom(st.frame.zoom * 1.1);
    else if (e.key === '-') frameZoom(st.frame.zoom / 1.1);
    else if (e.key === 'Enter' || e.key === 'Escape') { setFraming(false); return; }
    else return;
    e.preventDefault();
    drawFrame();
  });
  $('#frame-zoom').addEventListener('input', (e) => frameZoom(+e.target.value / 100));
  $('#frame-reset').addEventListener('click', () => { st.frame = { zoom: 1, fx: 0, fy: 0 }; drawFrame(); });
  $('#frame-done').addEventListener('click', () => setFraming(false));
  $('#frame-open').addEventListener('click', () => {
    setFraming(true);
    if (window.innerWidth <= 900) viewport.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  window.addEventListener('resize', () => { if (framing) drawFrame(); });

  /* ---------- vista: zoom y desplazamiento ---------- */
  const vw = { s: 1, x: 0, y: 0, fit: 1 };
  const sideMode = () => st.tab === 'compare' && st.cmp === 'side';
  // Medidas de un panel: la vista entera, o una mitad en "lado a lado" (en vertical si la vista es alta).
  function pane() {
    const r = viewport.getBoundingClientRect();
    if (!sideMode()) return { w: r.width, h: r.height, vertical: false };
    const vertical = r.height > r.width * 1.1;
    return vertical ? { w: r.width, h: (r.height - 2) / 2, vertical } : { w: (r.width - 2) / 2, h: r.height, vertical };
  }
  // Coordenadas dentro del panel (en lado a lado, el punto equivalente en cualquiera de las dos mitades).
  function toPane(cx, cy) {
    if (!sideMode()) return [cx, cy];
    const P = pane();
    return [P.vertical ? cx : cx % (P.w + 2), P.vertical ? cy % (P.h + 2) : cy];
  }
  function applyView() {
    const t = `translate(${vw.x}px, ${vw.y}px) scale(${vw.s})`;
    wrap.style.transform = t;
    wrap.style.setProperty('--inv', String(1 / vw.s));
    if (sideMode()) { $('#side-a').style.transform = t; $('#side-b').style.transform = t; }
    if (st.tab === 'compare' && st.cmp === 'slide') updateCompare();
    scheduleSharp();
  }
  // Con zoom, la vista previa (2000 px) se vería ampliada: se redibuja lo visible desde las curvas.
  let sharpTimer = 0;
  function scheduleSharp() {
    const cv = $('#cv-sharp');
    if (!cv) return;
    cv.hidden = true;
    clearTimeout(sharpTimer);
    sharpTimer = setTimeout(drawSharp, 140);
  }
  function drawSharp() {
    const cv = $('#cv-sharp'), R = view(st.result), L = st.layout;
    if (!R || !L || R.layout !== L || !R.geo) return;
    if (st.tab !== 'template' && st.tab !== 'color') return;
    const dpr = window.devicePixelRatio || 1;
    const scr = vw.s * dpr; // px de pantalla por px de la vista previa
    if (scr <= 1.05) return;
    const r = viewport.getBoundingClientRect();
    const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    const ox = vw.x * dpr, oy = vw.y * dpr;
    const s = scr * (L.preview.w / R.w); // px de pantalla por px de trabajo
    g.save();
    g.beginPath(); g.rect(ox, oy, L.preview.w * scr, L.preview.h * scr); g.clip();
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    g.setTransform(s, 0, 0, s, ox, oy);
    drawKind(g, st.tab === 'template' ? 'template' : 'color', R, s);
    g.setTransform(1, 0, 0, 1, ox, oy);
    if (st.tab === 'template') {
      C.exporter.drawNumbers(g, R.placement.items, (scr * L.preview.w) / L.img.w, L.img.x, L.img.y, st.tplStyle);
      drawZoomMarks(g, (scr * L.preview.w) / L.img.w, L.img.x, L.img.y);
    }
    g.restore();
    cv.hidden = false;
  }
  function fitView() {
    const r = pane();
    const L = st.layout;
    if (!L || r.w === 0) return;
    r.width = r.w; r.height = r.h;
    const pad = r.width < 500 ? 12 : 28;
    const s = Math.min((r.width - pad * 2) / L.preview.w, (r.height - pad * 2) / L.preview.h);
    vw.s = vw.fit = s;
    vw.x = (r.width - L.preview.w * s) / 2;
    vw.y = (r.height - L.preview.h * s) / 2;
    applyView();
  }
  function zoomAt(f, cx, cy) {
    const ns = Math.max(vw.fit * 0.8, Math.min(Math.max(vw.fit * 14, 4), vw.s * f));
    vw.x = cx - ((cx - vw.x) * ns) / vw.s;
    vw.y = cy - ((cy - vw.y) * ns) / vw.s;
    vw.s = ns;
    applyView();
  }
  const center = () => { const r = pane(); return [r.w / 2, r.h / 2]; };
  $('#zoom-in').addEventListener('click', () => zoomAt(1.5, ...center()));
  $('#zoom-out').addEventListener('click', () => zoomAt(1 / 1.5, ...center()));
  $('#zoom-fit').addEventListener('click', fitView);
  viewport.addEventListener('wheel', (e) => {
    if (st.tab === 'legend') return;
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    zoomAt(Math.exp(-e.deltaY * 0.0016), ...toPane(e.clientX - r.left, e.clientY - r.top));
  }, { passive: false });
  window.addEventListener('resize', () => { if (st.layout) fitView(); });

  const ptrs = new Map();
  let pinch = null, brushing = false, stroke = null, tapStart = null;
  viewport.addEventListener('pointerdown', (e) => {
    if (st.tab === 'legend' || e.target.closest('.cmp-split') || e.target.closest('.cmp-bar') || e.target.closest('.face-box')) return;
    tapStart = { x: e.clientX, y: e.clientY, n: ptrs.size };
    try { viewport.setPointerCapture(e.pointerId); } catch (_) { /* puntero sin captura posible */ }
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) {
      stroke = null;
      const [a, b] = [...ptrs.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
    } else if (brushing && st.tab === 'photo') {
      stroke = toPhoto(e);
      paintMask(stroke, stroke);
    } else {
      viewport.classList.add('dragging');
    }
  });
  viewport.addEventListener('pointermove', (e) => {
    const p = ptrs.get(e.pointerId);
    if (!p) return;
    const r = viewport.getBoundingClientRect();
    if (ptrs.size === 2 && pinch) {
      p.x = e.clientX; p.y = e.clientY;
      const [a, b] = [...ptrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      vw.x += mx - pinch.mx; vw.y += my - pinch.my;
      zoomAt(d / pinch.d, ...toPane(mx - r.left, my - r.top));
      pinch = { d, mx, my };
      return;
    }
    if (stroke) {
      const q = toPhoto(e);
      paintMask(stroke, q);
      stroke = q;
    } else {
      vw.x += e.clientX - p.x; vw.y += e.clientY - p.y;
      applyView();
    }
    p.x = e.clientX; p.y = e.clientY;
  });
  const endPtr = (e) => {
    // Un toque (sin arrastrar) sobre la imagen en "Deslizar" lleva la división a ese punto.
    if (e.type === 'pointerup' && tapStart && ptrs.size === 1 && tapStart.n === 0 && st.tab === 'compare' && st.cmp === 'slide' &&
        Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) < 5) setSplitFromX(e.clientX, true);
    ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = null;
    if (ptrs.size === 0) { stroke = null; viewport.classList.remove('dragging'); }
  };
  viewport.addEventListener('pointerup', endPtr);
  viewport.addEventListener('pointercancel', endPtr);
  viewport.addEventListener('dblclick', (e) => {
    if (st.tab === 'legend' || brushing) return;
    const r = viewport.getBoundingClientRect();
    if (vw.s > vw.fit * 1.5) fitView(); else zoomAt(3, ...toPane(e.clientX - r.left, e.clientY - r.top));
  });

  /* ---------- B) pincel de detalles ---------- */
  let tool = 'brush';
  function toPhoto(e) {
    const r = viewport.getBoundingClientRect(), L = st.layout;
    const px = (e.clientX - r.left - vw.x) / vw.s, py = (e.clientY - r.top - vw.y) / vw.s;
    return { x: L.crop.x + (px * L.crop.w) / L.preview.w, y: L.crop.y + (py * L.crop.h) / L.preview.h };
  }
  function paintMask(a, b) {
    const g = st.mask.getContext('2d');
    const rad = (+$('#brush-size').value * Math.max(st.photo.width, st.photo.height)) / 260;
    g.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
    g.strokeStyle = g.fillStyle = '#000';
    g.lineCap = 'round'; g.lineWidth = rad * 2;
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x + 0.01, b.y); g.stroke();
    if (tool !== 'erase') st.maskUsed = true;
    drawMaskOverlay();
    markDirty();
  }
  function drawMaskOverlay() {
    if (!st.layout || !st.mask) return;
    const L = st.layout, g = cvMask.getContext('2d');
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, cvMask.width, cvMask.height);
    g.drawImage(st.mask, L.crop.x, L.crop.y, L.crop.w, L.crop.h, 0, 0, cvMask.width, cvMask.height);
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = '#F2B53A';
    g.fillRect(0, 0, cvMask.width, cvMask.height);
    g.globalCompositeOperation = 'source-over';
  }
  function maskHasPaint() {
    if (!st.maskUsed) return false;
    const c = document.createElement('canvas');
    c.width = 160; c.height = Math.max(1, Math.round((160 * st.mask.height) / st.mask.width));
    c.getContext('2d').drawImage(st.mask, 0, 0, c.width, c.height);
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) return true;
    return false;
  }
  function updateMaskState() {
    st.maskUsed = maskHasPaint();
    const el = $('#mask-state');
    el.textContent = st.maskUsed ? 'Detalles marcados' : 'Nada marcado';
    if (st.params) updateDetailSum();
    el.classList.toggle('on', st.maskUsed);
  }
  // Resumen del grupo "Caras y detalles" cuando está cerrado.
  function updateDetailSum() {
    const p = [];
    p.push($('#faces-on').checked ? 'Caras cuidadas' : 'Sin cuidar caras');
    if ($('#ai-subject').checked) p.push('persona con más detalle');
    if ($('#ai-sharp').checked) p.push('limpieza con IA');
    if (st.maskUsed) p.push('detalles marcados');
    p.push('conservar ' + ['bajo', 'medio', 'alto'][st.params.detail]);
    $('#detail-sum').textContent = p.join(', ') + '.';
  }
  function setBrushing(on) {
    brushing = on;
    $('#brushbar').hidden = !on;
    viewport.classList.toggle('brushing', on);
    cvMask.hidden = false;
    renderFaces();
    if (on) { setTab('photo'); $('#viewport-hint').textContent = 'Pinta con un dedo; usa dos dedos o la rueda para hacer zoom.'; }
    else { $('#viewport-hint').textContent = 'Arrastra para moverte, usa la rueda o pellizca para hacer zoom.'; updateMaskState(); }
    requestAnimationFrame(fitViewIfNeeded);
  }
  let lastViewportH = 0;
  function fitViewIfNeeded() { const h = viewport.getBoundingClientRect().height; if (Math.abs(h - lastViewportH) > 2) { lastViewportH = h; fitView(); } }
  $('#brush-open').addEventListener('click', () => { setBrushing(true); if (window.innerWidth <= 900) viewport.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  $('#brush-done').addEventListener('click', () => setBrushing(false));
  $$('[data-tool]').forEach((b) => b.addEventListener('click', () => {
    tool = b.dataset.tool;
    $$('[data-tool]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  }));
  $('#mask-clear').addEventListener('click', () => {
    st.mask.getContext('2d').clearRect(0, 0, st.mask.width, st.mask.height);
    st.maskUsed = false; drawMaskOverlay(); updateMaskState(); markDirty();
  });

  /* ---------- pestañas ---------- */
  const split = $('#cmp-split'), handle = $('#cmp-handle');
  function setTab(t) {
    if (t !== 'photo' && brushing) setBrushing(false);
    st.tab = t;
    $$('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === t)));
    const legend = t === 'legend';
    $('#legend-view').hidden = !legend;
    wrap.hidden = legend;
    $$('.zoom .icon-btn').forEach((b) => { b.disabled = legend; });
    $('#viewport-hint').hidden = legend || t === 'compare';
    cvMask.hidden = t !== 'photo';
    cvTpl.hidden = t !== 'template';
    renderFaces();
    applyCompare();
    scheduleSharp();
  }
  // Modos de comparación: deslizar, lado a lado (zoom sincronizado), superponer y mapa de diferencias.
  function applyCompare() {
    const t = st.tab, on = t === 'compare', m = st.cmp;
    const wasSide = !$('#side').hidden;
    $('#cmp-bar').hidden = !on;
    $$('[data-cmp]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cmp === m)));
    const side = on && m === 'side';
    $('#side').hidden = !side;
    wrap.hidden = t === 'legend' || side;
    cvPhoto.hidden = !(t === 'photo' || (on && m !== 'side'));
    cvPhoto.style.filter = on && m === 'diff' ? 'grayscale(1) brightness(1.08) contrast(.85)' : '';
    cvCol.hidden = !(t === 'color' || (on && (m === 'slide' || m === 'overlay')));
    cvCol.style.clipPath = on && m === 'slide' ? `inset(0 0 0 ${st.split * 100}%)` : '';
    cvCol.style.opacity = on && m === 'overlay' ? String(+$('#cmp-op').value / 100) : '';
    split.hidden = !(on && m === 'slide');
    $('#cmp-op-wrap').hidden = !(on && m === 'overlay');
    $('#cmp-worst').hidden = !(on && m === 'diff');
    $('#cv-heat').hidden = !(on && m === 'diff');
    $('#face-chips').hidden = !(on && $('#face-chips').childElementCount);
    if (on && m === 'slide') updateCompare();
    if (on && m === 'diff') ensureHeat();
    if (side) {
      const L = st.layout;
      [['#side-a', cvPhoto], ['#side-b', cvCol]].forEach(([id, src]) => {
        const c = $(id);
        if (c.width !== L.preview.w || c.height !== L.preview.h || !c.dataset.v || c.dataset.v !== String(st.resultVersion)) {
          c.width = L.preview.w; c.height = L.preview.h;
          c.style.width = L.preview.w + 'px'; c.style.height = L.preview.h + 'px';
          c.getContext('2d').drawImage(src, 0, 0);
          c.dataset.v = String(st.resultVersion);
        }
      });
      $('#side').classList.toggle('vertical', pane().vertical);
    }
    if (side !== wasSide && st.layout) {
      // Al entrar o salir de lado a lado se reajusta al panel y se conserva el zoom relativo.
      const keepS = vw.s / vw.fit;
      fitView();
      if (keepS > 1.05) zoomAt(keepS, ...center());
    }
  }
  function ensureHeat() {
    const R = st.result, c = $('#cv-heat');
    if (!R || !R.fid) return;
    if (c.dataset.v === String(st.resultVersion)) return;
    const L = R.layout;
    const h = C.compare.heatCanvas(R.fid, L.preview.w, L.preview.h);
    c.width = L.preview.w; c.height = L.preview.h;
    c.getContext('2d').drawImage(h, 0, 0);
    c.dataset.v = String(st.resultVersion);
  }
  // Centra y acerca un punto (px de la vista previa) para que una zona de 'size' px ocupe buena parte del panel.
  function goTo(x, y, size) {
    const P = pane();
    const s = Math.max(vw.fit, Math.min(vw.fit * 8, (Math.min(P.w, P.h) * 0.4) / size));
    vw.s = s; vw.x = P.w / 2 - x * s; vw.y = P.h / 2 - y * s;
    applyView();
  }
  $$('[data-cmp]').forEach((b) => b.addEventListener('click', () => { st.cmp = b.dataset.cmp; applyCompare(); }));
  $('#cmp-op').addEventListener('input', applyCompare);
  $('#cmp-worst').addEventListener('click', () => {
    const R = st.result;
    if (!R || !R.fid) return;
    st.worstSeen = st.worstSeen || [];
    const spot = C.compare.worstSpot(R.fid, st.worstSeen);
    st.worstSeen.push(spot);
    if (st.worstSeen.length > 6) st.worstSeen.shift();
    goTo(spot.x, spot.y, spot.size);
    $('#cmp-worst').textContent = 'Siguiente zona que más difiere';
  });
  $$('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  // La división se dibuja en la pantalla (no dentro de la imagen) para que el tirador no crezca con el zoom.
  st.split = 0.5;
  function updateCompare() {
    const L = st.layout;
    if (!L) return;
    const v = st.split;
    cvCol.style.clipPath = `inset(0 0 0 ${v * 100}%)`;
    const P = pane();
    const x = vw.x + v * L.preview.w * vw.s;
    const top = Math.max(0, vw.y), bot = Math.min(P.h, vw.y + L.preview.h * vw.s);
    split.style.transform = `translateX(${x}px)`;
    split.style.top = top + 'px';
    split.style.height = Math.max(0, bot - top) + 'px';
    // Las etiquetas se esconden cuando no caben a su lado de la línea.
    split.querySelector('.cmp-tag-a').style.opacity = x - Math.max(0, vw.x) > 90 ? '1' : '0';
    split.querySelector('.cmp-tag-b').style.opacity = Math.min(P.w, vw.x + L.preview.w * vw.s) - x > 100 ? '1' : '0';
    handle.setAttribute('aria-valuenow', String(Math.round(v * 100)));
  }
  function setSplitFromX(clientX, animate) {
    const L = st.layout;
    if (!L) return;
    const r = viewport.getBoundingClientRect();
    st.split = Math.min(1, Math.max(0, (clientX - r.left - vw.x) / (L.preview.w * vw.s)));
    split.classList.toggle('animate', !!animate);
    updateCompare();
    if (animate) setTimeout(() => split.classList.remove('animate'), 260);
  }
  split.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    split.setPointerCapture(e.pointerId);
    split.classList.add('dragging');
    if (!e.target.closest('.cmp-handle')) setSplitFromX(e.clientX);
    const mv = (ev) => setSplitFromX(ev.clientX);
    const up = () => {
      split.classList.remove('dragging');
      split.removeEventListener('pointermove', mv); split.removeEventListener('pointerup', up); split.removeEventListener('pointercancel', up);
    };
    split.addEventListener('pointermove', mv); split.addEventListener('pointerup', up); split.addEventListener('pointercancel', up);
  });
  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const map = { ArrowLeft: -step, ArrowRight: step, ArrowDown: -step, ArrowUp: step };
    if (e.key in map) st.split = Math.min(1, Math.max(0, st.split + map[e.key]));
    else if (e.key === 'Home') st.split = 0;
    else if (e.key === 'End') st.split = 1;
    else return;
    e.preventDefault();
    updateCompare();
  });

  /* ---------- procesamiento ---------- */
  // ¿La foto es más chica que el tamaño de trabajo? Entonces se amplía, y ahí la IA ayuda.
  const needsSharp = (L) => L.work.w / L.crop.w >= 1.3;
  // Tipo de imagen a ojo rápido (como el motor): muchas zonas planas y poco grano = dibujo.
  function looksDrawn(L) {
    const s = Math.min(1, 384 / Math.max(L.crop.w, L.crop.h));
    const w = Math.max(8, Math.round(L.crop.w * s)), h = Math.max(8, Math.round(L.crop.h * s));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(st.photo, L.crop.x, L.crop.y, L.crop.w, L.crop.h, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const Y = (i) => 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    let flat = 0, tot = 0;
    for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
      const i = y * w + x;
      if (Math.abs(Y(i + 1) - Y(i - 1)) + Math.abs(Y(i + w) - Y(i - w)) < 6) flat++;
      tot++;
    }
    return flat / tot > 0.35;
  }
  async function workInputs(L, onProg) {
    const c = document.createElement('canvas');
    c.width = L.work.w; c.height = L.work.h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    const key = [st.photoName, st.photo.width, st.photo.height, L.crop.x, L.crop.y, L.crop.w, L.crop.h, L.work.w, L.work.h].map((v) => typeof v === 'number' ? Math.round(v) : v).join('|');
    let sharp = null;
    if (st.aiSharp && needsSharp(L)) {
      const model = looksDrawn(L) ? 'anime' : 'general';
      const ck = 'sr|' + model + '|' + key;
      try {
        if (!st.aiCache[ck]) {
          st.aiCache = {}; // una sola foto en memoria
          if (onProg) onProg('Mejorando la nitidez con IA', 0);
          st.aiCache[ck] = await C.upscale.enhance(st.photo, L.crop, L.work.w, L.work.h, model, (f) => onProg && onProg('Mejorando la nitidez con IA', f));
        }
        sharp = { canvas: st.aiCache[ck], model };
      } catch (err) {
        console.warn('Nitidez con IA', err);
      }
    }
    if (sharp) g.drawImage(sharp.canvas, 0, 0);
    else g.drawImage(st.photo, L.crop.x, L.crop.y, L.crop.w, L.crop.h, 0, 0, L.work.w, L.work.h);
    let subject = null;
    if (st.aiSubject) {
      const ck = 'seg|' + key;
      try {
        if (st.aiCache[ck] === undefined) {
          if (onProg) onProg('Buscando el sujeto principal', 1);
          const r = await C.faces.subject(c);
          st.aiCache[ck] = r.mask;
        }
        subject = st.aiCache[ck] ? st.aiCache[ck].slice() : null;
      } catch (err) {
        console.warn('Separar sujeto y fondo', err);
      }
    }
    const rgba = g.getImageData(0, 0, L.work.w, L.work.h).data;
    let mask = null;
    if (maskHasPaint()) {
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(st.mask, L.crop.x, L.crop.y, L.crop.w, L.crop.h, 0, 0, L.work.w, L.work.h);
      const md = g.getImageData(0, 0, L.work.w, L.work.h).data;
      mask = new Uint8Array(L.work.w * L.work.h);
      for (let i = 0; i < mask.length; i++) mask[i] = md[i * 4 + 3] > 40 ? 1 : 0;
    }
    const s = L.work.w / L.crop.w;
    const faces = facesInCrop(L).map((f) => ({
      x: (f.x - L.crop.x) * s, y: (f.y - L.crop.y) * s, w: f.w * s, h: f.h * s,
      kp: f.kp ? f.kp.map(([a, b]) => [(a - L.crop.x) * s, (b - L.crop.y) * s]) : null,
      lm: f.lm ? Object.fromEntries(Object.entries(f.lm).map(([k, P]) => [k, P.map(([a, b]) => [(a - L.crop.x) * s, (b - L.crop.y) * s])])) : null,
    }));
    return { rgba, mask, faces, subject, sharp: sharp ? sharp.model : null };
  }

  async function runProcess(L, inp, params, onProg) {
    const mmPerPx = L.img.w / L.work.w;
    const p = Object.assign({ maxEmPx: (9 * C.placement.PT) / mmPerPx, mmPerPx, minLineMm: 0.4 }, params);
    // El motor anterior no tenía modo automático: usa sus valores de siempre.
    if (p.engine === 'v1' && p.smooth === 'auto') p.smooth = p.autoBias ? 2 : 1;
    const job = { type: 'process', w: L.work.w, h: L.work.h, rgba: inp.rgba, mask: inp.mask, faces: inp.faces || null, subject: inp.subject || null, params: p };
    const transfer = [inp.rgba.buffer];
    if (inp.mask) transfer.push(inp.mask.buffer);
    if (inp.subject) transfer.push(inp.subject.buffer);
    const res = await call(job, transfer, onProg);
    st.workerLost = false;
    return res;
  }
  // Dibuja la plantilla o la vista coloreada (curvas con antialias) en un canvas de W×H px.
  // Capa que se está viendo: la plantilla completa, la base (capa 1) o los detalles (capa 2).
  const view = (R) => (R && st.layer !== 'all' && R.layers ? R.layers[st.layer] : R);
  // Caras en mm del lienzo (para las hojas ampliadas).
  function facesMm(L) {
    const k = L.img.w / L.crop.w;
    return facesInCrop(L).map((f) => ({ x: L.img.x + (f.x - L.crop.x) * k, y: L.img.y + (f.y - L.crop.y) * k, w: f.w * k, h: f.h * k }));
  }
  // Hojas ampliadas: de la plantilla completa o, por capas, de la capa de detalles.
  function zoomFor(R) {
    const V = st.layer !== 'all' && R.layers ? R.layers.detail : R;
    return C.exporter.pickZoomAreas(V, facesMm(R.layout), st.paper === 'letter' ? 'letter' : 'a4');
  }
  function updateZoomHelp() {
    const R = st.result;
    if (!R) return;
    const Z = (st.zoom = zoomFor(R));
    const on = $('#pdf-zoom').checked;
    $('#zoom-body').hidden = !on;
    const paper = st.paper === 'letter' ? 'Carta' : 'A4';
    $('#zoom-help').textContent = !Z
      ? 'Esta plantilla no tiene partes tan pequeñas, así que no hacen falta hojas ampliadas.'
      : `${Z.areas.length} ${Z.areas.length === 1 ? 'hoja' : 'hojas'} ${paper} ampliadas ×${Z.mag.toLocaleString('es', { maximumFractionDigits: 1 })}` +
        `${Z.areas.some((a) => a.face) ? ', con las caras' : ''}. En la plantilla se ven marcadas con las letras ${Z.areas[0].label} a ${Z.areas[Z.areas.length - 1].label}.` +
        (Z.left > 20 ? ` Quedan ${Z.left} números pequeños fuera de ellas.` : '');
    updatePdfSum();
  }
  // Resumen de lo que traerá el PDF con las opciones activas.
  function updatePdfSum() {
    const R = st.result;
    if (!R) return;
    const parts = [];
    if (st.layer !== 'all') parts.push('las dos capas con instrucciones');
    if ($('#pdf-zoom').checked && st.zoom && $('#pdf-template').checked) parts.push(`${st.zoom.areas.length} ${st.zoom.areas.length === 1 ? 'hoja ampliada' : 'hojas ampliadas'}`);
    $('#pdf-sum').textContent = parts.length ? `También incluye ${parts.join(' y ')}.` : '';
  }
  // Marcas de las hojas ampliadas sobre la vista de la plantilla (k = px por mm).
  function drawZoomMarks(g, k, ox, oy) {
    const Z = st.zoom;
    if (!Z || !$('#pdf-zoom').checked || st.layer === 'base') return;
    g.save();
    g.strokeStyle = 'rgba(20,107,87,.9)'; g.fillStyle = 'rgba(20,107,87,.95)';
    g.lineWidth = Math.max(1.5, 0.5 * k); g.setLineDash([3 * k, 2 * k]);
    g.font = `700 ${Math.max(12, 6 * k)}px Arial, sans-serif`;
    for (const a of Z.areas) {
      g.strokeRect((a.x - ox) * k, (a.y - oy) * k, a.w * k, a.h * k);
      g.fillText(a.label, (a.x - ox) * k + 2 * k, (a.y - oy) * k + 7 * k);
    }
    g.restore();
  }
  function paintResult(cv, kind, R0, W, H) {
    const R = view(R0);
    const L = R.layout;
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    const s = W / R.w;
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    g.setTransform(s, 0, 0, s, 0, 0);
    drawKind(g, kind, R, s);
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (kind === 'template') C.exporter.drawNumbers(g, R.placement.items, W / L.img.w, L.img.x, L.img.y, st.tplStyle);
    if (kind === 'template' && cv === cvTpl) drawZoomMarks(g, W / L.img.w, L.img.x, L.img.y);
    return g;
  }
  // Plantilla según el estilo elegido (con números, discretos, solo contornos o boceto) o vista coloreada.
  function drawKind(g, kind, R, s) {
    const mmPerWork = R.layout.img.w / R.w;
    if (kind === 'color') C.vector.drawColor(g, R, s);
    else if (st.tplStyle === 'sketch') C.vector.drawSketch(g, R, s, mmPerWork);
    else C.vector.drawTemplate(g, R, s, mmPerWork);
  }

  $('#settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!st.photo) return;
    if (brushing) setBrushing(false);
    const L = st.layout;
    try {
      showProgress('Preparando la foto', 0);
      const t0 = performance.now();
      const inp = await workInputs(L, sub(0, 0.2));
      const res = await runProcess(L, inp, st.params, sub(0.2, 0.85));
      res.stats.sharp = inp.sharp;
      const R = {
        w: res.w, h: res.h, regions: res.regions, geo: res.geo, base: res.base || null, stats: res.stats, layout: L,
        title: st.photoName.replace(/\.[^.]+$/, ''),
        palette: res.palette.map((p) => Object.assign({}, p, { hex: C.colors.rgbToHex(p.rgb), name: C.colors.colorName(p.rgb) })),
      };
      // Nombres repetidos: se numeran por tono (la paleta va de claro a oscuro, así que el 2 es más oscuro que el 1).
      const total = {}, seen = {};
      R.palette.forEach((p) => { total[p.name] = (total[p.name] || 0) + 1; });
      R.palette.forEach((p) => {
        if (total[p.name] < 2) return;
        const n = (seen[p.name] = (seen[p.name] || 0) + 1);
        if (n > 1) p.name += ' ' + n;
      });
      st.result = R;
      R.totalMs = Math.round(performance.now() - t0);
      finishResult(R);
      hideProgress();
      st.dirty = false;
      $('#stale').hidden = true;
      $('#stale-r').hidden = true;
      $('#run-btn').textContent = 'Actualizar plantilla';
      ['template', 'color', 'compare', 'legend'].forEach((t) => { $(`.tab[data-tab="${t}"]`).disabled = false; });
      setPanel('results');
      $('#panel').scrollTop = 0;
      setTab('template');
      if (window.innerWidth <= 900) $('#view-work').scrollIntoView({ behavior: 'smooth' });
    } catch (err) {
      hideProgress();
      if (!err.cancelled) { console.error(err); toast(err.message || 'Algo falló al procesar la foto.', 6000); }
    }
  });

  // Coloca números, dibuja las vistas y actualiza estadísticas y leyenda.
  function finishResult(R) {
    const L = R.layout;
    const mmPerPx = L.img.w / R.w;
    R.placement = C.placement.placeNumbers(R.regions, mmPerPx, { x: L.img.x, y: L.img.y }, { w: L.img.w, h: L.img.h });
    const total = R.w * R.h;
    let paintTotal = 0;
    R.palette.forEach((p) => { const f = C.exporter.paintFor(p.pixels, total, L.img); p.ml = f.ml; p.areaCm2 = f.areaCm2; paintTotal += f.ml; });
    R.paintTotal = paintTotal;
    R.summary = `Lienzo de ${fmtCm(L.page.w)} × ${fmtCm(L.page.h)} cm, ${R.palette.length} colores, ${R.stats.zones.toLocaleString('es')} zonas.`;
    // Las dos capas comparten paleta, números y forma de dibujarse con la plantilla completa.
    R.layers = null;
    st.layer = 'all'; // la fidelidad se mide con la plantilla completa; la capa elegida se vuelve a aplicar después
    if (R.base) {
      const B = R.base;
      const Rb = { w: R.w, h: R.h, geo: B.geo, regions: B.regions, palette: R.palette, layout: L, title: R.title };
      Rb.placement = C.placement.placeNumbers(B.regions, mmPerPx, { x: L.img.x, y: L.img.y }, { w: L.img.w, h: L.img.h });
      const Rd = { w: R.w, h: R.h, geo: R.geo, regions: R.regions, palette: R.palette, layout: L, title: R.title, only: B.detail };
      Rd.placement = { items: R.placement.items.filter((it) => B.detail[it.zone]), stats: R.placement.stats };
      R.layers = { base: Rb, detail: Rd, detailZones: B.detailZones };
    }
    $('#layers-on').disabled = !R.layers;
    if (!R.layers) $('#layers-on').checked = false;
    st.result = R;

    paintResult(cvTpl, 'template', R, L.preview.w, L.preview.h);
    paintResult(cvCol, 'color', R, L.preview.w, L.preview.h);
    scheduleSharp();
    {
      const W = L.preview.w, H = L.preview.h;
      const a = cvPhoto.getContext('2d').getImageData(0, 0, W, H).data;
      const c = cvCol.getContext('2d').getImageData(0, 0, W, H).data;
      R.fid = C.compare.analyze(a, c, W, H);
      st.resultVersion++;
      st.worstSeen = [];
      $('#cmp-worst').textContent = 'Ir a la zona que más difiere';
      const num = (v, d) => v.toLocaleString('es', { maximumFractionDigits: d, minimumFractionDigits: d });
      $('#s-fid').textContent = R.fid.pct + ' %';
      $('#s-fid-help').textContent = `Color: diferencia media ΔE ${num(R.fid.dE, 1)} (menos es mejor; por debajo de 3 casi no se nota). ` +
        `Formas y sombras: SSIM ${num(R.fid.ssim, 2)} (1 = idéntico). Más colores y zonas más pequeñas suben la fidelidad.`;
    }
    applyLayer(false);

    const z = R.stats.zones;
    const diff = z <= 350 ? 'Fácil' : z <= 750 ? 'Media' : z <= 1300 ? 'Alta' : 'Muy alta';
    $('#s-zones').textContent = z.toLocaleString('es');
    $('#s-colors').textContent = R.palette.length;
    $('#s-diff').textContent = diff;
    $('#s-paint').textContent = '≈ ' + C.exporter.mlText(paintTotal);
    const ps = R.placement.stats;
    const notes = [];
    const s = R.stats;
    if (s.engine === 'v2') {
      const grain = s.noise < 1.2 ? 'sin grano' : s.noise < 2.5 ? 'con poco grano' : s.noise < 4.5 ? 'con grano medio' : 'con mucho grano';
      notes.push(`${s.imageType === 'ilustracion' ? 'Ilustración' : 'Foto'} ${grain}; suavizado ${st.params.smooth === 'auto' ? 'automático: ' : ''}${s.smoothing}.`);
      if (s.detailPct) notes.push(`Líneas finas y brillos protegidos: ${s.detailPct.toLocaleString('es')} % de la imagen.`);
      if (s.sharp) notes.push(`Foto pequeña limpiada y ampliada con IA (${s.sharp === 'anime' ? 'modelo para dibujos' : 'modelo para fotos'}).`);
      if (s.subjectPct) notes.push(`Sujeto principal: ${s.subjectPct} % de la imagen, con más detalle que el fondo.`);
      if (s.faces) notes.push(`${s.faces} ${s.faces === 1 ? 'cara cuidada' : 'caras cuidadas'} con más detalle${s.skinColors ? ` y ${s.skinColors} colores reservados para la piel` : ''}.`);
      if (s.paletteMerged) notes.push(`Se unieron ${s.paletteMerged} tonos casi iguales${s.paletteAdded ? ` y se añadieron ${s.paletteAdded} colores poco frecuentes` : ''}.`);
    }
    if (ps.leaders) notes.push(`${ps.leaders} zonas muy pequeñas llevan su número afuera, unido con una línea guía.`);
    if (R.stats.keptDetails) notes.push(`Se conservaron ${R.stats.keptDetails} detalles pequeños por su contraste.`);
    if (ps.unresolved) notes.push(`${ps.unresolved} números no tienen espacio libre; revisa esas zonas con zoom.`);
    $('#s-note').textContent = notes.join(' ');
    renderLegend(R);
    renderFaceChips();
    applyCompare();
    window.__canvify = { result: R, overlaps: C.placement.countOverlaps(R.placement.items) };
  }
  const fmtCm = (mm) => (mm / 10).toLocaleString('es', { maximumFractionDigits: 1 });

  function renderLegend(R) {
    const rows = R.palette.map((p, i) => `
      <tr>
        <td class="num"><span class="num-badge" style="background:${p.hex};color:${C.colors.inkFor(p.rgb)}">${i + 1}</span></td>
        <td>${p.name}</td>
        <td class="hex">${p.hex}</td>
        <td class="r">${p.zones}</td>
        <td class="r">≈ ${C.exporter.mlText(p.ml)}</td>
      </tr>`).join('');
    $('#legend-view').innerHTML = `
      <div class="legend-head">
        <h2>Leyenda de colores</h2>
        <p>${R.summary}</p>
      </div>
      <table class="legend-table">
        <thead><tr><th>Nº</th><th>Color</th><th>HEX</th><th class="r">Zonas</th><th class="r">Pintura</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="field-help">Pintura estimada para dos capas de acrílico, en total ${C.exporter.mlText(R.paintTotal)}. Conviene tener un poco más de los colores con más zonas.</p>`;
  }

  /* ---------- descargas ---------- */
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const baseName = () => {
    const L = st.result.layout;
    const t = (st.result.title || 'foto').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 40) || 'foto';
    return `canvify-${t}-${Math.round(L.page.w / 10)}x${Math.round(L.page.h / 10)}`;
  };
  function guardStale() {
    if (st.dirty) toast('Ojo: descargas la versión anterior. Pulsa "Actualizar plantilla" para aplicar los cambios.', 4500);
  }

  // Pintar por capas: interruptor + elegir qué capa se ve (y se exporta en PNG).
  function syncLayerUi() {
    const R = st.result, Ls = R && R.layers, on = $('#layers-on').checked && !!Ls;
    $('#layer-body').hidden = !on;
    $$('[data-layer]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.layer === st.layer)));
    if (on) {
      $('#layer-help').textContent = st.layer === 'base'
        ? `Capa 1: ${Ls.base.regions.n.toLocaleString('es')} zonas grandes para cubrir todo el lienzo. Píntala primero y deja secar.`
        : `Capa 2: ${Ls.detailZones.toLocaleString('es')} zonas que se pintan encima de la base seca. El PDF explica cómo pasarla al lienzo (papel de transferencia o acetato).`;
    }
  }
  function applyLayer(repaint) {
    const on = $('#layers-on').checked && !!(st.result && st.result.layers);
    st.layer = on ? st.layerPick || 'base' : 'all';
    syncLayerUi();
    updateZoomHelp();
    if (st.result && repaint !== false) {
      const L = st.result.layout;
      paintResult(cvTpl, 'template', st.result, L.preview.w, L.preview.h);
      paintResult(cvCol, 'color', st.result, L.preview.w, L.preview.h);
      if (st.tab !== 'template' && st.tab !== 'color') setTab('template'); else scheduleSharp();
    } else if (st.result && st.layer !== 'all') {
      const L = st.result.layout;
      paintResult(cvTpl, 'template', st.result, L.preview.w, L.preview.h);
      paintResult(cvCol, 'color', st.result, L.preview.w, L.preview.h);
      scheduleSharp();
    }
  }
  $('#layers-on').addEventListener('change', () => applyLayer());
  $$('[data-layer]').forEach((b) => b.addEventListener('click', () => { st.layerPick = b.dataset.layer; applyLayer(); }));
  $('#pdf-zoom').addEventListener('change', () => {
    updateZoomHelp();
    if (st.result) { const L = st.result.layout; paintResult(cvTpl, 'template', st.result, L.preview.w, L.preview.h); scheduleSharp(); }
  });
  ['#pdf-template', '#pdf-color', '#pdf-legend'].forEach((id) => $(id).addEventListener('change', updatePdfSum));
  $$('[data-ptab]').forEach((b) => b.addEventListener('click', () => {
    setPanel(b.dataset.ptab);
    $('#panel').scrollTop = 0;
    // En el celular el panel va debajo de la imagen: volver al inicio de la pestaña.
    const meta = $('.photo-meta');
    if (window.innerWidth <= 900 && meta.getBoundingClientRect().top < 0) meta.scrollIntoView({ block: 'start' });
  }));
  $('#stale-run').addEventListener('click', () => $('#run-btn').click());

  const TSTYLE_HELP = {
    numbers: 'La plantilla clásica: cada zona lleva el número de su color.',
    small: 'Números pequeños y grises: se notan menos bajo pinturas claras.',
    none: 'Solo los contornos, sin números. Usa la vista coloreada como guía.',
    sketch: 'Solo las líneas principales de la imagen, como un dibujo a lápiz.',
  };
  $$('[data-tstyle]').forEach((b) => b.addEventListener('click', () => {
    st.tplStyle = b.dataset.tstyle;
    $$('[data-tstyle]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    $('#tstyle-help').textContent = TSTYLE_HELP[st.tplStyle];
    if (st.result) { const L = st.result.layout; paintResult(cvTpl, 'template', st.result, L.preview.w, L.preview.h); setTab('template'); }
  }));
  $$('[data-paper]').forEach((b) => b.addEventListener('click', () => {
    st.paper = b.dataset.paper;
    $$('[data-paper]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    $('#paper-help').textContent = st.paper === 'full'
      ? 'Una hoja del tamaño del lienzo, para llevar a una imprenta.'
      : `La plantilla se divide en hojas ${st.paper === 'a4' ? 'A4' : 'Carta'} para tu impresora, con guías para unirlas.`;
    if (st.result) { updateZoomHelp(); const L = st.result.layout; paintResult(cvTpl, 'template', st.result, L.preview.w, L.preview.h); scheduleSharp(); }
  }));

  $('#dl-pdf').addEventListener('click', async () => {
    if (!st.result) return;
    const include = { template: $('#pdf-template').checked, color: $('#pdf-color').checked, legend: $('#pdf-legend').checked };
    if (!include.template && !include.color && !include.legend) { toast('Elige al menos una parte para el PDF.'); return; }
    guardStale();
    try {
      showProgress('Preparando el PDF', 0);
      const zoom = include.template && $('#pdf-zoom').checked ? zoomFor(st.result) : null;
      const blob = await C.exporter.buildPdf(st.result, { paper: st.paper, include, style: st.tplStyle, layers: st.layer !== 'all', zoom }, (s, p) => showProgress(s, p));
      download(blob, `${baseName()}${st.layer !== 'all' ? '-capas' : ''}${st.paper === 'full' ? '' : '-' + st.paper}.pdf`);
      hideProgress();
      toast('PDF descargado.');
    } catch (err) {
      hideProgress();
      if (!err.cancelled) { console.error(err); toast('No se pudo crear el PDF: ' + err.message, 6000); }
    }
  });

  $$('[data-png]').forEach((b) => b.addEventListener('click', async () => {
    if (!st.result) return;
    const kind = b.dataset.png;
    guardStale();
    try {
      let cv;
      if (kind === 'legend') {
        cv = C.exporter.legendCanvas(st.result);
      } else {
        showProgress('Preparando la imagen', 0);
        await new Promise((r) => setTimeout(r, 30));
        const L = st.result.layout;
        // 300 ppp, con tope de 16,7 MP (límite de canvas en iPhone/iPad).
        const d = C.exporter.pxFor(L.img, 300, 16.7e6);
        cv = document.createElement('canvas');
        paintResult(cv, kind, st.result, d.w, d.h);
        showProgress('Guardando PNG', 0.95);
      }
      const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
      if (!blob) throw new Error('el navegador no pudo crear la imagen');
      const layerSfx = kind !== 'legend' && st.layer !== 'all' ? (st.layer === 'base' ? '-capa1-base' : '-capa2-detalles') : '';
      download(blob, `${baseName()}-${{ template: { numbers: 'plantilla', small: 'plantilla-discreta', none: 'contornos', sketch: 'boceto' }[st.tplStyle], color: 'coloreada', legend: 'leyenda' }[kind]}${layerSfx}.png`);
      hideProgress();
      toast('Imagen descargada.');
    } catch (err) {
      hideProgress();
      if (!err.cancelled) { console.error(err); toast('No se pudo crear la imagen: ' + err.message, 6000); }
    }
  }));

  /* ---------- M) app instalable y sin conexión ---------- */
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  syncControls();
  // Ganchos para pruebas automáticas.
  window.CanvifyApp = { loadFile, state: st };
})();
