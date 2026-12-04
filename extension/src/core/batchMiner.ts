import type { ExtensionSettings, SubtitleToken } from "../types/subtitle";
import { requestAiCardFields } from "./ankiMiner";
import { invokeAnkiViaWorker } from "./ankiClient";
import { tokenizeCuesViaWorker } from "./backendClient";
import { setManualWordStatus } from "./dictionaryDb";
import { mineTextToAnki, type TextMiningTarget } from "./textMiner";
import { lookupTokenDefinition } from "./tokenizerClient";

export type BatchStep = "tokenizing" | "checking" | "dictionary" | "ai" | "card";

export type BatchWordResult =
  | { status: "added"; targetWord: string; noteId: number; warning?: string }
  | { status: "skipped"; targetWord: string; reason: string }
  | { status: "failed"; targetWord: string; error: string };

const WORD_SPLIT_RE = /[\s　,，、;；]+/u;
const EDGE_PUNCT_RE =
  /^[。．.！!？?「」『』“”"'（）()【】・…]+|[。．.！!？?「」『』“”"'（）()【】・…]+$/gu;
const HAS_JP_CHAR_RE = /[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fff々]/;
const PUNCT_TOKEN_RE = /^[\s　。、．，！？!?「」『』（）()・…〜―\-]+$/u;

// One word per line; commas, 、 and whitespace also separate. Non-Japanese items and repeats are dropped
export function parseBatchWords(text: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of text.split(WORD_SPLIT_RE)) {
    const word = raw.replace(EDGE_PUNCT_RE, "");
    if (!word || !HAS_JP_CHAR_RE.test(word) || seen.has(word)) continue;
    seen.add(word);
    words.push(word);
  }
  return words;
}

// The card's word is always what the user typed; the tokenizer only contributes reading/furigana/pitch
export function buildBatchWordToken(word: string, tokens: SubtitleToken[]): SubtitleToken {
  const parts = tokens.filter((t) => !PUNCT_TOKEN_RE.test(t.surface));
  if (parts.length === 1 && parts[0].surface === word) {
    const tok = parts[0];
    return { ...tok, lemma: word, lemma_reading: tok.reading || tok.lemma_reading, is_content: true };
  }
  const joined = parts.map((t) => t.surface).join("");
  const reading =
    parts.length > 0 && joined === word && parts.every((t) => t.reading)
      ? parts.map((t) => t.reading).join("")
      : "";
  return {
    surface: word,
    lemma: word,
    reading,
    lemma_reading: reading,
    pos: parts[0]?.pos ?? "",
    is_content: true,
    segments: reading ? parts.flatMap((t) => t.segments) : [{ base: word }],
    pitch: [],
    frequency: null,
    kana_frequency: null,
  };
}

export function buildBatchWordTarget(word: string, tokens: SubtitleToken[]): TextMiningTarget {
  const token = buildBatchWordToken(word, tokens);
  return {
    sentence: word,
    tokens: [token],
    token,
    tokenIndex: 0,
    tokenStart: 0,
    tokenEnd: word.length,
  };
}

function escapeAnkiSearch(value: string): string {
  return value.replace(/["\\*_]/g, "\\$&");
}

export function buildExistingNoteQuery(noteType: string, field: string, word: string): string {
  return `"note:${escapeAnkiSearch(noteType)}" "${escapeAnkiSearch(field)}:${escapeAnkiSearch(word)}"`;
}

async function markLearning(words: string[]): Promise<void> {
  for (const w of new Set(words)) await setManualWordStatus(w, "learning");
  try {
    await chrome.storage.local.set({ wordStatusVersion: Date.now() });
  } catch {
    // Ignore storage errors
  }
}

// Same pipeline as a text-scanner mine with "AI example": dictionary lookup, AI sentence/translation/notes,
// word audio, TTS SentenceAudio for the generated sentence, ai-sentence tag
export async function mineBatchWord(params: {
  settings: ExtensionSettings;
  word: string;
  onStep?: (step: BatchStep) => void;
}): Promise<BatchWordResult> {
  const { settings, word, onStep } = params;

  onStep?.("tokenizing");
  const tokenized = await tokenizeCuesViaWorker([{ id: "batch-word", text: word }]);
  const tokens = tokenized?.[0]?.tokens ?? [];
  const target = buildBatchWordTarget(word, tokens);

  const wordField = settings.anki.fields.targetWord.trim();
  if (wordField) {
    onStep?.("checking");
    const existing = await invokeAnkiViaWorker<number[]>(
      "findCards",
      { query: buildExistingNoteQuery(settings.anki.noteType, wordField, word) },
      settings.ankiConnectUrl
    );
    if (existing.ok && existing.result.length > 0) {
      return { status: "skipped", targetWord: word, reason: "Already in Anki" };
    }
  }

  onStep?.("dictionary");
  const lookup = await lookupTokenDefinition(target.token);

  onStep?.("ai");
  const ai = await requestAiCardFields(target.token, lookup, "");
  if (!ai.ok) {
    return { status: "failed", targetWord: word, error: `AI generation failed (${ai.error})` };
  }

  onStep?.("card");
  const res = await mineTextToAnki({ settings, target, lookup, aiFields: ai.fields });
  if (!res.ok) {
    return /duplicate/i.test(res.error)
      ? { status: "skipped", targetWord: word, reason: "Duplicate note in Anki" }
      : { status: "failed", targetWord: word, error: res.error };
  }

  const tokenizerLemma = tokens.length === 1 ? tokens[0].lemma : "";
  await markLearning([res.targetWord, tokenizerLemma].filter(Boolean));
  return { status: "added", targetWord: res.targetWord, noteId: res.noteId, warning: res.warning };
}
