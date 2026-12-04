export function isFloat32AudioAudible(
  samples: Float32Array,
  rmsThreshold = 0.0008,
  peakThreshold = 0.005
): boolean {
  const n = samples.length;
  if (n < 16) return false;

  let maxAbs = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = samples[i];
    const abs = v < 0 ? -v : v;
    if (abs > maxAbs) maxAbs = abs;
    sumSq += v * v;
  }

  const rms = Math.sqrt(sumSq / n);
  return maxAbs >= peakThreshold && rms >= rmsThreshold;
}

export function encodeMonoWavBase64(
  samples: Float32Array,
  sampleRate: number
): string {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(offset, pcm, true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x4000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

const CHUNK_CONTINUITY_TOLERANCE_SEC = 0.2;

// Chunks arrive back-to-back from the audio graph, so butt each one against the previous
// chunk instead of trusting a jittery per-callback clock estimate (which leaves gaps/overlaps
// that sound like crackling). Only re-anchor on a real discontinuity such as a seek.
export function placeContiguousChunk(
  prevEnd: number | null,
  estimatedStart: number
): number {
  if (
    prevEnd !== null &&
    Math.abs(estimatedStart - prevEnd) <= CHUNK_CONTINUITY_TOLERANCE_SEC
  ) {
    return prevEnd;
  }
  return Math.max(0, estimatedStart);
}

interface BiquadStage {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  z1: number;
  z2: number;
}

function lowpassStage(cutoffHz: number, sampleRate: number, q: number): BiquadStage {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b = (1 - cos) / 2 / a0;
  return {
    b0: b,
    b1: 2 * b,
    b2: b,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
    z1: 0,
    z2: 0,
  };
}

// Stateful stereo->mono downmix + anti-aliased integer decimation; filter state and
// decimation phase carry across chunks so chunk boundaries stay seamless.
export class StreamDownsampler {
  readonly inputRate: number;
  readonly outputRate: number;
  private readonly factor: number;
  private readonly stages: BiquadStage[];
  private phase = 0;

  constructor(inputRate: number, targetRate = 24000) {
    this.inputRate = inputRate;
    this.factor = Math.max(1, Math.round(inputRate / targetRate));
    this.outputRate = Math.max(8000, Math.round(inputRate / this.factor));
    this.stages =
      this.factor > 1
        ? [0.5412, 1.3066].map((q) =>
            lowpassStage(this.outputRate * 0.45, inputRate, q)
          )
        : [];
  }

  process(left: Float32Array, right: Float32Array | null = null): Float32Array {
    const r = right && right.length === left.length ? right : null;
    const out = new Float32Array(Math.ceil(left.length / this.factor));
    let n = 0;
    for (let i = 0; i < left.length; i++) {
      let x = r ? (left[i] + r[i]) * 0.5 : left[i];
      for (const s of this.stages) {
        const y = s.b0 * x + s.z1;
        s.z1 = s.b1 * x - s.a1 * y + s.z2;
        s.z2 = s.b2 * x - s.a2 * y;
        x = y;
      }
      if (this.phase === 0) out[n++] = x;
      this.phase = (this.phase + 1) % this.factor;
    }
    return n === out.length ? out : out.slice(0, n);
  }
}

interface BufferedAudioChunk {
  start: number;
  end: number;
  samples: Float32Array;
}

const MAX_BUFFER_SECONDS = 45;

export class LiveVideoAudioBuffer {
  private video: HTMLVideoElement | null = null;
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private gainNode: GainNode | null = null;
  private chunks: BufferedAudioChunk[] = [];
  private totalBufferedSec = 0;
  private targetSampleRate = 24000;
  private unsupported = false;

  private readonly handlePlay = () => {
    this.ensureCaptureStarted();
  };

  private readonly handleEncrypted = () => {
    this.unsupported = true;
    this.stopCapture();
  };

  attach(video: HTMLVideoElement): void {
    this.detach();
    this.video = video;
    this.unsupported = false;

    if (video.mediaKeys) {
      this.unsupported = true;
      return;
    }

    video.addEventListener("play", this.handlePlay);
    video.addEventListener("playing", this.handlePlay);
    video.addEventListener("encrypted", this.handleEncrypted);

    if (!video.paused && !video.ended) {
      this.ensureCaptureStarted();
    }
  }

  isCapturing(): boolean {
    return this.audioCtx !== null && !this.unsupported;
  }

  // Exposed for unit testing chunk assembly independently of Web Audio API
  pushTestChunk(startSec: number, samples: Float32Array, sampleRate = 24000): void {
    this.targetSampleRate = sampleRate;
    const dur = samples.length / sampleRate;
    this.pushChunkInternal({
      start: startSec,
      end: startSec + dur,
      samples,
    });
  }

  extractWindowWav(
    startSec: number,
    endSec: number,
    padMs = 150
  ): { wavBase64: string; durationSeconds: number } | null {
    if (this.chunks.length === 0) return null;

    const winStart = Math.max(0, startSec - padMs / 1000);
    const winEnd = Math.min(
      winStart + 20,
      Math.max(winStart + 0.3, endSec + padMs / 1000)
    );
    const durationSeconds = winEnd - winStart;
    const totalSamples = Math.max(
      1,
      Math.round(durationSeconds * this.targetSampleRate)
    );

    const out = new Float32Array(totalSamples);
    const covered = new Uint8Array(totalSamples);

    const rate = this.targetSampleRate;
    for (const chunk of this.chunks) {
      const len = chunk.samples.length;
      if (len === 0 || chunk.end <= winStart || chunk.start >= winEnd) continue;

      // Output sample i belongs to the chunk with start <= t_i < end, so contiguous chunks
      // partition the window exactly (no zeroed gaps or overwritten samples at boundaries).
      const dstStart = Math.max(
        0,
        Math.ceil((chunk.start - winStart) * rate - 1e-6)
      );
      const dstEnd = Math.min(
        totalSamples,
        Math.ceil((chunk.end - winStart) * rate - 1e-6)
      );

      for (let i = dstStart; i < dstEnd; i++) {
        const srcIdx = Math.min(
          len - 1,
          Math.max(0, Math.floor((winStart - chunk.start) * rate + i + 1e-6))
        );
        out[i] = chunk.samples[srcIdx];
        covered[i] = 1;
      }
    }

    let coveredCount = 0;
    for (let i = 0; i < totalSamples; i++) {
      if (covered[i]) coveredCount++;
    }
    if (coveredCount / totalSamples < 0.5) {
      return null;
    }

    if (!isFloat32AudioAudible(out)) {
      return null;
    }

    return {
      wavBase64: encodeMonoWavBase64(out, this.targetSampleRate),
      durationSeconds: Math.round(durationSeconds * 1000) / 1000,
    };
  }

  detach(): void {
    if (this.video) {
      this.video.removeEventListener("play", this.handlePlay);
      this.video.removeEventListener("playing", this.handlePlay);
      this.video.removeEventListener("encrypted", this.handleEncrypted);
      this.video = null;
    }
    this.stopCapture();
    this.chunks = [];
    this.totalBufferedSec = 0;
  }

  private pushChunkInternal(chunk: BufferedAudioChunk): void {
    const dur = chunk.end - chunk.start;
    if (dur <= 0 || chunk.samples.length === 0) return;

    this.chunks.push(chunk);
    this.totalBufferedSec += dur;

    while (this.totalBufferedSec > MAX_BUFFER_SECONDS && this.chunks.length > 0) {
      const removed = this.chunks.shift();
      if (removed) {
        this.totalBufferedSec -= Math.max(0, removed.end - removed.start);
      }
    }
  }

  private ensureCaptureStarted(): void {
    if (this.unsupported || !this.video || this.video.mediaKeys) return;

    if (this.audioCtx) {
      if (this.audioCtx.state === "suspended") {
        void this.audioCtx.resume().catch(() => {});
      }
      return;
    }

    const mediaVideo = this.video as HTMLVideoElement & {
      captureStream?: () => MediaStream;
      mozCaptureStream?: () => MediaStream;
    };

    let stream: MediaStream | null = null;
    try {
      stream = mediaVideo.captureStream?.() ?? mediaVideo.mozCaptureStream?.() ?? null;
    } catch {
      this.unsupported = true;
      return;
    }

    if (!stream) {
      if (this.video.readyState >= 3) {
        this.unsupported = true;
      }
      return;
    }

    if (stream.getAudioTracks().length === 0) {
      if (this.video.readyState >= 3) {
        this.unsupported = true;
      }
      return;
    }

    const AudioCtxCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtxCtor) {
      this.unsupported = true;
      return;
    }

    try {
      const ctx = new AudioCtxCtor();
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }

      const downsampler = new StreamDownsampler(ctx.sampleRate);
      this.targetSampleRate = downsampler.outputRate;

      const sourceNode = ctx.createMediaStreamSource(stream);
      const scriptNode = ctx.createScriptProcessor(4096, 1, 1);
      const gainNode = ctx.createGain();
      gainNode.gain.value = 0;

      scriptNode.onaudioprocess = (ev: AudioProcessingEvent) => {
        const vid = this.video;
        if (
          !vid ||
          this.unsupported ||
          vid.mediaKeys ||
          vid.paused ||
          vid.ended ||
          vid.muted ||
          vid.playbackRate <= 0
        ) {
          return;
        }

        const input = ev.inputBuffer.getChannelData(0);
        if (!input || input.length === 0) return;

        const downsampled = downsampler.process(input);
        if (downsampled.length === 0) return;

        const endVideoTime = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
        const chunkDur = downsampled.length / this.targetSampleRate;
        const last = this.chunks[this.chunks.length - 1];
        const start = placeContiguousChunk(
          last ? last.end : null,
          endVideoTime - chunkDur
        );
        this.pushChunkInternal({
          start,
          end: start + chunkDur,
          samples: downsampled,
        });
      };

      sourceNode.connect(scriptNode);
      scriptNode.connect(gainNode);
      gainNode.connect(ctx.destination);

      this.audioCtx = ctx;
      this.sourceNode = sourceNode;
      this.scriptNode = scriptNode;
      this.gainNode = gainNode;
    } catch {
      this.stopCapture();
      this.unsupported = true;
    }
  }

  private stopCapture(): void {
    try {
      if (this.scriptNode) {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
      }
      this.sourceNode?.disconnect();
      this.gainNode?.disconnect();
    } catch {
      // Ignore Web Audio teardown errors
    }
    this.scriptNode = null;
    this.sourceNode = null;
    this.gainNode = null;

    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      void ctx.close().catch(() => {});
    }
  }
}
