import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DictionaryLookupResponse, SubtitleToken } from "../../types/subtitle";
import { TEXT_SCANNER_HOST_ID } from "./popupHost";
import { TextScanner } from "./textScanner";

function tok(surface: string, pos = "名詞"): SubtitleToken {
  return {
    surface,
    lemma: surface,
    reading: "",
    lemma_reading: "",
    pos,
    is_content: true,
    segments: [{ base: surface }],
    pitch: [],
    frequency: null,
    kana_frequency: null,
  };
}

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

const rect = { left: 10, top: 20, right: 30, bottom: 40, width: 20, height: 20, x: 10, y: 20 };
let caretTarget: { node: Text; offset: number } | null = null;
let scanner: TextScanner;
const sentMessages: Array<{ type: string }> = [];

function popupShadow(): ShadowRoot | null {
  return document.getElementById(TEXT_SCANNER_HOST_ID)?.shadowRoot ?? null;
}

function hoverWith(init: MouseEventInit) {
  window.dispatchEvent(new MouseEvent("mousemove", { clientX: 15, clientY: 25, ...init }));
}

function caretOn(selector: string, needle: string) {
  const el = document.querySelector(selector)!;
  const node = el.firstChild as Text;
  caretTarget = { node, offset: node.data.indexOf(needle) };
}

describe("TextScanner", () => {
  beforeEach(async () => {
    document.body.innerHTML =
      "<p id='text'>今日は猫が好きだ。</p><div id='edit' contenteditable='true'>猫が好き</div><p id='en'>hello</p>";
    sentMessages.length = 0;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        id: "test",
        lastError: undefined,
        sendMessage: (msg: { type: string; term?: string }, cb: (resp: unknown) => void) => {
          sentMessages.push(msg);
          if (msg.type === "TOKENIZE_CUES") {
            const tokens = ["今日", "は", "猫", "が", "好き", "だ", "。"].map((s) => tok(s));
            cb({ ok: true, data: [{ id: "text-scan", tokens }] });
          } else if (msg.type === "LOOKUP_WORD") {
            cb({ ok: true, data: msg.term === "猫" ? lookup : { ...lookup, query: msg.term, entries: [] } });
          } else {
            cb({ ok: false });
          }
        },
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    };
    (document as unknown as { caretPositionFromPoint: unknown }).caretPositionFromPoint = () =>
      caretTarget ? { offsetNode: caretTarget.node, offset: caretTarget.offset } : null;
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(rect as DOMRect);
    scanner = new TextScanner();
    await scanner.start();
  });

  afterEach(() => {
    scanner.stop();
    vi.restoreAllMocks();
    caretTarget = null;
  });

  it("shows the dictionary popup and word highlight for a Shift+hovered word", async () => {
    caretOn("#text", "猫");
    hoverWith({ shiftKey: true });

    await vi.waitFor(() => {
      expect(popupShadow()?.querySelector(".koto-popup-word")?.textContent).toBe("猫");
    });
    await vi.waitFor(() => {
      expect(popupShadow()?.querySelector(".koto-sense-item")?.textContent).toContain("cat");
    });
    expect(popupShadow()?.querySelectorAll(".koto-scan-highlight")).toHaveLength(1);
    expect(popupShadow()?.querySelector(".koto-mine-btn.is-primary")?.textContent).toBe("Add to Anki");
    expect(sentMessages.filter((m) => m.type === "TOKENIZE_CUES")).toHaveLength(1);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(popupShadow()?.querySelector(".koto-popup")).toBeNull();
  });

  it("reuses the cached tokenization when moving to another word in the same sentence", async () => {
    caretOn("#text", "猫");
    hoverWith({ shiftKey: true });
    await vi.waitFor(() => expect(popupShadow()?.querySelector(".koto-popup-word")?.textContent).toBe("猫"));

    caretOn("#text", "好");
    hoverWith({ shiftKey: true });
    await vi.waitFor(() => expect(popupShadow()?.querySelector(".koto-popup-word")?.textContent).toBe("好き"));
    expect(sentMessages.filter((m) => m.type === "TOKENIZE_CUES")).toHaveLength(1);
  });

  it("does nothing without the modifier, inside editable content, or on non-Japanese text", async () => {
    caretOn("#text", "猫");
    hoverWith({ shiftKey: false });
    caretOn("#edit", "猫");
    hoverWith({ shiftKey: true });
    caretOn("#en", "e");
    hoverWith({ shiftKey: true });

    await new Promise((r) => setTimeout(r, 50));
    expect(popupShadow()?.querySelector(".koto-popup") ?? null).toBeNull();
    expect(sentMessages).toHaveLength(0);
  });
});
