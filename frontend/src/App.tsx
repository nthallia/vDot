import { useEffect, useState, useRef } from "react";
import { getVideoEngine } from "./services/VideoEngineService";
import { ProjectManager } from "./services/ProjectManager";
import { useAppStore } from "./stores/appStore";
import { FRAME_RATE } from "./utils/timecode";
import { useSettingsStore } from "./stores/settingsStore";
import MenuBar from "./components/MenuBar";
import PreviewPanel from "./components/PreviewPanel";
import Timeline from "./components/Timeline";
import MediaLibrary from "./components/MediaLibrary";
import Splitter from "./components/Splitter";
import Inspector from "./components/Inspector";
import StatusBar from "./components/StatusBar";
import Toolbar from "./components/Toolbar";
import LoadingScreen from "./components/LoadingScreen";
import AppDialog from "./components/AppDialog";

const MIN_PANEL_WIDTH = 250;
const DEFAULT_LEFT_WIDTH = 280;
// Narrower than this, a property's label, slider and value no longer fit on one line.
const MIN_INSPECTOR_WIDTH = 300;
const DEFAULT_INSPECTOR_WIDTH = 340;
const DEFAULT_PREVIEW_HEIGHT = 50;

function App() {
  const setConnected = useAppStore((state) => state.setConnected);
  const isLoading = useAppStore((state) => state.isLoading);
  const { filesLoaded, totalFiles } = useAppStore(
    (state) => state.loadingProgress,
  );
  const setPlaybackState = useAppStore((state) => state.setPlaybackState);
  const initializeProjectManager = useAppStore(
    (state) => state.initializeProjectManager,
  );
  const selectedClipId = useAppStore((state) => state.selectedClipId);
  const removeClip = useAppStore((state) => state.removeClip);
  const setInMarker = useAppStore((state) => state.setInMarker);
  const setOutMarker = useAppStore((state) => state.setOutMarker);
  const undo = useAppStore((state) => state.undo);
  const redo = useAppStore((state) => state.redo);
  const hasClips = useAppStore((state) => state.clips.length > 0);
  const currentProject = useAppStore((state) => state.currentProject);
  const theme = useSettingsStore((state) => state.theme);
  const layout = useSettingsStore((state) => state.layout);
  const uiScale = useSettingsStore((state) => state.uiScale);
  const colorblindMode = useSettingsStore((state) => state.colorblindMode);
  const updateSettings = useSettingsStore((state) => state.updateSettings);

  // Panel sizes with localStorage persistence
  const [leftPanelWidth, setLeftPanelWidth] = useState(() => {
    const saved = localStorage.getItem("leftPanelWidth");
    return saved ? Math.max(MIN_PANEL_WIDTH, parseInt(saved)) : DEFAULT_LEFT_WIDTH;
  });
  const [rightPanelWidth, setRightPanelWidth] = useState(() => {
    const saved = localStorage.getItem("rightPanelWidth");
    return saved ? Math.max(MIN_INSPECTOR_WIDTH, parseInt(saved)) : DEFAULT_INSPECTOR_WIDTH;
  });
  const [previewHeight, setPreviewHeight] = useState(() => {
    const saved = localStorage.getItem("previewHeight");
    return saved ? parseFloat(saved) : 50;
  });
  const [timelineHeight, _setTimelineHeight] = useState(() => {
    const saved = localStorage.getItem("timelineHeight");
    return saved ? parseInt(saved) : 350;
  });

  const workspaceRef = useRef<HTMLDivElement>(null);

  // Save panel sizes to localStorage
  useEffect(() => {
    localStorage.setItem("leftPanelWidth", leftPanelWidth.toString());
  }, [leftPanelWidth]);

  useEffect(() => {
    localStorage.setItem("rightPanelWidth", rightPanelWidth.toString());
  }, [rightPanelWidth]);

  useEffect(() => {
    localStorage.setItem("previewHeight", previewHeight.toString());
  }, [previewHeight]);

  useEffect(() => {
    localStorage.setItem("timelineHeight", timelineHeight.toString());
  }, [timelineHeight]);

  // Sync settings from main process on startup
  useEffect(() => {
    const loadAppearance = async () => {
      try {
        // Try to load from IPC (shared settings file)
        if ((window as any).appearanceAPI) {
          const appearance = await (window as any).appearanceAPI.get();
          const updates: {
            theme?: "dark" | "light";
            layout?: "rounded" | "sharp" | "compact";
          } = {};

          if (appearance.theme && appearance.theme !== theme) {
            updates.theme = appearance.theme;
          }
          if (appearance.layout && appearance.layout !== layout) {
            updates.layout = appearance.layout;
          }

          if (Object.keys(updates).length > 0) {
            updateSettings(updates);
          }
        }
      } catch (err) {
        console.error("Failed to load appearance from IPC:", err);
      }
    };

    loadAppearance();

    // Listen for appearance changes from other windows
    if ((window as any).appearanceAPI) {
      (window as any).appearanceAPI.onChange(
        (settings: { theme?: string; layout?: string }) => {
          const updates: {
            theme?: "dark" | "light";
            layout?: "rounded" | "sharp" | "compact";
          } = {};

          if (settings.theme && settings.theme !== theme) {
            updates.theme = settings.theme as any;
          }
          if (settings.layout && settings.layout !== layout) {
            updates.layout = settings.layout as any;
          }

          if (Object.keys(updates).length > 0) {
            updateSettings(updates);
          }
        },
      );
    }
  }, []);

  // Apply theme and layout to body element with fade transition
  useEffect(() => {
    document.body.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    document.body.setAttribute("data-layout", layout);
  }, [layout]);

  // Apply colorblind mode
  useEffect(() => {
    if (colorblindMode && colorblindMode !== "none") {
      document.body.setAttribute("data-colorblind", colorblindMode);
    } else {
      document.body.removeAttribute("data-colorblind");
    }
  }, [colorblindMode]);

  // Apply UI scale to root element
  useEffect(() => {
    document.documentElement.style.setProperty(
      "--ui-scale",
      uiScale.toString(),
    );
    const appContainer = document.getElementById("app-container");
    if (appContainer) {
      appContainer.style.transform = `scale(${uiScale})`;
      appContainer.style.transformOrigin = "top left";
      appContainer.style.width = `${100 / uiScale}%`;
      appContainer.style.height = `${100 / uiScale}%`;
    }
  }, [uiScale]);

  // Initialize ProjectManager on mount
  useEffect(() => {
    initializeProjectManager();
  }, [initializeProjectManager]);

  // Loading guard to prevent concurrent project loads
  const isLoadingProjectRef = useRef(false);

  // Listen for new project creation from Project Manager window
  useEffect(() => {
    // @ts-ignore - projectAPI is added by preload
    if (window.projectAPI) {
      // Listen for project creation request
      const handleCreateNew = async (projectName: string) => {
        try {
          const project = await ProjectManager.createProject(projectName);
          await useAppStore.getState().loadProjectData(project);
        } catch (error) {
          console.error("Failed to create new project:", error);
        }
      };

      // Listen for existing project load request
      const handleLoadExisting = async (projectId: string) => {
        // Prevent concurrent/duplicate loads (React StrictMode, duplicate IPC listeners)
        if (isLoadingProjectRef.current) return;
        isLoadingProjectRef.current = true;
        try {
          useAppStore.getState().clearProjectData();
          const projectData = await ProjectManager.loadProject(projectId);

          if (projectData) {
            await useAppStore.getState().loadProjectData(projectData);
          } else {
            console.error("Failed to load project - project not found");
          }
        } catch (error) {
          console.error("Failed to load existing project:", error);
        } finally {
          isLoadingProjectRef.current = false;
        }
      };

      // @ts-ignore - removeAllListeners called internally to prevent duplicates
      window.projectAPI.onProjectCreateNew(handleCreateNew);
      // @ts-ignore
      window.projectAPI.onProjectLoadExisting(handleLoadExisting);

      // Tauri uses a single WebView window. The project manager navigates here
      // with the requested action in the URL so React cannot miss an early event.
      const route = new URLSearchParams(window.location.search);
      const createName = route.get("createProject");
      const openId = route.get("openProject");
      const importPath = route.get("importProject");
      if (createName || openId || importPath) {
        window.history.replaceState({}, "", window.location.pathname);
        void (async () => {
          try {
            if (createName) {
              await handleCreateNew(createName);
            } else if (openId) {
              await handleLoadExisting(openId);
            } else if (importPath) {
              const imported = await ProjectManager.importProject(importPath);
              const project = await ProjectManager.loadProject(imported.id);
              if (project) await useAppStore.getState().loadProjectData(project);
            }
          } catch (error) {
            console.error("Failed to open requested project:", error);
          }
        })();
      }
    }

    return () => {
    };
  }, []);

  useEffect(() => {
    const videoEngine = getVideoEngine();

    // Setup event listeners
    videoEngine.on("connected", () => {
      setConnected(true);
    });

    videoEngine.on("disconnected", () => {
      setConnected(false);
    });

    videoEngine.on("playbackState", (payload) => {
      if (typeof payload === "string") {
        setPlaybackState({ isPlaying: payload === "playing" });
      } else {
        setPlaybackState(payload);
      }
    });

    // Note: Backend connection errors are suppressed - editor works standalone
    videoEngine.on("maxReconnectAttemptsReached", () => {
      // Backend not available - this is fine, editor works without it
    });

    if (videoEngine.isConnected()) {
      setConnected(true);
    }

    // Cleanup
    return () => {
      videoEngine.disconnect();
    };
  }, [setConnected, setPlaybackState]);

  // Exports and the work in the background keep to these limits.
  const maxThreads = useSettingsStore((state) => state.maxThreads);
  const maxMemoryMB = useSettingsStore((state) => state.maxMemoryMB);
  useEffect(() => {
    window.mediaAPI?.setRendererLimits(maxThreads, maxMemoryMB).catch((error) => {
      console.error("Could not set the limits of the renderer:", error);
    });
  }, [maxThreads, maxMemoryMB]);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't trigger shortcuts if user is typing in an input/textarea
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") {
        return;
      }

      // Ctrl+Z for Undo
      if (e.ctrlKey && e.key === "z") {
        e.preventDefault();
        undo();
      }

      // Ctrl+Y for Redo
      if (e.ctrlKey && e.key === "y") {
        e.preventDefault();
        redo();
      }

      // Delete key - delete selected clip
      if (e.key === "Delete" && selectedClipId) {
        e.preventDefault();
        removeClip(selectedClipId);
      }

      // Arrows step by one frame, Home and End jump. Focused controls keep these keys.
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && !target.closest("select, [role='separator']")) {
        e.preventDefault();
        const { playbackState, clips } = useAppStore.getState();
        const end = clips.reduce((latest, clip) => Math.max(latest, clip.endTime), 0);
        const step = e.key === "ArrowLeft" ? -1 : 1;
        const time =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? end
              : (Math.round(playbackState.currentTime * FRAME_RATE) + step) / FRAME_RATE;
        setPlaybackState({ currentTime: Math.max(0, Math.min(end, time)), isPlaying: false });
      }

      // "1" key - set IN marker (read currentTime from store to avoid stale closure)
      if (e.key === "1") {
        e.preventDefault();
        const currentTime = useAppStore.getState().playbackState.currentTime;
        setInMarker(currentTime);
      }

      // "2" key - set OUT marker (read currentTime from store to avoid stale closure)
      if (e.key === "2") {
        e.preventDefault();
        const currentTime = useAppStore.getState().playbackState.currentTime;
        setOutMarker(currentTime);
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    selectedClipId,
    removeClip,
    setInMarker,
    setOutMarker,
    undo,
    redo,
    setPlaybackState,
  ]);

  // Handle left panel resize
  const handleLeftResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = leftPanelWidth;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const delta = (moveEvent.clientX - startX) / uiScale;
      const newWidth = Math.max(MIN_PANEL_WIDTH, Math.min(600, startWidth + delta));
      setLeftPanelWidth(newWidth);
    };

    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  // Handle right panel resize
  const handleRightResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = rightPanelWidth;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const delta = (startX - moveEvent.clientX) / uiScale;
      const newWidth = Math.max(MIN_INSPECTOR_WIDTH, Math.min(600, startWidth + delta));
      setRightPanelWidth(newWidth);
    };

    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  // Handle preview/timeline resize
  const _handlePreviewResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const workspace = workspaceRef.current;
    if (!workspace) return;

    const startY = e.clientY;
    const workspaceRect = workspace.getBoundingClientRect();
    const startHeight = previewHeight;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const deltaY = (moveEvent.clientY - startY) / uiScale;
      const workspaceHeight = workspaceRect.height;
      const deltaPercent = (deltaY / workspaceHeight) * 100;
      const newHeight = Math.max(30, Math.min(80, startHeight + deltaPercent));
      setPreviewHeight(newHeight);
    };

    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  return (
    <div
      id="app-container"
      style={{ height: "100vh", display: "flex", flexDirection: "column" }}
    >
      {/* Loading screen - shown until backend connects */}
      <LoadingScreen
        isVisible={isLoading}
        filesLoaded={filesLoaded}
        totalFiles={totalFiles}
      />

      <MenuBar />

      {/* Main Content Area */}
      <main
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        {/* Top Section - Media Library, Preview, Inspector */}
        <div
          ref={workspaceRef}
          className="editor-panels"
          style={{
            gridTemplateColumns:
              hasClips
                ? `${leftPanelWidth}px var(--gutter) minmax(0, 1fr) var(--gutter) ${rightPanelWidth}px`
                : "1fr",
            height: `${previewHeight}%`,
          }}
        >
          {/* Left Panel - Media Library */}
          <div
            style={{
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              height: "100%",
              maxHeight: "100%",
              overflow: "hidden",
            }}
          >
            <MediaLibrary />
          </div>

          {/* Only show Preview and Inspector panels when there are clips on the timeline */}
          {hasClips && (
            <>
              <Splitter
                direction="column"
                onMouseDown={handleLeftResize}
                onReset={() => setLeftPanelWidth(DEFAULT_LEFT_WIDTH)}
              />

              {/* Center Panel - Preview */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  minWidth: 0,
                  minHeight: 0,
                  height: "100%",
                  position: "relative",
                }}
              >
                <PreviewPanel />
              </div>

              <Splitter
                direction="column"
                onMouseDown={handleRightResize}
                onReset={() => setRightPanelWidth(DEFAULT_INSPECTOR_WIDTH)}
              />

              {/* Right Panel - Inspector */}
              <div
                style={{
                  minWidth: 0,
                  display: "flex",
                  flexDirection: "column",
                  height: "100%",
                  maxHeight: "100%",
                  overflow: "hidden",
                }}
              >
                <Inspector />
              </div>
            </>
          )}
        </div>

        {/* Horizontal Resize Handle between top section and timeline */}
        <Splitter
          direction="row"
          onReset={() => setPreviewHeight(DEFAULT_PREVIEW_HEIGHT)}
          onMouseDown={(e) => {
            e.preventDefault();
            const startY = e.clientY;
            const startHeight = previewHeight;
            const windowHeight = window.innerHeight;

            const handleMouseMove = (moveEvent: MouseEvent) => {
              const deltaY = (moveEvent.clientY - startY) / uiScale;
              const deltaPercent = (deltaY / windowHeight) * 100;
              const newHeight = Math.max(
                30,
                Math.min(80, startHeight + deltaPercent),
              );
              setPreviewHeight(newHeight);
            };

            const handleMouseUp = () => {
              document.removeEventListener("mousemove", handleMouseMove);
              document.removeEventListener("mouseup", handleMouseUp);
            };

            document.addEventListener("mousemove", handleMouseMove);
            document.addEventListener("mouseup", handleMouseUp);
          }}
        />

        {/* Bottom Section - Toolbar and Timeline */}
        <div
          className="timeline-dock"
        >
          <div className="timeline-dock__toolbar">
            <Toolbar />
          </div>

          <div className="timeline-dock__body">
            <Timeline />
          </div>
        </div>
      </main>

      <StatusBar />
      <AppDialog />
    </div>
  );
}

export default App;
