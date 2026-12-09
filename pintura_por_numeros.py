"""
Pintura por números (versión mejorada, mismo motor que la app Canvify).

Convierte una foto o una ilustración en:
  - plantilla.png / plantilla.svg   contornos suaves (vectoriales) con números
  - vista_previa.png / .svg         cómo queda pintada, con bordes sin escalones
  - leyenda.png                     colores con número, código y superficie
  - informe.json                    zonas, colores, fidelidad con la foto y tiempo
  - plantilla.pdf (con --pdf)       a tamaño real del lienzo

Uso:
    python pintura_por_numeros.py foto.jpg
    python pintura_por_numeros.py foto.jpg --nivel maximo --ancho-cm 40 --alto-cm 50 --dpi 300
    python pintura_por_numeros.py foto.jpg --colores 36 --zona-min 25 --estilo discretos --pdf

Niveles (--nivel): facil, intermedio (por defecto), alto, maximo.
Estilos (--estilo): numeros, discretos (números pequeños y grises), contornos (sin números).

Qué hace distinto de la versión original (pintura_por_numeros_original.py):
  1. Mide el grano de la foto y decide cuánto suavizar (las ilustraciones casi no se tocan).
  2. Protege líneas finas y brillos pequeños (ojos, pestañas, reflejos) antes de suavizar.
  3. Detecta caras (OpenCV, sin conexión) y les da zonas más pequeñas, rasgos protegidos y
     colores reservados para la piel y sus sombras. --caja-cara x,y,ancho,alto añade una a mano.
  4. Suaviza los degradados (cielo, piel, sombras) para que salgan como bandas limpias.
  5. Paleta en LAB sin tonos repetidos (CIEDE2000) y ordenada de claro a oscuro.
  6. Une las zonas pequeñas con la vecina con la que comparten más borde, una sola vez y
     sin tocar los detalles protegidos; las tiras de 1 px también se unen.
  7. Contornos vectoriales suaves (sin escalones) a la resolución de impresión, en PNG y SVG.
  8. Calcula la fidelidad con la foto: diferencia de color ΔE y SSIM de luminancia.

Requisitos:
    pip install "opencv-python<5" scikit-learn pillow numpy
    (con OpenCV 5 todo funciona menos la detección automática de caras: usa --caja-cara)
"""
import argparse
import json
import math
import os
import time

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from sklearn.cluster import KMeans

# Igual que la app: el área mínima se expresa para una imagen de 1600 px de lado largo y se escala.
NIVELES = {
    "facil": dict(colores=18, zona_min=150, detalle=1, limpieza=2, sesgo=1),
    "intermedio": dict(colores=30, zona_min=50, detalle=1, limpieza=1, sesgo=0),
    "alto": dict(colores=36, zona_min=25, detalle=1, limpieza=1, sesgo=0),
    "maximo": dict(colores=48, zona_min=12, detalle=2, limpieza=1, sesgo=0),
}
LINEA_MM = 0.2          # grosor de los contornos impresos
GRIS_LINEA = (140, 140, 140)


# ----------------------------------------------------------------------------- utilidades

