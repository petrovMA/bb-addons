/**
 * Host-side pool operations dispatcher backing `host.ts` (`experimental_defineHostEntry`).
 * Reads and mutates canonical `bridge-data` resolved from `experimental_paths.dataDir`.
 */
import type { ExperimentalHostRpcHandlers } from "@get-bb/plugin-sdk/host";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { listAccounts, type QuotaGroup } from "./accounts.ts";
import { installAvailable } from "./installs.ts";
import { canonicalDataDir, PoolStateError, withAccountsLock } from "./pool-files.ts";
import {
  accountTierOf,
  computeActiveGroups,
  effectiveGroupCooldownUntilMs,
  isRoutingWindowFresh,
  readAccountsRouting,
  readValidAccountsUsage,
  type RoutingWindow,
  type UsageRecord,
} from "./pool-routing.ts";
import { mutatePoolState, readLockedRoutingView } from "./pool-state.ts";
import { getRefreshJobStatus, startRefreshJob } from "./pool-usage.ts";
import {
  hostAgyPoolContract,
  type AccountListValue,
  type AccountUsageView,
  type AccountUsageWindowView,
  type AccountView,
  type ConfigGetValue,
  type ParkedReasonPublic,
  type PoolError,
  type PoolErrorCode,
  type PoolResult,
  type PoolStatus,
} from "./pool-contracts.ts";

export function resolveBridgeDataDir(hostDataDir: string): string {
  if (typeof hostDataDir !== "string" || !isAbsolute(hostDataDir)) {
    throw new PoolStateError("IO_ERROR", "Host data directory is unavailable");
  }
  const normalized = resolve(hostDataDir);
  const parent = dirname(normalized);
  if (normalized === "/" || parent === normalized) {
    throw new PoolStateError("IO_ERROR", "Host data directory is unavailable");
  }
  const target =
    basename(normalized) === "bridge-data" ? normalized : join(parent, "bridge-data");
  return canonicalDataDir(target);
}

export function normalizeParkedReason(reason: string | undefined): ParkedReasonPublic | null {
  if (reason === undefined) return null;
  // A legacy null or empty reason still parks (§3.2): show the safe generic name.
  if (typeof reason !== "string" || reason.length === 0) return "other";
  if (
    reason === "auth-dead" ||
    reason === "tos-disabled" ||
    reason === "validation-required" ||
    reason === "ineligible"
  ) {
    return reason;
  }
  return "other";
}

function toIntTime(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function mapUsageWindow(w: RoutingWindow, nowMs: number): AccountUsageWindowView {
  return {
    bucketId: w.bucketId,
    durationMs: w.durationMs !== null && Number.isFinite(w.durationMs) && w.durationMs > 0
      ? Math.trunc(w.durationMs)
      : null,
    utilization:
      w.utilization !== null && Number.isFinite(w.utilization)
        ? Math.max(0, Math.min(1, w.utilization))
        : null,
    resetAtMs: w.resetAtMs !== null ? toIntTime(w.resetAtMs) : null,
    exhausted: w.exhausted === true,
    observedAtMs: toIntTime(w.observedAtMs),
    stale: !isRoutingWindowFresh(w, nowMs),
  };
}

function mapUsageRecord(rec: UsageRecord | undefined, nowMs: number): AccountUsageView | null {
  if (rec === undefined) return null;
  const groups: AccountUsageView["groups"] = {};
  for (const g of ["gemini", "3p"] as const) {
    const wins = rec.groups[g];
    if (Array.isArray(wins) && wins.length > 0) {
      groups[g] = wins.map((w) => mapUsageWindow(w, nowMs));
    }
  }
  return {
    lastAttemptAtMs: toIntTime(rec.lastAttemptAtMs),
    lastSuccessAtMs: rec.lastSuccessAtMs !== null ? toIntTime(rec.lastSuccessAtMs) : null,
    lastResult: rec.lastResult,
    errorCode: rec.errorCode,
    groups,
  };
}

export function buildPoolStatus(bridgeDataDir: string, hostId: string): PoolStatus {
  return withAccountsLock(bridgeDataDir, (dir) => {
    const nowMs = Date.now();
    const view = readLockedRoutingView(dir);
    const homes = listAccounts(dir);
    const usage = readValidAccountsUsage(dir, view.state.accounts);
    const routing = readAccountsRouting(dir, nowMs);
    const locallyAvailable = (label: string) =>
      view.localHomes.has(label) && installAvailable(dir, view.accounts[label]?.install);

    const activeMap = computeActiveGroups({
      state: view.state,
      mergedAccounts: view.accounts,
      homes,
      locallyAvailable,
      usage,
      routing,
      nowMs,
      canonicalDir: dir,
    });

    const visibleOrdered = Object.entries(view.state.accounts)
      .filter(([, shared]) => shared.inventoryPresent)
      .sort(([, a], [, b]) => a.order - b.order);

    const accounts: AccountView[] = visibleOrdered.map(([label, shared]) => {
      const merged = view.accounts[label];
      const u = Object.hasOwn(usage.accounts, label) ? usage.accounts[label] : undefined;
      return {
        label,
        position: shared.order,
        tier: accountTierOf(shared),
        enabled: shared.enabled,
        locallyAvailable: locallyAvailable(label),
        localOnly: view.localOnly.has(label),
        activeGroups: (activeMap.get(label) ?? []) as QuotaGroup[],
        parkedReason: normalizeParkedReason(merged.parkedReason),
        cooldownUntilMs: {
          gemini: toIntTime(effectiveGroupCooldownUntilMs(merged, "gemini")),
          "3p": toIntTime(effectiveGroupCooldownUntilMs(merged, "3p")),
        },
        wholeAccountCooldownUntilMs: Math.max(
          toIntTime(merged.wholeAccountCooldownUntilMs),
          toIntTime(merged.parkedUntilMs),
        ),
        lastUsedMs: toIntTime(merged.lastUsedMs),
        usage: mapUsageRecord(u, nowMs),
      };
    });

    return {
      hostId,
      role: view.satellite ? "satellite" : "owner",
      asOfMs: nowMs,
      routingRevision: view.state.routingRevision,
      config: {
        accountSelection: view.state.pool.accountSelection,
        switchThreshold: view.state.pool.switchThreshold,
      },
      accounts,
    };
  });
}

export function toPoolError(error: unknown): PoolError {
  if (error instanceof PoolStateError) {
    if (error.code === "READ_ONLY") {
      return {
        code: "READ_ONLY",
        message: error.readOnlyReason === "satellite-local-account"
          ? "This account exists only on this pool satellite; add it on the owner host with add-account or import-accounts (see README, adding an account)."
          : "This host is a pool satellite; run shared pool changes on the owner host.",
      };
    }
    if (error.code === "AGY_ACCOUNT_DISABLED") {
      return { code: "INVALID_STATE", message: "Account is disabled." };
    }
    const code: PoolErrorCode = error.code;
    return { code, message: error.message };
  }
  return { code: "IO_ERROR", message: "Account pool operation failed." };
}

function runSyncPoolOp<T>(fn: () => T): PoolResult<T> {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error: toPoolError(error) };
  }
}

