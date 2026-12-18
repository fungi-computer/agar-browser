import * as Predicate from "effect/Predicate";
import { type RpcStub, RpcTarget } from "@fungi.computer/capnweb";
import { correlationKey } from "@fungi.computer/cairn";

import type { AppCommandHandler, AppCommands } from "@fungi.computer/agar";
import {
  type WhistleAvailability,
  WhistleActionError,
} from "@fungi.computer/whistle";
import { parseFailure } from "@fungi.computer/whistle/wire";
import type { Disposer } from "@fungi.computer/agar";
import type { LocalBinding, LocalBindingState } from "./browser-bridge.js";
import type {
  AppHostRpc,
  CommandHandlerRpc,
  CommandInvocationWire,
  CommandInvocationResultWire,
} from "@fungi.computer/agar/host-contract";

import { AppError } from "@fungi.computer/agar/errors";
import { failureNotice } from "@fungi.computer/agar/notices";
import type { NoticeInput } from "@fungi.computer/agar";
import {
  type RpcResult,
  callRpc,
  rpcFailure,
  rpcSuccess,
  unwrapRpcResult,
} from "@fungi.computer/agar/host-contract";
import {
  appInvocation,
  parseCommand,
  parseCommandId,
  parseCommandInvocation,
  parseCommandResult,
  parseRegisteredCommandResult,
  parseVoidResult,
} from "@fungi.computer/agar/host-contract";

export type AppCommandsController = {
  readonly commands: AppCommands;
  dispose(): void;
};

type CommandRegistration = {
  /** The App's live availability; the definition holds only its snapshot. */
  readonly availability: (() => WhistleAvailability) | undefined;
  commandId: string | undefined;
  /** Settles once the host accepts the registration or it fails. */
  readonly committed: Promise<RegistrationClaim>;
  readonly definition: ReturnType<typeof parseCommand>;
  readonly target: CommandHandlerTarget;
};

type RegistrationClaim =
  | Readonly<{ status: "registered"; commandId: string }>
  | Readonly<{ status: "failed"; cause: unknown }>;

/** Shows a failure to the person, as the App's own error notice. */
export type ReportFailure = (notice: NoticeInput) => Promise<void>;

type RegistrationLease = {
  commit(commandId: string): void;
  release(cause: unknown): void;
  readonly target: CommandHandlerTarget;
};

class CommandHandlerTarget extends RpcTarget implements CommandHandlerRpc {
  #active = true;
  readonly #handler: AppCommandHandler;
  readonly #requests = new Map<string, AbortController>();

  constructor(handler: AppCommandHandler) {
    super();
    this.#handler = handler;
  }

  cancel(requestId: string) {
    try {
      this.#requests.get(parseCommandId(requestId))?.abort();
      return Promise.resolve(rpcSuccess(undefined));
    } catch (cause) {
      return Promise.resolve(rpcFailure<undefined>(cause));
    }
  }

