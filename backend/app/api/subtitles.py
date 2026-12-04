import asyncio
import json
import re
import shutil
import tempfile
import threading
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from app.config import get_settings
from app.models.schemas import (
    SubtitleGenerateRequest,
    SubtitleResultPayload,
)
from app.services.audio import (
    WHISPER_PRESETS,
    extract_wav_16k_mono,
    get_or_download_source_audio,
    resolve_media_id,
    resolve_whisper_model,
)
from app.services.transcriber import (
    cues_to_srt,
    load_cached_subtitles,
    save_cached_subtitles,
    transcribe_audio_file,
)

router = APIRouter(prefix="/api/subtitles", tags=["subtitles"])

_MEDIA_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{3,80}$")
_transcription_lock = asyncio.Lock()


def _format_sse(event: str, payload: dict) -> str:
    data = json.dumps(payload, ensure_ascii=False)
    return f"event: {event}\ndata: {data}\n\n"


@router.get("/cache/{media_id}", response_model=SubtitleResultPayload)
def get_cached_subtitles(media_id: str) -> SubtitleResultPayload:
    """Return cached subtitles for a given media_id if present."""
    if not _MEDIA_ID_RE.match(media_id):
        raise HTTPException(status_code=400, detail="Invalid media_id format.")

    settings = get_settings()
    cached = load_cached_subtitles(settings.cache_dir, media_id)
    if not cached:
        raise HTTPException(status_code=404, detail="No cached subtitles found.")
    return cached


@router.post("/generate")
async def generate_subtitles(
    request: SubtitleGenerateRequest,
    http_request: Request,
) -> StreamingResponse:
    """Generate Japanese subtitles from YouTube URL or local file via SSE progress."""
    settings = get_settings()

    async def event_stream():
        yield _format_sse(
            "progress",
            {
                "stage": "starting",
                "percent": 4.0,
                "message": "Connected to local backend...",
            },
        )
        await asyncio.sleep(0)

        try:
            media_id = resolve_media_id(request.youtube_url, request.file_path)
        except (FileNotFoundError, ValueError) as exc:
            yield _format_sse("error", {"detail": str(exc)})
            return

        source_label = request.youtube_url or request.file_path or media_id

        if not request.force:
            cached = load_cached_subtitles(settings.cache_dir, media_id)
            if cached:
                pref = request.model_preference
                cache_matches = False
                if pref != "auto" and pref in WHISPER_PRESETS:
                    cache_matches = cached.model == WHISPER_PRESETS[pref][0]
                elif pref == "auto":
                    env_model = (settings.whisper_model or "auto").strip()
                    if env_model and env_model.lower() != "auto":
                        expected = WHISPER_PRESETS.get(env_model, (env_model, ""))[0]
                        cache_matches = cached.model == expected
                    else:
                        cache_matches = (
                            cached.model != "RoachLin/kotoba-whisper-v2.2-faster"
                        )
                if cache_matches:
                    yield _format_sse(
                        "progress",
                        {
                            "stage": "caching",
                            "percent": 100.0,
                            "message": "Loaded subtitles from cache",
                        },
                    )
                    yield _format_sse("complete", cached.model_dump(mode="json"))
                    return

        if _transcription_lock.locked():
            yield _format_sse(
                "progress",
                {
                    "stage": "queued",
                    "percent": 2.0,
                    "message": "Waiting for active GPU job to finish...",
                },
            )

        async with _transcription_lock:
            if await http_request.is_disconnected():
                return

            queue: asyncio.Queue[tuple[str, dict] | None] = asyncio.Queue()
            loop = asyncio.get_running_loop()
            cancel_event = threading.Event()

            def emit_progress(stage: str, percent: float, message: str) -> None:
                if cancel_event.is_set():
                    return
                loop.call_soon_threadsafe(
                    queue.put_nowait,
                    (
                        "progress",
                        {
                            "stage": stage,
                            "percent": round(percent, 1),
                            "message": message,
                        },
                    ),
                )

            def run_pipeline() -> None:
                settings.audio_cache_dir.mkdir(parents=True, exist_ok=True)
                work_dir = Path(
                    tempfile.mkdtemp(
                        dir=settings.audio_cache_dir, prefix="kotoimmerse_"
                    )
                )
                try:
                    if request.youtube_url:
                        emit_progress(
                            "downloading_audio",
                            5.0,
                            "Fetching YouTube audio stream...",
                        )

                        def on_yt_progress(pct: float, msg: str) -> None:
                            mapped = 5.0 + (pct / 100.0) * 20.0
                            emit_progress("downloading_audio", mapped, msg)

                        _, media_input = get_or_download_source_audio(
                            request.youtube_url,
                            None,
                            settings.audio_cache_dir,
                            on_progress=on_yt_progress,
                        )
                    else:
                        _, media_input = get_or_download_source_audio(
                            None,
                            request.file_path,
                            settings.audio_cache_dir,
                        )

                    if cancel_event.is_set():
                        return

                    resolved_model_id, short_label, model_reason = resolve_whisper_model(
                        request.model_preference,
                        settings.whisper_model,
                        request.youtube_url,
                        request.file_path,
                        settings.audio_cache_dir,
                    )

                    emit_progress(
                        "extracting_audio",
                        28.0,
                        f"Preparing audio ({short_label}: {model_reason})...",
                    )
                    wav_path = work_dir / "audio_16k.wav"
                    duration_seconds = extract_wav_16k_mono(media_input, wav_path)

                    if cancel_event.is_set():
                        return

                    emit_progress(
                        "loading_model",
                        36.0,
                        f"Selected {short_label} ({model_reason})...",
                    )
                    cues = transcribe_audio_file(
                        wav_path=wav_path,
                        duration_seconds=duration_seconds,
                        settings=settings,
                        language=request.language,
                        on_progress=emit_progress,
                        model_override=resolved_model_id,
                        cancel_event=cancel_event,
                    )

                    if cancel_event.is_set():
                        return

                    emit_progress("caching", 97.0, "Caching SRT and JSON cues...")
                    srt_text = cues_to_srt(cues)
                    payload = SubtitleResultPayload(
                        media_id=media_id,
                        source=source_label,
                        cached=False,
                        model=resolved_model_id,
                        duration_seconds=duration_seconds,
                        srt=srt_text,
                        cues=cues,
                    )
                    save_cached_subtitles(settings.cache_dir, payload)
                    emit_progress("caching", 100.0, "Subtitles ready")
                    loop.call_soon_threadsafe(
                        queue.put_nowait,
                        ("complete", payload.model_dump(mode="json")),
                    )
                except InterruptedError:
                    return
                except Exception as exc:
                    if not cancel_event.is_set():
                        loop.call_soon_threadsafe(
                            queue.put_nowait,
                            ("error", {"detail": str(exc)}),
                        )
                finally:
                    shutil.rmtree(work_dir, ignore_errors=True)
                    loop.call_soon_threadsafe(queue.put_nowait, None)

            worker_task = asyncio.create_task(asyncio.to_thread(run_pipeline))
            try:
                while True:
                    if await http_request.is_disconnected():
                        cancel_event.set()
                        break
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=0.5)
                    except asyncio.TimeoutError:
                        continue
                    if item is None:
                        break
                    event_name, event_payload = item
                    yield _format_sse(event_name, event_payload)
            except asyncio.CancelledError:
                cancel_event.set()
                raise
            finally:
                cancel_event.set()
                await worker_task

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
