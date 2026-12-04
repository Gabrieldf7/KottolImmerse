import gc
import json
import os
import tempfile
import threading
import time
import wave
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from app.config import Settings
from app.models.schemas import SubtitleCueModel, SubtitleResultPayload
from app.services.cuda_env import configure_cuda_dll_paths
from app.services.tokenizer import get_tokenizer_service

_SENTENCE_END_CHARS = ("。", "！", "？", "!", "?", "…")
_CLAUSE_BREAK_CHARS = ("、", ",")
_CLOSING_OR_CLAUSE_PUNCT = set("。、．，！？!?…」』）】〉》〕.,)・〜ー")
_OPENING_BRACKET_CHARS = set("「『（【〈《〔(")
_BOUND_FOLLOWER_POS = {"助詞", "助動詞", "接尾辞"}
_TE_CONNECTORS = {"て", "で", "ちゃ", "じゃ"}
_POLITE_ENDINGS = {"です", "ます", "でした", "ました", "ません", "でしょう"}
_PREDICATE_POS = {"動詞", "形容詞", "形状詞"}
_PREDICATE_AUX_LEMMAS = {
    "だ",
    "です",
    "ます",
    "た",
    "ない",
    "ぬ",
    "ん",
    "たい",
    "らしい",
    "よう",
    "まい",
    "れる",
    "られる",
    "せる",
    "させる",
}
_CONTINUATION_PREFIXES = (
    "みたい",
    "とか",
    "って",
    "よう",
    "らし",
    "けど",
    "けれど",
    "から",
    "ので",
    "のに",
)
_MODEL_ALLOW_PATTERNS = ["*.json", "*.txt", "*.bin", "*.model"]


def _load_wav_16k_float32(wav_path: Path) -> np.ndarray:
    """Load 16 kHz mono PCM16 WAV into a normalized float32 numpy array."""
    with wave.open(str(wav_path), "rb") as wf:
        raw_frames = wf.readframes(wf.getnframes())
    if not raw_frames:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(raw_frames, dtype=np.int16).astype(np.float32) / 32768.0


def format_srt_timestamp(seconds: float) -> str:
    """Format seconds into standard SRT timestamp HH:MM:SS,mmm."""
    clamped_ms = max(0, round(seconds * 1000))
    ms = clamped_ms % 1000
    total_sec = clamped_ms // 1000
    sec = total_sec % 60
    total_min = total_sec // 60
    minute = total_min % 60
    hours = total_min // 60
    return f"{hours:02d}:{minute:02d}:{sec:02d},{ms:03d}"


def cues_to_srt(cues: list[SubtitleCueModel]) -> str:
    """Serialize subtitle cues into UTF-8 SRT text."""
    blocks = []
    for idx, cue in enumerate(cues, start=1):
        start_ts = format_srt_timestamp(cue.start)
        end_ts = format_srt_timestamp(max(cue.end, cue.start + 0.05))
        blocks.append(f"{idx}\n{start_ts} --> {end_ts}\n{cue.text}")
    return ("\n\n".join(blocks) + "\n") if blocks else ""


def get_cache_paths(cache_dir: Path, media_id: str) -> tuple[Path, Path]:
    """Return (srt_path, json_path) for a given media_id."""
    entry_dir = cache_dir / media_id
    return entry_dir / "subtitles.srt", entry_dir / "subtitles.json"


def load_cached_subtitles(
    cache_dir: Path, media_id: str
) -> SubtitleResultPayload | None:
    """Load cached subtitles if both JSON and SRT exist and are valid."""
    srt_path, json_path = get_cache_paths(cache_dir, media_id)
    if not (srt_path.is_file() and json_path.is_file()):
        return None
    try:
        raw = json.loads(json_path.read_text(encoding="utf-8"))
        payload = SubtitleResultPayload.model_validate(raw)
        return payload.model_copy(update={"cached": True})
    except Exception:
        return None


