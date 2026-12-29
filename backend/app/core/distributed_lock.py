"""Distributed Redis mutex locks, fencing tokens, singleflight coalescing, and CAS helpers."""

from __future__ import annotations

import asyncio
import json
import logging
import random
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from time import perf_counter
from uuid import uuid4

from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import RedisError

from app.core.config import get_settings

logger = logging.getLogger(__name__)

_RELEASE_LUA = """
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
end
return 0
"""

_RENEW_LUA = """
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0
"""

_FENCE_LUA = """
local token = ARGV[1]
if redis.call('set', KEYS[1], token, 'NX', 'PX', tonumber(ARGV[2])) then
    return redis.call('incr', KEYS[2])
end
return 0
"""

_LOCAL_LOCKS_GUARD = asyncio.Lock()
_LOCAL_LOCKS: dict[str, asyncio.Lock] = {}
_LOCAL_FENCE = 0
_REDIS_POOL_BY_LOOP: dict[tuple[int, str], Redis] = {}


class LockAcquisitionTimeout(TimeoutError):
    """Raised when a distributed mutex cannot be acquired within the timeout."""


@dataclass(frozen=True)
class LockLease:
    key: str
    token: str
    fencing_token: int
    backend: str


def _redis_pool_key() -> tuple[int, str]:
    try:
        loop_id = id(asyncio.get_running_loop())
    except RuntimeError:
        loop_id = 0
    return (loop_id, get_settings().redis_url)


async def get_redis_client() -> Redis:
    """Return a shared async Redis client bound to the active event loop."""
    key = _redis_pool_key()
    client = _REDIS_POOL_BY_LOOP.get(key)
    if client is None:
        client = Redis.from_url(
            key[1],
            decode_responses=True,
            max_connections=64,
            socket_connect_timeout=1.0,
            socket_timeout=2.0,
            health_check_interval=15,
            retry=Retry(NoBackoff(), 0),
        )
        _REDIS_POOL_BY_LOOP[key] = client
    return client


async def close_redis_clients() -> None:
    """Dispose any loop-local Redis pools on shutdown."""
    clients = list(_REDIS_POOL_BY_LOOP.values())
    _REDIS_POOL_BY_LOOP.clear()
    for client in clients:
        try:
            await client.aclose()
        except (OSError, RedisError):
            pass


async def _local_lock_for(name: str) -> asyncio.Lock:
    async with _LOCAL_LOCKS_GUARD:
        lock = _LOCAL_LOCKS.get(name)
        if lock is None:
            lock = asyncio.Lock()
            _LOCAL_LOCKS[name] = lock
        return lock


@asynccontextmanager
async def acquire_distributed_lock(
    resource: str,
    *,
    ttl_ms: int = 10_000,
    wait_timeout: float = 5.0,
    allow_local_fallback: bool = True,
) -> AsyncIterator[LockLease]:
    """Acquire an exclusive distributed lock with a monotonic fencing token."""
    global _LOCAL_FENCE
    lock_key = f"supplymind:lock:{resource}"
    fence_key = f"supplymind:fence:{resource}"
    token = uuid4().hex
    deadline = perf_counter() + max(wait_timeout, 0.05)
    delay = 0.008

    try:
        client = await get_redis_client()
        fencing = 0
        while perf_counter() < deadline:
            fencing = int(
                await client.eval(_FENCE_LUA, 2, lock_key, fence_key, token, str(ttl_ms)) or 0
            )
            if fencing > 0:
                break
            remaining = deadline - perf_counter()
            if remaining <= 0:
                break
            await asyncio.sleep(min(delay * random.uniform(0.75, 1.35), remaining))
            delay = min(delay * 1.6, 0.08)
        if fencing <= 0:
            raise LockAcquisitionTimeout(f"Timed out waiting for lock {resource}")
        try:
            yield LockLease(key=lock_key, token=token, fencing_token=fencing, backend="redis")
        finally:
            try:
                await client.eval(_RELEASE_LUA, 1, lock_key, token)
            except (OSError, RedisError):
                pass
        return
    except (OSError, RedisError) as exc:
        if not allow_local_fallback:
            raise LockAcquisitionTimeout(f"Distributed lock backend unavailable: {exc}") from exc
        logger.debug("Redis lock unavailable for %s, falling back to local mutex: %s", resource, exc)

    local_lock = await _local_lock_for(lock_key)
    try:
        await asyncio.wait_for(local_lock.acquire(), timeout=max(wait_timeout, 0.05))
    except TimeoutError as exc:
        raise LockAcquisitionTimeout(f"Timed out waiting for local lock {resource}") from exc
    try:
        _LOCAL_FENCE += 1
        yield LockLease(key=lock_key, token=token, fencing_token=_LOCAL_FENCE, backend="local")
    finally:
        local_lock.release()


