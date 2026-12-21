from typing import Any
from urllib.parse import quote
import httpx
from fastapi import HTTPException, status

from app.config import Settings, get_settings


class SupabaseDB:
    """Cliente async liviano contra Supabase PostgREST usando service_role en backend."""

    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self._client: httpx.AsyncClient | None = None

    def _ensure_configured(self) -> None:
        if not self.settings.supabase_configured:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Supabase no está configurado todavía en backend/.env.",
            )

    @property
    def base_url(self) -> str:
        return self.settings.supabase_url.rstrip("/")

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        api_key = self.settings.supabase_service_role_key
        headers = {
            "apikey": api_key,
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        # Las nuevas claves opacas sb_secret_ NO son JWT y deben enviarse solo en `apikey`.
        # Se mantiene `Authorization: Bearer` únicamente para claves legadas service_role (JWT).
        if api_key and not api_key.startswith("sb_secret_"):
            headers["Authorization"] = f"Bearer {api_key}"
        if extra:
            headers.update(extra)
        return headers

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(timeout=30.0)
        return self._client

    async def close(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()

    def _raise_for_error(self, resp: httpx.Response) -> None:
        if resp.is_success:
            return
        try:
            body = resp.json()
            msg = body.get("message") or body.get("hint") or str(body)
        except Exception:
            msg = resp.text
        raise RuntimeError(f"Supabase error {resp.status_code}: {msg}")

    async def select(
        self,
        table: str,
        *,
        columns: str = "*",
        filters: dict[str, str] | None = None,
        order: str | None = None,
        limit: int | None = None,
        single: bool = False,
    ) -> Any:
        self._ensure_configured()
        params: dict[str, str] = {"select": columns}
        if filters:
            params.update(filters)
        if order:
            params["order"] = order
        if limit is not None:
            params["limit"] = str(limit)

        headers = self._headers()
        if single:
            headers["Accept"] = "application/vnd.pgrst.object+json"

        resp = await self._get_client().get(
            f"{self.base_url}/rest/v1/{quote(table)}",
            params=params,
            headers=headers,
        )
        if single and resp.status_code == 406:
            return None
        self._raise_for_error(resp)
        return resp.json()

    async def count(self, table: str, *, filters: dict[str, str] | None = None) -> int:
        self._ensure_configured()
        params: dict[str, str] = {"select": "id"}
        if filters:
            params.update(filters)
        headers = self._headers({"Prefer": "count=exact", "Range": "0-0"})
        resp = await self._get_client().head(
            f"{self.base_url}/rest/v1/{quote(table)}",
            params=params,
            headers=headers,
        )
        self._raise_for_error(resp)
        content_range = resp.headers.get("Content-Range", "")
        if "/" in content_range:
            total = content_range.split("/")[-1]
            if total.isdigit():
                return int(total)
        return 0

    async def insert(
        self,
        table: str,
        payload: dict[str, Any] | list[dict[str, Any]],
        *,
        upsert: bool = False,
        on_conflict: str | None = None,
        single: bool = False,
    ) -> Any:
        self._ensure_configured()
        prefer = ["return=representation"]
        if upsert:
            prefer.append("resolution=merge-duplicates")
        headers = self._headers({"Prefer": ",".join(prefer)})
        if single:
            headers["Accept"] = "application/vnd.pgrst.object+json"
        params: dict[str, str] = {}
        if on_conflict:
            params["on_conflict"] = on_conflict

        resp = await self._get_client().post(
            f"{self.base_url}/rest/v1/{quote(table)}",
            params=params,
            json=payload,
            headers=headers,
        )
        self._raise_for_error(resp)
        if not resp.content:
            return None
        return resp.json()

    async def update(
        self,
        table: str,
        payload: dict[str, Any],
        *,
        filters: dict[str, str],
        single: bool = False,
    ) -> Any:
        self._ensure_configured()
        headers = self._headers({"Prefer": "return=representation"})
        if single:
            headers["Accept"] = "application/vnd.pgrst.object+json"
        resp = await self._get_client().patch(
            f"{self.base_url}/rest/v1/{quote(table)}",
            params=filters,
            json=payload,
            headers=headers,
        )
        if single and resp.status_code == 406:
            return None
        self._raise_for_error(resp)
        if not resp.content:
            return None
        return resp.json()

    async def delete(
        self,
        table: str,
        *,
        filters: dict[str, str],
        returning: bool = False,
    ) -> Any:
        self._ensure_configured()
        headers = self._headers({"Prefer": "return=representation" if returning else "return=minimal"})
        resp = await self._get_client().delete(
            f"{self.base_url}/rest/v1/{quote(table)}",
            params=filters,
            headers=headers,
        )
        self._raise_for_error(resp)
        if returning and resp.content:
            return resp.json()
        return None

    async def rpc(self, fn_name: str, payload: dict[str, Any] | None = None) -> Any:
        self._ensure_configured()
        resp = await self._get_client().post(
            f"{self.base_url}/rest/v1/rpc/{quote(fn_name)}",
            json=payload or {},
            headers=self._headers(),
        )
        self._raise_for_error(resp)
        if not resp.content:
            return None
        return resp.json()


_db_instance: SupabaseDB | None = None


def get_db() -> SupabaseDB:
    global _db_instance
    if _db_instance is None:
        _db_instance = SupabaseDB()
    return _db_instance
