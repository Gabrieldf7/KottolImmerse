import { useEffect, useRef, useState } from "preact/hooks";
import { LocalVideoAdapter } from "../../adapters/localVideoAdapter";
import { ImmersionSession } from "../../content/immersionSession";
import { parseSubtitleFileContent } from "../../core/ttmlParser";
import type { SubtitleCue } from "../../types/subtitle";

const VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|m4v|avi|ogv)$/i;
const SUBTITLE_EXT_RE = /\.(srt|vtt|xml|ttml|dfxp)$/i;

function isVideoFile(file: File): boolean {
  return file.type.startsWith("video/") || VIDEO_EXT_RE.test(file.name);
}

function isSubtitleFile(file: File): boolean {
  return SUBTITLE_EXT_RE.test(file.name);
}

function hashFileMeta(file: File): string {
  const raw = `${file.name}|${file.size}|${file.lastModified}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `local_${(h >>> 0).toString(16)}`;
}

export function PlayerApp() {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const srtInputRef = useRef<HTMLInputElement>(null);

  const adapterRef = useRef<LocalVideoAdapter | null>(null);
  const sessionRef = useRef<ImmersionSession | null>(null);
  const objectUrlRef = useRef<string | null>(null);

  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [localPath, setLocalPath] = useState<string>("");
  const [dragging, setDragging] = useState<boolean>(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [pendingSrt, setPendingSrt] = useState<File | null>(null);

  useEffect(() => {
    const adapter = new LocalVideoAdapter();
    const session = new ImmersionSession(adapter);
    adapterRef.current = adapter;
    sessionRef.current = session;
    void session.start();

    return () => {
      session.destroy();
      adapterRef.current = null;
      sessionRef.current = null;
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const adapter = adapterRef.current;
    const videoEl = videoRef.current;
    const stageEl = stageRef.current;
    if (!adapter || !videoEl || !stageEl || !videoFile || !videoUrl) {
      return;
    }

    let cancelled = false;
    void (async () => {
      let initialCues: SubtitleCue[] | undefined;
      if (pendingSrt) {
        try {
          const text = await pendingSrt.text();
          const parsed = parseSubtitleFileContent(text);
          if (parsed.length > 0) {
            initialCues = parsed;
          }
        } catch {
          // Ignore unreadable pending SRT
        }
        if (!cancelled) {
          setPendingSrt(null);
        }
      }

      if (cancelled) return;
      adapter.bindMedia({
        mediaId: hashFileMeta(videoFile),
        video: videoEl,
        mountTarget: stageEl,
        source: {
          kind: "local",
          fileName: videoFile.name,
          filePath: localPath.trim() || undefined,
        },
        initialCues,
      });
    })();

    return () => {
      cancelled = true;
      adapter.unbindMedia();
    };
  }, [videoFile, videoUrl]);

  const loadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;

    const files = Array.from(fileList);
    const nextVideo = files.find(isVideoFile) ?? null;
    const nextSrt = files.find(isSubtitleFile) ?? null;

    if (nextVideo) {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      const url = URL.createObjectURL(nextVideo);
      objectUrlRef.current = url;
      setMediaError(null);
      setLocalPath("");
      setPendingSrt(nextSrt);
      setVideoFile(nextVideo);
      setVideoUrl(url);
      return;
    }

    if (nextSrt) {
      if (videoFile && sessionRef.current) {
        await sessionRef.current.loadExternalSrtFile(nextSrt);
      } else {
        setPendingSrt(nextSrt);
      }
    }
  };

  const handleLocalPathInput = (value: string) => {
    setLocalPath(value);
    sessionRef.current?.updateLocalFilePath(value);
  };

  const handleToggleFullscreen = () => {
    const stage = stageRef.current;
    if (!stage) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void stage.requestFullscreen();
    }
  };

  return (
    <div
      class="w-screen h-screen bg-[#0f0f11] text-[#ececee] flex flex-col select-none"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void loadFiles(e.dataTransfer?.files ?? null);
      }}
    >
      <header class="h-12 px-4 bg-[#0f0f11] border-b border-white/[0.07] flex items-center justify-between gap-3 shrink-0">
        <div class="flex items-center gap-3 min-w-0">
          <span class="text-[14px] font-semibold tracking-tight text-white">
            KotoImmerse
          </span>
          {videoFile && (
            <span class="text-[12px] text-[#8d8d94] truncate max-w-[280px]">
              {videoFile.name}
            </span>
          )}
        </div>

        <div class="flex items-center gap-2">
          {videoFile && (
            <input
              type="text"
              value={localPath}
              onInput={(e) =>
                handleLocalPathInput((e.target as HTMLInputElement).value)
              }
              placeholder="File path on disk (optional)"
              title="Full path, e.g. D:\Anime\ep01.mkv. Enables transcription and exact audio clips."
              class="k-input w-[260px]"
            />
          )}

          <button
            type="button"
            onClick={() => videoInputRef.current?.click()}
            class="k-btn"
          >
            Open video
          </button>

          <button
            type="button"
            onClick={() => srtInputRef.current?.click()}
            class="k-btn"
          >
            Subtitles
          </button>

          {videoFile && (
            <button
              type="button"
              onClick={handleToggleFullscreen}
              class="k-btn"
            >
              Fullscreen
            </button>
          )}
        </div>

        <input
          ref={videoInputRef}
          type="file"
          accept="video/*,.mkv,.mp4,.webm,.mov,.m4v,.srt,.vtt,.xml,.ttml,.dfxp"
          multiple
          style={{ display: "none" }}
          onChange={(e) => {
            const input = e.target as HTMLInputElement;
            void loadFiles(input.files);
            input.value = "";
          }}
        />
        <input
          ref={srtInputRef}
          type="file"
          accept=".srt,.vtt,.xml,.ttml,.dfxp,text/plain,application/xml,text/xml"
          style={{ display: "none" }}
          onChange={(e) => {
            const input = e.target as HTMLInputElement;
            void loadFiles(input.files);
            input.value = "";
          }}
        />
      </header>

      <main class="flex-1 relative flex items-center justify-center overflow-hidden bg-black">
        {!videoUrl ? (
          <div
            class={`w-full max-w-[480px] mx-6 px-10 py-12 rounded-2xl border border-dashed flex flex-col items-center text-center gap-3 transition-colors ${
              dragging
                ? "border-white/40 bg-white/[0.04]"
                : "border-white/[0.12] bg-transparent"
            }`}
          >
            <div class="text-[17px] font-medium text-white">
              Drop a video and its subtitles
            </div>
            <p class="text-[12.5px] text-[#8d8d94] m-0">
              MP4, MKV, WebM · SRT, VTT
            </p>
            {pendingSrt && (
              <p class="text-[12px] text-[#8d8d94] m-0">
                Subtitles ready: <span class="text-[#ececee]">{pendingSrt.name}</span>
              </p>
            )}
            <div class="flex gap-2 pt-3">
              <button
                type="button"
                onClick={() => videoInputRef.current?.click()}
                class="k-btn is-primary"
              >
                Choose video
              </button>
              <button
                type="button"
                onClick={() => srtInputRef.current?.click()}
                class="k-btn"
              >
                Choose subtitles
              </button>
            </div>
          </div>
        ) : (
          <div
            ref={stageRef}
            id="koto-local-player-stage"
            class="relative w-full h-full flex items-center justify-center bg-black"
          >
            <video
              ref={videoRef}
              src={videoUrl}
              controls
              autoplay
              onDblClick={(e) => {
                e.preventDefault();
                handleToggleFullscreen();
              }}
              class="w-full h-full object-contain outline-none"
              onError={() =>
                setMediaError(
                  "This browser can't play the file's codec (often HEVC or AC3 in MKVs). Remux it to H.264/AAC MP4."
                )
              }
            />
            {mediaError && (
              <div class="absolute top-4 left-1/2 -translate-x-1/2 max-w-[420px] px-4 py-2 rounded-full bg-[#141416]/95 text-[#f2b8bc] text-[12px] z-50 shadow-[0_10px_30px_rgba(0,0,0,0.45)]">
                {mediaError}
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
