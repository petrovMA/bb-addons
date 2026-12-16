import { join } from "node:path";
import {
  ACCOUNT_MODELS_TTL_MS,
  AGENT_QUOTA_HEAD_KINDS,
  AGENT_QUOTA_HEAD_WINDOWS,
  accountModelState,
  listAccounts,
  modelFamilyOf,
  quotaGroupOf,
  type AccountHome,
  type AccountLedgerEntry,
  type AccountModelCatalog,
  type AccountModelState,
  type QuotaGroup,
} from "./accounts.ts";
import { installAvailable } from "./installs.ts";
import {
  ACCOUNTS_ROUTING_FILE,
  ACCOUNTS_USAGE_FILE,
  canonicalDataDir,
  isUsageBindingValid,
  readPoolJson,
  readUsageMetaBindings,
  validAccountLabel,
  withAccountsLock,
  writePoolJson,
} from "./pool-files.ts";
import {
  DEFAULT_ACCOUNT_TIER,
  readLockedRoutingView,
  validTier,
  type AccountV2,
  type AccountsStateV2,
  type PoolConfig,
  type Selection,
} from "./pool-state.ts";

export const QUOTA_WINDOW_FRESH_MS = 15 * 60_000;
const MINUTE_MS = 60_000;
const SPREAD_LOOKBACK_MINUTES = 60;

export interface RoutingWindow {
  bucketId: string;
  durationMs: number | null;
  utilization: number | null;
  resetAtMs: number | null;
  exhausted: boolean;
  observedAtMs: number;
}

export interface UsageRecord {
  lastAttemptAtMs: number;
  lastSuccessAtMs: number | null;
  lastResult: "success" | "partial" | "error";
  failureCount: number;
  errorCode: "TIMEOUT" | "PROBE_FAILED" | "INVALID_USAGE" | null;
  groups: Partial<Record<QuotaGroup, RoutingWindow[]>>;
}

export interface AccountsUsageFile {
  schemaVersion: 1;
  accounts: Record<string, UsageRecord>;
}

export interface RoutingActivity {
  lastUsedMs: number;
  minuteCounts: Record<string, number>;
}

export interface AccountsRoutingState {
  schemaVersion: 1;
  active: Partial<Record<QuotaGroup, string>>;
  activity: Record<string, Partial<Record<QuotaGroup, RoutingActivity>>>;
}

// ---------------------------------------------------------------------------
// Group & effective failure group (§3.1)
// ---------------------------------------------------------------------------

export function quotaGroupOfModel(
  model: string | null | undefined,
  defaultModel?: string | null,
): QuotaGroup {
  if (typeof model === "string" && model.length > 0 && model !== "acp-default") {
    return quotaGroupOf(modelFamilyOf(model));
  }
  if (typeof defaultModel === "string" && defaultModel.length > 0 && defaultModel !== "acp-default") {
    return quotaGroupOf(modelFamilyOf(defaultModel));
  }
  return "gemini";
}

