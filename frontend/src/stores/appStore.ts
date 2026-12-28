import { create } from "zustand";
import { Clip, PlaybackState, MediaFile, MediaFolder } from "../types";
import { ProjectManager, ProjectData } from "../services/ProjectManager";
import { getMediaPlaybackUrl } from "../services/mediaUrl";
import { repairLinks } from "../utils/clipGroups";
import { resetFailedAudioPeaks } from "../utils/audioLevels";
import { linkMediaFiles, mediaPathOf } from "../services/mediaLinks";


// Debounced project sync to avoid excessive saves during rapid edits
const MAX_UNDO_HISTORY = 50;
let syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
export const debouncedSyncProjectState = () => {
  if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    useAppStore.getState().syncProjectState();
  }, 500);
};

interface ProjectSettings {
  id: string;
  name: string;
  resolution: string;
  fps: number;
  aspectRatio: string;
  duration: number;
  created: string;
  lastModified: string;
}

interface AppState {
  // Project state
  currentProject: ProjectSettings | null;
  /** Name of the open project, for the top bar. */
  projectName: string;
  isLoading: boolean;
  loadingProgress: { filesLoaded: number; totalFiles: number };
  loadProject: (project: ProjectSettings) => void;
  saveProject: () => Promise<boolean>;
  initializeProjectManager: () => Promise<void>;
  syncProjectState: () => void;
  loadProjectData: (projectData: ProjectData) => Promise<void>;
  clearProjectData: () => void;

  // Connection state
  isConnected: boolean;
  setConnected: (connected: boolean) => void;

  // Playback state
  playbackState: PlaybackState;
  setPlaybackState: (
    state:
      | Partial<PlaybackState>
      | ((prev: PlaybackState) => Partial<PlaybackState>),
  ) => void;

  // Timeline state
  clips: Clip[];
  _past: Clip[][];
  _future: Clip[][];
  addClip: (clip: Clip) => void;
  removeClip: (clipId: string) => void;
  updateClip: (clipId: string, updates: Partial<Clip>) => void;
  updateClipNoHistory: (clipId: string, updates: Partial<Clip>) => void;
  createUndoSnapshot: () => void;
  clearClips: () => void;
  undo: () => void;
  redo: () => void;
  batchUpdateClips: (updater: (clips: Clip[]) => Clip[]) => void;

  // Media library
  mediaFiles: MediaFile[];
  addMediaFile: (file: MediaFile) => void;
  updateMediaFile: (fileId: string, updates: Partial<MediaFile>) => void;
  removeMediaFile: (fileId: string) => void;
  clearMediaFiles: () => void;
  mediaFolders: MediaFolder[];
  /** Files of the project that are not where they were (see mediaLinks.ts). */
  missingMedia: string[];
  addMediaFolder: (folder: MediaFolder) => void;
  updateMediaFolder: (folderId: string, updates: Partial<MediaFolder>) => void;
  removeMediaFolder: (folderId: string) => void;

  // UI state
  selectedClipId: string | null;
  setSelectedClip: (clipId: string | null) => void;
  selectedClipIds: string[];
  setSelectedClips: (clipIds: string[]) => void;
  addToSelection: (clipId: string) => void;
  removeFromSelection: (clipId: string) => void;
  clearSelection: () => void;

  // Audio volume state
  globalVolume: number;
  setGlobalVolume: (volume: number) => void;
  audioTrackVolumes: Record<number, number>;
  setAudioTrackVolume: (trackNum: number, volume: number) => void;

  // Dynamic tracks
  videoTracks: number[];
  audioTracks: number[];
  addVideoTrack: () => void;
  removeVideoTrack: (trackIndex: number) => void;
  addAudioTrack: () => void;
  /** Returns `count` audio tracks from `first` on, adding the ones that do not exist yet. */
  reserveAudioTracks: (count: number, first?: number) => number[];
  removeAudioTrack: (trackNum: number) => void;

