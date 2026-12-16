import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  accountPriority, accountsDir, listAccountLabels, mergeLegacyAccounts,
  TOS_DISABLED_COOLDOWN_UNTIL_MS,
} from "./accounts.ts";
import { installAvailable } from "./installs.ts";
import type { AccountLedgerEntry, AccountsLedger, QuotaGroup } from "./accounts.ts";
import {
  ACCOUNTS_OVERLAY_FILE, CONVERSATIONS_STATE_FILE, SHARED_STATE_FILE,
  PoolStateError, invalidateUsageCacheLocked, isPoolSatellite, readPoolJson, validAccountLabel,
  withAccountsLock, withSqliteTransaction, writePoolJson,
} from "./pool-files.ts";

export type Selection = "lru" | "stay" | "first" | "spread" | "expiring-first";
export interface PoolConfig {
  accountSelection: Selection;
  switchThreshold: number;
}
export type RuntimeField = "parked" | "whole" | QuotaGroup;
export type WindowSelector = { bucketId: string } | { durationMs: number };
export interface CooldownWindowEvidence {
  source: "legacy" | "typed" | "unknown" | "usage";
  required: WindowSelector[];
  held: { bucketId: string; untilMs: number }[];
}
export interface FieldVersion { adminEpoch: number; fieldRev: number; localRev: number }

export interface AccountV2 extends AccountLedgerEntry {
  enabled: boolean;
  order: number;
  inventoryPresent: boolean;
  /** Numeric tier (§3.1): safe integer >= 1, higher first. Independent of `order`. */
  priority: number;
}
export interface AccountsStateV2 {
  schemaVersion: 2;
  conversations?: Record<string, string>;
  pool: PoolConfig;
  routingRevision: number;
  accounts: Record<string, AccountV2>;
}

/** Overlay record: one account mark plus when this instance wrote it. */
export interface OverlayEntry extends AccountLedgerEntry {
  writtenMs: number;
  /** Set when this overlay record authoritatively reconciled/lifted a quota cooldown. */
  cooldownReconciledAtMs?: number;
  /** Present on records of a v2 writer (§3.2); legacy records have none. */
  fieldVersions?: Partial<Record<RuntimeField, FieldVersion>>;
}
type Fields = Partial<Record<RuntimeField, FieldVersion>>;
const groups = ["gemini", "3p"] as const;
const fields = ["parked", "whole", ...groups] as const;
const selections = ["lru", "stay", "first", "spread", "expiring-first"];
/** §3.4: normative defaults for `pool` and for the tier of a new entry. */
const defaults: PoolConfig = { accountSelection: "lru", switchThreshold: 0.98 };
export const DEFAULT_POOL_CONFIG: Readonly<PoolConfig> = Object.freeze({ ...defaults });
/**
 * §3.4: tier of a new entry, equal to accounts.ts DEFAULT_ACCOUNT_PRIORITY. A
 * literal on purpose: accounts.ts and this module import each other.
 */
export const DEFAULT_ACCOUNT_TIER = 10;

function invalidState(message: string): never {
  throw new PoolStateError("INVALID_STATE", message);
}
function requireArgument(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PoolStateError("INVALID_ARGUMENT", message);
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function object(value: unknown): Record<string, unknown> {
  if (!record(value)) invalidState("Expected an object in account pool state");
  return value;
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** A v2 tier: safe integer >= 1 (§3.1). */
export function validTier(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
/** Tier carried over from a v1 `priority` (§3.1 п. 2): valid >= 1 as is, anything else the default. */
function migratedTier(legacy: AccountLedgerEntry | undefined): number {
  const priority = accountPriority(legacy);
  return validTier(priority) ? priority : DEFAULT_ACCOUNT_TIER;
}
function increment(value: number): number {
  if (!integer(value + 1)) invalidState("Account pool revision exceeds the supported range");
  return value + 1;
}
function legacyTime(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)))
    : 0;
}
function threshold(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}
function selection(value: unknown): value is Selection {
  return typeof value === "string" && selections.includes(value);
}
function entries(value: unknown, allowed: readonly string[], check: (entry: unknown) => boolean): boolean {
  return record(value) && Object.entries(value).every(([key, entry]) => allowed.includes(key) && check(entry));
}
function bucketId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function windowEvidence(value: unknown): boolean {
  return record(value) && ["legacy", "typed", "unknown", "usage"].some((source) => source === value.source) &&
    Array.isArray(value.required) && value.required.every((item) =>
      record(item) && Object.keys(item).length === 1 &&
      (bucketId(item.bucketId) || (integer(item.durationMs) && item.durationMs > 0))) &&
    Array.isArray(value.held) && value.held.every((item) =>
      record(item) && bucketId(item.bucketId) && integer(item.untilMs));
}

function validateRuntime(raw: Record<string, unknown>): void {
  if (["lastUsedMs", "cooldownUntilMs"].some((key) => !integer(raw[key])) ||
      ["enabledEpoch", "wholeAccountCooldownUntilMs", "parkedUntilMs", "ineligibleAtMs", "cooldownUpdatedAtMs"]
        .some((key) => raw[key] !== undefined && !integer(raw[key])) ||
      (raw.lastError !== null && typeof raw.lastError !== "string") ||
      (raw.parkedReason !== undefined && typeof raw.parkedReason !== "string") ||
      (typeof raw.parkedUntilMs === "number" && raw.parkedUntilMs > 0 && raw.parkedReason === undefined) ||
      (raw.quotaCooldowns !== undefined && !entries(raw.quotaCooldowns, groups, integer)) ||
      (raw.quotaCooldownWindows !== undefined && !entries(raw.quotaCooldownWindows, groups, windowEvidence))) {
    invalidState("Invalid account runtime fields");
  }
}

function pins(value: unknown): Record<string, string> {
  const result = object(value);
  if (!Object.values(result).every(validAccountLabel)) invalidState("Invalid account label in conversation pins");
  return result as Record<string, string>;
}

function validateV2(raw: Record<string, unknown>): AccountsStateV2 {
  const pool = object(raw.pool);
  if (!integer(raw.routingRevision) || !selection(pool.accountSelection) || !threshold(pool.switchThreshold)) {
    invalidState("Invalid account pool settings");
  }
  const accounts = object(raw.accounts);
  let visible = 0;
  const positions = new Set<number>();
  for (const [label, value] of Object.entries(accounts)) {
    if (!validAccountLabel(label)) invalidState("Invalid account label");
    const entry = object(value);
    validateRuntime(entry);
    if (!integer(entry.order) || entry.order < 1 || positions.has(entry.order) ||
        typeof entry.enabled !== "boolean" || typeof entry.inventoryPresent !== "boolean" ||
        !validTier(entry.priority) ||
        (entry.install !== undefined && typeof entry.install !== "string") ||
        (entry.adminEpochs !== undefined && !entries(entry.adminEpochs, fields, integer)) ||
        (entry.fieldRevs !== undefined && !entries(entry.fieldRevs, fields, integer))) {
      invalidState("Invalid account order or account settings");
    }
    positions.add(entry.order);
    if (entry.inventoryPresent) visible++;
  }
  const state = raw as unknown as AccountsStateV2;
  for (const entry of Object.values(state.accounts)) {
    if (entry.order > positions.size || entry.inventoryPresent !== (entry.order <= visible)) {
      invalidState("Account positions must form a continuous visible prefix and archive");
    }
  }
  return state;
}

