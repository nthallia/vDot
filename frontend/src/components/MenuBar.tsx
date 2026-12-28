import { useState, useEffect, useRef, memo } from "react";
import { Coffee } from "lucide-react";
import ExportDialog from "./ExportDialog";
import SettingsDialog from "./SettingsDialog";
import ProjectSettingsDialog from "./ProjectSettingsDialog";
import PackageProgress, { PackageJob } from "./PackageProgress";
import ShortcutsDialog from "./ShortcutsDialog";
import WindowControls from "./WindowControls";
import { useAppStore } from "../stores/appStore";
import { useDialogStore } from "../stores/dialogStore";
import { ProjectManager } from "../services/ProjectManager";

type MenuItem = { label: string; keys?: string; run: () => void } | "line";

/** A thin line under the bar that runs through the project as it plays. */
const ProjectLine = memo(function ProjectLine() {
  const lineRef = useRef<HTMLElement>(null);
  useEffect(() => {
    let clips: unknown = null;
    let end = 0;
    const draw = (state: ReturnType<typeof useAppStore.getState>) => {
      if (state.clips !== clips) {
        clips = state.clips;
        end = state.clips.reduce((latest, clip) => Math.max(latest, clip.endTime), 0);
      }
      const position = end > 0 ? Math.min(1, state.playbackState.currentTime / end) : 0;
      if (lineRef.current) lineRef.current.style.transform = `translateX(${(position - 1) * 100}%)`;
    };
    draw(useAppStore.getState());
    return useAppStore.subscribe(draw);
  }, []);
  return (
    <div className="topbar__line" aria-hidden="true">
      <i ref={lineRef} />
    </div>
  );
});

