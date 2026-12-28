export interface Effect {
  id: string;
  type:
    | "fadeIn"
    | "fadeOut"
    | "whiteFadeIn"
    | "whiteFadeOut"
    | "blurIn"
    | "blurOut"
    | "colorAdjust"
    | "hueShift"
    | "vibrance"
    | "distort"
    | "vignette"
    | "sharpen"
    | "invert"
    | "extract";
  duration: number; // Duration of the effect in seconds
  // Color adjustment parameters
  brightness?: number; // -100 to 100
  contrast?: number; // -100 to 100
  saturation?: number; // -100 to 100
  hue?: number; // -180 to 180 (degrees)
  // Distortion parameters
  distortAmount?: number; // 0 to 100
  // Vignette parameters
  vignetteAmount?: number; // 0 to 100
  // Sharpen parameters
  sharpenAmount?: number; // 0 to 100
  // Glitch parameters
  glitchIntensity?: number; // 0 to 100
  // Invert parameters
  invertAmount?: number; // 0 to 100
  // Extract (grayscale) parameters
  extractAmount?: number; // 0 to 100
}

export interface AudioEffect {
  id: string;
  type: "fadeIn" | "fadeOut";
  duration: number; // Duration of the effect in seconds
}

export interface Transform {
  x: number; // Position X in pixels
  y: number; // Position Y in pixels
  scaleX: number; // Scale X (1 = 100%)
  scaleY: number; // Scale Y (1 = 100%)
  rotation: number; // Rotation in degrees
}

export interface Clip {
  id: string;
  filePath: string;
  blobUrl?: string; // Blob URL for browser playback
  name: string;
  duration: number;
  startTime: number;
  endTime: number;
  trackIndex: number;
  thumbnailUrl?: string;
  mimeType?: string;
  linkedClipId?: string; // ID of linked audio/video clip
  isAudioClip?: boolean; // Flag to identify audio clips
  audioTrack?: number; // Audio track number (1 or 2)
  audioStream?: number; // Which of the file's audio streams this is (0 = first)
  volume?: number; // Volume level 0-1
  playbackSpeed?: number; // Playback speed multiplier (0.1 to 4.0, default 1.0). Values < 1 = slow motion, > 1 = fast motion
  _filePath?: string; // Real path on disk, when filePath is a URL
  originalDuration?: number; // Original clip duration before speed modification (used to calculate timeline duration)
  maintainAudioPitch?: boolean; // Preserve original audio pitch when speed changes (default true, like Premiere Pro)
  timeInterpolation?: "frame-sampling" | "frame-blending" | "optical-flow"; // Time interpolation method for slow motion quality
  effects?: Effect[]; // Array of effects applied to this clip
  audioEffects?: AudioEffect[]; // Array of audio effects for this clip
  trimStartTime?: number;
  opacity?: number; // Clip opacity 0-100 (default 100)
  transform?: Transform; // Transform properties for video clips
  isEffectContainer?: boolean; // Flag to identify effect container/adjustment layer
  isTextClip?: boolean; // Flag to identify text clips
  // Text properties
  text?: string; // Text content
  fontSize?: number; // Font size in pixels
  fontFamily?: string; // Font family
  textColor?: string; // Text color (hex)
  textAlign?: "left" | "center" | "right"; // Text alignment
  fontWeight?: "normal" | "bold"; // Font weight
  fontStyle?: "normal" | "italic"; // Font style
  textShadow?: boolean; // Enable text shadow for better readability
  backgroundColor?: string; // Optional background color for text
  padding?: number; // Padding around text
  textResolution?: 720 | 1080 | 1440 | 2160; // Base resolution for text scaling (default 1080)
  color?: string; // Custom color for clip organization on timeline
}

export interface Timeline {
  clips: Clip[];
  duration: number;
  currentTime: number;
}

export interface VideoFrame {
  data: Uint8Array;
  width: number;
  height: number;
  timestamp: number;
}

export interface PlaybackState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
}

export interface Transition {
  id: string;
  type: "crossfade" | "wipe" | "dissolve";
  duration: number;
  clipId: string;
}

export interface VideoEngineCommand {
  type: string;
  payload: any;
}

export interface VideoEngineEvent {
  type: string;
  payload: any;
}

export interface MediaFile {
  id: string;
  name: string;
  path: string; // Actual file system path
  blobUrl?: string; // Blob URL for browser playback
  type: "video" | "audio";
  duration?: number;
  thumbnailUrl?: string;
  mimeType?: string;
  fileSize?: number; // File size in bytes
  folderId?: string; // ID of the folder this file belongs to
  color?: string; // Custom color for organization
  width?: number;
  height?: number;
  fps?: number;
  videoCodec?: string;
  audioCodecs?: string[]; // One entry per audio stream
  audioTitles?: (string | null)[]; // Stream names from the file, such as "Microphone"
  _filePath?: string;
}

export interface MediaFolder {
  id: string;
  name: string;
  expanded?: boolean;
}
