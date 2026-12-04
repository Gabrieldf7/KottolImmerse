import type { SubtitleToken } from "../types/subtitle";
import {
  generateCardAiViaWorker,
  tokenizeCuesViaWorker,
  type CardAiParams,
} from "./backendClient";

export interface AiCardFields {
  sentence: string;
  wordInSentence: string;
  translation: string;
  definition: string;
  notes: string;
  tokens: SubtitleToken[];
}

export const AI_SENTENCE_TAG = "ai-sentence";

// Tokens that don't turn a bare word into a real sentence: punctuation, particles, auxiliaries
const FILLER_POS_PREFIXES = ["補助記号", "記号", "空白", "助詞", "助動詞"];
const LINE_PUNCT_RE = /[\s　。、．，,.！？!?…‥・〜~ー―\-「」『』“”"'（）()【】♪]+/gu;

function isFillerToken(tok: SubtitleToken): boolean {
  const pos = tok.pos || "";
  return FILLER_POS_PREFIXES.some((p) => pos.startsWith(p));
}

// True when the mined line carries no context beyond the word itself (e.g. 「すごい！」, 「行くぞ」)
export function isWordOnlyLine(
  lineText: string,
  lineTokens: SubtitleToken[],
  token: SubtitleToken
): boolean {
  const lemma = token.lemma || token.surface;
  if (lineTokens.length > 0) {
    let sawTarget = false;
    for (const tok of lineTokens) {
      if (tok.surface === token.surface || (tok.lemma || tok.surface) === lemma) {
        sawTarget = true;
      } else if (!isFillerToken(tok)) {
        return false;
      }
    }
    return sawTarget;
  }
  const core = lineText.replace(LINE_PUNCT_RE, "");
  return core.length > 0 && (core === token.surface || core === lemma);
}

export async function generateAiCardFields(
  params: CardAiParams
): Promise<{ ok: true; fields: AiCardFields } | { ok: false; error: string }> {
  const res = await generateCardAiViaWorker(params);
  if (!res.ok) return res;
  const { sentence, word_in_sentence, translation, definition, notes } = res.data;
  const tokenized = await tokenizeCuesViaWorker([{ id: "ai-sentence", text: sentence }]);
  return {
    ok: true,
    fields: {
      sentence,
      wordInSentence: word_in_sentence,
      translation,
      definition,
      notes,
      tokens: tokenized?.[0]?.tokens ?? [],
    },
  };
}
