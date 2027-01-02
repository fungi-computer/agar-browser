import { computerList, computerWriteFile } from "@fungi.computer/agar/computer";
import * as z from "zod";
import { defineCapability } from "@fungi.computer/agar";
import {
  rpcHandleSchema,
  rpcMethod,
  rpcDataSchema,
} from "@fungi.computer/agar/rpc";
// @vitest-environment jsdom
import {
  APP_PROTOCOL_VERSION,
  APP_CONNECT_TYPE,
  APP_READY_TYPE,
  rpcSuccess,
} from "@fungi.computer/agar/host-contract";
import type {
  AppConnectMessage,
  AppHostRpc,
  AppReadyMessage,
} from "@fungi.computer/agar/host-contract";
import {
  newMessagePortRpcSession,
  RpcTarget,
  RpcStub,
} from "@fungi.computer/capnweb";
import { expect, it, vi } from "vitest";
import { WhistleActionError } from "@fungi.computer/whistle";

import type { CapabilityContract } from "@fungi.computer/agar";
import type { AppCommand } from "@fungi.computer/agar";
import type { NoticeInput } from "@fungi.computer/agar";
import type { AppNavigationState } from "@fungi.computer/agar";
import type { WhistleJsonValue } from "@fungi.computer/whistle";

import { connectApp } from "./connect.js";
import { AppError } from "@fungi.computer/agar/errors";
import {
  connectAppHost,
  type AppHost,
  type AppHostHandlers,
} from "@fungi.computer/agar/host";
import { createAppSurfaceCommandHost } from "@fungi.computer/nacre/command-host";
import { createReservedChordState } from "./internal/browser-bridge.js";
import { createCapabilityDirectory } from "./internal/capabilities.js";
import { disposeRpcValue } from "@fungi.computer/agar/host-contract";
import { createAppCommands } from "./internal/commands.js";
import {
  parseCommand,
  parseConnect,
  parseReservedChords,
  parseVoidResult,
} from "@fungi.computer/agar/host-contract";
import { createReadonlyStore } from "@fungi.computer/agar/host-contract";

type TestWindowMessage =
  | AppConnectMessage
  | AppReadyMessage
  | { readonly protocolVersion: 1; readonly type: "fungi.app.ready" };

const messageTargets = new WeakMap<IframeWindow, string[]>();

class IframeWindow extends EventTarget {
  readonly document = globalThis.document;
  parent: IframeWindow = this;
  peer?: IframeWindow;

  constructor(public origin: string) {
    super();
    messageTargets.set(this, []);
  }

  postMessage(
    message: TestWindowMessage,
    targetOrigin: string,
    transfer?: Transferable[],
  ): void {
    messageTargets.get(this)?.push(targetOrigin);
    const source = this.peer;
    if (!source) throw new Error("Fake window peer is missing");
    const event = new MessageEvent<TestWindowMessage>("message");
    Object.defineProperties(event, {
      data: { value: message },
      origin: { value: source.origin },
      ports: { value: transfer?.filter(isMessagePort) ?? [] },
      source: { value: source },
    });
    this.dispatchEvent(event);
  }
}

function asBrowserWindow(value: IframeWindow): Window {
  // SAFETY: this host double supplies a real Document plus native EventTarget,
  // parent/source identity and the transferred MessagePort operations under test.
  return value as Window;
}

class LoopbackTarget extends RpcTarget {
  ping(): string {
    return "pong";
  }

  [Symbol.dispose](): void {
    return undefined;
  }
}

function isMessagePort(value: Transferable): value is MessagePort {
  return value instanceof MessagePort;
}

it.each(["https://app.example", "null"])(
  "LAW: valid %s ready → connect → RPC connect resolves once",
  async (origin) => {
    const host = new IframeWindow("https://host.example");
    const app = new IframeWindow(origin);
    app.parent = host;
    app.peer = host;
    host.peer = app;
    const originalWindow = replaceWindow(app);
    try {
      const hostPromise = connectAppHost({
        appWindow: asBrowserWindow(app),
        expectedAppOrigin: app.origin,
        handlers: {
          invokeReservedChord: () => Promise.resolve(undefined),
          onDisconnect: () => Promise.resolve(undefined),
          openNavigation: () => Promise.resolve(undefined),
          registerCommands: () =>
            Promise.resolve({
              update: () => undefined,
              dispose: () => undefined,
            }),
          reportFocus: () => Promise.resolve(undefined),
          reportAgentSessionSelection: () => Promise.resolve(undefined),
          notify: () => Promise.resolve(undefined),
          clearNotice: () => Promise.resolve(undefined),
        },
        hostWindow: asBrowserWindow(host),
        launch: {
          capabilities: [],
          context: {
            value: {
              computerId: null,
              focus: { editing: false, surface: null },
              openRequest: null,
              visibility: "visible",
            },
            version: 0,
          },
          identity: {
            appId: "app",
            releaseId: "release",
            surfaceId: "surface",
          },
          lifecycle: { value: "connected", version: 0 },
          reservedChords: { value: [], version: 0 },
          theme: { value: "dark", version: 0 },
        },
      });
      const root = await connectApp({ host: "parent" });
      const mounted = await hostPromise;
      expect(root.identity.appId).toBe("app");
      expect(messageTargets.get(app)).toEqual([
        origin === "null" ? "*" : origin,
      ]);
      expect(messageTargets.get(host)).toEqual(["*", "*", "*", "*"]);
      await expectDuplicateMountRejected(app, host);
      disposePair(root, mounted);
    } finally {
      restoreWindow(originalWindow);
    }
  },
);

it("LAW: a page retries its handshake when the replacement host starts listening late", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("null");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  try {
    const appPromise = connectApp({ host: "parent" });
    expect(messageTargets.get(host)).toEqual(["*", "*", "*", "*"]);
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      hostWindow: asBrowserWindow(host),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      launch: mountedLaunch(),
    });
    const root = await appPromise;
    const mounted = await hostPromise;
    expect(messageTargets.get(host)?.length).toBeGreaterThan(2);
    expect(root.identity.appId).toBe("app");
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: an unadvertised silent or automatic check never invokes an old App's ordinary guard", async () => {
  const guard = vi.fn(() => true);
  class PreviousClient extends RpcTarget {
    requestClose() {
      return Promise.resolve(rpcSuccess(guard()));
    }
    updateContext() {
      return Promise.resolve(rpcSuccess(undefined));
    }
    disconnect() {
      return Promise.resolve(rpcSuccess(undefined));
    }
  }
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  host.peer = app;
  app.peer = host;
  let peer: RpcStub<AppHostRpc> | undefined;
  let port: MessagePort | undefined;
  app.addEventListener("message", (event) => {
    if (!(event instanceof MessageEvent)) return;
    const message = parseConnect(event.data);
    port = event.ports.at(0);
    if (!port) throw new Error("Missing connection port");
    peer = newMessagePortRpcSession<AppHostRpc>(port, new PreviousClient());
    void peer.connect({
      epoch: message.epoch,
      protocolVersion: message.protocolVersion,
    });
  });
  const waiting = connectAppHost({
    appWindow: asBrowserWindow(app),
    hostWindow: asBrowserWindow(host),
    expectedAppOrigin: app.origin,
    handlers: mountedHandlers(),
    launch: mountedLaunch(),
  });
  host.postMessage(
    { type: APP_READY_TYPE, protocolVersion: APP_PROTOCOL_VERSION },
    "*",
  );
  const mounted = await waiting;
  try {
    expect(mounted.silentClose).toBe(false);
    expect(await mounted.requestClose("silent")).toBe(false);
    expect(await mounted.requestClose("automatic")).toBe(false);
    expect(guard).not.toHaveBeenCalled();
    expect(await mounted.requestClose()).toBe(true);
    expect(guard).toHaveBeenCalledOnce();
  } finally {
    mounted.dispose();
    if (peer) disposeRpcValue(peer);
    port?.close();
  }
});

it("LAW: a new App still connects to a previous strict, one-argument host", async () => {
  const connected = vi.fn();
  class PreviousHost extends RpcTarget {
    connect(value: unknown) {
      // The old host strictly parsed this object. Support must not add a key.
      connected(
        z
          .strictObject({
            epoch: z.string(),
            protocolVersion: z.literal(APP_PROTOCOL_VERSION),
          })
          .parse(value),
      );
      return Promise.resolve(rpcSuccess(mountedLaunch()));
    }
    disconnect() {
      return Promise.resolve(rpcSuccess(undefined));
    }
  }
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const channel = new MessageChannel();
  const peer = newMessagePortRpcSession(channel.port1, new PreviousHost());
  host.addEventListener(
    "message",
    () => {
      app.postMessage(
        {
          type: APP_CONNECT_TYPE,
          epoch: "previous-host-epoch",
          protocolVersion: APP_PROTOCOL_VERSION,
        },
        "*",
        [channel.port2],
      );
    },
    { once: true },
  );
  try {
    const root = await connectApp({ host: "parent" });
    expect(root.identity.appId).toBe("app");
    expect(connected).toHaveBeenCalledOnce();
    root.dispose();
  } finally {
    disposeRpcValue(peer);
    channel.port1.close();
    channel.port2.close();
    restoreWindow(originalWindow);
  }
});

