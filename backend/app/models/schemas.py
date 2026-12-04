from typing import Annotated, Literal
from pydantic import BaseModel, Field, model_validator


class GpuStatus(BaseModel):
    """Lightweight NVIDIA GPU telemetry reported by /health."""

    available: bool
    name: str | None = None
    vram_total_mb: int | None = None
    vram_used_mb: int | None = None


class HealthResponse(BaseModel):
    """Health check payload for extension and diagnostics."""

    status: Literal["ok"]
    service: str
    version: str
    python_version: str
    whisper_model: str
    compute_type: str
    llm_provider: str
    llm_model: str
    gpu: GpuStatus


class SubtitleCueModel(BaseModel):
    """Single timed subtitle cue returned by transcription or cache."""

    id: str
    start: float
    end: float
    text: str


WhisperModelPreference = Literal[
    "auto",
    "large-v3",
    "anime-whisper",
    "large-v3-turbo",
    "kotoba-v2.2",
]


class SubtitleGenerateRequest(BaseModel):
    """Request body for POST /api/subtitles/generate."""

    youtube_url: str | None = Field(default=None, max_length=512)
    file_path: str | None = Field(default=None, max_length=1024)
    language: str = Field(default="ja", pattern=r"^[a-z]{2,3}$")
    model_preference: WhisperModelPreference = "auto"
    force: bool = False

    @model_validator(mode="after")
    def validate_exactly_one_source(self) -> "SubtitleGenerateRequest":
        has_yt = bool(self.youtube_url and self.youtube_url.strip())
        has_file = bool(self.file_path and self.file_path.strip())
        if has_yt == has_file:
            raise ValueError("Provide exactly one of 'youtube_url' or 'file_path'.")
        if has_yt and self.youtube_url:
            self.youtube_url = self.youtube_url.strip()
        if has_file and self.file_path:
            self.file_path = self.file_path.strip()
        return self


class SubtitleResultPayload(BaseModel):
    """Final subtitle generation or cache payload."""

    media_id: str
    source: str
    cached: bool
    model: str
    duration_seconds: float
    srt: str
    cues: list[SubtitleCueModel]


class RubySegmentModel(BaseModel):
    """Kanji/kana ruby segment for furigana rendering."""

    base: str
    ruby: str | None = None


class TokenModel(BaseModel):
    """Morphological token enriched with pitch accent and JPDB frequency."""

    surface: str
    lemma: str
    reading: str
    lemma_reading: str
    pos: str
    is_content: bool
    segments: list[RubySegmentModel]
    pitch: list[int] = []
    frequency: int | None = None
    kana_frequency: int | None = None


class TokenizeCueInput(BaseModel):
    """Single cue text input for batch tokenization."""

    id: str = Field(..., max_length=128)
    text: str = Field(..., max_length=2000)


class TokenizeBatchRequest(BaseModel):
    """Batch tokenization request for subtitle cues."""

    cues: list[TokenizeCueInput] = Field(..., max_length=500)


class TokenizedCueResult(BaseModel):
    """Tokenized output for a single subtitle cue."""

    id: str
    tokens: list[TokenModel]


class TokenizeBatchResponse(BaseModel):
    """Batch tokenization response."""

    results: list[TokenizedCueResult]


class DictionarySenseModel(BaseModel):
    """Single JMdict word sense with parts of speech and English glosses."""

    pos: list[str]
    glosses: list[str]


class DictionaryEntryModel(BaseModel):
    """Structured JMdict entry merged with pitch accent and JPDB frequency."""

    id: int
    kanji: list[str]
    kana: list[str]
    common: bool
    pitch: list[int]
    frequency: int | None = None
    kana_frequency: int | None = None
    senses: list[DictionarySenseModel]


class DictionaryLookupResponse(BaseModel):
    """Dictionary lookup result for a clicked token."""

    query: str
    reading: str | None = None
    pitch: list[int] = []
    frequency: int | None = None
    kana_frequency: int | None = None
    entries: list[DictionaryEntryModel]


class NlpStatusResponse(BaseModel):
    """Dictionary database readiness and entry counts."""

    ready: bool
    jmdict_entries: int
    pitch_entries: int
    jpdb_entries: int


