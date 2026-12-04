import type { SubtitleCue } from "../types/subtitle";

export const PHASE1_DEMO_WINDOW_SECONDS = 30;

export const PHASE1_DEMO_CUES: SubtitleCue[] = [
  {
    id: "demo-1",
    start: 0,
    end: 5,
    text: "日本語の字幕オーバーレイへようこそ。",
    segments: [
      { base: "日本語", ruby: "にほんご" },
      { base: "の" },
      { base: "字幕", ruby: "じまく" },
      { base: "オーバーレイへようこそ。" },
    ],
  },
  {
    id: "demo-2",
    start: 5,
    end: 10,
    text: "動画の再生時間に合わせて正確に同期します。",
    segments: [
      { base: "動画", ruby: "どうが" },
      { base: "の" },
      { base: "再生時間", ruby: "さいせいじかん" },
      { base: "に" },
      { base: "合", ruby: "あ" },
      { base: "わせて" },
      { base: "正確", ruby: "せいかく" },
      { base: "に" },
      { base: "同期", ruby: "どうき" },
      { base: "します。" },
    ],
  },
  {
    id: "demo-3",
    start: 10,
    end: 15,
    text: "この字幕はShadow DOMの中で安全に描画されます。",
    segments: [
      { base: "この" },
      { base: "字幕", ruby: "じまく" },
      { base: "はShadow DOMの" },
      { base: "中", ruby: "なか" },
      { base: "で" },
      { base: "安全", ruby: "あんぜん" },
      { base: "に" },
      { base: "描画", ruby: "びょうが" },
      { base: "されます。" },
    ],
  },
  {
    id: "demo-4",
    start: 15,
    end: 20,
    text: "全画面表示にしてもレイアウトは崩れません。",
    segments: [
      { base: "全画面表示", ruby: "ぜんがめんひょうじ" },
      { base: "にしてもレイアウトは" },
      { base: "崩", ruby: "くず" },
      { base: "れません。" },
    ],
  },
  {
    id: "demo-5",
    start: 20,
    end: 25,
    text: "単語をクリックすると意味とピッチアクセントが見られます。",
    segments: [
      { base: "単語", ruby: "たんご" },
      { base: "をクリックすると" },
      { base: "意味", ruby: "いみ" },
      { base: "とピッチアクセントが" },
      { base: "見", ruby: "み" },
      { base: "られます。" },
    ],
  },
  {
    id: "demo-6",
    start: 25,
    end: 30,
    text: "ショートカットキーで前の行や次の行に移動できます。",
    segments: [
      { base: "ショートカットキーで" },
      { base: "前", ruby: "まえ" },
      { base: "の" },
      { base: "行", ruby: "ぎょう" },
      { base: "や" },
      { base: "次", ruby: "つぎ" },
      { base: "の" },
      { base: "行", ruby: "ぎょう" },
      { base: "に" },
      { base: "移動", ruby: "いどう" },
      { base: "できます。" },
    ],
  },
];

export function sanitizeCues(cues: SubtitleCue[]): SubtitleCue[] {
  const cleaned: SubtitleCue[] = [];
  for (const cue of cues) {
    const rawStart = Number(cue.start);
    const rawEnd = Number(cue.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
      continue;
    }
    const start = Math.max(0, rawStart);
    const end = Math.max(start + 0.1, rawEnd);
    if (start === cue.start && end === cue.end) {
      cleaned.push(cue);
    } else {
      cleaned.push({ ...cue, start, end });
    }
  }
  return cleaned.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function findCueAtTime(cues: SubtitleCue[], t: number): SubtitleCue | null {
  let lo = 0;
  let hi = cues.length - 1;
  let candidateIdx = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (cue.start <= t) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidateIdx === -1) {
    return null;
  }

  const candidate = cues[candidateIdx];
  if (t >= candidate.start && t < candidate.end) {
    return candidate;
  }

  // Bounded backward check for overlapping cues in O(1)
  const minIdx = Math.max(0, candidateIdx - 24);
  for (let i = candidateIdx - 1; i >= minIdx; i--) {
    const cue = cues[i];
    if (t >= cue.start && t < cue.end) {
      return cue;
    }
  }
  return null;
}

export class SubtitleController {
  private video: HTMLVideoElement | null = null;
  private cues: SubtitleCue[] = [];
  private activeCueId: string | null = null;
  private onCueChange: (cue: SubtitleCue | null) => void;
  private demoLoop: boolean;
  private offsetSeconds = 0;