async def renew_distributed_lock(lease: LockLease, ttl_ms: int = 10_000) -> bool:
    """Extend the lease TTL only if this holder still owns the lock."""
    if lease.backend != "redis":
        return True
    try:
        client = await get_redis_client()
        renewed = await client.eval(_RENEW_LUA, 1, lease.key, lease.token, str(ttl_ms))
        return bool(renewed)
    except (OSError, RedisError):
        return False


async def singleflight_cached_json(
    cache_key: str,
    loader: Callable[[], Awaitable[dict]],
    *,
    ttl_seconds: int = 300,
    lock_ttl_ms: int = 15_000,
    wait_timeout: float = 8.0,
) -> tuple[dict, str]:
    """Read-through JSON cache with distributed singleflight stampede prevention."""
    try:
        client = await get_redis_client()
        cached = await client.get(cache_key)
        if cached:
            payload = json.loads(cached)
            if isinstance(payload, dict):
                return payload, "redis"
    except (OSError, RedisError, json.JSONDecodeError, TypeError):
        pass

    async with acquire_distributed_lock(
        f"sf:{cache_key}", ttl_ms=lock_ttl_ms, wait_timeout=wait_timeout
    ):
        try:
            client = await get_redis_client()
            cached = await client.get(cache_key)
            if cached:
                payload = json.loads(cached)
                if isinstance(payload, dict):
                    return payload, "redis"
        except (OSError, RedisError, json.JSONDecodeError, TypeError):
            pass

        fresh = await loader()
        try:
            client = await get_redis_client()
            await client.set(cache_key, json.dumps(fresh, ensure_ascii=False, default=str), ex=ttl_seconds)
        except (OSError, RedisError, TypeError):
            pass
        return fresh, "refreshed"


_CAS_LUA = """
local current = tonumber(redis.call('get', KEYS[1]) or '0')
local expected = tonumber(ARGV[1])
if current ~= expected then
    return {0, current}
end
local next_val = current + tonumber(ARGV[2])
redis.call('set', KEYS[1], tostring(next_val), 'PX', tonumber(ARGV[3]))
return {1, next_val}
"""


async def optimistic_cas_increment(
    key: str,
    delta: int = 1,
    *,
    max_retries: int = 12,
    ttl_ms: int = 60_000,
) -> tuple[bool, int, int]:
    """Execute an optimistic Compare-And-Swap increment under contention."""
    conflicts = 0
    try:
        client = await get_redis_client()
        for attempt in range(max_retries):
            expected = int(await client.get(key) or 0)
            ok, val = await client.eval(_CAS_LUA, 1, key, str(expected), str(delta), str(ttl_ms))
            if int(ok) == 1:
                return True, int(val), conflicts
            conflicts += 1
            await asyncio.sleep(min(0.002 * (attempt + 1) * random.uniform(0.5, 1.5), 0.02))
        return False, int(await client.get(key) or 0), conflicts
    except (OSError, RedisError):
        async with acquire_distributed_lock(f"cas:{key}", ttl_ms=2_000, wait_timeout=2.0):
            return True, delta, conflicts
