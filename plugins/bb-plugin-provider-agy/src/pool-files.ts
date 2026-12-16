import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const SHARED_STATE_FILE = "accounts-state.json";
export const CONVERSATIONS_STATE_FILE = "conversations-state.json";
export const ACCOUNTS_OVERLAY_FILE = "accounts-overlay.json";
export const ACCOUNTS_USAGE_FILE = "accounts-usage.json";
export const ACCOUNTS_USAGE_META_FILE = "accounts-usage-meta.json";
export const ACCOUNTS_REFRESH_JOBS_FILE = "accounts-refresh-jobs.json";
export const ACCOUNTS_ROUTING_FILE = "accounts-routing.json";

type StateErrorCode = "BUSY" | "IO_ERROR" | "INVALID_STATE" | "INVALID_ARGUMENT" |
  "READ_ONLY" | "STALE_REVISION" | "ACCOUNT_NOT_FOUND" | "AGY_ACCOUNT_DISABLED" |
  "JOB_NOT_FOUND";

/** Why a READ_ONLY refusal happened, so callers do not parse the message. */
export type ReadOnlyReason = "satellite" | "satellite-local-account";

export class PoolStateError extends Error {
  readonly code: StateErrorCode;
  readonly readOnlyReason?: ReadOnlyReason;

  constructor(code: StateErrorCode, message: string, cause?: unknown, readOnlyReason?: ReadOnlyReason) {
    super(message, { cause });
    this.code = code;
    if (readOnlyReason !== undefined) this.readOnlyReason = readOnlyReason;
  }
}

export function validAccountLabel(label: unknown): label is string {
  return typeof label === "string" && label.length > 0 &&
    label !== "." && label !== ".." && !/[\x00/\\]/u.test(label);
}

export function isPoolSatellite(dataDir: string): boolean {
  return existsSync(join(dataDir, "pool-satellite"));
}

export function canonicalDataDir(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return realpathSync(dataDir);
}

/** The callback must finish synchronously. SQLite only owns the lock. */
export function withAccountsLock<T>(dataDir: string, run: (canonicalDir: string) => T): T {
  return withSqliteTransaction(dataDir, (canonicalDir) => run(canonicalDir), false);
}

/** Run a synchronous callback inside BEGIN IMMEDIATE with explicit COMMIT when `commit` is true. */
export function withSqliteTransaction<T>(
  dataDir: string,
  run: (canonicalDir: string, db: import("node:sqlite").DatabaseSync) => T,
  commit = true,
): T {
  let canonicalDir: string;
  let db: import("node:sqlite").DatabaseSync;
  try {
    canonicalDir = canonicalDataDir(dataDir);
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    db = new sqlite.DatabaseSync(join(canonicalDir, "accounts-state.lock.sqlite"));
  } catch (error) {
    throw new PoolStateError("IO_ERROR", "Could not open the account pool lock", error);
  }
  try {
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      // SQLite extended result codes retain the primary code in the low byte.
      const { errcode, code } = error as { errcode?: number; code?: string };
      if (code === "ERR_SQLITE_ERROR" && errcode !== undefined &&
          ((errcode & 255) === 5 || (errcode & 255) === 6)) {
        throw new PoolStateError("BUSY", "Account pool is busy", error);
      }
      throw new PoolStateError("IO_ERROR", "Could not lock the account pool", error);
    }
    const result = run(canonicalDir, db);
    if (commit) {
      db.exec("COMMIT");
    }
    return result;
  } catch (error) {
    if (commit) {
      try { db.exec("ROLLBACK"); } catch {}
    }
    throw error;
  } finally {
    // Closing an uncommitted transaction releases the lock, including on exceptions.
    db.close();
  }
}

export function readPoolJson(path: string): unknown {
  let bytes: string;
  try {
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PoolStateError("IO_ERROR", "Could not read account pool state", error);
  }
  try {
    return JSON.parse(bytes);
  } catch (error) {
    throw new PoolStateError("INVALID_STATE", "Account pool state contains invalid JSON", error);
  }
}

