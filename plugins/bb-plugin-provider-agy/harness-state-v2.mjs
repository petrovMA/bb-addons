import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import {
  effectiveCooldownUntilMs, loadLedger, markAccountCooldown, markAccountIneligible, markAccountQuotaCooldown,
  markAccountUse, reconcileAccountQuotaCooldown, rememberConversation, saveLedger,
  TOS_DISABLED_COOLDOWN_UNTIL_MS as sentinel,
} from "./src/accounts.ts";
import {
  isVersionedLedger, loadPoolLedger, mutatePoolState, readPoolState, updateAccountInstall,
} from "./src/pool-state.ts";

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
const whole = (entry) => entry.wholeAccountCooldownUntilMs ?? 0;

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
  assert.deepEqual(status.pool, { accountSelection: "lru", switchThreshold: 0.98 });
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
  // §3.1 п. 2: valid tiers carry over as is; missing, invalid and the old 0 get the default tier.
  const tiers = { fast: 20, low: 5, archived: 30 };
  for (const [index, label] of expected.entries()) {
    const entry = migrated.accounts[label];
    assert.equal(entry.order, index + 1);
    assert.equal(entry.priority, Object.hasOwn(tiers, label) ? tiers[label] : 10);
    assert.equal(entry.enabled, label !== "disabled");
    assert.equal(Object.hasOwn(entry, "legacyPriority"), false);
  }
  assert.equal(migrated.accounts.archived.priority, 30);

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
      { priority: 0 }, { priority: -1 }, { priority: 1.5 }, { priority: "10" }, { priority: undefined },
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
  // The tier is stored, never re-derived from the position.
  base.accounts.a.priority = 777;
  put(dir, shared, base);
  migrate(dir);
  assert.equal(json(dir, shared).accounts.a.priority, 777);
  assert.equal(json(dir, shared).accounts.a.order, base.accounts.a.order);
});

test("legacy reconciliation preserves the independent whole-account timer", (t) => {
  const dir = owner(t);
  home(dir, "a");
  const same = row({ cooldownUntilMs: W, quotaCooldowns: { gemini: W, "3p": W }, lastError: quota });
  const higher = row({ cooldownUntilMs: Q, quotaCooldowns: { gemini: W, "3p": Q }, lastError: quota });
  // §3.2 (r5): an aggregate the groups explain (C = max(G, P)) migrates to a
  // zero whole timer whatever the refusal cause; only C > max(G, P) is a whole
  // timer of its own. On v1 the overlay merges with shared by main's
  // loadLedger: a reconciled shadow supplies the aggregate and the groups.
  for (const [fixture, action, shadow, whole, geminiUntil, claudeUntil] of [
    [same, "clear", undefined, 0, 0, W],
    [{ ...same, ineligibleAtMs: now }, "clear", undefined, 0, 0, W],
    [higher, "clear", undefined, 0, 0, Q],
    [higher, "usage", undefined, 0, 0, Q],
    [higher, "clear", { ...higher, quotaCooldowns: { "3p": Q } }, 0, 0, Q],
    [higher, "none", { ...higher, quotaCooldowns: { "3p": Q } }, 0, 0, Q],
    [row({ cooldownUntilMs: Q, lastError: quota }), "clear", undefined, Q, Q, Q],
    [{ ...higher, cooldownUntilMs: H }, "clear", undefined, H, H, H],
    [{ ...higher, lastError: "location not supported" }, "clear", undefined, 0, 0, Q],
    [{ ...higher, lastError: null }, "clear", undefined, 0, 0, Q],
    [{ ...higher, lastError: "try again later" }, "clear", undefined, 0, 0, Q],
    [{ ...higher, lastError: "Resets in 1h" }, "clear", undefined, 0, 0, Q],
    [{ ...higher, lastError: `${quota} authentication required` }, "clear", undefined, 0, 0, Q],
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
        // Without the sentinel the aggregate is a whole timer of its own,
        // C = H > max(W, Q) (§3.2): C = max(G, P) would migrate to a zero one.
        parkedReason: reason, cooldownUntilMs: withSentinel ? sentinel : H,
        quotaCooldowns: { gemini: W, "3p": withSentinel ? sentinel : Q },
      }) }, conversations: { pinned: "a" } });
      put(dir, overlay, { accounts: {} });
      migrate(dir);
      const old = read(dir, "a");
      assert.equal(old.parkedUntilMs, withSentinel ? sentinel : 0);
      assert.equal(old.wholeAccountCooldownUntilMs, withSentinel ? 0 : H);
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

