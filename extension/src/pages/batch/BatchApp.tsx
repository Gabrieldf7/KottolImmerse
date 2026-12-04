import { useEffect, useRef, useState } from "preact/hooks";
import { invokeAnkiViaWorker } from "../../core/ankiClient";
import { checkBackendHealthViaWorker } from "../../core/backendClient";
import {
  mineBatchWord,
  parseBatchWords,
  type BatchStep,
  type BatchWordResult,
} from "../../core/batchMiner";
import {
  DEFAULT_SETTINGS,
  normalizeExtensionSettings,
  type ExtensionSettings,
} from "../../types/subtitle";

type ItemStatus = "pending" | "working" | BatchWordResult["status"];

interface BatchItem {
  id: number;
  word: string;
  status: ItemStatus;
  detail: string;
}

const STEP_LABELS: Record<BatchStep, string> = {
  tokenizing: "Analyzing…",
  checking: "Checking Anki…",
  dictionary: "Looking up…",
  ai: "Generating sentence…",
  card: "Adding card + audio…",
};

const STATUS_CLASS: Record<ItemStatus, string> = {
  pending: "k-faint",
  working: "k-muted",
  added: "text-[color:var(--k-ok)]",
  skipped: "text-[color:var(--k-warn)]",
  failed: "text-[color:var(--k-err)]",
};

function loadSettings(): Promise<ExtensionSettings> {
  return new Promise((resolve) => {
    chrome.storage.local.get("settings", (stored) => {
      resolve(
        normalizeExtensionSettings(
          (stored.settings ?? null) as Partial<ExtensionSettings> | null
        ).settings
      );
    });
  });
}

function resultDetail(res: BatchWordResult): string {
  if (res.status === "added") return res.warning ? `Added · ${res.warning}` : "Added";
  return res.status === "skipped" ? res.reason : res.error;
}

export function BatchApp() {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [text, setText] = useState("");
  const [items, setItems] = useState<BatchItem[]>([]);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const stopRef = useRef(false);

  useEffect(() => {
    void loadSettings().then(setSettings);
  }, []);

  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  const patch = (id: number, next: Partial<BatchItem>) =>
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...next } : it)));

  const processItems = async (queue: BatchItem[]) => {
    if (queue.length === 0) return;
    stopRef.current = false;
    setStopping(false);
    setRunning(true);
    setPreflightError(null);
    try {
      const current = await loadSettings();
      setSettings(current);
      const [anki, backend] = await Promise.all([
        invokeAnkiViaWorker<number>("version", {}, current.ankiConnectUrl),
        checkBackendHealthViaWorker(current.backendUrl),
      ]);
      if (!anki.ok || !backend.connected) {
        setPreflightError(
          [
            !anki.ok && `Anki: ${anki.error}`,
            !backend.connected && `Backend: ${backend.error}`,
          ]
            .filter(Boolean)
            .join(" · ")
        );
        return;
      }
      for (const item of queue) {
        if (stopRef.current) break;
        patch(item.id, { status: "working", detail: STEP_LABELS.tokenizing });
        const res = await mineBatchWord({
          settings: current,
          word: item.word,
          onStep: (step) => patch(item.id, { detail: STEP_LABELS[step] }),
        });
        patch(item.id, { status: res.status, detail: resultDetail(res) });
      }
    } finally {
      setRunning(false);
      setStopping(false);
    }
  };

  const words = parseBatchWords(text);
  const remaining = items.filter((it) => it.status === "pending" || it.status === "failed");
  const counts = {
    added: items.filter((it) => it.status === "added").length,
    skipped: items.filter((it) => it.status === "skipped").length,
    failed: items.filter((it) => it.status === "failed").length,
  };
  const doneCount = counts.added + counts.skipped + counts.failed;

  const handleStart = () => {
    const list: BatchItem[] = words.map((word, id) => ({
      id,
      word,
      status: "pending",
      detail: "Waiting",
    }));
    setItems(list);
    void processItems(list);
  };

  return (
    <div class="max-w-[720px] mx-auto px-6 py-8 flex flex-col gap-4">
      <header class="flex flex-col gap-1">
        <h1 class="m-0 text-[18px] font-semibold tracking-tight text-white">
          Batch add words
        </h1>
        <p class="k-sub">
          Each word becomes its own card: AI example sentence, translation and
          notes, dictionary definition, word audio and sentence audio (TTS of
          the generated sentence). Words already in Anki are skipped.
        </p>
        <p class="k-sub">
          <span class="text-white">{settings.anki.deckName}</span> ·{" "}
          {settings.anki.noteType} · change these under Cards in the toolbar
          popup
        </p>
      </header>

      <textarea
        class="k-input k-batch-input w-full h-48"
        placeholder={"猫\n食べる\n一生懸命"}
        value={text}
        disabled={running}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
      />

      <div class="flex items-center justify-between gap-3">
        <span class="k-muted text-[12px] k-num">
          {words.length} word{words.length === 1 ? "" : "s"} · one per line
          (commas, 、 and spaces also split)
        </span>
        <div class="flex gap-2">
          {running ? (
            <button
              type="button"
              class="k-btn"
              disabled={stopping}
              onClick={() => {
                stopRef.current = true;
                setStopping(true);
              }}
            >
              {stopping ? "Stopping after current word…" : "Stop"}
            </button>
          ) : (
            <>
              {remaining.length > 0 && (
                <button
                  type="button"
                  class="k-btn"
                  onClick={() => void processItems(remaining)}
                >
                  Retry {remaining.length} remaining
                </button>
              )}
              <button
                type="button"
                class="k-btn is-primary"
                disabled={words.length === 0}
                onClick={handleStart}
              >
                Add {words.length || ""} word{words.length === 1 ? "" : "s"}
              </button>
            </>
          )}
        </div>
      </div>

      {preflightError && <p class="k-error">{preflightError}</p>}

      {items.length > 0 && (
        <section class="k-section">
          <div class="k-heading">
            <span class="k-num">
              {doneCount}/{items.length} · {counts.added} added · {counts.skipped}{" "}
              skipped · {counts.failed} failed
            </span>
          </div>
          <ul class="m-0 p-0 list-none flex flex-col">
            {items.map((it) => (
              <li
                key={it.id}
                class="flex items-baseline justify-between gap-4 py-1.5"
                style={{ borderTop: "1px solid var(--k-line)" }}
              >
                <span class="font-jp text-[15px] text-white shrink-0">{it.word}</span>
                <span class={`text-[12px] text-right break-words ${STATUS_CLASS[it.status]}`}>
                  {it.detail}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
