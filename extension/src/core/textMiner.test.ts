import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  normalizeExtensionSettings,
  type DictionaryLookupResponse,
  type SubtitleToken,
} from "../types/subtitle";
import { invokeAnkiViaWorker } from "./ankiClient";
import { fetchTtsAudioViaWorker, fetchWordAudioViaWorker } from "./backendClient";
import { buildTextMinedNoteFields, mineTextToAnki, type TextMiningTarget } from "./textMiner";

vi.mock("./ankiClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ankiClient")>()),
  invokeAnkiViaWorker: vi.fn(),
}));
vi.mock("./backendClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./backendClient")>()),
  fetchWordAudioViaWorker: vi.fn(),
  fetchTtsAudioViaWorker: vi.fn(),
}));

const LAPIS_FIELDS = [
  "Expression",
  "ExpressionFurigana",
  "ExpressionReading",
  "ExpressionAudio",
  "SelectionText",
  "MainDefinition",
  "Sentence",
  "SentenceFurigana",
  "SentenceAudio",
  "Picture",
  "Glossary",
  "IsWordAndSentenceCard",
  "IsClickCard",
  "IsSentenceCard",
  "PitchPosition",
  "PitchCategories",
  "Frequency",
  "FreqSort",
  "MiscInfo",
];

function tok(surface: string, extra: Partial<SubtitleToken> = {}): SubtitleToken {
  return {
    surface,
    lemma: surface,
    reading: "",
    lemma_reading: "",
    pos: "助詞",
    is_content: true,
    segments: [{ base: surface }],
    pitch: [],
    frequency: null,
    kana_frequency: null,
    ...extra,
  };
}

const neko = (): SubtitleToken =>
  tok("猫", {
    reading: "ネコ",
    lemma_reading: "ネコ",
    pos: "名詞",
    segments: [{ base: "猫", ruby: "ねこ" }],
  });

// "猫は猫が好き。" with the second 猫 hovered
const target: TextMiningTarget = {
  sentence: "猫は猫が好き。",
  tokens: [
    neko(),
    tok("は"),
    neko(),
    tok("が"),
    tok("好き", { pos: "形状詞", segments: [{ base: "好", ruby: "す" }, { base: "き" }] }),
    tok("。", { pos: "補助記号" }),
  ],
  token: neko(),
  tokenIndex: 2,
  tokenStart: 2,
  tokenEnd: 3,
};

const lookup: DictionaryLookupResponse = {
  query: "猫",
  reading: "ねこ",
  pitch: [1],
  frequency: 2000,
  kana_frequency: null,
  entries: [
    {
      id: 1,
      kanji: ["猫"],
      kana: ["ねこ"],
      common: true,
      pitch: [1],
      frequency: 2000,
      kana_frequency: null,
      senses: [{ pos: ["noun"], glosses: ["cat"] }],
    },
  ],
};

describe("buildTextMinedNoteFields", () => {
  it("builds a Lapis word+sentence card bolding the hovered occurrence, with no sentence media", () => {
    const { fields, targetWord } = buildTextMinedNoteFields({
      settings: DEFAULT_SETTINGS,
      availableFields: LAPIS_FIELDS,
      target,
      lookup,
      expressionAudioFilename: "koto_word.mp3",
    });

    expect(targetWord).toBe("猫");
    expect(fields.Expression).toBe("猫");
    expect(fields.ExpressionReading).toBe("ねこ");
    expect(fields.ExpressionFurigana).toBe("猫[ねこ]");
    expect(fields.ExpressionAudio).toBe("[sound:koto_word.mp3]");
    expect(fields.Sentence).toBe("猫は<b>猫</b>が好き。");
    expect(fields.SentenceFurigana).toBe("猫[ねこ]は<b>猫[ねこ]</b>が 好[す]き。");
    expect(fields.MainDefinition).toBe("cat");
    expect(fields.IsWordAndSentenceCard).toBe("1");
    expect(fields.IsSentenceCard).toBeUndefined();
    expect(fields.PitchPosition).toBe("1");
    expect(fields.FreqSort).toBe("2000");
    expect(fields.Frequency).toBe("JPDB: 2000");
    expect(fields.SentenceAudio).toBeUndefined();
    expect(fields.Picture).toBeUndefined();
  });
});