// r5 §3.1 п. 2, §3.2: an empty parkedReason is a parking. A v2 save of the
// parking sentinel with reason "" commits the parked pair; only an absent
// reason turns the sentinel into the whole-account timer. Owner and satellite.
test("a v2 save of the parking sentinel with an empty reason parks; an absent reason gives the whole timer", (t) => {
  for (const side of ["owner", "satellite"]) {
    for (const reason of ["", undefined]) {
      const what = `${side}, reason ${JSON.stringify(reason)}`;
      const dir = owner(t);
      home(dir, "x");
      home(dir, "y");
      put(dir, shared, { accounts: { x: row({ lastUsedMs: 5 }), y: row({ lastUsedMs: 7 }) } });
      mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 }, 0);
      if (side === "satellite") writeFileSync(join(dir, "pool-satellite"), "");
      const sharedBefore = readFileSync(join(dir, shared), "utf8");
      const ledger = loadLedger(dir);
      assert.equal(isVersionedLedger(ledger), true);
      if (reason !== undefined) markAccountIneligible(ledger, "x", { parkedReason: reason });
      markAccountCooldown(ledger, "x", sentinel, "account disabled");
      saveLedger(dir, ledger);
      const x = read(dir, "x");
      if (reason === "") {
        assert.equal(x.parkedReason, "", `${what}: the empty reason is kept`);
        assert.equal(x.parkedUntilMs, sentinel, `${what}: parked until the sentinel`);
        assert.equal(whole(x), 0, `${what}: no whole timer`);
      } else {
        assert.equal(x.parkedReason, undefined, what);
        assert.equal(x.parkedUntilMs ?? 0, 0, what);
        assert.equal(whole(x), sentinel, `${what}: the sentinel without a reason is a whole timer`);
      }
      if (side === "owner") {
        const file = json(dir, shared).accounts.x;
        assert.equal(file.parkedReason, reason === "" ? "" : undefined, `${what}: shared`);
        assert.equal(file.parkedUntilMs ?? 0, reason === "" ? sentinel : 0, `${what}: shared`);
      } else {
        assert.equal(readFileSync(join(dir, shared), "utf8"), sharedBefore, `${what}: a satellite leaves shared alone`);
      }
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
  const order = (label, position) => prefix(mutatePoolState(dir, { kind: "move", label, position }));
  const tiersBefore = Object.fromEntries(Object.entries(json(dir, shared).accounts).map(([l, e]) => [l, e.priority]));
  assert.deepEqual(tiersBefore, { a: 10, b: 10, c: 10 });
  assert.deepEqual(order("b", 1), ["b", "a", "c"]);
  assert.deepEqual(order("b", 2), ["a", "b", "c"]);
  assert.deepEqual(order("b", 3), ["a", "c", "b"]);
  assert.deepEqual(prefix(mutatePoolState(dir, { kind: "reorder", labels: ["c", "b", "a"] })), ["c", "b", "a"]);
  // Moves and permutations never touch the tier.
  assert.deepEqual(Object.fromEntries(Object.entries(json(dir, shared).accounts).map(([l, e]) => [l, e.priority])), tiersBefore);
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

test("tier and position stay independent through migration, move, reorder, renormalization, setTier and enable", (t) => {
  const dir = owner(t);
  const labels = ["t20", "a10", "b10", "t5", "off"];
  for (const label of labels) home(dir, label);
  put(dir, shared, { schemaVersion: 1, accounts: {
    t20: row({ priority: 20, lastUsedMs: 9 }), a10: row({ priority: 10, lastUsedMs: 1 }),
    b10: row({ priority: 10, lastUsedMs: 2 }), t5: row({ priority: 5 }), off: row({ priority: 0 }),
  } });
  migrate(dir);
  const tiers = () => Object.fromEntries(Object.entries(json(dir, shared).accounts).map(([l, e]) => [l, e.priority]));
  const orders = () => Object.fromEntries(Object.entries(json(dir, shared).accounts).map(([l, e]) => [l, e.order]));
  const expectedTiers = { t20: 20, a10: 10, b10: 10, t5: 5, off: 10 };
  assert.deepEqual(prefix(readPoolState(dir)), ["t20", "a10", "b10", "t5", "off"]);
  assert.deepEqual(tiers(), expectedTiers);
  assert.equal(json(dir, shared).accounts.off.enabled, false);

  // move and reorder: positions change, tiers do not.
  assert.deepEqual(prefix(mutatePoolState(dir, { kind: "move", label: "t5", position: 1 })), ["t5", "t20", "a10", "b10", "off"]);
  assert.deepEqual(tiers(), expectedTiers);
  mutatePoolState(dir, { kind: "reorder", labels: ["off", "b10", "a10", "t20", "t5"] });
  assert.deepEqual(tiers(), expectedTiers);

  // Renormalization with a new and a vanished HOME keeps every tier.
  home(dir, "fresh");
  rmSync(join(dir, "accounts", "b10"), { recursive: true });
  migrate(dir);
  assert.deepEqual(prefix(readPoolState(dir)), ["off", "a10", "t20", "t5", "fresh"]);
  assert.deepEqual(tiers(), { ...expectedTiers, fresh: 10 });
  home(dir, "b10");
  migrate(dir);
  assert.deepEqual(prefix(readPoolState(dir)), ["off", "a10", "t20", "t5", "fresh", "b10"]);
  assert.deepEqual(tiers(), { ...expectedTiers, fresh: 10 });

  // setTier changes only the tier and bumps the revision once.
  const positions = orders();
  const rev = readPoolState(dir).routingRevision;
  const after = mutatePoolState(dir, { kind: "setTier", label: "a10", tier: 3 }, rev);
  assert.equal(after.routingRevision, rev + 1);
  assert.deepEqual(orders(), positions);
  assert.deepEqual(tiers(), { ...expectedTiers, fresh: 10, a10: 3 });
  assert.equal(mutatePoolState(dir, { kind: "setTier", label: "a10", tier: 3 }).routingRevision, rev + 1);
  const bytes = readFileSync(join(dir, shared), "utf8");
  for (const tier of [0, -1, 1.5, NaN, "5", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => mutatePoolState(dir, { kind: "setTier", label: "a10", tier }), { code: "INVALID_ARGUMENT" });
  }
  assert.throws(() => mutatePoolState(dir, { kind: "setTier", label: "a10", tier: 0 }), /account disable/u);
  assert.throws(() => mutatePoolState(dir, { kind: "setTier", label: "nope", tier: 2 }), { code: "ACCOUNT_NOT_FOUND" });
  assert.equal(readFileSync(join(dir, shared), "utf8"), bytes);

  // Enabling the migrated priority-0 entry keeps its position and the default tier.
  const offPosition = orders().off;
  mutatePoolState(dir, { kind: "setEnabled", label: "off", enabled: true });
  assert.equal(read(dir, "off").enabled, true);
  assert.equal(orders().off, offPosition);
  assert.equal(tiers().off, 10);
  assert.deepEqual(orders(), positions);
});

test("ordinary bridge, pin and install writes keep v1; the owner's first administrative write commits v2; a v1 neighbour keeps its marks; a satellite keeps v1", (t) => {
  const legacy = () => ({
    t20: row({ priority: 20, lastUsedMs: 9, install: "main", custom: { flag: true } }),
    a10: row({ priority: 10, lastUsedMs: 1 }),
    b10: row({ lastUsedMs: 2, cooldownUntilMs: H, lastError: quota, quotaCooldowns: { "3p": H } }),
    off: row({ priority: 0, lastUsedMs: 3 }),
    gone: row({ priority: 30, lastUsedMs: 4, install: "alt" }),
  });
  const fixture = () => {
    const dir = owner(t);
    for (const label of ["t20", "a10", "b10", "off"]) home(dir, label);
    put(dir, shared, { schemaVersion: 1, accounts: legacy(), conversations: { legacy: "t20" } });
    return dir;
  };
  const expectedOrder = ["t20", "a10", "b10", "off"];
  const legacyTiers = { t20: 20, a10: 10, b10: 10, off: 10, gone: 30 };
  const assertV1 = (dir) => {
    const file = json(dir, shared);
    assert.equal(file.schemaVersion, 1);
    assert.equal(file.pool, undefined);
    assert.equal(file.routingRevision, undefined);
    for (const [label, entry] of Object.entries(file.accounts)) {
      assert.equal(entry.order, undefined, `${label} has no position in v1`);
      assert.equal(entry.enabled, undefined, `${label} has no enabled flag in v1`);
    }
    assert.equal(file.accounts.off.priority, 0);
    assert.equal(file.accounts.t20.priority, 20);
    return file;
  };
  const assertMigrated = (dir, {
    touched = [], installs = {}, order = expectedOrder, tiers = legacyTiers, pool = { accountSelection: "lru", switchThreshold: 0.98 },
    routingRevision = 1,
  } = {}) => {
    const file = json(dir, shared);
    assert.equal(file.schemaVersion, 2);
    assert.equal(file.routingRevision, routingRevision);
    assert.deepEqual(file.pool, pool);
    assert.deepEqual(prefix(readPoolState(dir)), order);
    for (const [label, entry] of Object.entries(legacy())) {
      const migrated = file.accounts[label];
      assert.equal(migrated.priority, tiers[label], `${label} tier`);
      assert.equal(migrated.enabled, label !== "off", `${label} enabled`);
      assert.equal(migrated.inventoryPresent, label !== "gone", `${label} inventory`);
      assert.equal(migrated.order, label === "gone" ? 5 : order.indexOf(label) + 1, `${label} position`);
      assert.equal(migrated.install, Object.hasOwn(installs, label) ? installs[label] : entry.install, `${label} install`);
      if (!touched.includes(label)) assert.equal(migrated.lastUsedMs, entry.lastUsedMs, `${label} lastUsedMs`);
    }
    assert.deepEqual(file.accounts.t20.custom, { flag: true });
    assert.equal(file.accounts.b10.quotaCooldowns["3p"], H);
    assert.equal(file.accounts.b10.cooldownUntilMs, H);
    assert.equal(file.accounts.b10.lastError, quota);
    assert.equal(json(dir, pins).conversations.legacy, "t20");
    return file;
  };
  const view = (status) => Object.fromEntries(status.accounts.map(({ label, entry }) => [label, [entry.priority, entry.enabled]]));

  // 1. Reads build v2 in memory only.
  const dir = fixture();
  const before = readPoolState(dir);
  assert.deepEqual(prefix(before), expectedOrder);
  assertV1(dir);

  // 2. The bridge's ordinary save (a use mark and a pin) keeps v1 (§3.1 п. 4).
  const ledger = loadLedger(dir);
  assert.equal(isVersionedLedger(ledger), false);
  markAccountUse(ledger, "a10");
  rememberConversation(ledger, "conv-a10", "a10");
  saveLedger(dir, ledger);
  assert.ok(assertV1(dir).accounts.a10.lastUsedMs >= now);
  assert.equal(isVersionedLedger(ledger), false);
  assert.equal(json(dir, pins).conversations["conv-a10"], "a10");

  // 3. A pin-only save keeps v1.
  const pinLedger = loadLedger(dir);
  rememberConversation(pinLedger, "conv-pin", "t20");
  saveLedger(dir, pinLedger);
  assertV1(dir);
  assert.equal(json(dir, pins).conversations["conv-pin"], "t20");

  // 4. An install write by the account scripts keeps v1.
  updateAccountInstall(dir, "a10", "fresh");
  assert.equal(assertV1(dir).accounts.a10.install, "fresh");
  // Every reader saw the same tiers and enable all along.
  assert.deepEqual(view(readPoolState(dir)), view(before));

  // 5. The first administrative write commits v2: tiers, enable, positions
  // (the old queue at commit time, А.1: a10 was used, so it follows b10),
  // install, cooldowns and pins are kept.
  mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 }, 0);
  const afterUse = ["t20", "b10", "a10", "off"];
  assertMigrated(dir, {
    touched: ["a10"], order: afterUse, installs: { a10: "fresh" }, pool: { accountSelection: "lru", switchThreshold: 0.9 },
  });
  assert.equal(json(dir, pins).conversations["conv-a10"], "a10");
  assert.equal(json(dir, pins).conversations["conv-pin"], "t20");
  assert.deepEqual(view(readPoolState(dir)), view(before));

  // 6. Administration is the very first write: the legacy shared pins stay in
  // the shared copy across the transition (§3.1 п. 2). A neighbour loaded
  // from v1 before the commit saves afterwards: its marks land, and a field a
  // v2 writer changed since (t20 3p) keeps the v2 writer's value.
  const first = fixture();
  const neighbour = loadLedger(first);
  assert.equal(isVersionedLedger(neighbour), false);
  mutatePoolState(first, { kind: "setTier", label: "a10", tier: 15 }, 0);
  const tiers = { ...legacyTiers, a10: 15 };
  const committed = assertMigrated(first, { tiers });
  assert.deepEqual(committed.conversations, { legacy: "t20" });
  const writer = loadLedger(first);
  assert.equal(isVersionedLedger(writer), true);
  markAccountQuotaCooldown(writer, "t20", Q, quota, "claude-sonnet");
  saveLedger(first, writer);
  assert.equal(json(first, shared).accounts.t20.quotaCooldowns["3p"], Q);
  const version3p = (entry) => [entry.adminEpochs?.["3p"] ?? 0, entry.fieldRevs?.["3p"] ?? 0];
  const writerVersion = version3p(json(first, shared).accounts.t20);
  assert.deepEqual(writerVersion, [0, 1]);

  markAccountIneligible(neighbour, "off", { parkedReason: "auth-dead" });
  markAccountQuotaCooldown(neighbour, "t20", H, quota, "claude-sonnet");
  markAccountUse(neighbour, "b10");
  rememberConversation(neighbour, "conv-n", "b10");
  saveLedger(first, neighbour);
  assert.equal(isVersionedLedger(neighbour), true);
  const merged = assertMigrated(first, { tiers, touched: ["b10"] });
  assert.equal(merged.accounts.off.parkedReason, "auth-dead");
  assert.ok(merged.accounts.off.ineligibleAtMs > 0);
  assert.equal(merged.accounts.t20.quotaCooldowns["3p"], Q);
  assert.deepEqual(version3p(merged.accounts.t20), writerVersion, "t20 3p keeps the v2 writer's version");
  // The other group and the whole-account timer stay open: the neighbour's
  // 3P mark is a quota pair with an open gemini, so its whole timer is 0.
  assert.equal(thirdParty(read(first, "t20")), Q);
  assert.equal(gemini(read(first, "t20")), 0);
  assert.equal(whole(read(first, "t20")), 0);
  assert.ok(merged.accounts.b10.lastUsedMs >= now);
  assert.equal(json(first, pins).conversations["conv-n"], "b10");
  // The adopted neighbour continues on the v2 route.
  markAccountUse(neighbour, "a10");
  saveLedger(first, neighbour);
  assert.ok(json(first, shared).accounts.a10.lastUsedMs >= now);
  assert.equal(json(first, shared).accounts.a10.priority, 15);

  // 7. A satellite never migrates: neither its save nor administration
  // touches the shared bytes.
  const satellite = fixture();
  writeFileSync(join(satellite, "pool-satellite"), "");
  const bytes = readFileSync(join(satellite, shared), "utf8");
  const satelliteLedger = loadLedger(satellite);
  markAccountUse(satelliteLedger, "a10");
  saveLedger(satellite, satelliteLedger);
  assert.throws(() => mutatePoolState(satellite, { kind: "setTier", label: "a10", tier: 15 }), { code: "READ_ONLY" });
  assert.equal(readFileSync(join(satellite, shared), "utf8"), bytes);
  assert.ok(json(satellite, overlay).accounts.a10.lastUsedMs >= now);
  assert.equal(isVersionedLedger(satelliteLedger), false);

  // 8. A satellite neighbour loaded from v1 saves after keeper delivered the
  // owner's v2 (§3.1 п. 4): its marks stay in the satellite overlay as legacy
  // shadows, the shared bytes stay the keeper's, a field a v2 writer of this
  // satellite changed keeps that value, and the ledger continues as v2.
  const sat = fixture();
  writeFileSync(join(sat, "pool-satellite"), "");
  const satNeighbour = loadLedger(sat);
  assert.equal(isVersionedLedger(satNeighbour), false);
  const ownerSide = fixture();
  mutatePoolState(ownerSide, { kind: "setTier", label: "a10", tier: 15 }, 0);
  writeFileSync(join(sat, shared), readFileSync(join(ownerSide, shared)));
  const satWriter = loadLedger(sat);
  assert.equal(isVersionedLedger(satWriter), true);
  markAccountQuotaCooldown(satWriter, "t20", Q, quota, "claude-sonnet");
  markAccountQuotaCooldown(satWriter, "a10", W, quota, "gemini-carbon");
  saveLedger(sat, satWriter);
  // Keeper delivers the owner's later use of a10: the satellite's versioned
  // a10 record predates it and still applies by its field versions.
  const delivered = json(sat, shared);
  delivered.accounts.a10.lastUsedMs = Date.now() + 60_000;
  put(sat, shared, delivered);
  const satBytes = readFileSync(join(sat, shared), "utf8");

  markAccountIneligible(satNeighbour, "off", { parkedReason: "auth-dead" });
  markAccountQuotaCooldown(satNeighbour, "t20", H, quota, "claude-sonnet");
  markAccountQuotaCooldown(satNeighbour, "b10", W, quota, "gemini-carbon");
  markAccountUse(satNeighbour, "b10");
  rememberConversation(satNeighbour, "conv-s", "b10");
  saveLedger(sat, satNeighbour);
  assert.equal(isVersionedLedger(satNeighbour), true);
  assert.equal(readFileSync(join(sat, shared), "utf8"), satBytes);
  assert.equal(json(sat, shared).schemaVersion, 2);
  const satOverlay = json(sat, overlay).accounts;
  assert.equal(read(sat, "off").parkedReason, "auth-dead");
  assert.ok(read(sat, "off").ineligibleAtMs > 0);
  assert.equal(gemini(read(sat, "b10")), W);
  assert.equal(thirdParty(read(sat, "b10")), H);
  assert.ok(read(sat, "b10").lastUsedMs >= now);
  assert.equal(satOverlay.off.fieldVersions, undefined, "off is a legacy shadow");
  // t20 3p: the satellite v2 writer's local value wins over the v1 neighbour.
  assert.equal(thirdParty(read(sat, "t20")), Q);
  assert.ok(satOverlay.t20.fieldVersions["3p"].localRev >= 1);
  assert.equal(gemini(read(sat, "t20")), 0, "t20 gemini stays open");
  assert.equal(whole(read(sat, "t20")), 0, "t20 has no whole-account timer");
  // b10: the groups explain the aggregate, so there is no whole timer (§3.2).
  assert.equal(whole(read(sat, "b10")), 0);
  assert.equal(gemini(read(sat, "off")), 0);
  assert.equal(thirdParty(read(sat, "off")), 0);
  // a10: the versioned record outlives the later shared use mark.
  assert.ok(satOverlay.a10.fieldVersions.gemini.localRev >= 1);
  assert.equal(gemini(read(sat, "a10")), W);
  assert.equal(thirdParty(read(sat, "a10")), 0, "a10 3P stays open");
  assert.equal(whole(read(sat, "a10")), 0, "a10 has no whole-account timer");
  assert.equal(json(sat, pins).conversations["conv-s"], "b10");
  // The adopted neighbour continues on the v2 route, still without shared writes.
  markAccountQuotaCooldown(satNeighbour, "off", H, quota, "claude-sonnet");
  saveLedger(sat, satNeighbour);
  assert.equal(readFileSync(join(sat, shared), "utf8"), satBytes);
  assert.equal(read(sat, "off").parkedReason, "auth-dead");
  assert.equal(thirdParty(read(sat, "t20")), Q);
  assert.equal(gemini(read(sat, "a10")), W);
  assert.equal(json(sat, overlay).accounts.off.fieldVersions["3p"].localRev, 1);
});

