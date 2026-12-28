import { Clip, MediaFile } from "../types";
import { useAppStore } from "../stores/appStore";
import { useSettingsStore } from "../stores/settingsStore";
import { fileNameOf, folderOf, isSamePath, toFileUrl } from "./mediaLinks";

export interface ProjectData {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  version: string;

  // Timeline data
  clips: Clip[];
  mediaFiles: MediaFile[];

  // Timeline settings
  duration: number;
  inMarker: number | null;
  outMarker: number | null;

  // Audio settings
  globalVolume: number;
  audioTrackVolumes?: Record<number, number>;
  // Legacy (backward compat)
  audioTrack1Volume?: number;
  audioTrack2Volume?: number;
  audioTrack3Volume?: number;

  // Dynamic tracks
  videoTracks?: number[];
  audioTracks?: number[];

  // Metadata
  resolution: {
    width: number;
    height: number;
  };
  frameRate: number;
  showResolutionGuides?: boolean;
}

export interface ProjectMetadata {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  thumbnail?: string;
  clipCount: number;
  duration: number;
}

class ProjectManagerService {
  private projectsFolder: string = "";
  private currentProject: ProjectData | null = null;
  private autoSaveTimer: ReturnType<typeof setInterval> | null = null;
  private initializationPromise: Promise<void>;
  private instanceId: string;

  /** Always searched, also when another folder is chosen in the settings. */
  private standardFolder: string = "";
  /** The folders of the projects opened so far, by project id. */
  private openedFrom = new Map<string, string>();

