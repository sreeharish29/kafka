"""A5 emotion-removal word labelling endpoints (whole-text and progressive SSE)."""

import asyncio
import json
import logging

from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from backend.helper.bias_analyze import analyze, analyze_paragraph, split_paragraphs

logger = logging.getLogger(__name__)

router = APIRouter()


class AnalyzeRequest(BaseModel):
    text: str = ""


def _sse(event: dict) -> str:
    return f"data: {json.dumps(event)}\n\n"


@router.post("/analyze")
@router.post("/api/analyze")
async def analyze_text(body: AnalyzeRequest) -> dict:
    words = await asyncio.to_thread(analyze, body.text)
    return {"words": words}


@router.post("/analyze/stream")
@router.post("/api/analyze/stream")
async def analyze_stream(body: AnalyzeRequest) -> StreamingResponse:
    """Label paragraphs one by one and stream each batch as an SSE `words` frame."""
    paragraphs = split_paragraphs(body.text)
    total = len(paragraphs)

    async def frames():
        processed = 0
        total_words = 0
        try:
            # Flush headers and the paragraph count immediately so the client
            # starts showing progress while the first paragraph is still running.
            yield _sse({"type": "start", "total": total})
            for paragraph in paragraphs:
                # One paragraph at a time in a worker thread keeps the event loop responsive.
                words = await asyncio.to_thread(analyze_paragraph, paragraph)
                processed += 1
                total_words += len(words)
                yield _sse({
                    "type": "words",
                    "words": words,
                    "processed": processed,
                    "total": total,
                })
            yield _sse({"type": "done", "total_words": total_words})
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.exception("A5 streaming analysis failed")
            yield _sse({"type": "error", "error": str(exc)})

    return StreamingResponse(frames(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    })
