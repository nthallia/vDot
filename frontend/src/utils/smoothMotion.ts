import { getMediaPlaybackUrl } from "../services/mediaUrl";
import { useAppStore } from "../stores/appStore";
import { Clip } from "../types";

/**
 * Preview of frame blending and optical flow. The browser can only repeat frames, so the
 * renderer makes a small copy of the slowed-down part in the background, and the preview draws
 * that copy instead of the file. The file's own video element stays in charge of the time.
 */

/** "idle": the playhead is not near the clip, so nothing is being made for it. */
export type SmoothStatus = "off" | "idle" | "waiting" | "ready" | "failed";

interface Part {
  filePath: string;
  method: string;
  speed: number;
  /** Seconds of the source file that the copy covers. */
  start: number;
  end: number;
}

interface Copy extends Part {
  status: "ready" | "failed";
  url: string;
}

interface Wanted {
  part: Part;
  width: number;
  height: number;
}

const MAX_HEIGHT = 720;
const MAX_FRAME_RATE = 60;
/** Wait until a slider has come to rest. */
const SETTLE_MS = 700;
const RETRY_MS = 4000;
const TOLERANCE = 0.02;

const copies: Copy[] = [];
let wanted = new Map<string, Wanted>();
let running: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let version = 0;
const listeners = new Set<() => void>();

function notify() {
  version++;
  listeners.forEach((listener) => listener());
}

