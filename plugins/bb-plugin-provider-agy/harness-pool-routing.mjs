import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withAccountsLock } from "./src/pool-files.ts";
import { mutatePoolState, readLockedRoutingView } from "./src/pool-state.ts";
import {
  computeActiveGroups,
  effectiveFailureGroup,
  pickPoolAccount,
  quotaGroupOfModel,
  recordRoutingDispatchLocked,
  reserveFirstTurn,
  updateRoutingCursor,
} from "./src/pool-routing.ts";

function makeTempPool(t, labels) {
  const dir = mkdtempSync(join(tmpdir(), "agy-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), "tok");
  }
  return dir;
}

function writeUsage(dir, accounts) {
  writeFileSync(
    join(dir, "accounts-usage.json"),
    JSON.stringify({ schemaVersion: 1, accounts }, null, 2),
  );
}

function writeModels(dir, accounts) {
  writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({ accounts }, null, 2));
}

function setOrderAndConfig(dir, labelsOrder, config = {}) {
  mutatePoolState(dir, { kind: "reorder", labels: labelsOrder });
  if (config.accountSelection !== undefined) {
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "accountSelection",
      value: config.accountSelection,
    });
  }
  if (config.switchThreshold !== undefined) {
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "switchThreshold",
      value: config.switchThreshold,
    });
  }
}

test("effectiveFailureGroup resolves explicit group, header scope, then attempt group", () => {
  assert.equal(quotaGroupOfModel("claude-opus-5-5"), "3p");
  assert.equal(quotaGroupOfModel("gpt-5"), "3p");
  assert.equal(quotaGroupOfModel("gemini-4-neon"), "gemini");
  assert.equal(quotaGroupOfModel(undefined, "claude-sonnet-5-5"), "3p");
  assert.equal(quotaGroupOfModel(undefined, null), "gemini");

  // Header scope overrides attemptGroup (§3.1)
  assert.equal(
    effectiveFailureGroup({
      errorText: "⚠️ Individual quota reached. Please upgrade. Resets in 2 hours.",
      attemptGroup: "3p",
    }),
    "gemini",
  );
  assert.equal(
    effectiveFailureGroup({
      errorText: "⚠ 5-hour third-party usage limit reached. Resets in 30m.",
      attemptGroup: "gemini",
    }),
    "3p",
  );
  // Explicit structured group wins over header and model
  assert.equal(
    effectiveFailureGroup({
      structuredGroup: "3p",
      errorText: "⚠️ Individual quota reached. Resets in 10m.",
      attemptGroup: "gemini",
    }),
    "3p",
  );
  // Body hint ("Switch to Gemini models") without third-party header uses attemptGroup
  assert.equal(
    effectiveFailureGroup({
      errorText: "Rate limit reached. Switch to Gemini models or wait. Resets in 10m.",
      attemptGroup: "3p",
    }),
    "3p",
  );
});

