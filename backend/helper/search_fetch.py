import asyncio, os, re
from pathlib import Path
from urllib.parse import urlparse
from dotenv import load_dotenv
import requests
from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig, CacheMode
from crawl4ai.content_filter_strategy import PruningContentFilter
from crawl4ai.markdown_generation_strategy import DefaultMarkdownGenerator
from langchain_mcp_adapters.client import MultiServerMCPClient

from backend.helper.events import emit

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


async def _start_mcp():
    try:
        client = MultiServerMCPClient({"search": {"command": "uvx", "args": ["free-search-mcp"], "transport": "stdio"}})
        return next((t for t in await client.get_tools() if t.name == "search"), None)
    except Exception as e:
        emit("search_error", job="mcp:start", source="mcp", query="", error=repr(e))
        return None


async def _search_jobs(queries, tool, per_query):
    """One job per (source, query). Returns (ordered_urls, {url: set(sources)})."""
    mcp_lock = asyncio.Lock()          # free-search-mcp uses one Chrome profile: one MCP search at a time
    found, order = {}, []

    async def job(source, qi, q):
        jid = f"{source}:{qi}"
        emit("search_start", job=jid, source=source, query=q)
        try:
            if source == "newsdata":
                urls = await asyncio.to_thread(_newsdata, q)
            else:
                async with mcp_lock:
                    urls = await _mcp(tool, q)
        except Exception as e:
            emit("search_error", job=jid, source=source, query=q, error=repr(e))
            return
        urls = [u for u in dict.fromkeys(urls) if _keep(u)][:per_query]   # cap PER SOURCE PER QUERY
        new = 0
        for u in urls:
            if u not in found:
                found[u] = set()
                order.append(u)
                new += 1
                emit("url_queued", job=jid, url=u)
            found[u].add(source)
        emit("search_done", job=jid, source=source, query=q, n_urls=len(urls), n_new=new)

    jobs = [job("newsdata", i, q) for i, q in enumerate(queries)]
    if tool is not None:
        jobs += [job("mcp", i, q) for i, q in enumerate(queries)]
    await asyncio.gather(*jobs)
    return order[:MAX_URLS], found


async def _crawl(urls, found):
    md = DefaultMarkdownGenerator(content_filter=PruningContentFilter(threshold=0.45, threshold_type="fixed"))
    # stream=True -> pages come back as each one finishes, so crawl_done timestamps are real
    cfg = CrawlerRunConfig(cache_mode=CacheMode.BYPASS, page_timeout=10_000, excluded_tags=["nav", "footer", "header"],
                           markdown_generator=md, stream=True)
    results = {}

    def record(p):
        ok = bool(p.success)
        text = ((p.markdown.fit_markdown or p.markdown.raw_markdown) if ok and p.markdown else "")[:MAX_CHARS]
        title = (p.metadata or {}).get("title", "")
        results[p.url] = {"url": p.url, "success": ok, "title": title, "text": text,
                          "error": None if ok else (getattr(p, "error_message", None) or "unknown"),
                          "found_by": sorted(found.get(p.url, []))}
        emit("crawl_done", url=p.url, ok=ok, chars=len(text), title=title, error=results[p.url]["error"])

    # crawl4ai's dispatcher decides the real start per page, so "start" = batch submitted.
    # The frontend can pack the (crawl_start, crawl_done) intervals into lanes.
    for u in urls:
        emit("crawl_start", url=u)
    async with AsyncWebCrawler(config=BrowserConfig(headless=True)) as crawler:
        res = await crawler.arun_many(urls, config=cfg)
        if hasattr(res, "__aiter__"):          # streaming generator
            async for p in res:
                record(p)
        else:                                  # older crawl4ai: plain list
            for p in res:
                record(p)

    for u in urls:                             # anything that never came back
        if u not in results:
            results[u] = {"url": u, "success": False, "title": "", "text": "", "error": "no result", "found_by": sorted(found.get(u, []))}
            emit("crawl_done", url=u, ok=False, chars=0, title="", error="no result")
    return results


async def search_fetch(queries: list[str], max_results_per_query: int | None = None) -> dict[str, dict]:
    emit("fetch_start", queries=queries, per_query=max_results_per_query)
    tool = await _start_mcp()
    urls, found = await _search_jobs(queries, tool, max_results_per_query or MAX_URLS)
    if not urls:
        emit("fetch_done", total=0, ok=0)
        return {}
    results = await _crawl(urls, found)
    emit("fetch_done", total=len(results), ok=sum(r["success"] for r in results.values()))
    return results


async def search_and_fetch(queries: list[str], max_results_per_query: int | None = None, **kwargs) -> list[dict]:
    """Compatibility adapter expected by backend.helper.retrieve (returns list of page dicts)."""
    pages_by_url = await search_fetch(queries, max_results_per_query=max_results_per_query)
    if isinstance(pages_by_url, dict):
        return [
            page for page in pages_by_url.values()
            if isinstance(page, dict) and page.get("success", True) and page.get("text")
        ]
    return list(pages_by_url or [])