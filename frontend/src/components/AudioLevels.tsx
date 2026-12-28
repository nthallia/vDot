import { memo, useEffect, useMemo, useRef } from "react";
import { useAppStore } from "../stores/appStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useTimelineView } from "../utils/timelineView";
import type { Clip } from "../types";
import {
  AudioPeaks,
  CLIP_LEVEL,
  calcFadeMultiplier,
  formatDecibels,
  getClipAudioSource,
  getTrackLevel,
  peakBetween,
  subscribeToAudioPeaks,
  toDecibels,
  useAudioPeaks,
} from "../utils/audioLevels";

const METER_FLOOR = -60;
const HOLD_SECONDS = 1.5;
const FALL_DB_PER_SECOND = 24;
const TICKS = [-48, -36, -24, -12, -6];

const meterPosition = (decibels: number) =>
  Math.max(0, Math.min(1, (decibels - METER_FLOOR) / -METER_FLOOR));

/**
 * Live left/right peak meter for one audio track. Draws straight to a canvas from the store so
 * playback does not re-render the timeline.
 */
export const TrackMeter = memo(function TrackMeter({ trackNum }: { trackNum: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readoutRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let frame = 0;
    let lastFrame = 0;
    let lastTime = useAppStore.getState().playbackState.currentTime;
    const bars = [METER_FLOOR, METER_FLOOR];
    const held = [0, 0];
    const heldAt = [0, 0];

    const draw = (problem: "loading" | "error" | null) => {
      const readout = readoutRef.current;
      if (readout) {
        const level = Math.max(held[0], held[1]);
        const text = problem === "loading" ? "…" : problem ? "n/a" : formatDecibels(level);
        if (readout.textContent !== text) readout.textContent = text;
        readout.classList.toggle("is-clipping", !problem && level >= CLIP_LEVEL);
      }
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;
      const dpr = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width === 0 || height === 0) return;
      if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = useSettingsStore.getState().theme === "light" ? "#A99588" : "#141110";
      ctx.fillRect(0, 0, width, height);
      const gradient = ctx.createLinearGradient(0, 0, width, 0);
      gradient.addColorStop(0, "#3fae6a");
      gradient.addColorStop(meterPosition(-18), "#5cc46a");
      gradient.addColorStop(meterPosition(-9), "#e2c04a");
      gradient.addColorStop(meterPosition(-3), "#e8813c");
      gradient.addColorStop(1, "#e5484d");
      const barHeight = (height - 1) / 2;
      for (let channel = 0; channel < 2; channel++) {
        const y = channel * (barHeight + 1);
        ctx.fillStyle = gradient;
        ctx.fillRect(0, y, meterPosition(bars[channel]) * width, barHeight);
        const hold = meterPosition(toDecibels(held[channel]));
        if (hold > 0) ctx.fillRect(Math.min(width - 2, hold * width), y, 2, barHeight);
      }
      ctx.fillStyle = "rgba(20, 17, 16, 0.65)";
      for (const tick of TICKS) ctx.fillRect(Math.round(meterPosition(tick) * width), 0, 1, height);
    };

    const step = (now: number) => {
      frame = 0;
      const { clips, playbackState, audioTrackVolumes } = useAppStore.getState();
      const time = playbackState.currentTime;
      const elapsed = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 0;
      lastFrame = now;
      const playing = playbackState.isPlaying;
      // While playing, cover everything since the last frame so no peak is skipped.
      const continuous = playing && time >= lastTime && time - lastTime < 0.5;
      const from = continuous ? Math.min(lastTime, time - 0.02) : time - 0.02;
      const level = getTrackLevel(
        clips,
        trackNum,
        audioTrackVolumes[trackNum] ?? 1,
        from,
        continuous ? time : time + 0.02,
      );
      lastTime = time;

      const current = typeof level === "string" ? [0, 0] : level;
      for (let channel = 0; channel < 2; channel++) {
        const decibels = Math.max(METER_FLOOR, toDecibels(current[channel]));
        if (!playing) {
          // Parked: show exactly what is under the playhead.
          bars[channel] = decibels;
          held[channel] = current[channel];
          heldAt[channel] = now;
          continue;
        }
        bars[channel] = Math.max(decibels, bars[channel] - FALL_DB_PER_SECOND * elapsed);
        if (current[channel] >= held[channel] || now - heldAt[channel] > HOLD_SECONDS * 1000) {
          held[channel] = current[channel];
          heldAt[channel] = now;
        }
      }
      draw(typeof level === "string" ? level : null);
      if (playing) schedule();
      else lastFrame = 0;
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(step);
    };

    schedule();
    const unsubscribeStore = useAppStore.subscribe((state, previous) => {
      if (
        state.playbackState !== previous.playbackState ||
        state.clips !== previous.clips ||
        state.audioTrackVolumes !== previous.audioTrackVolumes
      ) {
        schedule();
      }
    });
    const unsubscribePeaks = subscribeToAudioPeaks(schedule);
    const unsubscribeTheme = useSettingsStore.subscribe(schedule);
    const observer = new ResizeObserver(schedule);
    if (canvasRef.current) observer.observe(canvasRef.current);
    return () => {
      cancelAnimationFrame(frame);
      unsubscribeStore();
      unsubscribePeaks();
      unsubscribeTheme();
      observer.disconnect();
    };
  }, [trackNum]);

  return (
    <div
      className="timeline-track-meter"
      title="Peak level in dBFS (left and right), after clip volume, fades and track volume. 0 dB is the maximum; red means clipping. The Global slider only changes what you hear and is not included."
    >
      <canvas ref={canvasRef} className="timeline-track-meter__bars" />
      <span ref={readoutRef} className="timeline-track-meter__value" />
    </div>
  );
});

