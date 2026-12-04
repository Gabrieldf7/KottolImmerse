import { requestAiCardFields } from "../../core/ankiMiner";
import { explainInContextViaWorker } from "../../core/backendClient";
import { getAllWordStatuses, setManualWordStatus } from "../../core/dictionaryDb";
import { mineTextToAnki } from "../../core/textMiner";
import {
  extractSentenceAt,
  findTokenAtOffset,
  getCharAtPoint,
  JAPANESE_CHAR_RE,
  type AlignedToken,
  type ExtractedSentence,
} from "../../core/textScan";
import {
  lookupTokenDefinition,
  tokenizeCuesWithFallback,
} from "../../core/tokenizerClient";
import {
  DEFAULT_SETTINGS,
  normalizeExtensionSettings,
  type ExtensionSettings,
  type SubtitleToken,
  type WordStatus,
  type WordStatusRecord,
} from "../../types/subtitle";
import { TEXT_SCANNER_HOST_ID, TextScanPopupHost } from "./popupHost";
import type { ScanPopupState, ScanRect } from "./TextScanPopup";

const VIDEO_OVERLAY_HOST_ID = "kotoimmerse-shadow-host";
const IGNORED_SELECTOR = `input, textarea, select, [contenteditable]:not([contenteditable="false"]), #${VIDEO_OVERLAY_HOST_ID}, #${TEXT_SCANNER_HOST_ID}`;
const TOKEN_CACHE_LIMIT = 64;
const SCROLL_DISMISS_DISTANCE_PX = 240;

