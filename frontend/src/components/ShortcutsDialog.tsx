import { useEffect, useState } from "react";

type Shortcut = { keys: string[]; label: string; action: string };

/** Every shortcut of the editor. `keys` are the caps that light up, `label` is how it is written. */
const GROUPS: { title: string; shortcuts: Shortcut[] }[] = [
  {
    title: "Play",
    shortcuts: [
      { keys: ["Space"], label: "Space", action: "Play or pause" },
      { keys: ["ArrowLeft"], label: "←", action: "Previous frame" },
      { keys: ["ArrowRight"], label: "→", action: "Next frame" },
      { keys: ["Home"], label: "Home", action: "Go to the start" },
      { keys: ["End"], label: "End", action: "Go to the end" },
    ],
  },
  {
    title: "Edit",
    shortcuts: [
      { keys: ["Digit1"], label: "1", action: "Set the in marker" },
      { keys: ["Digit2"], label: "2", action: "Set the out marker" },
      { keys: ["Delete"], label: "Del", action: "Delete the clip" },
      { keys: ["Ctrl", "KeyZ"], label: "Ctrl Z", action: "Undo" },
      { keys: ["Ctrl", "KeyY"], label: "Ctrl Y", action: "Redo" },
    ],
  },
  {
    title: "Select and move",
    shortcuts: [
      { keys: ["Shift"], label: "Shift + click", action: "Select more" },
      { keys: [], label: "Middle button", action: "Drag a clip" },
      { keys: ["Escape"], label: "Esc", action: "Select nothing" },
      { keys: ["ArrowUp", "ArrowDown"], label: "↑ ↓", action: "Change a number" },
      { keys: ["Shift", "ArrowUp", "ArrowDown"], label: "Shift ↑ ↓", action: "Ten times as far" },
    ],
  },
  {
    title: "Project",
    shortcuts: [
      { keys: ["Ctrl", "KeyS"], label: "Ctrl S", action: "Save" },
      { keys: ["Ctrl", "Enter"], label: "Ctrl Enter", action: "Finish typing text" },
      { keys: ["Shift", "Slash"], label: "?", action: "Open this window" },
    ],
  },
];
const SHORTCUTS = GROUPS.flatMap((group) => group.shortcuts);
const USED = new Set(SHORTCUTS.flatMap((shortcut) => shortcut.keys));

type Cap = { code: string; text?: string; width?: number };
const letters = (text: string): Cap[] => [...text].map((letter) => ({ code: `Key${letter}`, text: letter }));
const gap = (width: number): Cap => ({ code: "", width });

const ROWS: Cap[][] = [
  [
    { code: "Escape", text: "Esc" },
    ...[..."1234567890"].map((digit) => ({ code: `Digit${digit}`, text: digit })),
    { code: "Minus" }, { code: "Equal" }, { code: "Backspace", width: 2 },
    gap(0.5), { code: "Insert" }, { code: "Home", text: "Home" }, { code: "PageUp" },
  ],
  [
    { code: "Tab", width: 1.5 }, ...letters("QWERTYUIOP"),
    { code: "BracketLeft" }, { code: "BracketRight" }, { code: "Backslash", width: 1.5 },
    gap(0.5), { code: "Delete", text: "Del" }, { code: "End", text: "End" }, { code: "PageDown" },
  ],
  [
    { code: "CapsLock", width: 1.75 }, ...letters("ASDFGHJKL"),
    { code: "Semicolon" }, { code: "Quote" }, { code: "Enter", text: "Enter", width: 2.25 }, gap(3.5),
  ],
  [
    { code: "Shift", text: "Shift", width: 2.25 }, ...letters("ZXCVBNM"),
    { code: "Comma" }, { code: "Period" }, { code: "Slash", text: "?" }, { code: "Shift", text: "Shift", width: 2.75 },
    gap(1.5), { code: "ArrowUp", text: "↑" }, gap(1),
  ],
  [
    { code: "Ctrl", text: "Ctrl", width: 1.5 }, { code: "Meta", width: 1.25 }, { code: "Alt", width: 1.25 },
    { code: "Space", text: "Space", width: 7 }, { code: "Alt", width: 1.25 }, { code: "Menu", width: 1.25 },
    { code: "Ctrl", text: "Ctrl", width: 1.5 },
    gap(0.5), { code: "ArrowLeft", text: "←" }, { code: "ArrowDown", text: "↓" }, { code: "ArrowRight", text: "→" },
  ],
];

