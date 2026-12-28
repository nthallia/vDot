import { memo, useState } from "react";
import { useAppStore } from "../stores/appStore";
import { useDialogStore } from "../stores/dialogStore";
import { getVideoEngine } from "../services/VideoEngineService";
import { Clip } from "../types";
import {
  duplicateClipGroup,
  getLinkedClips,
  repairLinks,
  splitClipGroup,
} from "../utils/clipGroups";
import { formatTimecode } from "../utils/timecode";
import { clampZoom } from "../utils/timelineView";
import {
  Scissors,
  Trash2,
  Copy,
  Link,
  Unlink,
  CircleX,
  Sparkles,
  Type,
  Magnet,
  Rows3,
  Minus,
  Plus,
  Volume2,
} from "lucide-react";

const sliderFill = (position: number) =>
  ({ "--fill-from": "0%", "--fill-to": `${(position * 100).toFixed(1)}%` }) as React.CSSProperties;

const TimelineTimecode = memo(function TimelineTimecode({ duration }: { duration: number }) {
  const currentTime = useAppStore((state) => state.playbackState.currentTime);

  return (
    <div className="timeline-toolbar__timecode" aria-label="Playhead time and sequence duration">
      <span className="timeline-toolbar__current-time">
        {formatTimecode(currentTime)}
      </span>
      <span className="timeline-toolbar__duration">
        / {formatTimecode(duration)}
      </span>
    </div>
  );
});