// E2 H6/H7 (§3.1 пп. 2 и 4): a rich v1 fixture — tiers 20/10/5, `priority: 0`,
// install, a cooldown of each group, parking and legacy pins.
const richV1 = () => ({
  t20: row({ priority: 20, lastUsedMs: 9, install: "main", custom: { flag: true } }),
  g10: row({ priority: 10, lastUsedMs: 1, cooldownUntilMs: Q, lastError: "⚠ Individual quota reached. Resets in 1h.", quotaCooldowns: { gemini: Q } }),
  c10: row({ lastUsedMs: 2, cooldownUntilMs: H, lastError: quota, quotaCooldowns: { "3p": H } }),
  parked: row({ lastUsedMs: 4, cooldownUntilMs: sentinel, lastError: "tos", ineligibleAtMs: 7, parkedReason: "tos-disabled" }),
  t5: row({ priority: 5, lastUsedMs: 5 }),
  off: row({ priority: 0, lastUsedMs: 3 }),
});
const richFixture = (t) => {
  const dir = owner(t);
  for (const label of Object.keys(richV1())) home(dir, label);
  put(dir, shared, { schemaVersion: 1, accounts: richV1(), conversations: { legacy: "t20", other: "c10" } });
  return dir;
};
const v2Keys = ["order", "enabled", "inventoryPresent", "fieldRevs", "adminEpochs", "enabledEpoch",
  "wholeAccountCooldownUntilMs", "parkedUntilMs", "quotaCooldownWindows"];
const assertStrictV1 = (dir) => {
  const file = json(dir, shared);
  assert.equal(file.schemaVersion, 1);
  for (const key of ["pool", "routingRevision"]) assert.equal(Object.hasOwn(file, key), false, `no ${key} in v1`);
  for (const [label, entry] of Object.entries(file.accounts)) {
    for (const key of v2Keys) assert.equal(Object.hasOwn(entry, key), false, `${label}.${key} absent in v1`);
  }
  assert.equal(file.accounts.off.priority, 0);
  assert.equal(file.accounts.t20.priority, 20);
  assert.equal(file.accounts.t5.priority, 5);
  // The former format includes the former handling of legacy shared pins
  // (provider-agy-acp §2.1): they live on in conversations-state.json.
  for (const [key, label] of Object.entries({ legacy: "t20", other: "c10" })) {
    assert.equal(json(dir, pins).conversations[key], label, `pin ${key}`);
  }
  return file;
};
const snapshot = (dir) => Object.fromEntries(readPoolState(dir).accounts.map(({ label, entry }) => [label, {
  tier: entry.priority, enabled: entry.enabled, order: entry.order, install: entry.install,
  gemini: gemini(entry), thirdParty: thirdParty(entry), parkedReason: entry.parkedReason, lastUsedMs: entry.lastUsedMs,
}]));

test("E2 H6: ordinary bridge writes, reconciliation and the account scripts keep a v1 file v1", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { chmodSync } = await import("node:fs");
  const dir = richFixture(t);
  const before = snapshot(dir);
  const bin = join(dir, "fake-agy");
  writeFileSync(bin, `#!/bin/sh
mkdir -p "$HOME/.gemini/antigravity-cli"
printf '{"auth_method":"consumer"}\\n' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
exit 0
`);
  chmodSync(bin, 0o755);
  put(dir, "agy-installs.json", { installs: { main: { bin }, alt: { bin } }, default: "main" });
  const script = (name, ...args) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "scripts", name), ...args, "--data-dir", dir],
      { encoding: "utf8" });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  };

  // A use mark, a whole-account cooldown and a cooldown of each group.
  const ledger = loadLedger(dir);
  assert.equal(isVersionedLedger(ledger), false);
  markAccountUse(ledger, "t5");
  markAccountCooldown(ledger, "t5", W, "boom");
  markAccountQuotaCooldown(ledger, "t20", Q, quota, "claude-sonnet");
  markAccountQuotaCooldown(ledger, "t20", W, "⚠ Individual quota reached. Resets in 1h.", "gemini-carbon");
  saveLedger(dir, ledger);
  let file = assertStrictV1(dir);
  assert.ok(file.accounts.t5.lastUsedMs >= now);
  assert.ok(file.accounts.t5.cooldownUntilMs >= W);
  assert.equal(file.accounts.t20.quotaCooldowns["3p"], Q);
  assert.equal(file.accounts.t20.quotaCooldowns.gemini, W);

  // A /usage reconciliation lifting c10's 3P cooldown.
  const usage = loadLedger(dir);
  assert.equal(reconcileAccountQuotaCooldown(usage, "c10", { geminiResetAtMs: 0, threePartyResetAtMs: 0 }, 0, Date.now()), true);
  saveLedger(dir, usage);
  file = assertStrictV1(dir);
  assert.equal(thirdParty(read(dir, "c10")), 0);
  assert.equal(file.accounts.c10.quotaCooldowns?.["3p"] ?? 0, 0);

  // add-account, import-accounts and a rebind by the scripts.
  script("add-account.mjs", "--label", "added", "--install", "alt", "--bin", bin);
  file = assertStrictV1(dir);
  assert.equal(file.accounts.added.install, "alt");
  const grant = join(dir, "grant.json");
  writeFileSync(grant, '{"refresh_token":"rt"}\n');
  script("import-accounts.mjs", "--file", grant, "--label", "imported", "--install", "alt");
  file = assertStrictV1(dir);
  assert.equal(file.accounts.imported.install, "alt");
  script("import-accounts.mjs", "--rebind", "--label", "t20", "--install", "alt");
  file = assertStrictV1(dir);
  assert.equal(file.accounts.t20.install, "alt");
  assert.deepEqual(file.accounts.t20.custom, { flag: true });

  // Every reader saw the same tiers and enable throughout.
  const after = snapshot(dir);
  for (const [label, view] of Object.entries(before)) {
    assert.equal(after[label].tier, view.tier, `${label} tier`);
    assert.equal(after[label].enabled, view.enabled, `${label} enabled`);
  }
  assert.equal(after.parked.parkedReason, "tos-disabled");
  assert.equal(after.g10.gemini, Q);
});