  // Timeline features
  magnetEnabled: boolean;
  setMagnetEnabled: (enabled: boolean) => void;
  inMarker: number | null;
  setInMarker: (time: number | null) => void;
  outMarker: number | null;
  setOutMarker: (time: number | null) => void;
  timelineZoom: number;
  setTimelineZoom: (zoom: number) => void;

  // Project resolution
  projectResolution: { width: number; height: number } | null;
  setProjectResolution: (res: { width: number; height: number }) => void;
  showResolutionGuides: boolean;
  setShowResolutionGuides: (show: boolean) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  // Project state

  currentProject: null,
  projectName: "",

  isLoading: false,

  loadingProgress: { filesLoaded: 0, totalFiles: 0 },

  loadProject: (project) => set({ currentProject: project }),

  saveProject: async () => {
    try {
      get().syncProjectState();
      await ProjectManager.saveProject();
      return true;
    } catch (error) {
      console.error("Failed to save project:", error);
      return false;
    }
  },

  initializeProjectManager: async () => {
    ProjectManager.enableAutoSave();
  },

  syncProjectState: () => {
    const state = get();
    const currentProject = ProjectManager.getCurrentProject();
    if (!currentProject) return;

    const cleanClips = state.clips.map((clip) => {
      const { blobUrl, thumbnailUrl, ...cleanClip } = clip;
      return cleanClip;
    });

    const cleanMediaFiles = state.mediaFiles.map((file) => {
      const { blobUrl, thumbnailUrl, ...cleanFile } = file;
      return cleanFile;
    });

    ProjectManager.updateCurrentProject({
      clips: cleanClips,
      mediaFiles: cleanMediaFiles,
      duration: state.currentProject?.duration || 120,
      inMarker: state.inMarker,
      outMarker: state.outMarker,
      globalVolume: state.globalVolume,
      audioTrackVolumes: state.audioTrackVolumes,
      videoTracks: state.videoTracks,
      audioTracks: state.audioTracks,
      resolution: state.projectResolution || { width: 1920, height: 1080 },
      showResolutionGuides: state.showResolutionGuides,
    });
  },

  loadProjectData: async (projectData: ProjectData) => {
    set({
      isLoading: true,
      loadingProgress: { filesLoaded: 0, totalFiles: 0 },
    });

    const totalFiles =
      (projectData.mediaFiles?.length || 0) + (projectData.clips?.length || 0);

    set({ loadingProgress: { filesLoaded: 0, totalFiles } });

    let filesLoaded = 0;

    // The media stays where it is, so the preview needs access to every single file.
    const mediaPaths = new Set(
      [...(projectData.mediaFiles || []), ...(projectData.clips || [])]
        .map(mediaPathOf)
        .filter(Boolean),
    );
    const missingMedia = await linkMediaFiles([...mediaPaths]).catch((error) => {
      console.error("Could not look up the project's files:", error);
      return [];
    });

    // Restore streamable media URLs for media files.

    const mediaFilesWithBlobs = await Promise.all(
      (projectData.mediaFiles || []).map(async (file) => {
        // Recreate local URLs on every load. Saved blob URLs can be stale and
        // file:/// URLs are not readable by the Tauri WebView.
        const filePath = (file as any)._filePath || file.path;

        if (
          !filePath ||
          filePath.startsWith("blob:") ||
          filePath.startsWith("data:")
        ) {
          filesLoaded++;

          set({ loadingProgress: { filesLoaded, totalFiles } });

          return file;
        }

        const playbackUrl = getMediaPlaybackUrl(filePath);

        filesLoaded++;

        set({ loadingProgress: { filesLoaded, totalFiles } });

        return {
          ...file,
          blobUrl: playbackUrl,
        };
      }),
    );

    // Restore streamable media URLs for clips.

    const clipsWithBlobs = await Promise.all(
      (projectData.clips || []).map(async (clip) => {
        // Recreate local URLs on every load so saved file:/// URLs and stale
        // blob URLs are replaced with a URL valid for this WebView session.
        const filePath = (clip as any)._filePath || clip.filePath;

        if (
          !filePath ||
          filePath.startsWith("blob:") ||
          filePath.startsWith("data:")
        ) {
          filesLoaded++;

          set({ loadingProgress: { filesLoaded, totalFiles } });

          return clip;
        }

        const playbackUrl = getMediaPlaybackUrl(filePath);

        filesLoaded++;

        set({ loadingProgress: { filesLoaded, totalFiles } });

        return {
          ...clip,
          blobUrl: playbackUrl,
        };
      }),
    );

    set({
      projectName: projectData.name,

      clips: clipsWithBlobs,

      mediaFiles: mediaFilesWithBlobs,

      missingMedia,

      inMarker: projectData.inMarker,

      outMarker: projectData.outMarker,

      globalVolume: projectData.globalVolume ?? 1.0,

      // Dynamic tracks, with backward compat for old project format
      audioTrackVolumes: (projectData as any).audioTrackVolumes ?? {
        1: (projectData as any).audioTrack1Volume ?? 1.0,
        2: (projectData as any).audioTrack2Volume ?? 1.0,
        3: (projectData as any).audioTrack3Volume ?? 1.0,
      },
      videoTracks: (projectData as any).videoTracks ?? [0],
      audioTracks: (projectData as any).audioTracks ?? [1],

      projectResolution: projectData.resolution || null,
      showResolutionGuides: (projectData as any).showResolutionGuides ?? true,

      _past: [], // Clear undo history when loading project

      _future: [],

      isLoading: false,
    });

  },

