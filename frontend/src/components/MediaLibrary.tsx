import { FileCover } from "./Filmstrip";
import { useAppStore } from "../stores/appStore";
import { getVideoEngine } from "../services/VideoEngineService";
import { ProjectManager } from "../services/ProjectManager";
import { getMediaPlaybackUrl } from "../services/mediaUrl";
import {
  checkMedia,
  fileNameOf,
  folderOf,
  isSamePath,
  linkMediaFiles,
  mediaPathOf,
  relinkMedia,
  toFileUrl,
} from "../services/mediaLinks";
import { addMediaToTimeline } from "../utils/clipGroups";
import { useDialogStore } from "../stores/dialogStore";
import type { MediaFile } from "../types";
import { useEffect, useState, useRef } from "react";
import {
  Folder,
  FolderOpen,
  Trash2,
  FolderPlus,
  Video,
  Music,
  FileText,
  Search,
  Upload,
  Check,
  AlertTriangle,
  Link2,
} from "lucide-react";

interface ContextMenu {
  x: number;
  y: number;
  fileId: string;
  fileName: string;
}

const MEDIA_FILTERS = [
  {
    name: "Video and audio",
    extensions: ["mp4", "webm", "ogg", "ogv", "mov", "mts", "m2ts", "avi", "mkv", "mp3", "wav", "aac", "flac", "m4a", "wma"],
  },
  { name: "All files", extensions: ["*"] },
];

// Counter to ensure unique IDs even when importing multiple files quickly
let fileIdCounter = 0;

interface ImportableMediaFile {
  name: string;
  type: string;
  size: number;
  path?: string;
}

