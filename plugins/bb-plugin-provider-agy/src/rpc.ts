/**
 * Server-side RPC registration and unified operation dispatcher for `agy-pool.v1.*`.
 * Routes host-targeted calls through `bb.hosts.experimental_client` and normalizes
 * schema/transport failures into `PoolResult<T>`.
 */
import {
  defineRpcContract,
  experimental_PluginRpcCallError,
  type BbPluginApi,
  type PluginRpcHandlers,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  agyPoolRpcContract,
  agyPoolRpcInputSchemas,
  hostAgyPoolContract,
  type AgyPoolRpcContract,
  type HostAgyPoolContract,
  type PoolError,
  type PoolResult,
} from "./pool-contracts.ts";

export type PoolRpcMethod = keyof AgyPoolRpcContract & string;
type HostPoolMethod = keyof HostAgyPoolContract & string;

export type PoolOperationDispatcher = <M extends PoolRpcMethod>(
  method: M,
  rawInput: unknown,
) => Promise<PluginRpcResult<AgyPoolRpcContract[M]>>;

const INVALID_ARGUMENT_MESSAGES: Record<PoolRpcMethod, string> = {
  "agy-pool.v1.hosts": "Invalid hosts request arguments.",
  "agy-pool.v1.status": "Invalid status request arguments.",
  "agy-pool.v1.account.list": "Invalid account list request arguments.",
  "agy-pool.v1.account.setEnabled": "Invalid account enable/disable arguments.",
  "agy-pool.v1.account.move": "Invalid account move arguments: position must be an integer within the visible account list.",
  "agy-pool.v1.account.setTier":
    "Invalid account tier: expected an integer >= 1. To turn an account off, use account disable.",
  "agy-pool.v1.account.reorder": "Invalid account reorder arguments.",
  "agy-pool.v1.account.unpark": "Invalid account unpark arguments.",
  "agy-pool.v1.account.clearCooldown": "Invalid clear-cooldown arguments.",
  "agy-pool.v1.config.get": "Invalid config get arguments.",
  "agy-pool.v1.config.set": "Invalid config key or value.",
  "agy-pool.v1.refresh": "Invalid refresh request arguments.",
  "agy-pool.v1.refresh.status": "Invalid refresh status request arguments.",
};

function fail<T>(code: PoolError["code"], message: string): PoolResult<T> {
  return { ok: false, error: { code, message } };
}

export function createPoolDispatcher(
  bb: Pick<BbPluginApi, "hosts" | "sdk">,
): PoolOperationDispatcher {
  const hostClient = bb.hosts.experimental_client({
    contract: hostAgyPoolContract,
  });

  return async function dispatch<M extends PoolRpcMethod>(
    method: M,
    rawInput: unknown,
  ): Promise<PluginRpcResult<AgyPoolRpcContract[M]>> {
    const candidate = rawInput === undefined ? {} : rawInput;
    const inputSchema = agyPoolRpcInputSchemas[method];
    const parsed = inputSchema.safeParse(candidate);
    if (!parsed.success) {
      return fail("INVALID_ARGUMENT", INVALID_ARGUMENT_MESSAGES[method]) as PluginRpcResult<
        AgyPoolRpcContract[M]
      >;
    }

    if (method === "agy-pool.v1.hosts") {
      try {
        const list = await bb.sdk.hosts.list();
        return {
          ok: true,
          value: {
            hosts: list.map((h) => ({
              id: h.id,
              name: h.name,
              connected: h.status === "connected",
            })),
          },
        } as PluginRpcResult<AgyPoolRpcContract[M]>;
      } catch {
        return fail("HOST_UNAVAILABLE", "Could not list hosts.") as PluginRpcResult<
          AgyPoolRpcContract[M]
        >;
      }
    }

    let hosts: Awaited<ReturnType<typeof bb.sdk.hosts.list>>;
    try {
      hosts = await bb.sdk.hosts.list();
    } catch {
      return fail("HOST_UNAVAILABLE", "Could not list hosts.") as PluginRpcResult<
        AgyPoolRpcContract[M]
      >;
    }

    const requestedHostId = (parsed.data as { hostId?: string }).hostId;
    let targetHostId: string;
    if (requestedHostId !== undefined) {
      const match = hosts.find((h) => h.id === requestedHostId);
      if (!match || match.status !== "connected") {
        return fail("HOST_UNAVAILABLE", "Selected host is unavailable.") as PluginRpcResult<
          AgyPoolRpcContract[M]
        >;
      }
      targetHostId = match.id;
    } else {
      const connected = hosts.filter((h) => h.status === "connected");
      if (connected.length === 0) {
        return fail("HOST_UNAVAILABLE", "No connected host is available.") as PluginRpcResult<
          AgyPoolRpcContract[M]
        >;
      }
      if (connected.length > 1) {
        return fail(
          "HOST_REQUIRED",
          "Multiple hosts are connected; specify hostId.",
        ) as PluginRpcResult<AgyPoolRpcContract[M]>;
      }
      targetHostId = connected[0]!.id;
    }

    const hostMethod = method as HostPoolMethod;
    const hostInput = {
      ...(parsed.data as Record<string, unknown>),
      hostId: targetHostId,
    };

    try {
      const result = await hostClient.call(hostMethod, hostInput as never, {
        hostId: targetHostId,
      });
      return result as PluginRpcResult<AgyPoolRpcContract[M]>;
    } catch (error) {
      if (error instanceof experimental_PluginRpcCallError && error.code === "invalid_input") {
        return fail(
          "INVALID_ARGUMENT",
          INVALID_ARGUMENT_MESSAGES[method],
        ) as PluginRpcResult<AgyPoolRpcContract[M]>;
      }
      return fail("HOST_UNAVAILABLE", "Host worker is unavailable.") as PluginRpcResult<
        AgyPoolRpcContract[M]
      >;
    }
  };
}