it("LAW: the App owns one close consultation and release restores host close", async () => {
  const clock = vi.spyOn(Date, "now");
  const listing = Promise.withResolvers<undefined>();
  const reports: unknown[] = [];
  class Listing extends RpcTarget {
    async list() {
      await listing.promise;
      return { path: "/", entries: [], nextOffset: null };
    }
  }
  let closeFails = false;
  class Writer extends RpcTarget {
    write() {
      return Promise.resolve();
    }
    close() {
      return closeFails
        ? Promise.reject(new Error("Close failed"))
        : Promise.resolve();
    }
  }
  class Files extends RpcTarget {
    open() {
      return Promise.resolve(new Writer());
    }
  }
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        reportAgentActivity: (activity) => {
          reports.push(activity);
          return Promise.resolve();
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: {
        ...mountedLaunch(),
        capabilities: [
          { ...computerList, handle: new Listing() },
          { ...computerWriteFile, handle: new Files() },
        ],
      },
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    expect(await mounted.requestClose()).toBe(true);
    expect(mounted.silentClose).toBe(true);
    expect(await mounted.requestClose("silent")).toBe(false);
    expect(await mounted.requestUpdate()).toBeUndefined();
    const text = root.window.onRecoverUnsavedText(() => [
      { title: "Note", text: "A new edit" },
    ]);
    expect(await mounted.requestClose("silent")).toBe(false);
    text();
    const silentGuard = root.window.onBeforeClose(
      (mode) => mode === "automatic",
    );
    const otherEditor = root.window.onRecoverUnsavedText(() => [
      { title: "Instructions", text: "An unsent edit outside the composer" },
    ]);
    expect(await mounted.requestClose("automatic")).toBe(false);
    otherEditor();
    const report = root.ui.reportAgentActivity?.bind(root.ui);
    if (report === undefined)
      throw new Error("Missing Agent activity reporting");
    await report({
      agentId: "fern",
      sessionId: "answer",
      phase: "responding",
      chosen: true,
    });
    expect(await mounted.requestClose("silent")).toBe(true);
    expect(await mounted.requestClose("automatic")).toBe(false);
    await report(null);
    silentGuard();
    expect(await mounted.requestClose("automatic")).toBe(false);
    let mayClose = true;
    const accept = root.window.onBeforeClose(() => mayClose);
    const activity = {
      agentId: "agent",
      sessionId: "session",
      phase: "waiting",
      chosen: true,
    } as const;
    await root.ui.reportAgentActivity?.({ ...activity, busy: false });
    const result = root.capabilities
      .require(computerList)
      .list({ path: "/", limit: 1, offset: 0 });
    expect(await mounted.requestClose("silent")).toBe(false);
    expect(await mounted.requestClose("automatic")).toBe(false);
    listing.resolve(undefined);
    await result;
    expect(await mounted.requestClose("automatic")).toBe(false);
    clock.mockReturnValue(Date.now() + 5_001);
    expect(await mounted.requestClose("automatic")).toBe(true);
    expect(reports.at(-1)).toEqual(activity);
    await root.ui.reportAgentActivity?.(activity);
    expect(await mounted.requestClose("automatic")).toBe(false);
    await root.ui.reportAgentActivity?.({ ...activity, busy: true });
    expect(await mounted.requestClose("automatic")).toBe(false);
    await root.ui.reportAgentActivity?.({ ...activity, busy: false });
    expect(await mounted.requestClose("automatic")).toBe(true);
    // Even an empty edit (deleting saved text), including across a shadow
    // boundary, supplements an otherwise positive App guard. Blur is no save.
    const container = document.createElement("div");
    const shadow = container.attachShadow({ mode: "open" });
    const field = document.createElement("textarea");
    field.value = "Previously saved text";
    shadow.append(field);
    document.body.append(container);
    field.focus();
    field.value = "";
    field.dispatchEvent(
      new InputEvent("input", { bubbles: true, composed: true }),
    );
    field.blur();
    expect(await mounted.requestClose("automatic")).toBe(false);
    expect(await mounted.requestUpdate()).toBeUndefined();
    container.remove();
    // The field is gone, but the person typed a moment ago and may go on: no
    // move by itself. Their own Update is not held by that.
    expect(await mounted.requestClose("automatic")).toBe(false);
    expect(await mounted.requestClose("silent")).toBe(true);
    clock.mockReturnValue(Date.now() + 5_001);
    expect(await mounted.requestClose("automatic")).toBe(true);
    // Opening a returned writer pins safety even before bytes start, and
    // closing it still leaves the conservative recent-I/O cooldown.
    const writer = await root.capabilities
      .require(computerWriteFile)
      .open({ path: "/photo" });
    clock.mockReturnValue(Date.now() + 5_001);
    expect(await mounted.requestClose("automatic")).toBe(false);
    expect(await mounted.requestClose("silent")).toBe(false);
    expect(await mounted.requestUpdate()).toBeUndefined();
    closeFails = true;
    await expect(writer.close()).rejects.toThrow();
    clock.mockReturnValue(Date.now() + 5_001);
    expect(await mounted.requestClose("automatic")).toBe(false);
    closeFails = false;
    await writer.close();
    writer[Symbol.dispose]();
    expect(await mounted.requestClose("automatic")).toBe(false);
    clock.mockReturnValue(Date.now() + 5_001);
    expect(await mounted.requestClose("automatic")).toBe(true);
    const media = document.createElement("audio");
    const playing = vi.spyOn(media, "paused", "get").mockReturnValue(false);
    document.body.append(media);
    expect(await mounted.requestClose("automatic")).toBe(false);
    expect(await mounted.requestUpdate()).toBeUndefined();
    media.remove();
    playing.mockRestore();
    const embedded = document.createElement("iframe");
    document.body.append(embedded);
    expect(await mounted.requestClose("automatic")).toBe(false);
    expect(await mounted.requestUpdate()).toBeUndefined();
    embedded.remove();
    mayClose = false;
    expect(await mounted.requestClose("automatic")).toBe(false);
    accept();
    const release = root.window.onBeforeClose(() => false);
    expect(() => root.window.onBeforeClose(() => true)).toThrow(
      "already owns a close consultation",
    );
    expect(await mounted.requestClose()).toBe(false);
    expect(await mounted.requestClose("silent")).toBe(false);
    release();
    release();
    expect(await mounted.requestClose()).toBe(true);
    const throwing = root.window.onBeforeClose(() => {
      throw new Error("An editor could not establish safety");
    });
    expect(await mounted.requestClose("automatic")).toBe(false);
    expect(await mounted.requestClose("silent")).toBe(false);
    expect(await mounted.requestUpdate()).toBeUndefined();
    throwing();
    disposePair(root, mounted);
  } finally {
    clock.mockRestore();
    restoreWindow(originalWindow);
  }
});

