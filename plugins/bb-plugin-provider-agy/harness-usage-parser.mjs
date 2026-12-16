import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseAgyUsageQuota } from "./src/agy-cli.ts";
import {
  effectiveCooldownUntilMs,
  markAccountQuotaCooldown,
  reconcileAccountQuotaCooldown,
  saveLedger,
} from "./src/accounts.ts";
import { loadPoolLedger, mutatePoolState } from "./src/pool-state.ts";

function makeTempPool(t, labels) {
  const dir = mkdtempSync(join(tmpdir(), "agy-parser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), "tok");
  }
  return dir;
}

function envelope(groups) {
  return JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    command: { name: "usage", data: { groups } },
  });
}

test("parseAgyUsageQuota parses realistic 5h/7d/extra windows, decimals, sub-1%, amount, disabled, omitempty, and resets", () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const future5h = new Date(now + 5 * 3_600_000).toISOString();
  const future7d = new Date(now + 7 * 86_400_000).toISOString();
  const future24h = new Date(now + 24 * 3_600_000).toISOString();
  const pastIso = new Date(now - 60_000).toISOString();

  const json = envelope([
    {
      name: "  Gemini   Models ",
      buckets: [
        { id: "gemini-5h", window: "5h", remaining_fraction: 0.58, reset_time: future5h },
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 1, reset_time: pastIso },
        { id: "gemini-extra-24h", window: "24h", remaining_fraction: 0.0004288, reset_time: future24h },
        { id: "custom-secret-user@corp.local", window: "2d", remaining_amount: 12, reset_time: future7d },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: pastIso },
        { id: "claude-7d", window: "7d", reset_time: future7d }, // Go omitempty
        { id: "gpt-disabled", window: "15m", disabled: true },
        { id: "3p-zero-amount", window: "1h", remaining_amount: 0 },
      ],
    },
    {
      name: "Unknown Image Group",
      buckets: [
        { id: "image-gen-5h", window: "5h", remaining_fraction: 0, reset_time: future5h },
      ],
    },
  ]);

  const parsed = parseAgyUsageQuota(json, now, 30 * 60_000);
  assert.ok(parsed !== null);
  assert.ok(!JSON.stringify(parsed).includes("secret-user@corp.local"));

  const gem = parsed.groups.gemini;
  assert.ok(gem);
  assert.equal(gem.state, "exhausted");
  assert.equal(gem.hasIncompleteRows, false);
  assert.equal(gem.exhaustedUntilMs, Date.parse(future24h));
  assert.equal(parsed.geminiResetAtMs, Date.parse(future24h));
  assert.equal(gem.windows.length, 4);

  const g5h = gem.windows.find((w) => w.bucketId === "duration:18000000");
  assert.ok(g5h);
  assert.equal(g5h.utilization, 1 - 0.58);
  assert.equal(g5h.exhausted, false);
  assert.equal(g5h.resetAtMs, Date.parse(future5h));

  // Explicit usable with past reset keeps resetAtMs: null and IS confirmed
  const g7d = gem.windows.find((w) => w.bucketId === "duration:604800000");
  assert.ok(g7d);
  assert.equal(g7d.utilization, 0);
  assert.equal(g7d.resetAtMs, null);
  assert.equal(g7d.exhausted, false);
  assert.ok(gem.confirmedBucketIds.includes("duration:604800000"));

  // Amount-only > 0 has utilization: null, exhausted: false
  const gCustom = gem.windows.find((w) => w.durationMs === 2 * 86_400_000);
  assert.ok(gCustom);
  assert.equal(gCustom.utilization, null);
  assert.equal(gCustom.exhausted, false);
  assert.match(gCustom.bucketId, /^hash:[0-9a-f]{64}$/);
  assert.ok(gem.confirmedBucketIds.includes(gCustom.bucketId));

  // Unknown group was skipped, never attributed to Gemini
  assert.equal(gem.windows.some((w) => w.durationMs === 18_000_000 && w.exhausted), false);

  const p3 = parsed.groups["3p"];
  assert.ok(p3);
  assert.equal(p3.state, "exhausted");
  // Exhausted with past/missing reset gets 30m fallback, resetAtMs: null, and NOT in confirmedBucketIds
  const p5h = p3.windows.find((w) => w.bucketId === "duration:18000000");
  assert.ok(p5h);
  assert.equal(p5h.exhausted, true);
  assert.equal(p5h.utilization, 1);
  assert.equal(p5h.resetAtMs, null);
  assert.ok(!p3.confirmedBucketIds.includes("duration:18000000"));

  // Go omitempty future reset -> utilization 1, confirmed
  const p7d = p3.windows.find((w) => w.bucketId === "duration:604800000");
  assert.ok(p7d);
  assert.equal(p7d.utilization, 1);
  assert.equal(p7d.exhausted, true);
  assert.equal(p7d.resetAtMs, Date.parse(future7d));
  assert.ok(p3.confirmedBucketIds.includes("duration:604800000"));

  // Disabled without numeric measure -> utilization null
  const pDis = p3.windows.find((w) => w.durationMs === 900_000);
  assert.ok(pDis);
  assert.equal(pDis.utilization, null);
  assert.equal(pDis.exhausted, true);

  // Explicit zero remaining_amount -> utilization 1
  const pZeroAmt = p3.windows.find((w) => w.durationMs === 3_600_000);
  assert.ok(pZeroAmt);
  assert.equal(pZeroAmt.utilization, 1);
  assert.equal(pZeroAmt.exhausted, true);
});

