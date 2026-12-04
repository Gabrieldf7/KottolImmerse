import type {
  DictionaryLookupResponse,
  SubtitleCue,
  SubtitleToken,
} from "../types/subtitle";
import { lookupWordViaWorker, tokenizeCuesViaWorker } from "./backendClient";
import {
  getCachedDictionaryEntry,
  setCachedDictionaryEntry,
} from "./dictionaryDb";

const FALLBACK_SEGMENT_RE =
  /[々一-龯]+[ぁ-ん]*|[ァ-ヴー]+|[ぁ-ん]+|[A-Za-z0-9]+|[^\s]/g;
const PUNCT_OR_SPACE_RE = /^[\s。、．，！？!?「」『』（）()・…〜―\-]+$/;

export function fallbackTokenizeText(text: string): SubtitleToken[] {
  const matches = text.match(FALLBACK_SEGMENT_RE) ?? [];
  return matches.map((surface) => {
    const isContent = !PUNCT_OR_SPACE_RE.test(surface);
    return {
      surface,
      lemma: surface,
      reading: "",
      lemma_reading: "",
      pos: isContent ? "語" : "記号",
      is_content: isContent,
      segments: [{ base: surface }],
      pitch: [],
      frequency: null,
      kana_frequency: null,
    };
  });
}

export async function tokenizeCuesWithFallback(
  cues: SubtitleCue[]
): Promise<SubtitleCue[]> {
  if (cues.length === 0) return cues;

  const CHUNK_SIZE = 250;
  const tokenMap = new Map<string, SubtitleToken[]>();

  try {
    for (let i = 0; i < cues.length; i += CHUNK_SIZE) {
      const slice = cues
        .slice(i, i + CHUNK_SIZE)
        .map((c) => ({ id: c.id, text: c.text }));
      const results = await tokenizeCuesViaWorker(slice);
      if (!results) {
        throw new Error("Backend tokenizer unavailable");
      }
      for (const item of results) {
        tokenMap.set(item.id, item.tokens);
      }
    }

    return cues.map((cue) => ({
      ...cue,
      tokens: tokenMap.get(cue.id) ?? fallbackTokenizeText(cue.text),
    }));
  } catch {
    return cues.map((cue) => ({
      ...cue,
      tokens: fallbackTokenizeText(cue.text),
    }));
  }
}

export async function lookupTokenDefinition(
  token: SubtitleToken
): Promise<DictionaryLookupResponse | null> {
  const term = token.lemma || token.surface;
  const reading = token.lemma_reading || token.reading || undefined;
  const cacheKey = `${term}|${reading ?? ""}`;

  const cached = await getCachedDictionaryEntry(cacheKey);
  if (cached) {
    return cached;
  }

  const remote = await lookupWordViaWorker(term, reading, token.surface);
  if (remote && remote.entries.length > 0) {
    await setCachedDictionaryEntry(cacheKey, remote);
  }
  return remote;
}
