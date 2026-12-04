import type {
  LiveCaptionSample,
  MediaSource,
  SupportedWebSite,
  VideoAdapter,
} from "../adapters/types";
import { syncAnkiKnownWords } from "../core/ankiClient";
import {
  assembleSentenceContext,
  getSurroundingLines,
  mineSentenceToAnki,
  requestAiCardFields,
} from "../core/ankiMiner";
import {
  explainInContextViaWorker,
  getCachedSubtitlesViaWorker,
  sendPlayheadSyncViaWorker,
  startSubtitleGenerationPort,
} from "../core/backendClient";
import { getAllWordStatuses, setManualWordStatus } from "../core/dictionaryDb";
import { LiveVideoAudioBuffer } from "../core/liveAudioBuffer";
import { cuesToSrt } from "../core/srtParser";
import { parseSubtitleFileContent } from "../core/ttmlParser";
import {
  PHASE1_DEMO_CUES,
  SubtitleController,
} from "../core/subtitleController";
import {
  lookupTokenDefinition,
  tokenizeCuesWithFallback,
} from "../core/tokenizerClient";
import {
  analyzeVideoComprehension,
  getTokenWordStatus,
  type VideoComprehensionStats,
} from "../core/wordStatus";
import {
  DEFAULT_SETTINGS,
  normalizeExtensionSettings,
  type ExtensionSettings,
  type SubtitleCue,
  type SubtitleToken,
  type WhisperModelPreference,
  type WordStatus,
  type WordStatusRecord,
} from "../types/subtitle";
import type {
  SelectedTokenState,
  ToastNotice,
} from "./components/SubtitleOverlay";
import type {
  GenerationProgress,
  TrackSource,
} from "./components/SubtitlePanel";
import { ShadowOverlayHost } from "./shadowHost";

const SITE_LABELS: Record<SupportedWebSite, string> = {
  netflix: "Netflix",
  crunchyroll: "Crunchyroll",
  primevideo: "Prime Video",
  disneyplus: "Disney+",
  bilibili: "Bilibili",
  niconico: "NicoNico",
  twitch: "Twitch",
  vimeo: "Vimeo",
  abema: "Abema",
  tver: "TVer",
  generic: "Web Video",
};

function formatSiteLabel(source: MediaSource | null): string {
  if (!source) return "Web Video";
  if (source.kind === "youtube") return "YouTube";
  if (source.kind === "local") return "Local";
  return SITE_LABELS[source.site] ?? "Web Video";
}

function canSourceGenerateAi(source: MediaSource | null): boolean {
  if (!source) return false;
  if (source.kind === "youtube" || source.kind === "local") return true;
  return source.kind === "web" && source.supportsBackendAi;
}

export class ImmersionSession {
  private readonly adapter: VideoAdapter;
  private settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  private overlayHost: ShadowOverlayHost | null = null;
  private currentVideo: HTMLVideoElement | null = null;
  private currentCue: SubtitleCue | null = null;
  private currentMediaId: string | null = null;
  private currentMediaSource: MediaSource | null = null;
  private controlsVisible = true;
  private trackSource: TrackSource = "none";
  private generating = false;
  private progress: GenerationProgress | null = null;
  private panelError: string | null = null;
  private sidebarOpen = false;
  private selectedToken: SelectedTokenState | null = null;
  private wordStatusMap = new Map<string, WordStatusRecord>();
  private comprehension: VideoComprehensionStats | null = null;
  private syncingAnki = false;
  private ankiSyncMessage: string | null = null;
  private quickMining = false;
  private toast: ToastNotice | null = null;
  private toastTimer: number | null = null;
  private cancelGeneration: (() => void) | null = null;
  private tokenizeRunId = 0;
  private liveCueSeq = 0;
  private keyListenerAttached = false;
  private storageListenerAttached = false;
  private runtimeListenerAttached = false;
  private recordingAudioSpan = false;
  private playheadTimer: number | null = null;
  private playheadVideo: HTMLVideoElement | null = null;
  private pointerListenerAttached = false;
  private lastPointerX = Number.NaN;
  private lastPointerY = Number.NaN;
  private lastPointerMoveMs = 0;
  private hoverSuppressedUntilLeave = false;

  private readonly controller: SubtitleController;
  private readonly liveAudioBuffer = new LiveVideoAudioBuffer();

  private readonly handlePointerMove = (e: PointerEvent): void => {
    if (
      !Number.isFinite(this.lastPointerX) ||
      Math.abs(e.clientX - this.lastPointerX) +
        Math.abs(e.clientY - this.lastPointerY) >=
        2
    ) {
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.lastPointerMoveMs = performance.now();
    }
  };

  private readonly handleRuntimeMessage = (
    message: { type?: string; active?: boolean },
    sender: chrome.runtime.MessageSender,
    sendResponse: (resp: unknown) => void
  ): boolean | void => {
    if (sender.id !== chrome.runtime.id) return false;
    if (message?.type === "KOTO_HAS_ACTIVE_VIDEO") {
      sendResponse({
        hasVideo: this.currentVideo !== null,
        site:
          this.currentMediaSource?.kind === "web"
            ? this.currentMediaSource.site
            : this.currentMediaSource?.kind ?? null,
      });
      return false;
    }
    if (message?.type === "TAB_CAPTURE_STATE_CHANGED") {
      if (message.active) {
        this.syncCurrentPlayhead();
        this.showToast("success", "Recording tab audio");
      }
      return false;
    }
  };

  private readonly handlePlayheadEvent = () => {
    this.syncCurrentPlayhead();
  };

