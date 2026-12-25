import { reportCatchFailure } from "@fungi.computer/agar/host-contract";
import type { AppKeymap } from "./app-keymap.js";
import { keySequenceMs } from "./key-sequence.js";

/** Makes the page's shortcuts. */
export type CreateAppKeymap = (documentElement: HTMLElement) => AppKeymap;

/**
 * Loads the shortcut code. Never rejects: an App without shortcuts still works,
 * so a failed load is reported and answers `undefined`. Browsers do not fetch a
 * failed module again; opening the App again does.
 */
export async function loadAppKeymap(
  load = () => import("./app-keymap.js"),
): Promise<CreateAppKeymap | undefined> {
  try {
    return (await load()).createAppKeymap;
  } catch (cause) {
    reportCatchFailure("browser-bridge.load-shortcuts", cause);
    return undefined;
  }
}

/**
 * Runs `attach` once the shortcut code is there; until then every key belongs
 * to the browser.
 *
 * The code can arrive between the two keys of a sequence. The second key alone
 * may be another command, so attaching waits until no sequence can be open.
 * `opensSequence` says which keys can start one; the rest never hold it up.
 */
export function whenAppKeymapLoads(
  window: Window,
  loading: Promise<CreateAppKeymap | undefined>,
  opensSequence: (event: KeyboardEvent) => boolean,
  attach: (create: CreateAppKeymap) => () => void,
): () => void {
  let waiting = true;
  let detach: (() => void) | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let lastKeyAt = -Infinity;
  const noteKey = (event: KeyboardEvent): void => {
    if (opensSequence(event)) lastKeyAt = performance.now();
  };
  // No AbortSignal here: `window` may belong to another document and refuse
  // ours, and that would fail the App's whole connection.
  window.addEventListener("keydown", noteKey, { capture: true, passive: true });
  const stopWaiting = (): void => {
    waiting = false;
    window.removeEventListener("keydown", noteKey, { capture: true });
  };
  const attachWhenQuiet = (create: CreateAppKeymap): void => {
    const left = lastKeyAt + keySequenceMs - performance.now();
    if (left > 0) {
      quiet = setTimeout(() => {
        attachWhenQuiet(create);
      }, left);
      return;
    }
    stopWaiting();
    try {
      detach = attach(create);
    } catch (cause) {
      reportCatchFailure("browser-bridge.attach-shortcuts", cause);
    }
  };
  void loading.then((create) => {
    if (create !== undefined && waiting) attachWhenQuiet(create);
  });
  return () => {
    clearTimeout(quiet);
    stopWaiting();
    detach?.();
  };
}
