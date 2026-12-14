import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  effectiveCooldownUntilMs, markAccountCooldown, markAccountIneligible, markAccountQuotaCooldown,
  reconcileAccountQuotaCooldown, saveLedger, TOS_DISABLED_COOLDOWN_UNTIL_MS as sentinel,
} from "./src/accounts.ts";
import { loadPoolLedger, mutatePoolState, readPoolState } from "./src/pool-state.ts";

const shared = "accounts-state.json";
const pins = "conversations-state.json";
const overlay = "accounts-overlay.json";
const now = Date.now();
const W = now + 6_000;
const Q = now + 12_000;
const H = now + 60_000;
const quota = "⚠ 5-hour third-party usage limit reached";
const row = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });
const json = (dir, filename) => JSON.parse(readFileSync(join(dir, filename), "utf8"));
const put = (dir, filename, data) => writeFileSync(join(dir, filename), JSON.stringify(data));
const owner = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-v2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const home = (dir, label) => {
  const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), "fake");
};
const prefix = ({ accounts }) => accounts.map(({ label }) => label);
const read = (dir, label) => readPoolState(dir).accounts.find((account) => account.label === label).entry;
const gemini = (entry) => effectiveCooldownUntilMs(entry, "gemini-carbon");
const thirdParty = (entry) => effectiveCooldownUntilMs(entry, "claude-sonnet");
const migrate = (dir) => saveLedger(dir, loadPoolLedger(dir));

test("v1 ordering, projection, default config, own keys and legacy pins", (t) => {
  const dir = owner(t);
  const old = {
    fast: row({ priority: 20, lastUsedMs: 11, cooldownUntilMs: H, install: "main", custom: { flag: true } }),
    explicit: row({ priority: 10, lastUsedMs: 3 }),
    default: row({ lastUsedMs: 3 }),
    fractional: row({ priority: 3.5, lastUsedMs: 4 }),
    wrong: row({ priority: "50", lastUsedMs: 5 }),
    low: row({ priority: 5 }),
    disabled: row({ priority: 0 }),
    archived: row({ priority: 30 }),
    ["__proto__"]: row({ priority: -4, lastUsedMs: 2 }),
    constructor: row({ priority: 10, lastUsedMs: 2 }),
  };
  for (const label of Object.keys(old).filter((label) => label !== "archived")) home(dir, label);
  home(dir, "new");
  put(dir, shared, { schemaVersion: 1, accounts: old, conversations: { legacy: "fast", local: "fast" } });
  put(dir, pins, { conversations: { local: "disabled" } });
  const expected = ["fast", "new", "__proto__", "constructor", "default", "explicit", "fractional", "wrong", "low", "disabled"];
  const status = readPoolState(dir);
  assert.deepEqual(prefix(status), expected);
  assert.deepEqual(status.pool, { accountSelection: "stay", switchThreshold: 0.98 });
  assert.equal(json(dir, shared).schemaVersion, 1);
  assert.deepEqual(json(dir, pins).conversations, { legacy: "fast", local: "disabled" });

  migrate(dir);
  const migrated = json(dir, shared);
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.routingRevision, 0);
  assert.equal(migrated.accounts.archived.inventoryPresent, false);
  assert.equal(migrated.accounts.archived.order, 11);
  assert.deepEqual(migrated.conversations, { legacy: "fast", local: "fast" });
  assert.deepEqual(migrated.accounts.fast.custom, { flag: true });
  assert.equal(migrated.accounts.fast.install, "main");
  assert.equal(migrated.accounts.disabled.enabled, false);
  assert.equal(migrated.accounts.disabled.legacyPriority, 0);
  for (const [index, label] of expected.entries()) {
    const entry = migrated.accounts[label];
    assert.equal(entry.order, index + 1);
    assert.equal(entry.priority, label === "disabled" ? 0 : 11 - index);
    assert.equal(Object.hasOwn(entry, "legacyPriority"), ["fast", "explicit", "low", "disabled", "constructor"].includes(label));
  }

  // The external usage reader only consumes this accounts envelope and these numbers.
  const usageBar = (value) => Object.fromEntries(Object.entries(value.accounts).map(([label, entry]) =>
    [label, { cooldown: entry.cooldownUntilMs ?? 0, used: entry.lastUsedMs ?? 0 }]));
  for (const label of Object.keys(old)) {
    assert.deepEqual(usageBar(migrated)[label], usageBar({ accounts: old })[label]);
  }
  migrate(dir);
  assert.deepEqual(json(dir, shared), migrated);
  home(dir, "archived");
  home(dir, "newer");
  rmSync(join(dir, "accounts", "fast"), { recursive: true });
  rmSync(join(dir, "accounts", "low", ".gemini"), { recursive: true });
  migrate(dir);
  assert.deepEqual(prefix(readPoolState(dir)), [...expected.slice(1), "archived", "newer"]);
  assert.equal(json(dir, shared).accounts.fast.order, 12);
  assert.equal(json(dir, shared).routingRevision, 1);
  assert.equal(readPoolState(dir).accounts.find(({ label }) => label === "low").locallyAvailable, false);
});

