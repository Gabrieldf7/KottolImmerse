import { useEffect, useState } from "preact/hooks";
import {
  ensureAnkiCardImageStyling,
  fetchAnkiDeckNames,
  invokeAnkiViaWorker,
  isAnkiCollectionUnavailableError,
  syncAnkiKnownWords,
} from "../../core/ankiClient";
import {
  checkBackendHealthViaWorker,
  getTabCaptureStatusViaWorker,
  startTabAudioCaptureViaWorker,
  stopTabAudioCaptureViaWorker,
  type BackendHealthResult,
} from "../../core/backendClient";
import { getWordStatusCounts } from "../../core/dictionaryDb";
import {
  DEFAULT_SETTINGS,
  getPresetFieldsForNoteType,
  normalizeExtensionSettings,
  type AnkiFieldMapping,
  type AnkiSyncStats,
  type ExtensionSettings,
  type TextScannerModifier,
  type WhisperModelPreference,
} from "../../types/subtitle";

const FIELD_MAPPING_LABELS: Array<{
  key: keyof AnkiFieldMapping;
  label: string;
}> = [
  { key: "targetWord", label: "Word" },
  { key: "sentence", label: "Sentence" },
  { key: "sentenceAudio", label: "Sentence audio" },
  { key: "definitions", label: "Definitions" },
  { key: "screenshot", label: "Screenshot" },
  { key: "explanation", label: "Explanation" },
  { key: "sentenceTranslation", label: "Sentence translation" },
];

const DISPLAY_TOGGLES: Array<{
  key:
    | "overlayEnabled"
    | "showFurigana"
    | "highlightWordStatus"
    | "hoverToPause"
    | "autoPause"
    | "hotkeysEnabled";
  label: string;
  title?: string;
}> = [
  { key: "overlayEnabled", label: "Subtitles" },
  { key: "showFurigana", label: "Furigana" },
  { key: "highlightWordStatus", label: "Underline new words" },
  { key: "hoverToPause", label: "Pause on hover" },
  { key: "autoPause", label: "Pause after each line" },
  { key: "hotkeysEnabled", label: "Keyboard shortcuts", title: "A / S / D / Space" },
];