it("LAW: local unsaved-text recovery reads the App's live drafts without a server capability call", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    let text = "An unsent message";
    const release = root.window.onRecoverUnsavedText(() => [
      { title: "Unsent message", text },
    ]);
    expect(await mounted.recoverUnsavedText()).toEqual([
      { title: "Unsent message", text: "An unsent message" },
    ]);
    text = "My latest unsent message";
    expect(await mounted.recoverUnsavedText()).toEqual([
      { title: "Unsent message", text: "My latest unsent message" },
    ]);
    const releaseSecond = root.window.onRecoverUnsavedText(() =>
      Promise.resolve([{ title: "Edited file", text: "My unsaved file" }]),
    );
    expect(await mounted.recoverUnsavedText()).toEqual([
      { title: "Unsent message", text: "My latest unsent message" },
      { title: "Edited file", text: "My unsaved file" },
    ]);
    release();
    expect(await mounted.recoverUnsavedText()).toEqual([
      { title: "Edited file", text: "My unsaved file" },
    ]);
    releaseSecond();
    expect(await mounted.recoverUnsavedText()).toEqual([]);
    const releaseFailure = root.window.onRecoverUnsavedText(() => {
      throw new Error("Editor recovery failed");
    });
    await expect(mounted.recoverUnsavedText()).rejects.toBeInstanceOf(AppError);
    releaseFailure();
    expect(await mounted.recoverUnsavedText()).toEqual([]);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: stored text holds no window, and unsaved text refuses every consultation", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    root.window.onBeforeClose(() => true);
    let text = "Saved already";
    let stored = true;
    root.window.onRecoverUnsavedText(() => [
      {
        title: "Unsent message",
        text,
        stored: stored ? { field: null } : undefined,
      },
    ]);
    await expect(mounted.requestClose("automatic")).resolves.toBe(true);
    await expect(mounted.requestUpdate()).resolves.toBe(true);
    await expect(mounted.requestUpdate("silent")).resolves.toBe(true);
    // It can still be copied out, without the note that it is stored.
    expect(await mounted.recoverUnsavedText()).toStrictEqual([
      { title: "Unsent message", text: "Saved already" },
    ]);
    stored = false;
    await expect(mounted.requestClose("automatic")).resolves.toBe(false);
    await expect(mounted.requestUpdate()).resolves.toBe(false);
    await expect(mounted.requestUpdate("silent")).resolves.toBe(false);
    stored = true;
    text = "";
    expect(await mounted.recoverUnsavedText()).toStrictEqual([]);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: a running answer never makes a page Update uncertain", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    root.window.onBeforeClose(() => true);
    await root.ui.reportAgentActivity?.({
      agentId: "fern",
      sessionId: "session",
      phase: "responding",
      chosen: true,
    });
    await expect(mounted.requestClose("automatic")).resolves.toBe(false);
    await expect(mounted.requestUpdate()).resolves.toBe(true);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: navigation reports reach the host parsed and Back reaches its one owner", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const reports: AppNavigationState[] = [];
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        reportNavigation: (state: AppNavigationState) => {
          reports.push(state);
          return Promise.resolve();
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    expect(await mounted.requestBack()).toBe(false);

    await root.window.navigation.publish({
      canGoBack: true,
      canGoForward: false,
      title: "  Leaderboard ",
    });
    await root.window.navigation.publish({
      canGoBack: false,
      canGoForward: false,
      title: "   ",
    });
    expect(reports).toEqual([
      { canGoBack: true, canGoForward: false, title: "Leaderboard" },
      { canGoBack: false, canGoForward: false },
    ]);
    const crumbs = [
      { id: "app", label: "Trellis" },
      {
        id: "wf",
        label: "Storyboard",
        siblings: [{ id: "b", label: "Other" }],
      },
    ];
    await root.window.navigation.publish({
      canGoBack: false,
      canGoForward: false,
      crumbs,
      primary: [{ id: "run", label: "Run", variant: "primary" }],
      menu: [{ id: "fork", label: "Fork", disabled: true }],
      status: [{ id: "valid", label: "Valid", tone: "success" }],
    });
    expect(reports.pop()).toEqual({
      canGoBack: false,
      canGoForward: false,
      crumbs,
      primary: [{ id: "run", label: "Run", variant: "primary" }],
      menu: [{ id: "fork", label: "Fork", disabled: true }],
      status: [{ id: "valid", label: "Valid", tone: "success" }],
    });
    const activated: unknown[] = [];
    await expect(
      mounted.activateNavigation({ kind: "crumb", crumbId: "app" }),
    ).resolves.toBe(false);
    const releaseActivation = root.window.navigation.onActivate(
      (activation) => {
        activated.push(activation);
        return true;
      },
    );
    expect(() => root.window.navigation.onActivate(() => false)).toThrow();
    await expect(
      mounted.activateNavigation({
        kind: "crumb",
        crumbId: "wf",
        siblingId: "b",
      }),
    ).resolves.toBe(true);
    await expect(
      mounted.activateNavigation({ kind: "action", actionId: "run" }),
    ).resolves.toBe(true);
    // Stale or disabled targets never reach the App.
    for (const stale of [
      { kind: "crumb", crumbId: "gone" },
      { kind: "crumb", crumbId: "wf", siblingId: "nope" },
      { kind: "action", actionId: "fork" },
      { kind: "action", actionId: "gone" },
    ] as const)
      await expect(mounted.activateNavigation(stale)).resolves.toBe(false);
    expect(activated).toEqual([
      { kind: "crumb", crumbId: "wf", siblingId: "b" },
      { kind: "action", actionId: "run" },
    ]);
    releaseActivation();
    await expect(
      root.window.navigation.publish({
        canGoBack: false,
        canGoForward: false,
        crumbs: [
          crumbs[0] ?? { id: "x", label: "x" },
          crumbs[0] ?? { id: "x", label: "x" },
        ],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await root.window.navigation.publish({
      canGoBack: false,
      canGoForward: false,
    });
    reports.pop();
    await expect(
      root.window.navigation.publish({
        canGoBack: true,
        canGoForward: false,
        title: "x".repeat(81),
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(reports).toHaveLength(2);

    let backs = 0;
    const release = root.window.navigation.onBack(() => {
      backs += 1;
      return true;
    });
    expect(() => root.window.navigation.onBack(() => true)).toThrow(
      "already owns Back requests",
    );
    expect(await mounted.requestBack()).toBe(true);
    expect(backs).toBe(1);

    // The browser's own back key inside the App is App Back, never history.
    const altLeft = () => {
      const event = new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        altKey: true,
        cancelable: true,
      });
      app.dispatchEvent(event);
      return event;
    };
    expect(altLeft().defaultPrevented).toBe(true);
    await Promise.resolve();
    expect(backs).toBe(1);
    await root.window.navigation.publish({
      canGoBack: true,
      canGoForward: false,
    });
    expect(altLeft().defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(backs).toBe(2);
    });
    release();
    release();
    expect(await mounted.requestBack()).toBe(false);

    // Forward mirrors Back: its own owner, request and browser inputs.
    expect(await mounted.requestForward()).toBe(false);
    let forwards = 0;
    const releaseForward = root.window.navigation.onForward(() => {
      forwards += 1;
      return true;
    });
    expect(() => root.window.navigation.onForward(() => true)).toThrow(
      "already owns Forward requests",
    );
    expect(await mounted.requestForward()).toBe(true);
    expect(forwards).toBe(1);
    const altRight = () => {
      const event = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        altKey: true,
        cancelable: true,
      });
      app.dispatchEvent(event);
      return event;
    };
    expect(altRight().defaultPrevented).toBe(true);
    await Promise.resolve();
    expect(forwards).toBe(1);
    await root.window.navigation.publish({
      canGoBack: false,
      canGoForward: true,
    });
    expect(reports.pop()).toEqual({ canGoBack: false, canGoForward: true });
    expect(altRight().defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(forwards).toBe(2);
    });
    releaseForward();
    releaseForward();
    expect(await mounted.requestForward()).toBe(false);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: abort during the real host ready wait releases the mount", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  const controller = new AbortController();
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: mountedHandlers(),
    hostWindow: asBrowserWindow(host),
    launch: mountedLaunch(),
    signal: controller.signal,
  });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
  const secondController = new AbortController();
  const second = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: mountedHandlers(),
    hostWindow: asBrowserWindow(host),
    launch: mountedLaunch(),
    signal: secondController.signal,
  });
  secondController.abort();
  await expect(second).rejects.toMatchObject({ code: "CANCELLED" });
});

it("bootstrap snapshots are frozen while capability handles stay live", async () => {
  const channel = new MessageChannel();
  const remote = newMessagePortRpcSession<LoopbackTarget>(channel.port1);
  const peer = newMessagePortRpcSession(channel.port2, new LoopbackTarget());
  const contract: CapabilityContract<{ ping(): Promise<string> }> =
    defineCapability(
      "example",
      1,
      rpcHandleSchema({
        ping: rpcMethod(
          rpcDataSchema(
            z.unknown().transform((value) => z.string().parse(value)),
          ),
        ),
      }),
    );
  const controller = createCapabilityDirectory([
    { handle: remote, id: contract.id, version: contract.version },
  ]);
  expect(await controller.directory.require(contract).ping()).toBe("pong");
  controller.disconnect();
  expect(() => controller.directory.require(contract)).toThrow(AppError);
  disposeRpcValue(remote);
  disposeRpcValue(peer);
  channel.port1.close();
  channel.port2.close();
});

