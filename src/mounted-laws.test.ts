import * as z from "zod";
import * as Schema from "effect/Schema";
import { QueryObserver } from "@tanstack/react-query";
import {
  capabilityQuery,
  createQueryClient,
  queryKeys,
} from "@fungi.computer/agar/query";
import { defineCapability } from "@fungi.computer/agar";
import {
  rpcHandleSchema,
  rpcMethod,
  rpcDataSchema,
} from "@fungi.computer/agar/rpc";
import type {
  AppReadyMessage,
  AppConnectMessage,
} from "@fungi.computer/agar/host-contract";
import { APP_PROTOCOL_VERSION } from "@fungi.computer/agar/host-contract";
// @vitest-environment jsdom
import { newMessagePortRpcSession, RpcTarget } from "@fungi.computer/capnweb";
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mountApp } from "./react-mount.js";

import type {
  AppHostRpc,
  LegacyToast,
} from "@fungi.computer/agar/host-contract";

const isReadyV4 = Schema.is(
  Schema.Struct({ type: Schema.Literal("fungi.app.ready.v4") }),
);
import type { AppContext } from "@fungi.computer/agar";
import type {
  AppHostFact,
  AppHostReconfiguration,
} from "@fungi.computer/agar/host";

import { connectApp } from "./connect.js";
import { AppError } from "@fungi.computer/agar/errors";
import { appBackend } from "@fungi.computer/agar/backend";
import { agentSessionRead, openAppInbox } from "@fungi.computer/agar/agents";
import {
  type AppHostHandlers,
  connectAppHost,
} from "@fungi.computer/agar/host";
import { disposeRpcValue } from "@fungi.computer/agar/host-contract";
import { rpcSuccess } from "@fungi.computer/agar/host-contract";

it("isolates mounted App contents below body-portaled overlays", () => {
  const element = document.createElement("div");
  document.body.append(element);
  let dispose: (() => void) | undefined;
  try {
    act(() => {
      dispose = mountApp(element, { name: "Overlay host" }, () => null);
    });
    expect(element.style.isolation).toBe("isolate");
  } finally {
    act(() => dispose?.());
    element.remove();
  }
});

class FakeWindow extends EventTarget {
  readonly document = globalThis.document;
  parent: FakeWindow = this;
  peer?: FakeWindow;
  constructor(readonly origin: string) {
    super();
  }
  postMessage(
    data: AppReadyMessage | AppConnectMessage,
    _origin: string,
    transfer?: Transferable[],
  ): void {
    if (!this.peer) throw new Error("missing peer");
    const event = new MessageEvent<AppReadyMessage | AppConnectMessage>(
      "message",
    );
    Object.defineProperties(event, {
      data: { value: data },
      origin: { value: this.peer.origin },
      ports: {
        value: transfer?.filter((item) => item instanceof MessagePort) ?? [],
      },
      source: { value: this.peer },
    });
    this.dispatchEvent(event);
  }
}

function asBrowserWindow(value: FakeWindow): Window {
  // SAFETY: this mounted-host double supplies the actual Document, native EventTarget,
  // parent/source identity and MessagePort transfer used by connectAppHost/connectApp.
  return value as Window;
}

const launch = (
  capabilities: readonly { handle: object; id: string; version: number }[] = [],
) => ({
  capabilities,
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
});

const handlers = (
  onDisconnect: () => Promise<void> = vi.fn(() => Promise.resolve(undefined)),
) => ({
  invokeReservedChord: () => Promise.resolve(undefined),
  onDisconnect,
  openNavigation: () => Promise.resolve(undefined),
  registerCommands: () =>
    Promise.resolve({ update: () => undefined, dispose: () => undefined }),
  reportFocus: () => Promise.resolve(undefined),
  reportAgentSessionSelection: () => Promise.resolve(undefined),
  notify: () => Promise.resolve(undefined),
  clearNotice: () => Promise.resolve(undefined),
});

/**
 * The strict setup grammar that protocol-2 and protocol-3 Apps published before
 * 11-27 decode with, frozen here: it has neither `computer` (11-27) nor
 * `completion` (12-01), and refuses any property it does not know.
 */
const frozenSetupState = Schema.Literals(["ready", "missing", "unknown"]);
const decodeFrozenSetup = Schema.decodeUnknownSync(
  Schema.Struct({
    models: frozenSetupState,
    media: frozenSetupState,
    git: frozenSetupState,
    terminal: Schema.Literals(["ready", "exec-only", "missing", "unknown"]),
    terminalReason: Schema.optional(Schema.String),
  }),
  { onExcessProperty: "error" },
);

it.each([2, 3, 4, 5] as const)(
  "pins protocol %s for bootstrap, probe, update and reconfiguration",
  async (protocolVersion) => {
    const host = new FakeWindow("https://host.example");
    const app = new FakeWindow("https://app.example");
    const transfer = Promise.withResolvers<{
      message: AppConnectMessage;
      port: MessagePort;
    }>();
    vi.spyOn(app, "postMessage").mockImplementation((data, _origin, ports) => {
      if (
        data.type !== "fungi.app.connect" ||
        !(ports?.[0] instanceof MessagePort)
      )
        throw new Error("Expected the host connection");
      transfer.resolve({ message: data, port: ports[0] });
    });
    const selected = {
      ...launch(),
      context: {
        version: 1,
        value: {
          ...launch().context.value,
          computerId: "one",
          computerName: "Workshop",
          setup: {
            completion: "pending" as const,
            models: "unknown" as const,
            media: "unknown" as const,
            git: "unknown" as const,
            terminal: "unknown" as const,
            computer: { state: "queued" as const, position: 2 },
          },
        },
      },
    };
    const pending = connectAppHost({
      appWindow: asBrowserWindow(app),
      hostWindow: asBrowserWindow(host),
      expectedAppOrigin: app.origin,
      handlers: handlers(),
      launch: selected,
    });
    host.dispatchEvent(message(app, app.origin, [], protocolVersion));
    const connection = await transfer.promise;
    expect(connection.message.protocolVersion).toBe(protocolVersion);
    const facts: AppHostFact<AppContext>[] = [];
    class ContextPeer extends RpcTarget {
      updateContext(fact: AppHostFact<AppContext>) {
        facts.push(fact);
        return Promise.resolve(rpcSuccess(undefined));
      }
      reconfigure(value: AppHostReconfiguration) {
        return this.updateContext(value.context);
      }
    }
    const peer = newMessagePortRpcSession<AppHostRpc>(
      connection.port,
      new ContextPeer(),
    );
    const mismatch = await peer.connect({
      epoch: connection.message.epoch,
      protocolVersion: protocolVersion === 2 ? 3 : 2,
    });
    expect(mismatch).toMatchObject({
      ok: false,
      error: { reason: "protocol", retryable: false },
    });
    const bootstrap = await peer.connect({
      epoch: connection.message.epoch,
      protocolVersion,
    });
    const mounted = await pending;
    try {
      if (!bootstrap.ok) throw new Error("Expected bootstrap");
      facts.push(bootstrap.value.context);
      await mounted.updateContext({
        version: 2,
        value: {
          ...selected.context.value,
          computerId: "two",
          computerName: "Studio",
        },
      });
      await mounted.reconfigure({
        capabilities: [],
        context: {
          version: 3,
          value: {
            ...selected.context.value,
            computerId: null,
            computerName: null,
          },
        },
      });
      await eventually(() => facts.length === 4);
      expect(facts.map((fact) => fact.version).sort()).toEqual([1, 1, 2, 3]);
      for (const fact of facts) {
        // Protocols 2 and 3 predate the Team's setup completion and a queued
        // Computer; their strict grammar decodes what they are sent.
        if (protocolVersion >= 4)
          expect(fact.value.setup).toEqual(selected.context.value.setup);
        else
          expect(decodeFrozenSetup(fact.value.setup)).toEqual({
            models: "unknown",
            media: "unknown",
            git: "unknown",
            terminal: "unknown",
          });
        if (protocolVersion === 2)
          expect(fact.value).not.toHaveProperty("computerName");
        else
          expect(fact.value.computerName).toBe(
            fact.version === 3
              ? null
              : fact.version === 2
                ? "Studio"
                : "Workshop",
          );
      }
      expect(selected.context.value.computerName).toBe("Workshop");
    } finally {
      mounted.dispose();
      disposeRpcValue(bootstrap);
      disposeRpcValue(mismatch);
      disposeRpcValue(peer);
      connection.port.close();
    }
  },
);

