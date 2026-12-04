import type { SubtitleCue } from "../types/subtitle";
import { parseSrt } from "./srtParser";

export interface ParsedTimedText {
  lang: string;
  isForced: boolean;
  cues: SubtitleCue[];
}

interface XmlElementNode {
  kind: "element";
  name: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

interface XmlTextNode {
  kind: "text";
  text: string;
}

type XmlNode = XmlElementNode | XmlTextNode;

const BIDI_ZERO_WIDTH_RE = /[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g,
    (full, entity: string) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        default: {
          if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const code = Number.parseInt(entity.slice(2), 16);
            if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
              try {
                return String.fromCodePoint(code);
              } catch {
                return full;
              }
            }
            return full;
          }
          if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
              try {
                return String.fromCodePoint(code);
              } catch {
                return full;
              }
            }
            return full;
          }
          return full;
        }
      }
    }
  );
}

function getLocalName(name: string): string {
  const colonIdx = name.indexOf(":");
  return colonIdx === -1 ? name : name.slice(colonIdx + 1);
}

function parseAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe =
    /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrSource)) !== null) {
    const qName = match[1];
    const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
    const val = decodeXmlEntities(rawVal);
    attrs[qName] = val;
    const local = getLocalName(qName);
    if (!(local in attrs)) {
      attrs[local] = val;
    }
  }
  return attrs;
}

function findTagEnd(xml: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        return i;
      }
    }
  }
  return -1;
}

function parseXmlDocument(xml: string): XmlElementNode | null {
  const rootWrapper: XmlElementNode = {
    kind: "element",
    name: "__root__",
    localName: "__root__",
    attrs: {},
    children: [],
  };
  const stack: XmlElementNode[] = [rootWrapper];
  let pos = 0;

  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      const tail = xml.slice(pos);
      if (tail) {
        stack[stack.length - 1].children.push({
          kind: "text",
          text: decodeXmlEntities(tail),
        });
      }
      break;
    }

    if (lt > pos) {
      stack[stack.length - 1].children.push({
        kind: "text",
        text: decodeXmlEntities(xml.slice(pos, lt)),
      });
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      pos = end === -1 ? xml.length : end + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end === -1) {
        stack[stack.length - 1].children.push({
          kind: "text",
          text: xml.slice(lt + 9),
        });
        break;
      }
      stack[stack.length - 1].children.push({
        kind: "text",
        text: xml.slice(lt + 9, end),
      });
      pos = end + 3;
      continue;
    }

    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      pos = end === -1 ? xml.length : end + 2;
      continue;
    }

    if (xml.startsWith("<!", lt)) {
      const end = findTagEnd(xml, lt + 2);
      pos = end === -1 ? xml.length : end + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    if (gt === -1) break;

    const rawTag = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim();
      const closeLocal = getLocalName(closeName);
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].name === closeName || stack[i].localName === closeLocal) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const tagBody = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceMatch = /^([^\s/>]+)([\s\S]*)$/.exec(tagBody);
    if (!spaceMatch) continue;

    const tagName = spaceMatch[1];
    const attrStr = spaceMatch[2] ?? "";
    const node: XmlElementNode = {
      kind: "element",
      name: tagName,
      localName: getLocalName(tagName),
      attrs: attrStr ? parseAttributes(attrStr) : {},
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  for (const child of rootWrapper.children) {
    if (child.kind === "element" && child.localName.toLowerCase() === "tt") {
      return child;
    }
  }
  for (const child of rootWrapper.children) {
    if (child.kind === "element") {
      return child;
    }
  }
  return null;
}

function findTimedTextStart(raw: string): number {
  const candidates: number[] = [];
  const patterns = [
    "<?xml",
    "<tt ",
    "<tt>",
    "<tt\n",
    "<tt\r",
    "<tt\t",
    "WEBVTT",
  ];
  const lower = raw.slice(0, 16384).toLowerCase();
  for (const pat of patterns) {
    const idx =
      pat === "WEBVTT" ? raw.indexOf(pat) : lower.indexOf(pat.toLowerCase());
    if (idx !== -1) {
      candidates.push(idx);
    }
  }
  if (candidates.length === 0) return -1;
  return Math.min(...candidates);
}