function toScanRect(r: DOMRect): ScanRect {
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

export class TextScanner {
  private settings: ExtensionSettings = DEFAULT_SETTINGS;
  private host: TextScanPopupHost | null = null;
  private popup: ScanPopupState | null = null;
  private activeRange: Range | null = null;
  private anchorOrigin: { x: number; y: number } | null = null;
  private wordStatusMap: Map<string, WordStatusRecord> | null = null;
  private readonly tokenCache = new Map<string, Promise<SubtitleToken[]>>();
  private pointer: { x: number; y: number } | null = null;
  private scanSeq = 0;
  private scanFrame: number | null = null;
  private viewportFrame: number | null = null;

  private readonly handleMouseMove = (e: MouseEvent): void => {
    this.pointer = { x: e.clientX, y: e.clientY };
    if (!this.settings.textScannerEnabled || !this.isModifierHeld(e)) return;
    if (this.isOwnOrOverlayEvent(e)) return;
    this.scheduleScan();
  };

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && this.popup) {
      this.close();
      return;
    }
    if (
      !e.repeat &&
      this.pointer &&
      this.settings.textScannerEnabled &&
      this.isModifierHeld(e)
    ) {
      this.scheduleScan();
    }
  };

  private readonly handlePointerDown = (e: MouseEvent): void => {
    if (this.popup && this.host && !e.composedPath().includes(this.host.element)) {
      this.close();
    }
  };

  private readonly handleViewportChange = (): void => {
    if (!this.popup || this.viewportFrame !== null) return;
    this.viewportFrame = requestAnimationFrame(() => {
      this.viewportFrame = null;
      this.followAnchor();
    });
  };

  private readonly handleStorageChange = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ): void => {
    if (areaName !== "local") return;
    if (changes.settings?.newValue) {
      this.settings = normalizeExtensionSettings(
        changes.settings.newValue as Partial<ExtensionSettings>
      ).settings;
      if (!this.settings.textScannerEnabled) this.close();
    }
    if (changes.wordStatusVersion && this.wordStatusMap) {
      void getAllWordStatuses().then((map) => {
        this.wordStatusMap = map;
        this.render();
      });
    }
  };

  async start(): Promise<void> {
    try {
      const stored = await chrome.storage.local.get("settings");
      this.settings = normalizeExtensionSettings(
        (stored.settings ?? null) as Partial<ExtensionSettings> | null
      ).settings;
    } catch {
      // Keep defaults if storage is unavailable
    }
    window.addEventListener("mousemove", this.handleMouseMove, { capture: true, passive: true });
    window.addEventListener("keydown", this.handleKeyDown, true);
    window.addEventListener("mousedown", this.handlePointerDown, true);
    window.addEventListener("scroll", this.handleViewportChange, { capture: true, passive: true });
    window.addEventListener("resize", this.handleViewportChange, { passive: true });
    chrome.storage.onChanged.addListener(this.handleStorageChange);
  }

  stop(): void {
    window.removeEventListener("mousemove", this.handleMouseMove, true);
    window.removeEventListener("keydown", this.handleKeyDown, true);
    window.removeEventListener("mousedown", this.handlePointerDown, true);
    window.removeEventListener("scroll", this.handleViewportChange, true);
    window.removeEventListener("resize", this.handleViewportChange);
    chrome.storage.onChanged.removeListener(this.handleStorageChange);
    this.close();
    this.host?.destroy();
    this.host = null;
  }

  private isModifierHeld(e: MouseEvent | KeyboardEvent): boolean {
    switch (this.settings.textScannerModifier) {
      case "alt":
        return e.altKey;
      case "ctrl":
        return e.ctrlKey;
      default:
        return e.shiftKey;
    }
  }

  private isOwnOrOverlayEvent(e: Event): boolean {
    return e
      .composedPath()
      .some(
        (n) =>
          n === this.host?.element ||
          (n instanceof Element && n.id === VIDEO_OVERLAY_HOST_ID)
      );
  }

  private scheduleScan(): void {
    if (this.scanFrame !== null) return;
    this.scanFrame = requestAnimationFrame(() => {
      this.scanFrame = null;
      if (this.pointer) void this.scanAt(this.pointer.x, this.pointer.y);
    });
  }

  private isInActiveRange(node: Text, offset: number): boolean {
    const range = this.activeRange;
    if (!range || !this.popup) return false;
    try {
      if (range.comparePoint(node, offset) !== 0) return false;
      return !(node === range.endContainer && offset >= range.endOffset);
    } catch {
      return false;
    }
  }

  private async scanAt(x: number, y: number): Promise<void> {
    const hit = getCharAtPoint(document, x, y);
    if (!hit || !JAPANESE_CHAR_RE.test(hit.node.data[hit.offset] ?? "")) return;
    const parent = hit.node.parentElement;
    if (!parent || parent.isContentEditable || parent.closest(IGNORED_SELECTOR)) return;
    if (this.isInActiveRange(hit.node, hit.offset)) return;

    const seq = ++this.scanSeq;
    const extracted = extractSentenceAt(hit.node, hit.offset);
    if (!extracted) return;
    const tokens = await this.getTokens(extracted.text);
    if (seq !== this.scanSeq) return;
    const aligned = findTokenAtOffset(extracted.text, tokens, extracted.hoverOffset);
    const range = aligned ? extracted.createRange(aligned.start, aligned.end) : null;
    if (!aligned || !range) return;
    await this.openPopup(extracted, tokens, aligned, range);
  }

  private getTokens(sentence: string): Promise<SubtitleToken[]> {
    const cached = this.tokenCache.get(sentence);
    if (cached) {
      this.tokenCache.delete(sentence);
      this.tokenCache.set(sentence, cached);
      return cached;
    }
    const pending = tokenizeCuesWithFallback([
      { id: "text-scan", start: 0, end: 0, text: sentence },
    ]).then((cues) => cues[0]?.tokens ?? []);
    this.tokenCache.set(sentence, pending);
    if (this.tokenCache.size > TOKEN_CACHE_LIMIT) {
      const oldest = this.tokenCache.keys().next().value;
      if (oldest !== undefined) this.tokenCache.delete(oldest);
    }
    return pending;
  }

  private measure(
    range: Range
  ): Pick<ScanPopupState, "anchorRect" | "highlightRects" | "stageWidth" | "stageHeight"> | null {
    const bounds = range.getBoundingClientRect();
    if (bounds.width === 0 && bounds.height === 0) return null;
    return {
      anchorRect: toScanRect(bounds),
      highlightRects: Array.from(range.getClientRects())
        .filter((r) => r.width > 0 && r.height > 0)
        .map(toScanRect),
      stageWidth: document.documentElement.clientWidth || window.innerWidth,
      stageHeight: window.innerHeight,
    };
  }

  private async openPopup(
    extracted: ExtractedSentence,
    tokens: SubtitleToken[],
    aligned: AlignedToken,
    range: Range
  ): Promise<void> {
    const key = `${extracted.text}|${aligned.start}`;
    if (this.popup?.key === key) return;
    const geometry = this.measure(range);
    if (!geometry) return;

    this.activeRange = range;
    this.anchorOrigin = { x: geometry.anchorRect.x, y: geometry.anchorRect.y };
    this.popup = {
      key,
      target: {
        sentence: extracted.text,
        tokens,
        token: aligned.token,
        tokenIndex: aligned.index,
        tokenStart: aligned.start,
        tokenEnd: aligned.end,
      },
      prevSentences: extracted.prevSentences,
      nextSentences: extracted.nextSentences,
      ...geometry,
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
    this.render();

    if (!this.wordStatusMap) {
      void getAllWordStatuses().then((map) => {
        this.wordStatusMap = map;
        this.render();
      });
    }

    const lookup = await lookupTokenDefinition(aligned.token);
    this.updatePopup(key, { loading: false, lookup });
  }

  private updatePopup(key: string, partial: Partial<ScanPopupState>): void {
    if (this.popup?.key !== key) return;
    this.popup = { ...this.popup, ...partial };
    this.render();
  }

  private followAnchor(): void {
    const range = this.activeRange;
    if (!this.popup || !range) return;
    const geometry = range.startContainer.isConnected ? this.measure(range) : null;
    const origin = this.anchorOrigin;
    if (
      !geometry ||
      !origin ||
      geometry.anchorRect.y + geometry.anchorRect.height < 0 ||
      geometry.anchorRect.y > geometry.stageHeight ||
      Math.hypot(geometry.anchorRect.x - origin.x, geometry.anchorRect.y - origin.y) >
        SCROLL_DISMISS_DISTANCE_PX
    ) {
      this.close();
      return;
    }
    this.updatePopup(this.popup.key, geometry);
  }

  private close(): void {
    if (!this.popup) return;
    this.scanSeq++;
    this.popup = null;
    this.activeRange = null;
    this.anchorOrigin = null;
    this.render();
  }

  private render(): void {
    if (!this.popup && !this.host) return;
    this.host ??= new TextScanPopupHost();
    this.host.render({
      popup: this.popup,
      wordStatusMap: this.wordStatusMap ?? new Map(),
      onSetWordStatus: (lemma, status) => void this.handleSetWordStatus(lemma, status),
      onMineToken: () => void this.handleMineToken(),
      onExplainToken: () => void this.handleExplainToken(),
      onGenerateAi: () => void this.handleGenerateAi(),
      onClose: () => this.close(),
    });
  }

  private async handleSetWordStatus(lemma: string, status: WordStatus): Promise<void> {
    await setManualWordStatus(lemma, status);
    const updated = new Map(this.wordStatusMap ?? (await getAllWordStatuses()));
    updated.set(lemma, { lemma, status, source: "manual", updatedAt: Date.now() });
    this.wordStatusMap = updated;
    this.render();
    try {
      await chrome.storage.local.set({ wordStatusVersion: Date.now() });
    } catch {
      // Ignore storage errors
    }
  }

  private async handleExplainToken(): Promise<void> {
    const popup = this.popup;
    if (!popup || popup.explaining) return;
    const { key, target } = popup;
    this.updatePopup(key, { explaining: true, explainError: null });

    const res = await explainInContextViaWorker({
      targetWord: target.token.lemma || target.token.surface,
      surface: target.token.surface,
      reading: target.token.lemma_reading || target.token.reading || undefined,
      sentence: target.sentence,
      prevLines: popup.prevSentences,
      nextLines: popup.nextSentences,
    });
    this.updatePopup(
      key,
      res.ok
        ? { explaining: false, explanation: res.data.explanation, explainError: null }
        : { explaining: false, explainError: res.error }
    );
  }

  private async handleGenerateAi(): Promise<void> {
    const popup = this.popup;
    if (!popup || popup.aiGenerating) return;
    const { key, target } = popup;
    this.updatePopup(key, { aiGenerating: true, aiError: null });

    const lookup = popup.loading
      ? await lookupTokenDefinition(target.token)
      : popup.lookup;
    const res = await requestAiCardFields(target.token, lookup, target.sentence);
    this.updatePopup(
      key,
      res.ok
        ? { aiGenerating: false, aiFields: res.fields, aiError: null }
        : { aiGenerating: false, aiError: res.error }
    );
  }

  private async handleMineToken(): Promise<void> {
    const popup = this.popup;
    if (!popup || popup.mining) return;
    const { key, target } = popup;
    this.updatePopup(key, { mining: true, mineSuccess: null, mineError: null });

    const lookup = popup.loading
      ? await lookupTokenDefinition(target.token)
      : popup.lookup;
    const res = await mineTextToAnki({
      settings: this.settings,
      target,
      lookup,
      explanation: this.popup?.key === key ? this.popup.explanation : popup.explanation,
      aiFields: this.popup?.key === key ? this.popup.aiFields : popup.aiFields,
    });
    if (!res.ok) {
      this.updatePopup(key, { mining: false, mineError: res.error });
      return;
    }

    await this.handleSetWordStatus(target.token.lemma || target.token.surface, "learning");
    this.updatePopup(key, {
      mining: false,
      mineError: null,
      mineSuccess: `Added 「${res.targetWord}」 to ${this.settings.anki.deckName}${
        res.warning ? ` (${res.warning})` : ""
      }`,
    });
  }
}