// Browsers refuse very wide canvases, so long clips are drawn in tiles.
const TILE_WIDTH = 4096;

const WaveformTile = memo(function WaveformTile({
  peaks,
  clip,
  gain,
  offset,
  width,
  clipWidth,
  height,
  color,
}: {
  peaks: AudioPeaks;
  clip: Clip;
  gain: number;
  offset: number;
  width: number;
  clipWidth: number;
  height: number;
  color: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(width * dpr);
    canvas.height = Math.ceil(height * dpr);
    ctx.scale(dpr, dpr);

    const duration = clip.endTime - clip.startTime;
    const speed = clip.playbackSpeed || 1;
    const trim = clip.trimStartTime || 0;
    const secondsPerPixel = duration / clipWidth;
    const middle = height / 2;
    for (let x = 0; x < width; x++) {
      const time = (offset + x) * secondsPerPixel;
      const [left, right] = peakBetween(
        peaks,
        trim + time * speed,
        trim + (time + secondsPerPixel) * speed,
      );
      const level = Math.max(left, right) * gain * calcFadeMultiplier(clip.audioEffects, time, duration);
      const half = Math.max(0.5, Math.min(1, level) * middle);
      ctx.fillStyle = level >= CLIP_LEVEL ? "#e5484d" : color;
      ctx.fillRect(x, middle - half, 1, half * 2);
    }
  }, [peaks, clip, gain, offset, width, clipWidth, height, color]);

  return (
    <canvas
      ref={canvasRef}
      style={{ position: "absolute", left: offset, top: 0, width, height }}
    />
  );
});

/** Waveform drawn from the clip's real audio, scaled by clip volume, fades and track volume. */
export const ClipWaveform = memo(function ClipWaveform({
  clip,
  width,
  height,
  trackVolume,
}: {
  clip: Clip;
  width: number;
  height: number;
  trackVolume: number;
}) {
  const peaks = useAudioPeaks(getClipAudioSource(clip));
  const color = useSettingsStore((state) => (state.theme === "light" ? "#1D4059" : "#c3dff2"));
  const left = (clip.startTime * width) / (clip.endTime - clip.startTime);
  const firstTile = useTimelineView((view) => Math.max(0, Math.floor((view.from - left) / TILE_WIDTH)));
  const lastOffset = useTimelineView((view) => Math.ceil((view.to - left) / TILE_WIDTH) * TILE_WIDTH);
  if (typeof peaks === "string" || width <= 0) return null;

  const tiles = [];
  for (let offset = firstTile * TILE_WIDTH; offset < Math.min(width, lastOffset); offset += TILE_WIDTH) {
    tiles.push(
      <WaveformTile
        key={offset}
        peaks={peaks}
        clip={clip}
        gain={(clip.volume ?? 1) * trackVolume}
        offset={offset}
        width={Math.min(TILE_WIDTH, width - offset)}
        clipWidth={width}
        height={height}
        color={color}
      />,
    );
  }
  return <div style={{ position: "absolute", inset: 0, opacity: 0.56, pointerEvents: "none" }}>{tiles}</div>;
});

/** The loudest moment of a clip, as text for its label. */
export const ClipPeakLabel = memo(function ClipPeakLabel({
  clip,
  trackVolume,
}: {
  clip: Clip;
  trackVolume: number;
}) {
  const peaks = useAudioPeaks(getClipAudioSource(clip));
  const label = useMemo(() => {
    if (peaks === "loading") return "reading levels…";
    if (peaks === "error") return "levels unavailable";
    if (peaks.length === 0) return "no audio";
    const duration = clip.endTime - clip.startTime;
    const speed = clip.playbackSpeed || 1;
    const trim = clip.trimStartTime || 0;
    const step = 0.01;
    let highest = 0;
    for (let time = 0; time < duration; time += step) {
      const [left, right] = peakBetween(peaks, trim + time * speed, trim + (time + step) * speed);
      highest = Math.max(
        highest,
        Math.max(left, right) * calcFadeMultiplier(clip.audioEffects, time, duration),
      );
    }
    return `peak ${formatDecibels(highest * (clip.volume ?? 1) * trackVolume)}`;
  }, [peaks, clip, trackVolume]);
  return <> · {label}</>;
});