test("strategies stay wrap/persistence, first, spread, and expiring-first across both groups", (t) => {
  const dir = makeTempPool(t, ["a1", "a2", "a3"]);
  const now = Date.now();
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "stay", switchThreshold: 0.98 });

  // 1) STAY: starts at a1, stays on a1; cursor for 3p independent from gemini
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");
  updateRoutingCursor(dir, "a1", "gemini");
  updateRoutingCursor(dir, "a3", "3p");
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a3");

  // Disable/cool a1 for gemini -> stay wraps or advances from a1 -> a2; cursor moves to a2;
  // when a1 recovers later, cursor stays on a2!
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");
  updateRoutingCursor(dir, "a2", "gemini");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");

  // Wrap around from a3 -> a1 when a3 is excluded or disabled
  updateRoutingCursor(dir, "a3", "gemini");
  assert.equal(
    pickPoolAccount(dir, { family: "gemini-4-neon", excludeLabel: "a3", nowMs: now }).picked?.label,
    "a1",
  );

  // 2) FIRST: always picks lowest order available regardless of cursor
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "first" });
  updateRoutingCursor(dir, "a3", "gemini");
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");

  // 3) SPREAD: counts last 60m (ignores >60m and future keys), then remaining rate on longest window
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "spread" });
  writeFileSync(
    join(dir, "accounts-routing.json"),
    JSON.stringify({
      schemaVersion: 1,
      active: {},
      activity: {
        a1: {
          gemini: {
            lastUsedMs: now - 5_000,
            minuteCounts: {
              [String(Math.floor(now / 60_000))]: 2,
              [String(Math.floor(now / 60_000) - 90)]: 100, // expired >60m
              [String(Math.floor(now / 60_000) + 5)]: 50, // future key dropped
            },
          },
        },
        a2: {
          gemini: {
            lastUsedMs: now - 10_000,
            minuteCounts: { [String(Math.floor(now / 60_000) - 10)]: 1 },
          },
        },
        a3: {
          gemini: {
            lastUsedMs: now - 20_000,
            minuteCounts: { [String(Math.floor(now / 60_000))]: 1 },
          },
        },
      },
    }),
  );
  writeUsage(dir, {
    a1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        gemini: [{ bucketId: "7d", durationMs: 604_800_000, utilization: 0.1, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
    a2: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        // 50% remaining over 2h = 0.25/h
        gemini: [{ bucketId: "7d", durationMs: 604_800_000, utilization: 0.5, resetAtMs: now + 7_200_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
    a3: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        // 80% remaining over 2h = 0.40/h (beats a2 which is tied at 1 count!)
        gemini: [{ bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: now + 7_200_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a3");
  // Parallel start reservation shifts spread to a2 (since a3 gets +1 reservation -> 2)
  const release = reserveFirstTurn(dir, "a3", "gemini");
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");
  release();
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a3");

  // Unknown rate sorts after known rates in spread
  withAccountsLock(dir, (canonical) => {
    recordRoutingDispatchLocked(canonical, "a2", "gemini", now);
    recordRoutingDispatchLocked(canonical, "a3", "gemini", now);
  });
  writeUsage(dir, {
    a1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [] }, // no measured window
    },
    a2: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.5, resetAtMs: now + 7_200_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");

  // 4) EXPIRING-FIRST: soonest reset on longest known duration window; missing reset sorts last
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "expiring-first" });
  writeUsage(dir, {
    a1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        "3p": [
          { bucketId: "5h", durationMs: 18_000_000, utilization: 0.2, resetAtMs: now + 100_000, exhausted: false, observedAtMs: now - 1000 },
          { bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: now + 900_000, exhausted: false, observedAtMs: now - 1000 },
        ],
      },
    },
    a2: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        "3p": [
          { bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: now + 400_000, exhausted: false, observedAtMs: now - 1000 },
        ],
      },
    },
    a3: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        "3p": [
          { bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: null, exhausted: false, observedAtMs: now - 1000 },
        ],
      },
    },
  });
  // a2's 7d window resets earlier than a1's 7d (400s < 900s); a3 has null reset -> sorts last
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a2");
  // Even if a3 is lower order, unknown reset loses to known reset
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a1");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a3");
});

