import type { MediaSource } from "../adapters/types";
import type {
  AnkiFieldMapping,
  DictionaryEntry,
  DictionaryLookupResponse,
  ExtensionSettings,
  RubySegment,
  SubtitleCue,
  SubtitleToken,
} from "../types/subtitle";
import {
  ensureAnkiCardImageStyling,
  invokeAnkiViaWorker,
} from "./ankiClient";
import {
  extractTabCaptureAudioViaWorker,
  fetchWordAudioViaWorker,
  sliceAudioViaWorker,
  startTabAudioCaptureViaWorker,
  transcodeAudioViaWorker,
} from "./backendClient";
import {
  AI_SENTENCE_TAG,
  generateAiCardFields,
  isWordOnlyLine,
  type AiCardFields,
} from "./aiCardFields";
import type { LiveVideoAudioBuffer } from "./liveAudioBuffer";
import { captureVideoFrameWithFallback } from "./mediaCapture";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function getSurroundingLines(
  cues: SubtitleCue[],
  activeCueId: string
): { prevLines: string[]; nextLines: string[] } {
  const idx = cues.findIndex((c) => c.id === activeCueId);
  if (idx === -1) {
    return { prevLines: [], nextLines: [] };
  }
  const prevLines = cues
    .slice(Math.max(0, idx - 2), idx)
    .map((c) => c.text.trim())
    .filter(Boolean);
  const nextLines = cues
    .slice(idx + 1, idx + 3)
    .map((c) => c.text.trim())
    .filter(Boolean);
  return { prevLines, nextLines };
}

const SPEAKER_PREFIX_RE = /^[\s　]*([（(][^）)]{1,16}[）)])/;
const QUOTE_PAIR_LIST: Array<[string, string]> = [
  ["“", "”"],
  ['"', '"'],
  ["「", "」"],
  ["『", "』"],
];
const SENTENCE_FINAL_PUNCT_RE = /[。！？!?…‥♪]$/u;
const QUOTE_ATTACH_START_RE = /^(?:と|って|という|といった)(?:[\s　、,]|[^ぁ-ん]|$)/u;
const SENTENCE_INITIAL_CONJ_RE =
  /^(?:だが|しかし|けれども?|だけど|そして|それから|そこで|だから|そのため|したがって|それに|しかも|また|さらに|すると|つまり|すなわち|要するに|ただ|ただし|もっとも|なお|ちなみに|ところで|さて|では|それでは|じゃあ|一方|逆に)(?:[\s　、,]|$)/u;
const CONTINUATION_PARTICLE_START_RE =
  /^(?:には|では|とは|への|との|からの|までの|という|といった|とか|たり|だり|ながら|つつ|けれど|けど|のに|ので|ため|ために|ように|ような|ほど|くらい|ぐらい|だけ|しか|こそ|さえ|すら|ばかり|など|なんて)(?:[\s　、,。！？]|[^ぁ-ん]|$)/u;
const FINAL_PARTICLES = new Set([
  "か",
  "かな",
  "かしら",
  "っけ",
  "よ",
  "ね",
  "な",
  "ぞ",
  "ぜ",
  "わ",
  "さ",
  "とも",
  "かい",
  "だい",
]);
const CLAUSE_LINKING_NOUNS = new Set([
  "ため",
  "せい",
  "おかげ",
  "うち",
  "とき",
  "時",
  "際",
  "場合",
  "結果",
  "よう",
  "まま",
  "うえ",
  "あと",
  "まえ",
  "なか",
  "ほう",
  "こと",
  "もの",
  "ところ",
  "はず",
  "わけ",
]);
const CONTINUATIVE_AUX_SURFACES = new Set([
  "な",
  "たる",
  "なる",
  "ず",
  "ずに",
  "なく",
  "なくて",
  "し",
  "あり",
  "おり",
  "なり",
]);
const RELATIONAL_HEAD_NOUN_START_RE =
  /^(?:ため|こと|もの|とき|時|際|場合|場所|人|人間|者|世界|理由|意味|はず|わけ|よう|まま|姿|力)/u;
const REGEX_CONTINUATION_END_RE =
  /(?:ため|ので|のに|から|けれど|けど|ながら|たり|だり|とか|だけ|しか|さえ|こそ|ほど|よう|まま|とき|場合|ては|では|には|とは|なく|ずに|[はがをにへでとやもてば])$/u;
const SENTENCE_FINAL_KANA_END_RE = /[かよねなぞぜわさ]$/u;
const PUNCT_STRIP_RE = /[\s　。！？!?…‥♪、,「」『』“”"（）()]+$/g;
const LEADING_PUNCT_STRIP_RE = /^[\s　。！？!?…‥♪、,「」『』“”"（）()]+/g;

function normalizeCueLineText(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/[ \t]+/g, " ").trim();
}

function countOccurrences(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++;
  }
  return count;
}

function stripSpeakerAndOuterQuotes(raw: string): {
  speaker: string | null;
  core: string;
  outerQuote: [string, string] | null;
} {
  let s = normalizeCueLineText(raw);
  let speaker: string | null = null;
  const spk = SPEAKER_PREFIX_RE.exec(s);
  if (spk) {
    speaker = spk[1];
    s = s.slice(spk[0].length).trim();
  }
  let outerQuote: [string, string] | null = null;
  for (const pair of QUOTE_PAIR_LIST) {
    if (s.startsWith(pair[0]) && s.endsWith(pair[1]) && s.length >= 2) {
      outerQuote = pair;
      s = s.slice(pair[0].length, s.length - pair[1].length).trim();
      break;
    }
  }
  return { speaker, core: s, outerQuote };
}

function findLastSignificantToken(tokens: SubtitleToken[]): SubtitleToken | null {
  for (let i = tokens.length - 1; i >= 0; i--) {
    const pos = tokens[i].pos || "";
    if (!pos.startsWith("補助記号") && !pos.startsWith("空白")) {
      return tokens[i];
    }
  }
  return null;
}

