import { useState, useEffect, useRef } from "react";
import { useDialogStore } from "../stores/dialogStore";
import {
  AlertCircle,
  CheckCircle,
  AlertTriangle,
  Info,
  X,
} from "lucide-react";

export default function AppDialog() {
  const { isOpen, type, title, message, defaultValue, confirmLabel, cancelLabel, variant, closeDialog } =
    useDialogStore();
  const [inputValue, setInputValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen && type === "prompt") {
      setInputValue(defaultValue || "");
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [isOpen, type, defaultValue]);

  // Handle escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeDialog(type === "alert" ? true : type === "confirm" ? false : null);
      }
      if (e.key === "Enter" && type !== "prompt") {
        closeDialog(type === "alert" ? true : true);
      }
      if (e.key === "Enter" && type === "prompt") {
        closeDialog(inputValue);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [isOpen, type, inputValue, closeDialog]);

  if (!isOpen) return null;

  const iconMap = {
    info: <Info size={20} />,
    warning: <AlertTriangle size={20} />,
    danger: <AlertCircle size={20} />,
    success: <CheckCircle size={20} />,
  };

  const colorMap = {
    info: "var(--accent)",
    warning: "var(--warning)",
    danger: "var(--danger)",
    success: "var(--green)",
  };

  const v = variant || "info";

  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: "rgba(0, 0, 0, 0.6)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 99999,
        animation: "dialogFadeIn 0.15s ease",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          closeDialog(type === "alert" ? true : type === "confirm" ? false : null);
        }
      }}
    >
      <div
        style={{
          background: "var(--panel)",
          borderRadius: "12px",
          width: "420px",
          maxWidth: "90vw",
          boxShadow: "0 16px 48px rgba(0, 0, 0, 0.5)",
          overflow: "hidden",
          animation: "dialogSlideIn 0.15s ease",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "10px",
            padding: "16px 20px 12px",
          }}
        >
          <span style={{ color: colorMap[v], display: "flex", alignItems: "center" }}>
            {iconMap[v]}
          </span>
          <span
            style={{
              flex: 1,
              fontSize: "14px",
              fontWeight: 600,
              color: "var(--text)",
            }}
          >
            {title}
          </span>
          <button
            onClick={() =>
              closeDialog(type === "alert" ? true : type === "confirm" ? false : null)
            }
            style={{
              background: "transparent",
              border: "none",
              color: "var(--muted)",
              cursor: "pointer",
              padding: "4px",
              borderRadius: "4px",
              display: "flex",
              alignItems: "center",
            }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            padding: "0 20px 16px",
            fontSize: "13px",
            color: "var(--muted)",
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {message}
        </div>

        {/* Prompt input */}
        {type === "prompt" && (
          <div style={{ padding: "0 20px 16px" }}>
            <input
              ref={inputRef}
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              style={{
                width: "100%",
                padding: "10px 12px",
                background: "var(--panel-2)",
                border: "1px solid var(--panel-border)",
                borderRadius: "8px",
                color: "var(--text)",
                fontSize: "13px",
                outline: "none",
                boxSizing: "border-box",
              }}
              onFocus={(e) => {
                e.currentTarget.style.borderColor = "var(--accent)";
              }}
              onBlur={(e) => {
                e.currentTarget.style.borderColor = "var(--panel-border)";
              }}
            />
          </div>
        )}

        {/* Footer */}
        <div
          style={{
            display: "flex",
            gap: "8px",
            justifyContent: "flex-end",
            padding: "12px 20px 16px",
            borderTop: "1px solid var(--panel-border)",
          }}
        >
          {(type === "confirm" || type === "prompt") && (
            <button
              onClick={() => closeDialog(type === "confirm" ? false : null)}
              style={{
                padding: "8px 18px",
                background: "var(--panel-2)",
                border: "1px solid var(--panel-border)",
                borderRadius: "8px",
                color: "var(--text)",
                cursor: "pointer",
                fontSize: "12px",
                fontWeight: 500,
              }}
            >
              {cancelLabel || "Cancel"}
            </button>
          )}
          <button
            onClick={() => {
              if (type === "alert") closeDialog(true);
              else if (type === "confirm") closeDialog(true);
              else closeDialog(inputValue);
            }}
            style={{
              padding: "8px 18px",
              background:
                v === "danger"
                  ? "var(--danger)"
                  : v === "warning"
                    ? "var(--warning)"
                    : "var(--accent)",
              border: "none",
              borderRadius: "8px",
              color: v === "warning" ? "#1a1a1a" : "#fff",
              cursor: "pointer",
              fontSize: "12px",
              fontWeight: 600,
            }}
          >
            {confirmLabel || "OK"}
          </button>
        </div>
      </div>
    </div>
  );
}
