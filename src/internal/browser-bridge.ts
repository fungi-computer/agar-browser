import { reportCatchFailure } from "@fungi.computer/agar/host-contract";
/**
 * WHY: focused iframe input must report focus and forward only host-declared
 * reserved chords while retaining local event precedence (2026-08-27).
 */
import {
  type CreateAppKeymap,
  loadAppKeymap,
  whenAppKeymapLoads,
} from "./app-keymap-loader.js";
import type { AppKeymap, LocalBinding } from "./app-keymap.js";

import type {
  AppCommands,
  AppIdentity,
  FocusState,
} from "@fungi.computer/agar";
import type {
  AppHostRpc,
  ReservedChord,
} from "@fungi.computer/agar/host-contract";

import { type RpcResult, callRpc } from "@fungi.computer/agar/host-contract";
import {
  parseFocus,
  parseReservedChords,
} from "@fungi.computer/agar/host-contract";
import { parseVoidResult } from "@fungi.computer/agar/host-contract";

export type ReservedChordState = {
  get(): readonly Readonly<ReservedChord>[];
  subscribe(listener: () => void): () => void;
  update(value: readonly ReservedChord[]): void;
};

/** The App's current command bindings. */
export type LocalBindingState = {
  get(): readonly LocalBinding[];
  subscribe(listener: () => void): () => void;
  update(value: readonly LocalBinding[]): void;
};

export function createLocalBindingState(): LocalBindingState {
  let bindings: readonly LocalBinding[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => bindings,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update: (next) => {
      bindings = next;
      for (const listener of Array.from(listeners)) {
        try {
          listener();
        } catch (cause) {
          console.warn("App binding subscriber failed", cause);
        }
      }
    },
  };
}

export function createReservedChordState(
  initial: readonly ReservedChord[],
): ReservedChordState {
  let chords = parseReservedChords(initial);
  const listeners = new Set<() => void>();
  return {
    get: () => chords,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update: (next) => {
      chords = parseReservedChords(next);
      for (const listener of Array.from(listeners)) {
        try {
          listener();
        } catch (cause) {
          console.warn("Reserved chord subscriber failed", cause);
        }
      }
    },
  };
}

