import type { VideoAdapter, VideoAdapterCallbacks } from "./types";

const HOST_ID = "kotoimmerse-shadow-host";
const VIDEO_SELECTOR = "video.html5-main-video, video";

export function parseYouTubeVideoId(
  pathname: string,
  search: string
): string | null {
  if (pathname === "/watch") {
    const v = new URLSearchParams(search).get("v");
    return v && v.trim() ? v.trim() : null;
  }
  const match = /^\/(?:shorts|live|embed)\/([a-zA-Z0-9_-]{6,})/.exec(pathname);
  return match ? match[1] : null;
}

function isUsablePlayerElement(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.closest("ytd-miniplayer") || el.classList.contains("ytp-miniplayer")) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width >= 160 && rect.height >= 90;
}

export class YouTubeAdapter implements VideoAdapter {
  private callbacks: VideoAdapterCallbacks | null = null;
  private domObserver: MutationObserver | null = null;
  private controlsObserver: MutationObserver | null = null;
  private currentVideo: HTMLVideoElement | null = null;
  private currentPlayer: HTMLElement | null = null;
  private currentMountTarget: HTMLElement | null = null;
  private currentMediaId: string | null = null;
  private lastControlsVisible = true;
  private syncTimer: number | null = null;
  private urlWatchTimer: number | null = null;
  private lastUrlHref = "";
  private destroyed = false;

  private readonly handleNavigate = () => {
    this.scheduleSync(50);
  };

  mount(callbacks: VideoAdapterCallbacks): void {
    this.callbacks = callbacks;
    this.destroyed = false;
    this.lastUrlHref = window.location.href;

    window.addEventListener("yt-navigate-finish", this.handleNavigate);
    window.addEventListener("popstate", this.handleNavigate);
    document.addEventListener("fullscreenchange", this.handleNavigate);

    this.domObserver = new MutationObserver(() => {
      this.scheduleSync(100);
    });
    this.domObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    this.urlWatchTimer = window.setInterval(() => {
      const hrefChanged = window.location.href !== this.lastUrlHref;
      const detachedHost =
        this.currentMountTarget !== null &&
        !this.currentMountTarget.querySelector(`#${HOST_ID}`);
      if (hrefChanged || detachedHost) {
        this.lastUrlHref = window.location.href;
        this.syncPlayerState();
      }
    }, 1000);

    this.syncPlayerState();
  }

  destroy(): void {
    this.destroyed = true;
    window.removeEventListener("yt-navigate-finish", this.handleNavigate);
    window.removeEventListener("popstate", this.handleNavigate);
    document.removeEventListener("fullscreenchange", this.handleNavigate);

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

  private scheduleSync(delayMs = 100): void {
    if (this.destroyed || this.syncTimer !== null) return;
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.syncPlayerState();
    }, delayMs);
  }

  private getWatchVideoId(): string | null {
    return parseYouTubeVideoId(window.location.pathname, window.location.search);
  }

  private resolvePlayerAndVideo(): {
    player: HTMLElement | null;
    video: HTMLVideoElement | null;
  } {
    const isShorts = window.location.pathname.startsWith("/shorts/");
    const candidates: HTMLElement[] = [];

    if (isShorts) {
      const activeShorts = document.querySelector<HTMLElement>(
        "ytd-reel-video-renderer[is-active] #shorts-player"
      );
      if (activeShorts) candidates.push(activeShorts);
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("#shorts-player"))) {
        candidates.push(el);
      }
    } else {
      const flexyPlayer = document.querySelector<HTMLElement>(
        "ytd-watch-flexy #movie_player"
      );
      if (flexyPlayer) candidates.push(flexyPlayer);
      const mainPlayer = document.querySelector<HTMLElement>("#movie_player");
      if (mainPlayer) candidates.push(mainPlayer);
    }

    for (const el of Array.from(
      document.querySelectorAll<HTMLElement>(".html5-video-player")
    )) {
      candidates.push(el);
    }

    const seen = new Set<HTMLElement>();
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (!isUsablePlayerElement(candidate)) continue;
      const video =
        candidate.querySelector<HTMLVideoElement>("video.html5-main-video") ??
        candidate.querySelector<HTMLVideoElement>(VIDEO_SELECTOR);
      if (video && video.isConnected) {
        return { player: candidate, video };
      }
    }

    const fallbackPlayer =
      document.querySelector<HTMLElement>("ytd-watch-flexy #movie_player") ??
      document.querySelector<HTMLElement>("#movie_player");
    const fallbackVideo =
      fallbackPlayer?.querySelector<HTMLVideoElement>("video.html5-main-video") ??
      fallbackPlayer?.querySelector<HTMLVideoElement>(VIDEO_SELECTOR) ??
      null;
    return { player: fallbackPlayer, video: fallbackVideo };
  }

  private resolveMountTarget(
    player: HTMLElement,
    video: HTMLVideoElement
  ): HTMLElement {
    const fsEl = document.fullscreenElement;
    if (
      fsEl instanceof HTMLElement &&
      fsEl.contains(video) &&
      !fsEl.contains(player)
    ) {
      return fsEl;
    }
    return player;
  }

  private syncPlayerState(): void {
    if (this.destroyed || !this.callbacks) return;

    this.lastUrlHref = window.location.href;
    const mediaId = this.getWatchVideoId();
    if (!mediaId) {
      if (this.currentVideo || this.currentMediaId) {
        this.teardownCurrentMount();
      }
      return;
    }

    const { player, video } = this.resolvePlayerAndVideo();

    if (!player || !video) {
      if (this.currentVideo) {
        this.teardownCurrentMount();
      }
      return;
    }

    const mountTarget = this.resolveMountTarget(player, video);

    if (
      this.currentVideo === video &&
      this.currentPlayer === player &&
      this.currentMediaId === mediaId
    ) {
      const missingHost = !mountTarget.querySelector(`#${HOST_ID}`);
      if (this.currentMountTarget !== mountTarget || missingHost) {
        this.currentMountTarget = mountTarget;
        this.callbacks.onMountTargetChange?.(mountTarget);
      }
      return;
    }

    this.teardownCurrentMount();

    this.currentPlayer = player;
    this.currentMountTarget = mountTarget;
    this.currentVideo = video;
    this.currentMediaId = mediaId;
    this.lastControlsVisible = !player.classList.contains("ytp-autohide");

    this.controlsObserver = new MutationObserver(() => {
      if (!this.currentPlayer || !this.callbacks) return;
      const visible = !this.currentPlayer.classList.contains("ytp-autohide");
      if (visible !== this.lastControlsVisible) {
        this.lastControlsVisible = visible;
        this.callbacks.onControlsChange(visible);
      }
    });
    this.controlsObserver.observe(player, {
      attributes: true,
      attributeFilter: ["class"],
    });

    this.callbacks.onReady({
      mediaId,
      video,
      mountTarget,
      controlsVisible: this.lastControlsVisible,
      source: {
        kind: "youtube",
        youtubeUrl: `https://www.youtube.com/watch?v=${mediaId}`,
      },
    });
  }

  private teardownCurrentMount(): void {
    this.controlsObserver?.disconnect();
    this.controlsObserver = null;

    const hadMount =
      this.currentVideo !== null ||
      this.currentPlayer !== null ||
      this.currentMountTarget !== null ||
      this.currentMediaId !== null;

    this.currentVideo = null;
    this.currentPlayer = null;
    this.currentMountTarget = null;
    this.currentMediaId = null;

    if (hadMount) {
      this.callbacks?.onCleanup();
    }
  }
}
