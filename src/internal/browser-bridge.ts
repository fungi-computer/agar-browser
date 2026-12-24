import { reportCatchFailure } from "@fungi.computer/agar/host-contract";
/**
 * WHY: focused iframe input must report focus and forward only host-declared
 * reserved chords while retaining local event precedence (2026-08-27).
 */
import { type CommandContext, Keymap } from "@opentui/keymap";
import * as addons from "@opentui/keymap/addons";
import {
  createHtmlKeymapHost,
  htmlEventMatchResolver,
  type HtmlKeymapEvent,
  normalizeHtmlKeyName,
} from "@opentui/keymap/html";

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

/** One of the App's own command bindings, run locally inside the iframe. */
export type LocalBinding = Readonly<{
  /** Keymap binding string, e.g. `mod+s`. */
  key: string;
  /** Run the command's own handler with keyboard origin. */
  run: () => void;
}>;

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

function appKeymap(documentElement: HTMLElement) {
  const htmlHost = createHtmlKeymapHost(documentElement);
  const lifetime = new AbortController();
  const keymap = new Keymap<HTMLElement, HtmlKeymapEvent>(
    Object.assign(htmlHost, {
      onDestroy(listener: () => void) {
        lifetime.signal.addEventListener("abort", listener);
        return () => {
          lifetime.signal.removeEventListener("abort", listener);
        };
      },
    }),
  );
  addons.registerDefaultKeys(keymap);
  addons.registerEmacsBindings(keymap);
  addons.registerModBindings(keymap);
  keymap.prependEventMatchResolver(htmlEventMatchResolver);
  addons.registerEnabledFields(keymap);
  const escape = addons.registerEscapeClearsPendingSequence(keymap);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = keymap.on("pendingSequence", () => {
    clearTimeout(timeout);
    if (keymap.hasPendingSequence())
      timeout = setTimeout(() => {
        keymap.clearPendingSequence();
      }, 1200);
  });
  return {
    keymap,
    htmlHost,
    dispose: () => {
      clearTimeout(timeout);
      unsubscribe();
      escape();
      lifetime.abort();
    },
  };
}

export function installBrowserBridge(options: {
  readonly bindings?: LocalBindingState;
  readonly chords: ReservedChordState;
  readonly identity: AppIdentity;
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
  const { keymap, htmlHost, dispose } = appKeymap(documentElement);
  const supervise = createSupervisor(options.onBroken, () => active);
  let offReserved = registerReservedLayer(
    keymap,
    options.chords,
    options.remote,
    supervise,
  );
  const report = createFocusReporter(
    options,
    supervise,
    () => active,
    (focus) => {
      previous = focus;
    },
    () => previous,
  );
  const offFocus = htmlHost.onFocusChange(() => {
    queueMicrotask(report);
  });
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
  const bindings = options.bindings;
  const editing = () => ownsBareKeys(options.window.document);
  let offLocal =
    bindings === undefined
      ? () => undefined
      : registerLocalLayer(keymap, bindings.get(), editing);
  const offBindingSubscription =
    bindings === undefined
      ? () => undefined
      : bindings.subscribe(() => {
          offLocal();
          offLocal = registerLocalLayer(keymap, bindings.get(), editing);
        });
  const offChordSubscription = options.chords.subscribe(() => {
    offReserved();
    offReserved = registerReservedLayer(
      keymap,
      options.chords,
      options.remote,
      supervise,
    );
  });
  queueMicrotask(report);
  return () => {
    if (!active) return;
    active = false;
    offFocus();
    options.window.removeEventListener("focus", onWindowFocus);
    options.window.removeEventListener("blur", onWindowBlur);
    offChordSubscription();
    offReserved();
    offBindingSubscription();
    offLocal();
    dispose();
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

/**
 * The App layer: its own registered bindings, below the reserved layer.
 * Text entry is a mode; bare keys yield to typing, modifier chords still run.
 */
function registerLocalLayer(
  keymap: Keymap<HTMLElement, HtmlKeymapEvent>,
  bindings: readonly LocalBinding[],
  editing: () => boolean,
): () => void {
  const assigned = new Set<string>();
  const values = bindings.filter(({ key }) => {
    if (key.startsWith("<leader>")) return false;
    const sequence = keymap.parseKeySequence(key);
    const id = JSON.stringify(sequence.map((part) => part.match));
    if (assigned.has(id)) {
      console.warn("Conflicting App shortcut", key);
      return false;
    }
    assigned.add(id);
    return true;
  });
  return keymap.registerLayer({
    bindings: values.map((binding, index) => ({
      cmd: `app/${String(index)}`,
      key: binding.key,
    })),
    commands: values.map((binding, index) => {
      const first = keymap.parseKeySequence(binding.key)[0].stroke;
      const bare = !first.ctrl && !first.meta && !first.super;
      return {
        name: `app/${String(index)}`,
        // A sequence must yield before OpenTUI consumes its prefix.
        enabled: () => !bare || !editing(),
        run: (context: CommandContext<HTMLElement, HtmlKeymapEvent>) => {
          const event = context.event.originalEvent;
          if (event?.defaultPrevented || event?.isComposing) return false;
          if (bare && event?.target instanceof Element) {
            if (event.target.closest("[role=dialog],[role=menu]")) return false;
            if (
              event.key === "Enter" &&
              event.target.closest("a,button,[role=tab]")
            )
              return false;
          }
          binding.run();
          return undefined;
        },
      };
    }),
    priority: 500,
  });
}

/** Run a standalone preview's registered commands through the page's keymap.
 * The first registration reads the page and attaches the layer; the last
 * release removes it. Creating the commands needs no page.
 */
export function createPreviewCommands(): AppCommands {
  const commands = new Map<string, LocalBinding[]>();
  let owner: ReturnType<typeof appKeymap> | undefined;
  let release: (() => void) | undefined;
  const update = () => {
    release?.();
    if (!commands.size) {
      owner?.dispose();
      owner = undefined;
      release = undefined;
      return;
    }
    owner ??= appKeymap(document.documentElement);

    release = registerLocalLayer(
      owner.keymap,
      [...commands.values()].flat(),
      () => ownsBareKeys(document),
    );
  };
  return {
    register: (definition, handler, availability) => {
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
      update();
      return Promise.resolve(() => {
        if (commands.get(definition.id) !== rows) return;
        commands.delete(definition.id);
        update();
      });
    },
  };
}

function registerReservedLayer(
  keymap: Keymap<HTMLElement, HtmlKeymapEvent>,
  chords: ReservedChordState,
  remote: Pick<AppHostRpc, "reportFocus" | "invokeReservedChord">,
  supervise: (operation: () => PromiseLike<RpcResult<void>>) => void,
): () => void {
  const values = chords.get();
  return keymap.registerLayer({
    bindings: values.map((chord) => ({
      cmd: `reserved/${chord.id}`,
      key: {
        ctrl: chord.ctrlKey,
        meta: chord.altKey,
        name: normalizeHtmlKeyName(chord.key),
        shift: chord.shiftKey,
        super: chord.metaKey,
      },
    })),
    commands: values.map((chord) => ({
      name: `reserved/${chord.id}`,
      run: (context: CommandContext<HTMLElement, HtmlKeymapEvent>) => {
        const event = context.event.originalEvent;
        if (event?.defaultPrevented || event?.isComposing) return false;
        supervise(() =>
          remote.invokeReservedChord(chord.id, event?.repeat ?? false),
        );
        return undefined;
      },
    })),
    priority: 1000,
  });
}
