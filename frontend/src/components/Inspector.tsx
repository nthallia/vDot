import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  AudioLines,
  Bold,
  ChevronRight,
  Circle,
  CircleDashed,
  CircleDot,
  Film,
  Gauge,
  Italic,
  Layers,
  MousePointer,
  Move,
  Palette,
  Plus,
  Rainbow,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Square,
  SunMoon,
  Timer,
  TrendingDown,
  TrendingUp,
  Type,
  Volume2,
  Wind,
  X,
} from "lucide-react";
import { debouncedSyncProjectState, useAppStore } from "../stores/appStore";
import { getVideoEngine } from "../services/VideoEngineService";
import { AudioEffect, Clip, Effect, Transform } from "../types";
import { getLinkedClips } from "../utils/clipGroups";
import {
  getSmoothMotionVersion,
  getSmoothStatus,
  subscribeSmoothMotion,
} from "../utils/smoothMotion";
import NumberInput from "./NumberInput";

const DEFAULT_TRANSFORM: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };
const SPEED_PRESETS = [25, 50, 75, 100, 150, 200, 400];
const FONTS = [
  "Arial",
  "Arial Black",
  "Calibri",
  "Cambria",
  "Comic Sans MS",
  "Consolas",
  "Constantia",
  "Corbel",
  "Courier New",
  "Georgia",
  "Impact",
  "Lucida Console",
  "Lucida Sans Unicode",
  "Microsoft Sans Serif",
  "Palatino Linotype",
  "Segoe UI",
  "Tahoma",
  "Times New Roman",
  "Trebuchet MS",
  "Verdana",
];

type EffectType = Effect["type"];
type NumericEffectKey =
  | "brightness"
  | "contrast"
  | "saturation"
  | "hue"
  | "distortAmount"
  | "vignetteAmount"
  | "sharpenAmount"
  | "invertAmount"
  | "extractAmount";

interface EffectParameter {
  key: NumericEffectKey;
  label: string;
  min: number;
  max: number;
  unit?: string;
  /** Used when the effect has no value of its own yet. */
  fallback?: number;
}

const EFFECTS: Record<EffectType, { label: string; icon: JSX.Element }> = {
  fadeIn: { label: "Fade in", icon: <TrendingUp size={14} /> },
  fadeOut: { label: "Fade out", icon: <TrendingDown size={14} /> },
  whiteFadeIn: { label: "White in", icon: <Square size={14} /> },
  whiteFadeOut: { label: "White out", icon: <Square size={14} /> },
  blurIn: { label: "Blur in", icon: <CircleDot size={14} /> },
  blurOut: { label: "Blur out", icon: <Circle size={14} /> },
  colorAdjust: { label: "Color adjust", icon: <Palette size={14} /> },
  hueShift: { label: "Hue shift", icon: <Rainbow size={14} /> },
  vibrance: { label: "Vibrance", icon: <Sparkles size={14} /> },
  distort: { label: "Distort", icon: <Wind size={14} /> },
  vignette: { label: "Vignette", icon: <CircleDashed size={14} /> },
  sharpen: { label: "Sharpen", icon: <Scissors size={14} /> },
  invert: { label: "Invert", icon: <SunMoon size={14} /> },
  extract: { label: "Extract", icon: <Layers size={14} /> },
};

const VIDEO_FADES: EffectType[] = [
  "fadeIn",
  "fadeOut",
  "whiteFadeIn",
  "whiteFadeOut",
  "blurIn",
  "blurOut",
];
const AUDIO_FADES: AudioEffect["type"][] = ["fadeIn", "fadeOut"];

const CONTAINER_EFFECTS: { type: EffectType; defaults: Partial<Effect> }[] = [
  { type: "colorAdjust", defaults: { brightness: 0, contrast: 0, saturation: 0 } },
  { type: "hueShift", defaults: { hue: 0 } },
  { type: "vibrance", defaults: { saturation: 50 } },
  { type: "distort", defaults: { distortAmount: 10 } },
  { type: "vignette", defaults: { vignetteAmount: 50 } },
  { type: "sharpen", defaults: { sharpenAmount: 50 } },
  { type: "invert", defaults: { invertAmount: 100 } },
];

