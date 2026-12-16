/**
 * The account pool: per-account agy homes, so every Google account runs as
 * its own native Antigravity CLI install — its own token, its own
 * installation id, optionally its own egress IP — with no shared state for
 * parallel threads to race on. agy rewrites its token file on refresh, which
 * is exactly why the pool is a directory of homes and not one swapped file.
 *
 * Layout under the plugin data dir:
 *
 *   accounts/<label>/.gemini/antigravity-cli/antigravity-oauth-token   the credential
 *   accounts/<label>/proxy                                             optional: one proxy URL line
 *
 * Selection is sticky per session (a conversation belongs to the account
 * that created it) with cooldowns on quota failures; the ledger survives
 * bridge restarts in accounts-state.json.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ACCOUNTS_OVERLAY_FILE, CONVERSATIONS_STATE_FILE, SHARED_STATE_FILE,
  PoolStateError, isPoolSatellite, validAccountLabel, withAccountsLock, writePoolJson,
} from "./pool-files.ts";
import {
  adoptVersionedLedger, foldLegacyShadow, importLegacyMarksLocked, isVersionedLedger, loadVersionedLedger, projectCooldown,
  readSharedState, saveVersionedLedger,
} from "./pool-state.ts";
import type { CooldownWindowEvidence, OverlayEntry, RuntimeField } from "./pool-state.ts";

export type QuotaGroup = "gemini" | "3p";

/**
 * Antigravity `/usage` partitions limits into two independent bucket groups:
 * - `"3p"`: Claude and GPT models (`claude-*`, `gpt-*`)
 * - `"gemini"`: native Gemini & Orchestrator models (everything else)
 */
export function quotaGroupOf(
  modelFamily: string | null | undefined,
): QuotaGroup {
  if (
    modelFamily !== undefined &&
    modelFamily !== null &&
    /^(?:claude|gpt)-/iu.test(modelFamily)
  ) {
    return "3p";
  }
  return "gemini";
}

export interface UsageWindowObservation {
  bucketId: string;
  durationMs: number | null;
  utilization: number | null;
  resetAtMs: number | null;
  exhausted: boolean;
  observedAtMs: number;
}

export interface UsageGroupObservation {
  state: "usable" | "exhausted" | "partial";
  windows: UsageWindowObservation[];
  exhaustedUntilMs: number | null;
  confirmedBucketIds: string[];
  hasIncompleteRows: boolean;
}

export interface AgyUsageQuotaSnapshot {
  /** 0 when all observed Gemini buckets have remaining_fraction > 0; otherwise reset epoch ms (> nowMs). */
  geminiResetAtMs: number;
  /** 0 when all observed 3P buckets have remaining_fraction > 0; otherwise reset epoch ms (> nowMs). */
  threePartyResetAtMs: number;
  /** Full per-group window observations from `parseAgyUsageQuota()`. */
  groups?: Partial<Record<QuotaGroup, UsageGroupObservation>>;
}

/**
 * Instance-local state (spec section 2.1, ADR-0025): accounts-state.json is
 * the SHARED pool file - an infra keeper one-way syncs it from the owner
 * instance and would erase anything a satellite wrote. State that belongs
 * to this instance lives in two sibling files the keeper never touches:
 *
 *   conversations-state.json   providerThreadId -> accountLabel pins
 *   accounts-overlay.json      shadow of marks this instance set, each with
 *                              its own writtenMs; applies while
 *                              writtenMs >= shared.lastUsedMs
 */

export interface AccountHome {
  label: string;
  home: string;
  /** One-line proxy URL from the account's `proxy` file, or null. */
  proxy: string | null;
}

export interface AccountLedgerEntry {
  cooldownUntilMs: number;
  lastUsedMs: number;
  lastError: string | null;
  /**
   * Optional per-bucket-group quota cooldowns (`"gemini"` vs `"3p"`). When
   * `cooldownUntilMs <= max(quotaCooldowns)`, cooldown checks scope to the
   * model's own quota group so exhausting Claude does not block Gemini (and
   * vice versa); whole-account cooldowns (`location`, `auth-dead`, `tos-disabled`,
   * or manual `cooldownUntilMs`) apply across all models.
   */
  quotaCooldowns?: Partial<Record<QuotaGroup, number>>;
  /** Last eligibility parking, persisted for the cross-session breaker. */
  ineligibleAtMs?: number;
  /** Last cooldown mutation timestamp, so fresh owner cooldowns override older satellite reconciliations. */
  cooldownUpdatedAtMs?: number;
  /** Why the account is parked, when the cause is finer than eligibility. */
  parkedReason?: "auth-dead" | string;
  /**
   * Numeric pool priority: integer >= 0, default 10.
   * 0 = disabled from rotation (never picked).
   * Shared-owned field: lives in accounts-state.json only, ignored by overlay.
   */
  priority?: number;
  /**
   * Install binding (provider-agy-installs §3): the name this account's
   * binary comes from, resolved through the instance-local
   * agy-installs.json. Shared-owned exactly like priority — disk wins on
   * save, absent means the registry's default install, and a value that
   * fails the install-name pattern counts as an unknown install (the
   * account is locally unavailable, never silently rebound to default).
   */
  install?: string;
  enabledEpoch?: number;
  wholeAccountCooldownUntilMs?: number;
  parkedUntilMs?: number;
  quotaCooldownWindows?: Partial<Record<QuotaGroup, CooldownWindowEvidence>>;
  adminEpochs?: Partial<Record<RuntimeField, number>>;
  fieldRevs?: Partial<Record<RuntimeField, number>>;
}

export const DEFAULT_ACCOUNT_PRIORITY = 10;

/**
 * Returns account priority: integer >= 0, default 10 if missing, not an integer, or < 0.
 */
export function accountPriority(entry: AccountLedgerEntry | undefined): number {
  const p = entry?.priority;
  if (typeof p === "number" && Number.isInteger(p) && p >= 0) {
    return p;
  }
  return DEFAULT_ACCOUNT_PRIORITY;
}

export interface AccountsLedger {
  accounts: Record<string, AccountLedgerEntry>;
  /** Which account owns which agy conversation, so a resume lands home. */
  conversations: Record<string, string>;
  /**
   * Labels this instance mutated since load — never persisted. saveLedger
   * copies only these entries into accounts-overlay.json; without it a
   * merged load could not tell our own marks from shared ones.
   */
  dirtyLabels?: Set<string>;
  dirtyRuntimeFields?: Map<string, Set<RuntimeField>>;
  /**
   * Conversation ids this instance pinned since load — never persisted.
   * saveLedger re-writes only these keys over the on-disk map, so a stale
   * snapshot cannot resurrect a neighbour's re-pin; pin-only saves also
   * leave the overlay file (and its writtenMs stamps) untouched.
   */
  dirtyPins?: Set<string>;
  /**
   * Freshness baseline per label for saveLedger's disk merge —
   * never persisted. Seeded from the overlay record's writtenMs at load
   * and re-stamped to the written writtenMs on save, so a later save is
   * not shadowed by this instance's own write.
   */
  overlayStamps?: Map<string, number>;
  /**
   * Per-label timestamps when this ledger explicitly mutated string fields
   * (`parkedReason`/`lastError`) — never persisted. Lets saveLedger tell a
   * local string mutation apart from a numeric-only mark (`markAccountUse`).
   */
  dirtyStringStamps?: Map<string, number>;
  /**
   * Per-label timestamps when this ledger explicitly mutated or reconciled
   * cooldowns — never persisted.
   */
  dirtyCooldownStamps?: Map<string, number>;
  /**
   * Labels whose quota cooldown was authoritatively reconciled (e.g. lifted
   * by a live `agy -p /usage` check or a completed turn) — never persisted.
   * `saveLedger` writes their reconciled `cooldownUntilMs` instead of keeping
   * a stale higher value via `Math.max`.
   */
  reconciledCooldownLabels?: Set<string>;
}

interface OverlayFile {
  accounts: Record<string, OverlayEntry>;
}

export function accountsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.AGY_ACCOUNTS !== "0";
}

export function accountsDir(dataDir: string): string {
  return join(dataDir, "accounts");
}

/** Labels backed by a credential file in this instance. */
export function listAccountLabels(dataDir: string): string[] {
  const dir = accountsDir(dataDir);
  try {
    return readdirSync(dir).filter((label) =>
      validAccountLabel(label) && existsSync(join(dir, label, ".gemini", "antigravity-cli", "antigravity-oauth-token")),
    );
  } catch {
    return [];
  }
}

export function listAccounts(dataDir: string): AccountHome[] {
  const dir = accountsDir(dataDir);
  return listAccountLabels(dataDir).map((label) => {
    const home = join(dir, label);
    let proxy: string | null = null;
    try {
      const raw = readFileSync(join(home, "proxy"), "utf8").trim();
      proxy = raw.length > 0 ? raw : null;
    } catch {
      // No proxy file: the account egresses from the host, like direct mode.
    }
    return { label, home, proxy };
  });
}

function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Set an own enumerable property on an object without invoking prototype
 * setters (e.g. `__proto__`). Standard dynamic assignment `obj[k] = v`
 * triggers Object.prototype.__proto__ setter, poisoning the prototype
 * instead of storing an own property.
 */
