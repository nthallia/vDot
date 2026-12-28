import { useRef, useState } from "react";

interface NumberInputProps {
  label: string;
  value: number;
  onChange: (value: number) => void;
  /** Called once before the first change of a drag, key press or typed value. */
  onBegin: () => void;
  min: number;
  max: number;
  /** Range of the slider, when the useful range is smaller than what can be typed. */
  sliderMin?: number;
  sliderMax?: number;
  step?: number;
  unit?: string;
  precision?: number;
  /** Double-clicking the label goes back to this value. */
  defaultValue?: number;
}

/** One property on one line: a label that can be dragged, a slider and a field to type in. */
export default function NumberInput({
  label,
  value,
  onChange,
  onBegin,
  min,
  max,
  sliderMin = min,
  sliderMax = max,
  step = 1,
  unit = "",
  precision = 0,
  defaultValue,
}: NumberInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const changing = useRef(false);

  const rounded = Number(value.toFixed(precision));
  // A drag outlives the render it started in.
  const latest = useRef({ rounded, onBegin, onChange });
  latest.current = { rounded, onBegin, onChange };
  const text = rounded.toFixed(precision);

  const change = (next: number) => {
    const clamped = Math.max(min, Math.min(max, Number(next.toFixed(precision))));
    if (clamped === latest.current.rounded) return;
    if (!changing.current) {
      changing.current = true;
      latest.current.onBegin();
    }
    latest.current.onChange(clamped);
  };
  const finish = () => {
    changing.current = false;
  };

  const commitDraft = () => {
    const typed = parseFloat((draft ?? "").replace(",", "."));
    if (draft !== null && !Number.isNaN(typed)) change(typed);
    setDraft(null);
    finish();
  };

  const handleLabelMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const perPixel = Math.max(step, (sliderMax - sliderMin) / 400);
    const move = (event: MouseEvent) => {
      const speed = event.shiftKey ? 0.1 : event.ctrlKey ? 10 : 1;
      change(value + Math.round(event.clientX - startX) * perPixel * speed);
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      finish();
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };

  const position = (at: number) =>
    (Math.max(0, Math.min(1, (at - sliderMin) / (sliderMax - sliderMin))) * 100).toFixed(2);
  // Settings that go both ways fill from their middle.
  const origin = sliderMin < 0 ? 0 : sliderMin;
  const fill = {
    "--fill-from": `${position(Math.min(origin, value))}%`,
    "--fill-to": `${position(Math.max(origin, value))}%`,
  } as React.CSSProperties;

  return (
    <div className="property-row">
      <span
        className="property-label property-label--drag"
        title={
          "Drag to change. Shift is finer, Ctrl is faster." +
          (defaultValue === undefined ? "" : " Double-click to reset.")
        }
        onMouseDown={handleLabelMouseDown}
        onDoubleClick={() => {
          if (defaultValue === undefined) return;
          change(defaultValue);
          finish();
        }}
      >
        {label}
      </span>
      <input
        type="range"
        className="property-slider"
        aria-label={label}
        style={fill}
        min={sliderMin}
        max={sliderMax}
        step={step}
        value={Math.max(sliderMin, Math.min(sliderMax, value))}
        onChange={(e) => change(parseFloat(e.target.value))}
        onKeyUp={finish}
        onPointerUp={(e) => {
          finish();
          // Give the keyboard back to the timeline shortcuts.
          e.currentTarget.blur();
        }}
      />
      <label className="property-field">
        <input
          type="text"
          inputMode="decimal"
          aria-label={`${label} value`}
          value={draft ?? text}
          onFocus={(e) => {
            setDraft(text);
            const input = e.currentTarget;
            requestAnimationFrame(() => input.select());
          }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") {
              const input = e.currentTarget;
              setDraft(null);
              requestAnimationFrame(() => input.blur());
            }
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const size = step * (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
              const typed = parseFloat((draft ?? text).replace(",", "."));
              const next = Math.max(min, Math.min(max, (Number.isNaN(typed) ? value : typed) + size));
              setDraft(next.toFixed(precision));
              change(next);
            }
          }}
        />
        {unit && <span>{unit}</span>}
      </label>
    </div>
  );
}
