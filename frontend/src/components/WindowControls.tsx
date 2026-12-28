/** Minimize, maximize and close, drawn as thin lines. The start pages use the same marks. */
export default function WindowControls() {
  return (
    <div className="window-controls">
      <button type="button" title="Minimize" aria-label="Minimize" onClick={() => window.mainWindowAPI?.minimize()}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" /></svg>
      </button>
      <button type="button" title="Maximize" aria-label="Maximize" onClick={() => window.mainWindowAPI?.maximize()}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M.5.5h9v9h-9z" /></svg>
      </button>
      <button type="button" className="is-close" title="Close" aria-label="Close" onClick={() => window.mainWindowAPI?.close()}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="m0 0 10 10M10 0 0 10" /></svg>
      </button>
    </div>
  );
}
