/** Projects run at this many frames per second. */
export const FRAME_RATE = 30;

const twoDigits = (value: number) => String(value).padStart(2, "0");

/** Hours, minutes, seconds and frames: 00:01:05:12. */
export function formatTimecode(seconds: number) {
  // The small addition keeps a frame's own time from being rounded down to the frame before.
  const frames = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds * FRAME_RATE + 0.01)) : 0;
  const total = Math.floor(frames / FRAME_RATE);
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60, frames % FRAME_RATE]
    .map(twoDigits)
    .join(":");
}

const SECOND = FRAME_RATE;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Distances between ruler marks that are easy to read, in frames. */
const STEPS = [
  ...[1, 2, 5, 10, 15],
  ...[1, 2, 5, 10, 15, 30].map((count) => count * SECOND),
  ...[1, 2, 5, 10, 15, 30].map((count) => count * MINUTE),
  ...[1, 2, 6, 12, 24].map((count) => count * HOUR),
];
const LABEL_DISTANCE = 96;
const TICK_DISTANCE = 7;

/** Frames between two labels, and between two ticks, for a zoom level. */
export function rulerSteps(pixelsPerSecond: number) {
  const pixelsPerFrame = pixelsPerSecond / FRAME_RATE;
  const label = STEPS.find((step) => step * pixelsPerFrame >= LABEL_DISTANCE) ?? STEPS[STEPS.length - 1];
  const tick =
    STEPS.find((step) => label % step === 0 && step * pixelsPerFrame >= TICK_DISTANCE) ?? label;
  return { label, tick: Math.min(tick, label) };
}
