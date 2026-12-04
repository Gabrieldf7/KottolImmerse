import asyncio
import base64
import weakref

from fastapi import APIRouter, HTTPException

from app.config import get_settings
from app.models.schemas import (
    AudioSliceRequest,
    AudioSliceResponse,
    GeneratedAudioResponse,
    TranscodeAudioRequest,
    TtsAudioRequest,
    WordAudioRequest,
)
from app.services.audio import (
    get_or_download_source_audio,
    get_or_fetch_tts_audio_async,
    get_or_fetch_word_audio_async,
    resolve_media_id,
    slice_audio_mp3,
    transcode_wav_to_mp3_if_audible,
)

router = APIRouter(prefix="/api/media", tags=["media"])

_download_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = (
    weakref.WeakValueDictionary()
)


def _get_media_lock(media_id: str) -> asyncio.Lock:
    lock = _download_locks.get(media_id)
    if lock is None:
        lock = asyncio.Lock()
        _download_locks[media_id] = lock
    return lock


@router.post("/slice-audio", response_model=AudioSliceResponse)
async def slice_audio(request: AudioSliceRequest) -> AudioSliceResponse:
    """Slice an audible MP3 audio clip from the real video/local media (never synthesized)."""
    settings = get_settings()
    try:
        media_id = resolve_media_id(request.youtube_url, request.file_path)
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    lock = _get_media_lock(media_id)
    async with lock:
        try:
            _, source_path = await asyncio.to_thread(
                get_or_download_source_audio,
                request.youtube_url,
                request.file_path,
                settings.audio_cache_dir,
            )
            mp3_bytes, duration_seconds, audible = await asyncio.to_thread(
                slice_audio_mp3,
                source_path,
                request.start,
                request.end,
                request.pad_ms,
            )
            source = "video"
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    if not audible:
        raise HTTPException(
            status_code=422,
            detail="No audible episode audio detected in this segment (check the subtitle sync offset).",
        )

    start_ms = int(round(request.start * 1000))
    filename = f"koto_{media_id}_{start_ms}.mp3"
    encoded = base64.b64encode(mp3_bytes).decode("ascii")

    return AudioSliceResponse(
        media_id=media_id,
        filename=filename,
        mime_type="audio/mpeg",
        audio_base64=encoded,
        duration_seconds=duration_seconds,
        source=source,
    )


@router.post("/word-audio", response_model=GeneratedAudioResponse)
async def word_audio(request: WordAudioRequest) -> GeneratedAudioResponse:
    """Return cached native Japanese pronunciation audio for a dictionary word."""
    settings = get_settings()
    try:
        audio_bytes, source = await get_or_fetch_word_audio_async(
            request.kanji,
            request.kana,
            settings.audio_cache_dir,
            settings.tts_voice,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return GeneratedAudioResponse(
        filename=f"koto_word_{abs(hash((request.kanji, request.kana))) % 10_000_000}.mp3",
        mime_type="audio/mpeg",
        source=source,
        audio_base64=base64.b64encode(audio_bytes).decode("ascii"),
    )


@router.post("/tts-audio", response_model=GeneratedAudioResponse)
async def tts_audio(request: TtsAudioRequest) -> GeneratedAudioResponse:
    """Return cached human-like Neural Japanese TTS MP3 audio."""
    settings = get_settings()
    try:
        audio_bytes, source = await get_or_fetch_tts_audio_async(
            request.text,
            settings.audio_cache_dir,
            settings.tts_voice,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return GeneratedAudioResponse(
        filename=f"koto_tts_{abs(hash(request.text)) % 10_000_000}.mp3",
        mime_type="audio/mpeg",
        source=source,
        audio_base64=base64.b64encode(audio_bytes).decode("ascii"),
    )


@router.post("/transcode-audio", response_model=GeneratedAudioResponse)
async def transcode_audio(request: TranscodeAudioRequest) -> GeneratedAudioResponse:
    """Transcode a browser-captured WAV audio slice into 96kbps MP3 if audible."""
    try:
        wav_bytes = base64.b64decode(request.wav_base64, validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid base64 WAV payload.") from exc

    result = await asyncio.to_thread(transcode_wav_to_mp3_if_audible, wav_bytes)
    if result is None:
        raise HTTPException(
            status_code=422,
            detail="No audible audio detected in captured stream.",
        )

    mp3_bytes, _ = result
    return GeneratedAudioResponse(
        filename="koto_live_clip.mp3",
        mime_type="audio/mpeg",
        source="live-video",
        audio_base64=base64.b64encode(mp3_bytes).decode("ascii"),
    )