it("negotiates protocol 5 when the host attaches mid-batch, after the v5 offer", async () => {
  const controller = new AbortController();
  const host = new FakeWindow("https://host.example");
  const app = new FakeWindow("https://app.example");
  const connected: AppConnectMessage[] = [];
  vi.spyOn(app, "postMessage").mockImplementation((data) => {
    if (data.type === "fungi.app.connect") connected.push(data);
  });
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: handlers(),
    hostWindow: asBrowserWindow(host),
    launch: launch(),
    signal: controller.signal,
  });
  // The v5 offer of this batch was posted before the listener attached.
  host.dispatchEvent(message(app, app.origin, [], 4));
  host.dispatchEvent(message(app, app.origin, [], 3));
  host.dispatchEvent(message(app, app.origin, [], 2));
  expect(connected).toEqual([]);
  // The next resend cycle brings the whole batch again.
  host.dispatchEvent(message(app, app.origin, [], 5));
  expect(connected.map((offer) => offer.protocolVersion)).toEqual([5]);
  host.dispatchEvent(message(app, app.origin, [], 3));
  expect(connected).toHaveLength(1);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
});

it("connects at the highest lower offer when no newer offer arrives", async () => {
  const controller = new AbortController();
  const host = new FakeWindow("https://host.example");
  const app = new FakeWindow("https://app.example");
  const connected: AppConnectMessage[] = [];
  vi.spyOn(app, "postMessage").mockImplementation((data) => {
    if (data.type === "fungi.app.connect") connected.push(data);
  });
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: handlers(),
    hostWindow: asBrowserWindow(host),
    launch: launch(),
    signal: controller.signal,
  });
  host.dispatchEvent(message(app, app.origin, [], 2));
  host.dispatchEvent(message(app, app.origin, [], 3));
  await eventually(() => connected.length === 1);
  expect(connected[0]?.protocolVersion).toBe(3);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
});

function message(
  source: FakeWindow,
  origin: string,
  ports: MessagePort[] = [],
  protocolVersion: number = APP_PROTOCOL_VERSION,
) {
  const event = new MessageEvent<unknown>("message");
  Object.defineProperties(event, {
    data: {
      value: {
        protocolVersion,
        type:
          protocolVersion === 2
            ? "fungi.app.ready"
            : `fungi.app.ready.v${String(protocolVersion)}`,
      },
    },
    origin: { value: origin },
    ports: { value: ports },
    source: { value: source },
  });
  return event;
}

describe("mounted App SDK doors", () => {
  it("carries a structured approval quote over the mounted frame RPC without spending", async () => {
    let publish: ((text: string | null) => Promise<void>) | undefined;
    const reportApprovalPreview = vi.fn<
      NonNullable<AppHostHandlers["reportApprovalPreview"]>
    >(async (_reference, receive) => {
      publish = receive;
      await receive("$20.00 left, at least $19.39999 after this");
    });
    const { mount, restore } = await prepareMount(
      false,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      { reportApprovalPreview },
    );
    const quote = {
      recordId: "image",
      revision: 3,
    };
    try {
      const credit = vi.fn();
      await mount.root.ui.reportApprovalPreview?.(quote, credit);
      expect(credit).toHaveBeenLastCalledWith(
        "$20.00 left, at least $19.39999 after this",
      );
      expect(reportApprovalPreview).toHaveBeenLastCalledWith(
        quote,
        expect.any(Function),
      );
      await publish?.(null);
      expect(credit).toHaveBeenLastCalledWith(null);
      await publish?.("$1.00 left, at least $0.39999 after this");
      expect(credit).toHaveBeenLastCalledWith(
        "$1.00 left, at least $0.39999 after this",
      );
      const old = publish;
      await mount.root.ui.reportApprovalPreview?.(null);
      expect(reportApprovalPreview).toHaveBeenLastCalledWith(
        null,
        expect.any(Function),
      );
      credit.mockClear();
      await old?.("late old balance");
      expect(credit).not.toHaveBeenCalled();
      const invented = {
        ...quote,
        priceMilliunits: 0,
        expiresAt: Date.now() + 60_000,
      };
      await expect(
        mount.root.ui.reportApprovalPreview?.(invented),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(reportApprovalPreview).toHaveBeenCalledTimes(2);
      const connected = vi.fn();
      await mount.root.ui.reportApprovalPreview?.(quote, connected);
      mount.root.dispose();
      expect(connected).toHaveBeenLastCalledWith(null);
    } finally {
      mount.root.dispose();
      mount.host.dispose();
      restore();
    }
  });
  it(
    "rejects an invalid host origin before claiming an iframe mount",
    invalidHostOrigin,
  );
  it(
    "rejects invalid app origins and pre-aborted app sessions",
    invalidAppSession,
  );
  it("aborts a held host mount and permits the next epoch", abortsHeldMount);
  it.each(["https://app.example", "null"])(
    "rejects hostile %s source, origin, protocol, and port doors and releases each mount",
    rejectsHostileDoors,
  );
  it(
    "LAW: simultaneous opaque-origin mounts ignore each other's ready messages",
    simultaneousMountsIgnoreForeignReady,
  );
  it(
    "local disposal is synchronous and suppresses later break callbacks",
    localDisposal,
  );
  it(
    "preserves a typed stale-selection failure across the mounted host bridge",
    staleSelectionFailureCrossesHostBridge,
  );
  it(
    "LAW: app-error terminal history permits the next same-iframe epoch",
    appErrorTerminal,
  );
  it(
    "LAW: unexpected break history permits the next same-iframe epoch",
    unexpectedBreakTerminal,
  );
  it(
    "LAW: graceful and break race settles and notifies exactly once",
    gracefulBreakRace,
  );
  it(
    "LAW: throwing onDisconnect is warned and cannot poison the next epoch",
    throwingDisconnect,
  );
  it(
    "LAW: throwing terminal command disposer is isolated and permits the next epoch",
    throwingTerminalDisposer,
  );
  it(
    "LAW: queued initial focus failure disposes once and permits the next epoch",
    queuedInitialFocusFailure,
  );
  it(
    "LAW: reconfiguration preserves the root and ignores stale context",
    reconfigurationPreservesRoot,
  );
  it(
    "LAW: reconfiguration releases rejected, stale, replaced and final handles",
    reconfigurationOwnsHandles,
  );
});

async function abortsHeldMount(): Promise<void> {
  const host = new FakeWindow("https://host.example");
  const app = new FakeWindow("https://app.example");
  const controller = new AbortController();
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: handlers(),
    hostWindow: asBrowserWindow(host),
    launch: launch(),
    signal: controller.signal,
  });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
  const nextController = new AbortController();
  const next = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: handlers(),
    hostWindow: asBrowserWindow(host),
    launch: launch(),
    signal: nextController.signal,
  });
  nextController.abort();
  await expect(next).rejects.toMatchObject({ code: "CANCELLED" });
}

