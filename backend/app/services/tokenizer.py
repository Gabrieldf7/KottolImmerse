import re
from functools import lru_cache

from sudachipy import Dictionary, SplitMode

from app.models.schemas import (
    RubySegmentModel,
    TokenizeCueInput,
    TokenizedCueResult,
    TokenModel,
)
from app.services.dictionary import DictionaryService

_KANJI_OR_KANA_RUN_RE = re.compile(r"([々一-龯ヶヵ]+|[^々一-龯ヶヵ]+)")
_HAS_KANJI_RE = re.compile(r"[々一-龯]")
_NON_CONTENT_POS = {"補助記号", "空白", "記号"}
_AUX_OR_PARTICLE_POS = {"助詞", "助動詞"}
_PROG_AUX_VERBS = {"いる", "おる", "ある", "しまう", "みる", "おく", "くる", "いく"}


def katakana_to_hiragana(text: str) -> str:
    """Convert katakana characters to hiragana while leaving other chars intact."""
    out: list[str] = []
    for ch in text:
        code = ord(ch)
        if 0x30A1 <= code <= 0x30F6:
            out.append(chr(code - 0x60))
        else:
            out.append(ch)
    return "".join(out)


def has_kanji(text: str) -> bool:
    """Return True if text contains at least one kanji or iteration mark."""
    return bool(_HAS_KANJI_RE.search(text))


def build_ruby_segments(surface: str, reading_hira: str) -> list[RubySegmentModel]:
    """Align kana okurigana against reading_hira so furigana sits only above kanji."""
    if not surface or not reading_hira or not has_kanji(surface):
        return [RubySegmentModel(base=surface)]

    # Split into alternating kanji runs and non-kanji (kana) runs
    parts = [p for p in _KANJI_OR_KANA_RUN_RE.findall(surface) if p]
    if len(parts) == 1:
        return [RubySegmentModel(base=surface, ruby=reading_hira)]

    pattern_parts: list[str] = ["^"]
    part_is_kanji: list[bool] = []
    for part in parts:
        if has_kanji(part):
            pattern_parts.append("(.+?)")
            part_is_kanji.append(True)
        else:
            kana_hira = katakana_to_hiragana(part)
            pattern_parts.append(re.escape(kana_hira))
            part_is_kanji.append(False)
    pattern_parts.append("$")

    match = re.match("".join(pattern_parts), reading_hira)
    if not match:
        return [RubySegmentModel(base=surface, ruby=reading_hira)]

    segments: list[RubySegmentModel] = []
    group_idx = 1
    for part, is_kanji in zip(parts, part_is_kanji):
        if is_kanji:
            segments.append(RubySegmentModel(base=part, ruby=match.group(group_idx)))
            group_idx += 1
        else:
            segments.append(RubySegmentModel(base=part))
    return segments