  private autoPauseEnabled = false;
  private suppressAutoPause = false;
  private autoPausedCueId: string | null = null;
  private pausedByHover = false;
  private pausedByPopup = false;
  private rafId: number | null = null;
  private customSeek: ((seconds: number) => boolean) | null = null;
  private customTimeProvider: (() => number | null) | null = null;
  private optimisticSeek: { rawTime: number; expiresAtMs: number } | null = null;

  private readonly handleTimeUpdate = () => {
    this.evaluateCurrentCue();
  };

  private readonly handlePlay = () => {
    this.pausedByHover = false;
    this.pausedByPopup = false;
    this.evaluateCurrentCue();
    this.startPlaybackMonitor();
  };

  private readonly handlePauseOrEnded = () => {
    this.stopPlaybackMonitor();
    this.evaluateCurrentCue();
  };

  private readonly handleSeeking = () => {
    this.autoPausedCueId = null;
    this.evaluateCurrentCue();
  };

  constructor(
    onCueChange: (cue: SubtitleCue | null) => void,
    options: { demoLoop?: boolean } = {}
  ) {
    this.onCueChange = onCueChange;
    this.demoLoop = options.demoLoop ?? false;
  }

  attach(
    video: HTMLVideoElement,
    cues: SubtitleCue[] = [],
    options?: { demoLoop?: boolean }
  ): void {
    this.detach();
    this.video = video;
    this.cues = sanitizeCues(cues);
    this.demoLoop = options?.demoLoop ?? false;
    this.activeCueId = null;
    this.autoPausedCueId = null;
    this.pausedByHover = false;
    this.pausedByPopup = false;
    this.optimisticSeek = null;

    video.addEventListener("timeupdate", this.handleTimeUpdate);
    video.addEventListener("seeking", this.handleSeeking);
    video.addEventListener("seeked", this.handleTimeUpdate);
    video.addEventListener("loadedmetadata", this.handleTimeUpdate);
    video.addEventListener("loadeddata", this.handleTimeUpdate);
    video.addEventListener("canplay", this.handleTimeUpdate);
    video.addEventListener("durationchange", this.handleTimeUpdate);
    video.addEventListener("play", this.handlePlay);
    video.addEventListener("playing", this.handlePlay);
    video.addEventListener("pause", this.handlePauseOrEnded);
    video.addEventListener("ended", this.handlePauseOrEnded);

    this.evaluateCurrentCue();
    if (!video.paused && !video.ended && this.cues.length > 0) {
      this.startPlaybackMonitor();
    }
  }

  setCues(cues: SubtitleCue[], options?: { demoLoop?: boolean }): void {
    this.cues = sanitizeCues(cues);
    if (options?.demoLoop !== undefined) {
      this.demoLoop = options.demoLoop;
    }
    this.autoPausedCueId = null;
    this.optimisticSeek = null;
    this.evaluateCurrentCue(true);
    if (this.video && !this.video.paused && !this.video.ended && this.cues.length > 0) {
      this.startPlaybackMonitor();
    } else {
      this.stopPlaybackMonitor();
    }
  }

  getCues(): SubtitleCue[] {
    return this.cues;
  }

  getActiveCueId(): string | null {
    return this.activeCueId;
  }

  setOffsetSeconds(offset: number): void {
    this.offsetSeconds = Math.round(offset * 1000) / 1000;
    this.evaluateCurrentCue(true);
  }

  setCustomSeek(fn: ((seconds: number) => boolean) | null): void {
    this.customSeek = fn;
  }

  setCustomTimeProvider(fn: (() => number | null) | null): void {
    this.customTimeProvider = fn;
    this.evaluateCurrentCue(true);
  }

  getOffsetSeconds(): number {
    return this.offsetSeconds;
  }

  setAutoPause(enabled: boolean): void {
    this.autoPauseEnabled = enabled;
    if (!enabled) {
      this.autoPausedCueId = null;
    }
    if (this.video && !this.video.paused && !this.video.ended && this.cues.length > 0) {
      this.startPlaybackMonitor();
    } else {
      this.stopPlaybackMonitor();
    }
  }

  setSuppressAutoPause(suppress: boolean): void {
    this.suppressAutoPause = suppress;
    if (this.video && !this.video.paused && !this.video.ended && this.cues.length > 0) {
      this.startPlaybackMonitor();
    }
  }

