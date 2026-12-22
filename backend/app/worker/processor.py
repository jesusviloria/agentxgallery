from datetime import datetime, timedelta, timezone
import io
import logging
from pathlib import Path
import tempfile
import time
import zipfile
from typing import Any

from PIL import Image, ImageOps

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover - opcional si falta libheif del sistema
    pillow_heif = None

try:
    import rawpy  # type: ignore[import-not-found]
except Exception:
    rawpy = None

from app.db import SupabaseDB
from app.services.cdn_tokens import compute_photo_object_version, notify_cdn_revocation
from app.services.storage import StorageService

logger = logging.getLogger("agentx.worker")

THUMB_MAX_EDGE = 640
PREVIEW_MAX_EDGE = 2048
THUMB_QUALITY = 80
PREVIEW_QUALITY = 86


def _extract_embedded_jpeg_from_cr3(raw_bytes: bytes) -> Image.Image | None:
    """
    Extrae el JPEG embebido de mayor resolución dentro de un archivo Canon CR3 (ISO BMFF).
    Conserva el CR3 original 100% intacto y permite previews sin requerir LibRaw compilado.
    """
    best_img: Image.Image | None = None
    best_pixels = 0
    pos = 0
    total = len(raw_bytes)

    while pos < total:
        soi = raw_bytes.find(b"\xff\xd8\xff", pos)
        if soi == -1:
            break
        # Busca el siguiente marcador EOI razonable (hasta 25 MB para previews Canon Full-Res)
        search_end = min(total, soi + 25 * 1024 * 1024)
        eoi = raw_bytes.find(b"\xff\xd9", soi + 3, search_end)
        if eoi == -1:
            pos = soi + 3
            continue

        candidate = raw_bytes[soi : eoi + 2]
        if len(candidate) >= 16_000:  # descarta miniaturas diminutas < 16 KB
            try:
                img = Image.open(io.BytesIO(candidate))
                img.load()
                pixels = img.width * img.height
                if pixels > best_pixels:
                    best_pixels = pixels
                    best_img = img
            except Exception:
                pass
        pos = eoi + 2

    return best_img


def _decode_image(raw_bytes: bytes, *, is_raw: bool, raw_format: str | None) -> Image.Image | None:
    if is_raw:
        if rawpy is not None:
            try:
                with rawpy.imread(io.BytesIO(raw_bytes)) as rp:
                    rgb = rp.postprocess(use_camera_wb=True, no_auto_bright=True)
                    return Image.fromarray(rgb)
            except Exception as exc:
                logger.warning("rawpy no pudo decodificar RAW (%s): %s", raw_format, exc)

        if (raw_format or "").upper() == "CR3":
            embedded = _extract_embedded_jpeg_from_cr3(raw_bytes)
            if embedded is not None:
                return embedded
        return None

    img = Image.open(io.BytesIO(raw_bytes))
    img.load()
    return img


def _render_webp(img: Image.Image, max_edge: int, quality: int) -> bytes:
    copy = img.copy()
    copy.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    if copy.mode not in ("RGB", "RGBA"):
        copy = copy.convert("RGB")
    buf = io.BytesIO()
    copy.save(buf, format="WEBP", quality=quality, method=4)
    return buf.getvalue()


