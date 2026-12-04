import type {
  DictionaryLookupResponse,
  SubtitleCue,
  SubtitleToken,
  WhisperModelPreference,
} from "../types/subtitle";

export interface GpuStatus {
  available: boolean;
  name: string | null;
  vram_total_mb: number | null;
  vram_used_mb: number | null;
}

export interface HealthResponse {
  status: "ok";
  service: string;
  version: string;
  python_version: string;
  whisper_model: string;
  compute_type: string;
  llm_provider: string;
  llm_model: string;
  gpu: GpuStatus;
}

export type BackendHealthResult =
  | { connected: true; data: HealthResponse }
  | { connected: false; error: string };

export interface SubtitleProgressEvent {
  stage: string;
  percent: number;
  message: string;
}

export interface SubtitleResultPayload {
  media_id: string;
  source: string;
  cached: boolean;
  model: string;
  duration_seconds: number;
  srt: string;
  cues: SubtitleCue[];
}

export interface TokenizeCueInput {
  id: string;
  text: string;
}

export interface TokenizedCueResult {
  id: string;
  tokens: SubtitleToken[];
}

export interface AudioSliceResponse {
  media_id: string;
  filename: string;
  mime_type: string;
  audio_base64: string;
  duration_seconds: number;
}

export interface GeneratedAudioResponse {
  filename: string;
  mime_type: string;
  source: string;
  audio_base64: string;
}

export interface ExplainContextParams {
  targetWord: string;
  surface?: string;
  reading?: string;
  sentence: string;
  prevLines: string[];
  nextLines: string[];
}

export interface ExplainContextResponse {
  explanation: string;
  model: string;
  provider: string;
}

export interface CardAiParams {
  targetWord: string;
  surface?: string;
  reading?: string;
  meaningHint?: string;
  sourceLine?: string;
  needDefinition: boolean;
}

export interface CardAiResponse {
  sentence: string;
  word_in_sentence: string;
  translation: string;
  definition: string;
  notes: string;
  model: string;
  provider: string;
}

export async function fetchBackendHealth(
  backendUrl: string
): Promise<BackendHealthResult> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      return {
        connected: false,
        error: `HTTP ${response.status} ${response.statusText}`,
      };
    }
    const data = (await response.json()) as HealthResponse;
    return { connected: true, data };
  } catch (err) {
    return {
      connected: false,
      error: err instanceof Error ? err.message : "Backend unreachable",
    };
  }
}

export async function fetchCachedSubtitles(
  backendUrl: string,
  mediaId: string
): Promise<SubtitleResultPayload | null> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(
      `${normalized}/api/subtitles/cache/${encodeURIComponent(mediaId)}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
      }
    );
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as SubtitleResultPayload;
  } catch {
    return null;
  }
}

export async function fetchTokenizedCues(
  backendUrl: string,
  cues: TokenizeCueInput[]
): Promise<TokenizedCueResult[] | null> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/nlp/tokenize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({ cues }),
    });
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as {
      results: TokenizedCueResult[];
    };
    return payload.results;
  } catch {
    return null;
  }
}

export async function fetchDictionaryLookup(
  backendUrl: string,
  term: string,
  reading?: string,
  surface?: string
): Promise<DictionaryLookupResponse | null> {
  const normalized = backendUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({ term });
  if (reading) params.set("reading", reading);
  if (surface) params.set("surface", surface);

  try {
    const response = await fetch(
      `${normalized}/api/nlp/lookup?${params.toString()}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
      }
    );
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as DictionaryLookupResponse;
  } catch {
    return null;
  }
}

export async function fetchLemmatizedTerms(
  backendUrl: string,
  terms: string[]
): Promise<string[] | null> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/nlp/lemmatize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({ terms }),
    });
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as { lemmas: string[] };
    return payload.lemmas;
  } catch {
    return null;
  }
}

