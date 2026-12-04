import type { SubtitleToken } from "../types/subtitle";

export const JAPANESE_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f々〆〇ヵヶ]/;

const SENTENCE_TERMINATORS = new Set(["。", "！", "？", "!", "?", "…"]);
const TRAILING_CLOSERS = new Set(["」", "』", "）", ")", "】", "〉", "》", "”", "’", '"']);
const EDGE_WHITESPACE_RE = /[\s\u3000]/;
const SKIPPED_TAGS = new Set([
  "RT",
  "RP",
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
  "SELECT",
  "OPTION",
]);
const BLOCK_TAGS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BODY", "BUTTON", "DD", "DETAILS",
  "DIALOG", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM",
  "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HGROUP", "HR", "HTML", "LI", "MAIN",
  "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "TBODY", "TD", "TFOOT",
  "TH", "THEAD", "TR", "UL",
]);

const SHOW_ELEMENT_AND_TEXT = 0x1 | 0x4;
const DEFAULT_MAX_CONTEXT_CHARS = 320;
const MAX_CONTEXT_SENTENCES = 2;

export interface ExtractedSentence {
  text: string;
  hoverOffset: number;
  prevSentences: string[];
  nextSentences: string[];
  createRange: (start: number, end: number) => Range | null;
}

interface RunPiece {
  node: Text;
  start: number;
  end: number;
}

type NodeClass = "text" | "skip" | "boundary";

function getDisplay(el: Element): string {
  try {
    return el.ownerDocument.defaultView?.getComputedStyle(el).display ?? "";
  } catch {
    return "";
  }
}

function isBlockElement(el: Element, display: string): boolean {
  if (!display) return BLOCK_TAGS.has(el.tagName);
  return !(
    display.startsWith("inline") ||
    display.startsWith("ruby") ||
    display === "contents"
  );
}

function createClassifier(root: Element) {
  const cache = new Map<Element, NodeClass | "inline">();

  const classifyElement = (el: Element): NodeClass | "inline" => {
    const cached = cache.get(el);
    if (cached) return cached;
    const display = getDisplay(el);
    const result: NodeClass | "inline" =
      SKIPPED_TAGS.has(el.tagName) || display === "none"
        ? "skip"
        : el !== root && (el.tagName === "BR" || isBlockElement(el, display))
          ? "boundary"
          : "inline";
    cache.set(el, result);
    return result;
  };

  // Ruby readings / hidden nodes are skipped entirely; text living in a nested block is a sentence boundary
  const classifyText = (node: Text): NodeClass => {
    let boundary = false;
    for (let el = node.parentElement; el && el !== root; el = el.parentElement) {
      const cls = classifyElement(el);
      if (cls === "skip") return "skip";
      if (cls === "boundary") boundary = true;
    }
    return boundary ? "boundary" : "text";
  };

  return { classifyElement, classifyText };
}

function findBlockRoot(node: Node): Element | null {
  const doc = node.ownerDocument;
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (el.tagName !== "BR" && isBlockElement(el, getDisplay(el))) return el;
  }
  return doc?.body ?? doc?.documentElement ?? null;
}

function isInsideSkippedElement(node: Text): boolean {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (SKIPPED_TAGS.has(el.tagName)) return true;
  }
  return false;
}

function collectPieces(
  root: Element,
  hovered: Text,
  maxChars: number
): { before: Text[]; after: Text[] } {
  const doc = root.ownerDocument;
  const { classifyElement, classifyText } = createClassifier(root);

  const walk = (direction: "prev" | "next"): Text[] => {
    const walker = doc.createTreeWalker(root, SHOW_ELEMENT_AND_TEXT);
    walker.currentNode = hovered;
    const out: Text[] = [];
    let chars = 0;
    for (
      let n = direction === "prev" ? walker.previousNode() : walker.nextNode();
      n && chars < maxChars;
      n = direction === "prev" ? walker.previousNode() : walker.nextNode()
    ) {
      if (n.nodeType === 1) {
        if (classifyElement(n as Element) === "boundary") break;
        continue;
      }
      if (n.nodeType !== 3) continue;
      const cls = classifyText(n as Text);
      if (cls === "boundary") break;
      if (cls === "skip") continue;
      out.push(n as Text);
      chars += (n as Text).data.length;
    }
    return direction === "prev" ? out.reverse() : out;
  };

  return { before: walk("prev"), after: walk("next") };
}

export function splitSentenceSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") {
      spans.push([start, i]);
      start = i + 1;
      i++;
      continue;
    }
    if (SENTENCE_TERMINATORS.has(ch)) {
      let j = i + 1;
      while (
        j < text.length &&
        (SENTENCE_TERMINATORS.has(text[j]) || TRAILING_CLOSERS.has(text[j]))
      ) {
        j++;
      }
      spans.push([start, j]);
      start = j;
      i = j;
      continue;
    }
    i++;
  }
  if (start < text.length) spans.push([start, text.length]);

  const trimmed: Array<[number, number]> = [];
  for (let [s, e] of spans) {
    while (s < e && EDGE_WHITESPACE_RE.test(text[s])) s++;
    while (e > s && EDGE_WHITESPACE_RE.test(text[e - 1])) e--;
    if (e > s) trimmed.push([s, e]);
  }
  return trimmed;
}