function setOwn<T extends object, K extends PropertyKey, V>(
  obj: T,
  key: K,
  val: V,
): void {
  Object.defineProperty(obj, key, {
    value: val,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function finiteNonNeg(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function normalizeQuotaCooldowns(
  raw: unknown,
): Partial<Record<QuotaGroup, number>> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const gemini =
    typeof rec.gemini === "number" && Number.isFinite(rec.gemini) && rec.gemini > 0
      ? rec.gemini
      : 0;
  const threeParty =
    typeof rec["3p"] === "number" && Number.isFinite(rec["3p"]) && rec["3p"] > 0
      ? rec["3p"]
      : 0;
  if (gemini <= 0 && threeParty <= 0) {
    return undefined;
  }
  return {
    ...(gemini > 0 ? { gemini } : {}),
    ...(threeParty > 0 ? { "3p": threeParty } : {}),
  };
}

/**
 * Clamp per-group quota cooldowns to the entry's overall `cooldownUntilMs` cap
 * so manual edits/uncools (`cooldownUntilMs: 0` or a shortened window) never
 * leave an orphaned higher `quotaCooldowns` bucket blocking selection.
 */
function capQuotaCooldowns(
  raw: unknown,
  capMs: number,
): Partial<Record<QuotaGroup, number>> | undefined {
  const qc = normalizeQuotaCooldowns(raw);
  const cap = finiteNonNeg(capMs);
  if (qc === undefined || cap <= 0) {
    return undefined;
  }
  return normalizeQuotaCooldowns({
    gemini: qc.gemini !== undefined ? Math.min(qc.gemini, cap) : 0,
    "3p": qc["3p"] !== undefined ? Math.min(qc["3p"], cap) : 0,
  });
}

function mergeQuotaCooldowns(
  a: Partial<Record<QuotaGroup, number>> | undefined,
  b: Partial<Record<QuotaGroup, number>> | undefined,
): Partial<Record<QuotaGroup, number>> | undefined {
  const na = normalizeQuotaCooldowns(a);
  const nb = normalizeQuotaCooldowns(b);
  if (na === undefined && nb === undefined) {
    return undefined;
  }
  return normalizeQuotaCooldowns({
    gemini: Math.max(na?.gemini ?? 0, nb?.gemini ?? 0),
    "3p": Math.max(na?.["3p"] ?? 0, nb?.["3p"] ?? 0),
  });
}

function maxQuotaGroupCooldown(
  qc: Partial<Record<QuotaGroup, number>> | undefined,
): number {
  const norm = normalizeQuotaCooldowns(qc);
  if (norm === undefined) {
    return 0;
  }
  return Math.max(0, norm.gemini ?? 0, norm["3p"] ?? 0);
}

/**
 * Effective cooldown timestamp for an account when serving `family`.
 * When `quotaCooldowns` accounts for `cooldownUntilMs` (no higher whole-account
 * cooldown was stamped on top), only the requested model's quota group counts.
 */
export function effectiveCooldownUntilMs(
  entry: AccountLedgerEntry | undefined,
  family?: string | null,
): number {
  if (entry === undefined) {
    return 0;
  }
  if ((entry.wholeAccountCooldownUntilMs !== undefined || entry.parkedUntilMs !== undefined ||
      entry.fieldRevs !== undefined) && family) {
    return Math.max(entry.wholeAccountCooldownUntilMs ?? 0, entry.parkedUntilMs ?? 0,
      entry.quotaCooldowns?.[quotaGroupOf(family)] ?? 0);
  }
  const raw = finiteNonNeg(entry.cooldownUntilMs);
  if (raw <= 0) {
    return 0;
  }
  if (family !== undefined && family !== null && family.length > 0) {
    const qc = capQuotaCooldowns(entry.quotaCooldowns, raw);
    if (qc !== undefined && raw <= maxQuotaGroupCooldown(qc)) {
      return qc[quotaGroupOf(family)] ?? 0;
    }
  }
  return raw;
}

/**
 * Effective view over shared + instance-local files:
 * - conversations = union(legacy shared field, conversations-state.json),
 *   local wins; legacy pins migrate eagerly so a first shared save cannot
 *   erase them before this instance ever wrote.
 * - accounts = merge(shared, overlay): cooldownUntilMs/lastUsedMs/
 *   ineligibleAtMs take the max of both sides (the mass-parking breaker
 *   must see the freshest stamp), parkedReason/lastError come from the
 *   fresher side — a null there is a value, not an absence; an overlay
 *   record applies while writtenMs >= shared.lastUsedMs (fresh shared
 *   activity lifts the whole shadow, which is how an owner-side unpark
 *   arrives).
 */
export function loadLedger(dataDir: string): AccountsLedger {
  return withAccountsLock(dataDir, (dir) => loadLedgerLocked(dir));
}

export function loadLedgerLocked(dir: string): AccountsLedger {
  let shared: ReturnType<typeof readSharedState>;
  try {
    shared = readSharedState(dir);
  } catch (error) {
    // The legacy bridge can still open on a damaged file. Both the v2
    // storage entry point and every writer reject it without replacing it.
    if (!(error instanceof PoolStateError && error.code === "INVALID_STATE" && error.cause instanceof SyntaxError)) throw error;
    shared = { accounts: {} };
  }
  return shared.schemaVersion === 2 ? loadVersionedLedger(dir, shared) : loadLegacyLedger(dir, shared);
}

function loadLegacyLedger(dataDir: string, shared: ReturnType<typeof readSharedState>): AccountsLedger {
  const sharedAccounts = shared.accounts;
  const legacyConversations = (shared.conversations ?? {}) as Record<string, string>;

  const localPath = join(dataDir, CONVERSATIONS_STATE_FILE);
  let local = readJsonFile<{ conversations?: Record<string, string> }>(
    localPath,
  );
  const localConversations = local?.conversations ?? {};
  if (
    Object.keys(legacyConversations).some(
      (key) => !Object.hasOwn(localConversations, key),
    )
  ) {
    // Eager migration: the next keeper sync would erase shared pins this
    // instance still needs; persist them locally on first sight. Fires on
    // a missing, broken or empty local file alike — anything that leaves
    // a legacy pin uncovered.
    const migrated = { ...legacyConversations, ...localConversations };
    try {
      writePoolJson(localPath, { conversations: migrated });
      local = { conversations: migrated };
    } catch {
      // Read-only dir or a race on the temp name: the union below still
      // returns the pins; they persist on the next successful save.
    }
  }
  const conversations = {
    ...legacyConversations,
    ...(local?.conversations ?? {}),
  };

  const overlay =
    readJsonFile<Partial<OverlayFile>>(
      join(dataDir, ACCOUNTS_OVERLAY_FILE),
    )?.accounts ?? {};
  const { accounts, overlayStamps } = mergeLegacyAccounts(sharedAccounts, overlay);
  return {
    accounts,
    conversations,
    dirtyLabels: new Set(),
    overlayStamps,
    dirtyStringStamps: new Map(),
    dirtyCooldownStamps: new Map(),
    reconciledCooldownLabels: new Set(),
  };
}

const KNOWN_LEGACY_FIELDS = new Set([
  "cooldownUntilMs", "lastUsedMs", "lastError", "quotaCooldowns", "ineligibleAtMs",
  "cooldownUpdatedAtMs", "parkedReason", "priority", "install",
]);
function unknownLegacyFields(entry: AccountLedgerEntry): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !KNOWN_LEGACY_FIELDS.has(key)));
}

/**
 * The shared + overlay merge of the v1 ledger, exactly as main's loadLedger
 * (§3.1 п. 4, §3.2 «Слияние на v1»). `carryUnknown` additionally keeps the
 * shared record's unknown fields on an applied overlay record (§3.1 п. 2);
 * they never affect selection.
 */
export function mergeLegacyAccounts(
  sharedAccounts: Record<string, AccountLedgerEntry>,
  overlay: Record<string, OverlayEntry>,
  carryUnknown = false,
): { accounts: Record<string, AccountLedgerEntry>; overlayStamps: Map<string, number> } {
  const accounts: Record<string, AccountLedgerEntry> = {};
  const overlayStamps = new Map<string, number>();
  for (const label of new Set([
    ...Object.keys(sharedAccounts),
    ...Object.keys(overlay),
  ])) {
    const s = Object.hasOwn(sharedAccounts, label)
      ? sharedAccounts[label]
      : undefined;
    const o = Object.hasOwn(overlay, label) ? overlay[label] : undefined;
    if (o !== undefined) {
      overlayStamps.set(label, finiteNonNeg(o.writtenMs));
    }
    if (
      o !== undefined &&
      finiteNonNeg(o.writtenMs) >= finiteNonNeg(s?.lastUsedMs)
    ) {
      const ineligibleAtMs = Math.max(
        finiteNonNeg(s?.ineligibleAtMs),
        finiteNonNeg(o.ineligibleAtMs),
      );
      const cooldownUpdatedAtMs = Math.max(
        finiteNonNeg(s?.cooldownUpdatedAtMs),
        finiteNonNeg(o.cooldownUpdatedAtMs),
      );
      // parkedReason falls back to the shared side: an applied shadow
      // that never carried the field should not hide the diagnostic the
      // shared file still has.
      const parkedReason = o.parkedReason ?? s?.parkedReason;
      const oReconciled =
        typeof o.cooldownReconciledAtMs === "number" &&
        o.cooldownReconciledAtMs >= finiteNonNeg(s?.lastUsedMs) &&
        o.cooldownReconciledAtMs >= finiteNonNeg(s?.ineligibleAtMs) &&
        o.cooldownReconciledAtMs >= finiteNonNeg(s?.cooldownUpdatedAtMs);
      const cooldownUntilMs = oReconciled
        ? finiteNonNeg(o.cooldownUntilMs)
        : Math.max(
            finiteNonNeg(s?.cooldownUntilMs),
            finiteNonNeg(o.cooldownUntilMs),
          );
      const quotaCooldowns = oReconciled
        ? capQuotaCooldowns(o.quotaCooldowns, cooldownUntilMs)
        : capQuotaCooldowns(
            mergeQuotaCooldowns(
              capQuotaCooldowns(
                s?.quotaCooldowns,
                finiteNonNeg(s?.cooldownUntilMs),
              ),
              capQuotaCooldowns(
                o.quotaCooldowns,
                finiteNonNeg(o.cooldownUntilMs),
              ),
            ),
            cooldownUntilMs,
          );
      setOwn(accounts, label, {
        ...(carryUnknown && s !== undefined ? unknownLegacyFields(s) : {}),
        cooldownUntilMs,
        lastUsedMs: Math.max(
          finiteNonNeg(s?.lastUsedMs),
          finiteNonNeg(o.lastUsedMs),
        ),
        lastError: typeof o.lastError === "string" ? o.lastError : null,
        ...(quotaCooldowns !== undefined ? { quotaCooldowns } : {}),
        ...(ineligibleAtMs > 0 ? { ineligibleAtMs } : {}),
        ...(cooldownUpdatedAtMs > 0 && !oReconciled
          ? { cooldownUpdatedAtMs }
          : {}),
        ...(parkedReason !== undefined ? { parkedReason } : {}),
        ...(s?.priority !== undefined ? { priority: s.priority } : {}),
        ...(s?.install !== undefined ? { install: s.install } : {}),
      });
    } else if (s !== undefined) {
      const cooldownUntilMs = finiteNonNeg(s.cooldownUntilMs);
      const lastUsedMs = finiteNonNeg(s.lastUsedMs);
      const lastError = typeof s.lastError === "string" ? s.lastError : null;
      const quotaCooldowns = capQuotaCooldowns(
        s.quotaCooldowns,
        cooldownUntilMs,
      );
      const {
        quotaCooldowns: _rawQc,
        cooldownUntilMs: _rawCd,
        lastUsedMs: _rawLu,
        lastError: _rawLe,
        ...restShared
      } = s;
      setOwn(accounts, label, {
        ...restShared,
        cooldownUntilMs,
        lastUsedMs,
        lastError,
        ...(quotaCooldowns !== undefined ? { quotaCooldowns } : {}),
      });
    }
  }
  return { accounts, overlayStamps };
}

export function saveLedger(dataDir: string, ledger: AccountsLedger): void {
  withAccountsLock(dataDir, (dir) => saveLedgerLocked(dir, ledger));
}

export function saveLedgerLocked(dir: string, ledger: AccountsLedger): void {
  const shared = readSharedState(dir);
  const legacy = !isVersionedLedger(ledger);
  if (legacy && shared.schemaVersion === 2) {
    // Loaded from v1 before an administrative write committed v2 (§3.1 п. 4):
    // the marks go to the overlay as legacy records, and the owner commit
    // imports them with the migration rules — a field a v2 writer changed
    // since keeps its value. A satellite neither writes nor migrates the
    // shared file: its legacy records stay in its overlay, where reads apply
    // them by the same rules. The ledger continues as v2.
    saveLegacyLedger(dir, ledger, shared, true);
    importLegacyMarksLocked(dir);
    adoptVersionedLedger(dir, ledger);
  } else if (shared.schemaVersion === 2 || !legacy) {
    saveVersionedLedger(dir, ledger, shared);
  } else {
    // §3.1 п. 4: an ordinary bridge save keeps a v1 file as v1; only an
    // owner administrative write (mutatePoolState) commits v2.
    saveLegacyLedger(dir, ledger, shared);
  }
}

