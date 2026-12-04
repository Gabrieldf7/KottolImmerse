import type { AiCardFields } from "../../core/aiCardFields";
import { getTokenWordStatus } from "../../core/wordStatus";
import type { TextMiningTarget } from "../../core/textMiner";
import type {
  DictionaryLookupResponse,
  WordStatus,
  WordStatusRecord,
} from "../../types/subtitle";
import { TokenPopup } from "../components/TokenPopup";

export interface ScanRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScanPopupState {
  key: string;
  target: TextMiningTarget;
  prevSentences: string[];
  nextSentences: string[];
  anchorRect: ScanRect;
  highlightRects: ScanRect[];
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

export interface TextScanPopupProps {
  popup: ScanPopupState | null;
  wordStatusMap: Map<string, WordStatusRecord>;
  onSetWordStatus: (lemma: string, status: WordStatus) => void;
  onMineToken: () => void;
  onExplainToken: () => void;
  onGenerateAi: () => void;
  onClose: () => void;
}

export function TextScanPopup({
  popup,
  wordStatusMap,
  onSetWordStatus,
  onMineToken,
  onExplainToken,
  onGenerateAi,
  onClose,
}: TextScanPopupProps) {
  if (!popup) return null;
  return (
    <>
      {popup.highlightRects.map((r, i) => (
        <div
          key={i}
          class="koto-scan-highlight"
          style={{
            left: `${r.x}px`,
            top: `${r.y}px`,
            width: `${r.width}px`,
            height: `${r.height}px`,
          }}
        />
      ))}
      <TokenPopup
        token={popup.target.token}
        tokenStatus={getTokenWordStatus(popup.target.token, wordStatusMap)}
        anchorRect={popup.anchorRect}
        stageWidth={popup.stageWidth}
        stageHeight={popup.stageHeight}
        loading={popup.loading}
        lookup={popup.lookup}
        mining={popup.mining}
        mineSuccess={popup.mineSuccess}
        mineError={popup.mineError}
        explaining={popup.explaining}
        explanation={popup.explanation}
        explainError={popup.explainError}
        aiGenerating={popup.aiGenerating}
        aiFields={popup.aiFields}
        aiError={popup.aiError}
        onSetWordStatus={onSetWordStatus}
        onMineToken={onMineToken}
        onExplainToken={onExplainToken}
        onGenerateAi={onGenerateAi}
        onClose={onClose}
      />
    </>
  );
}
