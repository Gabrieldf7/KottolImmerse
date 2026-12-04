import json
import re
from urllib.parse import urlparse

import requests

from app.config import Settings
from app.models.schemas import (
    CardFieldsRequest,
    CardFieldsResponse,
    ExplainContextRequest,
    ExplainContextResponse,
)

SYSTEM_PROMPT = (
    "You are a concise Japanese immersion tutor. Explain the target word/expression "
    "as used in the given scene. Keep the answer under 120 words, structured cleanly in "
    "3 short parts:\n"
    "1) **Context meaning & nuance**: What it means in this specific sentence (including tone/register).\n"
    "2) **Grammar / form**: Brief note on conjugation or particle usage if relevant.\n"
    "3) **Natural translation**: One crisp English translation of the target sentence."
)


def build_explain_messages(req: ExplainContextRequest) -> list[dict[str, str]]:
    """Build chat-completions messages for contextual Japanese explanation."""
    prev_lines = [line.strip() for line in req.prev_lines[:2] if line.strip()]
    next_lines = [line.strip() for line in req.next_lines[:2] if line.strip()]

    target_desc = req.target_word.strip()
    if req.surface and req.surface.strip() and req.surface.strip() != target_desc:
        target_desc = f"{target_desc} (surface: {req.surface.strip()})"
    if req.reading and req.reading.strip():
        target_desc = f"{target_desc} [{req.reading.strip()}]"

    lines: list[str] = [f"Target word: {target_desc}"]
    if prev_lines:
        lines.append("Preceding lines:")
        lines.extend(f"- {line}" for line in prev_lines)
    lines.append(f"Target sentence: {req.sentence.strip()}")
    if next_lines:
        lines.append("Following lines:")
        lines.extend(f"- {line}" for line in next_lines)

    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": "\n".join(lines)},
    ]


def _is_local_base_url(base_url: str) -> bool:
    parsed = urlparse(base_url.strip())
    if parsed.scheme.lower() not in {"http", "https"}:
        return False
    host = (parsed.hostname or "").lower()
    return host in {"127.0.0.1", "localhost", "::1"}


def _chat_completion(
    messages: list[dict[str, str]],
    settings: Settings,
    *,
    temperature: float,
    max_tokens: int,
) -> str:
    """Call OpenAI-compatible LLM endpoint (Gemini free tier / OpenAI / Ollama)."""
    base_url = settings.llm_base_url.strip().rstrip("/")
    parsed = urlparse(base_url)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        raise ValueError("Invalid LLM_BASE_URL configured in backend/.env.")
    api_key = settings.llm_api_key.strip()

    if not api_key and not _is_local_base_url(base_url):
        raise ValueError(
            "LLM_API_KEY is not configured in backend/.env. "
            "Get a free Gemini API key at https://aistudio.google.com/apikey "
            "or set LLM_BASE_URL to a local Ollama endpoint."
        )

    try:
        import truststore

        truststore.inject_into_ssl()
    except Exception:
        pass

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    payload = {
        "model": settings.llm_model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
    }

    resp = requests.post(
        f"{base_url}/chat/completions",
        headers=headers,
        json=payload,
        timeout=30,
    )
    if not resp.ok:
        detail = resp.text.strip()[:300]
        raise RuntimeError(f"LLM API error ({resp.status_code}): {detail}")

    data = resp.json()
    choices = data.get("choices") or []
    content = ""
    if choices:
        content = str(choices[0].get("message", {}).get("content", "")).strip()
    if not content:
        raise RuntimeError("LLM returned an empty response.")
    return content


def explain_in_context(
    req: ExplainContextRequest,
    settings: Settings,
) -> ExplainContextResponse:
    """Explain a target word in the context of its sentence and surrounding lines."""
    content = _chat_completion(
        build_explain_messages(req), settings, temperature=0.3, max_tokens=320
    )
    return ExplainContextResponse(
        explanation=content,
        model=settings.llm_model,
        provider=settings.llm_provider,
    )