test("E2 H7: each of the eight administrative commands commits v2 in one write; another expectedRevision is STALE_REVISION", (t) => {
  const pool = { accountSelection: "lru", switchThreshold: 0.98 };
  const reposition = (view, labels) => labels.forEach((label, index) => { view[label].order = index + 1; });
  const orderOf = (view) => Object.keys(view).sort((a, b) => view[a].order - view[b].order);
  const cases = [
    ["enable", { kind: "setEnabled", label: "off", enabled: true }, (v) => { v.off.enabled = true; }],
    ["disable", { kind: "setEnabled", label: "t5", enabled: false }, (v) => { v.t5.enabled = false; }],
    ["move", { kind: "move", label: "t5", position: 1 }, (v) => {
      reposition(v, ["t5", ...orderOf(v).filter((label) => label !== "t5")]);
    }],
    ["tier", { kind: "setTier", label: "g10", tier: 3 }, (v) => { v.g10.tier = 3; }],
    ["reorder", (v) => ({ kind: "reorder", labels: orderOf(v).reverse() }), (v) => { reposition(v, orderOf(v).reverse()); }],
    ["config set", { kind: "setPoolConfig", key: "switchThreshold", value: 0.5 }, () => {}, { ...pool, switchThreshold: 0.5 }],
    ["unpark", { kind: "unpark", label: "parked" }, (v) => {
      v.parked.parkedReason = undefined;
      v.parked.gemini = 0;
      v.parked.thirdParty = 0;
    }],
    ["clear-cooldown", { kind: "clearCooldown", label: "c10", group: "3p" }, (v) => { v.c10.thirdParty = 0; }],
  ];
  for (const [name, mutation, patch, expectedPool = pool] of cases) {
    const dir = richFixture(t);
    const expected = snapshot(dir);
    const command = typeof mutation === "function" ? mutation(expected) : mutation;
    const bytes = readFileSync(join(dir, shared), "utf8");
    for (const stale of [1, 7]) {
      assert.throws(() => mutatePoolState(dir, command, stale), { code: "STALE_REVISION" }, `${name}: stale ${stale}`);
      assert.equal(readFileSync(join(dir, shared), "utf8"), bytes, `${name}: no write on STALE_REVISION`);
    }
    patch(expected);
    mutatePoolState(dir, command, 0);
    const file = json(dir, shared);
    assert.equal(file.schemaVersion, 2, name);
    assert.deepEqual(file.pool, expectedPool, `${name}: pool`);
    assert.deepEqual(file.conversations, { legacy: "t20", other: "c10" }, `${name}: legacy shared pins`);
    assert.deepEqual(json(dir, pins).conversations, { legacy: "t20", other: "c10" }, `${name}: pins`);
    assert.deepEqual(file.accounts.t20.custom, { flag: true }, `${name}: unknown fields`);
    assert.deepEqual(snapshot(dir), expected, `${name}: only the requested patch applied`);
    for (const [label, view] of Object.entries(expected)) {
      const entry = file.accounts[label];
      assert.equal(entry.priority, view.tier, `${name}: ${label} tier on disk`);
      assert.equal(entry.enabled, view.enabled, `${name}: ${label} enabled on disk`);
      assert.equal(entry.order, view.order, `${name}: ${label} position on disk`);
      assert.equal(entry.install, view.install, `${name}: ${label} install on disk`);
    }
  }
});

test("E2 H8: a v1 writer saving after an administrative command committed v2 and changed one group keeps that field and its version", (t) => {
  const dir = richFixture(t);
  const neighbour = loadLedger(dir);
  assert.equal(isVersionedLedger(neighbour), false);
  mutatePoolState(dir, { kind: "clearCooldown", label: "c10", group: "3p" }, 0);
  const committed = json(dir, shared);
  assert.equal(committed.schemaVersion, 2);
  const versionOf = (entry, field) => [entry.adminEpochs?.[field] ?? 0, entry.fieldRevs?.[field] ?? 0];
  const cleared = versionOf(committed.accounts.c10, "3p");
  assert.equal(cleared[0], 1, "the administrative command versions c10 3p");
  assert.equal(committed.accounts.c10.quotaCooldowns?.["3p"] ?? 0, 0);
  assert.deepEqual(versionOf(committed.accounts.c10, "gemini"), [0, 0]);

  markAccountUse(neighbour, "c10");
  markAccountQuotaCooldown(neighbour, "c10", H + 1_000, quota, "claude-sonnet");
  markAccountQuotaCooldown(neighbour, "c10", Q, "⚠ Individual quota reached. Resets in 1h.", "gemini-carbon");
  markAccountIneligible(neighbour, "t5", { parkedReason: "auth-dead" });
  rememberConversation(neighbour, "conv-h8", "c10");
  saveLedger(dir, neighbour);

  const file = json(dir, shared);
  assert.equal(file.schemaVersion, 2);
  assert.equal(file.routingRevision, committed.routingRevision);
  // The marks went to the overlay as legacy shadows …
  const shadow = json(dir, overlay).accounts.c10;
  assert.equal(shadow.fieldVersions, undefined);
  assert.equal(shadow.quotaCooldowns.gemini, Q);
  // … and the owner commit imported them: gemini (version 0) takes the
  // shadow's value, 3P keeps the administrative value and version.
  assert.equal(file.accounts.c10.quotaCooldowns.gemini, Q);
  assert.deepEqual(versionOf(file.accounts.c10, "gemini"), [0, 1]);
  assert.equal(file.accounts.c10.quotaCooldowns?.["3p"] ?? 0, 0);
  assert.deepEqual(versionOf(file.accounts.c10, "3p"), cleared);
  // Effective timers (§3.1 п. 4, r5): the shadow's whole timer min(G, P)
  // derives from the cleared 3P, so it is not imported and 3P stays open.
  assert.equal(whole(file.accounts.c10), 0);
  assert.equal(thirdParty(read(dir, "c10")), 0);
  assert.equal(gemini(read(dir, "c10")), Q);
  assert.equal(whole(read(dir, "c10")), 0);
  assert.ok(file.accounts.c10.lastUsedMs >= now);
  assert.equal(file.accounts.t5.parkedReason, "auth-dead");
  assert.equal(json(dir, pins).conversations["conv-h8"], "c10");
  assert.equal(file.accounts.t5.priority, 5);
  assert.equal(file.accounts.off.enabled, false);
  assert.equal(isVersionedLedger(neighbour), true);
});

// §3.2: the whole-account timer of a legacy shadow is derived inside the v1
// writer's own record, before any merge with v2 — a v2 writer's group
// cooldown never becomes the account's whole timer through a v1 writer's
// non-quota error or ineligible stamp. Owner and satellite.
test("a v1 writer's non-quota cooldown or ineligible stamp over a v2 writer's group cooldown never turns it into a whole timer", (t) => {
  const HOUR = now + 3_600_000;
  const network = "network error";
  const geminiQuota = "⚠ Individual quota reached. Resets in 1h.";
  const fixture = () => {
    const dir = owner(t);
    for (const label of ["x", "y"]) home(dir, label);
    put(dir, shared, { schemaVersion: 1, accounts: { x: row({ lastUsedMs: 1 }), y: row({ lastUsedMs: 2 }) } });
    return dir;
  };
  const variants = {
    "non-quota error": (ledger) => markAccountCooldown(ledger, "x", W, network),
    "ineligible stamp": (ledger) => {
      markAccountQuotaCooldown(ledger, "x", W, geminiQuota, "gemini-carbon");
      markAccountIneligible(ledger, "x");
    },
  };
  for (const side of ["owner", "satellite"]) {
    for (const [name, mark] of Object.entries(variants)) {
      const what = `${side}, ${name}`;
      const dir = fixture();
      if (side === "satellite") writeFileSync(join(dir, "pool-satellite"), "");
      const neighbour = loadLedger(dir);
      assert.equal(isVersionedLedger(neighbour), false);
      if (side === "owner") {
        mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 }, 0);
      } else {
        const ownerSide = fixture();
        mutatePoolState(ownerSide, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 }, 0);
        writeFileSync(join(dir, shared), readFileSync(join(ownerSide, shared)));
      }
      const writer = loadLedger(dir);
      assert.equal(isVersionedLedger(writer), true);
      markAccountQuotaCooldown(writer, "x", HOUR, quota, "claude-sonnet");
      saveLedger(dir, writer);
      const bytes = readFileSync(join(dir, shared), "utf8");

      mark(neighbour);
      saveLedger(dir, neighbour);
      assert.equal(isVersionedLedger(neighbour), true);
      if (side === "satellite") assert.equal(readFileSync(join(dir, shared), "utf8"), bytes, `${what}: shared bytes`);
      const x = read(dir, "x");
      // §3.2 (r5): the network error's own whole timer (C > max(G, P)) is not
      // imported once a v2 writer changed a group (3P); the ineligible stamp's
      // aggregate is its Gemini group, imported into a still-legacy gemini.
      assert.equal(gemini(x), name === "non-quota error" ? 0 : W,
        `${what}: gemini is never closed for the v2 writer's hour`);
      assert.equal(thirdParty(x), HOUR, `${what}: 3P keeps the v2 writer's hour`);
      assert.ok(whole(x) <= W, `${what}: whole ${whole(x) - now} ms is at most 6 s`);
      if (side === "owner") {
        assert.ok(whole(json(dir, shared).accounts.x) <= W, `${what}: committed whole is at most 6 s`);
      }
      // The legacy shadow itself carries only the v1 writer's own marks.
      const shadow = json(dir, overlay).accounts.x;
      if (shadow.fieldVersions === undefined) {
        assert.equal(shadow.quotaCooldowns?.["3p"] ?? 0, 0, `${what}: no v2 group in the shadow`);
        assert.ok(shadow.cooldownUntilMs <= W, `${what}: shadow cap is the writer's own`);
      }
    }
  }
});

