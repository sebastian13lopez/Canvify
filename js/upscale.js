/* Canvify — más nitidez con IA, en el propio dispositivo.
 * Red Real-ESRGAN compacta (SRVGGNetCompact, licencia BSD-3, de Xintao Wang): una cadena de
 * convoluciones 3×3 con PReLU que aumenta la resolución ×4 y a la vez quita ruido y los cuadritos
 * del JPEG, sin inventar contenido nuevo. Se ejecuta en la tarjeta gráfica con WebGPU, por
 * mosaicos, y no necesita ninguna biblioteca. Sin WebGPU, la opción no se ofrece.
 *
 * Modelos (pesos convertidos a float16 en vendor/realesrgan):
 *   general — realesr-general-x4v3 (32 capas): fotos.
 *   anime   — realesr-animevideov3 (16 capas): dibujos, cómics e ilustraciones.
 */
(function () {
  'use strict';
  const C = (window.Canvify = window.Canvify || {});
  const MODELS = { general: { file: 'realesr-general-x4v3.bin', numConv: 32 }, anime: { file: 'realesr-animevideov3.bin', numConv: 16 } };
  const NF = 64, UP = 4;
  const TILE = 128; // píxeles útiles por lado de cada mosaico (de entrada)

  const base = (p) => new URL(p, document.baseURI).href;
  const supported = () => !!(navigator.gpu);

  const CONV = /* wgsl */`
struct P { inC: u32, outC: u32, W: u32, H: u32, act: u32, wOff: u32, bOff: u32, aOff: u32 };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> src: array<f32>;
@group(0) @binding(2) var<storage, read_write> dst: array<f32>;
@group(0) @binding(3) var<storage, read> wv: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> wf: array<f32>;
var<workgroup> tileIn: array<f32, 100>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) g: vec3<u32>, @builtin(local_invocation_id) l: vec3<u32>, @builtin(workgroup_id) wg: vec3<u32>) {
  let x = i32(g.x); let y = i32(g.y);
  let W = i32(p.W); let H = i32(p.H);
  let inside = x < W && y < H;
  let og0 = wg.z * 4u; // 4 grupos de 4 canales de salida = 16 canales por hilo
  var a0 = vec4<f32>(0.0); var a1 = vec4<f32>(0.0); var a2 = vec4<f32>(0.0); var a3 = vec4<f32>(0.0);
  let bx = i32(wg.x * 8u) - 1; let by = i32(wg.y * 8u) - 1;
  let li = l.y * 8u + l.x;
  let HW = u32(W * H);
  for (var ic = 0u; ic < p.inC; ic++) {
    // Carga el bloque 10×10 de este canal en memoria compartida (con ceros fuera de la imagen).
    for (var t = li; t < 100u; t += 64u) {
      let tx = bx + i32(t % 10u); let ty = by + i32(t / 10u);
      var v = 0.0;
      if (tx >= 0 && ty >= 0 && tx < W && ty < H) { v = src[ic * HW + u32(ty * W + tx)]; }
      tileIn[t] = v;
    }
    workgroupBarrier();
    let nOG = p.outC / 4u;
    for (var k = 0u; k < 9u; k++) {
      let v = tileIn[(l.y + k / 3u) * 10u + l.x + k % 3u];
      let wi = (og0 * p.inC + ic) * 9u + k;
      let st = p.inC * 9u;
      a0 += v * wv[p.wOff + wi];
      if (og0 + 1u < nOG) { a1 += v * wv[p.wOff + wi + st]; }
      if (og0 + 2u < nOG) { a2 += v * wv[p.wOff + wi + 2u * st]; }
      if (og0 + 3u < nOG) { a3 += v * wv[p.wOff + wi + 3u * st]; }
    }
    workgroupBarrier();
  }
  if (!inside) { return; }
  let pix = u32(y * W + x);
  var acc = array<vec4<f32>, 4>(a0, a1, a2, a3);
  for (var j = 0u; j < 4u; j++) {
    let og = og0 + j;
    if (og * 4u >= p.outC) { break; }
    for (var c = 0u; c < 4u; c++) {
      let oc = og * 4u + c;
      var v = acc[j][c] + wf[p.bOff + oc];
      if (p.act == 1u && v < 0.0) { v = v * wf[p.aOff + oc]; }
      dst[oc * HW + pix] = v;
    }
  }
}`;

  // Reordena los píxeles (PixelShuffle ×4), suma la imagen original ampliada y empaqueta RGBA8.
  const SHUF = /* wgsl */`
struct Q { W: u32, H: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var<uniform> q: Q;
@group(0) @binding(1) var<storage, read> feat: array<f32>;
@group(0) @binding(2) var<storage, read> inp: array<f32>;
@group(0) @binding(3) var<storage, read_write> outp: array<u32>;
@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let OW = q.W * 4u; let OH = q.H * 4u;
  if (g.x >= OW || g.y >= OH) { return; }
  let x = g.x / 4u; let y = g.y / 4u; let i = g.y % 4u; let j = g.x % 4u;
  let HW = q.W * q.H; let pix = y * q.W + x;
  var o = 0u;
  for (var ch = 0u; ch < 3u; ch++) {
    let v = clamp(feat[(ch * 16u + i * 4u + j) * HW + pix] + inp[ch * HW + pix], 0.0, 1.0);
    o = o | (u32(round(v * 255.0)) << (ch * 8u));
  }
  outp[g.y * OW + g.x] = o | (255u << 24u);
}`;

  let devP = null;
  function device() {
    if (!devP) {
      devP = (async () => {
        const ad = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!ad) throw new Error('Sin adaptador WebGPU');
        const dev = await ad.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: Math.min(ad.limits.maxStorageBufferBindingSize, 256 << 20), maxBufferSize: Math.min(ad.limits.maxBufferSize, 256 << 20) } });
        dev.lost.then(() => { devP = null; nets = {}; });
        return dev;
      })();
      devP.catch(() => { devP = null; });
    }
    return devP;
  }

  const f16 = (h) => {
    const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
    if (e === 0) return s * m * 5.960464477539063e-8;
    if (e === 31) return m ? NaN : s * Infinity;
    return s * (1 + m / 1024) * Math.pow(2, e - 15);
  };

  // Pesos: por capa, [w reordenado como (oc/4, ic, 9, 4)] [bias oc] [prelu oc (si hay)], todo float16.
  let nets = {};
  async function loadNet(name) {
    if (nets[name]) return nets[name];
    const M = MODELS[name];
    const dev = await device();
    const buf = await fetch(base('vendor/realesrgan/' + M.file)).then((r) => { if (!r.ok) throw new Error('No se pudo cargar el modelo'); return r.arrayBuffer(); });
    const h16 = new Uint16Array(buf);
    const layers = [];
    const nL = M.numConv + 2;
    let o = 0;
    const vecs = [], flts = [];
    let vOff = 0, fOff = 0;
    for (let i = 0; i < nL; i++) {
      const inC = i === 0 ? 3 : NF, outC = i === nL - 1 ? 3 * UP * UP : NF, act = i < nL - 1 ? 1 : 0;
      const nw = outC * inC * 9;
      const w = new Float32Array(nw);
      for (let t = 0; t < nw; t++) w[t] = f16(h16[o + t]);
      o += nw;
      const b = new Float32Array(outC); for (let t = 0; t < outC; t++) b[t] = f16(h16[o + t]); o += outC;
      let a = null;
      if (act) { a = new Float32Array(outC); for (let t = 0; t < outC; t++) a[t] = f16(h16[o + t]); o += outC; }
      layers.push({ inC, outC, act, wOff: vOff, bOff: fOff, aOff: fOff + outC });
      vecs.push(w); vOff += nw / 4;
      flts.push(b); if (a) flts.push(a); fOff += outC * (a ? 2 : 1);
    }
    if (o !== h16.length) throw new Error('Modelo con tamaño inesperado');
    const cat = (arrs, n) => { const r = new Float32Array(n); let k = 0; for (const a of arrs) { r.set(a, k); k += a.length; } return r; };
    const mk = (data) => { const b = dev.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); dev.queue.writeBuffer(b, 0, data); return b; };
    const wBuf = mk(cat(vecs, vOff * 4)), fBuf = mk(cat(flts, fOff));
    const conv = dev.createComputePipeline({ layout: 'auto', compute: { module: dev.createShaderModule({ code: CONV }), entryPoint: 'main' } });
    const shuf = dev.createComputePipeline({ layout: 'auto', compute: { module: dev.createShaderModule({ code: SHUF }), entryPoint: 'main' } });
    nets[name] = { dev, layers, wBuf, fBuf, conv, shuf, halo: nL };
    return nets[name];
  }

  // Ejecuta la red sobre un bloque RGB (Float32 planar, 0..1) de W×H y devuelve RGBA8 de 4W×4H.
  async function runTile(net, planar, W, H) {
    const { dev, layers } = net;
    const n = W * H;
    const mk = (bytes, extra) => dev.createBuffer({ size: Math.max(16, bytes), usage: GPUBufferUsage.STORAGE | (extra || 0) });
    const inBuf = mk(n * 3 * 4, GPUBufferUsage.COPY_DST);
    dev.queue.writeBuffer(inBuf, 0, planar);
    const A = mk(n * NF * 4), B = mk(n * NF * 4);
    const outBytes = n * 16 * 4;
    const outBuf = mk(outBytes, GPUBufferUsage.COPY_SRC);
    const read = dev.createBuffer({ size: outBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = dev.createCommandEncoder();
    const uniforms = [];
    let src = inBuf, dst = A;
    for (const Ly of layers) {
      const u = dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      dev.queue.writeBuffer(u, 0, new Uint32Array([Ly.inC, Ly.outC, W, H, Ly.act, Ly.wOff, Ly.bOff, Ly.aOff]));
      uniforms.push(u);
      const bg = dev.createBindGroup({ layout: net.conv.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: u } }, { binding: 1, resource: { buffer: src } }, { binding: 2, resource: { buffer: dst } },
        { binding: 3, resource: { buffer: net.wBuf } }, { binding: 4, resource: { buffer: net.fBuf } }] });
      const pass = enc.beginComputePass();
      pass.setPipeline(net.conv); pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8), Math.ceil(Ly.outC / 16));
      pass.end();
      src = dst; dst = dst === A ? B : A;
    }
    const u = dev.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    dev.queue.writeBuffer(u, 0, new Uint32Array([W, H, 0, 0]));
    uniforms.push(u);
    const bg = dev.createBindGroup({ layout: net.shuf.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: u } }, { binding: 1, resource: { buffer: src } }, { binding: 2, resource: { buffer: inBuf } }, { binding: 3, resource: { buffer: outBuf } }] });
    const pass = enc.beginComputePass();
    pass.setPipeline(net.shuf); pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(W * 4 / 16), Math.ceil(H * 4 / 16));
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, read, 0, outBytes);
    dev.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const out = new Uint8ClampedArray(read.getMappedRange().slice(0));
    read.unmap();
    for (const b of [inBuf, A, B, outBuf, read, ...uniforms]) b.destroy();
    return out;
  }

  /**
   * Amplía la región (sx, sy, sw, sh) de src y la dibuja en un canvas de dw×dh.
   * Trabaja por mosaicos con un margen igual al alcance de la red, así no quedan costuras.
   */
  async function enhance(src, rect, dw, dh, model, onStep) {
    const net = await loadNet(model);
    const { x: sx, y: sy, w: sw, h: sh } = rect;
    // Entrada: la foto a su resolución, pero no más de un tercio del tamaño de trabajo (la red
    // amplía ×4 y luego se reduce al tamaño final; más entrada solo costaría tiempo).
    const k = Math.min(1, Math.ceil(dw / 3) / sw);
    const iw = Math.max(1, Math.round(sw * k)), ih = Math.max(1, Math.round(sh * k));
    const ic = document.createElement('canvas'); ic.width = iw; ic.height = ih;
    const ig = ic.getContext('2d', { willReadFrequently: true });
    ig.imageSmoothingQuality = 'high';
    ig.drawImage(src, sx, sy, sw, sh, 0, 0, iw, ih);
    const px = ig.getImageData(0, 0, iw, ih).data;
    const out = document.createElement('canvas'); out.width = dw; out.height = dh;
    const og = out.getContext('2d');
    og.imageSmoothingQuality = 'high';
    const tc = document.createElement('canvas'), tg = tc.getContext('2d');
    const halo = net.halo, s = dw / (iw * UP);
    const nx = Math.ceil(iw / TILE), ny = Math.ceil(ih / TILE);
    let done = 0;
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      const x0 = tx * TILE, y0 = ty * TILE, x1 = Math.min(iw, x0 + TILE), y1 = Math.min(ih, y0 + TILE);
      const ax = Math.max(0, x0 - halo), ay = Math.max(0, y0 - halo), bx = Math.min(iw, x1 + halo), by = Math.min(ih, y1 + halo);
      const W = bx - ax, H = by - ay, n = W * H;
      const planar = new Float32Array(n * 3);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const q = ((ay + y) * iw + ax + x) * 4, t = y * W + x;
        planar[t] = px[q] / 255; planar[n + t] = px[q + 1] / 255; planar[2 * n + t] = px[q + 2] / 255;
      }
      const rgba = await runTile(net, planar, W, H);
      tc.width = W * UP; tc.height = H * UP;
      tg.putImageData(new ImageData(rgba, W * UP, H * UP), 0, 0);
      // Parte útil del mosaico (más 2 px de solape, idénticos en ambos lados, para que no haya juntas).
      const ux0 = Math.max(ax, x0 - 2), uy0 = Math.max(ay, y0 - 2), ux1 = Math.min(bx, x1 + 2), uy1 = Math.min(by, y1 + 2);
      og.drawImage(tc, (ux0 - ax) * UP, (uy0 - ay) * UP, (ux1 - ux0) * UP, (uy1 - uy0) * UP,
        ux0 * UP * s, uy0 * UP * s, (ux1 - ux0) * UP * s, (uy1 - uy0) * UP * s);
      done++;
      if (onStep) onStep(done / (nx * ny));
    }
    return out;
  }

  C.upscale = { supported, enhance, loadNet };
})();