  clearProjectData: () => {
    const state = useAppStore.getState();

    state.mediaFiles.forEach((file) => {
      if (file.blobUrl && file.blobUrl.startsWith("blob:")) {
        URL.revokeObjectURL(file.blobUrl);
      }

      if (file.path && file.path.startsWith("blob:")) {
        URL.revokeObjectURL(file.path);
      }
    });

    state.clips.forEach((clip) => {
      if (clip.blobUrl && clip.blobUrl.startsWith("blob:")) {
        URL.revokeObjectURL(clip.blobUrl);
      }
    });

    resetFailedAudioPeaks();

    // Clear all project data

    set({
      clips: [],

      mediaFiles: [],

      missingMedia: [],

      inMarker: null,

      outMarker: null,

      selectedClipId: null,

      selectedClipIds: [],

      _past: [],

      _future: [],

      isLoading: false,

      loadingProgress: { filesLoaded: 0, totalFiles: 0 },

      projectResolution: null,
      showResolutionGuides: true,
      audioTrackVolumes: { 1: 1.0 },
      videoTracks: [0],
      audioTracks: [1],
    });
  },

  // Connection state
  isConnected: false,
  setConnected: (connected) => set({ isConnected: connected }),

  // Playback state
  playbackState: {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
  },
  setPlaybackState: (state) =>
    set((prev) => ({
      playbackState: {
        ...prev.playbackState,
        ...(typeof state === "function" ? state(prev.playbackState) : state),
      },
    })),

  // Timeline state
  clips: [],
  _past: [],
  _future: [],
  addClip: (clip) => {
    set((state) => ({
      clips: [...state.clips, clip],
      _past: [...state._past, state.clips].slice(-MAX_UNDO_HISTORY),
      _future: [],
    }));
    debouncedSyncProjectState();
  },
  removeClip: (clipId) => {
    set((state) => ({
      clips: repairLinks(state.clips.filter((c) => c.id !== clipId)),
      _past: [...state._past, state.clips].slice(-MAX_UNDO_HISTORY),
      _future: [],
    }));
    debouncedSyncProjectState();
  },
  updateClip: (clipId, updates) => {
    set((state) => ({
      clips: state.clips.map((c) =>
        c.id === clipId ? { ...c, ...updates } : c,
      ),
      _past: [...state._past, state.clips].slice(-MAX_UNDO_HISTORY),
      _future: [],
    }));
    debouncedSyncProjectState();
  },
  updateClipNoHistory: (clipId, updates) => {
    // Update clip without creating undo history entry
    // Used during drag operations to batch undo into single action
    set((state) => ({
      clips: state.clips.map((c) =>
        c.id === clipId ? { ...c, ...updates } : c,
      ),
    }));
    // Don't sync to ProjectManager during temporary drag updates
  },
  createUndoSnapshot: () => {
    set((state) => ({
      _past: [...state._past, state.clips].slice(-MAX_UNDO_HISTORY),
      _future: [],
    }));
    debouncedSyncProjectState();
  },
  clearClips: () => {
    set((state) => ({
      clips: [],
      _past: [...state._past, state.clips].slice(-MAX_UNDO_HISTORY),
      _future: [],
    }));
    debouncedSyncProjectState();
  },

