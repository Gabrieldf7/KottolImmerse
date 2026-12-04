import platform
import subprocess
from fastapi import APIRouter

from app.config import get_settings
from app.models.schemas import GpuStatus, HealthResponse

router = APIRouter(tags=["health"])


def _query_gpu_status() -> GpuStatus:
    """Query NVIDIA GPU name and VRAM via nvidia-smi without importing torch."""
    try:
        result = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.used",
                "--format=csv,noheader,nounits",
            ],
            timeout=1.5,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0 or not result.stdout.strip():
            return GpuStatus(available=False)

        first_line = result.stdout.strip().splitlines()[0]
        parts = [part.strip() for part in first_line.split(",")]
        if len(parts) < 3:
            return GpuStatus(available=False)

        return GpuStatus(
            available=True,
            name=parts[0],
            vram_total_mb=int(float(parts[1])),
            vram_used_mb=int(float(parts[2])),
        )
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return GpuStatus(available=False)


@router.get("/health", response_model=HealthResponse)
def health_check() -> HealthResponse:
    """Return backend readiness, model configuration, and GPU VRAM status."""
    settings = get_settings()
    return HealthResponse(
        status="ok",
        service="kotoimmerse-backend",
        version="0.1.0",
        python_version=platform.python_version(),
        whisper_model=settings.whisper_model,
        compute_type=settings.whisper_compute_type,
        llm_provider=settings.llm_provider,
        llm_model=settings.llm_model,
        gpu=_query_gpu_status(),
    )
