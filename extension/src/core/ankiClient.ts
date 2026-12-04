import type {
  AnkiSyncStats,
  ExtensionSettings,
} from "../types/subtitle";
import { lemmatizeTermsViaWorker } from "./backendClient";
import { replaceAnkiWordStatuses } from "./dictionaryDb";

interface AnkiConnectResponse<T> {
  result: T;
  error: string | null;
}

export interface AnkiCardFieldValue {
  value: string;
  order: number;
}

export interface AnkiCardInfo {
  cardId: number;
  note: number;
  deckName: string;
  interval: number;
  type: number;
  queue: number;
  fields: Record<string, AnkiCardFieldValue>;
}

export interface CompactAnkiCard {
  expression: string;
  interval: number;
  type: number;
  queue: number;
}

export type AnkiInvokeResult<T> =
  | { ok: true; result: T }
  | { ok: false; error: string };

export function cleanAnkiExpression(raw: string): string {
  if (!raw) return "";
  let text = raw
    // Remove ruby furigana / parentheses tags before stripping remaining HTML
    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, "")
    .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    // Strip Migaku / Anki bracket syntax like 食[た]べる or 食べる[たべる;2]
    .replace(/\[[^\]]*\]/g, "");

  // Take first line if card stores multiple lines in expression field
  text = text.split(/\r?\n/)[0] ?? "";
  return text
    .replace(/^[\s・、「」『』（）()【】《》]+|[\s・、「」『』（）()【】《》]+$/g, "")
    .trim();
}

export function isAnkiCollectionUnavailableError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("collection is not available") ||
    lower.includes("no profile/collection is loaded")
  );
}

export function formatAnkiConnectError(rawError: string): string {
  if (rawError.toLowerCase().includes("collection is not available")) {
    return "Anki is open, but no profile/collection is loaded — open your profile in Anki (or close any sync/profile dialog) and try again.";
  }
  return rawError;
}

export async function invokeAnkiDirect<T>(
  ankiConnectUrl: string,
  action: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  const url = ankiConnectUrl.replace(/\/+$/, "");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, version: 6, params }),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }
  const payload = (await response.json()) as AnkiConnectResponse<T>;
  if (payload.error) {
    throw new Error(formatAnkiConnectError(payload.error));
  }
  return payload.result;
}

