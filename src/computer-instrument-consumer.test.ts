import { describe, expect, it } from "vitest";
import { newMessagePortRpcSession, RpcTarget } from "@fungi.computer/capnweb";
import { createCapabilityDirectory } from "./internal/capabilities.js";
import {
  readComputerFailure,
  computerInstrumentRead,
  computerInstrumentControl,
  readComputerInstrument,
  startInstrumentComputer,
  stopInstrumentComputer,
  readComputerUsage,
  setInstrumentInternetAccess,
  detachInstrumentLocalBackend,
} from "@fungi.computer/agar/computer";

type InstrumentFixtureSnapshot = typeof snapshot;

class InstrumentOwner extends RpcTarget {
  constructor(readonly snapshot: InstrumentFixtureSnapshot) {
    super();
  }
  read() {
    return Promise.resolve(this.snapshot);
  }
  usage() {
    return Promise.resolve({ kind: "unmetered" });
  }
  stop() {
    return Promise.resolve({ state: "sleeping" });
  }
  start() {
    return Promise.resolve({ state: "running" });
  }
  setInternetAccess(enabled: boolean) {
    return Promise.resolve({ enabled, effective: enabled, blockedBy: null });
  }
  detachLocal() {
    return Promise.resolve({ detached: true });
  }
}

function instrument(snapshot: InstrumentFixtureSnapshot) {
  const channel = new MessageChannel();
  const client = newMessagePortRpcSession(channel.port1);
  const peer = newMessagePortRpcSession(
    channel.port2,
    new InstrumentOwner(snapshot),
  );
  const controller = createCapabilityDirectory([
    {
      handle: client,
      id: computerInstrumentRead.id,
      version: computerInstrumentRead.version,
    },
    {
      handle: client,
      id: computerInstrumentControl.id,
      version: computerInstrumentControl.version,
    },
  ]);
  return {
    directory: controller.directory,
    close() {
      controller.disconnect();
      client[Symbol.dispose]();
      peer[Symbol.dispose]();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

const snapshot = {
  computerId: "computer_one",
  name: "Workspace",
  size: null,
  rates: [{ kind: "local", hourlyCoefficient: 0 }],
  runtime: { state: "queued", position: 2 },
  backends: [
    {
      id: "local-abcdefghijklmnop",
      kind: "local",
      status: "offline",
      queuePosition: null,
      hostId: null,
      hostLabel: "Laptop",
      folderLabel: "Code",
      detachable: true,
    },
  ],
  internet: { enabled: true, effective: false, blockedBy: "team" },
};

describe("Computer instrument capability", () => {
  it("decodes the selected Computer snapshot and controls", async () => {
    const owner = instrument(snapshot);
    try {
      await expect(readComputerInstrument(owner.directory)).resolves.toEqual(
        snapshot,
      );
      await expect(stopInstrumentComputer(owner.directory)).resolves.toEqual({
        state: "sleeping",
      });
      await expect(readComputerUsage(owner.directory)).resolves.toEqual({
        kind: "unmetered",
      });
      await expect(startInstrumentComputer(owner.directory)).resolves.toEqual({
        state: "running",
      });
      await expect(
        setInstrumentInternetAccess(owner.directory, false),
      ).resolves.toEqual({ enabled: false, effective: false, blockedBy: null });
      await expect(
        detachInstrumentLocalBackend(owner.directory, "local-abcdefghijklmnop"),
      ).resolves.toEqual({ detached: true });
    } finally {
      owner.close();
    }
  });

  it("rejects malformed host metadata at the RPC boundary", async () => {
    const owner = instrument({
      ...snapshot,
      runtime: { state: "queued", position: 0 },
    });
    try {
      await expect(readComputerInstrument(owner.directory)).rejects.toThrow();
    } finally {
      owner.close();
    }
  });
});

it("preserves named native Computer refusals across the HTTP boundary", async () => {
  for (const [error, code, status] of [
    ["busy", "COMPUTER_BUSY", 409],
    ["billing_denied", "BILLING_ACCESS_DENIED", 403],
    ["selection_changed", "SELECTION_CHANGED", 409],
  ]) {
    const refused = await readComputerFailure(
      Response.json({ error }, { status: Number(status) }),
    );
    expect(refused.code).toBe(code);
  }
});

it.each([
  { status: 403, json: false, code: "CAPABILITY_DENIED", retryable: false },
  { status: 413, json: false, code: "FILE_TOO_LARGE", retryable: false },
  { status: 413, json: true, code: "FILE_TOO_LARGE", retryable: false },
  { status: 503, json: false, code: "HOST_FAILURE", retryable: true },
])(
  "preserves Computer HTTP $status refusals (JSON: $json)",
  async ({ status, json, code, retryable }) => {
    const response = json
      ? Response.json({ error: "payload_too_large" }, { status })
      : new Response(null, { status });
    const refused = await readComputerFailure(response);
    expect(refused).toMatchObject({ code, retryable });
  },
);
