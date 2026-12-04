import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlparse

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.services.cuda_env import configure_cuda_dll_paths

configure_cuda_dll_paths()

from app.api import card_ai, explain, health, media, nlp, subtitles
from app.config import get_settings

_CHROME_EXT_ORIGIN_RE = re.compile(r"^chrome-extension://[a-z]{32}$")
_ALLOWED_LOCAL_HOSTS = {"127.0.0.1", "localhost"}


def _is_allowed_origin(origin: str) -> bool:
    if _CHROME_EXT_ORIGIN_RE.match(origin):
        return True
    parsed = urlparse(origin)
    return parsed.scheme == "http" and (parsed.hostname or "").lower() in _ALLOWED_LOCAL_HOSTS


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Ensure local cache and optional HF_HOME directories exist on startup."""
    settings = get_settings()
    settings.cache_dir.mkdir(parents=True, exist_ok=True)
    settings.audio_cache_dir.mkdir(parents=True, exist_ok=True)
    if settings.hf_home:
        hf_dir = Path(settings.hf_home).expanduser()
        hf_dir.mkdir(parents=True, exist_ok=True)
        os.environ["HF_HOME"] = str(hf_dir)
    yield


def create_app() -> FastAPI:
    """Create and configure the FastAPI application."""
    app = FastAPI(
        title="KotoImmerse Backend",
        version="0.1.0",
        lifespan=lifespan,
    )

    @app.middleware("http")
    async def verify_local_origin(request: Request, call_next):
        origin = request.headers.get("origin")
        if origin and not _is_allowed_origin(origin):
            return JSONResponse(
                status_code=403,
                content={"detail": "Origin not permitted by local security policy."},
            )

        # Require a custom header on POST requests to block cross-site form/no-cors CSRF
        if request.method == "POST":
            if request.headers.get("x-kotoimmerse-client") != "1":
                return JSONResponse(
                    status_code=403,
                    content={"detail": "Missing required X-KotoImmerse-Client header."},
                )

        return await call_next(request)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://localhost:5173", "http://127.0.0.1:8000"],
        allow_origin_regex=r"^chrome-extension://[a-z]{32}$",
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type", "Accept", "X-KotoImmerse-Client"],
    )

    app.include_router(health.router)
    app.include_router(subtitles.router)
    app.include_router(nlp.router)
    app.include_router(media.router)
    app.include_router(explain.router)
    app.include_router(card_ai.router)
    return app


app = create_app()
