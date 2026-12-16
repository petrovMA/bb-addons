import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  markAccountCooldown, markAccountIneligible, markAccountQuotaCooldown, markAccountUse,
  reconcileAccountQuotaCooldown, rememberConversation, saveLedger, TOS_DISABLED_COOLDOWN_UNTIL_MS,
} from "./src/accounts.ts";
import { withAccountsLock } from "./src/pool-files.ts";
import { loadPoolLedger, mutatePoolState, readPoolState, withAccountSpawnGate } from "./src/pool-state.ts";

const shared = "accounts-state.json";
const overlay = "accounts-overlay.json";
const pins = "conversations-state.json";
const token = ".gemini/antigravity-cli/antigravity-oauth-token";
const node = process.execPath;
const runFile = promisify(execFile);
const cwd = new URL(".", import.meta.url);
const script = (name) => fileURLToPath(new URL(name, cwd));
const json = (dir, filename) => JSON.parse(readFileSync(join(dir, filename), "utf8"));
const read = (dir, label) => readPoolState(dir).accounts.find((account) => account.label === label).entry;
const now = Date.now();
const windowEnd = now + 30_000;

function fixture(t, labels = ["a"]) {
  const temp = mkdtempSync(join(tmpdir(), "agy-v2-lock-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, "pool");
  mkdirSync(dir);
  for (const label of labels) addHome(dir, label);
  return dir;
}
function addHome(dir, label) {
  const home = join(dir, "accounts", label);
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, token), "fake");
}
function bootstrap(dir) {
  saveLedger(dir, loadPoolLedger(dir));
}
const workerImports = `
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withAccountsLock } from "./src/pool-files.ts";
import { loadPoolLedger, mutatePoolState, updateAccountInstall, withAccountSpawnGate } from "./src/pool-state.ts";
import { markAccountUse, markAccountQuotaCooldown, rememberConversation, saveLedger } from "./src/accounts.ts";
const [dir, value] = process.argv.slice(1);
`;
function worker(dir, code, value = "") {
  return runFile(node, ["--input-type=module", "-e", workerImports + code, dir, value], { cwd });
}
function background(t, dir, code, value = "") {
  const child = spawn(node, ["--input-type=module", "-e", workerImports + code, dir, value], {
    cwd, stdio: ["ignore", "pipe", "inherit"],
  });
  const result = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return result;
  });
  return { child, result };
}
function ready(child) {
  return once(child.stdout, "data").then(([data]) => assert.match(data.toString(), /ready/));
}