class LemmatizeBatchRequest(BaseModel):
    """Batch request to normalize Anki expressions into dictionary lemmas."""

    terms: list[Annotated[str, Field(max_length=256)]] = Field(..., max_length=2000)


class LemmatizeBatchResponse(BaseModel):
    """Batch response containing normalized dictionary lemmas."""

    lemmas: list[str]


class AudioSliceRequest(BaseModel):
    """Request body for POST /api/media/slice-audio."""

    youtube_url: str | None = Field(default=None, max_length=512)
    file_path: str | None = Field(default=None, max_length=1024)
    start: float = Field(..., ge=0.0, le=86400.0, allow_inf_nan=False)
    end: float = Field(..., gt=0.0, le=86400.0, allow_inf_nan=False)
    pad_ms: int = 500

    @model_validator(mode="after")
    def validate_slice(self) -> "AudioSliceRequest":
        has_yt = bool(self.youtube_url and self.youtube_url.strip())
        has_file = bool(self.file_path and self.file_path.strip())
        if has_yt == has_file:
            raise ValueError("Provide exactly one of 'youtube_url' or 'file_path'.")
        if has_yt and self.youtube_url:
            self.youtube_url = self.youtube_url.strip()
        if has_file and self.file_path:
            self.file_path = self.file_path.strip()
        if self.start < 0:
            raise ValueError("'start' must be >= 0.")
        if self.end <= self.start:
            raise ValueError("'end' must be greater than 'start'.")
        if not (0 <= self.pad_ms <= 3000):
            raise ValueError("'pad_ms' must be between 0 and 3000.")
        return self


class AudioSliceResponse(BaseModel):
    """Sliced MP3 audio payload encoded as base64."""

    media_id: str
    filename: str
    mime_type: str
    audio_base64: str
    duration_seconds: float
    source: str = "video"


class TranscodeAudioRequest(BaseModel):
    """Request body for POST /api/media/transcode-audio."""

    wav_base64: str = Field(..., min_length=64, max_length=12_000_000)


class WordAudioRequest(BaseModel):
    """Request body for POST /api/media/word-audio."""

    kanji: str = Field(default="", max_length=120)
    kana: str = Field(default="", max_length=120)

    @model_validator(mode="after")
    def validate_word_fields(self) -> "WordAudioRequest":
        self.kanji = self.kanji.strip()
        self.kana = self.kana.strip()
        if not self.kanji and not self.kana:
            raise ValueError("Provide at least one of 'kanji' or 'kana'.")
        return self


class TtsAudioRequest(BaseModel):
    """Request body for POST /api/media/tts-audio."""

    text: str = Field(..., min_length=1, max_length=1000)


class GeneratedAudioResponse(BaseModel):
    """Dictionary or TTS MP3 audio payload encoded as base64."""

    filename: str
    mime_type: str
    source: str
    audio_base64: str


class ExplainContextRequest(BaseModel):
    """Contextual explanation request for a target word and surrounding lines."""

    target_word: str = Field(..., min_length=1, max_length=200)
    surface: str | None = Field(default=None, max_length=200)
    reading: str | None = Field(default=None, max_length=200)
    sentence: str = Field(..., min_length=1, max_length=2000)
    prev_lines: list[Annotated[str, Field(max_length=1000)]] = Field(default=[], max_length=5)
    next_lines: list[Annotated[str, Field(max_length=1000)]] = Field(default=[], max_length=5)


class ExplainContextResponse(BaseModel):
    """Contextual LLM explanation response."""

    explanation: str
    model: str
    provider: str


class CardFieldsRequest(BaseModel):
    """AI card-field generation request for a word mined without a usable sentence."""

    target_word: str = Field(..., min_length=1, max_length=200)
    surface: str | None = Field(default=None, max_length=200)
    reading: str | None = Field(default=None, max_length=200)
    meaning_hint: str | None = Field(default=None, max_length=500)
    source_line: str | None = Field(default=None, max_length=1000)
    need_definition: bool = False


class CardFieldsResponse(BaseModel):
    """AI-generated example sentence, translation, definition and usage notes."""

    sentence: str
    word_in_sentence: str
    translation: str
    definition: str
    notes: str
    model: str
    provider: str
