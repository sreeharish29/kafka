from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from api.routes import analyze, runs

app = FastAPI(title="Fact Checking API", version="1.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(runs.router, prefix="/api", tags=["Full pipeline"])   # Stage A + B, live events
app.include_router(analyze.router, prefix="/api", tags=["A5 analysis"])  # /api/analyze

# Legacy A1-A3 routes. They import `a3` from backend.nodes.a3, which no longer exists (A3 is now a
# plain `run` node used by graph.py), so the import fails. Keep the app alive without them.
try:
    from api.routes import verify, verify_stream
    app.include_router(verify.router, prefix="/api", tags=["Legacy"])
    app.include_router(verify_stream.router, prefix="/api", tags=["Legacy"])
except ImportError as exc:
    print(f"[main] legacy /api/verify routes disabled: {exc}")


@app.get("/")
async def root():
    return {"status": "online", "service": "fact-checking-backend"}


@app.get("/api/health")
async def health():
    return {"status": "healthy"}