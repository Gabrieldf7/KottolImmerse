import asyncio
import hashlib
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import wave
from array import array
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import TypedDict
from urllib.parse import parse_qs, urlparse

import edge_tts

_YT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{11}$")
_YT_PATH_RE = re.compile(r"^/(?:shorts|live|embed|v)/([a-zA-Z0-9_-]{11})")
_YT_ALLOWED_HOSTS = {"youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}

_NICO_ID_RE = re.compile(r"^/(?:watch/)?((?:sm|nm|so)\d+)(?:/|$)")
_BILI_ID_RE = re.compile(r"^/video/((?:BV[a-zA-Z0-9]{10,16}|av\d+))(?:/|$)")
_VIMEO_ID_RE = re.compile(r"^/(?:video/)?(\d{5,15})(?:/|$)")
_TWITCH_VOD_RE = re.compile(r"^/videos/(\d{5,15})(?:/|$)")

WHISPER_PRESETS: dict[str, tuple[str, str]] = {
    "large-v3": ("Systran/faster-whisper-large-v3", "large-v3"),
    "anime-whisper": ("quantumcookie/anime-whisper-ct2-fp16", "anime-whisper"),
    "large-v3-turbo": ("mobiuslabsgmbh/faster-whisper-large-v3-turbo", "large-v3-turbo"),
    "kotoba-v2.2": ("RoachLin/kotoba-whisper-v2.2-faster", "kotoba-v2.2"),
}

_ANIME_METADATA_RE = re.compile(
    r"(?:アニメ|\banime\b|声優|\bseiyuu\b|\bvtuber\b|ホロライブ|\bhololive\b|"
    r"にじさんじ|\bnijisanji\b|ぶいすぽ|ボイコミ|ボイスコミック|漫画動画|"
    r"\bvisual\s*novel\b|ギャルゲー|公式\s*pv|tvアニメ|劇場版)",
    re.IGNORECASE,
)

_LOCAL_ANIME_PATH_RE = re.compile(
    r"(?:アニメ|\banime\b|\bvtuber\b|劇場版|\bova\b|第\s*\d+\s*話|"
    r"\[[^\]]+\].*(?:\d{2}|\.mkv$)|\bs\d{1,2}e\d{1,3}\b)",
    re.IGNORECASE,
)

_ANIME_STREAM_CODECS = {"ass", "ssa", "hdmv_pgs_subtitle", "ttf", "otf"}


class MediaMetadata(TypedDict, total=False):
    title: str
    categories: list[str]
    tags: list[str]
    channel: str

ALLOWED_MEDIA_EXTENSIONS = {
    ".mkv",
    ".mp4",
    ".webm",
    ".mov",
    ".m4v",
    ".avi",
    ".ts",
    ".ogv",
    ".mp3",
    ".m4a",
    ".wav",
    ".flac",
    ".ogg",
    ".opus",
}


def extract_youtube_video_id(url: str) -> str | None:
    """Extract canonical 11-char YouTube video ID from common HTTPS/HTTP URL formats."""
    parsed = urlparse(url.strip())
    if parsed.scheme.lower() not in {"http", "https"}:
        return None

    host = parsed.netloc.lower()
    if host.startswith("www."):
        host = host[4:]

    if host == "youtu.be":
        candidate = parsed.path.lstrip("/").split("/")[0]
        if _YT_ID_RE.match(candidate):
            return candidate

    if host in _YT_ALLOWED_HOSTS - {"youtu.be"}:
        if parsed.path == "/watch":
            v = parse_qs(parsed.query).get("v", [None])[0]
            if v and _YT_ID_RE.match(v):
                return v
        match = _YT_PATH_RE.match(parsed.path)
        if match:
            return match.group(1)

    return None


def validate_youtube_url(url: str) -> tuple[str, str]:
    """Validate and canonicalize a YouTube URL to prevent SSRF/arbitrary yt-dlp extractors."""
    video_id = extract_youtube_video_id(url)
    if not video_id:
        raise ValueError(
            "Invalid YouTube URL. Only canonical youtube.com / youtu.be video URLs are allowed."
        )
    return video_id, f"https://www.youtube.com/watch?v={video_id}"


def validate_media_url(url: str) -> tuple[str, str, list[str]]:
    """Validate and canonicalize supported public non-DRM media URLs (SSRF-safe allowlist)."""
    raw = url.strip()
    yt_id = extract_youtube_video_id(raw)
    if yt_id:
        return (
            f"yt_{yt_id}",
            f"https://www.youtube.com/watch?v={yt_id}",
            ["youtube", "youtube:tab"],
        )

    parsed = urlparse(raw)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValueError("Unsupported URL scheme. Only http/https media URLs are allowed.")

    host = (parsed.hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]

    if host in {"nicovideo.jp", "sp.nicovideo.jp", "nico.ms"}:
        m = _NICO_ID_RE.match(parsed.path)
        if m:
            vid = m.group(1)
            return f"nico_{vid}", f"https://www.nicovideo.jp/watch/{vid}", ["niconico"]

    if host in {"bilibili.com", "m.bilibili.com"}:
        m = _BILI_ID_RE.match(parsed.path)
        if m:
            vid = m.group(1)
            p_raw = parse_qs(parsed.query).get("p", [None])[0]
            if p_raw and p_raw.isdigit() and 1 < int(p_raw) <= 9999:
                part = int(p_raw)
                return (
                    f"bili_{vid}_p{part}",
                    f"https://www.bilibili.com/video/{vid}?p={part}",
                    ["BiliBili", "bilibili"],
                )
            return (
                f"bili_{vid}",
                f"https://www.bilibili.com/video/{vid}",
                ["BiliBili", "bilibili"],
            )

    if host in {"vimeo.com", "player.vimeo.com"}:
        m = _VIMEO_ID_RE.match(parsed.path)
        if m:
            vid = m.group(1)
            return f"vimeo_{vid}", f"https://vimeo.com/{vid}", ["vimeo"]

    if host in {"twitch.tv", "m.twitch.tv"}:
        m = _TWITCH_VOD_RE.match(parsed.path)
        if m:
            vid = m.group(1)
            return (
                f"twitch_{vid}",
                f"https://www.twitch.tv/videos/{vid}",
                ["twitch:vod"],
            )

    raise ValueError(
        "Unsupported media URL. AI backend fetch supports YouTube, NicoNico, Bilibili, Vimeo, and Twitch VODs. For DRM streaming sites like Netflix, load an .srt/.vtt file or enable site captions."
    )


def validate_local_media_path(file_path: str) -> Path:
    """Validate a local media path while blocking UNC SMB leaks and non-media files."""
    raw = file_path.strip()
    if not raw or "\x00" in raw:
        raise ValueError("Invalid local media file path.")

    # Block UNC/network/device paths BEFORE touching the filesystem (prevents Windows NTLM SMB leaks)
    if (
        raw.startswith("\\\\")
        or raw.startswith("//")
        or raw.startswith("\\\\?\\")
        or raw.startswith("\\\\.\\")
    ):
        raise ValueError("UNC or network share paths are not allowed.")

    candidate = Path(raw).expanduser()
    if candidate.suffix.lower() not in ALLOWED_MEDIA_EXTENSIONS:
        raise ValueError(
            f"Unsupported media file extension '{candidate.suffix}'. Only video/audio media files are allowed."
        )

    resolved = candidate.resolve()
    if str(resolved).startswith("\\\\"):
        raise ValueError("UNC or network share paths are not allowed.")
    if not resolved.is_file():
        raise FileNotFoundError(f"Media file not found: {resolved}")
    return resolved


def resolve_media_id(youtube_url: str | None, file_path: str | None) -> str:
    """Resolve deterministic cache identifier for a validated media URL or local file."""
    if youtube_url:
        media_id, _, _ = validate_media_url(youtube_url)
        return media_id

    if file_path:
        target = validate_local_media_path(file_path)
        stat = target.stat()
        fingerprint = f"{str(target).lower()}|{stat.st_size}|{stat.st_mtime_ns}"
        digest = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]
        return f"file_{digest}"

    raise ValueError("Either youtube_url or file_path must be provided.")


