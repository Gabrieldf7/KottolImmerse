import { useRef } from "preact/hooks";
import type { AiCardFields } from "../../core/aiCardFields";
import {
  getTokenWordStatus,
  type VideoComprehensionStats,
} from "../../core/wordStatus";
import type {
  DictionaryLookupResponse,
  SubtitleCue,
  SubtitleToken,
  WhisperModelPreference,
  WordStatus,
  WordStatusRecord,
} from "../../types/subtitle";
import {
  SubtitlePanel,
  type GenerationProgress,
  type TrackSource,
} from "./SubtitlePanel";
import { TokenPopup } from "./TokenPopup";
import { TranscriptSidebar } from "./TranscriptSidebar";

export interface SelectedTokenState {
  token: SubtitleToken;
  tokenKey: string;
  cue: SubtitleCue;
  anchorRect: { x: number; y: number; width: number; height: number };
  stageWidth: number;
  stageHeight: number;
  loading: boolean;
  lookup: DictionaryLookupResponse | null;
  mining: boolean;
  mineSuccess: string | null;
  mineError: string | null;
  explaining: boolean;
  explanation: string | null;
  explainError: string | null;
  aiGenerating: boolean;
  aiFields: AiCardFields | null;
  aiError: string | null;
}

export interface ToastNotice {
  id: number;
  kind: "success" | "error";
  message: string;
}