export default function Toolbar() {
  const { showAlert, showConfirm } = useDialogStore();
  const clips = useAppStore((state) => state.clips);
  const updateClip = useAppStore((state) => state.updateClip);
  const addClip = useAppStore((state) => state.addClip);
  const batchUpdateClips = useAppStore((state) => state.batchUpdateClips);
  const setSelectedClip = useAppStore((state) => state.setSelectedClip);
  const selectedClipId = useAppStore((state) => state.selectedClipId);
  const selectedClipIds = useAppStore((state) => state.selectedClipIds);
  const clearSelection = useAppStore((state) => state.clearSelection);
  const magnetEnabled = useAppStore((state) => state.magnetEnabled);
  const setMagnetEnabled = useAppStore((state) => state.setMagnetEnabled);
  const inMarker = useAppStore((state) => state.inMarker);
  const setInMarker = useAppStore((state) => state.setInMarker);
  const outMarker = useAppStore((state) => state.outMarker);
  const setOutMarker = useAppStore((state) => state.setOutMarker);
  const timelineZoom = useAppStore((state) => state.timelineZoom);
  const setTimelineZoom = useAppStore((state) => state.setTimelineZoom);
  // What is being typed into the zoom field.
  const [zoomDraft, setZoomDraft] = useState<string | null>(null);
  const globalVolume = useAppStore((state) => state.globalVolume);
  const setGlobalVolume = useAppStore((state) => state.setGlobalVolume);

  const handleSplitClip = () => {
    const selectedClip = clips.find((c) => c.id === selectedClipId);
    if (!selectedClip) {
      showAlert("Please select a clip to split", { title: "Split" });
      return;
    }

    const splitTime = useAppStore.getState().playbackState.currentTime;

    if (
      splitTime <= selectedClip.startTime ||
      splitTime >= selectedClip.endTime
    ) {
      showAlert("Playhead must be within the selected clip to split", { title: "Split" });
      return;
    }

    const split = splitClipGroup(clips, selectedClip, splitTime);
    batchUpdateClips(() => split.clips);
    setSelectedClip(split.selectedId);
  };

  const handleDeleteClip = async () => {
    if (selectedClipId) {
      const selectedClip = clips.find((c) => c.id === selectedClipId);
      if (!selectedClip) return;

      // One of several audio streams can go on its own; otherwise linked clips go together.
      const linkedClips = getLinkedClips(clips, selectedClip);
      const hasOtherAudio = selectedClip.isAudioClip && linkedClips.some((c) => c.isAudioClip);
      const removedIds = [selectedClip, ...(hasOtherAudio ? [] : linkedClips)].map((c) => c.id);

      let confirmMessage = "Delete selected clip?";
      if (hasOtherAudio) {
        confirmMessage = "Delete selected audio clip? Its video and other audio stay.";
      } else if (linkedClips.length > 0) {
        confirmMessage = "Delete selected clip and its linked audio/video?";
      }

      const confirmed = await showConfirm(confirmMessage, { title: "Delete", variant: "danger", confirmLabel: "Delete" });
      if (!confirmed) return;

      batchUpdateClips((current) =>
        repairLinks(current.filter((c) => !removedIds.includes(c.id))),
      );
      const videoEngine = getVideoEngine();
      removedIds.forEach((id) => videoEngine.removeClip(id));

      setSelectedClip(null);
    } else {
      showAlert("Please select a clip to delete", { title: "Delete" });
    }
  };

  const handleLinkUnlink = () => {
    // Check if we should link or unlink
    if (selectedClipIds.length === 2) {
      // Link two selected clips
      const [clipId1, clipId2] = selectedClipIds;
      const clip1 = clips.find((c) => c.id === clipId1);
      const clip2 = clips.find((c) => c.id === clipId2);

      if (!clip1 || !clip2) return;

      // Check if one is video and one is audio
      const isValidPair =
        (clip1.isAudioClip && !clip2.isAudioClip) ||
        (!clip1.isAudioClip && clip2.isAudioClip);

      if (!isValidPair) {
        showAlert("Please select one video clip and one audio clip to link", { title: "Link" });
        return;
      }

      // Link the audio clip to the video, next to any audio the video already has
      const [video, audio] = clip1.isAudioClip ? [clip2, clip1] : [clip1, clip2];
      const hasAudio = getLinkedClips(clips, video).length > 0;
      batchUpdateClips((current) =>
        current.map((c) =>
          c.id === audio.id
            ? { ...c, linkedClipId: video.id }
            : c.id === video.id && !hasAudio
              ? { ...c, linkedClipId: audio.id }
              : c,
        ),
      );

      clearSelection();
    } else if (selectedClipId) {
      // Unlink single selected clip
      const selectedClip = clips.find((c) => c.id === selectedClipId);
      if (!selectedClip || !selectedClip.linkedClipId) {
        showAlert("This clip is not linked to another clip", { title: "Link" });
        return;
      }

      // An audio clip leaves its group; a video lets go of all its audio.
      batchUpdateClips((current) =>
        current.map((c) =>
          c.id === selectedClip.id || (!selectedClip.isAudioClip && c.linkedClipId === selectedClip.id)
            ? { ...c, linkedClipId: undefined }
            : c.linkedClipId === selectedClip.id
              ? {
                  ...c,
                  linkedClipId: current.find(
                    (other) =>
                      other.isAudioClip && other.id !== selectedClip.id && other.linkedClipId === c.id,
                  )?.id,
                }
              : c,
        ),
      );
    }
  };

  // Determine button state
  const getLinkButtonState = () => {
    if (selectedClipIds.length === 2) {
      const [clipId1, clipId2] = selectedClipIds;
      const clip1 = clips.find((c) => c.id === clipId1);
      const clip2 = clips.find((c) => c.id === clipId2);

      if (!clip1 || !clip2) return { label: "Link", disabled: true };

      const isValidPair =
        (clip1.isAudioClip && !clip2.isAudioClip) ||
        (!clip1.isAudioClip && clip2.isAudioClip);

      return {
        label: "Link",
        disabled: !isValidPair,
        title: isValidPair
          ? "Link selected video and audio clips"
          : "Select one video and one audio clip",
      };
    } else if (selectedClipId) {
      const selectedClip = clips.find((c) => c.id === selectedClipId);
      const hasLink = selectedClip?.linkedClipId;

      return {
        label: hasLink ? "Unlink" : "Link",
        disabled: !hasLink,
        title: hasLink ? "Unlink audio and video" : "Select two clips to link",
      };
    }

    return { label: "Link", disabled: true, title: "Select clips to link" };
  };

  const linkButtonState = getLinkButtonState();

  const handleDuplicateClip = () => {
    const selectedClip = clips.find((c) => c.id === selectedClipId);
    if (!selectedClip) {
      showAlert("Please select a clip to duplicate", { title: "Duplicate" });
      return;
    }

    const copies = duplicateClipGroup(clips, selectedClip);
    batchUpdateClips((current) => [...current, ...copies]);
  };

  const handleSetInMarker = () => {
    const currentTime = useAppStore.getState().playbackState.currentTime;
    setInMarker(currentTime);
  };

  const handleSetOutMarker = () => {
    const currentTime = useAppStore.getState().playbackState.currentTime;
    setOutMarker(currentTime);
  };

  const handleClearMarkers = () => {
    setInMarker(null);
    setOutMarker(null);
  };

  const handleAddFadeIn = () => {
    const selectedClip = clips.find((c) => c.id === selectedClipId);
    if (!selectedClip || !selectedClipId) {
      showAlert("Please select a clip to add fade in", { title: "Fade In" });
      return;
    }

    const duration = 1.0; // 1 second fade
    const effects = selectedClip.effects || [];

    // Remove existing fade in
    const filteredEffects = effects.filter((e) => e.type !== "fadeIn");

    // Add new fade in
    const newEffect = {
      id: `effect-${Date.now()}`,
      type: "fadeIn" as const,
      duration,
    };

    updateClip(selectedClipId, { effects: [...filteredEffects, newEffect] });
  };

  const handleAddFadeOut = () => {
    const selectedClip = clips.find((c) => c.id === selectedClipId);
    if (!selectedClip || !selectedClipId) {
      showAlert("Please select a clip to add fade out", { title: "Fade Out" });
      return;
    }

    const duration = 1.0; // 1 second fade
    const effects = selectedClip.effects || [];

    // Remove existing fade out
    const filteredEffects = effects.filter((e) => e.type !== "fadeOut");

    // Add new fade out
    const newEffect = {
      id: `effect-${Date.now()}`,
      type: "fadeOut" as const,
      duration,
    };

    updateClip(selectedClipId, { effects: [...filteredEffects, newEffect] });
  };

  const handleRemoveFades = () => {
    const selectedClip = clips.find((c) => c.id === selectedClipId);
    if (
      !selectedClip ||
      !selectedClipId ||
      !selectedClip.effects ||
      selectedClip.effects.length === 0
    ) {
      return;
    }

    // Remove all fade effects
    const filteredEffects = selectedClip.effects.filter(
      (e) => e.type !== "fadeIn" && e.type !== "fadeOut",
    );
    updateClip(selectedClipId, {
      effects: filteredEffects.length > 0 ? filteredEffects : undefined,
    });
  };

  const timelineDuration = clips.reduce(
    (max, clip) => Math.max(max, clip.endTime),
    0,
  );

  return (
    <section className="toolbar timeline-toolbar" aria-label="Timeline controls">
      <div className="timeline-toolbar__topline">
        <div className="timeline-toolbar__identity">
          <div className="timeline-toolbar__title">
            <Rows3 size={16} aria-hidden="true" />
            <span>Timeline</span>
          </div>
          <TimelineTimecode duration={timelineDuration} />
        </div>

        <div className="timeline-toolbar__view-controls">
          <div className="timeline-zoom" aria-label="Timeline zoom controls">
            <span className="timeline-zoom__label">Timeline Zoom</span>
            <button
              className="timeline-icon-button"
              onClick={() => setTimelineZoom(clampZoom(timelineZoom / 1.25))}
              title="Zoom out"
              aria-label="Zoom out"
            >
              <Minus size={13} />
            </button>
            <input
              type="range"
              className="property-slider timeline-zoom__range"
              style={sliderFill((Math.log10(timelineZoom) + 2) / 4)}
              min={0}
              max={4}
              step={0.01}
              value={Math.log10(timelineZoom) + 2}
              onChange={(e) => setTimelineZoom(clampZoom(10 ** (parseFloat(e.target.value) - 2)))}
              onPointerUp={(e) => e.currentTarget.blur()}
              title="Timeline zoom, from the whole project to single frames"
              aria-label="Timeline zoom"
            />
            <button
              className="timeline-icon-button"
              onClick={() => setTimelineZoom(clampZoom(timelineZoom * 1.25))}
              title="Zoom in"
              aria-label="Zoom in"
            >
              <Plus size={13} />
            </button>
            <button
              className={`timeline-reset-button${timelineZoom === 1.0 ? " is-active" : ""}`}
              onClick={() => setTimelineZoom(1.0)}
              title="Reset to 100%"
            >
              100%
            </button>
            <input
              type="text"
              inputMode="numeric"
              className="timeline-zoom__number"
              value={zoomDraft ?? String(Math.round(timelineZoom * 100))}
              onFocus={(e) => {
                const input = e.currentTarget;
                requestAnimationFrame(() => input.select());
              }}
              onChange={(e) => setZoomDraft(e.target.value.replace(/\D/g, "").slice(0, 5))}
              onBlur={() => {
                const typed = parseInt(zoomDraft ?? "");
                if (typed > 0) setTimelineZoom(clampZoom(typed / 100));
                setZoomDraft(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  const input = e.currentTarget;
                  setZoomDraft(null);
                  requestAnimationFrame(() => input.blur());
                }
              }}
              title="Zoom level, 1% to 10000%"
              aria-label="Zoom percentage"
            />
            <span className="timeline-zoom__suffix">%</span>
          </div>

          <div className="timeline-global-volume">
            <Volume2 size={14} aria-hidden="true" />
            <span>Global</span>
            <input
              type="range"
              className="property-slider timeline-global-volume__range"
              style={sliderFill(globalVolume ?? 1)}
              min="0"
              max="100"
              value={(globalVolume ?? 1) * 100}
              onChange={(e) => setGlobalVolume(parseInt(e.target.value) / 100)}
              onPointerUp={(e) => e.currentTarget.blur()}
              title="Global Audio Volume"
              aria-label="Global audio volume"
            />
            <span className="timeline-global-volume__value">
              {Math.round((globalVolume ?? 1) * 100)}%
            </span>
          </div>
        </div>
      </div>

      <div className="timeline-toolbar__actions" aria-label="Timeline editing actions">
        <div className="timeline-toolbar__group">
          <button
            className={`btn timeline-action-button${magnetEnabled ? " is-active" : ""}`}
            onClick={() => setMagnetEnabled(!magnetEnabled)}
            title="Toggle magnet mode - snap clips to each other"
            aria-pressed={magnetEnabled}
          >
            <Magnet size={14} /> Magnet
          </button>
          <button
            className={`btn timeline-action-button timeline-action-button--in${inMarker !== null ? " is-set" : ""}`}
            onClick={handleSetInMarker}
            title="Set IN marker at playhead position"
          >
            <span className="timeline-marker-dot timeline-marker-dot--in" />
            Set in (Green)
          </button>
          <button
            className={`btn timeline-action-button timeline-action-button--out${outMarker !== null ? " is-set" : ""}`}
            onClick={handleSetOutMarker}
            title="Set OUT marker at playhead position"
          >
            <span className="timeline-marker-dot timeline-marker-dot--out" />
            Set out (Blue)
          </button>
          <button
            className="btn timeline-action-button"
            onClick={handleClearMarkers}
            disabled={inMarker === null && outMarker === null}
            title="Clear IN/OUT markers"
          >
            <CircleX size={14} /> Clear markers
          </button>
        </div>

        <span className="timeline-toolbar__separator" aria-hidden="true" />

        <div className="timeline-toolbar__group">
          <button className="btn timeline-action-button" onClick={handleSplitClip} disabled={!selectedClipId}>
            <Scissors size={14} /> Split
          </button>
          <button className="btn timeline-action-button timeline-action-button--danger" onClick={handleDeleteClip} disabled={!selectedClipId}>
            <Trash2 size={14} /> Delete
          </button>
          <button className="btn timeline-action-button" onClick={handleDuplicateClip} disabled={!selectedClipId}>
            <Copy size={14} /> Duplicate
          </button>
          <button
            className="btn timeline-action-button"
            onClick={handleLinkUnlink}
            disabled={linkButtonState.disabled}
            title={linkButtonState.title}
          >
            {linkButtonState.label === "Unlink" ? <Unlink size={14} /> : <Link size={14} />}
            {linkButtonState.label}
          </button>
        </div>

        <span className="timeline-toolbar__separator" aria-hidden="true" />

        <div className="timeline-toolbar__group">
          <button
            className="btn timeline-action-button timeline-action-button--effect"
            onClick={() => {
              const currentTime = useAppStore.getState().playbackState.currentTime;
              const duration = 5.0;
              const effectContainer: Clip = {
                id: `effect-container-${Date.now()}`,
                filePath: "",
                name: "Effect Container",
                duration,
                startTime: currentTime,
                endTime: currentTime + duration,
                trackIndex: 0,
                isEffectContainer: true,
                effects: [],
              };
              addClip(effectContainer);
              setSelectedClip(effectContainer.id);
            }}
            title="Add effect container/adjustment layer"
          >
            <Sparkles size={14} /> Effect Container
          </button>
          <button
            className="btn timeline-action-button timeline-action-button--text"
            onClick={() => {
              const currentTime = useAppStore.getState().playbackState.currentTime;
              const duration = 5.0;
              const textClip: Clip = {
                id: `text-${Date.now()}`,
                filePath: "",
                name: "Text",
                duration,
                startTime: currentTime,
                endTime: currentTime + duration,
                trackIndex: 0,
                isTextClip: true,
                text: "Double-click to edit",
                fontSize: 72,
                fontFamily: "Arial",
                textColor: "#FFFFFF",
                textAlign: "center",
                fontWeight: "bold",
                fontStyle: "normal",
                textShadow: true,
                transform: {
                  x: 0,
                  y: 0,
                  scaleX: 1,
                  scaleY: 1,
                  rotation: 0,
                },
              };
              addClip(textClip);
              setSelectedClip(textClip.id);
            }}
            title="Add text overlay"
          >
            <Type size={14} /> Text
          </button>
        </div>
      </div>
    </section>
  );
}
