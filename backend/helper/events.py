"""Run-scoped event emitter shared by search_fetch, retrieve and the LangGraph nodes.

Put this at backend/helper/events.py.

Two ways to bind a run:
  * FastAPI route / script:  start_run(run_id, sinks=[ws_sink])   before the graph starts
  * langgraph dev / Studio:  wrap each node with @traced("a1", "A") -- it binds the run itself,
    because a contextvar set inside one node does NOT carry over to the next node.

emit() is a silent no-op when no run is bound.

Every event: {"t": secs_since_run_start, "ts": unix_time, "run_id": ..., "type": ..., **payload}
logs/<run_id>.jsonl is the single source of truth (replay, Verdict evidence, Analytics).
Set EVENTS_LOG_DIR to put logs outside the project folder (avoids dev-server auto-reload).
"""
import asyncio
import contextvars
import inspect
import json
import os
import time
import typing
from pathlib import Path

try:
    from langchain_core.runnables import RunnableConfig
except Exception:                      # keeps the module importable without langchain
    RunnableConfig = dict

LOG_DIR = Path(os.getenv("EVENTS_LOG_DIR") or Path(__file__).resolve().parents[1] / "logs")

_emit_fn = contextvars.ContextVar("emit_fn", default=None)
_RUN_ID = contextvars.ContextVar("run_id", default=None)
_RUNS = {}                             # run_id -> (t0, sinks): shared across nodes so `t` keeps counting


def jsonl_sink(path):
    """Append one JSON line per event (open-append-close: safe on crashes / Ctrl+C)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)

    def write(ev):
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(ev, ensure_ascii=False, default=str) + "\n")

    return write


def start_run(run_id, sinks=(), log_to_file=True):
    """Bind an emitter for run_id to the current context. Re-binding the same run_id reuses its clock/sinks."""
    if run_id not in _RUNS:
        s = []
        if log_to_file:
            s.append(jsonl_sink(LOG_DIR / f"{run_id}.jsonl"))
        _RUNS[run_id] = (time.monotonic(), s)
    t0, s = _RUNS[run_id]
    s.extend(x for x in sinks if x not in s)

    def _emit(type, **data):
        ev = {"t": round(time.monotonic() - t0, 3), "ts": time.time(), "run_id": run_id, "type": type, **data}
        for sink in s:
            try:
                sink(ev)
            except Exception as e:      # a bad sink must never break the pipeline
                print(f"  emit sink error: {e!r}")

    _emit_fn.set(_emit)
    _RUN_ID.set(run_id)
    return _emit


def current_run_id():
    return _RUN_ID.get()


def end_run(run_id):
    _RUNS.pop(run_id, None)


def articles_path(run_id):
    """Per-run articles.json: link + title + full extracted body for every A3 crawl."""
    return LOG_DIR / f"{run_id}.articles.json"


def read_articles(run_id):
    path = articles_path(run_id)
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def merge_articles(run_id, new_results):
    """Accumulate crawl bodies into {run_id}.articles.json (A3 runs several fetch rounds)."""
    articles = read_articles(run_id)
    for url, item in (new_results or {}).items():
        if isinstance(item, dict):
            articles[url] = {
                "url": url,
                "final_url": url,
                "success": bool(item.get("success")),
                "title": item.get("title") or "",
                "text": item.get("text") or "",
                "error": item.get("error"),
                "found_by": item.get("found_by") or [],
            }
    path = articles_path(run_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(articles, ensure_ascii=False, default=str), encoding="utf-8")
    tmp.replace(path)
    return articles


def emit(type, **data):
    fn = _emit_fn.get()
    if fn:
        fn(type, **data)


def read_run(run_id):
    path = LOG_DIR / f"{run_id}.jsonl"
    if not path.exists():
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


MAX_STR, MAX_ITEMS = 600, 20


def _safe(x, depth=0):
    """Turn a node's return value into small, JSON-safe data (pydantic -> dict, long text/lists trimmed)."""
    if depth > 6:
        return "..."
    if x is None or isinstance(x, (bool, int, float)):
        return x
    if isinstance(x, str):
        return x if len(x) <= MAX_STR else x[:MAX_STR] + "..."
    if hasattr(x, "model_dump"):
        try:
            return _safe(x.model_dump(), depth + 1)
        except Exception:
            return str(x)[:MAX_STR]
    if isinstance(x, dict):
        return {str(k): _safe(v, depth + 1) for k, v in list(x.items())[:MAX_ITEMS * 2]}
    if isinstance(x, (list, tuple, set)):
        items = list(x)
        out = [_safe(v, depth + 1) for v in items[:MAX_ITEMS]]
        if len(items) > MAX_ITEMS:
            out.append(f"... +{len(items) - MAX_ITEMS} more")
        return out
    return str(x)[:MAX_STR]


def traced(node, stage=None):
    """Wrap a LangGraph node: binds the run, emits node_start / node_done (with ms) / node_error.

        builder.add_node("a1", traced("a1", "A")(a1_node))

    Works for sync or async nodes, with or without a `config` parameter.
    run_id comes from config["configurable"]: run_id, else thread_id, else "dev".
    """
    def deco(fn):
        is_async = inspect.iscoroutinefunction(fn)
        takes_cfg = "config" in inspect.signature(fn).parameters

        async def wrapper(state, config: RunnableConfig):
            cfg = (config or {}).get("configurable", {}) or {}
            run_id = str(cfg.get("run_id") or cfg.get("thread_id") or "dev")
            start_run(run_id)
            claim = state.get("claim") if isinstance(state, dict) else getattr(state, "claim", None)
            extra = {"claim_id": getattr(claim, "id", None), "claim_kind": getattr(claim, "kind", None)} if claim is not None else {}
            emit("node_start", node=node, stage=stage, **extra)
            t = time.monotonic()
            kwargs = {"config": config} if takes_cfg else {}   # keyword: works for `config` and `*, config`
            try:
                out = await fn(state, **kwargs) if is_async else await asyncio.to_thread(fn, state, **kwargs)
            except Exception as e:
                emit("node_error", node=node, stage=stage, error=repr(e), **extra)
                raise
            emit("node_done", node=node, stage=stage, ms=round((time.monotonic() - t) * 1000), **extra)
            try:                                # what the node produced -> drawers in the frontend
                emit("node_output", node=node, stage=stage, output=_safe(out), **extra)
            except Exception as e:
                emit("node_output", node=node, stage=stage, output=f"(not serializable: {e!r})", **extra)
            return out

        wrapper.__name__ = getattr(fn, "__name__", node)
        # LangGraph builds each node's input schema from the first parameter's annotation (matters for
        # Send -> StageBState nodes). Copy the RESOLVED type so it survives the wrapper.
        try:
            first = next(iter(inspect.signature(fn).parameters))
            hint = typing.get_type_hints(fn).get(first)
            if hint is not None:
                wrapper.__annotations__["state"] = hint
        except Exception:
            pass
        return wrapper

    return deco