function headerScopePatternSource(): string {
  const windowSrc = AGENT_QUOTA_HEAD_WINDOWS.map((w) =>
    w.replace(/#/g, "\\d+").replace(/ /g, "\\s+"),
  ).join("|");
  const kindSrc = AGENT_QUOTA_HEAD_KINDS.map((k) => k.replace(/ /g, "\\s+")).join("|");
  return (
    `^(?:(?:ACP|RPC|session\\/prompt)\\s*(?:error|failed)?[:\\s-]*)?` +
    `(?:429[:\\s-]*)?⚠?\\uFE0F?\\s*` +
    `(?:${windowSrc})(individual|third-party)\\s+(?:${kindSrc})\\b`
  );
}

const HEADER_SCOPE_RE = new RegExp(headerScopePatternSource(), "iu");

function extractHeaderQuotaScope(errorText: string): QuotaGroup | null {
  const scopes = new Set<QuotaGroup>();
  for (const rawLine of errorText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = HEADER_SCOPE_RE.exec(line);
    if (match === null) continue;
    const scope = match[1].toLowerCase();
    if (scope === "third-party") scopes.add("3p");
    else if (scope === "individual") scopes.add("gemini");
  }
  if (scopes.size !== 1) return null;
  return scopes.values().next().value ?? null;
}

export function effectiveFailureGroup(opts: {
  structuredGroup?: unknown;
  errorText?: string | null;
  attemptGroup?: QuotaGroup | null;
  defaultGroup?: QuotaGroup;
}): QuotaGroup {
  if (opts.structuredGroup === "gemini" || opts.structuredGroup === "3p") {
    return opts.structuredGroup;
  }
  if (typeof opts.errorText === "string" && opts.errorText.length > 0) {
    const headerGroup = extractHeaderQuotaScope(opts.errorText);
    if (headerGroup !== null) {
      return headerGroup;
    }
  }
  return opts.attemptGroup ?? opts.defaultGroup ?? "gemini";
}

// ---------------------------------------------------------------------------
// Cooldown & usage freshness (§2.2, §3.2)
// ---------------------------------------------------------------------------

export function effectiveGroupCooldownUntilMs(
  entry: AccountLedgerEntry | undefined,
  group: QuotaGroup,
): number {
  if (entry === undefined) return 0;
  return Math.max(
    entry.wholeAccountCooldownUntilMs ?? 0,
    entry.parkedUntilMs ?? 0,
    entry.quotaCooldowns?.[group] ?? 0,
  );
}

export function effectiveGroupsCooldownUntilMs(
  entry: AccountLedgerEntry | undefined,
  groups: readonly QuotaGroup[],
): number {
  if (entry === undefined || groups.length === 0) return 0;
  let max = Math.max(entry.wholeAccountCooldownUntilMs ?? 0, entry.parkedUntilMs ?? 0);
  for (const g of groups) {
    max = Math.max(max, entry.quotaCooldowns?.[g] ?? 0);
  }
  return max;
}

export function isRoutingWindowFresh(w: RoutingWindow, nowMs: number): boolean {
  if (typeof w.observedAtMs !== "number" || !Number.isFinite(w.observedAtMs)) {
    return false;
  }
  if (nowMs - w.observedAtMs > QUOTA_WINDOW_FRESH_MS) {
    return false;
  }
  if (w.resetAtMs !== null) {
    if (typeof w.resetAtMs !== "number" || !Number.isFinite(w.resetAtMs) || nowMs >= w.resetAtMs) {
      return false;
    }
  }
  return true;
}

export type QuotaLayer = 0 | 1 | 2; // 0 = below threshold, 1 = unknown, 2 = at/above threshold

export function quotaLayerOf(
  record: UsageRecord | undefined,
  group: QuotaGroup,
  switchThreshold: number,
  nowMs: number,
): QuotaLayer {
  const windows = record?.groups?.[group];
  if (!Array.isArray(windows) || windows.length === 0) {
    return 1;
  }
  let hasFreshThresholdHit = false;
  for (const w of windows) {
    if (!isRoutingWindowFresh(w, nowMs)) continue;
    if (w.exhausted === true) {
      hasFreshThresholdHit = true;
      break;
    }
    if (typeof w.utilization === "number" && Number.isFinite(w.utilization) && w.utilization >= switchThreshold) {
      hasFreshThresholdHit = true;
      break;
    }
  }
  if (hasFreshThresholdHit) {
    return 2;
  }
  const allFreshAndMeasured = windows.every(
    (w) =>
      isRoutingWindowFresh(w, nowMs) &&
      typeof w.utilization === "number" &&
      Number.isFinite(w.utilization),
  );
  return allFreshAndMeasured ? 0 : 1;
}

export function spreadRateOf(
  record: UsageRecord | undefined,
  group: QuotaGroup,
  nowMs: number,
): number | null {
  const windows = record?.groups?.[group];
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const eligible = windows.filter(
    (w) =>
      isRoutingWindowFresh(w, nowMs) &&
      typeof w.utilization === "number" &&
      Number.isFinite(w.utilization) &&
      typeof w.durationMs === "number" &&
      Number.isFinite(w.durationMs) &&
      w.durationMs > 0 &&
      typeof w.resetAtMs === "number" &&
      Number.isFinite(w.resetAtMs) &&
      w.resetAtMs > nowMs,
  );
  if (eligible.length === 0) return null;
  const maxDur = Math.max(...eligible.map((w) => w.durationMs as number));
  let minRate = Number.POSITIVE_INFINITY;
  for (const w of eligible) {
    if (w.durationMs !== maxDur) continue;
    const hoursLeft = Math.max(1, ((w.resetAtMs as number) - nowMs) / 3_600_000);
    const rate = (1 - (w.utilization as number)) / hoursLeft;
    if (rate < minRate) minRate = rate;
  }
  return Number.isFinite(minRate) ? minRate : null;
}

export function expiringResetOf(
  record: UsageRecord | undefined,
  group: QuotaGroup,
  nowMs: number,
): number | null {
  const windows = record?.groups?.[group];
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const eligible = windows.filter(
    (w) =>
      isRoutingWindowFresh(w, nowMs) &&
      typeof w.utilization === "number" &&
      Number.isFinite(w.utilization) &&
      typeof w.durationMs === "number" &&
      Number.isFinite(w.durationMs) &&
      w.durationMs > 0 &&
      typeof w.resetAtMs === "number" &&
      Number.isFinite(w.resetAtMs),
  );
  if (eligible.length === 0) return null;
  const maxDur = Math.max(...eligible.map((w) => w.durationMs as number));
  let minReset = Number.POSITIVE_INFINITY;
  for (const w of eligible) {
    if (w.durationMs !== maxDur) continue;
    if ((w.resetAtMs as number) < minReset) minReset = w.resetAtMs as number;
  }
  return Number.isFinite(minReset) ? minReset : null;
}

// ---------------------------------------------------------------------------
// Usage & routing persistence (accounts-usage.json, accounts-routing.json)
// ---------------------------------------------------------------------------

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeWindow(raw: unknown): RoutingWindow | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.bucketId !== "string" || raw.bucketId.length === 0) return null;
  if (typeof raw.observedAtMs !== "number" || !Number.isFinite(raw.observedAtMs)) return null;
  const durationMs =
    raw.durationMs === null
      ? null
      : typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs > 0
        ? raw.durationMs
        : null;
  const utilization =
    raw.utilization === null
      ? null
      : typeof raw.utilization === "number" && Number.isFinite(raw.utilization)
        ? raw.utilization
        : null;
  const resetAtMs =
    raw.resetAtMs === null
      ? null
      : typeof raw.resetAtMs === "number" && Number.isFinite(raw.resetAtMs)
        ? raw.resetAtMs
        : null;
  return {
    bucketId: raw.bucketId,
    durationMs,
    utilization,
    resetAtMs,
    exhausted: raw.exhausted === true,
    observedAtMs: raw.observedAtMs,
  };
}