  private readonly handleStorageChange = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ): void => {
    if (areaName !== "local") return;

    if (changes.settings?.newValue) {
      const incoming = changes.settings.newValue as Partial<ExtensionSettings>;
      const { settings } = normalizeExtensionSettings(incoming);
      this.settings = settings;
      this.controller.setAutoPause(this.settings.autoPause);
      this.overlayHost?.update({
        enabled: this.settings.overlayEnabled,
        showFurigana: this.settings.showFurigana,
        hoverToPause: this.settings.hoverToPause,
        autoPause: this.settings.autoPause,
        hotkeysEnabled: this.settings.hotkeysEnabled,
        highlightWordStatus: this.settings.highlightWordStatus,
        hideNativeCaptions: this.settings.hideNativeCaptions,
        audioPadMs: this.settings.anki.audioPadMs,
        whisperModel: this.settings.whisperModel,
      });
      this.syncNativeCaptionVisibility();
    }

    if (changes.wordStatusVersion) {
      void (async () => {
        this.wordStatusMap = await getAllWordStatuses();
        this.recomputeComprehension();
        this.syncPanelState();
      })();
    }
  };

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (!this.currentMediaId || !this.settings.hotkeysEnabled) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (this.isEditableElement(e.target)) return;

    const path = e.composedPath();
    if (
      path.some(
        (node) =>
          node instanceof HTMLInputElement ||
          node instanceof HTMLTextAreaElement ||
          node instanceof HTMLSelectElement
      )
    ) {
      return;
    }

    const key = e.key.toLowerCase();

    if (key === "escape" && this.selectedToken) {
      e.preventDefault();
      e.stopPropagation();
      this.handleClosePopup();
      return;
    }

    if (this.controller.getCues().length === 0) return;

    if (key === "a") {
      e.preventDefault();
      e.stopPropagation();
      this.handleClosePopup();
      this.controller.seekToPreviousCue();
    } else if (key === "s") {
      e.preventDefault();
      e.stopPropagation();
      this.handleClosePopup();
      this.controller.replayCurrentCue();
    } else if (key === "d") {
      e.preventDefault();
      e.stopPropagation();
      this.handleClosePopup();
      this.controller.seekToNextCue();
    } else if (e.code === "Space") {
      e.preventDefault();
      e.stopPropagation();
      if (this.controller.isPausedByHover()) {
        this.hoverSuppressedUntilLeave = true;
      }
      this.controller.togglePlayPause();
    }
  };

  constructor(adapter: VideoAdapter) {
    this.adapter = adapter;
    this.controller = new SubtitleController((cue) => {
      this.currentCue = cue;
      if (
        this.selectedToken &&
        !this.recordingAudioSpan &&
        !this.selectedToken.mining &&
        (!cue || !this.selectedToken.tokenKey.startsWith(`${cue.id}:`))
      ) {
        this.selectedToken = null;
        this.controller.resumeFromPopup();
      }
      this.overlayHost?.update({ cue, selectedToken: this.selectedToken });
    });
  }

  async start(): Promise<void> {
    await this.loadInitialState();
    this.controller.setAutoPause(this.settings.autoPause);

    if (!this.storageListenerAttached) {
      chrome.storage.onChanged.addListener(this.handleStorageChange);
      this.storageListenerAttached = true;
    }
    if (!this.runtimeListenerAttached) {
      chrome.runtime.onMessage.addListener(this.handleRuntimeMessage);
      this.runtimeListenerAttached = true;
    }

    this.adapter.mount({
      onReady: ({
        mediaId,
        video,
        mountTarget,
        controlsVisible,
        source,
        initialCues,
      }) => {
        this.tokenizeRunId++;
        this.liveCueSeq = 0;
        this.stopActiveGeneration();
        this.currentVideo = video;
        this.currentMediaId = mediaId;
        this.currentMediaSource = source;
        this.controlsVisible = controlsVisible;
        this.currentCue = null;
        this.trackSource = "none";
        this.panelError = null;
        this.ankiSyncMessage = null;
        this.sidebarOpen = false;
        this.selectedToken = null;
        this.comprehension = null;
        this.adapter.setHideNativeCaptions?.(false);

        this.overlayHost?.destroy();
        this.overlayHost = new ShadowOverlayHost(
          mountTarget,
          {
            cue: null,
            cues: [],
            enabled: this.settings.overlayEnabled,
            showFurigana: this.settings.showFurigana,
            controlsVisible: this.controlsVisible,
            cueCount: 0,
            source: "none",
            offsetSeconds: 0,
            audioPadMs: this.settings.anki.audioPadMs,
            generating: false,
            progress: null,
            error: null,
            sidebarOpen: false,
            hoverToPause: this.settings.hoverToPause,
            autoPause: this.settings.autoPause,
            hotkeysEnabled: this.settings.hotkeysEnabled,
            highlightWordStatus: this.settings.highlightWordStatus,
            hideNativeCaptions: this.settings.hideNativeCaptions,
            canGenerateAi: canSourceGenerateAi(source),
            siteLabel: formatSiteLabel(source),
            wordStatusMap: this.wordStatusMap,
            comprehension: null,
            syncingAnki: false,
            ankiSyncMessage: null,
            whisperModel: this.settings.whisperModel,
            selectedToken: null,
            toast: null,
            quickMining: false,
          },
          {
            onGenerate: (force) => this.handleGenerate(force),
            onCancelGenerate: () => this.handleCancelGenerate(),
            onLoadSrtFile: (file) => void this.loadExternalSrtFile(file),
            onOffsetChange: (next) => this.handleOffsetChange(next),
            onAudioPadChange: (nextPadMs) =>
              void this.handleAudioPadChange(nextPadMs),
            onChangeWhisperModel: (model) =>
              void this.handleChangeWhisperModel(model),
            onDownloadSrt: () => this.handleDownloadSrt(),
            onClearSubtitles: () => this.handleClearSubtitles(),
            onToggleDemo: () => this.handleToggleDemo(),
            onToggleSidebar: () => {
              this.sidebarOpen = !this.sidebarOpen;
              this.syncPanelState();
            },
            onCloseSidebar: () => {
              this.sidebarOpen = false;
              this.syncPanelState();
            },
            onSeekCue: (cueId) => {
              this.handleClosePopup();
              this.controller.seekToCueById(cueId, true);
            },
            onSyncAnki: () => void this.handleSyncAnki(),
            onToggleSetting: (key, value) =>
              void this.handleToggleSetting(key, value),
            onSetWordStatus: (lemma, status) =>
              void this.handleSetWordStatus(lemma, status),
            onMineToken: () => void this.handleMineToken(),
            onExplainToken: () => void this.handleExplainToken(),
            onGenerateAi: () => void this.handleGenerateAi(),
            onQuickMineCue: (cue) => void this.handleQuickMineCue(cue),
            onSubtitleHoverStart: () => {
              if (
                this.settings.hoverToPause &&
                !this.hoverSuppressedUntilLeave &&
                !this.selectedToken &&
                performance.now() - this.lastPointerMoveMs <= 350
              ) {
                this.controller.pauseForHover();
              }
            },
            onSubtitleHoverMove: (e) => {
              const movedPhysically =
                !Number.isFinite(this.lastPointerX) ||
                Math.abs(e.clientX - this.lastPointerX) +
                  Math.abs(e.clientY - this.lastPointerY) >=
                  2;
              if (!movedPhysically) return;
              this.lastPointerX = e.clientX;
              this.lastPointerY = e.clientY;
              this.lastPointerMoveMs = performance.now();
              if (
                this.settings.hoverToPause &&
                !this.hoverSuppressedUntilLeave &&
                !this.selectedToken
              ) {
                this.controller.pauseForHover();
              }
            },
            onSubtitleHoverEnd: () => {
              this.hoverSuppressedUntilLeave = false;
              if (this.settings.hoverToPause && !this.selectedToken) {
                this.controller.resumeFromHover();
              }
            },
            onTokenClick: (token, tokenKey, cue, rect, sw, sh) =>
              void this.handleTokenClick(token, tokenKey, cue, rect, sw, sh),
            onClosePopup: () => this.handleClosePopup(),
          },
          video
        );

        this.controller.attach(video, [], { demoLoop: false });
        this.liveAudioBuffer.attach(video);
        this.controller.setCustomSeek(
          this.adapter.seekTo
            ? (seconds) => this.adapter.seekTo!(seconds)
            : null
        );
        this.controller.setCustomTimeProvider(
          this.adapter.getCurrentTime
            ? () => this.adapter.getCurrentTime!()
            : null
        );
        this.attachPlayheadSync(video);
        this.attachKeyListener();
        this.attachPointerListener();

        if (initialCues && initialCues.length > 0) {
          this.trackSource = "local-srt";
          void this.applyCuesAndTokenize(initialCues, { demoLoop: false });
          return;
        }

        if (
          source.kind === "youtube" ||
          (source.kind === "web" && source.supportsBackendAi)
        ) {
          const cacheKey =
            source.kind === "youtube" ? `yt_${mediaId}` : mediaId;
          void (async () => {
            const cached = await getCachedSubtitlesViaWorker(cacheKey);
            if (
              cached &&
              this.currentMediaId === mediaId &&
              this.trackSource === "none"
            ) {
              this.trackSource = "ai-cached";
              await this.applyCuesAndTokenize(cached.cues, { demoLoop: false });
            }
          })();
        }
      },
      onControlsChange: (visible) => {
        this.controlsVisible = visible;
        this.overlayHost?.update({ controlsVisible: visible });
      },
      onMountTargetChange: (nextTarget) => {
        this.overlayHost?.reparent(nextTarget, this.currentVideo);
      },
      onLiveCue: (sample) => {
        void this.handleLiveCue(sample);
      },
      onLiveCueClear: (timestamp) => {
        this.handleLiveCueClear(timestamp);
      },
      onTextTrackCues: (cues) => {
        this.handleTextTrackCues(cues);
      },
      onCleanup: () => {
        this.cleanupActiveMount();
      },
    });
  }

  rescan(): void {
    this.adapter.rescan?.();
  }

  destroy(): void {
    this.cleanupActiveMount();
    this.adapter.destroy();
    if (this.storageListenerAttached) {
      chrome.storage.onChanged.removeListener(this.handleStorageChange);
      this.storageListenerAttached = false;
    }
    if (this.runtimeListenerAttached) {
      chrome.runtime.onMessage.removeListener(this.handleRuntimeMessage);
      this.runtimeListenerAttached = false;
    }
  }

  updateLocalFilePath(filePath: string): void {
    if (this.currentMediaSource?.kind === "local") {
      this.currentMediaSource = {
        ...this.currentMediaSource,
        filePath: filePath.trim() || undefined,
      };
      this.panelError = null;
      this.syncPanelState();
    }
  }

  triggerAiGenerate(force = false): void {
    this.handleGenerate(force);
  }

  async loadExternalSrtFile(file: File): Promise<void> {
    try {
      const content = await file.text();
      const parsed = parseSubtitleFileContent(content);
      if (parsed.length === 0) {
        this.panelError = "Could not find valid subtitle cues in that file.";
        this.syncPanelState();
        return;
      }
      this.stopActiveGeneration();
      this.panelError = null;
      this.trackSource = "local-srt";
      void this.ensureOverlayEnabled();
      await this.applyCuesAndTokenize(parsed, { demoLoop: false });
    } catch (err) {
      this.panelError =
        err instanceof Error ? err.message : "Failed to read file.";
      this.syncPanelState();
    }
  }

  private cleanupActiveMount(): void {
    this.tokenizeRunId++;
    this.liveCueSeq = 0;
    this.stopActiveGeneration();
    this.adapter.setHideNativeCaptions?.(false);
    this.detachKeyListener();
    this.detachPointerListener();
    this.hoverSuppressedUntilLeave = false;
    this.lastPointerX = Number.NaN;
    this.lastPointerY = Number.NaN;
    this.lastPointerMoveMs = 0;
    this.currentVideo = null;
    this.currentMediaId = null;
    this.currentMediaSource = null;
    this.detachPlayheadSync();
    this.liveAudioBuffer.detach();
    this.controller.detach();
    this.overlayHost?.destroy();
    this.overlayHost = null;
    this.currentCue = null;
    this.trackSource = "none";
    this.panelError = null;
    this.ankiSyncMessage = null;
    this.sidebarOpen = false;
    this.selectedToken = null;
    this.comprehension = null;
    this.toast = null;
  }

  private isEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  private attachKeyListener(): void {
    if (!this.keyListenerAttached) {
      window.addEventListener("keydown", this.handleKeyDown, true);
      this.keyListenerAttached = true;
    }
  }

  private detachKeyListener(): void {
    if (this.keyListenerAttached) {
      window.removeEventListener("keydown", this.handleKeyDown, true);
      this.keyListenerAttached = false;
    }
  }

  private attachPointerListener(): void {
    if (!this.pointerListenerAttached) {
      window.addEventListener("pointermove", this.handlePointerMove, {
        passive: true,
      });
      this.pointerListenerAttached = true;
    }
  }

  private detachPointerListener(): void {
    if (this.pointerListenerAttached) {
      window.removeEventListener("pointermove", this.handlePointerMove);
      this.pointerListenerAttached = false;
    }
  }

  private showToast(kind: "success" | "error", message: string): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    const id = Date.now();
    this.toast = { id, kind, message };
    this.overlayHost?.update({ toast: this.toast });
    this.toastTimer = window.setTimeout(() => {
      if (this.toast?.id === id) {
        this.toast = null;
        this.overlayHost?.update({ toast: null });
      }
    }, 3500);
  }

  private recomputeComprehension(): void {
    const cues = this.controller.getCues();
    this.comprehension =
      cues.length > 0 ? analyzeVideoComprehension(cues, this.wordStatusMap) : null;
  }

  private syncPanelState(): void {
    this.overlayHost?.update({
      cue: this.currentCue,
      cues: this.controller.getCues(),
      enabled: this.settings.overlayEnabled,
      showFurigana: this.settings.showFurigana,
      cueCount: this.controller.getCues().length,
      source: this.trackSource,
      offsetSeconds: this.controller.getOffsetSeconds(),
      audioPadMs: this.settings.anki.audioPadMs,
      generating: this.generating,
      progress: this.progress,
      error: this.panelError,
      sidebarOpen: this.sidebarOpen,
      hoverToPause: this.settings.hoverToPause,
      autoPause: this.settings.autoPause,
      hotkeysEnabled: this.settings.hotkeysEnabled,
      highlightWordStatus: this.settings.highlightWordStatus,
      hideNativeCaptions: this.settings.hideNativeCaptions,
      canGenerateAi: canSourceGenerateAi(this.currentMediaSource),
      siteLabel: formatSiteLabel(this.currentMediaSource),
      wordStatusMap: this.wordStatusMap,
      comprehension: this.comprehension,
      syncingAnki: this.syncingAnki,
      ankiSyncMessage: this.ankiSyncMessage,
      whisperModel: this.settings.whisperModel,
      selectedToken: this.selectedToken,
      toast: this.toast,
      quickMining: this.quickMining,
    });
  }

  private async ensureOverlayEnabled(): Promise<void> {
    if (this.settings.overlayEnabled) return;
    this.settings = { ...this.settings, overlayEnabled: true };
    this.syncPanelState();
    try {
      await chrome.storage.local.set({ settings: this.settings });
    } catch {
      // Ignore storage error
    }
  }

  private stopActiveGeneration(): void {
    if (this.cancelGeneration) {
      this.cancelGeneration();
      this.cancelGeneration = null;
    }
    this.generating = false;
    this.progress = null;
  }

  private async applyCuesAndTokenize(
    rawCues: SubtitleCue[],
    options: { demoLoop: boolean }
  ): Promise<void> {
    const runId = ++this.tokenizeRunId;
    const mediaIdAtStart = this.currentMediaId;

    const existingTokenMap = new Map<string, SubtitleCue>();
    for (const prev of this.controller.getCues()) {
      if (prev.tokens && prev.tokens.length > 0) {
        const key = `${Math.round(prev.start * 20)}:${Math.round(prev.end * 20)}:${prev.text}`;
        existingTokenMap.set(key, prev);
      }
    }

    const hydratedCues = rawCues.map((cue) => {
      if (cue.tokens && cue.tokens.length > 0) {
        return cue;
      }
      const key = `${Math.round(cue.start * 20)}:${Math.round(cue.end * 20)}:${cue.text}`;
      const matched = existingTokenMap.get(key);
      if (matched) {
        return {
          ...cue,
          tokens: matched.tokens,
          segments: matched.segments ?? cue.segments,
        };
      }
      return cue;
    });

    if (this.selectedToken) {
      const selCue = this.selectedToken.cue;
      const selTokIdx = Number(this.selectedToken.tokenKey.split(":").pop());
      const updatedCue = hydratedCues.find(
        (c) =>
          c.text === selCue.text &&
          Math.abs(c.start - selCue.start) < 0.1
      );
      if (updatedCue && Number.isInteger(selTokIdx)) {
        this.selectedToken = {
          ...this.selectedToken,
          cue: updatedCue,
          tokenKey: `${updatedCue.id}:${selTokIdx}`,
        };
      } else {
        this.selectedToken = null;
      }
    }

    this.controller.setCues(hydratedCues, options);
    this.recomputeComprehension();
    this.syncNativeCaptionVisibility();
    this.syncPanelState();

    const untokenized = hydratedCues.filter(
      (c) => !c.tokens || c.tokens.length === 0
    );
    if (untokenized.length === 0) {
      return;
    }

    const newlyTokenized = await tokenizeCuesWithFallback(untokenized);
    if (runId !== this.tokenizeRunId || this.currentMediaId !== mediaIdAtStart) {
      return;
    }

    const tokenById = new Map<string, SubtitleCue>();
    for (const cue of newlyTokenized) {
      tokenById.set(cue.id, cue);
    }

    const mergedFinal = hydratedCues.map((cue) =>
      cue.tokens && cue.tokens.length > 0 ? cue : tokenById.get(cue.id) ?? cue
    );

    this.controller.setCues(mergedFinal, options);
    this.recomputeComprehension();
    this.syncPanelState();
  }

  private syncNativeCaptionVisibility(): void {
    const hasActiveCues =
      this.trackSource === "live-captions" ||
      this.controller.getCues().length > 0;
    this.adapter.setHideNativeCaptions?.(
      this.settings.hideNativeCaptions && hasActiveCues
    );
  }

  private async handleLiveCue(sample: LiveCaptionSample): Promise<void> {
    if (!this.currentMediaId) return;
    if (this.trackSource !== "none" && this.trackSource !== "live-captions") {
      return;
    }

    const mediaIdAtStart = this.currentMediaId;
    const text = sample.text.trim();
    if (!text) return;

    const start = Math.max(0, sample.start);
    let end = Math.max(start + 0.25, sample.end);
    const existing = this.controller.getCues().map((c) => ({ ...c }));

    if (
      existing.some(
        (c) => c.text === text && Math.abs(c.start - start) < 1.5
      )
    ) {
      return;
    }

    let insertIdx = existing.findIndex((c) => c.start > start);
    if (insertIdx === -1) {
      insertIdx = existing.length;
    }

    if (insertIdx > 0 && existing[insertIdx - 1].end > start) {
      existing[insertIdx - 1].end = Math.max(
        existing[insertIdx - 1].start + 0.15,
        start
      );
    }
    if (insertIdx < existing.length && existing[insertIdx].start < end) {
      end = Math.max(start + 0.2, existing[insertIdx].start - 0.02);
    }

    const cueId = `live-${++this.liveCueSeq}`;
    const newCue: SubtitleCue = {
      id: cueId,
      start,
      end,
      text,
    };
    existing.splice(insertIdx, 0, newCue);

    this.trackSource = "live-captions";
    this.controller.setCues(existing, { demoLoop: false });
    this.recomputeComprehension();
    this.syncNativeCaptionVisibility();
    this.syncPanelState();

    const tokenized = await tokenizeCuesWithFallback([newCue]);
    if (
      this.currentMediaId !== mediaIdAtStart ||
      this.trackSource !== "live-captions" ||
      tokenized.length === 0
    ) {
      return;
    }

    const current = this.controller.getCues();
    const targetIdx = current.findIndex((c) => c.id === cueId);
    if (targetIdx === -1) return;

    const nextCues = current.slice();
    nextCues[targetIdx] = tokenized[0];
    this.controller.setCues(nextCues, { demoLoop: false });
    this.recomputeComprehension();
    this.syncPanelState();
  }

  private handleLiveCueClear(timestamp: number): void {
    if (this.trackSource !== "live-captions") return;
    const current = this.controller.getCues();
    if (current.length === 0) return;

    let idx = -1;
    for (let i = current.length - 1; i >= 0; i--) {
      if (current[i].start <= timestamp + 0.1 && current[i].end > timestamp) {
        idx = i;
        break;
      }
    }
    if (idx === -1) return;

    const updated = current.slice();
    const target = { ...updated[idx] };
    target.end = Math.min(
      target.end,
      Math.max(target.start + 0.15, timestamp)
    );
    updated[idx] = target;
    this.controller.setCues(updated, { demoLoop: false });
  }

  private handleTextTrackCues(cues: SubtitleCue[]): void {
    if (!this.currentMediaId || cues.length === 0) return;
    if (
      this.trackSource !== "none" &&
      this.trackSource !== "site-track" &&
      this.trackSource !== "live-captions"
    ) {
      return;
    }

    this.trackSource = "site-track";
    void this.applyCuesAndTokenize(cues, { demoLoop: false });
  }

  private handleGenerate(force: boolean): void {
    if (!this.currentMediaId || !this.currentMediaSource || this.generating) {
      return;
    }

    if (
      this.currentMediaSource.kind === "web" &&
      !this.currentMediaSource.supportsBackendAi
    ) {
      this.panelError = `${formatSiteLabel(
        this.currentMediaSource
      )} can't be transcribed. Turn on its Japanese captions or open a subtitle file.`;
      this.syncPanelState();
      return;
    }

    if (
      this.currentMediaSource.kind === "local" &&
      !this.currentMediaSource.filePath?.trim()
    ) {
      this.panelError =
        "Enter the full local file path in the top bar (e.g. D:\\Anime\\ep01.mkv) to generate AI subtitles, or drop a .srt file.";
      this.syncPanelState();
      return;
    }

    this.stopActiveGeneration();
    void this.ensureOverlayEnabled();
    this.generating = true;
    this.panelError = null;
    this.progress = {
      stage: "connecting",
      percent: 2,
      message: "Connecting…",
    };
    this.syncPanelState();

    const portParams =
      this.currentMediaSource.kind === "youtube"
        ? {
            youtubeUrl: this.currentMediaSource.youtubeUrl,
            force,
            modelPreference: this.settings.whisperModel,
          }
        : this.currentMediaSource.kind === "web"
          ? {
              youtubeUrl: this.currentMediaSource.pageUrl,
              force,
              modelPreference: this.settings.whisperModel,
            }
          : {
              filePath: this.currentMediaSource.filePath?.trim(),
              force,
              modelPreference: this.settings.whisperModel,
            };

    this.cancelGeneration = startSubtitleGenerationPort(portParams, {
      onProgress: (ev) => {
        this.progress = ev;
        this.syncPanelState();
      },
      onComplete: (payload) => {
        this.cancelGeneration = null;
        this.generating = false;
        this.progress = null;
        this.panelError = null;
        this.trackSource = payload.cached ? "ai-cached" : "ai-generated";
        void this.ensureOverlayEnabled();
        void this.applyCuesAndTokenize(payload.cues, { demoLoop: false });
      },
      onError: (err) => {
        this.cancelGeneration = null;
        this.generating = false;
        this.progress = null;
        this.panelError = err;
        this.syncPanelState();
      },
    });
  }

  private handleCancelGenerate(): void {
    this.stopActiveGeneration();
    this.syncPanelState();
  }

  private handleOffsetChange(nextOffset: number): void {
    this.controller.setOffsetSeconds(nextOffset);
    this.syncPanelState();
  }

  private async handleAudioPadChange(nextPadMs: number): Promise<void> {
    const clamped = Math.max(0, Math.min(3000, Math.round(nextPadMs)));
    this.settings = {
      ...this.settings,
      anki: {
        ...this.settings.anki,
        audioPadMs: clamped,
      },
    };
    this.syncPanelState();
    try {
      await chrome.storage.local.set({ settings: this.settings });
    } catch {
      // Ignore storage error
    }
  }

  private getPlaybackTimeSeconds(): number | null {
    if (this.adapter.getCurrentTime) {
      return this.adapter.getCurrentTime();
    }
    const video = this.currentVideo;
    if (!video || !Number.isFinite(video.currentTime)) return null;
    return video.currentTime;
  }

  private syncCurrentPlayhead(): void {
    const video = this.currentVideo;
    if (!video) return;
    const mediaTime = this.getPlaybackTimeSeconds();
    if (mediaTime === null || !Number.isFinite(mediaTime)) return;
    sendPlayheadSyncViaWorker({
      mediaId: this.currentMediaId ?? "",
      mediaTime,
      paused: video.paused || video.ended,
      playbackRate: video.playbackRate > 0 ? video.playbackRate : 1,
    });
  }

  private attachPlayheadSync(video: HTMLVideoElement): void {
    this.detachPlayheadSync();
    this.playheadVideo = video;
    video.addEventListener("play", this.handlePlayheadEvent);
    video.addEventListener("playing", this.handlePlayheadEvent);
    video.addEventListener("pause", this.handlePlayheadEvent);
    video.addEventListener("seeked", this.handlePlayheadEvent);
    video.addEventListener("ratechange", this.handlePlayheadEvent);
    this.playheadTimer = window.setInterval(() => {
      if (this.playheadVideo && !this.playheadVideo.paused && !this.playheadVideo.ended) {
        this.syncCurrentPlayhead();
      }
    }, 250);
    this.syncCurrentPlayhead();
  }

  private detachPlayheadSync(): void {
    if (this.playheadTimer !== null) {
      window.clearInterval(this.playheadTimer);
      this.playheadTimer = null;
    }
    if (this.playheadVideo) {
      this.playheadVideo.removeEventListener("play", this.handlePlayheadEvent);
      this.playheadVideo.removeEventListener("playing", this.handlePlayheadEvent);
      this.playheadVideo.removeEventListener("pause", this.handlePlayheadEvent);
      this.playheadVideo.removeEventListener("seeked", this.handlePlayheadEvent);
      this.playheadVideo.removeEventListener("ratechange", this.handlePlayheadEvent);
      this.playheadVideo = null;
    }
  }

  private async recordMissingAudioSpan(
    winStart: number,
    winEnd: number
  ): Promise<boolean> {
    const video = this.currentVideo;
    if (!video || !Number.isFinite(winStart) || !Number.isFinite(winEnd) || winEnd <= winStart) {
      return false;
    }

    const wasPaused = video.paused;
    this.recordingAudioSpan = true;
    this.controller.setSuppressAutoPause(true);

    try {
      if (!video.paused) {
        video.pause();
      }
      this.syncCurrentPlayhead();

      const curAtStart = this.getPlaybackTimeSeconds() ?? video.currentTime;
      if (Math.abs(curAtStart - winStart) >= 0.2) {
        let seekCompleted = false;
        const onSeeked = () => {
          const curNow = this.getPlaybackTimeSeconds() ?? video.currentTime;
          if (Math.abs(curNow - winStart) < 0.8) {
            seekCompleted = true;
          }
        };
        video.addEventListener("seeked", onSeeked);
        try {
          this.controller.seekToSeconds(winStart);
          const seekDeadline = performance.now() + 2200;
          while (!seekCompleted && performance.now() < seekDeadline) {
            const curNow = this.getPlaybackTimeSeconds() ?? video.currentTime;
            if (Math.abs(curNow - winStart) < 0.3 && !video.seeking) {
              seekCompleted = true;
              break;
            }
            await new Promise((r) => window.setTimeout(r, 50));
          }
        } finally {
          video.removeEventListener("seeked", onSeeked);
        }
      }

      this.syncCurrentPlayhead();
      try {
        await video.play();
      } catch {
        return false;
      }
      this.syncCurrentPlayhead();

      const spanMs = Math.max(400, (winEnd - winStart) * 1000);
      const recordDeadline =
        performance.now() + Math.min(20000, spanMs + 3500);

      while (performance.now() < recordDeadline) {
        this.syncCurrentPlayhead();
        const curNow = this.getPlaybackTimeSeconds() ?? video.currentTime;
        if (curNow >= winEnd - 0.02 || video.ended) {
          break;
        }
        await new Promise((r) => window.setTimeout(r, 80));
      }

      if (wasPaused && !video.paused) {
        video.pause();
      }
      this.syncCurrentPlayhead();
      await new Promise((r) => window.setTimeout(r, 150));
      return true;
    } finally {
      this.controller.setSuppressAutoPause(false);
      this.recordingAudioSpan = false;
    }
  }

  private async handleChangeWhisperModel(
    model: WhisperModelPreference
  ): Promise<void> {
    this.settings = { ...this.settings, whisperModel: model };
    this.syncPanelState();
    try {
      await chrome.storage.local.set({ settings: this.settings });
    } catch {
      // Ignore storage error
    }
  }

  private handleDownloadSrt(): void {
    const cues = this.controller.getCues();
    if (cues.length === 0) return;

    const srt = cuesToSrt(cues);
    const blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const baseName =
      this.currentMediaSource?.kind === "local"
        ? this.currentMediaSource.fileName.replace(/\.[^.]+$/, "")
        : this.currentMediaId ?? "subtitles";
    link.download = `${baseName}.ja.srt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private handleClearSubtitles(): void {
    this.tokenizeRunId++;
    this.stopActiveGeneration();
    this.panelError = null;
    this.trackSource = "none";
    this.sidebarOpen = false;
    this.selectedToken = null;
    this.comprehension = null;
    this.controller.resumeFromPopup();
    this.controller.setCues([], { demoLoop: false });
    this.syncNativeCaptionVisibility();
    this.syncPanelState();
  }

  private handleToggleDemo(): void {
    this.stopActiveGeneration();
    this.panelError = null;
    if (this.trackSource === "demo") {
      this.tokenizeRunId++;
      this.trackSource = "none";
      this.selectedToken = null;
      this.comprehension = null;
      this.controller.setCues([], { demoLoop: false });
      this.syncNativeCaptionVisibility();
      this.syncPanelState();
    } else {
      this.trackSource = "demo";
      void this.ensureOverlayEnabled();
      void this.applyCuesAndTokenize(PHASE1_DEMO_CUES, { demoLoop: true });
    }
  }

  private async handleToggleSetting(
    key:
      | "overlayEnabled"
      | "showFurigana"
      | "hoverToPause"
      | "autoPause"
      | "hotkeysEnabled"
      | "highlightWordStatus"
      | "hideNativeCaptions",
    value: boolean
  ): Promise<void> {
    this.settings = { ...this.settings, [key]: value };
    if (key === "autoPause") {
      this.controller.setAutoPause(value);
    } else if (key === "hideNativeCaptions") {
      this.syncNativeCaptionVisibility();
    }
    this.syncPanelState();
    try {
      await chrome.storage.local.set({ settings: this.settings });
    } catch {
      // Ignore storage error
    }
  }

  private async handleSyncAnki(): Promise<void> {
    if (this.syncingAnki) return;
    this.syncingAnki = true;
    this.panelError = null;
    this.ankiSyncMessage = null;
    this.syncPanelState();

    const res = await syncAnkiKnownWords(this.settings);
    this.syncingAnki = false;
    if (!res.ok) {
      this.panelError = res.error;
      this.syncPanelState();
      return;
    }

    this.wordStatusMap = await getAllWordStatuses();
    this.recomputeComprehension();
    this.ankiSyncMessage = `Synced ${res.stats.known} known, ${res.stats.learning} learning (${res.cardsScanned} cards).`;
    this.syncPanelState();
  }

  private async handleSetWordStatus(
    lemma: string,
    status: WordStatus
  ): Promise<void> {
    await setManualWordStatus(lemma, status);
    const updated = new Map(this.wordStatusMap);
    updated.set(lemma, {
      lemma,
      status,
      source: "manual",
      updatedAt: Date.now(),
    });
    this.wordStatusMap = updated;
    this.recomputeComprehension();
    this.syncPanelState();
    try {
      await chrome.storage.local.set({ wordStatusVersion: Date.now() });
    } catch {
      // Ignore storage error
    }
  }

  private async handleExplainToken(): Promise<void> {
    if (!this.selectedToken || this.selectedToken.explaining) return;

    const targetKey = this.selectedToken.tokenKey;
    const tok = this.selectedToken.token;
    const cue = this.selectedToken.cue;

    this.selectedToken = {
      ...this.selectedToken,
      explaining: true,
      explainError: null,
    };
    this.syncPanelState();

    const { prevLines, nextLines } = getSurroundingLines(
      this.controller.getCues(),
      cue.id
    );
    const res = await explainInContextViaWorker({
      targetWord: tok.lemma || tok.surface,
      surface: tok.surface,
      reading: tok.lemma_reading || tok.reading || undefined,
      sentence: cue.text,
      prevLines,
      nextLines,
    });

    if (this.selectedToken?.tokenKey !== targetKey) return;

    if (!res.ok) {
      this.selectedToken = {
        ...this.selectedToken,
        explaining: false,
        explainError: res.error,
      };
    } else {
      this.selectedToken = {
        ...this.selectedToken,
        explaining: false,
        explanation: res.data.explanation,
        explainError: null,
      };
    }
    this.syncPanelState();
  }

  private async handleGenerateAi(): Promise<void> {
    if (!this.selectedToken || this.selectedToken.aiGenerating) return;

    const targetKey = this.selectedToken.tokenKey;
    const tok = this.selectedToken.token;
    const cue = this.selectedToken.cue;

    this.selectedToken = {
      ...this.selectedToken,
      aiGenerating: true,
      aiError: null,
    };
    this.syncPanelState();

    const lookup = this.selectedToken.loading
      ? await lookupTokenDefinition(tok)
      : this.selectedToken.lookup;
    const sourceLine = assembleSentenceContext(this.controller.getCues(), cue).text;
    const res = await requestAiCardFields(tok, lookup, sourceLine);

    if (this.selectedToken?.tokenKey !== targetKey) return;

    this.selectedToken = res.ok
      ? { ...this.selectedToken, aiGenerating: false, aiFields: res.fields, aiError: null }
      : { ...this.selectedToken, aiGenerating: false, aiError: res.error };
    this.syncPanelState();
  }

  private async handleMineToken(): Promise<void> {
    if (
      !this.selectedToken ||
      !this.currentMediaId ||
      !this.currentMediaSource ||
      this.selectedToken.mining
    ) {
      return;
    }

    const targetKey = this.selectedToken.tokenKey;
    const tok = this.selectedToken.token;
    const cue = this.selectedToken.cue;
    const lookup = this.selectedToken.lookup;
    const explanation = this.selectedToken.explanation;
    const aiFields = this.selectedToken.aiFields;

    this.selectedToken = {
      ...this.selectedToken,
      mining: true,
      mineSuccess: null,
      mineError: null,
    };
    this.syncPanelState();

    const res = await mineSentenceToAnki({
      video: this.currentVideo,
      mediaId: this.currentMediaId,
      mediaSource: this.currentMediaSource,
      cue,
      allCues: this.controller.getCues(),
      offsetSeconds: this.controller.getOffsetSeconds(),
      token: tok,
      lookup,
      explanation,
      aiFields,
      settings: this.settings,
      liveAudioBuffer: this.liveAudioBuffer,
      recordMissingAudioSpan: (s, e) => this.recordMissingAudioSpan(s, e),
      setOverlayHidden: (hidden) => this.overlayHost?.setCaptureHidden(hidden),
    });

    if (!res.ok) {
      if (this.selectedToken?.tokenKey === targetKey) {
        this.selectedToken = {
          ...this.selectedToken,
          mining: false,
          mineError: res.error,
        };
        this.syncPanelState();
      }
      this.showToast("error", res.error);
      return;
    }

    await this.handleSetWordStatus(tok.lemma || tok.surface, "learning");

    const summary = `Added 「${res.targetWord}」 to ${this.settings.anki.deckName}${
      res.warning ? ` (${res.warning})` : ""
    }`;

    if (this.selectedToken?.tokenKey === targetKey) {
      this.selectedToken = {
        ...this.selectedToken,
        mining: false,
        mineSuccess: summary,
        mineError: null,
      };
      this.syncPanelState();
    }
    this.showToast("success", summary);
  }

  private async handleQuickMineCue(cue: SubtitleCue): Promise<void> {
    if (
      !this.currentMediaId ||
      !this.currentMediaSource ||
      this.quickMining
    ) {
      return;
    }

    this.quickMining = true;
    this.syncPanelState();

    try {
      let targetToken: SubtitleToken | null = null;
      if (cue.tokens && cue.tokens.length > 0) {
        const unknownToken = cue.tokens.find(
          (t) => getTokenWordStatus(t, this.wordStatusMap) === "unknown"
        );
        targetToken =
          unknownToken ?? cue.tokens.find((t) => t.is_content) ?? null;
      }

      const lookup = targetToken
        ? await lookupTokenDefinition(targetToken)
        : null;

      const res = await mineSentenceToAnki({
        video: this.currentVideo,
        mediaId: this.currentMediaId,
        mediaSource: this.currentMediaSource,
        cue,
        allCues: this.controller.getCues(),
        offsetSeconds: this.controller.getOffsetSeconds(),
        token: targetToken,
        lookup,
        settings: this.settings,
        liveAudioBuffer: this.liveAudioBuffer,
        recordMissingAudioSpan: (s, e) => this.recordMissingAudioSpan(s, e),
        setOverlayHidden: (hidden) => this.overlayHost?.setCaptureHidden(hidden),
      });

      if (!res.ok) {
        this.showToast("error", res.error);
        return;
      }

      if (targetToken) {
        await this.handleSetWordStatus(
          targetToken.lemma || targetToken.surface,
          "learning"
        );
      }

      const label = targetToken ? `「${res.targetWord}」` : "sentence";
      this.showToast(
        "success",
        `Added ${label} to ${this.settings.anki.deckName}${
          res.warning ? ` (${res.warning})` : ""
        }`
      );
    } finally {
      this.quickMining = false;
      this.syncPanelState();
    }
  }

  private async handleTokenClick(
    token: SubtitleToken,
    tokenKey: string,
    cue: SubtitleCue,
    anchorRect: { x: number; y: number; width: number; height: number },
    stageWidth: number,
    stageHeight: number
  ): Promise<void> {
    if (this.selectedToken?.tokenKey === tokenKey) {
      this.selectedToken = null;
      this.controller.resumeFromPopup();
      this.syncPanelState();
      return;
    }

    this.controller.pauseForPopup();
    this.selectedToken = {
      token,
      tokenKey,
      cue,
      anchorRect,
      stageWidth,
      stageHeight,
      loading: true,
      lookup: null,
      mining: false,
      mineSuccess: null,
      mineError: null,
      explaining: false,
      explanation: null,
      explainError: null,
      aiGenerating: false,
      aiFields: null,
      aiError: null,
    };
    this.syncPanelState();

    const lookup = await lookupTokenDefinition(token);
    if (this.selectedToken?.tokenKey !== tokenKey) {
      return;
    }
    this.selectedToken = {
      ...this.selectedToken,
      loading: false,
      lookup,
    };
    this.syncPanelState();
  }

  private handleClosePopup(): void {
    if (!this.selectedToken) return;
    this.selectedToken = null;
    this.controller.resumeFromPopup();
    this.syncPanelState();
  }

  private async loadInitialState(): Promise<void> {
    try {
      const stored = await chrome.storage.local.get("settings");
      if (stored.settings) {
        const { settings, migrated } = normalizeExtensionSettings(
          stored.settings as Partial<ExtensionSettings>
        );
        this.settings = settings;
        if (migrated) {
          await chrome.storage.local.set({ settings });
        }
      }
    } catch {
      // Keep defaults if storage unavailable
    }
    this.wordStatusMap = await getAllWordStatuses();
  }
}
