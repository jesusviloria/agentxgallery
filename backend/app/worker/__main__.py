import asyncio
import logging
import time

from app.config import get_settings
from app.db import get_db
from app.services.storage import get_storage
from app.worker.processor import (
    pillow_heif,
    process_download_job,
    process_image_job,
    rawpy,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
logger = logging.getLogger("agentx.worker")

POLL_INTERVAL_SECONDS = 1.5
HEARTBEAT_INTERVAL_SECONDS = 300.0


async def _log_queue_snapshot(db, label: str) -> None:
    try:
        img_queued = await db.count("processing_jobs", filters={"status": "eq.queued"})
        img_running = await db.count("processing_jobs", filters={"status": "eq.processing"})
        img_failed = await db.count("processing_jobs", filters={"status": "eq.failed"})
        dl_queued = await db.count("download_jobs", filters={"status": "eq.queued"})
        logger.info(
            "Worker %s | cola_imagenes(queued=%d, processing=%d, failed=%d) | cola_zip(queued=%d)",
            label,
            img_queued,
            img_running,
            img_failed,
            dl_queued,
        )
    except Exception as exc:
        logger.warning("Worker %s | no se pudo consultar resumen de colas: %s", label, type(exc).__name__)


async def run_loop() -> None:
    settings = get_settings()
    if not settings.supabase_configured or not settings.b2_configured:
        logger.error(
            "Configuración incompleta para el worker: supabase_configured=%s b2_configured=%s. "
            "Completa las variables de entorno antes de iniciar.",
            settings.supabase_configured,
            settings.b2_configured,
        )
        return

    db = get_db()
    storage = get_storage()
    logger.info(
        "AGENTX Gallery Worker iniciado | env=%s | bucket=%s | region=%s | heif=%s | rawpy=%s | poll=%.1fs",
        settings.app_env,
        settings.b2_bucket_name,
        settings.b2_region or "default",
        pillow_heif is not None,
        rawpy is not None,
        POLL_INTERVAL_SECONDS,
    )
    await _log_queue_snapshot(db, "arranque")

    cycles = 0
    processed_images = 0
    processed_zips = 0
    last_heartbeat = time.monotonic()

    try:
        while True:
            did_work = False
            cycles += 1
            try:
                jobs = await db.rpc("claim_next_processing_job")
                if jobs:
                    did_work = True
                    for job in jobs:
                        await process_image_job(db, storage, job)
                        processed_images += 1

                dl_jobs = await db.rpc("claim_next_download_job")
                if dl_jobs:
                    did_work = True
                    for job in dl_jobs:
                        await process_download_job(db, storage, job)
                        processed_zips += 1
            except Exception as exc:
                logger.warning(
                    "Error transitorio en ciclo #%d del worker (%s: %s); reconectando...",
                    cycles,
                    type(exc).__name__,
                    str(exc)[:200],
                )
                await db.close()
                await asyncio.sleep(3.0)
                continue

            now = time.monotonic()
            if now - last_heartbeat >= HEARTBEAT_INTERVAL_SECONDS:
                logger.info(
                    "Worker heartbeat | ciclos=%d | imagenes_procesadas=%d | zips_procesados=%d",
                    cycles,
                    processed_images,
                    processed_zips,
                )
                await _log_queue_snapshot(db, "heartbeat")
                last_heartbeat = now

            if not did_work:
                await asyncio.sleep(POLL_INTERVAL_SECONDS)
    finally:
        await db.close()


if __name__ == "__main__":
    asyncio.run(run_loop())
