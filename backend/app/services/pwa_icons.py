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

ALLOWED_ICON_SIZES = {180, 192, 512}


def build_default_gallery_icon(size: int) -> bytes:
    """Icono neutro minimalista de AGENTX Gallery cuando aún no existe portada manual."""
    img = Image.new("RGB", (size, size), color=(17, 17, 20))
    draw = ImageDraw.Draw(img)
    pad = int(size * 0.16)
    stroke = max(4, int(size * 0.032))
    # Marco minimalista estilo visor fotográfico iOS
    draw.rounded_rectangle(
        [pad, pad, size - pad, size - pad],
        radius=int(size * 0.18),
        outline=(245, 245, 247),
        width=stroke,
    )
    cx, cy = size // 2, size // 2
    r = int(size * 0.16)
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=(245, 245, 247), width=stroke)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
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