it("LAW: real host fact publication is newer-only and updates retained stores before listeners", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    const seen: string[] = [];
    root.context.subscribe((value) =>
      seen.push(
        `context:${value.computerId ?? "none"}:${value.visibility}:${root.context.get().visibility}`,
      ),
    );
    root.theme.subscribe((value) => seen.push(`theme:${value}`));
    root.lifecycle.subscribe((value) => seen.push(`lifecycle:${value}`));
    await publishFactSequence(mounted);
    expect(seen).toEqual([
      "context:computer-a:hidden:hidden",
      "theme:latte",
      "theme:mocha",
      "lifecycle:suspended",
      "lifecycle:connected",
    ]);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: real command registration is acknowledged, invoked, unregistered, and disposed once", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  let invoke:
    | ((input: {
        origin: "keyboard" | "programmatic";
        arguments?: import("@fungi.computer/whistle").WhistleJsonValue;
        signal?: AbortSignal;
      }) => Promise<
        import("@fungi.computer/whistle").WhistleJsonValue | undefined
      >)
    | undefined;
  let disposed = 0;
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          invoke = (value) => input.invoke("save", value);
          return Promise.resolve({
            update: () => undefined,
            dispose: () => {
              disposed += 1;
              throw new Error("disposer failed");
            },
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    const calls: string[] = [];
    const unregister = await root.commands.register(
      { category: "editor", id: "save", title: "Save" },
      (input) => {
        calls.push(input.origin);
        return undefined;
      },
    );
    await invoke?.({ origin: "keyboard" });
    expect(calls).toEqual(["keyboard"]);
    unregister();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(disposed).toBe(0);
    root.dispose();
    mounted.dispose();
    expect(disposed).toBe(1);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("carries Whistle metadata and JSON results while hiding host correlation IDs", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  let invoke:
    | ((input: {
        readonly arguments?: import("@fungi.computer/whistle").WhistleJsonValue;
        readonly origin: import("@fungi.computer/whistle").WhistleExecutionOrigin;
        readonly signal?: AbortSignal;
      }) => Promise<
        import("@fungi.computer/whistle").WhistleJsonValue | undefined
      >)
    | undefined;
  let received: Parameters<NonNullable<typeof invoke>>[0] | undefined;
  let command: AppCommand | undefined;
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          command = input.commands[0];
          invoke = (value) => input.invoke("save", value);
          return Promise.resolve({
            update: () => undefined,
            dispose: () => undefined,
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    await root.commands.register(
      {
        id: "save",
        title: "Save",
        category: "editor",
        description: "Save the current document",
        projections: { menu: { order: 2 } },
        action: {
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
          presentation: { type: "form", submitLabel: "Save" },
        },
        availability: { status: "unavailable", reason: "Read-only" },
      },
      (input) => {
        received = input;
        return { saved: true };
      },
    );
    expect(command).toMatchObject({
      id: "save",
      projections: { menu: { order: 2 } },
      action: { presentation: { type: "form", submitLabel: "Save" } },
      availability: { status: "unavailable", reason: "Read-only" },
    });
    const result = await invoke?.({
      origin: "menu",
      arguments: { path: "README.md" },
    });
    expect(result).toEqual({ saved: true });
    expect(received).toMatchObject({
      origin: "menu",
      arguments: { path: "README.md" },
    });
    expect(received?.signal).toBeInstanceOf(AbortSignal);
    expect(received).not.toHaveProperty("commandId");
    expect(received).not.toHaveProperty("requestId");
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("carries portable Whistle action failures through the command envelope", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  let invoke:
    | ((input: {
        readonly origin: import("@fungi.computer/whistle").WhistleExecutionOrigin;
        readonly signal?: AbortSignal;
      }) => Promise<WhistleJsonValue | undefined>)
    | undefined;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          invoke = (value) => input.invoke("fail", value);
          return Promise.resolve({
            update: () => undefined,
            dispose: () => undefined,
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    await root.commands.register(
      { category: "test", id: "fail", title: "Fail" },
      () => {
        throw new WhistleActionError("conflict", "Cannot save", {
          itemId: "doc-1",
        });
      },
    );
    await expect(invoke?.({ origin: "agent" })).rejects.toMatchObject({
      name: "WhistleActionError",
      code: "conflict",
      message: "Cannot save",
      details: { itemId: "doc-1" },
    });
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("rolls back a rejected aggregate update and leaves the lease authoritative", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  let active: string[] = [];
  let disposed = 0;
  let invoke:
    | ((
        commandId: string,
        input: {
          readonly origin: "programmatic";
          readonly signal?: AbortSignal;
        },
      ) => Promise<WhistleJsonValue | undefined>)
    | undefined;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          invoke = input.invoke;
          active = input.commands.map((command) => command.id);
          return Promise.resolve({
            update: (commands: readonly AppCommand[]) => {
              active = commands.map((command) => command.id);
              if (commands.length === 2) throw new Error("stale update");
            },
            dispose: () => {
              disposed += 1;
            },
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    const first = root.commands.register(
      { category: "test", id: "save", title: "Save" },
      () => undefined,
    );
    const second = root.commands.register(
      { category: "test", id: "next", title: "Next" },
      () => undefined,
    );
    const unregister = await first;
    await expect(second).rejects.toMatchObject({ code: "HOST_FAILURE" });
    expect(active).toEqual(["save"]);
    await expect(
      Promise.resolve().then(() =>
        invoke?.("next", { origin: "programmatic" }),
      ),
    ).rejects.toMatchObject({ code: "DISCONNECTED" });
    unregister();
    for (let attempt = 0; attempt < 20 && active.length !== 0; attempt++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(active).toEqual([]);
    disposePair(root, mounted);
    expect(disposed).toBe(2);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("drops an acknowledged callback when a mutating unregister update fails", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  let active: string[] = [];
  let disposed = 0;
  let invoke:
    | ((
        commandId: string,
        input: {
          readonly origin: "programmatic";
          readonly signal?: AbortSignal;
        },
      ) => Promise<WhistleJsonValue | undefined>)
    | undefined;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          invoke = input.invoke;
          active = input.commands.map((command) => command.id);
          return Promise.resolve({
            update: (commands: readonly AppCommand[]) => {
              active = commands.map((command) => command.id);
              if (commands.length === 0) throw new Error("stale removal");
            },
            dispose: () => {
              disposed += 1;
            },
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    const unregister = await root.commands.register(
      { category: "test", id: "save", title: "Save" },
      () => undefined,
    );
    unregister();
    for (let attempt = 0; attempt < 20 && disposed === 0; attempt++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(active).toEqual([]);
    expect(disposed).toBe(1);
    await expect(
      Promise.resolve().then(() =>
        invoke?.("save", { origin: "programmatic" }),
      ),
    ).rejects.toMatchObject({ code: "DISCONNECTED" });
    disposePair(root, mounted);
    expect(disposed).toBe(1);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("does not promote a pending command after reentrant mount disposal", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  let active: string[] = [];
  let disposed = 0;
  let mounted: AppHost | undefined;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          active = input.commands.map((command) => command.id);
          return Promise.resolve({
            update: (commands: readonly AppCommand[]) => {
              active = commands.map((command) => command.id);
              if (commands.length === 2) mounted?.dispose();
            },
            dispose: () => {
              disposed += 1;
              active = [];
            },
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    mounted = await hostPromise;
    await root.commands.register(
      { category: "test", id: "save", title: "Save" },
      () => undefined,
    );
    await expect(
      root.commands.register(
        { category: "test", id: "next", title: "Next" },
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "HOST_FAILURE" });
    expect(active).toEqual([]);
    expect(disposed).toBe(1);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("terminalizes the mount when a failed update cannot recover its generation", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  let active: string[] = [];
  let registrations = 0;
  let disposed = 0;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          registrations += 1;
          if (registrations === 2) throw new Error("recovery failed");
          active = input.commands.map((command) => command.id);
          return Promise.resolve({
            update: (commands: readonly AppCommand[]) => {
              active = commands.map((command) => command.id);
              throw new Error("stale update");
            },
            dispose: () => {
              disposed += 1;
              active = [];
            },
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    await root.commands.register(
      { category: "test", id: "save", title: "Save" },
      () => undefined,
    );
    await expect(
      root.commands.register(
        { category: "test", id: "next", title: "Next" },
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "HOST_FAILURE" });
    for (let attempt = 0; attempt < 20; attempt++) {
      if (root.lifecycle.get() === "disposed") break;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    expect(root.lifecycle.get()).toBe("disposed");
    expect(active).toEqual([]);
    expect(disposed).toBe(1);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: concurrent same-ID registration reserves one host slot and one owner", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const pendingRegistration: (() => void)[] = [];
  let resolveRegistrationStarted: (() => void) | undefined;
  const registrationStarted = new Promise<void>((resolve) => {
    resolveRegistrationStarted = resolve;
  });
  let disposerCount = 0;
  let cleanup: (() => void) | undefined;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: async () =>
          new Promise<{
            update: (commands: readonly AppCommand[]) => void;
            dispose: () => void;
          }>((resolve) => {
            resolveRegistrationStarted?.();
            pendingRegistration.push(() => {
              resolve({
                update: () => undefined,
                dispose: () => {
                  disposerCount += 1;
                },
              });
            });
          }),
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    cleanup = () => {
      disposePair(root, mounted);
    };
    const command = { category: "editor", id: "save", title: "Save" };
    const first = root.commands.register(command, () =>
      Promise.resolve(undefined),
    );
    const second = root.commands.register(command, () =>
      Promise.resolve(undefined),
    );

    await expect(second).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await registrationStarted;
    expect(pendingRegistration).toHaveLength(1);
    pendingRegistration[0]?.();
    const unregister = await first;
    unregister();
    await expectRelease(root, mounted, () => disposerCount, 0);
    expect(disposerCount).toBe(1);
  } finally {
    cleanup?.();
    restoreWindow(originalWindow);
  }
});

it("LAW: synchronous command supervision isolates a throwing fatal callback", async () => {
  const unused = () => {
    throw new Error("Unexpected host method in command supervision test");
  };
  const target: AppHostRpc = {
    requestComputerChoice: unused,
    requestBrowserAction: unused,
    connect: unused,
    invokeReservedChord: unused,
    openNavigation: unused,
    reportStatus: unused,
    requestAppPermissions: unused,
    openSetup: unused,
    openTeamBilling: unused,
    creditNoticeFacts: unused,
    openDesktopSettings: unused,
    reportFocus: unused,
    reportNavigation: unused,
    reportAgentActivity: unused,
    reportApprovalPreview: unused,
    reportAgentSessionSelection: unused,
    notify: unused,
    clearNotice: unused,
    showToast: unused,
    registerCommand: () =>
      Promise.resolve({ ok: true, value: { commandId: "app/save" } }),
    unregisterCommand: unused,
  };
  using stub = new RpcStub(target);
  // Inject the synchronous transport throw before RPC dispatch, retaining the
  // maintained stub for the successful registration and its result ownership.
  const remote = new Proxy(stub, {
    get(target, property) {
      if (property === "unregisterCommand")
        return () => {
          throw new Error("transport failed");
        };
      if (property === "registerCommand") return target.registerCommand;
      throw new Error("Unexpected stub property in command supervision test");
    },
  });
  let fatalCalls = 0;
  const controller = createAppCommands(
    remote,
    () => undefined,
    () => {
      fatalCalls += 1;
      throw new Error("fatal callback failed");
    },
  );
  const unregister = await controller.commands.register(
    { category: "editor", id: "save", title: "Save" },
    () => Promise.resolve(undefined),
  );
  expect(() => {
    unregister();
  }).not.toThrow();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(fatalCalls).toBe(1);
  controller.dispose();
});

it("LAW: mounted command namespace enforces cap, duplicates, cancellation, and release", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const invocations = new Map<
    string,
    (input: {
      origin: "keyboard" | "programmatic";
      arguments?: import("@fungi.computer/whistle").WhistleJsonValue;
      signal?: AbortSignal;
    }) => Promise<
      import("@fungi.computer/whistle").WhistleJsonValue | undefined
    >
  >();
  let disposerCount = 0;
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          const update = (commands: readonly AppCommand[]) => {
            for (const command of commands)
              invocations.set(command.id, (value) =>
                input.invoke(command.id, value),
              );
          };
          return Promise.resolve({
            update,
            dispose: () => {
              disposerCount += 1;
            },
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    const unregister: (() => void)[] = [];
    for (let index = 0; index < 128; index++) {
      unregister.push(
        await root.commands.register(
          {
            category: "test",
            id: `command-${String(index)}`,
            title: "Command",
          },
          () => Promise.resolve(undefined),
        ),
      );
    }
    await expect(
      root.commands.register(
        { category: "test", id: "overflow", title: "Overflow" },
        () => Promise.resolve(undefined),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(invocations.get("command-0")).toBeDefined();
    await expect(
      root.commands.register(
        { category: "test", id: "command-0", title: "Duplicate" },
        () => Promise.resolve(undefined),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    unregister[0]();
    await expectRelease(root, mounted, () => disposerCount, 0);
    expect(disposerCount).toBe(1);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: a command key reads availability when pressed, not the registered snapshot", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const handler = vi.fn(() => undefined);
  const hostPromise = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: mountedHandlers(),
    hostWindow: asBrowserWindow(host),
    launch: mountedLaunch(),
  });
  const root = await connectApp({ host: "parent" });
  const mounted = await hostPromise;
  try {
    // Registered while clean; the edit that makes Save available lands
    // before the App republishes its catalog.
    let dirty = false;
    await root.commands.register(
      {
        availability: { status: "unavailable", reason: "Nothing to save." },
        category: "editor",
        id: "save",
        title: "Save",
        projections: { bindings: { values: ["ctrl+s"] } },
      },
      handler,
      () =>
        dirty
          ? { status: "available" }
          : { status: "unavailable", reason: "Nothing to save." },
    );
    const press = () => {
      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        key: "s",
      });
      document.documentElement.dispatchEvent(event);
      return event;
    };
    // Unavailable now: the chord stays the App's, so the browser's Save Page
    // does not run, and the command does not.
    expect(press().defaultPrevented).toBe(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(handler).not.toHaveBeenCalled();
    dirty = true;
    expect(press().defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalledOnce();
    });
  } finally {
    disposePair(root, mounted);
    restoreWindow(originalWindow);
  }
});

it("LAW: a command key pressed while its command re-registers runs once the host accepts it", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const first = vi.fn(() => undefined);
  const second = vi.fn(() => undefined);
  const hostPromise = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: mountedHandlers(),
    hostWindow: asBrowserWindow(host),
    launch: mountedLaunch(),
  });
  const root = await connectApp({ host: "parent" });
  const mounted = await hostPromise;
  try {
    const save = {
      category: "editor",
      id: "save",
      title: "Save",
      projections: { bindings: { values: ["ctrl+s"] } },
    };
    const release = await root.commands.register(save, first, () => ({
      status: "available",
    }));
    // An App republishes its catalog as its state changes: the old command
    // goes and its replacement registers over the host round trip. A key
    // pressed in between is the replacement's, not the browser's.
    release();
    const replaced = root.commands.register(save, second, () => ({
      status: "available",
    }));
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "s",
    });
    document.documentElement.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await replaced;
    await vi.waitFor(() => {
      expect(second).toHaveBeenCalledOnce();
    });
    expect(first).not.toHaveBeenCalled();
  } finally {
    disposePair(root, mounted);
    restoreWindow(originalWindow);
  }
});

/** A connected App and host pair for the key laws, with host handlers to override. */
async function keyPair(
  handlers: Partial<Parameters<typeof connectAppHost>[0]["handlers"]> = {},
) {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const hostPromise = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: { ...mountedHandlers(), ...handlers },
    hostWindow: asBrowserWindow(host),
    launch: mountedLaunch(),
  });
  const root = await connectApp({ host: "parent" });
  const mounted = await hostPromise;
  return {
    root,
    close() {
      disposePair(root, mounted);
      restoreWindow(originalWindow);
    },
  };
}

const saveKey = {
  category: "editor",
  id: "save",
  title: "Save",
  projections: { bindings: { values: ["ctrl+s"] } },
};

function pressCtrlS(): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    key: "s",
  });
  document.documentElement.dispatchEvent(event);
  return event;
}

it("LAW: two key presses while a command registers run once each, in press order", async () => {
  const pair = await keyPair();
  try {
    const runs: number[] = [];
    let next = 0;
    const registering = pair.root.commands.register(
      saveKey,
      () => {
        runs.push(next++);
        return undefined;
      },
      () => ({ status: "available" }),
    );
    expect(pressCtrlS().defaultPrevented).toBe(true);
    expect(pressCtrlS().defaultPrevented).toBe(true);
    await registering;
    await vi.waitFor(() => {
      expect(runs).toEqual([0, 1]);
    });
  } finally {
    pair.close();
  }
});

it("LAW: a key press whose command fails to register is reported, not dropped", async () => {
  const notify = vi.fn<(notice: NoticeInput) => Promise<undefined>>(() =>
    Promise.resolve(undefined),
  );
  const pair = await keyPair({
    notify,
    registerCommands: () =>
      Promise.reject(
        new AppError("The host has no room for commands", {
          code: "HOST_FAILURE",
          retryable: false,
        }),
      ),
  });
  try {
    const handler = vi.fn(() => undefined);
    const registering = pair.root.commands.register(saveKey, handler, () => ({
      status: "available",
    }));
    // The press is consumed, so the browser's own Save Page did not run.
    expect(pressCtrlS().defaultPrevented).toBe(true);
    await expect(registering).rejects.toThrow();
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledOnce();
    });
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      tone: "error",
      title: "Save did not run",
    });
    expect(handler).not.toHaveBeenCalled();
  } finally {
    pair.close();
  }
});

it("LAW: a key press is not run when its command is unavailable once registered", async () => {
  const pair = await keyPair();
  try {
    let available = true;
    const handler = vi.fn(() => undefined);
    const registering = pair.root.commands.register(saveKey, handler, () =>
      available
        ? { status: "available" }
        : { status: "unavailable", reason: "Nothing to save." },
    );
    expect(pressCtrlS().defaultPrevented).toBe(true);
    available = false;
    await registering;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(handler).not.toHaveBeenCalled();
  } finally {
    pair.close();
  }
});

it.each([
  { platform: "Linux x86_64", mod: "ctrlKey", other: "metaKey" },
  { platform: "MacIntel", mod: "metaKey", other: "ctrlKey" },
] as const)(
  "LAW: mod+s saves with $mod on $platform, and $other leaves the key alone",
  async ({ platform, mod, other }) => {
    const platformGetter = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue(platform);
    const host = new IframeWindow("https://host.example");
    const app = new IframeWindow("https://app.example");
    app.parent = host;
    app.peer = host;
    host.peer = app;
    const originalWindow = replaceWindow(app);
    const handler = vi.fn(() => undefined);
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    try {
      await root.commands.register(
        {
          category: "editor",
          id: "save",
          title: "Save",
          projections: { bindings: { values: ["mod+s"] } },
        },
        handler,
        () => ({ status: "available" }),
      );
      const press = (modifier: "ctrlKey" | "metaKey") => {
        const event = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          [modifier]: true,
          key: "s",
        });
        document.documentElement.dispatchEvent(event);
        return event;
      };
      expect(press(other).defaultPrevented).toBe(false);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(handler).not.toHaveBeenCalled();
      expect(press(mod).defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(handler).toHaveBeenCalledOnce();
      });
    } finally {
      disposePair(root, mounted);
      restoreWindow(originalWindow);
      platformGetter.mockRestore();
    }
  },
);

it.each(["unregister", "dispose"] as const)(
  "LAW: %s cancels a running local key command and refuses its queued successor",
  async (release) => {
    const host = new IframeWindow("https://host.example");
    const app = new IframeWindow("https://app.example");
    app.parent = host;
    app.peer = host;
    host.peer = app;
    const originalWindow = replaceWindow(app);
    const finished = Promise.withResolvers<undefined>();
    const signals: AbortSignal[] = [];
    const handler = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return finished.promise;
    });
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    try {
      const unregister = await root.commands.register(
        {
          category: "editor",
          id: "save",
          title: "Save",
          projections: { bindings: { values: ["ctrl+s"] } },
        },
        handler,
      );
      const press = () => {
        const event = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          key: "s",
        });
        document.documentElement.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      };
      press();
      await vi.waitFor(() => {
        expect(handler).toHaveBeenCalledOnce();
      });
      expect(signals[0]?.aborted).toBe(false);
      press();
      if (release === "unregister") unregister();
      else root.dispose();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(signals[0]?.aborted).toBe(true);
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      finished.resolve(undefined);
      disposePair(root, mounted);
      restoreWindow(originalWindow);
    }
  },
);

it("LAW: an aborted mounted command sends the exact request cancellation and releases it", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  let invoke:
    | ((input: {
        origin: "keyboard" | "programmatic";
        arguments?: import("@fungi.computer/whistle").WhistleJsonValue;
        signal?: AbortSignal;
      }) => Promise<
        import("@fungi.computer/whistle").WhistleJsonValue | undefined
      >)
    | undefined;
  const aborted = new Set<string>();
  const originalWindow = replaceWindow(app);
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: (input) => {
          invoke = (value) => input.invoke("cancel", value);
          return Promise.resolve({
            update: () => undefined,
            dispose: () => undefined,
          });
        },
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    await root.commands.register(
      { category: "test", id: "cancel", title: "Cancel" },
      (input) => {
        const id =
          input.arguments !== undefined &&
          Array.isArray(input.arguments) &&
          input.arguments[0] === "first"
            ? "first"
            : "second";
        return new Promise<undefined>((resolve) => {
          input.signal.addEventListener(
            "abort",
            () => {
              aborted.add(id);
              resolve(undefined);
            },
            { once: true },
          );
        });
      },
    );
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = invoke?.({
      origin: "programmatic",
      arguments: ["first"],
      signal: firstController.signal,
    });
    const second = invoke?.({
      origin: "programmatic",
      arguments: ["second"],
      signal: secondController.signal,
    });
    firstController.abort();
    await first;
    expect(aborted).toEqual(new Set(["first"]));
    expect(second).toBeDefined();
    secondController.abort();
    await second;
    expect(aborted).toEqual(new Set(["first", "second"]));
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: graceful remote teardown publishes the terminal history and permits a later epoch", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: app,
  });
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    const history: string[] = [];
    root.lifecycle.subscribe((value) => history.push(value));
    await mounted.disconnect();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(history).toEqual(["disconnected", "disposing", "disposed"]);

    const nextHostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    const nextRoot = await connectApp({ host: "parent" });
    const nextHost = await nextHostPromise;
    expect(nextRoot.lifecycle.get()).toBe("connected");
    nextRoot.dispose();
    nextHost.dispose();
  } finally {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    });
  }
});