export function readAccountsUsage(dataDir: string): AccountsUsageFile {
  const empty: AccountsUsageFile = { schemaVersion: 1, accounts: Object.create(null) };
  if (!dataDir) return empty;
  let parsed: unknown;
  try {
    parsed = readPoolJson(join(dataDir, ACCOUNTS_USAGE_FILE));
  } catch {
    return empty;
  }
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !isPlainRecord(parsed.accounts)) {
    return empty;
  }
  const accounts: Record<string, UsageRecord> = Object.create(null);
  for (const [label, rawRec] of Object.entries(parsed.accounts)) {
    if (!validAccountLabel(label) || !isPlainRecord(rawRec)) continue;
    const rawGroups = isPlainRecord(rawRec.groups) ? rawRec.groups : {};
    const groups: Partial<Record<QuotaGroup, RoutingWindow[]>> = {};
    for (const g of ["gemini", "3p"] as const) {
      if (Array.isArray(rawGroups[g])) {
        const wins = (rawGroups[g] as unknown[])
          .map(normalizeWindow)
          .filter((w): w is RoutingWindow => w !== null);
        if (wins.length > 0) groups[g] = wins;
      }
    }
    accounts[label] = {
      lastAttemptAtMs: typeof rawRec.lastAttemptAtMs === "number" ? rawRec.lastAttemptAtMs : 0,
      lastSuccessAtMs: typeof rawRec.lastSuccessAtMs === "number" ? rawRec.lastSuccessAtMs : null,
      lastResult:
        rawRec.lastResult === "success" || rawRec.lastResult === "partial" || rawRec.lastResult === "error"
          ? rawRec.lastResult
          : "error",
      failureCount: typeof rawRec.failureCount === "number" ? rawRec.failureCount : 0,
      errorCode:
        rawRec.errorCode === "TIMEOUT" ||
        rawRec.errorCode === "PROBE_FAILED" ||
        rawRec.errorCode === "INVALID_USAGE"
          ? rawRec.errorCode
          : null,
      groups,
    };
  }
  return { schemaVersion: 1, accounts };
}

