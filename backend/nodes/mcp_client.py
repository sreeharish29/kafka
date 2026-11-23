import os
from langchain_mcp_adapters.client import MultiServerMCPClient

_TOOLS: dict = {}

async def get_tools() -> dict:
    if not _TOOLS:
        client = MultiServerMCPClient(
            {"pop_os": {"url": os.getenv("POP_OS_MCP_URL", "https://harimcp.shares.zrok.io/metamcp/pop_os/mcp"),
             "transport": "streamable_http", 
             "headers": {"x-api-key": os.environ["POP_OS_MCP_API_KEY"], 
             "ngrok-skip-browser-warning": "true"}}})
        _TOOLS.update({t.name.split("__")[-1]: t for t in await client.get_tools()})
    return _TOOLS