function findFirstSignificantToken(tokens: SubtitleToken[]): SubtitleToken | null {
  for (let i = 0; i < tokens.length; i++) {
    const pos = tokens[i].pos || "";
    if (!pos.startsWith("補助記号") && !pos.startsWith("空白")) {
      return tokens[i];
    }
  }
  return null;
}

export function doesCueContinueInto(a: SubtitleCue, b: SubtitleCue): boolean {
  const gap = b.start - a.end;
  if (gap > 1.8 || b.start < a.start - 0.1) {
    return false;
  }

  if (/^[\s　]*[-―—ー]/.test(b.text)) {
    return false;
  }

  const parsedA = stripSpeakerAndOuterQuotes(a.text);
  const parsedB = stripSpeakerAndOuterQuotes(b.text);

  if (parsedB.speaker && parsedA.speaker !== parsedB.speaker) {
    return false;
  }

  const coreA = parsedA.core;
  const coreB = parsedB.core;
  if (!coreA || !coreB) {
    return false;
  }

  if (SENTENCE_FINAL_PUNCT_RE.test(coreA)) {
    if (!(gap <= 0.8 && QUOTE_ATTACH_START_RE.test(coreB))) {
      return false;
    }
  }

  if (SENTENCE_INITIAL_CONJ_RE.test(coreB)) {
    return false;
  }

  // Positive continuation triggers
  if (
    countOccurrences(a.text, "「") > countOccurrences(a.text, "」") ||
    countOccurrences(a.text, "『") > countOccurrences(a.text, "』") ||
    (a.text.includes("“") && !a.text.includes("”"))
  ) {
    return true;
  }

  if (/[、,―—]$/u.test(coreA)) {
    return true;
  }

  if (b.tokens && b.tokens.length > 0) {
    const firstB = findFirstSignificantToken(b.tokens);
    if (
      firstB &&
      (firstB.pos.startsWith("助詞") || firstB.pos.startsWith("助動詞"))
    ) {
      return true;
    }
  }
  if (CONTINUATION_PARTICLE_START_RE.test(coreB)) {
    return true;
  }

  if (a.tokens && a.tokens.length > 0) {
    const lastA = findLastSignificantToken(a.tokens);
    if (lastA) {
      const pos = lastA.pos || "";
      const surf = (lastA.surface || "").trim();

      if (pos.startsWith("助詞")) {
        if (!pos.includes("終助詞") && !FINAL_PARTICLES.has(surf)) {
          return true;
        }
        return false;
      }

      if (
        pos.startsWith("連体詞") ||
        pos.startsWith("接頭辞") ||
        pos.startsWith("接続詞")
      ) {
        return true;
      }

      if (CLAUSE_LINKING_NOUNS.has(surf)) {
        return true;
      }

      if (CONTINUATIVE_AUX_SURFACES.has(surf)) {
        return true;
      }

      if (
        (pos.startsWith("形容詞") || pos.startsWith("助動詞")) &&
        /[くでっ]$/.test(surf)
      ) {
        return true;
      }

      if (pos.startsWith("動詞")) {
        if (
          /(?:て|で|ば|たら|なら)$/.test(surf) ||
          (/[いきぎしじちぢにひびみり]$/.test(surf) &&
            !/[うるただん]$/.test(surf) &&
            surf !== "ます")
        ) {
          return true;
        }
      }
    }
  } else {
    const cleanTail = coreA.replace(PUNCT_STRIP_RE, "");
    if (
      cleanTail &&
      !SENTENCE_FINAL_KANA_END_RE.test(cleanTail) &&
      REGEX_CONTINUATION_END_RE.test(cleanTail)
    ) {
      return true;
    }
  }

  const tailCheck = coreA.replace(PUNCT_STRIP_RE, "");
  for (const noun of CLAUSE_LINKING_NOUNS) {
    if (tailCheck.endsWith(noun)) {
      return true;
    }
  }

  if (
    gap <= 0.7 &&
    /[うくぐすつぬぶむるたい]$/u.test(tailCheck) &&
    RELATIONAL_HEAD_NOUN_START_RE.test(coreB.replace(LEADING_PUNCT_STRIP_RE, ""))
  ) {
    return true;
  }

  return false;
}

interface CueTrimDirective {
  stripSpeakerPrefix: string | null;
  stripLeadingQuote: string | null;
  stripTrailingQuote: string | null;
}

function computeMergeDirectives(mergedCues: SubtitleCue[]): CueTrimDirective[] {
  const directives: CueTrimDirective[] = mergedCues.map(() => ({
    stripSpeakerPrefix: null,
    stripLeadingQuote: null,
    stripTrailingQuote: null,
  }));

  if (mergedCues.length <= 1) return directives;

  const firstSpeaker = stripSpeakerAndOuterQuotes(mergedCues[0].text).speaker;

  for (let i = 0; i < mergedCues.length - 1; i++) {
    const curParsed = stripSpeakerAndOuterQuotes(mergedCues[i].text);
    const nextParsed = stripSpeakerAndOuterQuotes(mergedCues[i + 1].text);

    if (firstSpeaker && nextParsed.speaker === firstSpeaker) {
      directives[i + 1].stripSpeakerPrefix = nextParsed.speaker;
    }

    if (
      curParsed.outerQuote &&
      nextParsed.outerQuote &&
      curParsed.outerQuote[0] === nextParsed.outerQuote[0] &&
      curParsed.outerQuote[1] === nextParsed.outerQuote[1]
    ) {
      directives[i].stripTrailingQuote = curParsed.outerQuote[1];
      directives[i + 1].stripLeadingQuote = nextParsed.outerQuote[0];
    }
  }

  return directives;
}