export default function MediaLibrary() {
  const { showAlert, showConfirm } = useDialogStore();
  const mediaFiles = useAppStore((state) => state.mediaFiles);
  const addMediaFile = useAppStore((state) => state.addMediaFile);
  const updateMediaFile = useAppStore((state) => state.updateMediaFile);
  const mediaFolders = useAppStore((state) => state.mediaFolders);
  const addMediaFolder = useAppStore((state) => state.addMediaFolder);
  const updateMediaFolder = useAppStore((state) => state.updateMediaFolder);
  const removeMediaFolder = useAppStore((state) => state.removeMediaFolder);
  const updateClip = useAppStore((state) => state.updateClip);
  const removeMediaFile = useAppStore((state) => state.removeMediaFile);

  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingFolderName, setEditingFolderName] = useState("");
  const [editingFileId, setEditingFileId] = useState<string | null>(null);
  const [editingFileName, setEditingFileName] = useState("");
  const [draggedFile, setDraggedFile] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenu | null>(null);
  const [importingFiles, setImportingFiles] = useState<Map<string, string>>(new Map());
  const [searchQuery, setSearchQuery] = useState("");
  const [sortMode, setSortMode] = useState<"newest" | "oldest" | "name">("newest");
  const [selectedFolderId, setSelectedFolderId] = useState("all");
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const missingMedia = useAppStore((state) => state.missingMedia);
  const missingFiles = mediaFiles.filter((file) => missingMedia.includes(mediaPathOf(file)));

  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const visibleMediaFiles = mediaFiles
    .map((file, index) => ({ file, index }))
    .filter(({ file }) =>
      selectedFolderId === "all"
        ? true
        : (file.folderId || "default") === selectedFolderId,
    )
    .filter(({ file }) =>
      !normalizedQuery ||
      file.name.toLocaleLowerCase().includes(normalizedQuery) ||
      file.type.toLocaleLowerCase().includes(normalizedQuery),
    )
    .sort((a, b) => {
      if (sortMode === "name") return a.file.name.localeCompare(b.file.name);
      const recency = b.index - a.index;
      return sortMode === "newest" ? recency : -recency;
    })
    .map(({ file }) => file);

  useEffect(() => {
    if (selectedFolderId !== "all" && !mediaFolders.some((folder) => folder.id === selectedFolderId)) {
      setSelectedFolderId("all");
    }
  }, [mediaFolders, selectedFolderId]);

  useEffect(() => {
    if (selectedFileId && !mediaFiles.some((file) => file.id === selectedFileId)) {
      setSelectedFileId(null);
    }
  }, [mediaFiles, selectedFileId]);

  useEffect(() => {
    const videoEngine = getVideoEngine();

    videoEngine.on("clipInfo", (payload) => {

      const files = useAppStore.getState().mediaFiles;
      const file = files.find((f) => f.path === payload.filePath);
      if (file) {
        useAppStore.setState({
          mediaFiles: files.map((f) =>
            f.path === payload.filePath
              ? { ...f, duration: payload.duration }
              : f,
          ),
        });
      }
    });
  }, []);

  // Files can be moved or drives unplugged while the project is open.
  useEffect(() => {
    const check = () => {
      checkMedia().catch((error) => console.error("Could not look up the project's files:", error));
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, []);

  const handleLocate = async (file: MediaFile) => {
    setContextMenu(null);
    const oldPath = mediaPathOf(file);
    try {
      const [newPath] = await window.electron.showOpenDialog({
        title: `Locate ${fileNameOf(oldPath)}`,
        properties: ["openFile"],
        filters: MEDIA_FILTERS,
      });
      if (!newPath) return;

      const probe = await window.mediaAPI.probe(newPath);
      if (file.type === "video" ? !probe.hasVideo : !probe.hasAudio) {
        showAlert(`${fileNameOf(newPath)} has no ${file.type}, so it cannot replace ${file.name}.`, { title: "Different file", variant: "warning" });
        return;
      }
      if (file.duration && probe.duration > 0 && Math.abs(probe.duration - file.duration) > 0.5) {
        const confirmed = await showConfirm(
          `${fileNameOf(newPath)} is ${formatDuration(probe.duration)} long, but ${file.name} was ${formatDuration(file.duration)}. Use it anyway?`,
          { title: "Different length", confirmLabel: "Use it" },
        );
        if (!confirmed) return;
      }
      const found = await relinkMedia(oldPath, newPath);
      const left = useAppStore.getState().missingMedia.length;
      if (found > 1) {
        showAlert(
          `${found} files were found in the new place.${left > 0 ? ` ${left} still missing.` : ""}`,
          { title: "Files found", variant: "success" },
        );
      }
    } catch (error) {
      showAlert(`The file could not be used: ${error}`, { title: "Locate file", variant: "danger" });
    }
  };

  const handleImport = async () => {
    if ((window as any).__TAURI__?.core) {
      if (!ProjectManager.getCurrentProject()) {
        showAlert("Please create or open a project before importing files", { title: "No Project", variant: "warning" });
        return;
      }

      try {
        const paths = await window.electron.showOpenDialog({
          title: "Import media",
          properties: ["openFile", "multiSelections"],
          filters: MEDIA_FILTERS,
        });

        for (const path of paths) {
          const metadata = await window.electron.getFileMetadata(path);
          await processImportedFile(
            { name: metadata.name, type: "", size: metadata.size, path },
          );
        }
      } catch (error) {
        console.error("Failed to select media files:", error);
        showAlert(`Failed to select media files: ${error}`, { title: "Import Error", variant: "danger" });
      }
      return;
    }

    const input = document.createElement("input");
    input.type = "file";
    input.accept =
      "video/mp4,video/webm,video/ogg,video/mp2t,.mts,video/*,audio/mp3,audio/wav,audio/mpeg,audio/*";
    input.multiple = true;

    input.onchange = async (e: Event) => {
      const target = e.target as HTMLInputElement;
      const files = target.files;

      if (files) {
        if (!ProjectManager.getCurrentProject()) {
          console.error("No active project - cannot import files");
          showAlert("Please create or open a project before importing files", { title: "No Project", variant: "warning" });
          return;
        }

        // Process each file
        for (const file of Array.from(files)) {
          await processImportedFile(file);
        }
      }
    };

    input.click();
  };

  const processImportedFile = async (file: ImportableMediaFile) => {
    const importId = `import-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
    setImportingFiles((prev) => new Map(prev).set(importId, file.name));

    const finishImport = () => {
      setImportingFiles((prev) => {
        const next = new Map(prev);
        next.delete(importId);
        return next;
      });
    };

    try {
      // The project only remembers where the file is, so it needs the original
      // filesystem path rather than just the WebView's display name.
      const originalFilePath = file.path?.trim();
      if (!originalFilePath || originalFilePath === file.name) {
        throw new Error(
          "The desktop did not provide the full path for this file. Try Import Media again, or restart vDot so native file-drop access can initialize.",
        );
      }

      const known = useAppStore
        .getState()
        .mediaFiles.find((other) => isSamePath(mediaPathOf(other), originalFilePath));
      if (known) {
        setSelectedFolderId("all");
        setSelectedFileId(known.id);
        finishImport();
        return;
      }

      // The file stays where it is; the preview only needs access to it.
      const filePath = originalFilePath;
      if ((await linkMediaFiles([filePath])).length > 0) {
        throw new Error("The file could not be found.");
      }

      let mimeType = file.type;
      const ext = file.name.split(".").pop()?.toLowerCase();
      let fileType: "video" | "audio" = "video";

      if (!mimeType || mimeType === "") {
        switch (ext) {
          case "mp4":
            mimeType = "video/mp4";
            fileType = "video";
            break;
          case "webm":
            mimeType = "video/webm";
            fileType = "video";
            break;
          case "ogg":
          case "ogv":
            mimeType = "video/ogg";
            fileType = "video";
            break;
          case "mov":
            mimeType = "video/quicktime";
            fileType = "video";
            break;
          case "mts":
          case "m2ts":
            mimeType = "video/mp2t";
            fileType = "video";
            break;
          case "mp3":
            mimeType = "audio/mpeg";
            fileType = "audio";
            break;
          case "wav":
            mimeType = "audio/wav";
            fileType = "audio";
            break;
          default:
            mimeType = "video/mp4";
            fileType = "video";
        }
      } else if (mimeType.startsWith("audio/")) {
        fileType = "audio";
      }

      // Keep the file URL as the persisted display path. Playback uses the
      // platform streaming URL so large media files stay out of memory.
      const fileUrl = toFileUrl(filePath);

      // Use a streaming URL to avoid copying large media into memory.
      let playbackUrl: string;
      try {
        playbackUrl = getMediaPlaybackUrl(filePath);
      } catch (err) {
        console.error("Failed to create a streaming URL, using file:/// URL:", err);
        playbackUrl = fileUrl;
      }

      if (window.mediaAPI?.probe) {
        try {
          const metadata = await window.mediaAPI.probe(filePath);
          if (metadata.hasVideo || metadata.hasAudio) {
            const probedType = metadata.hasVideo ? "video" : "audio";
            const duration = Number.isFinite(metadata.duration) && metadata.duration > 0
              ? metadata.duration
              : 10;

            if (
              metadata.hasVideo &&
              !useAppStore.getState().projectResolution &&
              metadata.width > 0 &&
              metadata.height > 0
            ) {
              useAppStore.getState().setProjectResolution({
                width: metadata.width,
                height: metadata.height,
              });
            }

            addMediaFile({
              id: `file-${Date.now()}-${++fileIdCounter}`,
              name: file.name,
              path: fileUrl,
              blobUrl: playbackUrl,
              type: probedType,
              duration,
              fileSize: file.size || undefined,
              mimeType,
              folderId: "default",
              width: metadata.width || undefined,
              height: metadata.height || undefined,
              fps: metadata.fps || undefined,
              videoCodec: metadata.videoCodec || undefined,
              // Counted by stream: a stream with an unknown codec has no codec name.
              audioCodecs: metadata.audioStreams.map((stream) => stream.codec || "unknown"),
              audioTitles: metadata.audioStreams.map((stream) => stream.title ?? null),
              _filePath: filePath,
            });
            finishImport();

            if (metadata.decoderStatus !== "ready") {
              const codecs = [metadata.videoCodec, ...metadata.audioCodecs]
                .filter((codec): codec is string => Boolean(codec))
                .join(", ");
              const codecDetails = codecs ? `Detected codecs: ${codecs}. ` : "";
              const pluginDetails = metadata.missingPlugins.length > 0
                ? metadata.missingPlugins.join(", ")
                : `GStreamer reported ${metadata.decoderStatus}`;
              showAlert(
                `${file.name} was imported. ${codecDetails}The bundled Rust media engine may not decode every stream; missing components: ${pluginDetails}.`,
                { title: "Media codec unavailable", variant: "warning" },
              );
            }
            return;
          }
        } catch (probeError) {
          console.warn(`Rust media probe could not inspect ${file.name}; using WebView metadata fallback.`, probeError);
        }
      }


      if (fileType === "audio") {
        const audio = document.createElement("audio");
        audio.preload = "metadata";
        // Don't set crossOrigin for local files

        const handleAudioLoad = () => {
          const duration = audio.duration;
          const mediaFile = {
            id: `file-${Date.now()}-${++fileIdCounter}`,
            name: file.name,
            path: fileUrl, // Use file:// URL
            blobUrl: playbackUrl,
            type: "audio" as const,
            duration: isNaN(duration) || !isFinite(duration) ? 10 : duration,
            fileSize: file.size || undefined,
            mimeType: mimeType,
            folderId: "default",
            _filePath: filePath,
          };
          addMediaFile(mediaFile);
          finishImport();
          audio.removeEventListener("loadedmetadata", handleAudioLoad);
          audio.removeEventListener("error", handleAudioError);
          audio.removeAttribute("src");
          audio.load();
        };

        const handleAudioError = () => {
          console.error("Audio metadata could not be read; using the fallback duration.");
          const mediaFile = {
            id: `file-${Date.now()}-${++fileIdCounter}`,
            name: file.name,
            path: fileUrl,
            blobUrl: playbackUrl,
            type: "audio" as const,
            duration: 10,
            fileSize: file.size || undefined,
            mimeType: mimeType,
            folderId: "default",
            _filePath: filePath,
          };
          addMediaFile(mediaFile);
          finishImport();
          audio.removeEventListener("loadedmetadata", handleAudioLoad);
          audio.removeEventListener("error", handleAudioError);
          audio.removeAttribute("src");
          audio.load();
        };

        audio.addEventListener("loadedmetadata", handleAudioLoad);
        audio.addEventListener("error", handleAudioError);
        // Read metadata from the project media URL.
        audio.src = playbackUrl;
        audio.load();
      } else {
        const video = document.createElement("video");
        video.preload = "metadata";
        // Don't set crossOrigin for local files

        const handleVideoLoad = () => {
          const duration = video.duration;

          // Auto-detect project resolution from first video clip
          if (!useAppStore.getState().projectResolution && video.videoWidth > 0 && video.videoHeight > 0) {
            useAppStore.getState().setProjectResolution({
              width: video.videoWidth,
              height: video.videoHeight,
            });
          }

          const mediaFile = {
            id: `file-${Date.now()}-${++fileIdCounter}`,
            name: file.name,
            path: fileUrl, // Use file:// URL
            blobUrl: playbackUrl,
            type: "video" as const,
            duration: isNaN(duration) || !isFinite(duration) ? 10 : duration,
            fileSize: file.size || undefined,
            mimeType: mimeType,
            folderId: "default",
            _filePath: filePath,
          };
          addMediaFile(mediaFile);
          finishImport();

          video.removeEventListener("loadedmetadata", handleVideoLoad);
          video.removeEventListener("error", handleVideoError);
          video.removeAttribute("src");
          video.load();
        };

        const handleVideoError = () => {
          console.error("Video load error for:", file.name);
          const mediaFile = {
            id: `file-${Date.now()}-${++fileIdCounter}`,
            name: file.name,
            path: fileUrl,
            blobUrl: playbackUrl,
            type: "video" as const,
            duration: 10,
            fileSize: file.size || undefined,
            mimeType: mimeType,
            folderId: "default",
            _filePath: filePath,
          };
          addMediaFile(mediaFile);
          finishImport();
          video.removeEventListener("loadedmetadata", handleVideoLoad);
          video.removeEventListener("error", handleVideoError);
          video.removeAttribute("src");
          video.load();
        };

        video.addEventListener("loadedmetadata", handleVideoLoad);
        video.addEventListener("error", handleVideoError);
        // Read metadata from the project media URL.
        video.src = playbackUrl;
        video.load();
      }
    } catch (error) {
      console.error("Error processing imported file:", error);
      finishImport();
      showAlert(`Failed to process ${file.name}: ${error}`, { title: "Import Error", variant: "danger" });
    }
  };

  const handleAddToTimeline = (file: any) => {
    const clips = useAppStore.getState().clips;
    let startTime = 0;

    if (file.type === "audio") {
      const audioTrack1Clips = clips.filter(
        (c) => c.isAudioClip && c.audioTrack === 1,
      );
      const selectedAudioTrack = audioTrack1Clips.length > 0 ? 2 : 1;
      const existingAudioClips = clips.filter(
        (c) => c.isAudioClip && c.audioTrack === selectedAudioTrack,
      );
      if (existingAudioClips.length > 0) {
        const lastClip = existingAudioClips.reduce((latest, clip) =>
          clip.endTime > latest.endTime ? clip : latest,
        );
        startTime = lastClip.endTime;
      }
    } else {
      const existingVideoClips = clips.filter(
        (c) => !c.isAudioClip && c.trackIndex === 0,
      );
      if (existingVideoClips.length > 0) {
        const lastClip = existingVideoClips.reduce((latest, clip) =>
          clip.endTime > latest.endTime ? clip : latest,
        );
        startTime = lastClip.endTime;
      }
    }

    // Audio files go to the first empty one of the first three tracks.
    let audioTrack: number | undefined;
    if (file.type === "audio") {
      const isUsed = (track: number) =>
        clips.some((c) => c.isAudioClip && (c.audioTrack || 1) === track);
      audioTrack = !isUsed(1) ? 1 : !isUsed(2) ? 2 : 3;
      const { audioTracks, addAudioTrack } = useAppStore.getState();
      if (!audioTracks.includes(audioTrack) && audioTrack > Math.max(0, ...audioTracks)) addAudioTrack();
    }
    addMediaToTimeline(file, startTime, 0, audioTrack);

    const videoEngine = getVideoEngine();
    videoEngine.addClip(file.path, 0, startTime);
  };

  const handleCreateFolder = () => {
    const newFolder = {
      id: `folder-${Date.now()}`,
      name: "New Folder",
      expanded: true,
    };
    addMediaFolder(newFolder);
    setSelectedFolderId(newFolder.id);
    // Start editing the new folder immediately
    setTimeout(() => {
      setEditingFolderId(newFolder.id);
      setEditingFolderName(newFolder.name);
    }, 50);
  };

  const handleRenameFolder = (folderId: string, currentName: string) => {
    setEditingFolderId(folderId);
    setEditingFolderName(currentName);
  };

  const handleSaveRename = (folderId: string) => {
    if (editingFolderName.trim()) {
      updateMediaFolder(folderId, { name: editingFolderName.trim() });
    }
    setEditingFolderId(null);
    setEditingFolderName("");
  };

  const handleDeleteFolder = async (folderId: string) => {
    if (folderId === "default") {
      showAlert("Cannot delete the default folder", { title: "Cannot Delete", variant: "warning" });
      return;
    }
    const confirmed = await showConfirm("Delete this folder? Files will be moved to the default folder.", { title: "Delete", variant: "danger", confirmLabel: "Delete" });
    if (!confirmed) return;
    removeMediaFolder(folderId);
    if (selectedFolderId === folderId) setSelectedFolderId("all");
  };

  const handleToggleFolder = (folderId: string) => {
    const folder = mediaFolders.find((f) => f.id === folderId);
    if (folder) {
      updateMediaFolder(folderId, { expanded: !folder.expanded });
    }
  };

  const handleFileDragStart = (e: React.DragEvent, fileId: string) => {
    setDraggedFile(fileId);
    e.dataTransfer.effectAllowed = "move";
  };

  const handleFileDragEnd = () => {
    setDraggedFile(null);
  };

  const handleFolderDrop = (e: React.DragEvent, folderId: string) => {
    // Let the panel-level handler import files dragged in from the desktop.
    if (e.dataTransfer.files?.length) return;
    e.preventDefault();
    e.stopPropagation();

    if (draggedFile) {
      updateMediaFile(draggedFile, { folderId });
      setDraggedFile(null);
    }
  };

  const handleFolderDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  };

  // Handle drag and drop from system (external files)
  const handleExternalDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // Check if dragging files from system
    if (e.dataTransfer.types.includes("Files")) {
      e.dataTransfer.dropEffect = "copy";
      setIsDragOver(true);
    }
  };

  const handleExternalDragLeave = (e: React.DragEvent) => {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  };

  const handleExternalDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;

    if (!ProjectManager.getCurrentProject()) {
      console.error("No active project - cannot import files");
      showAlert("Please create or open a project before importing files", { title: "No Project", variant: "warning" });
      return;
    }

    // Filter for supported media files
    const supportedExtensions = [
      ".mp4",
      ".webm",
      ".ogg",
      ".ogv",
      ".mov",
      ".mts",
      ".m2ts",
      ".avi",
      ".mkv",
      ".mp3",
      ".wav",
      ".aac",
      ".flac",
      ".m4a",
      ".wma",
    ];

    const droppedFiles = Array.from(files);
    let nativePaths = droppedFiles.map((file) => (file as File & { path?: string }).path || null);
    if (nativePaths.some((path) => !path) && (window as any).__VDOT_WAIT_FOR_DROP_PATHS__) {
      const resolvedPaths = await (window as any).__VDOT_WAIT_FOR_DROP_PATHS__();
      if (Array.isArray(resolvedPaths)) {
        nativePaths = nativePaths.map((path, index) => path || resolvedPaths[index] || null);
      }
    }

    // Process each dropped file
    for (const [index, file] of droppedFiles.entries()) {
      const ext = "." + file.name.split(".").pop()?.toLowerCase();
      if (supportedExtensions.includes(ext)) {
        await processImportedFile({
          name: file.name,
          type: file.type,
          size: file.size,
          path: nativePaths[index] || undefined,
        });
      } else {
        console.warn(`Skipping unsupported file: ${file.name}`);
      }
    }
  };

  const formatDuration = (seconds: number) => {
    if (!seconds || isNaN(seconds)) return "--:--";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${String(secs).padStart(2, "0")}`;
  };

  const formatFileSize = (bytes: number) => {
    if (!bytes || bytes <= 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb.toFixed(1)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb.toFixed(1)} MB`;
    const gb = mb / 1024;
    return `${gb.toFixed(2)} GB`;
  };

  // Context menu handlers
  const handleContextMenu = (e: React.MouseEvent, file: any) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      fileId: file.id,
      fileName: file.name,
    });
  };

  const handleDeleteFile = async () => {
    if (!contextMenu) return;

    const confirmed = await showConfirm(
      `Remove "${contextMenu.fileName}" from the project?\n\nThis will also remove all clips using this file from the timeline. The file itself stays on your disk.`,
      { title: "Remove file", variant: "danger", confirmLabel: "Remove" },
    );

    if (!confirmed) {
      setContextMenu(null);
      return;
    }

    removeMediaFile(contextMenu.fileId);
    setContextMenu(null);
  };

  const handleRenameFile = (fileId: string, currentName: string) => {
    setEditingFileId(fileId);
    setEditingFileName(currentName);
    setContextMenu(null);
  };

  const handleSaveFileRename = (fileId: string) => {
    const trimmed = editingFileName.trim();
    if (!trimmed) {
      setEditingFileId(null);
      setEditingFileName("");
      return;
    }

    const file = mediaFiles.find((f) => f.id === fileId);
    if (!file || file.name === trimmed) {
      setEditingFileId(null);
      setEditingFileName("");
      return;
    }

    const oldName = file.name;

    // Update media file name
    updateMediaFile(fileId, { name: trimmed });

    // Propagate to all clips from this media file
    const batchUpdateClips = useAppStore.getState().batchUpdateClips;
    batchUpdateClips((clips) =>
      clips.map((clip) => {
        const matchesFile =
          clip.filePath === file.path ||
          (clip as any)._filePath === (file as any)._filePath;
        if (matchesFile && clip.name === oldName) {
          return { ...clip, name: trimmed };
        }
        return clip;
      }),
    );

    setEditingFileId(null);
    setEditingFileName("");
  };

  const closeContextMenu = () => {
    setContextMenu(null);
  };

  // Close context menu when clicking outside
  useEffect(() => {
    const handleClickOutside = () => {
      if (contextMenu) {
        setContextMenu(null);
      }
    };

    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, [contextMenu]);

  const contextFile = mediaFiles.find((file) => file.id === contextMenu?.fileId);
  const isContextFileMissing = !!contextFile && missingMedia.includes(mediaPathOf(contextFile));

  return (
    <aside
      className="panel library project-files-panel"
      style={{ height: "100%", maxHeight: "100%", overflow: "hidden", position: "relative" }}
      onDragOver={handleExternalDragOver}
      onDragLeave={handleExternalDragLeave}
      onDrop={handleExternalDrop}
    >
      <div className="project-files-header">
        <span className="project-files-heading-icon"><Folder size={15} /></span>
        <span>Project Files</span>
      </div>

      <div className="project-files-actions">
        <button className="project-files-import" onClick={handleImport}>
          <Upload size={15} />
          <span>Import Media</span>
        </button>
        <button className="project-files-new-folder" onClick={handleCreateFolder} title="Create new folder">
          <FolderPlus size={14} />
          <span>New Folder</span>
        </button>
      </div>

      <label className="project-files-search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search project files"
          aria-label="Search project files"
        />
      </label>

      <div className="project-files-toolbar">
        <label className="project-files-scope" title="Filter by folder">
          <select value={selectedFolderId} onChange={(e) => setSelectedFolderId(e.target.value)} aria-label="Filter by folder">
            <option value="all">All files</option>
            {mediaFolders.map((folder) => (
              <option key={folder.id} value={folder.id}>{folder.name}</option>
            ))}
          </select>
          <span className="project-files-count">{visibleMediaFiles.length}</span>
        </label>
        <label className="project-files-sort" title="Sort project files">
          <span aria-hidden="true">↕</span>
          <select value={sortMode} onChange={(e) => setSortMode(e.target.value as "newest" | "oldest" | "name")} aria-label="Sort project files">
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="name">Name A–Z</option>
          </select>
        </label>
      </div>

      <div className={"project-files-scroll" + (isDragOver ? " is-drag-over" : "")}>
        {importingFiles.size > 0 && (
          <div className="project-files-import-status">
            {Array.from(importingFiles.entries()).map(([fileId, fileName]) => (
              <div className="project-files-importing" key={fileId}>
                <span className="project-files-spinner" />
                <span>Importing {fileName}…</span>
              </div>
            ))}
          </div>
        )}

        {missingFiles.length > 0 && (
          <div className="project-files-missing" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <div>
              <strong>
                {missingFiles.length === 1 ? "1 file was not found" : `${missingFiles.length} files were not found`}
              </strong>
              <span>Moved, renamed or deleted, or the drive is not connected.</span>
            </div>
            <button onClick={() => handleLocate(missingFiles[0])}>Locate…</button>
          </div>
        )}

        {mediaFolders.length > 1 && (
          <div className="project-files-folders" aria-label="Project folders">
            <div className="project-files-folders-label">Folders</div>
            <div className="project-files-folder-list">
              {mediaFolders.map((folder) => {
                const folderCount = mediaFiles.filter((file) => (file.folderId || "default") === folder.id).length;
                return (
                  <div
                    key={folder.id}
                    className={"project-files-folder-chip" + (selectedFolderId === folder.id ? " is-active" : "")}
                    onDrop={(e) => handleFolderDrop(e, folder.id)}
                    onDragOver={handleFolderDragOver}
                    title="Drop a file here to move it"
                  >
                    {editingFolderId === folder.id ? (
                      <input
                        className="project-files-folder-rename"
                        value={editingFolderName}
                        onChange={(e) => setEditingFolderName(e.target.value)}
                        onBlur={() => handleSaveRename(folder.id)}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") handleSaveRename(folder.id);
                          if (e.key === "Escape") {
                            setEditingFolderId(null);
                            setEditingFolderName("");
                          }
                        }}
                        autoFocus
                      />
                    ) : (
                      <button
                        className="project-files-folder-select"
                        onClick={() => setSelectedFolderId(folder.id)}
                        onDoubleClick={() => handleRenameFolder(folder.id, folder.name)}
                      >
                        {selectedFolderId === folder.id ? <FolderOpen size={13} /> : <Folder size={13} />}
                        <span>{folder.name}</span>
                        <small>{folderCount}</small>
                      </button>
                    )}
                    <button
                      className="project-files-folder-action"
                      onClick={() => handleRenameFolder(folder.id, folder.name)}
                      title={"Rename " + folder.name}
                      aria-label={"Rename " + folder.name}
                    >
                      <FileText size={12} />
                    </button>
                    {folder.id !== "default" && (
                      <button
                        className="project-files-folder-action is-delete"
                        onClick={() => handleDeleteFolder(folder.id)}
                        title={"Delete " + folder.name}
                        aria-label={"Delete " + folder.name}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="project-files-list" aria-label="Project media files">
          {visibleMediaFiles.map((file) => {
            const isMissing = missingMedia.includes(mediaPathOf(file));
            const activate = () => {
              setSelectedFileId(file.id);
              if (isMissing) handleLocate(file);
              else handleAddToTimeline(file);
            };
            return (
            <div
              key={file.id}
              className={
                "project-file-card" +
                (selectedFileId === file.id ? " is-selected" : "") +
                (isMissing ? " is-missing" : "")
              }
              draggable={!isMissing}
              role="button"
              tabIndex={0}
              onClick={activate}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  activate();
                }
              }}
              onContextMenu={(e) => handleContextMenu(e, file)}
              onDragStart={(e) => {
                handleFileDragStart(e, file.id);
                e.dataTransfer.setData("application/json", JSON.stringify(file));
                e.dataTransfer.effectAllowed = "copyMove";
              }}
              onDragEnd={handleFileDragEnd}
              title={
                (isMissing
                  ? "File not found. Click to locate it."
                  : "Drag to timeline or folder. Right-click for file actions. Click to add" + (file.duration ? " (" + formatDuration(file.duration) + ")" : "")) +
                "\n" + mediaPathOf(file)
              }
            >
              <div className={"project-file-icon" + (file.type === "audio" ? " is-audio" : "")}>
                {isMissing ? (
                  <AlertTriangle size={16} aria-hidden="true" />
                ) : file.type === "video" ? (
                  <FileCover path={mediaPathOf(file)}>
                    <Video size={16} aria-hidden="true" />
                  </FileCover>
                ) : (
                  <Music size={16} aria-hidden="true" />
                )}
              </div>
              <div className="project-file-details">
                {editingFileId === file.id ? (
                  <input
                    className="project-file-rename"
                    value={editingFileName}
                    onChange={(e) => setEditingFileName(e.target.value)}
                    onBlur={() => handleSaveFileRename(file.id)}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") handleSaveFileRename(file.id);
                      if (e.key === "Escape") {
                        setEditingFileId(null);
                        setEditingFileName("");
                      }
                    }}
                    onClick={(e) => e.stopPropagation()}
                    autoFocus
                  />
                ) : (
                  <div
                    className="project-file-name"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      handleRenameFile(file.id, file.name);
                    }}
                    title="Double-click to rename"
                  >
                    {file.name}
                  </div>
                )}
                <div className="project-file-meta">
                  <span>{isMissing ? "Not found" : file.type === "video" ? "Video" : "Audio"}</span>
                  {file.duration ? <span>{formatDuration(file.duration)}</span> : null}
                  {file.fileSize ? <span>{formatFileSize(file.fileSize)}</span> : null}
                </div>
              </div>
              {selectedFileId === file.id && <Check className="project-file-selected-check" size={14} aria-label="Selected" />}
            </div>
            );
          })}
          {visibleMediaFiles.length === 0 && (
            <div className="project-files-empty">
              <span>{normalizedQuery ? "No matching files" : selectedFolderId === "all" ? "No media imported yet" : "No files in this folder"}</span>
              {normalizedQuery && <small>Try a different search.</small>}
            </div>
          )}
        </div>
      </div>

      <div className={"project-files-dropzone" + (isDragOver ? " is-active" : "")}>
        <Upload size={15} />
        <span className="project-files-drop-title">Drop files here to import</span>
        <span className="project-files-drop-subtitle">Video and audio files</span>
      </div>
      {/* Context Menu */}
      {contextMenu && (
        <div
          style={{
            position: "fixed",
            top: contextMenu.y,
            left: contextMenu.x,
            background: "var(--panel)",
            border: "1px solid var(--border)",
            borderRadius: "6px",
            boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
            zIndex: 10000,
            minWidth: "150px",
            padding: "4px 0",
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {contextFile && (
            <button
              className="project-file-menu-item"
              onClick={() => {
                if (isContextFileMissing) {
                  handleLocate(contextFile);
                } else {
                  setContextMenu(null);
                  window.electron
                    .openPath(folderOf(mediaPathOf(contextFile)))
                    .catch((error) => showAlert(`The folder could not be opened: ${error}`, { title: "Open folder", variant: "danger" }));
                }
              }}
            >
              {isContextFileMissing ? <Link2 size={14} /> : <FolderOpen size={14} />}
              {isContextFileMissing ? "Locate File…" : "Open File Location"}
            </button>
          )}
          <button
            onClick={() => {
              if (contextMenu) {
                handleRenameFile(contextMenu.fileId, contextMenu.fileName);
              }
            }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              width: "100%",
              padding: "8px 12px",
              background: "transparent",
              border: "none",
              color: "var(--text)",
              cursor: "pointer",
              fontSize: "13px",
              textAlign: "left" as const,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = "var(--hover)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "transparent";
            }}
          >
            <FileText size={14} />
            Rename
          </button>
          <button
            onClick={handleDeleteFile}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              width: "100%",
              padding: "8px 12px",
              background: "transparent",
              border: "none",
              color: "var(--danger)",
              cursor: "pointer",
              fontSize: "13px",
              textAlign: "left",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = "rgba(255,107,107,0.15)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "transparent";
            }}
          >
            <Trash2 size={14} />
            Remove from Project
          </button>
        </div>
      )}
    </aside>
  );
}