test("threshold boundaries (0, 0.98, 1), unknown middle layer, staleness, and model support priority", (t) => {
  const dir = makeTempPool(t, ["b1", "b2", "b3"]);
  const now = Date.now();
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { accountSelection: "first", switchThreshold: 0.98 });

  // b1 is at exact 0.98 (>= switchThreshold -> layer 2), b2 is unknown (layer 1), b3 is 0.50 (< 0.98 -> layer 0)
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.98, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
    // b2 missing -> unknown (layer 1)
    b3: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.50, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }],
        // Exhausted 3p does NOT put b3 into layer 2 for gemini!
        "3p": [{ bucketId: "5h", durationMs: 18_000_000, utilization: 1.0, resetAtMs: now + 3_600_000, exhausted: true, observedAtMs: now - 1000 }],
      },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b3");
  // Without b3, b2 (unknown) beats b1 (at threshold 0.98)
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", excludeLabel: "b3", nowMs: now }).picked?.label, "b2");
  // When all free candidates are above threshold, they still participate!
  assert.equal(
    pickPoolAccount(dir, { family: "gemini-4-neon", attemptedLabels: new Set(["b2", "b3"]), nowMs: now }).picked?.label,
    "b1",
  );
  // Stale (>15m or past reset) drops b3 back into layer 1 (unknown) where b2 beats b3 by order
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.98, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
    b3: {
      lastAttemptAtMs: now - 20 * 60_000,
      lastSuccessAtMs: now - 20 * 60_000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.1, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 20 * 60_000 }] },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b2");

  // switchThreshold = 0 puts ALL fresh measured windows in layer 2 (unknown wins)
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { switchThreshold: 0 });
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.0, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b2");

  // switchThreshold = 1 triggers only at 100% / exhausted
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { switchThreshold: 1 });
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.99, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b1");

  // Model suitability priority BEFORE quota layers (§4 п.2):
  // free supports at/above threshold (b1 at 0.99 >= 0.5) beats unknown with headroom!
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { switchThreshold: 0.5 });
  writeModels(dir, {
    b1: { raw: [{ id: "pro-x", displayName: "Pro X" }], families: ["pro-x"], unsupported: {}, atMs: now - 1000 },
    b3: { raw: [{ id: "gemini-4-neon", displayName: "Neon" }], families: ["gemini-4-neon"], unsupported: {}, atMs: now - 1000 },
  });
  assert.equal(pickPoolAccount(dir, { family: "pro-x", models: JSON.parse(readFileSync(join(dir, "accounts-models.json"), "utf8")).accounts, nowMs: now }).picked?.label, "b1");

  // If supports (b1) is cooling, free unknown (b2) remains eligible while b3 (unsupported) is excluded
  withAccountsLock(dir, (canonical) => {
    const st = JSON.parse(readFileSync(join(canonical, "accounts-state.json"), "utf8"));
    st.accounts.b1.quotaCooldowns = { gemini: now + 120_000 };
    writeFileSync(join(canonical, "accounts-state.json"), JSON.stringify(st, null, 2));
  });
  const cooledRes = pickPoolAccount(dir, {
    family: "pro-x",
    models: JSON.parse(readFileSync(join(dir, "accounts-models.json"), "utf8")).accounts,
    nowMs: now,
  });
  assert.equal(cooledRes.picked?.label, "b2");

  // Disable b2 -> all compatible enabled accounts (b1) are cooling -> waitCandidate is b1
  mutatePoolState(dir, { kind: "setEnabled", label: "b2", enabled: false });
  const waitRes = pickPoolAccount(dir, {
    family: "pro-x",
    models: JSON.parse(readFileSync(join(dir, "accounts-models.json"), "utf8")).accounts,
    nowMs: now,
  });
  assert.equal(waitRes.picked, null);
  assert.equal(waitRes.waitCandidate?.label, "b1");
  assert.equal(waitRes.waitCandidate?.untilMs, now + 120_000);

  // computeActiveGroups: spread marks whole first non-empty tier; other strategies mark single pick
  mutatePoolState(dir, { kind: "setEnabled", label: "b2", enabled: true });
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { accountSelection: "spread", switchThreshold: 0.98 });
  const view = withAccountsLock(dir, (canonical) => readLockedRoutingView(canonical));
  const activeSpread = computeActiveGroups({
    state: view.state,
    mergedAccounts: view.accounts,
    homes: [
      { label: "b1", home: join(dir, "accounts", "b1"), proxy: null },
      { label: "b2", home: join(dir, "accounts", "b2"), proxy: null },
      { label: "b3", home: join(dir, "accounts", "b3"), proxy: null },
    ],
    locallyAvailable: (l) => view.localHomes.has(l),
    usage: { schemaVersion: 1, accounts: {} },
    routing: { schemaVersion: 1, active: {}, activity: {} },
    nowMs: now,
  });
  assert.deepEqual(activeSpread.get("b1"), ["3p"]);
  assert.deepEqual(activeSpread.get("b2"), ["gemini", "3p"]);
  assert.deepEqual(activeSpread.get("b3"), ["gemini", "3p"]);
});
