import asyncio

from fastapi import APIRouter, HTTPException

from app.config import get_settings
from app.models.schemas import ExplainContextRequest, ExplainContextResponse
from app.services.llm import explain_in_context

router = APIRouter(prefix="/api/explain", tags=["explain"])


@router.post("", response_model=ExplainContextResponse)
async def explain_context(
    request: ExplainContextRequest,
) -> ExplainContextResponse:
    """Explain a Japanese word/phrase in the context of surrounding lines."""
    settings = get_settings()
    try:
        return await asyncio.to_thread(explain_in_context, request, settings)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
