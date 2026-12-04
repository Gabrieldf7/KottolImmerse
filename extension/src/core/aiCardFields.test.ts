import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  type DictionaryLookupResponse,
  type ExtensionSettings,
  type SubtitleCue,
  type SubtitleToken,
} from "../types/subtitle";
import { isWordOnlyLine, type AiCardFields } from "./aiCardFields";
import { invokeAnkiViaWorker } from "./ankiClient";
import { mineSentenceToAnki } from "./ankiMiner";
import {
  fetchTtsAudioViaWorker,
  fetchWordAudioViaWorker,
  generateCardAiViaWorker,
  tokenizeCuesViaWorker,
} from "./backendClient";
import { mineTextToAnki, type TextMiningTarget } from "./textMiner";

vi.mock("./ankiClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ankiClient")>()),
  invokeAnkiViaWorker: vi.fn(),
  ensureAnkiCardImageStyling: vi.fn(),
}));
vi.mock("./backendClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./backendClient")>()),
  fetchWordAudioViaWorker: vi.fn(),
  fetchTtsAudioViaWorker: vi.fn(),
  generateCardAiViaWorker: vi.fn(),
  tokenizeCuesViaWorker: vi.fn(),
}));

const LAPIS_FIELDS = [
  "Expression",
  "ExpressionFurigana",
  "ExpressionReading",
  "ExpressionAudio",
  "MainDefinition",
  "Sentence",
  "SentenceFurigana",
  "SentenceAudio",
  "Picture",
  "IsWordAndSentenceCard",
  "IsSentenceCard",
  "MiscInfo",
];

function tok(surface: string, pos: string, extra: Partial<SubtitleToken> = {}): SubtitleToken {
  return {
    surface,
    lemma: surface,
    reading: "",
    lemma_reading: "",
    pos,
    is_content: !pos.startsWith("補助記号"),
    segments: [{ base: surface }],
    pitch: [],
    frequency: null,
    kana_frequency: null,
    ...extra,
  };
}

const oishii = (): SubtitleToken =>
  tok("美味しい", "形容詞", {
    reading: "オイシイ",
    lemma_reading: "オイシイ",
    segments: [{ base: "美味", ruby: "おい" }, { base: "しい" }],
  });

const AI_SENTENCE_TOKENS: SubtitleToken[] = [
  tok("この", "連体詞"),
  tok("料理", "名詞", { segments: [{ base: "料理", ruby: "りょうり" }] }),
  tok("は", "助詞"),
  oishii(),
  tok("。", "補助記号"),
];

const lookup: DictionaryLookupResponse = {
  query: "美味しい",
  reading: "おいしい",
  pitch: [0],
  frequency: 900,
  kana_frequency: null,
  entries: [
    {
      id: 1,
      kanji: ["美味しい"],
      kana: ["おいしい"],
      common: true,
      pitch: [0],
      frequency: 900,
      kana_frequency: null,
      senses: [{ pos: ["adj-i"], glosses: ["delicious", "tasty"] }],
    },
  ],
};

function wordOnlyTarget(): TextMiningTarget {
  const word = oishii();
  return {
    sentence: "美味しい！",
    tokens: [word, tok("！", "補助記号")],
    token: word,
    tokenIndex: 0,
    tokenStart: 0,
    tokenEnd: 4,
  };
}

function withAnki(patch: Partial<ExtensionSettings["anki"]>): ExtensionSettings {
  return { ...DEFAULT_SETTINGS, anki: { ...DEFAULT_SETTINGS.anki, ...patch } };
}

describe("isWordOnlyLine", () => {
  it("accepts the bare word with punctuation, particles or auxiliaries", () => {
    const word = oishii();
    expect(isWordOnlyLine("美味しい！", [word, tok("！", "補助記号")], word)).toBe(true);
    const iku = tok("行く", "動詞");
    expect(isWordOnlyLine("行くぞ", [iku, tok("ぞ", "助詞")], iku)).toBe(true);
    const sugoi = tok("すごい", "形容詞");
    expect(
      isWordOnlyLine("すごい、すごい！", [sugoi, tok("、", "補助記号"), sugoi, tok("！", "補助記号")], sugoi)
    ).toBe(true);
  });

  it("rejects lines with other content words", () => {
    const neko = tok("猫", "名詞");
    const line = [neko, tok("が", "助詞"), tok("好き", "形状詞"), tok("。", "補助記号")];
    expect(isWordOnlyLine("猫が好き。", line, neko)).toBe(false);
  });

  it("falls back to text comparison without tokens", () => {
    const neko = tok("猫", "名詞");
    expect(isWordOnlyLine("「猫」…", [], neko)).toBe(true);
    expect(isWordOnlyLine("猫だよ", [], neko)).toBe(false);
  });
});

