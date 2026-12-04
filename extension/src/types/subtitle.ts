export interface RubySegment {
  base: string;
  ruby?: string;
}

export interface SubtitleToken {
  surface: string;
  lemma: string;
  reading: string;
  lemma_reading: string;
  pos: string;
  is_content: boolean;
  segments: RubySegment[];
  pitch: number[];
  frequency: number | null;
  kana_frequency: number | null;
}

export interface SubtitleCue {
  id: string;
  start: number;
  end: number;
  text: string;
  segments?: RubySegment[];
  tokens?: SubtitleToken[];
}

export interface DictionarySense {
  pos: string[];
  glosses: string[];
}

export interface DictionaryEntry {
  id: number;
  kanji: string[];
  kana: string[];
  common: boolean;
  pitch: number[];
  frequency: number | null;
  kana_frequency: number | null;
  senses: DictionarySense[];
}

export interface DictionaryLookupResponse {
  query: string;
  reading: string | null;
  pitch: number[];
  frequency: number | null;
  kana_frequency: number | null;
  entries: DictionaryEntry[];
}

export type WordStatus = "known" | "learning" | "unknown" | "ignored";

export interface WordStatusRecord {
  lemma: string;
  status: WordStatus;
  source: "anki" | "manual";
  updatedAt: number;
}

export interface AnkiSyncStats {
  known: number;
  learning: number;
  ignored: number;
}

export interface AnkiSyncConfig {
  decks: string[];
  expressionFields: string[];
  knownIntervalDays: number;
  lastSyncAt: number | null;
  lastSyncStats: AnkiSyncStats | null;
}

export interface AnkiFieldMapping {
  targetWord: string;
  sentence: string;
  sentenceAudio: string;
  definitions: string;
  screenshot: string;
  explanation: string;
  sentenceTranslation: string;
}

export interface AnkiConfig {
  deckName: string;
  noteType: string;
  includeAudio: boolean;
  includeScreenshot: boolean;
  audioPadMs: number;
  aiFillWordOnly: boolean;
  tags: string[];
  fields: AnkiFieldMapping;
}

export type WhisperModelPreference =
  | "auto"
  | "large-v3"
  | "anime-whisper"
  | "large-v3-turbo"
  | "kotoba-v2.2";

export const CURRENT_ANKI_PRESET_VERSION = 3;

export const LAPIS_FIELD_MAPPING: AnkiFieldMapping = {
  targetWord: "Expression",
  sentence: "Sentence",
  sentenceAudio: "SentenceAudio",
  definitions: "MainDefinition",
  screenshot: "Picture",
  explanation: "MiscInfo",
  sentenceTranslation: "",
};

export const MIGAKU_FIELD_MAPPING: AnkiFieldMapping = {
  targetWord: "Target Word",
  sentence: "Sentence",
  sentenceAudio: "Sentence Audio",
  definitions: "Definitions",
  screenshot: "Screenshot",
  explanation: "Explanation",
  sentenceTranslation: "Translation",
};

export const JPMN_FIELD_MAPPING: AnkiFieldMapping = {
  targetWord: "Word",
  sentence: "Sentence",
  sentenceAudio: "SentenceAudio",
  definitions: "PrimaryDefinition",
  screenshot: "Picture",
  explanation: "AdditionalNotes",
  sentenceTranslation: "",
};

export function getPresetFieldsForNoteType(
  noteType: string
): AnkiFieldMapping | null {
  const lower = noteType.trim().toLowerCase();
  if (lower.startsWith("lapis")) {
    return { ...LAPIS_FIELD_MAPPING };
  }
  if (lower.includes("migaku")) {
    return { ...MIGAKU_FIELD_MAPPING };
  }
  if (lower.includes("jp mining note") || lower.includes("jpmn")) {
    return { ...JPMN_FIELD_MAPPING };
  }
  return null;
}

export type TextScannerModifier = "shift" | "alt" | "ctrl";

export const TEXT_SCANNER_MODIFIERS: TextScannerModifier[] = ["shift", "alt", "ctrl"];

