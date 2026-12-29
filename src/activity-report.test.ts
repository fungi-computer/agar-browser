import { describe, expect, it } from "vitest";
import {
  newMessagePortRpcSession,
  RpcStub,
  RpcTarget,
} from "@fungi.computer/capnweb";
import {
  parseAgentActivity,
  type AppHostRpc,
} from "@fungi.computer/agar/host-contract";
import type { AgentActivity } from "@fungi.computer/agar";
import { createActivityReport } from "./internal/activity-report.js";

const activity = {
  agentId: "agent",
  sessionId: "session",
  phase: "thinking",
  chosen: true,
} as const;

/** A real Cap'n Web session to a host object, as the App holds one. */
function session(target: RpcTarget) {
  const channel = new MessageChannel();
  newMessagePortRpcSession(channel.port1, target);
  const remote: RpcStub<AppHostRpc> = newMessagePortRpcSession(channel.port2);
  return {
    remote,
    close: () => {
      remote[Symbol.dispose]();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe("an App's conversation phase", () => {
  it("is ignored quietly by a host released before the report", async () => {
    let calls = 0;
    class OlderHost extends RpcTarget {
      reportStatus() {
        calls += 1;
        return { ok: true, value: undefined };
      }
    }
    const { remote, close } = session(new OlderHost());
    const report = createActivityReport(remote);
    await expect(report(activity)).resolves.toBeUndefined();
    await expect(report(null)).resolves.toBeUndefined();
    expect(calls).toBe(0);
    close();
  });

  it("reaches a host that knows it, and its failures are not swallowed", async () => {
    const heard: unknown[] = [];
    class Host extends RpcTarget {
      reportAgentActivity(value: AgentActivity | null) {
        heard.push(value);
        if (value === null) throw new TypeError("the host broke");
        return { ok: true, value: undefined };
      }
    }
    const { remote, close } = session(new Host());
    const report = createActivityReport(remote);
    await report(activity);
    await expect(report(null)).rejects.toMatchObject({ code: "HOST_FAILURE" });
    expect(heard).toEqual([activity, null]);
    close();
  });

  it("is a closed set of phases that carries no text", () => {
    expect(parseAgentActivity(activity)).toEqual(activity);
    expect(parseAgentActivity(null)).toBeNull();
    for (const bad of [
      { ...activity, phase: "dancing" },
      { ...activity, draft: "my secret" },
      { agentId: "agent", phase: "idle" },
    ])
      expect(() => parseAgentActivity(bad)).toThrow(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );
  });
});
