/* Canvify — nombres aproximados de colores en español y utilidades de color. */
(function () {
  'use strict';
  const C = (window.Canvify = window.Canvify || {});

  const NAMED = [
    ['Blanco', '#FFFFFF'], ['Blanco hueso', '#F2EEE3'], ['Marfil', '#FFFBEA'], ['Crema', '#F5E9C8'],
    ['Beige', '#E3D3B0'], ['Arena', '#D8C29A'], ['Lino', '#EAE0CF'], ['Perla', '#E8E6E1'],
    ['Gris muy claro', '#DCDCDC'], ['Gris claro', '#BEBEBE'], ['Gris', '#929292'], ['Gris medio', '#6E6E6E'],
    ['Gris oscuro', '#4A4A4A'], ['Gris carbón', '#333336'], ['Negro', '#121212'], ['Negro azulado', '#161B26'],
    ['Gris azulado', '#7A8899'], ['Gris pizarra', '#566270'], ['Gris cálido', '#9C948A'], ['Topo', '#857868'],
    ['Piel muy clara', '#F6DCCB'], ['Piel clara', '#EBC2A6'], ['Melocotón', '#F2B48C'], ['Piel media', '#D59C79'],
    ['Piel tostada', '#B97A55'], ['Canela', '#A8683F'], ['Piel morena', '#8D5638'], ['Piel oscura', '#5E3A28'],
    ['Rosa palo', '#EBC1C1'], ['Rosa claro', '#F5B8C8'], ['Rosa', '#EA8AA6'], ['Rosa chicle', '#F06BA0'],
    ['Fucsia', '#D6247C'], ['Magenta', '#B5206B'], ['Frambuesa', '#A3224B'], ['Rosa viejo', '#C08A8F'],
    ['Malva', '#B38BA6'], ['Coral', '#F27B66'], ['Salmón', '#F29C85'], ['Rojo claro', '#E5534B'],
    ['Rojo', '#C8261E'], ['Rojo carmín', '#A3132A'], ['Rojo vino', '#6E1A24'], ['Granate', '#58141D'],
    ['Burdeos', '#4A1520'], ['Terracota', '#B5583B'], ['Ladrillo', '#8F3B27'], ['Óxido', '#9A4A22'],
    ['Naranja', '#EC7A22'], ['Naranja claro', '#F5A25A'], ['Mandarina', '#F28C28'], ['Calabaza', '#C9601C'],
    ['Albaricoque', '#F6C08E'], ['Amarillo pálido', '#F8EBA0'], ['Amarillo limón', '#F2E33A'], ['Amarillo', '#F5C822'],
    ['Amarillo mostaza', '#C9A227'], ['Dorado', '#C89B3C'], ['Ocre', '#B8862E'], ['Ámbar', '#E09A1A'],
    ['Miel', '#C98A3D'], ['Caramelo', '#A9692D'], ['Marrón claro', '#A57B56'], ['Marrón', '#7A5132'],
    ['Chocolate', '#5A3622'], ['Café oscuro', '#3E271B'], ['Sepia', '#6F5138'], ['Caqui', '#A89A6A'],
    ['Verde oliva', '#7A7A35'], ['Oliva oscuro', '#4E5026'], ['Verde musgo', '#5E6B34'], ['Verde lima', '#B5D33D'],
    ['Verde manzana', '#7DBF45'], ['Verde hierba', '#4C9A2A'], ['Verde', '#2E8B3E'], ['Verde bosque', '#24552E'],
    ['Verde botella', '#1E4433'], ['Verde menta', '#A6DCC0'], ['Verde salvia', '#9CAE90'], ['Verde agua', '#6CC4B0'],
    ['Esmeralda', '#18936A'], ['Viridián', '#17765F'], ['Verde azulado', '#227C7C'], ['Turquesa', '#2CB5B5'],
    ['Aguamarina', '#7FD6D0'], ['Cian', '#1FA8D4'], ['Celeste', '#9CCDEB'], ['Azul cielo', '#6BB2E3'],
    ['Azul claro', '#89A9D6'], ['Azul acero', '#4A77A8'], ['Azul', '#2B5BB8'], ['Azul cobalto', '#1F45A3'],
    ['Azul ultramar', '#2A3AA8'], ['Azul rey', '#24358F'], ['Azul marino', '#1B2A55'], ['Azul noche', '#141C36'],
    ['Azul petróleo', '#1F4F5C'], ['Azul grisáceo', '#5E7187'], ['Azul empolvado', '#A9B9D0'], ['Lavanda', '#B9AEDC'],
    ['Lila', '#B490CC'], ['Violeta', '#7B55B0'], ['Morado', '#5E3488'], ['Púrpura', '#6B2366'],
    ['Berenjena', '#3E1F3D'], ['Ciruela', '#5D2A4A'], ['Uva', '#4A2B63'], ['Orquídea', '#C07BB8'],
  ];

  function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function rgbToHex(rgb) {
    return '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  function lin(c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function f(t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  function rgbToLab(rgb) {
    const R = lin(rgb[0]), G = lin(rgb[1]), B = lin(rgb[2]);
    const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    const z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
  }

  // CIEDE2000 simplificado (suficiente para elegir el nombre más parecido).
  function deltaE00(l1, l2) {
    const [L1, a1, b1] = l1, [L2, a2, b2] = l2;
    const rad = Math.PI / 180;
    const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cm = (C1 + C2) / 2;
    const G = 0.5 * (1 - Math.sqrt(Math.pow(Cm, 7) / (Math.pow(Cm, 7) + Math.pow(25, 7))));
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
    const dTheta = 30 * Math.exp(-Math.pow((hm - 275) / 25, 2));
    const RC = 2 * Math.sqrt(Math.pow(Cmp, 7) / (Math.pow(Cmp, 7) + Math.pow(25, 7)));
    const RT = -RC * Math.sin(2 * dTheta * rad);
    return Math.sqrt(Math.pow(dL / SL, 2) + Math.pow(dC / SC, 2) + Math.pow(dH / SH, 2) + RT * (dC / SC) * (dH / SH));
  }

  const NAMED_LAB = NAMED.map(([name, hex]) => ({ name, lab: rgbToLab(hexToRgb(hex)) }));

  function colorName(rgb) {
    const lab = rgbToLab(rgb);
    let best = NAMED_LAB[0], bd = Infinity;
    for (const c of NAMED_LAB) {
      const d = deltaE00(lab, c.lab);
      if (d < bd) { bd = d; best = c; }
    }
    return best.name;
  }

  // Texto oscuro o claro según el fondo (para números sobre muestras).
  function inkFor(rgb) {
    const L = rgbToLab(rgb)[0];
    return L > 58 ? '#1C2333' : '#FFFFFF';
  }

  C.colors = { hexToRgb, rgbToHex, rgbToLab, colorName, inkFor };
})();