export function createHostPoolHandlers(): ExperimentalHostRpcHandlers<typeof hostAgyPoolContract> {
  const effectiveHostId = (hostId?: string) => hostId ?? "local";

  return {
    "agy-pool.v1.status": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.account.list": (input, context): PoolResult<AccountListValue> =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        const status = buildPoolStatus(dir, effectiveHostId(input.hostId));
        return {
          hostId: status.hostId,
          routingRevision: status.routingRevision,
          accounts: status.accounts,
        };
      }),

    "agy-pool.v1.account.setEnabled": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        mutatePoolState(
          dir,
          { kind: "setEnabled", label: input.label, enabled: input.enabled },
          input.expectedRevision,
        );
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.account.move": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        mutatePoolState(
          dir,
          { kind: "move", label: input.label, position: input.position },
          input.expectedRevision,
        );
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.account.setTier": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        mutatePoolState(
          dir,
          { kind: "setTier", label: input.label, tier: input.tier },
          input.expectedRevision,
        );
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.account.reorder": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        mutatePoolState(
          dir,
          { kind: "reorder", labels: input.labels },
          input.expectedRevision,
        );
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.account.unpark": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        mutatePoolState(dir, { kind: "unpark", label: input.label });
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.account.clearCooldown": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        mutatePoolState(dir, {
          kind: "clearCooldown",
          label: input.label,
          group: input.group ?? "all",
        });
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.config.get": (input, context): PoolResult<ConfigGetValue> =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        const status = buildPoolStatus(dir, effectiveHostId(input.hostId));
        return {
          hostId: status.hostId,
          routingRevision: status.routingRevision,
          config: status.config,
        };
      }),

    "agy-pool.v1.config.set": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        mutatePoolState(
          dir,
          { kind: "setPoolConfig", key: input.key, value: input.value },
          input.expectedRevision,
        );
        return buildPoolStatus(dir, effectiveHostId(input.hostId));
      }),

    "agy-pool.v1.refresh": async (input, context) => {
      const lease = context.experimental_retainWorker();
      let retainedByWorker = false;
      try {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        const job = startRefreshJob(dir, effectiveHostId(input.hostId), input.label, {
          onWorkerStarted: (done) => {
            retainedByWorker = true;
            void done.finally(() => {
              void lease.dispose();
            });
          },
        });
        return { ok: true, value: job };
      } catch (error) {
        return { ok: false, error: toPoolError(error) };
      } finally {
        if (!retainedByWorker) {
          await lease.dispose();
        }
      }
    },

    "agy-pool.v1.refresh.status": (input, context) =>
      runSyncPoolOp(() => {
        const dir = resolveBridgeDataDir(context.experimental_paths.dataDir);
        return getRefreshJobStatus(dir, effectiveHostId(input.hostId), input.jobId);
      }),
  };
}
