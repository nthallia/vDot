import { useState, useEffect, useRef } from "react";
import { useAppStore } from "../stores/appStore";
import { useDialogStore } from "../stores/dialogStore";
import { checkMedia, fileNameOf, isSamePath, mediaPathOf } from "../services/mediaLinks";
import {
  Target,
  FolderOutput,
  Video,
  Volume2,
} from "lucide-react";

interface ExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

export default function ExportDialog({ isOpen, onClose }: ExportDialogProps) {
  const clips = useAppStore((state) => state.clips);
  const inMarker = useAppStore((state) => state.inMarker);
  const outMarker = useAppStore((state) => state.outMarker);
  const projectResolution = useAppStore((state) => state.projectResolution);

  const { showAlert, showPrompt } = useDialogStore();

  const hasVideoClips = clips.some(
    (clip) => !clip.isAudioClip && !clip.isEffectContainer && !clip.isTextClip,
  );

  // Calculate timeline duration
  // Export up to the end of the last clip, not the empty padding the timeline shows.
  const timelineDuration = clips.reduce(
    (max, clip) => Math.max(max, clip.endTime),
    0,
  );

  // Export settings
  const [preset, setPreset] = useState("YouTube 1080p");
  const [outputPath, setOutputPath] = useState("");
  const [container, setContainer] = useState("MP4 (AV1/Opus)");

  // Video settings
  const [videoCodec, setVideoCodec] = useState(
    "AV1 - royalty-free",
  );
  const [resolutionWidth, setResolutionWidth] = useState(projectResolution?.width || 1920);
  const [resolutionHeight, setResolutionHeight] = useState(projectResolution?.height || 1080);
  const [frameRate, setFrameRate] = useState(30);
  const [videoBitrate, setVideoBitrate] = useState(8000);
  const [quality, setQuality] = useState(18);
  const [videoPreset, setVideoPreset] = useState("Medium - Balanced");

  // Audio settings
  const [audioCodec, setAudioCodec] = useState("Opus - royalty-free");
  const [audioBitrate, setAudioBitrate] = useState(192);
  const [sampleRate, setSampleRate] = useState("48000 Hz (Standard)");
  const [channels, setChannels] = useState("Stereo (2 channels)");

  // Export range
  const startTime = inMarker !== null ? inMarker : 0;
  const endTime = outMarker !== null ? outMarker : timelineDuration;
  const duration = endTime - startTime;

  // The bitrate is an upper limit, so the file is usually smaller.
  const estimatedSize = (((videoBitrate + audioBitrate) * duration) / 8 / 1024).toFixed(1);

  const formatTime = (seconds: number) => {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  };

  const handleBrowse = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    try {
      // The Tauri bridge keeps the native save dialog available to the renderer.
      if ((window as any).electron?.dialog) {
        const extension = container.toUpperCase().includes("MKV") ? "mkv" : "mp4";
        const filters = [
          { name: "MP4 video (AV1 + Opus)", extensions: ["mp4"] },
          { name: "Matroska video (AV1 + Opus)", extensions: ["mkv"] },
        ];

        const result = await (window as any).electron.dialog.showSaveDialog({
          title: "Export Video",
          defaultPath: `export.${extension}`,
          filters: filters,
        });

        if (result && !result.canceled && result.filePath) {
          setOutputPath(result.filePath);
          return;
        }
      }
    } catch (error) {
      console.error("Could not open the save dialog:", error);
    }

    // Fallback to prompt
    const extension = container.toUpperCase().includes("MKV") ? "mkv" : "mp4";
    const defaultPath = `C:\\Users\\Desktop\\export.${extension}`;

    const examplePath = `C:\\Users\\YourName\\Desktop\\video.${extension}`;

    const path = await showPrompt(
      `Enter the full output file path:\n\nExample: ${examplePath}`,
      { title: "Output Path", defaultValue: defaultPath },
    );

    if (path && path.trim()) {
      setOutputPath(path.trim());
    }
  };

  const [isRendering, setIsRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const renderUnlistenRef = useRef<Array<() => void>>([]);

  const clearRenderListeners = () => {
    renderUnlistenRef.current.forEach((unlisten) => unlisten());
    renderUnlistenRef.current = [];
  };

  useEffect(() => () => clearRenderListeners(), []);

  // Cancel render handler
  const handleCancelRender = async () => {
    if (!isRendering) return;

    try {
      await window.renderAPI.cancel();
    } catch (error) {
      console.error("Failed to cancel render:", error);
      await showAlert(`Failed to cancel render: ${error}`, { title: "Render Error", variant: "danger" });
    }
  };

  const handleStartRender = async () => {
    if (!outputPath) {
      await showAlert("Please select an output file location", { title: "Missing Path", variant: "warning" });
      return;
    }

    if (
      !Number.isInteger(resolutionWidth) ||
      resolutionWidth < 16 ||
      resolutionWidth > 7680 ||
      !Number.isInteger(resolutionHeight) ||
      resolutionHeight < 16 ||
      resolutionHeight > 4320
    ) {
      await showAlert(
        "Choose a resolution from 16×16 up to 7680×4320 pixels.",
        { title: "Unsupported resolution", variant: "warning" },
      );
      return;
    }

    if (!hasVideoClips) {
      await showAlert("The Rust renderer currently needs at least one video clip. Audio-only export will be added in a later renderer step.", { title: "Video clip required", variant: "warning" });
      return;
    }

    const extension = container.toUpperCase().includes("MKV") ? ".mkv" : ".mp4";
    if (!outputPath.toLowerCase().endsWith(extension)) {
      await showAlert(`Choose an output path ending in ${extension} for the selected container.`, { title: "File extension mismatch", variant: "warning" });
      return;
    }

    const isSource = useAppStore
      .getState()
      .mediaFiles.some((file) => isSamePath(mediaPathOf(file), outputPath));
    if (isSource) {
      await showAlert(
        "This would replace a file that your project uses. Choose another name or folder for the export.",
        { title: "File is in use", variant: "warning" },
      );
      return;
    }

    const missing = await checkMedia();
    const missingNames = new Set(
      clips.filter((clip) => missing.includes(mediaPathOf(clip))).map((clip) => fileNameOf(mediaPathOf(clip))),
    );
    if (missingNames.size > 0) {
      await showAlert(
        `These files are used on the timeline but cannot be found:\n\n${[...missingNames].join("\n")}\n\nLocate them under Project Files, then export again.`,
        { title: "Files not found", variant: "warning" },
      );
      return;
    }

    // Get media files from store to find actual file paths
    const { mediaFiles, audioTrackVolumes } = useAppStore.getState();

    // Convert timeline clips to backend format
    const timelineClips = clips.map((clip) => {
      // Try to get _filePath from clip first
      let actualPath = (clip as any)._filePath;

      // If not found, try to find the media file by name and get its _filePath
      if (!actualPath || actualPath.startsWith("blob:")) {
        const mediaFile = mediaFiles.find((f) => f.name === clip.name);
        if (mediaFile) {
          actualPath = (mediaFile as any)._filePath || mediaFile.path;
        }
      }

      // Fallback to clip.filePath
      if (!actualPath) {
        actualPath = clip.filePath || "";
      }

      // For linked audio clips, inherit playbackSpeed and other settings from the linked video clip
      let effectivePlaybackSpeed = clip.playbackSpeed || 1.0;
      let effectiveMaintainAudioPitch = clip.maintainAudioPitch !== false; // Default true
      let effectiveTimeInterpolation =
        clip.timeInterpolation || "frame-sampling";

      if (clip.isAudioClip && clip.linkedClipId) {
        const linkedVideoClip = clips.find((c) => c.id === clip.linkedClipId);
        if (linkedVideoClip) {
          if (linkedVideoClip.playbackSpeed) {
            effectivePlaybackSpeed = linkedVideoClip.playbackSpeed;
          }
          if (linkedVideoClip.maintainAudioPitch !== undefined) {
            effectiveMaintainAudioPitch = linkedVideoClip.maintainAudioPitch;
          }
          if (linkedVideoClip.timeInterpolation) {
            effectiveTimeInterpolation = linkedVideoClip.timeInterpolation;
          }
        }
      }

      return {
        id: clip.id,
        filePath: actualPath, // Use actual file path for rendering
        name: clip.name,
        trackIndex: clip.trackIndex,
        startTime: clip.startTime,
        endTime: clip.endTime,
        duration: clip.duration,
        trimStartTime: clip.trimStartTime || 0, // Include trim offset for split clips
        playbackSpeed: effectivePlaybackSpeed, // Include playback speed for slow/fast motion
        maintainAudioPitch: effectiveMaintainAudioPitch, // Preserve audio pitch during speed changes
        timeInterpolation: effectiveTimeInterpolation, // frame-sampling, frame-blending, or optical-flow
        isAudioClip: clip.isAudioClip || false,
        linkedClipId: clip.linkedClipId,
        audioTrack: clip.audioTrack,
        audioStream: clip.audioStream || 0,
        // 0 means muted. The track volume is part of the mix, as the timeline meters show it.
        volume:
          (clip.volume ?? 1.0) *
          (clip.isAudioClip ? (audioTrackVolumes[clip.audioTrack || 1] ?? 1) : 1),
        opacity: clip.opacity ?? 100, // Clip opacity 0-100 (default 100)
        effects: clip.effects || [], // Include effects for rendering
        audioEffects: clip.audioEffects || [], // Include audio effects for rendering
        transform: clip.transform || null, // Include transform properties for rendering
        isEffectContainer: clip.isEffectContainer || false, // Include effect container flag for rendering
        // Text clip properties
        isTextClip: clip.isTextClip || false,
        text: clip.text || "",
        fontSize: clip.fontSize || 72,
        fontFamily: clip.fontFamily || "Arial",
        textColor: clip.textColor || "#FFFFFF",
        textAlign: clip.textAlign || "center",
        fontWeight: clip.fontWeight || "bold",
        fontStyle: clip.fontStyle || "normal",
        textShadow: clip.textShadow !== false,
        backgroundColor: clip.backgroundColor || undefined,
        padding: clip.padding || 20,
        textResolution: clip.textResolution || 1080, // Base resolution for text scaling
      };
    });

    const exportSettings: any = {
      outputPath,
      startTime,
      endTime,
      duration,
      clips: timelineClips, // Include timeline clips
      projectHeight: projectResolution?.height || 1080, // Clip offsets are stored in project pixels
      container,
      video: {
        codec: videoCodec,
        width: resolutionWidth,
        height: resolutionHeight,
        frameRate,
        bitrate: videoBitrate,
        quality,
        preset: videoPreset,
      },
      audio: {
        codec: audioCodec,
        bitrate: audioBitrate,
        sampleRate,
        channels,
      },
    };

    setIsRendering(true);
    setRenderProgress(0);
    clearRenderListeners();

    try {
      if (!window.renderAPI) {
        throw new Error("The Rust renderer bridge is unavailable. Restart vDot and try again.");
      }

      const handleRenderProgress = (payload: any) => {
        setRenderProgress(payload.progress);
      };

      const handleRenderComplete = async (payload: any) => {
        setIsRendering(false);
        setRenderProgress(100);
        await showAlert(
          `Render completed successfully!\nSaved to: ${payload.outputPath}`,
          { title: "Render Complete", variant: "success" },
        );

        clearRenderListeners();
        onClose();
      };

      const handleRenderError = async (payload: any) => {
        setIsRendering(false);
        clearRenderListeners();
        await showAlert(`Render failed: ${payload.error}`, { title: "Render Failed", variant: "danger" });
      };

      const handleRenderCancelled = async () => {
        setIsRendering(false);
        setRenderProgress(0);
        clearRenderListeners();
        await showAlert("Render was cancelled", { title: "Render Cancelled", variant: "warning" });
      };

      renderUnlistenRef.current = await Promise.all([
        window.renderAPI.onProgress(handleRenderProgress),
        window.renderAPI.onComplete(handleRenderComplete),
        window.renderAPI.onError(handleRenderError),
        window.renderAPI.onCancelled(handleRenderCancelled),
      ]);
      await window.renderAPI.start(exportSettings);
    } catch (error) {
      console.error("Render error:", error);
      clearRenderListeners();
      setIsRendering(false);
      await showAlert(`Failed to start render: ${error}`, { title: "Render Error", variant: "danger" });
    }
  };

  // Auto-select compatible codecs based on container format
  const updateCodecsForContainer = (_containerFormat: string) => {
    setVideoCodec("AV1 - royalty-free");
    setAudioCodec("Opus - royalty-free");
  };

  const applyPreset = (presetName: string) => {
    switch (presetName) {
      // Video presets
      case "YouTube 1080p":
        setResolutionWidth(1920);
        setResolutionHeight(1080);
        setFrameRate(30);
        setVideoBitrate(8000);
        setQuality(18);
        setAudioBitrate(192);
        setContainer("MP4 (AV1/Opus)");
        updateCodecsForContainer("MP4 (AV1/Opus)");
        break;
      case "YouTube 4K":
        setResolutionWidth(3840);
        setResolutionHeight(2160);
        setFrameRate(60);
        setVideoBitrate(45000);
        setQuality(18);
        setAudioBitrate(320);
        setContainer("MP4 (AV1/Opus)");
        updateCodecsForContainer("MP4 (AV1/Opus)");
        break;
      case "Web Optimized":
        setResolutionWidth(1280);
        setResolutionHeight(720);
        setFrameRate(30);
        setVideoBitrate(2500);
        setQuality(23);
        setAudioBitrate(128);
        setContainer("MP4 (AV1/Opus)");
        updateCodecsForContainer("MP4 (AV1/Opus)");
        break;
      case "High Quality":
        setResolutionWidth(1920);
        setResolutionHeight(1080);
        setFrameRate(60);
        setVideoBitrate(15000);
        setQuality(15);
        setAudioBitrate(320);
        setContainer("MP4 (AV1/Opus)");
        updateCodecsForContainer("MP4 (AV1/Opus)");
        break;

      // Audio-only presets
      case "Music (High Quality)":
        setAudioCodec("Opus - royalty-free");
        setAudioBitrate(320);
        setSampleRate("48000 Hz (Standard)");
        setChannels("Stereo (2 channels)");
        setContainer("MP4 (AV1/Opus)");
        break;
      case "Podcast (Optimized)":
        setAudioCodec("Opus - royalty-free");
        setAudioBitrate(128);
        setSampleRate("44100 Hz (CD Quality)");
        setChannels("Stereo (2 channels)");
        setContainer("MP4 (AV1/Opus)");
        break;
      case "Voice Recording":
        setAudioCodec("Opus - royalty-free");
        setAudioBitrate(96);
        setSampleRate("44100 Hz (CD Quality)");
        setChannels("Mono (1 channel)");
        setContainer("MP4 (AV1/Opus)");
        break;
      case "Lossless Audio":
        setAudioCodec("Opus - royalty-free");
        setAudioBitrate(320);
        setSampleRate("96000 Hz (High Quality)");
        setChannels("Stereo (2 channels)");
        setContainer("MP4 (AV1/Opus)");
        break;
    }
  };

  useEffect(() => {
    if (preset) {
      applyPreset(preset);
    }
  }, [preset]);

  if (!isOpen) return null;

  return (
    <div
      className="sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isRendering) onClose();
      }}
      onKeyDown={(e) => {
        // The editor behind the window must not react to these keys.
        e.stopPropagation();
        if (e.key === "Escape" && !isRendering) onClose();
      }}
    >
      <div className="sheet render" role="dialog" aria-modal="true" aria-label="Export video">
        <header className="render__head">
          <h2>Export video</h2>
          <label>
            Preset
            <select value={preset} onChange={(e) => setPreset(e.target.value)}>
              <option>YouTube 1080p</option>
              <option>YouTube 4K</option>
              <option>Web Optimized</option>
              <option>High Quality</option>
              <option>Custom</option>
            </select>
          </label>
        </header>

        <div className="render__body">
          <div>
            <section>
              <h3><FolderOutput size={15} /> Output</h3>
              <Setting label="File">
                <input
                  type="text"
                  value={outputPath}
                  onChange={(e) => setOutputPath(e.target.value)}
                  placeholder="Choose where to save"
                />
                <button type="button" className="prefs__link" onClick={handleBrowse}>Browse</button>
              </Setting>
              <Setting label="Container">
                <select
                  value={container}
                  onChange={(e) => {
                    setContainer(e.target.value);
                    updateCodecsForContainer(e.target.value);
                  }}
                >
                  <option>MP4 (AV1/Opus)</option>
                  <option>MKV (AV1/Opus)</option>
                </select>
              </Setting>
            </section>

            <section>
              <h3><Video size={15} /> Video</h3>
              <Setting label="Codec">
                <select value={videoCodec} onChange={(e) => setVideoCodec(e.target.value)}>
                  <option>AV1 - royalty-free</option>
                </select>
              </Setting>
              <Setting label="Resolution">
                <input
                  type="number"
                  aria-label="Width"
                  min={16}
                  max={7680}
                  value={Number.isNaN(resolutionWidth) ? "" : resolutionWidth}
                  onChange={(e) => setResolutionWidth(parseInt(e.target.value))}
                />
                <span aria-hidden="true">×</span>
                <input
                  type="number"
                  aria-label="Height"
                  min={16}
                  max={4320}
                  value={Number.isNaN(resolutionHeight) ? "" : resolutionHeight}
                  onChange={(e) => setResolutionHeight(parseInt(e.target.value))}
                />
              </Setting>
              <Slider label="Frame rate" min={24} max={120} value={frameRate} unit=" fps" onChange={setFrameRate} />
              <Slider
                label="Highest bitrate"
                min={1000}
                max={50000}
                step={500}
                value={videoBitrate}
                unit=" kbps"
                onChange={setVideoBitrate}
              />
              <Slider
                label="Quality (CRF)"
                hint="Lower values look better and make a bigger file."
                min={0}
                max={51}
                value={quality}
                onChange={setQuality}
              />
              <Setting label="Encoding preset">
                <select value={videoPreset} onChange={(e) => setVideoPreset(e.target.value)}>
                  <option>Ultrafast - Fastest encoding</option>
                  <option>Superfast</option>
                  <option>Veryfast</option>
                  <option>Faster</option>
                  <option>Fast</option>
                  <option>Medium - Balanced</option>
                  <option>Slow - Better compression</option>
                  <option>Slower</option>
                  <option>Veryslow - Best compression</option>
                </select>
              </Setting>
            </section>
          </div>

          <div>
            <section>
              <h3><Volume2 size={15} /> Audio</h3>
              <Setting label="Codec">
                <select value={audioCodec} onChange={(e) => setAudioCodec(e.target.value)}>
                  <option>Opus - royalty-free</option>
                </select>
              </Setting>
              <Slider
                label="Bitrate"
                min={64}
                max={320}
                step={32}
                value={audioBitrate}
                unit=" kbps"
                onChange={setAudioBitrate}
              />
              <Setting label="Sample rate">
                <select value={sampleRate} onChange={(e) => setSampleRate(e.target.value)}>
                  <option>44100 Hz (CD Quality)</option>
                  <option>48000 Hz (Standard)</option>
                  <option>96000 Hz (High Quality)</option>
                  <option>192000 Hz (Studio)</option>
                </select>
              </Setting>
              <Setting label="Channels">
                <select value={channels} disabled onChange={(e) => setChannels(e.target.value)}>
                  <option>Stereo (2 channels)</option>
                </select>
              </Setting>
            </section>

            <section>
              <h3><Target size={15} /> Range</h3>
              <Setting label={inMarker !== null ? "Start (in marker)" : "Start"}>
                <output>{formatTime(startTime)}</output>
              </Setting>
              <Setting label={outMarker !== null ? "End (out marker)" : "End"}>
                <output>{formatTime(endTime)}</output>
              </Setting>
              <Setting label="Length">
                <output>{formatTime(duration)}</output>
              </Setting>
              <Setting label="Largest file size">
                <output>~{estimatedSize} MB</output>
              </Setting>
            </section>
          </div>
        </div>

        <footer className="render__foot">
          {isRendering ? (
            <div
              className="render__progress"
              role="progressbar"
              aria-label="Rendering"
              aria-valuenow={Math.round(renderProgress)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <i style={{ width: `${renderProgress}%` }} />
              <span>{Math.round(renderProgress)}%</span>
            </div>
          ) : (
            <p>Encoded by the processor. Threads and memory are set under Settings, Performance.</p>
          )}
          <button type="button" className="prefs__quiet" onClick={isRendering ? handleCancelRender : onClose}>
            {isRendering ? "Stop" : "Cancel"}
          </button>
          <button type="button" className="prefs__save" onClick={handleStartRender} disabled={isRendering}>
            {isRendering ? "Rendering…" : "Start render"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function Setting({ label, title, children }: { label: string; title?: string; children: React.ReactNode }) {
  return (
    <label className="render__row" title={title}>
      <span>{label}</span>
      <div>{children}</div>
    </label>
  );
}

function Slider(props: {
  label: string;
  hint?: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  unit?: string;
  onChange: (value: number) => void;
}) {
  const position = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <Setting label={props.label} title={props.hint}>
      <input
        type="range"
        className="property-slider"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        style={{ "--fill-from": "0%", "--fill-to": `${position}%` } as React.CSSProperties}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
      <output>{props.value}{props.unit}</output>
    </Setting>
  );
}
