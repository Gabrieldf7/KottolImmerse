import { useRef, useState } from "preact/hooks";
import type { VideoComprehensionStats } from "../../core/wordStatus";
import type { WhisperModelPreference } from "../../types/subtitle";

export type TrackSource =
  | "none"
  | "ai-cached"
  | "ai-generated"
  | "local-srt"
  | "live-captions"
  | "site-track"
  | "demo";

export interface GenerationProgress {
  stage: string;
  percent: number;
  message: string;
}

interface SubtitlePanelProps {
  cueCount: number;
  source: TrackSource;
  overlayEnabled: boolean;
  showFurigana: boolean;
  controlsVisible: boolean;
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
  comprehension: VideoComprehensionStats | null;
  syncingAnki: boolean;
  ankiSyncMessage: string | null;
  whisperModel: WhisperModelPreference;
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
}

function formatSourceLabel(source: TrackSource, cueCount: number): string {
  switch (source) {
    case "ai-cached":
    case "ai-generated":
      return `Transcribed · ${cueCount}`;
    case "local-srt":
      return `File · ${cueCount}`;
    case "live-captions":
      return `Live captions · ${cueCount}`;
    case "site-track":
      return `Site captions · ${cueCount}`;
    case "demo":
      return `Demo · ${cueCount}`;
    default:
      return "None loaded";
  }
}