export function installBrowserBridge(options: {
  readonly bindings?: LocalBindingState;
  readonly chords: ReservedChordState;
  readonly identity: AppIdentity;
  /** The shortcut code on its way; keys are the browser's until it is there. */
  readonly keymap: Promise<CreateAppKeymap | undefined>;
  readonly onBroken: (cause?: unknown) => void;
  readonly remote: Pick<AppHostRpc, "reportFocus" | "invokeReservedChord">;
  readonly window: Window;
  /** SDK observations supplement, never replace, the App's own draft readers. */
  readonly localWork?: (
    read: (
      stored: (field: Element, value: string | null) => boolean,
    ) => boolean,
    /** Whether the person edited something a moment ago and may go on. */
    typing: () => boolean,
  ) => void;
}): () => void {
  let active = true;
  let previous: Readonly<FocusState> | undefined;
  const documentElement = options.window.document.querySelector("html");
  if (!documentElement)
    return () => {
      active = false;
    };
  const supervise = createSupervisor(options.onBroken, () => active);
  const fields = new Map<Element, string>();
  const value = (field: Element) => {
    if (field instanceof HTMLInputElement)
      return field.type === "checkbox" || field.type === "radio"
        ? String(field.checked)
        : field.value;
    if (
      field instanceof HTMLTextAreaElement ||
      field instanceof HTMLSelectElement
    )
      return field.value;
    return field.textContent;
  };
  const remember = (event: Event) => {
    const field = event
      .composedPath()
      .find(
        (target): target is Element =>
          target instanceof Element &&
          target.matches("input,textarea,select,[contenteditable=true]"),
      );
    if (field && !fields.has(field)) fields.set(field, value(field));
  };
  const changed = (event: Event) => {
    const field = event
      .composedPath()
      .find(
        (target): target is Element =>
          target instanceof Element &&
          target.matches("input,textarea,select,[contenteditable=true]"),
      );
    // beforeinput/focus normally captured the old value. A change-only control
    // is still an edit; absence of a baseline is never evidence it was saved.
    if (field && !fields.has(field)) fields.set(field, "");
  };
  let editedAt = Number.NEGATIVE_INFINITY;
  const edited = () => {
    editedAt = Date.now();
  };
  const typing = () => Date.now() - editedAt < typingHoldsMs;
  const read = (stored: (field: Element, value: string | null) => boolean) => {
    for (const [field, original] of fields) {
      if (!field.isConnected) fields.delete(field);
      else if (value(field) !== original && !stored(field, value(field)))
        return true;
    }
    // A nested document can own fields or playback this connection cannot
    // inspect. It is uncertain, not empty. Playing media is local work too.
    return (
      documentElement.querySelector("iframe") !== null ||
      Array.from(
        documentElement.querySelectorAll<HTMLMediaElement>("audio,video"),
      ).some((media) => !media.paused && !media.ended)
    );
  };
  options.localWork?.(read, typing);
  documentElement.addEventListener("beforeinput", edited, true);
  documentElement.addEventListener("input", edited, true);
  documentElement.addEventListener("focusin", remember, true);
  documentElement.addEventListener("beforeinput", remember, true);
  documentElement.addEventListener("input", changed, true);
  documentElement.addEventListener("change", changed, true);
  const report = createFocusReporter(
    options,
    supervise,
    () => active,
    (focus) => {
      previous = focus;
    },
    () => previous,
  );
  // Inside a focus event the document still shows the old focus.
  const onFocusChange = () => {
    queueMicrotask(report);
  };
  // A field also loses the focus on the way out of this window, and until that
  // is done the window still seems focused. So the window's own blur goes first.
  let left = false;
  const onFocusOut = () => {
    setTimeout(() => {
      if (!left) report();
    }, 0);
  };
  documentElement.addEventListener("focusin", onFocusChange, true);
  documentElement.addEventListener("focusout", onFocusOut, true);
  const stopKeepingPlace = keepPlace(options.window);
  // A click on non-focusable App content focuses this document without a
  // focusin, and the host cannot see a pointer inside the App's frame. The
  // document's own focus changes are what tell the host the App is in use.
  // The window's own events say whether the document is focused: reading
  // hasFocus() inside them can still return the old answer, which left the
  // last report stale and made the next real focus look unchanged.
  const reportWindowFocus = (focused: boolean) => () => {
    queueMicrotask(() => {
      report(focused);
    });
  };
  const reportWindowIn = reportWindowFocus(true);
  const onWindowFocus = () => {
    left = false;
    reportWindowIn();
  };
  const reportBlur = reportWindowFocus(false);
  // Focus moving into one of the App's own child frames blurs this window but
  // keeps the App in use, so only a blur that leaves the App is reported.
  const onWindowBlur = () => {
    const held = options.window.document.activeElement?.tagName;
    if (
      held === "IFRAME" ||
      held === "FRAME" ||
      held === "OBJECT" ||
      held === "EMBED"
    )
      return;
    left = true;
    reportBlur();
  };
  options.window.addEventListener("focus", onWindowFocus);
  options.window.addEventListener("blur", onWindowBlur);
  const removeShortcuts = whenAppKeymapLoads(
    options.window,
    options.keymap,
    // Typing and modifier chords start no App sequence, so someone who keeps
    // writing gets Ctrl+S as soon as the code is there.
    (event) =>
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !ownsBareKeys(options.window.document),
    (create) => attachShortcuts(create(documentElement), options, supervise),
  );
  queueMicrotask(report);
  return () => {
    if (!active) return;
    active = false;
    documentElement.removeEventListener("focusin", remember, true);
    documentElement.removeEventListener("beforeinput", remember, true);
    documentElement.removeEventListener("beforeinput", edited, true);
    documentElement.removeEventListener("input", edited, true);
    documentElement.removeEventListener("input", changed, true);
    documentElement.removeEventListener("change", changed, true);
    fields.clear();
    documentElement.removeEventListener("focusin", onFocusChange, true);
    documentElement.removeEventListener("focusout", onFocusOut, true);
    stopKeepingPlace();
    options.window.removeEventListener("focus", onWindowFocus);
    options.window.removeEventListener("blur", onWindowBlur);
    removeShortcuts();
  };
}