test("unknown versions, malformed JSON, invalid v2 fields or positions never get replaced", (t) => {
  const dir = owner(t);
  home(dir, "a");
  home(dir, "b");
  migrate(dir);
  const base = json(dir, shared);
  const variants = [
    { ...base, schemaVersion: 3 }, { ...base, schemaVersion: "2" }, { ...base, accounts: [] },
    { ...base, pool: { accountSelection: "other", switchThreshold: 0.98 } },
    { ...base, pool: { accountSelection: "stay", switchThreshold: "0.98" } },
    ...[
      { order: 2 }, { order: 3 }, { enabled: 1 }, { cooldownUntilMs: "10" }, { inventoryPresent: false },
      { parkedUntilMs: H }, { enabledEpoch: -1 }, { adminEpochs: { whole: 0.5 } },
      { quotaCooldownWindows: { gemini: { source: "typed", held: null, required: [] } } },
    ].map((patch) => ({ ...base, accounts: { ...base.accounts, a: { ...base.accounts.a, ...patch } } })),
    ...["", "x/y", "x\\y", ".", "..", "x\0y"].map((label) => ({ accounts: { [label]: row() } })),
  ];
  for (const bytes of ["{", "null", ...variants.map((value) => JSON.stringify(value))]) {
    writeFileSync(join(dir, shared), bytes);
    assert.throws(() => readPoolState(dir), { code: "INVALID_STATE" });
    assert.throws(() => mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: false }), { code: "INVALID_STATE" });
    assert.equal(readFileSync(join(dir, shared), "utf8"), bytes);
  }
  base.accounts.a.priority = 777;
  put(dir, shared, base);
  migrate(dir);
  assert.equal(json(dir, shared).accounts.a.priority, 2);
});