  undo: () =>
    set((state) => {
      if (state._past.length === 0) return {};
      const newPresent = state._past[state._past.length - 1];
      const newPast = state._past.slice(0, state._past.length - 1);
      return {
        clips: newPresent,
        _past: newPast,
        _future: [state.clips, ...state._future],
      };
    }),

  redo: () =>
    set((state) => {
      if (state._future.length === 0) return {};
      const newPresent = state._future[0];
      const newFuture = state._future.slice(1);
      return {
        clips: newPresent,
        _past: [...state._past, state.clips],
        _future: newFuture,
      };
    }),

  batchUpdateClips: (updater) => {
    set((state) => {
      const newClips = updater(state.clips);
      return {
        clips: newClips,
        _past: [...state._past, state.clips].slice(-MAX_UNDO_HISTORY),
        _future: [],
      };
    });
    debouncedSyncProjectState();
  },

  // Media library
  mediaFiles: [],
  addMediaFile: (file) => {
    set((state) => {
      const exists = state.mediaFiles.some((f) => f.id === file.id);
      if (exists) return state;
      return {
        mediaFiles: [...state.mediaFiles, file],
      };
    });
    debouncedSyncProjectState();
  },
  updateMediaFile: (fileId, updates) => {
    set((state) => ({
      mediaFiles: state.mediaFiles.map((f) =>
        f.id === fileId ? { ...f, ...updates } : f,
      ),
    }));
    debouncedSyncProjectState();
  },
  removeMediaFile: (fileId) => {
    const state = get();
    const file = state.mediaFiles.find((f) => f.id === fileId);

    if (file) {
      // Revoke blob URL to free memory
      if (file.blobUrl && file.blobUrl.startsWith("blob:")) {
        URL.revokeObjectURL(file.blobUrl);
      }
      if (file.path && file.path.startsWith("blob:")) {
        URL.revokeObjectURL(file.path);
      }

      // Remove all clips that use this file (by matching file path)
      const clipsToRemove = state.clips.filter(
        (clip) =>
          clip.filePath === file.path ||
          (clip as any)._filePath === (file as any)._filePath,
      );

      clipsToRemove.forEach((clip) => {
        state.removeClip(clip.id);
      });

      // Remove the media file
      set((state) => ({
        mediaFiles: state.mediaFiles.filter((f) => f.id !== fileId),
      }));

      debouncedSyncProjectState();
    }
  },
  clearMediaFiles: () => {
    // Revoke all blob URLs before clearing to free memory
    const state = useAppStore.getState();
    state.mediaFiles.forEach((file) => {
      if (file.path && file.path.startsWith("blob:")) {
        URL.revokeObjectURL(file.path);
      }
    });
    set({ mediaFiles: [] });
  },
  missingMedia: [],
  mediaFolders: [{ id: "default", name: "Project Files", expanded: true }],
  addMediaFolder: (folder) =>
    set((state) => ({
      mediaFolders: [...state.mediaFolders, folder],
    })),
  updateMediaFolder: (folderId, updates) =>
    set((state) => ({
      mediaFolders: state.mediaFolders.map((f) =>
        f.id === folderId ? { ...f, ...updates } : f,
      ),
    })),
  removeMediaFolder: (folderId) =>
    set((state) => ({
      mediaFolders: state.mediaFolders.filter((f) => f.id !== folderId),
      // Move files from deleted folder to default folder
      mediaFiles: state.mediaFiles.map((file) =>
        file.folderId === folderId ? { ...file, folderId: "default" } : file,
      ),
    })),

