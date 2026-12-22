"""
Generación de iconos cuadrados PNG (180, 192, 512) para la PWA individual de cada galería.
- Si el fotógrafo seleccionó manualmente una portada (cover_photo_id), deriva el icono
  exclusivamente de esa portada y lo cachea en B2 privado.
- Si NO hay portada seleccionada, genera un icono neutro oficial de AGENTX Gallery
  (jamás elige automáticamente una foto de la galería).
"""
import io
from PIL import Image, ImageDraw, ImageOps

from app.services.storage import StorageService

ALLOWED_ICON_SIZES = {32, 64, 180, 192, 512}


def build_default_gallery_icon(size: int) -> bytes:
    """Icono oficial minimalista de AGENTX Gallery cuando aún no existe portada manual."""
    scale = 4 if size < 128 else 2
    canvas = size * scale
    img = Image.new("RGB", (canvas, canvas), color=(14, 14, 17))
    draw = ImageDraw.Draw(img)

    # Marco de galería fotográfica limpio y elegante
    pad = int(canvas * 0.14)
    stroke = max(4, int(canvas * 0.042))
    draw.rounded_rectangle(
        [pad, pad, canvas - pad, canvas - pad],
        radius=int(canvas * 0.16),
        outline=(245, 245, 247),
        width=stroke,
    )
    # Silueta minimalista de paisaje/composición fotográfica interior
    inner_left = int(canvas * 0.24)
    inner_right = int(canvas * 0.76)
    inner_bottom = int(canvas * 0.73)
    draw.polygon(
        [
            (inner_left, inner_bottom),
            (int(canvas * 0.43), int(canvas * 0.47)),
            (int(canvas * 0.56), int(canvas * 0.61)),
            (int(canvas * 0.65), int(canvas * 0.52)),
            (inner_right, inner_bottom),
        ],
        fill=(245, 245, 247),
    )
    # Sol / punto focal minimalista superior derecho
    sun_r = max(4, int(canvas * 0.065))
    sun_cx = int(canvas * 0.64)
    sun_cy = int(canvas * 0.35)
    draw.ellipse(
        [sun_cx - sun_r, sun_cy - sun_r, sun_cx + sun_r, sun_cy + sun_r],
        fill=(245, 245, 247),
    )

    out = img.resize((size, size), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    out.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def render_square_icon_from_image(image_bytes: bytes, size: int) -> bytes:
    """Genera un icono PNG cuadrado optimizado a partir de la portada manual seleccionada."""
    img = Image.open(io.BytesIO(image_bytes))
    img = ImageOps.exif_transpose(img)
    if img.mode != "RGB":
        img = img.convert("RGB")
    squared = ImageOps.fit(img, (size, size), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))
    buf = io.BytesIO()
    squared.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def build_pwa_icon_key(owner_id: str, gallery_id: str, cover_photo_id: str, size: int) -> str:
    return f"tenants/{owner_id}/galleries/{gallery_id}/pwa-icons/{cover_photo_id}_{size}.png"


def get_or_generate_gallery_pwa_icon(
    storage: StorageService,
    *,
    owner_id: str,
    gallery_id: str,
    cover_photo: dict | None,
    size: int,
) -> bytes:
    if size not in ALLOWED_ICON_SIZES:
        size = 192

    if not cover_photo:
        return build_default_gallery_icon(size)

    source_key = cover_photo.get("b2_preview_key") or cover_photo.get("b2_thumb_key")
    if not source_key:
        if not cover_photo.get("is_raw") and cover_photo.get("mime_type") in (
            "image/jpeg",
            "image/png",
            "image/webp",
        ):
            source_key = cover_photo.get("b2_original_key")
    if not source_key:
        return build_default_gallery_icon(size)

    icon_key = build_pwa_icon_key(owner_id, gallery_id, cover_photo["id"], size)
    try:
        exists, _ = storage.object_exists(icon_key)
        if exists:
            return storage.download_bytes(icon_key)
    except Exception:
        pass

    try:
        src_bytes = storage.download_bytes(source_key)
        png_bytes = render_square_icon_from_image(src_bytes, size)
        try:
            storage.upload_bytes(icon_key, png_bytes, "image/png")
        except Exception:
            pass
        return png_bytes
    except Exception:
        return build_default_gallery_icon(size)