export interface ExtensionSettings {
  overlayEnabled: boolean;
  showFurigana: boolean;
  hoverToPause: boolean;
  autoPause: boolean;
  hotkeysEnabled: boolean;
  highlightWordStatus: boolean;
  hideNativeCaptions: boolean;
  whisperModel: WhisperModelPreference;
  textScannerEnabled: boolean;
  textScannerModifier: TextScannerModifier;
  ankiPresetVersion?: number;
  backendUrl: string;
  ankiConnectUrl: string;
  anki: AnkiConfig;
  ankiSync: AnkiSyncConfig;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  overlayEnabled: true,
  showFurigana: true,
  hoverToPause: true,
  autoPause: false,
  hotkeysEnabled: true,
  highlightWordStatus: true,
  hideNativeCaptions: true,
  whisperModel: "auto",
  textScannerEnabled: true,
  textScannerModifier: "shift",
  ankiPresetVersion: CURRENT_ANKI_PRESET_VERSION,
  backendUrl: "http://127.0.0.1:8000",
  ankiConnectUrl: "http://127.0.0.1:8765",
  anki: {
    deckName: "Mining",
    noteType: "Lapis",
    includeAudio: true,
    includeScreenshot: true,
    audioPadMs: 500,
    aiFillWordOnly: true,
    tags: ["kotoimmerse"],
    fields: { ...LAPIS_FIELD_MAPPING },
  },
  ankiSync: {
    decks: [],
    expressionFields: [
      "Target Word",
      "Expression",
      "ExpressionFurigana",
      "Word",
      "Vocabulary",
      "Japanese",
      "Vocab",
      "Kanji",
      "Front",
    ],
    knownIntervalDays: 21,
    lastSyncAt: null,
    lastSyncStats: null,
  },
};

export function normalizeExtensionSettings(
  raw?: Partial<ExtensionSettings> | null
): { settings: ExtensionSettings; migrated: boolean } {
  const merged: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    ...(raw ?? {}),
    hideNativeCaptions:
      raw?.hideNativeCaptions ?? DEFAULT_SETTINGS.hideNativeCaptions,
    whisperModel: raw?.whisperModel ?? DEFAULT_SETTINGS.whisperModel,
    textScannerEnabled:
      typeof raw?.textScannerEnabled === "boolean"
        ? raw.textScannerEnabled
        : DEFAULT_SETTINGS.textScannerEnabled,
    textScannerModifier: TEXT_SCANNER_MODIFIERS.includes(
      raw?.textScannerModifier as TextScannerModifier
    )
      ? (raw?.textScannerModifier as TextScannerModifier)
      : DEFAULT_SETTINGS.textScannerModifier,
    anki: {
      ...DEFAULT_SETTINGS.anki,
      ...(raw?.anki ?? {}),
      fields: {
        ...DEFAULT_SETTINGS.anki.fields,
        ...(raw?.anki?.fields ?? {}),
      },
    },
    ankiSync: {
      ...DEFAULT_SETTINGS.ankiSync,
      ...(raw?.ankiSync ?? {}),
    },
  };

  const rawPad = Number(merged.anki.audioPadMs);
  const clampedPad = Number.isFinite(rawPad)
    ? Math.max(0, Math.min(3000, Math.round(rawPad)))
    : DEFAULT_SETTINGS.anki.audioPadMs;
  merged.anki.audioPadMs = clampedPad;

  if (!raw) {
    return { settings: merged, migrated: false };
  }

  const version = raw.ankiPresetVersion ?? 1;
  const shouldUpgradePad =
    raw.anki?.audioPadMs === undefined || raw.anki?.audioPadMs === 150;

  if (version < 2) {
    const prevDeck = raw.anki?.deckName?.trim();
    const migratedDeck =
      !prevDeck || prevDeck === "Japanese::Mining" ? "Mining" : prevDeck;
    return {
      migrated: true,
      settings: {
        ...merged,
        ankiPresetVersion: CURRENT_ANKI_PRESET_VERSION,
        anki: {
          ...merged.anki,
          deckName: migratedDeck,
          noteType: "Lapis",
          audioPadMs: shouldUpgradePad ? 500 : clampedPad,
          fields: { ...LAPIS_FIELD_MAPPING },
        },
      },
    };
  }

  if (version < CURRENT_ANKI_PRESET_VERSION) {
    return {
      migrated: true,
      settings: {
        ...merged,
        ankiPresetVersion: CURRENT_ANKI_PRESET_VERSION,
        anki: {
          ...merged.anki,
          audioPadMs: shouldUpgradePad ? 500 : clampedPad,
        },
      },
    };
  }

  return { settings: merged, migrated: false };
}
