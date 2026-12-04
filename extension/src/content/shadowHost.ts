import { h, render } from "preact";
import type { VideoComprehensionStats } from "../core/wordStatus";
import {
  SubtitleOverlay,
  type SelectedTokenState,
  type ToastNotice,
} from "./components/SubtitleOverlay";
import type { GenerationProgress, TrackSource } from "./components/SubtitlePanel";
import overlayCss from "./styles/overlay.css?inline";
import type {
  SubtitleCue,
  SubtitleToken,
  WhisperModelPreference,
  WordStatus,
  WordStatusRecord,
} from "../types/subtitle";

export interface OverlayState {
  cue: SubtitleCue | null;
  cues: SubtitleCue[];
  enabled: boolean;
  showFurigana: boolean;
  controlsVisible: boolean;
  cueCount: number;
  source: TrackSource;
  offsetSeconds: number;
  audioPadMs: number;
  generating: boolean;
  progress: GenerationProgress | null;
  error: string | null;
  sidebarOpen: boolean;
  hoverToPause: boolean;
  autoPause: boolean;
  hotkeysEnabled: boolean;
  highlightWordStatus: boolean;
  hideNativeCaptions: boolean;
  canGenerateAi: boolean;
  siteLabel: string;
  wordStatusMap: Map<string, WordStatusRecord>;
  comprehension: VideoComprehensionStats | null;
  syncingAnki: boolean;
  ankiSyncMessage: string | null;
  whisperModel: WhisperModelPreference;
  selectedToken: SelectedTokenState | null;
  toast: ToastNotice | null;
  quickMining: boolean;
}

export interface OverlayCallbacks {
  onGenerate: (force: boolean) => void;
  onCancelGenerate: () => void;
  onLoadSrtFile: (file: File) => void;
  onOffsetChange: (nextOffset: number) => void;
  onAudioPadChange: (nextPadMs: number) => void;
  onChangeWhisperModel: (model: WhisperModelPreference) => void;
  onDownloadSrt: () => void;
  onClearSubtitles: () => void;
  onToggleDemo: () => void;
  onToggleSidebar: () => void;
  onCloseSidebar: () => void;
  onSeekCue: (cueId: string) => void;
  onSyncAnki: () => void;
  onToggleSetting: (
    key:
      | "overlayEnabled"
      | "showFurigana"
      | "hoverToPause"
      | "autoPause"
      | "hotkeysEnabled"
      | "highlightWordStatus"
      | "hideNativeCaptions",
    value: boolean
  ) => void;
  onSetWordStatus: (lemma: string, status: WordStatus) => void;
  onMineToken: () => void;
  onExplainToken: () => void;
  onGenerateAi: () => void;
  onQuickMineCue: (cue: SubtitleCue) => void;
  onSubtitleHoverStart: (e?: MouseEvent) => void;
  onSubtitleHoverMove?: (e: MouseEvent) => void;
  onSubtitleHoverEnd: () => void;
  onTokenClick: (
    token: SubtitleToken,
    tokenKey: string,
    cue: SubtitleCue,
    anchorRect: { x: number; y: number; width: number; height: number },
    stageWidth: number,
    stageHeight: number
  ) => void;
  onClosePopup: () => void;
}

const HOST_ID = "kotoimmerse-shadow-host";

export class ShadowOverlayHost {
  private host: HTMLDivElement;
  private shadowRoot: ShadowRoot;
  private mountNode: HTMLDivElement;
  private mountTarget: HTMLElement;
  private video: HTMLVideoElement | null;
  private resizeObserver: ResizeObserver | null = null;
  private mutatedPositionTarget: HTMLElement | null = null;
  private previousInlinePosition = "";
  private captureHidden = false;
  private destroyed = false;
  private state: OverlayState;
  private callbacks: OverlayCallbacks;

  private readonly handleWindowResize = () => {
    this.syncBounds();
  };

  constructor(
    mountTarget: HTMLElement,
    initialState: OverlayState,
    callbacks: OverlayCallbacks,
    video: HTMLVideoElement | null = null
  ) {
    this.state = initialState;
    this.callbacks = callbacks;
    this.mountTarget = mountTarget;
    this.video = video;

    const existing = mountTarget.querySelector(`#${HOST_ID}`);
    if (existing) {
      existing.remove();
    }

    this.host = document.createElement("div");
    this.host.id = HOST_ID;
    this.applyHostStyles();

    this.shadowRoot = this.host.attachShadow({ mode: "open" });
    this.injectStyles();

    this.mountNode = document.createElement("div");
    this.mountNode.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;display:block;margin:0;padding:0;border:0;";
    this.shadowRoot.appendChild(this.mountNode);

    this.ensureMountTargetPositioning(mountTarget);
    mountTarget.appendChild(this.host);
    this.observeGeometry();
    window.addEventListener("resize", this.handleWindowResize);
    this.syncBounds();

    this.render();
  }

  update(partial: Partial<OverlayState>): void {
    this.state = { ...this.state, ...partial };
    this.render();
  }

  reparent(
    mountTarget: HTMLElement,
    video: HTMLVideoElement | null | undefined = this.video
  ): void {
    if (this.destroyed) return;
    if (video !== undefined) {
      this.video = video;
    }

    const needsAttach =
      this.host.parentElement !== mountTarget || !this.host.isConnected;
    if (needsAttach) {
      if (this.mountTarget !== mountTarget) {
        this.restoreMountTargetPositioning();
        this.mountTarget = mountTarget;
      }
      const stale = mountTarget.querySelector(`#${HOST_ID}`);
      if (stale && stale !== this.host) {
        stale.remove();
      }
      this.ensureMountTargetPositioning(mountTarget);
      mountTarget.appendChild(this.host);
    }

    this.applyHostStyles();
    this.observeGeometry();
    this.syncBounds();
  }

