import {
  appErrorData,
  appFailureFromData,
  appFailureToError,
  type AppFailureWire,
} from "@fungi.computer/agar/failure";
import {
  parseStatusAction,
  parseStatusItems,
  parseApprovalPreview,
  parseCreditNoticeFactsResult,
} from "@fungi.computer/agar/host-contract";
import * as Schema from "effect/Schema";
/**
 * WHY: one session owns stores, callbacks, transport, and terminal teardown;
 * versioned host facts are applied only at this seam (2026-08-27).
 */
import {
  newMessagePortRpcSession,
  RpcStub,
  RpcTarget,
} from "@fungi.computer/capnweb";

import type { AppContext, AppLifecycle } from "@fungi.computer/agar";
import type { AppRoot } from "@fungi.computer/agar";
import type {
  AppBrowserActionOutcome,
  AppNoticeActionHandler,
  AppStatusAction,
  AppStatusActionHandler,
  AppStatusItem,
  HostUi,
} from "@fungi.computer/agar";
import { statusActionAllowed } from "@fungi.computer/agar";
import {
  createNoticeCenter,
  type NoticeCenter,
  type NoticeSource,
} from "@fungi.computer/agar/notices";
import type { NoticeActivation } from "@fungi.computer/agar";
import type {
  AppBackHandler,
  AppForwardHandler,
  AppNavigationActivation,
  AppNavigationActivationHandler,
  AppNavigationState,
  AppWindow,
  BeforeAppClose,
  AppUnsavedText,
  UnsavedTextReader,
  AppDraft,
} from "@fungi.computer/agar";
import { navigationActivationAllowed } from "@fungi.computer/agar";

import { AppError } from "@fungi.computer/agar/errors";
import { reportCatchFailure } from "@fungi.computer/agar/host-contract";
import { loadAppKeymap } from "./app-keymap-loader.js";
import {
  createLocalBindingState,
  createReservedChordState,
  installBrowserBridge,
} from "./browser-bridge.js";
import { createActivityReport } from "./activity-report.js";
import { installBackInputs, macHistoryKeys } from "./back-inputs.js";
import {
  createCapabilityDirectory,
  type CapabilityDirectoryController,
} from "./capabilities.js";
import { disposeRpcValue } from "@fungi.computer/agar/host-contract";
import { createAppCommands } from "./commands.js";
import type {
  AppProtocolVersion,
  AppClientRpc,
  AppHostRpc,
  HostBootstrapWire,
  CapabilityGrantWire,
  ReservedChord,
  VersionedFact,
} from "@fungi.computer/agar/host-contract";
import {
  callRpc,
  rpcFailure,
  rpcSuccess,
  unwrapRpcResult,
} from "@fungi.computer/agar/host-contract";
import {
  APP_ACTIVATION_TYPE,
  parseBrowserAction,
  parseBrowserActionOutcomeResult,
  parseBootstrapResult,
  parseHostReconfiguration,
  parseContext,
  parseFact,
  parseAgentSessionSelection,
  parseIdentity,
  parseLifecycle,
  parseNavigation,
  parseNavigationActivation,
  parseNavigationState,
  parseNavigationStateInput,
  parsePermissionOutcomeResult,
  parsePermissionRequest,
  parseSetupNeed,
  parseSetupOutcomeResult,
  parseReservedChords,
  parseTheme,
  legacyToastFor,
  parseNotice,
  parseNoticeActivation,
  parseNoticeKey,
  parseVoidResult,
} from "@fungi.computer/agar/host-contract";

const rpcStubSchema = Schema.declare<RpcStub<object>>(
  (value): value is RpcStub<object> => value instanceof RpcStub,
);
import { createReadonlyStore } from "@fungi.computer/agar/host-contract";