export function readSharedState(dataDir: string): Record<string, unknown> & { accounts: Record<string, AccountLedgerEntry> } {
  const value = readPoolJson(join(dataDir, SHARED_STATE_FILE));
  if (value === undefined) return { accounts: Object.create(null) };
  const raw = object(value);
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    invalidState("Unsupported account pool schema version");
  }
  if (raw.conversations !== undefined) pins(raw.conversations);
  if (raw.schemaVersion === 2) validateV2(raw);
  raw.accounts = raw.accounts === undefined ? {} : object(raw.accounts);
  for (const [label, entry] of Object.entries(raw.accounts as Record<string, unknown>)) {
    if (!validAccountLabel(label)) invalidState("Invalid account label");
    object(entry);
  }
  Object.setPrototypeOf(raw.accounts, null);
  return raw as ReturnType<typeof readSharedState>;
}

function emptyEntry(): AccountLedgerEntry {
  return { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null };
}
function entryFor(
  fields: AccountLedgerEntry, order: number, inventoryPresent: boolean,
): AccountV2 {
  return { ...fields, enabled: true, order, inventoryPresent, priority: DEFAULT_ACCOUNT_TIER };
}
export function projectCooldown(entry: AccountLedgerEntry): void {
  entry.cooldownUntilMs = Math.max(entry.wholeAccountCooldownUntilMs ?? 0, entry.parkedUntilMs ?? 0,
    entry.quotaCooldowns?.gemini ?? 0, entry.quotaCooldowns?.["3p"] ?? 0);
}
/** Recompute the compatible aggregate only; tier and position are never derived from each other (§3.1). */
function projectCooldowns(state: AccountsStateV2): void {
  for (const entry of Object.values(state.accounts)) projectCooldown(entry);
}

function migrateRuntime(legacy: AccountLedgerEntry, inheritedReason?: string): AccountLedgerEntry {
  const entry = { ...legacy, ...emptyEntry() };
  delete entry.enabledEpoch;
  delete entry.fieldRevs;
  delete entry.adminEpochs;
  delete entry.quotaCooldownWindows;
  const cap = legacyTime(legacy.cooldownUntilMs);
  // §3.2: any parkedReason other than an absent one parks, `null` and "" included,
  // as main's isQuotaCooldownOnly; v2 stores a string, so a non-string reads as "".
  const reason = legacy.parkedReason !== undefined
    ? (typeof legacy.parkedReason === "string" ? legacy.parkedReason : "") : inheritedReason;
  entry.lastUsedMs = legacyTime(legacy.lastUsedMs);
  entry.lastError = typeof legacy.lastError === "string" ? legacy.lastError : null;
  if (legacy.cooldownUpdatedAtMs !== undefined) entry.cooldownUpdatedAtMs = legacyTime(legacy.cooldownUpdatedAtMs);
  if (legacy.ineligibleAtMs !== undefined) entry.ineligibleAtMs = legacyTime(legacy.ineligibleAtMs);
  entry.parkedReason = reason;
  const parked = reason !== undefined && cap === TOS_DISABLED_COOLDOWN_UNTIL_MS;
  entry.parkedUntilMs = parked ? cap : 0;
  delete entry.quotaCooldowns;
  for (const group of groups) {
    const until = Math.min(cap, legacyTime(legacy.quotaCooldowns?.[group]));
    if (until > 0 && !(parked && until === cap)) (entry.quotaCooldowns ??= {})[group] = until;
  }
  const gemini = entry.quotaCooldowns?.gemini ?? 0;
  const thirdParty = entry.quotaCooldowns?.["3p"] ?? 0;
  // §3.2: an aggregate the group cooldowns explain (C = max(G, P), one group > 0)
  // gives no whole-account timer — the timers live in the groups only, as main's
  // effectiveCooldownUntilMs read them; a larger aggregate is a timer of its own.
  // The refusal cause (lastError, ineligibleAtMs) takes no part.
  entry.wholeAccountCooldownUntilMs = parked || cap === Math.max(gemini, thirdParty) ? 0 : cap;
  projectCooldown(entry);
  return entry;
}

