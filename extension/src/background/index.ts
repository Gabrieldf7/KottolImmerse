import {
  extractExpressionFromCard,
  invokeAnkiDirect,
  type AnkiCardInfo,
  type CompactAnkiCard,
} from "../core/ankiClient";
import {
  fetchAudioSlice,
  fetchBackendHealth,
  fetchCachedSubtitles,
  fetchCardAiFields,
  fetchContextExplanation,
  fetchDictionaryLookup,
  fetchLemmatizedTerms,
  fetchTokenizedCues,
  fetchTranscodeAudio,
  fetchTtsAudio,
  fetchWordAudio,
  type CardAiParams,
  type ExplainContextParams,
  type GeneratedAudioResponse,
  type SubtitleProgressEvent,
  type SubtitleResultPayload,
  type TokenizeCueInput,
} from "../core/backendClient";
import {
  DEFAULT_SETTINGS,
  normalizeExtensionSettings,
  type ExtensionSettings,
  type WhisperModelPreference,
} from "../types/subtitle";

type BackgroundMessage =
  | { type: "CHECK_BACKEND_HEALTH"; backendUrl?: string }
  | { type: "GET_CACHED_SUBTITLES"; mediaId: string }
  | { type: "TOKENIZE_CUES"; cues: TokenizeCueInput[] }
  | { type: "LOOKUP_WORD"; term: string; reading?: string; surface?: string }
  | { type: "LEMMATIZE_TERMS"; terms: string[] }
  | {
      type: "SLICE_AUDIO";
      youtubeUrl?: string;
      filePath?: string;
      start: number;
      end: number;
      padMs?: number;
    }
  | { type: "TRANSCODE_AUDIO"; wavBase64: string }
  | { type: "FETCH_WORD_AUDIO"; kanji: string; kana: string }
  | { type: "FETCH_TTS_AUDIO"; text: string }
  | { type: "EXPLAIN_CONTEXT"; params: ExplainContextParams }
  | { type: "GENERATE_CARD_AI"; params: CardAiParams }
  | { type: "GET_TAB_CAPTURE_STATUS"; tabId?: number }
  | { type: "START_TAB_AUDIO_CAPTURE"; tabId?: number }
  | { type: "STOP_TAB_AUDIO_CAPTURE" }
  | { type: "OFFSCREEN_CAPTURE_ENDED"; tabId: number }
  | {
      type: "VIDEO_PLAYHEAD_SYNC";
      mediaId?: string;
      mediaTime: number;
      paused: boolean;
      playbackRate: number;
    }
  | {
      type: "EXTRACT_TAB_CAPTURE_AUDIO";
      mediaId?: string;
      start: number;
      end: number;
      padMs?: number;
    }
  | {
      type: "ANKI_INVOKE";
      action: string;
      params?: Record<string, unknown>;
      ankiConnectUrl?: string;
    }
  | {
      type: "ANKI_FETCH_SYNC_BATCH";
      cards: number[];
      expressionFields: string[];
      ankiConnectUrl?: string;
    }
  | { type: "CAPTURE_TAB_VISIBLE_FRAME" };

type GeneratePortMessage = {
  type: "START_GENERATE";
  youtubeUrl?: string;
  filePath?: string;
  force?: boolean;
  modelPreference?: WhisperModelPreference;
};

const ALLOWED_ANKI_ACTIONS = new Set([
  "version",
  "deckNames",
  "modelNames",
  "modelFieldNames",
  "modelStyling",
  "updateModelStyling",
  "findCards",
  "cardsInfo",
  "storeMediaFile",
  "addNote",
]);

function sanitizeLocalHttpUrl(rawUrl: string | undefined, fallback: string): string {
  const candidate = (rawUrl ?? "").trim();
  if (!candidate) return fallback;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === "http:" &&
      (host === "127.0.0.1" || host === "localhost")
    ) {
      return parsed.origin;
    }
  } catch {
    // Fall back to default localhost URL
  }
  return fallback;
}