def cargar_fuente(tam):
    for ruta in ["C:/Windows/Fonts/arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                 "/Library/Fonts/Arial.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf"]:
        if os.path.exists(ruta):
            return ImageFont.truetype(ruta, max(6, int(tam)))
    return ImageFont.load_default()


def a_lab(bgr):
    """BGR uint8 -> LAB real (L 0..100, a/b aprox. -128..127) en float32."""
    return cv2.cvtColor(bgr.astype(np.float32) / 255.0, cv2.COLOR_BGR2LAB)


def lab_a_rgb(lab):
    lab = np.asarray(lab, np.float32).reshape(1, -1, 3)
    rgb = cv2.cvtColor(lab, cv2.COLOR_LAB2RGB).reshape(-1, 3)
    return np.clip(np.round(rgb * 255), 0, 255).astype(np.uint8)


def de2000(l1, a1, b1, l2, a2, b2):
    """CIEDE2000 vectorizado (numpy)."""
    c1, c2 = np.hypot(a1, b1), np.hypot(a2, b2)
    cm = (c1 + c2) / 2
    g = 0.5 * (1 - np.sqrt(cm ** 7 / (cm ** 7 + 25.0 ** 7)))
    a1p, a2p = (1 + g) * a1, (1 + g) * a2
    c1p, c2p = np.hypot(a1p, b1), np.hypot(a2p, b2)
    h1p = np.degrees(np.arctan2(b1, a1p)) % 360
    h2p = np.degrees(np.arctan2(b2, a2p)) % 360
    dl, dc = l2 - l1, c2p - c1p
    dh = h2p - h1p
    dh = np.where(dh > 180, dh - 360, np.where(dh < -180, dh + 360, dh))
    dh = np.where(c1p * c2p == 0, 0, dh)
    dhh = 2 * np.sqrt(c1p * c2p) * np.sin(np.radians(dh / 2))
    lm, cmp_ = (l1 + l2) / 2, (c1p + c2p) / 2
    hs = h1p + h2p
    hm = np.where(c1p * c2p == 0, hs, np.where(np.abs(h1p - h2p) > 180, np.where(hs < 360, (hs + 360) / 2, (hs - 360) / 2), hs / 2))
    t = (1 - 0.17 * np.cos(np.radians(hm - 30)) + 0.24 * np.cos(np.radians(2 * hm))
         + 0.32 * np.cos(np.radians(3 * hm + 6)) - 0.20 * np.cos(np.radians(4 * hm - 63)))
    sl = 1 + 0.015 * (lm - 50) ** 2 / np.sqrt(20 + (lm - 50) ** 2)
    sc, sh = 1 + 0.045 * cmp_, 1 + 0.015 * cmp_ * t
    rt = -2 * np.sqrt(cmp_ ** 7 / (cmp_ ** 7 + 25.0 ** 7)) * np.sin(np.radians(60 * np.exp(-(((hm - 275) / 25) ** 2))))
    return np.sqrt((dl / sl) ** 2 + (dc / sc) ** 2 + (dhh / sh) ** 2 + rt * (dc / sc) * (dhh / sh))


# ----------------------------------------------------------------------------- análisis

def analizar(gris):
    """Grano (sigma) y tipo de imagen: 'ilustracion' si tiene muchas zonas lisas y poco ruido."""
    y = gris.astype(np.float32)
    lap = cv2.filter2D(y, -1, np.array([[1, -2, 1], [-2, 4, -2], [1, -2, 1]], np.float32))[1:-1:2, 1:-1:2]
    sigma = float(np.median(np.abs(lap)) / 0.6745 / 6)
    gx = np.abs(y[1:-1:2, 2::2] - y[1:-1:2, :-2:2])
    gy = np.abs(y[2::2, 1:-1:2] - y[:-2:2, 1:-1:2])
    n = min(gx.shape[0], gy.shape[0]), min(gx.shape[1], gy.shape[1])
    plano = float(np.mean((gx[:n[0], :n[1]] + gy[:n[0], :n[1]]) < 4))
    tipo = "ilustracion" if sigma < 2.2 and plano > 0.45 else "foto"
    return sigma, tipo


def mascara_detalles(bgr, sigma, nivel, escala_area):
    """1 = línea oscura fina (pestañas, contornos dibujados), 2 = brillo pequeño (reflejos)."""
    pre = cv2.bilateralFilter(bgr, 5, max(12, 3 * sigma), 1.5) if sigma > 1.2 else bgr
    L = a_lab(pre)[:, :, 0]
    k2 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    k4 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    c2 = cv2.morphologyEx(L, cv2.MORPH_CLOSE, k2)
    c4 = cv2.morphologyEx(L, cv2.MORPH_CLOSE, k4)
    o2 = cv2.morphologyEx(L, cv2.MORPH_OPEN, k2)
    bh = np.maximum(c2 - L, 0.85 * (c4 - L))
    th = L - o2
    s = nivel if nivel in (0, 1, 2) else 1
    sig_l = sigma * 0.42
    paso = max(1, L.size // 120000)
    q = lambda arr, f: float(np.quantile(arr.ravel()[::paso], 1 - f))
    t_linea = max([30, 22, 15][s], 5 * sig_l, q(bh, [0.035, 0.07, 0.12][s]))
    t_brillo = max([34, 26, 19][s], 5 * sig_l, q(th, [0.006, 0.012, 0.02][s]))
    m = np.zeros(L.shape, np.uint8)
    m[bh >= t_linea] = 1
    m[(m == 0) & (th >= t_brillo)] = 2
    # quita motas y trozos de línea demasiado cortos
    largo = math.sqrt(escala_area)
    for v, minimo in ((1, max(8, round(14 * largo))), (2, max(3, round(4 * escala_area)))):
        n, comp, st, _ = cv2.connectedComponentsWithStats((m == v).astype(np.uint8), connectivity=4)
        chicos = np.flatnonzero(st[:, cv2.CC_STAT_AREA] < minimo)
        chicos = chicos[chicos > 0]
        if len(chicos):
            m[np.isin(comp, chicos)] = 0
    return m


# ----------------------------------------------------------------------------- caras

def detectar_caras(bgr):
    """Caras con los clasificadores Haar que trae OpenCV (sin descargas). Devuelve cajas con ojos si los halla."""
    if not hasattr(cv2, "CascadeClassifier"):
        raise RuntimeError("esta versión de OpenCV no trae los clasificadores de caras; "
                           "instala 'opencv-python<5' o marca las caras con --caja-cara")
    gris = cv2.equalizeHist(cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY))
    base = cv2.data.haarcascades
    caras_cas = cv2.CascadeClassifier(base + "haarcascade_frontalface_default.xml")
    ojos_cas = cv2.CascadeClassifier(base + "haarcascade_eye.xml")
    lado = max(gris.shape)
    caras, _, pesos = caras_cas.detectMultiScale3(gris, scaleFactor=1.08, minNeighbors=6, minSize=(max(20, lado // 90),) * 2,
                                                  outputRejectLevels=True)
    pesos = np.ravel(pesos) if len(caras) else []
    ycc = cv2.cvtColor(bgr, cv2.COLOR_BGR2YCrCb).astype(np.float32)
    color = float(np.mean(np.abs(ycc[::4, ::4, 1:] - 128))) > 4  # foto en color (no blanco y negro)
    res = []
    for (x, y, w, h), peso in zip(caras, pesos):
        # las cajas pequeñas dan más falsos positivos (letras, texturas): se les exige más confianza
        if peso < (4.5 if w < lado * 0.05 else 2.0):
            continue
        if color:
            # en fotos en color, el centro de una cara tiene que tener tono de piel (cualquier tono)
            c = ycc[y + h // 4:y + 3 * h // 4, x + w // 4:x + 3 * w // 4, 1:].reshape(-1, 2)
            piel = np.mean((c[:, 0] > 133) & (c[:, 0] < 180) & (c[:, 1] > 77) & (c[:, 1] < 135))
            if piel < 0.35:
                continue
        cara = {"x": float(x), "y": float(y), "w": float(w), "h": float(h), "kp": None}
        sup = gris[y:y + int(h * 0.55), x:x + w]
        ojos = ojos_cas.detectMultiScale(sup, scaleFactor=1.1, minNeighbors=5, minSize=(max(6, w // 10),) * 2)
        if len(ojos) >= 2:
            ojos = sorted(ojos, key=lambda o: -o[2])[:2]
            ojos = sorted(ojos, key=lambda o: o[0])
            (ex1, ey1, ew1, eh1), (ex2, ey2, ew2, eh2) = ojos
            e1 = [x + ex1 + ew1 / 2, y + ey1 + eh1 / 2]
            e2 = [x + ex2 + ew2 / 2, y + ey2 + eh2 / 2]
            if abs(e2[0] - e1[0]) > w * 0.2:
                cara["kp"] = [e1, e2, [x + w * 0.5, y + h * 0.62], [x + w * 0.5, y + h * 0.8]]
        res.append(cara)
    return res


def mascara_caras(caras, w, h):
    """1 = cara (elipse algo más alta que la caja), 2 = ojos con cejas, nariz y boca."""
    fm = np.zeros((h, w), np.uint8)

    def elipse(cx, cy, rx, ry, v):
        if rx < 0.5 or ry < 0.5:
            return
        x0, x1 = max(0, int(cx - rx)), min(w, int(cx + rx) + 2)
        y0, y1 = max(0, int(cy - ry)), min(h, int(cy + ry) + 2)
        if x0 >= x1 or y0 >= y1:
            return
        yy, xx = np.ogrid[y0:y1, x0:x1]
        dx = (xx + 0.5 - cx) / rx
        dy = (yy + 0.5 - cy) / ry
        sub = fm[y0:y1, x0:x1]
        sub[(dx * dx + dy * dy <= 1) & (sub < v)] = v

    for f in caras:
        cx = f["x"] + f["w"] / 2
        elipse(cx, f["y"] + f["h"] * 0.42, f["w"] * 0.62, f["h"] * 0.72, 1)
        kp = f.get("kp") or [[f["x"] + f["w"] * 0.32, f["y"] + f["h"] * 0.4], [f["x"] + f["w"] * 0.68, f["y"] + f["h"] * 0.4],
                             [f["x"] + f["w"] * 0.5, f["y"] + f["h"] * 0.6], [f["x"] + f["w"] * 0.5, f["y"] + f["h"] * 0.78]]
        ed = max(f["w"] * 0.25, math.hypot(kp[1][0] - kp[0][0], kp[1][1] - kp[0][1]))
        for e in kp[:2]:
            elipse(e[0], e[1], ed * 0.36, ed * 0.2, 2)
            elipse(e[0], e[1] - ed * 0.28, ed * 0.42, ed * 0.16, 2)
        elipse(kp[2][0], kp[2][1] - ed * 0.12, ed * 0.3, ed * 0.36, 2)
        elipse(kp[3][0], kp[3][1], ed * 0.55, ed * 0.24, 2)
    return fm


# ----------------------------------------------------------------------------- suavizado

def suavizar(bgr, sigma, tipo, sesgo, escala, proteger, nlm):
    """Bilateral adaptativo (y NLM opcional). proteger: 0 = libre, 1 = cara (65 %), 2 = detalle (12 %)."""
    if tipo == "ilustracion":
        if sigma < 1.2 and not sesgo:
            return bgr, "sin suavizado"
        cfgs, nombre = [(3, 2.5, max(20, sigma * 8))], "suave"
    else:
        nivel = 1 if sigma < 2.5 else 2 if sigma < 4.5 else 3
        nivel = min(3, nivel + sesgo)
        r, s, c, pasadas = {1: (4, 4, 45, 2), 2: (5, 5, 55, 3), 3: (6, 6, 65, 3)}[nivel]
        cfgs, nombre = [(r, s, min(75, c + sigma * 3))] * pasadas, ["", "suave", "medio", "fuerte"][nivel]
    peso = np.array([1.0, 0.65, 0.12], np.float32)[proteger][:, :, None]
    out = bgr.astype(np.float32)
    if nlm:
        h = float(np.clip(sigma * 2.5, 3, 12))
        d = cv2.fastNlMeansDenoisingColored(bgr, None, h, h, 7, 21).astype(np.float32)
        out = out + (d - out) * peso
        cfgs = cfgs[:1]
    for (r, s, c) in cfgs:
        rad = max(2, round(r * escala))
        d = cv2.bilateralFilter(np.clip(out, 0, 255).astype(np.uint8), 2 * rad + 1, c, s * escala).astype(np.float32)
        out = out + (d - out) * peso
    return np.clip(out + 0.5, 0, 255).astype(np.uint8), nombre


def suavizar_degradados(lab, proteger, escala):
    """En zonas lisas (cielo, piel, sombras) mezcla con un promedio amplio: bandas limpias en vez de manchas."""
    L = lab[:, :, 0]
    R = max(2, round(4 * escala))
    gx = np.zeros_like(L); gy = np.zeros_like(L)
    gx[:, 1:-1] = L[:, 2:] - L[:, :-2]
    gy[1:-1, :] = L[2:, :] - L[:-2, :]
    g = np.hypot(gx, gy) * 0.5 * escala
    gs = cv2.blur(g, (3, 3))
    plano = np.clip(1 - (gs - 1.2) / 2.3, 0, 1)
    plano[proteger > 0] = 0
    cerca = cv2.blur(plano, (2 * R + 1, 2 * R + 1))
    peso = np.clip((cerca - 0.8) / 0.2, 0, 1) * plano
    borroso = cv2.blur(cv2.blur(lab, (2 * R + 1, 2 * R + 1)), (2 * R + 1, 2 * R + 1))
    lab += (borroso - lab) * peso[:, :, None]
    return float(np.mean(peso > 0.5))


# ----------------------------------------------------------------------------- paleta

def kmeans_lab(muestra, k, semilla=0):
    k = max(2, min(k, len(muestra)))
    km = KMeans(n_clusters=k, n_init=3, random_state=semilla).fit(muestra)
    return km.cluster_centers_.astype(np.float32), np.bincount(km.labels_, minlength=k).astype(np.float64)


def unir_parecidos(cent, cnt, umbral=5.5):
    """Une tonos casi iguales (CIEDE2000 < umbral), ponderando por cuántos píxeles tienen."""
    cent, cnt = list(map(np.array, cent)), list(cnt)
    unidos = 0
    while len(cent) > 2:
        C = np.array(cent)
        d = de2000(C[:, None, 0], C[:, None, 1], C[:, None, 2], C[None, :, 0], C[None, :, 1], C[None, :, 2])
        d[np.tril_indices(len(C))] = np.inf
        i, j = np.unravel_index(np.argmin(d), d.shape)
        if d[i, j] >= umbral:
            break
        wi, wj = cnt[i] or 1, cnt[j] or 1
        cent[i] = (cent[i] * wi + cent[j] * wj) / (wi + wj)
        cnt[i] = wi + wj
        del cent[j], cnt[j]
        unidos += 1
    return np.array(cent, np.float32), unidos


def paleta(lab, k, pesos_extra, caras_mask, rng):
    """k-means en LAB con los detalles sobrerrepresentados y, si hay caras, colores propios para la piel."""
    plano = lab.reshape(-1, 3)
    n = len(plano)
    idx = rng.choice(n, min(90000, n), replace=False)
    if pesos_extra is not None:
        prot = np.flatnonzero(pesos_extra.ravel())
        if len(prot):
            idx = np.concatenate([idx, rng.choice(prot, int(min(len(prot) * 2, 36000)))])
    k_piel = 0
    piel_idx = np.flatnonzero(caras_mask.ravel()) if caras_mask is not None else np.array([], int)
    if len(piel_idx) > 400:
        k_piel = max(3, min(10, round(k * 0.18)))
    cent, cnt = kmeans_lab(plano[idx], k - k_piel)
    cent, unidos = unir_parecidos(cent, cnt)
    # rellena huecos: colores lejanos de todos los existentes y con presencia suficiente
    agregados = 0
    m = plano[idx]
    for _ in range(k - k_piel - len(cent)):
        d = np.min(((m[:, None, :] - cent[None, :, :]) ** 2).sum(-1), axis=1)
        j = int(np.argmax(d))
        if d[j] < 12 ** 2 or np.sum(((m - m[j]) ** 2).sum(-1) < 36) < max(6, len(m) * 0.0004):
            break
        cent = np.vstack([cent, m[j]])
        agregados += 1
    piel = 0
    if k_piel:
        sub = plano[piel_idx[rng.choice(len(piel_idx), min(40000, len(piel_idx)), replace=False)]]
        cp, _ = kmeans_lab(sub, k_piel, 1)
        for c in cp:
            d = de2000(c[0], c[1], c[2], cent[:, 0], cent[:, 1], cent[:, 2])
            if np.min(d) >= 3 and len(cent) < 64:
                cent = np.vstack([cent, c])
                piel += 1
    return cent, unidos, agregados, piel


def asignar(lab, cent):
    plano = lab.reshape(-1, 3)
    mejor = np.zeros(len(plano), np.int32)
    bd = np.full(len(plano), np.inf, np.float32)
    for c, v in enumerate(cent):
        d = ((plano - v) ** 2).sum(1)
        m = d < bd
        bd[m] = d[m]
        mejor[m] = c
    return mejor.reshape(lab.shape[:2])


def colorear_detalles(etq, det, lab_orig, cent):
    """Cada línea toma el color de su mitad más oscura (cada brillo, de la más clara)."""
    for v in (1, 2):
        n, comp = cv2.connectedComponents((det == v).astype(np.uint8), connectivity=4)
        if n <= 1:
            continue
        ids = comp.ravel()
        sel = ids > 0
        ids = ids[sel]
        L = lab_orig.reshape(-1, 3)[sel]
        orden = np.lexsort((L[:, 0] if v == 1 else -L[:, 0], ids))
        ids_o, L_o = ids[orden], L[orden]
        inicio = np.searchsorted(ids_o, np.arange(1, n))
        fin = np.searchsorted(ids_o, np.arange(1, n), side="right")
        mitad = np.maximum(1, (fin - inicio + 1) // 2)
        acumulado = np.cumsum(np.vstack([np.zeros((1, 3)), L_o]), axis=0)
        media = (acumulado[inicio + mitad] - acumulado[inicio]) / mitad[:, None]
        d = de2000(media[:, None, 0], media[:, None, 1], media[:, None, 2], cent[None, :, 0], cent[None, :, 1], cent[None, :, 2])
        col = np.argmin(d, axis=1)
        tabla = np.concatenate([[0], col])
        m = comp > 0
        etq[m] = tabla[comp[m]]
    return etq


def filtro_moda(etq, k, radio, pasadas, proteger):
    """Quita puntitos sueltos: cada píxel toma el color más común de su vecindario (salvo los protegidos)."""
    if radio <= 0:
        return etq
    for _ in range(pasadas):
        mejor = np.full(etq.shape, -1.0, np.float32)
        nuevo = etq.copy()
        for c in np.unique(etq):
            v = cv2.blur((etq == c).astype(np.float32), (2 * radio + 1, 2 * radio + 1))
            m = v > mejor
            mejor[m] = v[m]
            nuevo[m] = c
        nuevo[proteger > 0] = etq[proteger > 0]
        etq = nuevo
    return etq


# ----------------------------------------------------------------------------- zonas

def regiones(etq):
    """Zonas conexas (4 vecinos) de cada color: mapa de zonas, número de zonas y color de cada una."""
    reg = np.zeros(etq.shape, np.int32)
    colores = []
    n = 0
    for c in np.unique(etq):
        k, comp = cv2.connectedComponents((etq == c).astype(np.uint8), connectivity=4)
        m = comp > 0
        reg[m] = comp[m] + n - 1
        colores += [c] * (k - 1)
        n += k - 1
    return reg, n, np.array(colores, np.int32)


def adyacencias(reg, n):
    a = np.concatenate([reg[:, :-1].ravel(), reg[:-1, :].ravel()])
    b = np.concatenate([reg[:, 1:].ravel(), reg[1:, :].ravel()])
    m = a != b
    lo, hi = np.minimum(a[m], b[m]).astype(np.int64), np.maximum(a[m], b[m]).astype(np.int64)
    u, cnt = np.unique(lo * n + hi, return_counts=True)
    adj = [dict() for _ in range(n)]
    for x, y, c in zip((u // n).tolist(), (u % n).tolist(), cnt.tolist()):
        adj[x][y] = c
        adj[y][x] = c
    return adj


def fusionar(reg, n, col, dE, o):
    """Une cada zona pequeña con la vecina con la que comparte más borde (empate: color más parecido)."""
    adj = adyacencias(reg, n)
    col = col.tolist()
    flat = reg.ravel()
    sizes = np.bincount(flat, minlength=n).astype(np.int64)
    fc = np.bincount(flat, weights=(o["caras"].ravel() > 0), minlength=n) if o["caras"] is not None else None
    ff = np.bincount(flat, weights=(o["caras"].ravel() == 2), minlength=n) if o["caras"] is not None else None
    pc = np.bincount(flat, weights=(o["det"].ravel() > 0), minlength=n)
    sizes_l, fc_l, ff_l = sizes.tolist(), (fc.tolist() if fc is not None else None), (ff.tolist() if ff is not None else None)

    def factor(r):
        if fc_l is None:
            return 1.0
        if ff_l[r] * 2 >= sizes_l[r]:
            return o["f_rasgo"]
        if fc_l[r] * 2 >= sizes_l[r]:
            return o["f_cara"]
        return 1.0

    fijada = [False] * n
    for r in np.flatnonzero(pc * 2 >= sizes).tolist():
        if sizes_l[r] >= o["pin_min"] * factor(r):
            fijada[r] = True
        else:
            mx = max((dE[col[r]][col[v]] for v in adj[r]), default=0)
            fijada[r] = mx >= o["pin_contraste"]
    padre = list(range(n))
    viva = [True] * n
    conservadas = 0
    forzar = o.get("forzar")
    for r in np.argsort(sizes, kind="stable").tolist():
        if not viva[r] or fijada[r]:
            continue
        af = factor(r)
        min_a = o["min_area"] * af
        forzada = forzar is not None and forzar[r] and af > o["f_rasgo"]
        if not forzada and sizes_l[r] >= min_a:
            continue
        m = adj[r]
        if not m:
            continue
        hay_libre = any(not fijada[v] for v in m)
        mejor, bc, bd, min_de = -1, -1, 1e9, 1e9
        for v, c in m.items():
            d = dE[col[r]][col[v]]
            min_de = min(min_de, d)
            if hay_libre and fijada[v]:
                continue
            if c > bc or (c == bc and d < bd):
                mejor, bc, bd = v, c, d
        if o["conservar"]:
            if sizes_l[r] >= max(o["keep_abs"], min_a * 0.22) and min_de >= 30 * (1.5 if forzada else 1):
                conservadas += 1
                continue
        mb = adj[mejor]
        for v, c in m.items():
            if v == mejor:
                continue
            mv = adj[v]
            del mv[r]
            mv[mejor] = mv.get(mejor, 0) + c
            mb[v] = mb.get(v, 0) + c
        del mb[r]
        adj[r] = None
        padre[r] = mejor
        sizes_l[mejor] += sizes_l[r]
        if fc_l is not None:
            fc_l[mejor] += fc_l[r]
            ff_l[mejor] += ff_l[r]
        viva[r] = False

    def raiz(a):
        while padre[a] != a:
            padre[a] = padre[padre[a]]
            a = padre[a]
        return a

    nuevo_col = np.array([col[raiz(r)] for r in range(n)], np.int32)
    return nuevo_col[reg], conservadas


def distancia_interior(reg):
    """Distancia de cada píxel al borde de su zona (para medir lo ancha que es y dónde va el número)."""
    borde = np.zeros(reg.shape, bool)
    borde[:, 1:] |= reg[:, 1:] != reg[:, :-1]
    borde[:, :-1] |= reg[:, 1:] != reg[:, :-1]
    borde[1:, :] |= reg[1:, :] != reg[:-1, :]
    borde[:-1, :] |= reg[1:, :] != reg[:-1, :]
    dentro = np.pad(~borde, 1, constant_values=False).astype(np.uint8)
    return cv2.distanceTransform(dentro, cv2.DIST_L2, 5)[1:-1, 1:-1] + 0.5


# ----------------------------------------------------------------------------- contornos vectoriales

def contorno_suave(mask, x0, y0):
    """Contorno de una zona, en coordenadas de esquina de píxel, simplificado. Devuelve puntos (N, 2)."""
    m = np.pad(mask, 1).astype(np.uint8)
    m2 = np.repeat(np.repeat(m, 2, 0), 2, 1)  # al doble: el borde queda a 0,25 px del borde real
    cs, _ = cv2.findContours(m2, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not cs:
        return None
    c = max(cs, key=len).reshape(-1, 2).astype(np.float32)
    pts = (c + 0.5) / 2 - 1 + np.array([x0, y0], np.float32)
    if len(pts) > 8:
        pts = cv2.approxPolyDP(pts.reshape(-1, 1, 2), 0.6, True).reshape(-1, 2)
    if len(pts) > 4:
        # dos pasadas 1-2-1 (como la app): quita los dientes de sierra sin mover nada más de 0,5 px
        ini = pts.copy()
        for _ in range(2):
            pts = 0.25 * np.roll(pts, 1, 0) + 0.5 * pts + 0.25 * np.roll(pts, -1, 0)
        d = pts - ini
        lim = np.maximum(1.0, np.hypot(d[:, 0], d[:, 1]) / 0.5)[:, None]
        pts = (ini + d / lim).astype(np.float32)
    return pts


def densificar(p, paso=2.0):
    """Parte los segmentos largos: así el redondeo solo afecta a ~1 px alrededor de cada esquina
    (sin esto, un rectángulo de 4 puntos acabaría convertido en una elipse)."""
    q = np.roll(p, -1, 0)
    n = np.maximum(1, np.ceil(np.hypot(*(q - p).T) / paso).astype(int))
    if n.max() == 1:
        return p
    t = np.concatenate([np.arange(k) / k for k in n]).astype(np.float32)[:, None]
    i = np.repeat(np.arange(len(p)), n)
    return p[i] + (q[i] - p[i]) * t


def chaikin(p, it=3):
    """Esquinas redondeadas: converge a la B-spline cuadrática (la misma curva del SVG)."""
    p = densificar(p)
    for _ in range(it):
        nx = np.roll(p, -1, 0)
        out = np.empty((len(p) * 2, 2), np.float32)
        out[0::2] = 0.75 * p + 0.25 * nx
        out[1::2] = 0.25 * p + 0.75 * nx
        p = out
    return p


def path_svg(p):
    """B-spline cuadrática cerrada: pasa por los puntos medios de cada segmento."""
    if len(p) < 3:
        return ""
    p = densificar(p, 3.0)
    n = len(p)
    mid = (p + np.roll(p, -1, 0)) / 2
    out = [f"M{mid[-1][0]:.2f} {mid[-1][1]:.2f}"]
    for i in range(n):
        out.append(f"Q{p[i][0]:.2f} {p[i][1]:.2f} {mid[i][0]:.2f} {mid[i][1]:.2f}")
    return "".join(out) + "Z"


def trazar(reg, n):
    """Contorno suave de cada zona; se dibujan de mayor a menor área para que los huecos queden tapados."""
    flat = reg.ravel()
    h, w = reg.shape
    ys, xs = np.divmod(np.arange(flat.size, dtype=np.int64), w)
    x0 = np.full(n, w, np.int64); y0 = np.full(n, h, np.int64)
    x1 = np.zeros(n, np.int64); y1 = np.zeros(n, np.int64)
    np.minimum.at(x0, flat, xs); np.minimum.at(y0, flat, ys)
    np.maximum.at(x1, flat, xs); np.maximum.at(y1, flat, ys)
    del ys, xs
    formas = []
    for r in range(n):
        sub = reg[y0[r]:y1[r] + 1, x0[r]:x1[r] + 1] == r
        p = contorno_suave(sub, int(x0[r]), int(y0[r]))
        if p is None or len(p) < 3:
            continue
        formas.append((abs(cv2.contourArea(p)), r, p))
    formas.sort(key=lambda t: -t[0])
    return formas


# ----------------------------------------------------------------------------- dibujo

def dibujar(formas, etq_zona, pal_rgb, W, H, escala, tipo, dpi):
    lienzo = np.full((H, W, 3), 255, np.uint8)
    # Cada borde se traza desde sus dos zonas (a medio píxel de trabajo): el trazo efectivo es más ancho.
    linea = max(1, round(LINEA_MM / 25.4 * dpi - 0.5 * escala))
    costura = max(1, round(escala * 0.7))
    for _, r, p in formas:
        q = chaikin(p, 3)
        pi = np.round(q * escala * 16).astype(np.int32).reshape(-1, 1, 2)
        if tipo == "color":
            col = tuple(int(v) for v in pal_rgb[etq_zona[r]])
            cv2.fillPoly(lienzo, [pi], col, cv2.LINE_AA, 4)
            cv2.polylines(lienzo, [pi], True, col, costura, cv2.LINE_AA, 4)
        else:
            cv2.polylines(lienzo, [pi], True, GRIS_LINEA, linea, cv2.LINE_AA, 4)
    return lienzo


def poner_numeros(img, polos, dpi, escala, estilo):
    if estilo == "contornos":
        return img
    pil = Image.fromarray(img)
    d = ImageDraw.Draw(pil)
    mm = dpi / 25.4
    minimo = (1.25 if estilo == "discretos" else 1.6) * mm
    maximo = (2.6 if estilo == "discretos" else 4.2) * mm
    color = (150, 156, 170) if estilo == "discretos" else (60, 64, 72)
    fuentes = {}
    for (x, y, r, num) in polos:
        t = r * escala * (0.9 if estilo == "discretos" else 1.2)
        tam = int(min(max(t, minimo), maximo))
        if tam not in fuentes:
            fuentes[tam] = cargar_fuente(tam)
        d.text((x * escala, y * escala), str(num), fill=color, font=fuentes[tam], anchor="mm")
    return np.array(pil)


def svg(formas, etq_zona, pal_rgb, w, h, ancho_cm, alto_cm, tipo, polos=None, estilo="numeros"):
    hexa = ["#%02X%02X%02X" % tuple(int(v) for v in c) for c in pal_rgb]
    px_mm = w / (ancho_cm * 10)
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{ancho_cm}cm" height="{alto_cm}cm" viewBox="0 0 {w} {h}">',
           f'<rect width="{w}" height="{h}" fill="#fff"/>']
    if tipo == "color":
        for _, r, p in formas:
            c = hexa[etq_zona[r]]
            out.append(f'<path d="{path_svg(p)}" fill="{c}" stroke="{c}" stroke-width="0.6" stroke-linejoin="round"/>')
    else:
        out.append(f'<g fill="none" stroke="#8C8C8C" stroke-width="{max(0.3, LINEA_MM * px_mm - 0.5):.2f}" stroke-linejoin="round">')
        for _, r, p in formas:
            out.append(f'<path d="{path_svg(p)}"/>')
        out.append("</g>")
        if polos and estilo != "contornos":
            fill = "#969CAA" if estilo == "discretos" else "#3C4048"
            out.append(f'<g font-family="Arial, sans-serif" fill="{fill}" text-anchor="middle" dominant-baseline="central">')
            lo, hi = (1.25, 2.6) if estilo == "discretos" else (1.6, 4.2)
            for (x, y, r, num) in polos:
                fs = min(max(r * (0.9 if estilo == "discretos" else 1.2), lo * px_mm), hi * px_mm)
                out.append(f'<text x="{x:.1f}" y="{y:.1f}" font-size="{fs:.1f}">{num}</text>')
            out.append("</g>")
    out.append("</svg>")
    return "\n".join(out)


def leyenda(pal_rgb, pixeles, ruta):
    cols = 4
    filas = (len(pal_rgb) + cols - 1) // cols
    cw, ch = 320, 96
    img = Image.new("RGB", (cols * cw + 40, filas * ch + 110), "white")
    d = ImageDraw.Draw(img)
    d.text((20, 24), "Leyenda de colores", fill="black", font=cargar_fuente(36))
    f, f2 = cargar_fuente(28), cargar_fuente(19)
    tot = max(1, pixeles.sum())
    for i, c in enumerate(pal_rgb):
        x, y = 20 + (i % cols) * cw, 90 + (i // cols) * ch
        d.rounded_rectangle([x, y, x + 72, y + 72], 10, fill=tuple(int(v) for v in c), outline=(60, 60, 60), width=2)
        d.text((x + 88, y + 6), str(i + 1), fill="black", font=f)
        d.text((x + 88, y + 42), "#%02X%02X%02X  ·  %.1f %%" % (*[int(v) for v in c], 100 * pixeles[i] / tot), fill=(90, 90, 90), font=f2)
    img.save(ruta)


# ----------------------------------------------------------------------------- fidelidad

def fidelidad(orig_bgr, prev_bgr):
    """ΔE76 medio en LAB y SSIM de luminancia en celdas de 8×8, como la app."""
    a, c = a_lab(orig_bgr), a_lab(prev_bgr)
    de = float(np.mean(np.sqrt(((a - c) ** 2).sum(-1))))
    ya = cv2.cvtColor(orig_bgr, cv2.COLOR_BGR2GRAY).astype(np.float64)
    yc = cv2.cvtColor(prev_bgr, cv2.COLOR_BGR2GRAY).astype(np.float64)
    h, w = (ya.shape[0] // 8) * 8, (ya.shape[1] // 8) * 8
    A = ya[:h, :w].reshape(h // 8, 8, w // 8, 8)
    B = yc[:h, :w].reshape(h // 8, 8, w // 8, 8)
    ma, mb = A.mean((1, 3)), B.mean((1, 3))
    va, vb = (A ** 2).mean((1, 3)) - ma ** 2, (B ** 2).mean((1, 3)) - mb ** 2
    cv = (A * B).mean((1, 3)) - ma * mb
    C1, C2 = 6.5025, 58.5225
    ssim = float(np.mean(((2 * ma * mb + C1) * (2 * cv + C2)) / ((ma ** 2 + mb ** 2 + C1) * (va + vb + C2))))
    pct = round(100 * (0.5 * max(0.0, 1 - de / 20) + 0.5 * ssim))
    return round(de, 2), round(ssim, 3), pct


# ----------------------------------------------------------------------------- todo junto

def generar(a):
    t0 = time.time()
    os.makedirs(a.salida, exist_ok=True)
    nv = NIVELES[a.nivel]
    k = int(a.colores or nv["colores"])
    zona_min = float(a.zona_min or nv["zona_min"])
    detalle = nv["detalle"] if a.detalle is None else a.detalle
    limpieza = nv["limpieza"] if a.limpieza is None else a.limpieza

    pil = ImageOps.exif_transpose(Image.open(a.imagen)).convert("RGB")
    s = min(1.0, a.trabajo / max(pil.size))
    if s < 1:
        pil = pil.resize((round(pil.width * s), round(pil.height * s)), Image.LANCZOS)
    orig = cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
    h, w = orig.shape[:2]
    escala = max(w, h) / 1600
    escala_area = escala * escala
    ancho_cm = a.ancho_cm
    alto_cm = a.alto_cm or round(ancho_cm * h / w, 1)

    sigma, tipo = analizar(cv2.cvtColor(orig, cv2.COLOR_BGR2GRAY))
    print(f"Imagen {w}×{h} px · {tipo} · grano {sigma:.1f}")

    caras = []
    if a.caras:
        try:
            caras = detectar_caras(orig)
        except Exception as e:  # sin los clasificadores de OpenCV
            print("No se pudieron buscar caras:", e)
    for c in a.caja_cara or []:
        x, y, cw, ch = [float(v) * s for v in c.split(",")]
        caras.append({"x": x, "y": y, "w": cw, "h": ch, "kp": None})
    fm = mascara_caras(caras, w, h) if caras else None

    det = mascara_detalles(orig, sigma, detalle, escala_area)
    if fm is not None:
        # en los rasgos de la cara se buscan líneas con la sensibilidad más alta
        extra = mascara_detalles(orig, sigma, 2, escala_area * 0.5)
        det = np.where((det == 0) & (fm == 2), extra, det)
    proteger = np.where((det > 0) | ((fm == 2) if fm is not None else False), 2,
                        np.where(fm > 0, 1, 0) if fm is not None else 0).astype(np.uint8)

    suave, nombre_suave = suavizar(orig, sigma, tipo, nv["sesgo"], escala, proteger, a.nlm)
    lab = a_lab(suave)
    gdet = ((det > 0) | ((fm == 2) if fm is not None else False)).astype(np.uint8)
    plano_pct = 0.0 if a.sin_degradados else suavizar_degradados(lab, gdet, escala)

    rng = np.random.default_rng(20261208)
    cent, unidos, agregados, piel = paleta(lab, k, det > 0, fm, rng)
    orden = np.argsort(-cent[:, 0])
    cent = cent[orden]
    etq = asignar(lab, cent)
    if det.any():
        etq = colorear_detalles(etq, det, a_lab(orig), cent)
    radio, pasadas = [(0, 0), (1, 2), (2, 1), (2, 2)][limpieza]
    etq = filtro_moda(etq, len(cent), radio, pasadas, gdet)

    C = cent.astype(np.float64)
    dE = np.sqrt(((C[:, None, :] - C[None, :, :]) ** 2).sum(-1)).tolist()
    opciones = dict(min_area=max(1.0, zona_min * escala_area), det=det, caras=fm, f_cara=0.45, f_rasgo=0.22,
                    pin_min=zona_min * escala_area * [1, 0.7, 0.35][detalle] if tipo == "foto" else 0,
                    pin_contraste=[38, 32, 26][detalle], conservar=not a.sin_conservar, keep_abs=12 * escala_area)
    reg, n, col = regiones(etq)
    zonas_iniciales = n
    etq, cons1 = fusionar(reg, n, col, dE, opciones)
    # tiras de 1 px: también se unen aunque superen el área mínima
    reg, n, col = regiones(etq)
    dist = distancia_interior(reg)
    rmax = np.zeros(n, np.float32)
    np.maximum.at(rmax, reg.ravel(), dist.ravel())
    sizes = np.bincount(reg.ravel(), minlength=n)
    opciones["forzar"] = (rmax <= 1.01 * escala + 0.5) & (sizes < opciones["min_area"] * 10)
    etq, cons2 = fusionar(reg, n, col, dE, opciones)

    # colores que quedaron en uso, con su color medio real; renumerados de claro a oscuro
    usados = np.unique(etq)
    remap = np.full(len(cent), -1, np.int32)
    medios = []
    for c in usados:
        medios.append(lab[etq == c].mean(0))
    medios = np.array(medios, np.float32)
    ordm = np.argsort(-medios[:, 0])
    remap[usados[ordm]] = np.arange(len(usados))
    etq = remap[etq]
    pal_lab = medios[ordm]
    pal_rgb = lab_a_rgb(pal_lab)
    pixeles = np.bincount(etq.ravel(), minlength=len(pal_rgb))

    reg, n, col = regiones(etq)
    dist = distancia_interior(reg)
    flat = reg.ravel()
    rmax = np.zeros(n, np.float32)
    np.maximum.at(rmax, flat, dist.ravel())
    cand = np.flatnonzero(dist.ravel() >= rmax[flat] - 1e-4)
    _, primero = np.unique(flat[cand], return_index=True)
    pos = cand[primero]
    polos = [(float(p % w) + 0.5, float(p // w) + 0.5, float(rmax[flat[p]]), int(col[flat[p]]) + 1) for p in pos]

    print(f"Zonas: {zonas_iniciales} → {n} · trazando contornos…")
    formas = trazar(reg, n)
    escala_imp = (a.ancho_cm / 2.54 * a.dpi) / w
    W, H = round(w * escala_imp), round(h * escala_imp)

    vista = dibujar(formas, col, pal_rgb, W, H, escala_imp, "color", a.dpi)
    Image.fromarray(vista).save(os.path.join(a.salida, "vista_previa.png"), dpi=(a.dpi, a.dpi))
    plantilla = poner_numeros(dibujar(formas, col, pal_rgb, W, H, escala_imp, "plantilla", a.dpi), polos, a.dpi, escala_imp, a.estilo)
    Image.fromarray(plantilla).save(os.path.join(a.salida, "plantilla.png"), dpi=(a.dpi, a.dpi))
    if a.pdf:
        Image.fromarray(plantilla).save(os.path.join(a.salida, "plantilla.pdf"), resolution=a.dpi)
    with open(os.path.join(a.salida, "plantilla.svg"), "w", encoding="utf-8") as f:
        f.write(svg(formas, col, pal_rgb, w, h, ancho_cm, alto_cm, "plantilla", polos, a.estilo))
    with open(os.path.join(a.salida, "vista_previa.svg"), "w", encoding="utf-8") as f:
        f.write(svg(formas, col, pal_rgb, w, h, ancho_cm, alto_cm, "color"))
    leyenda(pal_rgb, pixeles, os.path.join(a.salida, "leyenda.png"))

    # fidelidad: vista previa vectorial reducida al tamaño de trabajo contra la foto original
    prev_bgr = cv2.cvtColor(cv2.resize(vista, (w, h), interpolation=cv2.INTER_AREA), cv2.COLOR_RGB2BGR)
    de, ssim, pct = fidelidad(orig, prev_bgr)
    seg = round(time.time() - t0, 1)
    informe = {
        "imagen": os.path.basename(a.imagen), "trabajo_px": [w, h], "tipo": tipo, "grano": round(sigma, 2),
        "suavizado": nombre_suave + (" + NLM" if a.nlm else ""), "nivel": a.nivel,
        "colores_pedidos": k, "colores": int(len(pal_rgb)), "tonos_unidos": unidos, "colores_agregados": agregados,
        "colores_piel": piel, "caras": len(caras), "zonas": int(n), "zonas_iniciales": int(zonas_iniciales),
        "detalles_conservados": cons1 + cons2, "detalle_protegido_pct": round(100 * float(np.mean(det > 0)), 1),
        "degradados_pct": round(100 * plano_pct), "fidelidad_pct": pct, "deltaE": de, "ssim": ssim,
        "lienzo_cm": [ancho_cm, alto_cm], "dpi": a.dpi, "impresion_px": [W, H], "segundos": seg,
    }
    with open(os.path.join(a.salida, "informe.json"), "w", encoding="utf-8") as f:
        json.dump(informe, f, ensure_ascii=False, indent=2)
    print(f"Colores: {len(pal_rgb)} · Zonas: {n} · Caras: {len(caras)} · "
          f"Fidelidad: {pct} % (ΔE {de}, SSIM {ssim}) · {seg} s → {a.salida}")
    return informe


def main():
    p = argparse.ArgumentParser(description="Convierte una foto en una plantilla de pintura por números.")
    p.add_argument("imagen")
    p.add_argument("--nivel", choices=list(NIVELES), default="intermedio")
    p.add_argument("--colores", type=int, help="número de colores (por defecto, el del nivel; máx. 64)")
    p.add_argument("--zona-min", type=float, help="área mínima de zona en px, medida en una imagen de 1600 px")
    p.add_argument("--detalle", type=int, choices=[0, 1, 2], help="sensibilidad para líneas finas y brillos")
    p.add_argument("--limpieza", type=int, choices=[0, 1, 2, 3], help="filtro de puntitos sueltos")
    p.add_argument("--ancho-cm", type=float, default=40)
    p.add_argument("--alto-cm", type=float, help="por defecto, según la proporción de la foto")
    p.add_argument("--dpi", type=int, default=300, help="resolución de los PNG impresos (200–300)")
    p.add_argument("--trabajo", type=int, default=2400, help="lado largo de trabajo en px")
    p.add_argument("--estilo", choices=["numeros", "discretos", "contornos"], default="numeros")
    p.add_argument("--sin-caras", dest="caras", action="store_false", help="no buscar caras")
    p.add_argument("--caja-cara", action="append", help="cara a mano: x,y,ancho,alto en px de la foto original")
    p.add_argument("--nlm", action="store_true", help="quita el grano con Non-Local Means (más lento)")
    p.add_argument("--sin-degradados", action="store_true", help="no suavizar los degradados")
    p.add_argument("--sin-conservar", action="store_true", help="no conservar detalles pequeños de mucho contraste")
    p.add_argument("--pdf", action="store_true", help="también plantilla.pdf a tamaño real")
    p.add_argument("--salida", default="resultado")
    a = p.parse_args()
    a.colores = min(64, a.colores) if a.colores else None
    generar(a)


if __name__ == "__main__":
    main()