  constructor() {
    this.instanceId = `PM-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    this.initializationPromise = this.initializeProjectsFolder();
  }

  /**
   * Initialize the vDot projects folder
   */
  private async initializeProjectsFolder(): Promise<void> {
    try {
      const documentsPath = await window.electron.getDocumentsPath();
      this.standardFolder = `${documentsPath}/vDot/Projects`;
      this.projectsFolder = this.standardFolder;

      const customPath = useSettingsStore.getState().customProjectsPath;
      if (customPath) {
        try {
          await window.electron.createFolder(customPath);
          this.projectsFolder = customPath;
        } catch (error) {
          // Such as on a drive that is not connected.
          console.warn("The chosen projects folder is not available:", customPath, error);
        }
      }
      await window.electron.createFolder(this.standardFolder);

    } catch (error) {
      console.error("Failed to initialize projects folder:", error);
      throw error;
    }
  }

  /**
   * Re-initialize with a new projects folder path (called when settings change)
   */
  async reinitializeProjectsFolder(): Promise<void> {
    this.initializationPromise = this.initializeProjectsFolder();
    await this.initializationPromise;
  }

  /**
   * Ensure the project manager is fully initialized
   */
  private async ensureInitialized(): Promise<void> {
    await this.initializationPromise;
  }

  /**
   * Get the projects folder path
   */
  getProjectsFolder(): string {
    return this.projectsFolder;
  }

  /**
   * Get the current project's folder path
   */
  getCurrentProjectFolder(): string | null {
    if (!this.currentProject) {
      return null;
    }
    return this.folderOfProject(this.currentProject);
  }

  /** Where a project is saved: the folder it was opened from, or a new one in the projects folder. */
  private folderOfProject(project: ProjectData): string {
    return (
      this.openedFrom.get(project.id) ??
      `${this.projectsFolder}/${project.name.replace(/[<>:"/\\|?*]/g, "_")}`
    );
  }

  /**
   * List all available projects
   */
  async listProjects(): Promise<ProjectMetadata[]> {
    await this.ensureInitialized();

    try {
      const folders = await window.electron.listFiles(this.projectsFolder);
      const projects: ProjectMetadata[] = [];

      for (const folder of folders) {
        // Each project is in its own folder
        const projectFilePath = `${this.projectsFolder}/${folder}/project.vdot`;
        const fileExists = await window.electron.fileExists(projectFilePath);

        if (fileExists) {
          const projectData = await this.loadProjectFromFile(projectFilePath);

          if (projectData) {
            projects.push({
              id: projectData.id,
              name: projectData.name,
              createdAt: projectData.createdAt,
              updatedAt: projectData.updatedAt,
              clipCount: projectData.clips.length,
              duration: projectData.duration,
            });
          }
        }
      }

      // Sort by last updated (newest first)
      projects.sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );

      return projects;
    } catch (error) {
      console.error("Failed to list projects:", error);
      return [];
    }
  }

  /** A name that no other project has, since the name decides the folder. */
  private async freeName(name: string): Promise<string> {
    for (let number = 1; ; number++) {
      const candidate = number === 1 ? name : `${name} (${number})`;
      const folder = candidate.replace(/[<>:"/\\|?*]/g, "_");
      if (!(await window.electron.fileExists(`${this.projectsFolder}/${folder}/project.vdot`))) {
        return candidate;
      }
    }
  }

  /**
   * Create a new project
   */
  async createProject(name: string): Promise<ProjectData> {
    await this.ensureInitialized();

    // Clear previous project data from store
    useAppStore.getState().clearProjectData();
    name = await this.freeName(name);

    // Sanitize project name for folder name (remove invalid characters)
    const sanitizedName = name.replace(/[<>:"/\\|?*]/g, "_");
    const projectFolderPath = `${this.projectsFolder}/${sanitizedName}`;

    const project: ProjectData = {
      id: `project-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      name,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      version: "1.0.0",

      clips: [],
      mediaFiles: [],

      duration: 120,
      inMarker: null,
      outMarker: null,

      globalVolume: 1.0,
      audioTrack1Volume: 1.0,
      audioTrack2Volume: 1.0,
      audioTrack3Volume: 1.0,

      resolution: {
        width: 1920,
        height: 1080,
      },
      frameRate: 30,
    };

    // Create project folder
    await window.electron.createFolder(projectFolderPath);

    // Save project file inside the folder
    await this.saveProject(project);
    this.currentProject = project;

    return project;
  }

  /**
   * Load a project by ID
   */
  async loadProject(projectId: string): Promise<ProjectData | null> {
    try {
      // The manager initializes its projects folder asynchronously. Project
      // open can arrive from the route before initialization completes, so
      // wait before scanning to avoid searching the empty path.
      await this.ensureInitialized();

      for (const root of new Set([this.projectsFolder, this.standardFolder])) {
        for (const folder of await window.electron.listFiles(root)) {
          const projectFilePath = `${root}/${folder}/project.vdot`;
          if (!(await window.electron.fileExists(projectFilePath))) continue;

          const projectData = await this.loadProjectFromFile(projectFilePath);
          if (projectData && projectData.id === projectId) {
            this.currentProject = projectData;
            this.openedFrom.set(projectId, `${root}/${folder}`);

            return projectData;
          }
        }
      }

      console.error("Project not found:", projectId);
      return null;
    } catch (error) {
      console.error("Failed to load project:", error);
      return null;
    }
  }

  /**
   * Load project from file path
   */
  private async loadProjectFromFile(
    filePath: string,
  ): Promise<ProjectData | null> {
    try {
      const content = await window.electron.readFile(filePath);
      const project: ProjectData = JSON.parse(content);
      return project;
    } catch (error) {
      console.error("Failed to load project from file:", filePath, error);
      return null;
    }
  }

  /**
   * Save the current project
   */
  async saveProject(project?: ProjectData): Promise<void> {
    await this.ensureInitialized();

    const projectToSave = project || this.currentProject;

    if (!projectToSave) {
      console.warn("No project to save");
      return;
    }

    try {
      // Update timestamp
      projectToSave.updatedAt = new Date().toISOString();

      const projectFolderPath = this.folderOfProject(projectToSave);
      const projectFilePath = `${projectFolderPath}/project.vdot`;

      // Ensure folder exists
      await window.electron.createFolder(projectFolderPath);

      // Save project file
      const content = JSON.stringify(projectToSave, null, 2);
      await window.electron.writeFile(projectFilePath, content);

    } catch (error) {
      console.error("Failed to save project:", error);
      throw error;
    }
  }

  /**
   * Update current project data
   */
  updateCurrentProject(updates: Partial<ProjectData>): void {
    if (!this.currentProject) {
      console.warn("No current project to update");
      return;
    }

    this.currentProject = {
      ...this.currentProject,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * Get current project
   */
  getCurrentProject(): ProjectData | null {
    return this.currentProject;
  }

  /**
   * Delete a project
   */
  async deleteProject(projectId: string): Promise<void> {
    try {
      // Find and load the project to get its name
      const project = await this.loadProject(projectId);

      if (!project) {
        throw new Error("Project not found");
      }

      const projectFolderPath = this.folderOfProject(project);

      // Delete the entire project folder
      await window.electron.deleteFolder(projectFolderPath);

      if (this.currentProject?.id === projectId) {
        this.currentProject = null;
      }

    } catch (error) {
      console.error("Failed to delete project:", error);
      throw error;
    }
  }

  /**
   * Rename a project
   */
  async renameProject(projectId: string, newName: string): Promise<void> {
    const project = await this.loadProject(projectId);

    if (!project) {
      throw new Error("Project not found");
    }

    project.name = newName;
    await this.saveProject(project);

  }

  /**
   * Enable auto-save (saves every 30 seconds)
   */
  enableAutoSave(): void {
    if (this.autoSaveTimer) {
      clearInterval(this.autoSaveTimer);
    }

    this.autoSaveTimer = setInterval(() => {
      if (this.currentProject) {
        this.saveProject().catch((err) => {
          console.error("Auto-save failed:", err);
        });
      }
    }, 30000); // 30 seconds

  }

  /**
   * Disable auto-save
   */
  disableAutoSave(): void {
    if (this.autoSaveTimer) {
      clearInterval(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
  }

  /**
   * Export project to a different location
   */
  async exportProject(
    projectId: string,
    destinationPath: string,
  ): Promise<void> {
    const project = await this.loadProject(projectId);

    if (!project) {
      throw new Error("Project not found");
    }

    const content = JSON.stringify(project, null, 2);
    await window.electron.writeFile(destinationPath, content);

  }

  /**
   * Open a project file. A project of this app is opened itself; any other becomes a new project
   * that uses the media where it is, such as in the folder of a project saved with its files.
   */
  async importProject(filePath: string): Promise<ProjectData> {
    await this.ensureInitialized();
    try {
      const { timeline, ...project } = JSON.parse(await window.electron.readFile(filePath));
      const folder = folderOf(filePath);
      if (fileNameOf(filePath) === "project.vdot" && [this.projectsFolder, this.standardFolder].some((root) => isSamePath(folderOf(folder), root))) {
        return project;
      }

      // Older packages kept the clips with the copied paths in "timeline".
      project.clips = await this.resolveMedia(timeline?.clips ?? project.clips ?? [], folder);
      project.mediaFiles = await this.resolveMedia(project.mediaFiles ?? [], folder);

      project.id = `project-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      project.name = await this.freeName(project.name || "Untitled");
      project.createdAt = new Date().toISOString();
      project.updatedAt = new Date().toISOString();

      await this.saveProject(project);

      return project;
    } catch (error) {
      console.error("Failed to import project:", error);
      throw error;
    }
  }

  /** Turns paths like "media/video.mp4" into full ones, based on the folder of the project file. */
  private async resolveMedia<T extends MediaFile | Clip>(items: T[], folder: string): Promise<T[]> {
    return Promise.all(
      items.map(async (item) => {
        const relative = [item._filePath, "filePath" in item ? item.filePath : item.path].find(
          (path) => path && !/^([a-z][a-z0-9+.-]*:|[\\/])/i.test(path),
        );
        if (!relative) return item;
        const separator = folder.includes("\\") ? "\\" : "/";
        const path = `${folder}${separator}${relative.replace(/[\\/]/g, separator)}`;
        // Packages of older versions also know the original file; use it when the copy is gone.
        const isOlder = item._filePath && item._filePath !== relative;
        if (isOlder && !(await window.electron.fileExists(path))) return item;
        const url = toFileUrl(path);
        return "filePath" in item
          ? { ...item, _filePath: path, filePath: url }
          : { ...item, _filePath: path, path: url };
      }),
    );
  }
}

// Export singleton instance
export const ProjectManager = new ProjectManagerService();