def _extract_yt_metadata(info: object) -> MediaMetadata:
    if not isinstance(info, dict):
        return {}
    raw_categories = info.get("categories") or []
    raw_tags = info.get("tags") or []
    return {
        "title": str(info.get("title") or ""),
        "categories": [str(c) for c in raw_categories if c],
        "tags": [str(t) for t in raw_tags[:30] if t],
        "channel": str(info.get("channel") or info.get("uploader") or ""),
    }


def _meta_cache_path(audio_cache_dir: Path, media_id: str) -> Path:
    return audio_cache_dir / f"{media_id}.meta.json"


def _save_media_metadata(
    audio_cache_dir: Path, media_id: str, metadata: MediaMetadata
) -> None:
    if not metadata:
        return
    try:
        audio_cache_dir.mkdir(parents=True, exist_ok=True)
        _meta_cache_path(audio_cache_dir, media_id).write_text(
            json.dumps(metadata, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    except Exception:
        pass


def download_youtube_audio(
    url: str,
    work_dir: Path,
    on_progress: Callable[[float, str], None] | None = None,
    meta_out: MediaMetadata | None = None,
) -> Path:
    """Download the best Japanese/default audio track from a validated public media URL."""
    import yt_dlp

    _, canonical_url, allowed_extractors = validate_media_url(url)
    work_dir.mkdir(parents=True, exist_ok=True)
    downloaded_files: list[Path] = []

    def progress_hook(status: dict) -> None:
        state = status.get("status")
        if state == "downloading" and on_progress:
            total = status.get("total_bytes") or status.get("total_bytes_estimate") or 0
            done = status.get("downloaded_bytes") or 0
            pct = (done / total * 100.0) if total > 0 else 0.0
            on_progress(min(max(pct, 0.0), 100.0), "Downloading media audio...")
        elif state == "finished":
            filename = status.get("filename")
            if filename:
                downloaded_files.append(Path(filename))
            if on_progress:
                on_progress(100.0, "Audio download complete")

    ydl_opts = {
        "format": "bestaudio[language^=ja]/bestaudio/best",
        "outtmpl": str(work_dir / "source.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "allowed_extractors": allowed_extractors,
        "progress_hooks": [progress_hook],
    }

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(canonical_url, download=True)
        if meta_out is not None:
            meta_out.update(_extract_yt_metadata(info))
        if downloaded_files and downloaded_files[-1].is_file():
            return downloaded_files[-1]
        if isinstance(info, dict):
            prepared = Path(ydl.prepare_filename(info))
            if prepared.is_file():
                return prepared

    matches = sorted(work_dir.glob("source.*"))
    if not matches:
        raise RuntimeError("yt-dlp finished without producing an audio file.")
    return matches[0]


def extract_wav_16k_mono(input_path: Path, output_wav: Path) -> float:
    """Transcode input media to 16 kHz mono PCM WAV and return duration in seconds."""
    output_wav.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-y",
        "-i",
        str(input_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        str(output_wav),
    ]
    result = subprocess.run(
        cmd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0 or not output_wav.is_file():
        stderr_tail = "\n".join(result.stderr.strip().splitlines()[-8:])
        raise RuntimeError(f"ffmpeg audio extraction failed: {stderr_tail}")

    with wave.open(str(output_wav), "rb") as wf:
        frames = wf.getnframes()
        rate = wf.getframerate()
        return round(frames / float(rate), 3) if rate > 0 else 0.0


def get_or_download_source_audio(
    youtube_url: str | None,
    file_path: str | None,
    audio_cache_dir: Path,
    on_progress: Callable[[float, str], None] | None = None,
) -> tuple[str, Path]:
    """Resolve local media path or fetch & cache validated YouTube audio stream."""
    media_id = resolve_media_id(youtube_url, file_path)

    if file_path:
        target = validate_local_media_path(file_path)
        return media_id, target

    if not youtube_url:
        raise ValueError("Either youtube_url or file_path must be provided.")

    _, canonical_url, _ = validate_media_url(youtube_url)
    audio_cache_dir.mkdir(parents=True, exist_ok=True)
    cached_matches = [
        p
        for p in sorted(audio_cache_dir.glob(f"{media_id}.*"))
        if p.is_file() and p.suffix.lower() not in {".part", ".tmp", ".json"}
    ]
    if cached_matches:
        return media_id, cached_matches[0]

    tmp_dir = Path(tempfile.mkdtemp(dir=audio_cache_dir, prefix="dl_"))
    try:
        meta_out: MediaMetadata = {}
        downloaded = download_youtube_audio(
            canonical_url, tmp_dir, on_progress=on_progress, meta_out=meta_out
        )
        dest = audio_cache_dir / f"{media_id}{downloaded.suffix or '.m4a'}"
        shutil.move(str(downloaded), str(dest))
        _save_media_metadata(audio_cache_dir, media_id, meta_out)
        return media_id, dest
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def load_or_fetch_youtube_metadata(
    youtube_url: str, audio_cache_dir: Path
) -> MediaMetadata:
    """Load cached media metadata JSON or perform a fast no-download lookup."""
    media_id, canonical_url, allowed_extractors = validate_media_url(youtube_url)
    meta_path = _meta_cache_path(audio_cache_dir, media_id)
    if meta_path.is_file():
        try:
            raw = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return raw  # type: ignore[return-value]
        except Exception:
            pass

    try:
        import yt_dlp

        ydl_opts = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "noplaylist": True,
            "allowed_extractors": allowed_extractors,
        }
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(canonical_url, download=False)
        meta = _extract_yt_metadata(info)
        _save_media_metadata(audio_cache_dir, media_id, meta)
        return meta
    except Exception:
        return {}


def classify_media_is_anime(
    youtube_url: str | None,
    file_path: str | None,
    audio_cache_dir: Path,
) -> tuple[bool, str]:
    """Detect whether the source media is anime/VTuber/VN speech vs live-action speech."""
    if youtube_url:
        meta = load_or_fetch_youtube_metadata(youtube_url, audio_cache_dir)
        categories = [str(c).lower() for c in meta.get("categories", [])]
        if any("animation" in c or "anime" in c for c in categories):
            return True, "YouTube Film & Animation category"

        combined = " ".join(
            [
                str(meta.get("title") or ""),
                str(meta.get("channel") or ""),
                *[str(t) for t in meta.get("tags", [])[:30]],
            ]
        )
        if combined.strip() and _ANIME_METADATA_RE.search(combined):
            return True, "anime/VTuber metadata"
        return False, "YouTube live-action/general speech"

    if file_path:
        target = validate_local_media_path(file_path)
        if _LOCAL_ANIME_PATH_RE.search(str(target)):
            return True, "anime filename/folder pattern"

        if target.suffix.lower() == ".mkv":
            try:
                probe = subprocess.run(
                    [
                        "ffprobe",
                        "-v",
                        "quiet",
                        "-print_format",
                        "json",
                        "-show_streams",
                        str(target),
                    ],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    timeout=3,
                    check=False,
                )
                if probe.returncode == 0 and probe.stdout:
                    streams = json.loads(probe.stdout).get("streams", [])
                    for stream in streams:
                        codec = str(stream.get("codec_name") or "").lower()
                        if codec in _ANIME_STREAM_CODECS:
                            return True, "MKV anime subtitle/font streams"
            except Exception:
                pass
        return False, "general local media"

    return False, "default"


def resolve_whisper_model(
    preference: str,
    settings_model: str,
    youtube_url: str | None,
    file_path: str | None,
    audio_cache_dir: Path,
) -> tuple[str, str, str]:
    """Resolve (hf_model_id, short_label, reason) from preference, .env, or media auto-routing."""
    pref = (preference or "auto").strip()
    if pref != "auto" and pref in WHISPER_PRESETS:
        hf_id, label = WHISPER_PRESETS[pref]
        return hf_id, label, f"manual selection ({label})"

    env_model = (settings_model or "auto").strip()
    if pref == "auto" and env_model and env_model.lower() != "auto":
        if env_model in WHISPER_PRESETS:
            hf_id, label = WHISPER_PRESETS[env_model]
            return hf_id, label, "configured .env model"
        return env_model, env_model.split("/")[-1], "configured .env model"

    is_anime, reason = classify_media_is_anime(youtube_url, file_path, audio_cache_dir)
    if is_anime:
        hf_id, label = WHISPER_PRESETS["anime-whisper"]
        return hf_id, label, f"auto: {reason}"

    hf_id, label = WHISPER_PRESETS["large-v3"]
    return hf_id, label, f"auto: {reason}"


def is_pcm_s16le_audible(
    pcm_bytes: bytes,
    rms_threshold: float = 0.0008,
    peak_threshold: float = 0.004,
) -> bool:
    """Return True if 16-bit signed PCM audio contains non-silent signal."""
    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if usable < 32:
        return False

    samples = array("h")
    samples.frombytes(pcm_bytes[:usable])
    if sys.byteorder == "big":
        samples.byteswap()

    n = len(samples)
    if n == 0:
        return False

    max_abs = 0
    sum_sq = 0
    for s in samples:
        a = -s if s < 0 else s
        if a > max_abs:
            max_abs = a
        sum_sq += s * s

    peak = max_abs / 32768.0
    rms = math.sqrt(sum_sq / n) / 32768.0
    return peak >= peak_threshold and rms >= rms_threshold


def _encode_pcm_s16le_to_mp3(pcm_bytes: bytes, sample_rate: int = 24000) -> bytes:
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-y",
        "-f",
        "s16le",
        "-ar",
        str(sample_rate),
        "-ac",
        "1",
        "-i",
        "pipe:0",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "96k",
        "-f",
        "mp3",
        "pipe:1",
    ]
    result = subprocess.run(
        cmd,
        input=pcm_bytes,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0 or not result.stdout:
        stderr_text = result.stderr.decode("utf-8", errors="replace").strip()
        stderr_tail = "\n".join(stderr_text.splitlines()[-8:])
        raise RuntimeError(f"ffmpeg MP3 encoding failed: {stderr_tail}")
    return result.stdout


_JA_LANG_TAGS = {"ja", "jpn", "jp", "japanese"}


@lru_cache(maxsize=64)
def _japanese_audio_stream_map(source_key: str, _mtime_ns: int) -> tuple[str, ...]:
    """Return ffmpeg '-map' args selecting the Japanese audio track of multi-audio media (e.g. dual-audio MKVs)."""
    try:
        probe = subprocess.run(
            [
                "ffprobe",
                "-v",
                "quiet",
                "-print_format",
                "json",
                "-show_streams",
                "-select_streams",
                "a",
                source_key,
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        streams = json.loads(probe.stdout or "{}").get("streams", [])
    except Exception:
        return ()
    if len(streams) < 2:
        return ()
    for stream in streams:
        tags = {str(k).lower(): str(v) for k, v in (stream.get("tags") or {}).items()}
        lang = tags.get("language", "").strip().lower()
        title = tags.get("title", "").lower()
        if lang in _JA_LANG_TAGS or "japanese" in title or "日本語" in title:
            return ("-map", f"0:{int(stream['index'])}")
    return ()


def slice_audio_mp3(
    source_path: Path,
    start: float,
    end: float,
    pad_ms: int = 150,
) -> tuple[bytes, float, bool]:
    """Slice padded sentence audio from source media as MP3 bytes via ffmpeg, checking for silence."""
    slice_start = max(0.0, start - pad_ms / 1000.0)
    slice_duration = min(20.0, max(0.3, (end + pad_ms / 1000.0) - slice_start))

    try:
        stream_map = _japanese_audio_stream_map(
            str(source_path), source_path.stat().st_mtime_ns
        )
    except OSError:
        stream_map = ()

    pcm_cmd = [
        "ffmpeg",
        "-nostdin",
        "-y",
        "-ss",
        f"{slice_start:.3f}",
        "-i",
        str(source_path),
        *stream_map,
        "-t",
        f"{slice_duration:.3f}",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-f",
        "s16le",
        "pipe:1",
    ]
    pcm_res = subprocess.run(
        pcm_cmd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=False,
    )
    if pcm_res.returncode != 0 or not pcm_res.stdout:
        return b"", round(slice_duration, 3), False

    if not is_pcm_s16le_audible(pcm_res.stdout):
        return b"", round(slice_duration, 3), False

    mp3_bytes = _encode_pcm_s16le_to_mp3(pcm_res.stdout, sample_rate=24000)
    return mp3_bytes, round(slice_duration, 3), True


def transcode_wav_to_mp3_if_audible(wav_bytes: bytes) -> tuple[bytes, float] | None:
    """Decode WAV bytes, reject silent/empty buffers, and encode to 96kbps MP3."""
    if not wav_bytes or len(wav_bytes) < 64:
        return None

    pcm_cmd = [
        "ffmpeg",
        "-nostdin",
        "-y",
        "-i",
        "pipe:0",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-f",
        "s16le",
        "pipe:1",
    ]
    pcm_res = subprocess.run(
        pcm_cmd,
        input=wav_bytes,
        capture_output=True,
        check=False,
    )
    if pcm_res.returncode != 0 or not pcm_res.stdout:
        return None

    if not is_pcm_s16le_audible(pcm_res.stdout):
        return None

    duration_sec = round(len(pcm_res.stdout) / (24000.0 * 2.0), 3)
    mp3_bytes = _encode_pcm_s16le_to_mp3(pcm_res.stdout, sample_rate=24000)
    return mp3_bytes, duration_sec


_LP101_MISSING_MD5 = "7e2c2f954ef6051373ba916f000168dc"
_LP101_MISSING_LEN = 52288
_JA_CHAR_BOUNDARY_RE = re.compile(r"([\u3040-\u30ff\u3400-\u9fff])[ \t\r\n　]+([\u3040-\u30ff\u3400-\u9fff])")
_SPEAKER_TAG_RE = re.compile(r"^[\s　]*[（(][^）)]{1,20}[）)]")
_QUOTE_DECOR_RE = re.compile(r"[“”\"「」『』♪]")


def _is_valid_mp3_bytes(data: bytes) -> bool:
    if len(data) < 256:
        return False
    if data.startswith(b"ID3"):
        return True
    return data[0] == 0xFF and (data[1] & 0xE0) == 0xE0


def clean_japanese_text_for_tts(text: str) -> str:
    """Normalize Japanese subtitle text into natural clauses for TTS synthesis."""
    cleaned = _SPEAKER_TAG_RE.sub("", text or "")
    cleaned = _QUOTE_DECOR_RE.sub("", cleaned)
    # Apply twice to catch overlapping pairs
    cleaned = _JA_CHAR_BOUNDARY_RE.sub(r"\1、\2", cleaned)
    cleaned = _JA_CHAR_BOUNDARY_RE.sub(r"\1、\2", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _split_tts_chunks(text: str, max_len: int = 160) -> list[str]:
    if len(text) <= max_len:
        return [text]
    chunks: list[str] = []
    remaining = text
    while len(remaining) > max_len:
        window = remaining[:max_len]
        split_idx = -1
        for sep in ("。", "！", "？", "、", ",", " "):
            idx = window.rfind(sep)
            if idx >= 20:
                split_idx = idx + 1
                break
        if split_idx == -1:
            split_idx = max_len
        chunks.append(remaining[:split_idx].strip())
        remaining = remaining[split_idx:].strip()
    if remaining:
        chunks.append(remaining)
    return [c for c in chunks if c]


def get_or_fetch_tts_audio(text: str, cache_dir: Path) -> bytes:
    """Fallback Google Translate Japanese TTS fetch (blocking, uncached in neural slot)."""
    cleaned = clean_japanese_text_for_tts(text) or text.strip()
    if not cleaned:
        raise ValueError("Cannot synthesize empty text.")

    chunks = _split_tts_chunks(cleaned, max_len=160)
    parts: list[bytes] = []
    for chunk in chunks:
        params = urllib.parse.urlencode(
            {"client": "gtx", "ie": "UTF-8", "tl": "ja", "q": chunk}
        )
        url = f"https://translate.googleapis.com/translate_tts?{params}"
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                ),
                "Referer": "https://translate.google.com/",
            },
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = resp.read()
        if not _is_valid_mp3_bytes(data):
            raise RuntimeError("TTS endpoint did not return valid MP3 audio.")
        parts.append(data)

    return b"".join(parts)


async def get_or_fetch_tts_audio_async(
    text: str,
    cache_dir: Path,
    voice: str = "ja-JP-NanamiNeural",
) -> tuple[bytes, str]:
    """Synthesize natural neural Japanese speech via edge-tts, with disk cache."""
    cleaned = clean_japanese_text_for_tts(text) or text.strip()
    if not cleaned:
        raise ValueError("Cannot synthesize empty text.")

    selected_voice = (voice or "ja-JP-NanamiNeural").strip()
    word_cache_dir = cache_dir / "word_audio"
    word_cache_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha1(f"{selected_voice}|{cleaned}".encode("utf-8")).hexdigest()[:20]
    cache_path = word_cache_dir / f"tts_neural_{digest}.mp3"
    if cache_path.exists() and cache_path.stat().st_size > 256:
        return cache_path.read_bytes(), f"edge-tts:{selected_voice}:cache"

    try:
        communicate = edge_tts.Communicate(cleaned, voice=selected_voice)
        buf = bytearray()
        async for chunk in communicate.stream():
            if chunk.get("type") == "audio":
                buf.extend(chunk["data"])
        audio_bytes = bytes(buf)
        if _is_valid_mp3_bytes(audio_bytes):
            cache_path.write_bytes(audio_bytes)
            return audio_bytes, f"edge-tts:{selected_voice}"
    except Exception:
        pass

    fallback_bytes = await asyncio.to_thread(get_or_fetch_tts_audio, cleaned, cache_dir)
    return fallback_bytes, "google-tts-fallback"


def _fetch_lp101_word_audio(kanji: str, kana: str, cache_dir: Path) -> tuple[bytes, str] | None:
    clean_kanji = kanji.strip()
    clean_kana = kana.strip()
    cache_key = f"{clean_kanji}|{clean_kana}"

    word_cache_dir = cache_dir / "word_audio"
    word_cache_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha1(cache_key.encode("utf-8")).hexdigest()[:20]
    cache_path = word_cache_dir / f"word_{digest}.mp3"
    if cache_path.exists() and cache_path.stat().st_size > 1000:
        return cache_path.read_bytes(), "cache"

    if clean_kanji and clean_kana and clean_kanji != clean_kana:
        query = {"kanji": clean_kanji, "kana": clean_kana}
    else:
        query = {"kana": clean_kana or clean_kanji}

    try:
        url = (
            "https://assets.languagepod101.com/dictionary/japanese/audiomp3.php?"
            + urllib.parse.urlencode(query)
        )
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = resp.read()
        if (
            len(data) > 1000
            and len(data) != _LP101_MISSING_LEN
            and hashlib.md5(data).hexdigest() != _LP101_MISSING_MD5
            and _is_valid_mp3_bytes(data)
        ):
            cache_path.write_bytes(data)
            return data, "languagepod101"
    except Exception:
        pass
    return None


async def get_or_fetch_word_audio_async(
    kanji: str,
    kana: str,
    cache_dir: Path,
    voice: str = "ja-JP-NanamiNeural",
) -> tuple[bytes, str]:
    """Fetch native Japanese word pronunciation MP3 with Neural TTS fallback."""
    lp_res = await asyncio.to_thread(_fetch_lp101_word_audio, kanji, kana, cache_dir)
    if lp_res is not None:
        return lp_res
    fallback_text = kanji.strip() or kana.strip()
    return await get_or_fetch_tts_audio_async(fallback_text, cache_dir, voice)