async def process_image_job(
    db: SupabaseDB,
    storage: StorageService,
    job: dict[str, Any],
) -> None:
    photo_id = job["photo_id"]
    job_id = job["id"]
    source_override_key: str | None = job.get("source_key")
    started = time.monotonic()
    logger.info(
        "Job reclamado | job=%s | photo=%s | intento=%s | preview_manual=%s",
        job_id,
        photo_id,
        job.get("attempts", 1),
        bool(source_override_key),
    )

    photo = await db.select("photos", filters={"id": f"eq.{photo_id}"}, single=True)
    if not photo:
        logger.warning("Job descartado | job=%s | photo=%s no encontrada en BD", job_id, photo_id)
        await db.update("processing_jobs", {"status": "done"}, filters={"id": f"eq.{job_id}"})
        return

    await db.update("photos", {"processing_status": "processing"}, filters={"id": f"eq.{photo_id}"})

    try:
        download_key = source_override_key or photo["b2_original_key"]
        raw_bytes = storage.download_bytes(download_key)

        is_raw = bool(photo.get("is_raw")) and source_override_key is None
        img = _decode_image(
            raw_bytes,
            is_raw=is_raw,
            raw_format=photo.get("raw_format"),
        )

        if img is None:
            # RAW sin decodificador ni preview embebido: permite al fotógrafo asociar JPEG desde Lightroom
            logger.info("Foto RAW requiere preview manual | photo=%s | formato=%s", photo_id, photo.get("raw_format"))
            await db.update(
                "photos",
                {
                    "processing_status": "needs_preview",
                    "processing_error": "No se pudo extraer preview del archivo RAW. Sube un JPEG exportado desde Lightroom como preview.",
                },
                filters={"id": f"eq.{photo_id}"},
            )
            await db.update("processing_jobs", {"status": "done"}, filters={"id": f"eq.{job_id}"})
            return

        # Corrige rotación EXIF (crítico para iPhone y cámaras Canon)
        img = ImageOps.exif_transpose(img)
        width, height = img.size

        thumb_bytes = _render_webp(img, THUMB_MAX_EDGE, THUMB_QUALITY)
        preview_bytes = _render_webp(img, PREVIEW_MAX_EDGE, PREVIEW_QUALITY)

        owner_id = photo["owner_id"]
        gallery_id = photo["gallery_id"]
        thumb_key = storage.build_thumb_key(owner_id, gallery_id, photo_id)
        preview_key = storage.build_preview_key(owner_id, gallery_id, photo_id)

        storage.upload_bytes(thumb_key, thumb_bytes, "image/webp")
        storage.upload_bytes(preview_key, preview_bytes, "image/webp")

        old_version = compute_photo_object_version(photo)
        updated_photo = await db.update(
            "photos",
            {
                "width": width,
                "height": height,
                "b2_thumb_key": thumb_key,
                "b2_preview_key": preview_key,
                "processing_status": "ready",
                "processing_error": None,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            },
            filters={"id": f"eq.{photo_id}"},
            single=True,
        )
        if updated_photo:
            new_version = compute_photo_object_version(updated_photo)
            if new_version != old_version and (
                photo.get("b2_preview_key") or photo.get("preview_source") == "manual_override"
            ):
                await notify_cdn_revocation(
                    gallery_id=gallery_id,
                    tenant_id=owner_id,
                    photo_id=photo_id,
                    revoked=False,
                    current_version=new_version,
                    previous_version=old_version,
                    purge_cache=True,
                )
        await db.update(
            "processing_jobs",
            {"status": "done", "last_error": None},
            filters={"id": f"eq.{job_id}"},
        )
        elapsed_ms = int((time.monotonic() - started) * 1000)
        logger.info(
            "Foto procesada | job=%s | photo=%s | %dx%d | orig=%dB thumb=%dB preview=%dB | %dms",
            job_id,
            photo_id,
            width,
            height,
            len(raw_bytes),
            len(thumb_bytes),
            len(preview_bytes),
            elapsed_ms,
        )

    except Exception as exc:
        attempts = int(job.get("attempts") or 1)
        max_attempts = int(job.get("max_attempts") or 3)
        next_job_status = "failed" if attempts >= max_attempts else "queued"
        logger.error(
            "Error procesando foto | job=%s | photo=%s | intento=%d/%d | siguiente=%s | error=%s",
            job_id,
            photo_id,
            attempts,
            max_attempts,
            next_job_status,
            f"{type(exc).__name__}: {str(exc)[:240]}",
        )
        await db.update(
            "processing_jobs",
            {"status": next_job_status, "last_error": str(exc)[:500]},
            filters={"id": f"eq.{job_id}"},
        )
        if next_job_status == "failed":
            await db.update(
                "photos",
                {"processing_status": "failed", "processing_error": str(exc)[:500]},
                filters={"id": f"eq.{photo_id}"},
            )


async def process_download_job(
    db: SupabaseDB,
    storage: StorageService,
    job: dict[str, Any],
) -> None:
    """Empaqueta galerías grandes o RAW pesados en un archivo ZIP temporal en B2."""
    job_id = job["id"]
    gallery_id = job["gallery_id"]
    quality = job["quality"]
    photo_ids: list[str] = job.get("photo_ids") or []

    try:
        photos: list[dict[str, Any]] = await db.select(
            "photos",
            filters={"gallery_id": f"eq.{gallery_id}", "deleted_at": "is.null"},
            order="sort_order.asc,created_at.asc",
        )
        selected = [p for p in photos if p["id"] in set(photo_ids)]
        if not selected:
            raise RuntimeError("No hay fotografías válidas para empaquetar.")

        with tempfile.NamedTemporaryFile(suffix=".zip", delete=True) as tmp:
            used_names: set[str] = set()
            written_count = 0
            with zipfile.ZipFile(tmp, mode="w", compression=zipfile.ZIP_STORED, allowZip64=True) as zf:
                for idx, p in enumerate(selected, start=1):
                    if quality == "opt":
                        key = p.get("b2_preview_key")
                        if not key:
                            continue
                        base_name = f"{Path(p['original_filename']).stem}_opt.webp"
                    else:
                        key = p["b2_original_key"]
                        base_name = p["original_filename"]

                    arcname = base_name
                    if arcname in used_names:
                        arcname = f"{Path(base_name).stem}_{idx}{Path(base_name).suffix}"
                    used_names.add(arcname)

                    with zf.open(arcname, mode="w") as dest:
                        for chunk in storage.stream_object(key):
                            dest.write(chunk)
                    written_count += 1

            tmp.flush()
            tmp.seek(0)
            archive_key = storage.build_archive_key(gallery_id, job_id)
            storage.upload_fileobj(archive_key, tmp, "application/zip")

        expires_at = (datetime.now(timezone.utc) + timedelta(hours=6)).isoformat()
        await db.update(
            "download_jobs",
            {
                "status": "ready",
                "b2_archive_key": archive_key,
                "expires_at": expires_at,
                "error_message": None,
            },
            filters={"id": f"eq.{job_id}"},
        )
        await db.insert(
            "gallery_events",
            {
                "gallery_id": gallery_id,
                "visitor_session_id": job.get("visitor_session_id"),
                "event_type": "download_bulk",
                "quality": quality,
                "photo_count": max(written_count, 1),
            },
        )
        logger.info("ZIP en segundo plano listo: %s (%d fotos)", job_id, written_count)

    except Exception as exc:
        logger.exception("Error creando ZIP masivo %s", job_id)
        await db.update(
            "download_jobs",
            {"status": "failed", "error_message": str(exc)[:500]},
            filters={"id": f"eq.{job_id}"},
        )
