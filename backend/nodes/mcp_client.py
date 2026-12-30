"""Cached POP_OS MCP client with bounded retries and cache invalidation.

The remote MetaMCP endpoint can drop connections transiently. Retrying tool
discovery/invocation with exponential backoff and rebuilding the client on
failure keeps Stage A from aborting on a momentary network blip.
"""

import asyncio
import logging
import os

from langchain_mcp_adapters.client import MultiServerMCPClient

logger = logging.getLogger(__name__)

_TOOLS: dict = {}
_CLIENT_LOCK = asyncio.Lock()


def _make_client() -> MultiServerMCPClient:
    api_key = os.environ.get("POP_OS_MCP_API_KEY")
    if not api_key:
        raise RuntimeError("POP_OS_MCP_API_KEY is not set")
    return MultiServerMCPClient(
        {"pop_os": {
            "url": os.getenv("POP_OS_MCP_URL", "https://harimcp.shares.zrok.io/metamcp/pop_os/mcp"),
            "transport": "streamable_http",
            "headers": {
                "x-api-key": api_key,
                "ngrok-skip-browser-warning": "true",
            },
        }}
    )


async def get_tools(force_refresh: bool = False) -> dict:
    """Return cached MCP tools, retrying discovery and clearing the cache on error."""
    if _TOOLS and not force_refresh:
        return _TOOLS
    async with _CLIENT_LOCK:
        if _TOOLS and not force_refresh:
            return _TOOLS
        last_exc: Exception | None = None
        for attempt in range(3):
            try:
                client = _make_client()
                discovered = await client.get_tools()
                fresh = {t.name.split("__")[-1]: t for t in discovered}
                if not fresh:
                    raise RuntimeError("POP_OS MCP returned no tools")
                _TOOLS.clear()
                _TOOLS.update(fresh)
                return _TOOLS
            except Exception as exc:
                last_exc = exc
                logger.warning("POP_OS MCP tool discovery failed (attempt %d/3): %s", attempt + 1, exc)
                if attempt < 2:
                    await asyncio.sleep(0.4 * (2 ** attempt))
        _TOOLS.clear()
        raise RuntimeError(f"POP_OS MCP unavailable after retries: {last_exc}")


async def call_tool(name: str, payload: dict, attempts: int = 3):
    """Invoke one MCP tool with backoff; refresh the cached client on failure."""
    last_exc: Exception | None = None
    for attempt in range(attempts):
        try:
            tools = await get_tools(force_refresh=(attempt > 0))
            if name not in tools:
                raise KeyError(f"MCP tool {name!r} not available")
            return await tools[name].ainvoke(payload)
        except Exception as exc:
            last_exc = exc
            logger.warning("POP_OS MCP tool %s failed (attempt %d/%d): %s", name, attempt + 1, attempts, exc)
            if attempt + 1 < attempts:
                await asyncio.sleep(0.3 * (2 ** attempt))
    raise last_exc
