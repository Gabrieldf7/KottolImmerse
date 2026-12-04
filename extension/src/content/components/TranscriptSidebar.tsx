import { useEffect, useRef, useState } from "preact/hooks";
import type { VideoComprehensionStats } from "../../core/wordStatus";
import type { SubtitleCue } from "../../types/subtitle";

interface TranscriptSidebarProps {
  open: boolean;
  cues: SubtitleCue[];
  activeCueId: string | null;
  comprehension: VideoComprehensionStats | null;
  onSeekCue: (cueId: string) => void;
  onClose: () => void;
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function TranscriptSidebar({
  open,
  cues,
  activeCueId,
  comprehension,
  onSeekCue,
  onClose,
}: TranscriptSidebarProps) {
  const [query, setQuery] = useState("");
  const [onlyIPlusOne, setOnlyIPlusOne] = useState(false);
  const activeItemRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open && !query && !onlyIPlusOne && activeItemRef.current) {
      activeItemRef.current.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    }
  }, [open, activeCueId, query, onlyIPlusOne]);

  if (!open) {
    return null;
  }

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = cues.filter((c) => {
    if (onlyIPlusOne && !comprehension?.iPlusOneCueIds.has(c.id)) {
      return false;
    }
    if (normalizedQuery && !c.text.toLowerCase().includes(normalizedQuery)) {
      return false;
    }
    return true;
  });

  const stopHostEvents = (e: Event) => {
    e.stopPropagation();
  };

  return (
    <aside
      class="koto-sidebar"
      onClick={stopHostEvents}
      onMouseDown={stopHostEvents}
      onDblClick={stopHostEvents}
      onKeyDown={stopHostEvents}
      onWheel={stopHostEvents}
    >
      <div class="koto-sidebar-header">
        <span class="koto-sidebar-title">
          Transcript<span class="koto-sidebar-count">{cues.length}</span>
        </span>
        <button
          type="button"
          class="koto-popup-close"
          onClick={onClose}
          title="Close transcript"
        >
          ×
        </button>
      </div>

      {comprehension && comprehension.totalTrackable > 0 && (
        <div class="koto-sidebar-stats">
          <span>
            <strong class="koto-stat-pct">
              {comprehension.comprehensionPercent}%
            </strong>{" "}
            known · {comprehension.iPlusOneCount} i+1 lines
          </span>
          <button
            type="button"
            class={`koto-filter-pill ${onlyIPlusOne ? "is-active" : ""}`}
            onClick={() => setOnlyIPlusOne((v) => !v)}
          >
            i+1
          </button>
        </div>
      )}

      <div class="koto-sidebar-search-wrap">
        <input
          type="text"
          class="koto-sidebar-search"
          placeholder="Search"
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />
      </div>

      <div class="koto-sidebar-list">
        {filtered.length === 0 ? (
          <div class="koto-sidebar-empty">
            {cues.length === 0
              ? "No subtitles yet"
              : onlyIPlusOne
                ? "No i+1 lines"
                : "Nothing matches"}
          </div>
        ) : (
          filtered.map((cue) => {
            const isActive = cue.id === activeCueId;
            const isIPlusOne = comprehension?.iPlusOneCueIds.has(cue.id) ?? false;
            return (
              <button
                key={cue.id}
                ref={isActive ? activeItemRef : undefined}
                type="button"
                class={`koto-sidebar-row ${isActive ? "is-active" : ""}`}
                onClick={() => onSeekCue(cue.id)}
              >
                <span class="koto-sidebar-time">{formatClock(cue.start)}</span>
                <span class="koto-sidebar-text" lang="ja">
                  {cue.text}
                </span>
                {isIPlusOne && <span class="koto-row-iplus1">i+1</span>}
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