def save_cached_subtitles(
    cache_dir: Path, payload: SubtitleResultPayload
) -> None:
    """Atomically write SRT and JSON subtitle cache files."""
    srt_path, json_path = get_cache_paths(cache_dir, payload.media_id)
    srt_path.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.NamedTemporaryFile(
        dir=srt_path.parent,
        prefix=".srt_",
        suffix=".tmp",
        mode="w",
        encoding="utf-8",
        delete=False,
    ) as tmp_srt_fh:
        tmp_srt_fh.write(payload.srt)
        tmp_srt_path = Path(tmp_srt_fh.name)
    os.replace(tmp_srt_path, srt_path)

    serialized = json.dumps(
        payload.model_dump(mode="json"),
        ensure_ascii=False,
        indent=2,
    )
    with tempfile.NamedTemporaryFile(
        dir=json_path.parent,
        prefix=".json_",
        suffix=".tmp",
        mode="w",
        encoding="utf-8",
        delete=False,
    ) as tmp_json_fh:
        tmp_json_fh.write(serialized)
        tmp_json_path = Path(tmp_json_fh.name)
    os.replace(tmp_json_path, json_path)


def _extract_cues(result: object, duration_seconds: float) -> list[SubtitleCueModel]:
    """Normalize stable-ts WhisperResult segments into clean SubtitleCueModel items."""
    segments = getattr(result, "segments", []) or []
    cues: list[SubtitleCueModel] = []
    max_end = duration_seconds if duration_seconds > 0 else float("inf")

    for seg in segments:
        text = str(getattr(seg, "text", "") or "").strip()
        if not text:
            continue

        start = max(0.0, float(getattr(seg, "start", 0.0)))
        end = min(max_end, float(getattr(seg, "end", start + 0.5)))
        if end <= start:
            end = start + 0.2

        cues.append(
            SubtitleCueModel(
                id=f"cue-{len(cues) + 1}",
                start=round(start, 3),
                end=round(end, 3),
                text=text,
            )
        )

    return cues


