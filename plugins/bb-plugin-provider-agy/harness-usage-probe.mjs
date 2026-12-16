import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { markAccountQuotaCooldown, saveLedger } from "./src/accounts.ts";
import {
  loadPoolLedger,
  mutatePoolState,
  updateAccountInstall,
} from "./src/pool-state.ts";
import { readAccountsUsage } from "./src/pool-routing.ts";
import {
  getRefreshJobStatus,
  probeAccountUsage,
  resetInMemoryUsageProbeState,
  scheduleLazyUsageProbe,
  startRefreshJob,
} from "./src/pool-usage.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`Timeout waiting for ${label}`);
    await sleep(25);
  }
}

function usageJson(geminiRem, claudeRem = 0.9, extra = {}) {
  const future5h = new Date(Date.now() + 5 * 3_600_000).toISOString();
  const future7d = new Date(Date.now() + 7 * 86_400_000).toISOString();
  return {
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: geminiRem, reset_time: future5h },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: geminiRem, reset_time: future7d },
            ],
          },
          ...(extra.omit3p
            ? []
            : [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    { id: "3p-5h", window: "5h", remaining_fraction: claudeRem, reset_time: future5h },
                    { id: "3p-weekly", window: "weekly", remaining_fraction: claudeRem, reset_time: future7d },
                  ],
                },
              ]),
        ],
      },
    },
  };
}