/** A pause this long ends the typing that a move by itself must not cut. */
const typingHoldsMs = 5_000;

const placeKeptMs = 1_000;

/**
 * Another frame can take the keyboard by itself, and the host gives it back at
 * once. The browser has then forgotten which field had it, so go back there,
 * also when that frame takes it several times before we could.
 */
function keepPlace(window: Window): () => void {
  const { document } = window;
  let last: HTMLElement | null = null;
  let kept: { readonly at: number; readonly place: HTMLElement } | null = null;
  const focused = () => {
    const { activeElement, body } = document;
    return activeElement !== body && takesFocus(activeElement)
      ? activeElement
      : null;
  };
  const onFocusIn = () => {
    last = focused();
  };
  // By the window's own blur the browser may already name nobody.
  const onFocusOut = () => {
    const leaving = last;
    setTimeout(() => {
      if (last === leaving) last = focused();
    }, 0);
  };
  // A press here says itself where the keyboard goes.
  const onPress = () => {
    kept = null;
  };
  const recent = () =>
    kept !== null && Date.now() - kept.at < placeKeptMs ? kept.place : null;
  const onWindowBlur = () => {
    const place = focused() ?? last ?? recent();
    kept = place && { at: Date.now(), place };
  };
  const restore = () => {
    // Taken again already: the next focus of this window tries once more.
    if (!document.hasFocus()) return;
    if (focused() === null) recent()?.focus({ preventScroll: true });
    kept = null;
  };
  const onWindowFocus = () => {
    setTimeout(restore, 0);
  };
  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("focusout", onFocusOut, true);
  document.addEventListener("pointerdown", onPress, true);
  // A key that comes first still belongs in that field.
  document.addEventListener("keydown", restore, true);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("focus", onWindowFocus);
  return () => {
    kept = null;
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("pointerdown", onPress, true);
    document.removeEventListener("keydown", restore, true);
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("focus", onWindowFocus);
  };
}

/** The App may live in another document's window, with classes of its own. */
const takesFocus = (element: Element | null): element is HTMLElement =>
  element !== null && "focus" in element;

/** Keeps the page's shortcuts equal to the host's chords and the App's bindings. */
function attachShortcuts(
  keymap: AppKeymap,
  options: {
    readonly bindings?: LocalBindingState;
    readonly chords: ReservedChordState;
    readonly remote: Pick<AppHostRpc, "invokeReservedChord">;
    readonly window: Window;
  },
  supervise: (operation: () => PromiseLike<RpcResult<void>>) => void,
): () => void {
  const { bindings, chords, remote } = options;
  const registerReserved = () =>
    keymap.registerReserved(chords.get(), (id, repeat) => {
      supervise(() => remote.invokeReservedChord(id, repeat));
    });
  const registerLocal = () =>
    keymap.registerLocal(bindings?.get() ?? [], () =>
      ownsBareKeys(options.window.document),
    );
  let offReserved = (): void => undefined;
  let offLocal = (): void => undefined;
  const offChordSubscription = chords.subscribe(() => {
    offReserved();
    offReserved = registerReserved();
  });
  const offBindingSubscription = bindings?.subscribe(() => {
    offLocal();
    offLocal = registerLocal();
  });
  offReserved = registerReserved();
  offLocal = registerLocal();
  return () => {
    offChordSubscription();
    offReserved();
    offBindingSubscription?.();
    offLocal();
    keymap.dispose();
  };
}

