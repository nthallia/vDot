import { memo, useEffect, useRef } from "react";
import type { Clip } from "../types";
import { mediaPathOf } from "../services/mediaLinks";
import { drawThumbnail, useThumbnails } from "../utils/thumbnails";
import { useTimelineView } from "../utils/timelineView";

/** The pictures inside a video clip on the timeline. Only the part on screen is drawn. */
export const ClipFilmstrip = memo(function ClipFilmstrip({
  clip,
  sourceDuration,
  left,
  width,
  height,
}: {
  clip: Clip;
  /** Length of the whole file in seconds. */
  sourceDuration: number;
  left: number;
  width: number;
  height: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const thumbnails = useThumbnails(mediaPathOf(clip));
  const from = useTimelineView((view) => Math.max(0, Math.min(width, view.from - left)));
  const to = useTimelineView((view) => Math.max(0, Math.min(width, view.to - left)));

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context || !thumbnails || to <= from) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.ceil((to - from) * scale);
    canvas.height = Math.ceil(height * scale);
    context.setTransform(scale, 0, 0, scale, -from * scale, 0);
    context.imageSmoothingQuality = "high";
    const step = (height * thumbnails.width) / thumbnails.height;
    const seconds = ((clip.endTime - clip.startTime) * (clip.playbackSpeed || 1)) / width;
    for (let x = Math.floor(from / step) * step; x < to; x += step) {
      const time = (clip.trimStartTime || 0) + (x + step / 2) * seconds;
      drawThumbnail(context, thumbnails, time / sourceDuration, x, 0, step, height);
    }
  }, [
    thumbnails,
    from,
    to,
    width,
    height,
    sourceDuration,
    clip.startTime,
    clip.endTime,
    clip.trimStartTime,
    clip.playbackSpeed,
  ]);

  if (!thumbnails || to <= from) return null;
  return (
    <canvas
      ref={canvasRef}
      className="timeline-video-strip"
      aria-hidden="true"
      style={{ left: `${from}px`, width: `${to - from}px`, height: `${height}px` }}
    />
  );
});

/** One picture of the video, or `children` when it has none. */
export function FileCover({ path, children }: { path: string; children: React.ReactNode }) {
  const thumbnails = useThumbnails(path);
  return thumbnails ? <img src={thumbnails.cover} alt="" /> : <>{children}</>;
}