CARD_FIELDS_SYSTEM_PROMPT = (
    "You write Anki flashcard content for a Japanese learner who mined a word without a "
    "usable example sentence. Reply with ONLY a JSON object (no markdown, no code fences) "
    "with these string keys:\n"
    '- "sentence": one natural, everyday Japanese sentence (about 10-30 characters) that uses '
    "the target word in the given meaning. Japanese script only: no furigana, romaji, "
    "brackets or surrounding quotes.\n"
    '- "word_in_sentence": the exact substring of "sentence" where the target word appears '
    "(its conjugated form if it is conjugated).\n"
    '- "translation": a natural English translation of the sentence.\n'
    '- "definition": a short English definition of the target word (under 15 words), '
    'or "" if not requested.\n'
    '- "notes": one or two short English sentences on nuance, register or typical usage.'
)

_CODE_FENCE_RE = re.compile(r"^```[a-zA-Z]*\s*|\s*```$")
_JSON_OBJECT_RE = re.compile(r"\{.*\}", re.DOTALL)
_SENTENCE_STRIP_CHARS = " \t\r\n\"'\u300c\u300d\u300e\u300f"


def build_card_fields_messages(req: CardFieldsRequest) -> list[dict[str, str]]:
    """Build chat-completions messages for generating card fields for a bare word."""
    target_desc = req.target_word.strip()
    surface = (req.surface or "").strip()
    if surface and surface != target_desc:
        target_desc = f"{target_desc} (seen as: {surface})"
    if req.reading and req.reading.strip():
        target_desc = f"{target_desc} [{req.reading.strip()}]"

    lines = [f"Target word: {target_desc}"]
    if req.meaning_hint and req.meaning_hint.strip():
        lines.append(f"Dictionary meaning: {req.meaning_hint.strip()}")
    if req.source_line and req.source_line.strip():
        lines.append(f"Line where it was mined: {req.source_line.strip()}")
    lines.append(
        "Definition requested: yes" if req.need_definition else 'Definition requested: no (use "")'
    )
    return [
        {"role": "system", "content": CARD_FIELDS_SYSTEM_PROMPT},
        {"role": "user", "content": "\n".join(lines)},
    ]


def parse_card_fields(content: str) -> dict[str, str]:
    """Extract the JSON object from an LLM reply, tolerating code fences or extra prose."""
    text = _CODE_FENCE_RE.sub("", content.strip())
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        match = _JSON_OBJECT_RE.search(text)
        if not match:
            raise RuntimeError("LLM did not return a JSON object.") from None
        try:
            data = json.loads(match.group(0))
        except json.JSONDecodeError as exc:
            raise RuntimeError("LLM returned malformed JSON.") from exc
    if not isinstance(data, dict):
        raise RuntimeError("LLM did not return a JSON object.")
    keys = ("sentence", "word_in_sentence", "translation", "definition", "notes")
    return {k: str(data.get(k) or "").strip() for k in keys}


def generate_card_fields(req: CardFieldsRequest, settings: Settings) -> CardFieldsResponse:
    """Generate an example sentence, translation, definition and notes for a bare word."""
    content = _chat_completion(
        build_card_fields_messages(req), settings, temperature=0.5, max_tokens=800
    )
    fields = parse_card_fields(content)
    sentence = fields["sentence"].strip(_SENTENCE_STRIP_CHARS)
    if not sentence:
        raise RuntimeError("LLM returned no example sentence.")

    candidates = [fields["word_in_sentence"], (req.surface or "").strip(), req.target_word.strip()]
    word_in_sentence = next((c for c in candidates if c and c in sentence), "")

    return CardFieldsResponse(
        sentence=sentence,
        word_in_sentence=word_in_sentence,
        translation=fields["translation"],
        definition=fields["definition"] if req.need_definition else "",
        notes=fields["notes"],
        model=settings.llm_model,
        provider=settings.llm_provider,
    )
