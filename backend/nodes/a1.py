import asyncio, json, os, re
from pathlib import Path
from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from langsmith import traceable
from .mcp_client import call_tool
from backend.helper.events import emit


ROOT = Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")
PROMPTS = json.loads((ROOT / "backend/prompt_templates/a1.json").read_text())
LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0)


def _extract(raw) -> str:
    txt = raw[0].get("text", "") if raw and isinstance(raw, list) and isinstance(raw[0], dict) else str(raw)
    try:
        data = json.loads(txt)
        items = data.get("results") or data.get("entities") or data.get("facts") or [data]
        return "\n".join(dict.fromkeys(x.get("text") or x.get("name") or str(x) for x in items if x))
    except Exception:
        return txt.strip()


async def _safe_call(name: str, payload: dict, default=""):
    """Call an MCP tool without letting a flaky remote endpoint abort Stage A."""
    try:
        return await call_tool(name, payload)
    except Exception as exc:
        emit("mcp_warning", tool=name, error=str(exc)[:300])
        return default


@traceable(name="a1_session_memory", run_type="chain")
async def run(state) -> dict:
    base_mem = state.memory.model_dump() if hasattr(state.memory, "model_dump") else dict(state.memory)
    try:
        kw_res = await LLM.ainvoke(PROMPTS["keywords"].format(query=state.query))
        keywords = [k.strip() for k in kw_res.content.split(",") if k.strip()][:5]
    except Exception as exc:
        emit("a1_warning", stage="keywords", error=str(exc)[:300])
        keywords = [w for w in re.findall(r"[A-Za-z0-9\-]+", state.query) if len(w) > 2][:5]

    # Each MCP call retries internally and degrades to empty context on failure.
    hits = await asyncio.gather(
        _safe_call("memory_search", {"query": state.query, "limit": 5}),
        *[_safe_call("graph_find_entities", {"query": k, "limit": 5}) for k in keywords],
    )
    seeds = list(dict.fromkeys(line for h in hits[1:] for line in _extract(h).splitlines() if line))[:5]
    graph_ctx = ""
    if seeds:
        raw_graph = await _safe_call(
            "graph_connected_context",
            {"seeds": seeds, "hops": 2, "include_expired": False, "limit": 50},
        )
        graph_ctx = _extract(raw_graph)

    context = "\n".join(filter(None, [_extract(hits[0]), graph_ctx]))[:4000]
    if not context:
        update = {"already_present_in_db": "no", "memory": base_mem, "graph_seeds": []}
    else:
        try:
            summary = (await LLM.ainvoke(PROMPTS["consolidate"].format(query=state.query, context=context))).content.strip()
        except Exception as exc:
            emit("a1_warning", stage="consolidate", error=str(exc)[:300])
            summary = ""
        found = bool(summary) and summary.upper() != "NONE"
        update = {
            "already_present_in_db": "yes" if found else "no",
            "memory": {**base_mem, "consolidated_context": summary if found else ""},
            "graph_seeds": seeds,
        }

    for k, v in update.items():
        if hasattr(state, k):
            setattr(state, k, type(getattr(state, k))(**v) if k == "memory" and hasattr(state.memory, "model_dump") else v)
    return update
