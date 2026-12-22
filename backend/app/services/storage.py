from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import BinaryIO, Iterator
from urllib.parse import quote
import boto3
from botocore.client import Config
from botocore.exceptions import ClientError
from fastapi import HTTPException, status

from app.config import Settings, get_settings


@dataclass(frozen=True)
class PresignedUpload:
    url: str
    headers: dict[str, str]
    key: str


class StorageService(ABC):
    """
    Interfaz desacoplada de almacenamiento de objetos.
    Diseñada para compartir infraestructura y convención de claves con AGENTX Drive.
    """

    @staticmethod
    def build_original_key(owner_id: str, gallery_id: str, photo_id: str, ext: str) -> str:
        clean_ext = ext.lower().lstrip(".")
        return f"tenants/{owner_id}/galleries/{gallery_id}/originals/{photo_id}.{clean_ext}"

    @staticmethod
    def build_preview_key(owner_id: str, gallery_id: str, photo_id: str) -> str:
        return f"tenants/{owner_id}/galleries/{gallery_id}/previews/{photo_id}.webp"

    @staticmethod
    def build_thumb_key(owner_id: str, gallery_id: str, photo_id: str) -> str:
        return f"tenants/{owner_id}/galleries/{gallery_id}/thumbs/{photo_id}.webp"

    @staticmethod
    def build_manual_preview_source_key(owner_id: str, gallery_id: str, photo_id: str, ext: str) -> str:
        clean_ext = ext.lower().lstrip(".")
        return f"tenants/{owner_id}/galleries/{gallery_id}/preview-sources/{photo_id}.{clean_ext}"

    @staticmethod
    def build_archive_key(gallery_id: str, job_id: str) -> str:
        return f"temp/archives/{gallery_id}/{job_id}.zip"

    @abstractmethod
    def presign_put(self, key: str, content_type: str, ttl_seconds: int) -> PresignedUpload:
        ...

    @abstractmethod
    def presign_get(
        self,
        key: str,
        ttl_seconds: int,
        *,
        download_filename: str | None = None,
    ) -> str:
        ...

    @abstractmethod
    def object_exists(self, key: str) -> tuple[bool, int | None]:
        ...

    @abstractmethod
    def download_bytes(self, key: str) -> bytes:
        ...

    @abstractmethod
    def stream_object(self, key: str, chunk_size: int = 1024 * 256) -> Iterator[bytes]:
        ...

    @abstractmethod
    def upload_bytes(self, key: str, data: bytes, content_type: str) -> None:
        ...

    @abstractmethod
    def upload_fileobj(self, key: str, fileobj: BinaryIO, content_type: str) -> None:
        ...

    @abstractmethod
    def delete_keys(self, keys: list[str]) -> None:
        ...


class BackblazeB2Storage(StorageService):
    """Implementación S3-compatible para bucket privado de Backblaze B2."""

    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self._client = None

    def _get_client(self):
        if not self.settings.b2_configured:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Backblaze B2 no está configurado todavía en backend/.env.",
            )
        if self._client is None:
            self._client = boto3.client(
                "s3",
                endpoint_url=self.settings.b2_endpoint_url,
                region_name=self.settings.b2_region or "us-west-004",
                aws_access_key_id=self.settings.b2_application_key_id,
                aws_secret_access_key=self.settings.b2_application_key,
                config=Config(
                    signature_version="s3v4",
                    request_checksum_calculation="when_required",
                    response_checksum_validation="when_required",
                    s3={"addressing_style": "path"},
                ),
            )
        return self._client

    @property
    def bucket(self) -> str:
        return self.settings.b2_bucket_name

    def presign_put(self, key: str, content_type: str, ttl_seconds: int) -> PresignedUpload:
        client = self._get_client()
        url = client.generate_presigned_url(
            ClientMethod="put_object",
            Params={
                "Bucket": self.bucket,
                "Key": key,
                "ContentType": content_type,
            },
            ExpiresIn=ttl_seconds,
        )
        return PresignedUpload(
            url=url,
            headers={"Content-Type": content_type},
            key=key,
        )

    def presign_get(
        self,
        key: str,
        ttl_seconds: int,
        *,
        download_filename: str | None = None,
    ) -> str:
        client = self._get_client()
        params: dict[str, str] = {"Bucket": self.bucket, "Key": key}
        if download_filename:
            safe_name = download_filename.replace('"', "").replace("\n", "").replace("\r", "")
            encoded = quote(safe_name)
            params["ResponseContentDisposition"] = (
                f"attachment; filename=\"{safe_name}\"; filename*=UTF-8''{encoded}"
            )
        return client.generate_presigned_url(
            ClientMethod="get_object",
            Params=params,
            ExpiresIn=ttl_seconds,
        )

    def object_exists(self, key: str) -> tuple[bool, int | None]:
        client = self._get_client()
        try:
            head = client.head_object(Bucket=self.bucket, Key=key)
            return True, int(head.get("ContentLength", 0))
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code in ("404", "NoSuchKey", "NotFound"):
                return False, None
            raise

    def download_bytes(self, key: str) -> bytes:
        client = self._get_client()
        obj = client.get_object(Bucket=self.bucket, Key=key)
        return obj["Body"].read()

    def stream_object(self, key: str, chunk_size: int = 1024 * 256) -> Iterator[bytes]:
        client = self._get_client()
        obj = client.get_object(Bucket=self.bucket, Key=key)
        body = obj["Body"]
        try:
            while True:
                chunk = body.read(chunk_size)
                if not chunk:
                    break
                yield chunk
        finally:
            body.close()

    def upload_bytes(self, key: str, data: bytes, content_type: str) -> None:
        client = self._get_client()
        client.put_object(
            Bucket=self.bucket,
            Key=key,
            Body=data,
            ContentType=content_type,
        )

    def upload_fileobj(self, key: str, fileobj: BinaryIO, content_type: str) -> None:
        client = self._get_client()
        client.upload_fileobj(
            Fileobj=fileobj,
            Bucket=self.bucket,
            Key=key,
            ExtraArgs={"ContentType": content_type},
        )

    def delete_keys(self, keys: list[str]) -> None:
        valid = [k for k in keys if k]
        if not valid:
            return
        client = self._get_client()
        failed: list[str] = []
        # Borra en lotes de máximo 1000 objetos e inspecciona fallos parciales S3/B2
        for i in range(0, len(valid), 1000):
            batch = valid[i : i + 1000]
            resp = client.delete_objects(
                Bucket=self.bucket,
                Delete={"Objects": [{"Key": k} for k in batch], "Quiet": True},
            )
            for err in (resp or {}).get("Errors", []) or []:
                code = str(err.get("Code") or "")
                if code in ("NoSuchKey", "404", "NotFound"):
                    # Idempotente: el objeto ya no existía en Backblaze B2
                    continue
                failed.append(f"{err.get('Key', '?')}:{code or 'UnknownError'}")
        if failed:
            sample = ", ".join(failed[:5])
            raise RuntimeError(
                f"Fallo parcial al eliminar {len(failed)} objeto(s) en Backblaze B2 ({sample})."
            )


_storage_instance: StorageService | None = None


def get_storage() -> StorageService:
    global _storage_instance
    if _storage_instance is None:
        _storage_instance = BackblazeB2Storage()
    return _storage_instance
