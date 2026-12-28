import { create } from "zustand";

export const PIXELS_PER_SECOND_AT_100 = 10;
export const MIN_ZOOM = 0.01;
/** Close enough to see single frames. */
export const MAX_ZOOM = 100;

export const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

// Scrolling only counts in steps, so that it does not redraw the timeline for every pixel.
const STEP = 512;

/**
 * The part of the timeline that is on screen, in pixels from its start. A long project that is
 * zoomed in to single frames is millions of pixels wide; only this part of it is drawn in detail.
 */
export const useTimelineView = create<{ from: number; to: number }>(() => ({ from: 0, to: 4096 }));

export function setTimelineView(left: number, width: number) {
  const from = Math.max(0, (Math.floor(left / STEP) - 1) * STEP);
  const to = (Math.ceil((left + width) / STEP) + 1) * STEP;
  const current = useTimelineView.getState();
  if (current.from !== from || current.to !== to) useTimelineView.setState({ from, to });
}