class ApprovalCreditReceiver extends RpcTarget {
  #active = true;
  readonly #receive: (text: string | null) => void;
  constructor(receive: (text: string | null) => void) {
    super();
    this.#receive = receive;
  }
  close() {
    if (!this.#active) return;
    this.#active = false;
    this.#receive(null);
  }
  update(value: string | null) {
    const text = Schema.decodeUnknownSync(Schema.NullOr(Schema.String))(value);
    if (this.#active) this.#receive(text);
    return Promise.resolve();
  }
}

type ClientState = {
  readonly unsavedText: Set<UnsavedTextReader>;
  hasLocalWork: (
    stored: (field: Element, value: string | null) => boolean,
  ) => boolean;
  /** Whether the person edited something a moment ago. */
  typing: () => boolean;
  capabilities?: CapabilityDirectoryController;
  beforeClose?: BeforeAppClose;
  agentBusy?: boolean;
  back?: AppBackHandler;
  forward?: AppForwardHandler;
  activate?: AppNavigationActivationHandler;
  /** The last navigation report; activations must match it. */
  navigation: AppNavigationState;
  statusAction?: AppStatusActionHandler;
  noticeAction?: AppNoticeActionHandler;
  /** The action ids the App declared on each live notice key; activations must match. */
  readonly noticeActions: Map<string, ReadonlySet<string>>;
  /** Keys the desktop was told about, so a clear reaches it too. */
  readonly desktopNoticeKeys: Set<string>;
  /** What the App last declared for its status bar; actions must match it. */
  statusItems: readonly AppStatusItem[];
  /** What the App last published; browser back inputs follow it. */
  canGoBack: boolean;
  canGoForward: boolean;
  readonly bindings: ReturnType<typeof createLocalBindingState>;
  readonly chords: ReturnType<typeof createReservedChordState>;
  readonly context: ReturnType<typeof createReadonlyStore<AppContext>>;
  approvalCreditReceiver?: ApprovalCreditReceiver;
  disconnect?: (error?: AppFailureWire) => void;
  hostClosing: boolean;
  readonly lifecycle: ReturnType<typeof createReadonlyStore<AppLifecycle>>;
  readonly theme: ReturnType<typeof createReadonlyStore<string>>;
  readonly versions: {
    chords: number;
    context: number;
    lifecycle: number;
    theme: number;
  };
};

class AppClientTarget extends RpcTarget implements AppClientRpc {
  #disposed = false;
  readonly #state: ClientState;

  constructor(state: ClientState) {
    super();
    this.#state = state;
  }

  disconnect(error?: AppFailureWire) {
    try {
      if (this.#disposed) throw disconnected();
      const cause = error === undefined ? undefined : appFailureFromData(error);
      // Record the acknowledged close before the transport can break, while
      // leaving the port alive long enough to send the acknowledgement.
      this.#state.hostClosing = true;
      if (cause)
        reportCatchFailure(
          "app-session.rpc-disconnect",
          appFailureToError(cause),
        );
      // The RPC result is the graceful-disconnect acknowledgement. Closing the
      // port on a later turn lets Cap'n Web send that acknowledgement first.
      setTimeout(
        () => this.#state.disconnect?.(cause ?? gracefulDisconnect()),
        0,
      );
      return Promise.resolve(rpcSuccess(undefined));
    } catch (cause) {
      return Promise.resolve(rpcFailure<undefined>(cause));
    }
  }

  async requestClose(mode?: "automatic" | "silent" | "update") {
    try {
      if (this.#disposed) throw disconnected();
      const guard = this.#state.beforeClose;
      if (mode !== undefined) {
        // Server-owned work may continue after a person's explicit consent.
        const idle = () =>
          !this.#state.agentBusy && !this.#state.capabilities?.computerBusy;
        if (mode === "automatic" && !idle()) return rpcSuccess(false);
        const allowed = await guard?.(
          mode === "update" ? undefined : "automatic",
        );
        if (allowed === false) return rpcSuccess(false);
        const work = await this.#unsavedWork();
        if (work === "unsaved") return rpcSuccess(false);
        const safe =
          guard !== undefined &&
          allowed === true &&
          work === "none" &&
          !this.#state.capabilities?.computerBusy &&
          // A move by itself would take the letters typed after this answer.
          (mode !== "automatic" || (idle() && !this.#state.typing()));
        // Otherwise it cannot be told, which never moves a window by itself.
        return rpcSuccess(safe ? ("guarded" as const) : mode !== "automatic");
      }
      return rpcSuccess(await (guard?.() ?? true));
    } catch (cause) {
      if (mode !== undefined) {
        reportCatchFailure("app-session.close-consultation", cause);
        return rpcSuccess(mode !== "automatic");
      }
      return rpcFailure<boolean>(cause);
    }
  }

  async #drafts(): Promise<readonly AppDraft[]> {
    const drafts = await Promise.all(
      [...this.#state.unsavedText].map((read) => Promise.resolve(read())),
    );
    return drafts.flat();
  }

  /**
   * The one answer to "is there unsaved work", from the App's draft readers and
   * what the SDK sees: known to be unsaved, clear, or impossible to tell.
   */
  async #unsavedWork(): Promise<"unsaved" | "none" | "unknown"> {
    const drafts = await this.#drafts();
    if (drafts.some(({ stored }) => stored === undefined)) return "unsaved";
    const stored = (field: Element, value: string | null) =>
      drafts.some(
        (draft) => draft.stored?.field === field && draft.text === value,
      );
    return this.#state.hasLocalWork(stored) ? "unknown" : "none";
  }

  async recoverUnsavedText() {
    try {
      if (this.#disposed) throw disconnected();
      const drafts = await this.#drafts();
      return rpcSuccess<readonly AppUnsavedText[]>(
        drafts
          .filter(({ stored, text }) => stored === undefined || text !== "")
          .map(({ title, text }) => ({ title, text })),
      );
    } catch (cause) {
      return rpcFailure<readonly AppUnsavedText[]>(cause);
    }
  }

  async requestBack() {
    try {
      if (this.#disposed) throw disconnected();
      return rpcSuccess(await (this.#state.back?.() ?? false));
    } catch (cause) {
      return rpcFailure<boolean>(cause);
    }
  }

  async requestForward() {
    try {
      if (this.#disposed) throw disconnected();
      return rpcSuccess(await (this.#state.forward?.() ?? false));
    } catch (cause) {
      return rpcFailure<boolean>(cause);
    }
  }

  async activateNavigation(value: AppNavigationActivation) {
    try {
      if (this.#disposed) throw disconnected();
      const activation = parseNavigationActivation(value);
      // A shell's stale copy can still send a crumb or command the App has
      // since dropped; only what it published now reaches the App.
      if (!navigationActivationAllowed(this.#state.navigation, activation))
        return rpcSuccess(false);
      return rpcSuccess(await (this.#state.activate?.(activation) ?? false));
    } catch (cause) {
      return rpcFailure<boolean>(cause);
    }
  }

  async activateStatus(value: AppStatusAction) {
    try {
      if (this.#disposed) throw disconnected();
      const action = parseStatusAction(value);
      // A shell's stale copy can still send an item the App has since
      // dropped or disabled; only what it declares now reaches the App.
      if (!statusActionAllowed(this.#state.statusItems, action))
        return rpcSuccess(false);
      return rpcSuccess(await (this.#state.statusAction?.(action) ?? false));
    } catch (cause) {
      return rpcFailure<boolean>(cause);
    }
  }

  activateNotice(value: NoticeActivation) {
    try {
      if (this.#disposed) throw disconnected();
      const action = parseNoticeActivation(value);
      // A shell's stale copy can still send an action the App has since
      // dropped or resolved; only what it declares now reaches the App.
      const handler = this.#state.noticeAction;
      if (
        handler === undefined ||
        !this.#state.noticeActions.get(action.key)?.has(action.actionId)
      )
        return Promise.resolve(rpcSuccess(false));
      handler(action);
      return Promise.resolve(rpcSuccess(true));
    } catch (cause) {
      return Promise.resolve(rpcFailure<boolean>(cause));
    }
  }

  [Symbol.dispose](): void {
    this.#disposed = true;
  }

  async updateContext(value: VersionedFact<AppContext>) {
    if (this.#disposed) return rpcFailure<undefined>(disconnected());
    return this.#update(value, "context", parseContext, (next) => {
      this.#state.context.update(next);
    });
  }

  reconfigure(value: Parameters<AppClientRpc["reconfigure"]>[0]) {
    let retained: CapabilityGrantWire[] = [];
    try {
      if (this.#disposed) throw disconnected();
      const next = parseHostReconfiguration(value);
      if (next.context.version <= this.#state.versions.context) {
        return Promise.resolve(rpcSuccess(undefined));
      }
      // RPC argument handles are disposed when this call returns. The directory
      // owns duplicates until the next replacement or App disposal.
      for (const grant of next.capabilities)
        retained.push({
          ...grant,
          handle: Schema.decodeUnknownSync(rpcStubSchema)(grant.handle).dup(),
        });
      if (!this.#state.capabilities) throw disconnected();
      this.#state.capabilities.replace(retained);
      retained = [];
      this.#state.versions.context = next.context.version;
      this.#state.context.update(next.context.value);
      return Promise.resolve(rpcSuccess(undefined));
    } catch (cause) {
      for (const grant of retained) disposeRpcValue(grant.handle);
      return Promise.resolve(rpcFailure<undefined>(cause));
    }
  }

  updateLifecycle(value: VersionedFact<AppLifecycle>) {
    try {
      if (this.#disposed) throw disconnected();
      const fact = parseFact(parseLifecycle)(value);
      if (fact.version <= this.#state.versions.lifecycle)
        return Promise.resolve(rpcSuccess(undefined));
      const current = this.#state.lifecycle.get();
      if (!isHostLifecycleTransition(current, fact.value)) {
        throw new AppError("The host sent an invalid lifecycle transition", {
          code: "PROTOCOL",
          retryable: false,
        });
      }
      this.#state.versions.lifecycle = fact.version;
      this.#state.lifecycle.update(fact.value);
      return Promise.resolve(rpcSuccess(undefined));
    } catch (cause) {
      return Promise.resolve(rpcFailure<undefined>(cause));
    }
  }

  async updateReservedChords(value: VersionedFact<readonly ReservedChord[]>) {
    if (this.#disposed) return rpcFailure<undefined>(disconnected());
    return this.#update(value, "chords", parseReservedChords, (next) => {
      this.#state.chords.update(next);
    });
  }

  async updateTheme(value: VersionedFact<string>) {
    if (this.#disposed) return rpcFailure<undefined>(disconnected());
    return this.#update(value, "theme", parseTheme, (next) => {
      this.#state.theme.update(next);
    });
  }

  #update<T>(
    value: VersionedFact<T>,
    key: "chords" | "context" | "theme",
    parse: ReturnType<typeof Schema.decodeUnknownSync<Schema.Decoder<T>>>,
    apply: (next: T) => void,
  ) {
    try {
      const fact = parseFact(parse)(value);
      if (fact.version > this.#state.versions[key]) {
        this.#state.versions[key] = fact.version;
        apply(fact.value);
      }
      return Promise.resolve(rpcSuccess(undefined));
    } catch (cause) {
      return Promise.resolve(rpcFailure<undefined>(cause));
    }
  }
}

export async function connectAppPort(options: {
  readonly epoch: string;
  readonly protocolVersion: AppProtocolVersion;
  readonly isActive: () => boolean;
  readonly onDisposed: () => void;
  readonly port: MessagePort;
  readonly window: Window;
}): Promise<AppRoot> {
  const state = createClientState();
  const target = new AppClientTarget(state);
  const remote = newMessagePortRpcSession<AppHostRpc>(options.port, target);
  let bootstrapOwner:
    Awaited<ReturnType<RpcStub<AppHostRpc>["connect"]>> | undefined;
  const brokenPromise = createBrokenPromise(remote);
  try {
    performance.mark("fungi.app-open.agar-rpc-connect-start");
    // Beside the handshake, so shortcuts are normally there when the App is.
    const keymap = loadAppKeymap();
    const result = await Promise.race([
      remote.connect(
        {
          epoch: options.epoch,
          protocolVersion: options.protocolVersion,
        },
        true,
        true,
        true,
      ),
      brokenPromise,
    ]);
    performance.mark("fungi.app-open.agar-rpc-connect-ready");
    bootstrapOwner = result;
    const bootstrap = unwrapRpcResult(parseBootstrapResult(result));
    if (!options.isActive()) throw cancelled();
    const root = createRoot({
      bootstrap,
      bootstrapOwner,
      keymap,
      options,
      remote,
      state,
      target,
    });
    performance.mark("fungi.app-open.agar-root-created");
    bootstrapOwner = undefined;
    return root;
  } catch (cause) {
    return rejectConnection(cause, options, target, remote, bootstrapOwner);
  }
}

function applyBootstrapFacts(
  state: ClientState,
  facts: ReturnType<typeof parseBootstrapFacts>,
): void {
  // The host may send a newer fact as soon as the App is connected, and it can
  // land before this bootstrap is applied. The newer fact stands; the
  // bootstrap's older copy never replaces it.
  if (facts.context.version > state.versions.context) {
    state.context.update(facts.context.value);
    state.versions.context = facts.context.version;
  }
  if (facts.theme.version > state.versions.theme) {
    state.theme.update(facts.theme.value);
    state.versions.theme = facts.theme.version;
  }
  if (facts.lifecycle.version > state.versions.lifecycle) {
    state.lifecycle.update(facts.lifecycle.value);
    state.versions.lifecycle = facts.lifecycle.version;
  }
  if (facts.chords.version > state.versions.chords) {
    state.chords.update(facts.chords.value);
    state.versions.chords = facts.chords.version;
  }
}

function cancelled(): AppError {
  return new AppError("App connection was cancelled", {
    code: "CANCELLED",
    retryable: false,
  });
}

function createBrokenPromise(remote: RpcStub<AppHostRpc>): Promise<never> {
  // Promise.race owns handshake rejection. Once connected, the root owns
  // disconnect reporting; retaining a logging catch here reports teardown twice.
  return new Promise<never>((_, reject) => {
    remote.onRpcBroken((cause: unknown) => {
      reject(
        new AppError("The app host disconnected", {
          cause,
          code: "DISCONNECTED",
          retryable: true,
        }),
      );
    });
  });
}

function createClientState(): ClientState {
  return {
    unsavedText: new Set(),
    hasLocalWork: () => false,
    typing: () => false,
    hostClosing: false,
    noticeActions: new Map(),
    desktopNoticeKeys: new Set(),
    statusItems: [],
    navigation: { canGoBack: false, canGoForward: false },
    bindings: createLocalBindingState(),
    chords: createReservedChordState([]),
    context: createReadonlyStore({
      computerId: null,
      focus: { editing: false, surface: null },
      openRequest: null,
      visibility: "hidden",
    }),
    lifecycle: createReadonlyStore("connecting"),
    theme: createReadonlyStore("default"),
    canGoBack: false,
    canGoForward: false,
    versions: { chords: -1, context: -1, lifecycle: -1, theme: -1 },
  };
}

function createRoot(options: {
  readonly bootstrap: HostBootstrapWire;
  readonly bootstrapOwner: Awaited<ReturnType<RpcStub<AppHostRpc>["connect"]>>;
  readonly keymap: ReturnType<typeof loadAppKeymap>;
  readonly options: {
    readonly onDisposed: () => void;
    readonly port: MessagePort;
    readonly protocolVersion: AppProtocolVersion;
    readonly window: Window;
  };
  readonly remote: RpcStub<AppHostRpc>;
  readonly state: ClientState;
  readonly target: AppClientTarget;
}): AppRoot {
  const identity = parseIdentity(options.bootstrap.identity);
  const facts = parseBootstrapFacts(options.bootstrap);
  applyBootstrapFacts(options.state, facts);
  const capabilities = createCapabilityDirectory(
    options.bootstrap.capabilities,
  );
  options.state.capabilities = capabilities;
  return createRootRuntime(options, identity, capabilities);
}

function createRootBridge(
  options: Parameters<typeof createRoot>[0],
  identity: ReturnType<typeof parseIdentity>,
  dispose: (error: AppFailureWire) => void,
): () => void {
  return installBrowserBridge({
    bindings: options.state.bindings,
    chords: options.state.chords,
    identity,
    keymap: options.keymap,
    onBroken: (cause) => {
      // A broken bridge is a lost connection unless the App error says why.
      dispose(
        cause instanceof AppError
          ? appErrorData(cause)
          : { reason: "disconnected", retryable: true },
      );
    },
    remote: options.remote,
    window: options.options.window,
    localWork: (read, typing) => {
      options.state.hasLocalWork = read;
      options.state.typing = typing;
    },
  });
}

function createRootRuntime(
  options: Parameters<typeof createRoot>[0],
  identity: ReturnType<typeof parseIdentity>,
  capabilities: ReturnType<typeof createCapabilityDirectory>,
): AppRoot {
  let disposed = false;
  const dispose = (error?: AppFailureWire): void => {
    if (disposed) return;
    disposed = true;
    exhaustCleanup(
      [
        () => {
          if (error) options.state.lifecycle.update("disconnected");
        },
        () => {
          options.state.lifecycle.update("disposing");
        },
        removeBrowserBridge,
        removeBackInputs,
        () => {
          commands.dispose();
        },
        () => {
          options.state.beforeClose = undefined;
          options.state.unsavedText.clear();
          options.state.back = undefined;
          options.state.forward = undefined;
          options.state.activate = undefined;
          options.state.statusAction = undefined;
          if (options.state.approvalCreditReceiver)
            options.state.approvalCreditReceiver.close();
          options.state.noticeAction = undefined;
          options.state.noticeActions.clear();
          options.state.desktopNoticeKeys.clear();
          localNotices.dispose();
        },
        () => {
          capabilities.disconnect();
        },
        () => {
          options.target[Symbol.dispose]();
        },
        () => {
          disposeRpcValue(options.bootstrapOwner);
        },
        () => {
          disposeRpcValue(options.remote);
        },
        () => {
          options.options.port.close();
        },
        () => {
          options.state.lifecycle.update("disposed");
        },
        options.options.onDisposed,
      ],
      "app connection disposal",
    );
  };
  const assertConnected = (): void => {
    if (disposed)
      throw new AppError("The app connection is disposed", {
        code: "DISCONNECTED",
        retryable: true,
      });
  };
  const notices = createNoticeCenter();
  const localNotices = notices.source({ id: "app", label: "" }, (action) => {
    options.state.noticeAction?.(action);
  });
  const ui = createRootUi(
    options.remote,
    assertConnected,
    options.state,
    options.options.protocolVersion,
    notices,
    localNotices,
    options.options.window,
  );
  const commands = createAppCommands(
    options.remote,
    assertConnected,
    () => {
      dispose({
        reason: "disconnected",
        retryable: true,
      });
    },
    options.state.bindings,
    // A key press the App consumed but could not run is said, not dropped.
    (notice) => ui.notify(notice),
  );
  const appWindow = createAppWindow(
    options.state,
    options.remote,
    assertConnected,
  );
  const removeBrowserBridge = createRootBridge(options, identity, dispose);
  const removeBackInputs = installBackInputs({
    window: options.options.window,
    mac: macHistoryKeys(),
    canGoBack: () =>
      options.state.canGoBack && options.state.back !== undefined,
    back: () => {
      const back = options.state.back;
      if (!back) return;
      void Promise.resolve()
        .then(back)
        .catch((cause: unknown) => {
          reportCatchFailure("app-window.back-input", cause);
        });
    },
    canGoForward: () =>
      options.state.canGoForward && options.state.forward !== undefined,
    forward: () => {
      const forward = options.state.forward;
      if (!forward) return;
      void Promise.resolve()
        .then(forward)
        .catch((cause: unknown) => {
          reportCatchFailure("app-window.forward-input", cause);
        });
    },
  });
  options.state.disconnect = dispose;
  options.remote.onRpcBroken((cause: unknown) => {
    if (disposed) return;
    if (!options.state.hostClosing)
      reportCatchFailure(
        "app-session.rpc-disconnect",
        new AppError("The app host disconnected", {
          cause,
          code: "DISCONNECTED",
          retryable: true,
        }),
      );
    disposeRemoteSession(dispose);
  });
  return exposeRoot({
    capabilities: capabilities.directory,
    commands: commands.commands,
    context: options.state.context,
    dispose,
    identity,
    lifecycle: options.state.lifecycle,
    notices,
    theme: options.state.theme,
    ui,
    window: appWindow,
  });
}

function createAppWindow(
  state: ClientState,
  remote: RpcStub<AppHostRpc>,
  assertConnected: () => void,
): AppWindow {
  const navigation = Object.freeze({
    async publish(input: AppNavigationState) {
      assertConnected();
      const wire = parseNavigationStateInput(input);
      state.canGoBack = wire.canGoBack;
      state.canGoForward = wire.canGoForward;
      state.navigation = parseNavigationState(wire);
      await callRpc(remote.reportNavigation(wire), parseVoidResult);
    },
    onActivate(handler: AppNavigationActivationHandler) {
      assertConnected();
      if (state.activate !== undefined)
        throw new AppError("The App already owns navigation activations", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      state.activate = handler;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (state.activate === handler) state.activate = undefined;
      };
    },
    onForward(handler: AppForwardHandler) {
      assertConnected();
      if (state.forward !== undefined)
        throw new AppError("The App already owns Forward requests", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      state.forward = handler;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (state.forward === handler) state.forward = undefined;
      };
    },
    onBack(handler: AppBackHandler) {
      assertConnected();
      if (state.back !== undefined)
        throw new AppError("The App already owns Back requests", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      state.back = handler;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (state.back === handler) state.back = undefined;
      };
    },
  });
  return Object.freeze({
    navigation,
    onRecoverUnsavedText(reader: UnsavedTextReader) {
      assertConnected();
      state.unsavedText.add(reader);
      return () => {
        state.unsavedText.delete(reader);
      };
    },
    onBeforeClose(handler: BeforeAppClose) {
      assertConnected();
      if (state.beforeClose !== undefined)
        throw new AppError("The App already owns a close consultation", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      state.beforeClose = handler;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (state.beforeClose === handler) state.beforeClose = undefined;
      };
    },
  });
}

/** The frame writes by itself, so the browser refuses a press made elsewhere. */
async function copyText(
  appWindow: Window,
  text: string,
): Promise<AppBrowserActionOutcome> {
  try {
    await appWindow.navigator.clipboard.writeText(text);
    return { kind: "copied" };
  } catch (cause) {
    return {
      kind: "refused",
      reason:
        cause instanceof DOMException && cause.name === "NotAllowedError"
          ? "no-user-gesture"
          : "unavailable",
    };
  }
}

/**
 * Let the browser tell the host whether this frame has a live press. Chromium
 * attaches it; other browsers ignore the option and the host decides.
 */
function sendActivation(appWindow: Window, request: number): void {
  const options = { targetOrigin: "*", includeUserActivation: true };
  appWindow.parent.postMessage({ type: APP_ACTIVATION_TYPE, request }, options);
}

function createRootUi(
  remote: RpcStub<AppHostRpc>,
  assertConnected: () => void,
  state: ClientState,
  protocolVersion: AppProtocolVersion,
  notices: NoticeCenter,
  local: NoticeSource,
  appWindow: Window,
): HostUi {
  /** Numbers each save, so its activation message cannot serve another. */
  let saves = 0;
  const reportActivity = createActivityReport(remote);
  return Object.freeze({
    async requestComputerChoice() {
      assertConnected();
      await callRpc(remote.requestComputerChoice(), parseVoidResult);
    },
    async requestBrowserAction(
      input: Parameters<HostUi["requestBrowserAction"]>[0],
    ) {
      assertConnected();
      const parsed = parseBrowserAction(input);
      if (parsed.kind === "refused") return parsed;
      // Nothing may be awaited before this: the write needs the press itself.
      if (parsed.kind === "copyText")
        return await copyText(appWindow, parsed.text);
      saves += 1;
      sendActivation(appWindow, saves);
      return await callRpc(
        remote.requestBrowserAction(parsed, saves),
        parseBrowserActionOutcomeResult,
      );
    },
    onStatusAction(handler: AppStatusActionHandler) {
      assertConnected();
      if (state.statusAction !== undefined)
        throw new AppError("The App already owns its status actions", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      state.statusAction = handler;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (state.statusAction === handler) state.statusAction = undefined;
      };
    },
    async requestAppPermissions(
      input: Parameters<HostUi["requestAppPermissions"]>[0],
    ) {
      assertConnected();
      return await callRpc(
        remote.requestAppPermissions(parsePermissionRequest(input)),
        parsePermissionOutcomeResult,
      );
    },
    async openDesktopSettings() {
      assertConnected();
      await callRpc(remote.openDesktopSettings(), parseVoidResult);
    },
    async openSetup(need: Parameters<HostUi["openSetup"]>[0]) {
      assertConnected();
      return await callRpc(
        remote.openSetup(parseSetupNeed(need)),
        parseSetupOutcomeResult,
      );
    },
    async creditNoticeFacts() {
      assertConnected();
      return await callRpc(
        remote.creditNoticeFacts(),
        parseCreditNoticeFactsResult,
      );
    },
    async openTeamBilling() {
      assertConnected();
      await callRpc(remote.openTeamBilling(), parseVoidResult);
    },
    async openNavigation(input: Parameters<HostUi["openNavigation"]>[0]) {
      assertConnected();
      await callRpc(
        remote.openNavigation(parseNavigation(input)),
        parseVoidResult,
      );
    },
    async reportStatus(items: Parameters<HostUi["reportStatus"]>[0]) {
      assertConnected();
      const parsed = parseStatusItems(items);
      // Actions are checked against this as soon as the App declares it.
      state.statusItems = parsed;
      await callRpc(remote.reportStatus(parsed), parseVoidResult);
    },
    async reportApprovalPreview(
      preview: Parameters<NonNullable<HostUi["reportApprovalPreview"]>>[0],
      onCredit?: (text: string | null) => void,
    ) {
      assertConnected();
      if (state.approvalCreditReceiver) state.approvalCreditReceiver.close();
      const receiver = new ApprovalCreditReceiver((text) => onCredit?.(text));
      state.approvalCreditReceiver = receiver;
      using stub = new RpcStub(receiver);
      await callRpc(
        remote.reportApprovalPreview(parseApprovalPreview(preview), stub),
        parseVoidResult,
      );
    },
    async reportAgentActivity(
      activity: Parameters<NonNullable<HostUi["reportAgentActivity"]>>[0],
    ) {
      assertConnected();
      if (activity === null) {
        state.agentBusy = false;
        await reportActivity(null);
        return;
      }
      const { busy, ...reported } = activity;
      state.agentBusy =
        busy ??
        (reported.phase !== "idle" &&
          reported.phase !== "done" &&
          reported.phase !== "failed");
      // The local close-safety hint is not part of the host's phase contract.
      await reportActivity(reported);
    },
    async reportAgentSessionSelection(
      selection: Parameters<HostUi["reportAgentSessionSelection"]>[0],
    ) {
      assertConnected();
      await callRpc(
        remote.reportAgentSessionSelection(
          parseAgentSessionSelection(selection),
        ),
        parseVoidResult,
      );
    },
    async notify(input: Parameters<HostUi["notify"]>[0]) {
      assertConnected();
      const notice = parseNotice(input);
      // Every notice lands in the App's own center.
      local.report(notice);
      // It leaves for the desktop when it asks to, and also when nothing draws
      // this App's own center yet: an error must never go unseen.
      const toDesktop =
        notice.reach === "desktop" || !notices.snapshot().rendererAttached;
      if (notice.key !== undefined) {
        // Only what the App declared on this key's latest notice can be used.
        if (toDesktop) {
          state.desktopNoticeKeys.add(notice.key);
          state.noticeActions.set(
            notice.key,
            new Set((notice.actions ?? []).map((action) => action.id)),
          );
        } else {
          state.noticeActions.delete(notice.key);
        }
      }
      if (!toDesktop) return;
      // The host's center hears desktop reach only.
      const wire = { ...notice, reach: "desktop" as const };
      // A protocol 2 to 4 host knows only the bare toast: one line, no actions.
      await callRpc(
        protocolVersion >= 5
          ? remote.notify(wire)
          : remote.showToast(legacyToastFor(wire)),
        parseVoidResult,
      );
    },
    async clearNotice(key: string) {
      assertConnected();
      const parsed = parseNoticeKey(key);
      local.clear(parsed);
      state.noticeActions.delete(parsed);
      if (!state.desktopNoticeKeys.delete(parsed)) return;
      // A bare-toast host has no notice to resolve; its toast already faded.
      if (protocolVersion >= 5)
        await callRpc(remote.clearNotice(parsed), parseVoidResult);
    },
    onNoticeAction(handler: AppNoticeActionHandler) {
      assertConnected();
      if (state.noticeAction !== undefined)
        throw new AppError("The App already owns its notice actions", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      state.noticeAction = handler;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (state.noticeAction === handler) state.noticeAction = undefined;
      };
    },
  });
}

function disconnected(): AppError {
  return new AppError("The app connection is disposed", {
    code: "DISCONNECTED",
    retryable: true,
  });
}

function disposeRemoteSession(dispose: (error: AppFailureWire) => void): void {
  dispose({
    reason: "disconnected",
    retryable: true,
  });
}

function exhaustCleanup(
  cleanups: readonly (() => void)[],
  label: string,
): void {
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch (cause) {
      console.warn(`${label} cleanup failed`, cause);
    }
  }
}

function exposeRoot(value: AppRoot): AppRoot {
  return Object.freeze(value);
}

function gracefulDisconnect(): AppFailureWire {
  return {
    reason: "disconnected",
    retryable: false,
  };
}

function isHostLifecycleTransition(
  current: AppLifecycle,
  next: AppLifecycle,
): boolean {
  return (
    current === next ||
    (current === "connected" && next === "suspended") ||
    (current === "suspended" && next === "connected")
  );
}

function parseBootstrapFacts(bootstrap: HostBootstrapWire) {
  const context = parseFact(parseContext)(bootstrap.context);
  const theme = parseFact(parseTheme)(bootstrap.theme);
  const lifecycle = parseFact(parseLifecycle)(bootstrap.lifecycle);
  const chords = parseFact(parseReservedChords)(bootstrap.reservedChords);
  if (lifecycle.value !== "connected" && lifecycle.value !== "suspended")
    throw new AppError("The bootstrap lifecycle is invalid", {
      code: "PROTOCOL",
      retryable: false,
    });
  return { chords, context, lifecycle, theme };
}

function rejectConnection(
  cause: unknown,
  options: { readonly onDisposed: () => void; readonly port: MessagePort },
  target: AppClientTarget,
  remote: RpcStub<AppHostRpc>,
  bootstrapOwner:
    Awaited<ReturnType<RpcStub<AppHostRpc>["connect"]>> | undefined,
): never {
  exhaustCleanup(
    [
      () => {
        target[Symbol.dispose]();
      },
      () => {
        if (bootstrapOwner) disposeRpcValue(bootstrapOwner);
      },
      () => {
        disposeRpcValue(remote);
      },
      () => {
        options.port.close();
      },
      options.onDisposed,
    ],
    "app connection rejection",
  );
  throw cause instanceof AppError
    ? cause
    : new AppError("Unable to establish the app RPC session", {
        cause,
        code: "PROTOCOL",
        retryable: false,
      });
}
