/**
 * WHY: this module carries the whole keymap library, about 23 KB of gzip that
 * no first view needs. Only `app-keymap-loader.ts` may import it, and only
 * dynamically, so it stays out of every App's first load.
 */
import { type CommandContext, Keymap } from "@opentui/keymap";
import * as addons from "@opentui/keymap/addons";
import {
  createHtmlKeymapHost,
  htmlEventMatchResolver,
  type HtmlKeymapEvent,
  normalizeHtmlKeyName,
} from "@opentui/keymap/html";
import type { ReservedChord } from "@fungi.computer/agar/host-contract";
import { keySequenceMs } from "./key-sequence.js";

/** One of the App's own command bindings, run locally inside the iframe. */
export type LocalBinding = Readonly<{
  /** Keymap binding string, e.g. `mod+s`. */
  key: string;
  /** Run the command's own handler with keyboard origin. */
  run: () => void;
}>;

/** The page's shortcuts. Each `register` returns the function that removes it. */
export type AppKeymap = Readonly<{
  /** Host-reserved chords; they win over the App's own bindings. */
  registerReserved(
    chords: readonly Readonly<ReservedChord>[],
    invoke: (id: string, repeat: boolean) => void,
  ): () => void;
  /**
   * The App's own bindings. Text entry is a mode; bare keys yield to typing,
   * modifier chords still run.
   */
  registerLocal(
    bindings: readonly LocalBinding[],
    editing: () => boolean,
  ): () => void;
  dispose(): void;
}>;

export function createAppKeymap(documentElement: HTMLElement): AppKeymap {
  const lifetime = new AbortController();
  const keymap = new Keymap<HTMLElement, HtmlKeymapEvent>(
    Object.assign(createHtmlKeymapHost(documentElement), {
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
      }, keySequenceMs);
  });
  return {
    registerReserved: (chords, invoke) =>
      registerReservedLayer(keymap, chords, invoke),
    registerLocal: (bindings, editing) =>
      registerLocalLayer(keymap, bindings, editing),
    dispose: () => {
      clearTimeout(timeout);
      unsubscribe();
      escape();
      lifetime.abort();
    },
  };
}

function registerLocalLayer(
  keymap: Keymap<HTMLElement, HtmlKeymapEvent>,
  bindings: readonly LocalBinding[],
  editing: () => boolean,
): () => void {
  const assigned = new Set<string>();
  const values = bindings.filter(({ key }) => {
    if (key.startsWith("<leader>")) return false;
    const sequence = keymap.parseKeySequence(key);
    if (sequence.length === 0) {
      console.warn("Unknown App shortcut", key);
      return false;
    }
    const id = JSON.stringify(sequence.map((part) => part.match));
    if (assigned.has(id)) {
      console.warn("Conflicting App shortcut", key);
      return false;
    }
    assigned.add(id);
    return true;
  });
  const bareCommands = new Set<string>();
  const release = keymap.registerLayer({
    bindings: values.map((binding, index) => ({
      cmd: `app/${String(index)}`,
      key: binding.key,
    })),
    commands: values.map((binding, index) => {
      const name = `app/${String(index)}`;
      return {
        name,
        // A sequence must yield before OpenTUI consumes its prefix.
        enabled: () => !bareCommands.has(name) || !editing(),
        run: (context: CommandContext<HTMLElement, HtmlKeymapEvent>) => {
          const event = context.event.originalEvent;
          if (event?.defaultPrevented || event?.isComposing) return false;
          if (bareCommands.has(name) && event?.target instanceof Element) {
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
  // `mod` is Ctrl or Command only once registered: parsing the key text alone
  // reads "mod+s" as the letter m, and Save would then yield to typing.
  const registered = keymap.getCommandBindings({
    visibility: "registered",
    commands: values.map((_, index) => `app/${String(index)}`),
  });
  for (const [name, bindings] of registered) {
    // A key the library cannot read is logged there and has no binding.
    const first = bindings.at(0)?.sequence[0].stroke;
    if (first !== undefined && !first.ctrl && !first.meta && !first.super)
      bareCommands.add(name);
  }
  return release;
}

function registerReservedLayer(
  keymap: Keymap<HTMLElement, HtmlKeymapEvent>,
  chords: readonly Readonly<ReservedChord>[],
  invoke: (id: string, repeat: boolean) => void,
): () => void {
  return keymap.registerLayer({
    bindings: chords.map((chord) => ({
      cmd: `reserved/${chord.id}`,
      key: {
        ctrl: chord.ctrlKey,
        meta: chord.altKey,
        name: normalizeHtmlKeyName(chord.key),
        shift: chord.shiftKey,
        super: chord.metaKey,
      },
    })),
    commands: chords.map((chord) => ({
      name: `reserved/${chord.id}`,
      run: (context: CommandContext<HTMLElement, HtmlKeymapEvent>) => {
        const event = context.event.originalEvent;
        if (event?.defaultPrevented || event?.isComposing) return false;
        invoke(chord.id, event?.repeat ?? false);
        return undefined;
      },
    })),
    priority: 1000,
  });
}
