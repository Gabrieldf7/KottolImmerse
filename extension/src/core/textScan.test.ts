import { beforeEach, describe, expect, it } from "vitest";
import type { SubtitleToken } from "../types/subtitle";
import {
  alignTokensToText,
  extractSentenceAt,
  findTokenAtOffset,
  JAPANESE_CHAR_RE,
} from "./textScan";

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

function textNodeContaining(root: Node, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if ((n as Text).data.includes(needle)) return n as Text;
  }
  throw new Error(`No text node containing ${needle}`);
}

function hover(needle: string, charIndex = 0) {
  const node = textNodeContaining(document.body, needle);
  return extractSentenceAt(node, node.data.indexOf(needle) + charIndex);
}

describe("extractSentenceAt", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("skips <rt>/<rp> furigana so ruby readings are not duplicated into the sentence", () => {
    document.body.innerHTML =
      "<p>昨日は<ruby>漢<rp>(</rp><rt>かん</rt><rp>)</rp></ruby><ruby>字<rt>じ</rt></ruby>を勉強した。今日も頑張る！</p>";
    const result = hover("字");
    expect(result?.text).toBe("昨日は漢字を勉強した。");
    expect(result?.hoverOffset).toBe(4);
    expect(result?.nextSentences).toEqual(["今日も頑張る！"]);

    const range = result!.createRange(3, 5)!;
    expect((range.startContainer as Text).data).toBe("漢");
    expect(range.startOffset).toBe(0);
    expect((range.endContainer as Text).data).toBe("字");
    expect(range.endOffset).toBe(1);
  });

  it("ignores hovers that land inside ruby readings", () => {
    document.body.innerHTML = "<p><ruby>猫<rt>ねこ</rt></ruby>がいる。</p>";
    expect(hover("ねこ")).toBeNull();
  });

  it("stops at Japanese sentence terminators and returns surrounding context", () => {
    document.body.innerHTML =
      "<p>一つ目です。二つ目です。<span>猫が</span>好きです！次の文？最後…</p>";
    const result = hover("猫");
    expect(result?.text).toBe("猫が好きです！");
    expect(result?.hoverOffset).toBe(0);
    expect(result?.prevSentences).toEqual(["一つ目です。", "二つ目です。"]);
    expect(result?.nextSentences).toEqual(["次の文？", "最後…"]);
  });

  it("keeps closing brackets attached to the terminated sentence", () => {
    document.body.innerHTML = "<p>彼は「行こう！」と言った。</p>";
    expect(hover("行")?.text).toBe("彼は「行こう！」");
    expect(hover("言")?.text).toBe("と言った。");
  });

  it("stops at block-element, <br> and newline boundaries", () => {
    document.body.innerHTML =
      "<div><p>最初の段落</p><p>二番目の<b>段落</b>です</p><p>三番目</p></div>" +
      "<div id='br'>一行目<br>二行目の文</div>" +
      "<div id='nl'>上の行\n下の行です</div>";
    expect(hover("最初")?.text).toBe("最初の段落");
    const second = extractSentenceAt(textNodeContaining(document.body, "二番目"), 1);
    expect(second?.text).toBe("二番目の段落です");
    expect(second?.prevSentences).toEqual([]);
    expect(second?.nextSentences).toEqual([]);
    expect(hover("二行目")?.text).toBe("二行目の文");
    expect(hover("下の行")?.text).toBe("下の行です");
  });

  it("trims surrounding whitespace and keeps the hover offset aligned", () => {
    document.body.innerHTML = "<p>  　本を読む。  </p>";
    const result = hover("読");
    expect(result?.text).toBe("本を読む。");
    expect(result?.hoverOffset).toBe(2);
  });
});

describe("token alignment", () => {
  const sentence = "昨日は漢字を勉強した。";
  const tokens = ["昨日", "は", "漢字", "を", "勉強", "し", "た", "。"].map((s) => tok(s));

  it("selects the token spanning the hovered character offset", () => {
    expect(findTokenAtOffset(sentence, tokens, 3)).toMatchObject({ index: 2, start: 3, end: 5 });
    expect(findTokenAtOffset(sentence, tokens, 4)?.token.surface).toBe("漢字");
    expect(findTokenAtOffset(sentence, tokens, 7)?.token.surface).toBe("勉強");
    expect(findTokenAtOffset(sentence, tokens, 99)).toBeNull();
  });

  it("distinguishes repeated surfaces by position", () => {
    const repeated = ["猫", "は", "猫", "が", "好き"].map((s) => tok(s));
    expect(findTokenAtOffset("猫は猫が好き", repeated, 2)).toMatchObject({ index: 2, start: 2 });
    expect(findTokenAtOffset("猫は猫が好き", repeated, 0)).toMatchObject({ index: 0, start: 0 });
  });

  it("tolerates whitespace the tokenizer omitted and tokens it normalized", () => {
    const aligned = alignTokensToText("猫が　好き ＡＢＣです", [
      tok("猫"),
      tok("が"),
      tok("好き"),
      tok("ABC"),
      tok("です"),
    ]);
    expect(aligned.map((a) => [a.token.surface, a.start])).toEqual([
      ["猫", 0],
      ["が", 1],
      ["好き", 3],
      ["です", 9],
    ]);
  });
});

describe("JAPANESE_CHAR_RE", () => {
  it("matches kana and kanji but not latin or Japanese punctuation", () => {
    for (const ch of ["あ", "ア", "漢", "々", "ｱ"]) expect(JAPANESE_CHAR_RE.test(ch)).toBe(true);
    for (const ch of ["a", "1", "。", "「", " "]) expect(JAPANESE_CHAR_RE.test(ch)).toBe(false);
  });
});
