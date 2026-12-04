import type { SubtitleCue } from "../types/subtitle";
import type { MediaSource, VideoAdapter, VideoAdapterCallbacks } from "./types";

export interface LocalMediaBindParams {
  mediaId: string;
  video: HTMLVideoElement;
  mountTarget: HTMLElement;
  source: MediaSource;
  initialCues?: SubtitleCue[];
}

export class LocalVideoAdapter implements VideoAdapter {
  private callbacks: VideoAdapterCallbacks | null = null;
  private baseMountTarget: HTMLElement | null = null;
  private boundTarget: HTMLElement | null = null;
  private activeVideo: HTMLVideoElement | null = null;
  private pendingBind: LocalMediaBindParams | null = null;
  private idleTimer: number | null = null;
  private controlsVisible = true;
  private activeBound = false;

  private readonly handleFullscreenChange = () => {
    if (!this.callbacks || !this.activeBound || !this.baseMountTarget || !this.activeVideo) {
      return;
    }
    const nextTarget = this.resolveMountTarget(this.baseMountTarget, this.activeVideo);
    const detached = !nextTarget.querySelector("#kotoimmerse-shadow-host");
    if (nextTarget !== this.boundTarget || detached) {
      this.attachTargetListeners(nextTarget);
      this.callbacks.onMountTargetChange?.(nextTarget);
    }
  };

  private readonly handleMouseActivity = () => {
    if (!this.callbacks || !this.activeBound) return;
    if (!this.controlsVisible) {
      this.controlsVisible = true;
      this.callbacks.onControlsChange(true);
    }
    this.resetIdleTimer();
  };

  private readonly handleMouseLeave = () => {
    if (!this.callbacks || !this.activeBound) return;
    this.clearIdleTimer();
    if (this.controlsVisible) {
      this.controlsVisible = false;
      this.callbacks.onControlsChange(false);
    }
  };

  mount(callbacks: VideoAdapterCallbacks): void {
    this.callbacks = callbacks;
    document.addEventListener("fullscreenchange", this.handleFullscreenChange);
    if (this.pendingBind) {
      const queued = this.pendingBind;
      this.pendingBind = null;
      this.bindMedia(queued);
    }
  }

  rescan(): void {
    if (!this.callbacks || !this.activeBound || !this.baseMountTarget || !this.activeVideo) {
      return;
    }
    const nextTarget = this.resolveMountTarget(this.baseMountTarget, this.activeVideo);
    if (!nextTarget.querySelector("#kotoimmerse-shadow-host")) {
      this.callbacks.onMountTargetChange?.(nextTarget);
    }
  }

  bindMedia(params: LocalMediaBindParams): void {
    if (!this.callbacks) {
      this.pendingBind = params;
      return;
    }
    this.pendingBind = null;
    this.unbindMedia();

    this.baseMountTarget = params.mountTarget;
    this.activeVideo = params.video;
    this.activeBound = true;
    this.controlsVisible = true;

    const effectiveTarget = this.resolveMountTarget(params.mountTarget, params.video);
    this.attachTargetListeners(effectiveTarget);
    this.resetIdleTimer();

    this.callbacks.onReady({
      mediaId: params.mediaId,
      video: params.video,
      mountTarget: effectiveTarget,
      controlsVisible: true,
      source: params.source,
      initialCues: params.initialCues,
    });
  }

  unbindMedia(): void {
    this.pendingBind = null;
    this.clearIdleTimer();
    this.detachTargetListeners();
    this.baseMountTarget = null;
    this.activeVideo = null;
    if (this.activeBound) {
      this.activeBound = false;
      this.callbacks?.onCleanup();
    }
  }

  destroy(): void {
    document.removeEventListener("fullscreenchange", this.handleFullscreenChange);
    this.unbindMedia();
    this.callbacks = null;
  }

  private resolveMountTarget(baseTarget: HTMLElement, video: HTMLVideoElement): HTMLElement {
    const fsEl = document.fullscreenElement;
    if (fsEl instanceof HTMLElement && fsEl.contains(video) && fsEl !== video) {
      return fsEl;
    }
    return baseTarget;
  }

  private attachTargetListeners(target: HTMLElement): void {
    if (this.boundTarget === target) return;
    this.detachTargetListeners();
    this.boundTarget = target;
    target.addEventListener("mousemove", this.handleMouseActivity);
    target.addEventListener("mouseleave", this.handleMouseLeave);
  }

  private detachTargetListeners(): void {
    if (this.boundTarget) {
      this.boundTarget.removeEventListener(
        "mousemove",
        this.handleMouseActivity
      );
      this.boundTarget.removeEventListener("mouseleave", this.handleMouseLeave);
      this.boundTarget = null;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = window.setTimeout(() => {
      if (this.activeBound && this.controlsVisible) {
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
