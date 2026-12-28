import { create } from "zustand";
import { persist } from "zustand/middleware";

interface PerformanceSettings {
  // CPU Settings
  maxThreads: number; // Maximum CPU threads to use (0 = auto)

  // Memory Settings
  maxMemoryMB: number; // Maximum memory in MB (0 = unlimited)

  // Preview Settings
  maxPreviewResolution: number; // Max preview height (e.g., 720)

  // Performance Settings
  hardwareAcceleration: boolean;
  useGPU: boolean;
  selectedGPU: string; // GPU ID to prefer ('auto' for automatic selection)

  // Timeline Settings
  thumbnailQuality: "low" | "medium" | "high";
  maxVisibleClips: number; // Virtual scrolling threshold

  // Appearance Settings
  theme: "dark" | "light";
  colorblindMode: "none" | "protanopia" | "deuteranopia" | "tritanopia";
  layout: "rounded" | "sharp" | "compact";
  uiScale: number; // UI scale factor (0.75, 1, 1.25, 1.5)

  // Audio Settings
  audioOutputDeviceId: string; // Audio output device ID (empty = system default)

  // Storage Settings
  customProjectsPath: string; // Custom projects folder path (empty = default Documents/vDot/Projects)
}

interface SettingsState extends PerformanceSettings {
  // Actions
  updateSettings: (settings: Partial<PerformanceSettings>) => void;
  resetToDefaults: () => void;
}

// Default settings optimized for performance
export const defaultSettings: PerformanceSettings = {
  maxThreads: 0, // Auto-detect
  maxMemoryMB: 0, // Unlimited
  maxPreviewResolution: 720, // 720p preview max
  hardwareAcceleration: true,
  useGPU: true,
  selectedGPU: "auto", // Auto-select best GPU
  thumbnailQuality: "low", // Fast thumbnail generation
  maxVisibleClips: 100, // Virtual scrolling threshold
  theme: "dark", // Default dark theme
  colorblindMode: "none", // No colorblind filter
  layout: "rounded", // Default rounded layout
  uiScale: 1, // Default 100% scale
  audioOutputDeviceId: "", // System default audio output
  customProjectsPath: "", // Default Documents/vDot/Projects
};

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      ...defaultSettings,

      updateSettings: (settings) =>
        set((state) => ({
          ...state,
          ...settings,
        })),

      resetToDefaults: () => set(defaultSettings),
    }),
    {
      name: "performance-settings",
    },
  ),
);
