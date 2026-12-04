import {
  encodeMonoWavBase64,
  isFloat32AudioAudible,
  placeContiguousChunk,
  StreamDownsampler,
} from "../../core/liveAudioBuffer";

const MAX_OFFSCREEN_BUFFER_SECONDS = 90;

export interface OffscreenBufferedChunk {
  mediaStart: number;
  mediaEnd: number;
  samples: Float32Array;
}

export interface PlayheadSnapshot {
  mediaTime: number;
  paused: boolean;
  playbackRate: number;
  updatedAtPerfMs: number;
}

export type OffscreenExtractResult =
  | { ok: true; coverage: number; wavBase64: string }
  | {
      ok: false;
      coverage: number;
      reason: "insufficient_coverage" | "silent";
    };

export class OffscreenAudioRingBuffer {
  private chunks: OffscreenBufferedChunk[] = [];
  private totalBufferedSec = 0;
  private targetSampleRate = 24000;
  private playhead: PlayheadSnapshot | null = null;
  private currentMediaId = "";
  private ignoreUntilPerfMs = 0;
  private downsampler: StreamDownsampler | null = null;
  private reanchor = false;

  reset(): void {
    this.chunks = [];
    this.totalBufferedSec = 0;
    this.playhead = null;
    this.currentMediaId = "";
    this.ignoreUntilPerfMs = 0;
    this.downsampler = null;
    this.reanchor = false;
  }

  getSampleRate(): number {
    return this.targetSampleRate;
  }

  updatePlayhead(
    mediaTime: number,
    paused: boolean,
    playbackRate: number,
    mediaId = "",
    nowPerfMs = performance.now()
  ): void {
    if (!Number.isFinite(mediaTime)) return;
    if (mediaId && this.currentMediaId && mediaId !== this.currentMediaId) {
      this.chunks = [];
      this.totalBufferedSec = 0;
      this.ignoreUntilPerfMs = nowPerfMs + 110;
      this.reanchor = true;
    }
    if (mediaId) {
      this.currentMediaId = mediaId;
    }

    if (this.playhead && !this.playhead.paused) {
      const expected =
        this.playhead.mediaTime +
        ((nowPerfMs - this.playhead.updatedAtPerfMs) / 1000) *
          this.playhead.playbackRate;
      if (Math.abs(mediaTime - expected) > 0.45) {
        this.ignoreUntilPerfMs = nowPerfMs + 110;
        this.reanchor = true;
      }
    }

    this.playhead = {
      mediaTime: Math.max(0, mediaTime),
      paused: Boolean(paused),
      playbackRate:
        Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1,
      updatedAtPerfMs: nowPerfMs,
    };
  }

  pushAudioFrame(
    left: Float32Array,
    right: Float32Array | null,
    inputSampleRate: number,
    nowPerfMs = performance.now()
  ): void {
    if (
      nowPerfMs < this.ignoreUntilPerfMs ||
      !this.playhead ||
      this.playhead.paused ||
      this.playhead.playbackRate <= 0 ||
      nowPerfMs - this.playhead.updatedAtPerfMs >= 3000
    ) {
      return;
    }

    if (!left || left.length === 0 || inputSampleRate <= 0) return;

    if (!this.downsampler || this.downsampler.inputRate !== inputSampleRate) {
      this.downsampler = new StreamDownsampler(inputSampleRate);
      if (
        this.chunks.length > 0 &&
        this.downsampler.outputRate !== this.targetSampleRate
      ) {
        this.chunks = [];
        this.totalBufferedSec = 0;
      }
      this.targetSampleRate = this.downsampler.outputRate;
    }

    const downsampled = this.downsampler.process(left, right);
    if (downsampled.length === 0) return;

    const elapsedRealSec = (nowPerfMs - this.playhead.updatedAtPerfMs) / 1000;
    const endMediaTime =
      this.playhead.mediaTime + elapsedRealSec * this.playhead.playbackRate;
    const chunkMediaDur =
      (downsampled.length / this.targetSampleRate) * this.playhead.playbackRate;
    const last = this.chunks[this.chunks.length - 1];
    const mediaStart = placeContiguousChunk(
      this.reanchor || !last ? null : last.mediaEnd,
      endMediaTime - chunkMediaDur
    );
    this.reanchor = false;
    const mediaEnd = mediaStart + chunkMediaDur;

    this.chunks.push({
      mediaStart,
      mediaEnd,
      samples: downsampled,
    });
    this.totalBufferedSec += mediaEnd - mediaStart;

    while (
      this.totalBufferedSec > MAX_OFFSCREEN_BUFFER_SECONDS &&
      this.chunks.length > 0
    ) {
      const removed = this.chunks.shift();
      if (removed) {
        this.totalBufferedSec -= Math.max(
          0,
          removed.mediaEnd - removed.mediaStart
        );
      }
    }
  }