// Accept unknown at the SDK RPC boundary so schema validation errors inside
// server handlers normalize to Result<{ ok: false, error: { code: "INVALID_ARGUMENT" } }>.
const serverRpcContract = defineRpcContract({
  "agy-pool.v1.hosts": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.hosts"].output,
  },
  "agy-pool.v1.status": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.status"].output,
  },
  "agy-pool.v1.account.list": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.account.list"].output,
  },
  "agy-pool.v1.account.setEnabled": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.account.setEnabled"].output,
  },
  "agy-pool.v1.account.move": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.account.move"].output,
  },
  "agy-pool.v1.account.setTier": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.account.setTier"].output,
  },
  "agy-pool.v1.account.reorder": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.account.reorder"].output,
  },
  "agy-pool.v1.account.unpark": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.account.unpark"].output,
  },
  "agy-pool.v1.account.clearCooldown": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.account.clearCooldown"].output,
  },
  "agy-pool.v1.config.get": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.config.get"].output,
  },
  "agy-pool.v1.config.set": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.config.set"].output,
  },
  "agy-pool.v1.refresh": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.refresh"].output,
  },
  "agy-pool.v1.refresh.status": {
    input: z.unknown(),
    output: agyPoolRpcContract["agy-pool.v1.refresh.status"].output,
  },
});

export function registerPoolRpc(
  bb: Pick<BbPluginApi, "rpc" | "hosts" | "sdk">,
  dispatcher: PoolOperationDispatcher = createPoolDispatcher(bb),
): PoolOperationDispatcher {
  const handlers: PluginRpcHandlers<typeof serverRpcContract> = {
    "agy-pool.v1.hosts": (input) => dispatcher("agy-pool.v1.hosts", input),
    "agy-pool.v1.status": (input) => dispatcher("agy-pool.v1.status", input),
    "agy-pool.v1.account.list": (input) => dispatcher("agy-pool.v1.account.list", input),
    "agy-pool.v1.account.setEnabled": (input) =>
      dispatcher("agy-pool.v1.account.setEnabled", input),
    "agy-pool.v1.account.move": (input) => dispatcher("agy-pool.v1.account.move", input),
    "agy-pool.v1.account.setTier": (input) => dispatcher("agy-pool.v1.account.setTier", input),
    "agy-pool.v1.account.reorder": (input) => dispatcher("agy-pool.v1.account.reorder", input),
    "agy-pool.v1.account.unpark": (input) => dispatcher("agy-pool.v1.account.unpark", input),
    "agy-pool.v1.account.clearCooldown": (input) =>
      dispatcher("agy-pool.v1.account.clearCooldown", input),
    "agy-pool.v1.config.get": (input) => dispatcher("agy-pool.v1.config.get", input),
    "agy-pool.v1.config.set": (input) => dispatcher("agy-pool.v1.config.set", input),
    "agy-pool.v1.refresh": (input) => dispatcher("agy-pool.v1.refresh", input),
    "agy-pool.v1.refresh.status": (input) => dispatcher("agy-pool.v1.refresh.status", input),
  };

  bb.rpc.register(serverRpcContract, handlers);
  return dispatcher;
}