// §3.1 п. 4 (r5): a legacy shadow's whole timer derived from a group a v2
// writer or the administrator already changed is not imported.
test("a stale v1 group plus a non-quota error does not reopen a cleared or v2-changed group through the whole timer", (t) => {
  // Owner: the administrator clears c10 3P; the v1 neighbour still holds
  // c10 3P = H from its load and marks a 6 s network error.
  const dir = richFixture(t);
  const neighbour = loadLedger(dir);
  mutatePoolState(dir, { kind: "clearCooldown", label: "c10", group: "3p" }, 0);
  markAccountCooldown(neighbour, "c10", W, "network error");
  saveLedger(dir, neighbour);
  const file = json(dir, shared);
  assert.equal(file.accounts.c10.quotaCooldowns?.["3p"] ?? 0, 0);
  assert.equal(whole(file.accounts.c10), 0, "the shadow's whole H derives from the cleared 3P");
  assert.equal(thirdParty(read(dir, "c10")), 0);
  assert.equal(gemini(read(dir, "c10")), W, "gemini (version 0) takes the shadow's value");

  // Satellite: a v2 writer of this satellite raises c10 3P to H2 (local
  // revision); the v1 neighbour's stale 3P = H with a network error folds
  // into that versioned record. Without the rule its whole timer H would
  // close gemini for H instead of the network error's 6 s.
  const H2 = H + 30_000;
  const sat = richFixture(t);
  writeFileSync(join(sat, "pool-satellite"), "");
  const satNeighbour = loadLedger(sat);
  const ownerSide = richFixture(t);
  mutatePoolState(ownerSide, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 }, 0);
  writeFileSync(join(sat, shared), readFileSync(join(ownerSide, shared)));
  const satWriter = loadLedger(sat);
  markAccountQuotaCooldown(satWriter, "c10", H2, quota, "claude-sonnet");
  saveLedger(sat, satWriter);
  assert.equal(thirdParty(read(sat, "c10")), H2);
  assert.ok(json(sat, overlay).accounts.c10.fieldVersions["3p"].localRev >= 1);
  markAccountCooldown(satNeighbour, "c10", W, "network error");
  saveLedger(sat, satNeighbour);
  const c10 = read(sat, "c10");
  assert.equal(thirdParty(c10), H2, "3P keeps the satellite v2 writer's value");
  assert.ok(whole(c10) < H, "no whole timer from the stale 3P");
  assert.equal(gemini(c10), W, "gemini is closed for the network error's 6 s only");
});

// ---------------------------------------------------------------------------
// E2 H9 (§3.1 п. 4, §3.2 «Импорт legacy-тени над v2»): a legacy shadow's whole
// timer is derived inside each of its records, and its own whole timer lifts
// the shared one only while `whole` and both groups still carry (0, 0, 0).
// ---------------------------------------------------------------------------

const { pickPoolAccount } = await import("./src/pool-routing.ts");
const { clearAccountGroupQuotaCooldown } = await import("./src/accounts.ts");
const versionOf = (dir, label, field) => {
  const entry = json(dir, shared).accounts[label];
  return [entry.adminEpochs?.[field] ?? 0, entry.fieldRevs?.[field] ?? 0];
};
const pick3p = (dir) => pickPoolAccount(dir, { family: "claude-sonnet" }).picked?.label ?? null;
const pickGemini = (dir) => pickPoolAccount(dir, { family: "gemini-carbon" }).picked?.label ?? null;
const adminCommit = (dir) =>
  mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 }, 0);

// E2 H11 (§3.1 п. 4, §3.2 «Импорт legacy-тени над v2», «Overlay владельца при
// коммите миграции»): the owner's own overlay records, already folded by the
// v1 merge into the migration commit, are not imported a second time as a
// legacy shadow — neither by the next owner commit nor after administration.
// A shadow a writer that loaded v1 earlier saves after the commit imports by
// the H8/H9 rules. A satellite never migrates.
test("E2 H11: the owner's overlay records folded by the migration commit are not imported again; later v1 shadows import by H8/H9; a satellite never migrates", (t) => {
  const base = Date.now();
  const G1 = base + 40_000;
  const G2 = base + 50_000;
  const Co = base + 60_000;
  const Gs = base + 90_000;
  const Ps = base + 90_000;
  const Hn = base + 120_000;
  const ownerUse = (dir) => {
    const ledger = loadLedger(dir);
    markAccountUse(ledger, "y");
    saveLedger(dir, ledger);
  };

  // (1) Shared Gemini G1, the owner's later overlay record Gemini G2 > G1:
  // the v1 merge takes G2. The record also carries an aggregate Co > G2 of its
  // own, which the merge folds under shared 3P (C = Ps), so the migration
  // gives no whole timer; a second import of the record would lift whole to
  // Co and close Gemini past G2.
  const dir = owner(t);
  for (const label of ["x", "y", "z"]) home(dir, label);
  put(dir, shared, { accounts: {
    x: row({ cooldownUntilMs: Ps, quotaCooldowns: { gemini: G1, "3p": Ps }, lastError: quota, lastUsedMs: 5 }),
    y: row({ lastUsedMs: 7 }),
    z: row({ lastUsedMs: 3 }),
  } });
  put(dir, overlay, { accounts: {
    x: { ...row({ cooldownUntilMs: Co, quotaCooldowns: { gemini: G2 }, lastError: "network error", lastUsedMs: 5 }), writtenMs: base },
    z: { ...row({ cooldownUntilMs: sentinel, parkedReason: "auth-dead", lastError: "auth", lastUsedMs: 3 }), writtenMs: base },
  } });
  const before = read(dir, "x");
  assert.equal(gemini(before), G2, "(1) v1 merge: gemini G2");
  assert.equal(thirdParty(before), Ps);
  assert.equal(read(dir, "z").parkedUntilMs, sentinel, "(1) v1 merge: z parked by the overlay");
  const neighbour = loadLedger(dir); // (3) loaded v1 before the commit

  mutatePoolState(dir, { kind: "setEnabled", label: "y", enabled: false }, 0);
  const committed = json(dir, shared);
  assert.equal(committed.schemaVersion, 2, "(1) the enable of another label commits v2");
  assert.equal(committed.accounts.x.quotaCooldowns.gemini, G2, "(1) shared gemini G2");
  assert.equal(whole(committed.accounts.x), 0, "(1) the merged aggregate is explained by the groups");
  assert.equal(gemini(read(dir, "x")), G2, "(1) after the commit: gemini G2 — the record is not imported again");
  assert.equal(whole(read(dir, "x")), 0);
  ownerUse(dir);
  assert.equal(whole(json(dir, shared).accounts.x), 0, "(1) next owner commit: whole stays 0");
  assert.equal(json(dir, shared).accounts.x.quotaCooldowns.gemini, G2);
  assert.deepEqual(versionOf(dir, "x", "gemini"), [0, 0], "(1) gemini keeps the legacy version");
  assert.equal(gemini(read(dir, "x")), G2);

  // (2) clear-cooldown x gemini, then the next owner commit: gemini stays 0,
  // its version is not rolled back, G2 (or Co) from the overlay does not return.
  mutatePoolState(dir, { kind: "clearCooldown", label: "x", group: "gemini" });
  const cleared = versionOf(dir, "x", "gemini");
  assert.notDeepEqual(cleared, [0, 0], "(2) clear-cooldown bumps the gemini version");
  assert.equal(gemini(read(dir, "x")), 0, "(2) gemini open after clear-cooldown");
  ownerUse(dir);
  assert.deepEqual(versionOf(dir, "x", "gemini"), cleared, "(2) the gemini version is not rolled back");
  assert.equal(json(dir, shared).accounts.x.quotaCooldowns?.gemini ?? 0, 0, "(2) G2 does not return to shared");
  assert.equal(whole(json(dir, shared).accounts.x), 0, "(2) no whole timer from the overlay");
  assert.equal(gemini(read(dir, "x")), 0);
  assert.equal(pickGemini(dir), "x", "(2) gemini picks x (y disabled, z parked)");
  // The same for unpark and the parking field.
  mutatePoolState(dir, { kind: "unpark", label: "z" });
  const unparked = versionOf(dir, "z", "parked");
  assert.notDeepEqual(unparked, [0, 0]);
  ownerUse(dir);
  assert.deepEqual(versionOf(dir, "z", "parked"), unparked, "(2) the parked version is not rolled back");
  assert.equal(json(dir, shared).accounts.z.parkedUntilMs ?? 0, 0, "(2) the parking does not return to shared");
  assert.equal(read(dir, "z").parkedUntilMs, 0);
  assert.equal(pick3p(dir), "z", "(2) 3P picks the unparked z (x closed by 3P, y disabled)");

  // (3) The writer that loaded v1 before the commit saves after it: its own
  // record (the merged gemini G2, 3P Hn) imports by H8/H9 — 3P has the legacy
  // version and takes Hn; gemini was changed by the administrator and keeps
  // its value and version, the stale G2 does not return.
  markAccountQuotaCooldown(neighbour, "x", Hn, quota, "claude-sonnet");
  saveLedger(dir, neighbour);
  ownerUse(dir);
  const imported = json(dir, shared).accounts.x;
  assert.equal(imported.quotaCooldowns["3p"], Hn, "(3) the later shadow's 3P imports");
  assert.equal(imported.quotaCooldowns?.gemini ?? 0, 0, "(3) gemini keeps the administrator's value");
  assert.deepEqual(versionOf(dir, "x", "gemini"), cleared, "(3) and its version");
  assert.equal(whole(imported), 0, "(3) no whole timer from the shadow");
  assert.equal(thirdParty(read(dir, "x")), Hn);
  assert.equal(gemini(read(dir, "x")), 0);
  assert.equal(read(dir, "z").parkedUntilMs, 0, "(3) z stays unparked");

  // (5) and (4) share the fixture of H11 (5): shared v1 holds only gemini Gs
  // (C = Gs, no 3P); the owner's overlay record has writtenMs >= the shared
  // lastUsedMs and an aggregate Co > max(Go, Po) with now < Co <= Gs, and no
  // cooldownReconciledAtMs or an older one than a shared stamp.
  const fixture5 = (dir, reconciled) => {
    home(dir, "x");
    home(dir, "y");
    put(dir, shared, { accounts: {
      x: row({ cooldownUntilMs: Gs, quotaCooldowns: { gemini: Gs }, lastError: quota, lastUsedMs: 5, cooldownUpdatedAtMs: 100 }),
      y: row({ lastUsedMs: 7 }),
    } });
    put(dir, overlay, { accounts: { x: {
      ...row({ cooldownUntilMs: Co, lastError: "network error", lastUsedMs: 5 }), writtenMs: base,
      ...(reconciled ? { cooldownReconciledAtMs: 50 } : {}),
    } } });
  };

  // (5) The distinguishing case: the merged aggregate max(Co, Gs) = Gs is
  // explained by gemini, the migration gives whole 0, and it stays 0 through
  // the next owner commit by another label (a use mark or administration);
  // 3P picks x. A second import of the record would lift whole to Co.
  for (const reconciled of [false, true]) {
    for (const next of ["use", "admin"]) {
      const name = `(5) ${reconciled ? "older cooldownReconciledAtMs" : "no cooldownReconciledAtMs"}, next commit ${next}`;
      const dir5 = owner(t);
      fixture5(dir5, reconciled);
      assert.equal(thirdParty(read(dir5, "x")), 0, `${name}: before, 3P open`);
      assert.equal(gemini(read(dir5, "x")), Gs);
      mutatePoolState(dir5, { kind: "setEnabled", label: "y", enabled: false }, 0);
      assert.equal(json(dir5, shared).schemaVersion, 2);
      assert.equal(whole(json(dir5, shared).accounts.x), 0, `${name}: the migration gives whole 0`);
      if (next === "use") ownerUse(dir5);
      else mutatePoolState(dir5, { kind: "setTier", label: "y", tier: 5 });
      assert.equal(whole(json(dir5, shared).accounts.x), 0, `${name}: whole stays 0 in shared`);
      const x = read(dir5, "x");
      assert.equal(whole(x), 0, `${name}: whole stays 0`);
      assert.equal(thirdParty(x), 0, `${name}: 3P open`);
      assert.equal(gemini(x), Gs);
      assert.equal(pick3p(dir5), "x", `${name}: 3P picks x`);
    }
  }

  // (4) A satellite never commits the migration: administration is
  // READ_ONLY, its save keeps v1, the shared bytes stay, its own overlay record
  // stays a legacy record, and its view is the v1 merge.
  const sat = owner(t);
  fixture5(sat, false);
  writeFileSync(join(sat, "pool-satellite"), "");
  const bytes = readFileSync(join(sat, shared), "utf8");
  assert.throws(() => mutatePoolState(sat, { kind: "setEnabled", label: "y", enabled: false }, 0), { code: "READ_ONLY" });
  ownerUse(sat);
  assert.equal(readFileSync(join(sat, shared), "utf8"), bytes, "(4) the satellite leaves the shared bytes");
  assert.equal(json(sat, overlay).accounts.x.fieldVersions, undefined, "(4) its overlay record stays legacy");
  assert.equal(isVersionedLedger(loadLedger(sat)), false, "(4) the ledger stays v1");
  assert.equal(thirdParty(read(sat, "x")), 0, "(4) the v1 merge view");
  assert.equal(gemini(read(sat, "x")), Gs);
});