export function writePoolJson(path: string, value: unknown): void {
  const temp = join(dirname(path), `.account-state-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 1)}\n`, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    created = false;
    try {
      const dir = openSync(dirname(path), "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EISDIR" &&
          !(process.platform === "win32" && (code === "EPERM" || code === "EACCES"))) throw error;
    }
  } catch (error) {
    throw new PoolStateError("IO_ERROR", "Could not write account pool state", error);
  } finally {
    if (created) {
      try { unlinkSync(temp); } catch { /* Preserve the original write error. */ }
    }
  }
}

export interface UsageMetaBinding {
  install: string | null;
  homeFp: string;
}

export function readHomeFingerprint(dataDir: string, label: string): string | null {
  if (!validAccountLabel(label)) return null;
  try {
    const s = statSync(join(dataDir, "accounts", label));
    if (!s.isDirectory()) return null;
    return `${s.dev}:${s.ino}:${Math.trunc(s.birthtimeMs)}`;
  } catch {
    return null;
  }
}

export function readUsageMetaBindings(dataDir: string): Record<string, UsageMetaBinding> {
  if (!dataDir) return Object.create(null);
  try {
    const raw = readPoolJson(join(dataDir, ACCOUNTS_USAGE_META_FILE));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return Object.create(null);
    }
    const doc = raw as Record<string, unknown>;
    if (doc.schemaVersion !== 1 || typeof doc.bindings !== "object" || doc.bindings === null || Array.isArray(doc.bindings)) {
      return Object.create(null);
    }
    const out: Record<string, UsageMetaBinding> = Object.create(null);
    for (const [label, val] of Object.entries(doc.bindings as Record<string, unknown>)) {
      if (!validAccountLabel(label) || typeof val !== "object" || val === null || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      if (typeof rec.homeFp !== "string") continue;
      const install = typeof rec.install === "string" ? rec.install : null;
      out[label] = { install, homeFp: rec.homeFp };
    }
    return out;
  } catch {
    return Object.create(null);
  }
}

export function isUsageBindingValid(
  dataDir: string,
  label: string,
  install: string | undefined,
  bindings: Record<string, UsageMetaBinding>,
): boolean {
  if (!Object.hasOwn(bindings, label)) {
    return true;
  }
  const binding = bindings[label];
  if (binding.install !== (install ?? null)) {
    return false;
  }
  const currentFp = readHomeFingerprint(dataDir, label);
  return currentFp !== null && currentFp === binding.homeFp;
}

export function invalidateUsageCacheLocked(
  canonicalDir: string,
  labels: readonly string[],
): void {
  if (!canonicalDir || labels.length === 0) return;
  const targetSet = new Set(labels.filter(validAccountLabel));
  if (targetSet.size === 0) return;

  try {
    const usagePath = join(canonicalDir, ACCOUNTS_USAGE_FILE);
    const rawUsage = readPoolJson(usagePath);
    if (
      typeof rawUsage === "object" &&
      rawUsage !== null &&
      !Array.isArray(rawUsage) &&
      typeof (rawUsage as Record<string, unknown>).accounts === "object" &&
      (rawUsage as Record<string, unknown>).accounts !== null
    ) {
      const accounts = (rawUsage as { accounts: Record<string, unknown> }).accounts;
      let changed = false;
      for (const label of targetSet) {
        if (Object.hasOwn(accounts, label)) {
          delete accounts[label];
          changed = true;
        }
      }
      if (changed) {
        writePoolJson(usagePath, rawUsage);
      }
    }
  } catch {
    // Best-effort cache invalidation.
  }

  try {
    const metaPath = join(canonicalDir, ACCOUNTS_USAGE_META_FILE);
    const rawMeta = readPoolJson(metaPath);
    if (
      typeof rawMeta === "object" &&
      rawMeta !== null &&
      !Array.isArray(rawMeta) &&
      typeof (rawMeta as Record<string, unknown>).bindings === "object" &&
      (rawMeta as Record<string, unknown>).bindings !== null
    ) {
      const bindings = (rawMeta as { bindings: Record<string, unknown> }).bindings;
      let changed = false;
      for (const label of targetSet) {
        if (Object.hasOwn(bindings, label)) {
          delete bindings[label];
          changed = true;
        }
      }
      if (changed) {
        writePoolJson(metaPath, rawMeta);
      }
    }
  } catch {
    // Best-effort metadata invalidation.
  }
}

