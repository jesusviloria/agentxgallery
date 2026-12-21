from dataclasses import dataclass
from pathlib import Path
from fastapi import HTTPException, status


@dataclass(frozen=True)
class SupportedMedia:
    extension: str
    canonical_mime: str
    is_raw: bool
    raw_format: str | None


SUPPORTED_EXTENSIONS: dict[str, SupportedMedia] = {
    ".jpg": SupportedMedia("jpg", "image/jpeg", False, None),
    ".jpeg": SupportedMedia("jpg", "image/jpeg", False, None),
    ".png": SupportedMedia("png", "image/png", False, None),
    ".webp": SupportedMedia("webp", "image/webp", False, None),
    ".heic": SupportedMedia("heic", "image/heic", False, None),
    ".heif": SupportedMedia("heif", "image/heif", False, None),
    ".cr3": SupportedMedia("cr3", "image/x-canon-cr3", True, "CR3"),
}

MANUAL_PREVIEW_EXTENSIONS: dict[str, SupportedMedia] = {
    ".jpg": SupportedMedia("jpg", "image/jpeg", False, None),
    ".jpeg": SupportedMedia("jpg", "image/jpeg", False, None),
    ".png": SupportedMedia("png", "image/png", False, None),
    ".webp": SupportedMedia("webp", "image/webp", False, None),
}


def inspect_upload_file(filename: str, mime_type: str, size_bytes: int, max_bytes: int) -> SupportedMedia:
    if size_bytes <= 0 or size_bytes > max_bytes:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"El tamaño del archivo supera el máximo permitido ({max_bytes // (1024 * 1024)} MB).",
        )
    ext = Path(filename).suffix.lower()
    media = SUPPORTED_EXTENSIONS.get(ext)
    if media is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Formato no admitido. Formatos soportados: JPEG, PNG, WebP, HEIC/HEIF y Canon CR3.",
        )
    return media


def inspect_manual_preview_file(filename: str, size_bytes: int, max_bytes: int = 35 * 1024 * 1024) -> SupportedMedia:
    if size_bytes <= 0 or size_bytes > max_bytes:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="El archivo de preview supera el tamaño máximo permitido (35 MB).",
        )
    ext = Path(filename).suffix.lower()
    media = MANUAL_PREVIEW_EXTENSIONS.get(ext)
    if media is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="La preview manual debe ser JPEG, PNG o WebP (por ejemplo, un JPEG exportado desde Lightroom).",
        )
    return media


def sanitize_filename(filename: str) -> str:
    base = Path(filename).name.strip()
    if not base:
        return "photo.jpg"
    return base[:200]
