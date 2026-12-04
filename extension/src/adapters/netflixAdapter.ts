import { parseNetflixTimedText } from "../core/ttmlParser";
import type { SubtitleCue } from "../types/subtitle";
import type { VideoAdapter, VideoAdapterCallbacks } from "./types";

const NETFLIX_HIDE_STYLE_ID = "kotoimmerse-hide-netflix-captions";
const WATCH_PATH_RE = /^\/watch\/(\d+)/;
const MAIN_SOURCE = "kotoimmerse-netflix-main";
const ISOLATED_SOURCE = "kotoimmerse-netflix-isolated";
const JA_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff]/;

interface CadmiumTimeSync {
  watchId: string;
  currentTimeSec: number;
  videoTimeSec: number;
  timelineOffset: number;
  receivedAtMs: number;
  isAd: boolean;
  paused: boolean;
  playbackRate: number;
}

function getCueSpan(cues: SubtitleCue[]): { minStart: number; maxEnd: number } {
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (const cue of cues) {
    if (cue.start < minStart) minStart = cue.start;
    if (cue.end > maxEnd) maxEnd = cue.end;
  }
  return {
    minStart: Number.isFinite(minStart) ? minStart : 0,
    maxEnd,
  };
}

function isDisjointExtensionSegment(
  existing: SubtitleCue[],
  incoming: SubtitleCue[]
): boolean {
  if (existing.length === 0 || incoming.length === 0) return false;
  const cur = getCueSpan(existing);
  const inc = getCueSpan(incoming);
  const extendsWindow = inc.maxEnd > cur.maxEnd + 15 || inc.minStart < cur.minStart - 15;
  if (!extendsWindow) return false;

  const overlapStart = Math.max(cur.minStart, inc.minStart);
  const overlapEnd = Math.min(cur.maxEnd, inc.maxEnd);
  const overlapDur = Math.max(0, overlapEnd - overlapStart);
  const incSpan = Math.max(0.1, inc.maxEnd - inc.minStart);
  return overlapDur / incSpan < 0.5;
}

function mergeSubtitleCueChunks(
  existing: SubtitleCue[],
  incoming: SubtitleCue[]
): SubtitleCue[] {
  const combined = [...existing, ...incoming].sort(
    (a, b) => a.start - b.start || a.end - b.end
  );
  const deduped: SubtitleCue[] = [];
  for (const cue of combined) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      Math.abs(prev.start - cue.start) <= 0.08 &&
      Math.abs(prev.end - cue.end) <= 0.08
    ) {
      const existingLines = prev.text.split("\n");
      for (const line of cue.text.split("\n")) {
        if (!existingLines.includes(line)) {
          existingLines.push(line);
        }
      }
      prev.text = existingLines.join("\n");
      prev.end = Math.max(prev.end, cue.end);
    } else {
      deduped.push({ ...cue });
    }
  }
  return deduped.map((cue, idx) => ({
    ...cue,
    id: `ttml-${idx + 1}`,
  }));
}

function extractElementTextWithoutRuby(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  for (const node of Array.from(clone.querySelectorAll("rt, rp"))) {
    node.remove();
  }
  return (clone instanceof HTMLElement ? clone.innerText : clone.textContent) || clone.textContent || "";
}

function extractNetflixCaptionText(container: Element): string {
  const lines: string[] = [];
  const blocks = container.querySelectorAll<HTMLElement>(
    ".player-timedtext-text-container"
  );
  if (blocks.length > 0) {
    for (const block of Array.from(blocks)) {
      const text = extractElementTextWithoutRuby(block).trim();
      if (text) lines.push(text);
    }
    return lines.join("\n").replace(/\n{2,}/g, "\n").trim();
  }
  return extractElementTextWithoutRuby(container).trim();
}

export class NetflixAdapter implements VideoAdapter {
  private callbacks: VideoAdapterCallbacks | null = null;
  private domObserver: MutationObserver | null = null;
  private captionObserver: MutationObserver | null = null;
  private observedCaptionHost: Element | null = null;
  private currentVideo: HTMLVideoElement | null = null;
  private currentContainer: HTMLElement | null = null;
  private currentMediaId: string | null = null;
  private lastWatchId: string | null = null;
  private lastCaptionText = "";
  private loadedTrackScore = 0;
  private loadedCues: SubtitleCue[] = [];
  private loadedMovieIdMatched = false;
  private lastLoadedSignature = "";
  private cadmiumTimeSync: CadmiumTimeSync | null = null;
  private lockedSegmentOffset = 0;
  private pendingOffsetSample: { offset: number; count: number } | null = null;
  private wasAdPlaying = false;
  private hideNativeCaptions = false;
  private controlsVisible = true;
  private idleTimer: number | null = null;
  private syncTimer: number | null = null;
  private urlWatchTimer: number | null = null;
  private retrySubTimers: number[] = [];
  private destroyed = false;