export async function fetchAudioSlice(
  backendUrl: string,
  params: {
    youtubeUrl?: string;
    filePath?: string;
    start: number;
    end: number;
    padMs?: number;
  }
): Promise<{ ok: true; data: AudioSliceResponse } | { ok: false; error: string }> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/media/slice-audio`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({
        youtube_url: params.youtubeUrl,
        file_path: params.filePath,
        start: params.start,
        end: params.end,
        pad_ms: params.padMs ?? 150,
      }),
    });
    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      return {
        ok: false,
        error: errBody?.detail ?? `HTTP ${response.status} ${response.statusText}`,
      };
    }
    const data = (await response.json()) as AudioSliceResponse;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Audio slice request failed",
    };
  }
}

export async function fetchWordAudio(
  backendUrl: string,
  params: { kanji: string; kana: string }
): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/media/word-audio`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({
        kanji: params.kanji,
        kana: params.kana,
      }),
    });
    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      return {
        ok: false,
        error: errBody?.detail ?? `HTTP ${response.status} ${response.statusText}`,
      };
    }
    const data = (await response.json()) as GeneratedAudioResponse;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Word audio request failed",
    };
  }
}

export async function fetchTtsAudio(
  backendUrl: string,
  params: { text: string }
): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/media/tts-audio`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({
        text: params.text,
      }),
    });
    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      return {
        ok: false,
        error: errBody?.detail ?? `HTTP ${response.status} ${response.statusText}`,
      };
    }
    const data = (await response.json()) as GeneratedAudioResponse;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "TTS audio request failed",
    };
  }
}

export async function fetchTranscodeAudio(
  backendUrl: string,
  wavBase64: string
): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/media/transcode-audio`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({
        wav_base64: wavBase64,
      }),
    });
    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      return {
        ok: false,
        error: errBody?.detail ?? `HTTP ${response.status} ${response.statusText}`,
      };
    }
    const data = (await response.json()) as GeneratedAudioResponse;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Transcode audio request failed",
    };
  }
}