async function appErrorTerminal(): Promise<void> {
  const { app, host, mount, restore } = await prepareMount();
  try {
    const history: string[] = [];
    mount.root.lifecycle.subscribe((value) => history.push(value));
    const terminalError = new AppError("terminal", {
      code: "HOST_FAILURE",
      retryable: false,
    });
    expect(terminalError).toMatchObject({
      code: "HOST_FAILURE",
      message: "terminal",
      retryable: false,
    });
    await mount.host.disconnect(terminalError);
    await eventually(() => history.length === 3);
    expect(history).toEqual(["disconnected", "disposing", "disposed"]);
    await expectNextEpoch(app, host);
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
  }
}

async function reconfigurationPreservesRoot(): Promise<void> {
  const { mount, restore } = await prepareMount();
  try {
    const contract = defineCapability(
      "test.computer",
      1,
      rpcHandleSchema({
        name: rpcMethod(
          rpcDataSchema(
            z.unknown().transform((value) => z.string().parse(value)),
          ),
        ),
      }),
    );
    class Computer extends RpcTarget {
      name() {
        return "computer-a";
      }
    }
    const directory = mount.root.capabilities;
    const versions: number[] = [];
    const unsubscribe = directory.subscribe(() => {
      versions.push(directory.version);
    });
    await mount.host.reconfigure({
      capabilities: [{ ...contract, handle: new Computer() }],
      context: {
        version: 1,
        value: {
          computerId: "computer-a",
          computerName: "Workshop",
          focus: { editing: false, surface: null },
          openRequest: null,
          visibility: "visible",
        },
      },
    });
    expect(mount.root.capabilities).toBe(directory);
    expect(versions).toEqual([1]);
    expect(mount.root.context.get().computerId).toBe("computer-a");
    expect(mount.root.context.get()).toHaveProperty("computerName", "Workshop");
    await expect(
      mount.root.capabilities
        .require<{ name(): Promise<string> }>(contract)
        .name(),
    ).resolves.toBe("computer-a");
    await mount.host.reconfigure({
      capabilities: [],
      context: {
        version: 1,
        value: {
          computerId: "computer-b",
          computerName: "Stale name",
          focus: { editing: false, surface: null },
          openRequest: null,
          visibility: "visible",
        },
      },
    });
    expect(mount.root.context.get().computerId).toBe("computer-a");
    expect(mount.root.context.get()).toHaveProperty("computerName", "Workshop");
    await expect(
      mount.root.capabilities
        .require<{ name(): Promise<string> }>(contract)
        .name(),
    ).resolves.toBe("computer-a");
    expect(versions).toEqual([1]);
    await mount.host.updateContext({
      version: 2,
      value: {
        computerId: "computer-b",
        computerName: "Studio",
        focus: { editing: false, surface: null },
        openRequest: null,
        visibility: "visible",
      },
    });
    expect(mount.root.context.get()).toMatchObject({
      computerId: "computer-b",
      computerName: "Studio",
    });
    await mount.host.updateContext({
      version: 3,
      value: {
        computerId: null,
        computerName: null,
        focus: { editing: false, surface: null },
        openRequest: null,
        visibility: "visible",
      },
    });
    expect(mount.root.context.get()).toMatchObject({
      computerId: null,
      computerName: null,
    });
    mount.root.dispose();
    expect(versions).toEqual([1, 2]);
    unsubscribe();
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
  }
}

