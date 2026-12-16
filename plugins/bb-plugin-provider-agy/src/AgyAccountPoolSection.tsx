/**
 * "Antigravity Account Pool" settings section (§7).
 * Browser-safe React component: communicates exclusively via `useRpc` (`agy-pool.v1.*`),
 * never imports Node modules, spawn helpers, or credential files.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type {
  AccountUsageWindowView,
  AccountView,
  AgyPoolRpcContract,
  HostInfo,
  ParkedReasonPublic,
  PoolError,
  PoolGroup,
  PoolResult,
  PoolSelection,
  PoolStatus,
  RefreshJob,
} from "./pool-contracts.ts";

const STRATEGY_OPTIONS: ReadonlyArray<{ value: PoolSelection; label: string }> = [
  { value: "lru", label: "LRU (least recently used in the highest free tier, default)" },
  { value: "stay", label: "Stay (keep current until limit/cooldown)" },
  { value: "first", label: "First (always pick the first free position)" },
  { value: "spread", label: "Spread (balance turns & quota rate)" },
  { value: "expiring-first", label: "Expiring first (soonest reset)" },
];

const STATUS_REFRESH_INTERVAL_MS = 15_000;
const TIMER_TICK_INTERVAL_MS = 1_000;
const REFRESH_JOB_POLL_INTERVAL_MS = 1_000;
const WINDOW_STALE_MS = 15 * 60_000;

function formatParkedLabel(reason: ParkedReasonPublic): string {
  switch (reason) {
    case "auth-dead":
      return "auth dead";
    case "tos-disabled":
      return "ToS disabled";
    case "validation-required":
      return "validation required";
    case "ineligible":
      return "ineligible";
    case "other":
      return "other";
  }
}

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1_000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatWindowTitle(durationMs: number | null): string {
  if (durationMs === null) return "Other window";
  if (durationMs === 18_000_000) return "5h";
  if (durationMs === 604_800_000) return "7d";
  if (durationMs % 86_400_000 === 0) return `${durationMs / 86_400_000}d`;
  if (durationMs % 3_600_000 === 0) return `${durationMs / 3_600_000}h`;
  if (durationMs % 60_000 === 0) return `${durationMs / 60_000}m`;
  return `${Math.round(durationMs / 1_000)}s`;
}

function formatGroupTitle(group: PoolGroup): string {
  return group === "gemini" ? "Gemini" : "Claude (3P)";
}

function formatActiveBadge(groups: readonly PoolGroup[]): string {
  const names = groups.map((g) => (g === "gemini" ? "Gemini" : "Claude"));
  return `Active (${names.join(", ")})`;
}

function isWindowStale(w: AccountUsageWindowView, nowMs: number): boolean {
  if (w.stale) return true;
  if (nowMs - w.observedAtMs > WINDOW_STALE_MS) return true;
  if (w.resetAtMs !== null && nowMs >= w.resetAtMs) return true;
  return false;
}

function formatRefreshNotice(job: RefreshJob): string {
  const failed = job.accounts.filter((a) => a.status === "failed");
  const updated = job.accounts.filter((a) => a.status === "updated" || a.status === "partial");
  const skipped = job.accounts.filter((a) => a.status === "skipped");
  if (job.status === "running") {
    const doneCount = job.accounts.filter((a) => a.status !== "pending").length;
    return `Refreshing usage (${doneCount}/${job.accounts.length})...`;
  }
  if (failed.length > 0 && updated.length === 0) {
    return `Refresh finished with failures (${failed.map((a) => `${a.label}: ${a.reason ?? "FAILED"}`).join(", ")}).`;
  }
  if (failed.length > 0) {
    return `Refresh updated ${updated.length}, skipped ${skipped.length}, failed ${failed.length}.`;
  }
  return `Refresh completed (${updated.length} updated, ${skipped.length} skipped).`;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Request failed.";
}

export function AgyAccountPoolSection() {
  const rpc = useRpc<AgyPoolRpcContract>();
  const [hosts, setHosts] = useState<HostInfo[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string | undefined>(undefined);
  const [status, setStatus] = useState<PoolStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [hostError, setHostError] = useState<PoolError | null>(null);
  const [actionError, setActionError] = useState<{ scope: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [thresholdDraft, setThresholdDraft] = useState<string>("0.98");
  const [positionDrafts, setPositionDrafts] = useState<Record<string, string>>({});
  const [tierDrafts, setTierDrafts] = useState<Record<string, string>>({});
  const [clearGroups, setClearGroups] = useState<Record<string, "all" | "gemini" | "3p">>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const mountedRef = useRef(true);
  const pendingRef = useRef<string | null>(null);
  const selectedHostRef = useRef<string | undefined>(selectedHostId);
  const rpcRef = useRef(rpc);
  const syncedThresholdRef = useRef<string | null>(null);
  const syncedPositionsRef = useRef<Record<string, string> | null>(null);
  const syncedTiersRef = useRef<Record<string, string> | null>(null);

  selectedHostRef.current = selectedHostId;
  pendingRef.current = pendingKey;
  rpcRef.current = rpc;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncDraftsFromStatus = useCallback(
    (next: PoolStatus, opts: { preserveDirty?: boolean } = {}) => {
      const preserveDirty = opts.preserveDirty === true;
      const prevSyncedThreshold = syncedThresholdRef.current;
      const nextThreshold = String(next.config.switchThreshold);
      if (!preserveDirty || prevSyncedThreshold === null) {
        setThresholdDraft(nextThreshold);
      } else {
        setThresholdDraft((cur) => (cur === prevSyncedThreshold ? nextThreshold : cur));
      }
      syncedThresholdRef.current = nextThreshold;

      const syncRowDrafts = (
        syncedRef: { current: Record<string, string> | null },
        setDrafts: (update: (cur: Record<string, string>) => Record<string, string>) => void,
        valueOf: (acc: PoolStatus["accounts"][number]) => number,
      ) => {
        const prevSynced = syncedRef.current;
        const nextValues: Record<string, string> = {};
        for (const acc of next.accounts) {
          nextValues[acc.label] = String(valueOf(acc));
        }
        if (!preserveDirty || prevSynced === null) {
          setDrafts(() => nextValues);
        } else {
          setDrafts((cur) => {
            const merged: Record<string, string> = {};
            for (const acc of next.accounts) {
              const label = acc.label;
              const nextVal = nextValues[label];
              const curVal = cur[label];
              const prevVal = prevSynced[label];
              merged[label] =
                curVal === undefined || prevVal === undefined || curVal === prevVal
                  ? nextVal
                  : curVal;
            }
            return merged;
          });
        }
        syncedRef.current = nextValues;
      };
      syncRowDrafts(syncedPositionsRef, setPositionDrafts, (acc) => acc.position);
      syncRowDrafts(syncedTiersRef, setTierDrafts, (acc) => acc.tier);
    },
    [],
  );

  const loadStatus = useCallback(
    async (hostIdOverride?: string, opts: { quiet?: boolean; preserveDirty?: boolean } = {}) => {
      const targetHost = hostIdOverride ?? selectedHostRef.current;
      if (!opts.quiet) setLoading(true);
      try {
        const res = await rpcRef.current.call(
          "agy-pool.v1.status",
          targetHost ? { hostId: targetHost } : {},
        );
        if (!mountedRef.current) return;
        if (!res.ok) {
          setHostError(res.error);
          if (!opts.quiet) setStatus(null);
          return;
        }
        setHostError(null);
        setStatus(res.value);
        syncDraftsFromStatus(res.value, {
          preserveDirty: opts.preserveDirty ?? opts.quiet === true,
        });
        if (selectedHostRef.current === undefined) {
          setSelectedHostId(res.value.hostId);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setHostError({ code: "HOST_UNAVAILABLE", message: errorMessageOf(err) });
      } finally {
        if (mountedRef.current && !opts.quiet) setLoading(false);
      }
    },
    [syncDraftsFromStatus],
  );

  useEffect(() => {
    let active = true;
    const init = async () => {
      setLoading(true);
      try {
        const hostsRes = await rpcRef.current.call("agy-pool.v1.hosts", {});
        if (!active || !mountedRef.current) return;
        if (!hostsRes.ok) {
          setHostError(hostsRes.error);
          setLoading(false);
          return;
        }
        const list = hostsRes.value.hosts;
        setHosts(list);
        const firstConnected = list.find((h) => h.connected)?.id;
        const initialHostId = firstConnected ?? list[0]?.id;
        if (initialHostId !== undefined) {
          setSelectedHostId(initialHostId);
        }
        await loadStatus(initialHostId);
      } catch (err) {
        if (!active || !mountedRef.current) return;
        setHostError({ code: "HOST_UNAVAILABLE", message: errorMessageOf(err) });
        setLoading(false);
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [loadStatus]);

  // Client-side 1-second timer tick for live cooldowns and stale badges (no RPC/CLI calls).
  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, TIMER_TICK_INTERVAL_MS);
    (id as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(id);
  }, []);

  // Cache-only background status refresh every 15 seconds while visible.
  useEffect(() => {
    const id = setInterval(() => {
      if (pendingRef.current !== null) return;
      void loadStatus(selectedHostRef.current, { quiet: true });
    }, STATUS_REFRESH_INTERVAL_MS);
    (id as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(id);
  }, [loadStatus]);

  const handleHostChange = useCallback(
    async (nextHostId: string) => {
      setActionError(null);
      setNotice(null);
      setSelectedHostId(nextHostId || undefined);
      await loadStatus(nextHostId || undefined);
    },
    [loadStatus],
  );

  const runAction = useCallback(
    async <T,>(
      key: string,
      scope: string,
      exec: () => Promise<PoolResult<T>>,
      onSuccess: (val: T) => Promise<void> | void,
    ) => {
      if (pendingRef.current !== null) return;
      pendingRef.current = key;
      setPendingKey(key);
      setActionError(null);
      setNotice(null);
      try {
        const res = await exec();
        if (!mountedRef.current) return;
        if (!res.ok) {
          if (res.error.code === "STALE_REVISION") {
            setActionError({
              scope,
              message: "Pool state changed elsewhere; reloaded latest state. Please retry.",
            });
            await loadStatus(selectedHostRef.current, { quiet: true, preserveDirty: false });
          } else if (
            res.error.code === "HOST_UNAVAILABLE" ||
            res.error.code === "HOST_REQUIRED"
          ) {
            setHostError(res.error);
          } else {
            setActionError({ scope, message: `${res.error.code}: ${res.error.message}` });
          }
          return;
        }
        await onSuccess(res.value);
      } catch (err) {
        if (!mountedRef.current) return;
        setActionError({ scope, message: errorMessageOf(err) });
      } finally {
        if (mountedRef.current) {
          pendingRef.current = null;
          setPendingKey(null);
        }
      }
    },
    [loadStatus],
  );

  const applyNewStatus = useCallback(
    (next: PoolStatus) => {
      setHostError(null);
      setStatus(next);
      syncDraftsFromStatus(next);
    },
    [syncDraftsFromStatus],
  );

  const effectiveHostId = selectedHostId ?? status?.hostId;
  const isSatellite = status?.role === "satellite";
  const isBusy = pendingKey !== null;

  const handleStrategyChange = (strategy: PoolSelection) => {
    if (!status || isSatellite) return;
    void runAction(
      "config:strategy",
      "config",
      () =>
        rpc.call("agy-pool.v1.config.set", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          key: "accountSelection",
          value: strategy,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleThresholdSave = () => {
    if (!status || isSatellite) return;
    const trimmed = thresholdDraft.trim();
    if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(trimmed)) {
      setActionError({ scope: "config", message: "Switch threshold must be a number in [0, 1]." });
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      setActionError({ scope: "config", message: "Switch threshold must be between 0 and 1." });
      return;
    }
    void runAction(
      "config:threshold",
      "config",
      () =>
        rpc.call("agy-pool.v1.config.set", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          key: "switchThreshold",
          value: num,
          expectedRevision: status.routingRevision,
        }),
      (next) => {
        applyNewStatus(next);
        setNotice("Threshold saved.");
      },
    );
  };

  const pollRefreshJob = useCallback(
    async (initialJob: RefreshJob, scope: string) => {
      let current = initialJob;
      setNotice(formatRefreshNotice(current));
      while (current.status === "running" && mountedRef.current) {
        await new Promise((resolve) => setTimeout(resolve, REFRESH_JOB_POLL_INTERVAL_MS));
        if (!mountedRef.current) return;
        const pollRes = await rpcRef.current.call("agy-pool.v1.refresh.status", {
          hostId: current.hostId,
          jobId: current.jobId,
        });
        if (!mountedRef.current) return;
        if (!pollRes.ok) {
          setActionError({
            scope,
            message: `${pollRes.error.code}: ${pollRes.error.message}`,
          });
          break;
        }
        current = pollRes.value;
        setNotice(formatRefreshNotice(current));
      }
      await loadStatus(current.hostId, { quiet: true });
    },
    [loadStatus],
  );

  const handleRefresh = (label?: string) => {
    const scope = label ? `account:${label}` : "config";
    const key = label ? `refresh:${label}` : "refresh:all";
    void runAction(
      key,
      scope,
      () =>
        rpc.call("agy-pool.v1.refresh", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          ...(label !== undefined ? { label } : {}),
        }),
      async (job) => {
        await pollRefreshJob(job, scope);
      },
    );
  };

  const handleToggleEnabled = (account: AccountView) => {
    if (!status || isSatellite) return;
    void runAction(
      `enable:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.setEnabled", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          label: account.label,
          enabled: !account.enabled,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleSetPosition = (account: AccountView) => {
    if (!status || isSatellite) return;
    const raw = (positionDrafts[account.label] ?? "").trim();
    const parsed = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > status.accounts.length) {
      setActionError({
        scope: `account:${account.label}`,
        message: `Position must be an integer between 1 and ${status.accounts.length}.`,
      });
      setPositionDrafts((prev) => ({ ...prev, [account.label]: String(account.position) }));
      return;
    }
    if (parsed === account.position) return;
    void runAction(
      `position:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.move", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          label: account.label,
          position: parsed,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleSaveTier = (account: AccountView) => {
    if (!status || isSatellite) return;
    const raw = (tierDrafts[account.label] ?? "").trim();
    const parsed = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      setActionError({
        scope: `account:${account.label}`,
        message:
          parsed === 0
            ? "Tier must be an integer >= 1. To turn the account off, use the Enabled switch."
            : "Tier must be an integer >= 1.",
      });
      setTierDrafts((prev) => ({ ...prev, [account.label]: String(account.tier) }));
      return;
    }
    if (parsed === account.tier) return;
    void runAction(
      `tier:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.setTier", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          label: account.label,
          tier: parsed,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    if (!status || isSatellite) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= status.accounts.length) return;
    const labels = status.accounts.map((a) => a.label);
    const [moved] = labels.splice(index, 1);
    labels.splice(targetIndex, 0, moved);
    const account = status.accounts[index];
    void runAction(
      `move:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.reorder", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          labels,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleClearCooldown = (account: AccountView) => {
    if (!status || isSatellite) return;
    const group = clearGroups[account.label] ?? "all";
    void runAction(
      `clear:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.clearCooldown", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          label: account.label,
          group,
        }),
      applyNewStatus,
    );
  };

  const handleUnpark = (account: AccountView) => {
    if (!status || isSatellite) return;
    void runAction(
      `unpark:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.unpark", {
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          label: account.label,
        }),
      applyNewStatus,
    );
  };

  const renderPrimaryStatusBadge = (account: AccountView) => {
    if (!account.enabled) {
      return (
        <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          Disabled
        </span>
      );
    }
    if (account.parkedReason !== null) {
      return (
        <span className="rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
          Parked ({formatParkedLabel(account.parkedReason)})
        </span>
      );
    }
    if (!account.locallyAvailable) {
      return (
        <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-600 dark:text-amber-400">
          Unavailable
        </span>
      );
    }
    return (
      <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-400">
        Enabled
      </span>
    );
  };

  const renderGroupUsage = (account: AccountView, group: PoolGroup) => {
    const title = formatGroupTitle(group);
    const windows = account.usage?.groups[group];
    if (!windows || windows.length === 0) {
      return (
        <div key={group} className="space-y-0.5">
          <div className="text-[11px] font-medium text-foreground">{title}</div>
          <div className="text-[11px] text-muted-foreground">
            {account.usage?.errorCode ? `Unavailable (${account.usage.errorCode})` : "No usage data"}
          </div>
        </div>
      );
    }
    return (
      <div key={group} className="space-y-1">
        <div className="text-[11px] font-medium text-foreground">{title}</div>
        {windows.map((w) => {
          const winTitle = formatWindowTitle(w.durationMs);
          const stale = isWindowStale(w, nowMs);
          const pct = w.utilization === null ? null : Math.round(w.utilization * 100);
          return (
            <div key={w.bucketId} className="space-y-0.5 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{winTitle}</span>
                <span className="tabular-nums font-medium text-foreground">
                  {pct === null ? "Unavailable" : `${pct}%`}
                </span>
              </div>
              {pct !== null && (
                <progress
                  max={100}
                  value={pct}
                  aria-label={`${account.label} ${title} ${winTitle} usage`}
                  className="h-1.5 w-full overflow-hidden rounded"
                />
              )}
              <div className="flex flex-wrap gap-x-2 text-[10px] text-muted-foreground">
                {w.resetAtMs !== null && <span>Resets {formatTimestamp(w.resetAtMs)}</span>}
                {stale && (
                  <span className="text-amber-600 dark:text-amber-400">
                    Stale · observed {formatTimestamp(w.observedAtMs)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex flex-wrap items-end gap-3 rounded-md border border-border bg-muted/20 p-3">
        {hosts.length > 1 && (
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">Host</span>
            <select
              aria-label="Host machine"
              className="h-8 rounded border border-border bg-background px-2 text-xs text-foreground"
              value={selectedHostId ?? ""}
              disabled={isBusy}
              onChange={(e) => {
                void handleHostChange(e.target.value);
              }}
            >
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                  {h.connected ? "" : " (disconnected)"}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-muted-foreground">Strategy</span>
          <select
            aria-label="Account selection strategy"
            className="h-8 rounded border border-border bg-background px-2 text-xs text-foreground"
            value={status?.config.accountSelection ?? "lru"}
            disabled={!status || isSatellite || isBusy}
            onChange={(e) => handleStrategyChange(e.target.value as PoolSelection)}
          >
            {STRATEGY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <div className="flex items-end gap-1.5">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">
              Switch threshold (0–1)
            </span>
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              aria-label="Switch threshold"
              className="h-8 w-24 rounded border border-border bg-background px-2 text-xs tabular-nums text-foreground"
              value={thresholdDraft}
              disabled={!status || isSatellite || isBusy}
              onChange={(e) => setThresholdDraft(e.target.value)}
            />
          </label>
          <button
            type="button"
            aria-label="Save switch threshold"
            className="h-8 rounded border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            disabled={!status || isSatellite || isBusy}
            onClick={handleThresholdSave}
          >
            {pendingKey === "config:threshold" ? "Saving..." : "Save"}
          </button>
        </div>

        <div className="ml-auto flex items-center gap-2">
          {status && (
            <span className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground">
              {status.role === "satellite" ? "Satellite (read-only)" : "Owner"} · rev{" "}
              {status.routingRevision}
            </span>
          )}
          <button
            type="button"
            aria-label="Refresh usage"
            className="h-8 rounded border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            disabled={!status || isBusy}
            onClick={() => handleRefresh()}
          >
            {pendingKey === "refresh:all" ? "Refreshing..." : "Refresh usage"}
          </button>
        </div>
      </div>

      {isSatellite && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-foreground">
          This host is a pool satellite. Shared routing settings, order, enable/disable, unpark,
          and cooldown clearing are read-only here and must be run on the owner host. Manual usage
          refresh remains available for locally available accounts.
        </div>
      )}

      {hostError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span>
            {hostError.code}: {hostError.message}
          </span>
          <button
            type="button"
            className="rounded border border-destructive/40 px-2 py-0.5 text-[11px] font-medium hover:bg-destructive/15"
            onClick={() => void loadStatus(selectedHostRef.current)}
          >
            Retry
          </button>
        </div>
      )}

      {actionError && actionError.scope === "config" && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {actionError.message}
        </div>
      )}

      {notice && (
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
          {notice}
        </div>
      )}

      {loading && !status && !hostError && (
        <div className="rounded-md border border-border px-3 py-4 text-center text-muted-foreground">
          Loading account pool...
        </div>
      )}

      {status && status.accounts.length === 0 && (
        <div className="rounded-md border border-border px-3 py-4 text-center text-muted-foreground">
          No accounts configured in this pool.
        </div>
      )}

      {status && status.accounts.length > 0 && (
        <div className="flex flex-col divide-y divide-border rounded-md border border-border">
          {status.accounts.map((account, index) => {
            const rowScope = `account:${account.label}`;
            const geminiCooling = account.cooldownUntilMs.gemini > nowMs;
            const claudeCooling = account.cooldownUntilMs["3p"] > nowMs;
            const showActive =
              account.activeGroups.length > 0 &&
              account.enabled &&
              account.locallyAvailable &&
              account.parkedReason === null;
            const canRefreshRow =
              account.enabled &&
              account.locallyAvailable &&
              account.parkedReason === null &&
              !isBusy;

            return (
              <div key={account.label} className="flex flex-col gap-2.5 p-3">
                <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-[minmax(0,1.2fr)_auto_auto_auto_minmax(0,1.6fr)_minmax(0,1.8fr)_auto]">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs font-semibold text-foreground">
                      {account.label}
                    </div>
                  </div>

                  <label className="flex items-center gap-1.5 text-[11px] text-foreground">
                    <input
                      type="checkbox"
                      aria-label={`Enable ${account.label}`}
                      checked={account.enabled}
                      disabled={isSatellite || isBusy}
                      onChange={() => handleToggleEnabled(account)}
                    />
                    <span>Enabled</span>
                  </label>

                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      min={1}
                      max={status.accounts.length}
                      step={1}
                      aria-label={`Position for ${account.label}`}
                      className="h-7 w-14 rounded border border-border bg-background px-1.5 text-xs tabular-nums text-foreground"
                      value={positionDrafts[account.label] ?? String(account.position)}
                      disabled={isSatellite || isBusy}
                      onChange={(e) =>
                        setPositionDrafts((prev) => ({
                          ...prev,
                          [account.label]: e.target.value,
                        }))
                      }
                      onBlur={() => handleSetPosition(account)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleSetPosition(account);
                        }
                      }}
                    />
                    <button
                      type="button"
                      aria-label={`Move ${account.label} up`}
                      className="h-7 rounded border border-border bg-background px-2 text-xs hover:bg-muted disabled:opacity-40"
                      disabled={isSatellite || isBusy || index === 0}
                      onClick={() => handleMove(index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`Move ${account.label} down`}
                      className="h-7 rounded border border-border bg-background px-2 text-xs hover:bg-muted disabled:opacity-40"
                      disabled={
                        isSatellite || isBusy || index === status.accounts.length - 1
                      }
                      onClick={() => handleMove(index, 1)}
                    >
                      ↓
                    </button>
                  </div>

                  <div
                    className="flex items-center gap-1"
                    title="Tier: higher first. A lower tier is reserve and gets a new thread only when every account of a higher tier is cooling down."
                  >
                    <span className="text-[11px] text-muted-foreground">Tier</span>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      aria-label={`Tier for ${account.label}`}
                      aria-description="Lower tier is reserve: used only when every account of a higher tier is cooling down"
                      className="h-7 w-14 rounded border border-border bg-background px-1.5 text-xs tabular-nums text-foreground"
                      value={tierDrafts[account.label] ?? String(account.tier)}
                      disabled={isSatellite || isBusy}
                      onChange={(e) =>
                        setTierDrafts((prev) => ({
                          ...prev,
                          [account.label]: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleSaveTier(account);
                        }
                      }}
                    />
                    <button
                      type="button"
                      aria-label={`Save tier for ${account.label}`}
                      className="h-7 rounded border border-border bg-background px-2 text-xs hover:bg-muted disabled:opacity-40"
                      disabled={
                        isSatellite ||
                        isBusy ||
                        (tierDrafts[account.label] ?? String(account.tier)) === String(account.tier)
                      }
                      onClick={() => handleSaveTier(account)}
                    >
                      Save
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {renderPrimaryStatusBadge(account)}
                    {account.localOnly && (
                      <span
                        className="rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        title="Account home exists only on this satellite; add it on the owner host to manage it"
                      >
                        Local only
                      </span>
                    )}
                    {!account.enabled && account.parkedReason !== null && (
                      <span className="rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
                        Parked ({formatParkedLabel(account.parkedReason)})
                      </span>
                    )}
                    {(!account.enabled || account.parkedReason !== null) &&
                      !account.locallyAvailable && (
                        <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-600 dark:text-amber-400">
                          Unavailable
                        </span>
                      )}
                    {showActive && (
                      <span className="rounded border border-foreground bg-foreground px-1.5 py-0.5 text-[11px] font-medium text-background">
                        {formatActiveBadge(account.activeGroups)}
                      </span>
                    )}
                    {geminiCooling && (
                      <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-400">
                        Cooling (Gemini) · {formatDurationMs(account.cooldownUntilMs.gemini - nowMs)}{" "}
                        · {formatTimestamp(account.cooldownUntilMs.gemini)}
                      </span>
                    )}
                    {claudeCooling && (
                      <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-400">
                        Cooling (Claude) ·{" "}
                        {formatDurationMs(account.cooldownUntilMs["3p"] - nowMs)} ·{" "}
                        {formatTimestamp(account.cooldownUntilMs["3p"])}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {renderGroupUsage(account, "gemini")}
                    {renderGroupUsage(account, "3p")}
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <button
                      type="button"
                      aria-label={`Refresh ${account.label}`}
                      className="h-7 rounded border border-border bg-background px-2 text-[11px] hover:bg-muted disabled:opacity-40"
                      disabled={!canRefreshRow}
                      onClick={() => handleRefresh(account.label)}
                    >
                      {pendingKey === `refresh:${account.label}` ? "Refreshing..." : "Refresh"}
                    </button>

                    <div className="flex items-center gap-1">
                      <select
                        aria-label={`Cooldown group for ${account.label}`}
                        className="h-7 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
                        value={clearGroups[account.label] ?? "all"}
                        disabled={isSatellite || isBusy}
                        onChange={(e) =>
                          setClearGroups((prev) => ({
                            ...prev,
                            [account.label]: e.target.value as "all" | "gemini" | "3p",
                          }))
                        }
                      >
                        <option value="all">All</option>
                        <option value="gemini">Gemini</option>
                        <option value="3p">Claude (3P)</option>
                      </select>
                      <button
                        type="button"
                        aria-label={`Clear cooldown for ${account.label}`}
                        className="h-7 rounded border border-border bg-background px-2 text-[11px] hover:bg-muted disabled:opacity-40"
                        disabled={isSatellite || isBusy}
                        onClick={() => handleClearCooldown(account)}
                      >
                        {pendingKey === `clear:${account.label}`
                          ? "Clearing..."
                          : "Clear cooldown"}
                      </button>
                    </div>

                    {account.parkedReason !== null && (
                      <button
                        type="button"
                        aria-label={`Unpark ${account.label}`}
                        className="h-7 rounded border border-border bg-background px-2 text-[11px] hover:bg-muted disabled:opacity-40"
                        disabled={isSatellite || isBusy}
                        onClick={() => handleUnpark(account)}
                      >
                        {pendingKey === `unpark:${account.label}` ? "Unparking..." : "Unpark"}
                      </button>
                    )}
                  </div>
                </div>

                {actionError && actionError.scope === rowScope && (
                  <div
                    role="alert"
                    className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] text-destructive"
                  >
                    {actionError.message}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