/** §3.2 migration rule inside one legacy record: the whole timer its groups do not explain. */
function legacyWholeOf(record: AccountLedgerEntry): number {
  if (record.wholeAccountCooldownUntilMs !== undefined) return finiteNonNeg(record.wholeAccountCooldownUntilMs);
  const cap = finiteNonNeg(record.cooldownUntilMs);
  if (record.parkedReason !== undefined && cap === TOS_DISABLED_COOLDOWN_UNTIL_MS) return 0;
  return cap > maxQuotaGroupCooldown(capQuotaCooldowns(record.quotaCooldowns, cap)) ? cap : 0;
}

function saveLegacyLedger(
  dataDir: string, ledger: AccountsLedger, shared: ReturnType<typeof readSharedState>, overlayOnly = false,
): void {
  // Merge-on-save for pins, by dirty keys only: parallel wrappers of this
  // instance race load-modify-save, so re-read the file and overwrite just
  // the keys this ledger pinned — a stale snapshot must not resurrect a
  // neighbour's re-pin. Keys absent on disk (e.g. legacy pins whose eager
  // migration failed at load) cannot clobber anything, so they join too.
  const conversationsPath = join(dataDir, CONVERSATIONS_STATE_FILE);
  const diskConversations =
    readJsonFile<{ conversations?: Record<string, string> }>(
      conversationsPath,
    )?.conversations ?? {};
  const pinKeys = new Set(ledger.dirtyPins ?? []);
  for (const key of Object.keys(ledger.conversations)) {
    if (!Object.hasOwn(diskConversations, key)) {
      pinKeys.add(key);
    }
  }
  if (pinKeys.size > 0) {
    const mergedConversations = { ...diskConversations };
    for (const key of pinKeys) {
      const label = Object.hasOwn(ledger.conversations, key)
        ? ledger.conversations[key]
        : undefined;
      if (label !== undefined) {
        setOwn(mergedConversations, key, label);
      }
    }
    writePoolJson(conversationsPath, {
      conversations: mergedConversations,
    });
  }

  // Ghost detection runs unconditionally, before ANY shared write: a
  // ghost is a label absent from both the on-disk shared accounts and
  // the accounts/ directory — a stale overlay shadow that must never
  // reach the shared file (it syncs onward from there). A pin-only save
  // would otherwise leak it, since a ghost still sits in ledger.accounts
  // once its overlay record applied on load. The check reads the shared
  // file on disk, not the merged view.
  const sharedPath = join(dataDir, SHARED_STATE_FILE);
  const diskSharedAccounts = shared.accounts;
  let updatedOverlay: Record<string, OverlayEntry> | undefined;
  const isGhostLabel = (label: string): boolean =>
    !validAccountLabel(label) ||
    (!Object.hasOwn(diskSharedAccounts, label) && !existsSync(join(accountsDir(dataDir), label)));

  // Overlay is written only for labels this instance dirtied; a save done
  // purely for a conversation pin leaves the file (and its writtenMs)
  // untouched. The disk merge is per FIELD of the same label, not whole
  // record by writtenMs: a fresh stamp with stale contents would erase a
  // neighbour wrapper's cooldown. Numbers take the max of both sides —
  // marks only grow locally — parkedReason/lastError come from the fresher
  // side: the disk record when its writtenMs beats the stamp loadLedger
  // recorded (a neighbour wrote after our snapshot), our record otherwise.
  // Helpers re-stamp when they mutate strings, so our own fresh mark is
  // not shadowed by an older neighbour write; absent writtenMs counts as
  // 0, so a hand-edited overlay does not wedge updates. lastError always
  // serializes, a fresh-side null is a value, not an absence. The disk
  // record joins the merge only while its shadow still applies — a lifted
  // shadow (writtenMs behind the shared lastUsedMs re-read above) would
  // otherwise resurrect its cooldown, ineligible stamp and strings under
  // a fresh writtenMs. Dead shadows are purged before the merge so they
  // cannot linger and sync onward.
  if (ledger.dirtyLabels !== undefined && ledger.dirtyLabels.size > 0) {
    const overlayPath = join(dataDir, ACCOUNTS_OVERLAY_FILE);
    const onDisk =
      readJsonFile<Partial<OverlayFile>>(overlayPath)?.accounts ?? {};
    const merged: Record<string, OverlayEntry> = { ...onDisk };
    const now = Date.now();
    // On a satellite there is no owner commit to import a legacy record into
    // a label a v2 writer of this host already versioned: fold it in place.
    const foldVersioned = overlayOnly && isPoolSatellite(dataDir);
    // A lifted shadow (writtenMs behind the shared lastUsedMs re-read
    // above) is purged before the merge: left in, it would resurrect its
    // cooldown, ineligible stamp and strings under a fresh writtenMs.
    for (const label of Object.keys(merged)) {
      const mergedEntry = Object.hasOwn(merged, label)
        ? merged[label]
        : undefined;
      // A versioned record (v2 writer, §3.2) is no legacy shadow: reads
      // apply it by its field versions, not by writtenMs.
      if (overlayOnly && mergedEntry?.fieldVersions !== undefined) continue;
      const diskShared = Object.hasOwn(diskSharedAccounts, label)
        ? diskSharedAccounts[label]
        : undefined;
      if (
        (mergedEntry?.writtenMs ?? 0) <
        (diskShared?.lastUsedMs ?? 0)
      ) {
        delete merged[label];
      }
    }
    for (const label of ledger.dirtyLabels) {
      const entry = Object.hasOwn(ledger.accounts, label)
        ? ledger.accounts[label]
        : undefined;
      if (entry === undefined) {
        continue;
      }
      const disk = Object.hasOwn(merged, label) ? merged[label] : undefined;
      const diskWrittenMs = disk?.writtenMs ?? 0;
      // Same applicability rule loadLedger uses: the shadow lives while
      // writtenMs >= shared.lastUsedMs. A dead disk record contributes
      // nothing — not to max(), not to freshSide.
      const diskShared = Object.hasOwn(diskSharedAccounts, label)
        ? diskSharedAccounts[label]
        : undefined;
      // In overlayOnly mode (a v1 ledger over a v2 file) the shadow is built
      // from this writer's record and the earlier legacy shadow only: §3.2
      // derives the whole-account timer inside each record before merging,
      // so a v2 record (shared or versioned overlay) must not feed its group
      // cooldowns into a legacy record whose non-quota error would turn them
      // into a whole-account timer. Reads merge the shadow with v2 by field
      // versions instead.
      const diskEntry =
        disk !== undefined &&
        (!overlayOnly || disk.fieldVersions === undefined) &&
        diskWrittenMs >= (diskShared?.lastUsedMs ?? 0)
          ? disk
          : undefined;
      const diskEffective = overlayOnly ? diskEntry : diskEntry ?? diskShared;
      const loadStamp = ledger.overlayStamps?.get(label) ?? 0;
      const stringStamp = ledger.dirtyStringStamps?.get(label) ?? loadStamp;
      const cooldownStamp = ledger.dirtyCooldownStamps?.get(label) ?? loadStamp;
      const diskStringsFresher =
        diskEntry !== undefined && diskWrittenMs > stringStamp;
      const freshSide: AccountLedgerEntry = diskStringsFresher
        ? diskEntry
        : entry;
      const diskCooldownFresher =
        diskEntry !== undefined && diskWrittenMs > cooldownStamp;
      const weReconciled =
        (ledger.reconciledCooldownLabels?.has(label) ?? false) &&
        !diskCooldownFresher;
      const diskReconciledFresher =
        diskCooldownFresher &&
        typeof diskEntry.cooldownReconciledAtMs === "number" &&
        diskEntry.cooldownReconciledAtMs > loadStamp;
      const cooldownUntilMs = weReconciled
        ? finiteNonNeg(entry.cooldownUntilMs)
        : diskReconciledFresher
          ? finiteNonNeg(diskEntry.cooldownUntilMs)
          : Math.max(
              finiteNonNeg(entry.cooldownUntilMs),
              finiteNonNeg(diskEffective?.cooldownUntilMs),
            );
      const quotaCooldowns = weReconciled
        ? capQuotaCooldowns(entry.quotaCooldowns, cooldownUntilMs)
        : diskReconciledFresher
          ? capQuotaCooldowns(diskEntry.quotaCooldowns, cooldownUntilMs)
          : capQuotaCooldowns(
              mergeQuotaCooldowns(
                capQuotaCooldowns(
                  entry.quotaCooldowns,
                  finiteNonNeg(entry.cooldownUntilMs),
                ),
                capQuotaCooldowns(
                  diskEffective?.quotaCooldowns,
                  finiteNonNeg(diskEffective?.cooldownUntilMs),
                ),
              ),
              cooldownUntilMs,
            );
      if (diskReconciledFresher) {
        entry.cooldownUntilMs = cooldownUntilMs;
        if (quotaCooldowns !== undefined) {
          entry.quotaCooldowns = quotaCooldowns;
        } else {
          delete entry.quotaCooldowns;
        }
      }
      const ineligibleAtMs = Math.max(
        finiteNonNeg(entry.ineligibleAtMs),
        finiteNonNeg(diskEffective?.ineligibleAtMs),
      );
      const cooldownUpdatedAtMs = Math.max(
        finiteNonNeg(entry.cooldownUpdatedAtMs),
        finiteNonNeg(diskEffective?.cooldownUpdatedAtMs),
      );
      const writtenMs = Math.max(now, finiteNonNeg(diskEntry?.writtenMs));
      // §3.2: over v2 the shadow carries the whole timer derived inside each of
      // its records before they merge — an aggregate its own groups explain
      // gives none — so merging two records never invents one.
      const shadowWhole = overlayOnly
        ? Math.min(cooldownUntilMs, weReconciled
          ? legacyWholeOf(entry)
          : diskReconciledFresher
            ? legacyWholeOf(diskEntry)
            : Math.max(legacyWholeOf(entry), diskEntry !== undefined ? legacyWholeOf(diskEntry) : 0))
        : undefined;
      const cooldownReconciledAtMs =
        weReconciled ||
        diskReconciledFresher ||
        (typeof diskEntry?.cooldownReconciledAtMs === "number" &&
          cooldownUntilMs <= finiteNonNeg(diskEntry.cooldownUntilMs) &&
          cooldownUpdatedAtMs <= diskEntry.cooldownReconciledAtMs)
          ? writtenMs
          : undefined;
      setOwn(merged, label, {
        cooldownUntilMs,
        lastUsedMs: Math.max(
          finiteNonNeg(entry.lastUsedMs),
          finiteNonNeg(diskEffective?.lastUsedMs),
        ),
        lastError: freshSide.lastError ?? null,
        ...(quotaCooldowns !== undefined ? { quotaCooldowns } : {}),
        ...(ineligibleAtMs > 0 ? { ineligibleAtMs } : {}),
        ...(cooldownUpdatedAtMs > 0 && cooldownReconciledAtMs === undefined
          ? { cooldownUpdatedAtMs }
          : {}),
        ...(freshSide.parkedReason !== undefined
          ? { parkedReason: freshSide.parkedReason }
          : {}),
        ...(cooldownReconciledAtMs !== undefined
          ? { cooldownReconciledAtMs }
          : {}),
        ...(shadowWhole !== undefined ? { wholeAccountCooldownUntilMs: shadowWhole } : {}),
        writtenMs,
      });
      if (foldVersioned && disk?.fieldVersions !== undefined && diskShared !== undefined) {
        setOwn(merged, label, foldLegacyShadow(diskShared, disk, merged[label]));
      }
      (ledger.overlayStamps ??= new Map()).set(
        label,
        writtenMs,
      );
      if (ledger.dirtyStringStamps?.has(label)) {
        ledger.dirtyStringStamps.set(label, writtenMs);
      }
      if (ledger.dirtyCooldownStamps?.has(label)) {
        ledger.dirtyCooldownStamps.set(label, writtenMs);
      }
    }
    for (const label of Object.keys(merged)) {
      if (isGhostLabel(label)) {
        delete merged[label];
      }
    }
    updatedOverlay = merged;
    if (overlayOnly || isPoolSatellite(dataDir)) {
      writePoolJson(overlayPath, { accounts: merged });
      return;
    }
  }
  if (overlayOnly || isPoolSatellite(dataDir)) return;

  // Persist only dirty marks and keep shared-owned fields from the latest disk row.
  const accounts = Object.assign(Object.create(null), diskSharedAccounts) as Record<string, AccountLedgerEntry>;
  for (const [label, mark] of Object.entries(updatedOverlay ?? {})) {
    if (Object.hasOwn(accounts, label) && !ledger.dirtyLabels?.has(label)) continue;
    const { writtenMs: _written, cooldownReconciledAtMs: _reconciled, ...runtime } = mark;
    const entry = accounts[label];
    accounts[label] = { ...entry, ...runtime };
    if (mark.quotaCooldowns === undefined) delete accounts[label].quotaCooldowns;
    // A reconciled mark omits cooldownUpdatedAtMs in the overlay only; main
    // writes the in-memory value to shared, so the shared row keeps it.
    const ownUpdatedAtMs = Object.hasOwn(ledger.accounts, label)
      ? ledger.accounts[label].cooldownUpdatedAtMs
      : undefined;
    if (mark.cooldownReconciledAtMs !== undefined && ownUpdatedAtMs !== undefined) {
      accounts[label].cooldownUpdatedAtMs = ownUpdatedAtMs;
    } else if (mark.cooldownUpdatedAtMs === undefined) {
      delete accounts[label].cooldownUpdatedAtMs;
    }
    if (mark.parkedReason === undefined) delete accounts[label].parkedReason;
    if (entry === undefined && ledger.accounts[label].priority !== undefined) {
      accounts[label].priority = ledger.accounts[label].priority;
    }
    if (Object.hasOwn(ledger.accounts, label)) {
      ledger.accounts[label] = { ...accounts[label] };
    }
  }
  const { conversations: _legacyPins, ...topLevel } = shared;
  writePoolJson(sharedPath, { ...topLevel, accounts });
  if (updatedOverlay) writePoolJson(join(dataDir, ACCOUNTS_OVERLAY_FILE), { accounts: updatedOverlay });
}

