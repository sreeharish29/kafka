"""Full-pipeline runs (Stage A -> Stage B) with a live event stream.

Put this at api/routes/runs.py and include it in api/main.py (see main.py).

    POST /api/runs                      {"sentence": "..."}  -> {"run_id": ...}   (starts the graph in the background)
    GET  /api/runs/{run_id}/events      SSE: live events (late joiners get everything from the start;
                                        a finished run is replayed instantly from its log file)
    GET  /api/runs/{run_id}/replay      SSE: replay a saved run with its ORIGINAL timing  (?speed=2 = twice as fast)
    POST /api/runs/{run_id}/clarify     {"answer": "..."}    -> {"run_id": ..., "status": "resumed"}
    GET  /api/runs/{run_id}             all events + summary as JSON
    GET  /api/runs/{run_id}/articles    A3-extracted articles: link + title + full body
    GET  /api/runs                      recent runs (newest first)

Each SSE message is one event envelope from events.py: data: {"t":..,"type":..,"node":..,...}
Use EventSource(...).onmessage on the frontend. A run ends with run_done or run_error;
if A4 needs human input it emits clarification_required and keeps the SSE stream open
until POST /api/runs/{run_id}/clarify resumes the same graph thread.
The run keeps going if the browser disconnects, and its log is still written.
The old /api/verify and /api/verify/stream routes are untouched.
"""
import asyncio
import json
import re
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from langgraph.errors import GraphInterrupt
from langgraph.types import Command
from pydantic import BaseModel, Field

from backend.graph import graph
from backend.helper.events import LOG_DIR, _safe, end_run, read_articles, read_run, start_run
from backend.helper.search_fetch import CRAWL_WORKERS
from backend.state import StageAState

router = APIRouter()

HEARTBEAT_S = 15            # SSE comment ping while the pipeline is quiet
MAX_CONCURRENT_RUNS = 2     # crawler + LLM calls are heavy; extra runs wait (run_queued)
KEEP_FINISHED = 20          # finished runs kept in memory for late joiners
MAX_REPLAY_GAP_S = 3.0      # long LLM/crawl waits are shortened in replay
RUN_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_slots = asyncio.Semaphore(MAX_CONCURRENT_RUNS)
LATEST_RUN_ID: str | None = None
# Legacy root events.jsonl from the old frontend: must never linger across runs,
# otherwise a page reading /events.json directly replays the previous run.
STALE_EVENTS_JSON = Path(__file__).resolve().parents[2] / "events.jsonl"


def _clear_stale_events_file():
    try:
        STALE_EVENTS_JSON.unlink(missing_ok=True)
    except OSError:
        pass