test("concurrent processes commit admin, real import, install, cooldown, use and pins", async (t) => {
  const dir = fixture(t, ["a", "b", "c"]);
  bootstrap(dir);
  const grant = join(dir, "fake-grant.json");
  writeFileSync(grant, '{"refresh_token":"fake-fixture-grant"}');
  const checkpoint = join(dir, "checkpoint");
  const readyMarker = join(dir, "ready");
  const stale = background(t, dir, `
    const ledger = loadPoolLedger(dir);
    markAccountUse(ledger, "a");
    rememberConversation(ledger, "one", "a");
    writeFileSync(join(dir, "ready"), "");
    console.log("ready");
    for (;;) {
      try { readFileSync(join(dir, "checkpoint")); break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
    }
    saveLedger(dir, ledger);
  `);
  await ready(stale.child);
  assert.equal(readFileSync(readyMarker, "utf8"), "");
  await Promise.all([
    worker(dir, 'mutatePoolState(dir, { kind:"setEnabled", label:"b", enabled:false })'),
    worker(dir, 'mutatePoolState(dir, { kind:"setPoolConfig", key:"accountSelection", value:"spread" })'),
    // Reorder at a known membership boundary, while other non-membership writes contend.
    worker(dir, 'mutatePoolState(dir, { kind:"reorder", labels:["c","b","a"] })'),
    worker(dir, 'updateAccountInstall(dir, "a", "secondary", { requireExisting:true })'),
    worker(dir, `
      const ledger = loadPoolLedger(dir);
      markAccountQuotaCooldown(ledger, "a", Number(value), "quota exhausted", "claude-sonnet");
      rememberConversation(ledger, "two", "b");
      saveLedger(dir, ledger);
    `, String(windowEnd)),
  ]);
  const importer = runFile(node, [script("scripts/import-accounts.mjs"),
    "--data-dir", dir, "--file", grant, "--label", "new"], { cwd, env: { ...process.env, AGY_FAKE_CHECKPOINT_DIR: "" } });
  writeFileSync(checkpoint, "");
  const [{ stdout }, staleExit] = await Promise.all([importer, stale.result]);
  assert.match(stdout, /OK\s+new/);
  assert.deepEqual(staleExit, [0, null]);
  const result = readPoolState(dir);
  assert.deepEqual(result.accounts.map(({ label }) => label), ["c", "b", "a", "new"]);
  assert.equal(result.routingRevision, 4);
  assert.equal(result.pool.accountSelection, "spread");
  assert.equal(read(dir, "b").enabled, false);
  assert.equal(read(dir, "a").install, "secondary");
  assert.equal(read(dir, "a").quotaCooldowns["3p"], windowEnd);
  assert.ok(read(dir, "a").lastUsedMs > 0);
  assert.deepEqual(json(dir, pins).conversations, { two: "b", one: "a" });
  assert.equal(statSync(join(dir, shared)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, pins)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, overlay)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(json(dir, shared)).includes("fake-fixture-grant"), false);

  const racingConfig = `
    try {
      const expected = JSON.parse(value);
      mutatePoolState(dir, { kind:"setPoolConfig", key:"switchThreshold", value:expected.threshold }, expected.revision);
      console.log("committed");
    } catch (error) {
      if (error.code !== "STALE_REVISION") throw error;
      console.log(error.code);
    }
  `;
  const writers = await Promise.all([0.6, 0.7].map((threshold) => worker(dir, racingConfig,
    JSON.stringify({ threshold, revision: result.routingRevision }))));
  assert.deepEqual(writers.map(({ stdout }) => stdout.trim()).sort(), ["STALE_REVISION", "committed"]);
  assert.equal(readPoolState(dir).routingRevision, result.routingRevision + 1);

});

test("add and rebind keep v2 inventory, disabled account state, cooldowns and pins", async (t) => {
  const dir = fixture(t);
  bootstrap(dir);
  const fakeBin = join(dir, "fake-install");
  writeFileSync(fakeBin, [
    "#!/bin/sh",
    'mkdir -p "$HOME/.gemini/antigravity-cli"',
    'printf fake > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
    "",
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(dir, "agy-installs.json"), JSON.stringify({
    default: "primary",
    installs: { primary: { bin: fakeBin }, secondary: { bin: fakeBin } },
  }));
  const cli = (filename, args) => runFile(node, [script(filename), "--data-dir", dir, ...args], { cwd });
  const result = await cli("scripts/add-account.mjs", ["--label", "b", "--install", "secondary"]);
  assert.match(result.stdout, /OK\s+b/);
  assert.equal(read(dir, "b").order, 2);
  assert.equal(read(dir, "b").install, "secondary");
  assert.equal(readPoolState(dir).routingRevision, 1);
  mutatePoolState(dir, { kind: "setEnabled", label: "b", enabled: false });
  const ledger = loadPoolLedger(dir);
  markAccountCooldown(ledger, "b", windowEnd, "session start failed");
  rememberConversation(ledger, "preserved", "b");
  saveLedger(dir, ledger);
  await cli("scripts/import-accounts.mjs", ["--rebind", "--label", "b", "--install", "default"]);
  const b = read(dir, "b");
  assert.equal(b.install, undefined);
  assert.equal(b.order, 2);
  assert.equal(b.enabled, false);
  assert.equal(b.enabledEpoch, 1);
  assert.equal(b.wholeAccountCooldownUntilMs, windowEnd);
  assert.equal(readPoolState(dir).routingRevision, 2);
  assert.equal(json(dir, pins).conversations.preserved, "b");
});

test("realpath aliases serialize, BUSY reaches the deadline, and killing the owner releases the lock", async (t) => {
  const dir = fixture(t);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias, "junction");
  const held = background(t, alias, `
    withAccountsLock(dir, () => {
      process.stdout.write("ready\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `);
  await ready(held.child);
  const start = Date.now();
  await worker(dir, `
    try { mutatePoolState(dir, { kind:"setEnabled", label:"a", enabled:false }); process.exitCode = 1; }
    catch (error) { if (error.code !== "BUSY") throw error; }
  `);
  assert.ok(Date.now() - start >= 1800);
  const waiting = worker(dir, 'mutatePoolState(dir, { kind:"setEnabled", label:"a", enabled:false })');
  await sleep(100);
  held.child.kill("SIGKILL");
  assert.deepEqual(await held.result, [null, "SIGKILL"]);
  await waiting;
  assert.equal(read(dir, "a").enabled, false);

  const first = join(dir, "first", "bridge-data");
  assert.deepEqual(readPoolState(first).accounts, []);
  assert.equal(statSync(first).mode & 0o777, 0o700);
  assert.throws(() => readFileSync(join(first, shared)), { code: "ENOENT" });
});

