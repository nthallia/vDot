import { useRef, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAppStore } from "../stores/appStore";
import { useSettingsStore } from "../stores/settingsStore";
import { getVideoEngine } from "../services/VideoEngineService";
import { getMediaPlaybackUrl } from "../services/mediaUrl";
import { mediaPathOf } from "../services/mediaLinks";
import {
  SkipBack,
  SkipForward,
  StepBack,
  StepForward,
  Play,
  Pause,
} from "lucide-react";
import { calcFadeMultiplier } from "../utils/audioLevels";
import { isMediaWaiting, seekMedia } from "../utils/mediaSeek";
import { formatTimecode } from "../utils/timecode";
import {
  getSmoothMotionVersion,
  SmoothPlayers,
  subscribeSmoothMotion,
} from "../utils/smoothMotion";

function applyPreviewAudioOutputDevice(
  audioElements: Map<string, HTMLAudioElement>,
  deviceId: string,
) {
  for (const [clipId, audioElement] of audioElements) {
    const sinkable = audioElement as HTMLAudioElement & {
      setSinkId?: (id: string) => Promise<void>;
    };
    if (typeof sinkable.setSinkId !== "function") continue;

    sinkable.setSinkId(deviceId).catch(async (error: unknown) => {
      console.error(`Failed to set audio output device for ${clipId}:`, error);
      if (deviceId) {
        // A saved endpoint may disappear after a headset or interface is unplugged.
        // Fall back to the system default so preview audio remains audible.
        try {
          await sinkable.setSinkId("");
        } catch (fallbackError) {
          console.error(`Failed to fall back to the default output for ${clipId}:`, fallbackError);
        }
      }
      window.dispatchEvent(
        new CustomEvent("vdot-audio-output-error", {
          detail: { message: error instanceof Error ? error.message : String(error) },
        }),
      );
    });
  }
}

// Small epsilon for clip boundary comparisons to prevent black frames at transitions.
// At exact boundary (currentTime == clip.endTime), this keeps the outgoing clip active
// so it serves as a visual fallback until the incoming clip's video is buffered.
const CLIP_BOUNDARY_EPSILON = 0.002; // 2ms tolerance
const VIDEO_PRELOAD_SECONDS = 5;
/** Playback waits this long for a picture before it goes on without one. */
const LONGEST_WAIT_MS = 10_000;

type SourceClip = {
  startTime: number;
  endTime: number;
  duration: number;
  trimStartTime?: number;
  originalDuration?: number;
  playbackSpeed?: number;
};

/** The moment of a clip's file that belongs to a time on the timeline. */
function sourceTimeAt(clip: SourceClip, time: number) {
  const length = clip.endTime - clip.startTime;
  const sourceLength = clip.originalDuration || length * (clip.playbackSpeed || 1);
  const progress = Math.max(0, Math.min(1, (time - clip.startTime) / length));
  const sourceTime = (clip.trimStartTime || 0) + progress * sourceLength;
  return Math.max(0, Math.min(sourceTime, clip.duration - 0.01));
}

type TimedClip = { startTime: number; endTime: number };
type ClipIntervalTree<T extends TimedClip> = {
  center: number;
  crossingByStart: T[];
  crossingByEnd: T[];
  left: ClipIntervalTree<T>;
  right: ClipIntervalTree<T>;
} | null;

function buildClipIntervalTree<T extends TimedClip>(
  clips: readonly T[],
): ClipIntervalTree<T> {
  if (clips.length === 0) return null;

  const centers = clips
    .map((clip) => (clip.startTime + clip.endTime) / 2)
    .sort((a, b) => a - b);
  const center = centers[Math.floor(centers.length / 2)];
  const left: T[] = [];
  const right: T[] = [];
  const crossing: T[] = [];

  for (const clip of clips) {
    if (clip.endTime < center) left.push(clip);
    else if (clip.startTime > center) right.push(clip);
    else crossing.push(clip);
  }

  return {
    center,
    crossingByStart: crossing.sort((a, b) => a.startTime - b.startTime),
    crossingByEnd: [...crossing].sort((a, b) => b.endTime - a.endTime),
    left: buildClipIntervalTree(left),
    right: buildClipIntervalTree(right),
  };
}

function queryClipIntervalTree<T extends TimedClip>(
  tree: ClipIntervalTree<T>,
  rangeStart: number,
  rangeEnd: number,
): T[] {
  if (!tree || rangeStart > rangeEnd) return [];

  const matches: T[] = [];
  const visit = (node: ClipIntervalTree<T>) => {
    if (!node) return;

    if (rangeEnd < node.center) {
      for (const clip of node.crossingByStart) {
        if (clip.startTime > rangeEnd) break;
        if (clip.endTime >= rangeStart) matches.push(clip);
      }
      visit(node.left);
    } else if (rangeStart > node.center) {
      for (const clip of node.crossingByEnd) {
        if (clip.endTime < rangeStart) break;
        if (clip.startTime <= rangeEnd) matches.push(clip);
      }
      visit(node.right);
    } else {
      matches.push(...node.crossingByStart);
      visit(node.left);
      visit(node.right);
    }
  };

  visit(tree);
  return matches;
}

function findClipStartingInRange<T extends TimedClip & { id: string }>(
  clips: readonly T[],
  minimumStartTime: number,
  maximumStartTime = Number.POSITIVE_INFINITY,
  excludedClipId?: string,
  exclusiveMinimum = false,
): T | undefined {
  let low = 0;
  let high = clips.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const startsBeforeMinimum = exclusiveMinimum
      ? clips[middle].startTime <= minimumStartTime
      : clips[middle].startTime < minimumStartTime;
    if (startsBeforeMinimum) low = middle + 1;
    else high = middle;
  }

  for (let index = low; index < clips.length; index += 1) {
    const clip = clips[index];
    if (clip.startTime > maximumStartTime) break;
    if (clip.id !== excludedClipId) return clip;
  }
  return undefined;
}

function getStableMediaUrl(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    return getMediaPlaybackUrl(filePath);
  } catch (error) {
    console.warn("Could not convert a project media path for preview:", error);
    return undefined;
  }
}

function reportPreviewAudioIssue(fileName: string, message: string) {
  console.error(`Audio preview failed for ${fileName}: ${message}`);
  window.dispatchEvent(
    new CustomEvent("vdot-preview-audio-error", {
      detail: { fileName, message },
    }),
  );
}

// TypeScript definition for requestVideoFrameCallback API
interface VideoFrameCallbackMetadata {
  presentationTime: number;
  expectedDisplayTime: number;
  width: number;
  height: number;
  mediaTime: number;
  presentedFrames: number;
  processingDuration?: number;
}