test("E2 H9: a legacy shadow's whole timer never lifts shared whole once whole or a group changed; group-derived aggregates give none", (t) => {
  // (1)–(2): quota cooldowns of both groups (or the 3P group alone) with a
  // quota, non-quota or empty lastError; clear-cooldown 3p after the writer
  // loaded v1; the writer then saves its old deadlines.
  for (const lastError of [quota, "network error", null]) {
    for (const groupsLabel of ["both", "3p only"]) {
      const what = `${groupsLabel}, lastError ${JSON.stringify(lastError)}`;
      const dir = owner(t);
      home(dir, "x");
      const qc = groupsLabel === "both" ? { gemini: W, "3p": Q } : { "3p": Q };
      put(dir, shared, { accounts: { x: row({ lastUsedMs: 1, cooldownUntilMs: Q, quotaCooldowns: qc, lastError }) } });
      const writer = loadLedger(dir);
      mutatePoolState(dir, { kind: "clearCooldown", label: "x", group: "3p" }, 0);
      const before = { whole: versionOf(dir, "x", "whole"), "3p": versionOf(dir, "x", "3p"), gemini: versionOf(dir, "x", "gemini") };
      assert.deepEqual(before["3p"], [1, 1], `${what}: the administrator's 3P version`);
      assert.deepEqual(before.gemini, [0, 0], `${what}: gemini still legacy`);
      markAccountUse(writer, "x");
      saveLedger(dir, writer);
      const file = json(dir, shared).accounts.x;
      const shadow = json(dir, overlay).accounts.x;
      assert.equal(shadow.fieldVersions, undefined, `${what}: a legacy shadow`);
      assert.equal(shadow.wholeAccountCooldownUntilMs, 0, `${what}: the shadow's whole timer is zero`);
      assert.equal(file.wholeAccountCooldownUntilMs ?? 0, 0, `${what}: shared whole unchanged`);
      assert.deepEqual(versionOf(dir, "x", "whole"), before.whole, `${what}: whole version unchanged`);
      assert.equal(file.quotaCooldowns?.["3p"] ?? 0, 0, `${what}: 3P keeps the administrator's zero`);
      assert.deepEqual(versionOf(dir, "x", "3p"), before["3p"], `${what}: 3P version unchanged`);
      assert.equal(file.quotaCooldowns?.gemini ?? 0, groupsLabel === "both" ? W : 0, `${what}: gemini`);
      assert.equal(versionOf(dir, "x", "gemini")[0], 0, `${what}: gemini had no administrator version`);
      assert.equal(thirdParty(read(dir, "x")), 0, `${what}: 3P open`);
      assert.equal(pick3p(dir), "x", `${what}: a 3P model picks x`);
    }
  }

  // (3) An own whole timer (C > max(G, P)) is imported while every version is
  // zero, and not after clear-cooldown 3p.
  for (const cleared of [false, true]) {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row({ lastUsedMs: 1 }) } });
    const writer = loadLedger(dir);
    if (cleared) mutatePoolState(dir, { kind: "clearCooldown", label: "x", group: "3p" }, 0);
    else adminCommit(dir);
    markAccountCooldown(writer, "x", H, "session start failed");
    saveLedger(dir, writer);
    assert.equal(json(dir, overlay).accounts.x.wholeAccountCooldownUntilMs, H, "the shadow's own whole timer");
    if (!cleared) {
      assert.equal(json(dir, shared).accounts.x.wholeAccountCooldownUntilMs, H, "imported at zero versions");
      assert.deepEqual(versionOf(dir, "x", "whole"), [0, 1], "the import takes a field revision");
      assert.equal(pick3p(dir), null, "closed for 3P");
    } else {
      assert.equal(json(dir, shared).accounts.x.wholeAccountCooldownUntilMs ?? 0, 0, "not imported after clear 3p");
      assert.equal(whole(read(dir, "x")), 0);
      assert.equal(pick3p(dir), "x", "x stays a 3P candidate");
    }
  }

  // (4) The writer's current record (Gemini only) and its earlier shadow (3P
  // only) give no whole timer — on a satellite, where versions stay zero.
  {
    const dir = owner(t);
    home(dir, "x");
    writeFileSync(join(dir, "pool-satellite"), "");
    put(dir, shared, { accounts: { x: row({ lastUsedMs: 1 }) } });
    const earlier = loadLedger(dir);
    const current = loadLedger(dir);
    const ownerSide = owner(t);
    home(ownerSide, "x");
    put(ownerSide, shared, { accounts: { x: row({ lastUsedMs: 1 }) } });
    adminCommit(ownerSide);
    writeFileSync(join(dir, shared), readFileSync(join(ownerSide, shared)));
    markAccountQuotaCooldown(earlier, "x", Q, quota, "claude-sonnet");
    saveLedger(dir, earlier);
    markAccountQuotaCooldown(current, "x", W, "⚠ Individual quota reached. Resets in 1h.", "gemini-carbon");
    saveLedger(dir, current);
    const shadow = json(dir, overlay).accounts.x;
    assert.equal(shadow.fieldVersions, undefined);
    assert.equal(shadow.wholeAccountCooldownUntilMs, 0, "no whole timer from the two records");
    const x = read(dir, "x");
    assert.equal(whole(x), 0);
    assert.equal(gemini(x), W);
    assert.equal(thirdParty(x), Q);
  }

  // (5) Shared v2 values changed after the writer loaded v1 never enter its shadow.
  {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row({ lastUsedMs: 1 }) } });
    const writer = loadLedger(dir);
    adminCommit(dir);
    const v2 = loadLedger(dir);
    assert.equal(isVersionedLedger(v2), true);
    markAccountQuotaCooldown(v2, "x", H, quota, "claude-sonnet");
    saveLedger(dir, v2);
    markAccountCooldown(writer, "x", W, "network error");
    saveLedger(dir, writer);
    const shadow = json(dir, overlay).accounts.x;
    if (shadow.fieldVersions === undefined) {
      assert.equal(shadow.quotaCooldowns?.["3p"] ?? 0, 0, "no v2 group in the shadow");
      assert.ok(shadow.cooldownUntilMs <= W, "the shadow's aggregate is the writer's own");
    }
    assert.equal(thirdParty(read(dir, "x")), H, "3P keeps the v2 writer's value");
    assert.equal(whole(read(dir, "x")), 0, "the network error's whole timer is not imported over the changed 3P");
  }
});

