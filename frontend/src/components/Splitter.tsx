interface SplitterProps {
  direction: "column" | "row";
  onMouseDown: (e: React.MouseEvent) => void;
  onReset: () => void;
}

/** The gap between two panels, which is also the handle that resizes them. */
export default function Splitter({ direction, onMouseDown, onReset }: SplitterProps) {
  return (
    <div
      className={`splitter splitter--${direction}`}
      role="separator"
      aria-orientation={direction === "column" ? "vertical" : "horizontal"}
      title="Drag to resize, double-click to reset"
      onMouseDown={(e) => {
        const className = `is-resizing-${direction}`;
        document.body.classList.add(className);
        document.addEventListener("mouseup", () => document.body.classList.remove(className), {
          once: true,
        });
        onMouseDown(e);
      }}
      onDoubleClick={onReset}
    />
  );
}