async function getSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.local.get("settings");
  const raw = (stored.settings ?? null) as Partial<ExtensionSettings> | null;
  const { settings, migrated } = normalizeExtensionSettings(raw);
  const sanitized: ExtensionSettings = {
    ...settings,
    backendUrl: sanitizeLocalHttpUrl(
      settings.backendUrl,
      DEFAULT_SETTINGS.backendUrl
    ),
    ankiConnectUrl: sanitizeLocalHttpUrl(
      settings.ankiConnectUrl,
      DEFAULT_SETTINGS.ankiConnectUrl
    ),
  };
  if (migrated) {
    await chrome.storage.local.set({ settings: sanitized });
  }
  return sanitized;
}

function parseSseBlock(
  rawBlock: string
): { event: string; data: string } | null {
  let eventName = "message";
  const dataLines: string[] = [];

  for (const rawLine of rawBlock.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    if (rawLine.startsWith("event:")) {
      eventName = rawLine.slice(6).trim();
    } else if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) return null;
  return { event: eventName, data: dataLines.join("\n") };
}

const LP101_MISSING_BYTE_LENGTH = 52288;

function isValidMp3Bytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 256) return false;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return true; // ID3
  }
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

function arrayBufferToBase64(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const chunkSize = 0x4000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function cleanJapaneseTextForTtsFallback(raw: string): string {
  return raw
    .replace(/^[\s　]*[（(][^）)]{1,20}[）)]/, "")
    .replace(/[“”"「」『』♪]/g, "")
    .replace(
      /([\u3040-\u30ff\u3400-\u9fff])[ \t\r\n　]+([\u3040-\u30ff\u3400-\u9fff])/g,
      "$1、$2"
    )
    .replace(
      /([\u3040-\u30ff\u3400-\u9fff])[ \t\r\n　]+([\u3040-\u30ff\u3400-\u9fff])/g,
      "$1、$2"
    )
    .replace(/\s+/g, " ")
    .trim();
}

function splitTtsChunksFallback(text: string, maxLen = 160): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    const win = remaining.slice(0, maxLen);
    let splitIdx = -1;
    for (const sep of ["。", "！", "？", "、", ",", " "]) {
      const idx = win.lastIndexOf(sep);
      if (idx >= 20) {
        splitIdx = idx + 1;
        break;
      }
    }
    if (splitIdx === -1) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

async function fetchDirectTtsAudioFallback(
  rawText: string
): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  const cleaned = cleanJapaneseTextForTtsFallback(rawText) || rawText.trim();
  if (!cleaned) {
    return { ok: false, error: "Empty TTS text" };
  }

  try {
    const chunks = splitTtsChunksFallback(cleaned, 160);
    const buffers: Uint8Array[] = [];
    let totalLen = 0;

    for (const chunk of chunks) {
      const params = new URLSearchParams({
        client: "gtx",
        ie: "UTF-8",
        tl: "ja",
        q: chunk,
      });
      const resp = await fetch(
        `https://translate.googleapis.com/translate_tts?${params.toString()}`
      );
      if (!resp.ok) {
        return { ok: false, error: `TTS HTTP ${resp.status}` };
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (!isValidMp3Bytes(bytes)) {
        return { ok: false, error: "TTS returned invalid MP3 data" };
      }
      buffers.push(bytes);
      totalLen += bytes.byteLength;
    }

    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const buf of buffers) {
      merged.set(buf, offset);
      offset += buf.byteLength;
    }

    return {
      ok: true,
      data: {
        filename: `koto_tts_${Date.now()}.mp3`,
        mime_type: "audio/mpeg",
        source: "tts",
        audio_base64: arrayBufferToBase64(merged),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "TTS fallback failed",
    };
  }
}

async function fetchDirectWordAudioFallback(
  kanji: string,
  kana: string
): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  const cleanKanji = kanji.trim();
  const cleanKana = kana.trim();
  if (!cleanKanji && !cleanKana) {
    return { ok: false, error: "No word expression or reading provided" };
  }

  const params = new URLSearchParams();
  if (cleanKanji && cleanKana && cleanKanji !== cleanKana) {
    params.set("kanji", cleanKanji);
    params.set("kana", cleanKana);
  } else {
    params.set("kana", cleanKana || cleanKanji);
  }

  try {
    const resp = await fetch(
      `https://assets.languagepod101.com/dictionary/japanese/audiomp3.php?${params.toString()}`
    );
    if (resp.ok) {
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (
        bytes.byteLength > 1000 &&
        bytes.byteLength !== LP101_MISSING_BYTE_LENGTH &&
        isValidMp3Bytes(bytes)
      ) {
        return {
          ok: true,
          data: {
            filename: `koto_word_${Date.now()}.mp3`,
            mime_type: "audio/mpeg",
            source: "languagepod101",
            audio_base64: arrayBufferToBase64(bytes),
          },
        };
      }
    }
  } catch {
    // Fall back to Japanese TTS below
  }

  return fetchDirectTtsAudioFallback(cleanKanji || cleanKana);
}

const OFFSCREEN_DOCUMENT_PATH = "src/pages/offscreen/index.html";
let capturedTabId: number | null = null;
let creatingOffscreen: Promise<void> | null = null;

async function getCapturedTabId(): Promise<number | null> {
  if (capturedTabId !== null) return capturedTabId;
  try {
    const res = await chrome.storage.session.get("capturedTabId");
    if (typeof res.capturedTabId === "number") {
      capturedTabId = res.capturedTabId;
    }
  } catch {
    // Ignore storage.session errors
  }
  return capturedTabId;
}

async function setCapturedTabId(tabId: number | null): Promise<void> {
  capturedTabId = tabId;
  try {
    if (tabId === null) {
      await chrome.storage.session.remove("capturedTabId");
    } else {
      await chrome.storage.session.set({ capturedTabId: tabId });
    }
  } catch {
    // Ignore storage.session errors
  }
}

function updateCaptureBadge(tabId: number | null, active: boolean): void {
  if (tabId === null) return;
  if (active) {
    void chrome.action
      .setBadgeBackgroundColor({ color: "#10b981", tabId })
      .catch(() => {});
    void chrome.action.setBadgeText({ text: "REC", tabId }).catch(() => {});
  } else {
    void chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
  }
}

async function hasOffscreenDocument(): Promise<boolean> {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  if (typeof chrome.runtime.getContexts === "function") {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: [
        chrome.offscreen.Reason.USER_MEDIA,
        chrome.offscreen.Reason.AUDIO_PLAYBACK,
      ],
      justification:
        "Record rolling tab audio buffer for immersion flashcard mining",
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

function getTabMediaStreamId(tabId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        reject(
          new Error(
            chrome.runtime.lastError?.message ??
              "Could not start tab capture stream"
          )
        );
        return;
      }
      resolve(streamId);
    });
  });
}