def _newest_log_id() -> str | None:
    files = sorted(LOG_DIR.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
    return files[0].stem if files else None


@dataclass
class Run:
    run_id: str
    sentence: str
    buf: list = field(default_factory=list)                 # every event, in order
    signal: asyncio.Event = field(default_factory=asyncio.Event)
    done: bool = False
    waiting: bool = False                                   # paused at A4 clarification_required
    interrupt_value: object = None
    resuming: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    sink: object = None                                     # reused across initial run + resume
    config: dict = field(default_factory=dict)
    t0: float = 0.0
    task: asyncio.Task | None = None


RUNS: dict[str, Run] = {}


class RunRequest(BaseModel):
    sentence: str = Field(..., min_length=1, max_length=5000)


class ClarifyRequest(BaseModel):
    answer: str = Field(..., min_length=1)


def _sse(ev: dict, idx: int) -> str:
    return f"id: {idx}\ndata: {json.dumps(ev, default=str)}\n\n"


def _sse_response(gen) -> StreamingResponse:
    return StreamingResponse(gen, media_type="text/event-stream", headers={
        "Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"})


def _check_id(run_id: str):
    if not RUN_ID.match(run_id):
        raise HTTPException(400, "bad run_id")


def _prune():
    finished = [r for r in RUNS.values() if r.done]
    for r in finished[:-KEEP_FINISHED]:
        RUNS.pop(r.run_id, None)


def _interrupt_payload(obj, run: Run):
    """Return (question, unresolved) from an interrupt result or GraphInterrupt, else None."""
    if isinstance(obj, GraphInterrupt):
        ints = list(obj.args[0]) if obj.args and isinstance(obj.args[0], (list, tuple)) else []
    elif isinstance(obj, dict):
        ints = list(obj.get("__interrupt__") or [])
    else:
        ints = []
    if not ints:
        return None
    value = getattr(ints[0], "value", ints[0])
    if isinstance(value, dict):
        question = str(value.get("question") or "Please clarify the unresolved references.")
        unresolved = list(value.get("unresolved") or [])
    else:
        question, unresolved = str(value), []
    if not unresolved:                      # fallback: mentions found by A3
        for ev in reversed(run.buf):
            if ev.get("type") == "node_output" and ev.get("node") == "a3":
                out = ev.get("output") or {}
                if isinstance(out, dict):
                    unresolved = list(out.get("a3_unresolved") or [])
                break
    return question, unresolved


# ---------------------------------------------------------------- running
async def _drive(run: Run, emit, graph_input, t_start: float):
    """Invoke (or resume) the graph. Pauses on A4 interrupt; never emits run_error for it."""
    try:
        result = await graph.ainvoke(graph_input, run.config)
        inter = _interrupt_payload(result, run)
        if inter is not None:
            question, unresolved = inter
            run.waiting = True
            run.interrupt_value = result.get("__interrupt__")
            emit("clarification_required", run_id=run.run_id, question=question, unresolved=unresolved)
            return
        emit("run_result", result=_safe(result))
        emit("run_done", ms=round((time.perf_counter() - t_start) * 1000))
        run.done = True
    except GraphInterrupt as exc:
        inter = _interrupt_payload(exc, run)
        question, unresolved = inter or ("Please clarify the unresolved references.", [])
        run.waiting = True
        run.interrupt_value = exc
        emit("clarification_required", run_id=run.run_id, question=question, unresolved=unresolved)
    except asyncio.CancelledError:
        emit("run_error", error="cancelled")
        run.done = True
        raise
    except Exception as exc:
        emit("run_error", error=repr(exc))
        run.done = True


def _finalize(run: Run, loop: asyncio.AbstractEventLoop):
    """Only tear down the run clock/sinks once the run is terminal (not while waiting at A4)."""
    if run.done:
        _clear_stale_events_file()
        loop.call_soon_threadsafe(lambda: (run.signal.set(), _prune()))
        end_run(run.run_id)


async def _execute(run: Run, loop: asyncio.AbstractEventLoop):
    def _push(ev):
        run.buf.append(ev)
        run.signal.set()

    run.sink = lambda ev: loop.call_soon_threadsafe(_push, ev)
    run.t0 = time.perf_counter()
    run.config = {
        "configurable": {"thread_id": run.run_id, "run_id": run.run_id},
        "metadata": {"app_run_id": run.run_id},
    }
    # Re-binding the same run_id reuses the clock (t) and append-only log file, so a later
    # resume continues the same timeline without calling end_run().
    emit = start_run(run.run_id, sinks=[run.sink])
    emit("run_queued", sentence=run.sentence)
    try:
        async with _slots:
            emit("run_start", sentence=run.sentence, workers=CRAWL_WORKERS)
            async with run.lock:
                await _drive(
                    run, emit,
                    StageAState(session_id=run.run_id, query=run.sentence),
                    run.t0,
                )
    finally:
        _finalize(run, loop)


async def _resume(run: Run, loop: asyncio.AbstractEventLoop, answer: str):
    emit = start_run(run.run_id, sinks=[run.sink])
    try:
        async with run.lock:
            await _drive(run, emit, Command(resume=answer), run.t0)
    finally:
        run.resuming = False
        _finalize(run, loop)


@router.post("/runs")
async def create_run(req: RunRequest):
    sentence = req.sentence.strip()
    if not sentence:
        raise HTTPException(422, "Sentence cannot be empty")
    global LATEST_RUN_ID
    _clear_stale_events_file()
    run_id = uuid.uuid4().hex[:12]
    LATEST_RUN_ID = run_id
    run = Run(run_id=run_id, sentence=sentence)
    RUNS[run_id] = run
    run.task = asyncio.create_task(_execute(run, asyncio.get_running_loop()))   # keep a reference
    return {"run_id": run_id, "events_url": f"/api/runs/{run_id}/events"}


@router.get("/runs/latest")
async def latest_run():
    """The run replay should follow — never an older log left over from a previous run."""
    rid = LATEST_RUN_ID or _newest_log_id()
    return {"run_id": rid}


@router.post("/runs/{run_id}/clarify")
async def clarify_run(run_id: str, req: ClarifyRequest):
    _check_id(run_id)
    answer = req.answer.strip()
    if not answer:
        raise HTTPException(422, "Answer cannot be empty")
    run = RUNS.get(run_id)
    if run is None:
        raise HTTPException(404, "unknown run_id (or run no longer in memory)")
    if run.done or not run.waiting:
        raise HTTPException(409, "run is not waiting for clarification")
    if run.resuming:
        raise HTTPException(409, "clarification already in progress")
    run.waiting = False
    run.resuming = True
    run.task = asyncio.create_task(_resume(run, asyncio.get_running_loop(), answer))
    return {"run_id": run_id, "status": "resumed"}


# ---------------------------------------------------------------- streaming
async def _live(run: Run, request: Request, start: int):
    i = start
    while True:
        run.signal.clear()
        done = run.done                       # snapshot BEFORE draining: if True, buf is already complete
        while i < len(run.buf):
            yield _sse(run.buf[i], i)
            i += 1
        if done:
            break
        try:
            await asyncio.wait_for(run.signal.wait(), timeout=HEARTBEAT_S)
        except asyncio.TimeoutError:
            if await request.is_disconnected():
                break
            yield ": ping\n\n"


async def _from_file(run_id: str, start: int = 0, speed: float = 0.0):
    prev = 0.0
    for i, ev in enumerate(read_run(run_id)):
        if speed > 0:
            gap = min(max(0.0, ev.get("t", prev) - prev), MAX_REPLAY_GAP_S)
            prev = ev.get("t", prev)
            if i >= start:
                await asyncio.sleep(gap / speed)
        if i >= start:
            yield _sse(ev, i)


def _last_event_id(request: Request) -> int:
    try:
        return int(request.headers.get("last-event-id", -1)) + 1
    except ValueError:
        return 0


@router.get("/runs/{run_id}/events")
async def run_events(run_id: str, request: Request):
    _check_id(run_id)
    start = _last_event_id(request)
    run = RUNS.get(run_id)
    if run is not None:
        return _sse_response(_live(run, request, start))
    if (LOG_DIR / f"{run_id}.jsonl").exists():
        return _sse_response(_from_file(run_id, start))
    raise HTTPException(404, "unknown run_id")


@router.get("/runs/{run_id}/replay")
async def run_replay(run_id: str, speed: float = 1.0):
    _check_id(run_id)
    if not (LOG_DIR / f"{run_id}.jsonl").exists():
        raise HTTPException(404, "no saved log for this run")
    return _sse_response(_from_file(run_id, 0, speed=max(0.1, min(speed, 20.0))))


# ---------------------------------------------------------------- plain JSON
def _summary(run_id: str, events: list, live: bool, run: Run | None = None) -> dict:
    s = {"run_id": run_id, "sentence": None, "status": "running" if live else "unknown",
         "ms": None, "started_ts": events[0]["ts"] if events else None}
    for e in events:
        if e["type"] == "run_start":
            s["sentence"] = e.get("sentence")
        elif e["type"] == "run_queued" and s["sentence"] is None:
            s["sentence"] = e.get("sentence")
        elif e["type"] == "clarification_required":
            s["status"] = "waiting_clarification"
        elif e["type"] == "run_done":
            s["status"], s["ms"] = "done", e.get("ms")
        elif e["type"] == "run_error":
            s["status"] = "error"
    if run is not None:
        if run.waiting:
            s["status"] = "waiting_clarification"
        elif not run.done:
            s["status"] = "running"
    return s


@router.get("/runs/{run_id}")
async def get_run(run_id: str):
    _check_id(run_id)
    run = RUNS.get(run_id)
    events = list(run.buf) if run else read_run(run_id)
    if not events:
        raise HTTPException(404, "unknown run_id")
    return {**_summary(run_id, events, live=bool(run and not run.done), run=run), "events": events}


@router.get("/runs/{run_id}/articles")
async def run_articles(run_id: str):
    """Full link + title + body extracted during A3 crawling (written as {run_id}.articles.json)."""
    _check_id(run_id)
    return read_articles(run_id)


@router.get("/runs")
async def list_runs(limit: int = 20):
    files = sorted(LOG_DIR.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)[:max(1, min(limit, 100))]
    out = []
    for p in files:
        rid = p.stem
        run = RUNS.get(rid)
        evs = list(run.buf) if run else read_run(rid)
        out.append(_summary(rid, evs, live=bool(run and not run.done), run=run))
    return out
