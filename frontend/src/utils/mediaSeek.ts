type Element = HTMLMediaElement;

const waitingTargets = new WeakMap<Element, number>();

/**
 * Moves a media element. A new jump cancels the one before it, so an element that gets a new
 * position on every frame never shows any. While one jump is under way, only the latest position
 * is remembered.
 */
export function seekMedia(element: Element, time: number) {
  if (!element.seeking) {
    waitingTargets.delete(element);
    element.currentTime = time;
    return;
  }
  if (!waitingTargets.has(element)) {
    element.addEventListener(
      "seeked",
      () => {
        const target = waitingTargets.get(element);
        waitingTargets.delete(element);
        if (target !== undefined && Math.abs(target - element.currentTime) > 0.004) {
          seekMedia(element, target);
        }
      },
      { once: true },
    );
  }
  waitingTargets.set(element, time);
}

/** True while an element has no picture or sound for its position yet, but is going to. */
export const isMediaWaiting = (element: Element) =>
  !element.error && (element.readyState < 2 || element.seeking);
