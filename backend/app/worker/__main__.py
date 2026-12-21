import asyncio
import logging

from app.config import get_settings
from app.db import get_db
from app.services.storage import get_storage
from app.worker.processor import process_download_job, process_image_job

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
logger = logging.getLogger("agentx.worker")


async def run_loop() -> None:
    settings = get_settings()
    if not settings.supabase_configured or not settings.b2_configured:
        logger.error(
            "Falta configurar Supabase o Backblaze B2 en backend/.env. "
            "Completa las variables antes de iniciar el worker."
        )
        return

    db = get_db()
    storage = get_storage()
    logger.info("AGENTX Gallery Worker iniciado (procesamiento de imágenes + ZIP masivo).")

    try:
        while True:
            did_work = False
            try:
                jobs = await db.rpc("claim_next_processing_job")
                if jobs:
                    did_work = True
                    for job in jobs:
                        await process_image_job(db, storage, job)

                dl_jobs = await db.rpc("claim_next_download_job")
                if dl_jobs:
                    did_work = True
                    for job in dl_jobs:
                        await process_download_job(db, storage, job)
            except Exception as exc:
                logger.warning("Error transitorio en ciclo del worker (%s); reconectando...", exc)
                await db.close()
                await asyncio.sleep(3.0)
                continue

            if not did_work:
                await asyncio.sleep(1.5)
    finally:
        await db.close()


if __name__ == "__main__":
    asyncio.run(run_loop())