export default function MenuBar() {
  const { showAlert, showConfirm } = useDialogStore();
  const [packageJob, setPackageJob] = useState<PackageJob | null>(null);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [showSettingsDialog, setShowSettingsDialog] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<"Saved" | "Not saved" | null>(null);
  const menusRef = useRef<HTMLElement>(null);
  const [showShortcutsDialog, setShowShortcutsDialog] = useState(false);
  const [showProjectSettingsDialog, setShowProjectSettingsDialog] = useState(false);
  const saveProject = useAppStore((state) => state.saveProject);
  const projectName = useAppStore((state) => state.projectName);
  const undo = useAppStore((state) => state.undo);
  const redo = useAppStore((state) => state.redo);

  const handleSave = async () => {
    const success = await saveProject();
    setSaveNote(success ? "Saved" : "Not saved");
  };

  const handleSaveWithFiles = async () => {
    useAppStore.getState().syncProjectState();
    const project = ProjectManager.getCurrentProject();
    if (!project) {
      showAlert("Create or open a project first.", { title: "No Project", variant: "warning" });
      return;
    }

    try {
      // @ts-ignore - electron is added by preload
      const result = await window.electron.dialog.showSaveDialog({
        title: "Save Project with Files",
        defaultPath: project.name.replace(/[<>:"/\\|?*]/g, "_"),
        properties: ["createDirectory"],
        buttonLabel: "Save Project Package",
      });

      if (result.canceled || !result.filePath) {
        return;
      }

      setPackageJob({ name: project.name, file: "", done: 0, total: 0 });
      const stopListening = await window.projectAPI.onPackageProgress((progress) =>
        setPackageJob((job) => job && { ...job, ...progress }),
      );
      let saved;
      try {
        saved = await window.projectAPI.saveProjectWithFiles({ destinationPath: result.filePath, project });
      } finally {
        stopListening();
        setPackageJob(null);
      }
      if (saved.cancelled) return;

      const isComplete = saved.missing.length === 0;
      const openFolder = await showConfirm(
        isComplete
          ? `The project and copies of all its files are in:\n\n${saved.folder}`
          : `The project was saved, but these files could not be found:\n\n${saved.missing.join("\n")}`,
        {
          title: isComplete ? "Saved" : "Saved without some files",
          variant: isComplete ? "success" : "warning",
          confirmLabel: "Open folder",
          cancelLabel: "Close",
        },
      );
      if (openFolder) await window.electron.openPath(saved.folder);
    } catch (error) {
      console.error("Could not save the project with its files:", error);
      showAlert(`The project could not be saved with its files:\n\n${error}`, { title: "Not saved", variant: "danger" });
    }
  };

  // Keyboard shortcut for save (Ctrl+S) and shortcuts dialog (?)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        handleSave();
      }
      // "?" opens keyboard shortcuts (only when not typing in an input)
      if (
        e.key === "?" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !(e.target instanceof HTMLInputElement) &&
        !(e.target instanceof HTMLTextAreaElement)
      ) {
        setShowShortcutsDialog((prev) => !prev);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [saveProject]);

  const closeWindow = () => {
    // @ts-ignore - mainWindowAPI is added by preload
    if (window.mainWindowAPI) {
      // @ts-ignore
      window.mainWindowAPI.close();
    }
  };

  const backToProjects = () => {
    // @ts-ignore - mainWindowAPI is added by preload
    if (window.mainWindowAPI) {
      // @ts-ignore
      window.mainWindowAPI.backToProjects();
    }
  };

  useEffect(() => {
    if (!saveNote) return;
    const timer = window.setTimeout(() => setSaveNote(null), 1800);
    return () => window.clearTimeout(timer);
  }, [saveNote]);

  // An open menu closes with a click anywhere else, or with Escape.
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!menusRef.current?.contains(event.target as Node)) setOpenMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const menus: { title: string; items: MenuItem[] }[] = [
    {
      title: "File",
      items: [
        { label: "All projects", run: backToProjects },
        // @ts-ignore - projectAPI is added by preload
        { label: "Open…", run: () => void window.projectAPI?.openProjectFile() },
        "line",
        { label: "Save", keys: "Ctrl S", run: handleSave },
        { label: "Save with all files…", run: handleSaveWithFiles },
        "line",
        { label: "Project settings", run: () => setShowProjectSettingsDialog(true) },
        { label: "Settings", run: () => setShowSettingsDialog(true) },
        "line",
        { label: "Exit", run: closeWindow },
      ],
    },
    {
      title: "Edit",
      items: [
        { label: "Undo", keys: "Ctrl Z", run: undo },
        { label: "Redo", keys: "Ctrl Y", run: redo },
      ],
    },
    {
      title: "Help",
      items: [{ label: "Keyboard shortcuts", keys: "?", run: () => setShowShortcutsDialog(true) }],
    },
  ];

  return (
    <>
      <div className="menubar topbar">
        <span className="wordmark" data-tauri-drag-region="">vDot</span>

        <nav className="topbar__menus" ref={menusRef}>
          {menus.map((menu) => (
            <div key={menu.title}>
              <button
                type="button"
                className={openMenu === menu.title ? "topbar__menu is-open" : "topbar__menu"}
                aria-haspopup="menu"
                aria-expanded={openMenu === menu.title}
                onClick={() => setOpenMenu(openMenu === menu.title ? null : menu.title)}
                onMouseEnter={() => openMenu && setOpenMenu(menu.title)}
              >
                {menu.title}
              </button>
              {openMenu === menu.title && (
                <div className="topbar__dropdown" role="menu">
                  {menu.items.map((item, index) =>
                    item === "line" ? (
                      <hr key={index} />
                    ) : (
                      <button
                        key={item.label}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenMenu(null);
                          item.run();
                        }}
                      >
                        {item.label}
                        {item.keys && <kbd>{item.keys}</kbd>}
                      </button>
                    ),
                  )}
                </div>
              )}
            </div>
          ))}
        </nav>

        {projectName && (
          <span className="topbar__project" title={projectName} data-tauri-drag-region="">
            {projectName}
          </span>
        )}

        <div className="topbar__actions">
          <button
            type="button"
            className="support-button"
            onClick={() => void window.electron.openSupportPage().catch(console.error)}
            title="Opens ko-fi.com/nathallia in your browser"
          >
            <Coffee size={14} aria-hidden="true" />
            Support on Ko-fi
          </button>
          <button type="button" className="topbar__save" onClick={handleSave} title="Save the project (Ctrl+S)">
            <span aria-live="polite">{saveNote ?? "Save"}</span>
          </button>
          <button
            type="button"
            className="topbar__render"
            onClick={() => setShowExportDialog(true)}
            title="Turn the project into a video file"
          >
            Render
          </button>
        </div>
        <WindowControls />
        <ProjectLine />
      </div>

      {packageJob && (
        <PackageProgress
          job={packageJob}
          onCancel={() => {
            setPackageJob({ ...packageJob, cancelling: true });
            void window.projectAPI.cancelSaveWithFiles();
          }}
        />
      )}

      <ExportDialog
        isOpen={showExportDialog}
        onClose={() => setShowExportDialog(false)}
      />

      <SettingsDialog
        isOpen={showSettingsDialog}
        onClose={() => setShowSettingsDialog(false)}
      />

      <ShortcutsDialog
        isOpen={showShortcutsDialog}
        onClose={() => setShowShortcutsDialog(false)}
      />
      <ProjectSettingsDialog
        isOpen={showProjectSettingsDialog}
        onClose={() => setShowProjectSettingsDialog(false)}
      />
    </>
  );
}
