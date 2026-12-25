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
}): () => void {
  let active = true;
  let previous: Readonly<FocusState> | undefined;
  const documentElement = options.window.document.querySelector("html");
  if (!documentElement)
    return () => {
      active = false;
    };
  const supervise = createSupervisor(options.onBroken, () => active);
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
  documentElement.addEventListener("focusin", onFocusChange, true);
  documentElement.addEventListener("focusout", onFocusChange, true);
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
  const onWindowFocus = reportWindowFocus(true);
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
    documentElement.removeEventListener("focusin", onFocusChange, true);
    documentElement.removeEventListener("focusout", onFocusChange, true);
    options.window.removeEventListener("focus", onWindowFocus);
    options.window.removeEventListener("blur", onWindowBlur);
    removeShortcuts();
  };
}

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
