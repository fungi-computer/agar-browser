// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type CreateAppKeymap,
  loadAppKeymap,
} from "./internal/app-keymap-loader.js";
import { createAppKeymap } from "./internal/app-keymap.js";
import {
  createLocalBindingState,
  createReservedChordState,
  installBrowserBridge,
} from "./internal/browser-bridge.js";

function press(key: string, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key,
    ...init,
  });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event.defaultPrevented;
}

const answered = () =>
  Promise.resolve({
    ok: true as const,
    value: undefined,
    [Symbol.dispose]: () => undefined,
  });

/** A connected App whose shortcut code arrives when the test says so. */
function openApp(keys: readonly string[], page: Window = window) {
  let arrive: (create: CreateAppKeymap) => void = () => undefined;
  const keymap = new Promise<CreateAppKeymap | undefined>((resolve) => {
    arrive = resolve;
  });
  const bindings = createLocalBindingState();
  const ran: string[] = [];
  const dispose = installBrowserBridge({
    bindings,
    chords: createReservedChordState([]),
    identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
    keymap,
    onBroken: vi.fn(),
    remote: { invokeReservedChord: answered, reportFocus: answered },
    window: page,
  });
  // The App registers its commands while the shortcut code is on its way.
  bindings.update(
    keys.map((key) => ({
      key,
      run: () => {
        ran.push(key);
      },
    })),
  );
  return {
    dispose,
    ran,
    arrive: async (create: CreateAppKeymap = createAppKeymap) => {
      arrive(create);
      await keymap;
    },
  };
}

describe("shortcut code that arrives after the App", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("LAW: a key pressed before the code is there belongs to the browser", async () => {
    const app = openApp(["j"]);
    expect(press("j")).toBe(false);
    await app.arrive();
    vi.advanceTimersByTime(1200);
    expect(app.ran).toEqual([]);
    expect(press("j")).toBe(true);
    expect(app.ran).toEqual(["j"]);
    app.dispose();
    expect(press("j")).toBe(false);
  });

  it("LAW: the second key of a sequence never runs another command because the first came too early", async () => {
    const app = openApp(["gi", "i"]);
    expect(press("g")).toBe(false);
    await app.arrive();
    expect(press("i")).toBe(false);
    expect(app.ran).toEqual([]);
    vi.advanceTimersByTime(1200);
    press("g");
    press("i");
    expect(app.ran).toEqual(["gi"]);
    app.dispose();
  });

  it("LAW: someone who keeps typing gets chords as soon as the code is there", async () => {
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    const app = openApp(["ctrl+s"]);
    press("a");
    expect(press("s", { ctrlKey: true })).toBe(false);
    await app.arrive();
    press("b");
    expect(press("s", { ctrlKey: true })).toBe(true);
    expect(app.ran).toEqual(["ctrl+s"]);
    app.dispose();
    field.remove();
  });

  it("LAW: an unreadable shortcut is skipped with a warning and the others keep working", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = openApp(["<space>j", "j"]);
    await app.arrive();
    expect(warn).toHaveBeenCalledWith("Unknown App shortcut", "<space>j");
    expect(press("j")).toBe(true);
    expect(app.ran).toEqual(["j"]);
    app.dispose();
    expect(press("j")).toBe(false);
  });

  it("LAW: an App that closes before the code arrives never gets shortcuts", async () => {
    const app = openApp(["j"]);
    app.dispose();
    await app.arrive();
    expect(press("j")).toBe(false);
    expect(app.ran).toEqual([]);
  });

  it("LAW: an App in another document's window connects and gets its shortcuts", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const page = frame.contentWindow;
    if (page === null) throw new Error("The frame has no window");
    const app = openApp(["j"], page);
    await app.arrive();
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "j",
    });
    page.document.documentElement.dispatchEvent(event);
    expect(app.ran).toEqual(["j"]);
    app.dispose();
    frame.remove();
  });

  it.each([
    { when: "at once", early: false },
    { when: "after an early key", early: true },
  ])(
    "LAW: shortcut code that fails $when is reported and the App stays open",
    async ({ early }) => {
      const report = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const app = openApp(["gi"]);
      if (early) press("g");
      await app.arrive(() => {
        throw new Error("broken shortcut code");
      });
      vi.advanceTimersByTime(1200);
      expect(report).toHaveBeenCalledOnce();
      expect(String(report.mock.calls[0]?.[0])).toContain(
        "browser-bridge.attach-shortcuts",
      );
      expect(press("g")).toBe(false);
      app.dispose();
    },
  );

  it("LAW: a failed load is reported and answers no shortcuts", async () => {
    const report = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const failed = loadAppKeymap(() => Promise.reject(new Error("offline")));
    expect(await failed).toBeUndefined();
    expect(report).toHaveBeenCalledOnce();
    expect(String(report.mock.calls[0]?.[0])).toContain(
      "browser-bridge.load-shortcuts",
    );
  });
});