export function readValidAccountsUsage(
  dataDir: string,
  stateAccounts: Record<string, AccountV2>,
): AccountsUsageFile {
  const usage = readAccountsUsage(dataDir);
  const bindings = readUsageMetaBindings(dataDir);
  const accounts: Record<string, UsageRecord> = Object.create(null);
  for (const [label, rec] of Object.entries(usage.accounts)) {
    const entry = Object.hasOwn(stateAccounts, label) ? stateAccounts[label] : undefined;
    if (!entry || !entry.inventoryPresent) continue;
    if (!isUsageBindingValid(dataDir, label, entry.install, bindings)) continue;
    accounts[label] = rec;
  }
  return { schemaVersion: 1, accounts };
}

export function pruneMinuteCounts(
  counts: Record<string, number> | undefined,
  nowMs: number,
): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  if (!isPlainRecord(counts)) return out;
  const curBucket = Math.floor(nowMs / MINUTE_MS);
  const minBucket = curBucket - (SPREAD_LOOKBACK_MINUTES - 1);
  for (const [key, val] of Object.entries(counts)) {
    if (!/^(?:0|[1-9]\d*)$/u.test(key)) continue;
    const bucket = Number(key);
    if (!Number.isSafeInteger(bucket) || bucket < minBucket || bucket > curBucket) continue;
    if (typeof val === "number" && Number.isSafeInteger(val) && val > 0) {
      out[key] = val;
    }
  }
  return out;
}

export function countRecentTurns(
  activity: RoutingActivity | undefined,
  nowMs: number,
  reservedCount = 0,
): number {
  const pruned = pruneMinuteCounts(activity?.minuteCounts, nowMs);
  let total = Math.max(0, reservedCount);
  for (const val of Object.values(pruned)) {
    total += val;
  }
  return total;
}

export function readAccountsRouting(dataDir: string, nowMs = Date.now()): AccountsRoutingState {
  const empty: AccountsRoutingState = {
    schemaVersion: 1,
    active: {},
    activity: Object.create(null),
  };
  if (!dataDir) return empty;
  let parsed: unknown;
  try {
    parsed = readPoolJson(join(dataDir, ACCOUNTS_ROUTING_FILE));
  } catch {
    return empty;
  }
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1) {
    return empty;
  }
  const active: Partial<Record<QuotaGroup, string>> = {};
  if (isPlainRecord(parsed.active)) {
    for (const g of ["gemini", "3p"] as const) {
      if (validAccountLabel(parsed.active[g])) {
        active[g] = parsed.active[g];
      }
    }
  }
  const activity: Record<string, Partial<Record<QuotaGroup, RoutingActivity>>> = Object.create(null);
  if (isPlainRecord(parsed.activity)) {
    for (const [label, rawGroups] of Object.entries(parsed.activity)) {
      if (!validAccountLabel(label) || !isPlainRecord(rawGroups)) continue;
      const rec: Partial<Record<QuotaGroup, RoutingActivity>> = {};
      for (const g of ["gemini", "3p"] as const) {
        const rawAct = rawGroups[g];
        if (!isPlainRecord(rawAct)) continue;
        rec[g] = {
          lastUsedMs:
            typeof rawAct.lastUsedMs === "number" && Number.isSafeInteger(rawAct.lastUsedMs) && rawAct.lastUsedMs >= 0
              ? rawAct.lastUsedMs
              : 0,
          minuteCounts: pruneMinuteCounts(rawAct.minuteCounts as Record<string, number> | undefined, nowMs),
        };
      }
      activity[label] = rec;
    }
  }
  return { schemaVersion: 1, active, activity };
}

