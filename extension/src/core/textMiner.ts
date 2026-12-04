import type {
  DictionaryLookupResponse,
  ExtensionSettings,
  SubtitleToken,
} from "../types/subtitle";
import type { AiCardFields } from "./aiCardFields";
import {
  applyAiCardFields,
  buildAnkiNoteFields,
  buildExpressionFurigana,
  computeWordCardMeta,
  escapeHtml,
  formatDefinitionsHtml,
  formatSentenceFurigana,
  resolveAiCardFields,
  resolveAvailableField,
  withAiTag,
  type MineCardResult,
} from "./ankiMiner";
import { invokeAnkiViaWorker } from "./ankiClient";
import {
  fetchTtsAudioViaWorker,
  fetchWordAudioViaWorker,
} from "./backendClient";

export interface TextMiningTarget {
  sentence: string;
  tokens: SubtitleToken[];
  token: SubtitleToken;
  tokenIndex: number;
  tokenStart: number;
  tokenEnd: number;
}

export function formatSentenceHtmlAtRange(
  sentence: string,
  start: number,
  end: number
): string {
  if (start < 0 || end <= start || end > sentence.length) {
    return escapeHtml(sentence);
  }
  return `${escapeHtml(sentence.slice(0, start))}<b>${escapeHtml(
    sentence.slice(start, end)
  )}</b>${escapeHtml(sentence.slice(end))}`;
}

// Text-mined cards leave Picture empty; SentenceAudio is only populated when an AI sentence is generated
export function buildTextMinedNoteFields(params: {
  settings: ExtensionSettings;
  availableFields: string[];
  target: TextMiningTarget;
  lookup: DictionaryLookupResponse | null;
  explanation?: string | null;
  aiFields?: AiCardFields | null;
  expressionAudioFilename?: string;
  sentenceAudioFilename?: string;
}): { fields: Record<string, string>; targetWord: string } {
  const { target, lookup } = params;
  const { token } = target;
  const targetWord = token.lemma || token.surface;
  const meta = computeWordCardMeta(lookup, token);
  const content = applyAiCardFields(
    {
      sentenceHtml: formatSentenceHtmlAtRange(
        target.sentence,
        target.tokenStart,
        target.tokenEnd
      ),
      sentenceFurigana: formatSentenceFurigana(
        { id: "text-scan", start: 0, end: 0, text: target.sentence, tokens: target.tokens },
        token.surface,
        token.lemma,
        target.tokenIndex
      ),
      definitionsHtml: formatDefinitionsHtml(lookup, token),
      explanationText: params.explanation ?? undefined,
    },
    params.aiFields ?? null,
    targetWord
  );

  const fields = buildAnkiNoteFields({
    mapping: params.settings.anki.fields,
    availableFields: params.availableFields,
    targetWord,
    sentenceHtml: content.sentenceHtml,
    audioFilename: params.sentenceAudioFilename,
    definitionsHtml: content.definitionsHtml,
    explanationText: content.explanationText,
    sentenceTranslationText: content.sentenceTranslationText,
    lapisMeta: {
      expressionFurigana: buildExpressionFurigana(targetWord, meta.readingHira, token),
      expressionReading: meta.readingHira,
      expressionAudioFilename: params.expressionAudioFilename,
      sentenceFurigana: content.sentenceFurigana,
      pitchPosition: meta.pitchPosition,
      pitchCategories: meta.pitchCategories,
      freqSort: meta.freqSort,
      frequency: meta.frequency,
      isWordAndSentenceCard: true,
    },
  });
  return { fields, targetWord };
}