export function SubtitlePanel({
  cueCount,
  source,
  overlayEnabled,
  showFurigana,
  controlsVisible,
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
  comprehension,
  syncingAnki,
  ankiSyncMessage,
  whisperModel,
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
  onSyncAnki,
  onToggleSetting,
}: SubtitlePanelProps) {
  const [open, setOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const stopHostEvents = (e: Event) => {
    e.stopPropagation();
  };

  const handleFileChange = (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) {
      onLoadSrtFile(file);
      input.value = "";
    }
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      onLoadSrtFile(file);
    }
  };

  const hasSubtitles = cueCount > 0 && source !== "none";
  const pillDimmed = !controlsVisible && !open && !generating && !sidebarOpen;

  return (
    <div
      class={`koto-panel-anchor ${pillDimmed ? "is-dimmed" : ""} ${
        sidebarOpen ? "is-sidebar-shifted" : ""
      }`}
      onClick={stopHostEvents}
      onMouseDown={stopHostEvents}
      onDblClick={stopHostEvents}
      onKeyDown={stopHostEvents}
    >
      <div class="koto-pill-row">
        {hasSubtitles && comprehension && comprehension.totalTrackable > 0 && (
          <div class="koto-comp-pill" title="Known words · lines with one new word">
            <span>{comprehension.comprehensionPercent}%</span>
            {comprehension.iPlusOneCount > 0 && (
              <span class="koto-comp-iplus1">
                {comprehension.iPlusOneCount} i+1
              </span>
            )}
          </div>
        )}

        {hasSubtitles && (
          <button
            type="button"
            class={`koto-trigger-pill ${sidebarOpen ? "is-active" : ""}`}
            onClick={onToggleSidebar}
            title="Transcript"
          >
            <span class="koto-pill-kanji">一覧</span>
          </button>
        )}

        <button
          type="button"
          class="koto-trigger-pill"
          onClick={() => setOpen((prev) => !prev)}
          title="Subtitles"
        >
          <span
            class={`koto-status-dot ${
              generating
                ? "is-working"
                : hasSubtitles
                  ? overlayEnabled
                    ? "is-ready"
                    : "is-muted"
                  : "is-idle"
            }`}
          />
          <span class="koto-pill-kanji">字幕</span>
          <span class="koto-pill-meta">
            {generating
              ? `${Math.round(progress?.percent ?? 0)}%`
              : hasSubtitles
                ? overlayEnabled
                  ? `${cueCount}`
                  : "hidden"
                : "off"}
          </span>
        </button>
      </div>

      {open && (
        <div
          class={`koto-panel ${dragging ? "is-dragging" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragging(true);
          }}
          onDragLeave={(e) => {
            e.stopPropagation();
            setDragging(false);
          }}
          onDrop={handleDrop}
        >
          <div class="koto-panel-header">
            <span class="koto-panel-title">Subtitles</span>
            <span class="koto-source-badge">
              {formatSourceLabel(source, cueCount)}
            </span>
          </div>

          {generating ? (
            <div class="koto-progress-card">
              <div class="koto-progress-row">
                <span class="koto-progress-msg">
                  {progress?.message ?? "Starting…"}
                </span>
                <span class="koto-progress-pct">
                  {Math.round(progress?.percent ?? 0)}%
                </span>
              </div>
              <div class="koto-progress-track">
                <div
                  class="koto-progress-fill"
                  style={{
                    width: `${Math.min(100, Math.max(2, progress?.percent ?? 0))}%`,
                  }}
                />
              </div>
              <button
                type="button"
                class="koto-btn koto-btn-secondary"
                onClick={onCancelGenerate}
              >
                Cancel
              </button>
            </div>
          ) : (
            <div class="koto-actions-col">
              {canGenerateAi ? (
                <>
                  <div class="koto-model-row">
                    <span class="koto-model-label">Model</span>
                    <select
                      class="koto-model-select"
                      value={whisperModel}
                      onChange={(e) =>
                        onChangeWhisperModel(
                          (e.target as HTMLSelectElement)
                            .value as WhisperModelPreference
                        )
                      }
                    >
                      <option value="auto">Auto</option>
                      <option value="large-v3">Whisper large-v3</option>
                      <option value="anime-whisper">Anime Whisper</option>
                      <option value="large-v3-turbo">Whisper large-v3 turbo</option>
                      <option value="kotoba-v2.2">Kotoba 2.2</option>
                    </select>
                  </div>

                  <button
                    type="button"
                    class="koto-btn koto-btn-primary"
                    onClick={() =>
                      onGenerate(source === "ai-cached" || source === "ai-generated")
                    }
                  >
                    {source === "ai-cached" || source === "ai-generated"
                      ? "Transcribe again"
                      : "Transcribe audio"}
                  </button>
                </>
              ) : (
                <div class="koto-site-hint">
                  {siteLabel === "Netflix"
                    ? "Turn on Japanese captions in Netflix, or drop a subtitle file here."
                    : `Turn on Japanese captions in ${siteLabel}, or drop a subtitle file here.`}
                </div>
              )}

              <button
                type="button"
                class="koto-btn koto-btn-secondary"
                onClick={() => fileInputRef.current?.click()}
              >
                Open subtitle file
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".srt,.vtt,.xml,.ttml,.dfxp,text/plain,application/xml,text/xml"
                style={{ display: "none" }}
                onChange={handleFileChange}
              />

              <button
                type="button"
                class="koto-btn koto-btn-secondary"
                disabled={syncingAnki}
                onClick={onSyncAnki}
              >
                {syncingAnki ? "Syncing…" : "Sync known words"}
              </button>
            </div>
          )}

          {hasSubtitles && !overlayEnabled && (
            <div class="koto-hidden-notice">
              <span>Subtitles are hidden</span>
              <button
                type="button"
                class="koto-hidden-notice-btn"
                onClick={() => onToggleSetting("overlayEnabled", true)}
              >
                Show
              </button>
            </div>
          )}

          {ankiSyncMessage && (
            <div class="koto-info-box">{ankiSyncMessage}</div>
          )}
          {error && <div class="koto-error-box">{error}</div>}

          <div class="koto-toggles-grid">
            <label class="koto-toggle-item">
              <span>Show subtitles</span>
              <input
                type="checkbox"
                checked={overlayEnabled}
                onChange={(e) =>
                  onToggleSetting(
                    "overlayEnabled",
                    (e.target as HTMLInputElement).checked
                  )
                }
              />
            </label>
            <label class="koto-toggle-item">
              <span>Furigana</span>
              <input
                type="checkbox"
                checked={showFurigana}
                onChange={(e) =>
                  onToggleSetting(
                    "showFurigana",
                    (e.target as HTMLInputElement).checked
                  )
                }
              />
            </label>
            <label class="koto-toggle-item">
              <span>Underline new words</span>
              <input
                type="checkbox"
                checked={highlightWordStatus}
                onChange={(e) =>
                  onToggleSetting(
                    "highlightWordStatus",
                    (e.target as HTMLInputElement).checked
                  )
                }
              />
            </label>
            <label class="koto-toggle-item">
              <span>Pause on hover</span>
              <input
                type="checkbox"
                checked={hoverToPause}
                onChange={(e) =>
                  onToggleSetting(
                    "hoverToPause",
                    (e.target as HTMLInputElement).checked
                  )
                }
              />
            </label>
            <label class="koto-toggle-item">
              <span>Pause after each line</span>
              <input
                type="checkbox"
                checked={autoPause}
                onChange={(e) =>
                  onToggleSetting(
                    "autoPause",
                    (e.target as HTMLInputElement).checked
                  )
                }
              />
            </label>
            <label class="koto-toggle-item">
              <span title="A / S / D / Space">Keyboard shortcuts</span>
              <input
                type="checkbox"
                checked={hotkeysEnabled}
                onChange={(e) =>
                  onToggleSetting(
                    "hotkeysEnabled",
                    (e.target as HTMLInputElement).checked
                  )
                }
              />
            </label>
            {siteLabel !== "YouTube" && siteLabel !== "Local" && (
              <label class="koto-toggle-item">
                <span>Hide site captions</span>
                <input
                  type="checkbox"
                  checked={hideNativeCaptions}
                  onChange={(e) =>
                    onToggleSetting(
                      "hideNativeCaptions",
                      (e.target as HTMLInputElement).checked
                    )
                  }
                />
              </label>
            )}
          </div>

          <div class="koto-offset-row">
            <span class="koto-offset-label">Sync</span>
            <div class="koto-offset-controls">
              <button
                type="button"
                class="koto-step-btn"
                onClick={() => onOffsetChange(offsetSeconds - 0.5)}
              >
                -0.5
              </button>
              <button
                type="button"
                class="koto-step-btn"
                onClick={() => onOffsetChange(offsetSeconds - 0.1)}
              >
                -0.1
              </button>
              <button
                type="button"
                class="koto-offset-readout"
                onClick={() => onOffsetChange(0)}
                title="Reset"
              >
                {offsetSeconds >= 0 ? "+" : ""}
                {offsetSeconds.toFixed(1)}s
              </button>
              <button
                type="button"
                class="koto-step-btn"
                onClick={() => onOffsetChange(offsetSeconds + 0.1)}
              >
                +0.1
              </button>
              <button
                type="button"
                class="koto-step-btn"
                onClick={() => onOffsetChange(offsetSeconds + 0.5)}
              >
                +0.5
              </button>
            </div>
          </div>

          <div class="koto-offset-row">
            <span class="koto-offset-label">Audio padding</span>
            <div class="koto-offset-controls">
              <button
                type="button"
                class="koto-step-btn"
                onClick={() => onAudioPadChange(Math.max(0, audioPadMs - 100))}
              >
                -100
              </button>
              <button
                type="button"
                class="koto-offset-readout"
                onClick={() => onAudioPadChange(500)}
                title="Reset to 500 ms"
              >
                ±{audioPadMs}ms
              </button>
              <button
                type="button"
                class="koto-step-btn"
                onClick={() => onAudioPadChange(Math.min(3000, audioPadMs + 100))}
              >
                +100
              </button>
            </div>
          </div>

          <div class="koto-footer-row">
            <button
              type="button"
              class="koto-link-btn"
              disabled={!hasSubtitles}
              onClick={onDownloadSrt}
            >
              Export .srt
            </button>
            <button
              type="button"
              class="koto-link-btn"
              disabled={!hasSubtitles}
              onClick={onClearSubtitles}
            >
              Clear
            </button>
            <button
              type="button"
              class="koto-link-btn"
              onClick={onToggleDemo}
            >
              {source === "demo" ? "Exit Demo" : "Demo"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
