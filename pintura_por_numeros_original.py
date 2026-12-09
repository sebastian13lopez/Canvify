"""
Pintura por números: convierte una foto en plantilla con contornos + números,
leyenda de colores y vista previa coloreada.

Uso:
    python pintura_por_numeros.py foto.jpg --colores 24 --zona-min 120 --salida carpeta

Requisitos:
    pip install opencv-python scikit-learn pillow numpy
"""
import argparse
import os

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from sklearn.cluster import KMeans


def cargar_fuente(tam):
    for ruta in ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                 "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                 "C:/Windows/Fonts/arialbd.ttf", "C:/Windows/Fonts/arial.ttf",
                 "/Library/Fonts/Arial Bold.ttf"]:
        if os.path.exists(ruta):
            return ImageFont.truetype(ruta, tam)
    return ImageFont.load_default()


def suavizar(img, fuerza=7):
    # Quita el grano de la foto sin borrar bordes importantes
    img = cv2.fastNlMeansDenoisingColored(img, None, fuerza, fuerza, 7, 21)
    for _ in range(2 if fuerza >= 6 else 1):
        img = cv2.bilateralFilter(img, 9, 40, 9)
    return img


def cuantizar(img, k):
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB).reshape(-1, 3).astype(np.float32)
    muestra = lab[np.random.default_rng(0).choice(len(lab), min(60000, len(lab)), replace=False)]
    km = KMeans(n_clusters=k, n_init=4, random_state=0).fit(muestra)
    etiquetas = km.predict(lab).reshape(img.shape[:2])
    centros = km.cluster_centers_
    # Ordenar colores de claro a oscuro para que la numeración sea lógica
    orden = np.argsort(-centros[:, 0])
    remap = np.empty(k, int)
    remap[orden] = np.arange(k)
    etiquetas = remap[etiquetas]
    centros = centros[orden]
    rgb = cv2.cvtColor(centros.reshape(1, -1, 3).clip(0, 255).astype(np.uint8),
                       cv2.COLOR_LAB2RGB).reshape(-1, 3)
    return etiquetas, rgb


def filtro_moda(etiquetas, k, radio=2, pasadas=2):
    # Elimina puntitos sueltos: cada píxel toma el color más común de su vecindario
    for _ in range(pasadas):
        votos = np.zeros((k,) + etiquetas.shape, np.float32)
        for c in range(k):
            votos[c] = cv2.boxFilter((etiquetas == c).astype(np.float32), -1,
                                     (2 * radio + 1, 2 * radio + 1))
        etiquetas = votos.argmax(0)
    return etiquetas


def fusionar_pequenas(etiquetas, area_min, max_iter=8):
    # Une zonas demasiado pequeñas para pintar con su vecina más parecida en borde
    kern = np.ones((3, 3), np.uint8)
    for _ in range(max_iter):
        cambios = 0
        for c in np.unique(etiquetas):
            mask = (etiquetas == c).astype(np.uint8)
            n, comp, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=4)
            for i in range(1, n):
                if stats[i, cv2.CC_STAT_AREA] >= area_min:
                    continue
                x, y, w, h = stats[i, :4]
                x0, y0 = max(x - 2, 0), max(y - 2, 0)
                x1, y1 = min(x + w + 2, etiquetas.shape[1]), min(y + h + 2, etiquetas.shape[0])
                sub = comp[y0:y1, x0:x1] == i
                anillo = cv2.dilate(sub.astype(np.uint8), kern).astype(bool) & ~sub
                vecinos = etiquetas[y0:y1, x0:x1][anillo]
                vecinos = vecinos[vecinos != c]
                if len(vecinos) == 0:
                    continue
                nuevo = np.bincount(vecinos).argmax()
                etiquetas[y0:y1, x0:x1][sub] = nuevo
                cambios += 1
        if cambios == 0:
            break
    return etiquetas