  setCaptureHidden(hidden: boolean): void {
    this.captureHidden = hidden;
    const displayVal = hidden ? "none" : "block";
    const opacityVal = hidden ? "0" : "1";
    const visibilityVal = hidden ? "hidden" : "visible";
    this.host.style.setProperty("display", displayVal, "important");
    this.host.style.setProperty("opacity", opacityVal, "important");
    this.host.style.setProperty("visibility", visibilityVal, "important");
    this.mountNode.style.setProperty("display", displayVal, "important");
    if (hidden) {
      void this.host.offsetHeight;
    }
  }

  destroy(): void {
    this.destroyed = true;
    window.removeEventListener("resize", this.handleWindowResize);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.restoreMountTargetPositioning();
    render(null, this.mountNode);
    this.host.remove();
  }

  private ensureMountTargetPositioning(target: HTMLElement): void {
    if (this.mutatedPositionTarget === target) return;
    this.restoreMountTargetPositioning();
    try {
      if (window.getComputedStyle(target).position === "static") {
        this.mutatedPositionTarget = target;
        this.previousInlinePosition = target.style.position;
        target.style.position = "relative";
      }
    } catch {
      // Ignore computed style errors in non-DOM/mocked environments
    }
  }

  private restoreMountTargetPositioning(): void {
    if (this.mutatedPositionTarget) {
      this.mutatedPositionTarget.style.position = this.previousInlinePosition;
      this.mutatedPositionTarget = null;
      this.previousInlinePosition = "";
    }
  }

  private applyHostStyles(): void {
    const style = this.host.style;
    const displayVal = this.captureHidden ? "none" : "block";
    const opacityVal = this.captureHidden ? "0" : "1";
    const visibilityVal = this.captureHidden ? "hidden" : "visible";
    style.setProperty("position", "absolute", "important");
    style.setProperty("display", displayVal, "important");
    style.setProperty("pointer-events", "none", "important");
    style.setProperty("z-index", "2147483640", "important");
    style.setProperty("margin", "0", "important");
    style.setProperty("padding", "0", "important");
    style.setProperty("border", "0", "important");
    style.setProperty("background", "transparent", "important");
    style.setProperty("transform", "none", "important");
    style.setProperty("opacity", opacityVal, "important");
    style.setProperty("overflow", "visible", "important");
    style.setProperty("box-sizing", "border-box", "important");
    style.setProperty("isolation", "isolate", "important");
    style.setProperty("visibility", visibilityVal, "important");
    this.mountNode?.style.setProperty("display", displayVal, "important");
  }

  private observeGeometry(): void {
    if (typeof ResizeObserver === "undefined") return;
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver(() => {
      this.syncBounds();
    });
    this.resizeObserver.observe(this.mountTarget);
    if (this.video) {
      this.resizeObserver.observe(this.video);
    }
  }

  syncBounds(): void {
    if (this.destroyed) return;
    const style = this.host.style;
    const mountRect = this.mountTarget.getBoundingClientRect();
    const videoRect = this.video?.getBoundingClientRect();

    const mountHealthy =
      mountRect.width >= 100 &&
      mountRect.height >= 100 &&
      (!videoRect ||
        videoRect.width < 100 ||
        videoRect.height < 100 ||
        (mountRect.height <= Math.max(videoRect.height * 1.25, 140) &&
          mountRect.height <=
            (typeof window !== "undefined" ? window.innerHeight * 1.08 : Infinity)));

    if (mountHealthy) {
      style.setProperty("top", "0", "important");
      style.setProperty("left", "0", "important");
      style.setProperty("right", "0", "important");
      style.setProperty("bottom", "0", "important");
      style.setProperty("width", "100%", "important");
      style.setProperty("height", "100%", "important");
      return;
    }

    if (videoRect && videoRect.width >= 100 && videoRect.height >= 100) {
      const relTop = Math.round(videoRect.top - mountRect.top);
      const relLeft = Math.round(videoRect.left - mountRect.left);
      style.setProperty("top", `${relTop}px`, "important");
      style.setProperty("left", `${relLeft}px`, "important");
      style.setProperty("right", "auto", "important");
      style.setProperty("bottom", "auto", "important");
      style.setProperty("width", `${Math.round(videoRect.width)}px`, "important");
      style.setProperty("height", `${Math.round(videoRect.height)}px`, "important");
      return;
    }

    style.setProperty("top", "0", "important");
    style.setProperty("left", "0", "important");
    style.setProperty("right", "0", "important");
    style.setProperty("bottom", "0", "important");
    style.setProperty("width", "100%", "important");
    style.setProperty("height", "100%", "important");
  }

  private injectStyles(): void {
    if ("adoptedStyleSheets" in this.shadowRoot && typeof CSSStyleSheet !== "undefined") {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(overlayCss);
        this.shadowRoot.adoptedStyleSheets = [sheet];
        return;
      } catch {
        // Fallback to <style> tag below
      }
    }
    const styleEl = document.createElement("style");
    styleEl.textContent = overlayCss;
    this.shadowRoot.appendChild(styleEl);
  }

  private render(): void {
    render(
      h(SubtitleOverlay, {
        ...this.state,
        ...this.callbacks,
      }),
      this.mountNode
    );
  }
}