  // UI state
  selectedClipId: null,
  setSelectedClip: (clipId) => set({ selectedClipId: clipId }),
  selectedClipIds: [],
  setSelectedClips: (clipIds) => set({ selectedClipIds: clipIds }),
  addToSelection: (clipId) =>
    set((state) => ({
      selectedClipIds: state.selectedClipIds.includes(clipId)
        ? state.selectedClipIds
        : [...state.selectedClipIds, clipId],
    })),
  removeFromSelection: (clipId) =>
    set((state) => ({
      selectedClipIds: state.selectedClipIds.filter((id) => id !== clipId),
    })),
  clearSelection: () => set({ selectedClipIds: [] }),

  // Audio volume state
  globalVolume: 1.0,
  setGlobalVolume: (volume) => {
    set({ globalVolume: volume });
    debouncedSyncProjectState();
  },
  audioTrackVolumes: { 1: 1.0 },
  setAudioTrackVolume: (trackNum, volume) => {
    set((state) => ({
      audioTrackVolumes: { ...state.audioTrackVolumes, [trackNum]: volume },
    }));
    debouncedSyncProjectState();
  },

  // Dynamic tracks
  videoTracks: [0],
  audioTracks: [1],
  addVideoTrack: () => {
    set((state) => {
      const maxTrack = state.videoTracks.length > 0 ? Math.max(...state.videoTracks) : -1;
      return { videoTracks: [...state.videoTracks, maxTrack + 1] };
    });
    debouncedSyncProjectState();
  },
  removeVideoTrack: (trackIndex) => {
    set((state) => ({
      videoTracks: state.videoTracks.filter((t) => t !== trackIndex),
    }));
    debouncedSyncProjectState();
  },
  addAudioTrack: () => {
    set((state) => {
      const maxTrack = state.audioTracks.length > 0 ? Math.max(...state.audioTracks) : 0;
      const newTrack = maxTrack + 1;
      return {
        audioTracks: [...state.audioTracks, newTrack],
        audioTrackVolumes: { ...state.audioTrackVolumes, [newTrack]: 1.0 },
      };
    });
    debouncedSyncProjectState();
  },
  reserveAudioTracks: (count, first): number[] => {
    const { audioTracks, addAudioTrack } = useAppStore.getState();
    const offset = Math.max(0, first === undefined ? 0 : audioTracks.indexOf(first));
    for (let missing = offset + count - audioTracks.length; missing > 0; missing--) addAudioTrack();
    return useAppStore.getState().audioTracks.slice(offset, offset + count);
  },
  removeAudioTrack: (trackNum) => {
    set((state) => {
      const { [trackNum]: _, ...restVolumes } = state.audioTrackVolumes;
      return {
        audioTracks: state.audioTracks.filter((t) => t !== trackNum),
        audioTrackVolumes: restVolumes,
      };
    });
    debouncedSyncProjectState();
  },

  // Timeline features
  magnetEnabled: false,
  setMagnetEnabled: (enabled) => set({ magnetEnabled: enabled }),
  inMarker: null,
  setInMarker: (time) => {
    set({ inMarker: time });
    debouncedSyncProjectState();
  },
  outMarker: null,
  setOutMarker: (time) => {
    set({ outMarker: time });
    debouncedSyncProjectState();
  },
  timelineZoom: 1.0,
  setTimelineZoom: (zoom) => set({ timelineZoom: zoom }),

  // Project resolution
  projectResolution: null,
  setProjectResolution: (res) => {
    set({ projectResolution: res });
    debouncedSyncProjectState();
  },
  showResolutionGuides: true,
  setShowResolutionGuides: (show) => {
    set({ showResolutionGuides: show });
    debouncedSyncProjectState();
  },
}));