function writeAccountsRoutingLocked(canonicalDir: string, routing: AccountsRoutingState, nowMs: number): void {
  const prunedActivity: AccountsRoutingState["activity"] = {};
  for (const [label, groups] of Object.entries(routing.activity)) {
    if (!validAccountLabel(label)) continue;
    const gOut: Partial<Record<QuotaGroup, RoutingActivity>> = {};
    for (const g of ["gemini", "3p"] as const) {
      const act = groups[g];
      if (!act) continue;
      gOut[g] = {
        lastUsedMs: act.lastUsedMs,
        minuteCounts: pruneMinuteCounts(act.minuteCounts, nowMs),
      };
    }
    if (Object.keys(gOut).length > 0) {
      prunedActivity[label] = gOut;
    }
  }
  writePoolJson(join(canonicalDir, ACCOUNTS_ROUTING_FILE), {
    schemaVersion: 1,
    active: routing.active,
    activity: prunedActivity,
  });
}

/** Called inside an existing pool lock when a turn actually crosses the send boundary. */
export function recordRoutingDispatchLocked(
  canonicalDir: string,
  label: string,
  group: QuotaGroup,
  nowMs = Date.now(),
): void {
  if (!canonicalDir || !validAccountLabel(label)) return;
  const routing = readAccountsRouting(canonicalDir, nowMs);
  const rec = (routing.activity[label] ??= {});
  const cur = (rec[group] ??= { lastUsedMs: 0, minuteCounts: Object.create(null) });
  cur.lastUsedMs = Math.max(cur.lastUsedMs, Math.trunc(nowMs));
  const bucket = String(Math.floor(nowMs / MINUTE_MS));
  cur.minuteCounts[bucket] = (cur.minuteCounts[bucket] ?? 0) + 1;
  writeAccountsRoutingLocked(canonicalDir, routing, nowMs);
}

/** Update the stay/routing cursor under lock after successful session init or owner replacement. */
export function updateRoutingCursor(
  dataDir: string,
  label: string,
  group: QuotaGroup,
): void {
  if (!dataDir || !validAccountLabel(label)) return;
  try {
    withAccountsLock(dataDir, (dir) => {
      const nowMs = Date.now();
      const routing = readAccountsRouting(dir, nowMs);
      if (routing.active[group] === label) return;
      routing.active[group] = label;
      writeAccountsRoutingLocked(dir, routing, nowMs);
    });
  } catch {
    // Best-effort cursor update.
  }
}

// In-memory temporary reservations for parallel thread/start with embedded first turn.
const inFlightTurnReservations = new Map<string, number>();

function reservationKey(canonicalDir: string, label: string, group: QuotaGroup): string {
  return `${canonicalDir}\0${label}\0${group}`;
}