function sendMessageToOffscreen<T>(
  payload: Record<string, unknown>
): Promise<T | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { target: "offscreen", ...payload },
      (response: T | undefined) => {
        if (chrome.runtime.lastError || response === undefined) {
          resolve(null);
          return;
        }
        resolve(response);
      }
    );
  });
}

async function stopTabCaptureAndCleanup(): Promise<void> {
  const prevTab = await getCapturedTabId();
  if (await hasOffscreenDocument()) {
    await sendMessageToOffscreen({ type: "OFFSCREEN_STOP_CAPTURE" });
  }
  updateCaptureBadge(prevTab, false);
  await setCapturedTabId(null);
  if (prevTab !== null) {
    void chrome.tabs
      .sendMessage(prevTab, { type: "TAB_CAPTURE_STATE_CHANGED", active: false })
      .catch(() => {});
  }
}

async function startTabAudioCapture(
  targetTabId: number
): Promise<{ ok: true; active: true } | { ok: false; error: string }> {
  try {
    if (await hasOffscreenDocument()) {
      const status = await sendMessageToOffscreen<{
        ok: boolean;
        capturing: boolean;
        tabId: number | null;
      }>({ type: "OFFSCREEN_STATUS" });
      if (status?.capturing && status.tabId === targetTabId) {
        await setCapturedTabId(targetTabId);
        updateCaptureBadge(targetTabId, true);
        return { ok: true, active: true };
      }
      if (status?.capturing) {
        await stopTabCaptureAndCleanup();
      }
    }

    const streamId = await getTabMediaStreamId(targetTabId);
    await ensureOffscreenDocument();
    const startRes = await sendMessageToOffscreen<
      { ok: true; tabId: number } | { ok: false; error: string }
    >({
      type: "OFFSCREEN_START_CAPTURE",
      tabId: targetTabId,
      streamId,
    });

    if (!startRes || !startRes.ok) {
      updateCaptureBadge(targetTabId, false);
      await setCapturedTabId(null);
      return {
        ok: false,
        error:
          (startRes && !startRes.ok ? startRes.error : null) ??
          "Failed to initialize offscreen audio capture",
      };
    }

    await setCapturedTabId(targetTabId);
    updateCaptureBadge(targetTabId, true);
    void chrome.tabs
      .sendMessage(targetTabId, {
        type: "TAB_CAPTURE_STATE_CHANGED",
        active: true,
      })
      .catch(() => {});
    return { ok: true, active: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : "Could not start tab audio capture",
    };
  }
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "toggle-tab-audio-capture" || tab?.id === undefined) return;
  const tabId = tab.id;
  void (async () => {
    if ((await getCapturedTabId()) === tabId && (await hasOffscreenDocument())) {
      await stopTabCaptureAndCleanup();
      return;
    }
    await startTabAudioCapture(tabId);
  })();
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  void (async () => {
    const active = await getCapturedTabId();
    if (active === closedTabId) {
      if (await hasOffscreenDocument()) {
        await sendMessageToOffscreen({ type: "OFFSCREEN_STOP_CAPTURE" });
      }
      await setCapturedTabId(null);
    }
  })();
});

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get("settings");
  if (!existing.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
});

