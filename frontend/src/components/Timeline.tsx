import { useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback, memo, useDeferredValue } from "react";
import { useAppStore } from "../stores/appStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useDialogStore } from "../stores/dialogStore";
import { getVideoEngine } from "../services/VideoEngineService";
import { mediaPathOf } from "../services/mediaLinks";
import { Clip } from "../types";
import { Video, Volume2, Link2 } from "lucide-react";
import {
  addMediaToTimeline,
  duplicateClipGroup,
  getLinkedClips,
  splitClipGroup,
} from "../utils/clipGroups";
import { FRAME_RATE, rulerSteps } from "../utils/timecode";
import { PIXELS_PER_SECOND_AT_100, setTimelineView } from "../utils/timelineView";
import { ClipFilmstrip } from "./Filmstrip";
import { ClipPeakLabel, ClipWaveform, TrackMeter } from "./AudioLevels";
import TimeRuler from "./TimeRuler";

// --- Performance-optimized sub-components ---

// Memoized Playhead: isolates 60fps currentTime updates from the main Timeline.
// During playback, only this tiny component re-renders, not the entire Timeline.
const Playhead = memo(function Playhead({
  pixelsPerSecond,
  dragging,
  onMouseDown,
}: {
  pixelsPerSecond: number;
  dragging: boolean;
  onMouseDown: (e: React.MouseEvent) => void;
}) {
  const currentTime = useAppStore((state) => state.playbackState.currentTime);

  return (
    <div
      onMouseDown={onMouseDown}
      style={{
        position: "absolute",
        left: 0,
        top: "-6px",
        bottom: "-999px",
        width: "2px",
        background: "var(--blue)",
        zIndex: 100,
        cursor: dragging ? "grabbing" : "grab",
        pointerEvents: "auto",
        transform: `translateX(${currentTime * pixelsPerSecond}px)`,
        willChange: "transform",
      }}
    >
      <div
        style={{
          position: "absolute",
          top: "6px",
          left: "-6px",
          width: "14px",
          height: "14px",
          background: "var(--blue)",
          borderRadius: "50%",
          border: "2px solid var(--panel)",
          cursor: dragging ? "grabbing" : "grab",
          boxShadow: "0 2px 4px rgba(0,0,0,0.3)",
        }}
      />
    </div>
  );
});

// Counter to ensure unique clip IDs