def _resolve_or_download_model_dir(
    repo_or_path: str,
    on_progress: Callable[[str, float, str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> str:
    """Resolve local HuggingFace model directory, streaming download progress if not yet cached."""
    if Path(repo_or_path).exists():
        return repo_or_path

    from huggingface_hub import snapshot_download
    from tqdm.std import tqdm as base_tqdm

    try:
        return snapshot_download(
            repo_id=repo_or_path,
            allow_patterns=_MODEL_ALLOW_PATTERNS,
            local_files_only=True,
        )
    except Exception:
        pass

    short_name = repo_or_path.split("/")[-1]
    if on_progress:
        on_progress(
            "loading_model",
            37.0,
            f"Downloading {short_name} (first run)...",
        )

    progress_lock = threading.Lock()
    last_emit = [0.0]

    class _ProgressTqdm(base_tqdm):
        def update(self, n: float = 1) -> bool | None:
            if cancel_event and cancel_event.is_set():
                raise InterruptedError("Model download cancelled.")
            res = super().update(n)
            if (
                on_progress
                and getattr(self, "unit", "") == "B"
                and self.total
                and self.total >= 5_000_000
            ):
                now = time.monotonic()
                with progress_lock:
                    if now - last_emit[0] >= 0.4 or self.n >= self.total:
                        last_emit[0] = now
                        ratio = min(max(float(self.n) / float(self.total), 0.0), 1.0)
                        done_mb = int(self.n / (1024 * 1024))
                        total_mb = max(1, int(self.total / (1024 * 1024)))
                        on_progress(
                            "loading_model",
                            round(37.0 + ratio * 6.0, 1),
                            f"Downloading {short_name} ({done_mb}/{total_mb} MB)...",
                        )
            return res

    return snapshot_download(
        repo_id=repo_or_path,
        allow_patterns=_MODEL_ALLOW_PATTERNS,
        tqdm_class=_ProgressTqdm,
    )


@dataclass(slots=True)
class _TimedMorpheme:
    surface: str
    lemma: str
    pos0: str
    pos1: str
    conj_type: str
    conj_form: str
    start: float
    end: float
    gap_before: float


@dataclass(slots=True)
class _BunsetsuUnit:
    text: str
    start: float
    end: float
    gap_before: float
    ends_sentence: bool
    ends_clause: bool
    ends_spoken_sentence: bool
    starts_interjection: bool


def _should_attach_to_prev(prev_m: _TimedMorpheme, cur_m: _TimedMorpheme) -> bool:
    """Keep bound grammatical units and multi-morpheme words together in one bunsetsu."""
    if cur_m.pos0 in _BOUND_FOLLOWER_POS:
        return True
    if cur_m.pos0 == "補助記号" and any(ch in _CLOSING_OR_CLAUSE_PUNCT for ch in cur_m.surface):
        return True
    if (
        cur_m.pos0 == "動詞"
        and cur_m.pos1 == "非自立可能"
        and (
            prev_m.surface in _TE_CONNECTORS
            or (prev_m.pos0 == "名詞" and cur_m.lemma == "する")
        )
    ):
        return True
    if prev_m.pos0 == "接頭辞" or prev_m.surface in _OPENING_BRACKET_CHARS:
        return True
    return False


def _make_bunsetsu_unit(group: list[_TimedMorpheme]) -> _BunsetsuUnit:
    text = "".join(m.surface for m in group)
    trimmed = text.rstrip()
    ends_sentence = trimmed.endswith(_SENTENCE_END_CHARS)
    ends_clause = trimmed.endswith(_CLAUSE_BREAK_CHARS)

    has_predicate = any(
        m.pos0 in _PREDICATE_POS
        or (
            m.pos0 == "助動詞"
            and (m.lemma in _PREDICATE_AUX_LEMMAS or m.surface in _POLITE_ENDINGS)
        )
        for m in group
    )

    ends_spoken_sentence = False
    for m in reversed(group):
        if m.pos0 in {"補助記号", "空白"}:
            continue
        if m.pos0 == "助動詞" and (
            m.surface in _POLITE_ENDINGS or m.lemma in _POLITE_ENDINGS
        ):
            ends_spoken_sentence = True
        elif m.pos0 == "助詞" and m.pos1 == "終助詞" and has_predicate:
            ends_spoken_sentence = True
        break

    starts_interjection = group[0].pos0 == "感動詞"
    return _BunsetsuUnit(
        text=text,
        start=group[0].start,
        end=group[-1].end,
        gap_before=group[0].gap_before,
        ends_sentence=ends_sentence,
        ends_clause=ends_clause,
        ends_spoken_sentence=ends_spoken_sentence,
        starts_interjection=starts_interjection,
    )


def _group_segment_into_bunsetsu(words: list[object]) -> list[_BunsetsuUnit]:
    """Align Whisper subword pieces with Sudachi morphemes and group into bunsetsu units."""
    pieces: list[str] = []
    char_start: list[float] = []
    char_end: list[float] = []
    gap_before: list[float] = []
    prev_w_end: float | None = None

    for w in words:
        raw_piece = str(getattr(w, "word", "") or "")
        if not raw_piece.strip():
            continue
        piece = raw_piece if pieces else raw_piece.lstrip()
        if not piece:
            continue

        w_start = max(0.0, float(getattr(w, "start", 0.0)))
        w_end = max(w_start, float(getattr(w, "end", w_start + 0.1)))
        raw_gap = max(0.0, w_start - prev_w_end) if prev_w_end is not None else None
        if raw_gap is None or raw_gap >= 0.35:
            clean_len = max(1, len(piece.strip()))
            max_lead_dur = max(0.55, clean_len * 0.28)
            if (w_end - w_start) > max_lead_dur:
                floor_start = prev_w_end if prev_w_end is not None else 0.0
                w_start = max(floor_start, w_end - max_lead_dur)
        gap = max(0.0, w_start - prev_w_end) if prev_w_end is not None else 0.0
        prev_w_end = w_end

        piece_len = len(piece)
        span = w_end - w_start
        pieces.append(piece)
        for idx in range(piece_len):
            char_start.append(w_start + span * (idx / piece_len))
            char_end.append(w_start + span * ((idx + 1) / piece_len))
            gap_before.append(gap if idx == 0 else 0.0)

    seg_text = "".join(pieces)
    if not seg_text or not char_start:
        return []

    try:
        raw_morphemes = get_tokenizer_service().tokenize_morphemes(seg_text)
    except Exception:
        raw_morphemes = ()

    timed_morphemes: list[_TimedMorpheme] = []
    if raw_morphemes:
        cursor = 0
        total_len = len(seg_text)
        for m in raw_morphemes:
            surf = m.surface()
            if not surf:
                continue
            m_len = len(surf)
            if cursor + m_len <= total_len and seg_text[cursor : cursor + m_len] == surf:
                s_idx = cursor
                e_idx = cursor + m_len
                cursor = e_idx
            else:
                found = seg_text.find(surf, cursor)
                if found != -1:
                    s_idx = found
                    e_idx = found + m_len
                    cursor = e_idx
                else:
                    s_idx = min(cursor, total_len - 1)
                    e_idx = min(total_len, s_idx + max(1, m_len))
                    cursor = e_idx

            if e_idx <= s_idx:
                continue

            pos_tuple = m.part_of_speech()
            pos0 = pos_tuple[0] if len(pos_tuple) > 0 else ""
            pos1 = pos_tuple[1] if len(pos_tuple) > 1 else ""
            conj_type = pos_tuple[4] if len(pos_tuple) > 4 else ""
            conj_form = pos_tuple[5] if len(pos_tuple) > 5 else ""
            timed_morphemes.append(
                _TimedMorpheme(
                    surface=surf,
                    lemma=m.dictionary_form(),
                    pos0=pos0,
                    pos1=pos1,
                    conj_type=conj_type,
                    conj_form=conj_form,
                    start=char_start[s_idx],
                    end=char_end[e_idx - 1],
                    gap_before=gap_before[s_idx],
                )
            )

    if not timed_morphemes:
        # Fallback: wrap raw word pieces directly if Sudachi is unavailable
        units: list[_BunsetsuUnit] = []
        idx_cursor = 0
        for piece in pieces:
            p_len = len(piece)
            s_idx = idx_cursor
            e_idx = idx_cursor + p_len
            idx_cursor = e_idx
            trimmed = piece.rstrip()
            units.append(
                _BunsetsuUnit(
                    text=piece,
                    start=char_start[s_idx],
                    end=char_end[e_idx - 1],
                    gap_before=gap_before[s_idx],
                    ends_sentence=trimmed.endswith(_SENTENCE_END_CHARS),
                    ends_clause=trimmed.endswith(_CLAUSE_BREAK_CHARS),
                    ends_spoken_sentence=False,
                    starts_interjection=False,
                )
            )
        return units

    bunsetsu_units: list[_BunsetsuUnit] = []
    cur_group: list[_TimedMorpheme] = []
    for tm in timed_morphemes:
        if not cur_group or _should_attach_to_prev(cur_group[-1], tm):
            cur_group.append(tm)
        else:
            bunsetsu_units.append(_make_bunsetsu_unit(cur_group))
            cur_group = [tm]
    if cur_group:
        bunsetsu_units.append(_make_bunsetsu_unit(cur_group))

    return bunsetsu_units


def _words_to_cues(
    segments: list[object],
    duration_seconds: float,
) -> list[SubtitleCueModel]:
    """Split word-timestamped Whisper segments into natural Japanese subtitle cues."""
    cues: list[SubtitleCueModel] = []
    max_end = duration_seconds if duration_seconds > 0 else float("inf")

    def append_cue(start: float, end: float, text: str) -> None:
        clean = text.strip()
        if not clean or all(
            ch in _CLOSING_OR_CLAUSE_PUNCT or ch.isspace() for ch in clean
        ):
            return
        s = max(0.0, start)
        e = min(max_end, end)
        if e <= s:
            e = min(max_end, s + 0.2) if max_end != float("inf") else s + 0.2
        cues.append(
            SubtitleCueModel(
                id=f"cue-{len(cues) + 1}",
                start=round(s, 3),
                end=round(e, 3),
                text=clean,
            )
        )

    for seg in segments:
        words = getattr(seg, "words", None) or []
        if not words:
            append_cue(
                float(getattr(seg, "start", 0.0)),
                float(getattr(seg, "end", 0.0)),
                str(getattr(seg, "text", "") or ""),
            )
            continue

        bunsetsu_list = _group_segment_into_bunsetsu(words)
        if not bunsetsu_list:
            continue

        buf: list[_BunsetsuUnit] = []
        buf_text = ""

        def flush_buf() -> None:
            nonlocal buf, buf_text
            if not buf:
                return
            append_cue(buf[0].start, buf[-1].end, buf_text)
            buf = []
            buf_text = ""

        for idx, b in enumerate(bunsetsu_list):
            next_b = bunsetsu_list[idx + 1] if idx + 1 < len(bunsetsu_list) else None
            next_text = next_b.text.lstrip() if next_b is not None else ""
            next_is_tight_continuation = (
                next_b is not None
                and next_b.gap_before < 0.20
                and (
                    next_text.startswith(_CONTINUATION_PREFIXES)
                    or next_text in {"と", "が", "し", "な", "ね", "よ", "よね"}
                )
            )
            if buf:
                buf_start = buf[0].start
                buf_len = len(buf_text)
                if (
                    b.gap_before >= 0.30
                    or (b.gap_before >= 0.18 and buf_len >= 10)
                    or (b.starts_interjection and buf_len >= 8)
                    or (buf_len >= 10 and (buf_len + len(b.text) > 26))
                    or ((b.end - buf_start) >= 6.0 and buf_len >= 6)
                ):
                    flush_buf()

            if not buf:
                buf = [b]
                buf_text = b.text.lstrip()
            else:
                buf.append(b)
                buf_text += b.text

            trimmed_len = len(buf_text.rstrip())
            has_lexical = any(
                ch not in _CLOSING_OR_CLAUSE_PUNCT and not ch.isspace()
                for ch in buf_text
            )
            buf_start = buf[0].start
            if (
                (b.ends_sentence and has_lexical)
                or (
                    b.ends_spoken_sentence
                    and has_lexical
                    and trimmed_len >= 8
                    and not next_is_tight_continuation
                )
                or (
                    b.ends_clause
                    and has_lexical
                    and trimmed_len >= 14
                    and not next_is_tight_continuation
                )
                or trimmed_len >= 26
                or (b.end - buf_start) >= 5.5
            ):
                flush_buf()

        flush_buf()

    return cues


def transcribe_audio_file(
    wav_path: Path,
    duration_seconds: float,
    settings: Settings,
    language: str = "ja",
    on_progress: Callable[[str, float, str], None] | None = None,
    model_override: str | None = None,
    cancel_event: threading.Event | None = None,
) -> list[SubtitleCueModel]:
    """Run GPU-accelerated faster-whisper transcription and release VRAM."""
    configure_cuda_dll_paths()
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

    if settings.hf_home:
        hf_dir = Path(settings.hf_home).expanduser()
        hf_dir.mkdir(parents=True, exist_ok=True)
        os.environ["HF_HOME"] = str(hf_dir)
        os.environ["HF_HUB_CACHE"] = str(hf_dir / "hub")

    import ctranslate2

    target_model = (model_override or settings.whisper_model).strip()
    if not target_model or target_model == "auto":
        target_model = "Systran/faster-whisper-large-v3"
    short_name = target_model.split("/")[-1]

    device = settings.whisper_device
    compute_type = settings.whisper_compute_type
    if device == "cuda" and ctranslate2.get_cuda_device_count() == 0:
        device = "cpu"
        compute_type = "int8"

    if cancel_event and cancel_event.is_set():
        raise InterruptedError("Transcription cancelled.")

    local_model_dir = _resolve_or_download_model_dir(
        target_model,
        on_progress=on_progress,
        cancel_event=cancel_event,
    )

    if cancel_event and cancel_event.is_set():
        raise InterruptedError("Transcription cancelled.")

    if on_progress:
        on_progress(
            "loading_model",
            44.0,
            f"Loading {short_name} on {device.upper()}...",
        )

    audio_samples = _load_wav_16k_float32(wav_path)
    model_id_lower = target_model.lower()
    # Distilled 2-layer decoder models (kotoba-whisper, distil-whisper, anime-whisper)
    # do not support 32-layer DTW alignment_heads cleanly for word timestamps.
    is_distilled_2layer = any(
        k in model_id_lower for k in ("kotoba", "distil", "anime-whisper")
    )
    supports_word_ts = not is_distilled_2layer

    vad_params = {
        "threshold": 0.30,
        "min_speech_duration_ms": 150,
        "min_silence_duration_ms": 450,
        "speech_pad_ms": 250,
    }

    model = None
    batched = None

    try:
        if supports_word_ts:
            from faster_whisper import BatchedInferencePipeline, WhisperModel

            model = WhisperModel(
                local_model_dir,
                device=device,
                compute_type=compute_type,
                local_files_only=True,
            )
            batched = BatchedInferencePipeline(model=model)

            if on_progress:
                on_progress("transcribing", 45.0, "Transcribing Japanese audio...")

            segments_iter, _info = batched.transcribe(
                audio_samples,
                language=language,
                batch_size=8,
                beam_size=5,
                word_timestamps=True,
                condition_on_previous_text=False,
                initial_prompt="こんにちは。今日もよろしくお願いします！",
                repetition_penalty=1.05,
                vad_filter=settings.whisper_vad_filter,
                vad_parameters=vad_params,
            )

            collected_segments: list[object] = []
            last_pct_emit = 0.0
            for seg in segments_iter:
                if cancel_event and cancel_event.is_set():
                    raise InterruptedError("Transcription cancelled.")
                collected_segments.append(seg)
                if on_progress and duration_seconds > 0:
                    ratio = min(max(float(seg.end) / float(duration_seconds), 0.0), 1.0)
                    pct = round(45.0 + ratio * 45.0, 1)
                    if pct - last_pct_emit >= 1.0 or ratio >= 0.99:
                        last_pct_emit = pct
                        on_progress(
                            "transcribing",
                            pct,
                            f"Transcribing audio ({int(ratio * 100)}%)...",
                        )

            if on_progress:
                on_progress("aligning", 93.0, "Finalizing subtitle cues...")

            return _words_to_cues(collected_segments, duration_seconds)

        import stable_whisper

        model = stable_whisper.load_faster_whisper(
            local_model_dir,
            device=device,
            compute_type=compute_type,
            local_files_only=True,
        )

        if on_progress:
            on_progress("transcribing", 45.0, "Transcribing Japanese audio...")

        def handle_whisper_progress(seek: float, total: float) -> None:
            if cancel_event and cancel_event.is_set():
                raise InterruptedError("Transcription cancelled.")
            if not on_progress:
                return
            denom = total if total and total > 0 else max(duration_seconds, 1.0)
            ratio = min(max(float(seek) / float(denom), 0.0), 1.0)
            pct = 45.0 + ratio * 45.0
            on_progress(
                "transcribing",
                round(pct, 1),
                f"Transcribing audio ({int(ratio * 100)}%)...",
            )

        common_kwargs: dict[str, object] = {
            "language": language,
            "verbose": None,
            "vad": False,
            "vad_filter": settings.whisper_vad_filter,
            "vad_parameters": vad_params,
            "suppress_silence": True,
            "condition_on_previous_text": False,
            "beam_size": 5,
            "progress_callback": handle_whisper_progress,
        }

        if "anime-whisper" in model_id_lower:
            common_kwargs["repetition_penalty"] = 1.1
            common_kwargs["no_repeat_ngram_size"] = 3

        result = model.transcribe(
            audio_samples,
            word_timestamps=False,
            regroup=False,
            **common_kwargs,
        )

        if on_progress:
            on_progress("aligning", 93.0, "Finalizing subtitle cues...")

        return _extract_cues(result, duration_seconds)
    finally:
        if settings.unload_model_after_job:
            batched = None
            model = None
            gc.collect()
            try:
                import torch

                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:
                pass