  dispose(): void {
    if (!this.#active) return;
    this.#active = false;
    for (const controller of this.#requests.values()) controller.abort();
    this.#requests.clear();
  }

  async invoke(value: CommandInvocationWire) {
    try {
      if (!this.#active)
        throw new AppError("The command is disposed", {
          code: "DISCONNECTED",
          retryable: true,
        });
      const invocation = parseCommandInvocation(value);
      if (this.#requests.has(invocation.requestId)) {
        throw new AppError("Duplicate command request", {
          code: "PROTOCOL",
          retryable: false,
        });
      }
      if (this.#requests.size >= 64) {
        throw new AppError("Too many command requests", {
          code: "HOST_FAILURE",
          retryable: true,
        });
      }
      const controller = new AbortController();
      this.#requests.set(invocation.requestId, controller);
      try {
        const result = await this.#handler(
          appInvocation(invocation, controller.signal),
        );
        const parsed = parseCommandResult(result);
        return rpcSuccess<CommandInvocationResultWire>(
          parsed === undefined
            ? { status: "handled" }
            : { status: "handled", result: parsed },
        );
      } finally {
        this.#requests.delete(invocation.requestId);
      }
    } catch (cause) {
      if (cause instanceof WhistleActionError) {
        try {
          const failureInput = {
            code: cause.code,
            message: cause.message,
            details: cause.details,
          };
          const failure = parseFailure(failureInput);
          return rpcSuccess<CommandInvocationResultWire>({
            status: "failed",
            error: failure,
          });
        } catch (failureCause) {
          return rpcFailure<CommandInvocationResultWire>(failureCause);
        }
      }
      return rpcFailure<CommandInvocationResultWire>(cause);
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/**
 * Project the commands' single-chord bindings for the iframe's App layer,
 * including a command still registering with the host: an App republishes its
 * catalog as its state changes, and a key pressed while the replacement
 * registers runs once the host accepts it rather than falling through to the
 * browser. Each such press runs once, in press order, and reads availability
 * again when the host accepts the registration; a press whose registration
 * fails is reported, since the browser's default did not run either.
 * `<leader>` sequences belong to the shell, which reaches them through the
 * reserved chord, so they are not matched here.
 */
function localBindings(
  registrations: ReadonlyMap<string, CommandRegistration>,
  reportFailure: ReportFailure | undefined,
): readonly LocalBinding[] {
  const bindings: LocalBinding[] = [];
  for (const registration of registrations.values()) {
    const { availability, committed, definition, target } = registration;
    for (const key of definition.projections?.bindings?.values ?? []) {
      if (key.trim().includes(" ") || key.startsWith("<")) continue;
      bindings.push({
        key,
        run: () => {
          // Read availability when the key is pressed: the registered
          // snapshot lags an edit made just before it. An unavailable
          // command still owns its chord, so the browser default
          // (e.g. Save Page) does not run in its place.
          if (!isAvailableNow(availability, definition)) return;
          void committed
            .then(async (claim) => {
              if (claim.status === "failed") {
                reportKeyFailure(reportFailure, definition.title, claim.cause);
                return;
              }
              // The registration may have taken a host round trip.
              if (!isAvailableNow(availability, definition)) return;
              const outcome = unwrapRpcResult(
                await target.invoke({
                  commandId: claim.commandId,
                  origin: "keyboard",
                  requestId: correlationKey(),
                }),
              );
              if (outcome.status === "failed")
                throw new WhistleActionError(
                  outcome.error.code,
                  outcome.error.message,
                  outcome.error.details,
                );
            })
            .catch((cause: unknown) => {
              console.warn("App key command failed", cause);
            });
        },
      });
    }
  }
  return bindings;
}

function reportKeyFailure(
  reportFailure: ReportFailure | undefined,
  title: string,
  cause: unknown,
): void {
  if (reportFailure === undefined) {
    console.warn(`App key command ${title} was not registered`, cause);
    return;
  }
  void Promise.resolve()
    .then(() => reportFailure(failureNotice(`${title} did not run`, cause)))
    .catch((noticeCause: unknown) => {
      console.warn(
        `App key command ${title} failure was not shown`,
        noticeCause,
        cause,
      );
    });
}

function isAvailableNow(
  availability: (() => WhistleAvailability) | undefined,
  definition: ReturnType<typeof parseCommand>,
): boolean {
  if (availability === undefined)
    return definition.availability?.status !== "unavailable";
  try {
    return availability().status === "available";
  } catch (cause) {
    console.warn("App command availability failed", cause);
    return false;
  }
}

export function createAppCommands(
  remote: RpcStub<AppHostRpc>,
  assertConnected: () => void,
  onFatal: () => void,
  bindings?: LocalBindingState,
  reportFailure?: ReportFailure,
): AppCommandsController {
  const registrations = new Map<string, CommandRegistration>();
  let disposed = false;
  const publishBindings = (): void => {
    bindings?.update(
      disposed ? [] : localBindings(registrations, reportFailure),
    );
  };

  const reportFatal = (cause: unknown): void => {
    try {
      onFatal();
    } catch (callbackError) {
      console.warn("App command failure callback failed", callbackError, cause);
    }
  };

  const supervise = (operation: () => PromiseLike<RpcResult<void>>): void => {
    try {
      void callRpc(operation(), parseVoidResult).catch((cause: unknown) => {
        reportFatal(cause);
      });
    } catch (cause) {
      console.warn("App command RPC supervision failed", cause);
      reportFatal(cause);
    }
  };

  const unregister = (id: string): void => {
    const registration = registrations.get(id);
    if (!registration) return;
    registrations.delete(id);
    registration.target.dispose();
    publishBindings();
    const commandId = registration.commandId;
    if (!disposed && commandId !== undefined) {
      supervise(() => remote.unregisterCommand(commandId));
    }
  };

  const commands = createCommandApi(
    remote,
    assertConnected,
    registrations,
    () => disposed,
    unregister,
    publishBindings,
  );
  return {
    commands,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const registration of registrations.values())
        registration.target[Symbol.dispose]();
      registrations.clear();
      publishBindings();
    },
  };
}

function claimRegistration(
  registrations: Map<string, CommandRegistration>,
  definition: ReturnType<typeof parseCommand>,
  target: CommandHandlerTarget,
  availability: (() => WhistleAvailability) | undefined,
): RegistrationLease {
  const id = definition.id;
  if (registrations.size >= 128 || registrations.has(id)) {
    target.dispose();
    throw new AppError("Command registration is unavailable", {
      code: "INVALID_ARGUMENT",
      retryable: false,
    });
  }
  let settle: (claim: RegistrationClaim) => void = () => undefined;
  const committed = new Promise<RegistrationClaim>((resolve) => {
    settle = resolve;
  });
  const registration: CommandRegistration = {
    availability,
    commandId: undefined,
    committed,
    definition,
    target,
  };
  registrations.set(id, registration);
  let released = false;
  return {
    commit(commandId) {
      if (released) return;
      registration.commandId = commandId;
      settle({ status: "registered", commandId });
    },
    release(cause) {
      if (released) return;
      released = true;
      settle({ status: "failed", cause });
      if (registrations.get(id) === registration) registrations.delete(id);
      target.dispose();
    },
    target,
  };
}

function createCommandApi(
  remote: RpcStub<AppHostRpc>,
  assertConnected: () => void,
  registrations: Map<string, CommandRegistration>,
  isDisposed: () => boolean,
  unregister: (id: string) => void,
  publishBindings: () => void,
): AppCommands {
  return Object.freeze({
    async register(
      command: Parameters<AppCommands["register"]>[0],
      handler: AppCommandHandler,
      availability?: () => WhistleAvailability,
    ): Promise<Disposer> {
      assertConnected();
      if (!Predicate.isFunction(handler)) {
        throw new AppError("Command handler must be a function", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      }
      if (availability !== undefined && !Predicate.isFunction(availability)) {
        throw new AppError("Command availability must be a function", {
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
      }
      const definition = parseCommand(command);
      const target = new CommandHandlerTarget(handler);
      const lease = claimRegistration(
        registrations,
        definition,
        target,
        availability,
      );
      // Bind the key now: the host round trip below can outlast the gap
      // between an App's catalog republishes.
      publishBindings();
      try {
        const registration = await registerRemoteCommand(
          remote,
          definition,
          lease.target,
        );
        if (isDisposed()) {
          await rejectDisposedRegistration(
            remote,
            registration.commandId,
            target,
          );
        }
        lease.commit(registration.commandId);
      } catch (cause) {
        lease.release(cause);
        publishBindings();
        throw cause;
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        unregister(definition.id);
      };
    },
  });
}

async function registerRemoteCommand(
  remote: RpcStub<AppHostRpc>,
  definition: ReturnType<typeof parseCommand>,
  target: CommandHandlerTarget,
) {
  return callRpc(
    remote.registerCommand(definition, target),
    parseRegisteredCommandResult,
  );
}

async function rejectDisposedRegistration(
  remote: RpcStub<AppHostRpc>,
  commandId: string,
  target: CommandHandlerTarget,
): Promise<never> {
  target.dispose();
  await callRpc(remote.unregisterCommand(commandId), parseVoidResult);
  throw new AppError("The command controller is disposed", {
    code: "DISCONNECTED",
    retryable: true,
  });
}
