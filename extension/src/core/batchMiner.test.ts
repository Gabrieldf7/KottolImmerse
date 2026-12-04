import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type SubtitleToken } from "../types/subtitle";
import { invokeAnkiViaWorker } from "./ankiClient";
import {
  fetchTtsAudioViaWorker,
  fetchWordAudioViaWorker,
  generateCardAiViaWorker,
  tokenizeCuesViaWorker,
} from "./backendClient";
import {
  buildBatchWordToken,
  buildExistingNoteQuery,
  mineBatchWord,
  parseBatchWords,
} from "./batchMiner";
import { setManualWordStatus } from "./dictionaryDb";
import { lookupTokenDefinition } from "./tokenizerClient";

vi.mock("./ankiClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ankiClient")>()),
  invokeAnkiViaWorker: vi.fn(),
}));
vi.mock("./backendClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./backendClient")>()),
  fetchWordAudioViaWorker: vi.fn(),
  fetchTtsAudioViaWorker: vi.fn(),
  generateCardAiViaWorker: vi.fn(),
  tokenizeCuesViaWorker: vi.fn(),
}));
vi.mock("./tokenizerClient", () => ({ lookupTokenDefinition: vi.fn() }));
vi.mock("./dictionaryDb", () => ({ setManualWordStatus: vi.fn() }));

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
  "Glossary",
  "IsWordAndSentenceCard",
  "MiscInfo",
];

function tok(surface: string, extra: Partial<SubtitleToken> = {}): SubtitleToken {
  return {
    surface,
    lemma: surface,
    reading: "",
    lemma_reading: "",
    pos: "名詞",
    is_content: true,
    segments: [{ base: surface }],
    pitch: [],
    frequency: null,
    kana_frequency: null,
    ...extra,
  };
}

describe("parseBatchWords", () => {
  it("splits on lines, commas, 、 and spaces, trims punctuation and drops repeats/non-Japanese", () => {
    expect(parseBatchWords("猫\r\n食べる、 犬,猫\n\n「一生懸命」\ncat\n走る。　鳥")).toEqual([
      "猫",
      "食べる",
      "犬",
      "一生懸命",
      "走る",
      "鳥",
    ]);
  });
});

describe("buildBatchWordToken", () => {
  it("keeps the typed word as lemma for a single token while using its reading", () => {
    const t = buildBatchWordToken(
      "かわいい",
      [tok("かわいい", { lemma: "可愛い", reading: "カワイイ", lemma_reading: "カワイイ", pitch: [3] })]
    );
    expect(t).toMatchObject({ surface: "かわいい", lemma: "かわいい", lemma_reading: "カワイイ", pitch: [3] });
  });

  it("merges a multi-token word into one token with joined reading and furigana", () => {
    const t = buildBatchWordToken("経済学部", [
      tok("経済", { reading: "ケイザイ", segments: [{ base: "経済", ruby: "けいざい" }] }),
      tok("学部", { reading: "ガクブ", segments: [{ base: "学部", ruby: "がくぶ" }] }),
    ]);
    expect(t).toMatchObject({
      surface: "経済学部",
      lemma: "経済学部",
      reading: "ケイザイガクブ",
      segments: [
        { base: "経済", ruby: "けいざい" },
        { base: "学部", ruby: "がくぶ" },
      ],
    });
  });

  it("falls back to a bare token when the tokenizer is unavailable", () => {
    expect(buildBatchWordToken("猫", [])).toMatchObject({
      surface: "猫",
      lemma: "猫",
      reading: "",
      segments: [{ base: "猫" }],
    });
  });
});

describe("buildExistingNoteQuery", () => {
  it("quotes and escapes the Anki search", () => {
    expect(buildExistingNoteQuery("Lapis", "Expression", 'a_b*"c')).toBe(
      '"note:Lapis" "Expression:a\\_b\\*\\"c"'
    );
  });
});

