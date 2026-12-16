import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  accountByLabel,
  accountsEnabled,
  effectiveCooldownUntilMs,
  isQuotaCooldownOnly,
  listAccounts,
  loadLedgerLocked,
  reconcileAccountQuotaCooldown,
  saveLedgerLocked,
  type AccountLedgerEntry,
  type QuotaGroup,
  type UsageGroupObservation,
  type UsageWindowObservation,
} from "./accounts.ts";
import { fileTokenStorageEnv, parseAgyUsageQuota, resolveAgyCommand } from "./agy-cli.ts";
import { installAvailable, resolveInstall } from "./installs.ts";
import {
  ACCOUNTS_REFRESH_JOBS_FILE,
  ACCOUNTS_USAGE_FILE,
  ACCOUNTS_USAGE_META_FILE,
  canonicalDataDir,
  isPidAlive,
  isUsageBindingValid,
  killPidTreeSync,
  killProcessTreeGracefully,
  PoolStateError,
  procStartTime,
  readHomeFingerprint,
  readPoolJson,
  readUsageMetaBindings,
  validAccountLabel,
  withSqliteTransaction,
  writePoolJson,
  type UsageMetaBinding,
} from "./pool-files.ts";
import {
  quotaLayerOf,
  readAccountsUsage,
  readValidAccountsUsage,
  type AccountsUsageFile,
  type RoutingWindow,
  type UsageRecord,
} from "./pool-routing.ts";
import {
  readLockedRoutingView,
  type FieldVersion,
  type RuntimeField,
} from "./pool-state.ts";

export const DEFAULT_USAGE_FRESH_MS = 15 * 60_000;
export const DEFAULT_QUOTA_PROBE_TTL_MS = 30_000;
export const DEFAULT_QUOTA_PROBE_TIMEOUT_MS = 10_000;
export const MANUAL_REFRESH_MIN_INTERVAL_MS = 5_000;
export const REFRESH_JOB_TTL_MS = 15 * 60_000;
export const USAGE_WINDOW_RETENTION_MS = 24 * 3_600_000;
export const MAX_USAGE_STDOUT_BYTES = 262_144;
const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60_000;
const SLOT_WAIT_POLL_MS = 40;

export type UsageProbeMode = "lazy" | "targeted" | "manual";

export type RefreshAccountStatus = "pending" | "updated" | "partial" | "skipped" | "failed";
export type RefreshAccountReason =
  | "DISABLED"
  | "PARKED"
  | "UNAVAILABLE"
  | "PROBE_DISABLED"
  | "COOLING"
  | "THROTTLED"
  | "TIMEOUT"
  | "PROBE_FAILED"
  | "INVALID_USAGE";

export interface RefreshJobAccount {
  label: string;
  status: RefreshAccountStatus;
  reason: RefreshAccountReason | null;
}

export interface RefreshJob {
  hostId: string;
  jobId: string;
  status: "running" | "completed";
  accounts: RefreshJobAccount[];
}

interface StoredRefreshJobsFile {
  schemaVersion: 1;
  jobs: Record<string, { job: RefreshJob; scope?: "all" | "single"; completedAtMs: number | null }>;
}

export interface UsageProbeOutcome {
  ok: boolean;
  result: "updated" | "partial" | "skipped" | "failed";
  reason: RefreshAccountReason | null;
  cooldownChanged: boolean;
  cooldownLifted: boolean;
}

export interface UsageProbeOptions {
  mode: UsageProbeMode;
  ttlMs?: number;
  timeoutMs?: number;
  jitterMs?: number;
  fallbackCooldownMs?: number;
  bypassThrottle?: boolean;
  log?: (message: string) => void;
  onInstallUnavailable?: (label: string, reason: string) => void;
}

const targetedProbeLastAtMs = new Map<string, number>();
const inFlightByDirAndLabel = new Map<string, Promise<UsageProbeOutcome>>();
const syncPauseCell = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitTestFilePause(pauseEnvKey: string, readyEnvKey?: string): void {
  const pauseFile = process.env[pauseEnvKey];
  if (!pauseFile) return;
  const readyFile = readyEnvKey ? process.env[readyEnvKey] : undefined;
  if (readyFile) {
    try {
      writeFileSync(readyFile, `${process.pid}\n`);
    } catch {}
  }
  const deadline = Date.now() + 30_000;
  while (existsSync(pauseFile) && Date.now() < deadline) {
    Atomics.wait(syncPauseCell, 0, 0, 15);
  }
}

export function quotaProbeDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGY_QUOTA_PROBE === "0";
}

export function quotaProbeTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.AGY_QUOTA_PROBE_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_QUOTA_PROBE_TTL_MS;
}

export function quotaProbeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.AGY_QUOTA_PROBE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_QUOTA_PROBE_TIMEOUT_MS;
}

export function noteTargetedProbeTimestamp(dataDir: string, label: string, atMs = Date.now()): void {
  if (!dataDir || !validAccountLabel(label)) return;
  let dir = dataDir;
  try {
    dir = canonicalDataDir(dataDir);
  } catch {}
  targetedProbeLastAtMs.set(`${dir}\0${label}`, atMs);
}

export function resetInMemoryUsageProbeState(): void {
  targetedProbeLastAtMs.clear();
}

