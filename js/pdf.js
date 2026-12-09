/*
 * Canvify — generador de PDF mínimo, sin librerías externas.
 * Admite páginas de cualquier tamaño, imágenes comprimidas (FlateDecode),
 * texto con Helvetica, rectángulos, líneas, recortes y formularios vectoriales
 * (dibujos reutilizables, comprimidos). Todo en milímetros.
 */
(function () {
  'use strict';
  const C = (window.Canvify = window.Canvify || {});
  const MM = 72 / 25.4;

  const WIN = { '€': 0x80, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '≈': 0x7e, '×': 0xd7 };
  function encodeText(s) {
    let out = '';
    for (const ch of s) {
      let c = ch.codePointAt(0);
      if (WIN[ch] !== undefined) c = WIN[ch];
      else if (c > 255) c = 0x3f;
      const b = String.fromCharCode(c);
      out += b === '(' || b === ')' || b === '\\' ? '\\' + b : b;
    }
    return out;
  }
  const n2 = (v) => (Math.round(v * 100) / 100).toString();

  class Page {
    constructor(wMm, hMm, doc) { this.w = wMm; this.h = hMm; this.doc = doc; this.ops = []; this.images = new Set(); }
    _y(y) { return (this.h - y) * MM; }
    save() { this.ops.push('q'); return this; }
    restore() { this.ops.push('Q'); return this; }
    clip(x, y, w, h) { this.ops.push(`${n2(x * MM)} ${n2(this._y(y + h))} ${n2(w * MM)} ${n2(h * MM)} re W n`); return this; }
    image(name, x, y, w, h) {
      this.images.add(name);
      this.ops.push(`q ${n2(w * MM)} 0 0 ${n2(h * MM)} ${n2(x * MM)} ${n2(this._y(y + h))} cm /${name} Do Q`);
      return this;
    }
    /** Coloca un formulario vectorial (ver PdfDoc.addForm) dentro del rectángulo x,y,w,h (mm). */
    form(name, x, y, w, h) {
      const F = this.doc.forms.find((f) => f.name === name);
      this.images.add(name);
      this.ops.push(`q ${(w * MM) / F.w} 0 0 ${(h * MM) / F.h} ${n2(x * MM)} ${n2(this._y(y + h))} cm /${name} Do Q`);
      return this;
    }
    fillColor(rgb) { this.ops.push(`${n2(rgb[0] / 255)} ${n2(rgb[1] / 255)} ${n2(rgb[2] / 255)} rg`); return this; }
    strokeColor(rgb) { this.ops.push(`${n2(rgb[0] / 255)} ${n2(rgb[1] / 255)} ${n2(rgb[2] / 255)} RG`); return this; }
    lineWidth(mm) { this.ops.push(`${n2(mm * MM)} w`); return this; }
    dash(onMm, offMm) { this.ops.push(onMm ? `[${n2(onMm * MM)} ${n2(offMm * MM)}] 0 d` : '[] 0 d'); return this; }
    rect(x, y, w, h, mode) {
      this.ops.push(`${n2(x * MM)} ${n2(this._y(y + h))} ${n2(w * MM)} ${n2(h * MM)} re ${mode || 'f'}`);
      return this;
    }
    line(x1, y1, x2, y2) { this.ops.push(`${n2(x1 * MM)} ${n2(this._y(y1))} m ${n2(x2 * MM)} ${n2(this._y(y2))} l S`); return this; }
    circle(cx, cy, r, mode) {
      const k = 0.5523 * r;
      const P = (x, y) => `${n2(x * MM)} ${n2(this._y(y))}`;
      this.ops.push(`${P(cx + r, cy)} m ${P(cx + r, cy - k)} ${P(cx + k, cy - r)} ${P(cx, cy - r)} c ` +
        `${P(cx - k, cy - r)} ${P(cx - r, cy - k)} ${P(cx - r, cy)} c ${P(cx - r, cy + k)} ${P(cx - k, cy + r)} ${P(cx, cy + r)} c ` +
        `${P(cx + k, cy + r)} ${P(cx + r, cy + k)} ${P(cx + r, cy)} c ${mode || 'f'}`);
      return this;
    }
    /** x,y = punto de la línea base (mm). size en pt. align: left|center|right (center/right solo para cifras). */
    text(str, x, y, sizePt, opt) {
      const o = opt || {};
      const font = o.bold ? 'F2' : 'F1';
      let xx = x;
      if (o.align === 'center' || o.align === 'right') {
        const wMm = 0.556 * sizePt * 0.3528 * String(str).length;
        xx = o.align === 'center' ? x - wMm / 2 : x - wMm;
      }
      if (o.color) this.fillColor(o.color);
      this.ops.push(`BT /${font} ${n2(sizePt)} Tf ${n2(xx * MM)} ${n2(this._y(y))} Td (${encodeText(String(str))}) Tj ET`);
      return this;
    }
  }

  class PdfDoc {
    constructor(title) { this.title = title || 'Canvify'; this.pages = []; this.images = []; this.forms = []; }
    addPage(wMm, hMm) { const p = new Page(wMm, hMm, this); this.pages.push(p); return p; }
    /** Formulario vectorial: ops en un sistema de w×h unidades (y hacia arriba). */
    addForm(w, h, ops) {
      const name = 'Fm' + (this.forms.length + 1);
      this.forms.push({ name, w, h, ops });
      return name;
    }
    /** data: bytes ya comprimidos con zlib (deflate). */
    addImage(width, height, colorSpace, data) {
      const name = 'Im' + (this.images.length + 1);
      this.images.push({ name, width, height, colorSpace, data });
      return name;
    }
    async toBlob() {
      const z = async (str) => {
        const u = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) u[i] = str.charCodeAt(i) & 255;
        const cs = new CompressionStream('deflate');
        return new Uint8Array(await new Response(new Blob([u]).stream().pipeThrough(cs)).arrayBuffer());
      };
      const formData = [];
      for (const f of this.forms) formData.push(await z(f.ops));
      const pageData = [];
      for (const p of this.pages) pageData.push(await z(p.ops.join('\n')));
      const parts = [];
      let pos = 0;
      const offsets = [];
      const enc = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
      const push = (u) => { parts.push(u); pos += u.length; };
      const obj = (id, body) => { offsets[id] = pos; push(enc(`${id} 0 obj\n`)); if (typeof body === 'string') push(enc(body)); else body.forEach((b) => push(typeof b === 'string' ? enc(b) : b)); push(enc('\nendobj\n')); };

      push(enc('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));
      // Numeración: 1 catálogo, 2 páginas, 3-4 fuentes, 5 info, luego imágenes y páginas.
      let next = 6;
      const imgIds = {};
      for (const im of this.images) imgIds[im.name] = next++;
      for (const f of this.forms) imgIds[f.name] = next++;
      const pageIds = this.pages.map(() => { const id = next; next += 2; return id; });

      obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      obj(2, `<< /Type /Pages /Kids [${pageIds.map((i) => i + ' 0 R').join(' ')}] /Count ${pageIds.length} >>`);
      obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
      obj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
      obj(5, `<< /Title (${encodeText(this.title)}) /Producer (Canvify) /Creator (Canvify) >>`);
      for (const im of this.images) {
        obj(imgIds[im.name], [
          `<< /Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /${im.colorSpace} /BitsPerComponent 8 /Filter /FlateDecode /Length ${im.data.length} >>\nstream\n`,
          im.data, '\nendstream',
        ]);
      }
      this.forms.forEach((f, i) => {
        obj(imgIds[f.name], [
          `<< /Type /XObject /Subtype /Form /BBox [0 0 ${n2(f.w)} ${n2(f.h)}] /Filter /FlateDecode /Length ${formData[i].length} >>\nstream\n`,
          formData[i], '\nendstream',
        ]);
      });
      this.pages.forEach((p, i) => {
        const id = pageIds[i];
        const xo = [...p.images].map((n) => `/${n} ${imgIds[n]} 0 R`).join(' ');
        obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n2(p.w * MM)} ${n2(p.h * MM)}] ` +
          `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << ${xo} >> >> /Contents ${id + 1} 0 R >>`);
        const content = pageData[i];
        obj(id + 1, [`<< /Filter /FlateDecode /Length ${content.length} >>\nstream\n`, content, '\nendstream']);
      });

      const xref = pos;
      let x = `xref\n0 ${next}\n0000000000 65535 f \n`;
      for (let i = 1; i < next; i++) x += String(offsets[i] || 0).padStart(10, '0') + ' 00000 n \n';
      push(enc(x));
      push(enc(`trailer\n<< /Size ${next} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF`));
      return new Blob(parts, { type: 'application/pdf' });
    }
  }

  C.PdfDoc = PdfDoc;
})();
