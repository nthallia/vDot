import { useState, useEffect, useMemo, useRef } from "react";
import { defaultSettings, useSettingsStore } from "../stores/settingsStore";

interface GPU {
  id: string;
  vendorId: number;
  deviceId: number;
  name: string;
  vendor: string;
  memoryMB: number;
  isIntegrated: boolean;
}

interface GPUInfo {
  gpus: GPU[];
  /** What the running app uses; a change counts from the next start. */
  startedWith: { gpuId: string; hardwareAcceleration: boolean };
}

/** The card that draws this window, as the web view reports it. */
function activeGpuOf(gpus: GPU[]) {
  const gl = document.createElement("canvas").getContext("webgl");
  const details = gl?.getExtension("WEBGL_debug_renderer_info");
  if (!gl || !details) return null;
  const renderer = String(gl.getParameter(details.UNMASKED_RENDERER_WEBGL));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  // For example "ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001900) Direct3D11 …)".
  const deviceId = parseInt(/\(0x([0-9a-f]+)\)/i.exec(renderer)?.[1] ?? "", 16);
  const active =
    gpus.find((gpu) => gpu.deviceId === deviceId) ?? gpus.find((gpu) => renderer.includes(gpu.name));
  return active?.id ?? null;
}

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

const SECTIONS = [
  ["appearance", "Appearance"],
  ["hardware", "Graphics"],
  ["performance", "Performance"],
  ["audio", "Sound"],
  ["storage", "Storage"],
] as const;
type Section = (typeof SECTIONS)[number][0];

/** The colors of theme.css, because both themes are shown at once. */
const THEMES = [
  {
    value: "dark",
    label: "Dark",
    colors: { back: "#1E1A18", panel: "#2A2320", video: "#986b53", sound: "#35566c", accent: "#D4875A" },
  },
  {
    value: "light",
    label: "Light",
    colors: { back: "#D6C6BB", panel: "#E7DBD3", video: "#C99F83", sound: "#A3BCCD", accent: "#A85A2C" },
  },
] as const;

/** Accent, done, warning and danger for every kind of color vision. */
const PALETTES = {
  none: ["#d4875a", "#7dba7d", "#e0b45a", "#d45a5a"],
  protanopia: ["#4a90d9", "#d4a017", "#e6a800", "#0072b2"],
  deuteranopia: ["#648fff", "#dc267f", "#ffb000", "#fe6100"],
  tritanopia: ["#d55e00", "#009e73", "#f0e442", "#cc79a7"],
};