it("throwing store subscriber is warned and does not block later publication", () => {
  const store = createReadonlyStore(0);
  const seen: number[] = [];
  store.subscribe(() => {
    throw new Error("subscriber failed");
  });
  store.subscribe((value) => seen.push(value));
  expect(() => {
    store.update(1);
  }).not.toThrow();
  expect(seen).toEqual([1]);
});

it("malformed success/error envelopes become bounded PROTOCOL errors", () => {
  expect(() =>
    parseVoidResult({ extra: 1, ok: true, value: undefined }),
  ).toThrow(AppError);
  expect(() => parseVoidResult({ ok: true, value: "not void" })).toThrow(
    AppError,
  );
});

it("LAW: a broken transferred port before RPC connect rejects instead of hanging", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  // Cap'n Web's MessagePort transport treats a received null as an
  // owner-issued close/brokenness signal. A raw MessagePort.close() emits
  // nothing to the peer and is intentionally not observable here.
  app.addEventListener("message", (event) => {
    if (event instanceof MessageEvent) event.ports[0]?.postMessage(null);
  });
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: mountedHandlers(),
    hostWindow: asBrowserWindow(host),
    launch: mountedLaunch(),
  });
  app.parent.postMessage(
    { protocolVersion: APP_PROTOCOL_VERSION, type: "fungi.app.ready.v5" },
    host.origin,
  );
  await expect(pending).rejects.toMatchObject({ code: "DISCONNECTED" });
});

