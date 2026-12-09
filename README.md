# Canvify

Convierte cualquier foto en una plantilla de **pintura por números** lista para imprimir.
Funciona 100 % en el navegador: la foto nunca sale del dispositivo.

## Abrirla en tu PC

Haz doble clic en **`Abrir Canvify.bat`**. Se abre el navegador en `http://localhost:8080`
y queda una ventana negra abierta: es el pequeño servidor local. Ciérrala cuando termines.

¿Por qué no basta con abrir `index.html`? Los navegadores limitan lo que una página puede hacer
cuando se abre como archivo (`file://`): el modo sin conexión y la instalación como app no funcionan así.

## Publicarla gratis

### Opción A: Netlify (la más fácil, sin cuentas técnicas)
1. Entra en <https://app.netlify.com/drop> e inicia sesión (puedes usar tu cuenta de Google).
2. Arrastra la carpeta **Canvify** completa a la página.
3. En unos segundos te da una dirección del tipo `https://nombre-al-azar.netlify.app`.
   En *Site configuration → Change site name* puedes cambiarla, por ejemplo a `canvify-tuapodo`.
4. Para actualizarla, en el sitio ve a *Deploys* y vuelve a arrastrar la carpeta.

### Opción B: GitHub Pages
1. Crea una cuenta en <https://github.com> y un repositorio nuevo (público), por ejemplo `canvify`.
2. En el repositorio pulsa *Add file → Upload files*, arrastra todo el contenido de la carpeta
   (no la carpeta en sí: `index.html` debe quedar en la raíz) y pulsa *Commit changes*.
3. Ve a *Settings → Pages*, en *Branch* elige `main` y `/ (root)`, y guarda.
4. Al minuto estará en `https://TU-USUARIO.github.io/canvify/`.

Ambas opciones usan HTTPS, que es lo que permite instalarla en el celular.

## Instalarla en el celular

Abre la dirección publicada en el celular:
- **Android (Chrome):** menú ⋮ → *Instalar aplicación* (o *Agregar a la pantalla principal*).
- **iPhone (Safari):** botón Compartir → *Agregar a inicio*.

Después funciona sin conexión.

## Cuando cambies algo

Si editas archivos y vuelves a publicar, sube el número de `VERSION` en `sw.js`
(por ejemplo `canvify-v2`) para que los celulares que ya la instalaron descarguen la nueva versión.

## Qué hace con tu foto

- **Contornos vectoriales:** los bordes se trazan como curvas suaves (sin escalones) y cada borde
  entre dos zonas se traza una sola vez. El PDF es vectorial; los PNG salen a 200–300 ppp.
- **Hasta 64 colores** y cuatro niveles: Fácil, Intermedio, Alto y **Máximo detalle**.
- **Fidelidad con la foto** en porcentaje (diferencia de color ΔE y SSIM de formas y sombras).
- **Degradados** (cielo, piel, sombras) en bandas limpias en lugar de manchas.
- **Caras:** se detectan solas (MediaPipe, dentro del navegador y sin conexión) y reciben zonas más
  pequeñas, ojos, cejas, nariz y boca protegidos y colores propios para la piel. En la pestaña Foto
  cada cara tiene un recuadro que puedes mover, cambiar de tamaño o quitar; *Añadir cara* agrega uno.
  Con la malla de puntos de la cara (Face Landmarker) se protegen exactamente los ojos, las cejas,
  la nariz y los labios.
- **Sujeto principal:** DeepLab v3 separa a la persona (o animal, auto…) del fondo; el sujeto pesa
  más al elegir la paleta y conserva zonas más pequeñas, y el fondo se simplifica. Si no encuentra un
  sujeto claro (por ejemplo, personas dibujadas en un cómic), no cambia nada.
- **Fotos pequeñas:** se trabajan siempre a resolución completa (hasta ×4), así los contornos salen
  finos. Con *Limpiar con IA* (apagado por defecto) la ampliación la hace Real-ESRGAN, que quita el
  ruido y los cuadritos del JPEG; se ejecuta en la tarjeta gráfica con WebGPU (`js/upscale.js`).
- **Pintar por capas:** *1. Base* reúne solo las formas grandes (mismos colores) para cubrir el
  lienzo; *2. Detalles* trae solo las zonas que cambian encima. El PDF incluye las dos capas y cómo
  pasar la segunda al lienzo ya pintado (papel de transferencia o acetato).
