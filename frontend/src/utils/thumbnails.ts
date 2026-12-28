import { useEffect, useState } from "react";
import { useSettingsStore } from "../stores/settingsStore";

/** Evenly spaced pictures of a video, side by side in rows of ROW. */
export interface Thumbnails {
  sheet: HTMLCanvasElement;
  width: number;
  height: number;
  count: number;
  /** The picture from the middle of the video, for the list of files. */
  cover: string;
}

/** Browsers refuse very wide canvases. */
const ROW = 16;
/** Opening a project should show its first picture before this work starts. */
const START_DELAY = 1200;
const QUALITIES = ["low", "medium", "high"];

const loaded = new Map<string, Thumbnails | "loading" | "error">();
const listeners = new Set<() => void>();
const queue: string[] = [];
let running = false;

function unpack(data: ArrayBuffer): Thumbnails {
  const [width, height, count] = new Uint32Array(data, 0, 3);
  const sheet = document.createElement("canvas");
  sheet.width = width * Math.min(count, ROW);
  sheet.height = height * Math.ceil(count / ROW);
  const context = sheet.getContext("2d")!;
  const size = width * height * 4;
  for (let index = 0; index < count; index++) {
    const pixels = new Uint8ClampedArray(data, 12 + index * size, size);
    context.putImageData(new ImageData(pixels, width, height), (index % ROW) * width, Math.floor(index / ROW) * height);
  }
  const middle = document.createElement("canvas");
  middle.width = width;
  middle.height = height;
  const thumbnails = { sheet, width, height, count, cover: "" };
  drawThumbnail(middle.getContext("2d")!, thumbnails, 0.5, 0, 0, width, height);
  return { ...thumbnails, cover: middle.toDataURL("image/jpeg", 0.85) };
}

/** Draws the picture nearest to `position`, from 0 (start of the video) to 1 (its end). */
export function drawThumbnail(
  context: CanvasRenderingContext2D,
  { sheet, width, height, count }: Omit<Thumbnails, "cover">,
  position: number,
  x: number,
  y: number,
  drawWidth: number,
  drawHeight: number,
) {
  const index = Math.max(0, Math.min(count - 1, Math.floor(position * count)));
  const row = Math.floor(index / ROW);
  context.drawImage(sheet, (index % ROW) * width, row * height, width, height, x, y, drawWidth, drawHeight);
}

function runQueue() {
  const key = queue[0];
  if (running || !key) return;
  running = true;
  queue.shift();
  const [quality, path] = [key.slice(0, 1), key.slice(2)];
  window.mediaAPI
    .getThumbnails(path, Number(quality))
    .then((data) => loaded.set(key, unpack(data)))
    .catch((error) => {
      console.warn(`No thumbnails for ${path}:`, error);
      loaded.set(key, "error");
    })
    .finally(() => {
      running = false;
      listeners.forEach((listener) => listener());
      runQueue();
    });
}

/** Forget failed files so they are tried again (called when files have been found again). */
export function resetFailedThumbnails() {
  for (const [key, state] of loaded) if (state === "error") loaded.delete(key);
}

/** The pictures of a video in the quality from the settings, or null while there are none. */
export function useThumbnails(path: string): Thumbnails | null {
  const quality = useSettingsStore((state) => QUALITIES.indexOf(state.thumbnailQuality));
  const [thumbnails, setThumbnails] = useState<Thumbnails | null>(null);

  useEffect(() => {
    if (!path || typeof window.mediaAPI?.getThumbnails !== "function") {
      setThumbnails(null);
      return;
    }
    const key = `${quality}|${path}`;
    if (!loaded.has(key)) {
      loaded.set(key, "loading");
      window.setTimeout(() => {
        queue.push(key);
        runQueue();
      }, START_DELAY);
    }
    const update = () => {
      // Another quality is better than nothing until this one is ready.
      const state = [quality, 2, 1, 0]
        .map((other) => loaded.get(`${other}|${path}`))
        .find((entry) => typeof entry === "object");
      setThumbnails((state as Thumbnails | undefined) ?? null);
    };
    update();
    listeners.add(update);
    return () => {
      listeners.delete(update);
    };
  }, [path, quality]);

  return thumbnails;
}
