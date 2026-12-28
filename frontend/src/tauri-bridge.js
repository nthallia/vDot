(() => {
  const tauri = window.__TAURI__;
  if (!tauri?.core?.invoke) return;

  const invoke = tauri.core.invoke;
  const eventApi = tauri.event;
  const fireAndForget = (command, args) => invoke(command, args).catch(console.error);
  const listen = (eventName, callback) => {
    if (!eventApi?.listen) return;
    eventApi.listen(eventName, (event) => callback(event.payload)).catch(console.error);
  };
  const listenWithCleanup = (eventName, callback) => {
    if (!eventApi?.listen) return Promise.resolve(() => {});
    return eventApi
      .listen(eventName, (event) => callback(event.payload))
      .catch((error) => {
        console.error(`Failed to listen for ${eventName}:`, error);
        return () => {};
      });
  };

  const goTo = async (mode, relativeUrl) => {
    await invoke("window_set_mode", { mode });
    window.location.href = new URL(relativeUrl, window.location.href).href;
  };

  const normalizeMediaPath = (value) => {
    if (typeof value !== "string") return value;
    let path = value;
    if (path.startsWith("file:///")) {
      path = decodeURIComponent(path.slice("file:///".length));
      if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
    }
    // Imported project paths can contain a mix of Windows separators, which
    // should be normalized before passing them to convertFileSrc.
    if (/^[a-zA-Z]:[\\/]/.test(path)) return path.replaceAll("/", "\\");
    return path;
  };

  window.electron = {
    platform: navigator.userAgentData?.platform || navigator.platform || "windows",
    versions: { node: "", chrome: "WebView2", electron: "Tauri" },
    dialog: {
      showSaveDialog: (options) => invoke("show_save_dialog", { options }),
    },
    getDocumentsPath: () => invoke("get_documents_path"),
    showOpenDialog: (options) => invoke("show_open_dialog", { options }),
    getFileMetadata: (filePath) => invoke("get_file_metadata", { filePath }),
    getAppDataPath: () => invoke("get_app_data_path"),
    openPath: (targetPath) => invoke("open_path", { targetPath }),
    openSupportPage: () => invoke("open_support_page"),
    createFolder: (folderPath) => invoke("create_folder", { folderPath }),
    listFiles: (dirPath) => invoke("list_files", { dirPath }),
    readFile: (filePath) => invoke("read_file", { filePath }),
    writeFile: (filePath, content) => invoke("write_file", { filePath, content }),
    deleteFile: (filePath) => invoke("delete_file", { filePath }),
    deleteFolder: (folderPath) => invoke("delete_folder", { folderPath }),
    fileExists: (filePath) => invoke("file_exists", { filePath }),
  };

  window.electronAPI = {
    finishOnboarding: async () => {
      await invoke("finish_onboarding");
      await goTo("projects", "./vdot-proj-manager.html");
    },
    closeOnboarding: () => fireAndForget("window_close"),
    minimizeOnboarding: () => fireAndForget("window_minimize"),
    maximizeOnboarding: () => fireAndForget("window_toggle_maximize"),
  };

  /** The projects folder chosen in the settings, if any. */
  const customFolder = () => {
    try {
      return JSON.parse(localStorage.getItem("performance-settings"))?.state?.customProjectsPath || null;
    } catch {
      return null;
    }
  };

  window.projectAPI = {
    getRecentProjects: () => invoke("get_recent_projects", { customFolder: customFolder() }),
    createProject: async (projectData) => {
      await goTo(`editor`, `./index.html?createProject=${encodeURIComponent(projectData?.name || "Untitled")}`);
      return { success: true };
    },
    openProject: async (projectId) => {
      await goTo("editor", `./index.html?openProject=${encodeURIComponent(projectId)}`);
    },
    openProjectFile: async () => {
      const filePath = await invoke("project_open_file");
      if (filePath) {
        await goTo("editor", `./index.html?importProject=${encodeURIComponent(filePath)}`);
      }
      return filePath;
    },
    deleteProject: (projectId) =>
      invoke("delete_project", { projectId, customFolder: customFolder() }),
    closeProjectManager: () => fireAndForget("window_close"),
    minimizeProjectManager: () => fireAndForget("window_minimize"),
    maximizeProjectManager: () => fireAndForget("window_toggle_maximize"),
    focusProjectManager: () => window.focus(),
    saveProject: (projectData) => invoke("save_project", { projectData }),
    saveProjectWithFiles: (packageData) =>
      invoke("save_project_with_files", { packageData }),
    cancelSaveWithFiles: () => invoke("cancel_save_with_files"),
    onPackageProgress: (callback) => listenWithCleanup("package-progress", callback),
    getCurrentProject: async () => null,
    onProjectLoaded: (callback) => listen("project-loaded", callback),
    onProjectCreateNew: (callback) => listen("project-create-new", callback),
    onProjectLoadExisting: (callback) => listen("project-load-existing", callback),
  };

  window.mainWindowAPI = {
    close: () => fireAndForget("window_close"),
    minimize: () => fireAndForget("window_minimize"),
    maximize: () => fireAndForget("window_toggle_maximize"),
    backToProjects: () => goTo("projects", "./vdot-proj-manager.html").catch(console.error),
  };

  window.tempAPI = { getTempPath: () => invoke("get_temp_path") };
  window.fileAPI = {
    readAsDataURL: (filePath) => invoke("read_as_data_url", { filePath }),
    getMediaURL: (filePath) => tauri.core.convertFileSrc(normalizeMediaPath(filePath)),
  };
  window.gpuAPI = {
    getGPUInfo: () => invoke("get_gpu_info"),
    setPreference: (preference, options) => invoke("set_gpu_preference", { preference, ...options }),
    getPreference: () => invoke("get_gpu_preference"),
    openWindowsSettings: () => invoke("open_windows_graphics_settings"),
  };
  window.audioOutputAPI = {
    openSystemSettings: () => invoke("open_windows_sound_settings"),
  };
  window.renderAPI = {
    start: (settings) => invoke("start_render", { settings }),
    cancel: () => invoke("cancel_render"),
    onProgress: (callback) => listenWithCleanup("renderer-progress", callback),
    onComplete: (callback) => listenWithCleanup("renderer-complete", callback),
    onError: (callback) => listenWithCleanup("renderer-error", callback),
    onCancelled: (callback) => listenWithCleanup("renderer-cancelled", callback),
  };
  window.mediaAPI = {
    linkFiles: (paths) => invoke("link_media_files", { paths }),
    probe: (filePath) => invoke("probe_media", { filePath }),
    getAudioPeaks: (filePath, audioStream) =>
      invoke("get_audio_peaks", { filePath, audioStream }),
    getThumbnails: (filePath, quality) => invoke("get_thumbnails", { filePath, quality }),
    setRendererLimits: (maxThreads, maxMemoryMb) =>
      invoke("set_renderer_limits", { maxThreads, maxMemoryMb }),
    extractAudioStream: (filePath, audioStream) =>
      invoke("extract_audio_stream", { filePath, audioStream }),
    makeSmoothMotion: (request) => invoke("make_smooth_motion", { request }),
    stopSmoothMotion: () => invoke("stop_smooth_motion"),
  };
  window.appearanceAPI = {
    get: () => invoke("get_appearance"),
    set: async (settings) => {
      const saved = await invoke("set_appearance", { settings });
      window.dispatchEvent(new CustomEvent("vdot-appearance-changed", { detail: saved }));
      return saved;
    },
    onChange: (callback) => {
      window.addEventListener("vdot-appearance-changed", (event) => callback(event.detail));
    },
  };

  // Tauri knows the real paths of OS-dropped files; WebView2 File objects only
  // expose names. Attach those paths before React's drop handlers run.
  window.__VDOT_LAST_DROPPED_PATHS__ = null;
  window.__VDOT_WAIT_FOR_DROP_PATHS__ = (timeoutMs = 750) => {
    const queuedPaths = window.__VDOT_LAST_DROPPED_PATHS__;
    if (Array.isArray(queuedPaths) && queuedPaths.length) {
      window.__VDOT_LAST_DROPPED_PATHS__ = null;
      return Promise.resolve(queuedPaths);
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const finish = (paths) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("vdot-native-file-drop", onDrop);
        resolve(Array.isArray(paths) ? paths : null);
      };
      const onDrop = (event) => finish(event.detail?.paths);
      window.addEventListener("vdot-native-file-drop", onDrop, { once: true });
      timer = setTimeout(() => finish(null), timeoutMs);
    });
  };
  listen("tauri://drag-drop", (payload) => {
    const paths = Array.isArray(payload?.paths)
      ? payload.paths
      : null;
    window.__VDOT_LAST_DROPPED_PATHS__ = paths;
    window.dispatchEvent(new CustomEvent("vdot-native-file-drop", { detail: { paths } }));
  });
  document.addEventListener(
    "dragenter",
    (event) => {
      if (event.dataTransfer?.types.includes("Files")) {
        window.__VDOT_LAST_DROPPED_PATHS__ = null;
      }
    },
    true,
  );
  document.addEventListener(
    "drop",
    (event) => {
      const paths = window.__VDOT_LAST_DROPPED_PATHS__;
      const files = Array.from(event.dataTransfer?.files || []);
      if (!paths?.length || !files.length) return;
      let attachedEveryPath = true;
      files.forEach((file, index) => {
        if (paths[index]) {
          try {
            Object.defineProperty(file, "path", { configurable: true, value: paths[index] });
          } catch {
            attachedEveryPath = false;
          }
        }
      });
      if (attachedEveryPath) window.__VDOT_LAST_DROPPED_PATHS__ = null;
    },
    true,
  );

  // -webkit-app-region is ignored by WebView2. Mark existing drag
  // surfaces for Tauri while leaving buttons and other interactive controls alone.
  const markDragRegions = () => {
    for (const element of document.querySelectorAll("*")) {
      if (getComputedStyle(element).webkitAppRegion === "drag") {
        element.setAttribute("data-tauri-drag-region", "");
      }
    }
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", markDragRegions, { once: true });
  } else {
    markDragRegions();
  }
  new MutationObserver(markDragRegions).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    // Not "style": that changes with every frame while a video plays.
    attributeFilter: ["class"],
  });
})();