  seekToSeconds(seconds: number): void {
    if (!this.video || !Number.isFinite(seconds)) return;
    const targetTime = Math.max(0, seconds);
    if (this.customSeek && this.customSeek(targetTime)) {
      this.optimisticSeek = {
        rawTime: targetTime,
        expiresAtMs: performance.now() + 450,
      };
    } else {
      this.optimisticSeek = null;
      this.video.currentTime = targetTime;
    }
    this.evaluateCurrentCue();
  }

  isPausedByHover(): boolean {
    return this.pausedByHover;
  }

  pauseForHover(): void {
    if (!this.video || this.video.paused) return;
    this.pausedByHover = true;
    this.video.pause();
  }

  resumeFromHover(): void {
    if (!this.video || !this.pausedByHover) return;
    this.pausedByHover = false;
    if (!this.pausedByPopup) {
      void this.video.play();
    }
  }

  pauseForPopup(): void {
    if (!this.video) return;
    if (!this.video.paused) {
      this.pausedByPopup = true;
      this.video.pause();
    } else if (this.pausedByHover) {
      this.pausedByPopup = true;
      this.pausedByHover = false;
    }
  }

  resumeFromPopup(): void {
    if (!this.video || !this.pausedByPopup) return;
    this.pausedByPopup = false;
    void this.video.play();
  }

  seekToCueById(cueId: string, autoPlay = true): void {
    if (!this.video) return;
    const target = this.cues.find((c) => c.id === cueId);
    if (!target) return;
    this.seekToCueStart(target, autoPlay);
  }

  replayCurrentCue(): void {
    if (!this.video || this.cues.length === 0) return;
    const t = this.getAdjustedTime();
    if (t === null) return;
    const current =
      (this.activeCueId && this.cues.find((c) => c.id === this.activeCueId)) ||
      this.findPrecedingCue(t) ||
      this.cues[0];
    this.seekToCueStart(current, true);
  }

  seekToPreviousCue(): void {
    if (!this.video || this.cues.length === 0) return;
    const t = this.getAdjustedTime();
    if (t === null) return;
    const activeIdx = this.activeCueId
      ? this.cues.findIndex((c) => c.id === this.activeCueId)
      : -1;

    if (activeIdx > 0) {
      const current = this.cues[activeIdx];
      // If > 1.2s into the current line, restart it; otherwise jump to previous line.
      if (t - current.start > 1.2) {
        this.seekToCueStart(current, true);
      } else {
        this.seekToCueStart(this.cues[activeIdx - 1], true);
      }
      return;
    }

    if (activeIdx === 0) {
      this.seekToCueStart(this.cues[0], true);
      return;
    }

    const prev = this.findPrecedingCue(t);
    this.seekToCueStart(prev ?? this.cues[0], true);
  }

  seekToNextCue(): void {
    if (!this.video || this.cues.length === 0) return;
    const t = this.getAdjustedTime();
    if (t === null) return;
    const activeIdx = this.activeCueId
      ? this.cues.findIndex((c) => c.id === this.activeCueId)
      : -1;

    if (activeIdx >= 0 && activeIdx + 1 < this.cues.length) {
      this.seekToCueStart(this.cues[activeIdx + 1], true);
      return;
    }

    const next = this.cues.find((c) => c.start > t + 0.05);
    if (next) {
      this.seekToCueStart(next, true);
    }
  }

  togglePlayPause(): void {
    if (!this.video) return;
    this.pausedByHover = false;
    this.pausedByPopup = false;
    if (this.video.paused) {
      void this.video.play();
    } else {
      this.video.pause();
    }
  }

  detach(): void {
    this.stopPlaybackMonitor();
    this.suppressAutoPause = false;
    this.customSeek = null;
    this.customTimeProvider = null;
    this.optimisticSeek = null;
    if (this.video) {
      this.video.removeEventListener("timeupdate", this.handleTimeUpdate);
      this.video.removeEventListener("seeking", this.handleSeeking);
      this.video.removeEventListener("seeked", this.handleTimeUpdate);
      this.video.removeEventListener("loadedmetadata", this.handleTimeUpdate);
      this.video.removeEventListener("loadeddata", this.handleTimeUpdate);
      this.video.removeEventListener("canplay", this.handleTimeUpdate);
      this.video.removeEventListener("durationchange", this.handleTimeUpdate);
      this.video.removeEventListener("play", this.handlePlay);
      this.video.removeEventListener("playing", this.handlePlay);
      this.video.removeEventListener("pause", this.handlePauseOrEnded);
      this.video.removeEventListener("ended", this.handlePauseOrEnded);
      this.video = null;
    }
    if (this.activeCueId !== null) {
      this.activeCueId = null;
      this.onCueChange(null);
    }
  }