export function subscribeSmoothMotion(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const getSmoothMotionVersion = () => version;

function partOf(clip: Clip): Part | null {
  const method = clip.timeInterpolation || "frame-sampling";
  const speed = clip.playbackSpeed || 1;
  if (method === "frame-sampling" || Math.abs(speed - 1) < 0.001) return null;
  if (clip.isAudioClip || clip.isTextClip || clip.isEffectContainer) return null;
  const start = clip.trimStartTime || 0;
  return {
    filePath: clip._filePath || clip.filePath,
    method,
    speed,
    start,
    end: start + (clip.endTime - clip.startTime) * speed,
  };
}

/** A finished copy that contains the part, so that cutting a clip needs no new one. */
function findCopy(part: Part): Copy | undefined {
  return copies.find(
    (copy) =>
      copy.filePath === part.filePath &&
      copy.method === part.method &&
      Math.abs(copy.speed - part.speed) < 0.001 &&
      copy.start <= part.start + TOLERANCE &&
      copy.end >= part.end - TOLERANCE,
  );
}

/** Forget failed copies so that they are tried again. */
export function resetFailedSmoothCopies() {
  for (let index = copies.length - 1; index >= 0; index--) {
    if (copies[index].status === "failed") copies.splice(index, 1);
  }
}

const keyOf = (part: Part) =>
  [part.method, part.speed.toFixed(3), part.start.toFixed(3), part.end.toFixed(3), part.filePath].join("|");

export function getSmoothStatus(clip: Clip): SmoothStatus {
  const part = partOf(clip);
  if (!part) return "off";
  return findCopy(part)?.status ?? (wanted.has(keyOf(part)) ? "waiting" : "idle");
}

function schedule(delay: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(makeNext, delay);
}

async function makeNext() {
  timer = null;
  if (running) return;
  const next = [...wanted].find(([, { part }]) => !findCopy(part));
  if (!next) return;
  const [key, { part, width, height }] = next;
  running = key;
  try {
    const scale = Math.min(1, MAX_HEIGHT / height);
    const path = await window.mediaAPI.makeSmoothMotion({
      ...part,
      width: Math.max(2, Math.round((width * scale) / 2) * 2),
      height: Math.max(2, Math.round((height * scale) / 2) * 2),
      frameRate: Math.min(MAX_FRAME_RATE, useAppStore.getState().currentProject?.fps || 30),
    });
    // None: stopped, or an export is running. It is made later if it is still wanted.
    if (path) copies.push({ ...part, status: "ready", url: getMediaPlaybackUrl(path) });
    running = null;
    schedule(path ? 0 : RETRY_MS);
  } catch (error) {
    console.warn("The smooth motion preview could not be made:", error);
    copies.push({ ...part, status: "failed", url: "" });
    running = null;
    schedule(0);
  }
  notify();
}

/** Tells which clips are near the playhead; their copies are made one after the other. */
function want(next: Map<string, Wanted>) {
  const changed = next.size !== wanted.size || [...next.keys()].some((key) => !wanted.has(key));
  wanted = next;
  if (!changed) return;
  if (running && !wanted.has(running)) window.mediaAPI.stopSmoothMotion().catch(() => {});
  schedule(SETTLE_MS);
  notify();
}

/** The video elements that play the copies. */
export class SmoothPlayers {
  private players = new Map<string, { video: HTMLVideoElement; copy: Copy }>();

  private drop(clipId: string) {
    const player = this.players.get(clipId);
    if (!player) return;
    player.video.pause();
    player.video.removeAttribute("src");
    player.video.load();
    this.players.delete(clipId);
  }

  clear() {
    for (const clipId of [...this.players.keys()]) this.drop(clipId);
    want(new Map());
  }

  private position(clip: Clip, copy: Copy, time: number) {
    const offset = ((clip.trimStartTime || 0) - copy.start) / copy.speed;
    const inClip = Math.max(0, Math.min(clip.endTime - clip.startTime, time - clip.startTime));
    return Math.max(0, Math.min((copy.end - copy.start) / copy.speed - 0.02, offset + inClip));
  }

  /** Follows the timeline. `originals` are the elements that play the files themselves. */
  sync(clips: Clip[], originals: Map<string, HTMLVideoElement>, time: number, isPlaying: boolean) {
    const next = new Map<string, Wanted>();
    const used = new Set<string>();
    for (const clip of clips) {
      const part = partOf(clip);
      if (!part) continue;
      const original = originals.get(clip.id);
      if (original?.videoWidth) {
        next.set(keyOf(part), {
          part,
          width: original.videoWidth,
          height: original.videoHeight,
        });
      }
      const copy = findCopy(part);
      if (copy?.status !== "ready") continue;
      used.add(clip.id);

      let player = this.players.get(clip.id);
      if (player?.copy !== copy) {
        this.drop(clip.id);
        const video = document.createElement("video");
        video.muted = true;
        video.preload = "auto";
        video.playsInline = true;
        video.onerror = () => {
          copy.status = "failed";
          notify();
        };
        video.src = copy.url;
        player = { video, copy };
        this.players.set(clip.id, player);
      }
      const { video } = player!;
      const target = this.position(clip, copy, time);
      const running = isPlaying && time >= clip.startTime && time < clip.endTime;
      const behind = target - video.currentTime;
      if (running && !video.paused && Math.abs(behind) < 0.5) {
        // Catch up by playing a little faster or slower; a jump would stop the picture.
        video.playbackRate = Math.abs(behind) < 0.02 ? 1 : 1 + Math.max(-0.4, Math.min(0.4, behind * 3));
      } else if (!video.seeking && Math.abs(behind) > 0.012) {
        video.playbackRate = 1;
        video.currentTime = target + 0.001;
      }
      if (running && video.paused && video.readyState >= 2) video.play().catch(() => {});
      else if (!running && !video.paused) video.pause();
    }
    for (const clipId of [...this.players.keys()]) {
      if (!used.has(clipId)) this.drop(clipId);
    }
    want(next);
  }

  /** What to draw for a clip, or null while its copy is not at the right moment. */
  pictureFor(clip: Clip, time: number): HTMLVideoElement | null {
    const player = this.players.get(clip.id);
    if (!player || player.copy.status !== "ready") return null;
    const { video, copy } = player;
    if (video.readyState < 2 || video.seeking) return null;
    const part = partOf(clip);
    if (!part || findCopy(part) !== copy) return null;
    return Math.abs(video.currentTime - this.position(clip, copy, time)) < 0.25 ? video : null;
  }
}