test("legacy reconciliation preserves the independent whole-account timer", (t) => {
  const dir = owner(t);
  home(dir, "a");
  const same = row({ cooldownUntilMs: W, quotaCooldowns: { gemini: W, "3p": W }, lastError: quota });
  const higher = row({ cooldownUntilMs: Q, quotaCooldowns: { gemini: W, "3p": Q }, lastError: quota });
  for (const [fixture, action, shadow, whole, geminiUntil, claudeUntil] of [
    [same, "clear", undefined, W, W, W],
    [{ ...same, ineligibleAtMs: now }, "clear", undefined, W, W, W],
    [higher, "clear", undefined, W, W, Q],
    [higher, "usage", undefined, W, W, Q],
    [higher, "clear", { ...higher, quotaCooldowns: { "3p": Q } }, W, W, Q],
    [higher, "none", { ...higher, quotaCooldowns: { "3p": Q } }, W, W, Q],
    [row({ cooldownUntilMs: Q, lastError: quota }), "clear", undefined, Q, Q, Q],
    [{ ...higher, cooldownUntilMs: H }, "clear", undefined, H, H, H],
    [{ ...higher, lastError: "location not supported" }, "clear", undefined, Q, Q, Q],
    [{ ...higher, lastError: null }, "clear", undefined, Q, Q, Q],
    [{ ...higher, lastError: "try again later" }, "clear", undefined, Q, Q, Q],
    [{ ...higher, lastError: "Resets in 1h" }, "clear", undefined, Q, Q, Q],
    [{ ...higher, lastError: `${quota} authentication required` }, "clear", undefined, Q, Q, Q],
    [{ ...higher, quotaCooldowns: { "3p": Q } }, "clear", undefined, 0, 0, Q],
  ]) {
    put(dir, shared, { accounts: { a: fixture } });
    put(dir, overlay, { accounts: shadow ? { a: { ...shadow, writtenMs: now, cooldownReconciledAtMs: now } } : {} });
    if (action === "clear") mutatePoolState(dir, { kind: "clearCooldown", label: "a", group: "gemini" });
    else if (action === "usage") {
      const ledger = loadPoolLedger(dir);
      assert.equal(reconcileAccountQuotaCooldown(ledger, "a", { geminiResetAtMs: 0, threePartyResetAtMs: Q }, 0, now), true);
      saveLedger(dir, ledger);
    } else migrate(dir);
    const entry = read(dir, "a");
    assert.equal(entry.wholeAccountCooldownUntilMs ?? 0, whole);
    assert.equal(entry.quotaCooldowns?.gemini ?? 0, 0);
    assert.equal(gemini(entry), geminiUntil);
    assert.equal(thirdParty(entry), claudeUntil);
  }
});

test("stale legacy overlays contribute neither parking nor breaker timestamps", (t) => {
  const dir = owner(t);
  home(dir, "a");
  put(dir, shared, { accounts: { a: row({ lastUsedMs: now }) } });
  put(dir, overlay, { accounts: { a: row({
    writtenMs: now - 1, ineligibleAtMs: now, lastUsedMs: now - 1,
    parkedReason: "tos-disabled", cooldownUntilMs: sentinel,
  }) } });
  migrate(dir);
  const entry = read(dir, "a");
  assert.equal(entry.lastUsedMs, now);
  assert.equal(entry.ineligibleAtMs, undefined);
  assert.equal(entry.parkedReason, undefined);
  assert.equal(entry.cooldownUntilMs, 0);
});

test("parking sentinel migrates as a pair, and unpark preserves breaker, pin, install and whole", (t) => {
  const dir = owner(t);
  home(dir, "a");
  for (const reason of ["tos-disabled", "validation-required", "auth-dead", "legacy-unknown"]) {
    for (const withSentinel of [true, false]) {
      put(dir, shared, { accounts: { a: row({
        install: "pinned-install", lastError: "session start failed", ineligibleAtMs: now,
        parkedReason: reason, cooldownUntilMs: withSentinel ? sentinel : Q,
        quotaCooldowns: { gemini: W, "3p": withSentinel ? sentinel : Q },
      }) }, conversations: { pinned: "a" } });
      put(dir, overlay, { accounts: {} });
      migrate(dir);
      const old = read(dir, "a");
      assert.equal(old.parkedUntilMs, withSentinel ? sentinel : 0);
      assert.equal(old.wholeAccountCooldownUntilMs, withSentinel ? 0 : Q);
      assert.equal(old.quotaCooldowns?.gemini, W);
      assert.equal(old.quotaCooldowns?.["3p"] ?? 0, withSentinel ? 0 : Q);
      mutatePoolState(dir, { kind: "unpark", label: "a" });
      const entry = read(dir, "a");
      assert.equal(entry.parkedReason, undefined);
      assert.equal(entry.parkedUntilMs, 0);
      assert.equal(entry.wholeAccountCooldownUntilMs, old.wholeAccountCooldownUntilMs);
      assert.deepEqual(entry.quotaCooldowns, old.quotaCooldowns);
      assert.equal(entry.fieldRevs.parked, 1);
      assert.equal(entry.adminEpochs.parked, 1);
      assert.equal(entry.ineligibleAtMs, now);
      assert.equal(entry.install, "pinned-install");
      assert.equal(json(dir, pins).conversations.pinned, "a");
    }
  }
});