  extractWindow(
    start: number,
    end: number,
    padMs: number,
    mediaId = ""
  ): OffscreenExtractResult {
    if (mediaId && this.currentMediaId && mediaId !== this.currentMediaId) {
      return { ok: false, coverage: 0, reason: "insufficient_coverage" };
    }
    const padSec = Math.max(0, padMs) / 1000;
    const winStart = Math.max(0, start - padSec);
    const winEnd = Math.min(
      winStart + 25,
      Math.max(winStart + 0.3, end + padSec)
    );
    const duration = winEnd - winStart;
    const rate = this.targetSampleRate;
    const totalSamples = Math.max(1, Math.round(duration * rate));

    const out = new Float32Array(totalSamples);
    const covered = new Uint8Array(totalSamples);

    for (const chunk of this.chunks) {
      const chunkDur = chunk.mediaEnd - chunk.mediaStart;
      const len = chunk.samples.length;
      if (chunkDur <= 0 || len === 0) continue;
      if (chunk.mediaEnd <= winStart || chunk.mediaStart >= winEnd) continue;

      // Output sample i (at winStart + i / rate) belongs to the chunk with
      // mediaStart <= t < mediaEnd, so contiguous chunks partition the window exactly.
      const srcPerSec = len / chunkDur;
      const dstStart = Math.max(
        0,
        Math.ceil((chunk.mediaStart - winStart) * rate - 1e-6)
      );
      const dstEnd = Math.min(
        totalSamples,
        Math.ceil((chunk.mediaEnd - winStart) * rate - 1e-6)
      );

      for (let i = dstStart; i < dstEnd; i++) {
        const pos = (winStart + i / rate - chunk.mediaStart) * srcPerSec;
        const srcIdx = Math.min(len - 1, Math.max(0, Math.floor(pos + 1e-6)));
        out[i] = chunk.samples[srcIdx];
        covered[i] = 1;
      }
    }

    let coveredCount = 0;
    for (let i = 0; i < totalSamples; i++) {
      if (covered[i]) coveredCount++;
    }
    const coverage = coveredCount / totalSamples;
    if (coverage < 0.8) {
      return { ok: false, coverage, reason: "insufficient_coverage" };
    }

    if (!isFloat32AudioAudible(out)) {
      return { ok: false, coverage, reason: "silent" };
    }

    return {
      ok: true,
      coverage,
      wavBase64: encodeMonoWavBase64(out, this.targetSampleRate),
    };
  }
}

type OffscreenMessage =
  | { target: "offscreen"; type: "OFFSCREEN_STATUS" }
  | {
      target: "offscreen";
      type: "OFFSCREEN_START_CAPTURE";
      tabId: number;
      streamId: string;
    }
  | { target: "offscreen"; type: "OFFSCREEN_STOP_CAPTURE" }
  | {
      target: "offscreen";
      type: "OFFSCREEN_PLAYHEAD_SYNC";
      tabId: number;
      mediaId?: string;
      mediaTime: number;
      paused: boolean;
      playbackRate: number;
    }
  | {
      target: "offscreen";
      type: "OFFSCREEN_EXTRACT_WAV";
      tabId: number;
      mediaId?: string;
      start: number;
      end: number;
      padMs: number;
    };

let activeTabId: number | null = null;
let mediaStream: MediaStream | null = null;
let audioCtx: AudioContext | null = null;
let sourceNode: MediaStreamAudioSourceNode | null = null;
let scriptNode: ScriptProcessorNode | null = null;
let zeroGainNode: GainNode | null = null;
const ringBuffer = new OffscreenAudioRingBuffer();