  private getRawTime(): number | null {
    if (!this.video) return 0;
    let actual: number | null;
    if (this.customTimeProvider) {
      const custom = this.customTimeProvider();
      if (custom === null) {
        actual = null;
      } else if (Number.isFinite(custom)) {
        actual = custom;
      } else {
        actual = Number.isFinite(this.video.currentTime)
          ? this.video.currentTime
          : 0;
      }
    } else {
      actual = Number.isFinite(this.video.currentTime)
        ? this.video.currentTime
        : 0;
    }

    if (this.optimisticSeek !== null) {
      if (
        performance.now() >= this.optimisticSeek.expiresAtMs ||
        (actual !== null &&
          Math.abs(actual - this.optimisticSeek.rawTime) <= 0.35)
      ) {
        this.optimisticSeek = null;
      } else {
        return this.optimisticSeek.rawTime;
      }
    }

    return actual;
  }

  private getAdjustedTime(): number | null {
    if (!this.video) return 0;
    const rawTime = this.getRawTime();
    if (rawTime === null) return null;
    const adjusted = rawTime - this.offsetSeconds;
    if (this.demoLoop) {
      return Math.max(0, adjusted) % PHASE1_DEMO_WINDOW_SECONDS;
    }
    return adjusted;
  }

  private seekToCueStart(cue: SubtitleCue, autoPlay: boolean): void {
    if (!this.video) return;
    this.autoPausedCueId = null;
    this.pausedByHover = false;
    this.pausedByPopup = false;
    const targetTime = Math.max(0, cue.start + this.offsetSeconds + 0.01);
    if (this.customSeek && this.customSeek(targetTime)) {
      this.optimisticSeek = {
        rawTime: targetTime,
        expiresAtMs: performance.now() + 450,
      };
    } else {
      this.optimisticSeek = null;
      this.video.currentTime = targetTime;
    }
    this.evaluateCurrentCue();
    if (autoPlay && this.video.paused) {
      void this.video.play();
    }
  }

  private findPrecedingCue(t: number): SubtitleCue | null {
    for (let i = this.cues.length - 1; i >= 0; i--) {
      if (this.cues[i].start <= t) {
        return this.cues[i];
      }
    }
    return null;
  }

  private startPlaybackMonitor(): void {
    this.stopPlaybackMonitor();
    if (
      typeof requestAnimationFrame !== "function" ||
      !this.video ||
      this.video.paused ||
      this.video.ended ||
      this.cues.length === 0
    ) {
      return;
    }

    const tick = () => {
      if (
        !this.video ||
        this.video.paused ||
        this.video.ended ||
        this.cues.length === 0
      ) {
        this.rafId = null;
        return;
      }

      this.evaluateCurrentCue();

      if (this.autoPauseEnabled && !this.suppressAutoPause) {
        const t = this.getAdjustedTime();
        if (t !== null) {
          const active =
            this.activeCueId !== null
              ? this.cues.find((c) => c.id === this.activeCueId) ?? null
              : findCueAtTime(this.cues, t);

          if (
            active &&
            active.id !== this.autoPausedCueId &&
            t >= active.end - 0.05
          ) {
            this.autoPausedCueId = active.id;
            this.video.pause();
            this.rafId = null;
            return;
          }
        }
      }

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  private stopPlaybackMonitor(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private evaluateCurrentCue(forceEmit = false): void {
    if (!this.video) return;

    if (this.cues.length === 0) {
      if (this.activeCueId !== null || forceEmit) {
        this.activeCueId = null;
        this.onCueChange(null);
      }
      return;
    }

    const t = this.getAdjustedTime();
    if (t === null) {
      if (this.activeCueId !== null || forceEmit) {
        this.activeCueId = null;
        this.onCueChange(null);
      }
      return;
    }
    const match = findCueAtTime(this.cues, t);
    const nextId = match?.id ?? null;

    if (nextId !== this.activeCueId || forceEmit) {
      if (nextId !== this.autoPausedCueId) {
        this.autoPausedCueId = null;
      }
      this.activeCueId = nextId;
      if (nextId === null && this.pausedByHover && !this.pausedByPopup) {
        this.resumeFromHover();
      }
      this.onCueChange(match);
    }
  }
}