test("administration reorders disabled and parked entries and changes only the requested fields", (t) => {
  const dir = owner(t);
  for (const label of ["a", "b", "c"]) home(dir, label);
  put(dir, shared, { accounts: { b: row({ priority: 0 }) } });
  migrate(dir);
  let ledger = loadPoolLedger(dir);
  markAccountCooldown(ledger, "c", W, "session start failed");
  markAccountQuotaCooldown(ledger, "c", Q, quota, "claude-sonnet");
  markAccountQuotaCooldown(ledger, "c", H, quota, "gemini-carbon");
  markAccountIneligible(ledger, "c", { parkedReason: "validation-required" });
  saveLedger(dir, ledger);
  const order = (label, position) => prefix(mutatePoolState(dir, { kind: "setPriority", label, order: position }));
  assert.deepEqual(order("b", 1), ["b", "a", "c"]);
  assert.deepEqual(order("b", 2), ["a", "b", "c"]);
  assert.deepEqual(order("b", 3), ["a", "c", "b"]);
  assert.deepEqual(prefix(mutatePoolState(dir, { kind: "reorder", labels: ["c", "b", "a"] })), ["c", "b", "a"]);
  for (const value of [0, 4, 1.5, NaN]) assert.throws(() => order("c", value), { code: "INVALID_ARGUMENT" });
  for (const labels of [["a", "a", "b"], ["a", "z", "b"], ["a"]]) {
    assert.throws(() => mutatePoolState(dir, { kind: "reorder", labels }), { code: "INVALID_ARGUMENT" });
  }
  assert.throws(() => order("constructor", 1), { code: "ACCOUNT_NOT_FOUND" });
  const rev = readPoolState(dir).routingRevision;
  assert.equal(mutatePoolState(dir, { kind: "setEnabled", label: "b", enabled: false }, rev).routingRevision, rev);
  assert.equal(mutatePoolState(dir, { kind: "setEnabled", label: "b", enabled: true }, rev).routingRevision, rev + 1);
  assert.equal(read(dir, "b").order, 2);
  assert.equal(read(dir, "b").enabledEpoch, 1);
  assert.throws(() => mutatePoolState(dir, { kind: "setEnabled", label: "b", enabled: false }, rev), { code: "STALE_REVISION" });

  const setThreshold = (value) => mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value });
  for (const value of [NaN, Infinity, -0.01, 1.01, "0.5"]) assert.throws(() => setThreshold(value), { code: "INVALID_ARGUMENT" });
  assert.equal(setThreshold(0).pool.switchThreshold, 0);
  assert.equal(setThreshold(1).pool.switchThreshold, 1);

  const persisted = json(dir, shared);
  const evidence = { source: "typed", held: [{ bucketId: "5h", untilMs: Q }], required: [{ durationMs: 18_000_000 }] };
  persisted.accounts.c.quotaCooldownWindows = { gemini: { ...evidence }, "3p": evidence };
  put(dir, shared, persisted);
  const clear = (group) => mutatePoolState(dir, { kind: "clearCooldown", label: "c", group });
  const parked = read(dir, "c").fieldRevs.parked;
  clear("gemini");
  assert.equal(gemini(read(dir, "c")), W);
  assert.equal(thirdParty(read(dir, "c")), Q);
  assert.deepEqual(read(dir, "c").quotaCooldownWindows, { "3p": evidence });
  clear("3p");
  assert.equal(thirdParty(read(dir, "c")), W);
  clear("all");
  const final = read(dir, "c");
  assert.equal(final.cooldownUntilMs, 0);
  assert.equal(final.parkedReason, "validation-required");
  assert.equal(final.fieldRevs.parked, parked);
  assert.deepEqual(final.adminEpochs, { gemini: 2, "3p": 2, whole: 1 });
});