/* Schema cardinality is covered by the real mounted registration probes. */
it("hostile aggregate bounds reject at the schema door", () => {
  expect(() =>
    parseReservedChords(
      Array.from({ length: 65 }, (_, i) => ({
        altKey: false,
        ctrlKey: false,
        id: String(i),
        key: "K",
        metaKey: false,
        shiftKey: false,
      })),
    ),
  ).toThrow(AppError);
  expect(() =>
    parseCommand({
      projections: {
        bindings: { values: Array.from({ length: 17 }, () => "K") },
      },
      category: "x",
      id: "c",
      title: "C",
    }),
  ).toThrow(AppError);
});

it("capability controller disposal is terminal", () => {
  const channel = new MessageChannel();
  const remote = newMessagePortRpcSession<LoopbackTarget>(channel.port1);
  const peer = newMessagePortRpcSession(channel.port2, new LoopbackTarget());
  const controller = createCapabilityDirectory([
    { handle: remote, id: "x", version: 1 },
  ]);
  controller.disconnect();
  expect(() =>
    controller.directory.require(
      defineCapability(
        "x",
        1,
        rpcHandleSchema({
          ping: rpcMethod(
            rpcDataSchema(
              z.unknown().transform((value) => z.string().parse(value)),
            ),
          ),
        }),
      ),
    ),
  ).toThrow(AppError);
  disposeRpcValue(remote);
  disposeRpcValue(peer);
  channel.port1.close();
  channel.port2.close();
});

it("command metadata remains semantic", () => {
  const command = parseCommand({
    category: "editor",
    id: "save",
    title: "Save",
  });
  expect(command.id).toBe("save");
  expect(Object.isFrozen(command)).toBe(true);
  expect(() =>
    parseCommand({ category: "editor", id: "  ", title: "Save" }),
  ).toThrow(AppError);
  expect(() =>
    parseCommand({ category: "editor", id: "save:other", title: "Save" }),
  ).toThrow(AppError);
  expect(() =>
    parseCommand({
      category: "editor",
      id: "save",
      title: "Save",
      projections: { bindings: { values: ["  "] } },
    }),
  ).toThrow(AppError);
});

it("reserved-chord subscription disposer releases callback ownership", () => {
  const chords = createReservedChordState([]);
  let updates = 0;
  const off = chords.subscribe(() => updates++);
  chords.update([]);
  expect(updates).toBe(1);
  off();
  chords.update([]);
  expect(updates).toBe(1);
});

it("store teardown history remains ordered", () => {
  const store = createReadonlyStore("connected");
  const history: string[] = [];
  store.subscribe((value) => history.push(value));
  store.update("disconnected");
  store.update("disposing");
  store.update("disposed");
  expect(history).toEqual(["disconnected", "disposing", "disposed"]);
});
function disposePair(
  root: { dispose(): void },
  mounted: { dispose(): void },
): void {
  root.dispose();
  mounted.dispose();
}

async function expectDuplicateMountRejected(
  app: IframeWindow,
  host: IframeWindow,
): Promise<void> {
  await expect(connectApp({ host: "parent" })).rejects.toMatchObject({
    code: "IDENTITY",
  });
  await expect(
    connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: mountedHandlers(),
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    }),
  ).rejects.toMatchObject({ code: "IDENTITY" });
}

async function expectRelease(
  root: { dispose(): void },
  mounted: { dispose(): void },
  count: () => number,
  expected: number,
): Promise<void> {
  for (let attempt = 0; attempt < 20 && count() !== expected; attempt++)
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(count()).toBe(expected);
  disposePair(root, mounted);
}