function ledgerEntry(
  ledger: AccountsLedger,
  label: string,
): AccountLedgerEntry {
  let entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  if (entry === undefined) {
    entry = {
      cooldownUntilMs: 0,
      lastUsedMs: 0,
      lastError: null,
    };
    setOwn(ledger.accounts, label, entry);
  }
  return entry;
}

function markDirty(ledger: AccountsLedger, label: string): void {
  (ledger.dirtyLabels ??= new Set()).add(label);
}

/**
 * Re-stamp a label after a helper writes its string fields: saveLedger
 * hands parkedReason/lastError to whichever side is fresher by
 * dirtyStringStamps/overlayStamps, so a neighbour's older overlay record
 * must not shadow the mark this instance just made. Helpers that touch only
 * numbers (markAccountUse) leave the stamp alone — a stale numeric-only save
 * then yields the strings to a fresher on-disk record.
 */
function stampStrings(
  ledger: AccountsLedger,
  label: string,
  nowMs = Date.now(),
): void {
  (ledger.dirtyStringStamps ??= new Map()).set(label, nowMs);
}

function touchRuntime(ledger: AccountsLedger, label: string, field: RuntimeField): void {
  const patches = ledger.dirtyRuntimeFields ??= new Map();
  let patch = patches.get(label);
  if (!patch) patches.set(label, patch = new Set());
  patch.add(field);
  markDirty(ledger, label);
}

const REFUSAL_HEADER_RE = new RegExp(
  `^(?:(?:ACP|RPC|session\\/prompt)\\s*(?:error|failed)?[:\\s-]*)?(?:429[:\\s-]*)?⚠?\\uFE0F?\\s*` +
    `(?:(\\d+)-(minute|hour|day|week)|(hourly|daily|weekly|monthly))?\\s*` +
    `(?:(individual|third-party)\\s+)?` +
    `(?:quota reached|quota exceeded|quota exhausted|usage limit reached|usage limit exceeded|rate limit reached|rate limit exceeded|limit reached)\\b`,
  "iu",
);

function parseRefusalWindowMatch(match: RegExpExecArray): number | null {
  if (match[1] !== undefined && match[2] !== undefined) {
    const n = Number(match[1]);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    const unit = match[2].toLowerCase();
    const mult =
      unit === "minute"
        ? 60_000
        : unit === "hour"
          ? 3_600_000
          : unit === "day"
            ? 86_400_000
            : 604_800_000;
    const ms = n * mult;
    return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
  }
  if (match[3] !== undefined) {
    const word = match[3].toLowerCase();
    if (word === "hourly") return 3_600_000;
    if (word === "daily") return 86_400_000;
    if (word === "weekly") return 604_800_000;
  }
  return null;
}

export function extractRefusalWindowDurationMs(message: string): number | null {
  const durations = new Set<number | null>();
  for (const rawLine of message.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = REFUSAL_HEADER_RE.exec(line);
    if (match === null) continue;
    durations.add(parseRefusalWindowMatch(match));
  }
  if (durations.size !== 1) return null;
  return durations.values().next().value ?? null;
}