async function reconfigurationOwnsHandles(): Promise<void> {
  const { mount, restore } = await prepareMount();
  const disposed: string[] = [];
  class Handle extends RpcTarget {
    constructor(readonly label: string) {
      super();
    }
    name() {
      return this.label;
    }
    [Symbol.dispose]() {
      disposed.push(this.label);
    }
  }
  const contract = defineCapability(
    "test.computer",
    1,
    rpcHandleSchema({
      name: rpcMethod(
        rpcDataSchema(
          z.unknown().transform((value) => z.string().parse(value)),
        ),
      ),
    }),
  );
  const grant = (label: string, id = contract.id) => ({
    ...contract,
    id,
    handle: new Handle(label),
  });
  const context = (version: number, computerId = "computer-a") => ({
    version,
    value: {
      computerId,
      focus: { editing: false, surface: null },
      openRequest: null,
      visibility: "visible" as const,
    },
  });
  const name = () =>
    mount.root.capabilities
      .require<{ name(): Promise<string> }>(contract)
      .name();
  try {
    await mount.host.reconfigure({
      capabilities: [grant("first")],
      context: context(1),
    });
    await expect(name()).resolves.toBe("first");
    await mount.host.reconfigure({
      capabilities: [grant("stale")],
      context: context(1),
    });
    await eventually(() => disposed.includes("stale"));
    await expect(
      mount.host.reconfigure({
        capabilities: [
          grant("invalid-one"),
          grant("invalid-two"),
          grant("invalid-tail", "test.tail"),
        ],
        context: context(2, "computer-b"),
      }),
    ).rejects.toMatchObject({ code: "PROTOCOL" });
    await eventually(() =>
      ["invalid-one", "invalid-two", "invalid-tail"].every((label) =>
        disposed.includes(label),
      ),
    );
    await expect(name()).resolves.toBe("first");
    expect(mount.root.context.get().computerId).toBe("computer-a");
    await mount.host.reconfigure({
      capabilities: [grant("second")],
      context: context(2, "computer-b"),
    });
    await eventually(() => disposed.includes("first"));
    await expect(name()).resolves.toBe("second");
    mount.root.dispose();
    mount.host.dispose();
    await eventually(() => disposed.includes("second"));
    expect(disposed.sort()).toEqual([
      "first",
      "invalid-one",
      "invalid-tail",
      "invalid-two",
      "second",
      "stale",
    ]);
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
  }
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt++)
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  expect(predicate()).toBe(true);
}

async function expectNextEpoch(
  app: FakeWindow,
  host: FakeWindow,
): Promise<void> {
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: handlers(),
    hostWindow: asBrowserWindow(host),
    launch: launch(),
  });
  const root = await connectApp({ host: "parent" });
  const mounted = await pending;
  root.dispose();
  mounted.dispose();
}

async function gracefulBreakRace(): Promise<void> {
  let notifications = 0;
  const { breakTransport, mount, restore } = await prepareMount(true, () => {
    notifications += 1;
    return Promise.resolve();
  });
  try {
    let acknowledged = false;
    const graceful = mount.host.disconnect();
    const acknowledgement = graceful.then(() => {
      acknowledged = true;
      breakTransport();
    });
    await graceful;
    await acknowledgement;
    await eventually(() => mount.root.lifecycle.get() === "disposed");
    expect(acknowledged).toBe(true);
    expect(notifications).toBe(1);
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
  }
}

async function invalidAppSession(): Promise<void> {
  const controller = new AbortController();
  controller.abort();
  await expect(
    connectApp({
      host: "parent",
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ code: "CANCELLED" });
}

async function invalidHostOrigin(): Promise<void> {
  const app = new FakeWindow("https://app.example");
  await expect(
    connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: "not-an-origin",
      handlers: handlers(),
      hostWindow: asBrowserWindow(app),
      launch: launch(),
    }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
}

async function localDisposal(): Promise<void> {
  const host = new FakeWindow("https://host.example");
  const app = new FakeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const onDisconnect = vi.fn(() => Promise.resolve(undefined));
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: app,
  });
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: handlers(onDisconnect),
    hostWindow: asBrowserWindow(host),
    launch: launch(),
  });
  await connectApp({ host: "parent" });
  const mounted = await pending;
  mounted.dispose();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(onDisconnect).not.toHaveBeenCalled();
  const controller = new AbortController();
  const next = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: handlers(),
    hostWindow: asBrowserWindow(host),
    launch: launch(),
    signal: controller.signal,
  });
  controller.abort();
  await expect(next).rejects.toMatchObject({ code: "CANCELLED" });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: originalWindow,
  });
}

async function prepareMount(
  capture = false,
  onDisconnect: () => Promise<void> = () => Promise.resolve(undefined),
  terminalDisposer: () => void = () => undefined,
  reportFocus: AppHostHandlers["reportFocus"] = () =>
    Promise.resolve(undefined),
  capabilities: Parameters<typeof launch>[0] = [],
  browserAction?: AppHostHandlers["requestBrowserAction"],
  computerChoice?: () => Promise<void>,
  extraHandlers: Partial<AppHostHandlers> = {},
) {
  const host = new FakeWindow("https://host.example");
  const app = new FakeWindow("https://app.example");
  app.parent = host;
  app.peer = host;
  host.peer = app;
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: app,
  });
  let transferred: MessagePort | undefined;
  if (capture)
    app.addEventListener("message", (event) => {
      if (event instanceof MessageEvent) transferred ??= event.ports[0];
    });
  let hostHandlers: AppHostHandlers = {
    ...handlers(onDisconnect),
    registerCommands: () =>
      Promise.resolve({ update: () => undefined, dispose: terminalDisposer }),
    reportFocus,
    reportAgentSessionSelection: () => Promise.resolve(undefined),
    ...extraHandlers,
  };
  if (browserAction !== undefined)
    hostHandlers = { ...hostHandlers, requestBrowserAction: browserAction };
  if (computerChoice !== undefined)
    hostHandlers = { ...hostHandlers, requestComputerChoice: computerChoice };
  const hostPromise = connectAppHost({
    appWindow: asBrowserWindow(app),
    expectedAppOrigin: app.origin,
    handlers: hostHandlers,
    hostWindow: asBrowserWindow(host),
    launch: launch(capabilities),
  });
  const root = await connectApp({ host: "parent" });
  const mountedHost = await hostPromise;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    app,
    breakTransport: () => transferred?.postMessage(null),
    host,
    mount: { host: mountedHost, root },
    restore: () =>
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      }),
  };
}

async function staleSelectionFailureCrossesHostBridge(): Promise<void> {
  class StaleBackend extends RpcTarget {
    request(): Promise<never> {
      return Promise.reject(
        new AppError("The App selection changed. Reopening it.", {
          code: "SELECTION_CHANGED",
          retryable: false,
        }),
      );
    }
  }
  const { mount, restore } = await prepareMount(
    false,
    undefined,
    undefined,
    undefined,
    [{ ...appBackend, handle: new StaleBackend() }],
  );
  try {
    const backend = mount.root.capabilities.require(appBackend);
    await expect(backend.request("{}")).rejects.toMatchObject({
      code: "SELECTION_CHANGED",
      retryable: false,
    });
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
  }
}

async function queuedInitialFocusFailure(): Promise<void> {
  const reportFocus = vi.fn(() =>
    Promise.reject(new Error("focus report failed")),
  );
  const { app, breakTransport, host, mount, restore } = await prepareMount(
    true,
    undefined,
    undefined,
    reportFocus,
  );
  try {
    await eventually(() => mount.root.lifecycle.get() === "disposed");
    expect(reportFocus).toHaveBeenCalledOnce();
    mount.host.dispose();
    void breakTransport;
    await expectNextEpoch(app, host);
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
  }
}