function mountedHandlers() {
  return {
    invokeReservedChord: () => Promise.resolve(undefined),
    onDisconnect: () => Promise.resolve(undefined),
    openNavigation: () => Promise.resolve(undefined),
    registerCommands: () =>
      Promise.resolve({ update: () => undefined, dispose: () => undefined }),
    reportFocus: () => Promise.resolve(undefined),
    reportAgentSessionSelection: () => Promise.resolve(undefined),
    notify: () => Promise.resolve(undefined),
    clearNotice: () => Promise.resolve(undefined),
  };
}

function mountedLaunch() {
  return {
    capabilities: [],
    context: {
      value: {
        computerId: null,
        focus: { editing: false, surface: null },
        openRequest: null,
        visibility: "visible" as const,
      },
      version: 0,
    },
    identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
    lifecycle: { value: "connected" as const, version: 0 },
    reservedChords: { value: [], version: 0 },
    theme: { value: "dark", version: 0 },
  };
}

async function publishFactSequence(
  mounted: Pick<
    AppHost,
    "updateContext" | "updateLifecycle" | "updateReservedChords" | "updateTheme"
  >,
): Promise<void> {
  await mounted.updateContext({
    value: {
      computerId: "computer-a",
      focus: { editing: false, surface: null },
      openRequest: null,
      visibility: "hidden",
    },
    version: 1,
  });
  await mounted.updateTheme({ value: "latte", version: 1 });
  await mounted.updateTheme({ value: "stale", version: 1 });
  await mounted.updateTheme({ value: "mocha", version: 2 });
  await mounted.updateLifecycle({ value: "suspended", version: 1 });
  await mounted.updateLifecycle({ value: "connected", version: 1 });
  await mounted.updateLifecycle({ value: "connected", version: 2 });
  await mounted.updateReservedChords({ value: [], version: 1 });
  await mounted.updateReservedChords({ value: [], version: 1 });
  await mounted.updateReservedChords({
    value: [
      {
        altKey: false,
        ctrlKey: true,
        id: "save",
        key: "k",
        metaKey: false,
        shiftKey: false,
      },
    ],
    version: 2,
  });
}

function replaceWindow(value: IframeWindow): Window {
  const original = globalThis.window;
  Object.defineProperty(globalThis, "window", { configurable: true, value });
  return original;
}

function restoreWindow(value: Window): void {
  Object.defineProperty(globalThis, "window", { configurable: true, value });
}

