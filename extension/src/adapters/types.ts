import type { SubtitleCue } from "../types/subtitle";

export type SupportedWebSite =
  | "netflix"
  | "crunchyroll"
  | "primevideo"
  | "disneyplus"
  | "bilibili"
  | "niconico"
  | "twitch"
  | "vimeo"
  | "abema"
  | "tver"
  | "generic";

export type MediaSource =
  | { kind: "youtube"; youtubeUrl: string }
  | {
      kind: "web";
      site: SupportedWebSite;
      pageUrl: string;
      supportsBackendAi: boolean;
      title?: string;
    }
  | { kind: "local"; filePath?: string; fileName: string };

export interface LiveCaptionSample {
  text: string;
  start: number;
  end: number;
}

export interface AdapterMountContext {
  mediaId: string;
  video: HTMLVideoElement;
  mountTarget: HTMLElement;
  controlsVisible: boolean;
  source: MediaSource;
  initialCues?: SubtitleCue[];
}

export interface VideoAdapterCallbacks {
  onReady: (context: AdapterMountContext) => void;
  onControlsChange: (visible: boolean) => void;
  onCleanup: () => void;
  onMountTargetChange?: (mountTarget: HTMLElement) => void;
  onLiveCue?: (cue: LiveCaptionSample) => void;
  onLiveCueClear?: (timestamp: number) => void;
  onTextTrackCues?: (cues: SubtitleCue[], label?: string) => void;
}

export interface VideoAdapter {
  mount(callbacks: VideoAdapterCallbacks): void;
  destroy(): void;
  rescan?(): void;
  setHideNativeCaptions?(hide: boolean): void;
  seekTo?(seconds: number): boolean;
  getCurrentTime?(): number | null;
}