describe("AI card fields", () => {
  const invoke = vi.mocked(invokeAnkiViaWorker);
  const generate = vi.mocked(generateCardAiViaWorker);
  const tokenize = vi.mocked(tokenizeCuesViaWorker);
  let modelFields = LAPIS_FIELDS;

  const addedNote = () => {
    const addCall = invoke.mock.calls.filter(([action]) => action === "addNote").at(-1);
    return (addCall?.[1] as { note: { fields: Record<string, string>; tags: string[] } }).note;
  };

  beforeEach(() => {
    modelFields = LAPIS_FIELDS;
    vi.mocked(fetchWordAudioViaWorker).mockResolvedValue({ ok: false, error: "offline" });
    vi.mocked(fetchTtsAudioViaWorker).mockReset();
    vi.mocked(fetchTtsAudioViaWorker).mockResolvedValue({
      ok: true,
      data: {
        filename: "tts.mp3",
        mime_type: "audio/mpeg",
        source: "edge-tts",
        audio_base64: "VFRT",
      },
    });
    invoke.mockReset();
    invoke.mockImplementation(async (action: string) => {
      if (action === "modelFieldNames") return { ok: true, result: modelFields } as never;
      if (action === "storeMediaFile") return { ok: true, result: "stored" } as never;
      if (action === "addNote") return { ok: true, result: 77 } as never;
      return { ok: false, error: `unexpected ${action}` };
    });
    generate.mockReset();
    generate.mockResolvedValue({
      ok: true,
      data: {
        sentence: "この料理は美味しい。",
        word_in_sentence: "美味しい",
        translation: "This dish is delicious.",
        definition: "",
        notes: "Everyday word for tasty food.",
        model: "m",
        provider: "p",
      },
    });
    tokenize.mockReset();
    tokenize.mockResolvedValue([{ id: "ai-sentence", tokens: AI_SENTENCE_TOKENS }]);
  });

  it("fills sentence, furigana, sentence audio, notes and translation for a word-only text line", async () => {
    const res = await mineTextToAnki({ settings: DEFAULT_SETTINGS, target: wordOnlyTarget(), lookup });

    expect(res.ok).toBe(true);
    expect(res.ok && res.audioIncluded).toBe(true);
    expect(generate).toHaveBeenCalledWith({
      targetWord: "美味しい",
      surface: "美味しい",
      reading: "おいしい",
      meaningHint: "delicious, tasty",
      sourceLine: "美味しい！",
      needDefinition: false,
    });
    expect(vi.mocked(fetchTtsAudioViaWorker)).toHaveBeenCalledWith("この料理は美味しい。");
    const storeCall = invoke.mock.calls.find(([action]) => action === "storeMediaFile");
    const storedName = (storeCall?.[1] as { filename: string }).filename;
    expect(storedName).toMatch(/^koto_ai_sent_\d+\.mp3$/);

    const note = addedNote();
    expect(note.fields.Sentence).toBe("この料理は<b>美味しい</b>。");
    expect(note.fields.SentenceFurigana).toBe("この 料理[りょうり]は<b>美味[おい]しい</b>。");
    expect(note.fields.SentenceAudio).toBe(`[sound:${storedName}]`);
    expect(note.fields.MainDefinition).toBe("delicious, tasty");
    expect(note.fields.MiscInfo).toBe(
      "Everyday word for tasty food.<br><br>Translation: This dish is delicious."
    );
    expect(note.tags).toEqual([...DEFAULT_SETTINGS.anki.tags, "ai-sentence"]);
  });

  it("still adds the AI-generated text card with a warning if TTS audio fails", async () => {
    vi.mocked(fetchTtsAudioViaWorker).mockResolvedValueOnce({ ok: false, error: "tts offline" });
    const res = await mineTextToAnki({ settings: DEFAULT_SETTINGS, target: wordOnlyTarget(), lookup });

    expect(res.ok).toBe(true);
    expect(res.ok && res.warning).toContain("Sentence audio unavailable (tts offline)");
    expect(addedNote().fields.Sentence).toBe("この料理は<b>美味しい</b>。");
    expect(addedNote().fields.SentenceAudio).toBeUndefined();
  });

  it("writes the translation to the mapped field and uses the AI definition when JMdict has none", async () => {
    modelFields = [...LAPIS_FIELDS, "SentenceTranslation"];
    generate.mockResolvedValueOnce({
      ok: true,
      data: {
        sentence: "この料理は美味しい。",
        word_in_sentence: "美味しい",
        translation: "This dish is delicious.",
        definition: "tasty [food]",
        notes: "",
        model: "m",
        provider: "p",
      },
    });
    const settings = withAnki({
      fields: { ...DEFAULT_SETTINGS.anki.fields, sentenceTranslation: "SentenceTranslation" },
    });
    await mineTextToAnki({ settings, target: wordOnlyTarget(), lookup: null });

    expect(generate.mock.calls[0][0]).toMatchObject({ needDefinition: true });
    const note = addedNote();
    expect(note.fields.SentenceTranslation).toBe("This dish is delicious.");
    expect(note.fields.MainDefinition).toBe("tasty (food)");
    expect(note.fields.MiscInfo).toBeUndefined();
  });

  it("keeps the Explain output over AI notes", async () => {
    await mineTextToAnki({
      settings: DEFAULT_SETTINGS,
      target: wordOnlyTarget(),
      lookup,
      explanation: "Explained.",
    });
    expect(addedNote().fields.MiscInfo).toBe("Explained.<br><br>Translation: This dish is delicious.");
  });

  it("does not call the AI for full sentences or when the setting is off", async () => {
    const neko = tok("猫", "名詞");
    const target: TextMiningTarget = {
      sentence: "猫が好き。",
      tokens: [neko, tok("が", "助詞"), tok("好き", "形状詞"), tok("。", "補助記号")],
      token: neko,
      tokenIndex: 0,
      tokenStart: 0,
      tokenEnd: 1,
    };
    await mineTextToAnki({ settings: DEFAULT_SETTINGS, target, lookup: null });
    await mineTextToAnki({ settings: withAnki({ aiFillWordOnly: false }), target: wordOnlyTarget(), lookup });

    expect(generate).not.toHaveBeenCalled();
    expect(vi.mocked(fetchTtsAudioViaWorker)).not.toHaveBeenCalled();
    expect(addedNote().fields.Sentence).toBe("<b>美味しい</b>！");
    expect(addedNote().tags).toEqual(DEFAULT_SETTINGS.anki.tags);
  });

  it("uses fields generated from the popup on any line without calling the AI again", async () => {
    const preset: AiCardFields = {
      sentence: "この料理は美味しい。",
      wordInSentence: "美味しい",
      translation: "This dish is delicious.",
      definition: "",
      notes: "",
      tokens: [],
    };
    await mineTextToAnki({
      settings: withAnki({ aiFillWordOnly: false }),
      target: wordOnlyTarget(),
      lookup,
      aiFields: preset,
    });
    expect(generate).not.toHaveBeenCalled();
    expect(addedNote().fields.Sentence).toBe("この料理は<b>美味しい</b>。");
    expect(addedNote().fields.SentenceFurigana).toBe("この料理は<b>美味しい</b>。");
  });

  it("still adds the original card with a warning when the AI fails", async () => {
    generate.mockResolvedValueOnce({ ok: false, error: "LLM_API_KEY is not configured" });
    const res = await mineTextToAnki({ settings: DEFAULT_SETTINGS, target: wordOnlyTarget(), lookup });

    expect(res).toMatchObject({ ok: true });
    expect(res.ok && res.warning).toContain("AI example skipped (LLM_API_KEY is not configured)");
    expect(addedNote().fields.Sentence).toBe("<b>美味しい</b>！");
    expect(addedNote().tags).toEqual(DEFAULT_SETTINGS.anki.tags);
  });

  it("fills a video card mined from a word-only subtitle line", async () => {
    const word = oishii();
    const cue: SubtitleCue = {
      id: "c1",
      start: 10,
      end: 11,
      text: "美味しい！",
      tokens: [word, tok("！", "補助記号")],
    };
    const res = await mineSentenceToAnki({
      video: null,
      mediaId: "vid",
      mediaSource: { kind: "youtube", youtubeUrl: "https://www.youtube.com/watch?v=x" } as never,
      cue,
      allCues: [cue],
      token: word,
      lookup,
      settings: withAnki({ includeAudio: false, includeScreenshot: false }),
    });

    expect(res.ok).toBe(true);
    const note = addedNote();
    expect(note.fields.Sentence).toBe("この料理は<b>美味しい</b>。");
    expect(note.fields.SentenceFurigana).toBe("この 料理[りょうり]は<b>美味[おい]しい</b>。");
    expect(note.fields.MiscInfo).toContain("Translation: This dish is delicious.");
    expect(note.tags).toContain("ai-sentence");
  });
});