function makeFakeProbeBin(dir) {
  const script = join(dir, "fake-probe.mjs");
  const wrapper = join(dir, "fake-agy-probe");
  const logFile = join(dir, "probe-invocations.ndjson");
  const ctlFile = join(dir, "probe-control.json");
  writeFileSync(ctlFile, JSON.stringify({}) + "\n");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const ctlFile = process.env.PROBE_CTL;
const logFile = process.env.PROBE_LOG;
const label = basename(process.env.HOME || "");
const ctl = () => {
  try { return JSON.parse(readFileSync(ctlFile, "utf8")); } catch { return {}; }
};
appendFileSync(logFile, JSON.stringify({
  label,
  pid: process.pid,
  argv: process.argv.slice(2),
  home: process.env.HOME,
  proxy: process.env.HTTPS_PROXY ?? null,
  forceFile: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
  geminiKey: process.env.GEMINI_API_KEY ?? null,
  installTag: process.env.INSTALL_TAG ?? null,
  ts: Date.now(),
}) + "\\n");

const c = ctl();
const mode = c.modeByLabel?.[label] ?? c.mode ?? "ok";
if (mode === "sleep-with-child") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 60000)"], { stdio: "ignore" });
  if (c.childPidFile) {
    writeFileSync(c.childPidFile, String(child.pid));
  }
  setInterval(() => {}, 60000);
} else if (mode === "hold-until-file") {
  while (c.holdFile && existsSync(c.holdFile)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  process.stdout.write(JSON.stringify(c.payloadByLabel?.[label] ?? {}) + "\\n");
  process.exit(0);
} else if (mode === "fail") {
  process.stderr.write("secret-token-should-not-leak-in-usage\\n");
  process.exit(1);
} else if (mode === "malformed") {
  process.stdout.write("not-valid-json");
  process.exit(0);
} else {
  const delay = c.delayMs ?? 0;
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  process.stdout.write(JSON.stringify(c.payloadByLabel?.[label] ?? {}) + "\\n");
  process.exit(0);
}
`,
  );
  writeFileSync(
    wrapper,
    `#!/bin/sh
export PROBE_CTL="${ctlFile}"
export PROBE_LOG="${logFile}"
exec "${process.execPath}" "${script}" "$@"
`,
  );
  chmodSync(wrapper, 0o755);
  return { wrapper, logFile, ctlFile };
}

function setupPool(t, labels) {
  resetInMemoryUsageProbeState();
  const dir = mkdtempSync(join(tmpdir(), "agy-probe-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `secret-refresh-token-${label}`);
  }
  mutatePoolState(dir, { kind: "reorder", labels });
  return dir;
}

function readLog(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("single slot per host, coalescing, forced proxy/HOME, and zero-leak", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  writeFileSync(join(dir, "accounts", "a1", "proxy"), "http://proxy-user:supersecret@127.0.0.1:8888\n");
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  const savedGemKey = process.env.GEMINI_API_KEY;
  process.env.AGY_PATH = wrapper;
  process.env.GEMINI_API_KEY = "should-be-stripped";
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
    if (savedGemKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGemKey;
  });

  writeFileSync(
    ctlFile,
    JSON.stringify({
      delayMs: 120,
      payloadByLabel: {
        a1: usageJson(0.8),
        a2: usageJson(0.7),
      },
    }),
  );

  const [r1, r2, r3] = await Promise.all([
    probeAccountUsage(dir, "a1", { mode: "manual" }),
    probeAccountUsage(dir, "a1", { mode: "targeted", ttlMs: 0 }),
    probeAccountUsage(dir, "a2", { mode: "manual" }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);

  const entries = readLog(logFile);
  assert.equal(entries.filter((e) => e.label === "a1").length, 1);
  assert.equal(entries.filter((e) => e.label === "a2").length, 1);
  const a1Call = entries.find((e) => e.label === "a1");
  assert.equal(a1Call.home, join(dir, "accounts", "a1"));
  assert.equal(a1Call.proxy, "http://proxy-user:supersecret@127.0.0.1:8888");
  assert.equal(a1Call.forceFile, "1");
  assert.equal(a1Call.geminiKey, null);

  for (const file of ["accounts-usage.json", "accounts-usage-meta.json", "accounts-state.json"]) {
    const text = readFileSync(join(dir, file), "utf8");
    assert.ok(!text.includes("supersecret"), `${file} must not leak proxy secret`);
    assert.ok(!text.includes("secret-refresh-token"), `${file} must not leak refresh token`);
    assert.ok(!text.includes(join(dir, "accounts")), `${file} must not serialize HOME path`);
  }
});

test("lazy TTL/backoff, busy-slot skip, partial preservation, and malformed handling", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  // 1) Initial lazy probes a1
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.9), a2: usageJson(0.6) } }));
  scheduleLazyUsageProbe(dir);
  await waitFor(() => readAccountsUsage(dir).accounts.a1 !== undefined, 5_000, "first lazy probe committed");
  assert.equal(readLog(logFile)[0].label, "a1");

  // 2) Next lazy probes a2; a1 is fresh (<15m) so not re-probed
  scheduleLazyUsageProbe(dir);
  await waitFor(() => readAccountsUsage(dir).accounts.a2 !== undefined, 5_000, "second lazy probe committed");
  assert.equal(readLog(logFile)[1].label, "a2");

  scheduleLazyUsageProbe(dir);
  await sleep(150);
  assert.equal(readLog(logFile).length, 2);

  // 3) Partial response preserves unmentioned 3p timestamp, malformed sets error & backoff
  const beforeA1 = readAccountsUsage(dir).accounts.a1;
  const old3pObs = beforeA1.groups["3p"][0].observedAtMs;
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.5, 0.9, { omit3p: true }) } }));
  const partialRes = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(partialRes.ok, true);
  const afterPartial = readAccountsUsage(dir).accounts.a1;
  assert.equal(afterPartial.groups["3p"][0].observedAtMs, old3pObs);

  writeFileSync(ctlFile, JSON.stringify({ mode: "malformed" }));
  const badRes = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, "INVALID_USAGE");
  assert.equal(readAccountsUsage(dir).accounts.a1.failureCount, 1);

  // Exponential backoff schedule 1, 2, 4, 8, 15 min on errors
  const curUsage = JSON.parse(readFileSync(join(dir, "accounts-usage.json"), "utf8"));
  for (const [failures, expectedMin] of [[1, 1], [2, 2], [3, 4], [4, 8], [5, 15], [7, 15]]) {
    curUsage.accounts.a1.failureCount = failures;
    curUsage.accounts.a1.lastAttemptAtMs = Date.now() - (expectedMin * 60_000 - 10_000);
    writeFileSync(join(dir, "accounts-usage.json"), JSON.stringify(curUsage));
    const countBefore = readLog(logFile).filter((e) => e.label === "a1").length;
    scheduleLazyUsageProbe(dir);
    await sleep(60);
    assert.equal(
      readLog(logFile).filter((e) => e.label === "a1").length,
      countBefore,
      `backoff ${expectedMin}m holds for failures=${failures}`,
    );
  }

  // 4) Busy slot skips lazy probe immediately
  const holdFile = join(dir, "hold");
  writeFileSync(holdFile, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a2: usageJson(0.5) } }));
  const pManual = probeAccountUsage(dir, "a2", { mode: "manual", bypassThrottle: true });
  await waitFor(() => readLog(logFile).filter((e) => e.label === "a2").length === 2, 5_000, "a2 holding slot");
  const a1CountBeforeBusy = readLog(logFile).filter((e) => e.label === "a1").length;
  scheduleLazyUsageProbe(dir);
  await sleep(100);
  assert.equal(readLog(logFile).filter((e) => e.label === "a1").length, a1CountBeforeBusy);
  unlinkSync(holdFile);
  await pManual;
});

test("spawn-gate disable, mid-probe disable, field version conflict, HOME replacement, and install rebind", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  // 1) Pause before spawn-gate in child process -> disable a1 -> 0 spawns!
  const pauseFile = join(dir, "spawn.pause");
  const readyFile = join(dir, "spawn.ready");
  const childRunner = join(dir, "spawn-gate-child.mjs");
  writeFileSync(pauseFile, "1");
  writeFileSync(
    childRunner,
    `
import { probeAccountUsage } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
const out = await probeAccountUsage(${JSON.stringify(dir)}, "a1", { mode: "manual" });
process.stdout.write(JSON.stringify(out) + "\\n");
`,
  );
  const child = spawn(process.execPath, [childRunner], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_TEST_USAGE_SPAWN_PAUSE_FILE: pauseFile,
      AGY_TEST_USAGE_SPAWN_READY_FILE: readyFile,
    },
  });
  let childOut = "";
  child.stdout.on("data", (d) => { childOut += d.toString(); });
  await waitFor(() => existsSync(readyFile), 5_000, "spawn pause ready");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  unlinkSync(pauseFile);
  await new Promise((r) => child.once("close", r));
  const gateOut = JSON.parse(childOut.trim());
  assert.equal(gateOut.result, "skipped");
  assert.equal(gateOut.reason, "DISABLED");
  assert.equal(readLog(logFile).length, 0);

  // Re-enable and run one successful probe to populate usage + meta binding
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.75) } }));
  const ok1 = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(ok1.ok, true);
  assert.ok(readAccountsUsage(dir).accounts.a1);

  // 2) Rotating token inside the same HOME preserves usage snapshot
  writeFileSync(join(dir, "accounts", "a1", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "rotated-tok");
  assert.ok(readAccountsUsage(dir).accounts.a1);

  // 3) Install rebind invalidates usage snapshot
  writeFileSync(
    join(dir, "agy-installs.json"),
    JSON.stringify({
      default: "main",
      installs: {
        main: { bin: wrapper, env: { INSTALL_TAG: "main" } },
        alt: { bin: wrapper, env: { INSTALL_TAG: "alt" } },
      },
    }),
  );
  updateAccountInstall(dir, "a1", "alt");
  assert.equal(readAccountsUsage(dir).accounts.a1, undefined);

  // 4) Field version change during in-flight probe prevents stale reconciliation
  const now = Date.now();
  let ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", now + 3_600_000, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);

  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.95) } }));
  const pConcurrent = probeAccountUsage(dir, "a1", { mode: "targeted", ttlMs: 0 });
  await waitFor(() => readLog(logFile).length === 2, 5_000, "concurrent probe spawned");
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", now + 7_200_000, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  unlinkSync(holdFile);
  await pConcurrent;
  assert.equal(loadPoolLedger(dir).accounts.a1.quotaCooldowns.gemini, now + 7_200_000);

  // 5) Replacing HOME directory during in-flight probe discards result
  writeFileSync(holdFile, "1");
  const pHomeReplace = probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  await waitFor(() => readLog(logFile).length === 3, 5_000, "home replace probe spawned");
  rmSync(join(dir, "accounts", "a1"), { recursive: true, force: true });
  mkdirSync(join(dir, "accounts", "a1", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(dir, "accounts", "a1", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "new-home");
  unlinkSync(holdFile);
  const outHome = await pHomeReplace;
  assert.equal(outHome.result, "skipped");
});

test("timeout kills process tree, manual refresh dedup/throttle/crash recovery, and dead slot owner recovery", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  // 1) Timeout kills grandchild tree
  const childPidFile = join(dir, "grandchild.pid");
  writeFileSync(ctlFile, JSON.stringify({ mode: "sleep-with-child", childPidFile }));
  const tOut = await probeAccountUsage(dir, "a1", { mode: "manual", timeoutMs: 250 });
  assert.equal(tOut.ok, false);
  assert.equal(tOut.reason, "TIMEOUT");
  await sleep(150);
  const grandchildPid = Number(readFileSync(childPidFile, "utf8").trim());
  assert.throws(() => process.kill(grandchildPid, 0), { code: "ESRCH" });

  // 2) Manual refresh dedup & 5s throttle
  writeFileSync(
    ctlFile,
    JSON.stringify({ delayMs: 250, payloadByLabel: { a1: usageJson(0.9), a2: usageJson(0.8) } }),
  );
  const job1 = startRefreshJob(dir, "host-1");
  assert.equal(job1.status, "running");
  assert.equal(job1.accounts.find((a) => a.label === "a1").status, "skipped");
  assert.equal(job1.accounts.find((a) => a.label === "a1").reason, "THROTTLED");
  assert.equal(job1.accounts.find((a) => a.label === "a2").status, "pending");

  assert.equal(startRefreshJob(dir, "host-1").jobId, job1.jobId);
  assert.equal(startRefreshJob(dir, "host-1", "a2").jobId, job1.jobId);

  await waitFor(() => getRefreshJobStatus(dir, "host-1", job1.jobId).status === "completed", 5_000, "job1 completes");
  const doneJob = getRefreshJobStatus(dir, "host-1", job1.jobId);
  assert.equal(doneJob.accounts.find((a) => a.label === "a2").status, "updated");

  // 3) Cross-process dead slot owner & dead refresh worker lease recovery
  const holderScript = join(dir, "holder.mjs");
  const holderChildPidFile = join(dir, "holder-child.pid");
  writeFileSync(ctlFile, JSON.stringify({ mode: "sleep-with-child", childPidFile: holderChildPidFile }));
  writeFileSync(
    holderScript,
    `
import { startRefreshJob } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
startRefreshJob(${JSON.stringify(dir)}, "host-1", "a2");
await new Promise(() => {});
`,
  );
  const curUsage = JSON.parse(readFileSync(join(dir, "accounts-usage.json"), "utf8"));
  curUsage.accounts.a2.lastAttemptAtMs = Date.now() - 10_000;
  writeFileSync(join(dir, "accounts-usage.json"), JSON.stringify(curUsage));

  const holder = spawn(process.execPath, [holderScript], { stdio: "ignore" });
  await waitFor(() => existsSync(holderChildPidFile), 5_000, "holder spawned child");
  const orphanChildPid = Number(readFileSync(holderChildPidFile, "utf8").trim());
  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("close", r));

  const jobsData = JSON.parse(readFileSync(join(dir, "accounts-refresh-jobs.json"), "utf8"));
  const crashedJobId = Object.keys(jobsData.jobs).find((id) => id !== job1.jobId);
  const recoveredJob = getRefreshJobStatus(dir, "host-1", crashedJobId);
  assert.equal(recoveredJob.status, "completed");
  assert.equal(recoveredJob.accounts[0].status, "failed");
  assert.equal(recoveredJob.accounts[0].reason, "PROBE_FAILED");

  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a2: usageJson(0.9) } }));
  const afterCrash = await probeAccountUsage(dir, "a2", { mode: "manual", bypassThrottle: true });
  assert.equal(afterCrash.ok, true);
  assert.throws(() => process.kill(orphanChildPid, 0), { code: "ESRCH" });
  assert.ok(readLog(logFile).length >= 1);
});

test("AGY_QUOTA_PROBE=0, BUSY on conflicting refresh, 15m JOB_NOT_FOUND, missing agy/install, disable->enable epoch, and mid-probe disable", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  const savedProbeFlag = process.env.AGY_QUOTA_PROBE;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
    if (savedProbeFlag === undefined) delete process.env.AGY_QUOTA_PROBE;
    else process.env.AGY_QUOTA_PROBE = savedProbeFlag;
  });

  // 1) AGY_QUOTA_PROBE=0 stops all 3 modes
  process.env.AGY_QUOTA_PROBE = "0";
  scheduleLazyUsageProbe(dir);
  const t0 = await probeAccountUsage(dir, "a1", { mode: "targeted", ttlMs: 0 });
  assert.equal(t0.result, "skipped");
  assert.equal(t0.reason, "PROBE_DISABLED");
  const j0 = startRefreshJob(dir, "host-1", "a1");
  assert.equal(j0.status, "completed");
  assert.equal(j0.accounts[0].reason, "PROBE_DISABLED");
  assert.equal(readLog(logFile).length, 0);
  delete process.env.AGY_QUOTA_PROBE;

  // 2) Missing agy binary & unavailable install both release slot cleanly
  process.env.AGY_PATH = join(dir, "does-not-exist-agy");
  const miss = await probeAccountUsage(dir, "a1", { mode: "manual" });
  assert.equal(miss.ok, false);
  assert.equal(miss.reason, "PROBE_FAILED");
  process.env.AGY_PATH = wrapper;

  writeFileSync(
    join(dir, "agy-installs.json"),
    JSON.stringify({
      default: "main",
      installs: { main: { bin: wrapper, env: {} }, broken: { bin: join(dir, "missing-bin"), env: {} } },
    }),
  );
  updateAccountInstall(dir, "a2", "broken");
  const unavail = await probeAccountUsage(dir, "a2", { mode: "manual" });
  assert.equal(unavail.result, "skipped");
  assert.equal(unavail.reason, "UNAVAILABLE");
  updateAccountInstall(dir, "a2", null);

  // 3) Conflicting refresh job returns BUSY; 15m TTL expiration gives JOB_NOT_FOUND
  const holdFile = join(dir, "busy.hold");
  writeFileSync(holdFile, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.9), a2: usageJson(0.8) } }));
  const curUsage = JSON.parse(readFileSync(join(dir, "accounts-usage.json"), "utf8"));
  curUsage.accounts.a1.lastAttemptAtMs = Date.now() - 10_000;
  writeFileSync(join(dir, "accounts-usage.json"), JSON.stringify(curUsage));
  const jA1 = startRefreshJob(dir, "host-1", "a1");
  assert.equal(jA1.status, "running");
  assert.throws(() => startRefreshJob(dir, "host-1", "a2"), { code: "BUSY" });
  assert.throws(() => startRefreshJob(dir, "host-1"), { code: "BUSY" });
  unlinkSync(holdFile);
  await waitFor(() => getRefreshJobStatus(dir, "host-1", jA1.jobId).status === "completed", 5_000, "jA1 done");

  const jobsJson = JSON.parse(readFileSync(join(dir, "accounts-refresh-jobs.json"), "utf8"));
  jobsJson.jobs[jA1.jobId].completedAtMs = Date.now() - 16 * 60_000;
  writeFileSync(join(dir, "accounts-refresh-jobs.json"), JSON.stringify(jobsJson));
  assert.throws(() => getRefreshJobStatus(dir, "host-1", jA1.jobId), { code: "JOB_NOT_FOUND" });

  // 4) disable -> enable before spawn-gate rejects old epoch with 0 spawns
  const pauseFile = join(dir, "epoch.pause");
  const readyFile = join(dir, "epoch.ready");
  const childRunner = join(dir, "epoch-child.mjs");
  writeFileSync(pauseFile, "1");
  writeFileSync(
    childRunner,
    `
import { probeAccountUsage } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
const out = await probeAccountUsage(${JSON.stringify(dir)}, "a2", { mode: "manual", bypassThrottle: true });
process.stdout.write(JSON.stringify(out) + "\\n");
`,
  );
  const logsBeforeEpoch = readLog(logFile).length;
  const epochChild = spawn(process.execPath, [childRunner], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_TEST_USAGE_SPAWN_PAUSE_FILE: pauseFile,
      AGY_TEST_USAGE_SPAWN_READY_FILE: readyFile,
    },
  });
  let epochOut = "";
  epochChild.stdout.on("data", (d) => { epochOut += d.toString(); });
  await waitFor(() => existsSync(readyFile), 5_000, "epoch pause ready");
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: true });
  unlinkSync(pauseFile);
  await new Promise((r) => epochChild.once("close", r));
  assert.equal(JSON.parse(epochOut.trim()).result, "skipped");
  assert.equal(readLog(logFile).length, logsBeforeEpoch);

  // 5) Mid-probe disable discards result without overwriting accounts-usage.json
  const midHold = join(dir, "mid.hold");
  writeFileSync(midHold, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile: midHold, payloadByLabel: { a2: usageJson(0.1) } }));
  const pMid = probeAccountUsage(dir, "a2", { mode: "manual", bypassThrottle: true });
  await waitFor(() => readLog(logFile).length === logsBeforeEpoch + 1, 5_000, "mid probe spawned");
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  unlinkSync(midHold);
  const midOut = await pMid;
  assert.equal(midOut.result, "skipped");
  assert.equal(midOut.reason, "DISABLED");
  assert.equal(readAccountsUsage(dir).accounts.a2, undefined);
});

test("live switchThreshold integration via ACP bridge picks below-threshold sibling after /usage probe", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const fakeAcp = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
  const bin = join(dir, "fake-acp-bin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`);
  chmodSync(bin, 0o755);

  const ctlFile = join(dir, "acp-ctl.json");
  const transcript = join(dir, "acp-tx.ndjson");
  writeFileSync(
    ctlFile,
    JSON.stringify({
      modelsByLabel: {
        a1: [["gemini-4-neon", "Gemini 4 Neon"]],
        a2: [["gemini-4-neon", "Gemini 4 Neon"]],
      },
      usageByLabel: {
        a1: usageJson(0.01),
        a2: usageJson(0.85),
      },
    }),
  );

  const savedEnv = {
    AGY_PATH: process.env.AGY_PATH,
    AGY_CLIPROXY: process.env.AGY_CLIPROXY,
    AGY_FAKE_CONTROL: process.env.AGY_FAKE_CONTROL,
    AGY_FAKE_TRANSCRIPT: process.env.AGY_FAKE_TRANSCRIPT,
    AGY_TRANSPORT: process.env.AGY_TRANSPORT,
  };
  process.env.AGY_PATH = bin;
  process.env.AGY_CLIPROXY = "0";
  process.env.AGY_FAKE_CONTROL = ctlFile;
  process.env.AGY_FAKE_TRANSCRIPT = transcript;
  delete process.env.AGY_TRANSPORT;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await probeAccountUsage(dir, "a1", { mode: "manual" });
  await probeAccountUsage(dir, "a2", { mode: "manual" });
  mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });

  const bridgeUrl = new URL("./dist/host.js", import.meta.url).href;
  const runner = join(dir, "bridge-runner.mjs");
  writeFileSync(
    runner,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(bridgeUrl)};