export function Popup() {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [health, setHealth] = useState<BackendHealthResult | null>(null);
  const [checking, setChecking] = useState<boolean>(true);

  const [ankiConnected, setAnkiConnected] = useState<boolean | null>(null);
  const [ankiWaitingProfile, setAnkiWaitingProfile] = useState<boolean>(false);
  const [ankiDecks, setAnkiDecks] = useState<string[]>([]);
  const [ankiModels, setAnkiModels] = useState<string[]>([]);
  const [modelFields, setModelFields] = useState<string[]>([]);
  const [ankiError, setAnkiError] = useState<string | null>(null);
  const [syncingAnki, setSyncingAnki] = useState<boolean>(false);
  const [miningOpen, setMiningOpen] = useState<boolean>(false);
  const [attachStatus, setAttachStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [canCaptureTab, setCanCaptureTab] = useState<boolean>(true);
  const [tabCaptureActive, setTabCaptureActive] = useState<boolean>(false);
  const [tabCaptureBusy, setTabCaptureBusy] = useState<boolean>(false);
  const [tabCaptureError, setTabCaptureError] = useState<string | null>(null);
  const [wordCounts, setWordCounts] = useState<AnkiSyncStats>({
    known: 0,
    learning: 0,
    ignored: 0,
  });
  const [fieldsText, setFieldsText] = useState<string>(
    DEFAULT_SETTINGS.ankiSync.expressionFields.join(", ")
  );

  const refreshHealth = async (backendUrl?: string) => {
    setChecking(true);
    const result = await checkBackendHealthViaWorker(backendUrl);
    setHealth(result);
    setChecking(false);
  };

  const loadModelFields = async (modelName: string, ankiUrl?: string) => {
    if (!modelName) {
      setModelFields([]);
      return;
    }
    const res = await invokeAnkiViaWorker<string[]>(
      "modelFieldNames",
      { modelName },
      ankiUrl
    );
    if (res.ok) {
      setModelFields(res.result);
    } else {
      setModelFields([]);
    }
  };

  const refreshAnki = async (ankiUrl?: string, noteType?: string) => {
    const res = await fetchAnkiDeckNames(ankiUrl);
    if (res.ok) {
      setAnkiConnected(true);
      setAnkiWaitingProfile(false);
      setAnkiDecks(res.result.slice().sort());
      setAnkiError(null);

      const modelsRes = await invokeAnkiViaWorker<string[]>(
        "modelNames",
        {},
        ankiUrl
      );
      if (modelsRes.ok) {
        setAnkiModels(modelsRes.result.slice().sort());
      }
      if (noteType) {
        await loadModelFields(noteType, ankiUrl);
        void ensureAnkiCardImageStyling(noteType, ankiUrl);
      }
    } else {
      setAnkiConnected(false);
      setAnkiWaitingProfile(isAnkiCollectionUnavailableError(res.error));
      setAnkiError(res.error);
    }
  };

  const refreshWordCounts = async () => {
    const counts = await getWordStatusCounts();
    setWordCounts(counts);
  };

  const isKnownVideoPageUrl = (rawUrl?: string): boolean => {
    if (!rawUrl) return false;
    return /youtube\.com\/(?:watch|shorts\/|live\/|embed\/)|youtu\.be\/|netflix\.com\/watch|crunchyroll\.com\/watch|bilibili\.com\/video|nicovideo\.jp\/watch|twitch\.tv\/videos|vimeo\.com\/\d+|primevideo\.com|disneyplus\.com|abema\.tv|tver\.jp/i.test(
      rawUrl
    );
  };

  useEffect(() => {
    chrome.storage.local.get("settings", (stored) => {
      const { settings: merged, migrated } = normalizeExtensionSettings(
        (stored.settings ?? null) as Partial<ExtensionSettings> | null
      );
      setSettings(merged);
      setFieldsText(merged.ankiSync.expressionFields.join(", "));
      if (migrated) {
        void chrome.storage.local.set({ settings: merged });
      }
      void refreshHealth(merged.backendUrl);
      void refreshAnki(merged.ankiConnectUrl, merged.anki.noteType);
      void refreshWordCounts();
    });

    const initTabAudioCapture = async () => {
      try {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (!tab?.id) return;
        setActiveTabId(tab.id);
        const isHttpTab = Boolean(tab.url && /^https?:\/\//i.test(tab.url));
        setCanCaptureTab(isHttpTab);

        const status = await getTabCaptureStatusViaWorker(tab.id);
        if (status.active) {
          setTabCaptureActive(true);
          return;
        }
        if (!isHttpTab) {
          return;
        }

        let hasVideo = isKnownVideoPageUrl(tab.url);
        if (!hasVideo) {
          hasVideo = await new Promise<boolean>((resolve) => {
            try {
              chrome.tabs.sendMessage(
                tab.id!,
                { type: "KOTO_HAS_ACTIVE_VIDEO" },
                (resp: { hasVideo?: boolean } | undefined) => {
                  void chrome.runtime.lastError;
                  resolve(Boolean(resp?.hasVideo));
                }
              );
            } catch {
              resolve(false);
            }
          });
        }

        if (hasVideo) {
          setTabCaptureBusy(true);
          const started = await startTabAudioCaptureViaWorker(tab.id);
          setTabCaptureBusy(false);
          if (started.ok) {
            setTabCaptureActive(true);
            setTabCaptureError(null);
          } else {
            setTabCaptureActive(false);
            setTabCaptureError(started.error);
          }
        }
      } catch {
        setTabCaptureBusy(false);
      }
    };
    void initTabAudioCapture();
  }, []);

  const persistSettings = async (next: ExtensionSettings) => {
    setSettings(next);
    await chrome.storage.local.set({ settings: next });
  };

  const updateSetting = async <K extends keyof ExtensionSettings>(
    key: K,
    value: ExtensionSettings[K]
  ) => {
    await persistSettings({ ...settings, [key]: value });
  };

  const toggleDeck = async (deckName: string) => {
    const current = settings.ankiSync.decks;
    const nextDecks = current.includes(deckName)
      ? current.filter((d) => d !== deckName)
      : [...current, deckName];
    await persistSettings({
      ...settings,
      ankiSync: { ...settings.ankiSync, decks: nextDecks },
    });
  };

  const handleFieldsBlur = async () => {
    const parsed = fieldsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const nextFields =
      parsed.length > 0 ? parsed : DEFAULT_SETTINGS.ankiSync.expressionFields;
    setFieldsText(nextFields.join(", "));
    await persistSettings({
      ...settings,
      ankiSync: { ...settings.ankiSync, expressionFields: nextFields },
    });
  };

  const handleNoteTypeChange = async (nextNoteType: string) => {
    const presetFields = getPresetFieldsForNoteType(nextNoteType);
    const next = {
      ...settings,
      anki: {
        ...settings.anki,
        noteType: nextNoteType,
        fields: presetFields ?? settings.anki.fields,
      },
    };
    await persistSettings(next);
    await loadModelFields(nextNoteType, settings.ankiConnectUrl);
  };

  const handleFieldMappingChange = async (
    key: keyof AnkiFieldMapping,
    value: string
  ) => {
    await persistSettings({
      ...settings,
      anki: {
        ...settings.anki,
        fields: {
          ...settings.anki.fields,
          [key]: value,
        },
      },
    });
  };

  const handleSyncAnki = async () => {
    setSyncingAnki(true);
    setAnkiError(null);
    const parsedFields = fieldsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const effectiveSettings: ExtensionSettings = {
      ...settings,
      ankiSync: {
        ...settings.ankiSync,
        expressionFields:
          parsedFields.length > 0
            ? parsedFields
            : DEFAULT_SETTINGS.ankiSync.expressionFields,
      },
    };
    const res = await syncAnkiKnownWords(effectiveSettings);
    setSyncingAnki(false);

    if (!res.ok) {
      const lower = res.error.toLowerCase();
      if (lower.includes("offline") || lower.includes("failed to fetch")) {
        setAnkiConnected(false);
      }
      setAnkiWaitingProfile(isAnkiCollectionUnavailableError(res.error));
      setAnkiError(res.error);
      return;
    }

    setAnkiConnected(true);
    setAnkiWaitingProfile(false);
    setWordCounts(res.stats);
    setSettings({
      ...effectiveSettings,
      ankiSync: {
        ...effectiveSettings.ankiSync,
        lastSyncAt: Date.now(),
        lastSyncStats: res.stats,
      },
    });
    void refreshAnki(
      effectiveSettings.ankiConnectUrl,
      effectiveSettings.anki.noteType
    );
  };

  const handleEnableCurrentTab = async () => {
    setAttachStatus(null);
    try {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (!tab?.id) {
        setAttachStatus({ ok: false, message: "No active tab." });
        return;
      }
      if (tab.url && /^https?:\/\/([^/]+\.)?netflix\.com\//i.test(tab.url)) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["netflixMainWorld.js"],
            world: "MAIN",
          });
        } catch {
          // Ignore if already injected or restricted
        }
      }
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ["content.js"],
      });
      setAttachStatus({ ok: true, message: "Attached to this tab." });
    } catch (err) {
      setAttachStatus({
        ok: false,
        message:
          err instanceof Error ? err.message : "Could not attach to this tab.",
      });
    }
  };

  const handleToggleTabCapture = async () => {
    if (tabCaptureBusy) return;
    setTabCaptureError(null);
    setTabCaptureBusy(true);
    try {
      if (tabCaptureActive) {
        await stopTabAudioCaptureViaWorker();
        setTabCaptureActive(false);
        return;
      }
      let targetId = activeTabId;
      if (targetId === null) {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        targetId = tab?.id ?? null;
        setActiveTabId(targetId);
      }
      if (targetId === null) {
        setTabCaptureError("No active browser tab found.");
        return;
      }
      const res = await startTabAudioCaptureViaWorker(targetId);
      if (res.ok) {
        setTabCaptureActive(true);
      } else {
        setTabCaptureError(res.error);
      }
    } finally {
      setTabCaptureBusy(false);
    }
  };

  const deckOptions = Array.from(
    new Set([settings.anki.deckName, ...ankiDecks].filter(Boolean))
  );
  const modelOptions = Array.from(
    new Set([settings.anki.noteType, ...ankiModels].filter(Boolean))
  );

  const backendState = checking ? "warn" : health?.connected ? "ok" : "err";
  const ankiState =
    ankiConnected === null || ankiWaitingProfile
      ? "warn"
      : ankiConnected
        ? "ok"
        : "err";
  const captureState = tabCaptureBusy
    ? "is-warn"
    : tabCaptureActive
      ? "is-ok"
      : "";

  const applyAudioPad = (raw: string, persist: boolean) => {
    const nextPad = Number(raw);
    const next = {
      ...settings,
      anki: {
        ...settings.anki,
        audioPadMs: Number.isFinite(nextPad) ? nextPad : 500,
      },
    };
    if (persist) {
      void persistSettings(next);
    } else {
      setSettings(next);
    }
  };

  return (
    <div class="w-[320px] px-4 pt-4 pb-3 flex flex-col">
      <header class="flex items-center justify-between pb-4">
        <h1 class="m-0 text-[14px] font-semibold tracking-tight text-white">
          KotoImmerse
        </h1>
        <div class="flex items-center gap-3 text-[11.5px] k-muted">
          <span class="flex items-center gap-1.5">
            <span class={`k-dot is-${backendState}`} />
            Backend
          </span>
          <span class="flex items-center gap-1.5">
            <span class={`k-dot is-${ankiState}`} />
            Anki
          </span>
        </div>
      </header>

      <div class="grid grid-cols-2 gap-2 pb-3">
        <button
          type="button"
          class="k-btn is-primary"
          onClick={() =>
            void chrome.tabs.create({
              url: chrome.runtime.getURL("src/pages/player/index.html"),
            })
          }
        >
          Open player
        </button>
        <button
          type="button"
          class="k-btn"
          onClick={() => void handleEnableCurrentTab()}
        >
          Attach to tab
        </button>
        <button
          type="button"
          class="k-btn col-span-2"
          onClick={() =>
            void chrome.tabs.create({
              url: chrome.runtime.getURL("src/pages/batch/index.html"),
            })
          }
        >
          Batch add words
        </button>
      </div>
      {attachStatus && (
        <p class={`${attachStatus.ok ? "k-sub" : "k-error"} pb-3`}>
          {attachStatus.message}
        </p>
      )}

      <section class="k-section">
        <div class="k-heading">
          <span>Tab audio</span>
          <span class="k-faint">Alt+Shift+K</span>
        </div>
        <div class="k-row">
          <span class="flex items-center gap-2">
            <span class={`k-dot ${captureState}`} />
            {tabCaptureBusy
              ? "Starting…"
              : tabCaptureActive
                ? "Recording"
                : "Off"}
          </span>
          <button
            type="button"
            class="k-btn"
            disabled={tabCaptureBusy || (!tabCaptureActive && !canCaptureTab)}
            onClick={() => void handleToggleTabCapture()}
          >
            {tabCaptureActive ? "Stop" : canCaptureTab ? "Start" : "Unavailable"}
          </button>
        </div>
        <div class="k-row">
          <span class="k-muted">Padding</span>
          <span class="k-num text-[12px]">±{settings.anki.audioPadMs} ms</span>
        </div>
        <input
          type="range"
          min={0}
          max={2000}
          step={50}
          value={settings.anki.audioPadMs}
          onInput={(e) =>
            applyAudioPad((e.target as HTMLInputElement).value, false)
          }
          onChange={(e) =>
            applyAudioPad((e.target as HTMLInputElement).value, true)
          }
          class="k-range"
        />
        {tabCaptureError && <p class="k-error pt-1">{tabCaptureError}</p>}
      </section>

      <section class="k-section">
        <div class="k-heading">
          <span>Backend</span>
          <button
            type="button"
            class="k-link"
            onClick={() => void refreshHealth(settings.backendUrl)}
          >
            Refresh
          </button>
        </div>
        {health?.connected ? (
          <>
            <div class="k-row">
              <span class="k-muted">GPU</span>
              <span class="truncate max-w-[200px] text-[12px]">
                {health.data.gpu.available
                  ? `${(health.data.gpu.name ?? "").replace(/^NVIDIA (GeForce )?/, "")} · ${health.data.gpu.vram_used_mb ?? "?"}/${health.data.gpu.vram_total_mb ?? "?"} MB`
                  : "None"}
              </span>
            </div>
            <div class="k-row">
              <span class="k-muted">Model</span>
              <span class="truncate max-w-[200px] text-[12px]">
                {health.data.whisper_model}
              </span>
            </div>
          </>
        ) : (
          <p class="k-sub">
            {checking ? (
              "Checking…"
            ) : (
              <>
                Not running on <code class="text-white">127.0.0.1:8000</code>
                {health && !health.connected ? ` · ${health.error}` : ""}
              </>
            )}
          </p>
        )}
      </section>

      <section class="k-section">
        <div class="k-heading">
          <span>Anki</span>
          <button
            type="button"
            class="k-link"
            disabled={syncingAnki}
            onClick={() => void handleSyncAnki()}
          >
            {syncingAnki ? "Syncing…" : "Sync"}
          </button>
        </div>

        <div class="grid grid-cols-3 pb-1">
          {(
            [
              ["Known", wordCounts.known],
              ["Learning", wordCounts.learning],
              ["Ignored", wordCounts.ignored],
            ] as const
          ).map(([label, count]) => (
            <div key={label}>
              <div class="text-[16px] font-medium text-white k-num">{count}</div>
              <div class="text-[11.5px] k-muted">{label}</div>
            </div>
          ))}
        </div>

        {ankiDecks.length > 0 && (
          <div class="flex flex-col gap-1 pt-2">
            <div class="text-[11.5px] k-muted">
              Decks · {settings.ankiSync.decks.length || "all"}
            </div>
            <div class="max-h-[84px] overflow-y-auto flex flex-col gap-1.5 pr-1">
              {ankiDecks.map((deck) => (
                <label
                  key={deck}
                  class="flex items-center gap-2 text-[12px] cursor-pointer"
                >
                  <input
                    type="checkbox"
                    class="k-check"
                    checked={settings.ankiSync.decks.includes(deck)}
                    onChange={() => void toggleDeck(deck)}
                  />
                  <span class="truncate">{deck}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <div class="k-row pt-2">
          <span class="k-muted">Known after</span>
          <span class="flex items-center gap-1.5 text-[12px]">
            <input
              type="number"
              min={1}
              max={365}
              value={settings.ankiSync.knownIntervalDays}
              onChange={(e) => {
                const val = Math.max(
                  1,
                  Number((e.target as HTMLInputElement).value) || 21
                );
                void persistSettings({
                  ...settings,
                  ankiSync: { ...settings.ankiSync, knownIntervalDays: val },
                });
              }}
              class="k-input w-14 text-center k-num"
            />
            days
          </span>
        </div>
        <label class="flex flex-col gap-1 pt-1">
          <span class="text-[11.5px] k-muted">Word fields</span>
          <input
            type="text"
            value={fieldsText}
            onInput={(e) => setFieldsText((e.target as HTMLInputElement).value)}
            onBlur={() => void handleFieldsBlur()}
            class="k-input w-full"
          />
        </label>

        {ankiConnected === false && !ankiError && (
          <p class="k-sub">Open Anki with AnkiConnect installed.</p>
        )}
        {ankiError && <p class="k-error pt-1">{ankiError}</p>}
      </section>

      <section class="k-section">
        <button
          type="button"
          onClick={() => setMiningOpen((v) => !v)}
          class="k-heading w-full bg-transparent border-0 p-0 cursor-pointer text-left hover:text-white"
        >
          <span>Cards</span>
          <span class="k-faint">{miningOpen ? "Hide" : "Edit"}</span>
        </button>

        {!miningOpen && (
          <p class="k-sub truncate">
            {settings.anki.deckName} · {settings.anki.noteType}
          </p>
        )}

        {miningOpen && (
          <div class="flex flex-col gap-2">
            <div class="k-row">
              <span class="k-muted">Deck</span>
              <select
                value={settings.anki.deckName}
                onChange={(e) =>
                  void persistSettings({
                    ...settings,
                    anki: {
                      ...settings.anki,
                      deckName: (e.target as HTMLSelectElement).value,
                    },
                  })
                }
                class="k-select w-[170px]"
              >
                {deckOptions.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>

            <div class="k-row">
              <span class="k-muted">Note type</span>
              <select
                value={settings.anki.noteType}
                onChange={(e) =>
                  void handleNoteTypeChange(
                    (e.target as HTMLSelectElement).value
                  )
                }
                class="k-select w-[170px]"
              >
                {modelOptions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>

            <label class="k-row cursor-pointer select-none">
              <span>Screenshot</span>
              <input
                type="checkbox"
                class="k-switch"
                checked={settings.anki.includeScreenshot}
                onChange={(e) =>
                  void persistSettings({
                    ...settings,
                    anki: {
                      ...settings.anki,
                      includeScreenshot: (e.target as HTMLInputElement).checked,
                    },
                  })
                }
              />
            </label>

            <label class="k-row cursor-pointer select-none">
              <span>Sentence audio</span>
              <input
                type="checkbox"
                class="k-switch"
                checked={settings.anki.includeAudio}
                onChange={(e) =>
                  void persistSettings({
                    ...settings,
                    anki: {
                      ...settings.anki,
                      includeAudio: (e.target as HTMLInputElement).checked,
                    },
                  })
                }
              />
            </label>

            <label
              class="k-row cursor-pointer select-none"
              title="When the mined line is just the word, fill the sentence, translation, notes (and a definition if the dictionary has none) with AI. Sentence audio stays the real clip."
            >
              <span>AI fill word-only lines</span>
              <input
                type="checkbox"
                class="k-switch"
                checked={settings.anki.aiFillWordOnly}
                onChange={(e) =>
                  void persistSettings({
                    ...settings,
                    anki: {
                      ...settings.anki,
                      aiFillWordOnly: (e.target as HTMLInputElement).checked,
                    },
                  })
                }
              />
            </label>

            <div class="flex flex-col gap-1.5 pt-2">
              <span class="text-[11.5px] k-muted">Fields</span>
              {FIELD_MAPPING_LABELS.map(({ key, label }) => {
                const currentVal = settings.anki.fields[key];
                const options = Array.from(
                  new Set([currentVal, ...modelFields].filter(Boolean))
                );
                return (
                  <div key={key} class="k-row">
                    <span class="truncate text-[12px]">{label}</span>
                    {modelFields.length > 0 ? (
                      <select
                        value={currentVal}
                        onChange={(e) =>
                          void handleFieldMappingChange(
                            key,
                            (e.target as HTMLSelectElement).value
                          )
                        }
                        class="k-select w-[150px]"
                      >
                        <option value="">None</option>
                        {options.map((f) => (
                          <option key={f} value={f}>
                            {f}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={currentVal}
                        onInput={(e) =>
                          void handleFieldMappingChange(
                            key,
                            (e.target as HTMLInputElement).value
                          )
                        }
                        class="k-input w-[150px]"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      <section class="k-section">
        <div class="k-heading">
          <span>Text scanner</span>
          <span class="k-faint">Hover + key</span>
        </div>
        <label
          class="k-row cursor-pointer select-none"
          title="Hold the key and hover Japanese text on any page to look it up and mine it"
        >
          <span>Scan page text</span>
          <input
            type="checkbox"
            class="k-switch"
            checked={settings.textScannerEnabled}
            onChange={(e) =>
              void updateSetting(
                "textScannerEnabled",
                (e.target as HTMLInputElement).checked
              )
            }
          />
        </label>
        <div class="k-row">
          <span class={settings.textScannerEnabled ? "" : "k-muted"}>
            Hold key
          </span>
          <select
            value={settings.textScannerModifier}
            disabled={!settings.textScannerEnabled}
            onChange={(e) =>
              void updateSetting(
                "textScannerModifier",
                (e.target as HTMLSelectElement).value as TextScannerModifier
              )
            }
            class="k-select w-[160px]"
          >
            <option value="shift">Shift</option>
            <option value="alt">Alt</option>
            <option value="ctrl">Ctrl</option>
          </select>
        </div>
      </section>

      <section class="k-section">
        <div class="k-heading">
          <span>Display</span>
        </div>
        {DISPLAY_TOGGLES.map(({ key, label, title }) => (
          <label
            key={key}
            class="k-row cursor-pointer select-none"
            title={title}
          >
            <span>{label}</span>
            <input
              type="checkbox"
              class="k-switch"
              checked={settings[key]}
              onChange={(e) =>
                void updateSetting(key, (e.target as HTMLInputElement).checked)
              }
            />
          </label>
        ))}
        <div class="k-row pt-1">
          <span>Transcription</span>
          <select
            value={settings.whisperModel}
            onChange={(e) =>
              void updateSetting(
                "whisperModel",
                (e.target as HTMLSelectElement).value as WhisperModelPreference
              )
            }
            class="k-select w-[160px]"
          >
            <option value="auto">Auto</option>
            <option value="large-v3">Whisper large-v3</option>
            <option value="anime-whisper">Anime Whisper</option>
            <option value="large-v3-turbo">Whisper large-v3 turbo</option>
            <option value="kotoba-v2.2">Kotoba 2.2</option>
          </select>
        </div>
      </section>

      <footer
        class="flex justify-between gap-3 pt-3 text-[11px] k-faint"
        style={{ borderTop: "1px solid var(--k-line)" }}
      >
        <span class="truncate">{settings.anki.noteType}</span>
        <span class="shrink-0">
          {settings.backendUrl.replace(/^https?:\/\//, "")}
        </span>
      </footer>
    </div>
  );
}