const EFFECT_PARAMETERS: Partial<Record<EffectType, EffectParameter[]>> = {
  colorAdjust: [
    { key: "brightness", label: "Brightness", min: -100, max: 100 },
    { key: "contrast", label: "Contrast", min: -100, max: 100 },
    { key: "saturation", label: "Saturation", min: -100, max: 100 },
  ],
  hueShift: [{ key: "hue", label: "Hue", min: -180, max: 180, unit: "°" }],
  vibrance: [{ key: "saturation", label: "Saturation", min: -100, max: 100 }],
  distort: [{ key: "distortAmount", label: "Distortion", min: 0, max: 100 }],
  vignette: [{ key: "vignetteAmount", label: "Amount", min: 0, max: 100 }],
  sharpen: [{ key: "sharpenAmount", label: "Amount", min: 0, max: 100 }],
  invert: [{ key: "invertAmount", label: "Amount", min: 0, max: 100, unit: "%" }],
  extract: [
    { key: "extractAmount", label: "Amount", min: 0, max: 100, unit: "%", fallback: 100 },
  ],
};

const INTERPOLATION_HINTS: Record<string, string> = {
  "frame-sampling": "Repeats or skips whole frames.",
  "frame-blending": "Fades from one frame to the next.",
  "optical-flow": "Builds new frames from the motion. The smoothest slow motion, but slower to export.",
};

/** What the chosen method does, and whether the preview already shows it. */
function InterpolationHint({ clip }: { clip: Clip }) {
  useSyncExternalStore(subscribeSmoothMotion, getSmoothMotionVersion);
  const status = getSmoothStatus(clip);
  return (
    <p className="property-hint">
      {INTERPOLATION_HINTS[clip.timeInterpolation || "frame-sampling"]}
      {status === "idle" && <strong> Move the playhead to this clip to preview it.</strong>}
      {status === "waiting" && <strong> Preparing the preview…</strong>}
      {status === "ready" && <strong> Shown in the preview.</strong>}
      {status === "failed" && <strong> No preview for this clip; the export has it.</strong>}
    </p>
  );
}

const COLLAPSED_KEY = "inspectorCollapsedSections";

function loadCollapsed(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

interface SectionProps {
  id: string;
  title: string;
  icon: JSX.Element;
  /** Short text on the right, readable while the section is closed. */
  summary?: string;
  /** Leave out for sections with nothing to reset. */
  onReset?: () => void;
  canReset?: boolean;
  children: React.ReactNode;
}

function Section({ id, title, icon, summary, onReset, canReset, children }: SectionProps) {
  const [open, setOpen] = useState(() => !loadCollapsed().includes(id));

  const toggle = () => {
    const others = loadCollapsed().filter((other) => other !== id);
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(open ? [...others, id] : others));
    setOpen(!open);
  };

  return (
    <section className={`property-section${open ? " is-open" : ""}`}>
      <div className="property-section__header">
        <button
          type="button"
          className="property-section__toggle"
          aria-expanded={open}
          onClick={toggle}
        >
          <ChevronRight size={14} className="property-section__chevron" />
          {icon}
          <span>{title}</span>
        </button>
        {summary && <span className="property-section__summary">{summary}</span>}
        {onReset && (
          <button
            type="button"
            className="property-icon-button"
            title={`Reset ${title.toLowerCase()}`}
            aria-label={`Reset ${title.toLowerCase()}`}
            disabled={!canReset}
            onClick={onReset}
          >
            <RotateCcw size={13} />
          </button>
        )}
      </div>
      {open && <div className="property-section__body">{children}</div>}
    </section>
  );
}

function CheckRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="property-check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

