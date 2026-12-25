// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAppKeymap } from "./internal/app-keymap-loader.js";
import {
  createLocalBindingState,
  createPreviewCommands,
  createReservedChordState,
  installBrowserBridge,
} from "./internal/browser-bridge.js";

const keymap = loadAppKeymap();

const disposedResult = () => ({
  ok: true as const,
  [Symbol.dispose]() {
    return undefined;
  },
  value: undefined,
});

function createBridgeHarness() {
  const invokeReservedChord = vi.fn(() => Promise.resolve(disposedResult()));
  const remote = {
    invokeReservedChord,
    reportFocus: vi.fn(() => Promise.resolve(disposedResult())),
  };
  const onBroken = vi.fn();
  const dispose = installBrowserBridge({
    chords: createReservedChordState([
      {
        altKey: false,
        ctrlKey: true,
        id: "save",
        key: "k",
        metaKey: false,
        shiftKey: false,
      },
    ]),
    identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
    keymap,
    onBroken,
    remote,
    window,
  });
  return { dispose, invokeReservedChord, onBroken, remote };
}

describe("App SDK browser bridge", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("creates preview commands without a page and attaches them on registration", async () => {
    vi.stubGlobal("document", undefined);
    const commands = createPreviewCommands();
    vi.unstubAllGlobals();
    const press = () => {
      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "j",
      });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const run = vi.fn(() => undefined);
    expect(press()).toBe(false);
    const release = await commands.register(
      {
        category: "Repository",
        title: "Next file",
        id: "next-file",
        projections: { palette: {}, bindings: { values: ["j"] } },
      },
      run,
    );
    expect(press()).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    release();
    expect(press()).toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });

  it("LAW: a real DOM reserved chord is prevented once and invokes the host", async () => {
    const { dispose, invokeReservedChord, onBroken } = createBridgeHarness();
    await keymap;
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "k",
    });
    document.documentElement.dispatchEvent(event);
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(invokeReservedChord).toHaveBeenCalledWith("save", false);
    expect(onBroken).not.toHaveBeenCalled();
    dispose();
  });

  it("LAW: the App layer runs its own chords and bare keys yield to text entry", async () => {
    const bindings = createLocalBindingState();
    const save = vi.fn();
    const next = vi.fn();
    const dispose = installBrowserBridge({
      bindings,
      chords: createReservedChordState([]),
      identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
      keymap,
      onBroken: vi.fn(),
      remote: {
        invokeReservedChord: vi.fn(() => Promise.resolve(disposedResult())),
        reportFocus: vi.fn(() => Promise.resolve(disposedResult())),
      },
      window,
    });
    await keymap;
    bindings.update([
      { key: "ctrl+s", run: save },
      { key: "j", run: next },
    ]);
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ...init,
      });
      input.dispatchEvent(event);
      return event;
    };
    expect(press({ key: "j" }).defaultPrevented).toBe(false);
    expect(next).not.toHaveBeenCalled();
    expect(press({ key: "s", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    input.blur();
    document.documentElement.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "j",
      }),
    );
    expect(next).toHaveBeenCalledOnce();
    bindings.update([]);
    expect(press({ key: "s", ctrlKey: true }).defaultPrevented).toBe(false);
    dispose();
  });

  it("LAW: composing DOM input is not forwarded as a reserved command", async () => {
    const { dispose, invokeReservedChord } = createBridgeHarness();
    await keymap;
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      isComposing: true,
      key: "k",
    });
    document.documentElement.dispatchEvent(event);
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(invokeReservedChord).not.toHaveBeenCalled();
    dispose();
  });

  it("LAW: the App document gaining or losing focus reports it to the host", async () => {
    const settle = () =>
      new Promise<void>((resolve) => {
        queueMicrotask(resolve);
      });
    let focused = false;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const { dispose, remote } = createBridgeHarness();
    await settle();
    expect(remote.reportFocus).toHaveBeenLastCalledWith({
      editing: false,
      surface: null,
    });
    // A click on plain App content focuses the document with no focusin.
    focused = true;
    window.dispatchEvent(new FocusEvent("focus"));
    await settle();
    expect(remote.reportFocus).toHaveBeenLastCalledWith({
      editing: false,
      surface: "surface",
    });
    focused = false;
    window.dispatchEvent(new FocusEvent("blur"));
    await settle();
    expect(remote.reportFocus).toHaveBeenLastCalledWith({
      editing: false,
      surface: null,
    });
    expect(remote.reportFocus).toHaveBeenCalledTimes(3);
    dispose();
    focused = true;
    window.dispatchEvent(new FocusEvent("focus"));
    await settle();
    expect(remote.reportFocus).toHaveBeenCalledTimes(3);
  });

  it("LAW: a blur read while hasFocus is still stale does not hide the next focus", async () => {
    const settle = () =>
      new Promise<void>((resolve) => {
        queueMicrotask(resolve);
      });
    // Inside a blur event the document can still answer hasFocus() as true.
    vi.spyOn(document, "hasFocus").mockImplementation(() => true);
    const { dispose, remote } = createBridgeHarness();
    await settle();
    expect(remote.reportFocus).toHaveBeenLastCalledWith({
      editing: false,
      surface: "surface",
    });
    window.dispatchEvent(new FocusEvent("blur"));
    await settle();
    expect(remote.reportFocus).toHaveBeenLastCalledWith({
      editing: false,
      surface: null,
    });
    // The next click focuses the App again, and the host must hear it.
    window.dispatchEvent(new FocusEvent("focus"));
    await settle();
    expect(remote.reportFocus).toHaveBeenLastCalledWith({
      editing: false,
      surface: "surface",
    });
    expect(remote.reportFocus).toHaveBeenCalledTimes(3);
    dispose();
  });

  it.each(["iframe", "object", "embed", "frame"])(
    "LAW: a blur into the App's own %s does not report the App as unfocused",
    async (tag) => {
      const settle = () =>
        new Promise<void>((resolve) => {
          queueMicrotask(resolve);
        });
      vi.spyOn(document, "hasFocus").mockImplementation(() => true);
      const { dispose, remote } = createBridgeHarness();
      await settle();
      const child = document.createElement(tag);
      child.setAttribute("tabindex", "0");
      document.body.append(child);
      child.focus();
      const reports = remote.reportFocus.mock.calls.length;
      window.dispatchEvent(new FocusEvent("blur"));
      await settle();
      expect(remote.reportFocus.mock.calls.length).toBe(reports);
      child.remove();
      dispose();
    },
  );

  it("LAW: a field left on the way out of the window is not reported as focus", async () => {
    const field = document.body.appendChild(document.createElement("input"));
    // The browser still says so while the keyboard is on its way out.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { dispose, remote } = createBridgeHarness();
    field.focus();
    await vi.waitFor(() => {
      expect(remote.reportFocus).toHaveBeenLastCalledWith({
        editing: true,
        surface: "surface",
      });
    });
    remote.reportFocus.mockClear();
    field.blur();
    window.dispatchEvent(new Event("blur"));
    await new Promise((done) => window.setTimeout(done, 5));
    expect(remote.reportFocus.mock.calls).toEqual([
      [{ editing: false, surface: null }],
    ]);
    // Leaving a field inside the App is still reported.
    window.dispatchEvent(new Event("focus"));
    await new Promise((done) => window.setTimeout(done, 5));
    field.focus();
    field.blur();
    await vi.waitFor(() => {
      expect(remote.reportFocus).toHaveBeenLastCalledWith({
        editing: false,
        surface: "surface",
      });
    });
    dispose();
  });

  it("LAW: a keyboard that comes straight back returns to its field", async () => {
    const field = document.body.appendChild(document.createElement("input"));
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { dispose } = createBridgeHarness();
    const lose = () => {
      field.focus();
      field.blur();
      window.dispatchEvent(new Event("blur"));
    };
    const back = async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((done) => window.setTimeout(done, 5));
      return document.activeElement;
    };
    lose();
    expect(await back()).toBe(field);
    // A press on the App's own ground chooses to leave the field.
    lose();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(await back()).toBe(document.body);
    // Later it is a new visit.
    lose();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 5_000);
    expect(await back()).toBe(document.body);
    vi.mocked(Date.now).mockRestore();
    lose();
    dispose();
    expect(await back()).toBe(document.body);
  });

  it("LAW: synchronous initial focus failure is queued after bridge construction", async () => {
    const failure = new Error("private focus data");
    const failureLog = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const reportFocus = vi.fn(() => {
      throw failure;
    });
    const onBroken = vi.fn();
    const invokeReservedChord = vi.fn();
    const dispose = installBrowserBridge({
      chords: createReservedChordState([]),
      identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
      keymap,
      onBroken,
      remote: { invokeReservedChord, reportFocus },
      window,
    });
    expectQueuedFailure(reportFocus, onBroken);
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(reportFocus).toHaveBeenCalledOnce();
    expect(onBroken).toHaveBeenCalledOnce();
    expect(onBroken).toHaveBeenCalledWith(failure);
    const entry: unknown = JSON.parse(String(failureLog.mock.calls[0]?.[0]));
    expect(entry).toMatchObject({
      source: "agar",
      operation: "browser-bridge.host-call",
      failureKind: "Error",
      reason: "internal",
      cause: { kind: "error", name: "Error" },
    });
    expect(entry).toHaveProperty(
      "ref",
      expect.stringMatching(/^[a-f0-9-]{36}$/u),
    );
    expect(JSON.stringify(failureLog.mock.calls)).not.toContain(
      "private focus data",
    );
    dispose();
    dispatchAfterDispose();
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(reportFocus).toHaveBeenCalledOnce();
    expect(invokeReservedChord).not.toHaveBeenCalled();
  });
});

function dispatchAfterDispose(): void {
  document.documentElement.dispatchEvent(
    new FocusEvent("focusin", { bubbles: true }),
  );
  document.documentElement.dispatchEvent(
    new FocusEvent("focusout", { bubbles: true }),
  );
  document.documentElement.dispatchEvent(
    new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "k",
    }),
  );
}

function expectQueuedFailure(
  reportFocus: ReturnType<typeof vi.fn>,
  onBroken: ReturnType<typeof vi.fn>,
): void {
  expect(reportFocus).not.toHaveBeenCalled();
  expect(onBroken).not.toHaveBeenCalled();
}