  private readonly handleRouteOrFullscreen = () => {
    this.scheduleSync(50);
  };

  private readonly handleWindowMessage = (event: MessageEvent) => {
    if (
      this.destroyed ||
      !this.callbacks ||
      event.source !== window ||
      event.origin !== window.location.origin ||
      !event.data ||
      typeof event.data !== "object"
    ) {
      return;
    }

    const data = event.data as Record<string, unknown>;
    if (data.source !== MAIN_SOURCE) {
      return;
    }

    const watchId = this.getWatchVideoId();
    if (!watchId) return;

    if (data.type === "time-sync") {
      if (data.watchId !== undefined && String(data.watchId) !== watchId) {
        return;
      }
      if (
        data.movieId !== null &&
        data.movieId !== undefined &&
        String(data.movieId) !== watchId
      ) {
        return;
      }
      const currentTimeSec = Number(data.currentTimeSec);
      const videoTimeSec = Number(data.videoTimeSec);
      const timelineOffset = Number(data.timelineOffset);
      if (!Number.isFinite(currentTimeSec) || currentTimeSec < 0) return;

      const isAd = Boolean(data.isAd);
      const safeOffset = Number.isFinite(timelineOffset) ? timelineOffset : 0;

      if (!isAd && Number.isFinite(timelineOffset)) {
        if (Math.abs(safeOffset) < 1.5) {
          if (this.lockedSegmentOffset !== 0 && Math.abs(safeOffset) < 1.0) {
            if (this.wasAdPlaying) {
              this.lockedSegmentOffset = 0;
              this.pendingOffsetSample = null;
            } else if (
              this.pendingOffsetSample &&
              Math.abs(this.pendingOffsetSample.offset) < 1.0
            ) {
              this.pendingOffsetSample.count += 1;
              if (this.pendingOffsetSample.count >= 2) {
                this.lockedSegmentOffset = 0;
                this.pendingOffsetSample = null;
              }
            } else {
              this.pendingOffsetSample = { offset: safeOffset, count: 1 };
            }
          } else if (this.lockedSegmentOffset === 0) {
            this.pendingOffsetSample = null;
          }
        } else if (Math.abs(safeOffset - this.lockedSegmentOffset) >= 1.5) {
          const isMacroJump =
            this.wasAdPlaying ||
            Math.abs(safeOffset - this.lockedSegmentOffset) >= 10;
          if (isMacroJump) {
            this.lockedSegmentOffset = Math.round(safeOffset * 100) / 100;
            this.pendingOffsetSample = null;
          } else if (
            this.pendingOffsetSample &&
            Math.abs(this.pendingOffsetSample.offset - safeOffset) < 1.0
          ) {
            this.pendingOffsetSample.count += 1;
            if (this.pendingOffsetSample.count >= 2) {
              this.lockedSegmentOffset =
                Math.round(
                  ((this.pendingOffsetSample.offset + safeOffset) / 2) * 100
                ) / 100;
              this.pendingOffsetSample = null;
            }
          } else {
            this.pendingOffsetSample = { offset: safeOffset, count: 1 };
          }
        } else {
          this.pendingOffsetSample = null;
        }
      }

      this.wasAdPlaying = isAd;
      this.cadmiumTimeSync = {
        watchId,
        currentTimeSec,
        videoTimeSec: Number.isFinite(videoTimeSec) ? videoTimeSec : 0,
        timelineOffset: safeOffset,
        receivedAtMs: performance.now(),
        isAd,
        paused: Boolean(data.paused),
        playbackRate:
          Number.isFinite(Number(data.playbackRate)) && Number(data.playbackRate) > 0
            ? Number(data.playbackRate)
            : 1,
      };
      return;
    }

    if (data.type !== "timedtext") {
      return;
    }

    const hasExplicitMovieId =
      data.movieId !== null && data.movieId !== undefined;
    if (hasExplicitMovieId && String(data.movieId) !== watchId) {
      return;
    }
    const isExplicitWatchMovie =
      hasExplicitMovieId && String(data.movieId) === watchId;

    const rawBody = typeof data.body === "string" ? data.body : "";
    if (!rawBody) return;

    const parsed = parseNetflixTimedText(rawBody);
    if (parsed.cues.length === 0) return;

    const declaredLang = String(data.lang ?? parsed.lang ?? "").toLowerCase();
    const hasJaChars = parsed.cues.some((c) => JA_CHAR_RE.test(c.text));
    if (!declaredLang.startsWith("ja") && !hasJaChars) {
      return;
    }

    const isForced = Boolean(
      data.isForced || parsed.isForced || parsed.cues.length < 5
    );
    const score = isForced
      ? 10 + parsed.cues.length
      : 1000 + Math.min(parsed.cues.length, 5000);

    const first = parsed.cues[0];
    const last = parsed.cues[parsed.cues.length - 1];
    const signature = `${parsed.cues.length}:${first?.start ?? 0}:${last?.end ?? 0}:${first?.text ?? ""}`;
    if (signature === this.lastLoadedSignature) {
      return;
    }

    // First track or upgrading from forced stub -> full track
    if (
      this.loadedTrackScore === 0 ||
      (this.loadedTrackScore < 1000 && score >= 1000) ||
      (this.loadedTrackScore < 1000 && score > this.loadedTrackScore)
    ) {
      this.loadedTrackScore = score;
      this.loadedCues = parsed.cues;
      this.loadedMovieIdMatched = isExplicitWatchMovie;
      this.lastLoadedSignature = signature;
      if (score >= 1000) {
        this.clearRetrySubTimers();
      }
      this.callbacks.onTextTrackCues?.(parsed.cues, "Netflix Japanese");
      return;
    }

    // Never let a forced stub overwrite or pollute a full track
    if (score < 1000) {
      return;
    }

    // Both incoming and loaded are full non-forced Japanese tracks:
    const disjointSegment = isDisjointExtensionSegment(
      this.loadedCues,
      parsed.cues
    );

    if (disjointSegment) {
      const merged = mergeSubtitleCueChunks(this.loadedCues, parsed.cues);
      if (merged.length > this.loadedCues.length) {
        this.loadedCues = merged;
        this.loadedTrackScore = 1000 + Math.min(merged.length, 5000);
        this.loadedMovieIdMatched =
          this.loadedMovieIdMatched || isExplicitWatchMovie;
        this.lastLoadedSignature = signature;
        this.clearRetrySubTimers();
        this.callbacks.onTextTrackCues?.(merged, "Netflix Japanese");
      }
      return;
    }

    // Ignore untagged (movieId: null) full payloads when a full track is already loaded,
    // so next-episode prefetches or overlapping caches cannot rewind/overwrite the episode.
    if (!isExplicitWatchMovie) {
      return;
    }

    // Genuine track switch on the same explicit watch movieId (e.g. standard -> SDH/CC)
    const incomingSpan = getCueSpan(parsed.cues);
    const curSpan = getCueSpan(this.loadedCues);
    const fullEpisodeAlreadyLoaded =
      this.loadedCues.length >= 20 && curSpan.maxEnd >= 180;
    const coversEpisode = fullEpisodeAlreadyLoaded
      ? parsed.cues.length >= this.loadedCues.length + 15 &&
        incomingSpan.maxEnd >= curSpan.maxEnd * 0.85
      : score > this.loadedTrackScore ||
        incomingSpan.maxEnd >= curSpan.maxEnd * 0.7;
    if (coversEpisode) {
      this.loadedTrackScore = score;
      this.loadedCues = parsed.cues;
      this.loadedMovieIdMatched = true;
      this.lastLoadedSignature = signature;
      this.clearRetrySubTimers();
      this.callbacks.onTextTrackCues?.(parsed.cues, "Netflix Japanese");
    }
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

  mount(callbacks: VideoAdapterCallbacks): void {
    this.callbacks = callbacks;
    this.destroyed = false;
    this.lastWatchId = this.getWatchVideoId();

    window.addEventListener("popstate", this.handleRouteOrFullscreen);
    window.addEventListener("message", this.handleWindowMessage);
    document.addEventListener("fullscreenchange", this.handleRouteOrFullscreen);

    this.domObserver = new MutationObserver(() => {
      this.scheduleSync(150);
    });
    this.domObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    this.urlWatchTimer = window.setInterval(() => {
      const nextWatchId = this.getWatchVideoId();
      if (nextWatchId !== this.lastWatchId) {
        this.lastWatchId = nextWatchId;
        this.scheduleSync(50);
      }
    }, 1000);

    this.syncPlayerState();
  }

  destroy(): void {
    this.destroyed = true;
    window.removeEventListener("popstate", this.handleRouteOrFullscreen);
    window.removeEventListener("message", this.handleWindowMessage);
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
    this.applyHideNativeStyle(false);
    this.callbacks = null;
  }

  rescan(): void {
    this.syncPlayerState();
  }

  setHideNativeCaptions(hide: boolean): void {
    this.hideNativeCaptions = hide;
    this.applyHideNativeStyle(hide && this.currentVideo !== null);
  }

  seekTo(seconds: number): boolean {
    if (!Number.isFinite(seconds)) return false;
    try {
      window.postMessage(
        {
          source: ISOLATED_SOURCE,
          type: "seek",
          timeSeconds: Math.max(0, seconds),
        },
        window.location.origin
      );
      return true;
    } catch {
      return false;
    }
  }

  getCurrentTime(): number | null {
    if (!this.currentVideo) return null;
    const rawVideoTime = Number.isFinite(this.currentVideo.currentTime)
      ? this.currentVideo.currentTime
      : 0;

    const sync = this.cadmiumTimeSync;
    const watchId = this.getWatchVideoId();
    if (sync && (!watchId || sync.watchId === watchId)) {
      const ageMs = performance.now() - sync.receivedAtMs;
      const validWhilePaused =
        sync.paused &&
        this.currentVideo.paused &&
        Math.abs(rawVideoTime - sync.videoTimeSec) < 0.25;
      if (validWhilePaused || ageMs <= 3000) {
        if (sync.isAd) {
          return null;
        }
        if (Math.abs(rawVideoTime - sync.videoTimeSec) < 2.5) {
          return Math.max(0, rawVideoTime + this.lockedSegmentOffset);
        }
        if (!sync.paused && !this.currentVideo.paused) {
          return Math.max(
            0,
            sync.currentTimeSec + (ageMs / 1000) * sync.playbackRate
          );
        }
        return Math.max(0, sync.currentTimeSec);
      }
    }

    return Math.max(0, rawVideoTime + this.lockedSegmentOffset);
  }

  private scheduleSync(delayMs = 150): void {
    if (this.destroyed || this.syncTimer !== null) return;
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.syncPlayerState();
    }, delayMs);
  }

  private clearRetrySubTimers(): void {
    for (const id of this.retrySubTimers) {
      window.clearTimeout(id);
    }
    this.retrySubTimers = [];
  }

  private requestMainWorldSubs(watchId: string): void {
    if (this.destroyed) return;
    try {
      window.postMessage(
        {
          source: ISOLATED_SOURCE,
          type: "request-subs",
          watchId,
        },
        window.location.origin
      );
    } catch {
      // Ignore postMessage failure
    }
  }

  private getWatchVideoId(): string | null {
    const match = WATCH_PATH_RE.exec(window.location.pathname);
    return match ? match[1] : null;
  }

  private isContainerSized(el: HTMLElement): boolean {
    if (typeof el.getBoundingClientRect !== "function") return true;
    const rect = el.getBoundingClientRect();
    return rect.width >= 120 && rect.height >= 80;
  }

  private resolveMountContainer(video: HTMLVideoElement): HTMLElement | null {
    const fsEl = document.fullscreenElement;
    if (fsEl instanceof HTMLElement && fsEl.contains(video)) {
      if (this.isContainerSized(fsEl)) {
        return fsEl;
      }
    }

    const candidates = [
      video.closest<HTMLElement>(".watch-video--player-view"),
      video.closest<HTMLElement>(".watch-video"),
      document.querySelector<HTMLElement>(".watch-video--player-view"),
      document.querySelector<HTMLElement>(".watch-video"),
      video.parentElement,
    ];

    for (const candidate of candidates) {
      if (candidate && this.isContainerSized(candidate)) {
        return candidate;
      }
    }

    let walk = video.parentElement;
    while (walk) {
      if (this.isContainerSized(walk)) {
        return walk;
      }
      walk = walk.parentElement;
    }

    return candidates.find(Boolean) ?? document.body ?? null;
  }

  private syncPlayerState(): void {
    if (this.destroyed || !this.callbacks) return;

    const watchId = this.getWatchVideoId();
    this.lastWatchId = watchId;
    if (!watchId) {
      if (this.currentVideo || this.currentMediaId) {
        this.teardownCurrentMount();
      }
      return;
    }

    const mediaId = `netflix_${watchId}`;
    const video = document.querySelector<HTMLVideoElement>(
      ".watch-video video, video"
    );
    const container = video ? this.resolveMountContainer(video) : null;

    if (!video || !container) {
      if (this.currentVideo) {
        this.teardownCurrentMount();
      }
      return;
    }

    if (this.currentVideo === video && this.currentMediaId === mediaId) {
      const detachedHost = !container.querySelector("#kotoimmerse-shadow-host");
      if (this.currentContainer !== container || detachedHost) {
        if (this.currentContainer !== container) {
          this.currentContainer?.removeEventListener("mousemove", this.handleMouseActivity);
          this.currentContainer?.removeEventListener("mouseleave", this.handleMouseLeave);
          this.currentContainer = container;
          container.addEventListener("mousemove", this.handleMouseActivity);
          container.addEventListener("mouseleave", this.handleMouseLeave);
        }
        this.callbacks.onMountTargetChange?.(container);
      }
      this.ensureCaptionObserver(container);
      return;
    }

    this.teardownCurrentMount();

    this.currentVideo = video;
    this.currentContainer = container;
    this.currentMediaId = mediaId;
    this.controlsVisible = true;
    this.lastCaptionText = "";

    container.addEventListener("mousemove", this.handleMouseActivity);
    container.addEventListener("mouseleave", this.handleMouseLeave);
    this.resetIdleTimer();
    this.ensureCaptionObserver(container);
    this.applyHideNativeStyle(this.hideNativeCaptions);

    this.callbacks.onReady({
      mediaId,
      video,
      mountTarget: container,
      controlsVisible: true,
      source: {
        kind: "web",
        site: "netflix",
        pageUrl: window.location.href,
        supportsBackendAi: false,
        title: document.title || undefined,
      },
    });

    this.requestMainWorldSubs(watchId);
    for (const delay of [700, 2200]) {
      const timerId = window.setTimeout(() => {
        if (!this.destroyed && this.loadedTrackScore < 1000 && this.getWatchVideoId() === watchId) {
          this.requestMainWorldSubs(watchId);
        }
      }, delay);
      this.retrySubTimers.push(timerId);
    }
  }

  private ensureCaptionObserver(container: HTMLElement): void {
    const captionHost =
      container.querySelector(".player-timedtext") ??
      document.querySelector(".player-timedtext");
    if (!captionHost || captionHost === this.observedCaptionHost) return;

    this.captionObserver?.disconnect();
    this.observedCaptionHost = captionHost;
    this.captionObserver = new MutationObserver(() => {
      this.readCurrentCaption();
    });
    this.captionObserver.observe(captionHost, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    this.readCurrentCaption();
  }

  private readCurrentCaption(): void {
    if (
      this.loadedTrackScore > 0 ||
      !this.observedCaptionHost ||
      !this.currentVideo ||
      !this.callbacks
    ) {
      return;
    }
    const text = extractNetflixCaptionText(this.observedCaptionHost);
    if (text === this.lastCaptionText) return;
    this.lastCaptionText = text;

    const now = this.getCurrentTime() ?? this.currentVideo.currentTime;
    if (!text) {
      this.callbacks.onLiveCueClear?.(now);
      return;
    }
    this.callbacks.onLiveCue?.({
      text,
      start: Math.max(0, now),
      end: Math.max(0, now) + 4.5,
    });
  }

  private applyHideNativeStyle(hide: boolean): void {
    const existing = document.getElementById(NETFLIX_HIDE_STYLE_ID);
    if (!hide) {
      existing?.remove();
      return;
    }
    if (existing) return;
    const style = document.createElement("style");
    style.id = NETFLIX_HIDE_STYLE_ID;
    // Keep opacity:0 (not display:none) so Netflix continues rendering DOM nodes
    style.textContent =
      ".player-timedtext, .image-based-timed-text { opacity: 0 !important; pointer-events: none !important; }";
    (document.head || document.documentElement).appendChild(style);
  }

  private teardownCurrentMount(): void {
    this.clearIdleTimer();
    this.clearRetrySubTimers();
    this.captionObserver?.disconnect();
    this.captionObserver = null;
    this.observedCaptionHost = null;
    this.lastCaptionText = "";
    this.loadedTrackScore = 0;
    this.loadedCues = [];
    this.loadedMovieIdMatched = false;
    this.lastLoadedSignature = "";
    this.cadmiumTimeSync = null;
    this.lockedSegmentOffset = 0;
    this.pendingOffsetSample = null;
    this.wasAdPlaying = false;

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

    const hadMount =
      this.currentVideo !== null ||
      this.currentContainer !== null ||
      this.currentMediaId !== null;

    this.currentVideo = null;
    this.currentContainer = null;
    this.currentMediaId = null;
    this.applyHideNativeStyle(false);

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
