import {
  disposeRpcValue,
  observeHandleCalls,
} from "@fungi.computer/agar/host-contract";
import type {
  CapabilityContract,
  CapabilityDirectory,
} from "@fungi.computer/agar";
import type { CapabilityGrantWire } from "@fungi.computer/agar/host-contract";

import { AppError } from "@fungi.computer/agar/errors";
import { RpcStub } from "@fungi.computer/capnweb";
import { parseCapabilityGrant } from "@fungi.computer/agar/host-contract";
import { createReadonlyStore } from "@fungi.computer/agar/host-contract";

export type CapabilityDirectoryController = {
  readonly computerBusy: boolean;
  readonly directory: CapabilityDirectory;
  replace(values: readonly CapabilityGrantWire[]): void;
  disconnect(): void;
};

export function createCapabilityDirectory(
  values: readonly CapabilityGrantWire[],
): CapabilityDirectoryController {
  const grants = new Map<string, object>();
  const version = createReadonlyStore(0);
  let disconnected = false;
  let operations = 0;
  // Deliberately conservative: recent Computer I/O is not proof every local
  // byte has finished. A needless question is safer than interrupting a send.
  const cooldownMs = 5_000;
  let busyUntil = 0;
  const startOperation = () => {
    operations++;
    busyUntil = Date.now() + cooldownMs;
    return () => {
      operations--;
      busyUntil = Date.now() + cooldownMs;
    };
  };

  const decode = (nextValues: readonly CapabilityGrantWire[]) => {
    const next = new Map<string, object>();
    try {
      for (const value of nextValues) {
        const grant = parseCapabilityGrant(value);
        const key = capabilityKey(grant.id, grant.version);
        if (next.has(key)) {
          disposeRpcValue(grant.handle);
          throw new AppError("Duplicate capability grant", {
            code: "PROTOCOL",
            retryable: false,
          });
        }
        if (grant.id.startsWith("computer."))
          observeHandleCalls(
            grant.handle,
            startOperation,
            (reply): reply is object => reply instanceof RpcStub,
          );
        // Do not clone or freeze an object-capability handle.
        next.set(key, grant.handle);
      }
    } catch (cause) {
      for (const handle of next.values()) disposeRpcValue(handle);
      throw cause;
    }
    return next;
  };
  for (const [key, handle] of decode(values)) grants.set(key, handle);

  const dispose = (handles: Iterable<object>): void => {
    for (const handle of handles) disposeRpcValue(handle);
  };

  const find = (contract: CapabilityContract<unknown>): object | undefined => {
    if (disconnected) {
      throw new AppError("The app connection is disposed", {
        code: "DISCONNECTED",
        retryable: true,
      });
    }
    const key = capabilityKey(contract.id, contract.version);
    return grants.get(key);
  };

  const directory: CapabilityDirectory = Object.freeze({
    get version() {
      return version.get();
    },
    subscribe: (listener) => version.subscribe(listener),
    has(contract: CapabilityContract<unknown>) {
      return !disconnected && Boolean(find(contract));
    },
    require<T>(contract: CapabilityContract<T>): T {
      const handle = find(contract);
      if (!handle) {
        throw new AppError("The capability is not granted", {
          code: "CAPABILITY_DENIED",
          retryable: false,
        });
      }
      try {
        return contract.schema.parse(handle);
      } catch (cause) {
        throw new AppError("The capability interface is malformed", {
          cause,
          code: "PROTOCOL",
          retryable: false,
        });
      }
    },
  });
  return {
    directory,
    get computerBusy() {
      return operations > 0 || Date.now() < busyUntil;
    },
    replace(values) {
      if (disconnected)
        throw new AppError("The app connection is disposed", {
          code: "DISCONNECTED",
          retryable: true,
        });
      const next = decode(values);
      const previous = [...grants.values()];
      grants.clear();
      for (const [key, handle] of next) grants.set(key, handle);
      dispose(
        previous.filter((handle) => ![...next.values()].includes(handle)),
      );
      version.update(version.get() + 1);
    },
    disconnect() {
      if (disconnected) return;
      disconnected = true;
      dispose(grants.values());
      grants.clear();
      version.update(version.get() + 1);
    },
  };
}

function capabilityKey(id: string, version: number): string {
  return `${id}@${String(version)}`;
}