export async function mineTextToAnki(params: {
  settings: ExtensionSettings;
  target: TextMiningTarget;
  lookup: DictionaryLookupResponse | null;
  explanation?: string | null;
  aiFields?: AiCardFields | null;
}): Promise<MineCardResult> {
  const { settings, target, lookup, explanation } = params;

  const modelFieldsRes = await invokeAnkiViaWorker<string[]>(
    "modelFieldNames",
    { modelName: settings.anki.noteType },
    settings.ankiConnectUrl
  );
  if (!modelFieldsRes.ok) {
    return { ok: false, error: `AnkiConnect error: ${modelFieldsRes.error}` };
  }
  const availableFields = modelFieldsRes.result;
  if (!availableFields || availableFields.length === 0) {
    return {
      ok: false,
      error: `Note type "${settings.anki.noteType}" has no fields or was not found in Anki.`,
    };
  }

  const warnings: string[] = [];
  const aiPromise = resolveAiCardFields({
    settings,
    token: target.token,
    lookup,
    lineText: target.sentence,
    lineTokens: target.tokens,
    preset: params.aiFields,
  });
  let expressionAudioFilename: string | undefined;
  const hasExprAudioField = availableFields.some(
    (f) => f.toLowerCase() === "expressionaudio"
  );
  if (settings.anki.includeAudio && hasExprAudioField) {
    const { token } = target;
    const audioRes = await fetchWordAudioViaWorker({
      kanji: (token.lemma || token.surface).trim(),
      kana: computeWordCardMeta(lookup, token).readingHira.trim(),
    });
    if (audioRes.ok) {
      const candidate = `koto_word_text_${Date.now()}.mp3`;
      const upload = await invokeAnkiViaWorker<string>(
        "storeMediaFile",
        { filename: candidate, data: audioRes.data.audio_base64 },
        settings.ankiConnectUrl
      );
      if (upload.ok) {
        expressionAudioFilename = candidate;
      } else {
        warnings.push(`Word audio upload skipped (${upload.error})`);
      }
    } else {
      warnings.push(`Word audio unavailable (${audioRes.error})`);
    }
  }

  const ai = await aiPromise;
  if (ai.warning) warnings.push(ai.warning);

  let sentenceAudioFilename: string | undefined;
  const hasSentenceAudioField =
    resolveAvailableField(settings.anki.fields.sentenceAudio, availableFields) !== null;
  if (settings.anki.includeAudio && hasSentenceAudioField && ai.fields?.sentence) {
    const ttsRes = await fetchTtsAudioViaWorker(ai.fields.sentence);
    if (ttsRes.ok) {
      const candidateSent = `koto_ai_sent_${Date.now()}.mp3`;
      const uploadSent = await invokeAnkiViaWorker<string>(
        "storeMediaFile",
        { filename: candidateSent, data: ttsRes.data.audio_base64 },
        settings.ankiConnectUrl
      );
      if (uploadSent.ok) {
        sentenceAudioFilename = candidateSent;
      } else {
        warnings.push(`Sentence audio upload skipped (${uploadSent.error})`);
      }
    } else {
      warnings.push(`Sentence audio unavailable (${ttsRes.error})`);
    }
  }

  const { fields, targetWord } = buildTextMinedNoteFields({
    settings,
    availableFields,
    target,
    lookup,
    explanation,
    aiFields: ai.fields,
    expressionAudioFilename,
    sentenceAudioFilename,
  });
  if (Object.keys(fields).length === 0) {
    return {
      ok: false,
      error: `None of the mapped fields matched "${settings.anki.noteType}". Check Card Mining Settings in the toolbar popup.`,
    };
  }

  const addRes = await invokeAnkiViaWorker<number>(
    "addNote",
    {
      note: {
        deckName: settings.anki.deckName,
        modelName: settings.anki.noteType,
        fields,
        tags: withAiTag(settings.anki.tags, ai.fields),
        options: { allowDuplicate: false },
      },
    },
    settings.ankiConnectUrl
  );
  if (!addRes.ok) {
    return { ok: false, error: addRes.error };
  }

  return {
    ok: true,
    noteId: addRes.result,
    targetWord,
    audioIncluded: Boolean(expressionAudioFilename || sentenceAudioFilename),
    screenshotIncluded: false,
    warning: warnings.length > 0 ? warnings.join("; ") : undefined,
  };
}