function ensureUsageTables(db: import("node:sqlite").DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS usage_probe_slot (
    slot_key INTEGER PRIMARY KEY CHECK (slot_key = 1),
    reservation_id TEXT NOT NULL,
    label TEXT NOT NULL,
    started_ms INTEGER NOT NULL,
    owner_pid INTEGER NOT NULL,
    owner_start_ticks TEXT NOT NULL,
    child_pid INTEGER,
    child_start_ticks TEXT,
    mode TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS refresh_worker_lease (
    lease_key INTEGER PRIMARY KEY CHECK (lease_key = 1),
    job_id TEXT NOT NULL,
    owner_pid INTEGER NOT NULL,
    owner_start_ticks TEXT NOT NULL,
    started_ms INTEGER NOT NULL
  )`);
}

interface ProbeSlotRow {
  reservation_id: string;
  label: string;
  started_ms: number;
  owner_pid: number;
  owner_start_ticks: string;
  child_pid: number | null;
  child_start_ticks: string | null;
  mode: string;
}

function readAndCleanSlot(db: import("node:sqlite").DatabaseSync): ProbeSlotRow | undefined {
  ensureUsageTables(db);
  const row = db
    .prepare(
      "SELECT reservation_id, label, started_ms, owner_pid, owner_start_ticks, child_pid, child_start_ticks, mode FROM usage_probe_slot WHERE slot_key = 1",
    )
    .get() as ProbeSlotRow | undefined;
  if (row === undefined) return undefined;
  if (isPidAlive(row.owner_pid, row.owner_start_ticks)) {
    return row;
  }
  if (row.child_pid !== null) {
    killPidTreeSync(row.child_pid, row.child_start_ticks);
  }
  db.prepare("DELETE FROM usage_probe_slot WHERE reservation_id = ?").run(row.reservation_id);
  return undefined;
}

function releaseSlot(dataDir: string, reservationId: string): void {
  try {
    withSqliteTransaction(dataDir, (_dir, db) => {
      ensureUsageTables(db);
      db.prepare("DELETE FROM usage_probe_slot WHERE reservation_id = ?").run(reservationId);
    });
  } catch {
    // Best-effort cleanup.
  }
}

function sameFieldVersion(a: FieldVersion | undefined, b: FieldVersion | undefined): boolean {
  const av = a ?? { adminEpoch: 0, fieldRev: 0, localRev: 0 };
  const bv = b ?? { adminEpoch: 0, fieldRev: 0, localRev: 0 };
  return av.adminEpoch === bv.adminEpoch && av.fieldRev === bv.fieldRev && av.localRev === bv.localRev;
}

function failureBackoffMs(failureCount: number): number {
  if (failureCount <= 0) return 0;
  return Math.min(DEFAULT_USAGE_FRESH_MS, 60_000 * 2 ** Math.min(4, failureCount - 1));
}

function hasExpiredResetWindow(rec: UsageRecord, nowMs: number): boolean {
  for (const g of ["gemini", "3p"] as const) {
    const wins = rec.groups[g];
    if (!Array.isArray(wins)) continue;
    for (const w of wins) {
      if (w.resetAtMs !== null && nowMs >= w.resetAtMs) {
        return true;
      }
    }
  }
  return false;
}

function isLazyOverdue(rec: UsageRecord | undefined, nowMs: number): boolean {
  if (rec === undefined) return true;
  if (rec.failureCount > 0) {
    return nowMs - rec.lastAttemptAtMs >= failureBackoffMs(rec.failureCount);
  }
  if (nowMs - rec.lastAttemptAtMs >= DEFAULT_USAGE_FRESH_MS) {
    return true;
  }
  return hasExpiredResetWindow(rec, nowMs);
}

function pruneUsageFile(
  usage: AccountsUsageFile,
  metaBindings: Record<string, UsageMetaBinding>,
  stateAccounts: Record<string, { inventoryPresent: boolean }>,
  nowMs: number,
): void {
  for (const label of Object.keys(usage.accounts)) {
    const entry = Object.hasOwn(stateAccounts, label) ? stateAccounts[label] : undefined;
    if (!entry || !entry.inventoryPresent) {
      delete usage.accounts[label];
      delete metaBindings[label];
      continue;
    }
    const rec = usage.accounts[label];
    for (const g of ["gemini", "3p"] as const) {
      const wins = rec.groups[g];
      if (!Array.isArray(wins)) continue;
      const kept = wins.filter((w) => nowMs - w.observedAtMs <= USAGE_WINDOW_RETENTION_MS);
      if (kept.length > 0) rec.groups[g] = kept;
      else delete rec.groups[g];
    }
  }
  for (const label of Object.keys(metaBindings)) {
    const entry = Object.hasOwn(stateAccounts, label) ? stateAccounts[label] : undefined;
    if (!entry || !entry.inventoryPresent) {
      delete metaBindings[label];
    }
  }
}

function mergeGroupWindows(
  prev: readonly RoutingWindow[] | undefined,
  obs: UsageGroupObservation,
): RoutingWindow[] {
  const byId = new Map<string, RoutingWindow>();
  for (const w of prev ?? []) {
    byId.set(w.bucketId, { ...w });
  }
  for (const w of obs.windows) {
    byId.set(w.bucketId, {
      bucketId: w.bucketId,
      durationMs: w.durationMs,
      utilization: w.utilization,
      resetAtMs: w.resetAtMs,
      exhausted: w.exhausted,
      observedAtMs: w.observedAtMs,
    });
  }
  return [...byId.values()].sort((a, b) => {
    if (a.durationMs !== null && b.durationMs !== null) {
      if (a.durationMs !== b.durationMs) return a.durationMs - b.durationMs;
    } else if (a.durationMs !== null) {
      return -1;
    } else if (b.durationMs !== null) {
      return 1;
    }
    return a.bucketId < b.bucketId ? -1 : a.bucketId > b.bucketId ? 1 : 0;
  });
}

function writeUsageAndMetaLocked(
  canonicalDir: string,
  usage: AccountsUsageFile,
  metaBindings: Record<string, UsageMetaBinding>,
): void {
  writePoolJson(join(canonicalDir, ACCOUNTS_USAGE_FILE), {
    schemaVersion: 1,
    accounts: usage.accounts,
  });
  writePoolJson(join(canonicalDir, ACCOUNTS_USAGE_META_FILE), {
    schemaVersion: 1,
    bindings: metaBindings,
  });
}

function skipReasonForAccount(
  entry: AccountLedgerEntry | undefined,
  enabled: boolean,
  inventoryPresent: boolean,
  locallyAvail: boolean,
  nowMs: number,
): RefreshAccountReason | null {
  if (!enabled || !inventoryPresent) return "DISABLED";
  if (entry?.parkedReason !== undefined) return "PARKED";
  if (!locallyAvail) return "UNAVAILABLE";
  if (!isQuotaCooldownOnly(entry, nowMs)) return "COOLING";
  return null;
}

export function canProbeQuotaUsage(
  dataDir: string,
  label: string,
  opts: { ttlMs?: number; nowMs?: number } = {},
): boolean {
  if (
    dataDir === "" ||
    !accountsEnabled(process.env) ||
    quotaProbeDisabled(process.env) ||
    !validAccountLabel(label)
  ) {
    return false;
  }
  const nowMs = opts.nowMs ?? Date.now();
  let dir = dataDir;
  try {
    dir = canonicalDataDir(dataDir);
  } catch {
    return false;
  }
  const key = `${dir}\0${label}`;
  if (inFlightByDirAndLabel.has(key)) {
    return true;
  }
  const lastAt = targetedProbeLastAtMs.get(key);
  const ttl = opts.ttlMs ?? quotaProbeTtlMs();
  if (lastAt !== undefined && nowMs - lastAt < ttl) {
    return false;
  }
  try {
    return withSqliteTransaction(dir, (canonicalDir) => {
      const view = readLockedRoutingView(canonicalDir);
      const shared = Object.hasOwn(view.state.accounts, label) ? view.state.accounts[label] : undefined;
      const entry = Object.hasOwn(view.accounts, label) ? view.accounts[label] : undefined;
      const localAvail =
        view.localHomes.has(label) && installAvailable(canonicalDir, shared?.install);
      return (
        skipReasonForAccount(
          entry,
          shared?.enabled === true,
          shared?.inventoryPresent === true,
          localAvail,
          nowMs,
        ) === null
      );
    });
  } catch {
    return false;
  }
}

export function probeAccountUsage(
  dataDir: string,
  label: string,
  opts: UsageProbeOptions,
): Promise<UsageProbeOutcome> {
  if (dataDir === "" || !accountsEnabled(process.env) || quotaProbeDisabled(process.env)) {
    return Promise.resolve({
      ok: false,
      result: "skipped",
      reason: "PROBE_DISABLED",
      cooldownChanged: false,
      cooldownLifted: false,
    });
  }
  if (!validAccountLabel(label)) {
    return Promise.resolve({
      ok: false,
      result: "skipped",
      reason: "UNAVAILABLE",
      cooldownChanged: false,
      cooldownLifted: false,
    });
  }
  let dir: string;
  try {
    dir = canonicalDataDir(dataDir);
  } catch {
    return Promise.resolve({
      ok: false,
      result: "skipped",
      reason: "UNAVAILABLE",
      cooldownChanged: false,
      cooldownLifted: false,
    });
  }

  const key = `${dir}\0${label}`;
  const existing = inFlightByDirAndLabel.get(key);
  if (existing !== undefined) {
    return existing;
  }

  const promise = executeProbeAccountUsage(dir, label, opts).finally(() => {
    inFlightByDirAndLabel.delete(key);
  });
  inFlightByDirAndLabel.set(key, promise);
  return promise;
}

async function executeProbeAccountUsage(
  canonicalDir: string,
  label: string,
  opts: UsageProbeOptions,
): Promise<UsageProbeOutcome> {
  const timeoutMs = opts.timeoutMs ?? quotaProbeTimeoutMs();
  const fallbackCooldownMs = opts.fallbackCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
  const jitterMs = opts.jitterMs ?? 0;
  const ttlMs = opts.ttlMs ?? quotaProbeTtlMs();
  const key = `${canonicalDir}\0${label}`;
  const reservationId = randomUUID();
  const myStartTicks = procStartTime(process.pid) ?? "";

  interface AcquiredSlot {
    attempt: { label: string; enabledEpoch: number; install?: string; attemptId: string };
    startHomeFp: string;
    startVersions: Partial<Record<RuntimeField, FieldVersion>>;
    knownWindows: Partial<Record<QuotaGroup, UsageWindowObservation[]>>;
    home: string;
    proxy: string | null;
  }

  let acquired: AcquiredSlot | null = null;
  const waitDeadline =
    opts.mode === "targeted"
      ? Date.now() + timeoutMs + 1_000
      : opts.mode === "manual"
        ? Date.now() + Math.max(60_000, timeoutMs * 4)
        : 0;

  while (true) {
    const nowMs = Date.now();
    if (opts.mode === "targeted") {
      const lastAt = targetedProbeLastAtMs.get(key);
      if (lastAt !== undefined && nowMs - lastAt < ttlMs) {
        return {
          ok: false,
          result: "skipped",
          reason: "THROTTLED",
          cooldownChanged: false,
          cooldownLifted: false,
        };
      }
    }

    type TryAcquireResult =
      | { kind: "acquired"; value: AcquiredSlot }
      | { kind: "wait"; heldLabel: string; heldStartedMs: number }
      | { kind: "done"; outcome: UsageProbeOutcome };

    let step: TryAcquireResult;
    try {
      step = withSqliteTransaction(canonicalDir, (dir, db): TryAcquireResult => {
        const slot = readAndCleanSlot(db);
        if (slot !== undefined) {
          if (opts.mode === "lazy") {
            return {
              kind: "done",
              outcome: {
                ok: false,
                result: "skipped",
                reason: "THROTTLED",
                cooldownChanged: false,
                cooldownLifted: false,
              },
            };
          }
          return { kind: "wait", heldLabel: slot.label, heldStartedMs: slot.started_ms };
        }

        const view = readLockedRoutingView(dir);
        const shared = Object.hasOwn(view.state.accounts, label) ? view.state.accounts[label] : undefined;
        const entry = Object.hasOwn(view.accounts, label) ? view.accounts[label] : undefined;
        const localAvail = view.localHomes.has(label) && installAvailable(dir, shared?.install);
        const skipReason = skipReasonForAccount(
          entry,
          shared?.enabled === true,
          shared?.inventoryPresent === true,
          localAvail,
          nowMs,
        );
        if (skipReason !== null) {
          return {
            kind: "done",
            outcome: {
              ok: false,
              result: "skipped",
              reason: skipReason,
              cooldownChanged: false,
              cooldownLifted: false,
            },
          };
        }

        const usage = readValidAccountsUsage(dir, view.state.accounts);
        const rec = Object.hasOwn(usage.accounts, label) ? usage.accounts[label] : undefined;
        if (opts.mode === "manual" && opts.bypassThrottle !== true) {
          if (rec !== undefined && nowMs - rec.lastAttemptAtMs < MANUAL_REFRESH_MIN_INTERVAL_MS) {
            return {
              kind: "done",
              outcome: {
                ok: false,
                result: "skipped",
                reason: "THROTTLED",
                cooldownChanged: false,
                cooldownLifted: false,
              },
            };
          }
        }
        if (opts.mode === "lazy" && !isLazyOverdue(rec, nowMs)) {
          return {
            kind: "done",
            outcome: {
              ok: false,
              result: "skipped",
              reason: "THROTTLED",
              cooldownChanged: false,
              cooldownLifted: false,
            },
          };
        }

        const homeFp = readHomeFingerprint(dir, label);
        const account = accountByLabel(listAccounts(dir), label);
        if (homeFp === null || account === null) {
          return {
            kind: "done",
            outcome: {
              ok: false,
              result: "skipped",
              reason: "UNAVAILABLE",
              cooldownChanged: false,
              cooldownLifted: false,
            },
          };
        }

        db.prepare(
          `INSERT INTO usage_probe_slot
           (slot_key, reservation_id, label, started_ms, owner_pid, owner_start_ticks, child_pid, child_start_ticks, mode)
           VALUES (1, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        ).run(reservationId, label, nowMs, process.pid, myStartTicks, opts.mode);

        const knownWindows: Partial<Record<QuotaGroup, UsageWindowObservation[]>> = {};
        for (const g of ["gemini", "3p"] as const) {
          const wins = rec?.groups[g];
          if (Array.isArray(wins) && wins.length > 0) {
            knownWindows[g] = wins.map((w) => ({ ...w }));
          }
        }

        const startVersions: Partial<Record<RuntimeField, FieldVersion>> = {
          gemini: view.versions[label]?.gemini ?? { adminEpoch: 0, fieldRev: 0, localRev: 0 },
          "3p": view.versions[label]?.["3p"] ?? { adminEpoch: 0, fieldRev: 0, localRev: 0 },
        };

        return {
          kind: "acquired",
          value: {
            attempt: {
              label,
              enabledEpoch: shared!.enabledEpoch ?? 0,
              ...(shared!.install !== undefined ? { install: shared!.install } : {}),
              attemptId: randomUUID(),
            },
            startHomeFp: homeFp,
            startVersions,
            knownWindows,
            home: account.home,
            proxy: account.proxy,
          },
        };
      });
    } catch {
      return {
        ok: false,
        result: "failed",
        reason: "PROBE_FAILED",
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    if (step.kind === "done") {
      return step.outcome;
    }
    if (step.kind === "acquired") {
      acquired = step.value;
      break;
    }

    if (Date.now() >= waitDeadline) {
      return {
        ok: false,
        result: "failed",
        reason: "TIMEOUT",
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    const { heldLabel, heldStartedMs } = step;
    await sleep(SLOT_WAIT_POLL_MS);

    // If another process just completed a probe for the exact same label, coalesce onto its result.
    if (heldLabel === label) {
      try {
        const coalesced = withSqliteTransaction(canonicalDir, (dir, db): UsageProbeOutcome | null => {
          const slot = readAndCleanSlot(db);
          if (slot !== undefined && slot.label === label && slot.started_ms === heldStartedMs) {
            return null;
          }
          const view = readLockedRoutingView(dir);
          const usage = readValidAccountsUsage(dir, view.state.accounts);
          const rec = Object.hasOwn(usage.accounts, label) ? usage.accounts[label] : undefined;
          if (rec === undefined || rec.lastAttemptAtMs < heldStartedMs) {
            return null;
          }
          if (opts.mode === "targeted") {
            targetedProbeLastAtMs.set(key, rec.lastAttemptAtMs);
          }
          if (rec.lastResult === "error") {
            return {
              ok: false,
              result: "failed",
              reason: rec.errorCode ?? "PROBE_FAILED",
              cooldownChanged: false,
              cooldownLifted: false,
            };
          }
          return {
            ok: true,
            result: rec.lastResult === "partial" ? "partial" : "updated",
            reason: null,
            cooldownChanged: false,
            cooldownLifted: false,
          };
        });
        if (coalesced !== null) {
          return coalesced;
        }
      } catch {}
    }
  }

  if (opts.mode === "targeted") {
    targetedProbeLastAtMs.set(key, Date.now());
  }

  let child: ChildProcess | null = null;
  try {
    const resolution = resolveInstall(canonicalDir, acquired.attempt.install);
    if (resolution.kind === "unavailable" || resolution.kind === "broken") {
      opts.onInstallUnavailable?.(label, resolution.reason);
      return {
        ok: false,
        result: "skipped",
        reason: "UNAVAILABLE",
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    let bin: string;
    try {
      bin =
        resolution.kind === "bin"
          ? resolution.bin
          : resolveAgyCommand(process.env);
    } catch {
      recordUsageError(canonicalDir, label, acquired, "PROBE_FAILED");
      return {
        ok: false,
        result: "failed",
        reason: "PROBE_FAILED",
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    const usageEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(resolution.kind === "bin" ? resolution.env : {}),
      ...fileTokenStorageEnv(process.env),
      HOME: acquired.home,
      ...(acquired.proxy !== null
        ? {
            HTTPS_PROXY: acquired.proxy,
            https_proxy: acquired.proxy,
            HTTP_PROXY: acquired.proxy,
            http_proxy: acquired.proxy,
          }
        : {}),
    };
    delete usageEnv.GEMINI_API_KEY;
    delete usageEnv.GOOGLE_GEMINI_BASE_URL;

    waitTestFilePause("AGY_TEST_USAGE_SPAWN_PAUSE_FILE", "AGY_TEST_USAGE_SPAWN_READY_FILE");

    const spawnOutcome = withSqliteTransaction(
      canonicalDir,
      (dir, db): { ok: true; child: ChildProcess } | { ok: false; reason: RefreshAccountReason } => {
        ensureUsageTables(db);
        const slot = db
          .prepare("SELECT reservation_id FROM usage_probe_slot WHERE slot_key = 1")
          .get() as { reservation_id: string } | undefined;
        if (slot === undefined || slot.reservation_id !== reservationId) {
          return { ok: false, reason: "PROBE_FAILED" };
        }
        const view = readLockedRoutingView(dir);
        const shared = Object.hasOwn(view.state.accounts, label)
          ? view.state.accounts[label]
          : undefined;
        const entry = Object.hasOwn(view.accounts, label) ? view.accounts[label] : undefined;
        const localAvail = view.localHomes.has(label) && installAvailable(dir, shared?.install);
        const homeFp = readHomeFingerprint(dir, label);
        const skipReason = skipReasonForAccount(
          entry,
          shared?.enabled === true,
          shared?.inventoryPresent === true,
          localAvail,
          Date.now(),
        );
        if (skipReason !== null) {
          db.prepare("DELETE FROM usage_probe_slot WHERE reservation_id = ?").run(reservationId);
          return { ok: false, reason: skipReason };
        }
        if (
          (shared!.enabledEpoch ?? 0) !== acquired!.attempt.enabledEpoch ||
          shared!.install !== acquired!.attempt.install ||
          homeFp !== acquired!.startHomeFp
        ) {
          db.prepare("DELETE FROM usage_probe_slot WHERE reservation_id = ?").run(reservationId);
          return { ok: false, reason: "UNAVAILABLE" };
        }
        let spawned: ChildProcess;
        try {
          spawned = spawn(bin, ["--output-format", "json", "-p", "/usage"], {
            env: usageEnv,
            stdio: ["ignore", "pipe", "pipe"],
            detached: process.platform !== "win32",
          });
        } catch {
          db.prepare("DELETE FROM usage_probe_slot WHERE reservation_id = ?").run(reservationId);
          return { ok: false, reason: "PROBE_FAILED" };
        }
        const childPid = spawned.pid ?? null;
        const childStart = childPid !== null ? procStartTime(childPid) : null;
        db.prepare(
          "UPDATE usage_probe_slot SET child_pid = ?, child_start_ticks = ? WHERE reservation_id = ?",
        ).run(childPid, childStart, reservationId);
        return { ok: true, child: spawned };
      },
    );

    if (!spawnOutcome.ok) {
      if (spawnOutcome.reason === "PROBE_FAILED") {
        recordUsageError(canonicalDir, label, acquired, "PROBE_FAILED");
        return {
          ok: false,
          result: "failed",
          reason: "PROBE_FAILED",
          cooldownChanged: false,
          cooldownLifted: false,
        };
      }
      return {
        ok: false,
        result: "skipped",
        reason: spawnOutcome.reason,
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    child = spawnOutcome.child;
    const spawnedChild = child;

    const runResult = await new Promise<{
      code: number | null;
      timedOut: boolean;
      spawnError: boolean;
      stdout: string;
    }>((resolve) => {
      let stdout = "";
      let timedOut = false;
      let settled = false;
      const finish = (res: {
        code: number | null;
        timedOut: boolean;
        spawnError: boolean;
        stdout: string;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTreeGracefully(spawnedChild);
      }, timeoutMs);
      timer.unref?.();
      spawnedChild.stdout?.setEncoding("utf8");
      spawnedChild.stdout?.on("data", (chunk: string) => {
        if (stdout.length < MAX_USAGE_STDOUT_BYTES) {
          stdout += chunk.slice(0, MAX_USAGE_STDOUT_BYTES - stdout.length);
        }
      });
      spawnedChild.stderr?.resume();
      spawnedChild.on("error", () => {
        finish({ code: null, timedOut, spawnError: true, stdout });
      });
      spawnedChild.on("close", (code) => {
        finish({ code, timedOut, spawnError: false, stdout });
      });
    });

    if (runResult.timedOut) {
      const committed = recordUsageError(canonicalDir, label, acquired, "TIMEOUT");
      if (!committed) {
        return {
          ok: false,
          result: "skipped",
          reason: "UNAVAILABLE",
          cooldownChanged: false,
          cooldownLifted: false,
        };
      }
      return {
        ok: false,
        result: "failed",
        reason: "TIMEOUT",
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    if (runResult.spawnError || runResult.code !== 0) {
      const committed = recordUsageError(canonicalDir, label, acquired, "PROBE_FAILED");
      if (!committed) {
        return {
          ok: false,
          result: "skipped",
          reason: "UNAVAILABLE",
          cooldownChanged: false,
          cooldownLifted: false,
        };
      }
      return {
        ok: false,
        result: "failed",
        reason: "PROBE_FAILED",
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    const finishNow = Date.now();
    const snapshot = parseAgyUsageQuota(runResult.stdout, finishNow, fallbackCooldownMs);
    if (snapshot === null || snapshot.groups === undefined) {
      const committed = recordUsageError(canonicalDir, label, acquired, "INVALID_USAGE");
      if (!committed) {
        return {
          ok: false,
          result: "skipped",
          reason: "UNAVAILABLE",
          cooldownChanged: false,
          cooldownLifted: false,
        };
      }
      return {
        ok: false,
        result: "failed",
        reason: "INVALID_USAGE",
        cooldownChanged: false,
        cooldownLifted: false,
      };
    }

    return withSqliteTransaction(canonicalDir, (dir): UsageProbeOutcome => {
      const view = readLockedRoutingView(dir);
      const shared = Object.hasOwn(view.state.accounts, label) ? view.state.accounts[label] : undefined;
      const entry = Object.hasOwn(view.accounts, label) ? view.accounts[label] : undefined;
      const localAvail = view.localHomes.has(label) && installAvailable(dir, shared?.install);
      const currentHomeFp = readHomeFingerprint(dir, label);
      const skipReason = skipReasonForAccount(
        entry,
        shared?.enabled === true,
        shared?.inventoryPresent === true,
        localAvail,
        finishNow,
      );
      if (
        skipReason !== null ||
        (shared!.enabledEpoch ?? 0) !== acquired!.attempt.enabledEpoch ||
        shared!.install !== acquired!.attempt.install ||
        currentHomeFp !== acquired!.startHomeFp
      ) {
        opts.log?.(`quota probe for ${label}: discarded (account changed or disabled)`);
        return {
          ok: false,
          result: "skipped",
          reason: skipReason ?? "UNAVAILABLE",
          cooldownChanged: false,
          cooldownLifted: false,
        };
      }

      const metaBindings = readUsageMetaBindings(dir);
      const bindingValid = isUsageBindingValid(dir, label, shared!.install, metaBindings);

      const survivingGroups: Partial<Record<QuotaGroup, UsageGroupObservation>> = {};
      for (const g of ["gemini", "3p"] as const) {
        const obs = snapshot.groups?.[g];
        if (obs === undefined) continue;
        if (sameFieldVersion(acquired!.startVersions[g], view.versions[label]?.[g])) {
          survivingGroups[g] = obs;
        }
      }
      const survivingCount = Object.keys(survivingGroups).length;
      if (survivingCount === 0) {
        opts.log?.(`quota probe for ${label}: discarded (field versions changed during probe)`);
        return {
          ok: false,
          result: "skipped",
          reason: "UNAVAILABLE",
          cooldownChanged: false,
          cooldownLifted: false,
        };
      }

      const usage = readAccountsUsage(dir);
      const prevRec =
        bindingValid && Object.hasOwn(usage.accounts, label) ? usage.accounts[label] : undefined;
      const nextGroups: Partial<Record<QuotaGroup, RoutingWindow[]>> = {};
      for (const g of ["gemini", "3p"] as const) {
        const obs = survivingGroups[g];
        if (obs !== undefined) {
          nextGroups[g] = mergeGroupWindows(prevRec?.groups[g], obs);
        } else if (prevRec?.groups[g] !== undefined) {
          nextGroups[g] = prevRec.groups[g];
        }
      }
      const hasPartial = Object.values(survivingGroups).some(
        (obs) => obs !== undefined && (obs.state === "partial" || obs.hasIncompleteRows),
      );
      usage.accounts[label] = {
        lastAttemptAtMs: finishNow,
        lastSuccessAtMs: finishNow,
        lastResult: hasPartial ? "partial" : "success",
        failureCount: 0,
        errorCode: null,
        groups: nextGroups,
      };
      metaBindings[label] = {
        install: shared!.install ?? null,
        homeFp: currentHomeFp,
      };
      pruneUsageFile(usage, metaBindings, view.state.accounts, finishNow);
      writeUsageAndMetaLocked(dir, usage, metaBindings);

      // Reconcile any active reactive quota cooldowns for surviving groups.
      const ledger = loadLedgerLocked(dir);
      const beforeEntry = ledger.accounts[label];
      const beforeGeminiCool = effectiveCooldownUntilMs(beforeEntry, "gemini-4-neon");
      const before3pCool = effectiveCooldownUntilMs(beforeEntry, "claude-opus-5-5");
      const filteredSnapshot = {
        geminiResetAtMs: survivingGroups.gemini?.exhaustedUntilMs ?? 0,
        threePartyResetAtMs: survivingGroups["3p"]?.exhaustedUntilMs ?? 0,
        groups: survivingGroups,
      };
      const changed = reconcileAccountQuotaCooldown(
        ledger,
        label,
        filteredSnapshot,
        jitterMs,
        finishNow,
        acquired!.knownWindows,
        fallbackCooldownMs,
      );
      let lifted = false;
      if (changed) {
        saveLedgerLocked(dir, ledger);
        const afterEntry = ledger.accounts[label];
        const afterGeminiCool = effectiveCooldownUntilMs(afterEntry, "gemini-4-neon");
        const after3pCool = effectiveCooldownUntilMs(afterEntry, "claude-opus-5-5");
        const geminiLifted = beforeGeminiCool > finishNow && afterGeminiCool <= finishNow;
        const threePartyLifted = before3pCool > finishNow && after3pCool <= finishNow;
        lifted = (afterEntry?.cooldownUntilMs ?? 0) <= finishNow || geminiLifted || threePartyLifted;
      }

      return {
        ok: true,
        result: hasPartial ? "partial" : "updated",
        reason: null,
        cooldownChanged: changed,
        cooldownLifted: lifted,
      };
    });
  } finally {
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      killProcessTreeGracefully(child, 200);
    }
    releaseSlot(canonicalDir, reservationId);
  }
}

function recordUsageError(
  canonicalDir: string,
  label: string,
  acquired: {
    attempt: { enabledEpoch: number; install?: string };
    startHomeFp: string;
  },
  errorCode: "TIMEOUT" | "PROBE_FAILED" | "INVALID_USAGE",
): boolean {
  const finishNow = Date.now();
  try {
    return withSqliteTransaction(canonicalDir, (dir): boolean => {
      const view = readLockedRoutingView(dir);
      const shared = Object.hasOwn(view.state.accounts, label) ? view.state.accounts[label] : undefined;
      const entry = Object.hasOwn(view.accounts, label) ? view.accounts[label] : undefined;
      const localAvail = view.localHomes.has(label) && installAvailable(dir, shared?.install);
      const currentHomeFp = readHomeFingerprint(dir, label);
      if (
        skipReasonForAccount(
          entry,
          shared?.enabled === true,
          shared?.inventoryPresent === true,
          localAvail,
          finishNow,
        ) !== null ||
        (shared!.enabledEpoch ?? 0) !== acquired.attempt.enabledEpoch ||
        shared!.install !== acquired.attempt.install ||
        currentHomeFp !== acquired.startHomeFp
      ) {
        return false;
      }
      const metaBindings = readUsageMetaBindings(dir);
      const bindingValid = isUsageBindingValid(dir, label, shared!.install, metaBindings);
      const usage = readAccountsUsage(dir);
      const prevRec =
        bindingValid && Object.hasOwn(usage.accounts, label) ? usage.accounts[label] : undefined;
      usage.accounts[label] = {
        lastAttemptAtMs: finishNow,
        lastSuccessAtMs: prevRec?.lastSuccessAtMs ?? null,
        lastResult: "error",
        failureCount: (prevRec?.failureCount ?? 0) + 1,
        errorCode,
        groups: prevRec?.groups ?? {},
      };
      metaBindings[label] = {
        install: shared!.install ?? null,
        homeFp: currentHomeFp,
      };
      pruneUsageFile(usage, metaBindings, view.state.accounts, finishNow);
      writeUsageAndMetaLocked(dir, usage, metaBindings);
      return true;
    });
  } catch {
    return false;
  }
}

export function scheduleLazyUsageProbe(
  dataDir: string,
  opts: Omit<UsageProbeOptions, "mode"> = {},
): void {
  if (dataDir === "" || !accountsEnabled(process.env) || quotaProbeDisabled(process.env)) {
    return;
  }
  let dir: string;
  try {
    dir = canonicalDataDir(dataDir);
  } catch {
    return;
  }

  let candidate: string | null = null;
  try {
    candidate = withSqliteTransaction(dir, (canonicalDir, db): string | null => {
      const slot = readAndCleanSlot(db);
      if (slot !== undefined) return null;
      const nowMs = Date.now();
      const view = readLockedRoutingView(canonicalDir);
      const usage = readValidAccountsUsage(canonicalDir, view.state.accounts);
      const candidates: Array<{ label: string; lastAttemptAtMs: number; order: number }> = [];
      for (const [label, shared] of Object.entries(view.state.accounts)) {
        if (!shared.enabled || !shared.inventoryPresent) continue;
        if (inFlightByDirAndLabel.has(`${canonicalDir}\0${label}`)) continue;
        const entry = view.accounts[label];
        const localAvail =
          view.localHomes.has(label) && installAvailable(canonicalDir, shared.install);
        if (skipReasonForAccount(entry, true, true, localAvail, nowMs) !== null) continue;
        const rec = Object.hasOwn(usage.accounts, label) ? usage.accounts[label] : undefined;
        if (!isLazyOverdue(rec, nowMs)) continue;
        candidates.push({
          label,
          lastAttemptAtMs: rec?.lastAttemptAtMs ?? 0,
          order: shared.order,
        });
      }
      if (candidates.length === 0) return null;
      candidates.sort(
        (a, b) =>
          a.lastAttemptAtMs - b.lastAttemptAtMs ||
          a.order - b.order ||
          Buffer.compare(Buffer.from(a.label, "utf8"), Buffer.from(b.label, "utf8")),
      );
      return candidates[0].label;
    });
  } catch {
    return;
  }

  if (candidate !== null) {
    void probeAccountUsage(dir, candidate, { ...opts, mode: "lazy" });
  }
}

// ---------------------------------------------------------------------------
// Manual refresh jobs & worker lease (§3.2, §6.1)
// ---------------------------------------------------------------------------

function readRefreshJobsLocked(canonicalDir: string): StoredRefreshJobsFile {
  const path = join(canonicalDir, ACCOUNTS_REFRESH_JOBS_FILE);
  const raw = readPoolJson(path);
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    (raw as Record<string, unknown>).schemaVersion !== 1 ||
    typeof (raw as Record<string, unknown>).jobs !== "object" ||
    (raw as Record<string, unknown>).jobs === null ||
    Array.isArray((raw as Record<string, unknown>).jobs)
  ) {
    return { schemaVersion: 1, jobs: Object.create(null) };
  }
  return {
    schemaVersion: 1,
    jobs: Object.assign(Object.create(null), (raw as StoredRefreshJobsFile).jobs),
  };
}

function writeRefreshJobsLocked(
  canonicalDir: string,
  file: StoredRefreshJobsFile,
  nowMs: number,
): void {
  const pruned: StoredRefreshJobsFile = {
    schemaVersion: 1,
    jobs: {},
  };
  for (const [jobId, rec] of Object.entries(file.jobs)) {
    if (rec.completedAtMs !== null && nowMs - rec.completedAtMs > REFRESH_JOB_TTL_MS) {
      continue;
    }
    pruned.jobs[jobId] = rec;
  }
  writePoolJson(join(canonicalDir, ACCOUNTS_REFRESH_JOBS_FILE), pruned);
}

interface RefreshLeaseRow {
  job_id: string;
  owner_pid: number;
  owner_start_ticks: string;
  started_ms: number;
}

function recoverStaleRefreshJobsLocked(
  canonicalDir: string,
  db: import("node:sqlite").DatabaseSync,
  jobsFile: StoredRefreshJobsFile,
  nowMs: number,
): boolean {
  ensureUsageTables(db);
  const lease = db
    .prepare(
      "SELECT job_id, owner_pid, owner_start_ticks, started_ms FROM refresh_worker_lease WHERE lease_key = 1",
    )
    .get() as RefreshLeaseRow | undefined;
  let activeJobId: string | null = null;
  if (lease !== undefined) {
    if (isPidAlive(lease.owner_pid, lease.owner_start_ticks)) {
      activeJobId = lease.job_id;
    } else {
      db.prepare("DELETE FROM refresh_worker_lease WHERE job_id = ?").run(lease.job_id);
    }
  }
  let changed = false;
  for (const [jobId, rec] of Object.entries(jobsFile.jobs)) {
    if (rec.job.status === "running" && jobId !== activeJobId) {
      rec.job.status = "completed";
      rec.completedAtMs = nowMs;
      for (const acc of rec.job.accounts) {
        if (acc.status === "pending") {
          acc.status = "failed";
          acc.reason = "PROBE_FAILED";
        }
      }
      changed = true;
    }
  }
  return changed;
}

function cloneJob(job: RefreshJob, hostId: string): RefreshJob {
  return {
    hostId,
    jobId: job.jobId,
    status: job.status,
    accounts: job.accounts.map((a) => ({ ...a })),
  };
}

export function startRefreshJob(
  dataDir: string,
  hostId: string,
  label?: string,
  opts: Omit<UsageProbeOptions, "mode"> & {
    onWorkerStarted?: (done: Promise<void>) => void;
  } = {},
): RefreshJob {
  if (label !== undefined && !validAccountLabel(label)) {
    throw new PoolStateError("INVALID_ARGUMENT", "Invalid account label");
  }
  const canonicalDir = canonicalDataDir(dataDir);
  const myStartTicks = procStartTime(process.pid) ?? "";

  const startRes = withSqliteTransaction(
    canonicalDir,
    (dir, db): { kind: "existing" | "immediate" | "started"; job: RefreshJob } => {
      const nowMs = Date.now();
      const jobsFile = readRefreshJobsLocked(dir);
      const recovered = recoverStaleRefreshJobsLocked(dir, db, jobsFile, nowMs);

      const view = readLockedRoutingView(dir);
      if (label !== undefined) {
        const entry = Object.hasOwn(view.state.accounts, label)
          ? view.state.accounts[label]
          : undefined;
        if (!entry || !entry.inventoryPresent) {
          if (recovered) writeRefreshJobsLocked(dir, jobsFile, nowMs);
          throw new PoolStateError("ACCOUNT_NOT_FOUND", "Account is not in the pool");
        }
      }

      const runningEntry = Object.values(jobsFile.jobs).find(
        (rec) => rec.job.status === "running",
      );
      if (runningEntry !== undefined) {
        if (recovered) writeRefreshJobsLocked(dir, jobsFile, nowMs);
        const runningLabels = runningEntry.job.accounts.map((a) => a.label);
        const isAllRunning =
          runningEntry.scope !== undefined
            ? runningEntry.scope === "all"
            : runningLabels.length > 1;
        if (label === undefined && isAllRunning) {
          return { kind: "existing", job: cloneJob(runningEntry.job, hostId) };
        }
        if (label !== undefined && runningLabels.includes(label)) {
          return { kind: "existing", job: cloneJob(runningEntry.job, hostId) };
        }
        throw new PoolStateError("BUSY", "A refresh job is already running on this host");
      }

      const visibleOrdered = Object.entries(view.state.accounts)
        .filter(([, a]) => a.inventoryPresent)
        .sort(([, a], [, b]) => a.order - b.order)
        .map(([k]) => k);
      const targetLabels = label !== undefined ? [label] : visibleOrdered;
      const usage = readValidAccountsUsage(dir, view.state.accounts);

      const accounts: RefreshJobAccount[] = targetLabels.map((lbl) => {
        if (quotaProbeDisabled(process.env)) {
          return { label: lbl, status: "skipped", reason: "PROBE_DISABLED" };
        }
        const shared = view.state.accounts[lbl];
        const entry = view.accounts[lbl];
        const localAvail = view.localHomes.has(lbl) && installAvailable(dir, shared?.install);
        const skipReason = skipReasonForAccount(
          entry,
          shared?.enabled === true,
          shared?.inventoryPresent === true,
          localAvail,
          nowMs,
        );
        if (skipReason !== null) {
          return { label: lbl, status: "skipped", reason: skipReason };
        }
        const rec = Object.hasOwn(usage.accounts, lbl) ? usage.accounts[lbl] : undefined;
        if (rec !== undefined && nowMs - rec.lastAttemptAtMs < MANUAL_REFRESH_MIN_INTERVAL_MS) {
          return { label: lbl, status: "skipped", reason: "THROTTLED" };
        }
        return { label: lbl, status: "pending", reason: null };
      });

      const hasPending = accounts.some((a) => a.status === "pending");
      const jobId = `ref_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const job: RefreshJob = {
        hostId,
        jobId,
        status: hasPending ? "running" : "completed",
        accounts,
      };
      jobsFile.jobs[jobId] = {
        job,
        scope: label === undefined ? "all" : "single",
        completedAtMs: hasPending ? null : nowMs,
      };
      writeRefreshJobsLocked(dir, jobsFile, nowMs);

      if (hasPending) {
        db.prepare(
          `INSERT OR REPLACE INTO refresh_worker_lease
           (lease_key, job_id, owner_pid, owner_start_ticks, started_ms)
           VALUES (1, ?, ?, ?, ?)`,
        ).run(jobId, process.pid, myStartTicks, nowMs);
      }

      return { kind: hasPending ? "started" : "immediate", job: cloneJob(job, hostId) };
    },
  );

  if (startRes.kind === "started") {
    const workerDone = runRefreshJobWorker(canonicalDir, hostId, startRes.job.jobId, opts);
    opts.onWorkerStarted?.(workerDone);
    void workerPromiseNoop(workerDone);
  }
  return startRes.job;
}

function workerPromiseNoop(_promise: Promise<void>): void {
  // runRefreshJobWorker settles all errors internally in finally.
}

async function runRefreshJobWorker(
  canonicalDir: string,
  hostId: string,
  jobId: string,
  opts: Omit<UsageProbeOptions, "mode">,
): Promise<void> {
  try {
    while (true) {
      const nextLabel = withSqliteTransaction(canonicalDir, (dir): string | null => {
        const jobsFile = readRefreshJobsLocked(dir);
        const rec = jobsFile.jobs[jobId];
        if (rec === undefined || rec.job.status !== "running") return null;
        const pending = rec.job.accounts.find((a) => a.status === "pending");
        return pending?.label ?? null;
      });
      if (nextLabel === null) break;

      const outcome = await probeAccountUsage(canonicalDir, nextLabel, {
        ...opts,
        mode: "manual",
      });

      withSqliteTransaction(canonicalDir, (dir) => {
        const nowMs = Date.now();
        const jobsFile = readRefreshJobsLocked(dir);
        const rec = jobsFile.jobs[jobId];
        if (rec === undefined) return;
        const item = rec.job.accounts.find((a) => a.label === nextLabel);
        if (item !== undefined) {
          item.status = outcome.result;
          item.reason = outcome.reason;
        }
        if (!rec.job.accounts.some((a) => a.status === "pending")) {
          rec.job.status = "completed";
          rec.completedAtMs = nowMs;
        }
        writeRefreshJobsLocked(dir, jobsFile, nowMs);
      });
    }
  } finally {
    try {
      withSqliteTransaction(canonicalDir, (dir, db) => {
        const nowMs = Date.now();
        ensureUsageTables(db);
        db.prepare("DELETE FROM refresh_worker_lease WHERE job_id = ?").run(jobId);
        const jobsFile = readRefreshJobsLocked(dir);
        const rec = jobsFile.jobs[jobId];
        if (rec !== undefined && rec.job.status === "running") {
          rec.job.status = "completed";
          rec.completedAtMs = nowMs;
          for (const item of rec.job.accounts) {
            if (item.status === "pending") {
              item.status = "failed";
              item.reason = "PROBE_FAILED";
            }
          }
          writeRefreshJobsLocked(dir, jobsFile, nowMs);
        }
      });
    } catch {}
  }
}

export function getRefreshJobStatus(
  dataDir: string,
  hostId: string,
  jobId: string,
): RefreshJob {
  if (typeof jobId !== "string" || jobId.length === 0) {
    throw new PoolStateError("INVALID_ARGUMENT", "Invalid refresh job id");
  }
  const canonicalDir = canonicalDataDir(dataDir);
  return withSqliteTransaction(canonicalDir, (dir, db): RefreshJob => {
    const nowMs = Date.now();
    const jobsFile = readRefreshJobsLocked(dir);
    const recovered = recoverStaleRefreshJobsLocked(dir, db, jobsFile, nowMs);
    if (recovered) {
      writeRefreshJobsLocked(dir, jobsFile, nowMs);
    }
    const rec = Object.hasOwn(jobsFile.jobs, jobId) ? jobsFile.jobs[jobId] : undefined;
    if (
      rec === undefined ||
      (rec.completedAtMs !== null && nowMs - rec.completedAtMs > REFRESH_JOB_TTL_MS)
    ) {
      throw new PoolStateError("JOB_NOT_FOUND", "Refresh job was not found or expired");
    }
    return cloneJob(rec.job, hostId);
  });
}

export function evaluateUsageLayerForTest(
  rec: UsageRecord | undefined,
  group: QuotaGroup,
  switchThreshold: number,
  nowMs: number,
) {
  return quotaLayerOf(rec, group, switchThreshold, nowMs);
}