it("LAW: permission requests cross the host boundary decoded and bounded", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const requests: unknown[] = [];
  const setups: unknown[] = [];
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        invokeReservedChord: () => Promise.resolve(undefined),
        onDisconnect: () => Promise.resolve(undefined),
        openNavigation: () => Promise.resolve(undefined),
        requestAppPermissions: (input) => {
          requests.push(input);
          return Promise.resolve("granted");
        },
        openSetup: (need) => {
          setups.push(need);
          return Promise.resolve("opened");
        },
        registerCommands: () =>
          Promise.resolve({
            update: () => undefined,
            dispose: () => undefined,
          }),
        reportFocus: () => Promise.resolve(undefined),
        reportAgentSessionSelection: () => Promise.resolve(undefined),
        notify: () => Promise.resolve(undefined),
        clearNotice: () => Promise.resolve(undefined),
      },
      hostWindow: asBrowserWindow(host),
      launch: {
        capabilities: [],
        context: {
          value: {
            computerId: null,
            focus: { editing: false, surface: null },
            visibility: "visible",
            openRequest: null,
          },
          version: 0,
        },
        identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
        lifecycle: { value: "connected", version: 0 },
        reservedChords: { value: [], version: 0 },
        theme: { value: "dark", version: 0 },
      },
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    await expect(
      root.ui.requestAppPermissions({
        agents: ["agent.manage", "agent.list", "agent.manage"],
      }),
    ).resolves.toBe("granted");
    expect(requests).toEqual([
      { agents: ["agent.manage", "agent.list"], computers: [] },
    ]);
    await expect(
      root.ui.requestAppPermissions({
        // @ts-expect-error an undeclared right never reaches the host
        agents: ["computer.execute"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(requests).toHaveLength(1);
    await expect(
      root.ui.requestAppPermissions({
        git: ["git.repository"],
        workflows: ["workflow.run", "workflow.arm", "workflow.run"],
        events: ["app.events.emit"],
        generation: ["llm.generation", "media.generation", "media.share"],
      }),
    ).resolves.toBe("granted");
    expect(requests[1]).toEqual({
      agents: [],
      computers: [],
      git: ["git.repository"],
      workflows: ["workflow.run", "workflow.arm"],
      events: ["app.events.emit"],
      generation: ["llm.generation", "media.generation", "media.share"],
    });
    await expect(
      root.ui.requestAppPermissions({
        // @ts-expect-error a right the grant catalog does not name never reaches the host
        workflows: ["workflow.delete"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(requests).toHaveLength(2);
    await expect(root.ui.openSetup("model")).resolves.toBe("opened");
    expect(setups).toEqual(["model"]);
    await expect(
      // @ts-expect-error only the four named needs can be opened
      root.ui.openSetup("billing"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(setups).toHaveLength(1);
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

it("LAW: an App's status items reach its window decoded and bounded, and actions come back", async () => {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const reports: unknown[] = [];
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        invokeReservedChord: () => Promise.resolve(undefined),
        onDisconnect: () => Promise.resolve(undefined),
        openNavigation: () => Promise.resolve(undefined),
        reportStatus: (items) => {
          reports.push(items);
          return Promise.resolve();
        },
        reportAgentActivity: (activity) => {
          reports.push(activity);
          return Promise.resolve();
        },
        registerCommands: () =>
          Promise.resolve({
            update: () => undefined,
            dispose: () => undefined,
          }),
        reportFocus: () => Promise.resolve(undefined),
        reportAgentSessionSelection: () => Promise.resolve(undefined),
        notify: () => Promise.resolve(undefined),
        clearNotice: () => Promise.resolve(undefined),
      },
      hostWindow: asBrowserWindow(host),
      launch: {
        capabilities: [],
        context: {
          value: {
            computerId: null,
            focus: { editing: false, surface: null },
            visibility: "visible",
            openRequest: null,
          },
          version: 0,
        },
        identity: { appId: "app", releaseId: "release", surfaceId: "surface" },
        lifecycle: { value: "connected", version: 0 },
        reservedChords: { value: [], version: 0 },
        theme: { value: "dark", version: 0 },
      },
    });
    const root = await connectApp({ host: "parent" });
    const mounted = await hostPromise;
    const items = [
      { kind: "text", id: "state", text: "open", tone: "success" },
      { kind: "button", id: "ports", text: "Ports", count: 2 },
      {
        kind: "button",
        id: "activity",
        text: "Activity",
        count: 1,
        tone: "warning",
        busy: true,
      },
      { kind: "toggle", id: "preview", text: ":5173", pressed: true },
      {
        kind: "menu",
        id: "folder",
        text: "media",
        options: [{ id: "/media", text: "/media", checked: true }],
      },
      { kind: "text", id: "save", text: "All changes saved", end: true },
    ] as const;
    const activity = {
      agentId: "agent",
      sessionId: "session",
      phase: "responding",
      chosen: true,
    } as const;
    const releaseGuard = root.window.onBeforeClose(() => true);
    await root.ui.reportAgentActivity?.(activity);
    expect(await mounted.requestClose("automatic")).toBe(false);
    await expect(
      root.ui.reportAgentActivity?.({
        ...activity,
        // @ts-expect-error the phases are a closed set
        phase: "dancing",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(reports).toEqual([activity]);
    await root.ui.reportAgentActivity?.(null);
    expect(await mounted.requestClose("automatic")).toBe(true);
    releaseGuard();
    reports.length = 0;
    await root.ui.reportStatus(items);
    expect(reports).toEqual([items]);
    await expect(
      root.ui.reportStatus([
        { kind: "text", id: "long", text: "x".repeat(81) },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      root.ui.reportStatus(
        Array.from({ length: 7 }, (_, index) => ({
          kind: "text" as const,
          id: String(index),
          text: "item",
        })),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      root.ui.reportStatus([
        { kind: "text", id: "same", text: "one" },
        { kind: "text", id: "same", text: "two" },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      root.ui.reportStatus([
        { kind: "text", id: "spoof", text: "Computer: \u202eoiduts" },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    for (const hidden of ["\u2028", "\u2029", "\u200b", "\ufeff", "\u061c"])
      await expect(
        root.ui.reportStatus([
          { kind: "text", id: "hidden", text: `Studio${hidden}` },
        ]),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      root.ui.reportStatus([
        {
          kind: "menu",
          id: "menu",
          text: "Pick",
          options: [
            { id: "same", text: "One" },
            { id: "same", text: "Two" },
          ],
        },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(reports).toHaveLength(1);
    await root.ui.reportStatus(items);
    reports.pop();

    // Nothing owns actions yet: the host hears that nothing acted.
    await expect(mounted.activateStatus({ itemId: "ports" })).resolves.toBe(
      false,
    );
    const actions: unknown[] = [];
    const release = root.ui.onStatusAction((action) => {
      actions.push(action);
      return true;
    });
    expect(() => root.ui.onStatusAction(() => false)).toThrow();
    await expect(
      mounted.activateStatus({ itemId: "folder", optionId: "/media" }),
    ).resolves.toBe(true);
    expect(actions).toEqual([{ itemId: "folder", optionId: "/media" }]);
    // The App session checks each action against what the App declares now,
    // even when the shell's copy is stale.
    for (const stale of [
      { itemId: "state" },
      { itemId: "gone" },
      { itemId: "folder", optionId: "nope" },
      { itemId: "folder" },
      { itemId: "ports", optionId: "/media" },
    ])
      await expect(mounted.activateStatus(stale)).resolves.toBe(false);
    await root.ui.reportStatus([
      { kind: "button", id: "ports", text: "Ports", disabled: true },
    ]);
    await expect(mounted.activateStatus({ itemId: "ports" })).resolves.toBe(
      false,
    );
    expect(actions).toHaveLength(1);
    release();
    await expect(mounted.activateStatus({ itemId: "ports" })).resolves.toBe(
      false,
    );
    disposePair(root, mounted);
  } finally {
    restoreWindow(originalWindow);
  }
});

const declaredCommands = [
  {
    id: "new-draft",
    title: "New Draft",
    category: "File",
    projections: { palette: { order: 0 } },
  },
  {
    id: "save",
    title: "Save",
    category: "File",
    projections: {
      bindings: { values: ["mod+s"], order: 1 },
      palette: { order: 1 },
    },
  },
] satisfies readonly AppCommand[];
const undeclaredCommand = {
  id: "go-to-file",
  title: "Go to File",
  category: "File",
  projections: {
    bindings: { values: ["mod+p"], order: 2 },
    palette: { order: 2 },
  },
} satisfies AppCommand;

/** One App connected to the shell's real command host, which can refuse. */
async function withShellCommands(
  run: (shell: {
    readonly root: Awaited<ReturnType<typeof connectApp>>;
    readonly mounted: AppHost;
    readonly palette: () => readonly string[];
    readonly reports: () => readonly string[];
  }) => Promise<void>,
  register: (
    real: AppHostHandlers["registerCommands"],
    close: () => void,
  ) => AppHostHandlers["registerCommands"] = (real) => real,
): Promise<void> {
  const host = new IframeWindow("https://host.example");
  const app = new IframeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = replaceWindow(app);
  const consoleError = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  const commandHost = createAppSurfaceCommandHost();
  const mount = commandHost.mount("installation:inkcap", declaredCommands);
  let mounted: AppHost | undefined;
  let root: Awaited<ReturnType<typeof connectApp>> | undefined;
  try {
    const hostPromise = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: {
        ...mountedHandlers(),
        registerCommands: register(mount.handlers.registerCommands, () =>
          mounted?.dispose(),
        ),
      },
      hostWindow: asBrowserWindow(host),
      launch: mountedLaunch(),
    });
    root = await connectApp({ host: "parent" });
    mounted = await hostPromise;
    await run({
      root,
      mounted,
      palette: () =>
        commandHost.snapshot().palette.map((row) => row.command.id),
      reports: () => consoleError.mock.calls.map(([entry]) => String(entry)),
    });
  } finally {
    root?.dispose();
    mounted?.dispose();
    commandHost.dispose();
    consoleError.mockRestore();
    restoreWindow(originalWindow);
  }
}

it("LAW: the shell refuses one undeclared command, names it, and keeps the others", async () => {
  await withShellCommands(async ({ root, palette, reports }) => {
    const [newDraft, save] = declaredCommands;
    const results = await Promise.allSettled(
      [newDraft, undeclaredCommand, save].map((command) =>
        root.commands.register(command, () => undefined),
      ),
    );
    expect(results).toMatchObject([
      { status: "fulfilled" },
      { status: "rejected", reason: { code: "COMMAND_NOT_DECLARED" } },
      { status: "fulfilled" },
    ]);
    expect(palette()).toEqual(["new-draft", "save"]);
    expect(
      reports().map((entry) =>
        z.record(z.string(), z.json()).parse(JSON.parse(entry)),
      ),
    ).toEqual([
      expect.objectContaining({
        source: "agar",
        operation: "host.command-sync",
        reason: "command_not_declared",
        failureKind: "Error",
        code: "COMMAND_NOT_DECLARED",
        subject: "app/go-to-file",
      }),
    ]);
  });
});

it("LAW: closing an App while a command registers reports no failure", async () => {
  await withShellCommands(
    async ({ root, palette, reports }) => {
      await expect(
        root.commands.register(declaredCommands[0], () => undefined),
      ).rejects.toBeInstanceOf(AppError);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(palette()).toEqual([]);
      expect(reports()).toEqual([]);
    },
    (real, close) => async (input) => {
      const contribution = await real(input);
      close();
      return contribution;
    },
  );
});

it("LAW: a command failure other than the close itself is still reported after closing", async () => {
  await withShellCommands(
    async ({ root, reports }) => {
      await expect(
        root.commands.register(declaredCommands[0], () => undefined),
      ).rejects.toBeInstanceOf(AppError);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(
        reports().map((entry) =>
          z.record(z.string(), z.json()).parse(JSON.parse(entry)),
        ),
      ).toEqual([
        expect.objectContaining({
          source: "agar",
          operation: "host.command-sync",
          reason: "internal",
          failureKind: "Error",
          subject: "app/new-draft",
        }),
      ]);
    },
    (_real, close) => () => {
      close();
      return Promise.reject(new Error("registry broke"));
    },
  );
});
it("matches App sequences without taking their prefix from text entry", async () => {
  const pair = await keyPair();
  const input = document.createElement("input");
  document.body.append(input);
  const press = (key: string) => {
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key,
    });
    document.activeElement?.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    const run = vi.fn(() => undefined);
    await pair.root.commands.register(
      {
        category: "Repository",
        title: "Show code",
        id: "code",
        projections: {
          palette: {},
          bindings: { values: ["gc", "ctrl+x ctrl+s"] },
        },
      },
      run,
    );
    input.focus();
    expect(press("g")).toBe(false);
    expect(press("c")).toBe(false);
    input.blur();
    expect(press("g")).toBe(true);
    press("Escape");
    expect(press("c")).toBe(false);
    expect(press("g")).toBe(true);
    expect(press("c")).toBe(true);
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledOnce();
    });
    const ctrlX = new KeyboardEvent("keydown", {
      key: "x",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.documentElement.dispatchEvent(ctrlX);
    expect(ctrlX.defaultPrevented).toBe(true);
    expect(pressCtrlS().defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(2);
    });
  } finally {
    input.remove();
    pair.close();
  }
});
it("runs bare keys from a focused tab, which keeps only its own Enter", async () => {
  const pair = await keyPair();
  const tab = document.createElement("div");
  tab.setAttribute("role", "tab");
  tab.tabIndex = 0;
  document.body.append(tab);
  const press = (key: string) => {
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key,
    });
    tab.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    const next = vi.fn(() => undefined);
    const open = vi.fn(() => undefined);
    for (const [id, title, key, handler] of [
      ["next-file", "Next file", "j", next],
      ["open-commit", "Open commit", "return", open],
    ] as const)
      await pair.root.commands.register(
        {
          category: "Repository",
          title,
          id,
          projections: { palette: {}, bindings: { values: [key] } },
        },
        handler,
      );
    tab.focus();
    expect(press("j")).toBe(true);
    await vi.waitFor(() => {
      expect(next).toHaveBeenCalledOnce();
    });
    expect(press("Enter")).toBe(false);
    expect(open).not.toHaveBeenCalled();
  } finally {
    tab.remove();
    pair.close();
  }
});
it("leaves bare keys to a plain-text editor and to a field inside a shadow root", async () => {
  const pair = await keyPair();
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "plaintext-only");
  editor.tabIndex = 0;
  const host = document.createElement("div");
  const search = document.createElement("input");
  host.attachShadow({ mode: "open" }).append(search);
  document.body.append(editor, host);
  const press = (target: Element) => {
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "j",
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    await pair.root.commands.register(
      {
        category: "Repository",
        title: "Next file",
        id: "next-file",
        projections: { palette: {}, bindings: { values: ["j"] } },
      },
      () => undefined,
    );
    for (const field of [editor, search]) {
      field.focus();
      expect(press(field)).toBe(false);
      field.blur();
    }
    expect(press(document.body)).toBe(true);
  } finally {
    editor.remove();
    host.remove();
    pair.close();
  }
});