async function rejectsHostileDoors(origin: string): Promise<void> {
  const host = new FakeWindow("https://host.example");
  const app = new FakeWindow(origin);
  const foreign = new FakeWindow("https://foreign.example");
  const cases: [MessageEvent<unknown>, string][] = [
    [message(app, foreign.origin), "IDENTITY"],
    [message(app, app.origin, [new MessageChannel().port1]), "PROTOCOL"],
    [message(app, app.origin, [], 2), "PROTOCOL"],
  ];
  for (const [event, code] of cases) {
    const pending = connectAppHost({
      appWindow: asBrowserWindow(app),
      expectedAppOrigin: app.origin,
      handlers: handlers(),
      hostWindow: asBrowserWindow(host),
      launch: launch(),
    });
    host.dispatchEvent(event);
    await expect(pending).rejects.toMatchObject({ code });
  }
}

async function simultaneousMountsIgnoreForeignReady(): Promise<void> {
  const host = new FakeWindow("https://host.example");
  const firstApp = new FakeWindow("null");
  const secondApp = new FakeWindow("null");
  firstApp.parent = host;
  firstApp.peer = host;
  secondApp.parent = host;
  secondApp.peer = host;
  const originalWindow = globalThis.window;
  let firstHost: ReturnType<typeof connectAppHost> | undefined;
  let secondHost: ReturnType<typeof connectAppHost> | undefined;
  let firstRoot: Awaited<ReturnType<typeof connectApp>> | undefined;
  let secondRoot: Awaited<ReturnType<typeof connectApp>> | undefined;
  let firstMounted: Awaited<ReturnType<typeof connectAppHost>> | undefined;
  let secondMounted: Awaited<ReturnType<typeof connectAppHost>> | undefined;
  let secondOutcome: "connected" | "rejected" | undefined;
  try {
    firstHost = connectAppHost({
      appWindow: asBrowserWindow(firstApp),
      expectedAppOrigin: firstApp.origin,
      handlers: handlers(),
      hostWindow: asBrowserWindow(host),
      launch: launch(),
    });
    secondHost = connectAppHost({
      appWindow: asBrowserWindow(secondApp),
      expectedAppOrigin: secondApp.origin,
      handlers: handlers(),
      hostWindow: asBrowserWindow(host),
      launch: launch(),
    });
    void secondHost.then(
      () => {
        secondOutcome = "connected";
      },
      () => {
        secondOutcome = "rejected";
      },
    );

    host.peer = firstApp;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: firstApp,
    });
    firstRoot = await connectApp({ host: "parent" });
    firstMounted = await firstHost;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(secondOutcome).toBeUndefined();
    firstRoot.dispose();
    firstRoot = undefined;
    firstMounted.dispose();
    firstMounted = undefined;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    host.peer = secondApp;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: secondApp,
    });
    secondRoot = await connectApp({ host: "parent" });
    secondMounted = await secondHost;
    expect(secondMounted).toBeDefined();
  } finally {
    firstRoot?.dispose();
    secondRoot?.dispose();
    firstMounted?.dispose();
    secondMounted?.dispose();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    });
  }
}

async function throwingDisconnect(): Promise<void> {
  const onDisconnect = vi.fn(() =>
    Promise.reject(new Error("disconnect callback failed")),
  );
  const { app, breakTransport, host, mount, restore } = await prepareMount(
    true,
    onDisconnect,
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    breakTransport();
    await eventually(() => mount.root.lifecycle.get() === "disposed");
    expect(onDisconnect).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "App host disconnect callback failed",
      expect.any(Error),
    );
    await expectNextEpoch(app, host);
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
    warn.mockRestore();
  }
}

async function throwingTerminalDisposer(): Promise<void> {
  const disposer = vi.fn(() => {
    throw new Error("terminal disposer failed");
  });
  const { app, breakTransport, host, mount, restore } = await prepareMount(
    true,
    undefined,
    disposer,
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await mount.root.commands.register(
      { category: "test", id: "throw", title: "Throw" },
      () => Promise.resolve(undefined),
    );
    breakTransport();
    await eventually(() => mount.root.lifecycle.get() === "disposed");
    expect(disposer).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "App host command contribution cleanup failed",
      expect.any(Error),
    );
    await expectNextEpoch(app, host);
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
    warn.mockRestore();
  }
}

async function unexpectedBreakTerminal(): Promise<void> {
  const { app, breakTransport, host, mount, restore } =
    await prepareMount(true);
  try {
    const history: string[] = [];
    mount.root.lifecycle.subscribe((value) => history.push(value));
    breakTransport();
    await eventually(() => history.length === 3);
    expect(history).toEqual(["disconnected", "disposing", "disposed"]);
    await expectNextEpoch(app, host);
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    restore();
  }
}

it("copies in the App's own frame, in the press's own turn, and never through the host", async () => {
  const requests: unknown[] = [];
  const mounted = await prepareMount(
    false,
    undefined,
    undefined,
    undefined,
    [],
    (file) => {
      requests.push(file);
      return Promise.resolve({ kind: "refused", reason: "no-user-gesture" });
    },
  );
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(mounted.app, "navigator", {
    configurable: true,
    value: { clipboard: { writeText } },
  });
  try {
    const { ui } = mounted.mount.root;
    const copied = ui.requestBrowserAction({
      kind: "copyText",
      text: "Pond 🌿",
    });
    // In the same turn as the press, or the browser would refuse it.
    expect(writeText).toHaveBeenCalledWith("Pond 🌿");
    await expect(copied).resolves.toEqual({ kind: "copied" });
    writeText.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await expect(
      ui.requestBrowserAction({ kind: "copyText", text: "Pond" }),
    ).resolves.toEqual({ kind: "refused", reason: "no-user-gesture" });
    expect(requests).toEqual([]);
    mounted.mount.root.dispose();
    await expect(
      ui.requestBrowserAction({ kind: "copyText", text: "Pond" }),
    ).rejects.toMatchObject({ code: "DISCONNECTED" });
    expect(writeText).toHaveBeenCalledTimes(2);
  } finally {
    mounted.mount.root.dispose();
    mounted.mount.host.dispose();
    mounted.restore();
  }
});