bridge.start({ pluginId: "provider-agy", dataDir: ${JSON.stringify(dir)}, tempDir: ${JSON.stringify(dir)} });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => { if (line.trim()) bridge.handleLine(line); });
rl.on("close", () => { bridge.onClose?.(); process.exit(0); });
`,
  );
  const proc = spawn(process.execPath, [runner], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
  t.after(() => { try { proc.kill("SIGKILL"); } catch {} });
  const msgs = [];
  createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (l) => {
    try { msgs.push(JSON.parse(l)); } catch {}
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2, client: { name: "test", version: "1" }, grammarVersions: [2, 3] } });
  await waitFor(() => msgs.some((m) => m.id === 1), 10_000, "bridge init");
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: {
      threadId: "t-thresh",
      cwd: ws,
      options: { model: "gemini-4-neon", permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null },
      instructionMode: "append",
    },
  });
  await waitFor(() => msgs.some((m) => m.id === 2), 10_000, "thread/start reply");
  const startReply = msgs.find((m) => m.id === 2);
  assert.equal(startReply?.error, undefined, `thread/start failed: ${JSON.stringify(startReply)}`);
  const txLines = existsSync(transcript)
    ? readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const startedHome = txLines.find((l) => l.method === "session/new")?.home;
  assert.equal(startedHome, "a2", `txLines=${JSON.stringify(txLines)}`);
});

test("HOME replacement and satellite install change update usage snapshot and meta bindings without permanent UNAVAILABLE", async (t) => {
  const { readHomeFingerprint, readUsageMetaBindings } = await import("./src/pool-files.ts");
  const dir = setupPool(t, ["a1"]);
  const { wrapper, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  const savedCliproxy = process.env.AGY_CLIPROXY;
  process.env.AGY_PATH = wrapper;
  process.env.AGY_CLIPROXY = "0";
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
    if (savedCliproxy === undefined) delete process.env.AGY_CLIPROXY;
    else process.env.AGY_CLIPROXY = savedCliproxy;
  });

  // 1) Initial probe with an extra custom window (so we can verify it is NOT carried over on binding change)
  const future5h = new Date(Date.now() + 5 * 3_600_000).toISOString();
  const initialPayload = usageJson(0.8, 0.8);
  initialPayload.command.data.groups[0].buckets.push({
    id: "custom-old-home-bucket",
    remaining_fraction: 0.5,
    reset_time: future5h,
  });
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: initialPayload } }));
  const first = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(first.result, "updated");
  assert.equal(readAccountsUsage(dir).accounts.a1.groups.gemini.length, 3);
  const oldFp = readHomeFingerprint(dir, "a1");
  assert.ok(oldFp !== null);
  assert.equal(readUsageMetaBindings(dir).a1.homeFp, oldFp);

  // 2) Replace HOME directory (new inode/birthtime/token) without invalidating accounts-usage-meta.json manually
  const a1Home = join(dir, "accounts", "a1");
  rmSync(a1Home, { recursive: true, force: true });
  const a1Cli = join(a1Home, ".gemini", "antigravity-cli");
  mkdirSync(a1Cli, { recursive: true });
  writeFileSync(join(a1Cli, "antigravity-oauth-token"), "tok-a1-replaced");
  const newFp = readHomeFingerprint(dir, "a1");
  assert.notEqual(newFp, oldFp, "replaced HOME directory has a new fingerprint");

  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.4, 0.7) } }));
  const afterHomeReplace = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(afterHomeReplace.result, "updated", "probe after HOME replacement must succeed, not stick in skipped/UNAVAILABLE");
  assert.equal(readUsageMetaBindings(dir).a1.homeFp, newFp, "meta binding updated to new homeFp");
  const afterHomeRec = readAccountsUsage(dir).accounts.a1;
  assert.equal(afterHomeRec.groups.gemini.length, 2, "old HOME custom window must NOT be carried over");
  assert.ok(Math.abs(afterHomeRec.groups.gemini[0].utilization - 0.6) < 1e-6);

  // 3) Satellite install change via keeper-style accounts-state.json replacement
  writeFileSync(
    join(dir, "agy-installs.json"),
    JSON.stringify({
      default: "main",
      installs: {
        main: { bin: wrapper },
        alt1: { bin: wrapper },
        alt2: { bin: wrapper },
      },
    }),
  );
  writeFileSync(join(dir, "pool-satellite"), "1\n");

  // Simulate keeper delivering install: "alt1" while accounts-usage-meta.json still records install: null
  const state1 = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  state1.accounts.a1.install = "alt1";
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify(state1));

  // First test recordUsageError after binding change: records error, updates binding, and drops old windows
  writeFileSync(ctlFile, JSON.stringify({ mode: "fail" }));
  const errOnSat = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(errOnSat.result, "failed");
  assert.equal(errOnSat.reason, "PROBE_FAILED");
  assert.equal(readUsageMetaBindings(dir).a1.install, "alt1", "error path also updates meta binding");
  assert.deepEqual(readAccountsUsage(dir).accounts.a1.groups, {}, "error after binding change drops old windows");
  assert.equal(readAccountsUsage(dir).accounts.a1.failureCount, 1);

  // Now simulate keeper delivering install: "alt2" and run a successful probe
  const state2 = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  state2.accounts.a1.install = "alt2";
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify(state2));
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.95, 0.9) } }));
  const afterSatInstall = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(afterSatInstall.result, "updated", "probe after satellite install change must succeed");
  assert.equal(readUsageMetaBindings(dir).a1.install, "alt2", "meta binding updated to alt2");
  assert.equal(readAccountsUsage(dir).accounts.a1.groups.gemini.length, 2);
  assert.ok(Math.abs(readAccountsUsage(dir).accounts.a1.groups.gemini[0].utilization - 0.05) < 1e-6);
});

// ---------------------------------------------------------------------------
// E5 H5 (§3.2 «Сверка и снятие квотных сроков», §4.1, §4.2): the probe and the
// reconciliation follow main's isQuotaCooldownOnly; an applied reconciliation
// zeroes an own whole timer whatever the coverage; an open eligibility window
// or parking leaves the record alone.
// ---------------------------------------------------------------------------

const { canProbeQuotaUsage } = await import("./src/pool-usage.ts");
const { loadLedger, reconcileAccountQuotaCooldown, markAccountCooldown, markAccountIneligible } =
  await import("./src/accounts.ts");
const { parseAgyUsageQuota } = await import("./src/agy-cli.ts");
const QUOTA_3P = "⚠ 5-hour third-party usage limit reached";
const LOCATION = "User location is not supported for the API use.";

function migratedPool(t, record) {
  resetInMemoryUsageProbeState();
  const dir = mkdtempSync(join(tmpdir(), "agy-probe-h5-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, "accounts", "x", ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), "secret-refresh-token-x");
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts: { x: {
    cooldownUntilMs: 0, lastUsedMs: 5, lastError: null, ...record,
  } } }));
  mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
  return dir;
}
const sharedX = (dir) => JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8")).accounts.x;

test("E5 H5: the reconciliation predicate — an own whole timer is zeroed by an applied reconciliation; eligibility and parking are left alone", async (t) => {
  const savedAgyPath = process.env.AGY_PATH;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });
  const now = Date.now();
  const G = now + 3_600_000, P = now + 7_200_000, C = now + 10_800_000;
  const own = { cooldownUntilMs: C, quotaCooldowns: { gemini: G, "3p": P }, lastError: QUOTA_3P };

  // (1) Full coverage of both groups: probe admitted, whole and both groups zero.
  for (const coverage of ["both", "gemini only"]) {
    const dir = migratedPool(t, own);
    assert.equal(sharedX(dir).wholeAccountCooldownUntilMs, C, "migrated own whole timer");
    const { wrapper, ctlFile } = makeFakeProbeBin(dir);
    process.env.AGY_PATH = wrapper;
    writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: {
      x: usageJson(0.9, 0.9, coverage === "both" ? {} : { omit3p: true }),
    } }));
    assert.equal(canProbeQuotaUsage(dir, "x"), true, `${coverage}: the probe is admitted`);
    const at = Date.now();
    const res = await probeAccountUsage(dir, "x", { mode: "manual", bypassThrottle: true, jitterMs: 0 });
    assert.equal(res.ok, true, `${coverage}: probe ${JSON.stringify(res)}`);
    assert.equal(res.cooldownChanged, true);
    const x = sharedX(dir);
    assert.equal(x.wholeAccountCooldownUntilMs, 0, `${coverage}: whole zero regardless of coverage`);
    assert.equal(x.quotaCooldowns?.gemini ?? 0, 0, `${coverage}: gemini covered and lifted`);
    if (coverage === "both") {
      assert.equal(x.quotaCooldowns?.["3p"] ?? 0, 0);
      assert.equal(x.cooldownUntilMs, 0, "compatible aggregate zero");
      assert.equal(x.lastError, null);
    } else {
      assert.equal(x.quotaCooldowns["3p"], P, "the uncovered group is not shortened");
      assert.equal(x.cooldownUntilMs, P);
    }
    assert.ok(x.lastUsedMs >= at, `${coverage}: lastUsedMs = max(lastUsedMs, now)`);
  }

  // (2) location: 3P quota until P, then a location refusal on Gemini until L < P.
  {
    const L = now + 1_800_000;
    const dir = migratedPool(t, {});
    // Recreate the location case on v1 first, then migrate (§3.2 example).
    writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts: { x: {
      cooldownUntilMs: 0, lastUsedMs: 5, lastError: null } } }));
    const v1 = loadLedger(dir);
    markAccountQuotaCooldown(v1, "x", P, QUOTA_3P, "claude-sonnet");
    markAccountCooldown(v1, "x", L, LOCATION);
    markAccountIneligible(v1, "x");
    saveLedger(dir, v1);
    mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
    const before = sharedX(dir);
    assert.deepEqual([before.wholeAccountCooldownUntilMs, before.quotaCooldowns.gemini, before.quotaCooldowns["3p"]], [0, L, P]);
    const { wrapper, logFile } = makeFakeProbeBin(dir);
    process.env.AGY_PATH = wrapper;
    assert.equal(canProbeQuotaUsage(dir, "x"), false, "(2) the probe is not admitted inside the eligibility window");
    const res = await probeAccountUsage(dir, "x", { mode: "manual", bypassThrottle: true });
    assert.equal(res.ok, false, "(2) the manual probe is skipped");
    assert.equal(readLog(logFile).length, 0, "(2) no /usage launch");
    const snapshot = parseAgyUsageQuota(JSON.stringify(usageJson(0.9, 0.9)), Date.now(), 30 * 60_000);
    assert.equal(snapshot.groups.gemini.state, "usable");
    const ledger = loadLedger(dir);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", snapshot, 0, Date.now()), false, "(2) direct reconcile skips");
    saveLedger(dir, ledger);
    assert.deepEqual(sharedX(dir), before, "(2) groups, whole and versions unchanged");
  }

  // (3) An own whole timer inside the eligibility window, and a parked record.
  for (const [name, extra] of [["eligibility window", { ineligibleAtMs: now, lastError: LOCATION }],
    ["parked", { parkedReason: "auth-dead" }]]) {
    const dir = migratedPool(t, { ...own, ...extra });
    const before = sharedX(dir);
    assert.equal(canProbeQuotaUsage(dir, "x"), false, `(3) ${name}: no probe`);
    const snapshot = parseAgyUsageQuota(JSON.stringify(usageJson(0.9, 0.9)), Date.now(), 30 * 60_000);
    const ledger = loadLedger(dir);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", snapshot, 0, Date.now()), false, `(3) ${name}: reconcile skips`);
    saveLedger(dir, ledger);
    assert.deepEqual(sharedX(dir), before, `(3) ${name}: unchanged`);
  }
});