function hasHome(dataDir: string, label: string): boolean {
  try {
    return statSync(join(accountsDir(dataDir), label)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new PoolStateError("IO_ERROR", "Could not read the account inventory", error);
  }
}

function ordered(state: AccountsStateV2): string[] {
  return Object.keys(state.accounts).sort((a, b) => state.accounts[a].order - state.accounts[b].order);
}
function visibleLabels(state: AccountsStateV2): string[] {
  return ordered(state).filter((label) => state.accounts[label].inventoryPresent);
}
function orderBy(state: AccountsStateV2, labels: string[]): void {
  labels.forEach((label, index) => { state.accounts[label].order = index + 1; });
}
function normalizeInventory(state: AccountsStateV2, dataDir: string, available: Set<string>): string[] {
  const previous = ordered(state);
  const present = new Set(previous.filter((label) => hasHome(dataDir, label)));
  const visible = previous.filter((label) => state.accounts[label].inventoryPresent && present.has(label));
  const newlyVisible = previous.filter((label) => !state.accounts[label].inventoryPresent && present.has(label));
  const archived = previous.filter((label) => !present.has(label));
  const newlyArchived = archived.filter((label) => state.accounts[label].inventoryPresent);
  const added = [...available].filter((label) => !Object.hasOwn(state.accounts, label)).sort();
  const next = [...visible, ...newlyVisible, ...added, ...archived];
  if (added.length === 0 && newlyVisible.length === 0 && next.every((label, i) =>
    previous[i] === label && state.accounts[label].inventoryPresent === (i < visible.length))) return [];
  for (const label of added) state.accounts[label] = entryFor(emptyEntry(), 0, true);
  next.forEach((label, i) => { state.accounts[label].inventoryPresent = i < next.length - archived.length; });
  orderBy(state, next);
  return [...newlyVisible, ...added, ...newlyArchived];
}

type SharedFile = ReturnType<typeof readSharedState>;
function migrateShared(
  raw: SharedFile, dataDir: string, satellite: boolean, available: Set<string>,
  runtime: Record<string, AccountLedgerEntry> = raw.accounts,
): AccountsStateV2 {
  const labels = [...new Set([...Object.keys(raw.accounts), ...(satellite ? [] : available)])];
  const present = new Set(labels.filter((label) => satellite || hasHome(dataDir, label)));
  labels.sort((a, b) =>
    Number(present.has(b)) - Number(present.has(a)) ||
    accountPriority(raw.accounts[b]) - accountPriority(raw.accounts[a]) ||
    legacyTime(raw.accounts[a]?.lastUsedMs) - legacyTime(raw.accounts[b]?.lastUsedMs) ||
    Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const accounts: AccountsStateV2["accounts"] = Object.create(null);
  labels.forEach((label, index) => {
    const legacy = raw.accounts[label] ?? emptyEntry();
    // §3.2 «Слияние на v1»: the runtime fields migrate from the shared record
    // merged with this instance's overlay by main's loadLedger rules.
    const merged = Object.hasOwn(runtime, label) ? runtime[label] : legacy;
    const entry = entryFor(migrateRuntime(merged), index + 1, present.has(label));
    // §3.1 п. 2: v1 `priority: 0` becomes `enabled: false`; the tier is carried over as is.
    entry.enabled = accountPriority(legacy) !== 0;
    entry.priority = migratedTier(legacy);
    if (entry.install !== undefined && typeof entry.install !== "string") {
      invalidState("Invalid legacy install binding");
    }
    accounts[label] = entry;
  });
  return { ...raw, schemaVersion: 2, pool: { ...defaults }, routingRevision: 0, accounts } as AccountsStateV2;
}

function sameVersion(a: FieldVersion, b: FieldVersion): boolean {
  return a.adminEpoch === b.adminEpoch && a.fieldRev === b.fieldRev && a.localRev === b.localRev;
}
function sharedVersion(entry: AccountLedgerEntry, field: RuntimeField): FieldVersion {
  return { adminEpoch: entry.adminEpochs?.[field] ?? 0, fieldRev: entry.fieldRevs?.[field] ?? 0, localRev: 0 };
}
function legacyVersion(version: FieldVersion): boolean {
  return version.adminEpoch === 0 && version.fieldRev === 0;
}
function copyField(target: AccountLedgerEntry, source: AccountLedgerEntry, field: RuntimeField): void {
  switch (field) {
    case "parked":
      target.parkedReason = source.parkedReason;
      target.parkedUntilMs = source.parkedUntilMs ?? 0;
      break;
    case "whole":
      target.wholeAccountCooldownUntilMs = source.wholeAccountCooldownUntilMs ?? 0;
      break;
    default: {
      const until = source.quotaCooldowns?.[field] ?? 0;
      if (until > 0) (target.quotaCooldowns ??= {})[field] = until;
      else if (target.quotaCooldowns) delete target.quotaCooldowns[field];
      const evidence = source.quotaCooldownWindows?.[field];
      if (evidence) (target.quotaCooldownWindows ??= {})[field] = structuredClone(evidence);
      else if (target.quotaCooldownWindows) delete target.quotaCooldownWindows[field];
    }
  }
}
function fieldValue(entry: AccountLedgerEntry, field: RuntimeField): unknown {
  if (field === "parked") return [entry.parkedReason, entry.parkedUntilMs ?? 0];
  if (field === "whole") return entry.wholeAccountCooldownUntilMs ?? 0;
  return [entry.quotaCooldowns?.[field] ?? 0, entry.quotaCooldownWindows?.[field]];
}
function sameField(a: AccountLedgerEntry, b: AccountLedgerEntry, field: RuntimeField): boolean {
  return JSON.stringify(fieldValue(a, field)) === JSON.stringify(fieldValue(b, field));
}

/**
 * §3.2 «Импорт legacy-тени над v2»: a legacy shadow's own whole-account timer
 * raises the shared one only while `whole` and both groups still carry the
 * legacy version (0, 0, 0) — once a v2 writer or an administrator changed any
 * of them, the shared values are authoritative.
 */
function wholeImportAllowed(shared: AccountLedgerEntry, baseVersions?: Fields): boolean {
  return (["whole", ...groups] as const).every((field) => {
    const version = baseVersions?.[field] ?? sharedVersion(shared, field);
    return legacyVersion(version) && version.localRev === 0;
  });
}

function mergeEntry(
  shared: AccountV2, overlay?: OverlayEntry, baseVersions?: Fields,
): { entry: AccountV2; versions: Fields; imports: RuntimeField[] } {
  const entry = structuredClone(shared);
  const versions: Fields = {};
  const imports: RuntimeField[] = [];
  const legacyApplies = overlay !== undefined && legacyTime(overlay.writtenMs) >= shared.lastUsedMs;
  const legacy = legacyApplies && overlay ? migrateRuntime(overlay, shared.parkedReason) : undefined;
  // A shadow a v1 writer wrote over v2 carries the whole timer it derived
  // inside each of its records before merging them (§3.2).
  if (legacy !== undefined && overlay!.fieldVersions === undefined && overlay!.wholeAccountCooldownUntilMs !== undefined &&
      (legacy.parkedUntilMs ?? 0) === 0) {
    legacy.wholeAccountCooldownUntilMs = legacyTime(overlay!.wholeAccountCooldownUntilMs);
  }
  const reconciled = legacyApplies && integer(overlay?.cooldownReconciledAtMs) &&
    overlay.cooldownReconciledAtMs >= Math.max(shared.lastUsedMs, shared.ineligibleAtMs ?? 0, shared.cooldownUpdatedAtMs ?? 0);
  for (const field of fields) {
    const base = baseVersions?.[field] ?? sharedVersion(shared, field);
    const shadow = overlay?.fieldVersions?.[field];
    versions[field] = base;
    if (shadow !== undefined) {
      if (shadow.adminEpoch === base.adminEpoch && shadow.fieldRev === base.fieldRev && shadow.localRev > 0) {
        copyField(entry, overlay!, field);
        versions[field] = shadow;
      }
    } else if (legacy !== undefined && legacyVersion(base) && base.localRev === 0) {
      if (field === "parked") {
        entry.parkedReason = legacy.parkedReason ?? shared.parkedReason;
        entry.parkedUntilMs = Math.max(shared.parkedUntilMs ?? 0, legacy.parkedUntilMs ?? 0);
      } else if (field === "whole") {
        if (wholeImportAllowed(shared, baseVersions)) {
          entry.wholeAccountCooldownUntilMs = Math.max(shared.wholeAccountCooldownUntilMs ?? 0,
            legacy.wholeAccountCooldownUntilMs ?? 0);
        }
      } else if (reconciled || (legacy.quotaCooldowns?.[field] ?? 0) > (shared.quotaCooldowns?.[field] ?? 0)) {
        copyField(entry, legacy, field);
      }
      if (!sameField(entry, shared, field)) imports.push(field);
    }
  }
  if (overlay !== undefined && (legacyApplies || overlay.fieldVersions !== undefined)) {
    entry.lastUsedMs = Math.max(shared.lastUsedMs, legacyTime(overlay.lastUsedMs));
    const ineligible = Math.max(shared.ineligibleAtMs ?? 0, legacyTime(overlay.ineligibleAtMs));
    if (ineligible > 0) entry.ineligibleAtMs = ineligible;
    if (legacyApplies) {
      entry.lastError = typeof overlay.lastError === "string" ? overlay.lastError : null;
      entry.cooldownUpdatedAtMs = Math.max(shared.cooldownUpdatedAtMs ?? 0, legacyTime(overlay.cooldownUpdatedAtMs));
    }
  }
  projectCooldown(entry);
  return { entry, versions, imports };
}

function readOverlay(dataDir: string): Record<string, OverlayEntry> {
  const raw = readPoolJson(join(dataDir, ACCOUNTS_OVERLAY_FILE));
  const accountsValue = raw === undefined ? undefined : object(raw).accounts;
  const accounts = accountsValue === undefined ? {} : object(accountsValue);
  for (const [label, value] of Object.entries(accounts)) {
    if (!validAccountLabel(label)) invalidState("Invalid account label in overlay");
    const entry = object(value);
    if (entry.fieldVersions !== undefined) {
      validateRuntime(entry);
      if (!integer(entry.writtenMs) || !entries(entry.fieldVersions, fields, (stamp) =>
        record(stamp) && integer(stamp.adminEpoch) && integer(stamp.fieldRev) && integer(stamp.localRev))) {
        invalidState("Invalid account overlay revision");
      }
    }
  }
  return Object.assign(Object.create(null), accounts);
}

export function readConversationPins(dataDir: string, legacy: unknown): Record<string, string> {
  const path = join(dataDir, CONVERSATIONS_STATE_FILE);
  const raw = readPoolJson(path);
  const localValue = raw === undefined ? undefined : object(raw).conversations;
  const local = localValue === undefined ? {} : pins(localValue);
  const shared = legacy === undefined ? {} : pins(legacy);
  const merged = Object.assign(Object.create(null), shared, local);
  if (Object.keys(shared).some((key) => !Object.hasOwn(local, key))) {
    writePoolJson(path, { conversations: merged });
  }
  return merged;
}

interface StateRead {
  dataDir: string;
  state: AccountsStateV2;
  accounts: Record<string, AccountV2>;
  versions: Record<string, Fields>;
  imports: Map<string, RuntimeField[]>;
  overlay: Record<string, OverlayEntry>;
  conversations: Record<string, string>;
  localHomes: Set<string>;
  /** Satellite local HOMEs outside the owner's canonical prefix (§3.1), shown with `localOnly: true`. */
  localOnly: Set<string>;
  satellite: boolean;
  /** The shared file read was v1: an owner administrative commit migrates it (§3.1 п. 4). */
  legacyFile: boolean;
  inventoryChanged: boolean;
  invalidatedUsageLabels: string[];
}

function compareBinary(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function readState(dataDir: string, raw = readSharedState(dataDir)): StateRead {
  const satellite = isPoolSatellite(dataDir);
  const localHomes = new Set(listAccountLabels(dataDir));
  const overlay = readOverlay(dataDir);
  const legacyFile = raw.schemaVersion !== 2;
  // §3.1 п. 4, §3.2 «Слияние на v1»: while the file is v1, shared and overlay
  // merge exactly by main's loadLedger, and the in-memory v2 migrates the result.
  const legacyRuntime = legacyFile ? mergeLegacyAccounts(raw.accounts, overlay, true).accounts : undefined;
  const state = legacyFile ? migrateShared(raw, dataDir, satellite, localHomes, legacyRuntime) :
    raw as unknown as AccountsStateV2;
  const invalidatedUsageLabels =
    !legacyFile && !satellite ? normalizeInventory(state, dataDir, localHomes) : [];
  const inventoryChanged = invalidatedUsageLabels.length > 0;
  const localOnly = satellite ? addSatelliteLocalAccounts(state, localHomes, legacyRuntime) : new Set<string>();
  projectCooldowns(state);
  const accounts: StateRead["accounts"] = Object.create(null);
  const versions: StateRead["versions"] = Object.create(null);
  const imports = new Map<string, RuntimeField[]>();
  for (const [label, shared] of Object.entries(state.accounts)) {
    if (legacyFile) {
      accounts[label] = structuredClone(shared);
      versions[label] = Object.fromEntries(fields.map((field) => [field, sharedVersion(shared, field)]));
      continue;
    }
    const merged = mergeEntry(shared, overlay[label]);
    accounts[label] = merged.entry;
    versions[label] = merged.versions;
    if (merged.imports.length > 0) imports.set(label, merged.imports);
  }
  return { dataDir, state, accounts, versions, imports, overlay, satellite, legacyFile, localHomes, localOnly, inventoryChanged,
    invalidatedUsageLabels, conversations: readConversationPins(dataDir, state.conversations) };
}

/**
 * §3.1 «Локальные аккаунты спутника», in memory only (a satellite never writes
 * the shared file): a working local HOME outside the owner's canonical prefix —
 * no shared record, or an archived one — joins after the canonical positions,
 * N + 1, N + 2, … in binary label order. Tier and `enabled` come from the
 * record when there is one, otherwise the defaults; the runtime fields of a
 * label without a record come from this instance's overlay.
 */
function addSatelliteLocalAccounts(
  state: AccountsStateV2, localHomes: Set<string>, legacyRuntime?: Record<string, AccountLedgerEntry>,
): Set<string> {
  const canonical = visibleLabels(state);
  const canonicalSet = new Set(canonical);
  const local = [...localHomes].filter((label) => !canonicalSet.has(label)).sort(compareBinary);
  local.forEach((label, index) => {
    let entry = Object.hasOwn(state.accounts, label) ? state.accounts[label] : undefined;
    if (entry === undefined) {
      const runtime = legacyRuntime && Object.hasOwn(legacyRuntime, label) ? legacyRuntime[label] : undefined;
      entry = entryFor(runtime ? migrateRuntime(runtime) : emptyEntry(), 0, true);
      delete entry.install;
      state.accounts[label] = entry;
    }
    entry.inventoryPresent = true;
    entry.order = canonical.length + index + 1;
  });
  return new Set(local);
}

function bumpField(entry: AccountLedgerEntry, field: RuntimeField, admin = false): void {
  (entry.fieldRevs ??= {})[field] = increment(entry.fieldRevs[field] ?? 0);
  if (admin) (entry.adminEpochs ??= {})[field] = increment(entry.adminEpochs[field] ?? 0);
}

function commitShared(dataDir: string, current: StateRead, routingChanged: boolean): void {
  const { state, accounts, imports, inventoryChanged, invalidatedUsageLabels } = current;
  for (const [label, changed] of imports) {
    const shared = state.accounts[label];
    for (const field of changed) {
      if (!legacyVersion(sharedVersion(shared, field))) continue;
      copyField(shared, accounts[label], field);
      bumpField(shared, field);
    }
  }
  for (const [label, effective] of Object.entries(accounts)) {
    updateDiagnostics(state.accounts[label], effective, false);
  }
  if (routingChanged || inventoryChanged) state.routingRevision = increment(state.routingRevision);
  projectCooldowns(state);
  validateV2(state as unknown as Record<string, unknown>);
  writePoolJson(join(dataDir, SHARED_STATE_FILE), state);
  if (invalidatedUsageLabels.length > 0) {
    invalidateUsageCacheLocked(dataDir, invalidatedUsageLabels);
  }
}

export interface PoolStateSnapshot {
  schemaVersion: 2;
  pool: PoolConfig;
  routingRevision: number;
  satellite: boolean;
  accounts: Array<{ label: string; locallyAvailable: boolean; localOnly: boolean; entry: AccountV2 }>;
}
function snapshot(current: StateRead): PoolStateSnapshot {
  return {
    schemaVersion: 2, pool: current.state.pool, routingRevision: current.state.routingRevision,
    satellite: current.satellite,
    accounts: visibleLabels(current.state).map((label) => ({
      label,
      locallyAvailable: current.localHomes.has(label) && installAvailable(current.dataDir, current.accounts[label].install),
      localOnly: current.localOnly.has(label),
      entry: current.accounts[label],
    })),
  };
}
export function readPoolState(dataDir: string): PoolStateSnapshot {
  return withAccountsLock(dataDir, (dir) => snapshot(readState(dir)));
}

export type PoolMutation =
  | { kind: "setEnabled"; label: string; enabled: boolean }
  | { kind: "move"; label: string; position: number }
  | { kind: "setTier"; label: string; tier: number }
  | { kind: "reorder"; labels: string[] }
  | { kind: "unpark"; label: string }
  | { kind: "clearCooldown"; label: string; group: QuotaGroup | "all" }
  | { kind: "setPoolConfig"; key: keyof PoolConfig; value: unknown };

function visibleAccount(state: AccountsStateV2, label: string): AccountV2 {
  requireArgument(validAccountLabel(label), "Invalid account label");
  if (!Object.hasOwn(state.accounts, label) || !state.accounts[label].inventoryPresent) {
    throw new PoolStateError("ACCOUNT_NOT_FOUND", "Account is not in the pool");
  }
  return state.accounts[label];
}

export function mutatePoolState(dataDir: string, mutation: PoolMutation, expectedRevision?: number): PoolStateSnapshot {
  return withAccountsLock(dataDir, (dir) => {
    if (isPoolSatellite(dir)) {
      // §3.1, §7.1: a satellite-local account is READ_ONLY too, not ACCOUNT_NOT_FOUND,
      // with a hint to add it on the owner.
      const { localOnly } = readState(dir);
      const targets = mutation.kind === "reorder" ? (Array.isArray(mutation.labels) ? mutation.labels : []) :
        "label" in mutation ? [mutation.label] : [];
      if (targets.some((label) => localOnly.has(label))) {
        throw new PoolStateError("READ_ONLY",
          "This account exists only on this pool satellite; add it on the owner with add-account or import-accounts",
          undefined, "satellite-local-account");
      }
      throw new PoolStateError("READ_ONLY", "This host is a pool satellite", undefined, "satellite");
    }
    const current = readState(dir);
    const { state } = current;
    requireArgument(expectedRevision === undefined || integer(expectedRevision), "Invalid expected revision");
    if (expectedRevision !== undefined && expectedRevision !== state.routingRevision) {
      throw new PoolStateError("STALE_REVISION", "The account pool changed");
    }
    const labels = visibleLabels(state);
    const entry = "label" in mutation ? visibleAccount(state, mutation.label) : undefined;
    let routingChanged = false;
    switch (mutation.kind) {
      case "setEnabled":
        requireArgument(typeof mutation.enabled === "boolean", "Expected an enabled boolean");
        if (entry!.enabled !== mutation.enabled) {
          entry!.enabled = mutation.enabled;
          entry!.enabledEpoch = increment(entry!.enabledEpoch ?? 0);
          routingChanged = true;
        }
        break;
      case "move":
        requireArgument(integer(mutation.position) && mutation.position >= 1 && mutation.position <= labels.length,
          "Position is outside the visible account list");
        if (entry!.order !== mutation.position) {
          labels.splice(entry!.order - 1, 1);
          labels.splice(mutation.position - 1, 0, mutation.label);
          routingChanged = true;
        }
        break;
      case "setTier":
        requireArgument(validTier(mutation.tier), mutation.tier === 0
          ? "Tier must be an integer >= 1; use account disable to turn an account off"
          : "Tier must be an integer >= 1");
        if (entry!.priority !== mutation.tier) {
          entry!.priority = mutation.tier;
          routingChanged = true;
        }
        break;
      case "reorder":
        requireArgument(Array.isArray(mutation.labels) && mutation.labels.length === labels.length &&
          new Set(mutation.labels).size === labels.length && mutation.labels.every((label) => labels.includes(label)),
          "Expected a full permutation of the visible account list");
        routingChanged = labels.some((label, index) => label !== mutation.labels[index]);
        labels.splice(0, labels.length, ...mutation.labels);
        break;
      case "unpark":
        copyField(entry!, emptyEntry(), "parked");
        bumpField(entry!, "parked", true);
        break;
      case "clearCooldown":
        requireArgument(mutation.group === "all" || groups.some((group) => group === mutation.group), "Invalid quota group");
        for (const field of mutation.group === "all" ? (["whole", ...groups] as const) : [mutation.group]) {
          copyField(entry!, emptyEntry(), field);
          bumpField(entry!, field, true);
        }
        break;
      case "setPoolConfig":
        if (mutation.key === "accountSelection") {
          requireArgument(selection(mutation.value), "Invalid account selection strategy");
          routingChanged = state.pool.accountSelection !== mutation.value;
          state.pool.accountSelection = mutation.value;
        } else {
          requireArgument(mutation.key === "switchThreshold" && threshold(mutation.value), "Invalid switching threshold");
          routingChanged = state.pool.switchThreshold !== mutation.value;
          state.pool.switchThreshold = mutation.value;
        }
        break;
    }
    if (routingChanged && (mutation.kind === "move" || mutation.kind === "reorder")) {
      orderBy(state, [...labels, ...ordered(state).filter((label) => !state.accounts[label].inventoryPresent)]);
    }
    commitShared(dir, current, routingChanged);
    if (current.legacyFile) settleMigratedOverlay(dir, current);
    return snapshot(readState(dir));
  });
}

/**
 * §3.1 п. 4, §3.2 «Слияние на v1»: the migration commit already holds this
 * owner's legacy overlay records, merged with shared by main's loadLedger
 * rules. Mirror the committed shared values over them (the shared versions,
 * `localRev` 0 — shared wins on read), so reads over v2 do not import them a
 * second time as a legacy shadow. A shadow a writer that loaded v1 earlier
 * saves after the commit is a new legacy record and imports by the rules.
 */
function settleMigratedOverlay(dataDir: string, current: StateRead): void {
  let changed = false;
  for (const [label, record] of Object.entries(current.overlay)) {
    if (record.fieldVersions !== undefined || !Object.hasOwn(current.state.accounts, label)) continue;
    const entry = current.state.accounts[label];
    current.overlay[label] = overlayEntry(entry, Object.fromEntries(fields.map((field) => [field, sharedVersion(entry, field)])));
    changed = true;
  }
  if (changed) writePoolJson(join(dataDir, ACCOUNTS_OVERLAY_FILE), { accounts: current.overlay });
}

interface RuntimeBaseline {
  versions: StateRead["versions"];
  accounts: StateRead["accounts"];
}
const baselines = new WeakMap<AccountsLedger, RuntimeBaseline>();

export function isVersionedLedger(ledger: AccountsLedger): boolean {
  return baselines.has(ledger);
}

/**
 * Called inside the account lock. Builds the merged v2 view; a v1 file is
 * migrated in memory here. On disk the owner commits v2 only in its first
 * administrative write (`mutatePoolState`, §3.1 п. 4); ordinary bridge saves
 * and install writes by the scripts keep a v1 file as v1.
 */
export function loadVersionedLedger(dataDir: string, raw?: SharedFile): AccountsLedger {
  const current = readState(dataDir, raw);
  const ledger: AccountsLedger = { accounts: current.accounts, conversations: current.conversations };
  baselines.set(ledger, { versions: current.versions, accounts: structuredClone(current.accounts) });
  return ledger;
}

/**
 * §3.1 п. 4, А.1: called inside the account lock after a ledger loaded from
 * v1 wrote its marks to the overlay as legacy records, while an owner
 * administrative write has committed v2 since. The commit imports those
 * marks with the migration rules `readState` applies in memory — a field a
 * v2 writer changed keeps its value. A satellite never writes the shared
 * file. Returns whether the shared file was written.
 */
export function importLegacyMarksLocked(dataDir: string): boolean {
  if (isPoolSatellite(dataDir)) return false;
  commitShared(dataDir, readState(dataDir), false);
  return true;
}

/**
 * Called inside the account lock after `importLegacyMarksLocked`: re-load a
 * legacy ledger object as a versioned one in place, so a caller that keeps
 * using it saves through the v2 route with a valid baseline.
 */
export function adoptVersionedLedger(dataDir: string, ledger: AccountsLedger): void {
  const persisted = loadVersionedLedger(dataDir);
  baselines.set(ledger, baselines.get(persisted)!);
  delete ledger.overlayStamps;
  delete ledger.dirtyStringStamps;
  delete ledger.dirtyCooldownStamps;
  delete ledger.reconciledCooldownLabels;
  Object.assign(ledger, persisted);
  ledger.dirtyLabels?.clear();
  ledger.dirtyPins?.clear();
  ledger.dirtyRuntimeFields?.clear();
}

/**
 * §3.1 п. 4 on a satellite: a ledger loaded from v1 saves after v2 arrived,
 * while a v2 writer of this satellite already holds a versioned overlay
 * record for the same label. The legacy shadow is folded into that record
 * by the migration rules: a field with a non-zero version (shared or local)
 * keeps its value, an imported field gets a local revision.
 */
export function foldLegacyShadow(
  shared: AccountLedgerEntry, versioned: OverlayEntry, legacy: OverlayEntry,
): OverlayEntry {
  const current = mergeEntry(shared as AccountV2, versioned);
  const folded = mergeEntry(current.entry, legacy, current.versions);
  const versions = { ...current.versions };
  for (const field of folded.imports) {
    const version = versions[field]!;
    versions[field] = { ...version, localRev: increment(version.localRev) };
  }
  return overlayEntry(folded.entry, versions);
}

export function loadPoolLedger(dataDir: string): AccountsLedger {
  return withAccountsLock(dataDir, (dir) => loadVersionedLedger(dir));
}

function patchPins(dataDir: string, current: StateRead, ledger: AccountsLedger): void {
  if (!ledger.dirtyPins?.size) return;
  for (const id of ledger.dirtyPins) {
    const label = Object.hasOwn(ledger.conversations, id) ? ledger.conversations[id] : undefined;
    requireArgument(validAccountLabel(label), "Invalid account label in conversation pin");
    current.conversations[id] = label;
  }
  writePoolJson(join(dataDir, CONVERSATIONS_STATE_FILE), { conversations: current.conversations });
}

function updateDiagnostics(target: AccountLedgerEntry, source: AccountLedgerEntry, updateError: boolean): void {
  target.lastUsedMs = Math.max(target.lastUsedMs, source.lastUsedMs);
  if (source.ineligibleAtMs !== undefined) {
    target.ineligibleAtMs = Math.max(target.ineligibleAtMs ?? 0, source.ineligibleAtMs);
  }
  if (updateError) {
    target.lastError = source.lastError;
    target.cooldownUpdatedAtMs = source.cooldownUpdatedAtMs;
  }
}

function overlayEntry(entry: AccountLedgerEntry, versions: Fields): OverlayEntry {
  return {
    writtenMs: Date.now(), lastUsedMs: entry.lastUsedMs, lastError: entry.lastError,
    cooldownUntilMs: entry.cooldownUntilMs, cooldownUpdatedAtMs: entry.cooldownUpdatedAtMs,
    ineligibleAtMs: entry.ineligibleAtMs, parkedReason: entry.parkedReason,
    parkedUntilMs: entry.parkedUntilMs, wholeAccountCooldownUntilMs: entry.wholeAccountCooldownUntilMs,
    quotaCooldowns: entry.quotaCooldowns, quotaCooldownWindows: entry.quotaCooldownWindows,
    fieldVersions: versions,
  };
}

/** Called inside the account lock. Refreshes the baseline for continued use by the caller. */
export function saveVersionedLedger(dataDir: string, ledger: AccountsLedger, raw: SharedFile): void {
  const current = readState(dataDir, raw);
  const baseline = baselines.get(ledger);
  const changedLabels = new Set<string>();
  for (const label of ledger.dirtyLabels ?? []) {
    const incoming = Object.hasOwn(ledger.accounts, label) ? ledger.accounts[label] : undefined;
    const shared = current.state.accounts[label];
    if (!incoming || !shared) continue;
    const before = baseline && Object.hasOwn(baseline.accounts, label) ? baseline.accounts[label] : undefined;
    const effective = current.accounts[label];
    if ((before?.enabledEpoch ?? 0) !== (effective.enabledEpoch ?? 0)) continue;
    const patch = new Set(ledger.dirtyRuntimeFields?.get(label));
    if (patch.has("parked") && incoming.parkedUntilMs && incoming.parkedReason === undefined) {
      incoming.wholeAccountCooldownUntilMs = Math.max(incoming.wholeAccountCooldownUntilMs ?? 0, incoming.parkedUntilMs);
      incoming.parkedUntilMs = 0;
      patch.delete("parked");
      patch.add("whole");
    }
    const changed: RuntimeField[] = [];
    let conflict = false;
    for (const field of fields) {
      if (!before || !patch.has(field)) continue;
      const expected = baseline?.versions[label]?.[field];
      if (!expected || !sameVersion(expected, current.versions[label][field]!)) {
        conflict = true;
        continue;
      }
      changed.push(field);
      copyField(effective, incoming, field);
      if (!current.satellite) {
        copyField(shared, effective, field);
        bumpField(shared, field);
      }
    }
    const updateError = !conflict && (changed.length > 0 ||
      (before !== undefined && before.lastError !== incoming.lastError && before.lastError === effective.lastError));
    updateDiagnostics(effective, incoming, updateError);
    if (!current.satellite) updateDiagnostics(shared, incoming, updateError);
    if (current.satellite) {
      const versions = { ...current.versions[label] };
      for (const field of new Set([...changed, ...(current.imports.get(label) ?? [])])) {
        const version = versions[field]!;
        versions[field] = { ...version, localRev: increment(version.localRev) };
      }
      projectCooldown(effective);
      current.overlay[label] = overlayEntry(effective, versions);
    }
    changedLabels.add(label);
  }

  patchPins(dataDir, current, ledger);
  if (!current.satellite) {
    commitShared(dataDir, current, false);
    for (const label of changedLabels) {
      const entry = current.state.accounts[label];
      const versions = Object.fromEntries(fields.map((field) => [field, sharedVersion(entry, field)]));
      current.overlay[label] = overlayEntry(entry, versions);
    }
  }
  if (changedLabels.size > 0) {
    writePoolJson(join(dataDir, ACCOUNTS_OVERLAY_FILE), { accounts: current.overlay });
  }
  const persisted = loadVersionedLedger(dataDir);
  baselines.set(ledger, baselines.get(persisted)!);
  Object.assign(ledger, persisted);
  ledger.dirtyLabels?.clear();
  ledger.dirtyPins?.clear();
  ledger.dirtyRuntimeFields?.clear();
}

export interface AccountSpawnAttempt {
  label: string;
  enabledEpoch: number;
  install?: string;
  attemptId: string;
}

/** The caller supplies the one-shot synchronous spawn and owns child teardown. */
export function withAccountSpawnGate<T extends ChildProcess>(
  dataDir: string, attempt: AccountSpawnAttempt,
  spawn: (lease: Readonly<AccountSpawnAttempt>, canonicalDir: string) => T,
): T {
  return withAccountsLock(dataDir, (dir) => {
    assertAttemptValidLocked(dir, attempt);
    return spawn(Object.freeze({ ...attempt }), dir);
  });
}

function assertAttemptValidLocked(dir: string, attempt: AccountSpawnAttempt): void {
  const state = readState(dir);
  requireArgument(validAccountLabel(attempt.label), "Invalid account label");
  requireArgument(integer(attempt.enabledEpoch) && attempt.attemptId.length > 0, "Invalid launch attempt");
  const entry = state.state.accounts[attempt.label];
  if (!entry?.enabled || !entry.inventoryPresent || (entry.enabledEpoch ?? 0) !== attempt.enabledEpoch ||
      entry.install !== attempt.install || !state.localHomes.has(attempt.label) || !installAvailable(dir, entry.install)) {
    throw new PoolStateError("AGY_ACCOUNT_DISABLED", "Account changed or became unavailable before launch");
  }
}

/** Verify an already-launched child's lease synchronously under the pool lock. */
export function verifyAccountSpawnLease(dataDir: string, attempt: AccountSpawnAttempt): boolean {
  try {
    return withAccountsLock(dataDir, (dir) => {
      try {
        assertAttemptValidLocked(dir, attempt);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Synchronously check admission and transmit prepared bytes under the pool lock. */
export function withAccountSendGate<T>(
  dataDir: string, attempt: AccountSpawnAttempt,
  send: (lease: Readonly<AccountSpawnAttempt>, canonicalDir: string) => T,
): T {
  return withAccountsLock(dataDir, (dir) => {
    assertAttemptValidLocked(dir, attempt);
    return send(Object.freeze({ ...attempt }), dir);
  });
}

/** Read merged v2 state inside an already-acquired pool lock. */
export function readLockedRoutingView(dir: string): {
  state: AccountsStateV2;
  accounts: Record<string, AccountV2>;
  versions: Record<string, Fields>;
  conversations: Record<string, string>;
  localHomes: Set<string>;
  localOnly: Set<string>;
  satellite: boolean;
} {
  const current = readState(dir);
  return {
    state: current.state,
    accounts: current.accounts,
    versions: current.versions,
    conversations: current.conversations,
    localHomes: current.localHomes,
    localOnly: current.localOnly,
    satellite: current.satellite,
  };
}

export interface OwnerAdmissionStatus {
  enabled: boolean;
  inventoryPresent: boolean;
  enabledEpoch: number;
  install: string | undefined;
  locallyAvailable: boolean;
  hasAnyEnabled: boolean;
  entry: AccountV2 | undefined;
}

export function readOwnerAdmissionStatus(dataDir: string, label: string): OwnerAdmissionStatus {
  return withAccountsLock(dataDir, (dir) => {
    const current = readState(dir);
    const entry = Object.hasOwn(current.accounts, label) ? current.accounts[label] : undefined;
    const hasAnyEnabled = Object.entries(current.state.accounts).some(
      ([k, a]) => a.enabled && a.inventoryPresent && current.localHomes.has(k),
    );
    return {
      enabled: entry?.enabled === true,
      inventoryPresent: entry?.inventoryPresent === true,
      enabledEpoch: entry?.enabledEpoch ?? 0,
      install: entry?.install,
      locallyAvailable: current.localHomes.has(label) && installAvailable(dir, entry?.install),
      hasAnyEnabled,
      entry,
    };
  });
}

const SHIM_INSTANCES_TTL_MS = 7 * 86_400_000;

export function sessionKeyOfSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function ensureShimInstancesTable(db: import("node:sqlite").DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS shim_instances (
    session_key TEXT PRIMARY KEY,
    thread_id TEXT,
    label TEXT,
    active_seq INTEGER NOT NULL,
    last_handled_seq INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
  )`);
}

export type PreAdmitResult =
  | { ok: true; canonicalDir: string; enabledEpoch: number; install: string | undefined }
  | { ok: false; reason: "disabled" | "unavailable"; entry: AccountV2 | undefined };

export function preAdmitAndRegisterShim(
  dataDir: string,
  args: { label: string; threadId: string; newSecret: string; replaceSecret?: string | null },
): PreAdmitResult {
  return withSqliteTransaction(dataDir, (dir, db) => {
    const current = readState(dir);
    const entry = Object.hasOwn(current.accounts, args.label) ? current.accounts[args.label] : undefined;
    const localOk = current.localHomes.has(args.label) && installAvailable(dir, entry?.install);
    if (!entry?.enabled || !entry.inventoryPresent) {
      return { ok: false, reason: "disabled", entry };
    }
    if (!localOk) {
      return { ok: false, reason: "unavailable", entry };
    }
    const nowMs = Date.now();
    ensureShimInstancesTable(db);
    db.prepare("DELETE FROM shim_instances WHERE updated_ms < ?").run(nowMs - SHIM_INSTANCES_TTL_MS);
    if (args.replaceSecret && args.replaceSecret !== args.newSecret) {
      db.prepare("DELETE FROM shim_instances WHERE session_key = ?").run(sessionKeyOfSecret(args.replaceSecret));
    }
    db.prepare(
      `INSERT INTO shim_instances (session_key, thread_id, label, active_seq, last_handled_seq, updated_ms)
       VALUES (?, ?, ?, 0, 0, ?)
       ON CONFLICT(session_key) DO UPDATE SET
         thread_id = excluded.thread_id,
         label = excluded.label,
         updated_ms = excluded.updated_ms`,
    ).run(sessionKeyOfSecret(args.newSecret), args.threadId, args.label, nowMs);
    return {
      ok: true,
      canonicalDir: dir,
      enabledEpoch: entry.enabledEpoch ?? 0,
      install: entry.install,
    };
  });
}

export function deleteShimSession(dataDir: string, secret: string): void {
  if (!dataDir || !secret) return;
  try {
    withSqliteTransaction(dataDir, (_dir, db) => {
      ensureShimInstancesTable(db);
      db.prepare("DELETE FROM shim_instances WHERE session_key = ?").run(sessionKeyOfSecret(secret));
    });
  } catch {
    // Best-effort cleanup on probe/session release.
  }
}

export function claimShimInstanceFailure(
  dataDir: string,
  sessionKey: string,
  instanceSeq: number,
): "claimed" | "stale-or-duplicate" {
  return withSqliteTransaction(dataDir, (_dir, db) => {
    ensureShimInstancesTable(db);
    const row = db
      .prepare("SELECT active_seq, last_handled_seq FROM shim_instances WHERE session_key = ?")
      .get(sessionKey) as { active_seq: number; last_handled_seq: number } | undefined;
    if (
      row === undefined ||
      instanceSeq !== row.active_seq ||
      instanceSeq <= row.last_handled_seq
    ) {
      return "stale-or-duplicate";
    }
    db.prepare("UPDATE shim_instances SET last_handled_seq = ?, updated_ms = ? WHERE session_key = ?")
      .run(instanceSeq, Date.now(), sessionKey);
    return "claimed";
  });
}

/** Apply an install patch under the same lock as bridge and admin writers. */
export function updateAccountInstall(
  dataDir: string, label: string, install: string | null, options: {
    requireNew?: boolean;
    repairMissing?: boolean;
    expectedInstall?: string | null;
    requireExisting?: boolean;
    publish?: () => void;
    skipMissingDefault?: boolean;
  } = {},
): void {
  requireArgument(validAccountLabel(label), "Invalid account label");
  withAccountsLock(dataDir, (dir) => {
    if (isPoolSatellite(dir)) {
      throw new PoolStateError("READ_ONLY", "This host is a pool satellite", undefined, "satellite");
    }
    const raw = readSharedState(dir);
    const previous = raw.accounts[label];
    requireArgument(!options.requireNew || (!previous && !hasHome(dir, label)), "Account label is already taken");
    requireArgument(!options.requireExisting || previous || hasHome(dir, label), "Account label is missing");
    if (options.repairMissing && previous) {
      throw new PoolStateError("STALE_REVISION", "The account install changed");
    }
    if (options.expectedInstall !== undefined && (previous?.install ?? null) !== options.expectedInstall) {
      throw new PoolStateError("STALE_REVISION", "The account install changed");
    }
    const installChanged = (previous?.install ?? null) !== install || previous === undefined;
    if (raw.schemaVersion !== 2) {
      if (!options.skipMissingDefault || install !== null || previous) {
        const entry = previous ?? (raw.accounts[label] = emptyEntry());
        if (install === null) delete entry.install;
        else entry.install = install;
        writePoolJson(join(dir, SHARED_STATE_FILE), raw);
      }
      if (installChanged) invalidateUsageCacheLocked(dir, [label]);
      options.publish?.();
      return;
    }
    const current = readState(dir, raw);
    let entry = current.state.accounts[label];
    if (!entry) {
      entry = entryFor(emptyEntry(), Object.keys(current.state.accounts).length + 1, hasHome(dir, label));
      current.state.accounts[label] = entry;
      if (entry.inventoryPresent) {
        current.inventoryChanged = true;
        const labels = visibleLabels(current.state);
        orderBy(current.state, [...labels, ...ordered(current.state).filter((key) => !current.state.accounts[key].inventoryPresent)]);
      }
    }
    if (install === null) delete entry.install;
    else entry.install = install;
    commitShared(dir, current, false);
    if (installChanged) invalidateUsageCacheLocked(dir, [label]);
    if (options.publish) {
      options.publish();
      const published = readState(dir);
      if (published.inventoryChanged) commitShared(dir, published, false);
    }
  });
}