test("parseAgyUsageQuota separates non-standard same-duration buckets, normalizes aliases, rejects bad envelopes & bad duplicates", () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const future = new Date(now + 3_600_000).toISOString();

  assert.equal(parseAgyUsageQuota("not json", now), null);
  assert.equal(parseAgyUsageQuota("null", now), null);
  assert.equal(parseAgyUsageQuota(JSON.stringify({ status: "ERROR", command: { data: { groups: [] } } }), now), null);
  assert.equal(parseAgyUsageQuota(envelope([]), now), null);
  assert.equal(
    parseAgyUsageQuota(
      envelope([{ name: "Gemini", buckets: [{ id: "", remaining_fraction: "bad" }] }]),
      now,
    ),
    null,
  );

  // Alias equivalence: gemini-weekly and gemini-7d map to duration:604800000
  const a1 = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.4 }] }]),
    now,
  );
  const a2 = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-7d", window: "7d", remaining_fraction: 0.4 }] }]),
    now,
  );
  assert.equal(a1.groups.gemini.windows[0].bucketId, "duration:604800000");
  assert.equal(a2.groups.gemini.windows[0].bucketId, "duration:604800000");

  // Non-standard same-duration buckets remain distinct; prefix 3p- overrides group name
  const split = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-pro-5h", window: "5h", remaining_fraction: 0.9, reset_time: future },
          { id: "gemini-flash-5h", window: "5h", remaining_fraction: 0.8, reset_time: future },
          { id: "3p-override-5h", window: "5h", remaining_fraction: 0.5, reset_time: future },
        ],
      },
    ]),
    now,
  );
  assert.equal(split.groups.gemini.windows.length, 2);
  assert.notEqual(split.groups.gemini.windows[0].bucketId, split.groups.gemini.windows[1].bucketId);
  assert.equal(split.groups["3p"].windows.length, 1);

  // Invalid present numeric field is NOT omitempty and NOT usable; invalid duplicate does not confirm
  const dupInvalid = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-5h", window: "5h", remaining_fraction: 0.7, reset_time: future },
          { id: "gemini-5h", window: "5h", remaining_fraction: -0.2, reset_time: future },
          { id: "gemini-7d", window: "7d", remaining_fraction: 0.6, reset_time: future },
        ],
      },
    ]),
    now,
  );
  assert.equal(dupInvalid.groups.gemini.state, "partial");
  assert.equal(dupInvalid.groups.gemini.hasIncompleteRows, true);
  assert.ok(!dupInvalid.groups.gemini.confirmedBucketIds.includes("duration:18000000"));
  assert.ok(dupInvalid.groups.gemini.confirmedBucketIds.includes("duration:604800000"));
});

