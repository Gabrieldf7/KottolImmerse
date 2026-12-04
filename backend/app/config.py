import os
from functools import lru_cache
from pathlib import Path
from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_BACKEND_DIR = Path(__file__).resolve().parents[1]


class Settings(BaseSettings):
    """Typed application settings loaded from backend/.env."""

    model_config = SettingsConfigDict(
        env_file=str(_BACKEND_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    host: str = "127.0.0.1"
    port: int = 8000

    whisper_model: str = "auto"
    whisper_device: str = "cuda"
    whisper_compute_type: str = "int8_float16"
    whisper_vad_filter: bool = True
    unload_model_after_job: bool = True

    llm_provider: str = "gemini"
    llm_base_url: str = "https://generativelanguage.googleapis.com/v1beta/openai/"
    llm_api_key: str = ""
    llm_model: str = "gemini-3.5-flash-lite"

    tts_voice: str = "ja-JP-NanamiNeural"

    ankiconnect_url: str = "http://127.0.0.1:8765"
    cache_dir: Path = Path("./data/cache")
    audio_cache_dir: Path = Path("./data/cache/audio")
    dict_dir: Path = Path("./data/dicts")
    hf_home: str = ""

    @model_validator(mode="after")
    def _resolve_relative_paths(self) -> "Settings":
        for attr in ("cache_dir", "audio_cache_dir", "dict_dir"):
            val = getattr(self, attr)
            expanded = val.expanduser()
            if not expanded.is_absolute():
                setattr(self, attr, (_BACKEND_DIR / expanded).resolve())
            else:
                setattr(self, attr, expanded)
        return self


@lru_cache
def get_settings() -> Settings:
    """Return cached application settings instance and configure HF cache paths."""
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    settings = Settings()
    if settings.hf_home:
        hf_dir = Path(settings.hf_home).expanduser()
        hf_dir.mkdir(parents=True, exist_ok=True)
        os.environ["HF_HOME"] = str(hf_dir)
        os.environ["HF_HUB_CACHE"] = str(hf_dir / "hub")
    return settings
