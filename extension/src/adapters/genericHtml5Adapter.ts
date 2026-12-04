import type { SubtitleCue } from "../types/subtitle";
import type {
  SupportedWebSite,
  VideoAdapter,
  VideoAdapterCallbacks,
} from "./types";

const SITE_CONTAINER_SELECTORS = [
  "#vilos",
  '[data-testid="vilos-player"]',
  ".bpx-player-video-area",
  ".bpx-player-container",
  ".MainVideoPlayer",
  ".video-player__container",
  ".vp-video-wrapper",
  ".webPlayerSDKContainer",
  ".atvwebplayersdk-overlays-container",
  ".btm-media-overlays-container",
  ".com-vod-VODScreen-container",
  ".video-js",
  ".plyr",
];

const NICO_PATH_RE = /^\/(?:watch\/)?((?:sm|nm|so)\d+)(?:\/|$)/;
const BILI_PATH_RE = /^\/video\/((?:BV[a-zA-Z0-9]{10,16}|av\d+))(?:\/|$)/;
const VIMEO_PATH_RE = /^\/(?:video\/)?(\d{5,15})(?:\/|$)/;
const TWITCH_VOD_RE = /^\/videos\/(\d{5,15})(?:\/|$)/;

function fnv1aHex(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

const VOLATILE_QUERY_PARAMS = new Set([
  "t",
  "time_continue",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
]);

function stableUrlKey(parsed: URL, host: string): string {
  const params = new URLSearchParams(parsed.search);
  for (const k of Array.from(params.keys())) {
    if (VOLATILE_QUERY_PARAMS.has(k.toLowerCase())) {
      params.delete(k);
    }
  }
  const q = params.toString();
  return `${host}${parsed.pathname}${q ? `?${q}` : ""}${parsed.hash}`;
}

export function classifyWebSite(urlStr: string): {
  site: SupportedWebSite;
  mediaId: string;
  supportsBackendAi: boolean;
} {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return {
      site: "generic",
      mediaId: `web_generic_${fnv1aHex(urlStr)}`,
      supportsBackendAi: false,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname;
  const stableKey = stableUrlKey(parsed, host);

  if (host.endsWith("crunchyroll.com")) {
    return {
      site: "crunchyroll",
      mediaId: `cr_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host.endsWith("primevideo.com") || host.endsWith("amazon.co.jp")) {
    return {
      site: "primevideo",
      mediaId: `prime_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host.endsWith("disneyplus.com")) {
    return {
      site: "disneyplus",
      mediaId: `disney_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host.endsWith("abema.tv")) {
    return {
      site: "abema",
      mediaId: `abema_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host.endsWith("tver.jp")) {
    return {
      site: "tver",
      mediaId: `tver_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host === "nicovideo.jp" || host === "sp.nicovideo.jp" || host === "nico.ms") {
    const m = NICO_PATH_RE.exec(path);
    if (m) {
      return {
        site: "niconico",
        mediaId: `nico_${m[1]}`,
        supportsBackendAi: true,
      };
    }
    return {
      site: "niconico",
      mediaId: `nico_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host === "bilibili.com" || host === "m.bilibili.com") {
    const m = BILI_PATH_RE.exec(path);
    if (m) {
      const pRaw = parsed.searchParams.get("p");
      const pNum = pRaw && /^\d+$/.test(pRaw) ? Number.parseInt(pRaw, 10) : 1;
      const suffix = pNum > 1 && pNum <= 9999 ? `_p${pNum}` : "";
      return {
        site: "bilibili",
        mediaId: `bili_${m[1]}${suffix}`,
        supportsBackendAi: true,
      };
    }
    return {
      site: "bilibili",
      mediaId: `bili_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const m = VIMEO_PATH_RE.exec(path);
    if (m) {
      return {
        site: "vimeo",
        mediaId: `vimeo_${m[1]}`,
        supportsBackendAi: true,
      };
    }
    return {
      site: "vimeo",
      mediaId: `vimeo_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }
  if (host === "twitch.tv" || host === "m.twitch.tv") {
    const m = TWITCH_VOD_RE.exec(path);
    if (m) {
      return {
        site: "twitch",
        mediaId: `twitch_${m[1]}`,
        supportsBackendAi: true,
      };
    }
    return {
      site: "twitch",
      mediaId: `twitch_${fnv1aHex(stableKey)}`,
      supportsBackendAi: false,
    };
  }

  return {
    site: "generic",
    mediaId: `web_${fnv1aHex(stableKey)}`,
    supportsBackendAi: false,
  };
}

function collectVideosDeep(root: Document | ShadowRoot): HTMLVideoElement[] {
  const results: HTMLVideoElement[] = [];
  const stack: Array<Document | ShadowRoot | Element> = [root];

  while (stack.length > 0) {
    const node = stack.pop()!;
    const videos = node.querySelectorAll("video");
    for (const v of Array.from(videos)) {
      results.push(v);
    }
    const all = node.querySelectorAll("*");
    for (const el of Array.from(all)) {
      if (el.shadowRoot && el.id !== "kotoimmerse-shadow-host") {
        stack.push(el.shadowRoot);
      }
    }
  }
  return results;
}

function findPrimaryVideo(): HTMLVideoElement | null {
  const candidates = collectVideosDeep(document);
  let best: HTMLVideoElement | null = null;
  let bestScore = -1;

  for (const video of candidates) {
    const rect = video.getBoundingClientRect();
    if (rect.width < 260 || rect.height < 150) continue;

    const style = window.getComputedStyle(video);
    if (style.display === "none" || style.visibility === "hidden") continue;

    const area = rect.width * rect.height;
    const playingBonus = !video.paused && !video.ended ? 1_000_000 : 0;
    const srcBonus = video.currentSrc || video.src ? 100_000 : 0;
    const score = area + playingBonus + srcBonus;
    if (score > bestScore) {
      bestScore = score;
      best = video;
    }
  }
  return best;
}

function cleanCueHtmlText(raw: string): string {
  return raw
    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, "")
    .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lrm;|&rlm;/gi, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function isJapaneseTrack(track: TextTrack): boolean {
  const lang = (track.language || "").toLowerCase();
  const label = (track.label || "").toLowerCase();
  return (
    lang.startsWith("ja") ||
    lang === "jpn" ||
    label.includes("japanese") ||
    label.includes("日本語") ||
    label.includes("日本")
  );
}

export class GenericHtml5VideoAdapter implements VideoAdapter {
  private callbacks: VideoAdapterCallbacks | null = null;
  private domObserver: MutationObserver | null = null;
  private currentVideo: HTMLVideoElement | null = null;
  private currentContainer: HTMLElement | null = null;
  private mutatedPositionContainer: HTMLElement | null = null;
  private previousInlinePosition = "";
  private currentMediaId: string | null = null;
  private currentUrl = "";
  private boundTrack: TextTrack | null = null;
  private hideNativeCaptions = false;
  private lastLiveText = "";
  private controlsVisible = true;
  private idleTimer: number | null = null;
  private syncTimer: number | null = null;
  private urlWatchTimer: number | null = null;
  private lastUrlHref = "";
  private destroyed = false;

  private readonly handleRouteOrFullscreen = () => {
    this.scheduleSync(50);
  };

  private readonly handleMouseActivity = () => {
    if (!this.callbacks || !this.currentVideo) return;
    if (!this.controlsVisible) {
      this.controlsVisible = true;
      this.callbacks.onControlsChange(true);
    }
    this.resetIdleTimer();
  };

  private readonly handleMouseLeave = () => {
    if (!this.callbacks || !this.currentVideo) return;
    this.clearIdleTimer();
    if (this.controlsVisible) {
      this.controlsVisible = false;
      this.callbacks.onControlsChange(false);
    }
  };

  private readonly handleTracksChanged = () => {
    this.bindBestTextTrack();
  };

  private readonly handleCueChange = () => {
    if (!this.boundTrack || !this.currentVideo || !this.callbacks) return;
    const active = this.boundTrack.activeCues;
    if (!active || active.length === 0) {
      if (this.lastLiveText) {
        this.lastLiveText = "";
        this.callbacks.onLiveCueClear?.(this.currentVideo.currentTime);
      }
      return;
    }

    const texts: string[] = [];
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;

    for (const cue of Array.from(active)) {
      const vttCue = cue as VTTCue;
      const text = cleanCueHtmlText(String(vttCue.text ?? ""));
      if (text) texts.push(text);
      if (typeof cue.startTime === "number") {
        minStart = Math.min(minStart, cue.startTime);
      }
      if (typeof cue.endTime === "number") {
        maxEnd = Math.max(maxEnd, cue.endTime);
      }
    }

    const joined = texts.join("\n").trim();
    if (!joined || joined === this.lastLiveText) return;
    this.lastLiveText = joined;

    const now = this.currentVideo.currentTime;
    const start = Number.isFinite(minStart) ? minStart : now;
    const end = maxEnd > start ? maxEnd : start + 4.0;
    this.callbacks.onLiveCue?.({ text: joined, start, end });
  };

  mount(callbacks: VideoAdapterCallbacks): void {
    this.callbacks = callbacks;
    this.destroyed = false;
    this.lastUrlHref = window.location.href;

    window.addEventListener("popstate", this.handleRouteOrFullscreen);
    window.addEventListener("hashchange", this.handleRouteOrFullscreen);
    document.addEventListener("fullscreenchange", this.handleRouteOrFullscreen);

    this.domObserver = new MutationObserver(() => {
      this.scheduleSync(250);
    });
    this.domObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    this.urlWatchTimer = window.setInterval(() => {
      const hrefChanged = window.location.href !== this.lastUrlHref;
      const detachedHost =
        this.currentContainer !== null &&
        !this.currentContainer.querySelector("#kotoimmerse-shadow-host");
      if (hrefChanged || detachedHost) {
        this.lastUrlHref = window.location.href;
        this.syncPlayerState();
      }
    }, 1000);

    this.syncPlayerState();
  }

  destroy(): void {
    this.destroyed = true;
    window.removeEventListener("popstate", this.handleRouteOrFullscreen);
    window.removeEventListener("hashchange", this.handleRouteOrFullscreen);
    document.removeEventListener("fullscreenchange", this.handleRouteOrFullscreen);

    if (this.syncTimer !== null) {
      window.clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.urlWatchTimer !== null) {
      window.clearInterval(this.urlWatchTimer);
      this.urlWatchTimer = null;
    }

    this.domObserver?.disconnect();
    this.domObserver = null;

    this.teardownCurrentMount();
    this.callbacks = null;
  }

  rescan(): void {
    this.syncPlayerState();
  }

  setHideNativeCaptions(hide: boolean): void {
    this.hideNativeCaptions = hide;
    if (this.boundTrack) {
      try {
        this.boundTrack.mode = hide ? "hidden" : "showing";
      } catch {
        // Ignore read-only track mode errors
      }
    }
  }

  private scheduleSync(delayMs: number): void {
    if (this.destroyed || this.syncTimer !== null) return;
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.syncPlayerState();
    }, delayMs);
  }

  private resolveMountContainer(video: HTMLVideoElement): HTMLElement | null {
    const root = typeof video.getRootNode === "function" ? video.getRootNode() : null;
    const shadowHost =
      root &&
      typeof ShadowRoot !== "undefined" &&
      root instanceof ShadowRoot &&
      root.host instanceof HTMLElement
        ? root.host
        : null;

    const fsEl = document.fullscreenElement;
    if (fsEl instanceof HTMLElement) {
      if (fsEl.contains(video) || (shadowHost && (fsEl === shadowHost || fsEl.contains(shadowHost)))) {
        const fsRect = fsEl.getBoundingClientRect();
        if (fsRect.width >= 120 && fsRect.height >= 80) {
          return fsEl;
        }
      }
    }

    const vRect = video.getBoundingClientRect();
    const isValidContainerBox = (el: HTMLElement): boolean => {
      const cRect = el.getBoundingClientRect();
      if (cRect.width < 120 || cRect.height < 80) return false;
      if (
        vRect.height >= 150 &&
        cRect.height > Math.max(vRect.height * 1.45, 220)
      ) {
        return false;
      }
      return true;
    };

    for (const selector of SITE_CONTAINER_SELECTORS) {
      const candidate =
        video.closest<HTMLElement>(selector) ??
        shadowHost?.closest<HTMLElement>(selector) ??
        null;
      if (candidate && isValidContainerBox(candidate)) {
        return candidate;
      }
    }

    const directParent = video.parentElement ?? shadowHost;
    if (!directParent) return null;

    // Prefer a positioned ancestor closely matching the video box so Shadow DOM sits over the player
    let current: HTMLElement | null = directParent;
    let firstHealthy: HTMLElement | null = isValidContainerBox(directParent)
      ? directParent
      : null;

    for (let depth = 0; depth < 4 && current; depth++) {
      const cRect = current.getBoundingClientRect();
      const healthy =
        cRect.width >= 120 &&
        cRect.height >= 80 &&
        (vRect.height < 150 ||
          cRect.height <= Math.max(vRect.height * 1.45, 220));
      if (healthy) {
        if (!firstHealthy) firstHealthy = current;
        if (window.getComputedStyle(current).position !== "static") {
          return current;
        }
      }
      current =
        current.parentElement ??
        (typeof current.getRootNode === "function" &&
        current.getRootNode() instanceof ShadowRoot &&
        (current.getRootNode() as ShadowRoot).host instanceof HTMLElement
          ? ((current.getRootNode() as ShadowRoot).host as HTMLElement)
          : null);
    }

    return firstHealthy ?? directParent;
  }

  private syncPlayerState(): void {
    if (this.destroyed || !this.callbacks) return;

    this.lastUrlHref = window.location.href;
    const video = findPrimaryVideo();
    if (!video) {
      if (this.currentVideo) {
        this.teardownCurrentMount();
      }
      return;
    }

    const container = this.resolveMountContainer(video);
    if (!container) return;

    const pageUrl = window.location.href;
    const { site, mediaId, supportsBackendAi } = classifyWebSite(pageUrl);

    if (
      this.currentVideo === video &&
      this.currentMediaId === mediaId &&
      this.currentUrl === pageUrl
    ) {
      const detachedHost = !container.querySelector("#kotoimmerse-shadow-host");
      if (this.currentContainer !== container || detachedHost) {
        if (this.currentContainer !== container) {
          this.currentContainer?.removeEventListener("mousemove", this.handleMouseActivity);
          this.currentContainer?.removeEventListener("mouseleave", this.handleMouseLeave);
          if (this.mutatedPositionContainer) {
            this.mutatedPositionContainer.style.position = this.previousInlinePosition;
            this.mutatedPositionContainer = null;
            this.previousInlinePosition = "";
          }
          if (window.getComputedStyle(container).position === "static") {
            this.mutatedPositionContainer = container;
            this.previousInlinePosition = container.style.position;
            container.style.position = "relative";
          }
          this.currentContainer = container;
          container.addEventListener("mousemove", this.handleMouseActivity);
          container.addEventListener("mouseleave", this.handleMouseLeave);
        }
        this.callbacks.onMountTargetChange?.(container);
      }
      return;
    }

    this.teardownCurrentMount();

    this.currentVideo = video;
    this.currentContainer = container;
    this.currentMediaId = mediaId;
    this.currentUrl = pageUrl;
    this.controlsVisible = true;
    this.lastLiveText = "";

    if (window.getComputedStyle(container).position === "static") {
      this.mutatedPositionContainer = container;
      this.previousInlinePosition = container.style.position;
      container.style.position = "relative";
    }

    container.addEventListener("mousemove", this.handleMouseActivity);
    container.addEventListener("mouseleave", this.handleMouseLeave);
    video.addEventListener("loadedmetadata", this.handleRouteOrFullscreen);
    this.resetIdleTimer();

    if (video.textTracks) {
      video.textTracks.addEventListener("addtrack", this.handleTracksChanged);
      video.textTracks.addEventListener("change", this.handleTracksChanged);
    }

    this.callbacks.onReady({
      mediaId,
      video,
      mountTarget: container,
      controlsVisible: true,
      source: {
        kind: "web",
        site,
        pageUrl,
        supportsBackendAi,
        title: document.title || undefined,
      },
    });

    this.bindBestTextTrack();
  }

  private bindBestTextTrack(): void {
    if (!this.currentVideo || !this.currentVideo.textTracks) return;

    const tracks = Array.from(this.currentVideo.textTracks).filter(
      (t) => t.kind === "subtitles" || t.kind === "captions"
    );
    if (tracks.length === 0) return;

    const chosen =
      tracks.find((t) => isJapaneseTrack(t) && t.mode !== "disabled") ??
      tracks.find((t) => isJapaneseTrack(t)) ??
      tracks.find((t) => t.mode === "showing") ??
      null;

    if (!chosen || chosen === this.boundTrack) return;

    this.unbindTextTrack();
    this.boundTrack = chosen;

    if (chosen.mode === "disabled") {
      try {
        chosen.mode = this.hideNativeCaptions ? "hidden" : "showing";
      } catch {
        // Ignore
      }
    } else if (this.hideNativeCaptions) {
      try {
        chosen.mode = "hidden";
      } catch {
        // Ignore
      }
    }

    chosen.addEventListener("cuechange", this.handleCueChange);
    this.handleCueChange();

    // If the full track cue list is already loaded in memory, import it directly
    if (chosen.cues && chosen.cues.length >= 5 && this.callbacks?.onTextTrackCues) {
      const imported: SubtitleCue[] = [];
      for (const rawCue of Array.from(chosen.cues)) {
        const vtt = rawCue as VTTCue;
        const text = cleanCueHtmlText(String(vtt.text ?? ""));
        if (!text) continue;
        imported.push({
          id: `track-${imported.length + 1}`,
          start: Math.max(0, rawCue.startTime),
          end: Math.max(rawCue.startTime + 0.2, rawCue.endTime),
          text,
        });
      }
      if (imported.length >= 5) {
        this.callbacks.onTextTrackCues(imported, chosen.label || chosen.language);
      }
    }
  }

  private unbindTextTrack(): void {
    if (this.boundTrack) {
      this.boundTrack.removeEventListener("cuechange", this.handleCueChange);
      this.boundTrack = null;
    }
  }

  private teardownCurrentMount(): void {
    this.clearIdleTimer();
    this.unbindTextTrack();
    this.lastLiveText = "";

    if (this.currentVideo) {
      this.currentVideo.removeEventListener(
        "loadedmetadata",
        this.handleRouteOrFullscreen
      );
      if (this.currentVideo.textTracks) {
        this.currentVideo.textTracks.removeEventListener(
          "addtrack",
          this.handleTracksChanged
        );
        this.currentVideo.textTracks.removeEventListener(
          "change",
          this.handleTracksChanged
        );
      }
    }

    if (this.currentContainer) {
      this.currentContainer.removeEventListener(
        "mousemove",
        this.handleMouseActivity
      );
      this.currentContainer.removeEventListener(
        "mouseleave",
        this.handleMouseLeave
      );
    }

    if (this.mutatedPositionContainer) {
      this.mutatedPositionContainer.style.position = this.previousInlinePosition;
      this.mutatedPositionContainer = null;
      this.previousInlinePosition = "";
    }

    const hadMount =
      this.currentVideo !== null ||
      this.currentContainer !== null ||
      this.currentMediaId !== null;

    this.currentVideo = null;
    this.currentContainer = null;
    this.currentMediaId = null;
    this.currentUrl = "";

    if (hadMount) {
      this.callbacks?.onCleanup();
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = window.setTimeout(() => {
      if (this.currentVideo && this.controlsVisible) {
        this.controlsVisible = false;
        this.callbacks?.onControlsChange(false);
      }
    }, 2500);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