export function invokeAnkiViaWorker<T>(
  action: string,
  params: Record<string, unknown> = {},
  ankiConnectUrl?: string
): Promise<AnkiInvokeResult<T>> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "ANKI_INVOKE", action, params, ankiConnectUrl },
      (response: AnkiInvokeResult<T> | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error:
              chrome.runtime.lastError?.message ??
              "Could not reach AnkiConnect via extension worker",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export async function fetchAnkiDeckNames(
  ankiConnectUrl?: string
): Promise<AnkiInvokeResult<string[]>> {
  return invokeAnkiViaWorker<string[]>("deckNames", {}, ankiConnectUrl);
}

const ANKI_IMAGE_STYLE_START = "/* kotoimmerse-card-image:start */";
const ANKI_IMAGE_STYLE_END = "/* kotoimmerse-card-image:end */";

const KOTO_CARD_IMAGE_CSS_BLOCK = [
  ANKI_IMAGE_STYLE_START,
  "div:has(> img.koto-card-img),",
  'div:has(> img[src^="koto_"]),',
  "div:has(> a > img.koto-card-img),",
  'div:has(> a > img[src^="koto_"]),',
  ".image:has(img.koto-card-img),",
  '.image:has(img[src^="koto_"]),',
  ".images:has(img.koto-card-img),",
  '.images:has(img[src^="koto_"]),',
  ".image-alt:has(img.koto-card-img),",
  '.image-alt:has(img[src^="koto_"]),',
  ".picture:has(img.koto-card-img),",
  '.picture:has(img[src^="koto_"]),',
  ".picture-container:has(img.koto-card-img),",
  '.picture-container:has(img[src^="koto_"]),',
  ".dh-right:has(img.koto-card-img),",
  '.dh-right:has(img[src^="koto_"]),',
  "#picture:has(img.koto-card-img),",
  '#picture:has(img[src^="koto_"]) {',
  "  width: 100% !important;",
  "  max-width: min(840px, 92vw) !important;",
  "  max-height: none !important;",
  "  height: auto !important;",
  "}",
  'img.koto-card-img, img[src^="koto_"] {',
  "  display: block !important;",
  "  width: min(780px, 88vw) !important;",
  "  max-width: 100% !important;",
  "  height: auto !important;",
  "  max-height: min(480px, 54vh) !important;",
  "  object-fit: contain !important;",
  "  margin: 12px auto !important;",
  "  border-radius: 10px !important;",
  "}",
  ANKI_IMAGE_STYLE_END,
].join("\n");

export function mergeCardImageCssIntoModelStyling(existingCss: string): {
  css: string;
  changed: boolean;
} {
  const normalized = existingCss ?? "";
  const startIdx = normalized.indexOf(ANKI_IMAGE_STYLE_START);
  const endIdx = normalized.indexOf(ANKI_IMAGE_STYLE_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const afterEnd = endIdx + ANKI_IMAGE_STYLE_END.length;
    const before = normalized.slice(0, startIdx).replace(/\s+$/, "");
    const after = normalized.slice(afterEnd).replace(/^\s+/, "");
    const parts = [before, KOTO_CARD_IMAGE_CSS_BLOCK, after].filter(Boolean);
    const nextCss = parts.join("\n\n");
    return { css: nextCss, changed: nextCss !== normalized };
  }

  const trimmed = normalized.replace(/\s+$/, "");
  const nextCss = trimmed
    ? `${trimmed}\n\n${KOTO_CARD_IMAGE_CSS_BLOCK}`
    : KOTO_CARD_IMAGE_CSS_BLOCK;
  return { css: nextCss, changed: nextCss !== normalized };
}

const styledAnkiModels = new Set<string>();

export async function ensureAnkiCardImageStyling(
  noteType: string,
  ankiConnectUrl?: string
): Promise<void> {
  const cleanName = noteType.trim();
  if (!cleanName) return;

  const cacheKey = `${(ankiConnectUrl ?? "").trim()}|${cleanName}`;
  if (styledAnkiModels.has(cacheKey)) return;

  try {
    const stylingRes = await invokeAnkiViaWorker<{ css?: string }>(
      "modelStyling",
      { modelName: cleanName },
      ankiConnectUrl
    );
    if (!stylingRes.ok) return;

    const currentCss =
      typeof stylingRes.result?.css === "string" ? stylingRes.result.css : "";
    const { css, changed } = mergeCardImageCssIntoModelStyling(currentCss);
    if (!changed) {
      styledAnkiModels.add(cacheKey);
      return;
    }

    const updateRes = await invokeAnkiViaWorker<null>(
      "updateModelStyling",
      { model: { name: cleanName, css } },
      ankiConnectUrl
    );
    if (updateRes.ok) {
      styledAnkiModels.add(cacheKey);
    }
  } catch {
    // Never block mining if model styling cannot be inspected or updated
  }
}

export function fetchSyncCardsBatchViaWorker(
  cards: number[],
  expressionFields: string[],
  ankiConnectUrl?: string
): Promise<AnkiInvokeResult<CompactAnkiCard[]>> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: "ANKI_FETCH_SYNC_BATCH",
        cards,
        expressionFields,
        ankiConnectUrl,
      },
      (response: AnkiInvokeResult<CompactAnkiCard[]> | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error:
              chrome.runtime.lastError?.message ??
              "Could not fetch card batch from AnkiConnect",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function extractExpressionFromCard(
  fields: Record<string, AnkiCardFieldValue>,
  preferredFields: string[]
): string {
  const fieldLookup = new Map<string, string>();
  for (const [k, v] of Object.entries(fields)) {
    fieldLookup.set(k.toLowerCase(), v?.value ?? "");
  }

  for (const name of preferredFields) {
    const direct = fields[name]?.value ?? fieldLookup.get(name.toLowerCase());
    if (direct) {
      const cleaned = cleanAnkiExpression(direct);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

function buildAnkiQuery(decks: string[]): string {
  const active = decks.map((d) => d.trim()).filter(Boolean);
  if (active.length === 0) {
    return "-is:new -is:suspended";
  }
  const deckClause = active
    .map((d) => `"deck:${d.replace(/"/g, '\\"')}"`)
    .join(" OR ");
  return `(${deckClause}) -is:new -is:suspended`;
}

export async function syncAnkiKnownWords(
  settings: ExtensionSettings
): Promise<
  | {
      ok: true;
      stats: AnkiSyncStats;
      cardsScanned: number;
    }
  | { ok: false; error: string }
> {
  const versionRes = await invokeAnkiViaWorker<number>(
    "version",
    {},
    settings.ankiConnectUrl
  );
  if (!versionRes.ok) {
    return {
      ok: false,
      error: `AnkiConnect offline (${versionRes.error})`,
    };
  }

  const query = buildAnkiQuery(settings.ankiSync.decks);
  const findRes = await invokeAnkiViaWorker<number[]>(
    "findCards",
    { query },
    settings.ankiConnectUrl
  );
  if (!findRes.ok) {
    return { ok: false, error: findRes.error };
  }

  const cardIds = findRes.result;
  const termStatusMap = new Map<string, "known" | "learning">();
  const BATCH_SIZE = 150;
  let cardsScanned = 0;

  for (let i = 0; i < cardIds.length; i += BATCH_SIZE) {
    const batch = cardIds.slice(i, i + BATCH_SIZE);
    const infoRes = await fetchSyncCardsBatchViaWorker(
      batch,
      settings.ankiSync.expressionFields,
      settings.ankiConnectUrl
    );
    if (!infoRes.ok) {
      return { ok: false, error: infoRes.error };
    }

    for (const card of infoRes.result) {
      cardsScanned++;
      if (card.type === 0 && card.queue === 0) {
        continue;
      }
      const expr = card.expression;
      if (!expr) continue;

      const status: "known" | "learning" =
        card.interval >= settings.ankiSync.knownIntervalDays
          ? "known"
          : "learning";

      const existing = termStatusMap.get(expr);
      if (!existing || (existing === "learning" && status === "known")) {
        termStatusMap.set(expr, status);
      }
    }
  }

  const rawTerms = Array.from(termStatusMap.keys());
  const normalizedEntries = new Map<string, "known" | "learning">();

  const LEMMATIZE_CHUNK = 1000;
  for (let i = 0; i < rawTerms.length; i += LEMMATIZE_CHUNK) {
    const chunk = rawTerms.slice(i, i + LEMMATIZE_CHUNK);
    const lemmas = (await lemmatizeTermsViaWorker(chunk)) ?? chunk;

    for (let j = 0; j < chunk.length; j++) {
      const rawTerm = chunk[j];
      const lemma = lemmas[j]?.trim() || rawTerm;
      const status = termStatusMap.get(rawTerm)!;

      const prev = normalizedEntries.get(lemma);
      if (!prev || (prev === "learning" && status === "known")) {
        normalizedEntries.set(lemma, status);
      }
    }
  }

  const stats = await replaceAnkiWordStatuses(
    Array.from(normalizedEntries.entries()).map(([lemma, status]) => ({
      lemma,
      status,
    }))
  );

  const nextSettings: ExtensionSettings = {
    ...settings,
    ankiSync: {
      ...settings.ankiSync,
      lastSyncAt: Date.now(),
      lastSyncStats: stats,
    },
  };

  await chrome.storage.local.set({
    settings: nextSettings,
    wordStatusVersion: Date.now(),
  });

  return { ok: true, stats, cardsScanned };
}
