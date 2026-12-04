import type {
  SubtitleCue,
  SubtitleToken,
  WordStatus,
  WordStatusRecord,
} from "../types/subtitle";

const NON_TRACKED_POS = new Set([
  "助詞",
  "助動詞",
  "補助記号",
  "記号",
  "空白",
]);

const HAS_JP_CHAR_RE = /[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fff々]/;

export interface CueComprehension {
  trackableCount: number;
  knownCount: number;
  learningCount: number;
  unknownLemmas: string[];
  isIPlusOne: boolean;
  isAllKnown: boolean;
}

export interface VideoComprehensionStats {
  totalTrackable: number;
  knownTokens: number;
  learningTokens: number;
  unknownTokens: number;
  comprehensionPercent: number;
  iPlusOneCount: number;
  iPlusOneCueIds: Set<string>;
  cueAnalyses: Map<string, CueComprehension>;
}

export function isTrackableToken(token: SubtitleToken): boolean {
  if (!token.is_content) return false;
  if (NON_TRACKED_POS.has(token.pos)) return false;
  return HAS_JP_CHAR_RE.test(token.lemma || token.surface);
}

export function getTokenWordStatus(
  token: SubtitleToken,
  statusMap: Map<string, WordStatusRecord>
): WordStatus | null {
  if (!isTrackableToken(token)) return null;
  const lemmaKey = token.lemma || token.surface;
  const record =
    statusMap.get(lemmaKey) ??
    (token.surface !== lemmaKey ? statusMap.get(token.surface) : undefined);
  return record?.status ?? "unknown";
}

export function analyzeCue(
  cue: SubtitleCue,
  statusMap: Map<string, WordStatusRecord>
): CueComprehension {
  const tokens = cue.tokens ?? [];
  const seenLemmas = new Map<string, WordStatus>();

  for (const token of tokens) {
    const status = getTokenWordStatus(token, statusMap);
    if (!status || status === "ignored") continue;
    const key = token.lemma || token.surface;
    if (!seenLemmas.has(key)) {
      seenLemmas.set(key, status);
    }
  }

  let trackableCount = 0;
  let knownCount = 0;
  let learningCount = 0;
  const unknownLemmas: string[] = [];

  for (const [lemma, status] of seenLemmas.entries()) {
    trackableCount++;
    if (status === "known") {
      knownCount++;
    } else if (status === "learning") {
      learningCount++;
    } else {
      unknownLemmas.push(lemma);
    }
  }

  return {
    trackableCount,
    knownCount,
    learningCount,
    unknownLemmas,
    isIPlusOne: unknownLemmas.length === 1 && trackableCount >= 1,
    isAllKnown: trackableCount > 0 && unknownLemmas.length === 0 && learningCount === 0,
  };
}

export function analyzeVideoComprehension(
  cues: SubtitleCue[],
  statusMap: Map<string, WordStatusRecord>
): VideoComprehensionStats {
  let totalTrackable = 0;
  let knownTokens = 0;
  let learningTokens = 0;
  let unknownTokens = 0;
  let iPlusOneCount = 0;
  const iPlusOneCueIds = new Set<string>();
  const cueAnalyses = new Map<string, CueComprehension>();

  for (const cue of cues) {
    const analysis = analyzeCue(cue, statusMap);
    cueAnalyses.set(cue.id, analysis);

    if (analysis.isIPlusOne) {
      iPlusOneCount++;
      iPlusOneCueIds.add(cue.id);
    }

    for (const token of cue.tokens ?? []) {
      const status = getTokenWordStatus(token, statusMap);
      if (!status || status === "ignored") continue;
      totalTrackable++;
      if (status === "known") knownTokens++;
      else if (status === "learning") learningTokens++;
      else unknownTokens++;
    }
  }

  const comprehensionPercent =
    totalTrackable > 0
      ? Math.round((knownTokens / totalTrackable) * 100)
      : 0;

  return {
    totalTrackable,
    knownTokens,
    learningTokens,
    unknownTokens,
    comprehensionPercent,
    iPlusOneCount,
    iPlusOneCueIds,
    cueAnalyses,
  };
}