function injectRenameFailure(filename, fn) {
  const original = fs.renameSync;
  fs.renameSync = (source, dest) => {
    if (basename(dest) === filename) throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
    return original(source, dest);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(fn, { code: "IO_ERROR" });
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
}

test("reconciliation commit survives a mirror rename failure and an old patch cannot revive it", (t) => {
  const dir = fixture(t);
  bootstrap(dir);
  const mark = (until) => {
    const ledger = loadPoolLedger(dir);
    markAccountQuotaCooldown(ledger, "a", until, "quota exhausted", "gemini-carbon");
    saveLedger(dir, ledger);
  };
  mark(windowEnd);
  const old = loadPoolLedger(dir);
  const reconcile = (until) => {
    const ledger = loadPoolLedger(dir);
    assert.ok(reconcileAccountQuotaCooldown(ledger, "a", { geminiResetAtMs: until, threePartyResetAtMs: 0 }, 0, now));
    saveLedger(dir, ledger);
  };
  injectRenameFailure(shared, () => reconcile(windowEnd - 1_000));
  assert.equal(read(dir, "a").cooldownUntilMs, windowEnd);
  injectRenameFailure(overlay, () => reconcile(windowEnd - 1_000));
  assert.equal(read(dir, "a").cooldownUntilMs, windowEnd - 1_000);
  assert.equal(json(dir, overlay).accounts.a.cooldownUntilMs, windowEnd);
  injectRenameFailure(overlay, () => reconcile(0));
  assert.equal(read(dir, "a").cooldownUntilMs, 0);
  assert.equal(json(dir, overlay).accounts.a.cooldownUntilMs, windowEnd);
  markAccountQuotaCooldown(old, "a", windowEnd, "quota exhausted", "gemini-carbon");
  rememberConversation(old, "kept", "a");
  saveLedger(dir, old);
  assert.equal(read(dir, "a").cooldownUntilMs, 0);
  assert.equal(json(dir, pins).conversations.kept, "a");
  mark(windowEnd);
  const probe = loadPoolLedger(dir);
  mark(windowEnd + 5_000);
  assert.ok(reconcileAccountQuotaCooldown(probe, "a", { geminiResetAtMs: 0, threePartyResetAtMs: 0 }));
  saveLedger(dir, probe);
  assert.equal(read(dir, "a").cooldownUntilMs, windowEnd + 5_000);
});

test("keeper preserves order and only invalidates the satellite fields the owner changed", (t) => {
  const dir = fixture(t, ["a", "b", "c"]);
  const satellite = fixture(t);
  writeFileSync(join(satellite, "pool-satellite"), "");
  writeFileSync(join(dir, shared), JSON.stringify({ accounts: {
    a: { priority: 10 }, b: { priority: 20 }, c: { priority: 0 },
  }, conversations: { earlier: "a" } }));
  const sync = () => {
    const temp = join(satellite, ".keeper");
    writeFileSync(temp, readFileSync(join(dir, shared)));
    fs.renameSync(temp, join(satellite, shared));
  };
  sync();
  addHome(satellite, "local-only");
  // §3.1 «Локальные аккаунты спутника»: the satellite's own HOME outside the
  // owner's list follows the canonical positions, marked localOnly.
  assert.deepEqual(readPoolState(satellite).accounts.map(({ label, locallyAvailable, localOnly }) =>
    [label, locallyAvailable, localOnly]),
  [["b", false, false], ["a", true, false], ["c", false, false], ["local-only", true, true]]);
  bootstrap(dir);
  sync();
  assert.throws(() => mutatePoolState(satellite, { kind: "unpark", label: "a" }), { code: "READ_ONLY" });
  const original = readFileSync(join(satellite, shared), "utf8");
  const ledger = loadPoolLedger(satellite);
  markAccountCooldown(ledger, "a", windowEnd, "session start failed");
  markAccountQuotaCooldown(ledger, "a", windowEnd + 1000, "quota exhausted", "claude-sonnet");
  markAccountCooldown(ledger, "a", TOS_DISABLED_COOLDOWN_UNTIL_MS, "validation required");
  markAccountIneligible(ledger, "a", { parkedReason: "validation-required" });
  saveLedger(satellite, ledger);
  assert.equal(readFileSync(join(satellite, shared), "utf8"), original);
  assert.equal(read(satellite, "a").parkedUntilMs, TOS_DISABLED_COOLDOWN_UNTIL_MS);
  assert.deepEqual(json(satellite, overlay).accounts.a.fieldVersions.parked, { adminEpoch: 0, fieldRev: 0, localRev: 1 });
  mutatePoolState(dir, { kind: "unpark", label: "a" });
  sync();
  assert.equal(read(satellite, "a").parkedReason, undefined);
  assert.equal(read(satellite, "a").parkedUntilMs, 0);
  assert.equal(read(satellite, "a").wholeAccountCooldownUntilMs, windowEnd);
  assert.equal(read(satellite, "a").quotaCooldowns["3p"], windowEnd + 1000);
  mutatePoolState(dir, { kind: "clearCooldown", label: "a", group: "3p" });
  sync();
  assert.equal(read(satellite, "a").cooldownUntilMs, windowEnd);
  assert.equal(read(satellite, "a").quotaCooldowns?.["3p"] ?? 0, 0);
  assert.equal(json(satellite, pins).conversations.earlier, "a");

  const stale = loadPoolLedger(satellite);
  mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: true });
  sync();
  markAccountQuotaCooldown(stale, "a", windowEnd + 2_000, "quota exhausted", "claude-sonnet");
  saveLedger(satellite, stale);
  assert.equal(read(satellite, "a").quotaCooldowns?.["3p"] ?? 0, 0);
});