// ---------------------------------------------------------------------------
// E2 H10 (§3.2): an aggregate the groups explain migrates to a zero whole
// timer whatever the cause; reconciliation and the post-turn lift follow the
// isQuotaCooldownOnly predicate; over v1 both keep main's semantics.
// ---------------------------------------------------------------------------

const usable = (nowMs) => {
  const obs = {
    state: "usable", exhaustedUntilMs: null, confirmedBucketIds: ["duration:18000000"], hasIncompleteRows: false,
    windows: [{ bucketId: "duration:18000000", durationMs: 18_000_000, utilization: 0.1, resetAtMs: nowMs + 3_600_000,
      exhausted: false, observedAtMs: nowMs }],
  };
  return { geminiResetAtMs: 0, threePartyResetAtMs: 0, groups: { gemini: obs, "3p": structuredClone(obs) } };
};
const locationError = "User location is not supported for the API use.";
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("E2 H10: group-explained aggregates migrate to a zero whole timer; reconciliation and the post-turn lift follow the predicate", async (t) => {
  // Short timers relative to this test's start, not the module's: under load
  // the harness reaches this test after the module-level W (now + 6 s) expired.
  const W = Date.now() + 6_000;
  const Q = Date.now() + 12_000;
  const v1Writer = (marks) => {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row({ lastUsedMs: 1 }) } });
    const ledger = loadLedger(dir);
    marks(ledger);
    saveLedger(dir, ledger);
    assert.equal(json(dir, shared).schemaVersion, undefined, "marks keep v1");
    return dir;
  };
  // (1) session start failed sets C, a later quota refusal (≤ C) copies C into both groups.
  {
    const C = now + 30_000;
    const dir = v1Writer((l) => {
      markAccountCooldown(l, "x", C, "session start failed");
      markAccountQuotaCooldown(l, "x", W, quota, "claude-sonnet");
    });
    assert.deepEqual(json(dir, shared).accounts.x.quotaCooldowns, { gemini: C, "3p": C });
    adminCommit(dir);
    assert.equal(whole(read(dir, "x")), 0, "(1) whole 0");
    assert.deepEqual([gemini(read(dir, "x")), thirdParty(read(dir, "x"))], [C, C]);
    mutatePoolState(dir, { kind: "clearCooldown", label: "x", group: "gemini" });
    assert.deepEqual([gemini(read(dir, "x")), thirdParty(read(dir, "x"))], [0, C], "(1) gemini free, 3P waits");
  }
  // (2) a general refusal until W, then a Claude refusal until Q > W.
  for (const lift of ["clear-cooldown", "successful turn"]) {
    const dir = v1Writer((l) => {
      markAccountCooldown(l, "x", W, "session start failed");
      markAccountQuotaCooldown(l, "x", Q, quota, "claude-sonnet");
    });
    adminCommit(dir);
    assert.equal(whole(read(dir, "x")), 0, "(2) whole 0");
    assert.deepEqual([gemini(read(dir, "x")), thirdParty(read(dir, "x"))], [W, Q]);
    if (lift === "clear-cooldown") mutatePoolState(dir, { kind: "clearCooldown", label: "x", group: "gemini" });
    else {
      const ledger = loadLedger(dir);
      assert.equal(clearAccountGroupQuotaCooldown(ledger, "x", "gemini-carbon"), true);
      saveLedger(dir, ledger);
    }
    assert.deepEqual([gemini(read(dir, "x")), thirdParty(read(dir, "x"))], [0, Q], `(2) ${lift}: gemini free, Claude waits`);
  }
  // (3) a Gemini quota until G, then a non-quota refusal T < G raises 3P to T.
  {
    const G = now + 60_000;
    const T = Date.now() + 600;
    const dir = v1Writer((l) => {
      markAccountQuotaCooldown(l, "x", G, "⚠ Individual quota reached. Resets in 1h.", "gemini-carbon");
      markAccountCooldown(l, "x", T, "network error");
    });
    assert.equal(json(dir, shared).accounts.x.lastError, "network error");
    adminCommit(dir);
    assert.equal(whole(read(dir, "x")), 0, "(3) whole 0");
    assert.equal(pick3p(dir), null, "(3) 3P waits until T");
    await sleepMs(Math.max(0, T - Date.now()) + 50);
    assert.equal(pick3p(dir), "x", "(3) after T a 3P model picks x");
    assert.equal(gemini(read(dir, "x")), G, "(3) Gemini waits until G");
  }
  // (4) the single positive group equals C: the other group is free at once.
  {
    const dir = v1Writer((l) => markAccountQuotaCooldown(l, "x", W, "⚠ Individual quota reached. Resets in 1h.", "gemini-carbon"));
    adminCommit(dir);
    assert.equal(whole(read(dir, "x")), 0, "(4) whole 0");
    assert.equal(pick3p(dir), "x", "(4) 3P free");
  }
  // (5) the cause never matters: quota, non-quota, empty, unknown lastError, ineligibleAtMs.
  const fixtures = {
    "(1)": { cooldownUntilMs: Q, quotaCooldowns: { gemini: Q, "3p": Q } },
    "(2)": { cooldownUntilMs: Q, quotaCooldowns: { gemini: W, "3p": Q } },
    "(3)": { cooldownUntilMs: H, quotaCooldowns: { gemini: H, "3p": W } },
    "(4)": { cooldownUntilMs: W, quotaCooldowns: { gemini: W } },
  };
  for (const [name, fixture] of Object.entries(fixtures)) {
    for (const lastError of [quota, "network error", null, "something unexpected", locationError]) {
      for (const ineligible of [false, true]) {
        const dir = owner(t);
        home(dir, "x");
        put(dir, shared, { accounts: { x: row({ ...fixture, lastError, ...(ineligible ? { ineligibleAtMs: now } : {}) }) } });
        adminCommit(dir);
        assert.equal(json(dir, shared).accounts.x.wholeAccountCooldownUntilMs, 0,
          `(5) ${name} ${JSON.stringify(lastError)} ineligible=${ineligible}: whole 0`);
      }
    }
  }
  // (6) C > max(G, P) is a whole timer of its own; clear-cooldown gemini keeps it.
  {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row({ cooldownUntilMs: H, quotaCooldowns: { gemini: W, "3p": Q }, lastError: quota }) } });
    adminCommit(dir);
    assert.equal(whole(read(dir, "x")), H, "(6) whole C");
    mutatePoolState(dir, { kind: "clearCooldown", label: "x", group: "gemini" });
    assert.equal(whole(read(dir, "x")), H, "(6) clear-cooldown gemini keeps whole");
    assert.equal(gemini(read(dir, "x")), H);
  }
  // (7) location: 3P quota until P, then a location refusal on Gemini until L < P.
  const P = now + 60_000;
  const L = now + 30_000;
  const locationMarks = (l) => {
    markAccountQuotaCooldown(l, "x", P, quota, "claude-sonnet");
    markAccountCooldown(l, "x", L, locationError);
    markAccountIneligible(l, "x");
  };
  {
    const dir = v1Writer(locationMarks);
    adminCommit(dir);
    const x = read(dir, "x");
    assert.deepEqual([whole(x), x.quotaCooldowns.gemini, x.quotaCooldowns["3p"]], [0, L, P], "(7) migrated");
    const before = json(dir, shared).accounts.x;
    const ledger = loadLedger(dir);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", usable(Date.now()), 0, Date.now()), false, "(7) reconcile skips");
    assert.equal(clearAccountGroupQuotaCooldown(ledger, "x", "gemini-carbon"), false, "(7) lift skips");
    saveLedger(dir, ledger);
    assert.deepEqual(json(dir, shared).accounts.x, before, "(7) record and versions unchanged");
  }
  // (8) an own whole timer with a quota lastError: the lift and the applied
  // reconciliation zero it; ineligible and parked records stay unchanged.
  const own = { cooldownUntilMs: H, quotaCooldowns: { gemini: W, "3p": Q }, lastError: quota, lastUsedMs: 5 };
  for (const action of ["lift", "reconcile"]) {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row(own) } });
    adminCommit(dir);
    assert.equal(whole(read(dir, "x")), H);
    const ledger = loadLedger(dir);
    const at = Date.now();
    const changed = action === "lift"
      ? clearAccountGroupQuotaCooldown(ledger, "x", "gemini-carbon", at)
      : reconcileAccountQuotaCooldown(ledger, "x", usable(at), 0, at);
    assert.equal(changed, true, `(8) ${action} applies`);
    saveLedger(dir, ledger);
    const x = json(dir, shared).accounts.x;
    assert.deepEqual([x.wholeAccountCooldownUntilMs, x.quotaCooldowns?.gemini ?? 0, x.quotaCooldowns?.["3p"] ?? 0, x.cooldownUntilMs],
      [0, 0, 0, 0], `(8) ${action}: whole and both groups zero`);
    assert.ok(x.lastUsedMs >= at, `(8) ${action}: lastUsedMs = max(lastUsedMs, now)`);
    assert.equal(x.lastError, null, `(8) ${action}: lastError cleared`);
  }
  for (const [name, extra] of [["ineligible", { ineligibleAtMs: now }], ["parked null", { parkedReason: null }],
    ["parked empty", { parkedReason: "" }]]) {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row({ ...own, ...extra }) } });
    adminCommit(dir);
    const before = json(dir, shared).accounts.x;
    const ledger = loadLedger(dir);
    assert.equal(clearAccountGroupQuotaCooldown(ledger, "x", "gemini-carbon"), false, `(8) ${name}: lift skips`);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", usable(Date.now()), 0, Date.now()), false, `(8) ${name}: reconcile skips`);
    saveLedger(dir, ledger);
    assert.deepEqual(json(dir, shared).accounts.x, before, `(8) ${name}: unchanged`);
  }
  // (9) Over v1, before the first administrative write: main's semantics.
  {
    const dir = v1Writer(locationMarks);
    const before = json(dir, shared);
    const ledger = loadLedger(dir);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", usable(Date.now()), 0, Date.now()), false);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", { geminiResetAtMs: 0, threePartyResetAtMs: 0 }, 0, Date.now()), false);
    assert.equal(clearAccountGroupQuotaCooldown(ledger, "x", "gemini-carbon"), false);
    saveLedger(dir, ledger);
    assert.deepEqual(json(dir, shared), before, "(9)/(7) v1 unchanged");
  }
  for (const action of ["lift", "reconcile with groups", "reconcile legacy"]) {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row(own) } });
    const ledger = loadLedger(dir);
    const at = Date.now();
    const changed = action === "lift"
      ? clearAccountGroupQuotaCooldown(ledger, "x", "gemini-carbon", at)
      : reconcileAccountQuotaCooldown(ledger, "x",
        action === "reconcile legacy" ? { geminiResetAtMs: 0, threePartyResetAtMs: 0 } : usable(at), 0, at);
    assert.equal(changed, true);
    saveLedger(dir, ledger);
    const file = json(dir, shared);
    assert.equal(file.schemaVersion, undefined, `(9) ${action}: still v1`);
    const x = file.accounts.x;
    // main: the aggregate and both groups go, lastError clears, lastUsedMs = max(lastUsedMs, now).
    assert.equal(x.cooldownUntilMs, 0, `(9) ${action}`);
    assert.equal(x.quotaCooldowns, undefined, `(9) ${action}`);
    assert.equal(x.lastError, null, `(9) ${action}`);
    assert.ok(x.lastUsedMs >= at, `(9) ${action}`);
    assert.equal(x.wholeAccountCooldownUntilMs, undefined, `(9) ${action}: no v2 field`);
  }
  // An applied reconciliation with a zero result clears a stale quota lastError
  // even when no timer changes — main's `nextCooldown === 0 && lastError !== null`;
  // v2 gives the same as v1.
  for (const v2 of [false, true]) {
    const dir = owner(t);
    home(dir, "x");
    put(dir, shared, { accounts: { x: row({ lastUsedMs: 5, lastError: quota }) } });
    if (v2) adminCommit(dir);
    const ledger = loadLedger(dir);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", usable(Date.now()), 0, Date.now()), true,
      `zero result, ${v2 ? "v2" : "v1"}: applied`);
    saveLedger(dir, ledger);
    const x = json(dir, shared).accounts.x;
    assert.equal(json(dir, shared).schemaVersion, v2 ? 2 : undefined);
    assert.equal(x.lastError, null, `zero result, ${v2 ? "v2" : "v1"}: lastError cleared`);
    assert.equal(x.cooldownUntilMs, 0);
  }
});