class SudachiTokenizerService:
    """Wrapper around SudachiPy core dictionary (SplitMode.C)."""

    def __init__(self) -> None:
        self._tokenizer = Dictionary(dict="core").create()

    def tokenize_morphemes(self, text: str):
        """Return raw SudachiPy SplitMode.C morphemes for downstream cue segmentation."""
        if not text:
            return ()
        return self._tokenizer.tokenize(text, SplitMode.C)

    def _reading_for_lemma(self, lemma: str, fallback: str) -> str:
        if not lemma:
            return fallback
        morphemes = self._tokenizer.tokenize(lemma, SplitMode.C)
        if not morphemes:
            return fallback
        joined = "".join(katakana_to_hiragana(m.reading_form()) for m in morphemes)
        return joined or fallback

    def tokenize_text(
        self, text: str, dict_service: DictionaryService
    ) -> list[TokenModel]:
        if not text:
            return []

        morphemes = self._tokenizer.tokenize(text, SplitMode.C)
        tokens: list[TokenModel] = []

        for m in morphemes:
            surface = m.surface()
            if not surface:
                continue

            pos_tuple = m.part_of_speech()
            pos0 = pos_tuple[0] if pos_tuple else ""
            is_content = pos0 not in _NON_CONTENT_POS and bool(surface.strip())

            reading = katakana_to_hiragana(m.reading_form()) if is_content else ""
            lemma = m.dictionary_form() if is_content else surface

            if is_content:
                if lemma == surface:
                    lemma_reading = reading
                elif has_kanji(lemma):
                    lemma_reading = self._reading_for_lemma(lemma, reading)
                else:
                    lemma_reading = katakana_to_hiragana(lemma)
            else:
                lemma_reading = ""

            segments = (
                build_ruby_segments(surface, reading)
                if is_content
                else [RubySegmentModel(base=surface)]
            )

            pitch: list[int] = []
            frequency: int | None = None
            kana_frequency: int | None = None
            if is_content:
                pitch = dict_service.get_pitch(lemma, lemma_reading)
                frequency, kana_frequency = dict_service.get_frequency(
                    lemma, lemma_reading
                )

            tokens.append(
                TokenModel(
                    surface=surface,
                    lemma=lemma,
                    reading=reading,
                    lemma_reading=lemma_reading,
                    pos=pos0,
                    is_content=is_content,
                    segments=segments,
                    pitch=pitch,
                    frequency=frequency,
                    kana_frequency=kana_frequency,
                )
            )

        return tokens

    def tokenize_cues(
        self,
        cues: list[TokenizeCueInput],
        dict_service: DictionaryService,
    ) -> list[TokenizedCueResult]:
        return [
            TokenizedCueResult(
                id=cue.id,
                tokens=self.tokenize_text(cue.text, dict_service),
            )
            for cue in cues
        ]

    def lemmatize_terms(self, terms: list[str]) -> list[str]:
        """Normalize inflected Japanese expressions into dictionary lemmas."""
        lemmas: list[str] = []
        for raw in terms:
            cleaned = raw.strip()
            if not cleaned:
                lemmas.append("")
                continue

            morphemes = [
                m
                for m in self._tokenizer.tokenize(cleaned, SplitMode.C)
                if m.surface().strip()
                and (m.part_of_speech()[0] if m.part_of_speech() else "")
                not in _NON_CONTENT_POS
            ]
            if not morphemes:
                lemmas.append(cleaned)
                continue

            lexical = [
                m
                for m in morphemes
                if (m.part_of_speech()[0] if m.part_of_speech() else "")
                not in _AUX_OR_PARTICLE_POS
            ]
            if not lexical:
                lemmas.append(morphemes[0].dictionary_form())
                continue

            if len(lexical) == 1:
                lemmas.append(lexical[0].dictionary_form())
                continue

            # Handle progressive/compound verb phrases like 走っている -> 走る
            if (
                len(lexical) == 2
                and lexical[0].part_of_speech()[0] == "動詞"
                and lexical[1].dictionary_form() in _PROG_AUX_VERBS
                and any(m.surface() in {"て", "で"} for m in morphemes)
            ):
                lemmas.append(lexical[0].dictionary_form())
                continue

            # Preserve multi-word expressions as-is unless trailing morpheme is auxiliary
            last_pos = morphemes[-1].part_of_speech()[0] if morphemes[-1].part_of_speech() else ""
            if last_pos in _AUX_OR_PARTICLE_POS:
                last_lex = lexical[-1]
                prefix_parts = []
                for m in morphemes:
                    if m is last_lex:
                        prefix_parts.append(last_lex.dictionary_form())
                        break
                    prefix_parts.append(m.surface())
                lemmas.append("".join(prefix_parts))
            else:
                lemmas.append(cleaned)

        return lemmas


@lru_cache
def get_tokenizer_service() -> SudachiTokenizerService:
    """Return cached singleton SudachiTokenizerService."""
    return SudachiTokenizerService()