function extractTtDocuments(raw: string): string[] {
  const docs: string[] = [];
  const lower = raw.toLowerCase();
  let searchPos = 0;

  while (searchPos < raw.length) {
    const startIdx = lower.indexOf("<tt", searchPos);
    if (startIdx === -1) break;

    const afterChar = raw[startIdx + 3] ?? "";
    if (afterChar !== "" && !/[\s>]/.test(afterChar)) {
      searchPos = startIdx + 3;
      continue;
    }

    const endIdx = lower.indexOf("</tt>", startIdx);
    if (endIdx === -1) {
      docs.push(raw.slice(startIdx));
      break;
    }

    docs.push(raw.slice(startIdx, endIdx + 5));
    searchPos = endIdx + 5;
  }

  return docs;
}

function sliceTimedTextPayload(raw: string): string {
  const stripped = raw.replace(/^\uFEFF/, "");
  const startIdx = findTimedTextStart(stripped);
  const sliced = startIdx > 0 ? stripped.slice(startIdx) : stripped;

  const lower = sliced.toLowerCase();
  const ttStart = lower.indexOf("<tt");
  if (ttStart !== -1) {
    const closeIdx = lower.indexOf("</tt>", ttStart);
    if (closeIdx !== -1 && closeIdx > ttStart) {
      return sliced.slice(0, closeIdx + 5);
    }
  }
  return sliced;
}

function parseTtmlTime(
  expr: string | undefined,
  tickRate: number,
  effectiveFrameRate: number
): number {
  if (!expr) return Number.NaN;
  const s = expr.trim();
  if (!s) return Number.NaN;

  let m = /^(\d+(?:\.\d+)?)t$/i.exec(s);
  if (m) {
    return Number.parseFloat(m[1]) / tickRate;
  }

  m = /^(\d+(?:\.\d+)?)ms$/i.exec(s);
  if (m) {
    return Number.parseFloat(m[1]) / 1000;
  }

  m = /^(\d+(?:\.\d+)?)s$/i.exec(s);
  if (m) {
    return Number.parseFloat(m[1]);
  }

  m = /^(\d+(?:\.\d+)?)m$/i.exec(s);
  if (m) {
    return Number.parseFloat(m[1]) * 60;
  }

  m = /^(\d+(?:\.\d+)?)h$/i.exec(s);
  if (m) {
    return Number.parseFloat(m[1]) * 3600;
  }

  m = /^(\d+(?:\.\d+)?)f$/i.exec(s);
  if (m) {
    return Number.parseFloat(m[1]) / effectiveFrameRate;
  }

  m = /^(\d{1,3}):(\d{2}):(\d{2}):(\d{1,3})(?:\.\d+)?$/.exec(s);
  if (m) {
    const hh = Number.parseInt(m[1], 10);
    const mm = Number.parseInt(m[2], 10);
    const ss = Number.parseInt(m[3], 10);
    const frames = Number.parseInt(m[4], 10);
    return hh * 3600 + mm * 60 + ss + frames / effectiveFrameRate;
  }

  m = /^(\d{1,3}):(\d{2}):(\d{2})(?:[.,](\d+))?$/.exec(s);
  if (m) {
    const hh = Number.parseInt(m[1], 10);
    const mm = Number.parseInt(m[2], 10);
    const ss = Number.parseInt(m[3], 10);
    const frac = m[4] ? Number.parseFloat(`0.${m[4]}`) : 0;
    return hh * 3600 + mm * 60 + ss + frac;
  }

  return Number.NaN;
}

interface StyleDefinition {
  id: string;
  parents: string[];
  hidden: boolean;
  forced: boolean;
}

