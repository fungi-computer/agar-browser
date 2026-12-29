import type { AgentActivity } from "@fungi.computer/agar";
import type { RpcStub } from "@fungi.computer/capnweb";
import {
  callRpc,
  parseAgentActivity,
  parseVoidResult,
  type AppHostRpc,
} from "@fungi.computer/agar/host-contract";

/** What a Cap'n Web peer answers when its target has no such method. */
const UNKNOWN_METHOD = "'reportAgentActivity' is not a function.";

/**
 * Send one App's conversation phase to its host. A host released before this
 * report has no such method: the App is left alone and stops asking it.
 */
export function createActivityReport(
  remote: RpcStub<AppHostRpc>,
): (activity: AgentActivity | null) => Promise<void> {
  let unsupported = false;
  return async (activity) => {
    const parsed = parseAgentActivity(activity);
    if (unsupported) return;
    try {
      await callRpc(remote.reportAgentActivity(parsed), parseVoidResult);
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (!(cause instanceof TypeError) || cause.message !== UNKNOWN_METHOD)
        throw error;
      unsupported = true;
    }
  };
}