chrome.runtime.onMessage.addListener(
  (message: BackgroundMessage, sender, sendResponse) => {
    if (
      sender.id !== chrome.runtime.id ||
      (message as { target?: string })?.target === "offscreen"
    ) {
      return false;
    }

    if (message?.type === "GET_TAB_CAPTURE_STATUS") {
      (async () => {
        const storedTab = await getCapturedTabId();
        if (!(await hasOffscreenDocument())) {
          if (storedTab !== null) {
            updateCaptureBadge(storedTab, false);
            await setCapturedTabId(null);
          }
          sendResponse({ ok: true, active: false, capturedTabId: null });
          return;
        }
        const status = await sendMessageToOffscreen<{
          ok: boolean;
          capturing: boolean;
          tabId: number | null;
        }>({ type: "OFFSCREEN_STATUS" });
        const realTabId = status?.capturing ? status.tabId : null;
        if (realTabId !== storedTab) {
          if (storedTab !== null) updateCaptureBadge(storedTab, false);
          await setCapturedTabId(realTabId);
        }
        if (realTabId !== null) {
          updateCaptureBadge(realTabId, true);
        }
        sendResponse({
          ok: true,
          active:
            Boolean(status?.capturing) &&
            (message.tabId === undefined || status?.tabId === message.tabId),
          capturedTabId: realTabId,
        });
      })();
      return true;
    }

    if (message?.type === "START_TAB_AUDIO_CAPTURE") {
      const targetTabId = message.tabId ?? sender.tab?.id;
      if (targetTabId === undefined) {
        sendResponse({ ok: false, error: "No target tab for audio capture" });
        return false;
      }
      void startTabAudioCapture(targetTabId).then(sendResponse);
      return true;
    }

    if (message?.type === "STOP_TAB_AUDIO_CAPTURE") {
      (async () => {
        await stopTabCaptureAndCleanup();
        sendResponse({ ok: true, active: false });
      })();
      return true;
    }

    if (message?.type === "OFFSCREEN_CAPTURE_ENDED") {
      (async () => {
        const active = await getCapturedTabId();
        updateCaptureBadge(message.tabId ?? active, false);
        if (active === null || active === message.tabId) {
          await setCapturedTabId(null);
        }
      })();
      return false;
    }

    if (message?.type === "VIDEO_PLAYHEAD_SYNC") {
      const senderTabId = sender.tab?.id;
      if (senderTabId !== undefined) {
        void (async () => {
          const active = await getCapturedTabId();
          if (active === senderTabId && (await hasOffscreenDocument())) {
            void chrome.runtime
              .sendMessage({
                target: "offscreen",
                type: "OFFSCREEN_PLAYHEAD_SYNC",
                tabId: senderTabId,
                mediaId: message.mediaId,
                mediaTime: message.mediaTime,
                paused: message.paused,
                playbackRate: message.playbackRate,
              })
              .catch(() => {});
          }
        })();
      }
      return false;
    }

    if (message?.type === "EXTRACT_TAB_CAPTURE_AUDIO") {
      (async () => {
        const senderTabId = sender.tab?.id;
        if (senderTabId === undefined || !(await hasOffscreenDocument())) {
          sendResponse({
            ok: false,
            active: false,
            coverage: 0,
            reason: "not_capturing",
          });
          return;
        }

        const offscreenRes = await sendMessageToOffscreen<
          | { ok: true; active: true; coverage: number; wavBase64: string }
          | {
              ok: false;
              active: boolean;
              coverage: number;
              reason: string;
            }
        >({
          type: "OFFSCREEN_EXTRACT_WAV",
          tabId: senderTabId,
          mediaId: message.mediaId,
          start: message.start,
          end: message.end,
          padMs: message.padMs ?? 500,
        });

        if (!offscreenRes || !offscreenRes.ok) {
          sendResponse({
            ok: false,
            active: Boolean(offscreenRes?.active),
            coverage: offscreenRes?.coverage ?? 0,
            reason: offscreenRes?.reason ?? "not_capturing",
          });
          return;
        }

        const settings = await getSettings();
        const transcoded = await fetchTranscodeAudio(
          settings.backendUrl,
          offscreenRes.wavBase64
        );
        if (transcoded.ok) {
          sendResponse({
            ok: true,
            active: true,
            coverage: offscreenRes.coverage,
            base64: transcoded.data.audio_base64,
            ext: "mp3",
          });
        } else {
          sendResponse({
            ok: true,
            active: true,
            coverage: offscreenRes.coverage,
            base64: offscreenRes.wavBase64,
            ext: "wav",
          });
        }
      })();
      return true;
    }

    if (message?.type === "CHECK_BACKEND_HEALTH") {
      (async () => {
        const settings = await getSettings();
        const result = await fetchBackendHealth(
          sanitizeLocalHttpUrl(message.backendUrl, settings.backendUrl)
        );
        sendResponse(result);
      })();
      return true;
    }

    if (message?.type === "GET_CACHED_SUBTITLES") {
      (async () => {
        const settings = await getSettings();
        const data = await fetchCachedSubtitles(
          settings.backendUrl,
          message.mediaId
        );
        sendResponse({ ok: true, data });
      })();
      return true;
    }

    if (message?.type === "TOKENIZE_CUES") {
      (async () => {
        const settings = await getSettings();
        const data = await fetchTokenizedCues(
          settings.backendUrl,
          message.cues
        );
        sendResponse({ ok: true, data });
      })();
      return true;
    }

    if (message?.type === "LOOKUP_WORD") {
      (async () => {
        const settings = await getSettings();
        const data = await fetchDictionaryLookup(
          settings.backendUrl,
          message.term,
          message.reading,
          message.surface
        );
        sendResponse({ ok: true, data });
      })();
      return true;
    }

    if (message?.type === "LEMMATIZE_TERMS") {
      (async () => {
        const settings = await getSettings();
        const data = await fetchLemmatizedTerms(
          settings.backendUrl,
          message.terms
        );
        sendResponse({ ok: true, data });
      })();
      return true;
    }

    if (message?.type === "SLICE_AUDIO") {
      (async () => {
        const settings = await getSettings();
        const result = await fetchAudioSlice(settings.backendUrl, {
          youtubeUrl: message.youtubeUrl,
          filePath: message.filePath,
          start: message.start,
          end: message.end,
          padMs: message.padMs,
        });
        sendResponse(result);
      })();
      return true;
    }

    if (message?.type === "TRANSCODE_AUDIO") {
      (async () => {
        const settings = await getSettings();
        const result = await fetchTranscodeAudio(
          settings.backendUrl,
          message.wavBase64
        );
        sendResponse(result);
      })();
      return true;
    }

    if (message?.type === "FETCH_WORD_AUDIO") {
      (async () => {
        const settings = await getSettings();
        const backendRes = await fetchWordAudio(settings.backendUrl, {
          kanji: message.kanji,
          kana: message.kana,
        });
        if (backendRes.ok) {
          sendResponse(backendRes);
          return;
        }
        const directRes = await fetchDirectWordAudioFallback(
          message.kanji,
          message.kana
        );
        sendResponse(directRes);
      })();
      return true;
    }

    if (message?.type === "FETCH_TTS_AUDIO") {
      (async () => {
        const settings = await getSettings();
        const backendRes = await fetchTtsAudio(settings.backendUrl, {
          text: message.text,
        });
        if (backendRes.ok) {
          sendResponse(backendRes);
          return;
        }
        const directRes = await fetchDirectTtsAudioFallback(message.text);
        sendResponse(directRes);
      })();
      return true;
    }

    if (message?.type === "EXPLAIN_CONTEXT") {
      (async () => {
        const settings = await getSettings();
        const result = await fetchContextExplanation(
          settings.backendUrl,
          message.params
        );
        sendResponse(result);
      })();
      return true;
    }

    if (message?.type === "GENERATE_CARD_AI") {
      (async () => {
        const settings = await getSettings();
        sendResponse(await fetchCardAiFields(settings.backendUrl, message.params));
      })();
      return true;
    }

    if (message?.type === "ANKI_INVOKE") {
      (async () => {
        const settings = await getSettings();
        if (!ALLOWED_ANKI_ACTIONS.has(message.action)) {
          sendResponse({
            ok: false,
            error: `Blocked disallowed AnkiConnect action: ${message.action}`,
          });
          return;
        }
        try {
          const result = await invokeAnkiDirect(
            sanitizeLocalHttpUrl(message.ankiConnectUrl, settings.ankiConnectUrl),
            message.action,
            message.params ?? {}
          );
          sendResponse({ ok: true, result });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "AnkiConnect error",
          });
        }
      })();
      return true;
    }

    if (message?.type === "ANKI_FETCH_SYNC_BATCH") {
      (async () => {
        const settings = await getSettings();
        try {
          const rawCards = await invokeAnkiDirect<AnkiCardInfo[]>(
            sanitizeLocalHttpUrl(message.ankiConnectUrl, settings.ankiConnectUrl),
            "cardsInfo",
            { cards: message.cards }
          );
          const compact: CompactAnkiCard[] = [];
          for (const card of rawCards) {
            const expression = extractExpressionFromCard(
              card.fields ?? {},
              message.expressionFields
            );
            if (!expression) continue;
            compact.push({
              expression,
              interval: card.interval ?? 0,
              type: card.type ?? 0,
              queue: card.queue ?? 0,
            });
          }
          sendResponse({ ok: true, result: compact });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "AnkiConnect error",
          });
        }
      })();
      return true;
    }

    if (message?.type === "CAPTURE_TAB_VISIBLE_FRAME") {
      if (sender.tab?.windowId === undefined) {
        sendResponse({ ok: false, error: "No active tab window for capture" });
        return false;
      }
      chrome.tabs.captureVisibleTab(
        sender.tab.windowId,
        { format: "jpeg", quality: 92 },
        (dataUrl) => {
          if (chrome.runtime.lastError || !dataUrl) {
            sendResponse({
              ok: false,
              error: chrome.runtime.lastError?.message ?? "Tab capture failed",
            });
            return;
          }
          sendResponse({ ok: true, dataUrl });
        }
      );
      return true;
    }

    return false;
  }
);

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "subtitle-generate") return;
  if (port.sender?.id && port.sender.id !== chrome.runtime.id) {
    port.disconnect();
    return;
  }

  const abortController = new AbortController();
  let disconnected = false;

  const safePost = (payload: unknown) => {
    if (disconnected) return;
    try {
      port.postMessage(payload);
    } catch {
      disconnected = true;
    }
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    abortController.abort();
  });

  port.onMessage.addListener((msg: GeneratePortMessage) => {
    if (msg?.type !== "START_GENERATE") return;

    safePost({ type: "ACK" });
    safePost({
      type: "PROGRESS",
      data: {
        stage: "connecting",
        percent: 3,
        message: "Contacting local backend...",
      },
    });

    (async () => {
      const keepAliveTimer = setInterval(() => {
        safePost({ type: "PING" });
        void chrome.runtime.getPlatformInfo();
      }, 10_000);

      try {
        const settings = await getSettings();
        const baseUrl = settings.backendUrl.replace(/\/+$/, "");

        const response = await fetch(`${baseUrl}/api/subtitles/generate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            "X-KotoImmerse-Client": "1",
          },
          body: JSON.stringify({
            youtube_url: msg.youtubeUrl,
            file_path: msg.filePath,
            language: "ja",
            model_preference: msg.modelPreference ?? settings.whisperModel ?? "auto",
            force: Boolean(msg.force),
          }),
          signal: abortController.signal,
        });

        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => "");
          safePost({
            type: "ERROR",
            error: text || `HTTP ${response.status} ${response.statusText}`,
          });
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        let completed = false;

        const handleParsedBlock = (block: string) => {
          const parsed = parseSseBlock(block);
          if (!parsed) return;

          if (parsed.event === "progress") {
            const ev = JSON.parse(parsed.data) as SubtitleProgressEvent;
            safePost({ type: "PROGRESS", data: ev });
          } else if (parsed.event === "complete") {
            completed = true;
            const payload = JSON.parse(parsed.data) as SubtitleResultPayload;
            safePost({ type: "COMPLETE", data: payload });
          } else if (parsed.event === "error") {
            completed = true;
            const errObj = JSON.parse(parsed.data) as { detail?: string };
            safePost({
              type: "ERROR",
              error: errObj.detail ?? "Subtitle generation failed",
            });
          }
        };

        while (!disconnected) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split(/\r?\n\r?\n/);
          buffer = parts.pop() ?? "";

          for (const block of parts) {
            handleParsedBlock(block);
          }
        }

        buffer += decoder.decode();
        if (buffer.trim()) {
          handleParsedBlock(buffer);
        }

        if (!completed && !disconnected && !abortController.signal.aborted) {
          safePost({
            type: "ERROR",
            error: "Stream closed before completion.",
          });
        }
      } catch (err) {
        if (abortController.signal.aborted || disconnected) return;
        safePost({
          type: "ERROR",
          error:
            err instanceof Error
              ? err.message
              : "Failed to connect to local backend",
        });
      } finally {
        clearInterval(keepAliveTimer);
      }
    })();
  });
});