export function procStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const idx = stat.lastIndexOf(")");
    if (idx === -1) return null;
    const fields = stat.slice(idx + 2).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number, expectedStartTime?: string | null): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
  }
  if (expectedStartTime !== undefined && expectedStartTime !== null && expectedStartTime.length > 0) {
    const current = procStartTime(pid);
    if (current === null || current !== expectedStartTime) {
      return false;
    }
  }
  return true;
}

export function procDescendants(rootPid: number): number[] {
  const seen = new Set<number>([rootPid]);
  const out: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift() as number;
    let tids: string[] = [];
    try {
      tids = readdirSync(`/proc/${cur}/task`);
    } catch {
      continue;
    }
    for (const tid of tids) {
      let text: string;
      try {
        text = readFileSync(`/proc/${cur}/task/${tid}/children`, "utf8");
      } catch {
        continue;
      }
      for (const tok of text.trim().split(/\s+/)) {
        const child = Number(tok);
        if (!Number.isInteger(child) || child <= 0 || seen.has(child)) {
          continue;
        }
        seen.add(child);
        out.push(child);
        queue.push(child);
      }
    }
  }
  return out;
}

const syncWaitCell = new Int32Array(new SharedArrayBuffer(4));

/** Synchronously terminate an orphaned process tree (when a dead slot owner left a child alive). */
export function killPidTreeSync(pid: number, expectedStartTime?: string | null): void {
  if (!isPidAlive(pid, expectedStartTime)) return;
  const descendants = procDescendants(pid);
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGTERM"); } catch {}
  }
  try { process.kill(pid, "SIGTERM"); } catch {}
  for (const d of descendants) {
    try { process.kill(d, "SIGTERM"); } catch {}
  }
  const deadline = Date.now() + 150;
  while (Date.now() < deadline && isPidAlive(pid, expectedStartTime)) {
    Atomics.wait(syncWaitCell, 0, 0, 15);
  }
  const finalDescendants = procDescendants(pid);
  if (isPidAlive(pid, expectedStartTime)) {
    if (process.platform !== "win32") {
      try { process.kill(-pid, "SIGKILL"); } catch {}
    }
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  for (const d of new Set([...descendants, ...finalDescendants])) {
    try { process.kill(d, "SIGKILL"); } catch {}
  }
}

export function killProcessTreeGracefully(child: ChildProcess, graceMs = 1_500): void {
  const pid = child.pid;
  const startTime = pid !== undefined ? procStartTime(pid) : null;
  let exited = child.exitCode !== null || child.signalCode !== null;
  const descendantsBefore = pid !== undefined ? procDescendants(pid) : [];
  if (pid !== undefined && process.platform !== "win32") {
    try { process.kill(-pid, "SIGTERM"); } catch {}
  }
  try {
    child.kill("SIGTERM");
  } catch {}
  if (pid === undefined || exited) {
    return;
  }
  const killTimer = setTimeout(() => {
    if (exited) {
      return;
    }
    if (startTime !== null && procStartTime(pid) !== startTime) {
      return;
    }
    const descendants = procDescendants(pid);
    if (process.platform !== "win32") {
      try { process.kill(-pid, "SIGKILL"); } catch {}
    }
    try {
      child.kill("SIGKILL");
    } catch {}
    for (const d of new Set([...descendantsBefore, ...descendants])) {
      try {
        process.kill(d, "SIGKILL");
      } catch {}
    }
  }, graceMs);
  killTimer.unref?.();
  child.once("exit", () => {
    exited = true;
    clearTimeout(killTimer);
  });
}