describe("mineBatchWord", () => {
  const invoke = vi.mocked(invokeAnkiViaWorker);
  let existingCards: number[];

  beforeEach(() => {
    vi.clearAllMocks();
    existingCards = [];
    invoke.mockImplementation(async (action: string) => {
      if (action === "findCards") return { ok: true, result: existingCards } as never;
      if (action === "modelFieldNames") return { ok: true, result: LAPIS_FIELDS } as never;
      if (action === "storeMediaFile") return { ok: true, result: "stored" } as never;
      if (action === "addNote") return { ok: true, result: 777 } as never;
      return { ok: false, error: `unexpected ${action}` };
    });
    vi.mocked(tokenizeCuesViaWorker).mockImplementation(async (cues) =>
      cues.map((c) =>
        c.id === "batch-word"
          ? { id: c.id, tokens: [tok("猫", { reading: "ネコ", lemma_reading: "ネコ", segments: [{ base: "猫", ruby: "ねこ" }] })] }
          : { id: c.id, tokens: [] }
      )
    );
    vi.mocked(lookupTokenDefinition).mockResolvedValue({
      query: "猫",
      reading: "ねこ",
      entries: [
        {
          id: 1,
          kanji: ["猫"],
          kana: ["ねこ"],
          common: true,
          senses: [{ pos: ["n"], glosses: ["cat"] }],
          pitch: [1],
          frequency: 2000,
          kana_frequency: null,
        },
      ],
      pitch: [1],
      frequency: 2000,
      kana_frequency: null,
    } as never);
    vi.mocked(generateCardAiViaWorker).mockResolvedValue({
      ok: true,
      data: {
        sentence: "猫が好きです。",
        word_in_sentence: "猫",
        translation: "I like cats.",
        definition: "",
        notes: "Common noun.",
        model: "m",
        provider: "p",
      },
    });
    vi.mocked(fetchWordAudioViaWorker).mockResolvedValue({
      ok: true,
      data: { filename: "w.mp3", mime_type: "audio/mpeg", source: "lp101", audio_base64: "QUJD" },
    });
    vi.mocked(fetchTtsAudioViaWorker).mockResolvedValue({
      ok: true,
      data: { filename: "s.mp3", mime_type: "audio/mpeg", source: "tts", audio_base64: "REVG" },
    } as never);
  });

  it("creates an AI card with word audio and TTS sentence audio, and marks the word learning", async () => {
    const steps: string[] = [];
    const res = await mineBatchWord({ settings: DEFAULT_SETTINGS, word: "猫", onStep: (s) => steps.push(s) });

    expect(res).toMatchObject({ status: "added", targetWord: "猫", noteId: 777 });
    expect(steps).toEqual(["tokenizing", "checking", "dictionary", "ai", "card"]);
    expect(vi.mocked(generateCardAiViaWorker)).toHaveBeenCalledWith(
      expect.objectContaining({ targetWord: "猫", reading: "ねこ", sourceLine: undefined, needDefinition: false })
    );
    expect(vi.mocked(fetchTtsAudioViaWorker)).toHaveBeenCalledWith("猫が好きです。");

    const note = (invoke.mock.calls.find(([a]) => a === "addNote")?.[1] as {
      note: { fields: Record<string, string>; tags: string[] };
    }).note;
    expect(note.fields.Expression).toBe("猫");
    expect(note.fields.Sentence).toBe("<b>猫</b>が好きです。");
    expect(note.fields.SentenceAudio).toMatch(/^\[sound:koto_ai_sent_\d+\.mp3\]$/);
    expect(note.fields.ExpressionAudio).toMatch(/^\[sound:koto_word_text_\d+\.mp3\]$/);
    expect(note.tags).toContain("ai-sentence");
    expect(vi.mocked(setManualWordStatus)).toHaveBeenCalledWith("猫", "learning");
  });

  it("skips words that already have a note without calling the LLM", async () => {
    existingCards = [1];
    const res = await mineBatchWord({ settings: DEFAULT_SETTINGS, word: "猫" });

    expect(res).toMatchObject({ status: "skipped", reason: "Already in Anki" });
    expect(invoke).toHaveBeenCalledWith(
      "findCards",
      { query: '"note:Lapis" "Expression:猫"' },
      DEFAULT_SETTINGS.ankiConnectUrl
    );
    expect(vi.mocked(generateCardAiViaWorker)).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([a]) => a === "addNote")).toBe(false);
  });

  it("fails the word instead of adding a sentence-less card when the AI request fails", async () => {
    vi.mocked(generateCardAiViaWorker).mockResolvedValue({ ok: false, error: "rate limited" });
    const res = await mineBatchWord({ settings: DEFAULT_SETTINGS, word: "猫" });

    expect(res).toEqual({ status: "failed", targetWord: "猫", error: "AI generation failed (rate limited)" });
    expect(invoke.mock.calls.some(([a]) => a === "addNote")).toBe(false);
    expect(vi.mocked(setManualWordStatus)).not.toHaveBeenCalled();
  });

  it("reports an Anki duplicate rejection as skipped", async () => {
    invoke.mockImplementation(async (action: string) => {
      if (action === "findCards") return { ok: true, result: [] } as never;
      if (action === "modelFieldNames") return { ok: true, result: LAPIS_FIELDS } as never;
      if (action === "storeMediaFile") return { ok: true, result: "stored" } as never;
      return { ok: false, error: "cannot create note because it is a duplicate" };
    });
    const res = await mineBatchWord({ settings: DEFAULT_SETTINGS, word: "猫" });
    expect(res).toMatchObject({ status: "skipped", reason: "Duplicate note in Anki" });
  });
});