export async function fetchContextExplanation(
  backendUrl: string,
  params: ExplainContextParams
): Promise<{ ok: true; data: ExplainContextResponse } | { ok: false; error: string }> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/explain`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({
        target_word: params.targetWord,
        surface: params.surface,
        reading: params.reading,
        sentence: params.sentence,
        prev_lines: params.prevLines,
        next_lines: params.nextLines,
      }),
    });
    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      return {
        ok: false,
        error: errBody?.detail ?? `HTTP ${response.status} ${response.statusText}`,
      };
    }
    const data = (await response.json()) as ExplainContextResponse;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Explain request failed",
    };
  }
}

export async function fetchCardAiFields(
  backendUrl: string,
  params: CardAiParams
): Promise<{ ok: true; data: CardAiResponse } | { ok: false; error: string }> {
  const normalized = backendUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${normalized}/api/card-ai/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-KotoImmerse-Client": "1",
      },
      body: JSON.stringify({
        target_word: params.targetWord,
        surface: params.surface,
        reading: params.reading,
        meaning_hint: params.meaningHint,
        source_line: params.sourceLine,
        need_definition: params.needDefinition,
      }),
    });
    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      return {
        ok: false,
        error: errBody?.detail ?? `HTTP ${response.status} ${response.statusText}`,
      };
    }
    const data = (await response.json()) as CardAiResponse;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "AI card request failed",
    };
  }
}

export function checkBackendHealthViaWorker(
  backendUrl?: string
): Promise<BackendHealthResult> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "CHECK_BACKEND_HEALTH", backendUrl },
      (response: BackendHealthResult | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            connected: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function getCachedSubtitlesViaWorker(
  mediaId: string
): Promise<SubtitleResultPayload | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "GET_CACHED_SUBTITLES", mediaId },
      (response: { ok: boolean; data: SubtitleResultPayload | null } | undefined) => {
        if (chrome.runtime.lastError || !response?.ok) {
          resolve(null);
          return;
        }
        resolve(response.data);
      }
    );
  });
}

export function tokenizeCuesViaWorker(
  cues: TokenizeCueInput[]
): Promise<TokenizedCueResult[] | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "TOKENIZE_CUES", cues },
      (response: { ok: boolean; data: TokenizedCueResult[] | null } | undefined) => {
        if (chrome.runtime.lastError || !response?.ok) {
          resolve(null);
          return;
        }
        resolve(response.data);
      }
    );
  });
}

export function lookupWordViaWorker(
  term: string,
  reading?: string,
  surface?: string
): Promise<DictionaryLookupResponse | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "LOOKUP_WORD", term, reading, surface },
      (response: { ok: boolean; data: DictionaryLookupResponse | null } | undefined) => {
        if (chrome.runtime.lastError || !response?.ok) {
          resolve(null);
          return;
        }
        resolve(response.data);
      }
    );
  });
}

export function lemmatizeTermsViaWorker(
  terms: string[]
): Promise<string[] | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "LEMMATIZE_TERMS", terms },
      (response: { ok: boolean; data: string[] | null } | undefined) => {
        if (chrome.runtime.lastError || !response?.ok) {
          resolve(null);
          return;
        }
        resolve(response.data);
      }
    );
  });
}

export function sliceAudioViaWorker(params: {
  youtubeUrl?: string;
  filePath?: string;
  start: number;
  end: number;
  padMs?: number;
}): Promise<{ ok: true; data: AudioSliceResponse } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "SLICE_AUDIO", ...params },
      (
        response:
          | { ok: true; data: AudioSliceResponse }
          | { ok: false; error: string }
          | undefined
      ) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function fetchWordAudioViaWorker(params: {
  kanji: string;
  kana: string;
}): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "FETCH_WORD_AUDIO", ...params },
      (
        response:
          | { ok: true; data: GeneratedAudioResponse }
          | { ok: false; error: string }
          | undefined
      ) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function fetchTtsAudioViaWorker(
  text: string
): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "FETCH_TTS_AUDIO", text },
      (
        response:
          | { ok: true; data: GeneratedAudioResponse }
          | { ok: false; error: string }
          | undefined
      ) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function transcodeAudioViaWorker(
  wavBase64: string
): Promise<{ ok: true; data: GeneratedAudioResponse } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "TRANSCODE_AUDIO", wavBase64 },
      (
        response:
          | { ok: true; data: GeneratedAudioResponse }
          | { ok: false; error: string }
          | undefined
      ) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export interface TabCaptureStatusResult {
  ok: boolean;
  active: boolean;
  capturedTabId: number | null;
}

export type TabAudioExtractResult =
  | {
      ok: true;
      active: true;
      coverage: number;
      base64: string;
      ext: "mp3" | "wav";
    }
  | {
      ok: false;
      active: boolean;
      coverage: number;
      reason: string;
    };

export function getTabCaptureStatusViaWorker(
  tabId?: number
): Promise<TabCaptureStatusResult> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "GET_TAB_CAPTURE_STATUS", tabId },
      (response: TabCaptureStatusResult | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({ ok: false, active: false, capturedTabId: null });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function startTabAudioCaptureViaWorker(
  tabId?: number
): Promise<{ ok: true; active: true } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "START_TAB_AUDIO_CAPTURE", tabId },
      (
        response:
          | { ok: true; active: true }
          | { ok: false; error: string }
          | undefined
      ) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function stopTabAudioCaptureViaWorker(): Promise<{
  ok: boolean;
  active: boolean;
}> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "STOP_TAB_AUDIO_CAPTURE" },
      (response: { ok: boolean; active: boolean } | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({ ok: false, active: false });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function sendPlayheadSyncViaWorker(params: {
  mediaId?: string;
  mediaTime: number;
  paused: boolean;
  playbackRate: number;
}): void {
  try {
    chrome.runtime.sendMessage({ type: "VIDEO_PLAYHEAD_SYNC", ...params }, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // Ignore invalidated context errors
  }
}

export function extractTabCaptureAudioViaWorker(params: {
  mediaId?: string;
  start: number;
  end: number;
  padMs?: number;
}): Promise<TabAudioExtractResult> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "EXTRACT_TAB_CAPTURE_AUDIO", ...params },
      (response: TabAudioExtractResult | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            active: false,
            coverage: 0,
            reason: chrome.runtime.lastError?.message ?? "not_capturing",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function explainInContextViaWorker(
  params: ExplainContextParams
): Promise<{ ok: true; data: ExplainContextResponse } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "EXPLAIN_CONTEXT", params },
      (
        response:
          | { ok: true; data: ExplainContextResponse }
          | { ok: false; error: string }
          | undefined
      ) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export function generateCardAiViaWorker(
  params: CardAiParams
): Promise<{ ok: true; data: CardAiResponse } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "GENERATE_CARD_AI", params },
      (
        response:
          | { ok: true; data: CardAiResponse }
          | { ok: false; error: string }
          | undefined
      ) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "No worker response",
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

export type PortServerMessage =
  | { type: "ACK" }
  | { type: "PING" }
  | { type: "PROGRESS"; data: SubtitleProgressEvent }
  | { type: "COMPLETE"; data: SubtitleResultPayload }
  | { type: "ERROR"; error: string };

const REFRESH_TAB_ERROR =
  "Extension was updated or reloaded — please refresh this tab (F5) and try again.";

function isExtensionContextValid(): boolean {
  try {
    return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

export function startSubtitleGenerationPort(
  params: {
    youtubeUrl?: string;
    filePath?: string;
    force?: boolean;
    modelPreference?: WhisperModelPreference;
  },
  handlers: {
    onProgress: (ev: SubtitleProgressEvent) => void;
    onComplete: (payload: SubtitleResultPayload) => void;
    onError: (error: string) => void;
  }
): () => void {
  let settled = false;
  let acked = false;
  let port: chrome.runtime.Port | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;

  const clearStartupTimer = () => {
    if (startupTimer !== null) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  };

  const failOnce = (error: string, defer = false) => {
    if (settled) return;
    settled = true;
    clearStartupTimer();
    if (defer) {
      queueMicrotask(() => handlers.onError(error));
    } else {
      handlers.onError(error);
    }
  };

  const disconnectPort = () => {
    if (!port) return;
    try {
      port.disconnect();
    } catch {
      // Ignore already disconnected port
    }
  };

  if (!isExtensionContextValid()) {
    failOnce(REFRESH_TAB_ERROR, true);
    return () => {
      settled = true;
      clearStartupTimer();
    };
  }

  try {
    port = chrome.runtime.connect({ name: "subtitle-generate" });

    startupTimer = setTimeout(() => {
      if (!acked && !settled) {
        failOnce(
          "Timed out connecting to extension background worker. Please refresh this tab (F5) and try again."
        );
        disconnectPort();
      }
    }, 8000);

    port.onMessage.addListener((msg: PortServerMessage) => {
      if (msg.type === "ACK" || msg.type === "PING") {
        acked = true;
        clearStartupTimer();
        return;
      }
      if (msg.type === "PROGRESS") {
        acked = true;
        clearStartupTimer();
        handlers.onProgress(msg.data);
      } else if (msg.type === "COMPLETE") {
        acked = true;
        clearStartupTimer();
        if (!settled) {
          settled = true;
          handlers.onComplete(msg.data);
        }
        disconnectPort();
      } else if (msg.type === "ERROR") {
        acked = true;
        clearStartupTimer();
        if (!settled) {
          settled = true;
          handlers.onError(msg.error);
        }
        disconnectPort();
      }
    });

    port.onDisconnect.addListener(() => {
      clearStartupTimer();
      if (!settled) {
        const errMsg = chrome.runtime?.lastError?.message;
        failOnce(
          errMsg ||
            "Connection to extension background worker closed unexpectedly. Please refresh this tab (F5) and try again."
        );
      }
    });

    port.postMessage({
      type: "START_GENERATE",
      youtubeUrl: params.youtubeUrl,
      filePath: params.filePath,
      force: Boolean(params.force),
      modelPreference: params.modelPreference,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err ?? "");
    const message = rawMsg.includes("Extension context invalidated")
      ? REFRESH_TAB_ERROR
      : rawMsg || "Failed to connect to extension background worker.";
    failOnce(message, true);
    disconnectPort();
    return () => {
      settled = true;
      clearStartupTimer();
    };
  }

  return () => {
    settled = true;
    clearStartupTimer();
    disconnectPort();
  };
}