test("spawn is synchronous under the lock and disable invalidates attempts from an older epoch", async (t) => {
  const dir = fixture(t);
  bootstrap(dir);
  const start = background(t, dir, `
    const lease = { label:"a", enabledEpoch:0, attemptId:"attempt" };
    withAccountSpawnGate(dir, lease, (lease, canonicalDir) => {
      spawn(process.execPath, ["-e", ""], { stdio:"ignore" });
      writeFileSync(join(canonicalDir, "spawned"), lease.attemptId);
      process.stdout.write("ready\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    });
  `);
  await ready(start.child);
  const revoke = worker(dir, `
    mutatePoolState(dir, { kind:"setEnabled", label:"a", enabled:false });
    if (readFileSync(join(dir,"spawned"),"utf8") !== "attempt") process.exitCode = 1;
  `);
  await revoke;
  assert.deepEqual(await start.result, [0, null]);
  const attempt = { label: "a", enabledEpoch: 0, attemptId: "stale" };
  const mustNotSpawn = () => assert.fail("spawn called with a revoked attempt");
  assert.throws(() => withAccountSpawnGate(dir, attempt, mustNotSpawn), { code: "AGY_ACCOUNT_DISABLED" });
  mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: true });
  assert.throws(() => withAccountSpawnGate(dir, attempt, mustNotSpawn), { code: "AGY_ACCOUNT_DISABLED" });
  assert.throws(() => withAccountSpawnGate(dir, { ...attempt, enabledEpoch: 2, install: "old" }, mustNotSpawn),
    { code: "AGY_ACCOUNT_DISABLED" });
  const child = withAccountSpawnGate(dir, { ...attempt, enabledEpoch: 2, attemptId: "fresh" },
    () => spawn(node, ["-e", ""], { stdio: "ignore" }));
  assert.deepEqual(await once(child, "exit"), [0, null]);
});