const codeOf = (event: KeyboardEvent) => event.code.replace(/^Control(Left|Right)$/, "Ctrl").replace(/^(Shift|Alt|Meta)(Left|Right)$/, "$1");
const sameKeys = (a: string[], b: string[]) => a.length === b.length && a.every((key) => b.includes(key));

/** A keyboard that shows what its keys do, when they are pressed or pointed at. */
export default function ShortcutsDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const [pressed, setPressed] = useState<string[]>([]);
  const [pointed, setPointed] = useState<{ keys: string[]; shortcut?: Shortcut } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    // While the keyboard is explained, its keys must not edit the project behind it.
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Escape" || (event.key === "?" && !event.repeat)) return onClose();
      const code = codeOf(event);
      setPointed(null);
      setPressed((keys) => (keys.includes(code) ? keys : [...keys, code]));
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const code = codeOf(event);
      setPressed((keys) => keys.filter((key) => key !== code));
    };
    const release = () => setPressed([]);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", release);
      setPressed([]);
      setPointed(null);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const held = pointed?.keys ?? pressed;
  const matches = pointed?.shortcut
    ? [pointed.shortcut]
    : held.length > 0
      ? SHORTCUTS.filter((shortcut) => held.every((key) => shortcut.keys.includes(key)))
      : [];
  const exact = pointed?.shortcut ?? matches.find((shortcut) => sameKeys(shortcut.keys, held));
  const lit = new Set(matches.length === 1 ? matches[0].keys : held);
  const headline =
    exact?.action ??
    (held.length === 0
      ? "Press a key"
      : matches.length === 0
        ? "Nothing on this key"
        : matches.length === 1
          ? matches[0].action
          : `${matches.length} shortcuts`);
  const isIdle = held.length === 0 && !pointed;

  return (
    <div className="sheet-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet keys" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
        <header className="keys__head">
          <h2 className={isIdle ? "is-idle" : undefined} aria-live="polite">{headline}</h2>
          <span>{exact?.label ?? (isIdle ? "or point at one" : "")}</span>
          <button type="button" className="sheet__close" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <svg viewBox="0 0 10 10" aria-hidden="true"><path d="m0 0 10 10M10 0 0 10" /></svg>
          </button>
        </header>

        <div className="keyboard" aria-hidden="true" onMouseLeave={() => setPointed(null)}>
          {ROWS.map((row, index) => (
            <div key={index}>
              {row.map((cap, position) => (
                <span
                  key={position}
                  className={
                    !cap.code
                      ? undefined
                      : lit.has(cap.code)
                        ? "cap is-lit"
                        : USED.has(cap.code)
                          ? "cap is-used"
                          : "cap"
                  }
                  style={{ "--w": cap.width ?? 1 } as React.CSSProperties}
                  onMouseEnter={() => setPointed(USED.has(cap.code) ? { keys: [cap.code] } : null)}
                >
                  {cap.code && <b>{USED.has(cap.code) ? cap.text : ""}</b>}
                </span>
              ))}
            </div>
          ))}
        </div>

        <div className="keys__list" onMouseLeave={() => setPointed(null)}>
          {GROUPS.map((group) => (
            <section key={group.title}>
              <h3>{group.title}</h3>
              {group.shortcuts.map((shortcut) => (
                <div
                  key={shortcut.action}
                  className={isIdle ? undefined : matches.includes(shortcut) ? "is-match" : "is-faint"}
                  onMouseEnter={() => setPointed({ keys: shortcut.keys, shortcut })}
                >
                  <span>{shortcut.action}</span>
                  <kbd>{shortcut.label}</kbd>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