test("reconciliation forbids shortening on incomplete coverage, legacy exhausted, or fallback reset; allows on full coverage", (t) => {
  const dir = makeTempPool(t, ["a1"]);
  const now = Date.now();
  const tenH = now + 10 * 3_600_000;
  const twoH = now + 2 * 3_600_000;
  const twoHIso = new Date(twoH).toISOString();
  const fiveHIso = new Date(now + 5 * 3_600_000).toISOString();

  // 1) Unknown refusal -> required [5h, 7d]; 5h-only or weekly-only exhausted CANNOT shorten 10h -> 2h
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  let ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ Individual quota reached. Resets in 10h0m0s.", "gemini-4-neon");
  saveLedger(dir, ledger);

  const only5hExhausted = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: twoHIso }] }]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only5hExhausted, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  const only7dExhausted = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-7d", window: "7d", remaining_fraction: 0, reset_time: twoHIso }] }]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only7dExhausted, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  // 2) Full coverage: 5h usable + 7d exhausted with future reset -> shortens 10h -> 2h
  const full2h = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: fiveHIso },
          { id: "gemini-7d", window: "7d", remaining_fraction: 0, reset_time: twoHIso },
        ],
      },
    ]),
    now,
  );
  ledger = loadPoolLedger(dir);
  assert.equal(reconcileAccountQuotaCooldown(ledger, "a1", full2h, 0, now), true);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), twoH);
  assert.equal(loadPoolLedger(dir).accounts.a1.quotaCooldownWindows.gemini.source, "usage");

  // 3) Exhausted without valid reset (uses 30m fallback) NEVER confirms shortening
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  const fallbackOnly = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-5h", window: "5h", remaining_fraction: 0 }, // missing reset -> 30m fallback!
          { id: "gemini-7d", window: "7d", remaining_fraction: 0.8, reset_time: fiveHIso },
        ],
      },
    ]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", fallbackOnly, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  // 4) Known exhausted 7d window outside 15m UI TTL (observedAtMs = now - 25m, resetAtMs > now) blocks shortening by 5h-only!
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ 5-hour quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  const staleCacheKnownWindows = {
    gemini: [
      {
        bucketId: "duration:604800000",
        durationMs: 604_800_000,
        utilization: 1,
        resetAtMs: tenH,
        exhausted: true,
        observedAtMs: now - 25 * 60_000, // outside 15m UI TTL!
      },
    ],
  };
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only5hExhausted, 0, now, staleCacheKnownWindows);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  // 5) Legacy cooldown without hints: weekly-only usable clears; weekly-only exhausted cannot shorten!
  writeFileSync(
    join(dir, "accounts-state.json"),
    JSON.stringify({
      schemaVersion: 2,
      pool: { accountSelection: "stay", switchThreshold: 0.98 },
      routingRevision: 0,
      accounts: {
        a1: {
          enabled: true,
          order: 1,
          inventoryPresent: true,
          priority: 1,
          cooldownUntilMs: tenH,
          wholeAccountCooldownUntilMs: 0,
          quotaCooldowns: { gemini: tenH },
          lastUsedMs: now - 1000,
          lastError: "⚠ Individual quota reached.",
        },
      },
    }),
  );
  const legacyUsableWeeklyOnly = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9 }] }]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only7dExhausted, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  ledger = loadPoolLedger(dir);
  assert.equal(reconcileAccountQuotaCooldown(ledger, "a1", legacyUsableWeeklyOnly, 0, now), true);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), 0);

  // 6) Neighbor group ("3p") is untouched when gemini is reconciled
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ 5-hour third-party usage limit reached.", "claude-opus-5-5");
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", legacyUsableWeeklyOnly, 0, now); // missing 3p -> 3p untouched
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "claude-opus-5-5"), tenH);
});