function applyCueTrimText(rawText: string, dir: CueTrimDirective): string {
  let s = normalizeCueLineText(rawText);
  if (dir.stripSpeakerPrefix) {
    const spk = SPEAKER_PREFIX_RE.exec(s);
    if (spk && spk[1] === dir.stripSpeakerPrefix) {
      s = s.slice(spk[0].length).trim();
    }
  }
  if (dir.stripLeadingQuote && s.startsWith(dir.stripLeadingQuote)) {
    s = s.slice(dir.stripLeadingQuote.length).trim();
  }
  if (dir.stripTrailingQuote && s.endsWith(dir.stripTrailingQuote)) {
    s = s.slice(0, s.length - dir.stripTrailingQuote.length).trim();
  }
  return s;
}

export interface AssembledSentence {
  mergedCues: SubtitleCue[];
  text: string;
  start: number;
  end: number;
}

export function assembleSentenceContext(
  cues: SubtitleCue[],
  activeCue: SubtitleCue
): AssembledSentence {
  if (!cues || cues.length === 0) {
    return {
      mergedCues: [activeCue],
      text: normalizeCueLineText(activeCue.text),
      start: activeCue.start,
      end: activeCue.end,
    };
  }

  let idx = cues.findIndex((c) => c.id === activeCue.id);
  if (idx === -1) {
    idx = cues.findIndex(
      (c) =>
        Math.abs(c.start - activeCue.start) < 0.05 &&
        normalizeCueLineText(c.text) === normalizeCueLineText(activeCue.text)
    );
  }
  if (idx === -1) {
    return {
      mergedCues: [activeCue],
      text: normalizeCueLineText(activeCue.text),
      start: activeCue.start,
      end: activeCue.end,
    };
  }

  let startIdx = idx;
  let endIdx = idx;

  // Expand backward up to 2 cues while max span <= 15s
  for (let steps = 0; steps < 2 && startIdx > 0; steps++) {
    const candidate = cues[startIdx - 1];
    if (cues[endIdx].end - candidate.start > 15) break;
    if (!doesCueContinueInto(candidate, cues[startIdx])) break;
    startIdx--;
  }

  // Expand forward up to 3 cues (max 4 cues total) while max span <= 15s
  for (let steps = 0; steps < 3 && endIdx - startIdx < 3 && endIdx + 1 < cues.length; steps++) {
    const candidate = cues[endIdx + 1];
    if (candidate.end - cues[startIdx].start > 15) break;
    if (!doesCueContinueInto(cues[endIdx], candidate)) break;
    endIdx++;
  }

  const mergedCues = cues.slice(startIdx, endIdx + 1);
  const directives = computeMergeDirectives(mergedCues);
  const joinedText = mergedCues
    .map((c, i) => applyCueTrimText(c.text, directives[i]))
    .filter(Boolean)
    .join(" ");

  return {
    mergedCues,
    text: joinedText,
    start: mergedCues[0].start,
    end: mergedCues[mergedCues.length - 1].end,
  };
}

export function formatSentenceHtml(
  sentence: string,
  highlightSurface?: string,
  fallbackSurface?: string
): string {
  const candidates = [highlightSurface?.trim(), fallbackSurface?.trim()].filter(
    (s): s is string => Boolean(s)
  );
  for (const target of candidates) {
    const idx = sentence.indexOf(target);
    if (idx !== -1) {
      const before = escapeHtml(sentence.slice(0, idx));
      const match = escapeHtml(target);
      const after = escapeHtml(sentence.slice(idx + target.length));
      return `${before}<b>${match}</b>${after}`;
    }
  }
  return escapeHtml(sentence);
}

function formatMergedSentenceHtml(
  mergedCues: SubtitleCue[],
  activeCueId: string,
  highlightSurface?: string,
  fallbackSurface?: string
): string {
  const directives = computeMergeDirectives(mergedCues);
  const hasActiveId = mergedCues.some((c) => c.id === activeCueId);
  const candidates = [highlightSurface?.trim(), fallbackSurface?.trim()].filter(
    (s): s is string => Boolean(s)
  );
  let didHighlight = false;
  const parts: string[] = [];
  for (let i = 0; i < mergedCues.length; i++) {
    const cue = mergedCues[i];
    const cleanPart = applyCueTrimText(cue.text, directives[i]);
    if (!cleanPart) continue;
    const isTargetCue = hasActiveId
      ? cue.id === activeCueId
      : !didHighlight && candidates.some((c) => cleanPart.includes(c));
    if (isTargetCue && !hasActiveId) {
      didHighlight = true;
    }
    parts.push(
      formatSentenceHtml(
        cleanPart,
        isTargetCue ? highlightSurface : undefined,
        isTargetCue ? fallbackSurface : undefined
      )
    );
  }
  return parts.join(" ");
}