function Row({
  title,
  hint,
  stacked,
  children,
}: {
  title: string;
  hint?: React.ReactNode;
  stacked?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={stacked ? "prefs__row is-stacked" : "prefs__row"}>
      <div className="prefs__text">
        {title}
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

function Range(props: {
  label: string;
  max: number;
  step?: number;
  value: number;
  text: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="prefs__range">
      <input
        type="range"
        className="property-slider"
        aria-label={props.label}
        aria-valuetext={props.text}
        min={0}
        max={props.max}
        step={props.step}
        value={props.value}
        style={{ "--fill-from": "0%", "--fill-to": `${(props.value / props.max) * 100}%` } as React.CSSProperties}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
      <output>{props.text}</output>
    </div>
  );
}

function Choice<T extends string | number>(props: {
  label: string;
  value: T;
  options: [T, string][];
  onChange: (value: T) => void;
}) {
  return (
    <div className="prefs__choice" role="radiogroup" aria-label={props.label}>
      {props.options.map(([value, text]) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={value === props.value}
          onClick={() => props.onChange(value)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function Switch(props: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <input
      type="checkbox"
      role="switch"
      className="switch"
      aria-label={props.label}
      checked={props.checked}
      onChange={(e) => props.onChange(e.target.checked)}
    />
  );
}

export default function SettingsDialog({
  isOpen,
  onClose,
}: SettingsDialogProps) {
  const settings = useSettingsStore();
  const [localSettings, setLocalSettings] = useState(settings);
  const sheetRef = useRef<HTMLDivElement>(null);
  const [gpuInfo, setGPUInfo] = useState<GPUInfo | null>(null);
  const [loadingGPU, setLoadingGPU] = useState(false);
  const [gpuError, setGpuError] = useState("");
  const activeGpuId = useMemo(() => (gpuInfo ? activeGpuOf(gpuInfo.gpus) : null), [gpuInfo]);
  const [activeSection, setActiveSection] = useState<Section>("appearance");
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [audioOutputError, setAudioOutputError] = useState<string | null>(null);
  const [previewAudioError, setPreviewAudioError] = useState<{ fileName: string; message: string } | null>(null);
  const supportsAudioOutputSelection =
    typeof HTMLMediaElement !== "undefined" &&
    typeof (HTMLMediaElement.prototype as any).setSinkId === "function";
  const supportsAudioOutputPicker =
    typeof navigator !== "undefined" &&
    typeof (navigator.mediaDevices as any)?.selectAudioOutput === "function";
  const [choosingAudioDevice, setChoosingAudioDevice] = useState(false);
  const [localGpuPref, setLocalGpuPref] = useState<{ gpuId: string; vendorId?: number; deviceId?: number; name?: string; vendor?: string; isIntegrated?: boolean }>({ gpuId: "auto" });

  useEffect(() => {
    const handleAudioOutputError = (event: Event) => {
      const message = (event as CustomEvent<{ message?: string }>).detail?.message;
      setAudioOutputError(message || "The selected audio output could not be applied.");
    };
    const handlePreviewAudioError = (event: Event) => {
      const detail = (event as CustomEvent<{ fileName?: string; message?: string }>).detail;
      setPreviewAudioError({
        fileName: detail?.fileName || "Audio clip",
        message: detail?.message || "The preview audio could not be loaded.",
      });
    };
    const handlePreviewAudioReady = (event: Event) => {
      const fileName = (event as CustomEvent<{ fileName?: string }>).detail?.fileName;
      if (!fileName) return;
      setPreviewAudioError((current) => current?.fileName === fileName ? null : current);
    };
    window.addEventListener("vdot-audio-output-error", handleAudioOutputError);
    window.addEventListener("vdot-preview-audio-error", handlePreviewAudioError);
    window.addEventListener("vdot-preview-audio-ready", handlePreviewAudioReady);
    return () => {
      window.removeEventListener("vdot-audio-output-error", handleAudioOutputError);
      window.removeEventListener("vdot-preview-audio-error", handlePreviewAudioError);
      window.removeEventListener("vdot-preview-audio-ready", handlePreviewAudioReady);
    };
  }, []);

  // Load GPU information and saved GPU preference when dialog opens
  useEffect(() => {
    if (isOpen && !gpuInfo) {
      loadGPUInfo();
    }
    if (isOpen) {
      loadGpuPreference();
    }
  }, [isOpen]);

  const loadGpuPreference = async () => {
    try {
      // @ts-ignore - gpuAPI is added by preload
      if (window.gpuAPI?.getPreference) {
        // @ts-ignore
        const pref = await window.gpuAPI.getPreference();
        setLocalGpuPref(pref);
      }
    } catch (err) {
      console.error("Failed to load GPU preference:", err);
    }
  };

  // Reset local settings when dialog opens
  useEffect(() => {
    if (isOpen) {
      setLocalSettings(useSettingsStore.getState());
      sheetRef.current?.focus();
      enumerateAudioDevices();
    }
  }, [isOpen]);

  const enumerateAudioDevices = async (revealDeviceNames = false) => {
    try {
      const mediaDevices = navigator.mediaDevices;
      if (!mediaDevices?.enumerateDevices) {
        setAudioOutputError("This WebView cannot enumerate audio output devices.");
        return;
      }

      if (revealDeviceNames && mediaDevices.getUserMedia) {
        // WebView2 hides non-default device names until media permission has
        // been granted. This runs only on Refresh; stop the stream immediately.
        const stream = await mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
      }

      const devices = await mediaDevices.enumerateDevices();
      setAudioDevices(devices.filter((d) => d.kind === "audiooutput"));
      setAudioOutputError(null);
    } catch (err) {
      console.error("Failed to enumerate audio devices:", err);
      const message = err instanceof Error ? err.message : String(err);
      setAudioOutputError(
        `Could not reveal audio devices. Allow temporary microphone access when Windows asks, then refresh again. ${message}`,
      );
    }
  };

  const chooseAudioOutput = async () => {
    const mediaDevices = navigator.mediaDevices as MediaDevices & {
      selectAudioOutput?: () => Promise<MediaDeviceInfo>;
    };
    if (!mediaDevices?.selectAudioOutput) return;

    setChoosingAudioDevice(true);
    setAudioOutputError(null);
    try {
      // This picker grants access to the chosen speaker endpoint without
      // requesting microphone capture just to reveal output device names.
      const selectedDevice = await mediaDevices.selectAudioOutput();
      if (!selectedDevice?.deviceId) {
        throw new Error("The audio device picker returned no device ID.");
      }
      setAudioDevices((devices) =>
        devices.some((device) => device.deviceId === selectedDevice.deviceId)
          ? devices
          : [...devices, selectedDevice],
      );
      setLocalSettings((current) => ({
        ...current,
        audioOutputDeviceId: selectedDevice.deviceId,
      }));
      await enumerateAudioDevices();
    } catch (err) {
      console.error("Could not choose an audio output device:", err);
      const error = err as Error;
      if (error?.name !== "NotAllowedError") {
        setAudioOutputError(error?.message || String(err));
      }
    } finally {
      setChoosingAudioDevice(false);
    }
  };

  const loadGPUInfo = async () => {
    setLoadingGPU(true);
    try {
      // @ts-ignore - gpuAPI is added by preload
      if (window.gpuAPI) {
        // @ts-ignore
        const info = await window.gpuAPI.getGPUInfo();
        setGPUInfo(info);
        setGpuError("");
      }
    } catch (err) {
      console.error("Failed to load GPU info:", err);
      setGpuError(`The graphics cards could not be read: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingGPU(false);
    }
  };

  if (!isOpen) return null;

  const handleSave = async () => {
    window.dispatchEvent(
      new CustomEvent("vdot-audio-output-change", {
        detail: { deviceId: localSettings.audioOutputDeviceId },
      }),
    );
    settings.updateSettings(localSettings);

    // Sync GPU preference to main process (persisted to settings.json, takes effect on restart)
    try {
      // @ts-ignore - gpuAPI is added by preload
      await window.gpuAPI?.setPreference?.(localGpuPref, {
        hardwareAcceleration: localSettings.hardwareAcceleration,
        useGpu: localSettings.useGPU,
      });
    } catch (err) {
      console.error("Failed to save GPU preference:", err);
    }

    // Sync theme and layout to project manager's localStorage
    localStorage.setItem("projectManager-theme", localSettings.theme);
    localStorage.setItem("projectManager-layout", localSettings.layout);

    // Broadcast appearance change via IPC to sync with Project Manager
    if ((window as any).appearanceAPI) {
      (window as any).appearanceAPI.set({
        theme: localSettings.theme,
        layout: localSettings.layout,
      });
    }


    onClose();
  };

  // Like every other change, this counts when it is saved.
  const handleReset = () => {
    setLocalSettings({ ...localSettings, ...defaultSettings });
    setLocalGpuPref({ gpuId: "auto" });
  };

  // Get CPU core count (estimate)
  const cpuCores = navigator.hardwareConcurrency || 4;

  const gpus = gpuInfo?.gpus ?? [];
  const startedWith = gpuInfo?.startedWith;
  const needsRestart =
    !!startedWith &&
    (startedWith.gpuId !== localGpuPref.gpuId ||
      startedWith.hardwareAcceleration !== localSettings.hardwareAcceleration);
  const change = (values: Partial<typeof localSettings>) => setLocalSettings({ ...localSettings, ...values });

  const handleSelectProjectsFolder = async () => {
    try {
      // @ts-ignore
      const result = await window.electron?.showOpenDialog?.({
        properties: ["openDirectory"],
        title: "Choose the projects folder",
      });
      if (result && result.length > 0) change({ customProjectsPath: result[0] });
    } catch (err) {
      console.error("Failed to open folder dialog:", err);
    }
  };

  const handleOpenAppData = async () => {
    try {
      // @ts-ignore
      await window.electron.openPath(await window.electron.getAppDataPath());
    } catch (err) {
      console.error("Failed to open AppData folder:", err);
    }
  };

  const renderSection = () => {
    switch (activeSection) {
      case "hardware":
        return (
          <>
            <Row title="Graphics card" hint="Draws the preview and the editor." stacked>
              {gpus.length > 0 ? (
                <div className="prefs__cards" role="radiogroup" aria-label="Graphics card">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={localGpuPref.gpuId === "auto"}
                    onClick={() => setLocalGpuPref({ gpuId: "auto" })}
                  >
                    Automatic <span>Windows decides</span>
                  </button>
                  {gpus.map((gpu) => (
                    <button
                      key={gpu.id}
                      type="button"
                      role="radio"
                      aria-checked={localGpuPref.gpuId === gpu.id}
                      onClick={() =>
                        setLocalGpuPref({
                          gpuId: gpu.id,
                          vendorId: gpu.vendorId,
                          deviceId: gpu.deviceId,
                          name: gpu.name,
                          vendor: gpu.vendor,
                          isIntegrated: gpu.isIntegrated,
                        })
                      }
                    >
                      {gpu.name}
                      <span>
                        {gpu.isIntegrated ? "Saves power" : "Faster"}
                        {gpu.memoryMB >= 1024 && `, ${Math.round(gpu.memoryMB / 1024)} GB`}
                      </span>
                      {gpu.id === activeGpuId && <em>In use</em>}
                    </button>
                  ))}
                </div>
              ) : (
                <p className={gpuError ? "prefs__alert" : "prefs__path"}>
                  {loadingGPU
                    ? "Looking for graphics cards…"
                    : gpuError || "Windows reports no graphics card. The processor draws the editor."}
                </p>
              )}
            </Row>
            <Row
              title="Hardware acceleration"
              hint="Turn this off only if the picture flickers or stays black. Playback is slower without it."
            >
              <Switch
                label="Hardware acceleration"
                checked={localSettings.hardwareAcceleration}
                onChange={(hardwareAcceleration) => change({ hardwareAcceleration })}
              />
            </Row>
            <Row
              title="Graphics card for AV1, VP9 and VP8"
              hint="Reads these videos when exporting. Turn this off if such an export fails."
            >
              <Switch
                label="Graphics card for AV1, VP9 and VP8"
                checked={localSettings.useGPU}
                onChange={(useGPU) => change({ useGPU })}
              />
            </Row>
            <Row title="Windows graphics settings" hint="If vDot still runs on the other card after a restart, choose one there.">
              {/* @ts-ignore - gpuAPI is added by preload */}
              <button type="button" className="prefs__link" onClick={() => window.gpuAPI?.openWindowsSettings?.()}>
                Open
              </button>
            </Row>
          </>
        );

      case "performance":
        return (
          <>
            <Row title="Processor threads" hint={`How many of your ${cpuCores} threads exports may use. Fewer keep the computer free for other work.`}>
              <Range
                label="Processor threads"
                max={cpuCores}
                value={Math.min(localSettings.maxThreads, cpuCores)}
                text={localSettings.maxThreads === 0 ? "Automatic" : String(Math.min(localSettings.maxThreads, cpuCores))}
                onChange={(maxThreads) => change({ maxThreads })}
              />
            </Row>
            <Row title="Memory" hint="How much memory exports may use. Exports get slower with a low limit.">
              <Range
                label="Memory limit"
                max={16384}
                step={512}
                value={localSettings.maxMemoryMB}
                text={localSettings.maxMemoryMB === 0 ? "No limit" : `${localSettings.maxMemoryMB / 1024} GB`}
                onChange={(maxMemoryMB) => change({ maxMemoryMB })}
              />
            </Row>
            <Row title="Thumbnails" hint="Low shows one picture per video, high shows up to 60 sharp ones.">
              <Choice
                label="Thumbnails"
                value={localSettings.thumbnailQuality}
                options={[["low", "Low"], ["medium", "Medium"], ["high", "High"]]}
                onChange={(thumbnailQuality) => change({ thumbnailQuality })}
              />
            </Row>
          </>
        );

      case "appearance":
        return (
          <>
            <Row title="Theme">
              <div className="prefs__themes" role="radiogroup" aria-label="Theme">
                {THEMES.map(({ value, label, colors }) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={localSettings.theme === value}
                    onClick={() => change({ theme: value })}
                  >
                    <svg viewBox="0 0 116 70" aria-hidden="true">
                      <rect width="116" height="70" fill={colors.back} />
                      <path d="M6 6h26v28H6zM36 6h74v28H36zM6 38h104v26H6z" fill={colors.panel} />
                      <path d="M12 43h44v7H12zM60 43h32v7H60z" fill={colors.video} />
                      <path d="M12 53h62v6H12z" fill={colors.sound} />
                      <path d="M66 38v26" stroke={colors.accent} strokeWidth="1.5" />
                    </svg>
                    {label}
                  </button>
                ))}
              </div>
            </Row>
            <Row title="Corners">
              <Choice
                label="Corners"
                value={localSettings.layout}
                options={[["rounded", "Round"], ["compact", "Slightly round"], ["sharp", "Square"]]}
                onChange={(layout) => change({ layout })}
              />
            </Row>
            <Row title="Size">
              <Choice
                label="Size"
                value={localSettings.uiScale}
                options={[[0.75, "75%"], [0.85, "85%"], [1, "100%"], [1.15, "115%"], [1.25, "125%"], [1.5, "150%"]]}
                onChange={(uiScale) => change({ uiScale })}
              />
            </Row>
            <Row title="Color vision" hint="Swaps the colors of the editor for ones that are easier to tell apart." stacked>
              <Choice
                label="Color vision"
                value={localSettings.colorblindMode}
                options={[
                  ["none", "Normal"],
                  ["protanopia", "Protanopia"],
                  ["deuteranopia", "Deuteranopia"],
                  ["tritanopia", "Tritanopia"],
                ]}
                onChange={(colorblindMode) => change({ colorblindMode })}
              />
              <div className="prefs__swatches" aria-hidden="true">
                {PALETTES[localSettings.colorblindMode].map((color) => (
                  <i key={color} style={{ background: color }} />
                ))}
              </div>
            </Row>
          </>
        );

      case "audio":
        return (
          <>
            <Row
              title="Output device"
              hint={
                supportsAudioOutputSelection
                  ? "To show the names of all devices, Windows may ask for the microphone. vDot does not record anything."
                  : "The device cannot be chosen here, so the preview plays on the Windows default."
              }
              stacked
            >
              <div className="prefs__tools">
                <select
                  aria-label="Output device"
                  value={localSettings.audioOutputDeviceId}
                  disabled={!supportsAudioOutputSelection}
                  onChange={(e) => {
                    setAudioOutputError(null);
                    change({ audioOutputDeviceId: e.target.value });
                  }}
                >
                  <option value="">System default</option>
                  {audioDevices.map((device, index) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {device.label || `Output ${index + 1}`}
                    </option>
                  ))}
                </select>
                {supportsAudioOutputPicker && (
                  <button
                    type="button"
                    className="prefs__link"
                    onClick={() => void chooseAudioOutput()}
                    disabled={choosingAudioDevice}
                  >
                    {choosingAudioDevice ? "Choosing…" : "Choose in Windows"}
                  </button>
                )}
                <button type="button" className="prefs__link" onClick={() => enumerateAudioDevices(true)}>
                  Show all devices
                </button>
              </div>
              {audioOutputError && (
                <p className="prefs__alert" role="alert">The device could not be changed: {audioOutputError}</p>
              )}
              {previewAudioError && (
                <p className="prefs__alert" role="alert">
                  {previewAudioError.fileName}: {previewAudioError.message}
                </p>
              )}
            </Row>
            <Row title="Windows sound settings">
              <button
                type="button"
                className="prefs__link"
                onClick={() =>
                  void window.audioOutputAPI
                    ?.openSystemSettings?.()
                    .catch((error) => console.error("Failed to open Windows Sound Settings:", error))
                }
              >
                Open
              </button>
            </Row>
          </>
        );

      case "storage":
        return (
          <>
            <Row title="Projects folder" hint={
                <>
                  New projects are saved here. Your videos stay where they are.
                  <span className="prefs__path">{localSettings.customProjectsPath || "Documents/vDot/Projects"}</span>
                </>
              }
            >
              <div className="prefs__tools">
                {localSettings.customProjectsPath && (
                  <button type="button" className="prefs__link" onClick={() => change({ customProjectsPath: "" })}>
                    Use the default
                  </button>
                )}
                <button type="button" className="prefs__link" onClick={handleSelectProjectsFolder}>
                  Change
                </button>
              </div>
            </Row>
            <Row title="Application data" hint="Settings and logs of vDot.">
              <button type="button" className="prefs__link" onClick={handleOpenAppData}>
                Open folder
              </button>
            </Row>
          </>
        );
    }
  };

  return (
    <div
      className="sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        // The editor behind the window must not react to these keys.
        e.stopPropagation();
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="sheet prefs" role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1} ref={sheetRef}>
        <nav
          className="prefs__nav"
          aria-label="Settings"
          style={
            {
              "--count": SECTIONS.length,
              "--active": SECTIONS.findIndex(([id]) => id === activeSection),
            } as React.CSSProperties
          }
        >
          {SECTIONS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-current={id === activeSection ? "page" : undefined}
              onClick={() => setActiveSection(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="prefs__page">
          <div className="prefs__head">
            <h2>{SECTIONS.find(([id]) => id === activeSection)?.[1]}</h2>
            <button type="button" className="sheet__close" onClick={onClose} title="Close (Esc)" aria-label="Close">
              <svg viewBox="0 0 10 10" aria-hidden="true"><path d="m0 0 10 10M10 0 0 10" /></svg>
            </button>
          </div>
          {renderSection()}
        </div>

        <footer className="prefs__foot">
          <button type="button" className="prefs__quiet" onClick={handleReset}>
            Reset all
          </button>
          <p role="status">{needsRestart && "Restart vDot after saving to use the new graphics settings."}</p>
          <button type="button" className="prefs__quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="prefs__save" onClick={handleSave}>
            Save
          </button>
        </footer>
      </div>
    </div>
  );
}
