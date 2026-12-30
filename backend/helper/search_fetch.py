import asyncio, os, re
from pathlib import Path
from urllib.parse import urlparse
from dotenv import load_dotenv
import requests
from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig, CacheMode, MemoryAdaptiveDispatcher
from crawl4ai.content_filter_strategy import PruningContentFilter
from crawl4ai.markdown_generation_strategy import DefaultMarkdownGenerator
from langchain_mcp_adapters.client import MultiServerMCPClient

from backend.helper.events import current_run_id, emit, merge_articles

load_dotenv(Path(__file__).resolve().parents[2] / ".env")
MAX_URLS, MAX_CHARS = 12, 15_000
CRAWL_WORKERS = 6
_CRAWL_SEM = asyncio.Semaphore(CRAWL_WORKERS)  # shared across parallel A3 slot fetches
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
    cfg = CrawlerRunConfig(cache_mode=CacheMode.BYPASS, page_timeout=10_000, excluded_tags=["nav", "footer", "header"],
                           markdown_generator=md)
    results = {}

    def record(p):
        ok = bool(p.success)
        text = ((p.markdown.fit_markdown or p.markdown.raw_markdown) if ok and p.markdown else "")[:MAX_CHARS]
        title = (p.metadata or {}).get("title", "")
        results[p.url] = {"url": p.url, "success": ok, "title": title, "text": text,
                          "error": None if ok else (getattr(p, "error_message", None) or "unknown"),
                          "found_by": sorted(found.get(p.url, []))}
        emit("crawl_done", url=p.url, ok=ok, chars=len(text), title=title, error=results[p.url]["error"])

    # Exactly 6 concurrent crawls. Emitting crawl_start at each real start (instead of a
    # single batch timestamp) keeps the 6 frontend lanes free of overlapping boxes.
    async with AsyncWebCrawler(config=BrowserConfig(headless=True)) as crawler:
        async def fetch_one(u):
            async with _CRAWL_SEM:
                emit("crawl_start", url=u, workers=CRAWL_WORKERS)
                try:
                    p = await crawler.arun(url=u, config=cfg)
                    record(p)
                except Exception as e:
                    results[u] = {"url": u, "success": False, "title": "", "text": "",
                                  "error": repr(e), "found_by": sorted(found.get(u, []))}
                    emit("crawl_done", url=u, ok=False, chars=0, title="", error=repr(e))

        await asyncio.gather(*(fetch_one(u) for u in urls))

    for u in urls:                             # anything that never came back
        if u not in results:
            results[u] = {"url": u, "success": False, "title": "", "text": "", "error": "no result", "found_by": sorted(found.get(u, []))}
            emit("crawl_done", url=u, ok=False, chars=0, title="", error="no result")

    # Persist the full link + title + body text per run so A5 (and A3 article view)
    # can consume the entire extracted text without bloating the SSE event stream.
    rid = current_run_id()
    if rid:
        articles = merge_articles(rid, results)
        emit("articles_ready", count=len(articles), path=f"{rid}.articles.json")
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