describe("mineTextToAnki", () => {
  const invoke = vi.mocked(invokeAnkiViaWorker);
  const wordAudio = vi.mocked(fetchWordAudioViaWorker);

  beforeEach(() => {
    invoke.mockReset();
    wordAudio.mockReset();
    invoke.mockImplementation(async (action: string) => {
      if (action === "modelFieldNames") return { ok: true, result: LAPIS_FIELDS } as never;
      if (action === "storeMediaFile") return { ok: true, result: "stored" } as never;
      if (action === "addNote") return { ok: true, result: 4242 } as never;
      return { ok: false, error: `unexpected ${action}` };
    });
    wordAudio.mockResolvedValue({
      ok: true,
      data: { filename: "w.mp3", mime_type: "audio/mpeg", source: "lp101", audio_base64: "QUJD" },
    });
  });

  it("adds the note with ExpressionAudio and never synthesizes SentenceAudio", async () => {
    const res = await mineTextToAnki({ settings: DEFAULT_SETTINGS, target, lookup });

    expect(res).toMatchObject({ ok: true, noteId: 4242, targetWord: "猫", screenshotIncluded: false });
    expect(wordAudio).toHaveBeenCalledWith({ kanji: "猫", kana: "ねこ" });
    expect(vi.mocked(fetchTtsAudioViaWorker)).not.toHaveBeenCalled();

    const storeCalls = invoke.mock.calls.filter(([action]) => action === "storeMediaFile");
    expect(storeCalls).toHaveLength(1);
    const storedName = (storeCalls[0][1] as { filename: string }).filename;
    expect(storedName).toMatch(/^koto_word_text_\d+\.mp3$/);

    const addCall = invoke.mock.calls.find(([action]) => action === "addNote");
    const note = (addCall?.[1] as { note: { deckName: string; modelName: string; fields: Record<string, string> } }).note;
    expect(note.deckName).toBe(DEFAULT_SETTINGS.anki.deckName);
    expect(note.modelName).toBe("Lapis");
    expect(note.fields.ExpressionAudio).toBe(`[sound:${storedName}]`);
    expect(note.fields.Sentence).toBe("猫は<b>猫</b>が好き。");
    expect(note.fields.IsWordAndSentenceCard).toBe("1");
    expect(note.fields.SentenceAudio).toBeUndefined();
    expect(note.fields.Picture).toBeUndefined();
  });

  it("still adds the card when word audio is unavailable", async () => {
    wordAudio.mockResolvedValue({ ok: false, error: "offline" });
    const res = await mineTextToAnki({ settings: DEFAULT_SETTINGS, target, lookup });

    expect(res).toMatchObject({ ok: true, audioIncluded: false });
    const addCall = invoke.mock.calls.find(([action]) => action === "addNote");
    const fields = (addCall?.[1] as { note: { fields: Record<string, string> } }).note.fields;
    expect(fields.ExpressionAudio).toBeUndefined();
    expect(fields.SentenceAudio).toBeUndefined();
  });
});

describe("text scanner settings", () => {
  it("defaults to enabled with Shift and rejects unknown modifiers", () => {
    expect(normalizeExtensionSettings({}).settings).toMatchObject({
      textScannerEnabled: true,
      textScannerModifier: "shift",
    });
    const raw = { textScannerEnabled: false, textScannerModifier: "meta" } as never;
    expect(normalizeExtensionSettings(raw).settings).toMatchObject({
      textScannerEnabled: false,
      textScannerModifier: "shift",
    });
  });
});