- **Hojas de detalle ampliadas:** el PDF añade hojas A4/Carta con las partes de números diminutos
  y las caras ampliadas ×2 a ×4 (letras A, B, C… en la plantilla y un mapa en cada hoja).
- **Líneas:** grosor mínimo de 0,4 mm en el lienzo; solo el núcleo oscuro de cada línea lleva tinta.
- **Comparar:** deslizar, lado a lado con zoom sincronizado, superponer con opacidad y mapa de
  diferencias con un botón para ir a la zona que más difiere; botones para saltar a cada cara.
- **Estilos de plantilla:** con números, con números discretos, solo contornos o boceto a lápiz.

### Peso de los modelos de IA
Todo corre en el dispositivo; la foto nunca sale de él. Cada modelo se descarga la primera vez que
se usa y queda guardado para funcionar sin conexión.

| Modelo | Archivo | Tamaño | Licencia |
|---|---|---|---|
| Motor MediaPipe (WebAssembly) | `vendor/mediapipe/wasm/` | ~17 MB (≈5 MB comprimido) | Apache-2.0 |
| Detección de caras (BlazeFace) | `vendor/mediapipe/blaze_face_short_range.tflite` | 0,2 MB | Apache-2.0 |
| Puntos de la cara (Face Landmarker) | `vendor/mediapipe/face_landmarker.task` | 3,7 MB | Apache-2.0 |
| Sujeto y fondo (DeepLab v3) | `vendor/mediapipe/deeplab_v3.tflite` | 2,8 MB | Apache-2.0 |
| Limpieza de fotos (Real-ESRGAN general x4v3) | `vendor/realesrgan/realesr-general-x4v3.bin` | 2,4 MB | BSD-3 |
| Limpieza de dibujos (Real-ESRGAN animevideo v3) | `vendor/realesrgan/realesr-animevideov3.bin` | 1,2 MB | BSD-3 |

Los pesos de Real-ESRGAN están convertidos a float16 en el orden que usa `js/upscale.js`
(ver `vendor/realesrgan/LICENSE`). MediaPipe: ver `vendor/mediapipe/LICENSE` y `NOTICE`.

## Versión en Python

`pintura_por_numeros.py` hace lo mismo desde la línea de comandos (PNG a 300 ppp, SVG vectorial,
leyenda e informe con zonas, colores, fidelidad y tiempo). La versión anterior quedó en
`pintura_por_numeros_original.py`.

```
pip install "opencv-python<5" scikit-learn pillow numpy
python pintura_por_numeros.py foto.jpg --nivel maximo --ancho-cm 40 --alto-cm 50 --pdf
```

## Cómo está hecha

| Archivo | Qué hace |
|---|---|
| `index.html`, `css/styles.css` | Interfaz |
| `js/app.js` | Flujo de la app, ajustes, vistas, pincel, descargas |
| `js/engine.js` | Procesamiento en un Web Worker: análisis de grano, máscara de detalles y de caras, suavizado bilateral (o NLM), degradados, k-means en LAB con colores de piel, filtro de moda, fusión de zonas pequeñas y tiras finas, y trazado de contornos vectoriales |
| `js/vector.js` | Dibuja las curvas (vista coloreada, plantilla, boceto) en pantalla, PNG y PDF |
| `js/compare.js` | Fidelidad (ΔE y SSIM), mapa de diferencias y zonas que más difieren |
| `js/faces.js` | Caras, puntos de la cara y separación de sujeto y fondo con MediaPipe (`vendor/mediapipe/`) |
| `js/upscale.js` | Red Real-ESRGAN compacta en WebGPU (`vendor/realesrgan/`), por mosaicos y sin librerías |
| `js/placement.js` | Coloca los números (en milímetros) sin que se encimen; líneas guía para zonas diminutas |
| `js/pdf.js` | Generador de PDF propio (vectorial y comprimido), sin librerías externas |
| `js/exporter.js` | PDF a tamaño real o en hojas A4/Carta, PNG y leyenda |
| `js/colors.js` | Nombres de colores en español |
| `sw.js`, `manifest.webmanifest`, `icons/` | App instalable y sin conexión |
