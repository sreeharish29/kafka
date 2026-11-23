import asyncio, os, re
from pathlib import Path
from urllib.parse import urlparse
from dotenv import load_dotenv
import requests
from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig, CacheMode
from crawl4ai.content_filter_strategy import PruningContentFilter
from crawl4ai.markdown_generation_strategy import DefaultMarkdownGenerator
from langchain_mcp_adapters.client import MultiServerMCPClient

load_dotenv(Path(__file__).resolve().parents[2] / ".env")
MAX_URLS, MAX_CHARS = 12, 15_000
SKIP_DOMAINS = {"facebook.com", "youtube.com", "youtu.be", "reddit.com", "instagram.com", "x.com", "twitter.com"}


def _newsdata(q: str) -> list[str]:
    r = requests.get("https://newsdata.io/api/1/latest", timeout=15, params={"apikey": os.getenv("NEWSDATA_API_KEY", ""), "q": q[:100], "language": "en"})
    return [x["link"] for x in r.json().get("results", []) if x.get("link")] if r.ok else []


async def _mcp(tool, q: str) -> list[str]:
    res = await tool.ainvoke({"query": q}) if tool else ""
    return re.findall(r"https?://[^\s>\"'\]]+", str(res))


def _keep(url: str) -> bool:
    host = urlparse(url).netloc.replace("www.", "")
    return bool(host) and not any(d in host for d in SKIP_DOMAINS) and "news.google.com/rss" not in url


async def search_fetch(queries: list[str]) -> dict[str, dict]:
    try:
        client = MultiServerMCPClient({"search": {"command": "uvx", "args": ["free-search-mcp"], "transport": "stdio"}})
        tool = next((t for t in await client.get_tools() if t.name == "search"), None)
    except Exception:
        tool = None

    hits = await asyncio.gather(*[asyncio.to_thread(_newsdata, q) for q in queries], *[_mcp(tool, q) for q in queries])
    urls = list(dict.fromkeys(u for batch in hits for u in batch if _keep(u)))[:MAX_URLS]
    if not urls:
        return {}

    md = DefaultMarkdownGenerator(content_filter=PruningContentFilter(threshold=0.45, threshold_type="fixed"))
    cfg = CrawlerRunConfig(cache_mode=CacheMode.BYPASS, page_timeout=10_000, excluded_tags=["nav", "footer", "header"], markdown_generator=md)
    async with AsyncWebCrawler(config=BrowserConfig(headless=True)) as crawler:
        pages = await crawler.arun_many(urls, config=cfg)

    return {
        p.url: {
            "url": p.url,
            "success": bool(p.success),
            "title": (p.metadata or {}).get("title", ""),
            "text": ((p.markdown.fit_markdown or p.markdown.raw_markdown) if p.success and p.markdown else "")[:MAX_CHARS],
        }
        for p in pages
    }
async def search_and_fetch(queries: list[str], **kwargs) -> list[dict]:
    """Compatibility adapter expected by backend.helper.retrieve (returns list of page dicts)."""
    pages_by_url = await search_fetch(queries)
    if isinstance(pages_by_url, dict):
        return [
            page for page in pages_by_url.values()
            if isinstance(page, dict) and page.get("success", True) and page.get("text")
        ]
    return list(pages_by_url or [])