function mergeWindowSelectors(
  a: CooldownWindowEvidence["required"],
  b: CooldownWindowEvidence["required"],
): CooldownWindowEvidence["required"] {
  const seen = new Set<string>();
  const out: CooldownWindowEvidence["required"] = [];
  for (const sel of [...a, ...b]) {
    const key = "bucketId" in sel ? `b:${sel.bucketId}` : `d:${sel.durationMs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...sel });
  }
  return out;
}

function mergeHeldWindows(
  existing: CooldownWindowEvidence["held"],
  extra: CooldownWindowEvidence["held"],
  nowMs: number,
): CooldownWindowEvidence["held"] {
  const map = new Map<string, number>();
  for (const item of [...existing, ...extra]) {
    if (item.untilMs <= nowMs) continue;
    map.set(item.bucketId, Math.max(map.get(item.bucketId) ?? 0, item.untilMs));
  }
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([bucketId, untilMs]) => ({ bucketId, untilMs }));
}

function buildRefusalWindowEvidence(
  message: string,
  prev: CooldownWindowEvidence | undefined,
  prevActive: boolean,
  nowMs: number,
): CooldownWindowEvidence {
  const durMs = extractRefusalWindowDurationMs(message);
  const next: CooldownWindowEvidence =
    durMs !== null
      ? { source: "typed", required: [{ durationMs: durMs }], held: [] }
      : {
          source: "unknown",
          required: [{ durationMs: 18_000_000 }, { durationMs: 604_800_000 }],
          held: [],
        };
  if (!prevActive || prev === undefined) {
    return next;
  }
  return {
    source: prev.source === "unknown" || next.source === "unknown" ? "unknown" : next.source,
    required: mergeWindowSelectors(prev.required, next.required),
    held: mergeHeldWindows(prev.held, [], nowMs),
  };
}

function markVersionedCooldown(
  ledger: AccountsLedger, label: string, field: RuntimeField, untilMs: number, message: string,
): void {
  const nowMs = Date.now();
  const entry = ledgerEntry(ledger, label);
  const until = Math.trunc(finiteNonNeg(untilMs));
  if (field === "parked") entry.parkedUntilMs = Math.max(entry.parkedUntilMs ?? 0, until);
  else if (field === "whole") entry.wholeAccountCooldownUntilMs = Math.max(entry.wholeAccountCooldownUntilMs ?? 0, until);
  else {
    const prevUntil = entry.quotaCooldowns?.[field] ?? 0;
    (entry.quotaCooldowns ??= {})[field] = Math.max(prevUntil, until);
    (entry.quotaCooldownWindows ??= {})[field] = buildRefusalWindowEvidence(
      message,
      entry.quotaCooldownWindows[field],
      prevUntil > nowMs,
      nowMs,
    );
  }
  entry.lastError = message;
  entry.cooldownUpdatedAtMs = nowMs;
  projectCooldown(entry);
  touchRuntime(ledger, label, field);
}

/** §3.2: an applied reconciliation with a zero result clears lastError even when no timer changed. */
function clearReconciledError(
  ledger: AccountsLedger, label: string, entry: AccountLedgerEntry, appliedReconcile: boolean,
): boolean {
  projectCooldown(entry);
  if (!appliedReconcile || entry.cooldownUntilMs !== 0 || entry.lastError === null) return false;
  entry.lastError = null;
  delete entry.cooldownUpdatedAtMs;
  markDirty(ledger, label);
  return true;
}

function setVersionedQuotaCooldowns(
  ledger: AccountsLedger, label: string, entry: AccountLedgerEntry,
  updates: Partial<Record<QuotaGroup, number>>, nowMs: number,
  /** §3.2: an applied reconciliation (or a lift without model / over an own whole timer) zeroes `whole`. */
  clearWhole = false, appliedReconcile = false,
): boolean {
  let changed = false;
  let decreased = false;
  if (clearWhole && (entry.wholeAccountCooldownUntilMs ?? 0) > 0) {
    entry.wholeAccountCooldownUntilMs = 0;
    changed = true;
    decreased = true;
    touchRuntime(ledger, label, "whole");
  }
  for (const group of ["gemini", "3p"] as const) {
    const until = updates[group];
    if (until === undefined || until === (entry.quotaCooldowns?.[group] ?? 0)) continue;
    changed = true;
    decreased ||= until < (entry.quotaCooldowns?.[group] ?? 0);
    if (until > 0) (entry.quotaCooldowns ??= {})[group] = until;
    else if (entry.quotaCooldowns) delete entry.quotaCooldowns[group];
    if (entry.quotaCooldownWindows) delete entry.quotaCooldownWindows[group];
    touchRuntime(ledger, label, group);
  }
  if (!changed) return clearReconciledError(ledger, label, entry, appliedReconcile);
  projectCooldown(entry);
  if (decreased) entry.lastUsedMs = Math.max(entry.lastUsedMs, nowMs);
  if (entry.cooldownUntilMs === 0) {
    entry.lastError = null;
    delete entry.cooldownUpdatedAtMs;
  } else {
    entry.cooldownUpdatedAtMs = nowMs;
  }
  return true;
}

export function markAccountUse(
  ledger: AccountsLedger,
  label: string,
): void {
  ledgerEntry(ledger, label).lastUsedMs = Date.now();
  markDirty(ledger, label);
}

export function markAccountCooldown(
  ledger: AccountsLedger,
  label: string,
  untilMs: number,
  message: string,
): void {
  if (isVersionedLedger(ledger)) {
    markVersionedCooldown(ledger, label, untilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS ? "parked" : "whole", untilMs, message);
    return;
  }
  const now = Date.now();
  const entry = ledgerEntry(ledger, label);
  const prevCooldown = finiteNonNeg(entry.cooldownUntilMs);
  const targetUntil = finiteNonNeg(untilMs);
  const nextCooldown = Math.max(prevCooldown, targetUntil);
  entry.cooldownUntilMs = nextCooldown;
  const existingQc = capQuotaCooldowns(entry.quotaCooldowns, prevCooldown);
  if (existingQc === undefined || targetUntil >= maxQuotaGroupCooldown(existingQc)) {
    delete entry.quotaCooldowns;
  } else {
    const raised = capQuotaCooldowns(
      {
        gemini: Math.max(existingQc.gemini ?? 0, targetUntil),
        "3p": Math.max(existingQc["3p"] ?? 0, targetUntil),
      },
      nextCooldown,
    );
    if (raised !== undefined) {
      entry.quotaCooldowns = raised;
    } else {
      delete entry.quotaCooldowns;
    }
  }
  entry.cooldownUpdatedAtMs = now;
  entry.lastError = message;
  ledger.reconciledCooldownLabels?.delete(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, now);
  stampStrings(ledger, label, now);
  markDirty(ledger, label);
}

/**
 * Stamp a model-group-aware quota cooldown. When `family` is known, the
 * cooldown is attributed to that family's quota group (`"gemini"` vs `"3p"`)
 * while `cooldownUntilMs` continues to reflect the max window for external
 * readers (`usage-pro`).
 */
export function markAccountQuotaCooldown(
  ledger: AccountsLedger,
  label: string,
  untilMs: number,
  message: string,
  family?: string | null,
): void {
  if (family === undefined || family === null || family.length === 0) {
    markAccountCooldown(ledger, label, untilMs, message);
    return;
  }
  if (isVersionedLedger(ledger)) {
    markVersionedCooldown(ledger, label, quotaGroupOf(family), untilMs, message);
    return;
  }
  const now = Date.now();
  const entry = ledgerEntry(ledger, label);
  const prevCooldown = finiteNonNeg(entry.cooldownUntilMs);
  const group = quotaGroupOf(family);
  const existingQc = capQuotaCooldowns(entry.quotaCooldowns, prevCooldown);
  const wholeFloor =
    prevCooldown > now && prevCooldown > maxQuotaGroupCooldown(existingQc)
      ? prevCooldown
      : 0;
  const targetUntil = finiteNonNeg(untilMs);
  const nextQc = normalizeQuotaCooldowns({
    gemini: Math.max(
      existingQc?.gemini ?? 0,
      wholeFloor,
      group === "gemini" ? targetUntil : 0,
    ),
    "3p": Math.max(
      existingQc?.["3p"] ?? 0,
      wholeFloor,
      group === "3p" ? targetUntil : 0,
    ),
  });
  const nextCooldown = Math.max(prevCooldown, maxQuotaGroupCooldown(nextQc));
  entry.cooldownUntilMs = nextCooldown;
  const cappedQc = capQuotaCooldowns(nextQc, nextCooldown);
  if (cappedQc !== undefined) {
    entry.quotaCooldowns = cappedQc;
  } else {
    delete entry.quotaCooldowns;
  }
  entry.cooldownUpdatedAtMs = now;
  entry.lastError = message;
  ledger.reconciledCooldownLabels?.delete(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, now);
  stampStrings(ledger, label, now);
  markDirty(ledger, label);
}

/**
 * True when an account's cooldown (if any) is purely a quota cooldown — not a
 * permanent/auth parking and not an active eligibility refusal.
 */
export function isQuotaCooldownOnly(
  entry: AccountLedgerEntry | undefined,
  nowMs = Date.now(),
): boolean {
  if (entry === undefined) {
    return false;
  }
  if (entry.parkedReason !== undefined) {
    return false;
  }
  if (
    typeof entry.ineligibleAtMs === "number" &&
    finiteNonNeg(entry.cooldownUntilMs) > nowMs &&
    (isAccountIneligible(entry.lastError ?? "") ||
      nowMs - entry.ineligibleAtMs < ineligibleCooldownMs(true))
  ) {
    return false;
  }
  return true;
}

function evaluateGroupReconciliation(args: {
  currentUntil: number;
  prevEvidence: CooldownWindowEvidence | undefined;
  obs: UsageGroupObservation;
  knownWindows: readonly UsageWindowObservation[] | undefined;
  jitterMs: number;
  nowMs: number;
  fallbackCooldownMs: number;
}): { nextUntil: number; nextEvidence: CooldownWindowEvidence | undefined } {
  const { currentUntil, prevEvidence, obs, knownWindows, jitterMs, nowMs, fallbackCooldownMs } = args;
  const source = prevEvidence?.source ?? "legacy";
  const required = prevEvidence?.required ?? [];
  const activeHeld = (prevEvidence?.held ?? []).filter((h) => h.untilMs > nowMs);
  const activeKnown = (knownWindows ?? []).filter(
    (w) =>
      w.exhausted &&
      (w.resetAtMs !== null ? w.resetAtMs > nowMs : w.observedAtMs + fallbackCooldownMs > nowMs),
  );
  const isPureLegacy =
    source === "legacy" &&
    required.length === 0 &&
    activeHeld.length === 0 &&
    activeKnown.length === 0;
  const hasUnconfirmedExhausted = obs.windows.some((w) => w.exhausted && w.resetAtMs === null);

  let covered = false;
  if (!obs.hasIncompleteRows && !hasUnconfirmedExhausted) {
    if (isPureLegacy) {
      covered = obs.state === "usable";
    } else if (obs.windows.length > 0) {
      const confirmed = new Set(obs.confirmedBucketIds);
      const requiredOk = required.every((sel) =>
        "bucketId" in sel
          ? confirmed.has(sel.bucketId)
          : obs.windows.some((w) => w.durationMs === sel.durationMs && confirmed.has(w.bucketId)),
      );
      const heldOk = activeHeld.every((h) => confirmed.has(h.bucketId));
      const knownOk = activeKnown.every((w) => confirmed.has(w.bucketId));
      covered = requiredOk && heldOk && knownOk;
    }
  }

  if (covered) {
    const exhaustedWins = obs.windows.filter(
      (w) => w.exhausted && w.resetAtMs !== null && w.resetAtMs > nowMs,
    );
    if (exhaustedWins.length === 0) {
      return { nextUntil: 0, nextEvidence: undefined };
    }
    const held = exhaustedWins
      .map((w) => ({
        bucketId: w.bucketId,
        untilMs: Math.trunc((w.resetAtMs as number) + jitterMs),
      }))
      .sort((a, b) => (a.bucketId < b.bucketId ? -1 : a.bucketId > b.bucketId ? 1 : 0));
    const nextUntil = Math.max(...held.map((h) => h.untilMs));
    return {
      nextUntil,
      nextEvidence: { source: "usage", required: [], held },
    };
  }

  const obsUntil =
    obs.exhaustedUntilMs !== null ? Math.trunc(obs.exhaustedUntilMs + jitterMs) : 0;
  const nextUntil = Math.max(currentUntil, obsUntil);
  const knownHeld = activeKnown.map((w) => ({
    bucketId: w.bucketId,
    untilMs: Math.trunc(w.resetAtMs ?? w.observedAtMs + fallbackCooldownMs),
  }));
  const obsHeld = obs.windows
    .filter((w) => w.exhausted)
    .map((w) => ({
      bucketId: w.bucketId,
      untilMs: Math.trunc((w.resetAtMs ?? nowMs + fallbackCooldownMs) + jitterMs),
    }));
  const held = mergeHeldWindows(activeHeld, [...knownHeld, ...obsHeld], nowMs);
  const nextEvidence: CooldownWindowEvidence | undefined =
    prevEvidence !== undefined
      ? {
          source: prevEvidence.source,
          required: prevEvidence.required.map((r) => ({ ...r })),
          held,
        }
      : held.length > 0
        ? { source: "legacy", required: [], held }
        : undefined;
  return { nextUntil, nextEvidence };
}

function sameEvidence(
  a: CooldownWindowEvidence | undefined,
  b: CooldownWindowEvidence | undefined,
): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Authoritatively reconcile an account's quota cooldowns against a live
 * `agy -p /usage` snapshot (e.g. after subscription upgrade/renewal or early
 * bucket reset). Never touches parked or eligibility-cooled accounts.
 */
export function reconcileAccountQuotaCooldown(
  ledger: AccountsLedger,
  label: string,
  snapshot: AgyUsageQuotaSnapshot,
  jitterMs = 0,
  nowMs = Date.now(),
  knownWindowsByGroup?: Partial<Record<QuotaGroup, UsageWindowObservation[]>>,
  fallbackCooldownMs = 30 * 60_000,
): boolean {
  const entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  if (!isQuotaCooldownOnly(entry, nowMs)) {
    return false;
  }
  const target = ledgerEntry(ledger, label);

  // Window coverage (§4.1) applies only after migration (v2). Over v1 the
  // reconciliation stays main's (§3.4, E5): each group takes the snapshot's
  // reset plus jitter, a group absent from the snapshot is zeroed.
  if (snapshot.groups !== undefined && isVersionedLedger(ledger)) {
    let changed = false;
    let decreased = false;
    for (const group of ["gemini", "3p"] as const) {
      const obs = snapshot.groups[group];
      if (obs === undefined) continue;
      const currentUntil = target.quotaCooldowns?.[group] ?? 0;
      const prevEvidence = target.quotaCooldownWindows?.[group];
      if (currentUntil <= nowMs) {
        if (currentUntil > 0 && obs.state === "usable") {
          if (target.quotaCooldowns) delete target.quotaCooldowns[group];
          if (target.quotaCooldownWindows) delete target.quotaCooldownWindows[group];
          changed = true;
          touchRuntime(ledger, label, group);
        }
        continue;
      }
      const { nextUntil, nextEvidence } = evaluateGroupReconciliation({
        currentUntil,
        prevEvidence,
        obs,
        knownWindows: knownWindowsByGroup?.[group],
        jitterMs,
        nowMs,
        fallbackCooldownMs,
      });
      const finalUntil = nextUntil > nowMs ? nextUntil : 0;
      if (finalUntil === currentUntil && sameEvidence(prevEvidence, nextEvidence)) {
        continue;
      }
      changed = true;
      if (finalUntil < currentUntil) decreased = true;
      if (finalUntil > 0) {
        (target.quotaCooldowns ??= {})[group] = finalUntil;
        if (nextEvidence !== undefined) {
          (target.quotaCooldownWindows ??= {})[group] = nextEvidence;
        } else if (target.quotaCooldownWindows) {
          delete target.quotaCooldownWindows[group];
        }
      } else {
        if (target.quotaCooldowns) delete target.quotaCooldowns[group];
        if (target.quotaCooldownWindows) delete target.quotaCooldownWindows[group];
      }
      touchRuntime(ledger, label, group);
    }
    // §3.2: an applied reconciliation zeroes an own whole-account timer
    // regardless of window coverage (main replaced the aggregate by the
    // snapshot's groups); coverage only governs the groups.
    if ((target.wholeAccountCooldownUntilMs ?? 0) > 0) {
      target.wholeAccountCooldownUntilMs = 0;
      changed = true;
      decreased = true;
      touchRuntime(ledger, label, "whole");
    }
    if (!changed) return clearReconciledError(ledger, label, target, true);
    projectCooldown(target);
    if (decreased) target.lastUsedMs = Math.max(target.lastUsedMs, nowMs);
    if (target.cooldownUntilMs === 0) {
      target.lastError = null;
      delete target.cooldownUpdatedAtMs;
    } else {
      target.cooldownUpdatedAtMs = nowMs;
    }
    return true;
  }

  const geminiUntil =
    snapshot.geminiResetAtMs > 0 ? snapshot.geminiResetAtMs + jitterMs : 0;
  const threePartyUntil =
    snapshot.threePartyResetAtMs > 0
      ? snapshot.threePartyResetAtMs + jitterMs
      : 0;
  if (isVersionedLedger(ledger)) {
    return setVersionedQuotaCooldowns(ledger, label, target, {
      gemini: geminiUntil > nowMs ? Math.trunc(geminiUntil) : 0,
      "3p": threePartyUntil > nowMs ? Math.trunc(threePartyUntil) : 0,
    }, nowMs, true, true);
  }
  const nextQc = normalizeQuotaCooldowns({
    gemini: geminiUntil > nowMs ? geminiUntil : 0,
    "3p": threePartyUntil > nowMs ? threePartyUntil : 0,
  });
  const nextCooldown = maxQuotaGroupCooldown(nextQc);
  const prevCooldown = finiteNonNeg(target.cooldownUntilMs);
  const prevQc = capQuotaCooldowns(target.quotaCooldowns, prevCooldown);
  const changed =
    prevCooldown !== nextCooldown ||
    (prevQc?.gemini ?? 0) !== (nextQc?.gemini ?? 0) ||
    (prevQc?.["3p"] ?? 0) !== (nextQc?.["3p"] ?? 0) ||
    (nextCooldown === 0 && target.lastError !== null);
  if (!changed) {
    return false;
  }
  const anyDecreased =
    nextCooldown < prevCooldown ||
    (nextQc?.gemini ?? 0) < (prevQc?.gemini ?? 0) ||
    (nextQc?.["3p"] ?? 0) < (prevQc?.["3p"] ?? 0);
  target.cooldownUntilMs = nextCooldown;
  if (nextQc !== undefined) {
    target.quotaCooldowns = nextQc;
  } else {
    delete target.quotaCooldowns;
  }
  if (nextCooldown === 0) {
    target.lastError = null;
    delete target.cooldownUpdatedAtMs;
  } else if (nextCooldown > prevCooldown) {
    target.cooldownUpdatedAtMs = nowMs;
  }
  if (anyDecreased) {
    target.lastUsedMs = Math.max(finiteNonNeg(target.lastUsedMs), nowMs);
  }
  (ledger.reconciledCooldownLabels ??= new Set()).add(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, nowMs);
  stampStrings(ledger, label, nowMs);
  markDirty(ledger, label);
  return true;
}

/**
 * Lift a stale quota cooldown after a turn actually completes on `label`.
 */
export function clearAccountGroupQuotaCooldown(
  ledger: AccountsLedger,
  label: string,
  family?: string | null,
  nowMs = Date.now(),
): boolean {
  const entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  if (!isQuotaCooldownOnly(entry, nowMs)) {
    return false;
  }
  if (effectiveCooldownUntilMs(entry, family) <= nowMs) {
    return false;
  }
  const target = ledgerEntry(ledger, label);
  if (isVersionedLedger(ledger)) {
    // §3.2: with no own whole timer and a known model only the model's group
    // lifts; an own whole timer or a turn without model lifts all three.
    const groupOnly = !!family && (target.wholeAccountCooldownUntilMs ?? 0) === 0;
    return setVersionedQuotaCooldowns(ledger, label, target,
      groupOnly ? { [quotaGroupOf(family!)]: 0 } : { gemini: 0, "3p": 0 }, nowMs, !groupOnly);
  }
  const prevCooldown = finiteNonNeg(target.cooldownUntilMs);
  const qc = capQuotaCooldowns(target.quotaCooldowns, prevCooldown);
  if (
    family !== undefined &&
    family !== null &&
    family.length > 0 &&
    qc !== undefined &&
    prevCooldown <= maxQuotaGroupCooldown(qc)
  ) {
    const group = quotaGroupOf(family);
    const nextQc = normalizeQuotaCooldowns({ ...qc, [group]: 0 });
    const nextCooldown = maxQuotaGroupCooldown(nextQc);
    target.cooldownUntilMs = nextCooldown;
    if (nextQc !== undefined) {
      target.quotaCooldowns = nextQc;
    } else {
      delete target.quotaCooldowns;
    }
    if (nextCooldown === 0) {
      target.lastError = null;
      delete target.cooldownUpdatedAtMs;
    }
  } else {
    target.cooldownUntilMs = 0;
    delete target.quotaCooldowns;
    delete target.cooldownUpdatedAtMs;
    target.lastError = null;
  }
  target.lastUsedMs = Math.max(finiteNonNeg(target.lastUsedMs), nowMs);
  (ledger.reconciledCooldownLabels ??= new Set()).add(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, nowMs);
  stampStrings(ledger, label, nowMs);
  markDirty(ledger, label);
  return true;
}

/**
 * Park an account after an eligibility/auth refusal: stamps ineligibleAtMs
 * (the cross-session breaker counts it) and, when the cause is finer than
 * eligibility, parkedReason. Direct field writes are forbidden — without
 * this helper the mark never reaches accounts-overlay.json and the next
 * keeper sync erases it.
 */
export function markAccountIneligible(
  ledger: AccountsLedger,
  label: string,
  options: {
    parkedReason?: AccountLedgerEntry["parkedReason"];
    lastError?: string;
  } = {},
): void {
  const now = Date.now();
  const entry = ledgerEntry(ledger, label);
  entry.ineligibleAtMs = now;
  if (options.lastError !== undefined) {
    entry.lastError = options.lastError;
  }
  if (options.parkedReason !== undefined) {
    entry.parkedReason = options.parkedReason;
    if (isVersionedLedger(ledger)) touchRuntime(ledger, label, "parked");
  }
  if (options.parkedReason !== undefined || options.lastError !== undefined) {
    stampStrings(ledger, label, now);
  }
  markDirty(ledger, label);
}

export function rememberConversation(
  ledger: AccountsLedger,
  providerThreadId: string,
  label: string,
): void {
  setOwn(ledger.conversations, providerThreadId, label);
  (ledger.dirtyPins ??= new Set()).add(providerThreadId);
}

export function conversationAccount(
  ledger: AccountsLedger,
  providerThreadId: string,
): string | null {
  return (
    (Object.hasOwn(ledger.conversations, providerThreadId)
      ? ledger.conversations[providerThreadId]
      : undefined) ?? null
  );
}

/**
 * Pick the account a session should run on (§2.2, model-aware per §2.3):
 * - Candidates: not excludeLabel, priority > 0 (priority 0 is never picked),
 *   never parked (any parkedReason), and suitable for `options.family`
 *   when one is given.
 * - Suitability: an account whose fresh catalog lacks the family — or whose
 *   unsupported mark for it is still fresh — is out. An account without a
 *   catalog record counts as suitable but is only picked while no AVAILABLE
 *   account has a catalog that names the family.
 * - Choose highest priority among available accounts (cooldownUntilMs <= now).
 * - Within that tier: LRU by lastUsedMs, tie-break label.
 * - When every candidate is cooling down: fallback to the account whose window
 *   opens first within the highest present tier (priority 0 not included).
 * - When all candidates have priority 0: returns null.
 */
export function pickAccount(
  ledger: AccountsLedger,
  accounts: AccountHome[],
  excludeLabel?: string | null,
  options?: {
    /** Model family the session needs, already effort-stripped. */
    family?: string | null;
    /** Fresh per-account catalogs from loadAccountModels. */
    models?: AccountModelCatalog;
    nowMs?: number;
    /**
     * Local availability gate (provider-agy-installs §5 п.2): the only
     * place the install binding matters — a label this predicate rejects
     * never becomes a candidate, exactly like a parked account.
     */
    locallyAvailable?: (label: string) => boolean;
  },
): AccountHome | null {
  const now = options?.nowMs ?? Date.now();
  const family = options?.family ?? null;
  const models = options?.models ?? {};
  const locallyAvailable = options?.locallyAvailable;
  const entryOf = (label: string): AccountLedgerEntry | undefined =>
    Object.hasOwn(ledger.accounts, label) ? ledger.accounts[label] : undefined;
  const priorityOf = (a: AccountHome): number =>
    accountPriority(entryOf(a.label));
  const cooldown = (a: AccountHome): number =>
    effectiveCooldownUntilMs(entryOf(a.label), family);
  const stateOf = (a: AccountHome): AccountModelState =>
    family === null
      ? "supports"
      : accountModelState(
          Object.hasOwn(models, a.label) ? models[a.label] : undefined,
          family,
          now,
        );

  let candidates = accounts.filter(
    (a) =>
      a.label !== excludeLabel &&
      priorityOf(a) > 0 &&
      entryOf(a.label)?.parkedReason === undefined &&
      (locallyAvailable === undefined || locallyAvailable(a.label)) &&
      stateOf(a) !== "unsupported",
  );
  if (candidates.length === 0) {
    return null;
  }
  if (family !== null) {
    // A catalog-less account counts as suitable only when no available
    // account carries the family in its own catalog (§2.3).
    const knownSupport = candidates.filter((a) => stateOf(a) === "supports");
    if (knownSupport.some((a) => cooldown(a) <= now)) {
      candidates = knownSupport;
    }
  }

  const available = candidates.filter((a) => cooldown(a) <= now);
  if (available.length > 0) {
    const maxPriority = Math.max(...available.map(priorityOf));
    const tier = available.filter((a) => priorityOf(a) === maxPriority);
    tier.sort(
      (a, b) =>
        (entryOf(a.label)?.lastUsedMs ?? 0) -
          (entryOf(b.label)?.lastUsedMs ?? 0) ||
        a.label.localeCompare(b.label),
    );
    return tier[0];
  }

  // All candidates are cooling down: fallback to the account whose window
  // opens first within the highest present tier.
  const maxPriority = Math.max(...candidates.map(priorityOf));
  const tier = candidates.filter((a) => priorityOf(a) === maxPriority);
  tier.sort(
    (a, b) =>
      cooldown(a) - cooldown(b) ||
      (entryOf(a.label)?.lastUsedMs ?? 0) -
        (entryOf(b.label)?.lastUsedMs ?? 0) ||
      a.label.localeCompare(b.label),
  );
  return tier[0];
}

export function accountByLabel(
  accounts: AccountHome[],
  label: string | null | undefined,
): AccountHome | null {
  if (!label) {
    return null;
  }
  return accounts.find((a) => a.label === label) ?? null;
}

// ---------------------------------------------------------------------------
// Eligibility parking. agy refuses accounts that fail Google's Antigravity
// eligibility check (region or verification); such an account is parked for a
// long cooldown, and a breaker stops mass-parking when the real cause is the
// egress, not the accounts.
// ---------------------------------------------------------------------------

/** A network failure during the eligibility check alone is not an auth failure. */
export function isAccountIneligible(message: string): boolean {
  return /not eligible for Antigravity|verify your account/iu.test(message);
}

/**
 * An eligibility refusal that asks the owner to verify the account: a
 * "verify your account" request (with or without "to continue") or an
 * accounts.google.com link. Such a refusal needs a browser sign-in, so it
 * parks permanently like validation-required — never on a cooldown clock
 * (§2.3 п.11, решение владельца 19.11).
 */
const VERIFICATION_REQUEST_PATTERN =
  /verify your account|https:\/\/accounts\.google\.com\//iu;

export function hasVerificationRequest(message: string): boolean {
  return VERIFICATION_REQUEST_PATTERN.test(message);
}

/**
 * Signatures of a dead Google sign-in: the account's OAuth session was
 * revoked or expired and every session request fails auth_required (agy
 * logs "Silent sign-in failed" / "not logged into Antigravity" alongside).
 * Not quota, not eligibility — the account is parked until re-login.
 */
const AUTH_DEAD_PATTERN =
  /auth_required|authentication required|silent sign-in failed|not logged into antigravity|error getting token source/iu;

export function isAuthDead(message: string): boolean {
  return AUTH_DEAD_PATTERN.test(message);
}

/** Extract one eligibility diagnostic, excluding earlier quota/tool chatter. */
export function ineligibleStderrBlock(stderr: string): string | null {
  const lines = stderr.replace(/\u001b\[[0-9;]*m/gu, "")
    .split(/\r?\n/u).map((line) => line.trim());
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/Eligibility check failed/iu.test(lines[index]) ||
        (start === -1 && isAccountIneligible(lines[index]))) {
      start = index;
    }
  }
  if (start === -1) return null;
  const tail = lines.slice(start);
  let end = tail.findIndex((line) => /https:\/\/accounts\.google\.com\//u.test(line));
  if (end === -1) {
    // Location has no URL. End at the last eligibility instruction, not at
    // unrelated shutdown chatter; preserve intermediate diagnostic lines.
    end = 0;
    tail.forEach((line, index) => {
      if (isAccountIneligible(line) || /^Alternatively,/iu.test(line)) end = index;
    });
  }
  const message = tail.slice(0, end + 1).join("\n");
  return isAccountIneligible(message) ? message : null;
}

/** Read per failure so operators can disable parking without a bridge restart. */
export function ineligibleCooldownMs(location: boolean): number {
  const variable = location ? "AGY_LOCATION_COOLDOWN_MS" : "AGY_INELIGIBLE_COOLDOWN_MS";
  const raw = Number(process.env[variable]);
  return Number.isFinite(raw) && raw >= 0 ? raw : (location ? 7_200_000 : 86_400_000);
}

export function ineligibleBreakerWindowMs(): number {
  const raw = Number(process.env.AGY_INELIGIBLE_BREAKER_WINDOW_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 600_000;
}

export function ineligibleBreakerMax(): number {
  const raw = Number(process.env.AGY_INELIGIBLE_BREAKER_MAX);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 3;
}


/**
 * Create one pool entry from a Google OAuth refresh grant (the shape the
 * opencode antigravity plugin and cliproxy auth files both carry). The
 * access token is left empty with a stale expiry: agy refreshes it from the
 * refresh token on first use.
 */
export function writeAccountHome(
  dataDir: string,
  label: string,
  refreshToken: string,
  accessToken = "",
): string {
  if (
    !/^[A-Za-z0-9._@+-]+$/u.test(label) ||
    label === "." ||
    label === ".."
  ) {
    throw new Error(`unsafe account label: ${label}`);
  }
  const home = join(accountsDir(dataDir), label);
  const cliDir = join(home, ".gemini", "antigravity-cli");
  mkdirSync(cliDir, { recursive: true });
  const token = {
    auth_method: "consumer",
    token: {
      access_token: accessToken,
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry: "2000-01-01T00:00:00Z",
    },
  };
  writeFileSync(join(cliDir, "antigravity-oauth-token"), `${JSON.stringify(token)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return home;
}

/** True when too many accounts were parked inside the breaker window — the
 * egress looks guilty, not the accounts, so no more parking. tos-disabled
 * and validation-required parkings are the account's own ban/verification
 * (§2.3 пп. 7, 11): they neither feed the count nor are held back by an
 * open breaker. */
export function checkIneligibleBreaker(ledger: AccountsLedger, nowMs = Date.now()): boolean {
  const windowMs = ineligibleBreakerWindowMs();
  const parkedCount = Object.values(ledger.accounts).filter(
    (entry) =>
      entry.parkedReason !== "tos-disabled" &&
      entry.parkedReason !== "validation-required" &&
      typeof entry.ineligibleAtMs === "number" &&
      entry.ineligibleAtMs > nowMs - windowMs &&
      entry.ineligibleAtMs <= nowMs,
  ).length;
  return parkedCount >= ineligibleBreakerMax();
}

// ---------------------------------------------------------------------------
// Terms-of-Service parking (spec §2.3). Distinct from eligibility/auth-dead:
// Google disabled the account itself, so there is no automatic retry and no
// cooldown clock — the account is excluded from selection until an operator
// manually clears the mark.
// ---------------------------------------------------------------------------

/**
 * Signature of a Google ToS account disable
 * ("This service has been disabled in this account for violation of Terms
 * of Service"). Kept here with the other failure signatures so the
 * stream-json and ACP paths classify it identically.
 */
const TOS_DISABLED_PATTERN =
  /disabled in this account for violation of terms of service/iu;

export function isTosDisabled(message: string): boolean {
  return TOS_DISABLED_PATTERN.test(message);
}

/**
 * Signature of Google's 403 PERMISSION_DENIED / VALIDATION_REQUIRED
 * ("Verify your account to continue"): the account itself needs a manual
 * verification in a browser — not quota, not ToS, not auth-dead, and not
 * plain eligibility (it parks permanently like tos-disabled, §2.3 п.11).
 * agy reports it two ways: the 403 reason in its log and the literal
 * "⚠ Verification Required" inside the agent message text.
 */
const VALIDATION_REQUIRED_PATTERN =
  /validation_required|verify your account to continue|⚠\uFE0F?\s*verification required/iu;

export function isValidationRequired(message: string): boolean {
  return VALIDATION_REQUIRED_PATTERN.test(message);
}

/**
 * §2.3 п.11 (ревизия 13.1): inside streamed agent output only the exact
 * agy form counts — a message whose trimmed content IS the
 * "⚠ Verification Required" marker and nothing substantial after it.
 * Ordinary prose mentioning these words (a quote, a discussion of the
 * error itself) never triggers parking; the wide VALIDATION_REQUIRED
 * pattern above stays reserved for real error strings.
 */
const AGENT_VALIDATION_MESSAGE_PATTERN =
  /^⚠\uFE0F?\s*Verification Required\.?\s*$/iu;

export function isAgentValidationMessage(text: string): boolean {
  return AGENT_VALIDATION_MESSAGE_PATTERN.test(text.trim());
}

/**
 * §2.3 п.13: agy also reports an exhausted quota window as ordinary agent
 * text — the whole message is one line, "⚠ Individual quota reached. Please
 * upgrade your subscription to increase your limits. Resets in 127h43m16s."
 * — and closes the turn cleanly, so no provider.error ever reaches the
 * rotation. Only that exact shape of the CURRENT message counts: it starts
 * with the marker and stays a single short line. Prose that merely mentions
 * the words must reach the user.
 */
// agy words this refusal several ways and keeps adding new ones:
// "⚠ Individual quota reached…" (Gemini), "⚠ Third-party quota reached…"
// (Claude/GPT, quota group "3p") and, since agy 1.5.30, "⚠ 5-hour
// third-party usage limit reached. Switch to Gemini models or wait for your
// limit to reset. Resets in 4h15m11s." Each wording the wrapper missed left a
// thread answering the refusal on an exhausted account instead of rotating to
// a sibling. Every head so far reads [window] [scope] <kind>, so the
// full-message pattern and the streaming-prefix pattern below are both
// generated from that grammar. "#" in a head stands for a number ("5-hour").
export const AGENT_QUOTA_HEAD_WINDOWS: readonly string[] = [
  "",
  "#-minute ",
  "#-hour ",
  "#-day ",
  "#-week ",
  "hourly ",
  "daily ",
  "weekly ",
  "monthly ",
];
const AGENT_QUOTA_HEAD_SCOPES: readonly string[] = ["", "individual ", "third-party "];
export const AGENT_QUOTA_HEAD_KINDS: readonly string[] = [
  "quota reached",
  "quota exceeded",
  "quota exhausted",
  "usage limit reached",
  "usage limit exceeded",
  "rate limit reached",
  "rate limit exceeded",
  "limit reached",
];
export const AGENT_QUOTA_HEADS: readonly string[] = AGENT_QUOTA_HEAD_WINDOWS.flatMap(
  (window) =>
    AGENT_QUOTA_HEAD_SCOPES.flatMap((scope) =>
      AGENT_QUOTA_HEAD_KINDS.map((kind) => `${window}${scope}${kind}`),
    ),
);

/** One head character as regex source: "#" is a number, " " any whitespace run. */
function quotaHeadToken(ch: string): string {
  if (ch === "#") {
    return "\\d+";
  }
  if (ch === " ") {
    return "\\s+";
  }
  return ch;
}

const AGENT_QUOTA_MESSAGE_PATTERN = new RegExp(
  `^⚠\\uFE0F?\\s*(?:${AGENT_QUOTA_HEADS.map((head) =>
    [...head].map(quotaHeadToken).join(""),
  ).join("|")})\\b[^\\n]{0,300}$`,
  "iu",
);

export function isAgentQuotaMessage(text: string): boolean {
  return AGENT_QUOTA_MESSAGE_PATTERN.test(text.trim());
}

/**
 * §2.3 п.15 (ревизия 19 — PLUG-354): agy interrupted stream service message.
 * Emitted by agy on turn/steer when active stream was interrupted.
 * Only the exact single-line form counts.
 */
export const AGENT_INTERRUPTED_MESSAGE_PATTERN =
  /^\s*⚠\uFE0F?\s*The stream was interrupted\.\s*Please continue the task you were working on\.?\s*$/iu;

export function isAgentInterruptedMessage(text: string): boolean {
  return AGENT_INTERRUPTED_MESSAGE_PATTERN.test(text.trim());
}

/**
 * §2.3 п.13 (ревизия 18) & п.15 (ревизия 19): prefix patterns for quota, validation,
 * and stream interrupted markers.
 * Matched strictly character-by-character to hold candidate chunks before
 * they leak to the client stream.
 */
type QuotaHeadTrie = Map<string, QuotaHeadTrie>;

/**
 * Regex source matching every prefix of every quota head, character by
 * character like the validation and interrupted prefixes below: each
 * continuation is optional, so a chunk is held only while it can still turn
 * into a head ("⚠ Third-par", "⚠ 5-hour third-pa"), and "⚠ Note:" or
 * "⚠ Third party" diverge at once.
 */
function quotaHeadPrefixSource(heads: readonly string[]): string {
  const root: QuotaHeadTrie = new Map();
  for (const head of heads) {
    let node = root;
    for (const ch of head.toLowerCase()) {
      const token = quotaHeadToken(ch);
      let next = node.get(token);
      if (next === undefined) {
        next = new Map();
        node.set(token, next);
      }
      node = next;
    }
  }
  const emit = (node: QuotaHeadTrie): string =>
    node.size === 0
      ? ""
      : `(?:${[...node].map(([token, child]) => token + emit(child)).join("|")})?`;
  return emit(root);
}

export const AGENT_QUOTA_PREFIX_PATTERN = new RegExp(
  `^\\s*⚠\\uFE0F?\\s*${quotaHeadPrefixSource(AGENT_QUOTA_HEADS)}$`,
  "iu",
);

export const AGENT_VALIDATION_PREFIX_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:v(?:e(?:r(?:i(?:f(?:i(?:c(?:a(?:t(?:i(?:o(?:n(?:\s+(?:r(?:e(?:q(?:u(?:i(?:r(?:e(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/iu;

export const AGENT_INTERRUPTED_PREFIX_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:t(?:h(?:e(?:\s+(?:s(?:t(?:r(?:e(?:a(?:m(?:\s+(?:w(?:a(?:s(?:\s+(?:i(?:n(?:t(?:e(?:r(?:r(?:u(?:p(?:t(?:e(?:d(?:\.(?:\s*(?:p(?:l(?:e(?:a(?:s(?:e(?:\s+(?:c(?:o(?:n(?:t(?:i(?:n(?:u(?:e(?:\s+(?:t(?:h(?:e(?:\s+(?:t(?:a(?:s(?:k(?:\s+(?:y(?:o(?:u(?:\s+(?:w(?:e(?:r(?:e(?:\s+(?:w(?:o(?:r(?:k(?:i(?:n(?:g(?:\s+(?:o(?:n(?:\.?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/iu;

/**
 * §2.3 п.13 (ревизия 18) & п.15 (ревизия 19): checks whether text accumulated so far in the current
 * text segment is a valid candidate for an agy refusal marker or stream interrupted message.
 * Chunks are buffered while:
 * 1) text after trimStart() is empty (leading whitespace/newlines), OR
 * 2) text matches quota, validation, or interrupted prefix pattern, OR
 * 3) text matches full quota, validation, or interrupted message and stays <= 300 chars.
 * Any newline followed by a non-whitespace character is a divergence.
 */
export function isAgentMarkerCandidate(text: string): boolean {
  const trimmedLeading = text.trimStart();
  if (trimmedLeading === "") {
    return true;
  }
  if (/\n\S/.test(trimmedLeading)) {
    return false;
  }
  if (
    AGENT_QUOTA_PREFIX_PATTERN.test(text) ||
    AGENT_VALIDATION_PREFIX_PATTERN.test(text) ||
    AGENT_INTERRUPTED_PREFIX_PATTERN.test(text)
  ) {
    return true;
  }
  if (
    (isAgentQuotaMessage(text) ||
      isAgentValidationMessage(text) ||
      isAgentInterruptedMessage(text)) &&
    trimmedLeading.length <= 300
  ) {
    return true;
  }
  return false;
}

/**
 * The far-future stamp a tos-disabled parking puts on cooldownUntilMs:
 * effectively permanent, but still readable by every "is this account in
 * cooldown" check that predates the mark.
 */
export const TOS_DISABLED_COOLDOWN_UNTIL_MS = 8_640_000_000_000_000;

/**
 * The account refused the requested model — "Unknown model ID" on
 * session/set_config_option|set_model or on session/prompt, and the
 * "not available for the current authentication method" variant. Not
 * quota: the refusal marks the family unsupported for that account in
 * accounts-models.json instead of cooling the whole account.
 */
const MODEL_REFUSAL_PATTERN =
  /unknown model id|not available for the current authentication method/iu;

export function isModelRefusal(message: string): boolean {
  return MODEL_REFUSAL_PATTERN.test(message);
}

// ---------------------------------------------------------------------------
// Per-account model catalog (spec §2.3, ADR-0030). accounts-models.json is
// instance-local (the keeper syncs accounts-state.json only): each record
// is what `agy --gemini-dir <home>/.gemini models` answered for that
// account, plus negative knowledge from in-flight refusals.
// ---------------------------------------------------------------------------

const ACCOUNTS_MODELS_FILE = "accounts-models.json";

/** Same lifetime as the merged provider model cache: six hours. */
export const ACCOUNT_MODELS_TTL_MS = 6 * 60 * 60 * 1000;

export interface AccountModelRecord {
  /** What `agy models` printed for this account. */
  raw: { id: string; displayName: string }[];
  /** Model families (effort suffix stripped) the account offers. */
  families: string[];
  /** family -> atMs of the latest in-flight refusal; fresh marks exclude. */
  unsupported: Record<string, number>;
  /** When the record was last (re)written. */
  atMs: number;
}

export type AccountModelCatalog = Record<string, AccountModelRecord>;

export type AccountModelState = "supports" | "unsupported" | "unknown";

const MODEL_EFFORT_SUFFIX =
  /-(none|low|medium|high|xhigh|ultra|ultracode|max)$/u;

/** The family a model id belongs to: the id minus an effort suffix (§8). */
export function modelFamilyOf(model: string): string {
  const base = model.replace(MODEL_EFFORT_SUFFIX, "");
  return base.length > 0 ? base : model;
}

/**
 * Per-account model records keyed by label. A record older than the
 * six-hour TTL is STILL returned (§2.3 п.1): it stays valid for selection
 * until a successful poll replaces it — callers that schedule refreshes
 * compare `atMs` themselves. Unsupported marks past the TTL are pruned;
 * each mark has its own lifetime (see accountModelState).
 */
export function loadAccountModels(dataDir: string): AccountModelCatalog {
  const parsed =
    readJsonFile<{ accounts?: AccountModelCatalog }>(
      join(dataDir, ACCOUNTS_MODELS_FILE),
    )?.accounts ?? {};
  const now = Date.now();
  const out: AccountModelCatalog = {};
  for (const [label, rec] of Object.entries(parsed)) {
    if (
      rec === null ||
      typeof rec !== "object" ||
      !Array.isArray(rec.raw) ||
      !Array.isArray(rec.families) ||
      typeof rec.atMs !== "number"
    ) {
      continue;
    }
    const unsupported: Record<string, number> = {};
    for (const [family, atMs] of Object.entries(rec.unsupported ?? {})) {
      if (typeof atMs === "number" && now - atMs <= ACCOUNT_MODELS_TTL_MS) {
        setOwn(unsupported, family, atMs);
      }
    }
    setOwn(out, label, {
      raw: rec.raw.filter(
        (e): e is { id: string; displayName: string } =>
          typeof e === "object" && e !== null && typeof e.id === "string",
      ).map((e) => ({
        id: e.id,
        displayName:
          typeof e.displayName === "string" ? e.displayName : e.id,
      })),
      families: rec.families.filter((f): f is string => typeof f === "string"),
      unsupported,
      atMs: rec.atMs,
    });
  }
  return out;
}

function writeAccountModels(
  dataDir: string,
  mutate: (accounts: AccountModelCatalog) => void,
): void {
  const path = join(dataDir, ACCOUNTS_MODELS_FILE);
  const accounts = { ...(readJsonFile<{ accounts?: AccountModelCatalog }>(path)?.accounts ?? {}) };
  mutate(accounts);
  try {
    writePoolJson(path, { accounts });
  } catch {
    // Instance-local file: a write failure must never take the bridge down.
  }
}

/**
 * Merge-on-save a fresh poll for one account: raw/families/atMs are
 * authoritative for the label, but the unsupported marks union with what
 * sits on disk — a parallel wrapper's in-flight refusal must survive.
 * Callers pass a non-empty raw only: an empty or failed poll never
 * overwrites a previous valid record.
 */
export function saveAccountModelRecord(
  dataDir: string,
  label: string,
  raw: { id: string; displayName: string }[],
): void {
  writeAccountModels(dataDir, (accounts) => {
    const previous = Object.hasOwn(accounts, label) ? accounts[label] : undefined;
    setOwn(accounts, label, {
      raw,
      families: [...new Set(raw.map((e) => modelFamilyOf(e.id)))],
      unsupported: { ...(previous?.unsupported ?? {}) },
      atMs: Date.now(),
    });
  });
}

/**
 * An in-flight refusal says this account does not serve the family —
 * persist it so the next pick (this rotation included) skips the account
 * for that family. The mark survives later poll writes
 * (saveAccountModelRecord unions it), and a never-polled account gets a
 * raw-empty record that still reads as "unknown" for every other family.
 */
export function markAccountModelUnsupported(
  dataDir: string,
  label: string,
  family: string,
): void {
  writeAccountModels(dataDir, (accounts) => {
    const previous = Object.hasOwn(accounts, label) ? accounts[label] : undefined;
    const unsupported = { ...(previous?.unsupported ?? {}) };
    setOwn(unsupported, family, Date.now());
    setOwn(accounts, label, {
      raw: previous?.raw ?? [],
      families: previous?.families ?? [],
      unsupported,
      // A refusal is negative knowledge, not a fresh poll: re-stamping
      // Date.now() would validate a stale record for another TTL and
      // silence the refresh queue. A never-polled account gets atMs 0 —
      // stale on arrival, so the lazy probe still runs (§2.3 п.1).
      atMs: previous?.atMs ?? 0,
    });
  });
}

/**
 * An account's standing for a model family:
 * - "supports": a live catalog names the family and no fresh refusal mark
 *   contradicts it;
 * - "unsupported": a fresh unsupported mark, or the family is absent from
 *   a catalog that did answer (`raw` non-empty);
 * - "unknown": never polled, or the record carries refusal marks only.
 */
export function accountModelState(
  record: AccountModelRecord | undefined,
  family: string,
  nowMs: number,
): AccountModelState {
  if (record === undefined) {
    return "unknown";
  }
  const marked = Object.hasOwn(record.unsupported, family)
    ? record.unsupported[family]
    : undefined;
  if (typeof marked === "number" && nowMs - marked <= ACCOUNT_MODELS_TTL_MS) {
    return "unsupported";
  }
  if (record.families.includes(family)) {
    return "supports";
  }
  return record.raw.length > 0 ? "unsupported" : "unknown";
}
