/**
 * The plugin's `bb.host` artifact.
 *
 * - Named export `experimental_providerBridge`: the provider bridge the daemon's
 *   bridge bootstrap imports and drives in its own process (`agy acp` by default,
 *   or `AGY_TRANSPORT=stream-json` for rollback).
 * - Default export: the host RPC entry (`experimental_defineHostEntry`) driving
 *   `agy-pool.v1.*` operations over the sibling `bridge-data` directory.
 * - Named exports `contextRecoveryHint`, `HANDOFF_FILES_HINT`: the two static
 *   context-recovery prompt templates (PLUG-534), re-exported for test harnesses.
 */
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { experimental_providerBridge as acpBridge } from "./src/acp-wrapper.js";
import { hostAgyPoolContract } from "./src/pool-contracts.js";
import { createHostPoolHandlers } from "./src/pool-ops.js";
import { experimental_providerBridge as streamJsonBridge } from "./src/provider-bridge.js";

export const experimental_providerBridge =
  process.env.AGY_TRANSPORT === "stream-json" ? streamJsonBridge : acpBridge;

export { contextRecoveryHint, HANDOFF_FILES_HINT } from "./src/recovery.js";

export default experimental_defineHostEntry({
  contract: hostAgyPoolContract,
  handlers: createHostPoolHandlers(),
});
