"""Full-pipeline runs (Stage A -> Stage B) with a live event stream.

Put this at api/routes/runs.py and include it in api/main.py (see main.py).

    POST /api/runs                      {"sentence": "..."}  -> {"run_id": ...}   (starts the graph in the background)
    GET  /api/runs/{run_id}/events      SSE: live events (late joiners get everything from the start;
                                        a finished run is replayed instantly from its log file)
    GET  /api/runs/{run_id}/replay      SSE: replay a saved run with its ORIGINAL timing  (?speed=2 = twice as fast)
    GET  /api/runs/{run_id}             all events + summary as JSON
    GET  /api/runs                      recent runs (newest first)

Each SSE message is one event envelope from events.py: data: {"t":..,"type":..,"node":..,...}
Use EventSource(...).onmessage on the frontend. A run ends with run_done or run_error.
The run keeps going if the browser disconnects, and its log is still written.
The old /api/verify and /api/verify/stream routes are untouched.
"""
import asyncio
import json
import re
import time
import uuid
from dataclasses import dataclass, field

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from backend.graph import graph
from backend.helper.events import LOG_DIR, _safe, end_run, read_run, start_run
from backend.state import StageAState

router = APIRouter()

HEARTBEAT_S = 15            # SSE comment ping while the pipeline is quiet
MAX_CONCURRENT_RUNS = 2     # crawler + LLM calls are heavy; extra runs wait (run_queued)
KEEP_FINISHED = 20          # finished runs kept in memory for late joiners
MAX_REPLAY_GAP_S = 3.0      # long LLM/crawl waits are shortened in replay
RUN_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_slots = asyncio.Semaphore(MAX_CONCURRENT_RUNS)


@dataclass
class Run:
    run_id: str
    sentence: str
    buf: list = field(default_factory=list)                 # every event, in order
    signal: asyncio.Event = field(default_factory=asyncio.Event)
    done: bool = False
    task: asyncio.Task | None = None


RUNS: dict[str, Run] = {}


class RunRequest(BaseModel):
    sentence: str = Field(..., min_length=1, max_length=5000)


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


# ---------------------------------------------------------------- running
async def _execute(run: Run, loop: asyncio.AbstractEventLoop):
    def _push(ev):
        run.buf.append(ev)
        run.signal.set()

    def _finish():
        run.done = True
        run.signal.set()

    # Sinks can be called from worker threads (sync nodes), so always hop onto the loop.
    emit = start_run(run.run_id, sinks=[lambda ev: loop.call_soon_threadsafe(_push, ev)])
    emit("run_queued", sentence=run.sentence)
    try:
        async with _slots:
            emit("run_start", sentence=run.sentence)
            t0 = time.perf_counter()
            try:
                result = await graph.ainvoke(
                    StageAState(session_id=run.run_id, query=run.sentence),
                    {"configurable": {"run_id": run.run_id},
                     "metadata": {"app_run_id": run.run_id}},        # lets you find the trace in LangSmith
                )
                emit("run_result", result=_safe(result))
                emit("run_done", ms=round((time.perf_counter() - t0) * 1000))
            except asyncio.CancelledError:
                emit("run_error", error="cancelled")
                raise
            except Exception as exc:
                emit("run_error", error=repr(exc))
    finally:
        loop.call_soon_threadsafe(_finish)     # scheduled AFTER the last event, so order is kept
        end_run(run.run_id)
        _prune()


@router.post("/runs")
async def create_run(req: RunRequest):
    sentence = req.sentence.strip()
    if not sentence:
        raise HTTPException(422, "Sentence cannot be empty")
    run_id = uuid.uuid4().hex[:12]
    run = Run(run_id=run_id, sentence=sentence)
    RUNS[run_id] = run
    run.task = asyncio.create_task(_execute(run, asyncio.get_running_loop()))   # keep a reference
    return {"run_id": run_id, "events_url": f"/api/runs/{run_id}/events"}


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
def _summary(run_id: str, events: list, live: bool) -> dict:
    s = {"run_id": run_id, "sentence": None, "status": "running" if live else "unknown",
         "ms": None, "started_ts": events[0]["ts"] if events else None}
    for e in events:
        if e["type"] == "run_start":
            s["sentence"] = e.get("sentence")
        elif e["type"] == "run_queued" and s["sentence"] is None:
            s["sentence"] = e.get("sentence")
        elif e["type"] == "run_done":
            s["status"], s["ms"] = "done", e.get("ms")
        elif e["type"] == "run_error":
            s["status"] = "error"
    return s


@router.get("/runs/{run_id}")
async def get_run(run_id: str):
    _check_id(run_id)
    run = RUNS.get(run_id)
    events = list(run.buf) if run else read_run(run_id)
    if not events:
        raise HTTPException(404, "unknown run_id")
    return {**_summary(run_id, events, live=bool(run and not run.done)), "events": events}


@router.get("/runs")
async def list_runs(limit: int = 20):
    files = sorted(LOG_DIR.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)[:max(1, min(limit, 100))]
    out = []
    for p in files:
        rid = p.stem
        run = RUNS.get(rid)
        evs = list(run.buf) if run else read_run(rid)
        out.append(_summary(rid, evs, live=bool(run and not run.done)))
    return out