def generar(ruta, k, area_min, escala, salida, fuerza=7, radio_moda=2):
    os.makedirs(salida, exist_ok=True)
    img = cv2.imread(ruta)
    img = suavizar(img, fuerza)
    etiquetas, paleta = cuantizar(img, k)
    etiquetas = filtro_moda(etiquetas, k, radio=radio_moda)
    etiquetas = fusionar_pequenas(etiquetas, area_min)

    # Renumerar solo colores que quedaron en uso
    usados = np.unique(etiquetas)
    remap = np.zeros(k, int)
    remap[usados] = np.arange(len(usados))
    etiquetas = remap[etiquetas]
    paleta = paleta[usados]

    h, w = etiquetas.shape
    H, W = h * escala, w * escala
    # Ampliar con bordes suaves (sin escalones): cada color se amplía difuminado y gana el más fuerte
    grande = np.zeros((H, W), np.uint8)
    mejor = np.full((H, W), -1, np.float32)
    for c in range(len(paleta)):
        m = cv2.resize((etiquetas == c).astype(np.float32), (W, H), interpolation=cv2.INTER_CUBIC)
        m = cv2.GaussianBlur(m, (0, 0), escala * 0.8)
        gana = m > mejor
        grande[gana] = c
        mejor[gana] = m[gana]

    # Vista previa coloreada
    Image.fromarray(paleta[grande].astype(np.uint8)).save(os.path.join(salida, "vista_previa.png"))

    # Contornos
    bordes = np.zeros((H, W), bool)
    bordes[:, 1:] |= grande[:, 1:] != grande[:, :-1]
    bordes[1:, :] |= grande[1:, :] != grande[:-1, :]
    lienzo = np.full((H, W, 3), 255, np.uint8)
    lienzo[bordes] = (110, 110, 110)
    plantilla = Image.fromarray(lienzo)
    dibujo = ImageDraw.Draw(plantilla)

    # Números: en el punto más "interior" de cada zona
    fuentes = {}
    for c in range(len(paleta)):
        mask = (grande == c).astype(np.uint8)
        n, comp, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=4)
        for i in range(1, n):
            x, y, ww, hh, _a = stats[i]
            sub = (comp[y:y + hh, x:x + ww] == i).astype(np.uint8)
            dist = cv2.distanceTransform(np.pad(sub, 1), cv2.DIST_L2, 3)[1:-1, 1:-1]
            r = dist.max()
            py, px = np.unravel_index(dist.argmax(), dist.shape)
            tam = int(min(max(r * 1.1, 9), 13 * escala))
            if tam not in fuentes:
                fuentes[tam] = cargar_fuente(tam)
            dibujo.text((x + px, y + py), str(c + 1), fill=(60, 60, 60),
                        font=fuentes[tam], anchor="mm")
    plantilla.save(os.path.join(salida, "plantilla.png"))

    # Leyenda
    cols = 4
    filas = (len(paleta) + cols - 1) // cols
    cw, ch = 300, 90
    ley = Image.new("RGB", (cols * cw + 40, filas * ch + 100), "white")
    d = ImageDraw.Draw(ley)
    d.text((20, 20), "Leyenda de colores", fill="black", font=cargar_fuente(36))
    f = cargar_fuente(26)
    for i, col in enumerate(paleta):
        x = 20 + (i % cols) * cw
        y = 80 + (i // cols) * ch
        d.rectangle([x, y, x + 70, y + 70], fill=tuple(int(v) for v in col), outline="black", width=2)
        hexa = "#%02X%02X%02X" % tuple(int(v) for v in col)
        d.text((x + 85, y + 8), f"{i + 1}", fill="black", font=f)
        d.text((x + 85, y + 40), hexa, fill=(90, 90, 90), font=cargar_fuente(20))
    ley.save(os.path.join(salida, "leyenda.png"))

    n_zonas = sum(cv2.connectedComponents((etiquetas == c).astype(np.uint8), connectivity=4)[0] - 1
                  for c in range(len(paleta)))
    print(f"Colores: {len(paleta)}  |  Zonas a pintar: {n_zonas}")


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("imagen")
    p.add_argument("--colores", type=int, default=24)
    p.add_argument("--zona-min", type=int, default=120, help="área mínima de zona en píxeles (imagen original)")
    p.add_argument("--escala", type=int, default=3, help="aumento para imprimir")
    p.add_argument("--salida", default="resultado")
    p.add_argument("--suavizado", type=int, default=7, help="quita grano; menos = más detalle")
    p.add_argument("--limpieza", type=int, default=2, help="radio del filtro de puntitos; 1 = más detalle")
    a = p.parse_args()
    generar(a.imagen, a.colores, a.zona_min, a.escala, a.salida, a.suavizado, a.limpieza)
