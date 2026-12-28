import { useEffect, useState } from "react";
import type { Clip } from "../types";

/** Peak readings per second of source audio. Must match PEAKS_PER_SECOND in the renderer. */
const PEAKS_PER_SECOND = 100;
/** Stored value that means 0 dBFS. */
const FULL_SCALE = 32768;
/** Anything from here up is treated as clipping (16-bit audio tops out just below 1.0). */
export const CLIP_LEVEL = 0.9999;

/** Interleaved left/right peaks. Empty when the file has no audio. */
export type AudioPeaks = Uint16Array;
type PeaksState = AudioPeaks | "loading" | "error";

const peaksBySource = new Map<string, PeaksState>();
const listeners = new Set<() => void>();
const queue: string[] = [];
let running = 0;

const setPeaks = (source: string, state: PeaksState) => {
  peaksBySource.set(source, state);
  listeners.forEach((listener) => listener());
};

// Decoding is CPU-heavy, so only analyse two files at a time.
const runQueue = () => {
  while (running < 2 && queue.length > 0) {
    const source = queue.shift()!;
    const separator = source.indexOf("|");
    running += 1;
    window.mediaAPI
      .getAudioPeaks(source.slice(separator + 1), Number(source.slice(0, separator)))
      .then((buffer) => setPeaks(source, new Uint16Array(buffer)))
      .catch((error) => {
        console.error(`Could not read audio levels for ${source}:`, error);
        setPeaks(source, "error");
      })
      .finally(() => {
        running -= 1;
        runQueue();
      });
  }
};

const requestPeaks = (source: string) => {
  if (!source || peaksBySource.has(source) || typeof window.mediaAPI?.getAudioPeaks !== "function") return;
  peaksBySource.set(source, "loading");
  queue.push(source);
  runQueue();
};

/** Forget failed files so they are tried again (called when a project is cleared). */
export const resetFailedAudioPeaks = () => {
  for (const [source, state] of peaksBySource) {
    if (state === "error") peaksBySource.delete(source);
  }
};

export const subscribeToAudioPeaks = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Identifies the audio a clip plays: "<stream>|<file path>", or "" when it has no file. */
export const getClipAudioSource = (clip: Clip): string => {
  const path = clip._filePath || clip.filePath || "";
  return !path || /^(blob:|data:)/.test(path) ? "" : `${clip.audioStream || 0}|${path}`;
};

/** Real peak levels of an audio source (see getClipAudioSource); analysis starts on first use. */
export const useAudioPeaks = (source: string): PeaksState => {
  const [state, setState] = useState<PeaksState>(() => peaksBySource.get(source) ?? "loading");
  useEffect(() => {
    requestPeaks(source);
    const update = () => setState(peaksBySource.get(source) ?? (source ? "loading" : "error"));
    update();
    return subscribeToAudioPeaks(update);
  }, [source]);
  return state;
};

/** Audio fade multiplier from a clip's audioEffects. */
export function calcFadeMultiplier(
  audioEffects: any[] | undefined,
  timeInClip: number,
  clipDuration: number,
): number {
  let fade = 1;
  if (!audioEffects || audioEffects.length === 0) return fade;
  for (const effect of audioEffects) {
    if (effect.type === "fadeIn" && timeInClip < effect.duration) {
      fade = Math.min(fade, timeInClip / effect.duration);
    } else if (effect.type === "fadeOut") {
      const fadeStart = clipDuration - effect.duration;
      if (timeInClip >= fadeStart) {
        fade = Math.min(fade, 1 - (timeInClip - fadeStart) / effect.duration);
      }
    }
  }
  return Math.max(0, fade);
}

/** Highest left/right level (1 = 0 dBFS) between two source times. */
export const peakBetween = (peaks: AudioPeaks, from: number, to: number): [number, number] => {
  const last = peaks.length / 2 - 1;
  const start = Math.max(0, Math.floor(from * PEAKS_PER_SECOND));
  const end = Math.min(last, Math.max(start, Math.ceil(to * PEAKS_PER_SECOND) - 1));
  let left = 0;
  let right = 0;
  for (let i = start; i <= end; i++) {
    if (peaks[i * 2] > left) left = peaks[i * 2];
    if (peaks[i * 2 + 1] > right) right = peaks[i * 2 + 1];
  }
  return [left / FULL_SCALE, right / FULL_SCALE];
};

/**
 * Left/right level of a track between two timeline times, after clip volume, fades and track
 * volume. Returns the reason instead when the audio under the playhead has no readings.
 */
export const getTrackLevel = (
  clips: Clip[],
  trackNum: number,
  trackVolume: number,
  from: number,
  to: number,
): [number, number] | "loading" | "error" => {
  const audible: { clip: Clip; peaks: AudioPeaks }[] = [];
  for (const clip of clips) {
    if (!clip.isAudioClip || (clip.audioTrack || 1) !== trackNum) continue;
    if (clip.endTime <= from || clip.startTime >= to) continue;
    const peaks = peaksBySource.get(getClipAudioSource(clip));
    if (!peaks) return "loading";
    if (typeof peaks === "string") return peaks;
    audible.push({ clip, peaks });
  }

  // Only clips that sound at the same moment add up, so look at one reading at a time:
  // at a cut, the end of one clip must not be added to the start of the next.
  let left = 0;
  let right = 0;
  const slices = Math.max(1, Math.round((to - from) * PEAKS_PER_SECOND));
  const length = (to - from) / slices;
  for (let slice = 0; slice < slices; slice++) {
    const start = from + slice * length;
    const middle = start + length / 2;
    let sliceLeft = 0;
    let sliceRight = 0;
    for (const { clip, peaks } of audible) {
      if (middle < clip.startTime || middle >= clip.endTime) continue;
      const speed = clip.playbackSpeed || 1;
      const sourceTime = (time: number) =>
        (clip.trimStartTime || 0) + (Math.min(Math.max(time, clip.startTime), clip.endTime) - clip.startTime) * speed;
      const [l, r] = peakBetween(peaks, sourceTime(start), sourceTime(start + length));
      const gain =
        (clip.volume ?? 1) *
        trackVolume *
        calcFadeMultiplier(
          clip.audioEffects,
          middle - clip.startTime,
          clip.endTime - clip.startTime,
        );
      sliceLeft += l * gain;
      sliceRight += r * gain;
    }
    left = Math.max(left, sliceLeft);
    right = Math.max(right, sliceRight);
  }
  return [left, right];
};

export const toDecibels = (level: number) => (level > 0 ? 20 * Math.log10(level) : -Infinity);

export const formatDecibels = (level: number) => {
  const decibels = toDecibels(level);
  // Below the 16-bit noise floor there is nothing to hear.
  if (decibels < -96) return "−∞ dB";
  const text = Math.abs(decibels).toFixed(1);
  return `${text === "0.0" ? "" : decibels < 0 ? "−" : "+"}${text} dB`;
};
