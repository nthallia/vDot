import { useState, useEffect, memo } from "react";
import { useAppStore } from "../stores/appStore";

const RESOLUTION_PRESETS = [
  { label: "1920 × 1080 (Full HD)", w: 1920, h: 1080 },
  { label: "1280 × 720 (HD)", w: 1280, h: 720 },
  { label: "3840 × 2160 (4K UHD)", w: 3840, h: 2160 },
  { label: "2560 × 1440 (QHD)", w: 2560, h: 1440 },
  { label: "1080 × 1920 (Vertical FHD)", w: 1080, h: 1920 },
  { label: "1080 × 1080 (Square)", w: 1080, h: 1080 },
] as const;

const ProjectSettingsDialog = memo(function ProjectSettingsDialog({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) {
  const projectResolution = useAppStore((s) => s.projectResolution);
  const setProjectResolution = useAppStore((s) => s.setProjectResolution);
  const showResolutionGuides = useAppStore((s) => s.showResolutionGuides);
  const setShowResolutionGuides = useAppStore((s) => s.setShowResolutionGuides);

  const [width, setWidth] = useState(projectResolution?.width || 1920);
  const [height, setHeight] = useState(projectResolution?.height || 1080);
  const [showGuides, setShowGuides] = useState(showResolutionGuides);

  // Reset local state when dialog opens
  useEffect(() => {
    if (isOpen) {
      setWidth(projectResolution?.width || 1920);
      setHeight(projectResolution?.height || 1080);
      setShowGuides(showResolutionGuides);
    }
  }, [isOpen, projectResolution, showResolutionGuides]);

  // Escape to close
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleApply = () => {
    setProjectResolution({ width, height });
    setShowResolutionGuides(showGuides);
    onClose();
  };

  const currentPreset = RESOLUTION_PRESETS.find(
    (p) => p.w === width && p.h === height,
  );

  const inputStyle: React.CSSProperties = {
    background: "var(--bg)",
    border: "1px solid var(--stroke)",
    borderRadius: "6px",
    padding: "6px 10px",
    color: "var(--text)",
    fontSize: "13px",
    width: "80px",
    outline: "none",
  };

  const btnBase: React.CSSProperties = {
    border: "none",
    borderRadius: "8px",
    padding: "8px 18px",
    cursor: "pointer",
    fontSize: "13px",
    fontWeight: 600,
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.6)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 10000,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "var(--panel)",
          border: "1px solid var(--panel-border)",
          borderRadius: "16px",
          padding: "24px",
          width: "440px",
          boxShadow: "var(--shadow-lg)",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: "20px",
          }}
        >
          <h2
            style={{
              margin: 0,
              fontSize: "18px",
              fontWeight: 700,
              color: "var(--text)",
            }}
          >
            Project Settings
          </h2>
          <button
            onClick={onClose}
            style={{
              background: "var(--panel-border)",
              border: "1px solid var(--stroke)",
              color: "var(--muted)",
              width: "28px",
              height: "28px",
              borderRadius: "8px",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: "16px",
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        {/* Resolution section */}
        <div style={{ marginBottom: "20px" }}>
          <div
            style={{
              fontSize: "11px",
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "1px",
              color: "var(--accent)",
              marginBottom: "12px",
            }}
          >
            Resolution
          </div>

          {/* Preset select */}
          <select
            value={currentPreset ? `${currentPreset.w}x${currentPreset.h}` : "custom"}
            onChange={(e) => {
              if (e.target.value === "custom") return;
              const preset = RESOLUTION_PRESETS.find(
                (p) => `${p.w}x${p.h}` === e.target.value,
              );
              if (preset) {
                setWidth(preset.w);
                setHeight(preset.h);
              }
            }}
            style={{
              background: "var(--bg)",
              border: "1px solid var(--stroke)",
              borderRadius: "6px",
              padding: "6px 10px",
              color: "var(--text)",
              fontSize: "13px",
              width: "100%",
              outline: "none",
              cursor: "pointer",
            }}
          >
            {RESOLUTION_PRESETS.map((p) => (
              <option key={`${p.w}x${p.h}`} value={`${p.w}x${p.h}`}>
                {p.label}
              </option>
            ))}
            <option value="custom">Custom</option>
          </select>

          {/* Width x Height inputs */}
          <div
            style={{
              display: "flex",
              gap: "8px",
              alignItems: "center",
              marginTop: "10px",
            }}
          >
            <input
              type="number"
              value={width}
              min={1}
              onChange={(e) => setWidth(parseInt(e.target.value) || 1920)}
              style={inputStyle}
            />
            <span style={{ color: "var(--muted)", fontSize: "13px" }}>×</span>
            <input
              type="number"
              value={height}
              min={1}
              onChange={(e) => setHeight(parseInt(e.target.value) || 1080)}
              style={inputStyle}
            />
            <span style={{ color: "var(--muted)", fontSize: "11px" }}>px</span>
          </div>
        </div>

        {/* Guide lines toggle */}
        <div style={{ marginBottom: "24px" }}>
          <div
            style={{
              fontSize: "11px",
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "1px",
              color: "var(--accent)",
              marginBottom: "12px",
            }}
          >
            Preview Guides
          </div>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={showGuides}
              onChange={(e) => setShowGuides(e.target.checked)}
              style={{ accentColor: "var(--blue)", width: "16px", height: "16px" }}
            />
            <span style={{ fontSize: "13px", color: "var(--text)" }}>
              Show resolution guide lines
            </span>
          </label>
        </div>

        {/* Apply / Cancel */}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <button
            onClick={onClose}
            style={{
              ...btnBase,
              background: "var(--panel-border)",
              color: "var(--muted)",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = "var(--hover)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "var(--panel-border)";
            }}
          >
            Cancel
          </button>
          <button
            onClick={handleApply}
            style={{
              ...btnBase,
              background: "var(--blue)",
              color: "#fff",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.opacity = "0.85";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.opacity = "1";
            }}
          >
            Apply
          </button>
        </div>
      </div>
    </div>
  );
});

export default ProjectSettingsDialog;