function katakanaToHiragana(text: string): string {
  return text.replace(/[\u30a1-\u30f6]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
}

function sanitizeMigakuBrackets(text: string, collapseSpaces = true): string {
  const replaced = text.replace(/[\[\{]/g, "(").replace(/[\]\}]/g, ")");
  return collapseSpaces ? replaced.replace(/\s+/g, " ").trim() : replaced.trim();
}

function pickPrimaryEntry(
  lookup: DictionaryLookupResponse,
  token?: SubtitleToken | null
): DictionaryEntry {
  const entries = lookup.entries;
  if (!token || entries.length <= 1) {
    return entries[0];
  }

  const lemma = (token.lemma || token.surface || "").trim();
  const readingHira = katakanaToHiragana(
    (token.lemma_reading || token.reading || "").trim()
  );

  let best: DictionaryEntry | null = null;
  let bestScore = -1;

  for (const entry of entries) {
    const matchesForm =
      lemma.length > 0 &&
      (entry.kanji.includes(lemma) || entry.kana.includes(lemma));
    const matchesReading =
      readingHira.length > 0 && entry.kana.includes(readingHira);

    if (!matchesForm && !matchesReading) continue;
    if (lemma && readingHira && !(matchesForm && matchesReading)) continue;

    const score =
      (matchesForm ? 4 : 0) +
      (matchesReading ? 4 : 0) +
      (entry.common ? 2 : 0);

    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return best ?? entries[0];
}

export function formatDefinitionsHtml(
  lookup: DictionaryLookupResponse | null,
  token?: SubtitleToken | null
): string {
  if (!lookup || lookup.entries.length === 0) return "";

  const entry = pickPrimaryEntry(lookup, token);
  const seen = new Set<string>();
  const lines: string[] = [];

  for (const sense of entry.senses) {
    const cleanGlosses = sense.glosses
      .map((g) => sanitizeMigakuBrackets(g))
      .filter(Boolean)
      .slice(0, 2);

    if (cleanGlosses.length === 0) continue;

    const line = cleanGlosses.map((g) => escapeHtml(g)).join(", ");
    const key = line.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    lines.push(line);
    if (lines.length >= 2) break;
  }

  if (lines.length === 0) return "";
  if (lines.length === 1) return lines[0];
  return lines.map((line, i) => `${i + 1}. ${line}`).join("<br>");
}

export function resolveAvailableField(
  configuredName: string,
  availableFields: string[]
): string | null {
  const clean = configuredName.trim();
  if (!clean) return null;
  if (availableFields.includes(clean)) return clean;
  const lower = clean.toLowerCase();
  return availableFields.find((f) => f.toLowerCase() === lower) ?? null;
}

function sanitizeMediaFilename(filename: string): string {
  return filename.replace(/[\[\]<>:"/\\|?*\x00-\x1f]/g, "_").trim();
}

const KANJI_CHAR_RE = /[\u4e00-\u9faf\u3400-\u4dbf々〆ヵヶ]/;

function segmentsToAnkiFurigana(
  segments: RubySegment[],
  escape = false
): string {
  let out = "";
  for (const seg of segments) {
    const base = escape ? escapeHtml(seg.base) : seg.base;
    if (seg.ruby) {
      const ruby = escape ? escapeHtml(seg.ruby) : seg.ruby;
      if (out.length > 0 && !/[\s>]$/.test(out)) {
        out += " ";
      }
      out += `${base}[${ruby}]`;
    } else {
      out += base;
    }
  }
  return out;
}

export function buildExpressionFurigana(
  targetWord: string,
  readingHira: string,
  token?: SubtitleToken | null
): string {
  const cleanWord = targetWord.trim();
  const cleanReading = katakanaToHiragana(readingHira.trim());
  if (!cleanWord || !cleanReading || !KANJI_CHAR_RE.test(cleanWord)) {
    return "";
  }

  if (token && token.surface === cleanWord && token.segments.length > 0) {
    const formatted = segmentsToAnkiFurigana(token.segments, false);
    if (formatted.includes("[")) {
      return formatted;
    }
  }

  let prefixLen = 0;
  while (
    prefixLen < cleanWord.length &&
    prefixLen < cleanReading.length &&
    cleanWord[prefixLen] === cleanReading[prefixLen] &&
    !KANJI_CHAR_RE.test(cleanWord[prefixLen])
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < cleanWord.length - prefixLen &&
    suffixLen < cleanReading.length - prefixLen &&
    cleanWord[cleanWord.length - 1 - suffixLen] ===
      cleanReading[cleanReading.length - 1 - suffixLen] &&
    !KANJI_CHAR_RE.test(cleanWord[cleanWord.length - 1 - suffixLen])
  ) {
    suffixLen++;
  }

  const prefix = cleanWord.slice(0, prefixLen);
  const core = cleanWord.slice(prefixLen, cleanWord.length - suffixLen);
  const suffix = suffixLen > 0 ? cleanWord.slice(cleanWord.length - suffixLen) : "";
  const ruby = cleanReading.slice(prefixLen, cleanReading.length - suffixLen);

  if (!core || !ruby) {
    return `${cleanWord}[${cleanReading}]`;
  }
  return `${prefix}${prefix ? " " : ""}${core}[${ruby}]${suffix}`;
}

export function formatSentenceFurigana(
  cue: SubtitleCue,
  highlightSurface?: string,
  fallbackSurface?: string,
  highlightTokenIndex?: number
): string {
  if (!cue.tokens || cue.tokens.length === 0) return "";

  const cleanSurface = highlightSurface?.trim() || "";
  const cleanFallback = fallbackSurface?.trim() || "";
  const hasExactSurface =
    Boolean(cleanSurface) && cue.tokens.some((t) => t.surface === cleanSurface);
  let highlighted = false;
  let out = "";

  for (let tokIdx = 0; tokIdx < cue.tokens.length; tokIdx++) {
    const tok = cue.tokens[tokIdx];
    const formatted =
      tok.segments.length > 0
        ? segmentsToAnkiFurigana(tok.segments, true)
        : escapeHtml(tok.surface);

    const isMatch =
      !highlighted &&
      (highlightTokenIndex !== undefined
        ? tokIdx === highlightTokenIndex
        : hasExactSurface
          ? tok.surface === cleanSurface
          : Boolean(cleanFallback) &&
            (tok.surface === cleanFallback || tok.lemma === cleanFallback));
    if (isMatch) {
      highlighted = true;
      out += `<b>${formatted}</b>`;
      continue;
    }

    const startsWithBracketed = /^[^<\s]+\[/.test(formatted);
    if (startsWithBracketed && out.length > 0 && !/[\s>]$/.test(out)) {
      out += " ";
    }
    out += formatted;
  }

  return out;
}

function trimFuriganaStringByDirective(
  furigana: string,
  dir: CueTrimDirective
): string {
  let s = furigana.trim();
  if (dir.stripSpeakerPrefix) {
    const escaped = escapeHtml(dir.stripSpeakerPrefix);
    if (s.startsWith(escaped)) {
      s = s.slice(escaped.length).trim();
    }
  }
  if (dir.stripLeadingQuote) {
    const escaped = escapeHtml(dir.stripLeadingQuote);
    if (s.startsWith(escaped)) {
      s = s.slice(escaped.length).trim();
    }
  }
  if (dir.stripTrailingQuote) {
    const escaped = escapeHtml(dir.stripTrailingQuote);
    if (s.endsWith(escaped)) {
      s = s.slice(0, s.length - escaped.length).trim();
    }
  }
  return s;
}

function formatMergedSentenceFurigana(
  mergedCues: SubtitleCue[],
  activeCueId: string,
  highlightSurface?: string,
  fallbackSurface?: string
): string {
  if (!mergedCues.some((c) => c.tokens && c.tokens.length > 0)) {
    return "";
  }
  const directives = computeMergeDirectives(mergedCues);
  const hasActiveId = mergedCues.some((c) => c.id === activeCueId);
  const candidates = [highlightSurface?.trim(), fallbackSurface?.trim()].filter(
    (s): s is string => Boolean(s)
  );
  let didHighlight = false;
  const parts: string[] = [];

  for (let i = 0; i < mergedCues.length; i++) {
    const cue = mergedCues[i];
    const dir = directives[i];
    const isTarget = hasActiveId
      ? cue.id === activeCueId
      : !didHighlight &&
        candidates.some(
          (c) =>
            cue.text.includes(c) ||
            Boolean(cue.tokens?.some((t) => t.surface === c || t.lemma === c))
        );
    if (isTarget && !hasActiveId) {
      didHighlight = true;
    }
    if (cue.tokens && cue.tokens.length > 0) {
      const furi = formatSentenceFurigana(
        cue,
        isTarget ? highlightSurface : undefined,
        isTarget ? fallbackSurface : undefined
      );
      const trimmed = trimFuriganaStringByDirective(furi, dir);
      if (trimmed) parts.push(trimmed);
    } else {
      const plain = applyCueTrimText(cue.text, dir);
      if (plain) {
        parts.push(
          formatSentenceHtml(
            plain,
            isTarget ? highlightSurface : undefined,
            isTarget ? fallbackSurface : undefined
          )
        );
      }
    }
  }

  return parts.join(" ");
}

export interface LapisMetaFields {
  expressionFurigana?: string;
  expressionReading?: string;
  expressionAudioFilename?: string;
  sentenceFurigana?: string;
  pitchPosition?: string;
  pitchCategories?: string;
  freqSort?: string;
  frequency?: string;
  isSentenceCard?: boolean;
  isWordAndSentenceCard?: boolean;
}

export function buildAnkiNoteFields(params: {
  mapping: AnkiFieldMapping;
  availableFields: string[];
  targetWord: string;
  sentenceHtml: string;
  audioFilename?: string;
  screenshotFilename?: string;
  definitionsHtml: string;
  explanationText?: string;
  sentenceTranslationText?: string;
  lapisMeta?: LapisMetaFields;
}): Record<string, string> {
  const fields: Record<string, string> = {};

  const assign = (configuredField: string, value: string, preserveExisting = false) => {
    if (!value) return;
    const resolved = resolveAvailableField(
      configuredField,
      params.availableFields
    );
    if (resolved && !(preserveExisting && fields[resolved])) {
      fields[resolved] = value;
    }
  };

  assign(params.mapping.targetWord, escapeHtml(params.targetWord));
  assign(params.mapping.sentence, params.sentenceHtml);
  if (params.audioFilename) {
    const safeAudio = sanitizeMediaFilename(params.audioFilename);
    if (safeAudio) {
      assign(params.mapping.sentenceAudio, `[sound:${safeAudio}]`);
    }
  }
  if (params.screenshotFilename) {
    const safeImg = sanitizeMediaFilename(params.screenshotFilename);
    if (safeImg) {
      assign(
        params.mapping.screenshot,
        `<img class="koto-card-img" src="${escapeHtml(safeImg)}" style="display:block;width:min(780px,100%);max-width:min(780px,88vw);max-height:min(480px,54vh);height:auto;object-fit:contain;margin:12px auto;border-radius:10px;">`
      );
    }
  }
  assign(params.mapping.definitions, params.definitionsHtml);
  const translation = params.sentenceTranslationText?.trim() ?? "";
  const translationField = translation
    ? resolveAvailableField(params.mapping.sentenceTranslation ?? "", params.availableFields)
    : null;
  if (translationField) {
    assign(translationField, escapeHtml(sanitizeMigakuBrackets(translation)));
  }
  // Note types without a translation field (e.g. Lapis) get it appended to the explanation field
  const explanationText = [
    params.explanationText?.trim(),
    translation && !translationField ? `Translation: ${translation}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  if (explanationText) {
    const safeExp = sanitizeMigakuBrackets(explanationText, false);
    const htmlExp = escapeHtml(safeExp).replace(/\n/g, "<br>");
    assign(params.mapping.explanation, htmlExp);
  }

  if (params.lapisMeta) {
    assign("ExpressionFurigana", escapeHtml(params.lapisMeta.expressionFurigana ?? ""), true);
    assign("ExpressionReading", escapeHtml(params.lapisMeta.expressionReading ?? ""), true);
    if (params.lapisMeta.expressionAudioFilename) {
      const safeWordAudio = sanitizeMediaFilename(
        params.lapisMeta.expressionAudioFilename
      );
      if (safeWordAudio) {
        assign("ExpressionAudio", `[sound:${safeWordAudio}]`, true);
      }
    }
    assign("SentenceFurigana", params.lapisMeta.sentenceFurigana ?? "", true);
    assign("PitchPosition", escapeHtml(params.lapisMeta.pitchPosition ?? ""), true);
    assign("PitchCategories", escapeHtml(params.lapisMeta.pitchCategories ?? ""), true);
    assign("FreqSort", escapeHtml(params.lapisMeta.freqSort ?? ""), true);
    assign("Frequency", escapeHtml(params.lapisMeta.frequency ?? ""), true);
    if (params.lapisMeta.isSentenceCard) {
      assign("IsSentenceCard", "1", true);
    } else if (params.lapisMeta.isWordAndSentenceCard) {
      assign("IsWordAndSentenceCard", "1", true);
    }
  }

  return fields;
}

export interface WordCardMeta {
  primaryEntry: DictionaryEntry | null;
  readingHira: string;
  pitchPosition: string;
  pitchCategories: string;
  freqSort: string;
  frequency: string;
}

export function computeWordCardMeta(
  lookup: DictionaryLookupResponse | null,
  token: SubtitleToken | null
): WordCardMeta {
  const primaryEntry =
    lookup && lookup.entries.length > 0 ? pickPrimaryEntry(lookup, token) : null;
  const readingHira =
    primaryEntry?.kana[0] ??
    (token ? katakanaToHiragana(token.lemma_reading || token.reading || "") : "");
  const pitchNums =
    primaryEntry && primaryEntry.pitch.length > 0
      ? primaryEntry.pitch
      : lookup && lookup.pitch.length > 0
        ? lookup.pitch
        : token?.pitch ?? [];
  const freqVal =
    primaryEntry?.frequency ?? lookup?.frequency ?? token?.frequency ?? null;
  const kanaFreqVal =
    primaryEntry?.kana_frequency ??
    lookup?.kana_frequency ??
    token?.kana_frequency ??
    null;
  const effectiveFreq = freqVal ?? kanaFreqVal;
  return {
    primaryEntry,
    readingHira,
    pitchPosition: pitchNums.join(", "),
    pitchCategories: (primaryEntry?.senses[0]?.pos ?? []).join(", "),
    freqSort: effectiveFreq !== null ? String(effectiveFreq) : "",
    frequency:
      freqVal !== null
        ? `JPDB: ${freqVal}`
        : kanaFreqVal !== null
          ? `JPDB: ${kanaFreqVal}㋕`
          : "",
  };
}

function buildMeaningHint(entry: DictionaryEntry | null): string {
  if (!entry) return "";
  return entry.senses
    .slice(0, 3)
    .map((s) => s.glosses.slice(0, 3).join(", "))
    .filter(Boolean)
    .join("; ");
}

export function requestAiCardFields(
  token: SubtitleToken,
  lookup: DictionaryLookupResponse | null,
  sourceLine: string
): ReturnType<typeof generateAiCardFields> {
  const meta = computeWordCardMeta(lookup, token);
  return generateAiCardFields({
    targetWord: token.lemma || token.surface,
    surface: token.surface,
    reading: meta.readingHira || undefined,
    meaningHint: buildMeaningHint(meta.primaryEntry) || undefined,
    sourceLine: sourceLine.trim() || undefined,
    needDefinition: !meta.primaryEntry,
  });
}

// Uses fields generated from the popup if present, else auto-generates them when the mined line is just the word
export async function resolveAiCardFields(params: {
  settings: ExtensionSettings;
  token: SubtitleToken | null;
  lookup: DictionaryLookupResponse | null;
  lineText: string;
  lineTokens: SubtitleToken[];
  preset?: AiCardFields | null;
}): Promise<{ fields: AiCardFields | null; warning?: string }> {
  const { settings, token, lookup, lineText, lineTokens, preset } = params;
  if (preset) return { fields: preset };
  if (
    !token ||
    !settings.anki.aiFillWordOnly ||
    !isWordOnlyLine(lineText, lineTokens, token)
  ) {
    return { fields: null };
  }
  const res = await requestAiCardFields(token, lookup, lineText);
  return res.ok
    ? { fields: res.fields }
    : { fields: null, warning: `AI example skipped (${res.error})` };
}

export interface AiAppliedContent {
  sentenceHtml: string;
  sentenceFurigana: string;
  definitionsHtml: string;
  explanationText?: string;
  sentenceTranslationText?: string;
}

export function applyAiCardFields(
  base: AiAppliedContent,
  ai: AiCardFields | null,
  targetWord: string
): AiAppliedContent {
  if (!ai) return base;
  const sentenceHtml = formatSentenceHtml(ai.sentence, ai.wordInSentence, targetWord);
  return {
    sentenceHtml,
    sentenceFurigana:
      ai.tokens.length > 0
        ? formatSentenceFurigana(
            { id: "ai-sentence", start: 0, end: 0, text: ai.sentence, tokens: ai.tokens },
            ai.wordInSentence,
            targetWord
          )
        : sentenceHtml,
    definitionsHtml:
      base.definitionsHtml ||
      (ai.definition ? escapeHtml(sanitizeMigakuBrackets(ai.definition)) : ""),
    explanationText: base.explanationText?.trim() ? base.explanationText : ai.notes,
    sentenceTranslationText: ai.translation,
  };
}

export function withAiTag(tags: string[], ai: AiCardFields | null): string[] {
  return ai && !tags.includes(AI_SENTENCE_TAG) ? [...tags, AI_SENTENCE_TAG] : tags;
}

export type MineCardResult =
  | {
      ok: true;
      noteId: number;
      targetWord: string;
      audioIncluded: boolean;
      screenshotIncluded: boolean;
      warning?: string;
    }
  | { ok: false; error: string };

export async function mineSentenceToAnki(params: {
  video: HTMLVideoElement | null;
  mediaId: string;
  mediaSource: MediaSource;
  cue: SubtitleCue;
  allCues?: SubtitleCue[];
  offsetSeconds?: number;
  token: SubtitleToken | null;
  lookup: DictionaryLookupResponse | null;
  explanation?: string | null;
  aiFields?: AiCardFields | null;
  settings: ExtensionSettings;
  liveAudioBuffer?: LiveVideoAudioBuffer | null;
  recordMissingAudioSpan?: (winStart: number, winEnd: number) => Promise<boolean>;
  setOverlayHidden?: (hidden: boolean) => void;
}): Promise<MineCardResult> {
  const {
    video,
    mediaId,
    mediaSource,
    cue,
    allCues,
    offsetSeconds,
    token,
    lookup,
    explanation,
    aiFields,
    settings,
    liveAudioBuffer,
    recordMissingAudioSpan,
    setOverlayHidden,
  } = params;

  const modelFieldsRes = await invokeAnkiViaWorker<string[]>(
    "modelFieldNames",
    { modelName: settings.anki.noteType },
    settings.ankiConnectUrl
  );
  if (!modelFieldsRes.ok) {
    return {
      ok: false,
      error: `AnkiConnect error: ${modelFieldsRes.error}`,
    };
  }
  const availableFields = modelFieldsRes.result;
  if (!availableFields || availableFields.length === 0) {
    return {
      ok: false,
      error: `Note type "${settings.anki.noteType}" has no fields or was not found in Anki.`,
    };
  }

  const assembled = assembleSentenceContext(allCues ?? [cue], cue);
  const syncOffset = Number.isFinite(offsetSeconds) ? (offsetSeconds as number) : 0;
  const mediaStart = Math.max(0, assembled.start + syncOffset);
  const mediaEnd = Math.max(mediaStart + 0.1, assembled.end + syncOffset);
  const targetWord = token ? token.lemma || token.surface : assembled.text;
  const stamp = Date.now();
  const safeId = mediaId.replace(/[^a-zA-Z0-9_-]/g, "");

  const wordMeta = computeWordCardMeta(lookup, token);
  const readingHira = wordMeta.readingHira;
  // Started early so the LLM call overlaps screenshot/audio capture
  const aiPromise = resolveAiCardFields({
    settings,
    token,
    lookup,
    lineText: assembled.text,
    lineTokens: assembled.mergedCues.flatMap((c) => c.tokens ?? []),
    preset: aiFields,
  });

  let screenshotFilename: string | undefined;
  let audioFilename: string | undefined;
  let expressionAudioFilename: string | undefined;
  const warnings: string[] = [];

  if (settings.anki.includeScreenshot) {
    const [frame] = await Promise.all([
      captureVideoFrameWithFallback(video, 1280, setOverlayHidden),
      ensureAnkiCardImageStyling(
        settings.anki.noteType,
        settings.ankiConnectUrl
      ),
    ]);
    if (frame) {
      const candidateName = `koto_${safeId}_${stamp}.${frame.ext}`;
      const uploadImg = await invokeAnkiViaWorker<string>(
        "storeMediaFile",
        { filename: candidateName, data: frame.base64 },
        settings.ankiConnectUrl
      );
      if (uploadImg.ok) {
        screenshotFilename = candidateName;
      } else {
        warnings.push(`Screenshot skipped (${uploadImg.error})`);
      }
    } else {
      warnings.push("Screenshot blank/blocked");
    }
  }

  if (settings.anki.includeAudio) {
    const canSlice =
      mediaSource.kind === "youtube" ||
      (mediaSource.kind === "web" && mediaSource.supportsBackendAi) ||
      (mediaSource.kind === "local" && Boolean(mediaSource.filePath?.trim()));

    const hasExprAudioField =
      resolveAvailableField("ExpressionAudio", availableFields) !== null;
    const shouldFetchExprAudio = token !== null && hasExprAudioField;

    const exprAudioPromise =
      shouldFetchExprAudio && token
        ? fetchWordAudioViaWorker({
            kanji: (token.lemma || token.surface).trim(),
            kana: readingHira.trim(),
          })
        : Promise.resolve(null);

    const resolveSentenceAudio = async (): Promise<
      | { ok: true; base64: string; ext: "mp3" | "wav" }
      | { ok: false; error: string }
    > => {
      const padSec = settings.anki.audioPadMs / 1000;
      const winStart = Math.max(0, mediaStart - padSec);
      const winEnd = Math.min(
        winStart + 25,
        Math.max(winStart + 0.3, mediaEnd + padSec)
      );
      let didRecordSpan = false;
      let captureStartError: string | null = null;
      const extractTabAudio = () =>
        extractTabCaptureAudioViaWorker({
          mediaId,
          start: mediaStart,
          end: mediaEnd,
          padMs: settings.anki.audioPadMs,
        });

      // Stage 0: Migaku-style Tab Audio Capture (records real episode audio across DRM & non-DRM tabs)
      let tabRes = await extractTabAudio();
      if (!tabRes.ok && !tabRes.active && !canSlice && mediaSource.kind === "web") {
        // DRM/streaming sites have no other source of real audio: try to start capture on this tab now
        const started = await startTabAudioCaptureViaWorker();
        if (started.ok) {
          tabRes = await extractTabAudio();
        } else {
          captureStartError = started.error;
        }
      }
      if (tabRes.ok) {
        return { ok: true, base64: tabRes.base64, ext: tabRes.ext };
      }

      if (
        tabRes.active &&
        tabRes.reason === "insufficient_coverage" &&
        recordMissingAudioSpan
      ) {
        didRecordSpan = true;
        const recorded = await recordMissingAudioSpan(winStart, winEnd);
        if (recorded) {
          const retryRes = await extractTabAudio();
          if (retryRes.ok) {
            return { ok: true, base64: retryRes.base64, ext: retryRes.ext };
          }
        }
      }

      // Stage 1: Backend ffmpeg slice of the real media file/stream when available
      let sliceError: string | null = null;
      if (canSlice) {
        const sliceRes = await sliceAudioViaWorker({
          youtubeUrl:
            mediaSource.kind === "youtube"
              ? mediaSource.youtubeUrl
              : mediaSource.kind === "web"
                ? mediaSource.pageUrl
                : undefined,
          filePath:
            mediaSource.kind === "local"
              ? mediaSource.filePath?.trim()
              : undefined,
          start: mediaStart,
          end: mediaEnd,
          padMs: settings.anki.audioPadMs,
        });
        if (sliceRes.ok) {
          return { ok: true, base64: sliceRes.data.audio_base64, ext: "mp3" };
        }
        sliceError = sliceRes.error;
      }

      // Stage 2: In-browser rolling audio buffer for non-DRM <video> (local player without path, generic HTML5, etc.)
      let liveWav = liveAudioBuffer?.extractWindowWav(
        mediaStart,
        mediaEnd,
        settings.anki.audioPadMs
      );
      if (
        !liveWav &&
        !didRecordSpan &&
        liveAudioBuffer?.isCapturing() &&
        recordMissingAudioSpan
      ) {
        didRecordSpan = true;
        const recorded = await recordMissingAudioSpan(winStart, winEnd);
        if (recorded) {
          liveWav = liveAudioBuffer.extractWindowWav(
            mediaStart,
            mediaEnd,
            settings.anki.audioPadMs
          );
        }
      }
      if (liveWav) {
        const transcoded = await transcodeAudioViaWorker(liveWav.wavBase64);
        if (transcoded.ok) {
          return { ok: true, base64: transcoded.data.audio_base64, ext: "mp3" };
        }
        return { ok: true, base64: liveWav.wavBase64, ext: "wav" };
      }

      // No real episode audio could be captured: never substitute synthesized TTS for the sentence
      if (!tabRes.active && !canSlice && mediaSource.kind === "web") {
        return {
          ok: false,
          error: `Tab Audio Capture is off${
            captureStartError ? ` (${captureStartError})` : ""
          } — click the KotoImmerse toolbar icon or press Alt+Shift+K on this tab, then mine again`,
        };
      }
      return {
        ok: false,
        error:
          sliceError ??
          "no audible episode audio captured for this line (check the subtitle sync offset)",
      };
    };

    const [exprAudioRes, sentenceAudioRes] = await Promise.all([
      exprAudioPromise,
      resolveSentenceAudio(),
    ]);

    if (exprAudioRes?.ok) {
      const candidateWordAudio = `koto_word_${safeId}_${stamp}.mp3`;
      const uploadWordAudio = await invokeAnkiViaWorker<string>(
        "storeMediaFile",
        {
          filename: candidateWordAudio,
          data: exprAudioRes.data.audio_base64,
        },
        settings.ankiConnectUrl
      );
      if (uploadWordAudio.ok) {
        expressionAudioFilename = candidateWordAudio;
      }
    }

    if (sentenceAudioRes.ok) {
      const candidateAudio = `koto_${safeId}_${stamp}.${sentenceAudioRes.ext}`;
      const uploadAudio = await invokeAnkiViaWorker<string>(
        "storeMediaFile",
        {
          filename: candidateAudio,
          data: sentenceAudioRes.base64,
        },
        settings.ankiConnectUrl
      );
      if (uploadAudio.ok) {
        audioFilename = candidateAudio;
      } else {
        warnings.push(`Audio upload skipped (${uploadAudio.error})`);
      }
    } else {
      warnings.push(`Sentence audio skipped: ${sentenceAudioRes.error}`);
    }
  }

  const ai = await aiPromise;
  if (ai.warning) warnings.push(ai.warning);
  const content = applyAiCardFields(
    {
      sentenceHtml: formatMergedSentenceHtml(
        assembled.mergedCues,
        cue.id,
        token?.surface,
        token?.lemma
      ),
      sentenceFurigana: formatMergedSentenceFurigana(
        assembled.mergedCues,
        cue.id,
        token?.surface,
        token?.lemma
      ),
      definitionsHtml: formatDefinitionsHtml(lookup, token),
      explanationText: explanation ?? undefined,
    },
    ai.fields,
    targetWord
  );

  const isSentenceOnly =
    token === null &&
    resolveAvailableField("IsSentenceCard", availableFields) !== null;
  const isWordAndSentence =
    !isSentenceOnly &&
    token !== null &&
    resolveAvailableField("IsWordAndSentenceCard", availableFields) !== null;

  const fields = buildAnkiNoteFields({
    mapping: settings.anki.fields,
    availableFields,
    targetWord,
    sentenceHtml: content.sentenceHtml,
    audioFilename,
    screenshotFilename,
    definitionsHtml: content.definitionsHtml,
    explanationText: content.explanationText,
    sentenceTranslationText: content.sentenceTranslationText,
    lapisMeta: {
      expressionFurigana: isSentenceOnly
        ? ""
        : buildExpressionFurigana(targetWord, readingHira, token),
      expressionReading: isSentenceOnly ? "" : readingHira,
      expressionAudioFilename,
      sentenceFurigana: content.sentenceFurigana,
      pitchPosition: wordMeta.pitchPosition,
      pitchCategories: wordMeta.pitchCategories,
      freqSort: wordMeta.freqSort,
      frequency: wordMeta.frequency,
      isSentenceCard: isSentenceOnly,
      isWordAndSentenceCard: isWordAndSentence,
    },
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
        options: {
          allowDuplicate: false,
        },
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
    audioIncluded: Boolean(audioFilename || expressionAudioFilename),
    screenshotIncluded: Boolean(screenshotFilename),
    warning: warnings.length > 0 ? warnings.join("; ") : undefined,
  };
}
