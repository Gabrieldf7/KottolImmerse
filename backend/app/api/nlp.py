from fastapi import APIRouter, Query

from app.models.schemas import (
    DictionaryLookupResponse,
    LemmatizeBatchRequest,
    LemmatizeBatchResponse,
    NlpStatusResponse,
    TokenizeBatchRequest,
    TokenizeBatchResponse,
)
from app.services.dictionary import get_dictionary_service
from app.services.tokenizer import get_tokenizer_service

router = APIRouter(prefix="/api/nlp", tags=["nlp"])


@router.get("/status", response_model=NlpStatusResponse)
def nlp_status() -> NlpStatusResponse:
    """Return local dictionary SQLite readiness and entry counts."""
    status = get_dictionary_service().get_status()
    return NlpStatusResponse(
        ready=bool(status["ready"]),
        jmdict_entries=int(status["jmdict_entries"]),
        pitch_entries=int(status["pitch_entries"]),
        jpdb_entries=int(status["jpdb_entries"]),
    )


@router.post("/tokenize", response_model=TokenizeBatchResponse)
def tokenize_batch(payload: TokenizeBatchRequest) -> TokenizeBatchResponse:
    """Batch-tokenize Japanese subtitle cues with SudachiPy + pitch/frequency."""
    dict_service = get_dictionary_service()
    tokenizer = get_tokenizer_service()
    results = tokenizer.tokenize_cues(payload.cues, dict_service)
    return TokenizeBatchResponse(results=results)


@router.get("/lookup", response_model=DictionaryLookupResponse)
def lookup_word(
    term: str = Query(..., min_length=1, max_length=200),
    reading: str | None = Query(default=None, max_length=200),
    surface: str | None = Query(default=None, max_length=200),
) -> DictionaryLookupResponse:
    """Look up JMdict definitions, Kanjium pitch accent, and JPDB frequency."""
    return get_dictionary_service().lookup(
        term=term,
        reading=reading,
        surface=surface,
    )


@router.post("/lemmatize", response_model=LemmatizeBatchResponse)
def lemmatize_batch(payload: LemmatizeBatchRequest) -> LemmatizeBatchResponse:
    """Batch-normalize Japanese terms into dictionary lemma forms."""
    tokenizer = get_tokenizer_service()
    return LemmatizeBatchResponse(lemmas=tokenizer.lemmatize_terms(payload.terms))