it("asks the mounted host to choose a Computer without changing App context", async () => {
  let requests = 0;
  const mounted = await prepareMount(
    false,
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    () => {
      requests += 1;
      return Promise.resolve();
    },
  );
  try {
    const before = mounted.mount.root.context.get();
    await expect(
      mounted.mount.root.ui.requestComputerChoice(),
    ).resolves.toBeUndefined();
    expect(mounted.mount.root.context.get()).toEqual(before);
    expect(requests).toBe(1);
    mounted.mount.root.dispose();
    await expect(
      mounted.mount.root.ui.requestComputerChoice(),
    ).rejects.toMatchObject({ code: "DISCONNECTED" });
    expect(requests).toBe(1);
  } finally {
    mounted.mount.root.dispose();
    mounted.mount.host.dispose();
    mounted.restore();
  }
});

it("refuses absent host UI features without asking for permission", async () => {
  const mounted = await prepareMount();
  try {
    const { ui } = mounted.mount.root;
    for (const request of [
      () => ui.requestComputerChoice(),
      () => ui.openTeamBilling(),
      () => ui.openDesktopSettings(),
      () => ui.requestAppPermissions({ computers: ["computer.readFile"] }),
    ]) {
      await expect(request()).rejects.toMatchObject({
        code: "HOST_UNSUPPORTED",
        retryable: false,
      });
    }
  } finally {
    mounted.mount.root.dispose();
    mounted.mount.host.dispose();
    mounted.restore();
  }
});

it.each(["dispose", "break"] as const)(
  "settles a pending focus report on %s without duplicate errors",
  async (ending) => {
    const entered = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<undefined>();
    const { mount, restore, breakTransport } = await prepareMount(
      true,
      undefined,
      undefined,
      () => {
        entered.resolve(undefined);
        return pending.promise;
      },
    );
    const errors = vi.spyOn(console, "error");
    try {
      await entered.promise;
      if (ending === "dispose") mount.root.dispose();
      else breakTransport();
      await eventually(() => mount.root.lifecycle.get() === "disposed");
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(errors).toHaveBeenCalledTimes(ending === "dispose" ? 0 : 1);
    } finally {
      pending.resolve(undefined);
      mount.root.dispose();
      mount.host.dispose();
      errors.mockRestore();
      restore();
    }
  },
);

it.each(["unmounted", "still mounted"] as const)(
  "cancels an in-flight read while its observer is %s",
  async (observerState) => {
    const pending = Promise.withResolvers<string>();
    const entered = Promise.withResolvers<undefined>();
    class Reader extends RpcTarget {
      read() {
        entered.resolve(undefined);
        return pending.promise;
      }
    }
    const contract = defineCapability(
      "test.teardown",
      1,
      rpcHandleSchema({
        read: rpcMethod(rpcDataSchema(z.string())),
      }),
    );
    const { mount, restore } = await prepareMount(
      false,
      undefined,
      undefined,
      undefined,
      [{ ...contract, handle: new Reader() }],
    );
    const errors = vi.spyOn(console, "error");
    const warnings = vi.spyOn(console, "warn");
    const cache = createQueryClient();
    let signal: AbortSignal | undefined;
    const key = queryKeys.of(mount.root, "teardown");
    const observer = new QueryObserver(
      cache,
      capabilityQuery(mount.root, contract, key, (handle, current) => {
        signal = current;
        return handle.read();
      }),
    );
    const release = observer.subscribe(() => undefined);
    try {
      await entered.promise;
      mount.root.dispose();
      if (observerState === "unmounted") release();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(signal?.aborted).toBe(true);
      expect(cache.isFetching({ queryKey: key })).toBe(0);
      expect(cache.getQueryState(key)?.error ?? null).toBeNull();
      // React may read the previous AppRoot before its queued ended view commits.
      expect(mount.root.capabilities.has(contract)).toBe(false);
      expect(() => mount.root.capabilities.require(contract)).toThrow(AppError);
      pending.resolve("late");
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(cache.getQueryData(key)).toBeUndefined();
      expect(errors).not.toHaveBeenCalled();
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      release();
      pending.resolve("late");
      cache.clear();
      mount.root.dispose();
      mount.host.dispose();
      errors.mockRestore();
      warnings.mockRestore();
      restore();
    }
  },
);

it.each(["disconnect", "dispose"] as const)(
  "does not log a normal host %s as an RPC failure",
  async (method) => {
    const { mount, restore } = await prepareMount();
    const errors = vi.spyOn(console, "error");
    try {
      if (method === "disconnect") await mount.host.disconnect();
      else mount.host.dispose();
      await eventually(() => mount.root.lifecycle.get() === "disposed");
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      mount.root.dispose();
      mount.host.dispose();
      errors.mockRestore();
      restore();
    }
  },
);

it("reports a live transport failure once with safe cause facts", async () => {
  const { mount, restore, breakTransport } = await prepareMount(true);
  const errors = vi.spyOn(console, "error");
  try {
    breakTransport();
    await eventually(() => mount.root.lifecycle.get() === "disposed");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(errors).toHaveBeenCalledTimes(1);
    const failure: unknown = JSON.parse(String(errors.mock.calls[0]?.[0]));
    expect(failure).toMatchObject({
      code: "DISCONNECTED",
      cause: { name: "AppError", cause: { kind: "error", name: "Error" } },
    });
    expect(JSON.stringify(errors.mock.calls)).not.toContain(
      "Peer closed MessagePort connection.",
    );
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    errors.mockRestore();
    restore();
  }
});

it.each(["before close", "during close"] as const)(
  "closes the inbox transport quietly when its app is disposed %s",
  async (timing) => {
    const entered = Promise.withResolvers<undefined>();
    const finished = Promise.withResolvers<undefined>();
    class Transport extends RpcTarget {
      fetch() {
        return Response.json({ items: [], next: null, cursor: 0 });
      }
      close() {
        entered.resolve(undefined);
        return finished.promise;
      }
    }
    class Directory extends RpcTarget {
      open() {
        return new Transport();
      }
      openInbox() {
        return new Transport();
      }
    }
    const { mount, restore } = await prepareMount(
      false,
      undefined,
      undefined,
      undefined,
      [{ ...agentSessionRead, handle: new Directory() }],
    );
    const errors = vi.spyOn(console, "error");
    try {
      const inbox = await openAppInbox(mount.root.capabilities);
      if (timing === "before close") mount.root.dispose();
      const closing = inbox.close();
      if (timing === "during close") {
        await entered.promise;
        mount.root.dispose();
      }
      await expect(closing).resolves.toBeUndefined();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      finished.resolve(undefined);
      mount.root.dispose();
      mount.host.dispose();
      errors.mockRestore();
      restore();
    }
  },
);