export default function PreviewPanel() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const previewLoadingRef = useRef<HTMLDivElement>(null);
  const animationFrameRef = useRef<number | null>(null);
  // Map to store audio elements for unlinked audio clips
  const audioElementsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  // Map to store video elements for each active clip
  const videoElementsRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  // Copies with frame blending or optical flow, drawn instead of the original video
  const smoothPlayersRef = useRef(new SmoothPlayers());
  const smoothMotionVersion = useSyncExternalStore(subscribeSmoothMotion, getSmoothMotionVersion);
  // Frame timing for preview frame rate limiting
  const lastFrameTimeRef = useRef<number>(0);
  // Track previous time to detect seeks
  const prevTimeRef = useRef<number>(0);
  // Reusable offscreen canvas for effect container processing
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  // Track previous clips to detect non-transform changes
  const prevClipsRef = useRef<typeof clips>([]);
  // Track which clips have been synced to backend to avoid re-syncing
  const syncedClipsRef = useRef<Set<string>>(new Set());

  // Playing, but the picture for the playhead is still being read: everything waits for it.
  const [isBuffering, setIsBuffering] = useState(false);
  const prevVideoTimeRef = useRef(0);

  const playbackState = useAppStore((state) => state.playbackState);
  const setPlaybackState = useAppStore((state) => state.setPlaybackState);
  const clips = useAppStore((state) => state.clips);
  const playbackClipListsRef = useRef<{
    source: typeof clips;
    video: typeof clips;
    audio: typeof clips;
    text: typeof clips;
    effectContainers: typeof clips;
    videoIndex: ClipIntervalTree<(typeof clips)[number]>;
    audioIndex: ClipIntervalTree<(typeof clips)[number]>;
    textIndex: ClipIntervalTree<(typeof clips)[number]>;
    effectContainerIndex: ClipIntervalTree<(typeof clips)[number]>;
    videoEndTime: number;
    audioEndTime: number;
  } | null>(null);

  const playbackClipLists = useMemo(() => {
    const video: typeof clips = [];
    const audio: typeof clips = [];
    const text: typeof clips = [];
    const effectContainers: typeof clips = [];
    for (const clip of clips) {
      if (clip.isAudioClip) audio.push(clip);
      else if (clip.isEffectContainer) effectContainers.push(clip);
      else if (clip.isTextClip) text.push(clip);
      else video.push(clip);
    }
    video.sort((a, b) => a.startTime - b.startTime);
    audio.sort((a, b) => a.startTime - b.startTime);
    return {
      source: clips,
      video,
      audio,
      text,
      effectContainers,
      videoIndex: buildClipIntervalTree(video),
      audioIndex: buildClipIntervalTree(audio),
      textIndex: buildClipIntervalTree(text),
      effectContainerIndex: buildClipIntervalTree(effectContainers),
      videoEndTime: video.reduce((end, clip) => Math.max(end, clip.endTime), 0),
      audioEndTime: audio.reduce((end, clip) => Math.max(end, clip.endTime), 0),
    };
  }, [clips]);
  playbackClipListsRef.current = playbackClipLists;

  // O(1) clip lookup map, rebuilt only when clips array reference changes
  const clipMap = useMemo(() => new Map(clips.map(c => [c.id, c])), [clips]);

  const setSelectedClip = useAppStore((state) => state.setSelectedClip);
  const globalVolume = useAppStore((state) => state.globalVolume);
  const audioTrackVolumes = useAppStore((state) => state.audioTrackVolumes);

  // Get performance settings for preview optimization
  const maxPreviewResolution = useSettingsStore(
    (state) => state.maxPreviewResolution,
  );
  const uiScale = useSettingsStore((state) => state.uiScale);
  const audioOutputDeviceId = useSettingsStore(
    (state) => state.audioOutputDeviceId,
  );

  // Apply output-device changes to existing preview audio elements. Direct
  // media output avoids a suspended Web Audio graph silencing playback.
  useEffect(() => {
    applyPreviewAudioOutputDevice(audioElementsRef.current, audioOutputDeviceId || "");
  }, [audioOutputDeviceId]);

  // Apply from the Settings save click as well, so WebView device permission
  // checks run while the user activation is still present.
  useEffect(() => {
    const handleOutputChange = (event: Event) => {
      const deviceId = (event as CustomEvent<{ deviceId?: string }>).detail?.deviceId || "";
      applyPreviewAudioOutputDevice(audioElementsRef.current, deviceId);
    };
    window.addEventListener("vdot-audio-output-change", handleOutputChange);
    return () => window.removeEventListener("vdot-audio-output-change", handleOutputChange);
  }, []);

  // Derive every playback window in one pass so a playhead update does not
  // scan the complete timeline once per audio/video selector.
  const previewClipWindow = useMemo(() => {
    const currentTime = playbackState.currentTime;
    const activeVideoClips: typeof clips = [];
    const preloadedVideoIds: string[] = [];
    const videoLookaheadClips: typeof clips = [];
    const audioClipIds: string[] = [];
    const activeAudioClipIds: string[] = [];
    const activeAudioClips: typeof clips = [];
    const nextAudioByTrack = new Map<number, (typeof clips)[number]>();
    const nextVideoByTrack = new Map<number, (typeof clips)[number]>();
    const preloadRangeStart = currentTime - CLIP_BOUNDARY_EPSILON;
    const preloadRangeEnd = currentTime + VIDEO_PRELOAD_SECONDS;

    const audioCandidates = queryClipIntervalTree(
      playbackClipLists.audioIndex,
      preloadRangeStart,
      preloadRangeEnd,
    );
    for (const clip of audioCandidates) {
      const isPreloaded =
        currentTime >= clip.startTime - VIDEO_PRELOAD_SECONDS &&
        currentTime < clip.endTime + CLIP_BOUNDARY_EPSILON;
      const isActive =
        currentTime >= clip.startTime &&
        currentTime < clip.endTime + CLIP_BOUNDARY_EPSILON;
      if (isPreloaded && isActive) {
        audioClipIds.push(clip.id);
        activeAudioClips.push(clip);
      } else if (isPreloaded) {
        const currentNext = nextAudioByTrack.get(clip.audioTrack || 1);
        if (!currentNext || clip.startTime < currentNext.startTime) {
          nextAudioByTrack.set(clip.audioTrack || 1, clip);
        }
      }
      if (isActive) activeAudioClipIds.push(clip.id);
    }

    const videoCandidates = queryClipIntervalTree(
      playbackClipLists.videoIndex,
      preloadRangeStart,
      preloadRangeEnd,
    );
    for (const clip of videoCandidates) {
      const isPreloaded =
        currentTime >= clip.startTime - VIDEO_PRELOAD_SECONDS &&
        currentTime < clip.endTime + CLIP_BOUNDARY_EPSILON;
      const isActive =
        currentTime >= clip.startTime &&
        currentTime < clip.endTime + CLIP_BOUNDARY_EPSILON;
      if (isPreloaded && isActive) {
        preloadedVideoIds.push(clip.id);
        activeVideoClips.push(clip);
      } else if (isPreloaded) {
        const currentNext = nextVideoByTrack.get(clip.trackIndex);
        if (!currentNext || clip.startTime < currentNext.startTime) {
          nextVideoByTrack.set(clip.trackIndex, clip);
        }
      }

      if (
        clip.startTime <= currentTime + VIDEO_PRELOAD_SECONDS &&
        clip.endTime >= currentTime
      ) {
        videoLookaheadClips.push(clip);
      }
    }

    videoLookaheadClips.sort((a, b) => a.startTime - b.startTime);

    for (const clip of nextVideoByTrack.values()) {
      preloadedVideoIds.push(clip.id);
    }
    for (const clip of nextAudioByTrack.values()) {
      audioClipIds.push(clip.id);
      activeAudioClips.push(clip);
    }

    // Higher trackIndex is drawn first; lower trackIndex remains on top.
    activeVideoClips.sort((a, b) => b.trackIndex - a.trackIndex);
    preloadedVideoIds.sort();
    audioClipIds.sort();
    activeAudioClipIds.sort();

    return {
      activeVideoClips,
      preloadedVideoClipIds: preloadedVideoIds.join(","),
      videoLookaheadClips,
      audioClipIds: audioClipIds.join(","),
      activeAudioClipIds: activeAudioClipIds.join(","),
      activeAudioClips,
    };
  }, [playbackClipLists, playbackState.currentTime]);
  const {
    activeVideoClips,
    preloadedVideoClipIds,
    videoLookaheadClips,
    audioClipIds,
    activeAudioClipIds,
    activeAudioClips,
  } = previewClipWindow;

  // For backward compatibility - use first active clip as "current clip"
  const currentClip =
    activeVideoClips.length > 0 ? activeVideoClips[0] : undefined;

  // Memoize audio clip volumes to avoid unnecessary effect re-runs
  const audioClipVolumes = useMemo(() => {
    return clips
      .filter((c) => c.isAudioClip)
      .map(
        (c) =>
          `${c.id}:${c.volume ?? 1}:${JSON.stringify(c.audioEffects || [])}`,
      )
      .join("|");
  }, [clips]);

  useEffect(() => {
    const videoEngine = getVideoEngine();
    const currentTime = playbackState.currentTime;
    const syncedClips = syncedClipsRef.current;

    // Find clips that need to be synced (within lookahead window and not yet synced)
    const clipsToSync = videoLookaheadClips
      .filter((clip) => !syncedClips.has(clip.id))
      .slice(0, 10); // Limit to 10 clips per frame to avoid overwhelming backend

    if (clipsToSync.length > 0) {
      clipsToSync.forEach((clip) => {
        videoEngine.syncClip(clip);
        syncedClips.add(clip.id);
      });
    }

    // Cleanup: Remove clips from synced set if they're far from playhead (more than 30 seconds away)
    // This allows re-syncing if user seeks back
    const CLEANUP_THRESHOLD = 30;
    const clipsToRemove = Array.from(syncedClips).filter((clipId) => {
      const clip = clipMap.get(clipId);
      if (!clip) return true; // Remove if clip no longer exists

      const isFarAway =
        clip.endTime < currentTime - CLEANUP_THRESHOLD ||
        clip.startTime > currentTime + CLEANUP_THRESHOLD;
      return isFarAway;
    });

    clipsToRemove.forEach((clipId) => syncedClips.delete(clipId));
  }, [clips, clipMap, playbackState.currentTime, videoLookaheadClips]);

  // For the video sync effect, we still need activeVideoClips (time-based)
  const activeVideoClipIds = useMemo(() => {
    return activeVideoClips
      .map((c) => c.id)
      .sort()
      .join(",");
  }, [activeVideoClips]);

  // Create video elements only for clips in the current preload window.
  useEffect(() => {
    const videoMap = videoElementsRef.current;
    const preloadIdArray = preloadedVideoClipIds
      ? preloadedVideoClipIds.split(",").filter((id) => id)
      : [];
    const preloadIds = new Set(preloadIdArray);

    // Release decoders and buffered data for clips outside the preload window.
    // A file that was found again has a new address and needs a new element.
    for (const [clipId, videoElement] of videoMap.entries()) {
      const isRelinked = videoElement.dataset.source !== (clipMap.get(clipId)?.blobUrl ?? "");
      if (!preloadIds.has(clipId) || isRelinked) {
        if (!videoElement.paused) {
          videoElement.pause();
        }
        videoElement.removeAttribute("src");
        videoElement.load();
        videoMap.delete(clipId);
      }
    }

    // Resolve only the requested preload IDs instead of rescanning every clip.
    const clipsToCreate = preloadIdArray.flatMap((clipId) => {
      const clip = clipMap.get(clipId);
      return clip && !clip.isAudioClip && !clip.isEffectContainer && !clip.isTextClip
        ? [clip]
        : [];
    });

    // Create video elements ONLY for NEW clips (not already in map)
    const createVideoElement = async (clip: any) => {
      // Skip if already exists
      if (videoMap.has(clip.id)) {
        return; // Already have this video element
      }
      // The clip changes when its file is found again, which brings us back here.
      if (useAppStore.getState().missingMedia.includes(mediaPathOf(clip))) return;

      const videoElement = document.createElement("video");
      videoElement.dataset.source = clip.blobUrl ?? "";
      videoElement.muted = true; // MUTE video - audio is handled by dedicated audio elements
      videoElement.preload = "auto";
      videoElement.playsInline = true; // iOS compatibility
      // Disable hardware acceleration issues
      (videoElement as any).webkitPreservesPitch = false;

      // Add to map immediately
      videoMap.set(clip.id, videoElement);

      const filePath = (clip as any)._filePath || clip.filePath;
      const storedUrl = clip.blobUrl;
      // Blob and data URLs are temporary or project-sized copies. Recreate a
      // streaming URL from the saved media path after reopening a project.
      let src = storedUrl && !storedUrl.startsWith("blob:") && !storedUrl.startsWith("data:")
        ? storedUrl
        : getStableMediaUrl(filePath);

      // Set src after normalizing the source path.
      if (!src) {
        videoMap.delete(clip.id);
        return;
      }

      // Set up event handlers before setting src to avoid errors
      videoElement.onerror = () => {
        // A saved project may contain an outdated asset URL. Retry through
        // the current desktop asset protocol using its stable filesystem path.
        const stableUrl = getStableMediaUrl(filePath);
        if (stableUrl && stableUrl !== videoElement.src) {
          videoElement.onerror = null;
          videoElement.src = stableUrl;
          videoElement.load();
        }
      };

      // Go straight to the picture that is needed: the one under the playhead, or the clip's first.
      videoElement.addEventListener(
        "loadedmetadata",
        () => {
          const { clips: latest, playbackState: playback } = useAppStore.getState();
          const current = latest.find((other) => other.id === clip.id) ?? clip;
          const target = sourceTimeAt(current, playback.currentTime);
          if (Math.abs(videoElement.currentTime - target) > 0.004) seekMedia(videoElement, target);
        },
        { once: true },
      );

      videoElement.src = src;
      videoElement.load();
    };

    // Create video elements only for clips that don't have one yet
    for (const clip of clipsToCreate) {
      createVideoElement(clip);
    }

    // No cleanup here - we manage video elements manually in the effect body
    // Cleanup only happens when clip leaves the preload window (handled above)
  }, [preloadedVideoClipIds, clipMap]);

  // Separate cleanup effect for unmount only
  useEffect(() => {
    const videoMap = videoElementsRef.current;
    return () => {
      // Only runs on component unmount
      for (const [_, videoElement] of videoMap.entries()) {
        videoElement.pause();
        videoElement.removeAttribute("src");
        videoElement.load();
      }
      videoMap.clear();
    };
  }, []); // Empty deps = only on mount/unmount

  // Keep Web Audio elements only for clips in the current preload window.
  useEffect(() => {
    const audioMap = audioElementsRef.current;
    const idArray = audioClipIds
      ? audioClipIds.split(",").filter((id) => id)
      : [];
    const ids = new Set(idArray);

    // Release audio elements outside the preload window.
    for (const [clipId, audioElement] of audioMap.entries()) {
      const isRelinked = audioElement.dataset.source !== (clipMap.get(clipId)?.blobUrl ?? "");
      if (!ids.has(clipId) || isRelinked) {
        if (!audioElement.paused) audioElement.pause();
        audioElement.removeAttribute("src");
        audioElement.load();
        audioMap.delete(clipId);

      }
    }

    // Resolve only the requested preload IDs instead of rescanning every clip.
    const audioClips = idArray.flatMap((clipId) => {
      const clip = clipMap.get(clipId);
      return clip?.isAudioClip ? [clip] : [];
    });

    if (audioClips.length === 0) return;

    // Video elements are muted; dedicated media elements handle preview audio
    // and use their native volume and output-device controls.
    for (const audioClip of audioClips) {
      if (audioMap.has(audioClip.id)) continue;
      if (useAppStore.getState().missingMedia.includes(mediaPathOf(audioClip))) continue;

      const audioElement = new Audio();
      audioElement.dataset.source = audioClip.blobUrl ?? "";
      audioElement.preload = "auto";
      (audioElement as any).playsInline = true; // iOS compatibility
      const sinkId = useSettingsStore.getState().audioOutputDeviceId || "";
      const sinkable = audioElement as HTMLAudioElement & {
        setSinkId?: (id: string) => Promise<void>;
      };
      if (sinkId && typeof sinkable.setSinkId === "function") {
        sinkable.setSinkId(sinkId).catch((err: unknown) => {
          console.error("Failed to set audio output device:", err);
          window.dispatchEvent(
            new CustomEvent("vdot-audio-output-error", {
              detail: { message: err instanceof Error ? err.message : String(err) },
            }),
          );
        });
      }

      audioMap.set(audioClip.id, audioElement);

      // Use the streaming media URL when available; older projects may still
      // contain a data URL, so regenerate those from the saved file path.
      const stableAudioSrc = getStableMediaUrl((audioClip as any)._filePath || audioClip.filePath);
      let audioSrc = audioClip.blobUrl?.startsWith("data:") || audioClip.blobUrl?.startsWith("blob:")
        ? undefined
        : audioClip.blobUrl;

      // Fallback: rebuild a streaming URL from the persisted path.
      if (!audioSrc) {
        const filePath = (audioClip as any)._filePath || audioClip.filePath;
        if (filePath) {
          audioSrc = getMediaPlaybackUrl(filePath);
        }
      }

      if (audioSrc) {
        let triedStableFallback = false;
        audioElement.addEventListener("canplay", () => {
          window.dispatchEvent(
            new CustomEvent("vdot-preview-audio-ready", {
              detail: { fileName: audioClip.name || "audio clip" },
            }),
          );
        }, { once: true });
        audioElement.addEventListener("error", () => {
          if (!audioMap.has(audioClip.id)) return;
          const code = audioElement.error?.code;
          if (code === 1) return;
          if (!triedStableFallback && stableAudioSrc && audioElement.src !== stableAudioSrc) {
            triedStableFallback = true;
            audioElement.src = stableAudioSrc;
            audioElement.load();
            return;
          }
          const message = code === 3
            ? "The audio stream could not be decoded by this WebView."
            : code === 4
              ? "The audio format is not supported by this WebView."
              : "The audio file could not be loaded.";
          reportPreviewAudioIssue(audioClip.name || "audio clip", message);
        });
        if (audioClip.audioStream) {
          // Media elements only play a file's first audio stream; the others get their own copy.
          triedStableFallback = true;
          window.mediaAPI
            .extractAudioStream(audioClip._filePath || audioClip.filePath, audioClip.audioStream)
            .then((path) => {
              if (audioMap.get(audioClip.id) !== audioElement) return;
              audioElement.src = getMediaPlaybackUrl(path);
              audioElement.load();
            })
            .catch((error) => {
              if (audioMap.get(audioClip.id) !== audioElement) return;
              reportPreviewAudioIssue(audioClip.name || "audio clip", String(error));
            });
        } else {
          audioElement.src = audioSrc;
          audioElement.load();
        }
      } else {
        audioMap.delete(audioClip.id);
      }
    }

  }, [audioClipIds, clipMap]);

  useEffect(() => {
    const audioMap = audioElementsRef.current;
    return () => {
      for (const [clipId, audioElement] of audioMap.entries()) {
        audioElement.pause();
        audioElement.removeAttribute("src");
        audioElement.load();
      }
      audioMap.clear();
    };
  }, []);

  // Sync audio element playback state, position, and volume
  // Use playbackRate for speed changes instead of manual position sync
  // This prevents constant seeking which causes buffering issues
  useEffect(() => {
    const audioMap = audioElementsRef.current;
    const currentTime = playbackState.currentTime;
    const isPlaying = playbackState.isPlaying && !isBuffering;
    const parked: [HTMLAudioElement, number][] = [];

    // Detect if user scrubbed the timeline
    // A seek is detected when currentTime jumps backward OR jumps forward by more than 1 second
    // Normal playback advances ~16-33ms per frame, so 1s threshold avoids false positives
    const prevTime = prevTimeRef.current;
    const timeDelta = currentTime - prevTime;
    const isSeeking = timeDelta < -0.1 || timeDelta > 1.0;

    // Always update prevTime to track current position
    prevTimeRef.current = currentTime;

    // Sync all preloaded audio elements
    for (const [clipId, audioElement] of audioMap.entries()) {
      const audioClip = clipMap.get(clipId);
      if (!audioClip || !audioClip.isAudioClip) continue;

      // Get playback speed - check linked video clip first
      let playbackSpeed = audioClip.playbackSpeed || 1.0;

      if (audioClip.linkedClipId) {
        const linkedVideoClip = clipMap.get(audioClip.linkedClipId);
        if (linkedVideoClip) {
          if (linkedVideoClip.playbackSpeed) {
            playbackSpeed = linkedVideoClip.playbackSpeed;
          }
        }
      }

      // Check if this clip is currently active (playhead is within its time range)
      // Epsilon on endTime prevents audio gaps at clip transitions
      const isActive =
        currentTime >= audioClip.startTime && currentTime < audioClip.endTime + CLIP_BOUNDARY_EPSILON;

      if (isActive) {
        const trimStart = audioClip.trimStartTime || 0;

        // Calculate the source duration
        const timelineDuration = audioClip.endTime - audioClip.startTime;
        const sourceDuration =
          audioClip.originalDuration || timelineDuration * playbackSpeed;
        const sourceEndTime = trimStart + sourceDuration;

        const timeInClip = currentTime - audioClip.startTime;
        const progress = timeInClip / timelineDuration;

        // Calculate expected position
        const expectedAudioTime = trimStart + progress * sourceDuration;

        // Set the playback rate
        if (Math.abs(audioElement.playbackRate - playbackSpeed) > 0.01) {
          audioElement.playbackRate = playbackSpeed;
        }

        // Sync position. A paused sound is only moved once the playhead rests, which leaves the
        // disk to the picture while the timeline is being dragged.
        const timeDiff = Math.abs(audioElement.currentTime - expectedAudioTime);
        if (!isPlaying) {
          if (timeDiff > 0.02) parked.push([audioElement, Math.max(0, expectedAudioTime)]);
        } else if (
          !audioElement.seeking &&
          (audioElement.paused ? timeDiff > 0.05 : isSeeking || timeDiff > 0.5)
        ) {
          seekMedia(audioElement, Math.max(0, expectedAudioTime));
        }

        // Sync play/pause state
        if (isPlaying) {
          if (audioElement.paused && audioElement.readyState >= 2) {
            audioElement.play().catch((err) => {
              const message = err instanceof Error ? err.message : String(err);
              if (
                !message.includes("interrupted") &&
                !message.includes("aborted")
              ) {
                reportPreviewAudioIssue(audioClip.name || "audio clip", message);
              }
            });
          }
        } else if (!audioElement.paused) {
          audioElement.pause();
        }
      } else {
        // Ensure it's paused
        if (!audioElement.paused) {
          audioElement.pause();
        }

        // Pre-position the audio for smooth start when it becomes active
        if (currentTime < audioClip.startTime) {
          const trimStart = audioClip.trimStartTime || 0;
          if (Math.abs(audioElement.currentTime - trimStart) > 0.1) {
            parked.push([audioElement, trimStart]);
          }
        }

        // Reset playbackRate when not active
        if (audioElement.playbackRate !== 1.0) {
          audioElement.playbackRate = 1.0;
        }
      }
    }

    // Continue with volume updates for active clips only
    // We update volume for all audio clips (linked and unlinked) because
    // video elements are always muted - audio is handled by audio elements.
    for (const audioClip of activeAudioClips) {
      const audioElement = audioMap.get(audioClip.id);
      if (!audioElement) {
        continue; // Element will be created by the previous effect
      }

      // Recalculate time in clip for volume/fade calculations
      const timeInClip = currentTime - audioClip.startTime;
      const clipDuration = audioClip.endTime - audioClip.startTime;

      // Calculate audio fade multiplier based on audioEffects
      const fadeMultiplier = calcFadeMultiplier(audioClip.audioEffects, timeInClip, clipDuration);

      // Update volume based on audio track (dynamic)
      const trackNum = audioClip.audioTrack || 1;
      const trackVol = audioTrackVolumes[trackNum] ?? 1;
      const clipVol = audioClip.volume ?? 1;
      const finalVolume =
        (globalVolume ?? 1) * trackVol * clipVol * fadeMultiplier;

      audioElement.volume = isFinite(finalVolume)
        ? Math.max(0, Math.min(1, finalVolume))
        : 1;
    }

    if (parked.length === 0) return;
    if (isPlaying) {
      for (const [element, time] of parked) if (!element.seeking) seekMedia(element, time);
      return;
    }
    const timer = window.setTimeout(() => {
      for (const [element, time] of parked) seekMedia(element, time);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [
    activeAudioClips,
    clipMap,
    playbackState.currentTime,
    playbackState.isPlaying,
    isBuffering,
    globalVolume,
    audioTrackVolumes,
    audioClipVolumes,
  ]);

  // Update volume for all existing audio elements whenever clip volumes change
  // This ensures volume changes are reflected immediately, even when playback is paused
  useEffect(() => {
    const audioMap = audioElementsRef.current;
    const currentTime = playbackState.currentTime;
    // Get fresh clips from store to avoid stale closure issues
    const currentClips = useAppStore.getState().clips;

    for (const [clipId, audioElement] of audioMap.entries()) {
      const audioClip = currentClips.find((c) => c.id === clipId);
      if (!audioClip || !audioClip.isAudioClip) continue;

      const timeInClip = currentTime - audioClip.startTime;
      const clipDuration = audioClip.endTime - audioClip.startTime;
      const fadeMultiplier = calcFadeMultiplier(audioClip.audioEffects, timeInClip, clipDuration);

      const trackNum = audioClip.audioTrack || 1;
      const trackVol = audioTrackVolumes[trackNum] ?? 1;
      const clipVol = audioClip.volume ?? 1;
      const finalVolume =
        (globalVolume ?? 1) * trackVol * clipVol * fadeMultiplier;

      audioElement.volume = isFinite(finalVolume)
        ? Math.max(0, Math.min(1, finalVolume))
        : 1;
    }
  }, [
    audioClipVolumes,
    globalVolume,
    audioTrackVolumes,
    playbackState.currentTime,
  ]);

  // Sync all active video elements with playback state
  // Use playbackRate for speed changes instead of manual position sync
  // This prevents constant seeking which causes buffering issues
  useEffect(() => {
    const videoMap = videoElementsRef.current;

    const currentTime = playbackState.currentTime;
    const isPlaying = playbackState.isPlaying;
    const timeDelta = currentTime - prevVideoTimeRef.current;
    prevVideoTimeRef.current = currentTime;
    const isSeeking = timeDelta < -0.1 || timeDelta > 1.0;

    for (const clip of activeVideoClips) {
      const videoElement = videoMap.get(clip.id);
      if (!videoElement) continue;

      const isActuallyActive =
        playbackState.currentTime >= clip.startTime &&
        playbackState.currentTime < clip.endTime + CLIP_BOUNDARY_EPSILON;

      // Get playback speed
      const playbackSpeed = clip.playbackSpeed || 1.0;

      // Set the playback rate for speed changes
      if (isActuallyActive) {
        if (Math.abs(videoElement.playbackRate - playbackSpeed) > 0.01) {
          videoElement.playbackRate = playbackSpeed;
        }
      } else if (videoElement.playbackRate !== 1.0) {
        videoElement.playbackRate = 1.0;
      }

      const target = sourceTimeAt(clip, currentTime);
      const distance = Math.abs(videoElement.currentTime - target);
      if (isPlaying && isActuallyActive) {
        // While the element plays, small differences are left alone: a jump would stop the picture.
        const isRunning = !videoElement.paused && !isSeeking;
        if (distance > (isRunning ? 0.3 : 0.05)) seekMedia(videoElement, target);
        if (videoElement.paused && !videoElement.ended && videoElement.readyState >= 2) {
          videoElement.play().catch(() => {});
        }
      } else {
        if (!videoElement.paused) videoElement.pause();
        // Every step of the playhead counts, down to a single frame. Stopping does not move it.
        const hasMoved = Math.abs(timeDelta) > 0.001;
        if (distance > (hasMoved ? 0.004 : 0.05)) seekMedia(videoElement, target);
      }
    }
  }, [activeVideoClips, playbackState.currentTime, playbackState.isPlaying, isBuffering]);

  useEffect(() => {
    smoothPlayersRef.current.sync(
      activeVideoClips,
      videoElementsRef.current,
      playbackState.currentTime,
      playbackState.isPlaying,
    );
  }, [activeVideoClips, playbackState.currentTime, playbackState.isPlaying, smoothMotionVersion]);
  useEffect(() => {
    const players = smoothPlayersRef.current;
    return () => players.clear();
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable
      ) {
        return;
      }

      if (e.code === "Space") {
        e.preventDefault();

        const { playbackState, clips, setPlaybackState } =
          useAppStore.getState();

        if (playbackState.isPlaying) {
          setPlaybackState({ isPlaying: false });
          // Frontend video/audio elements will pause automatically via useEffect
        } else {
          // Check for any clips (video or audio)
          if (clips.length === 0) return;

          // Start playing from current position, even if in a gap
          // The updatePosition function will handle gaps with black screen + silence
          const allClips = [...clips].sort((a, b) => a.startTime - b.startTime);
          const lastClip = allClips[allClips.length - 1];
          const timelineEnd = lastClip ? lastClip.endTime : 0;

          // Only restart from beginning if we're at or past the end of timeline
          if (playbackState.currentTime >= timelineEnd) {
            // At end of timeline - restart from beginning
            setPlaybackState({
              currentTime: 0,
              isPlaying: true,
            });
          } else {
            // Start playing from current position (even if in a gap)
            setPlaybackState({ isPlaying: true });
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  // Canvas rendering. The canvas only exists while there are clips.
  const hasClips = clips.length > 0;
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext("2d", {
      alpha: false, // Disable alpha for better performance
      // willReadFrequently would make fades slow
      // That option is for pixel reading (getImageData), not for drawing operations
    });
    if (!ctx) return;

    const videoMap = videoElementsRef.current;
    const showNote = (note: string) => {
      const element = previewLoadingRef.current;
      if (!element) return;
      if (element.textContent !== note) element.textContent = note;
      element.style.display = note ? "flex" : "none";
    };
    let isActive = true;
    let videoFrameCallbackId: number | null = null;
    // Track which video element has the pending requestVideoFrameCallback
    // so we can properly cancel it during transitions
    let videoFrameCallbackTarget: HTMLVideoElement | null = null;
    let waitingSince = 0;

    const render = (
      timestamp?: number,
      metadata?: VideoFrameCallbackMetadata,
    ) => {
      if (!canvas || !ctx || !isActive) return;

      // Cancel any pending fallback rAF to prevent double-rendering
      // (either the videoFrameCallback or the rAF safety net got us here)
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      // Cancel any pending videoFrameCallback from previous render cycle
      if (videoFrameCallbackId && videoFrameCallbackTarget && "cancelVideoFrameCallback" in videoFrameCallbackTarget) {
        (videoFrameCallbackTarget as any).cancelVideoFrameCallback(videoFrameCallbackId);
        videoFrameCallbackId = null;
        videoFrameCallbackTarget = null;
      }

      // Get current state from store (avoid stale closure)
      const currentState = useAppStore.getState();
      const cachedIndex = playbackClipListsRef.current;
      const currentIndex =
        cachedIndex?.source === currentState.clips ? cachedIndex : null;
      const videoSources = currentIndex
        ? currentIndex.video
        : currentState.clips.filter(
            (c) => !c.isAudioClip && !c.isEffectContainer && !c.isTextClip,
          );
      const audioSources = currentIndex
        ? currentIndex.audio
        : currentState.clips.filter((c) => c.isAudioClip);
      const textSources = currentIndex
        ? currentIndex.text
        : currentState.clips.filter((c) => c.isTextClip);
      const effectContainerSources = currentIndex
        ? currentIndex.effectContainers
        : currentState.clips.filter((c) => c.isEffectContainer);
      const currentTime = currentState.playbackState.currentTime;
      const activeRangeStart = currentTime - CLIP_BOUNDARY_EPSILON;

      // Draw active video from bottom track to top track.
      const activeClips = (currentIndex
        ? queryClipIntervalTree(currentIndex.videoIndex, activeRangeStart, currentTime)
        : videoSources
      )
        .filter((c) => currentTime >= c.startTime && currentTime < c.endTime + CLIP_BOUNDARY_EPSILON)
        .sort((a, b) => b.trackIndex - a.trackIndex);
      const activeTextClips = (currentIndex
        ? queryClipIntervalTree(currentIndex.textIndex, activeRangeStart, currentTime)
        : textSources
      ).filter(
        (c) => currentTime >= c.startTime && currentTime < c.endTime + CLIP_BOUNDARY_EPSILON,
      );
      const activeEffectContainers = (currentIndex
        ? queryClipIntervalTree(currentIndex.effectContainerIndex, activeRangeStart, currentTime)
        : effectContainerSources
      ).filter(
        (c) => currentTime >= c.startTime && currentTime < c.endTime + CLIP_BOUNDARY_EPSILON,
      );
      const activeAudioClips = (currentIndex
        ? queryClipIntervalTree(currentIndex.audioIndex, activeRangeStart, currentTime)
        : audioSources
      ).filter(
        (c) => currentTime >= c.startTime && currentTime < c.endTime + CLIP_BOUNDARY_EPSILON,
      );
      const hasVisualContent =
        activeClips.length > 0 ||
        activeTextClips.length > 0 ||
        activeEffectContainers.length > 0;

      // Set canvas size based on project resolution (fixed)
      const projRes = useAppStore.getState().projectResolution;
      const targetWidth = projRes?.width || 1920;
      const targetHeight = projRes?.height || 1080;

      let canvasWidth = targetWidth;
      let canvasHeight = targetHeight;
      if (canvasHeight > maxPreviewResolution) {
        const scale = maxPreviewResolution / canvasHeight;
        canvasWidth = Math.floor(canvasWidth * scale);
        canvasHeight = Math.floor(canvasHeight * scale);
      }

      let isBlank = false;
      if (canvas.width !== canvasWidth || canvas.height !== canvasHeight) {
        canvas.width = canvasWidth;
        canvas.height = canvasHeight;
        isBlank = true;
      }

      // The picture on screen stays until the next one is there, instead of a black flash.
      let isWaiting = false;
      let hasPicture = false;
      for (const clip of activeClips) {
        const element = videoMap.get(clip.id);
        if (!element) continue;
        if (isMediaWaiting(element)) isWaiting = true;
        else hasPicture = true;
      }
      if (isWaiting && !isBlank && !(currentState.playbackState.isPlaying && hasPicture)) {
        if (!waitingSince) waitingSince = performance.now();
        showNote(performance.now() - waitingSince > 500 ? "Preparing preview…" : "");
        animationFrameRef.current = requestAnimationFrame(render);
        return;
      }
      waitingSince = 0;

      // Clear canvas with black
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // When no video clips at playhead, draw overlay message
      if (!hasVisualContent) {
        const message = activeAudioClips.length > 0 ? "Audio Only" : "No clip at playhead";
        ctx.save();
        ctx.fillStyle = "#666";
        ctx.font = `500 ${Math.round(canvas.height / 30)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(message, canvas.width / 2, canvas.height / 2);
        ctx.restore();
      }

      for (const clip of activeClips) {
        const mediaElement = videoMap.get(clip.id) || null;
        if (!mediaElement) continue;
        if ((mediaElement as HTMLVideoElement).readyState < 2) continue;

        // Calculate opacity, white fade, and blur from effects
        // Start with clip-level opacity (0-100, default 100)
        let opacity = (clip.opacity ?? 100) / 100;
        let whiteOverlay = 0; // White overlay opacity (0-1)
        let blurAmount = 0; // Blur amount in pixels
        const timeInClip = currentTime - clip.startTime;
        const clipDuration = clip.endTime - clip.startTime;

        if (clip.effects) {
          for (const effect of clip.effects) {
            if (effect.type === "fadeIn" && timeInClip < effect.duration) {
              opacity = Math.min(opacity, timeInClip / effect.duration);
            } else if (effect.type === "fadeOut") {
              const fadeStart = clipDuration - effect.duration;
              if (timeInClip >= fadeStart) {
                opacity = Math.min(
                  opacity,
                  1 - (timeInClip - fadeStart) / effect.duration,
                );
              }
            } else if (
              effect.type === "whiteFadeIn" &&
              timeInClip < effect.duration
            ) {
              // White fade in: start with white overlay that fades out
              const progress = timeInClip / effect.duration;
              whiteOverlay = Math.max(whiteOverlay, 1 - progress);
            } else if (effect.type === "whiteFadeOut") {
              const fadeStart = clipDuration - effect.duration;
              if (timeInClip >= fadeStart) {
                // White fade out: overlay gets more opaque towards end
                const progress = (timeInClip - fadeStart) / effect.duration;
                whiteOverlay = Math.max(whiteOverlay, progress);
              }
            }
            // Blur transitions
            else if (effect.type === "blurIn" && timeInClip < effect.duration) {
              const progress = timeInClip / effect.duration;
              blurAmount = 20 * (1 - progress);
            } else if (effect.type === "blurOut") {
              const fadeStart = clipDuration - effect.duration;
              if (timeInClip >= fadeStart) {
                const progress = (timeInClip - fadeStart) / effect.duration;
                blurAmount = 20 * progress;
              }
            }
          }
        }

        // Calculate aspect ratio and dimensions
        const vidElement = mediaElement as HTMLVideoElement;
        const picture = smoothPlayersRef.current.pictureFor(clip, currentTime) ?? mediaElement;
        const mediaWidth = vidElement.videoWidth;
        const mediaHeight = vidElement.videoHeight;

        const mediaAspect = mediaWidth / mediaHeight;
        const canvasAspect = canvas.width / canvas.height;

        let drawWidth = canvas.width;
        let drawHeight = canvas.height;
        let drawX = 0;
        let drawY = 0;

        // Fit video within canvas maintaining aspect ratio (contain mode)
        if (mediaAspect > canvasAspect) {
          // Video is wider, fit to width, letterbox top/bottom
          drawWidth = canvas.width;
          drawHeight = drawWidth / mediaAspect;
          drawY = (canvas.height - drawHeight) / 2;
        } else {
          // Video is taller, fit to height, pillarbox left/right
          drawHeight = canvas.height;
          drawWidth = drawHeight * mediaAspect;
          drawX = (canvas.width - drawWidth) / 2;
        }

        // Apply transforms and effects
        const transform = clip.transform;
        const hasTransform =
          transform &&
          (transform.x !== 0 ||
            transform.y !== 0 ||
            transform.scaleX !== 1 ||
            transform.scaleY !== 1 ||
            transform.rotation !== 0);
        const hasBlur = blurAmount > 0;
        const hasEffects = hasTransform || hasBlur;

        if (hasEffects) {
          ctx.save();

          // Apply blur filter
          if (hasBlur) {
            ctx.filter = `blur(${blurAmount}px)`;
          }

          const centerX = drawX + drawWidth / 2;
          const centerY = drawY + drawHeight / 2;

          ctx.translate(centerX, centerY);

          // Apply user transforms
          if (transform) {
            ctx.translate(transform.x || 0, transform.y || 0);

            const rotation = (transform.rotation || 0) * (Math.PI / 180);
            ctx.rotate(rotation);
          }

          // Apply user scale
          if (transform) {
            ctx.scale(transform.scaleX || 1, transform.scaleY || 1);
          }

          ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
          ctx.drawImage(
            picture,
            -drawWidth / 2,
            -drawHeight / 2,
            drawWidth,
            drawHeight,
          );
          ctx.globalAlpha = 1;

          ctx.restore();
        } else {
          // Draw video/image without transforms
          ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
          ctx.drawImage(picture, drawX, drawY, drawWidth, drawHeight);
          ctx.globalAlpha = 1;
        }

        // Apply white overlay effect if present
        if (whiteOverlay > 0) {
          ctx.save();
          ctx.globalAlpha = whiteOverlay;
          ctx.fillStyle = "#FFFFFF";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.globalAlpha = 1;
          ctx.restore();
        }
      }

      // Render text clips on top of video
      for (const textClip of activeTextClips) {
        const timeInClip = currentTime - textClip.startTime;
        const clipDuration = textClip.endTime - textClip.startTime;

        // Calculate opacity from fade effects
        let opacity = 1;
        if (textClip.effects) {
          for (const effect of textClip.effects) {
            if (effect.type === "fadeIn" && timeInClip < effect.duration) {
              opacity = Math.min(opacity, timeInClip / effect.duration);
            } else if (effect.type === "fadeOut") {
              const fadeStart = clipDuration - effect.duration;
              if (timeInClip >= fadeStart) {
                opacity = Math.min(
                  opacity,
                  1 - (timeInClip - fadeStart) / effect.duration,
                );
              }
            }
          }
        }

        // Set up text rendering
        ctx.save();

        // Scale factor used by the export renderer
        // Use textResolution from clip settings (default 1080p)
        const baseHeight = textClip.textResolution || 1080;
        const scaleFactor = canvas.height / baseHeight;

        // Scale all text properties to match current canvas resolution
        const fontSize = Math.round((textClip.fontSize || 72) * scaleFactor);
        const padding = Math.round((textClip.padding || 20) * scaleFactor);
        const shadowOffset = Math.round(2 * scaleFactor);

        // Scale transform values proportionally
        const transform = textClip.transform;
        const transformX = transform
          ? Math.round((transform.x || 0) * scaleFactor)
          : 0;
        const transformY = transform
          ? Math.round((transform.y || 0) * scaleFactor)
          : 0;
        const rotation = transform
          ? (transform.rotation || 0) * (Math.PI / 180)
          : 0;
        const scaleX = transform?.scaleX || 1;
        const scaleY = transform?.scaleY || 1;

        // Apply transform if present
        if (
          transform &&
          (transformX !== 0 ||
            transformY !== 0 ||
            rotation !== 0 ||
            scaleX !== 1 ||
            scaleY !== 1)
        ) {
          const centerX = canvas.width / 2 + transformX;
          const centerY = canvas.height / 2 + transformY;

          ctx.translate(centerX, centerY);
          ctx.rotate(rotation);
          ctx.scale(scaleX, scaleY);

          // Adjust position after transform
          ctx.translate(-canvas.width / 2, -canvas.height / 2);
        }

        // Set font properties (using scaled fontSize)
        const fontWeight = textClip.fontWeight || "bold";
        const fontStyle = textClip.fontStyle || "normal";
        const fontFamily = textClip.fontFamily || "Arial";
        ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px "${fontFamily}"`;
        ctx.textAlign = textClip.textAlign || "center";
        ctx.textBaseline = "middle";

        // Apply text shadow for better readability (scaled)
        if (textClip.textShadow) {
          ctx.shadowColor = "rgba(0, 0, 0, 0.8)";
          ctx.shadowBlur = Math.round(8 * scaleFactor);
          ctx.shadowOffsetX = shadowOffset;
          ctx.shadowOffsetY = shadowOffset;
        }

        // Draw background if specified (using scaled padding)
        if (textClip.backgroundColor) {
          const text = textClip.text || "";
          const metrics = ctx.measureText(text);

          const textX =
            textClip.textAlign === "center"
              ? canvas.width / 2
              : textClip.textAlign === "right"
                ? canvas.width - padding
                : padding;
          const textY = canvas.height / 2;

          const bgX =
            textX -
            (textClip.textAlign === "center" ? metrics.width / 2 : 0) -
            padding;
          const bgY = textY - fontSize / 2 - padding;
          const bgWidth = metrics.width + padding * 2;
          const bgHeight = fontSize + padding * 2;

          ctx.globalAlpha = opacity * 0.8;
          ctx.fillStyle = textClip.backgroundColor;
          ctx.fillRect(bgX, bgY, bgWidth, bgHeight);
        }

        // Draw text (using scaled padding for alignment)
        ctx.globalAlpha = opacity;
        ctx.fillStyle = textClip.textColor || "#FFFFFF";

        const textX =
          textClip.textAlign === "center"
            ? canvas.width / 2
            : textClip.textAlign === "right"
              ? canvas.width - padding
              : padding;
        const textY = canvas.height / 2;

        ctx.fillText(textClip.text || "", textX, textY);

        ctx.restore();
      }

      // Apply effect container effects to the entire canvas
      // This ensures effect parameter changes are reflected in preview immediately
      if (activeEffectContainers.length > 0) {
        // Helper: apply a CSS filter string batch to the canvas
        const applyFilterBatch = (filter: string) => {
          if (!filter) return;
          if (!offscreenCanvasRef.current) {
            offscreenCanvasRef.current = document.createElement("canvas");
          }
          const tempCanvas = offscreenCanvasRef.current;
          if (tempCanvas.width !== canvas.width || tempCanvas.height !== canvas.height) {
            tempCanvas.width = canvas.width;
            tempCanvas.height = canvas.height;
            offscreenCtxRef.current = tempCanvas.getContext("2d");
          }
          const tempCtx = offscreenCtxRef.current!;
          tempCtx.drawImage(canvas, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.filter = filter.trim();
          ctx.drawImage(tempCanvas, 0, 0);
          ctx.filter = "none";
        };

        // Process effects from each container in order
        // Effects that can be CSS filters are batched; non-CSS effects (vignette, fade overlays)
        // flush the current batch first, then are applied directly to canvas.
        // This ensures correct ordering: effects before vignette are applied first,
        // then vignette is drawn, then effects after vignette are applied.
        for (const container of activeEffectContainers) {
          if (!container.effects || container.effects.length === 0) continue;

          const containerTimeInClip = currentTime - container.startTime;
          const containerDuration = container.endTime - container.startTime;

          let filterString = "";

          for (const effect of container.effects) {
            if (effect.type === "colorAdjust") {
              const brightness = (effect.brightness || 0) / 100 + 1; // 0-2 range (CSS multiplicative)
              const contrast = (effect.contrast || 0) / 100 + 1; // 0-2 range
              const saturation = (effect.saturation || 0) / 100 + 1; // 0-2 range
              filterString += ` brightness(${brightness}) contrast(${contrast}) saturate(${saturation})`;
            } else if (effect.type === "hueShift") {
              const hue = effect.hue || 0;
              filterString += ` hue-rotate(${hue}deg)`;
            } else if (effect.type === "vibrance") {
              const saturation = (effect.saturation || 0) / 100 + 1;
              filterString += ` saturate(${saturation})`;
            } else if (effect.type === "sharpen") {
              // Sharpen approximated with contrast boost (canvas limitation)
              const sharpen = (effect.sharpenAmount || 0) / 200 + 1;
              filterString += ` contrast(${sharpen})`;
            } else if (effect.type === "distort") {
              const distortAmount = effect.distortAmount || 0;
              if (distortAmount > 0) {
                const hueShift = distortAmount * 3.6; // 0-360 degrees
                const blurAmount = distortAmount / 20; // 0-5px blur
                filterString += ` hue-rotate(${hueShift}deg) blur(${blurAmount}px)`;
              }
            } else if (effect.type === "invert") {
              const invertAmount = (effect.invertAmount || 0) / 100;
              if (invertAmount > 0) {
                filterString += ` invert(${invertAmount})`;
              }
            } else if (effect.type === "extract") {
              const extractAmount = (effect.extractAmount || 0) / 100;
              if (extractAmount > 0) {
                filterString += ` grayscale(${extractAmount})`;
              }
            } else if (effect.type === "vignette") {
              // Vignette is a canvas draw operation, flush CSS batch first
              applyFilterBatch(filterString);
              filterString = "";

              const vignetteAmount = (effect.vignetteAmount || 0) / 100;
              if (vignetteAmount > 0) {
                const gradient = ctx.createRadialGradient(
                  canvas.width / 2,
                  canvas.height / 2,
                  0,
                  canvas.width / 2,
                  canvas.height / 2,
                  Math.max(canvas.width, canvas.height) * 0.7,
                );
                gradient.addColorStop(0, "rgba(0,0,0,0)");
                gradient.addColorStop(1, `rgba(0,0,0,${vignetteAmount * 0.8})`);
                ctx.fillStyle = gradient;
                ctx.fillRect(0, 0, canvas.width, canvas.height);
              }
            } else if (effect.type === "fadeIn" && containerTimeInClip < effect.duration) {
              // Fade in: canvas overlay fading from black/transparent
              applyFilterBatch(filterString);
              filterString = "";

              const progress = containerTimeInClip / effect.duration;
              const overlayAlpha = 1 - progress;
              ctx.save();
              ctx.globalAlpha = Math.max(0, Math.min(1, overlayAlpha));
              ctx.fillStyle = "#000000";
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              ctx.globalAlpha = 1;
              ctx.restore();
            } else if (effect.type === "fadeOut") {
              const fadeStart = containerDuration - effect.duration;
              if (containerTimeInClip >= fadeStart) {
                applyFilterBatch(filterString);
                filterString = "";

                const progress = (containerTimeInClip - fadeStart) / effect.duration;
                ctx.save();
                ctx.globalAlpha = Math.max(0, Math.min(1, progress));
                ctx.fillStyle = "#000000";
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.globalAlpha = 1;
                ctx.restore();
              }
            } else if (effect.type === "whiteFadeIn" && containerTimeInClip < effect.duration) {
              applyFilterBatch(filterString);
              filterString = "";

              const progress = containerTimeInClip / effect.duration;
              ctx.save();
              ctx.globalAlpha = Math.max(0, Math.min(1, 1 - progress));
              ctx.fillStyle = "#FFFFFF";
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              ctx.globalAlpha = 1;
              ctx.restore();
            } else if (effect.type === "whiteFadeOut") {
              const fadeStart = containerDuration - effect.duration;
              if (containerTimeInClip >= fadeStart) {
                applyFilterBatch(filterString);
                filterString = "";

                const progress = (containerTimeInClip - fadeStart) / effect.duration;
                ctx.save();
                ctx.globalAlpha = Math.max(0, Math.min(1, progress));
                ctx.fillStyle = "#FFFFFF";
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.globalAlpha = 1;
                ctx.restore();
              }
            } else if (effect.type === "blurIn" && containerTimeInClip < effect.duration) {
              // Blur in: decreasing blur from max to 0
              applyFilterBatch(filterString);
              filterString = "";

              const progress = containerTimeInClip / effect.duration;
              const blurPx = 20 * (1 - progress);
              applyFilterBatch(`blur(${blurPx}px)`);
            } else if (effect.type === "blurOut") {
              const fadeStart = containerDuration - effect.duration;
              if (containerTimeInClip >= fadeStart) {
                applyFilterBatch(filterString);
                filterString = "";

                const progress = (containerTimeInClip - fadeStart) / effect.duration;
                const blurPx = 20 * progress;
                applyFilterBatch(`blur(${blurPx}px)`);
              }
            }
          }

          // Flush any remaining CSS filter batch for this container
          applyFilterBatch(filterString);
        }
      }

      // Draw resolution guide lines overlay
      if (useAppStore.getState().showResolutionGuides && projRes) {
        ctx.save();
        ctx.strokeStyle = "rgba(255, 255, 255, 0.25)";
        ctx.lineWidth = 1;
        ctx.setLineDash([8, 4]);

        // Border rectangle
        ctx.strokeRect(0.5, 0.5, canvas.width - 1, canvas.height - 1);

        // Center crosshair
        ctx.setLineDash([4, 8]);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
        const cx = canvas.width / 2;
        const cy = canvas.height / 2;
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, canvas.height);
        ctx.moveTo(0, cy);
        ctx.lineTo(canvas.width, cy);
        ctx.stroke();

        // Rule-of-thirds grid
        ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
        const thirdW = canvas.width / 3;
        const thirdH = canvas.height / 3;
        ctx.beginPath();
        ctx.moveTo(thirdW, 0); ctx.lineTo(thirdW, canvas.height);
        ctx.moveTo(thirdW * 2, 0); ctx.lineTo(thirdW * 2, canvas.height);
        ctx.moveTo(0, thirdH); ctx.lineTo(canvas.width, thirdH);
        ctx.moveTo(0, thirdH * 2); ctx.lineTo(canvas.width, thirdH * 2);
        ctx.stroke();

        // Resolution label
        ctx.setLineDash([]);
        ctx.font = "11px monospace";
        ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        ctx.fillText(
          `${projRes.width} x ${projRes.height}`,
          canvas.width - 8,
          canvas.height - 6,
        );
        ctx.restore();
      }

      // Continue rendering loop always (not just when playing)
      // This ensures effects are visible when scrubbing timeline
      const missingMedia = currentState.missingMedia;
      const missingClip =
        missingMedia.length > 0
          ? activeClips.find((clip) => missingMedia.includes(mediaPathOf(clip)))
          : undefined;
      showNote(missingClip ? `File not found: ${missingClip.name}` : "");
      if (isActive) {
        // Reuse state already read at top of render() to avoid redundant getState() call
        // For scheduling the next frame, activeClips from above is sufficient
        const primaryClip =
          activeClips.length > 0 ? activeClips[0] : null;
        const primaryVideo = primaryClip ? videoMap.get(primaryClip.id) : null;

        // Use requestVideoFrameCallback if available, video is playing and ready
        // Only use it if the video is actually playing (not paused)
        if (
          primaryVideo &&
          "requestVideoFrameCallback" in primaryVideo &&
          currentState.playbackState.isPlaying &&
          !primaryVideo.paused &&
          primaryVideo.readyState >= 2
        ) {
          videoFrameCallbackId = (
            primaryVideo as any
          ).requestVideoFrameCallback(render);
          videoFrameCallbackTarget = primaryVideo;
          // Also schedule requestAnimationFrame as fallback.
          // If the video element gets paused during a clip transition before
          // the next videoFrameCallback fires, the rAF ensures the render loop
          // survives. Whichever fires first cancels the other at the top of render().
          animationFrameRef.current = requestAnimationFrame(render);
        } else {
          // Fallback to requestAnimationFrame:
          // - When paused
          // - When in a gap (no active clips)
          // - When video is loading (readyState < 2)
          // - When API not available
          videoFrameCallbackTarget = null;
          animationFrameRef.current = requestAnimationFrame(render);
        }
      }
    };

    // Start render loop
    render();

    return () => {
      isActive = false;
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      // Cancel video frame callback using the tracked target element
      if (videoFrameCallbackId && videoFrameCallbackTarget && "cancelVideoFrameCallback" in videoFrameCallbackTarget) {
        (videoFrameCallbackTarget as any).cancelVideoFrameCallback(videoFrameCallbackId);
        videoFrameCallbackId = null;
        videoFrameCallbackTarget = null;
      }
    };
  }, [
    hasClips,
    playbackState.isPlaying,
    maxPreviewResolution,
    // playbackState.currentTime intentionally not included as dependency
    // The render loop reads currentTime directly from store via useAppStore.getState()
    // Including it would cause the effect to re-run and restart the render loop every frame
  ]);

  // Update timeline position during playback, also where clips overlap
  useEffect(() => {
    // Frontend has direct control over video and audio elements for better sync

    // Only run playback loop when playing
    if (!playbackState.isPlaying) return;

    let rafId: number;
    let isActive = true;
    let lastUpdateTime = performance.now();

    // Track which clip we're transitioning FROM to detect clip boundaries
    let lastActiveClipId: string | null = null;
    let waitingSince = 0;

    const updatePosition = () => {
      if (!isActive) return;

      const performanceTime = performance.now();
      const deltaTime = (performanceTime - lastUpdateTime) / 1000; // Convert to seconds
      lastUpdateTime = performanceTime;

      const currentState = useAppStore.getState();
      const currentPlaybackTime = currentState.playbackState.currentTime;
      const isCurrentlyPlaying = currentState.playbackState.isPlaying;

      if (!isCurrentlyPlaying) {
        isActive = false;
        return;
      }

      const videoMap = videoElementsRef.current;
      const indexedClips = playbackClipListsRef.current;
      const currentIndex =
        indexedClips?.source === currentState.clips ? indexedClips : null;
      const videoClips = currentIndex
        ? currentIndex.video
        : currentState.clips
            .filter((c) => !c.isAudioClip && !c.isEffectContainer && !c.isTextClip)
            .sort((a, b) => a.startTime - b.startTime);
      const audioClips = currentIndex
        ? currentIndex.audio
        : currentState.clips
            .filter((c) => c.isAudioClip)
            .sort((a, b) => a.startTime - b.startTime);
      const videoEndTime = currentIndex
        ? currentIndex.videoEndTime
        : videoClips.reduce((end, clip) => Math.max(end, clip.endTime), 0);
      const audioEndTime = currentIndex
        ? currentIndex.audioEndTime
        : audioClips.reduce((end, clip) => Math.max(end, clip.endTime), 0);

      // If there are no video clips but there are audio clips, use audio-based playback
      if (videoClips.length === 0 && audioClips.length > 0) {
        // Audio-only playback - use time-based advancement
        const newTimelinePos = currentPlaybackTime + deltaTime;

        if (newTimelinePos < audioEndTime) {
          setPlaybackState({ currentTime: newTimelinePos });
        } else {
          // Reached end of audio
          setPlaybackState({ isPlaying: false, currentTime: audioEndTime });
          return;
        }

        if (isActive) {
          rafId = requestAnimationFrame(updatePosition);
        }
        return;
      }

      // If there are no clips at all, stop playback
      if (videoClips.length === 0 && audioClips.length === 0) {
        setPlaybackState({ isPlaying: false });
        return;
      }

      const activeClipsAtPosition = (currentIndex
        ? queryClipIntervalTree(
            currentIndex.videoIndex,
            currentPlaybackTime,
            currentPlaybackTime,
          )
        : videoClips
      ).filter(
        (c) =>
          currentPlaybackTime >= c.startTime && currentPlaybackTime < c.endTime,
      );

      if (activeClipsAtPosition.length > 0) {
        // Playhead is inside one or more clips - update based on video position
        let referenceClip = null;
        let videoElement = null;

        // Try to find a loaded video element among active clips
        // Prefer the same clip we were using before for continuity
        for (const clip of activeClipsAtPosition) {
          const vidElement = videoMap.get(clip.id);
          if (vidElement && !isMediaWaiting(vidElement) && !vidElement.paused) {
            // Prefer the clip we were tracking before
            if (clip.id === lastActiveClipId || !referenceClip) {
              referenceClip = clip;
              videoElement = vidElement;
              if (clip.id === lastActiveClipId) break; // Found our preferred clip
            }
          }
        }

        // Fallback to any loaded video if preferred not found
        if (!referenceClip) {
          for (const clip of activeClipsAtPosition) {
            const vidElement = videoMap.get(clip.id);
            if (vidElement && !isMediaWaiting(vidElement) && !vidElement.error && !vidElement.ended) {
              referenceClip = clip;
              videoElement = vidElement;
              break;
            }
          }
        }

        if (referenceClip && videoElement) {
          // Track which clip we're using
          lastActiveClipId = referenceClip.id;
          waitingSince = 0;
          setIsBuffering(false);
          if (videoElement.paused) videoElement.play().catch(() => {});

          // Use video element as timing reference
          // Account for playbackSpeed when calculating timeline position
          // If playbackSpeed=0.5, video advances at half speed, but timeline should advance normally
          // So: timeInClip = (videoPosition - trimStart) / playbackSpeed
          const trimStart = referenceClip.trimStartTime || 0;
          const playbackSpeed = referenceClip.playbackSpeed || 1.0;
          const videoTimeInSource = videoElement.currentTime - trimStart;
          const timeInClip = videoTimeInSource / playbackSpeed;
          const newTimelinePos = referenceClip.startTime + timeInClip;

          // Find the end time of the current reference clip (not all clips)
          const currentClipEndTime = referenceClip.endTime;

          // Check if there's a NEXT clip that starts at or near current clip's end
          // This is the key for seamless transitions
          const nextClip = findClipStartingInRange(
            videoClips,
            currentClipEndTime - 0.1, // Allow 100ms overlap tolerance
            currentClipEndTime + 0.1,
            referenceClip.id,
          );

          // When we're approaching the end of current clip AND there's a next clip ready
          const TRANSITION_THRESHOLD = 0.05; // 50ms before end, start checking for transition
          const isNearEndOfClip =
            newTimelinePos >= currentClipEndTime - TRANSITION_THRESHOLD;

          if (isNearEndOfClip && nextClip) {
            // Check if next clip's video is loaded
            const nextVideoElement = videoMap.get(nextClip.id);
            const isNextLoaded =
              nextVideoElement && nextVideoElement.readyState >= 2;

            if (isNextLoaded && !nextVideoElement!.paused) {
              // Account for playbackSpeed when calculating timeline position
              const nextTrimStart = nextClip.trimStartTime || 0;
              const nextPlaybackSpeed = nextClip.playbackSpeed || 1.0;
              const nextVideoTimeInSource =
                nextVideoElement!.currentTime - nextTrimStart;
              const nextTimeInClip = nextVideoTimeInSource / nextPlaybackSpeed;
              const transitionTimelinePos =
                nextClip.startTime + Math.max(0, nextTimeInClip);

              // Update to next clip's position
              lastActiveClipId = nextClip.id;
              setPlaybackState({ currentTime: transitionTimelinePos });
            } else if (newTimelinePos >= currentClipEndTime) {
              // Reached end of current clip - transition to next
              lastActiveClipId = nextClip.id;

              if (isNextLoaded && nextVideoElement!.paused) {
                const nextTrimStart = nextClip.trimStartTime || 0;
                nextVideoElement!.currentTime = nextTrimStart;
                nextVideoElement!.play().catch(() => {});
              }

              setPlaybackState({ currentTime: nextClip.startTime });
            } else {
              // Not yet at end, continue normal playback
              setPlaybackState({ currentTime: newTimelinePos });
            }
          } else if (newTimelinePos >= currentClipEndTime - 0.01) {
            // Reached end of current clip, no seamless next clip found
            // Check if there's ANY next clip (even with a gap)
            const anyNextClip = findClipStartingInRange(
              videoClips,
              currentClipEndTime - 0.01,
              Number.POSITIVE_INFINITY,
              referenceClip.id,
            );

            if (
              anyNextClip &&
              anyNextClip.startTime <= currentClipEndTime + 0.01
            ) {
              // Next clip starts immediately (no gap) - transition to it
              lastActiveClipId = anyNextClip.id;

              const nextVidElement = videoMap.get(anyNextClip.id);
              if (
                nextVidElement &&
                nextVidElement.readyState >= 2 &&
                nextVidElement.paused
              ) {
                const nextTrimStart = anyNextClip.trimStartTime || 0;
                nextVidElement.currentTime = nextTrimStart;
                nextVidElement.play().catch(() => {});
              }

              setPlaybackState({ currentTime: anyNextClip.startTime });
            } else {
              // Gap before next clip or no more clips
              // Continue with time-based playback (will enter gap handling on next frame)
              setPlaybackState({ currentTime: currentClipEndTime });
            }
          } else {
            // Normal playback - just update position
            setPlaybackState({ currentTime: newTimelinePos });
          }
        } else {
          // No video can be played here. While one is still being read, the playhead waits for it:
          // running ahead would ask for another position on every frame, and none would ever arrive.
          const isWaiting = activeClipsAtPosition.some((clip) => {
            const element = videoMap.get(clip.id);
            return element && isMediaWaiting(element);
          });
          if (isWaiting) {
            if (!waitingSince) waitingSince = performanceTime;
            if (performanceTime - waitingSince < LONGEST_WAIT_MS) {
              setIsBuffering(true);
              rafId = requestAnimationFrame(updatePosition);
              return;
            }
          } else {
            waitingSince = 0;
          }
          setIsBuffering(false);

          const newTimelinePos = currentPlaybackTime + deltaTime;
          const latestEndTime = activeClipsAtPosition.reduce(
            (end, clip) => Math.max(end, clip.endTime),
            0,
          );

          if (newTimelinePos < latestEndTime) {
            setPlaybackState({ currentTime: newTimelinePos });
          } else {
            // Reached end of clip - continue to gap (will be handled on next frame)
            setPlaybackState({ currentTime: latestEndTime });
          }
        }
      } else {
        waitingSince = 0;
        setIsBuffering(false);
        // Playhead is in a gap or before/after all clips
        // Continue time-based playback with black screen and silence
        const newTimelinePos = currentPlaybackTime + deltaTime;

        // Find the last clip end time and next clip start time
        const lastClipEndTime = videoEndTime;
        const nextClip = findClipStartingInRange(
          videoClips,
          currentPlaybackTime,
          Number.POSITIVE_INFINITY,
          undefined,
          true,
        );

        // Also check audio clips for timeline end
        const timelineEndTime = Math.max(lastClipEndTime, audioEndTime);

        const firstVideoClip = videoClips[0];

        if (firstVideoClip && currentPlaybackTime < firstVideoClip.startTime) {
          // Before first clip - play gap until first clip starts
          if (newTimelinePos >= firstVideoClip.startTime) {
            // Reached first clip
            lastActiveClipId = firstVideoClip.id;

            const firstVidElement = videoMap.get(firstVideoClip.id);
            if (
              firstVidElement &&
              firstVidElement.readyState >= 2 &&
              firstVidElement.paused
            ) {
              const trimStart = firstVideoClip.trimStartTime || 0;
              firstVidElement.currentTime = trimStart;
              firstVidElement.play().catch(() => {});
            }

            setPlaybackState({ currentTime: firstVideoClip.startTime });
          } else {
            // Still in gap before first clip - continue time-based playback
            setPlaybackState({ currentTime: newTimelinePos });
          }
        } else if (nextClip) {
          // In a gap between clips - play gap until next clip starts
          if (newTimelinePos >= nextClip.startTime) {
            // Reached next clip
            lastActiveClipId = nextClip.id;

            const nextVidElement = videoMap.get(nextClip.id);
            if (
              nextVidElement &&
              nextVidElement.readyState >= 2 &&
              nextVidElement.paused
            ) {
              const trimStart = nextClip.trimStartTime || 0;
              nextVidElement.currentTime = trimStart;
              nextVidElement.play().catch(() => {});
            }

            setPlaybackState({ currentTime: nextClip.startTime });
          } else {
            // Still in gap - continue time-based playback (black screen + silence)
            setPlaybackState({ currentTime: newTimelinePos });
          }
        } else {
          // After all video clips (or no video clips) - check if there's still audio playing
          if (newTimelinePos < timelineEndTime) {
            // Still have content (audio) to play - continue with black screen
            setPlaybackState({ currentTime: newTimelinePos });
          } else {
            // After all clips - stop playback
            setPlaybackState({
              isPlaying: false,
              currentTime: timelineEndTime,
            });
            return;
          }
        }
      }

      if (isActive) {
        rafId = requestAnimationFrame(updatePosition);
      }
    };

    rafId = requestAnimationFrame(updatePosition);

    return () => {
      isActive = false;
      setIsBuffering(false);
      if (rafId) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [playbackState.isPlaying]); // Only depend on isPlaying, read currentTime fresh from store each frame

  const handlePlay = () => {
    // This prevents conflicts and ensures smooth video/audio sync
    if (playbackState.isPlaying) {
      setPlaybackState({ isPlaying: false });
      // Frontend video/audio elements will pause automatically via useEffect
    } else {
      // Start playing from current position, even if in a gap
      // The updatePosition function will handle gaps with black screen + silence
      const allClips = [...clips].sort((a, b) => a.startTime - b.startTime);
      const lastClip =
        allClips.length > 0 ? allClips[allClips.length - 1] : null;
      const timelineEnd = lastClip ? lastClip.endTime : 0;

      // Only jump to first clip if we're at or past the end of timeline
      if (playbackState.currentTime >= timelineEnd && allClips.length > 0) {
        // At end of timeline - restart from beginning
        setPlaybackState({
          currentTime: 0,
          isPlaying: true,
        });
      } else {
        // Start playing from current position (even if in a gap)
        setPlaybackState({ isPlaying: true });
      }
    }
  };

  const getTimelineDuration = () => {
    // Include all clips (video and audio) in timeline duration calculation
    if (clips.length === 0) return 0;
    return Math.max(...clips.map((c) => c.endTime));
  };

  // Handle double-click on canvas to select text clips
  const handleCanvasDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Get canvas bounding rect to convert mouse coordinates
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;

    // Convert mouse position to canvas coordinates (accounting for UI scale)
    const canvasX = ((e.clientX - rect.left) / uiScale) * scaleX;
    const canvasY = ((e.clientY - rect.top) / uiScale) * scaleY;

    // Find text clips currently visible
    const textClips = clips.filter(
      (c) =>
        c.isTextClip &&
        playbackState.currentTime >= c.startTime &&
        playbackState.currentTime < c.endTime + CLIP_BOUNDARY_EPSILON,
    );

    // Check each text clip from top to bottom (reverse order, as later clips render on top)
    for (let i = textClips.length - 1; i >= 0; i--) {
      const textClip = textClips[i];

      // Create temporary canvas context for measuring text
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;

      ctx.save();

      // Use same scale factor as rendering
      const baseHeight = textClip.textResolution || 1080;
      const scaleFactor = canvas.height / baseHeight;

      // Set font properties to measure correctly (scaled)
      const fontSize = Math.round((textClip.fontSize || 72) * scaleFactor);
      const padding = Math.round((textClip.padding || 20) * scaleFactor);
      const fontWeight = textClip.fontWeight || "bold";
      const fontStyle = textClip.fontStyle || "normal";
      const fontFamily = textClip.fontFamily || "Arial";
      ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px "${fontFamily}"`;
      ctx.textAlign = textClip.textAlign || "center";
      ctx.textBaseline = "middle";

      // Calculate text position (same as rendering logic, with scaling)
      const transform = textClip.transform;
      const transformX = transform
        ? Math.round((transform.x || 0) * scaleFactor)
        : 0;
      const transformY = transform
        ? Math.round((transform.y || 0) * scaleFactor)
        : 0;

      let textX =
        textClip.textAlign === "center"
          ? canvas.width / 2
          : textClip.textAlign === "right"
            ? canvas.width - padding
            : padding;
      let textY = canvas.height / 2;

      // Apply transform if present
      if (transform) {
        textX += transformX;
        textY += transformY;
      }

      // Measure text bounds
      const text = textClip.text || "";
      const metrics = ctx.measureText(text);
      const textWidth = metrics.width;
      const textHeight = fontSize; // Approximate height

      // Calculate bounding box based on text alignment
      let boxX, boxY, boxWidth, boxHeight;

      if (textClip.textAlign === "center") {
        boxX = textX - textWidth / 2;
      } else if (textClip.textAlign === "right") {
        boxX = textX - textWidth;
      } else {
        boxX = textX;
      }

      boxY = textY - textHeight / 2;
      boxWidth = textWidth;
      boxHeight = textHeight;

      ctx.restore();

      // Check if click is within text bounds
      if (
        canvasX >= boxX &&
        canvasX <= boxX + boxWidth &&
        canvasY >= boxY &&
        canvasY <= boxY + boxHeight
      ) {
        // Found a text clip that was clicked
        setSelectedClip(textClip.id);

        // Focus the text content textarea in Inspector
        // Use setTimeout to allow React to update first
        setTimeout(() => {
          // Find textarea in the inspector panel (text content editor)
          const inspector = document.querySelector(".inspector-panel");
          const textarea = inspector?.querySelector(
            "textarea",
          ) as HTMLTextAreaElement;
          if (textarea) {
            textarea.focus();
            // Select all text for easy editing
            textarea.select();
          }
        }, 100);

        return; // Exit after finding first match (topmost text)
      }
    }
  };

  return (
    <section className="preview-panel">
      <div className="panel-title">Preview</div>
      {clips.length > 0 ? (
        <div className="preview-canvas">
          <canvas
            ref={canvasRef}
            onDoubleClick={handleCanvasDoubleClick}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "contain",
              borderRadius: "12px",
              background: "#000",
              // Hardware acceleration for real-time rendering
              transform: "translateZ(0)",
              willChange: "contents",
              backfaceVisibility: "hidden",
              WebkitFontSmoothing: "antialiased",
              cursor: "default",
            }}
          />
          <div
            ref={previewLoadingRef}
            style={{
              position: "absolute",
              bottom: "12px",
              left: "50%",
              transform: "translateX(-50%)",
              background: "rgba(0,0,0,0.6)",
              color: "#fff",
              fontSize: "12px",
              padding: "6px 12px",
              borderRadius: "6px",
              display: "none",
              alignItems: "center",
              gap: "8px",
              pointerEvents: "none",
              zIndex: 5,
            }}
          >
          </div>
        </div>
      ) : null}

      <div className="time-transport">
        <div className="timecode">
          {formatTimecode(playbackState.currentTime)} /{" "}
          {formatTimecode(getTimelineDuration())}
        </div>
        <div className="transport">
          {/* Skip to start */}
          <button
            className="btn square transport-btn"
            onClick={() => {
              const allClips = [...clips].sort((a, b) => a.startTime - b.startTime);
              const firstClip = allClips[0];
              setPlaybackState({
                currentTime: firstClip ? firstClip.startTime : 0,
                isPlaying: false,
              });
            }}
            disabled={clips.length === 0}
            title="Skip to Start (Home)"
          >
            <SkipBack size={16} />
          </button>
          {/* Previous frame / step back */}
          <button
            className="btn square transport-btn"
            onClick={() => {
              const frameTime = 1 / 30; // 30 fps
              const newTime = Math.max(
                0,
                playbackState.currentTime - frameTime,
              );
              setPlaybackState({ currentTime: newTime, isPlaying: false });
            }}
            disabled={clips.length === 0}
            title="Previous Frame (←)"
          >
            <StepBack size={16} />
          </button>
          {/* Play/Pause */}
          <button
            className="btn square transport-btn play-btn"
            onClick={handlePlay}
            disabled={clips.length === 0}
            title="Play/Pause (Space)"
          >
            {playbackState.isPlaying ? <Pause size={18} /> : <Play size={18} />}
          </button>
          {/* Next frame / step forward */}
          <button
            className="btn square transport-btn"
            onClick={() => {
              const frameTime = 1 / 30; // 30 fps
              const maxTime = getTimelineDuration();
              const newTime = Math.min(
                maxTime,
                playbackState.currentTime + frameTime,
              );
              setPlaybackState({ currentTime: newTime, isPlaying: false });
            }}
            disabled={clips.length === 0}
            title="Next Frame (→)"
          >
            <StepForward size={16} />
          </button>
          {/* Skip to end */}
          <button
            className="btn square transport-btn"
            onClick={() => {
              const maxTime = getTimelineDuration();
              setPlaybackState({ currentTime: maxTime, isPlaying: false });
            }}
            disabled={clips.length === 0}
            title="Skip to End (End)"
          >
            <SkipForward size={16} />
          </button>
        </div>
      </div>
    </section>
  );
}

