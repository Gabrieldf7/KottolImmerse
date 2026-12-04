import type { AiCardFields } from "../../core/aiCardFields";
import type {
  DictionaryLookupResponse,
  SubtitleToken,
  WordStatus,
} from "../../types/subtitle";
import { PitchAccentGraph } from "./PitchAccentGraph";

interface TokenPopupProps {
  token: SubtitleToken;
  tokenStatus: WordStatus | null;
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
  onSetWordStatus: (lemma: string, status: WordStatus) => void;
  onMineToken: () => void;
  onExplainToken: () => void;
  onGenerateAi: () => void;
  onClose: () => void;
}

const STATUS_OPTIONS: Array<{ value: WordStatus; label: string }> = [
  { value: "unknown", label: "Unknown" },
  { value: "learning", label: "Learning" },
  { value: "known", label: "Known" },
  { value: "ignored", label: "Ignore" },
];

export function TokenPopup({
  token,
  tokenStatus,
  anchorRect,
  stageWidth,
  stageHeight,
  loading,
  lookup,
  mining,
  mineSuccess,
  mineError,
  explaining,
  explanation,
  explainError,
  aiGenerating,
  aiFields,
  aiError,
  onSetWordStatus,
  onMineToken,
  onExplainToken,
  onGenerateAi,
  onClose,
}: TokenPopupProps) {
  const popupWidth = 356;
  const popupEstimatedHeight = 350;

  const centeredLeft = anchorRect.x + anchorRect.width / 2 - popupWidth / 2;
  const clampedLeft = Math.max(
    12,
    Math.min(centeredLeft, Math.max(12, stageWidth - popupWidth - 12))
  );

  const aboveBottom = stageHeight - anchorRect.y + 10;
  const fitsAbove = anchorRect.y >= popupEstimatedHeight + 16;

  const positionStyle = fitsAbove
    ? { left: `${clampedLeft}px`, bottom: `${aboveBottom}px` }
    : {
        left: `${clampedLeft}px`,
        top: `${Math.min(anchorRect.y + anchorRect.height + 10, stageHeight - 180)}px`,
      };

  const stopHostEvents = (e: Event) => {
    e.stopPropagation();
  };

  const primaryEntry = lookup?.entries?.[0] ?? null;
  const headword =
    primaryEntry?.kanji?.[0] ||
    primaryEntry?.kana?.[0] ||
    token.lemma ||
    token.surface;
  const reading =
    lookup?.reading ||
    primaryEntry?.kana?.[0] ||
    token.lemma_reading ||
    token.reading;
  const pitch =
    lookup?.pitch && lookup.pitch.length > 0 ? lookup.pitch : token.pitch;
  const freq = lookup?.frequency ?? token.frequency;
  const targetLemma = token.lemma || token.surface;

  return (
    <div
      class="koto-popup"
      style={positionStyle}
      onClick={stopHostEvents}
      onMouseDown={stopHostEvents}
      onDblClick={stopHostEvents}
      onKeyDown={stopHostEvents}
      onWheel={stopHostEvents}
    >
      <div class="koto-popup-header">
        <div class="koto-popup-headword-block">
          <div class="koto-popup-word-row">
            <span class="koto-popup-word" lang="ja">
              {headword}
            </span>
            {reading && reading !== headword && (
              <span class="koto-popup-reading" lang="ja">
                {reading}
              </span>
            )}
          </div>
          <div class="koto-popup-meta-row">
            {token.pos && <span class="koto-meta-chip">{token.pos}</span>}
            {freq !== null && (
              <span class="koto-meta-chip is-freq" title="JPDB frequency rank">#{freq}</span>
            )}
            {primaryEntry?.common && (
              <span class="koto-meta-chip is-common">Common</span>
            )}
          </div>
        </div>
        <button
          type="button"
          class="koto-popup-close"
          onClick={onClose}
          title="Close (Esc)"
        >
          ×
        </button>
      </div>

      {tokenStatus !== null && (
        <div class="koto-status-bar">
          {STATUS_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              class={`koto-status-btn is-${opt.value} ${
                tokenStatus === opt.value ? "is-active" : ""
              }`}
              onClick={() => onSetWordStatus(targetLemma, opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      <div class="koto-mine-actions">
        <button
          type="button"
          class="koto-mine-btn is-primary"
          disabled={mining}
          onClick={onMineToken}
        >
          {mining ? "Adding…" : mineSuccess ? "Added" : "Add to Anki"}
        </button>
        <button
          type="button"
          class="koto-mine-btn is-secondary"
          disabled={explaining}
          onClick={onExplainToken}
        >
          {explaining ? "Explaining…" : "Explain"}
        </button>
        <button
          type="button"
          class="koto-mine-btn is-secondary"
          disabled={aiGenerating}
          onClick={onGenerateAi}
          title="Generate an AI example sentence, translation and notes to use on the card"
        >
          {aiGenerating ? "Generating…" : aiFields ? "New example" : "AI example"}
        </button>
      </div>

      {mineSuccess && <div class="koto-info-box">{mineSuccess}</div>}
      {mineError && <div class="koto-error-box">{mineError}</div>}
      {explainError && <div class="koto-error-box">{explainError}</div>}
      {aiError && <div class="koto-error-box">{aiError}</div>}

      {aiFields && (
        <div class="koto-explain-box koto-ai-box">
          <div class="koto-ai-label">AI example · used on the card</div>
          <div lang="ja">{aiFields.sentence}</div>
          {aiFields.translation && (
            <div class="koto-ai-translation">{aiFields.translation}</div>
          )}
        </div>
      )}

      {explanation && (
        <div class="koto-explain-box">{explanation}</div>
      )}

      {reading && pitch.length > 0 && (
        <PitchAccentGraph reading={reading} pitch={pitch} />
      )}

      <div class="koto-popup-body">
        {loading ? (
          <div class="koto-popup-empty">Looking up…</div>
        ) : lookup && lookup.entries.length > 0 ? (
          <div class="koto-entry-list">
            {lookup.entries.slice(0, 3).map((entry) => (
              <div key={entry.id} class="koto-entry-block">
                {lookup.entries.length > 1 && entry.id !== primaryEntry?.id && (
                  <div class="koto-alt-head" lang="ja">
                    {entry.kanji[0] ?? entry.kana[0]}
                    {entry.kana[0] && entry.kanji[0] ? ` (${entry.kana[0]})` : ""}
                  </div>
                )}
                <ol class="koto-sense-list">
                  {entry.senses.slice(0, 5).map((sense, sIdx) => (
                    <li key={sIdx} class="koto-sense-item">
                      {sense.pos.length > 0 && (
                        <span class="koto-sense-pos">
                          [{sense.pos.slice(0, 2).join(", ")}]{" "}
                        </span>
                      )}
                      <span>{sense.glosses.join("; ")}</span>
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </div>
        ) : (
          <div class="koto-popup-empty">
            No dictionary entry.
          </div>
        )}
      </div>
    </div>
  );
}