// Extract the sentence around a hovered character, walking sibling text nodes up to Japanese
// sentence terminators or block-element boundaries and skipping <rt>/<rp> furigana text.
export function extractSentenceAt(
  node: Text,
  offset: number,
  maxContextChars = DEFAULT_MAX_CONTEXT_CHARS
): ExtractedSentence | null {
  if (offset < 0 || offset >= node.data.length || isInsideSkippedElement(node)) {
    return null;
  }
  const root = findBlockRoot(node);
  if (!root) return null;

  const { before, after } = collectPieces(root, node, maxContextChars);
  const pieces: RunPiece[] = [];
  let run = "";
  let hoverIndex = 0;
  for (const textNode of [...before, node, ...after]) {
    if (textNode === node) hoverIndex = run.length + offset;
    pieces.push({ node: textNode, start: run.length, end: run.length + textNode.data.length });
    run += textNode.data;
  }

  const spans = splitSentenceSpans(run);
  const spanIdx = spans.findIndex(([s, e]) => s <= hoverIndex && hoverIndex < e);
  if (spanIdx === -1) return null;
  const [sentStart, sentEnd] = spans[spanIdx];
  const sliceSpans = (list: Array<[number, number]>) => list.map(([s, e]) => run.slice(s, e));

  const locate = (pos: number, isEnd: boolean): { node: Text; offset: number } | null => {
    const piece = pieces.find((p) =>
      isEnd ? p.start < pos && pos <= p.end : p.start <= pos && pos < p.end
    );
    return piece ? { node: piece.node, offset: pos - piece.start } : null;
  };

  return {
    text: run.slice(sentStart, sentEnd),
    hoverOffset: hoverIndex - sentStart,
    prevSentences: sliceSpans(
      spans.slice(Math.max(0, spanIdx - MAX_CONTEXT_SENTENCES), spanIdx)
    ),
    nextSentences: sliceSpans(spans.slice(spanIdx + 1, spanIdx + 1 + MAX_CONTEXT_SENTENCES)),
    createRange: (start, end) => {
      const from = locate(sentStart + start, false);
      const to = locate(sentStart + end, true);
      if (!from || !to || end <= start) return null;
      const range = node.ownerDocument.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
      return range;
    },
  };
}

export interface AlignedToken {
  token: SubtitleToken;
  index: number;
  start: number;
  end: number;
}

// Map tokenizer surfaces back onto character offsets in the source text (tokens may omit whitespace)
export function alignTokensToText(
  text: string,
  tokens: SubtitleToken[]
): AlignedToken[] {
  const aligned: AlignedToken[] = [];
  let cursor = 0;
  tokens.forEach((token, index) => {
    const surface = token.surface;
    if (!surface) return;
    const at = text.indexOf(surface, cursor);
    if (at === -1) return;
    const gap = text.slice(cursor, at);
    if (gap.length > 4 && /[^\s\u3000]/.test(gap)) return;
    aligned.push({ token, index, start: at, end: at + surface.length });
    cursor = at + surface.length;
  });
  return aligned;
}

export function findTokenAtOffset(
  text: string,
  tokens: SubtitleToken[],
  offset: number
): AlignedToken | null {
  return (
    alignTokensToText(text, tokens).find((a) => a.start <= offset && offset < a.end) ??
    null
  );
}

type CaretDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

function rectContains(rect: DOMRect, x: number, y: number): boolean {
  return (
    rect.width > 0 &&
    x >= rect.left - 1 &&
    x <= rect.right + 1 &&
    y >= rect.top - 1 &&
    y <= rect.bottom + 1
  );
}

// Resolve the text node + index of the character actually under the pointer (not just the nearest caret)
export function getCharAtPoint(
  doc: Document,
  x: number,
  y: number
): { node: Text; offset: number } | null {
  const caretDoc = doc as CaretDocument;
  let node: Node | null = null;
  let offset = 0;
  if (typeof caretDoc.caretPositionFromPoint === "function") {
    const pos = caretDoc.caretPositionFromPoint(x, y);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  } else if (typeof caretDoc.caretRangeFromPoint === "function") {
    const range = caretDoc.caretRangeFromPoint(x, y);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (!node || node.nodeType !== 3) return null;

  const text = node as Text;
  for (const idx of [offset, offset - 1]) {
    if (idx < 0 || idx >= text.data.length) continue;
    const range = doc.createRange();
    range.setStart(text, idx);
    range.setEnd(text, idx + 1);
    for (const rect of Array.from(range.getClientRects())) {
      if (rectContains(rect, x, y)) return { node: text, offset: idx };
    }
  }
  return null;
}