function collectStyleMetadata(root: XmlElementNode): {
  hiddenStyleIds: Set<string>;
  forcedStyleIds: Set<string>;
} {
  const styles = new Map<string, StyleDefinition>();

  const walk = (node: XmlElementNode) => {
    if (node.localName.toLowerCase() === "style") {
      const id = (node.attrs["xml:id"] ?? node.attrs["id"] ?? "").trim();
      if (id) {
        const ruby = (node.attrs["tts:ruby"] ?? node.attrs["ruby"] ?? "")
          .trim()
          .toLowerCase();
        const display = (
          node.attrs["tts:display"] ??
          node.attrs["display"] ??
          ""
        )
          .trim()
          .toLowerCase();
        const forcedAttr = (
          node.attrs["ittp:forcedDisplay"] ??
          node.attrs["forcedDisplay"] ??
          ""
        )
          .trim()
          .toLowerCase();
        const parents = (node.attrs["style"] ?? "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);

        styles.set(id, {
          id,
          parents,
          hidden:
            ruby === "text" || ruby === "delimiter" || display === "none",
          forced: forcedAttr === "true",
        });
      }
    }
    for (const child of node.children) {
      if (child.kind === "element") {
        walk(child);
      }
    }
  };

  walk(root);

  const hiddenStyleIds = new Set<string>();
  const forcedStyleIds = new Set<string>();
  for (const def of styles.values()) {
    if (def.hidden) hiddenStyleIds.add(def.id);
    if (def.forced) forcedStyleIds.add(def.id);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const def of styles.values()) {
      for (const parentId of def.parents) {
        if (hiddenStyleIds.has(parentId) && !hiddenStyleIds.has(def.id)) {
          hiddenStyleIds.add(def.id);
          changed = true;
        }
        if (forcedStyleIds.has(parentId) && !forcedStyleIds.has(def.id)) {
          forcedStyleIds.add(def.id);
          changed = true;
        }
      }
    }
  }

  return { hiddenStyleIds, forcedStyleIds };
}

function referencesAnyStyle(
  attrs: Record<string, string>,
  styleIds: Set<string>
): boolean {
  if (styleIds.size === 0 || !attrs["style"]) return false;
  const ids = attrs["style"].trim().split(/\s+/);
  return ids.some((id) => styleIds.has(id));
}

function shouldSkipElement(
  node: XmlElementNode,
  hiddenStyleIds: Set<string>
): boolean {
  const local = node.localName.toLowerCase();
  if (
    local === "rt" ||
    local === "rp" ||
    local === "metadata" ||
    local === "head"
  ) {
    return true;
  }

  const ruby = (node.attrs["tts:ruby"] ?? node.attrs["ruby"] ?? "")
    .trim()
    .toLowerCase();
  if (ruby === "text" || ruby === "delimiter") {
    return true;
  }

  const display = (node.attrs["tts:display"] ?? node.attrs["display"] ?? "")
    .trim()
    .toLowerCase();
  if (display === "none") {
    return true;
  }

  if (referencesAnyStyle(node.attrs, hiddenStyleIds)) {
    return true;
  }

  return false;
}

function extractNodeText(
  node: XmlNode,
  hiddenStyleIds: Set<string>
): string {
  if (node.kind === "text") {
    return node.text.replace(BIDI_ZERO_WIDTH_RE, "");
  }

  const local = node.localName.toLowerCase();
  if (local === "br") {
    return "\n";
  }
  if (shouldSkipElement(node, hiddenStyleIds)) {
    return "";
  }

  let out = "";
  for (const child of node.children) {
    out += extractNodeText(child, hiddenStyleIds);
  }
  return out;
}

function normalizeCueText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function isForcedElement(
  attrs: Record<string, string>,
  forcedStyleIds: Set<string>
): boolean {
  const forcedAttr = (
    attrs["ittp:forcedDisplay"] ??
    attrs["forcedDisplay"] ??
    ""
  )
    .trim()
    .toLowerCase();
  if (forcedAttr === "true") return true;
  return referencesAnyStyle(attrs, forcedStyleIds);
}

