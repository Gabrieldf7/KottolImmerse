import argparse
import os
import queue
import re
import shutil
import tempfile
import threading
import time
from pathlib import Path

from watchdog.events import FileSystemEvent, FileSystemEventHandler
from watchdog.observers import Observer

from app.config import Settings, get_settings
from app.models.schemas import SubtitleResultPayload
from app.services.audio import (
    extract_wav_16k_mono,
    resolve_media_id,
    resolve_whisper_model,
)
from app.services.transcriber import (
    cues_to_srt,
    save_cached_subtitles,
    transcribe_audio_file,
)

SUPPORTED_MEDIA_EXTENSIONS = {
    ".mkv",
    ".mp4",
    ".webm",
    ".mov",
    ".m4v",
    ".avi",
    ".ts",
    ".mp3",
    ".m4a",
    ".wav",
    ".flac",
}


_LANG_CODE_RE = re.compile(r"^[a-z]{2,3}$")


def is_supported_media(path: Path) -> bool:
    """Return True if path has a supported video/audio extension."""
    return path.suffix.lower() in SUPPORTED_MEDIA_EXTENSIONS


def subtitle_already_exists(media_path: Path, language: str = "ja") -> bool:
    """Return True if a matching .<lang>.srt or .srt already sits beside the file."""
    return (
        media_path.with_suffix(f".{language}.srt").is_file()
        or media_path.with_suffix(".srt").is_file()
    )


def wait_for_file_ready(
    path: Path,
    settle_seconds: float = 2.0,
    max_wait: float = 300.0,
) -> bool:
    """Wait until file exists, is non-empty, and stops growing for settle_seconds."""
    deadline = time.monotonic() + max_wait
    last_size = -1
    stable_since = time.monotonic()

    while time.monotonic() < deadline:
        if not path.is_file():
            time.sleep(0.25)
            continue
        try:
            current_size = path.stat().st_size
        except OSError:
            time.sleep(0.25)
            continue

        if current_size > 0 and current_size == last_size:
            if time.monotonic() - stable_since >= settle_seconds:
                return True
        else:
            last_size = current_size
            stable_since = time.monotonic()
        time.sleep(0.25)

    return path.is_file() and path.stat().st_size > 0


def process_media_file(
    media_path: Path,
    settings: Settings,
    language: str = "ja",
    overwrite: bool = False,
    settle_seconds: float = 2.0,
) -> Path | None:
    """Extract audio, transcribe on GPU, write <stem>.ja.srt, and cache result."""
    if not is_supported_media(media_path):
        return None

    if not overwrite and subtitle_already_exists(media_path, language):
        print(f"[skip] Subtitle already exists for {media_path.name}", flush=True)
        return None

    if not wait_for_file_ready(media_path, settle_seconds=settle_seconds):
        print(f"[warn] Timed out waiting for file to settle: {media_path}", flush=True)
        return None

    if not _LANG_CODE_RE.match(language):
        raise ValueError("Invalid language code; expected 2-3 lowercase ASCII letters (e.g. ja).")

    if not overwrite and subtitle_already_exists(media_path, language):
        return None

    target_srt = media_path.with_suffix(f".{language}.srt")
    tmp_srt = media_path.with_suffix(f".{language}.srt.tmp")
    settings.audio_cache_dir.mkdir(parents=True, exist_ok=True)
    work_dir = Path(tempfile.mkdtemp(dir=settings.audio_cache_dir, prefix="koto_watch_"))

    print(f"[start] Processing {media_path.name}...", flush=True)
    try:
        resolved_model_id, short_label, reason = resolve_whisper_model(
            "auto",
            settings.whisper_model,
            None,
            str(media_path),
            settings.audio_cache_dir,
        )
        print(f"[model] Selected {short_label} ({reason})", flush=True)

        wav_path = work_dir / "audio_16k.wav"
        duration_seconds = extract_wav_16k_mono(media_path, wav_path)

        cues = transcribe_audio_file(
            wav_path=wav_path,
            duration_seconds=duration_seconds,
            settings=settings,
            language=language,
            model_override=resolved_model_id,
        )
        srt_text = cues_to_srt(cues)

        tmp_srt.write_text(srt_text, encoding="utf-8")
        os.replace(tmp_srt, target_srt)

        media_id = resolve_media_id(None, str(media_path))
        payload = SubtitleResultPayload(
            media_id=media_id,
            source=str(media_path),
            cached=False,
            model=resolved_model_id,
            duration_seconds=duration_seconds,
            srt=srt_text,
            cues=cues,
        )
        save_cached_subtitles(settings.cache_dir, payload)
        print(
            f"[done] Wrote {target_srt.name} ({len(cues)} cues, {duration_seconds:.1f}s)",
            flush=True,
        )
        return target_srt
    except Exception as exc:
        print(f"[error] Failed {media_path.name}: {exc}", flush=True)
        if tmp_srt.exists():
            tmp_srt.unlink(missing_ok=True)
        return None
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