function createFocusReporter(
  options: {
    readonly identity: AppIdentity;
    readonly remote: Pick<AppHostRpc, "reportFocus" | "invokeReservedChord">;
    readonly window: Window;
  },
  supervise: (operation: () => PromiseLike<RpcResult<void>>) => void,
  isActive: () => boolean,
  setPrevious: (focus: Readonly<FocusState>) => void,
  getPrevious: () => Readonly<FocusState> | undefined,
): (windowFocused?: boolean) => void {
  return (windowFocused) => {
    if (!isActive()) return;
    const read = currentFocus(
      options.window.document,
      options.identity.surfaceId,
    );
    const focus =
      windowFocused === undefined
        ? read
        : parseFocus({
            editing: read.editing,
            surface: windowFocused ? options.identity.surfaceId : null,
          });
    const previous = getPrevious();
    // A window focus is always news to the host: the last report may have been
    // a stale read, or a claim the host never confirmed.
    if (
      windowFocused !== true &&
      focus.editing === previous?.editing &&
      focus.surface === previous.surface
    )
      return;
    setPrevious(focus);
    supervise(() => options.remote.reportFocus(focus));
  };
}

function createSupervisor(
  onBroken: (cause?: unknown) => void,
  isActive: () => boolean,
) {
  return (operation: () => PromiseLike<RpcResult<void>>): void => {
    try {
      void callRpc(operation(), parseVoidResult).catch((cause: unknown) => {
        if (!isActive()) return;
        reportCatchFailure("browser-bridge.host-call", cause);
        onBroken(cause);
      });
    } catch (cause) {
      if (!isActive()) return;
      reportCatchFailure("browser-bridge.host-call", cause);
      onBroken(cause);
    }
  };
}

function ownsBareKeys(document: Document) {
  return (
    Boolean(document.activeElement?.closest("[role=dialog],[role=menu]")) ||
    textEntry(document)
  );
}

function textEntry(document: Document) {
  // A field inside a component's shadow root is focused there, not here.
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement)
    focused = focused.shadowRoot.activeElement;
  return Boolean(
    focused?.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role=textbox]",
    ),
  );
}

function currentFocus(
  document: Document,
  surfaceId: string,
): Readonly<FocusState> {
  return parseFocus({
    editing: textEntry(document),
    surface: document.hasFocus() ? surfaceId : null,
  });
}

/** Run a standalone preview's registered commands through the page's keymap.
 * The first registration reads the page and attaches the layer; the last
 * release removes it. Creating the commands needs no page.
 */
export function createPreviewCommands(): AppCommands {
  const commands = new Map<string, LocalBinding[]>();
  let owner: AppKeymap | undefined;
  let create: CreateAppKeymap | undefined;
  let release: (() => void) | undefined;
  const update = () => {
    release?.();
    if (!commands.size) {
      owner?.dispose();
      owner = undefined;
      release = undefined;
      return;
    }
    owner ??= create?.(document.documentElement);
    release = owner?.registerLocal([...commands.values()].flat(), () =>
      ownsBareKeys(document),
    );
  };
  return {
    register: async (definition, handler, availability) => {
      const rows = (definition.projections?.bindings?.values ?? []).map(
        (key) => ({
          key,
          run: () => {
            if (
              (availability?.() ?? definition.availability)?.status ===
              "unavailable"
            )
              return;
            void Promise.resolve(
              handler({
                origin: "keyboard",
                signal: new AbortController().signal,
              }),
            ).catch((cause: unknown) => {
              console.warn("Preview command failed", cause);
            });
          },
        }),
      );
      commands.set(definition.id, rows);
      create ??= await loadAppKeymap();
      update();
      return () => {
        if (commands.get(definition.id) !== rows) return;
        commands.delete(definition.id);
        update();
      };
    },
  };
}