export function reserveFirstTurn(
  dataDir: string,
  label: string,
  group: QuotaGroup,
): () => void {
  if (!dataDir || !validAccountLabel(label)) return () => {};
  let dir = dataDir;
  try {
    dir = canonicalDataDir(dataDir);
  } catch {}
  const key = reservationKey(dir, label, group);
  inFlightTurnReservations.set(key, (inFlightTurnReservations.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const prev = inFlightTurnReservations.get(key) ?? 0;
    if (prev <= 1) inFlightTurnReservations.delete(key);
    else inFlightTurnReservations.set(key, prev - 1);
  };
}

function getReservedTurnCount(canonicalDir: string, label: string, group: QuotaGroup): number {
  return inFlightTurnReservations.get(reservationKey(canonicalDir, label, group)) ?? 0;
}

// ---------------------------------------------------------------------------
// Selection algorithm (§5)
// ---------------------------------------------------------------------------

export interface RoutingCandidate {
  label: string;
  order: number;
  /** Tier (`priority`, §3.1): higher first; lower tiers are reserve. */
  tier: number;
  entry: AccountV2;
  home: AccountHome;
  modelState: AccountModelState;
  effectiveCooldownMs: number;
  quotaLayer: QuotaLayer;
}

export interface RoutingWaitCandidate {
  label: string;
  untilMs: number;
  order: number;
  enabledEpoch: number;
  install: string | undefined;
}

export interface PoolSelectionResult {
  picked: (RoutingCandidate & { enabledEpoch: number; install: string | undefined }) | null;
  chosenLayer: RoutingCandidate[];
  /** §5 п. 1: nearest opening within the highest present tier (the old pickAccount fallback). */
  waitCandidate: RoutingWaitCandidate | null;
  /** Nearest opening across every eligible candidate of the pool, regardless of tier (§4.1). */
  nearestUntilMs: number | null;
  group: QuotaGroup;
  config: PoolConfig;
  hasAnyEnabled: boolean;
  allEnabledParked: boolean;
  hasCompatibleModel: boolean;
}

function compareBinaryLabel(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function tieBreakCompare(a: RoutingCandidate, b: RoutingCandidate): number {
  return a.order - b.order || compareBinaryLabel(a.label, b.label);
}

/** Tier of a v2 entry; anything but a safe integer >= 1 reads as the default tier. */
export function accountTierOf(entry: { priority?: unknown } | undefined): number {
  return validTier(entry?.priority) ? entry.priority : DEFAULT_ACCOUNT_TIER;
}

function highestTier<T extends { tier: number }>(items: readonly T[]): T[] {
  if (items.length === 0) return [];
  const top = Math.max(...items.map((c) => c.tier));
  return items.filter((c) => c.tier === top);
}

export function selectFromLayer(args: {
  layer: RoutingCandidate[];
  strategy: Selection;
  group: QuotaGroup;
  allAccounts: Record<string, AccountV2>;
  routing: AccountsRoutingState;
  usage: AccountsUsageFile;
  nowMs: number;
  canonicalDir?: string;
}): RoutingCandidate | null {
  const { layer, strategy, group, allAccounts, routing, usage, nowMs, canonicalDir = "" } = args;
  if (layer.length === 0) return null;
  const sorted = [...layer];

  switch (strategy) {
    case "lru": {
      // The account-wide lastUsedMs, as in the old pickAccount (§5, `lru`).
      sorted.sort((a, b) => a.entry.lastUsedMs - b.entry.lastUsedMs || tieBreakCompare(a, b));
      return sorted[0];
    }
    case "first": {
      sorted.sort(tieBreakCompare);
      return sorted[0];
    }
    case "stay": {
      const cursor = routing.active[group];
      if (cursor !== undefined) {
        const hit = sorted.find((c) => c.label === cursor);
        if (hit !== undefined) return hit;
        if (Object.hasOwn(allAccounts, cursor)) {
          const cursorOrder = allAccounts[cursor].order;
          sorted.sort(
            (a, b) =>
              (a.order > cursorOrder ? 0 : 1) - (b.order > cursorOrder ? 0 : 1) ||
              tieBreakCompare(a, b),
          );
          return sorted[0];
        }
      }
      sorted.sort(tieBreakCompare);
      return sorted[0];
    }
    case "spread": {
      sorted.sort((a, b) => {
        const aCount = countRecentTurns(
          routing.activity[a.label]?.[group],
          nowMs,
          canonicalDir ? getReservedTurnCount(canonicalDir, a.label, group) : 0,
        );
        const bCount = countRecentTurns(
          routing.activity[b.label]?.[group],
          nowMs,
          canonicalDir ? getReservedTurnCount(canonicalDir, b.label, group) : 0,
        );
        if (aCount !== bCount) return aCount - bCount;

        const aRate = spreadRateOf(usage.accounts[a.label], group, nowMs);
        const bRate = spreadRateOf(usage.accounts[b.label], group, nowMs);
        if (aRate !== null || bRate !== null) {
          if (aRate === null) return 1;
          if (bRate === null) return -1;
          if (aRate !== bRate) return bRate - aRate;
        }

        const aLast = routing.activity[a.label]?.[group]?.lastUsedMs ?? 0;
        const bLast = routing.activity[b.label]?.[group]?.lastUsedMs ?? 0;
        if (aLast !== bLast) return aLast - bLast;

        return tieBreakCompare(a, b);
      });
      return sorted[0];
    }
    case "expiring-first": {
      sorted.sort((a, b) => {
        const aReset = expiringResetOf(usage.accounts[a.label], group, nowMs);
        const bReset = expiringResetOf(usage.accounts[b.label], group, nowMs);
        if (aReset !== null || bReset !== null) {
          if (aReset === null) return 1;
          if (bReset === null) return -1;
          if (aReset !== bReset) return aReset - bReset;
        }
        return tieBreakCompare(a, b);
      });
      return sorted[0];
    }
  }
}

export function selectFromPoolSnapshot(args: {
  state: AccountsStateV2;
  mergedAccounts: Record<string, AccountV2>;
  homes: AccountHome[];
  locallyAvailable: (label: string) => boolean;
  usage: AccountsUsageFile;
  routing: AccountsRoutingState;
  nowMs?: number;
  excludeLabel?: string | null;
  attemptedLabels?: ReadonlySet<string>;
  family?: string | null;
  defaultModel?: string | null;
  models?: AccountModelCatalog;
  freshModelOnly?: boolean;
  groupOverride?: QuotaGroup;
  requiredGroups?: readonly QuotaGroup[];
  canonicalDir?: string;
}): PoolSelectionResult {
  const nowMs = args.nowMs ?? Date.now();
  const family = args.family ?? null;
  const group = args.groupOverride ?? quotaGroupOfModel(family, args.defaultModel);
  const checkGroups: readonly QuotaGroup[] =
    args.requiredGroups && args.requiredGroups.length > 0 ? args.requiredGroups : [group];
  const models = args.models ?? {};
  const homeByLabel = new Map(args.homes.map((h) => [h.label, h]));

  const enabledInPool = Object.entries(args.mergedAccounts).filter(([label]) => {
    const sharedEntry = args.state.accounts[label];
    return (
      sharedEntry?.enabled === true &&
      sharedEntry.inventoryPresent === true &&
      homeByLabel.has(label)
    );
  });
  const hasAnyEnabled = enabledInPool.length > 0;
  const enabledVisible = enabledInPool
    .filter(([label]) => args.locallyAvailable(label))
    .map(([label, entry]) => ({ label, entry }));

  const unparked = enabledVisible.filter(({ entry }) => entry.parkedReason === undefined);
  const allEnabledParked =
    hasAnyEnabled &&
    enabledInPool.every(([, entry]) => entry.parkedReason !== undefined);

  let hasCompatibleModel = false;
  const candidates: RoutingCandidate[] = [];
  for (const { label, entry } of unparked) {
    const home = homeByLabel.get(label)!;
    const record = Object.hasOwn(models, label) ? models[label] : undefined;
    const modelState: AccountModelState =
      family === null ? "supports" : accountModelState(record, family, nowMs);
    if (modelState === "unsupported") continue;
    if (
      args.freshModelOnly === true &&
      family !== null &&
      (record === undefined ||
        nowMs - record.atMs > ACCOUNT_MODELS_TTL_MS ||
        modelState !== "supports")
    ) {
      continue;
    }
    hasCompatibleModel = true;
    if (label === args.excludeLabel) continue;
    if (args.attemptedLabels?.has(label)) continue;

    const effectiveCooldownMs = effectiveGroupsCooldownUntilMs(entry, checkGroups);
    const quotaLayer = quotaLayerOf(
      args.usage.accounts[label],
      group,
      args.state.pool.switchThreshold,
      nowMs,
    );
    candidates.push({
      label,
      order: args.state.accounts[label].order,
      tier: accountTierOf(args.state.accounts[label]),
      entry,
      home,
      modelState,
      effectiveCooldownMs,
      quotaLayer,
    });
  }

  const free = candidates.filter((c) => c.effectiveCooldownMs <= nowMs);
  let waitCandidate: RoutingWaitCandidate | null = null;
  let nearestUntilMs: number | null = null;
  if (free.length === 0) {
    if (candidates.length > 0) {
      nearestUntilMs = Math.min(...candidates.map((c) => c.effectiveCooldownMs));
      // §5 п. 1: the wait candidate stays inside the highest present tier.
      const coolingSorted = highestTier(candidates).sort(
        (a, b) =>
          a.effectiveCooldownMs - b.effectiveCooldownMs ||
          a.entry.lastUsedMs - b.entry.lastUsedMs ||
          tieBreakCompare(a, b),
      );
      const best = coolingSorted[0];
      waitCandidate = {
        label: best.label,
        untilMs: best.effectiveCooldownMs,
        order: best.order,
        enabledEpoch: args.state.accounts[best.label].enabledEpoch ?? 0,
        install: args.state.accounts[best.label].install,
      };
    }
    return {
      picked: null,
      chosenLayer: [],
      waitCandidate,
      nearestUntilMs,
      group,
      config: args.state.pool,
      hasAnyEnabled,
      allEnabledParked,
      hasCompatibleModel,
    };
  }

  // Step 2: model suitability layer BEFORE quota layers (ADR-0030)
  let modelLayer = free;
  if (family !== null) {
    const supporters = free.filter((c) => c.modelState === "supports");
    if (supporters.length > 0) modelLayer = supporters;
  }

  // Step 3: the highest tier among free candidates of the model layer. Lower
  // tiers are reserve for every strategy; the threshold never leaves this tier.
  const tierLayer = highestTier(modelLayer);

  // Step 4: first non-empty quota threshold layer (below < unknown < at/above)
  let chosenLayer: RoutingCandidate[] = [];
  for (const layer of [0, 1, 2] as const) {
    const bucket = tierLayer.filter((c) => c.quotaLayer === layer);
    if (bucket.length > 0) {
      chosenLayer = bucket;
      break;
    }
  }

  const chosen = selectFromLayer({
    layer: chosenLayer,
    strategy: args.state.pool.accountSelection,
    group,
    allAccounts: args.state.accounts,
    routing: args.routing,
    usage: args.usage,
    nowMs,
    canonicalDir: args.canonicalDir,
  });

  return {
    picked: chosen
      ? {
          ...chosen,
          enabledEpoch: args.state.accounts[chosen.label].enabledEpoch ?? 0,
          install: args.state.accounts[chosen.label].install,
        }
      : null,
    chosenLayer,
    waitCandidate,
    nearestUntilMs,
    group,
    config: args.state.pool,
    hasAnyEnabled,
    allEnabledParked,
    hasCompatibleModel,
  };
}

/** Full transactional read + unified selection on `dataDir`. */
export function pickPoolAccount(
  dataDir: string,
  options: {
    excludeLabel?: string | null;
    attemptedLabels?: ReadonlySet<string>;
    family?: string | null;
    defaultModel?: string | null;
    models?: AccountModelCatalog;
    freshModelOnly?: boolean;
    groupOverride?: QuotaGroup;
    requiredGroups?: readonly QuotaGroup[];
    nowMs?: number;
  } = {},
): PoolSelectionResult {
  const nowMs = options.nowMs ?? Date.now();
  return withAccountsLock(dataDir, (dir) => {
    const { state, accounts, localHomes } = readLockedRoutingView(dir);
    const homes = listAccounts(dir);
    const usage = readValidAccountsUsage(dir, state.accounts);
    const routing = readAccountsRouting(dir, nowMs);
    return selectFromPoolSnapshot({
      state,
      mergedAccounts: accounts,
      homes,
      locallyAvailable: (label) =>
        localHomes.has(label) && installAvailable(dir, accounts[label]?.install),
      usage,
      routing,
      nowMs,
      excludeLabel: options.excludeLabel,
      attemptedLabels: options.attemptedLabels,
      family: options.family,
      defaultModel: options.defaultModel,
      models: options.models,
      freshModelOnly: options.freshModelOnly,
      groupOverride: options.groupOverride,
      requiredGroups: options.requiredGroups,
      canonicalDir: dir,
    });
  });
}

/** Forecast `activeGroups` for RPC/UI (§6.1). */
export function computeActiveGroups(args: {
  state: AccountsStateV2;
  mergedAccounts: Record<string, AccountV2>;
  homes: AccountHome[];
  locallyAvailable: (label: string) => boolean;
  usage: AccountsUsageFile;
  routing: AccountsRoutingState;
  nowMs?: number;
  canonicalDir?: string;
}): Map<string, QuotaGroup[]> {
  const result = new Map<string, QuotaGroup[]>();
  const nowMs = args.nowMs ?? Date.now();
  for (const group of ["gemini", "3p"] as const) {
    const sel = selectFromPoolSnapshot({
      ...args,
      nowMs,
      family: null,
      groupOverride: group,
    });
    if (sel.picked === null) continue;
    const labelsToMark =
      args.state.pool.accountSelection === "spread"
        ? sel.chosenLayer.map((c) => c.label)
        : [sel.picked.label];
    for (const label of labelsToMark) {
      let arr = result.get(label);
      if (!arr) result.set(label, (arr = []));
      arr.push(group);
    }
  }
  return result;
}