// ---------------------------------------------------------------------------
// E2 H10 (9) (§3.4 «Известное отличие сверки после миграции», E5): over v1 the
// /usage reconciliation stays main's even though the real probe always passes
// the per-group breakdown — each group takes the snapshot's reset plus jitter,
// a group absent from the snapshot is zeroed, a still-running term may shrink.
// Window coverage (§4.1) applies only after migration. Compared against the
// real src/accounts.ts of main c4e690ee when the git history is at hand, and
// against main's values written out below in any case.
// ---------------------------------------------------------------------------

const MAIN_REV = "c4e690ee";
const loadMainAccounts = async (t) => {
  let source;
  try {
    source = execFileSync("git", ["show", `${MAIN_REV}:plugins/bb-plugin-provider-agy/src/accounts.ts`], {
      cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  const dir = mkdtempSync(join(tmpdir(), "agy-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, "accounts.ts"), source);
  return import(pathToFileURL(join(dir, "accounts.ts")).href);
};

test("E2 H10 (9): over v1, /usage reconciliation with the group breakdown equals main c4e690ee (absent group, partial coverage, exhausted over a legacy term, full usable)", async (t) => {
  const main = await loadMainAccounts(t);
  if (main === null) t.diagnostic(`main ${MAIN_REV} is not reachable through git here: only main's written-out values are checked`);
  const at = Date.now();
  const G = at + 30_000;
  const P = at + 90_000;
  const R = at + 20_000;
  const jitter = 250;
  const window = (bucketId, extra = {}) => ({
    bucketId, durationMs: 18_000_000, utilization: 0.1, resetAtMs: at + 3_600_000, exhausted: false, observedAtMs: at, ...extra,
  });
  const usableObs = (extra = {}) => ({
    state: "usable", exhaustedUntilMs: null, confirmedBucketIds: ["duration:18000000"], hasIncompleteRows: false,
    windows: [window("duration:18000000")], ...extra,
  });
  const snap = (groups) => ({
    geminiResetAtMs: groups.gemini?.exhaustedUntilMs ?? 0,
    threePartyResetAtMs: groups["3p"]?.exhaustedUntilMs ?? 0,
    groups,
  });
  const legacy = { cooldownUntilMs: P, quotaCooldowns: { gemini: G, "3p": P }, lastError: quota, lastUsedMs: 5, cooldownUpdatedAtMs: 5 };
  const known = { "3p": [window("duration:604800000", { durationMs: 604_800_000, exhausted: true, resetAtMs: P })] };
  const cases = [
    {
      name: "a group absent from the snapshot is zeroed",
      snapshot: snap({ "3p": usableObs() }),
      expected: { cooldownUntilMs: 0, quotaCooldowns: undefined, lastError: null },
    },
    {
      name: "partial coverage (incomplete rows, an unconfirmed known window) does not keep the term",
      snapshot: snap({ gemini: usableObs(), "3p": usableObs({ state: "partial", hasIncompleteRows: true }) }),
      knownWindows: known,
      expected: { cooldownUntilMs: 0, quotaCooldowns: undefined, lastError: null },
    },
    {
      name: "exhausted with an earlier reset shortens the legacy term",
      snapshot: snap({
        gemini: usableObs(),
        "3p": { state: "exhausted", exhaustedUntilMs: R, confirmedBucketIds: ["duration:18000000"], hasIncompleteRows: false,
          windows: [window("duration:18000000", { exhausted: true, resetAtMs: R, utilization: 1 })] },
      }),
      knownWindows: known,
      expected: { cooldownUntilMs: R + jitter, quotaCooldowns: { "3p": R + jitter }, lastError: quota },
    },
    {
      name: "full usable coverage lifts everything",
      snapshot: snap({ gemini: usableObs(), "3p": usableObs() }),
      expected: { cooldownUntilMs: 0, quotaCooldowns: undefined, lastError: null },
    },
  ];
  for (const side of ["owner", "satellite"]) {
    for (const { name, snapshot, knownWindows, expected } of cases) {
      const what = `${side}: ${name}`;
      const fixture = () => {
        const dir = owner(t);
        home(dir, "x");
        home(dir, "y");
        if (side === "satellite") writeFileSync(join(dir, "pool-satellite"), "");
        put(dir, shared, { accounts: { x: row(legacy), y: row({ lastUsedMs: 7 }) } });
        return dir;
      };
      const files = (dir) => {
        const out = { shared: json(dir, shared) };
        try {
          out.overlay = json(dir, overlay);
        } catch {
          out.overlay = null;
        }
        return out;
      };

      const dir = fixture();
      const ledger = loadLedger(dir);
      const changed = reconcileAccountQuotaCooldown(ledger, "x", structuredClone(snapshot), jitter, at, knownWindows);
      saveLedger(dir, ledger);
      const got = files(dir);
      assert.equal(got.shared.schemaVersion, undefined, `${what}: still v1`);
      assert.equal(changed, true, `${what}: applied`);
      const x = loadLedger(dir).accounts.x;
      assert.equal(x.cooldownUntilMs, expected.cooldownUntilMs, `${what}: aggregate as main`);
      assert.deepEqual(x.quotaCooldowns, expected.quotaCooldowns, `${what}: groups as main`);
      assert.equal(x.lastError, expected.lastError, `${what}: lastError as main`);
      assert.equal(x.lastUsedMs, at, `${what}: lastUsedMs = max(lastUsedMs, now)`);
      assert.equal(x.wholeAccountCooldownUntilMs, undefined, `${what}: no v2 field`);

      if (main !== null) {
        const ref = fixture();
        const mainLedger = main.loadLedger(ref);
        const mainChanged = main.reconcileAccountQuotaCooldown(mainLedger, "x", structuredClone(snapshot), jitter, at);
        main.saveLedger(ref, mainLedger);
        assert.equal(changed, mainChanged, `${what}: same verdict as main`);
        // main has no satellite marker: every instance wrote shared. A satellite
        // never writes shared (§3.1), so there only the overlay and the
        // effective timers are main's.
        if (side === "owner") {
          assert.deepEqual(got.shared, files(ref).shared, `${what}: the shared file equals main's`);
        } else {
          assert.deepEqual(got.shared.accounts.x, row(legacy), `${what}: a satellite leaves shared alone`);
        }
        // writtenMs and cooldownReconciledAtMs are wall-clock save stamps.
        const strip = (o) => o === null ? null : JSON.parse(JSON.stringify(o, (k, v) => (k === "writtenMs" || k === "cooldownReconciledAtMs" ? undefined : v)));
        assert.deepEqual(strip(got.overlay), strip(files(ref).overlay), `${what}: the overlay equals main's`);
        for (const family of ["gemini-carbon", "claude-sonnet"]) {
          assert.equal(effectiveCooldownUntilMs(x, family), main.effectiveCooldownUntilMs(main.loadLedger(ref).accounts.x, family),
            `${what}: ${family} effective timer equals main's`);
        }
      }
    }
  }
});