export function parseNetflixTimedText(raw: string): ParsedTimedText {
  if (!raw || !raw.trim()) {
    return { lang: "", isForced: false, cues: [] };
  }

  const normalizedRaw = raw.replace(/^\uFEFF/, "");
  const ttDocs = extractTtDocuments(normalizedRaw);

  if (ttDocs.length === 0) {
    const sliced = sliceTimedTextPayload(normalizedRaw);
    const trimmed = sliced.trimStart();
    if (trimmed.startsWith("WEBVTT") || trimmed.includes("-->")) {
      return {
        lang: "",
        isForced: false,
        cues: parseSrt(sliced),
      };
    }
    return { lang: "", isForced: false, cues: [] };
  }

  let lang = "";
  const rawCues: Array<{ start: number; end: number; text: string }> = [];
  let allCuesForced = true;

  for (const docXml of ttDocs) {
    const root = parseXmlDocument(docXml);
    if (!root) continue;

    if (!lang) {
      lang = (root.attrs["xml:lang"] ?? root.attrs["lang"] ?? "")
        .trim()
        .toLowerCase();
    }

    const rawTickRate = Number.parseFloat(
      root.attrs["ttp:tickRate"] ?? root.attrs["tickRate"] ?? ""
    );
    const tickRate =
      Number.isFinite(rawTickRate) && rawTickRate > 0 ? rawTickRate : 10_000_000;

    const rawFrameRate = Number.parseFloat(
      root.attrs["ttp:frameRate"] ?? root.attrs["frameRate"] ?? ""
    );
    let effectiveFrameRate =
      Number.isFinite(rawFrameRate) && rawFrameRate > 0 ? rawFrameRate : 24;

    const multStr = (
      root.attrs["ttp:frameRateMultiplier"] ??
      root.attrs["frameRateMultiplier"] ??
      ""
    ).trim();
    if (multStr) {
      const parts = multStr.split(/\s+/).map((p) => Number.parseFloat(p));
      if (
        parts.length === 2 &&
        Number.isFinite(parts[0]) &&
        parts[0] > 0 &&
        Number.isFinite(parts[1]) &&
        parts[1] > 0
      ) {
        effectiveFrameRate = effectiveFrameRate * (parts[0] / parts[1]);
      }
    }

    const { hiddenStyleIds, forcedStyleIds } = collectStyleMetadata(root);

    const walkCues = (
      node: XmlElementNode,
      parentOffsetSec: number,
      parentForced: boolean
    ) => {
      const local = node.localName.toLowerCase();
      if (local === "head" || local === "metadata") return;

      const nodeForced =
        parentForced || isForcedElement(node.attrs, forcedStyleIds);

      if (local === "p") {
        if (shouldSkipElement(node, hiddenStyleIds)) return;

        const relBegin = parseTtmlTime(
          node.attrs["begin"],
          tickRate,
          effectiveFrameRate
        );
        const start =
          parentOffsetSec + (Number.isFinite(relBegin) ? relBegin : 0);

        let end = Number.NaN;
        const relEnd = parseTtmlTime(
          node.attrs["end"],
          tickRate,
          effectiveFrameRate
        );
        if (Number.isFinite(relEnd)) {
          end = parentOffsetSec + relEnd;
        } else {
          const dur = parseTtmlTime(
            node.attrs["dur"],
            tickRate,
            effectiveFrameRate
          );
          if (Number.isFinite(dur) && Number.isFinite(start)) {
            end = start + dur;
          }
        }

        if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
          const text = normalizeCueText(extractNodeText(node, hiddenStyleIds));
          if (text) {
            rawCues.push({ start, end, text });
            if (!nodeForced) {
              allCuesForced = false;
            }
          }
        }
        return;
      }

      let nextOffset = parentOffsetSec;
      if (local === "body" || local === "div") {
        const containerBegin = parseTtmlTime(
          node.attrs["begin"],
          tickRate,
          effectiveFrameRate
        );
        if (Number.isFinite(containerBegin)) {
          nextOffset += containerBegin;
        }
      }

      for (const child of node.children) {
        if (child.kind === "element") {
          walkCues(child, nextOffset, nodeForced);
        }
      }
    };

    walkCues(root, 0, false);
  }

  if (rawCues.length === 0) {
    return { lang, isForced: false, cues: [] };
  }

  rawCues.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: Array<{ start: number; end: number; text: string }> = [];
  for (const cue of rawCues) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.start - cue.start) <= 0.05 &&
      Math.abs(prev.end - cue.end) <= 0.05
    ) {
      const existingLines = prev.text.split("\n");
      const newLines = cue.text.split("\n");
      for (const line of newLines) {
        if (!existingLines.includes(line)) {
          existingLines.push(line);
        }
      }
      prev.text = existingLines.join("\n");
      prev.end = Math.max(prev.end, cue.end);
    } else {
      merged.push({ ...cue });
    }
  }

  const cues: SubtitleCue[] = merged.map((cue, idx) => ({
    id: `ttml-${idx + 1}`,
    start: Math.round(cue.start * 1000) / 1000,
    end: Math.round(cue.end * 1000) / 1000,
    text: cue.text,
  }));

  return {
    lang,
    isForced: cues.length > 0 && allCuesForced,
    cues,
  };
}

export function parseSubtitleFileContent(content: string): SubtitleCue[] {
  if (/<tt[\s>]/i.test(content)) {
    const ttml = parseNetflixTimedText(content);
    if (ttml.cues.length > 0) {
      return ttml.cues;
    }
  }
  return parseSrt(content);
}