interface SubtitleOverlayProps {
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

export function SubtitleOverlay({
  cue,
  cues,
  enabled,
  showFurigana,
  controlsVisible,
  cueCount,
  source,
  offsetSeconds,
  audioPadMs,
  generating,
  progress,
  error,
  sidebarOpen,
  hoverToPause,
  autoPause,
  hotkeysEnabled,
  highlightWordStatus,
  hideNativeCaptions,
  canGenerateAi,
  siteLabel,
  wordStatusMap,
  comprehension,
  syncingAnki,
  ankiSyncMessage,
  whisperModel,
  selectedToken,
  toast,
  quickMining,
  onGenerate,
  onCancelGenerate,
  onLoadSrtFile,
  onOffsetChange,
  onAudioPadChange,
  onChangeWhisperModel,
  onDownloadSrt,
  onClearSubtitles,
  onToggleDemo,
  onToggleSidebar,
  onCloseSidebar,
  onSeekCue,
  onSyncAnki,
  onToggleSetting,
  onSetWordStatus,
  onMineToken,
  onExplainToken,
  onGenerateAi,
  onQuickMineCue,
  onSubtitleHoverStart,
  onSubtitleHoverMove,
  onSubtitleHoverEnd,
  onTokenClick,
  onClosePopup,
}: SubtitleOverlayProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const bottomMarginPx = controlsVisible ? 84 : 28;
  const activeAnalysis = cue ? comprehension?.cueAnalyses.get(cue.id) : undefined;
  const isIPlusOneCue = activeAnalysis?.isIPlusOne ?? false;
  const selectedTokenStatus = selectedToken
    ? getTokenWordStatus(selectedToken.token, wordStatusMap)
    : null;

  const handleTokenClick = (
    e: MouseEvent,
    token: SubtitleToken,
    tokenKey: string,
    activeCue: SubtitleCue
  ) => {
    e.stopPropagation();
    if (!token.is_content) return;

    const target = e.currentTarget as HTMLElement;
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const tokenRect = target.getBoundingClientRect();
    const stageRect = stageEl.getBoundingClientRect();

    onTokenClick(
      token,
      tokenKey,
      activeCue,
      {
        x: tokenRect.left - stageRect.left,
        y: tokenRect.top - stageRect.top,
        width: tokenRect.width,
        height: tokenRect.height,
      },
      stageRect.width,
      stageRect.height
    );
  };

  const stopBubble = (e: Event) => {
    e.stopPropagation();
  };

  return (
    <div ref={stageRef} class="koto-stage">
      <SubtitlePanel
        cueCount={cueCount}
        source={source}
        overlayEnabled={enabled}
        showFurigana={showFurigana}
        controlsVisible={controlsVisible}
        offsetSeconds={offsetSeconds}
        audioPadMs={audioPadMs}
        generating={generating}
        progress={progress}
        error={error}
        sidebarOpen={sidebarOpen}
        hoverToPause={hoverToPause}
        autoPause={autoPause}
        hotkeysEnabled={hotkeysEnabled}
        highlightWordStatus={highlightWordStatus}
        hideNativeCaptions={hideNativeCaptions}
        canGenerateAi={canGenerateAi}
        siteLabel={siteLabel}
        comprehension={comprehension}
        syncingAnki={syncingAnki}
        ankiSyncMessage={ankiSyncMessage}
        whisperModel={whisperModel}
        onGenerate={onGenerate}
        onCancelGenerate={onCancelGenerate}
        onLoadSrtFile={onLoadSrtFile}
        onOffsetChange={onOffsetChange}
        onAudioPadChange={onAudioPadChange}
        onChangeWhisperModel={onChangeWhisperModel}
        onDownloadSrt={onDownloadSrt}
        onClearSubtitles={onClearSubtitles}
        onToggleDemo={onToggleDemo}
        onToggleSidebar={onToggleSidebar}
        onSyncAnki={onSyncAnki}
        onToggleSetting={onToggleSetting}
      />

      <TranscriptSidebar
        open={sidebarOpen}
        cues={cues}
        activeCueId={cue?.id ?? null}
        comprehension={comprehension}
        onSeekCue={onSeekCue}
        onClose={onCloseSidebar}
      />

      {toast && (
        <div
          key={toast.id}
          class={`koto-toast ${toast.kind === "error" ? "is-error" : "is-success"}`}
        >
          {toast.message}
        </div>
      )}

      {selectedToken && (
        <TokenPopup
          token={selectedToken.token}
          tokenStatus={selectedTokenStatus}
          anchorRect={selectedToken.anchorRect}
          stageWidth={selectedToken.stageWidth}
          stageHeight={selectedToken.stageHeight}
          loading={selectedToken.loading}
          lookup={selectedToken.lookup}
          mining={selectedToken.mining}
          mineSuccess={selectedToken.mineSuccess}
          mineError={selectedToken.mineError}
          explaining={selectedToken.explaining}
          explanation={selectedToken.explanation}
          explainError={selectedToken.explainError}
          aiGenerating={selectedToken.aiGenerating}
          aiFields={selectedToken.aiFields}
          aiError={selectedToken.aiError}
          onSetWordStatus={onSetWordStatus}
          onMineToken={onMineToken}
          onExplainToken={onExplainToken}
          onGenerateAi={onGenerateAi}
          onClose={onClosePopup}
        />
      )}

      {enabled && cue && (
        <div
          class={`koto-cue-box ${isIPlusOneCue ? "is-iplus1" : ""}`}
          style={{ marginBottom: `${bottomMarginPx}px` }}
          data-cue-id={cue.id}
          onMouseEnter={onSubtitleHoverStart}
          onMouseMove={onSubtitleHoverMove}
          onMouseLeave={onSubtitleHoverEnd}
          onMouseDown={stopBubble}
          onClick={stopBubble}
          onDblClick={stopBubble}
        >
          {isIPlusOneCue && (
            <span class="koto-iplus1-badge" title="One new word in this line">
              i+1
            </span>
          )}
          <button
            type="button"
            class="koto-quick-mine-btn"
            disabled={quickMining}
            onClick={(e) => {
              e.stopPropagation();
              onQuickMineCue(cue);
            }}
            title={
              isIPlusOneCue
                ? "Add the new word and this line to Anki"
                : "Add this line to Anki"
            }
          >
            {quickMining ? "…" : "+"}
          </button>

          <p class="koto-cue-line" lang="ja">
            {cue.tokens && cue.tokens.length > 0
              ? cue.tokens.map((tok, tIdx) => {
                  const tokenKey = `${cue.id}:${tIdx}`;
                  const isSelected = selectedToken?.tokenKey === tokenKey;
                  const status = highlightWordStatus
                    ? getTokenWordStatus(tok, wordStatusMap)
                    : null;
                  const statusClass = status ? `status-${status}` : "";

                  return (
                    <span
                      key={tIdx}
                      class={`koto-token ${
                        tok.is_content ? "is-content" : "is-punct"
                      } ${statusClass} ${isSelected ? "is-selected" : ""}`}
                      onClick={(e) => handleTokenClick(e, tok, tokenKey, cue)}
                    >
                      {tok.segments.map((seg, sIdx) =>
                        seg.ruby && showFurigana ? (
                          <ruby key={sIdx}>
                            {seg.base}
                            <rt>{seg.ruby}</rt>
                          </ruby>
                        ) : (
                          <span key={sIdx}>{seg.base}</span>
                        )
                      )}
                    </span>
                  );
                })
              : cue.segments
                ? cue.segments.map((seg, idx) =>
                    seg.ruby && showFurigana ? (
                      <ruby key={idx}>
                        {seg.base}
                        <rt>{seg.ruby}</rt>
                      </ruby>
                    ) : (
                      <span key={idx}>{seg.base}</span>
                    )
                  )
                : cue.text}
          </p>
        </div>
      )}
    </div>
  );
}
