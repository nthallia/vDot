// What tauri-bridge.js offers to the pages. "electron" is the name from the first version of vDot.

export interface ElectronAPI {
  platform: string;
  versions: {
    node: string;
    chrome: string;
    electron: string;
  };
  dialog: {
    showSaveDialog: (options: any) => Promise<any>;
  };

  // File system API
  getDocumentsPath: () => Promise<string>;
  showOpenDialog: (options: any) => Promise<string[]>;
  getFileMetadata: (filePath: string) => Promise<{ name: string; size: number }>;
  createFolder: (folderPath: string) => Promise<{ success: boolean }>;
  listFiles: (dirPath: string) => Promise<string[]>;
  readFile: (filePath: string) => Promise<string>;
  writeFile: (
    filePath: string,
    content: string,
  ) => Promise<{ success: boolean }>;
  deleteFile: (filePath: string) => Promise<{ success: boolean }>;
  deleteFolder: (folderPath: string) => Promise<{ success: boolean }>;
  fileExists: (filePath: string) => Promise<boolean>;
  openPath: (targetPath: string) => Promise<void>;
  /** Opens the Ko-fi page in the browser. */
  openSupportPage: () => Promise<void>;
}

export interface ElectronAPINamespace {
  finishOnboarding: () => void;
  closeOnboarding: () => void;
  minimizeOnboarding: () => void;
  maximizeOnboarding: () => void;
}

export interface ProjectAPI {
  getRecentProjects: () => Promise<any[]>;
  createProject: (projectData: any) => Promise<any>;
  openProject: (projectId: string) => void;
  openProjectFile: () => Promise<any>;
  deleteProject: (projectId: string) => Promise<void>;
  closeProjectManager: () => void;
  minimizeProjectManager: () => void;
  maximizeProjectManager: () => void;
  focusProjectManager: () => void;
  saveProject: (projectData: any) => Promise<void>;
  /** Writes the project file and copies the media next to it. `missing` are the files that could not be found. */
  saveProjectWithFiles: (packageData: {
    destinationPath: string;
    project: any;
  }) => Promise<{ cancelled: boolean; missing: string[]; folder: string; projectFile: string }>;
  cancelSaveWithFiles: () => Promise<void>;
  onPackageProgress: (
    callback: (progress: { file: string; done: number; total: number }) => void,
  ) => Promise<() => void>;
  getCurrentProject: () => Promise<any>;
  onProjectLoaded: (callback: (project: any) => void) => void;
  onProjectCreateNew: (callback: (projectName: string) => void) => void;
  onProjectLoadExisting: (callback: (projectId: string) => void) => void;
}

export interface MainWindowAPI {
  close: () => void;
  minimize: () => void;
  maximize: () => void;
  backToProjects: () => void;
}

export interface TempAPI {
  getTempPath: () => Promise<string>;
}

export interface FileAPI {
  readAsDataURL: (filePath: string) => Promise<string>;
  getMediaURL: (filePath: string) => string;
}

export interface GPUAPI {
  getGPUInfo: () => Promise<any>;
}

export interface AudioOutputAPI {
  openSystemSettings: () => Promise<void>;
}

export interface RenderAPI {
  start: (settings: Record<string, unknown>) => Promise<void>;
  cancel: () => Promise<void>;
  onProgress: (callback: (payload: any) => void) => Promise<() => void>;
  onComplete: (callback: (payload: any) => void) => Promise<() => void>;
  onError: (callback: (payload: any) => void) => Promise<() => void>;
  onCancelled: (callback: (payload: any) => void) => Promise<() => void>;
}

export interface MediaStreamMetadata {
  codec?: string;
  width?: number;
  height?: number;
  fps?: number;
  channels?: number;
  title?: string | null;
  sampleRate?: number;
}

export interface MediaProbeResult {
  path: string;
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width: number;
  height: number;
  fps: number;
  videoCodec?: string | null;
  audioCodecs: string[];
  videoStreams: MediaStreamMetadata[];
  audioStreams: MediaStreamMetadata[];
  container?: string | null;
  decoderStatus: string;
  missingPlugins: string[];
}

export interface MediaAPI {
  /** Lets the preview read these files where they are. Tells for each whether it exists. */
  linkFiles: (paths: string[]) => Promise<boolean[]>;
  probe: (filePath: string) => Promise<MediaProbeResult>;
  /** Interleaved left/right 16-bit peaks, 100 per second; 32768 is 0 dBFS. */
  getAudioPeaks: (filePath: string, audioStream: number) => Promise<ArrayBuffer>;
  /** Evenly spaced pictures of a video: width, height and count (32-bit), then RGBA pixels. */
  getThumbnails: (filePath: string, quality: number) => Promise<ArrayBuffer>;
  /** What the renderer may use; 0 is no limit. */
  setRendererLimits: (maxThreads: number, maxMemoryMb: number) => Promise<void>;
  /** Path of a playable copy of one audio stream. */
  extractAudioStream: (filePath: string, audioStream: number) => Promise<string>;
  /** Path of a copy of part of a video, slowed down or sped up with frame blending or optical
   * flow. Null when it was stopped or an export is running. */
  makeSmoothMotion: (request: {
    filePath: string;
    method: string;
    speed: number;
    start: number;
    end: number;
    width: number;
    height: number;
    frameRate: number;
  }) => Promise<string | null>;
  stopSmoothMotion: () => Promise<void>;
}

// Extend the global Window interface
declare global {
  interface Window {
    electron: ElectronAPI;
    electronAPI: ElectronAPINamespace;
    projectAPI: ProjectAPI;
    mainWindowAPI: MainWindowAPI;
    tempAPI: TempAPI;
    fileAPI: FileAPI;
    gpuAPI: GPUAPI;
    audioOutputAPI: AudioOutputAPI;
    renderAPI: RenderAPI;
    mediaAPI: MediaAPI;
  }
}

export {};
