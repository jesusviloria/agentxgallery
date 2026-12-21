from collections import defaultdict, deque
import time
from fastapi import HTTPException, status


class SlidingWindowRateLimiter:
    """Rate limiter en memoria por clave (IP + token de galería) para frenar fuerza bruta."""

    def __init__(self, max_requests: int = 10, window_seconds: int = 900) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str) -> None:
        now = time.monotonic()
        q = self._hits[key]
        cutoff = now - self.window_seconds
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= self.max_requests:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Demasiados intentos. Espera unos minutos e inténtalo de nuevo.",
            )
        q.append(now)

    def reset(self, key: str) -> None:
        self._hits.pop(key, None)


unlock_rate_limiter = SlidingWindowRateLimiter(max_requests=10, window_seconds=900)
