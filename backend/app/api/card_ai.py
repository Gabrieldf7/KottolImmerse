import asyncio

from fastapi import APIRouter, HTTPException

from app.config import get_settings
from app.models.schemas import CardFieldsRequest, CardFieldsResponse
from app.services.llm import generate_card_fields

router = APIRouter(prefix="/api/card-ai", tags=["card-ai"])


@router.post("/generate", response_model=CardFieldsResponse)
async def generate_fields(request: CardFieldsRequest) -> CardFieldsResponse:
    """Generate an example sentence, translation, definition and notes for a bare word."""
    settings = get_settings()
    try:
        return await asyncio.to_thread(generate_card_fields, request, settings)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