class MediaDropHandler(FileSystemEventHandler):
    """Queue newly created or moved media files for sequential GPU transcription."""

    def __init__(self, job_queue: queue.Queue[Path | None]) -> None:
        super().__init__()
        self._queue = job_queue
        self._lock = threading.Lock()
        self._queued: set[str] = set()

    def enqueue(self, path: Path) -> None:
        if not is_supported_media(path):
            return
        key = str(path.resolve()).lower()
        with self._lock:
            if key in self._queued:
                return
            self._queued.add(key)
        self._queue.put(path)

    def mark_done(self, path: Path) -> None:
        key = str(path.resolve()).lower()
        with self._lock:
            self._queued.discard(key)

    def on_created(self, event: FileSystemEvent) -> None:
        if not event.is_directory:
            self.enqueue(Path(os.fsdecode(event.src_path)))

    def on_moved(self, event: FileSystemEvent) -> None:
        if not event.is_directory and getattr(event, "dest_path", None):
            self.enqueue(Path(os.fsdecode(event.dest_path)))


def watch_folder(
    folder: Path,
    recursive: bool = False,
    language: str = "ja",
    overwrite: bool = False,
    scan_existing: bool = False,
    settle_seconds: float = 2.0,
    stop_event: threading.Event | None = None,
) -> None:
    """Watch a folder for new media files and generate .ja.srt sequentially."""
    if not _LANG_CODE_RE.match(language):
        raise ValueError("Invalid language code; expected 2-3 lowercase ASCII letters (e.g. ja).")

    target = folder.expanduser().resolve()
    if not target.is_dir():
        raise NotADirectoryError(f"Watch folder does not exist: {target}")

    settings = get_settings()
    settings.cache_dir.mkdir(parents=True, exist_ok=True)
    if settings.hf_home:
        hf_dir = Path(settings.hf_home).expanduser()
        hf_dir.mkdir(parents=True, exist_ok=True)
        os.environ["HF_HOME"] = str(hf_dir)

    job_queue: queue.Queue[Path | None] = queue.Queue()
    handler = MediaDropHandler(job_queue)

    if scan_existing:
        pattern = "**/*" if recursive else "*"
        for candidate in sorted(target.glob(pattern)):
            if candidate.is_file() and is_supported_media(candidate):
                handler.enqueue(candidate)

    observer = Observer()
    observer.schedule(handler, str(target), recursive=recursive)
    observer.start()
    print(
        f"Watching {target} (recursive={recursive}, language={language}, model={settings.whisper_model})",
        flush=True,
    )

    try:
        while stop_event is None or not stop_event.is_set():
            try:
                item = job_queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if item is None:
                break
            try:
                process_media_file(
                    item,
                    settings=settings,
                    language=language,
                    overwrite=overwrite,
                    settle_seconds=settle_seconds,
                )
            finally:
                handler.mark_done(item)
                job_queue.task_done()
    except KeyboardInterrupt:
        print("\nStopping folder watcher...", flush=True)
    finally:
        observer.stop()
        observer.join(timeout=5)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Watch a folder and auto-generate Japanese .srt files on RTX GPU."
    )
    parser.add_argument("folder", type=Path, help="Directory to watch for video/audio files")
    parser.add_argument("-r", "--recursive", action="store_true", help="Watch subdirectories recursively")
    parser.add_argument("-l", "--language", default="ja", help="Whisper language code (default: ja)")
    parser.add_argument("--scan-existing", action="store_true", help="Process existing files without subtitles on startup")
    parser.add_argument("--overwrite", action="store_true", help="Overwrite existing .srt files")
    parser.add_argument("--settle-seconds", type=float, default=2.0, help="Wait seconds after last file write (default: 2.0)")
    args = parser.parse_args()

    watch_folder(
        folder=args.folder,
        recursive=args.recursive,
        language=args.language,
        overwrite=args.overwrite,
        scan_existing=args.scan_existing,
        settle_seconds=args.settle_seconds,
    )


if __name__ == "__main__":
    main()