export default function Timeline() {
  // Get UI scale for mouse position correction
  const uiScale = useSettingsStore((state) => state.uiScale);
  const { showAlert } = useDialogStore();

  // (A single object selector creates a new reference every render, defeating Zustand's equality check)
  const clips = useAppStore((state) => state.clips);
  const mediaFiles = useAppStore((state) => state.mediaFiles);
  const missingMedia = useAppStore((state) => state.missingMedia);
  const isMissing = (clip: Clip) => missingMedia.length > 0 && missingMedia.includes(mediaPathOf(clip));
  const updateClip = useAppStore((state) => state.updateClip);
  const updateClipNoHistory = useAppStore((state) => state.updateClipNoHistory);
  const createUndoSnapshot = useAppStore((state) => state.createUndoSnapshot);
  const setSelectedClip = useAppStore((state) => state.setSelectedClip);
  const selectedClipId = useAppStore((state) => state.selectedClipId);
  const selectedClipIds = useAppStore((state) => state.selectedClipIds);
  const addToSelection = useAppStore((state) => state.addToSelection);
  const clearSelection = useAppStore((state) => state.clearSelection);
  // playbackState is not selected here, it updates at 60fps during playback
  // and was causing the entire 2700-line Timeline to re-render every frame.
  // The Playhead component now reads currentTime directly from the store.
  // Event handlers use useAppStore.getState() to access playback state on demand.
  const magnetEnabled = useAppStore((state) => state.magnetEnabled);
  const inMarker = useAppStore((state) => state.inMarker);
  const outMarker = useAppStore((state) => state.outMarker);
  const timelineZoom = useAppStore((state) => state.timelineZoom);
  const batchUpdateClips = useAppStore((state) => state.batchUpdateClips);
  const audioTrackVolumes = useAppStore((state) => state.audioTrackVolumes);
  const setAudioTrackVolume = useAppStore((state) => state.setAudioTrackVolume);
  const videoTracks = useAppStore((state) => state.videoTracks);
  const audioTracks = useAppStore((state) => state.audioTracks);
  const addVideoTrack = useAppStore((state) => state.addVideoTrack);
  const addAudioTrack = useAppStore((state) => state.addAudioTrack);
  const removeVideoTrack = useAppStore((state) => state.removeVideoTrack);
  const removeAudioTrack = useAppStore((state) => state.removeAudioTrack);

  const [draggingClip, setDraggingClip] = useState<string | null>(null);
  const [draggingPlayhead, setDraggingPlayhead] = useState(false);
  const [trackHeights, setTrackHeights] = useState<Record<string, number>>({
    "video-0": 97,
    "audio-1": 60,
  });
  const [trackHeaderWidth, setTrackHeaderWidth] = useState(() =>
    typeof window !== "undefined" && window.innerWidth <= 860 ? 148 : 188,
  );
  const trackHeaderWidthRef = useRef(trackHeaderWidth);
  // Snap indicator state - shows visual line when magnet snaps
  const [snapIndicator, setSnapIndicator] = useState<{
    visible: boolean;
    position: number; // time position in seconds
    edge: "start" | "end"; // which edge snapped
  } | null>(null);

  const timelineRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const timelineSectionRef = useRef<HTMLElement>(null);

  // Scroll-based virtualization removed. It was the main source of scroll jank:
  // every scroll event triggered setScrollViewport() → full React re-render of the entire
  // 2700-line component. Native browser scrolling is compositor-level and runs at 120fps
  // without any JavaScript. For typical projects (5-50 clips), rendering all clips is trivial.

  // Ref for debouncing audio volume updates
  const audioVolumeTimeouts = useRef<Record<number, number | null>>({});

  // Handle ESC key to deselect clips
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedClip(null);
        clearSelection();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [setSelectedClip, clearSelection]);

  const sourceDurations = useMemo(
    () => new Map(mediaFiles.map((file) => [mediaPathOf(file), file.duration])),
    [mediaFiles],
  );

  const maxClipEnd = clips.reduce(
    (max, clip) => Math.max(max, clip.endTime),
    60,
  );
  const TIMELINE_DURATION = Math.max(120, Math.ceil(maxClipEnd / 60) * 60);
  // Defer zoom value so layout updates don't block user interaction
  const deferredZoom = useDeferredValue(timelineZoom);
  const PIXELS_PER_SECOND = PIXELS_PER_SECOND_AT_100 * deferredZoom;

  // Tells the ruler and the waveforms which part to draw.
  const updateView = useCallback(() => {
    const section = timelineSectionRef.current;
    if (section) setTimelineView(section.scrollLeft, section.clientWidth);
  }, []);
  useEffect(() => {
    const section = timelineSectionRef.current;
    if (!section) return;
    const observer = new ResizeObserver(updateView);
    observer.observe(section);
    section.addEventListener("scroll", updateView, { passive: true });
    return () => {
      observer.disconnect();
      section.removeEventListener("scroll", updateView);
    };
  }, [updateView]);

  // Zooming keeps the playhead where it is on screen, or the middle when the playhead is not visible.
  const lastPixelsPerSecond = useRef(PIXELS_PER_SECOND);
  useLayoutEffect(() => {
    const section = timelineSectionRef.current;
    const before = lastPixelsPerSecond.current;
    lastPixelsPerSecond.current = PIXELS_PER_SECOND;
    if (!section || before === PIXELS_PER_SECOND) return;
    const width = section.clientWidth - trackHeaderWidth;
    const playhead = useAppStore.getState().playbackState.currentTime;
    const position = playhead * before - section.scrollLeft;
    const anchor =
      position >= 0 && position <= width ? playhead : (section.scrollLeft + width / 2) / before;
    section.scrollLeft += anchor * (PIXELS_PER_SECOND - before);
    updateView();
  }, [PIXELS_PER_SECOND, trackHeaderWidth, updateView]);
  const SNAP_THRESHOLD = 15; // Pixels threshold for magnet snapping


  // Memoize per-track clip maps (dynamic tracks)
  const videoTrackClips = useMemo(() => {
    const map: Record<number, Clip[]> = {};
    for (const t of videoTracks) map[t] = [];
    for (const clip of clips) {
      if (!clip.isAudioClip && map[clip.trackIndex] !== undefined) {
        map[clip.trackIndex].push(clip);
      }
    }
    return map;
  }, [clips, videoTracks]);

  const audioTrackClips = useMemo(() => {
    const map: Record<number, Clip[]> = {};
    for (const t of audioTracks) map[t] = [];
    for (const clip of clips) {
      if (clip.isAudioClip && clip.audioTrack !== undefined && map[clip.audioTrack] !== undefined) {
        map[clip.audioTrack].push(clip);
      }
    }
    return map;
  }, [clips, audioTracks]);

  // Ensure trackHeights exist for all tracks
  useEffect(() => {
    setTrackHeights((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const t of videoTracks) {
        const key = `video-${t}`;
        if (next[key] === undefined) { next[key] = 97; changed = true; }
      }
      for (const t of audioTracks) {
        const key = `audio-${t}`;
        if (next[key] === undefined) { next[key] = 60; changed = true; }
      }
      return changed ? next : prev;
    });
  }, [videoTracks, audioTracks]);

  const handleSplitClip = () => {
    // Get the latest clip data directly from store to ensure we have current properties
    const allClips = useAppStore.getState().clips;
    const selectedClip = allClips.find((c) => c.id === selectedClipId);
    if (!selectedClip) {
      showAlert("Please select a clip to split", { title: "No Clip Selected", variant: "warning" });
      return;
    }

    const splitTime = useAppStore.getState().playbackState.currentTime;
    if (
      splitTime <= selectedClip.startTime ||
      splitTime >= selectedClip.endTime
    ) {
      showAlert("Playhead must be within the selected clip to split", { title: "Invalid Position", variant: "warning" });
      return;
    }


    const split = splitClipGroup(allClips, selectedClip, splitTime);
    batchUpdateClips(() => split.clips);
    const videoEngine = getVideoEngine();
    allClips
      .filter((c) => !split.clips.some((kept) => kept.id === c.id))
      .forEach((c) => videoEngine.removeClip(c.id));
    split.clips
      .filter((c) => !allClips.some((old) => old.id === c.id))
      .forEach((c) => videoEngine.syncClip(c));

    // Select the second part of the clip
    setSelectedClip(split.selectedId);
  };

  const handleDuplicateClip = () => {
    const selectedClip = clips.find((c) => c.id === selectedClipId);
    if (!selectedClip) {
      showAlert("Please select a clip to duplicate", { title: "No Clip Selected", variant: "warning" });
      return;
    }

    const copies = duplicateClipGroup(clips, selectedClip);
    batchUpdateClips((current) => [...current, ...copies]);
    const videoEngine = getVideoEngine();
    copies.forEach((copy) => videoEngine.syncClip(copy));

  };

  // Handle playhead dragging
  const handlePlayheadMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDraggingPlayhead(true);

    // Throttle playhead updates to reduce lag with large files
    let lastUpdateTime = 0;
    const THROTTLE_MS = 16; // ~60fps max update rate

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const now = Date.now();
      if (now - lastUpdateTime < THROTTLE_MS) {
        return; // Skip this update to throttle
      }
      lastUpdateTime = now;

      if (rulerRef.current) {
        const rect = rulerRef.current.getBoundingClientRect();
        const x = (moveEvent.clientX - rect.left) / uiScale;
        const time = Math.max(
          0,
          Math.min(x / PIXELS_PER_SECOND, TIMELINE_DURATION),
        );
        useAppStore.getState().setPlaybackState({ currentTime: time });
        getVideoEngine().seek(time);
      }
    };

    const handleMouseUp = () => {
      setDraggingPlayhead(false);
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  // Handle clicking on ruler to seek
  const handleRulerClick = (e: React.MouseEvent) => {
    if (rulerRef.current && !draggingPlayhead) {
      const rect = rulerRef.current.getBoundingClientRect();
      const x = (e.clientX - rect.left) / uiScale;
      const time = Math.max(
        0,
        Math.min(x / PIXELS_PER_SECOND, TIMELINE_DURATION),
      );
      useAppStore.getState().setPlaybackState({ currentTime: time });
      getVideoEngine().seek(time);
    }
  };

  // Handle track height resizing
  const handleTrackResizeStart = (e: React.MouseEvent, trackId: string) => {
    e.preventDefault();
    e.stopPropagation();

    const startY = e.clientY;
    const startHeight = trackHeights[trackId];

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const deltaY = moveEvent.clientY - startY;
      const newHeight = Math.max(40, Math.min(200, startHeight + deltaY)); // Min 40px, max 200px

      setTrackHeights((prev) => ({
        ...prev,
        [trackId]: newHeight,
      }));
    };

    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  const getMaxTrackHeaderWidth = () => {
    const containerWidth = timelineSectionRef.current?.clientWidth ?? window.innerWidth;
    return Math.max(180, Math.min(420, containerWidth - 180));
  };

  const handleTrackHeaderResizeStart = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();

    const startX = e.clientX;
    const startWidth = trackHeaderWidthRef.current;
    const maxWidth = getMaxTrackHeaderWidth();
    let pendingWidth = startWidth;
    let animationFrame: number | null = null;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = (moveEvent.clientX - startX) / uiScale;
      pendingWidth = Math.round(Math.max(128, Math.min(maxWidth, startWidth + deltaX)));
      trackHeaderWidthRef.current = pendingWidth;

      if (animationFrame === null) {
        animationFrame = requestAnimationFrame(() => {
          timelineSectionRef.current?.style.setProperty(
            "--timeline-track-header-width",
            `${pendingWidth}px`,
          );
          animationFrame = null;
        });
      }
    };

    const handleMouseUp = () => {
      if (animationFrame !== null) cancelAnimationFrame(animationFrame);
      timelineSectionRef.current?.style.setProperty(
        "--timeline-track-header-width",
        `${pendingWidth}px`,
      );
      setTrackHeaderWidth(pendingWidth);
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  const renderTrackHeaderResizer = () => (
    <div
      className="timeline-column-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize track headers"
      aria-valuemin={128}
      aria-valuemax={getMaxTrackHeaderWidth()}
      aria-valuenow={trackHeaderWidth}
      tabIndex={0}
      title="Drag to resize track headers"
      onMouseDown={handleTrackHeaderResizeStart}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          const nextWidth = Math.max(128, trackHeaderWidthRef.current - 16);
          trackHeaderWidthRef.current = nextWidth;
          setTrackHeaderWidth(nextWidth);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          const nextWidth = Math.min(getMaxTrackHeaderWidth(), trackHeaderWidthRef.current + 16);
          trackHeaderWidthRef.current = nextWidth;
          setTrackHeaderWidth(nextWidth);
        }
      }}
    />
  );

  // Helper function for magnet snapping - returns snap info for visual feedback
  interface SnapResult {
    snappedTime: number;
    didSnap: boolean;
    snapTarget: number | null;
  }

  const findSnapTarget = (
    time: number,
    ignoredIds: string[],
  ): SnapResult => {
    if (!magnetEnabled) {
      return { snappedTime: time, didSnap: false, snapTarget: null };
    }

    // Get fresh clips from store to avoid stale closure
    const currentClips = useAppStore.getState().clips;
    const currentPlaybackState = useAppStore.getState().playbackState;
    const currentInMarker = useAppStore.getState().inMarker;
    const currentOutMarker = useAppStore.getState().outMarker;

    const snapThresholdTime = SNAP_THRESHOLD / PIXELS_PER_SECOND;

    // Collect all snap targets
    const snapTargets: number[] = [];

    // Add playhead position (high priority)
    snapTargets.push(currentPlaybackState.currentTime);

    // Add IN/OUT markers
    if (currentInMarker !== null) snapTargets.push(currentInMarker);
    if (currentOutMarker !== null) snapTargets.push(currentOutMarker);

    // Add all other clip edges (excluding the dragged clip and its linked clips)
    // This includes all clips (video and audio)
    currentClips.forEach((c) => {
      if (!ignoredIds.includes(c.id)) {
        snapTargets.push(c.startTime);
        snapTargets.push(c.endTime);
      }
    });

    // Find closest snap target
    let closestTarget: number | null = null;
    let minDistance = snapThresholdTime;

    snapTargets.forEach((target) => {
      const distance = Math.abs(time - target);
      if (distance < minDistance) {
        minDistance = distance;
        closestTarget = target;
      }
    });

    if (closestTarget !== null) {
      return {
        snappedTime: closestTarget,
        didSnap: true,
        snapTarget: closestTarget,
      };
    }

    return { snappedTime: time, didSnap: false, snapTarget: null };
  };

  // Legacy wrapper for compatibility
  const applyMagnetSnapping = (
    time: number,
    ignoredIds: string[],
  ): number => {
    return findSnapTarget(time, ignoredIds).snappedTime;
  };

  const handleClipMouseDown = (
    e: React.MouseEvent,
    clipId: string,
    clip: any,
  ) => {
    e.preventDefault();

    // Left click for selection
    if (e.button === 0) {
      if (e.shiftKey) {
        if (!selectedClipIds.includes(clipId)) {
          addToSelection(clipId);
        }
      } else {
        clearSelection();
        addToSelection(clipId);
      }
      setSelectedClip(clipId);
      return; // Done with selection
    }

    // Middle click for dragging
    if (e.button === 1) {
      // Also select the clip you're about to drag
      if (!selectedClipIds.includes(clipId)) {
        clearSelection();
        addToSelection(clipId);
        setSelectedClip(clipId);
      }

      setDraggingClip(clipId);

      // Create undo snapshot before drag starts (saves current state to undo history)
      createUndoSnapshot();

      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const dragOffset = (e.clientX - rect.left) / uiScale;
      const startY = e.clientY;

      // Linked clips move along and keep their distance to this one
      const linkedClips = getLinkedClips(useAppStore.getState().clips, clip);
      const movedIds = [clipId, ...linkedClips.map((c) => c.id)];
      const earliestStart =
        clip.startTime - Math.min(clip.startTime, ...linkedClips.map((c) => c.startTime));

      // Throttle clip drag updates to reduce lag with large files
      let lastDragUpdateTime = 0;
      const DRAG_THROTTLE_MS = 16; // ~60fps max update rate

      // Cache bounding rect at drag start to avoid layout recalc on every mousemove
      const cachedLaneRect = timelineRef.current?.getBoundingClientRect();

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const now = Date.now();
        if (now - lastDragUpdateTime < DRAG_THROTTLE_MS) {
          return; // Skip this update to throttle
        }
        lastDragUpdateTime = now;

        if (cachedLaneRect) {
          const laneRect = cachedLaneRect;
          const newX =
            (moveEvent.clientX - laneRect.left) / uiScale - dragOffset;
          let newStartTime = Math.max(0, newX / PIXELS_PER_SECOND);
          const clipDuration = clip.endTime - clip.startTime;

          // Apply magnet snapping - check both start and end edges
          // and use whichever gives a closer snap
          if (magnetEnabled) {
            // Try snapping start time (left edge)
            const startSnapResult = findSnapTarget(
              newStartTime,
              movedIds,
            );

            // Try snapping end time (right edge)
            const newEndTime = newStartTime + clipDuration;
            const endSnapResult = findSnapTarget(
              newEndTime,
              movedIds,
            );

            const startSnapDistance = Math.abs(
              startSnapResult.snappedTime - newStartTime,
            );
            const endSnapDistance = Math.abs(
              endSnapResult.snappedTime - newEndTime,
            );

            // Use whichever snap is closer (if any snap occurred)
            if (
              startSnapResult.didSnap &&
              (!endSnapResult.didSnap || startSnapDistance <= endSnapDistance)
            ) {
              // Start edge snapped - show visual indicator
              newStartTime = startSnapResult.snappedTime;
              setSnapIndicator({
                visible: true,
                position: startSnapResult.snapTarget!,
                edge: "start",
              });
            } else if (endSnapResult.didSnap) {
              // End edge snapped - adjust startTime so endTime lands on snap point
              newStartTime = endSnapResult.snappedTime - clipDuration;
              setSnapIndicator({
                visible: true,
                position: endSnapResult.snapTarget!,
                edge: "end",
              });
            } else {
              // No snap - hide indicator
              setSnapIndicator(null);
            }
          } else {
            // Magnet disabled - hide indicator
            setSnapIndicator(null);
          }

          // Detect vertical movement for track switching (dynamic tracks)
          const deltaY = moveEvent.clientY - startY;
          const TRACK_HEIGHT = 77; // Approximate track height
          const trackSteps = Math.round(deltaY / TRACK_HEIGHT);

          newStartTime = Math.max(earliestStart, newStartTime);
          let updates: any = {
            startTime: newStartTime,
            endTime: newStartTime + clipDuration,
          };

          if (trackSteps !== 0) {
            const currentVideoTracks = useAppStore.getState().videoTracks;
            const currentAudioTracks = useAppStore.getState().audioTracks;

            if (clip.isAudioClip) {
              const currentAudioTrack = clip.audioTrack || 1;
              const currentIdx = currentAudioTracks.indexOf(currentAudioTrack);
              const newIdx = Math.max(0, Math.min(currentAudioTracks.length - 1, currentIdx + trackSteps));
              if (newIdx !== currentIdx) {
                updates.audioTrack = currentAudioTracks[newIdx];
              }
            } else {
              const currentTrackIdx = clip.trackIndex ?? 0;
              const currentIdx = currentVideoTracks.indexOf(currentTrackIdx);
              const newIdx = Math.max(0, Math.min(currentVideoTracks.length - 1, currentIdx + trackSteps));
              if (newIdx !== currentIdx) {
                updates.trackIndex = currentVideoTracks[newIdx];
              }
            }
          }

          // Update the dragged clip without creating undo history
          updateClipNoHistory(clipId, updates);

          // Move linked clips together (only horizontal movement)
          const moved = newStartTime - clip.startTime;
          for (const linked of linkedClips) {
            updateClipNoHistory(linked.id, {
              startTime: linked.startTime + moved,
              endTime: linked.endTime + moved,
            });
          }
        }
      };

      const handleMouseUp = () => {
        setDraggingClip(null);
        setSnapIndicator(null); // Hide snap indicator when drag ends
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);

        const videoEngine = getVideoEngine();
        // Use getState() for fresh clip data after drag (closure has stale pre-drag data)
        const freshClips = useAppStore.getState().clips;
        const updatedClip = freshClips.find((c) => c.id === clipId);
        if (updatedClip) {
          videoEngine.sendCommand("UPDATE_CLIP", {
            clipId: updatedClip.id,
            startTime: updatedClip.startTime,
            endTime: updatedClip.endTime,
            duration: updatedClip.endTime - updatedClip.startTime,
            trimStartTime: updatedClip.trimStartTime || 0,
          });
        }

        for (const { id } of linkedClips) {
          const updatedLinkedClip = freshClips.find((c) => c.id === id);
          if (updatedLinkedClip) {
            videoEngine.sendCommand("UPDATE_CLIP", {
              clipId: updatedLinkedClip.id,
              startTime: updatedLinkedClip.startTime,
              endTime: updatedLinkedClip.endTime,
              duration: updatedLinkedClip.endTime - updatedLinkedClip.startTime,
              trimStartTime: updatedLinkedClip.trimStartTime || 0,
            });
          }
        }

        // Sync final state to ProjectManager after drag completes
        useAppStore.getState().syncProjectState();
      };

      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
    }
  };

  const handleResizeStart = (
    e: React.MouseEvent,
    clipId: string,
    clip: any,
    edge: "left" | "right",
  ) => {
    e.preventDefault();
    e.stopPropagation();

    // Create undo snapshot before resize starts (saves current state to undo history)
    createUndoSnapshot();

    const originalDuration = clip.duration;
    const initialTrimStart = clip.trimStartTime || 0;

    // Linked clips are resized together
    const linkedClips = getLinkedClips(useAppStore.getState().clips, clip);

    // Cache bounding rect at resize start to avoid layout recalc on every mousemove
    const cachedLaneRect = timelineRef.current?.getBoundingClientRect();

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (cachedLaneRect) {
        const laneRect = cachedLaneRect;
        const mouseX = (moveEvent.clientX - laneRect.left) / uiScale;
        const mouseTime = mouseX / PIXELS_PER_SECOND;

        if (edge === "left") {
          const originalStartTime = clip.startTime;
          const maxStartTime = clip.endTime - 0.5; // Ensure clip has a minimum duration
          const newStartTime = applyMagnetSnapping(
            Math.max(0, Math.min(mouseTime, maxStartTime)),
            [clipId, ...linkedClips.map((c) => c.id)],
          );

          const timeTrimmed = newStartTime - originalStartTime;
          const newTrimStartTime = initialTrimStart + timeTrimmed;

          // Prevent trimming beyond the original clip's duration
          if (newTrimStartTime >= 0 && newTrimStartTime < originalDuration) {
            // Update without creating undo history (snapshot already saved at start)
            updateClipNoHistory(clipId, {
              startTime: newStartTime,
              trimStartTime: newTrimStartTime,
            });

            // Resize linked clips together
            for (const linkedClip of linkedClips) {
              const linkedTrimStart = (linkedClip.trimStartTime || 0) + timeTrimmed;
              if (linkedTrimStart >= 0 && linkedTrimStart < linkedClip.duration) {
                updateClipNoHistory(linkedClip.id, {
                  startTime: newStartTime,
                  trimStartTime: linkedTrimStart,
                });
              }
            }
          }
        } else {
          // Right edge: can't exceed original media duration minus trim start
          const availableDuration = originalDuration - initialTrimStart;
          const maxEndTime = clip.startTime + availableDuration;
          const newEndTime = Math.max(
            clip.startTime + 0.5,
            Math.min(mouseTime, maxEndTime),
          );
          // Update without creating undo history (snapshot already saved at start)
          updateClipNoHistory(clipId, { endTime: newEndTime });

          // Resize linked clips together
          for (const linkedClip of linkedClips) {
            const linkedAvailable = linkedClip.duration - (linkedClip.trimStartTime || 0);
            const linkedMaxEnd = linkedClip.startTime + linkedAvailable;
            const linkedNewEnd = Math.max(
              linkedClip.startTime + 0.5,
              Math.min(newEndTime, linkedMaxEnd),
            );
            updateClipNoHistory(linkedClip.id, { endTime: linkedNewEnd });
          }
        }
      }
    };

    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);

      const videoEngine = getVideoEngine();
      // Use getState() for fresh clip data after resize (closure has stale pre-resize data)
      const freshClips = useAppStore.getState().clips;
      const updatedClip = freshClips.find((c) => c.id === clipId);
      if (updatedClip) {
        videoEngine.sendCommand("UPDATE_CLIP", {
          clipId: updatedClip.id,
          startTime: updatedClip.startTime,
          endTime: updatedClip.endTime,
          duration: updatedClip.endTime - updatedClip.startTime,
          trimStartTime: updatedClip.trimStartTime || 0,
        });

        // Sync linked audio/video clips
        for (const { id } of linkedClips) {
          const syncLinked = freshClips.find((c) => c.id === id);
          if (syncLinked) {
            videoEngine.sendCommand("UPDATE_CLIP", {
              clipId: syncLinked.id,
              startTime: syncLinked.startTime,
              endTime: syncLinked.endTime,
              duration: syncLinked.endTime - syncLinked.startTime,
              trimStartTime: syncLinked.trimStartTime || 0,
            });
          }
        }
      }
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  const formatClipDuration = (seconds: number) => {
    if (seconds < 60) {
      return `${seconds.toFixed(1)}s`;
    }
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${String(secs).padStart(2, "0")}`;
  };

  // Handle drop from media library
  const handleDrop = (
    e: React.DragEvent,
    trackIndex: number,
    isAudioTrack: boolean,
    audioTrack?: number,
  ) => {
    e.preventDefault();
    e.stopPropagation();

    try {
      const fileData = e.dataTransfer.getData("application/json");
      if (!fileData) return;

      const file = JSON.parse(fileData);

      // Calculate drop position based on mouse X position
      if (timelineRef.current) {
        const rect = timelineRef.current.getBoundingClientRect();
        const x = (e.clientX - rect.left) / uiScale;
        const startTime = Math.max(0, x / PIXELS_PER_SECOND);
        // Audio always lands on audio tracks; video files only drop on video tracks.
        if (file.type === "audio" || !isAudioTrack) {
          const added = addMediaToTimeline(
            file,
            startTime,
            isAudioTrack ? 0 : trackIndex,
            file.type === "audio" ? audioTrack || 1 : undefined,
          );
          const videoEngine = getVideoEngine();
          added.forEach((clip) => videoEngine.syncClip(clip));
        }
      }
    } catch (error) {
      console.error("Error handling drop:", error);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  // One line for every time that the ruler shows.
  const gridSpacing = (rulerSteps(PIXELS_PER_SECOND).label / FRAME_RATE) * PIXELS_PER_SECOND;
  const laneGrid = `repeating-linear-gradient(90deg, var(--timeline-grid) 0 1px, transparent 1px ${gridSpacing}px)`;

  return (
    <section
      ref={timelineSectionRef}
      className="timeline"
      style={{
        position: "relative",
        "--timeline-track-header-width": `${trackHeaderWidth}px`,
      } as React.CSSProperties}
    >
      {/* Ruler with left padding to align with track lanes */}
      <div
        className="timeline-ruler-row"
        style={{
          display: "grid",
          gridTemplateColumns: "var(--timeline-track-header-width) 1fr",
          gap: 0,
        }}
      >
        <div className="timeline-ruler-corner">
          TRACKS
          {renderTrackHeaderResizer()}
        </div>
        <div
          ref={rulerRef}
          className="ruler"
          onClick={handleRulerClick}
          style={{
            display: "block", // Override CSS grid to allow dynamic width
            position: "relative",
            minWidth: `${TIMELINE_DURATION * PIXELS_PER_SECOND}px`,
            height: "39px",
            cursor: "pointer",
            background: "var(--timeline-header)",
            border: 0,
            borderBottom: "1px solid var(--panel-border)",
            borderRadius: 0,
            boxShadow: "none",
            overflow: "hidden",
          }}
        >
          <TimeRuler pixelsPerSecond={PIXELS_PER_SECOND} duration={TIMELINE_DURATION} />

          {/* IN Marker (Green) */}
          {inMarker !== null && (
            <div
              style={{
                position: "absolute",
                left: `${inMarker * PIXELS_PER_SECOND}px`,
                top: "-6px",
                height: "calc(100vh - 100px)",
                width: "3px",
                background: "#78D7BD",
                zIndex: 90,
                pointerEvents: "none",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  top: "6px",
                  left: "-6px",
                  width: "15px",
                  height: "15px",
                  background: "#78D7BD",
                  borderRadius: "3px",
                  border: "2px solid var(--panel)",
                  boxShadow: "0 2px 4px rgba(0,0,0,0.3)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: "10px",
                  color: "#1A2B2C",
                  fontWeight: "bold",
                }}
              >
                I
              </div>
            </div>
          )}

          {/* OUT Marker (Blue) */}
          {outMarker !== null && (
            <div
              style={{
                position: "absolute",
                left: `${outMarker * PIXELS_PER_SECOND}px`,
                top: "-6px",
                height: "calc(100vh - 100px)",
                width: "3px",
                background: "#7FB4FF",
                zIndex: 90,
                pointerEvents: "none",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  top: "6px",
                  left: "-6px",
                  width: "15px",
                  height: "15px",
                  background: "#7FB4FF",
                  borderRadius: "3px",
                  border: "2px solid var(--panel)",
                  boxShadow: "0 2px 4px rgba(0,0,0,0.3)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: "10px",
                  color: "#1A2B3C",
                  fontWeight: "bold",
                }}
              >
                O
              </div>
            </div>
          )}

          {/* Snap line, shows when magnet snapping is active */}
          {snapIndicator && snapIndicator.visible && (
            <div
              style={{
                position: "absolute",
                left: `${snapIndicator.position * PIXELS_PER_SECOND}px`,
                top: "-6px",
                bottom: "-999px",
                width: "2px",
                background:
                  "linear-gradient(180deg, #FFD700 0%, #FFA500 50%, #FFD700 100%)",
                boxShadow:
                  "0 0 8px 2px rgba(255, 215, 0, 0.6), 0 0 16px 4px rgba(255, 165, 0, 0.3)",
                zIndex: 95,
                pointerEvents: "none",
                animation: "snapPulse 0.3s ease-out",
              }}
            >
              {/* Top indicator dot */}
              <div
                style={{
                  position: "absolute",
                  top: "6px",
                  left: "-5px",
                  width: "12px",
                  height: "12px",
                  background: "#FFD700",
                  borderRadius: "50%",
                  border: "2px solid var(--panel)",
                  boxShadow: "0 0 6px 2px rgba(255, 215, 0, 0.8)",
                }}
              />
            </div>
          )}

          {/* Global Playhead - isolated component for smooth 60fps performance */}
          <Playhead
            pixelsPerSecond={PIXELS_PER_SECOND}
            dragging={draggingPlayhead}
            onMouseDown={handlePlayheadMouseDown}
          />
        </div>
      </div>

      {/* Dynamic video tracks */}
      {videoTracks.map((trackIdx, vi) => {
        const trackKey = `video-${trackIdx}`;
        const trackClips = videoTrackClips[trackIdx] || [];
        const trackHeight = trackHeights[trackKey] || 97;
        const hasClips = trackClips.length > 0;
        return (
          <div key={trackKey} className="track video" style={{ position: "relative" }}>
            <div
              className="track-header"
              style={{ height: `${trackHeight}px` }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  width: "100%",
                  height: "100%",
                  padding: "0 12px",
                  justifyContent: "space-between",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                  <span className="timeline-track-badge">V{trackIdx + 1}</span>
                  <Video size={15} className="timeline-track-icon--video" />
                  <span className="timeline-track-label" style={{ fontWeight: "600", fontSize: "13px", color: "var(--text)" }}>
                    Video {vi + 1}
                  </span>
                </div>
                {videoTracks.length > 1 && !hasClips && (
                  <button
                    className="timeline-track-remove-button"
                    onClick={() => removeVideoTrack(trackIdx)}
                    style={{
                      background: "var(--panel-border)", border: "1px solid var(--stroke)",
                      color: "var(--muted)", width: "18px", height: "18px",
                      borderRadius: "var(--border-radius-xs)", display: "flex",
                      alignItems: "center", justifyContent: "center", cursor: "pointer",
                      padding: "0", lineHeight: "1", fontSize: "12px",
                    }}
                    title="Remove track"
                  >
                    ×
                  </button>
                )}
              </div>
              {renderTrackHeaderResizer()}
            </div>
            <div
              className="track-lane"
              ref={vi === 0 ? timelineRef : undefined}
              onDrop={(e) => handleDrop(e, trackIdx, false)}
              onDragOver={handleDragOver}
              style={{
                minWidth: `${TIMELINE_DURATION * PIXELS_PER_SECOND}px`,
                position: "relative",
                height: `${trackHeight}px`,
                backgroundImage: laneGrid,
              }}
            >
              {/* Resize handle */}
              <div
                onMouseDown={(e) => handleTrackResizeStart(e, trackKey)}
                style={{
                  position: "absolute",
                  bottom: 0,
                  left: 0,
                  right: 0,
                  height: "6px",
                  cursor: "ns-resize",
                  background: "transparent",
                  zIndex: 1000,
                }}
              />
              {trackClips.map((clip, clipIndex) => {
                const left = clip.startTime * PIXELS_PER_SECOND;
                const width = (clip.endTime - clip.startTime) * PIXELS_PER_SECOND;
                const isSelected = clip.id === selectedClipId;
                const clipDuration = clip.endTime - clip.startTime;
                const clipHeight = Math.max(30, trackHeight - 6);
                const isEffectContainer = clip.isEffectContainer;

                return (
                  <div
                    key={clip.id}
                    className={"timeline-clip timeline-clip--video" + (isMissing(clip) ? " is-missing" : "")}
                    title={isMissing(clip) ? `File not found: ${mediaPathOf(clip)}` : undefined}
                    onMouseDown={(e) => handleClipMouseDown(e, clip.id, clip)}
                    onContextMenu={(e) => e.preventDefault()}
                    style={{
                      position: "absolute",
                      left: `${left}px`,
                      top: "3px",
                      width: `${width}px`,
                      height: `${clipHeight}px`,
                      background: isEffectContainer
                        ? isSelected
                          ? "#9D50BB"
                          : "#667eea"
                        : isSelected
                          ? "var(--clip-video-selected)"
                          : "var(--clip-video)",
                      borderRadius: "3px",
                      padding: 0,
                      fontSize: "11px",
                      color: "#f4e8de",
                      overflow: "hidden",
                      cursor: draggingClip === clip.id ? "grabbing" : "pointer",
                      border: isSelected
                        ? "2px solid var(--clip-outline)"
                        : isEffectContainer
                          ? "2px solid rgba(157, 80, 187, 0.6)"
                          : "1px solid rgba(0,0,0,0.2)",
                      boxShadow: isSelected
                        ? "0 0 0 1px rgba(255,171,118,.2)"
                        : isEffectContainer
                          ? "0 0 0 1px rgba(157, 80, 187, 0.3)"
                          : "none",
                      userSelect: "none",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "flex-start",
                      alignItems: "stretch",
                      opacity: isEffectContainer ? 0.85 : 1,
                    }}
                  >
                    <div
                      onMouseDown={(e) =>
                        handleResizeStart(e, clip.id, clip, "left")
                      }
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        bottom: 0,
                        width: "8px",
                        cursor: "ew-resize",
                        background: "rgba(0,0,0,0.3)",
                        borderRadius: "6px 0 0 6px",
                        zIndex: 10,
                      }}
                    />

                    {!isEffectContainer && !clip.isTextClip && (
                      <ClipFilmstrip
                        clip={clip}
                        sourceDuration={sourceDurations.get(mediaPathOf(clip)) || clip.duration || clipDuration}
                        left={left}
                        width={width}
                        height={clipHeight - 23}
                      />
                    )}

                    {/* Transition Effects Visualization - IN effects (left side) */}
                    {clip.effects
                      ?.filter((e) =>
                        ["fadeIn", "whiteFadeIn", "blurIn"].includes(e.type),
                      )
                      .map((effect) => {
                        const labels: Record<string, string> = {
                          fadeIn: "Fade",
                          whiteFadeIn: "White",
                          blurIn: "Blur",
                        };
                        const widthPercent =
                          (effect.duration / clipDuration) * 100;

                        return (
                          <div
                            key={effect.type}
                            style={{
                              position: "absolute",
                              left: 0,
                              top: 0,
                              bottom: 0,
                              width: `${Math.min(widthPercent, 50)}%`,
                              background:
                                "linear-gradient(to right, rgba(0,0,0,0.6), transparent)",
                              pointerEvents: "none",
                              borderRadius: "6px 0 0 6px",
                              display: "flex",
                              flexDirection: "column",
                              alignItems: "flex-start",
                              justifyContent: "center",
                              paddingLeft: "4px",
                              fontSize: "9px",
                              color: "white",
                              fontWeight: "bold",
                            }}
                            title={`${labels[effect.type]} In: ${effect.duration.toFixed(1)}s`}
                          >
                            <span
                              style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}
                            >
                              {labels[effect.type]}
                            </span>
                            <span style={{ fontSize: "8px", opacity: 0.8 }}>
                              {effect.duration.toFixed(1)}s
                            </span>
                          </div>
                        );
                      })}

                    {/* Transition Effects Visualization - OUT effects (right side) */}
                    {clip.effects
                      ?.filter((e) =>
                        ["fadeOut", "whiteFadeOut", "blurOut"].includes(e.type),
                      )
                      .map((effect) => {
                        const labels: Record<string, string> = {
                          fadeOut: "Fade",
                          whiteFadeOut: "White",
                          blurOut: "Blur",
                        };
                        const widthPercent =
                          (effect.duration / clipDuration) * 100;

                        return (
                          <div
                            key={effect.type}
                            style={{
                              position: "absolute",
                              right: 0,
                              top: 0,
                              bottom: 0,
                              width: `${Math.min(widthPercent, 50)}%`,
                              background:
                                "linear-gradient(to left, rgba(0,0,0,0.6), transparent)",
                              pointerEvents: "none",
                              borderRadius: "0 6px 6px 0",
                              display: "flex",
                              flexDirection: "column",
                              alignItems: "flex-end",
                              justifyContent: "center",
                              paddingRight: "4px",
                              fontSize: "9px",
                              color: "white",
                              fontWeight: "bold",
                            }}
                            title={`${labels[effect.type]} Out: ${effect.duration.toFixed(1)}s`}
                          >
                            <span
                              style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}
                            >
                              {labels[effect.type]}
                            </span>
                            <span style={{ fontSize: "8px", opacity: 0.8 }}>
                              {effect.duration.toFixed(1)}s
                            </span>
                          </div>
                        );
                      })}

                    <div className="timeline-clip__title">
                      <span className="timeline-clip__number">
                        {String(clipIndex + 1).padStart(2, "0")}
                      </span>
                      <span className="timeline-clip__name">
                        {clip.name}
                      </span>
                      {clip.playbackSpeed && clip.playbackSpeed !== 1 && (
                        <span className="timeline-clip__speed">
                          {clip.playbackSpeed}×
                        </span>
                      )}
                    </div>
                    <div className="timeline-clip__footer">
                      <div className="timeline-clip__effects">
                        {clip.effects?.map((effect) => {
                          const effectIcons: Record<string, string> = {
                            fadeIn: "↗",
                            fadeOut: "↘",
                            whiteFadeIn: "White ↗",
                            whiteFadeOut: "White ↘",
                            zoomIn: "Zoom +",
                            zoomOut: "Zoom −",
                            "3DSpin": "3D",
                          };
                          return (
                            <span
                              className="timeline-clip__effect"
                              key={effect.id}
                              title={effect.type}
                            >
                              {effectIcons[effect.type] || effect.type}
                            </span>
                          );
                        })}
                      </div>
                      <span className="timeline-clip__duration">
                        {formatClipDuration(clipDuration)}
                      </span>
                    </div>

                    <div
                      onMouseDown={(e) =>
                        handleResizeStart(e, clip.id, clip, "right")
                      }
                      style={{
                        position: "absolute",
                        right: 0,
                        top: 0,
                        bottom: 0,
                        width: "8px",
                        cursor: "ew-resize",
                        background: "rgba(0,0,0,0.3)",
                        borderRadius: "0 6px 6px 0",
                        zIndex: 10,
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {/* Add Video Track button */}
      <div
        className="track video"
        style={{
          position: "relative",
          cursor: "pointer",
          opacity: 0.8,
          transition: "opacity 0.15s",
        }}
        onClick={addVideoTrack}
        onMouseEnter={(e) => (e.currentTarget.style.opacity = "1")}
        onMouseLeave={(e) => (e.currentTarget.style.opacity = "0.8")}
      >
        <div
          className="track-header"
          style={{ height: "28px" }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              width: "100%",
              height: "100%",
              padding: "0 12px",
              fontSize: "11px",
              color: "var(--muted)",
            }}
          >
            <span style={{ fontSize: "14px" }}>+</span>
            <span>Add Video Track</span>
          </div>
          {renderTrackHeaderResizer()}
        </div>
        <div
          className="track-lane"
          style={{
            minWidth: `${TIMELINE_DURATION * PIXELS_PER_SECOND}px`,
            height: "28px",
          }}
        />
      </div>

      {/* Dynamic audio tracks */}
      {audioTracks.map((trackNum, ai) => {
        const trackKey = `audio-${trackNum}`;
        const trackClips = audioTrackClips[trackNum] || [];
        const trackHeight = trackHeights[trackKey] || 60;
        const trackVol = audioTrackVolumes[trackNum] ?? 1;
        const hasClips = trackClips.length > 0;
        return (
          <div key={trackKey} className="track audio" style={{ position: "relative" }}>
            <div
              className="track-header"
              style={{ height: `${trackHeight}px` }}
            >
              <div className="timeline-audio-header">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  width: "100%",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
                  <span className="timeline-track-badge">A{trackNum}</span>
                  <Volume2 size={14} className="timeline-track-icon--audio" />
                  <span
                    className="timeline-track-label"
                    style={{
                      fontWeight: "600",
                      fontSize: "13px",
                      color: "var(--text)",
                    }}
                  >
                    Audio {ai + 1}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <button
                    className="timeline-track-volume-button"
                    onClick={() => {
                      const newVol = Math.max(0, Math.round((trackVol - 0.1) * 10) / 10);
                      setAudioTrackVolume(trackNum, newVol);
                    }}
                    style={{
                      background: "var(--panel-border)",
                      border: "1px solid var(--stroke)",
                      color: "var(--text)",
                      width: "20px",
                      height: "20px",
                      borderRadius: "var(--border-radius-xs)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      padding: "0",
                      lineHeight: "1",
                      fontSize: "12px",
                    }}
                  >
                    −
                  </button>
                  <span
                    style={{
                      fontSize: "11px",
                      minWidth: "26px",
                      color: "var(--muted)",
                      fontWeight: "600",
                      textAlign: "center",
                    }}
                  >
                    {Math.round(trackVol * 100)}%
                  </span>
                  <button
                    className="timeline-track-volume-button"
                    onClick={() => {
                      const newVol = Math.min(1, Math.round((trackVol + 0.1) * 10) / 10);
                      setAudioTrackVolume(trackNum, newVol);
                    }}
                    style={{
                      background: "var(--panel-border)",
                      border: "1px solid var(--stroke)",
                      color: "var(--text)",
                      width: "20px",
                      height: "20px",
                      borderRadius: "var(--border-radius-xs)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      padding: "0",
                      lineHeight: "1",
                      fontSize: "12px",
                    }}
                  >
                    +
                  </button>
                  {audioTracks.length > 1 && !hasClips && (
                    <button
                      className="timeline-track-remove-button"
                      onClick={() => removeAudioTrack(trackNum)}
                      style={{
                        background: "var(--panel-border)", border: "1px solid var(--stroke)",
                        color: "var(--muted)", width: "18px", height: "18px",
                        borderRadius: "var(--border-radius-xs)", display: "flex",
                        alignItems: "center", justifyContent: "center", cursor: "pointer",
                        padding: "0", lineHeight: "1", fontSize: "12px", marginLeft: "2px",
                      }}
                      title="Remove track"
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>
              <TrackMeter trackNum={trackNum} />
              </div>
              {renderTrackHeaderResizer()}
            </div>
            <div
              className="track-lane"
              onDrop={(e) => handleDrop(e, 0, true, trackNum)}
              onDragOver={(e) => e.preventDefault()}
              style={{
                minWidth: `${TIMELINE_DURATION * PIXELS_PER_SECOND}px`,
                position: "relative",
                height: `${trackHeight}px`,
                backgroundImage: laneGrid,
              }}
            >
              {/* Resize handle */}
              <div
                onMouseDown={(e) => handleTrackResizeStart(e, trackKey)}
                style={{
                  position: "absolute",
                  bottom: 0,
                  left: 0,
                  right: 0,
                  height: "6px",
                  cursor: "ns-resize",
                  background: "transparent",
                  zIndex: 1000,
                }}
              />
              {trackClips.map((clip) => {
                const left = clip.startTime * PIXELS_PER_SECOND;
                const width = (clip.endTime - clip.startTime) * PIXELS_PER_SECOND;
                const isSelected = clip.id === selectedClipId;
                const clipDuration = clip.endTime - clip.startTime;
                const clipHeight = Math.max(30, trackHeight - 6);

                return (
                  <div
                    key={clip.id}
                    className={"timeline-clip timeline-clip--audio" + (isMissing(clip) ? " is-missing" : "")}
                    title={isMissing(clip) ? `File not found: ${mediaPathOf(clip)}` : undefined}
                    onMouseDown={(e) => handleClipMouseDown(e, clip.id, clip)}
                    onContextMenu={(e) => e.preventDefault()}
                    style={{
                      position: "absolute",
                      left: `${left}px`,
                      top: "3px",
                      width: `${width}px`,
                      height: `${clipHeight}px`,
                      background: isSelected ? "var(--clip-audio-selected)" : "var(--clip-audio)",
                      borderRadius: "3px",
                      padding: "0 8px",
                      fontSize: "11px",
                      color: "var(--clip-audio-text)",
                      overflow: "hidden",
                      cursor: draggingClip === clip.id ? "grabbing" : "pointer",
                      border: isSelected
                        ? "2px solid var(--clip-outline)"
                        : "1px solid rgba(126, 166, 196, 0.3)",
                      boxShadow: isSelected
                        ? "0 0 0 1px rgba(255,171,118,.2)"
                        : "none",
                      userSelect: "none",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    {/* Audio waveform visualization */}
                    <ClipWaveform
                      clip={clip}
                      width={width}
                      height={clipHeight}
                      trackVolume={trackVol}
                    />

                    <div
                      onMouseDown={(e) =>
                        handleResizeStart(e, clip.id, clip, "left")
                      }
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        bottom: 0,
                        width: "8px",
                        cursor: "ew-resize",
                        background: "rgba(0,0,0,0.3)",
                        borderRadius: "6px 0 0 6px",
                        zIndex: 10,
                      }}
                    />

                    <div
                      style={{
                        pointerEvents: "none",
                        textAlign: "center",
                        width: "100%",
                        padding: "0 12px",
                        position: "relative",
                        zIndex: 5,
                      }}
                    >
                      <div
                        style={{
                          fontWeight: 600,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        <Volume2 size={12} style={{ marginRight: "4px" }} />{" "}
                        {clip.name}
                        {clip.playbackSpeed && clip.playbackSpeed !== 1 && (
                          <span
                            style={{
                              marginLeft: "4px",
                              fontSize: "10px",
                              opacity: 0.8,
                            }}
                          >
                            {clip.playbackSpeed}×
                          </span>
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: "10px",
                          opacity: 0.8,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          marginTop: "2px",
                        }}
                      >
                        {formatClipDuration(clipDuration)}
                        <ClipPeakLabel clip={clip} trackVolume={trackVol} />
                      </div>
                    </div>

                    <div
                      onMouseDown={(e) =>
                        handleResizeStart(e, clip.id, clip, "right")
                      }
                      style={{
                        position: "absolute",
                        right: 0,
                        top: 0,
                        bottom: 0,
                        width: "8px",
                        cursor: "ew-resize",
                        background: "rgba(0,0,0,0.3)",
                        borderRadius: "0 6px 6px 0",
                        zIndex: 10,
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {/* Add Audio Track button */}
      <div
        className="track audio"
        style={{
          position: "relative",
          cursor: "pointer",
          opacity: 0.8,
          transition: "opacity 0.15s",
        }}
        onClick={addAudioTrack}
        onMouseEnter={(e) => (e.currentTarget.style.opacity = "1")}
        onMouseLeave={(e) => (e.currentTarget.style.opacity = "0.8")}
      >
        <div
          className="track-header"
          style={{ height: "28px" }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              width: "100%",
              height: "100%",
              padding: "0 12px",
              fontSize: "11px",
              color: "var(--muted)",
            }}
          >
            <span style={{ fontSize: "14px" }}>+</span>
            <span>Add Audio Track</span>
          </div>
          {renderTrackHeaderResizer()}
        </div>
        <div
          className="track-lane"
          style={{
            minWidth: `${TIMELINE_DURATION * PIXELS_PER_SECOND}px`,
            height: "28px",
          }}
        />
      </div>

      <div className="timeline-status">
        <span>
          {clips.length} clips · {videoTracks.length + audioTracks.length} tracks
        </span>
        <div className="timeline-status__right">
          {selectedClipId ? (
            <span className="timeline-status__selected">
              <span className="timeline-status__dot" />
              Clip {String(clips.findIndex((clip) => clip.id === selectedClipId) + 1).padStart(2, "0")} selected
            </span>
          ) : (
            <span>No clip selected</span>
          )}
          {getLinkedClips(clips, clips.find((clip) => clip.id === selectedClipId)).length > 0 && (
            <span className="timeline-status__linked">
              <Link2 size={13} /> Linked audio
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
