import type { SubtitleCue } from "../types/subtitle";

const TIMECODE_LINE_RE =
  /^\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3})(?:\s+.*)?$/;

function parseTimestampToSeconds(raw: string): number {
  const normalized = raw.trim().replace(",", ".");
  const parts = normalized.split(":");
  if (parts.length === 3) {
    const hours = Number.parseFloat(parts[0]);
    const minutes = Number.parseFloat(parts[1]);
    const seconds = Number.parseFloat(parts[2]);
    return hours * 3600 + minutes * 60 + seconds;
  }
  if (parts.length === 2) {
    const minutes = Number.parseFloat(parts[0]);
    const seconds = Number.parseFloat(parts[1]);
    return minutes * 60 + seconds;
  }
  return Number.NaN;
}

function cleanCueText(lines: string[]): string {
  return lines
    .join("\n")
    .replace(/\{\\[^}]*\}/g, "")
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
    .replace(/\r/g, "")
    .trim();
}

export function parseSrt(content: string): SubtitleCue[] {
  const normalized = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();

  if (!normalized) {
    return [];
  }

  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);

    if (lines.length === 0) continue;
    if (
      lines[0].startsWith("WEBVTT") ||
      lines[0].startsWith("NOTE") ||
      lines[0].startsWith("STYLE") ||
      lines[0].startsWith("REGION")
    ) {
      continue;
    }

    let timeLineIdx = lines.findIndex((line) => TIMECODE_LINE_RE.test(line));
    if (timeLineIdx === -1) continue;

    const match = TIMECODE_LINE_RE.exec(lines[timeLineIdx]);
    if (!match) continue;

    const start = parseTimestampToSeconds(match[1]);
    const end = parseTimestampToSeconds(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      continue;
    }

    const text = cleanCueText(lines.slice(timeLineIdx + 1));
    if (!text) continue;

    cues.push({
      id: `srt-${cues.length + 1}`,
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      text,
    });
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues.map((cue, index) => ({
    ...cue,
    id: `srt-${index + 1}`,
  }));
}

function formatSrtTimestamp(seconds: number): string {
  const clampedMs = Math.max(0, Math.round(seconds * 1000));
  const ms = clampedMs % 1000;
  const totalSec = Math.floor(clampedMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);

  const hh = String(hours).padStart(2, "0");
  const mm = String(min).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  const mmm = String(ms).padStart(3, "0");
  return `${hh}:${mm}:${ss},${mmm}`;
}

export function cuesToSrt(cues: SubtitleCue[]): string {
  return cues
    .map((cue, index) => {
      const startTs = formatSrtTimestamp(cue.start);
      const endTs = formatSrtTimestamp(Math.max(cue.end, cue.start + 0.05));
      return `${index + 1}\n${startTs} --> ${endTs}\n${cue.text}`;
    })
    .join("\n\n")
    .concat(cues.length > 0 ? "\n" : "");
}
