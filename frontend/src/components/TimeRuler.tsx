import { memo } from "react";
import { FRAME_RATE, formatTimecode, rulerSteps } from "../utils/timecode";
import { useTimelineView } from "../utils/timelineView";

/** Times and ticks for the visible part of the timeline, down to single frames. */
export default memo(function TimeRuler({
  pixelsPerSecond,
  duration,
}: {
  pixelsPerSecond: number;
  duration: number;
}) {
  const from = useTimelineView((view) => view.from);
  const to = useTimelineView((view) => view.to);
  const steps = rulerSteps(pixelsPerSecond);
  const pixelsPerFrame = pixelsPerSecond / FRAME_RATE;
  const lastFrame = Math.min(duration * FRAME_RATE, to / pixelsPerFrame);

  const marks = [];
  // Starts at a label, which may reach into the visible part.
  const first = Math.floor(from / pixelsPerFrame / steps.label) * steps.label;
  for (let frame = first; frame <= lastFrame; frame += steps.tick) {
    const left = frame * pixelsPerFrame;
    const isLabelled = frame % steps.label === 0;
    marks.push(
      <span
        key={frame}
        className={isLabelled ? "ruler-tick ruler-tick--major" : "ruler-tick"}
        style={{ left }}
      />,
    );
    if (isLabelled) {
      marks.push(
        <span key={`label-${frame}`} className="ruler-label" style={{ left }}>
          {formatTimecode(frame / FRAME_RATE)}
        </span>,
      );
    }
  }
  return <>{marks}</>;
});