it("retains the host's explicit failure once through the close acknowledgement", async () => {
  const { mount, restore } = await prepareMount();
  const errors = vi.spyOn(console, "error");
  try {
    await mount.host.disconnect(
      new AppError("The Team session expired", {
        code: "IDENTITY",
        retryable: false,
      }),
    );
    await eventually(() => mount.root.lifecycle.get() === "disposed");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(errors).toHaveBeenCalledTimes(1);
    const failure: unknown = JSON.parse(String(errors.mock.calls[0]?.[0]));
    expect(failure).toMatchObject({
      code: "IDENTITY",
      cause: { kind: "error", name: "AppError" },
    });
    expect(JSON.stringify(errors.mock.calls)).not.toContain(
      "The Team session expired",
    );
  } finally {
    mount.root.dispose();
    mount.host.dispose();
    errors.mockRestore();
    restore();
  }
});

describe("notices across protocol versions", () => {
  it("LAW: a protocol 5 App's notices reach the host and its actions answer by key", async () => {
    const notices: unknown[] = [];
    const cleared: string[] = [];
    const { mount, restore } = await prepareMount(
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notify: (input) => {
          notices.push(input);
          return Promise.resolve();
        },
        clearNotice: (key) => {
          cleared.push(key);
          return Promise.resolve();
        },
      },
    );
    try {
      const heard: unknown[] = [];
      const stop = mount.root.ui.onNoticeAction((action) => heard.push(action));
      expect(() => mount.root.ui.onNoticeAction(() => undefined)).toThrow(
        /already owns/u,
      );
      await mount.root.ui.notify({
        tone: "error",
        title: "Couldn't save",
        cause: "Disk full",
        key: "save",
        actions: [{ id: "retry", label: "Retry" }],
        reach: "desktop",
      });
      expect(notices).toEqual([
        {
          tone: "error",
          title: "Couldn't save",
          cause: "Disk full",
          key: "save",
          actions: [{ id: "retry", label: "Retry" }],
          reach: "desktop",
        },
      ]);
      // It also stays in the App's own list, and a local action reaches the handler.
      const own = mount.root.notices.snapshot();
      expect(own.entries).toHaveLength(1);
      expect(own.live).toHaveLength(1);
      expect(mount.root.notices.act(own.entries[0]?.id ?? "", "retry")).toBe(
        true,
      );
      expect(heard).toEqual([{ key: "save", actionId: "retry" }]);
      heard.length = 0;
      await expect(
        mount.host.activateNotice({ key: "save", actionId: "retry" }),
      ).resolves.toBe(true);
      expect(heard).toEqual([{ key: "save", actionId: "retry" }]);
      // Only what the App declared now reaches it.
      await expect(
        mount.host.activateNotice({ key: "save", actionId: "other" }),
      ).resolves.toBe(false);
      await expect(
        mount.host.activateNotice({ key: "elsewhere", actionId: "retry" }),
      ).resolves.toBe(false);
      await mount.root.ui.clearNotice("save");
      expect(cleared).toEqual(["save"]);
      expect(mount.root.notices.snapshot().entries[0]?.resolved).toBe(true);
      await expect(
        mount.host.activateNotice({ key: "save", actionId: "retry" }),
      ).resolves.toBe(false);
      await expect(
        mount.root.ui.notify({ tone: "info", title: "" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(notices).toHaveLength(1);
      stop();
      await mount.root.ui.notify({
        tone: "error",
        title: "Again",
        key: "save",
        actions: [{ id: "retry", label: "Retry" }],
        reach: "desktop",
      });
      await expect(
        mount.host.activateNotice({ key: "save", actionId: "retry" }),
      ).resolves.toBe(false);
      // Once something draws the App's own center, an App-only notice stays there.
      const detach = mount.root.notices.attachRenderer();
      await mount.root.ui.notify({ tone: "info", title: "Only here" });
      expect(notices).toHaveLength(2);
      detach();
      // Until then it also reaches the desktop, so an error is never unseen.
      await mount.root.ui.notify({ tone: "error", title: "Unseen otherwise" });
      expect(notices).toHaveLength(3);
      expect(notices[2]).toMatchObject({
        title: "Unseen otherwise",
        reach: "desktop",
      });
      mount.root.ui.onNoticeAction((action) => heard.push(action));
      // A newer notice on a key replaces what its actions could do.
      await mount.root.ui.notify({
        tone: "error",
        title: "Redone",
        key: "save",
        actions: [{ id: "other", label: "Other" }],
      });
      await expect(
        mount.host.activateNotice({ key: "save", actionId: "retry" }),
      ).resolves.toBe(false);
      await expect(
        mount.host.activateNotice({ key: "save", actionId: "other" }),
      ).resolves.toBe(true);
      expect(
        mount.root.notices.snapshot().entries.map((e) => e.title),
      ).toContain("Only here");
    } finally {
      mount.root.dispose();
      mount.host.dispose();
      restore();
    }
  });

  it("LAW: a protocol 4 App's bare toast reaches a protocol 5 host as a notice, and it can receive no action", async () => {
    const { notices, peer, mounted, close } = await rawPeer(4);
    try {
      await peer.showToast({ message: "Saved", tone: "success" });
      await peer.showToast({ message: `${"a".repeat(130)} rest` });
      expect(notices).toEqual([
        { tone: "success", title: "Saved", reach: "desktop" },
        {
          tone: "info",
          title: `${"a".repeat(119)}…`,
          cause: `${"a".repeat(11)} rest`,
          reach: "desktop",
        },
      ]);
      await expect(
        mounted.activateNotice({ key: "k", actionId: "a" }),
      ).resolves.toBe(false);
      expect(await peer.showToast({ message: "" })).toMatchObject({
        ok: false,
      });
      expect(notices).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("LAW: a protocol 5 host refuses a bare toast from a protocol 5 peer", async () => {
    const { notices, peer, close } = await rawPeer(5);
    try {
      expect(await peer.showToast({ message: "Saved" })).toMatchObject({
        ok: false,
        error: { reason: "protocol", retryable: false },
      });
      expect(notices).toEqual([]);
    } finally {
      await close();
    }
  });

  it("LAW: a protocol 5 App on a protocol 4 host sends one bare toast line and drops its actions", async () => {
    const host = new FakeWindow("https://host.example");
    const app = new FakeWindow("https://app.example");
    app.parent = host;
    app.peer = host;
    host.peer = app;
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: app,
    });
    const toasts: unknown[] = [];
    let notified = false;
    class V4Host extends RpcTarget {
      connect() {
        return Promise.resolve(rpcSuccess({ ...launch(), capabilities: [] }));
      }
      reportFocus() {
        return Promise.resolve(rpcSuccess(undefined));
      }
      showToast(value: LegacyToast) {
        toasts.push(value);
        return Promise.resolve(rpcSuccess(undefined));
      }
      notify() {
        notified = true;
        return Promise.resolve(rpcSuccess(undefined));
      }
    }
    const sessions: ReturnType<typeof newMessagePortRpcSession>[] = [];
    host.addEventListener("message", (event) => {
      if (!(event instanceof MessageEvent)) return;
      if (!isReadyV4(event.data) || sessions.length > 0) return;
      const channel = new MessageChannel();
      sessions.push(newMessagePortRpcSession(channel.port1, new V4Host()));
      app.postMessage(
        { epoch: "epoch-4", protocolVersion: 4, type: "fungi.app.connect" },
        host.origin,
        [channel.port2],
      );
    });
    try {
      const root = await connectApp({ host: "parent" });
      try {
        await root.ui.notify({
          tone: "error",
          title: "Couldn't save",
          cause: "Disk full",
          reference: "ref_1",
          key: "save",
          actions: [{ id: "retry", label: "Retry" }],
          reach: "desktop",
        });
        await root.ui.notify({
          tone: "progress",
          title: "Reconnecting",
          key: "link",
          reach: "desktop",
        });
        const detach = root.notices.attachRenderer();
        await root.ui.notify({ tone: "info", title: "Stays in the App" });
        detach();
        await root.ui.clearNotice("save");
        await root.ui.clearNotice("link");
        expect(toasts).toEqual([
          { message: "Couldn't save: Disk full (ref ref_1)", tone: "error" },
          { message: "Reconnecting", tone: "info" },
        ]);
        expect(notified).toBe(false);
      } finally {
        root.dispose();
      }
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
      for (const session of sessions) disposeRpcValue(session);
    }
  });
});

/** A hand-written App peer pinned to one protocol, to speak what real Apps of that version speak. */
async function rawPeer(protocolVersion: 4 | 5) {
  const host = new FakeWindow("https://host.example");
  const app = new FakeWindow("https://app.example");
  const transfer = Promise.withResolvers<{
    message: AppConnectMessage;
    port: MessagePort;
  }>();
  vi.spyOn(app, "postMessage").mockImplementation((data, _origin, ports) => {
    if (
      data.type !== "fungi.app.connect" ||
      !(ports?.[0] instanceof MessagePort)
    )
      throw new Error("Expected the host connection");
    transfer.resolve({ message: data, port: ports[0] });
  });
  const notices: unknown[] = [];
  const pending = connectAppHost({
    appWindow: asBrowserWindow(app),
    hostWindow: asBrowserWindow(host),
    expectedAppOrigin: app.origin,
    handlers: {
      ...handlers(),
      notify: (input) => {
        notices.push(input);
        return Promise.resolve();
      },
    },
    launch: launch(),
  });
  host.dispatchEvent(message(app, app.origin, [], protocolVersion));
  const connection = await transfer.promise;
  class QuietPeer extends RpcTarget {
    updateContext() {
      return Promise.resolve(rpcSuccess(undefined));
    }
  }
  const peer = newMessagePortRpcSession<AppHostRpc>(
    connection.port,
    new QuietPeer(),
  );
  const bootstrap = await peer.connect({
    epoch: connection.message.epoch,
    protocolVersion,
  });
  const mounted = await pending;
  return {
    notices,
    peer,
    mounted,
    close: () => {
      mounted.dispose();
      disposeRpcValue(bootstrap);
      disposeRpcValue(peer);
      connection.port.close();
      return Promise.resolve();
    },
  };
}

it.each([
  "app.methods",
  "app.backend",
  "app.region",
  "approvals",
  "marketplace.purchase",
  "agent.manage",
  "model.keys.team.manage",
  "roles.manage",
  "apps.access.manage",
  "apps.updates.decide",
])(
  "Agent commands cannot enter a guest holding the human-class %s capability",
  async (id) => {
    let invoke:
      Parameters<AppHostHandlers["registerCommands"]>[0]["invoke"] | undefined;
    class HumanHandle extends RpcTarget {}
    const test = await prepareMount(
      false,
      undefined,
      undefined,
      undefined,
      [{ id, version: 1, handle: new HumanHandle() }],
      undefined,
      undefined,
      {
        registerCommands: (registration) => {
          invoke = registration.invoke;
          return Promise.resolve({
            update: () => undefined,
            dispose: () => undefined,
          });
        },
      },
    );
    const mutate = vi.fn(() => ({ approved: true }));
    try {
      await test.mount.root.commands.register(
        {
          id: "decide",
          title: "Decide",
          category: "Security",
          projections: { agent: {} },
        },
        mutate,
      );
      if (invoke === undefined) throw new Error("Missing host invocation");
      await expect(invoke("decide", { origin: "agent" })).rejects.toMatchObject(
        { code: "human_confirmation_required" },
      );
      expect(mutate).not.toHaveBeenCalled();
    } finally {
      test.mount.root.dispose();
      test.mount.host.dispose();
      test.restore();
    }
  },
);

it("cannot add human access while an Agent command is running, and removing it does not reopen Agent authority", async () => {
  let invoke:
    Parameters<AppHostHandlers["registerCommands"]>[0]["invoke"] | undefined;
  const test = await prepareMount(
    false,
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    {
      registerCommands: (registration) => {
        invoke = registration.invoke;
        return Promise.resolve({
          update: () => undefined,
          dispose: () => undefined,
        });
      },
    },
  );
  let finish: (() => void) | undefined;
  const started = Promise.withResolvers<undefined>();
  class HumanHandle extends RpcTarget {}
  const context = launch().context;
  try {
    await test.mount.root.commands.register(
      {
        id: "hold",
        title: "Hold",
        category: "Test",
        projections: { agent: {} },
      },
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => {
            resolve(undefined);
          };
          started.resolve(undefined);
        }),
    );
    if (!invoke) throw new Error("Missing host invocation");
    const pending = invoke("hold", { origin: "agent" });
    await started.promise;
    await expect(
      test.mount.host.reconfigure({
        context,
        capabilities: [
          { id: "approvals", version: 1, handle: new HumanHandle() },
        ],
      }),
    ).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    finish?.();
    await pending;
    await test.mount.host.reconfigure({
      context,
      capabilities: [
        { id: "approvals", version: 1, handle: new HumanHandle() },
      ],
    });
    await test.mount.host.reconfigure({ context, capabilities: [] });
    await expect(invoke("hold", { origin: "agent" })).rejects.toMatchObject({
      code: "human_confirmation_required",
    });
  } finally {
    finish?.();
    test.mount.root.dispose();
    test.mount.host.dispose();
    test.restore();
  }
});