/** Text being typed. Saved when leaving the box, also when that is by selecting another clip. */
function TextContent({ clip, onSave }: { clip: Clip; onSave: (text: string) => void }) {
  const saved = clip.text || "";
  const [text, setText] = useState(saved);
  const latest = useRef({ text, saved, onSave });
  latest.current = { text, saved, onSave };

  // Undo, redo and other outside changes.
  useEffect(() => setText(saved), [saved]);

  const save = () => {
    const now = latest.current;
    if (now.text !== now.saved) now.onSave(now.text);
  };
  useEffect(() => save, []);

  return (
    <>
      <textarea
        className="property-textarea"
        aria-label="Text"
        value={text}
        placeholder="Enter your text here..."
        autoComplete="off"
        spellCheck="true"
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.blur();
          }
        }}
      />
      <p className="property-hint">Press Ctrl+Enter or click outside to apply.</p>
    </>
  );
}

function ColorRow({
  label,
  value,
  fallback,
  onChange,
  onClear,
}: {
  label: string;
  value?: string;
  fallback: string;
  onChange: (color: string) => void;
  onClear?: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  const commit = () => {
    if (draft !== null) {
      const hex = draft.trim().replace(/^#?/, "#");
      if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
        onChange(hex.length === 4 ? hex.replace(/[0-9a-f]/gi, "$&$&") : hex);
      } else if (draft.trim() === "" && onClear) {
        onClear();
      }
    }
    setDraft(null);
  };

  return (
    <div className="property-row property-row--wide">
      <span className="property-label">{label}</span>
      <div className="property-color">
        <input
          type="color"
          aria-label={label}
          value={value || fallback}
          onChange={(e) => onChange(e.target.value)}
        />
        <input
          type="text"
          className="property-input"
          aria-label={`${label} code`}
          placeholder="None"
          value={draft ?? value ?? ""}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
        {value && onClear && (
          <button
            type="button"
            className="property-icon-button"
            title={`Remove ${label.toLowerCase()}`}
            aria-label={`Remove ${label.toLowerCase()}`}
            onClick={onClear}
          >
            <X size={13} />
          </button>
        )}
      </div>
    </div>
  );
}

function describeClip(clip: Clip): { label: string; icon: JSX.Element } {
  if (clip.isTextClip) return { label: "Text", icon: <Type size={16} /> };
  if (clip.isEffectContainer) return { label: "Effects", icon: <Sparkles size={16} /> };
  if (clip.isAudioClip) {
    return { label: `Audio ${clip.audioTrack ?? 1}`, icon: <AudioLines size={16} /> };
  }
  return { label: "Video", icon: <Film size={16} /> };
}

export default function Inspector() {
  const selectedClipId = useAppStore((state) => state.selectedClipId);
  const clip = useAppStore((state) => state.clips.find((c) => c.id === selectedClipId));
  // Kept here so that it stays on while going from clip to clip.
  const [rippleEdit, setRippleEdit] = useState(false);

  return (
    <aside className="panel inspector inspector-panel">
      <div className="panel-title">Effects and Properties</div>
      {clip ? (
        <ClipProperties
          key={clip.id}
          clip={clip}
          rippleEdit={rippleEdit}
          setRippleEdit={setRippleEdit}
        />
      ) : (
        <div className="inspector-empty">
          <MousePointer size={22} />
          <strong>No clip selected</strong>
          <span>Click a clip on the timeline to change its settings and effects.</span>
        </div>
      )}
    </aside>
  );
}

function ClipProperties({
  clip,
  rippleEdit,
  setRippleEdit,
}: {
  clip: Clip;
  rippleEdit: boolean;
  setRippleEdit: (on: boolean) => void;
}) {
  const updateClip = useAppStore((state) => state.updateClip);
  const updateClipNoHistory = useAppStore((state) => state.updateClipNoHistory);
  const beginChange = useAppStore((state) => state.createUndoSnapshot);
  const setPlaybackState = useAppStore((state) => state.setPlaybackState);

  const transform = { ...DEFAULT_TRANSFORM, ...clip.transform };
  const [keepProportions, setKeepProportions] = useState(transform.scaleX === transform.scaleY);

  const { label: kind, icon: kindIcon } = describeClip(clip);
  const isMedia = !clip.isTextClip && !clip.isEffectContainer;
  const isVideo = isMedia && !clip.isAudioClip;
  const length = clip.endTime - clip.startTime;
  const speed = clip.playbackSpeed || 1;
  const speedPercent = Math.round(speed * 100);
  const volumePercent = Math.round((clip.volume ?? 1) * 100);

  /** One step of a change that `beginChange` has already made undoable. */
  const adjustClip = (clipId: string, updates: Partial<Clip>) => {
    updateClipNoHistory(clipId, updates);
    debouncedSyncProjectState();
  };
  const adjust = (updates: Partial<Clip>) => adjustClip(clip.id, updates);
  /** A complete change of its own. */
  const change = (updates: Partial<Clip>) => updateClip(clip.id, updates);

  // The system color picker reports every shade on the way; undo should skip those.
  const lastColorChange = useRef(0);
  const adjustColor = (updates: Partial<Clip>) => {
    const now = Date.now();
    if (now - lastColorChange.current > 1000) beginChange();
    lastColorChange.current = now;
    adjust(updates);
  };

  const pausePlayback = () => {
    if (!useAppStore.getState().playbackState.isPlaying) return;
    setPlaybackState({ isPlaying: false });
    getVideoEngine().pause();
  };

  // Volume: the engine gets at most 20 updates a second, always including the last one.
  const volumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingVolume = useRef(1);
  const sendVolume = useCallback((clipId: string, volume: number) => {
    pendingVolume.current = volume;
    if (volumeTimer.current) return;
    volumeTimer.current = setTimeout(() => {
      volumeTimer.current = null;
      getVideoEngine().sendCommand("UPDATE_CLIP_VOLUME", {
        clipId,
        volume: pendingVolume.current,
      });
    }, 50);
  }, []);
  const setVolume = (percent: number) => {
    adjust({ volume: percent / 100 });
    sendVolume(clip.id, percent / 100);
  };

  const setTransform = (updates: Partial<Transform>) => {
    pausePlayback();
    adjust({ transform: { ...transform, ...updates } });
  };
  const setScale = (axis: "scaleX" | "scaleY", percent: number) =>
    setTransform(
      keepProportions
        ? { scaleX: percent / 100, scaleY: percent / 100 }
        : { [axis]: percent / 100 },
    );

  /** Slower clips take up more of the timeline, faster ones less. */
  const speedUpdates = (target: Clip, newSpeed: number): Partial<Clip> & { endTime: number } => {
    const originalDuration =
      target.originalDuration ||
      (target.endTime - target.startTime) * (target.playbackSpeed || 1);
    const duration = originalDuration / newSpeed;
    return {
      playbackSpeed: newSpeed,
      originalDuration,
      duration,
      endTime: target.startTime + duration,
    };
  };

  const setSpeed = (percent: number) => {
    const clips = useAppStore.getState().clips;
    const linked = getLinkedClips(clips, clip);
    const updates = speedUpdates(clip, percent / 100);
    adjust(updates);
    for (const other of linked) adjustClip(other.id, speedUpdates(other, percent / 100));

    const shift = updates.endTime - clip.endTime;
    if (!rippleEdit || Math.abs(shift) < 0.001) return;
    const trailing = clips.filter(
      (c) =>
        c.id !== clip.id &&
        !linked.some((other) => other.id === c.id) &&
        c.trackIndex === clip.trackIndex &&
        c.startTime >= clip.endTime - 0.001,
    );
    const moved = new Map<string, Clip>();
    for (const c of trailing) {
      for (const member of [c, ...getLinkedClips(clips, c)]) moved.set(member.id, member);
    }
    for (const c of moved.values()) {
      adjustClip(c.id, { startTime: c.startTime + shift, endTime: c.endTime + shift });
    }
  };

  const changeWithLinked = (updates: Partial<Clip>) => {
    beginChange();
    adjust(updates);
    for (const other of getLinkedClips(useAppStore.getState().clips, clip)) {
      adjustClip(other.id, updates);
    }
  };

  const setLength = (seconds: number) =>
    adjust({ duration: seconds, endTime: clip.startTime + seconds });

  // Fades: the same list of switches for video and sound.
  const fades: { id: string; type: EffectType; duration: number }[] =
    (clip.isAudioClip ? clip.audioEffects : clip.effects) || [];
  const withFades = (list: typeof fades): Partial<Clip> =>
    clip.isAudioClip ? { audioEffects: list as AudioEffect[] } : { effects: list as Effect[] };
  const toggleFade = (type: EffectType) => {
    if (fades.some((fade) => fade.type === type)) {
      change(withFades(fades.filter((fade) => fade.type !== type)));
      return;
    }
    pausePlayback();
    change(
      withFades([
        ...fades,
        {
          id: `${clip.isAudioClip ? "audioeffect" : "effect"}-${Date.now()}`,
          type,
          duration: Math.min(1, length / 4),
        },
      ]),
    );
  };
  const maxFade = Math.max(0.1, Math.min(5, clip.isAudioClip ? length : length / 2));

  const addContainerEffect = (type: EffectType, defaults: Partial<Effect>) =>
    change({
      effects: [
        ...(clip.effects || []),
        { id: `effect-${Date.now()}`, type, duration: length, ...defaults },
      ],
    });
  const setEffectValue = (effectId: string, key: NumericEffectKey, value: number) =>
    adjust({
      effects: (clip.effects || []).map((e) => (e.id === effectId ? { ...e, [key]: value } : e)),
    });

  const isMoved =
    transform.x !== 0 ||
    transform.y !== 0 ||
    transform.scaleX !== 1 ||
    transform.scaleY !== 1 ||
    transform.rotation !== 0;

  const transformSection = (
    <Section
      id="transform"
      title="Transform"
      icon={<Move size={14} />}
      canReset={isMoved || (isVideo && (clip.opacity ?? 100) !== 100)}
      onReset={() => {
        change({ transform: DEFAULT_TRANSFORM, ...(isVideo && { opacity: 100 }) });
        setKeepProportions(true);
      }}
    >
      <NumberInput
        label="Position X"
        value={transform.x}
        onBegin={beginChange}
        onChange={(x) => setTransform({ x })}
        min={-5000}
        max={5000}
        sliderMin={-1000}
        sliderMax={1000}
        defaultValue={0}
        unit="px"
      />
      <NumberInput
        label="Position Y"
        value={transform.y}
        onBegin={beginChange}
        onChange={(y) => setTransform({ y })}
        min={-5000}
        max={5000}
        sliderMin={-1000}
        sliderMax={1000}
        defaultValue={0}
        unit="px"
      />
      {isVideo && (
        <>
          <NumberInput
            label={keepProportions ? "Scale" : "Scale X"}
            value={transform.scaleX * 100}
            onBegin={beginChange}
            onChange={(percent) => setScale("scaleX", percent)}
            min={1}
            max={1000}
            sliderMax={300}
            defaultValue={100}
            unit="%"
          />
          {!keepProportions && (
            <NumberInput
              label="Scale Y"
              value={transform.scaleY * 100}
              onBegin={beginChange}
              onChange={(percent) => setScale("scaleY", percent)}
              min={1}
              max={1000}
              sliderMax={300}
              defaultValue={100}
              unit="%"
            />
          )}
        </>
      )}
      <NumberInput
        label="Rotation"
        value={transform.rotation}
        onBegin={beginChange}
        onChange={(rotation) => setTransform({ rotation })}
        min={-360}
        max={360}
        sliderMin={-180}
        sliderMax={180}
        defaultValue={0}
        unit="°"
      />
      {isVideo && (
        <NumberInput
          label="Opacity"
          value={clip.opacity ?? 100}
          onBegin={beginChange}
          onChange={(opacity) => adjust({ opacity })}
          min={0}
          max={100}
          defaultValue={100}
          unit="%"
        />
      )}
      {isVideo && (
        <CheckRow
          label="Keep proportions"
          checked={keepProportions}
          onChange={(checked) => {
            setKeepProportions(checked);
            if (checked && transform.scaleX !== transform.scaleY) {
              change({ transform: { ...transform, scaleY: transform.scaleX } });
            }
          }}
        />
      )}
    </Section>
  );

  return (
    <div className="inspector-scroll">
      <header className="clip-summary">
        <span className="clip-summary__icon">{kindIcon}</span>
        <div>
          <strong title={clip.name}>{clip.name || kind}</strong>
          <span>
            {kind}, {length.toFixed(2)} s
            <span className="clip-summary__range">
              {clip.startTime.toFixed(2)} – {clip.endTime.toFixed(2)} s
            </span>
          </span>
        </div>
      </header>

      {clip.isTextClip && (
        <>
          <Section id="text" title="Text" icon={<Type size={14} />}>
            <TextContent clip={clip} onSave={(text) => change({ text })} />
          </Section>

          <Section id="textStyle" title="Style" icon={<Palette size={14} />}>
            <div className="property-row property-row--wide">
              <span className="property-label">Font</span>
              <select
                className="property-input"
                aria-label="Font"
                value={clip.fontFamily || "Arial"}
                onChange={(e) => change({ fontFamily: e.target.value })}
              >
                {FONTS.map((font) => (
                  <option key={font} value={font}>
                    {font}
                  </option>
                ))}
              </select>
            </div>
            <NumberInput
              label="Size"
              value={clip.fontSize || 72}
              onBegin={beginChange}
              onChange={(fontSize) => adjust({ fontSize })}
              min={12}
              max={500}
              sliderMax={300}
              defaultValue={72}
              unit="px"
            />
            <div className="property-row property-row--wide">
              <span className="property-label">Format</span>
              <div className="property-segments-row">
                <div className="property-segments" role="group" aria-label="Alignment">
                  {(["left", "center", "right"] as const).map((align) => {
                    const AlignIcon = { left: AlignLeft, center: AlignCenter, right: AlignRight }[
                      align
                    ];
                    return (
                      <button
                        key={align}
                        type="button"
                        title={`Align ${align}`}
                        aria-label={`Align ${align}`}
                        aria-pressed={(clip.textAlign || "center") === align}
                        onClick={() => change({ textAlign: align })}
                      >
                        <AlignIcon size={14} />
                      </button>
                    );
                  })}
                </div>
                <div className="property-segments" role="group" aria-label="Font style">
                  <button
                    type="button"
                    title="Bold"
                    aria-label="Bold"
                    aria-pressed={(clip.fontWeight || "bold") === "bold"}
                    onClick={() =>
                      change({
                        fontWeight: (clip.fontWeight || "bold") === "bold" ? "normal" : "bold",
                      })
                    }
                  >
                    <Bold size={14} />
                  </button>
                  <button
                    type="button"
                    title="Italic"
                    aria-label="Italic"
                    aria-pressed={clip.fontStyle === "italic"}
                    onClick={() =>
                      change({ fontStyle: clip.fontStyle === "italic" ? "normal" : "italic" })
                    }
                  >
                    <Italic size={14} />
                  </button>
                </div>
              </div>
            </div>
            <ColorRow
              label="Color"
              value={clip.textColor || "#FFFFFF"}
              fallback="#FFFFFF"
              onChange={(textColor) => adjustColor({ textColor })}
            />
            <ColorRow
              label="Background"
              value={clip.backgroundColor}
              fallback="#000000"
              onChange={(backgroundColor) => adjustColor({ backgroundColor })}
              onClear={() => change({ backgroundColor: undefined })}
            />
            {clip.backgroundColor && (
              <NumberInput
                label="Padding"
                value={clip.padding || 20}
                onBegin={beginChange}
                onChange={(padding) => adjust({ padding })}
                min={1}
                max={100}
                defaultValue={20}
                unit="px"
              />
            )}
            <CheckRow
              label="Shadow behind the text"
              checked={clip.textShadow !== false}
              onChange={(textShadow) => change({ textShadow })}
            />
            <div className="property-row property-row--wide">
              <span className="property-label">Made for</span>
              <select
                className="property-input"
                aria-label="Made for resolution"
                value={clip.textResolution || 1080}
                onChange={(e) =>
                  change({ textResolution: parseInt(e.target.value) as 720 | 1080 | 1440 | 2160 })
                }
              >
                <option value={720}>720p (HD)</option>
                <option value={1080}>1080p (Full HD)</option>
                <option value={1440}>1440p (2K)</option>
                <option value={2160}>2160p (4K)</option>
              </select>
            </div>
            <p className="property-hint">
              Pick your export resolution here so the text has the same size in the video.
            </p>
          </Section>
          {transformSection}
        </>
      )}

      {clip.isEffectContainer && !clip.isTextClip && (
        <>
          <Section id="addEffects" title="Add an effect" icon={<Plus size={14} />}>
            <div className="property-chips">
              {CONTAINER_EFFECTS.map(({ type, defaults }) => (
                <button key={type} type="button" onClick={() => addContainerEffect(type, defaults)}>
                  {EFFECTS[type].icon}
                  {EFFECTS[type].label}
                </button>
              ))}
            </div>
          </Section>
          <Section
            id="appliedEffects"
            title="Applied effects"
            icon={<SlidersHorizontal size={14} />}
            summary={String(clip.effects?.length || 0)}
          >
            {!clip.effects?.length && (
              <p className="property-hint">None yet. Pick one above to change the video below it.</p>
            )}
            {clip.effects?.map((effect) => (
              <div key={effect.id} className="property-effect">
                <div className="property-effect__header">
                  {EFFECTS[effect.type]?.icon}
                  <span>{EFFECTS[effect.type]?.label ?? effect.type}</span>
                  <button
                    type="button"
                    className="property-icon-button"
                    title="Remove effect"
                    aria-label={`Remove ${EFFECTS[effect.type]?.label ?? effect.type}`}
                    onClick={() =>
                      change({ effects: clip.effects!.filter((e) => e.id !== effect.id) })
                    }
                  >
                    <X size={13} />
                  </button>
                </div>
                {EFFECT_PARAMETERS[effect.type]?.map((parameter) => (
                  <NumberInput
                    key={parameter.key}
                    label={parameter.label}
                    value={effect[parameter.key] ?? parameter.fallback ?? 0}
                    onBegin={beginChange}
                    onChange={(value) => setEffectValue(effect.id, parameter.key, value)}
                    min={parameter.min}
                    max={parameter.max}
                    defaultValue={
                      CONTAINER_EFFECTS.find((e) => e.type === effect.type)?.defaults[
                        parameter.key
                      ] ?? parameter.fallback
                    }
                    unit={parameter.unit}
                  />
                ))}
              </div>
            ))}
          </Section>
        </>
      )}

      {!isMedia && (
        <Section id="length" title="Duration" icon={<Timer size={14} />}>
          <NumberInput
            label="Length"
            value={length}
            onBegin={beginChange}
            onChange={setLength}
            min={0.1}
            max={36000}
            sliderMax={Math.max(60, Math.min(600, length))}
            step={0.1}
            precision={2}
            unit="s"
          />
        </Section>
      )}

      {clip.isAudioClip && isMedia && (
        <Section
          id="volume"
          title="Volume"
          icon={<Volume2 size={14} />}
          canReset={volumePercent !== 100}
          onReset={() => {
            beginChange();
            setVolume(100);
          }}
        >
          <NumberInput
            label="Level"
            value={(clip.volume ?? 1) * 100}
            onBegin={beginChange}
            onChange={setVolume}
            min={0}
            max={100}
            defaultValue={100}
            unit="%"
          />
        </Section>
      )}

      {isVideo && transformSection}

      {isMedia && (
        <>
          <Section
            id="speed"
            title="Speed"
            icon={<Gauge size={14} />}
            summary={`${length.toFixed(2)} s long`}
            canReset={speedPercent !== 100}
            onReset={() => {
              beginChange();
              setSpeed(100);
            }}
          >
            <NumberInput
              label="Speed"
              value={speed * 100}
              onBegin={beginChange}
              onChange={setSpeed}
              min={10}
              max={400}
              step={5}
              defaultValue={100}
              unit="%"
            />
            <div className="property-segments property-segments--fill" role="group" aria-label="Speed presets">
              {SPEED_PRESETS.map((percent) => (
                <button
                  key={percent}
                  type="button"
                  aria-pressed={speedPercent === percent}
                  title={`${percent}%`}
                  onClick={() => {
                    if (speedPercent === percent) return;
                    beginChange();
                    setSpeed(percent);
                  }}
                >
                  {percent / 100}×
                </button>
              ))}
            </div>
            <CheckRow
              label="Keep the original pitch"
              checked={clip.maintainAudioPitch !== false}
              onChange={(maintainAudioPitch) => changeWithLinked({ maintainAudioPitch })}
            />
            <CheckRow
              label="Move the clips after it"
              checked={rippleEdit}
              onChange={setRippleEdit}
            />
            {isVideo && (
              <>
              <div className="property-row property-row--wide">
                <span className="property-label">Interpolation</span>
                <select
                  className="property-input"
                  aria-label="Time interpolation"
                  title="Time interpolation"
                  value={clip.timeInterpolation || "frame-sampling"}
                  onChange={(e) =>
                    changeWithLinked({
                      timeInterpolation: e.target.value as Clip["timeInterpolation"],
                    })
                  }
                >
                  <option value="frame-sampling">Frame sampling</option>
                  <option value="frame-blending">Frame blending</option>
                  <option value="optical-flow">Optical flow</option>
                </select>
              </div>
                <InterpolationHint clip={clip} />
              </>
            )}
          </Section>

          <Section
            id="fades"
            title={isVideo ? "Transitions" : "Fades"}
            icon={<TrendingUp size={14} />}
          >
            <div className="property-chips">
              {(isVideo ? VIDEO_FADES : AUDIO_FADES).map((type) => (
                <button
                  key={type}
                  type="button"
                  aria-pressed={fades.some((fade) => fade.type === type)}
                  onClick={() => toggleFade(type)}
                >
                  {EFFECTS[type].icon}
                  {EFFECTS[type].label}
                </button>
              ))}
            </div>
            {fades.map((fade) => (
              <div key={fade.id} className="property-removable">
                <NumberInput
                  label={EFFECTS[fade.type]?.label ?? fade.type}
                  value={fade.duration}
                  onBegin={beginChange}
                  onChange={(duration) =>
                    adjust(withFades(fades.map((f) => (f.id === fade.id ? { ...f, duration } : f))))
                  }
                  min={0.1}
                  max={maxFade}
                  step={0.1}
                  precision={2}
                  unit="s"
                />
                <button
                  type="button"
                  className="property-icon-button"
                  title="Remove"
                  aria-label={`Remove ${EFFECTS[fade.type]?.label ?? fade.type}`}
                  onClick={() => change(withFades(fades.filter((f) => f.id !== fade.id)))}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </Section>
        </>
      )}
    </div>
  );
}
