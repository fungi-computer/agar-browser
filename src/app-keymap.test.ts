// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createAppKeymap } from "./internal/app-keymap.js";

/** Presses one key while the page says a person is typing. */
function pressWhileTyping(key: string, event: KeyboardEventInit) {
  const run = vi.fn();
  const keymap = createAppKeymap(document.documentElement);
  try {
    keymap.registerLocal([{ key, run }], () => true);
    const press = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...event,
    });
    document.documentElement.dispatchEvent(press);
    return { ran: run.mock.calls.length, taken: press.defaultPrevented };
  } finally {
    keymap.dispose();
  }
}

it.each([
  ["mod+s", { key: "s", ctrlKey: true }],
  ["Mod+S", { key: "s", ctrlKey: true }],
  ["ctrl+s", { key: "s", ctrlKey: true }],
  ["control+s", { key: "s", ctrlKey: true }],
  ["super+s", { key: "s", metaKey: true }],
  // The library's "meta" is the Alt key.
  ["meta+s", { key: "s", altKey: true }],
  ["alt+s", { key: "s", altKey: true }],
  ["option+s", { key: "s", altKey: true }],
  ["mod+shift+f", { key: "F", ctrlKey: true, shiftKey: true }],
  ["mod+alt+s", { key: "s", ctrlKey: true, altKey: true }],
  ["super+shift+s", { key: "S", metaKey: true, shiftKey: true }],
] satisfies readonly [string, KeyboardEventInit][])(
  "%s runs while a person types",
  (key, event) => {
    expect(pressWhileTyping(key, event)).toEqual({ ran: 1, taken: true });
  },
);

it.each([
  ["j", { key: "j" }],
  ["m", { key: "m" }],
  ["shift+s", { key: "S", shiftKey: true }],
  ["enter", { key: "Enter" }],
] satisfies readonly [string, KeyboardEventInit][])(
  "%s stays text while a person types",
  (key, event) => {
    expect(pressWhileTyping(key, event)).toEqual({ ran: 0, taken: false });
  },
);

it("keeps an App's other shortcuts when one of its keys is malformed", () => {
  const save = vi.fn();
  const keymap = createAppKeymap(document.documentElement);
  try {
    keymap.registerLocal(
      [
        { key: "mod+", run: vi.fn() },
        { key: "mod+s", run: save },
      ],
      () => true,
    );
    document.documentElement.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }),
    );
    expect(save).toHaveBeenCalledOnce();
  } finally {
    keymap.dispose();
  }
});