function stopActiveCapture(notifyBackground = false): void {
  const prevTabId = activeTabId;
  activeTabId = null;
  ringBuffer.reset();

  try {
    if (scriptNode) {
      scriptNode.onaudioprocess = null;
      scriptNode.disconnect();
    }
    sourceNode?.disconnect();
    zeroGainNode?.disconnect();
  } catch {
    // Ignore teardown errors
  }
  scriptNode = null;
  sourceNode = null;
  zeroGainNode = null;

  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-ended tracks
      }
    }
    mediaStream = null;
  }

  if (audioCtx) {
    const ctx = audioCtx;
    audioCtx = null;
    void ctx.close().catch(() => {});
  }

  if (notifyBackground && prevTabId !== null && typeof chrome !== "undefined") {
    try {
      void chrome.runtime
        .sendMessage({ type: "OFFSCREEN_CAPTURE_ENDED", tabId: prevTabId })
        .catch(() => {});
    } catch {
      // Ignore if worker inactive
    }
  }
}

async function startCaptureForTab(
  tabId: number,
  streamId: string
): Promise<{ ok: true; tabId: number } | { ok: false; error: string }> {
  stopActiveCapture(false);

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      } as unknown as MediaTrackConstraints,
      video: false,
    });

    const AudioCtxCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtxCtor) {
      for (const t of stream.getTracks()) t.stop();
      return { ok: false, error: "AudioContext unavailable in offscreen page" };
    }

    const ctx = new AudioCtxCtor();
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }

    const src = ctx.createMediaStreamSource(stream);
    // Keep tab audible to user's speakers!
    src.connect(ctx.destination);

    const processor = ctx.createScriptProcessor(4096, 2, 1);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    processor.onaudioprocess = (ev: AudioProcessingEvent) => {
      const chCount = ev.inputBuffer.numberOfChannels;
      if (chCount <= 0) return;
      const left = ev.inputBuffer.getChannelData(0);
      const right = chCount > 1 ? ev.inputBuffer.getChannelData(1) : null;
      ringBuffer.pushAudioFrame(left, right, ctx.sampleRate, performance.now());
    };

    src.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(ctx.destination);

    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => {
        if (activeTabId === tabId) {
          stopActiveCapture(true);
        }
      });
    }

    activeTabId = tabId;
    mediaStream = stream;
    audioCtx = ctx;
    sourceNode = src;
    scriptNode = processor;
    zeroGainNode = silentGain;

    return { ok: true, tabId };
  } catch (err) {
    stopActiveCapture(false);
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : "Failed to start tab audio capture",
    };
  }
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener(
    (message: OffscreenMessage, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id || message?.target !== "offscreen") {
        return false;
      }

      if (message.type === "OFFSCREEN_STATUS") {
        sendResponse({
          ok: true,
          capturing: Boolean(mediaStream && activeTabId !== null),
          tabId: activeTabId,
        });
        return false;
      }

      if (message.type === "OFFSCREEN_START_CAPTURE") {
        void startCaptureForTab(message.tabId, message.streamId).then(
          (res) => sendResponse(res)
        );
        return true;
      }

      if (message.type === "OFFSCREEN_STOP_CAPTURE") {
        stopActiveCapture(false);
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === "OFFSCREEN_PLAYHEAD_SYNC") {
        if (mediaStream && message.tabId === activeTabId) {
          ringBuffer.updatePlayhead(
            message.mediaTime,
            message.paused,
            message.playbackRate,
            message.mediaId ?? ""
          );
        }
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === "OFFSCREEN_EXTRACT_WAV") {
        if (!mediaStream || message.tabId !== activeTabId) {
          sendResponse({
            ok: false,
            active: false,
            coverage: 0,
            reason: "not_capturing",
          });
          return false;
        }
        const extracted = ringBuffer.extractWindow(
          message.start,
          message.end,
          message.padMs,
          message.mediaId ?? ""
        );
        if (extracted.ok) {
          sendResponse({
            ok: true,
            active: true,
            coverage: extracted.coverage,
            wavBase64: extracted.wavBase64,
          });
        } else {
          sendResponse({
            ok: false,
            active: true,
            coverage: extracted.coverage,
            reason: extracted.reason,
          });
        }
        return false;
      }

      return false;
    }
  );
}
