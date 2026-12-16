// Integration test for PLUG-446 / spec §12.8:
// - no orphan shim/worker after parent SIGKILL or stdin EOF (<2s)
// - strictly private tmp cleanup; shared dataDir and a parallel shim stay intact
// - setsid grandchildren are tracked by (pid,starttime) and killed after child-close
// - PID-reuse fail-closed behavior of the exported process-tree tracker
// - early child death preserves the stderr tail and uses the child's exit code
// Runs the shim bytes embedded into the rebuilt dist/host.js, not the source file.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

installTeardown();

const here = dirname(fileURLToPath(import.meta.url));
const distHost = join(here, "dist", "host.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  passed += ok ? 1 : 0;
  failed += ok ? 0 : 1;
  console.log(`${ok ? "pass" : "FAIL"} ${name} ${detail}`);
};

function procStat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const tail = text.slice(text.lastIndexOf(")") + 2).trim().split(/\s+/);
    return { state: tail[0], ppid: Number(tail[1]), pgrp: Number(tail[2]), starttime: tail[19] };
  } catch {
    return null;
  }
}

function alive(pid) {
  if (!pid) return false;
  const stat = procStat(pid);
  if (stat !== null) return stat.state !== "Z" && stat.state !== "X";
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function childrenOf(pid) {
  const out = [];
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const stat = procStat(Number(entry));
      if (stat?.ppid === pid) out.push(Number(entry));
    }
  } catch {}
  return out;
}

function allDescendants(pid) {
  const out = [];
  const queue = [pid];
  const seen = new Set([pid]);
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const kid of childrenOf(cur)) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      out.push(kid);
      queue.push(kid);
    }
  }
  return out;
}

async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`TIMEOUT (${ms}ms): ${label}`);
    await sleep(25);
  }
}

async function waitForSoft(pred, ms) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

function exitPromise(proc) {
  return new Promise((resolve) => {
    proc.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

let embeddedShimSource = null;
function shimSourceFromDist() {
  if (embeddedShimSource !== null) return embeddedShimSource;
  if (!existsSync(distHost)) {
    throw new Error("dist/host.js is missing — run `bb plugin build .` first");
  }
  const text = readFileSync(distHost, "utf8");
  const candidates = [...text.matchAll(/"([A-Za-z0-9+/=]{10000,})"/g)].map((m) => m[1]);
  candidates.sort((a, b) => b.length - a.length);
  for (const candidate of candidates) {
    const decoded = Buffer.from(candidate, "base64").toString("utf8");
    if (decoded.includes("acp-shim") && decoded.includes("NDJSON relay")) {
      embeddedShimSource = decoded;
      break;
    }
  }
  if (embeddedShimSource === null) {
    throw new Error("could not extract embedded acp-shim from dist/host.js");
  }
  if (
    !embeddedShimSource.includes("createProcessTreeTracker") ||
    !embeddedShimSource.includes("AGY_SHIM_PRIVATE_TMP_DIR")
  ) {
    throw new Error("dist/host.js carries a stale pre-rev24 acp-shim — rebuild the plugin");
  }
  return embeddedShimSource;
}

function makeLayout(name) {
  const root = trackedMkdtemp(join(tmpdir(), `agy-acp-446${name}-`));
  const dataDir = join(root, "data");
  const shimDir = join(dataDir, "acp-shim");
  const binDir = join(root, "bin");
  const accountsDir = join(dataDir, "accounts");
  mkdirSync(shimDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(accountsDir, { recursive: true });
  const shimPath = join(dataDir, "acp-shim.mjs");
  writeFileSync(shimPath, shimSourceFromDist());
  chmodSync(shimPath, 0o755);
  const eventsFile = join(shimDir, "events.ndjson");
  writeFileSync(eventsFile, "");
  return { root, dataDir, shimDir, binDir, accountsDir, shimPath, eventsFile };
}

function dataIntact(layout) {
  return (
    existsSync(layout.shimPath) &&
    existsSync(layout.eventsFile) &&
    existsSync(layout.accountsDir)
  );
}

function writeNodeScript(layout, name, source) {
  const path = join(layout.binDir, name);
  writeFileSync(path, source);
  return path;
}

function writeLauncher(layout, name, scriptPath) {
  const path = join(layout.binDir, name);
  writeFileSync(path, `#!/bin/sh\nexec ${shq(process.execPath)} ${shq(scriptPath)} \"$@\"\n`);
  chmodSync(path, 0o755);
  return path;
}

function spawnShim(layout, { threadId, nonce = "nonce", controlName, realBin, privateDir = null }) {
  const controlFile = join(layout.shimDir, controlName);
  writeFileSync(controlFile, "");
  const env = {
    ...process.env,
    AGY_SHIM_ADMISSION_MODE: "direct",
    AGY_SHIM_REAL_BIN: realBin,
    AGY_SHIM_EVENTS: layout.eventsFile,
    AGY_SHIM_CONTROL: controlFile,
    AGY_SHIM_THREAD_ID: threadId,
    AGY_SHIM_NONCE: nonce,
    AGY_DISABLE_SUBAGENTS: "0",
  };
  if (privateDir !== null) env.AGY_SHIM_PRIVATE_TMP_DIR = privateDir;
  const proc = spawn(process.execPath, [layout.shimPath, "acp"], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  const io = { out: "", err: "" };
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => { io.out += chunk; });
  proc.stderr.on("data", (chunk) => { io.err += chunk; });
  return { proc, io, controlFile };
}

function readEvents(layout) {
  if (!existsSync(layout.eventsFile)) return [];
  return readFileSync(layout.eventsFile, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try { return JSON.parse(line); } catch { return {}; }
    });
}

console.log("=== PLUG-446: rev24 acp-shim lifecycle, private tmp, PID identity ===");

// ---------------------------------------------------------------------------
// 1. Parent SIGKILL: stubborn SIGTERM-ignoring tree dies, private dir only.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("parent");
  const privateDir = join(layout.root, "private-parent");
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(join(privateDir, "marker"), "private");

  const grandchild = writeNodeScript(layout, "stubborn-grandchild.mjs", `
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`);
  const worker = writeNodeScript(layout, "stubborn-worker.mjs", `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: "ignore" });
setInterval(() => {}, 1000);
`);
  const realBin = writeLauncher(layout, "fake-agy-parent.sh", worker);
  const parentScript = writeNodeScript(layout, "bridge-parent.mjs", `
import { spawn } from "node:child_process";
const kid = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(layout.shimPath)}, "acp"], {
  stdio: ["pipe", "pipe", "inherit"],
  env: process.env,
});
process.stdout.write(JSON.stringify({ shimPid: kid.pid }) + "\\n");
setInterval(() => {}, 1000);
`);
  const controlFile = join(layout.shimDir, "ctl-parent.ndjson");
  writeFileSync(controlFile, "");
  const parent = spawn(process.execPath, [parentScript], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_SHIM_ADMISSION_MODE: "direct",
      AGY_SHIM_REAL_BIN: realBin,
      AGY_SHIM_EVENTS: layout.eventsFile,
      AGY_SHIM_CONTROL: controlFile,
      AGY_SHIM_THREAD_ID: "plug446-parent",
      AGY_SHIM_NONCE: "parent",
      AGY_SHIM_PRIVATE_TMP_DIR: privateDir,
      AGY_DISABLE_SUBAGENTS: "0",
    },
  });
  let init = "";
  parent.stdout.setEncoding("utf8");
  parent.stdout.on("data", (chunk) => { init += chunk; });
  await waitFor(() => init.includes("\n"), 5000, "parent reports shim pid");
  const { shimPid } = JSON.parse(init.trim());
  await waitFor(() => allDescendants(shimPid).length >= 2, 5000, "worker and grandchild spawned");
  const treePids = allDescendants(shimPid);
  check("parent/setup-alive", alive(shimPid) && treePids.every(alive), `shim=${shimPid} tree=${treePids.join(",")}`);

  const t0 = Date.now();
  parent.kill("SIGKILL");
  const gone = await waitForSoft(() => !alive(shimPid) && treePids.every((pid) => !alive(pid)), 2000);
  const elapsed = Date.now() - t0;
  const living = [shimPid, ...treePids].filter(alive);
  check("parent/zero-shim-workers", gone && living.length === 0, `elapsed=${elapsed}ms living=${living.join(",")}`);
  check("parent/teardown-under-2s", gone && elapsed < 2000, `elapsed=${elapsed}ms`);
  await waitForSoft(() => !existsSync(privateDir), 500);
  check("parent/private-dir-removed", !existsSync(privateDir), privateDir);
  check("parent/shared-data-intact", dataIntact(layout), layout.dataDir);
}

// ---------------------------------------------------------------------------
// 2. stdin EOF: same guaranteed ladder and private cleanup.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("eof");
  const privateDir = join(layout.root, "private-eof");
  mkdirSync(privateDir, { recursive: true });
  const termCountFile = join(layout.root, "eof-term-count");
  const worker = writeNodeScript(layout, "stubborn-eof.mjs", `
import { appendFileSync } from "node:fs";
process.on("SIGTERM", () => {
  appendFileSync(${JSON.stringify(termCountFile)}, "x");
});
setInterval(() => {}, 1000);
`);
  const realBin = writeLauncher(layout, "fake-agy-eof.sh", worker);
  const shim = spawnShim(layout, {
    threadId: "plug446-eof",
    nonce: "eof",
    controlName: "ctl-eof.ndjson",
    realBin,
    privateDir,
  });
  await waitFor(() => allDescendants(shim.proc.pid).length >= 1, 5000, "eof worker spawned");
  const treePids = allDescendants(shim.proc.pid);
  const t0 = Date.now();
  shim.proc.stdin.end();
  const gone = await waitForSoft(() => !alive(shim.proc.pid) && treePids.every((pid) => !alive(pid)), 2000);
  const elapsed = Date.now() - t0;
  const living = [shim.proc.pid, ...treePids].filter(alive);
  check("eof/zero-shim-workers", gone && living.length === 0, `elapsed=${elapsed}ms living=${living.join(",")}`);
  check("eof/teardown-under-2s", gone && elapsed < 2000, `elapsed=${elapsed}ms`);
  await waitForSoft(() => !existsSync(privateDir), 500);
  check("eof/private-dir-removed", !existsSync(privateDir), privateDir);
  check("eof/shared-data-intact", dataIntact(layout), layout.dataDir);
  const termCount = existsSync(termCountFile) ? readFileSync(termCountFile, "utf8").length : 0;
  check("eof/exactly-one-sigterm-to-child", termCount === 1, `count=${termCount}`);
}

// ---------------------------------------------------------------------------
// 3. Two parallel shims, one shared dataDir: finishing the first is surgical.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("parallel");
  const responder = writeNodeScript(layout, "responder.mjs", `
import { createInterface } from "node:readline";
process.on("SIGTERM", () => {});
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let id = null;
  try { id = JSON.parse(line).id ?? null; } catch {}
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } }) + "\\n");
});
setInterval(() => {}, 1000);
`);
  const realBin = writeLauncher(layout, "fake-agy-parallel.sh", responder);
  const private1 = join(layout.root, "private-one");
  const private2 = join(layout.root, "private-two");
  mkdirSync(private1, { recursive: true });
  mkdirSync(private2, { recursive: true });
  const first = spawnShim(layout, {
    threadId: "plug446-parallel-1",
    nonce: "parallel1",
    controlName: "ctl-parallel-1.ndjson",
    realBin,
    privateDir: private1,
  });
  const second = spawnShim(layout, {
    threadId: "plug446-parallel-2",
    nonce: "parallel2",
    controlName: "ctl-parallel-2.ndjson",
    realBin,
    privateDir: private2,
  });
  await waitFor(
    () => allDescendants(first.proc.pid).length >= 1 && allDescendants(second.proc.pid).length >= 1,
    5000,
    "both parallel workers spawned",
  );
  const secondTree = allDescendants(second.proc.pid);
  first.proc.stdin.end();
  const firstGone = await waitForSoft(() => !alive(first.proc.pid), 2000);
  check("parallel/first-exits", firstGone, `pid=${first.proc.pid}`);
  check(
    "parallel/second-tree-untouched",
    alive(second.proc.pid) && secondTree.every(alive) && existsSync(private2),
    `shimAlive=${alive(second.proc.pid)} treeDead=${secondTree.filter((pid) => !alive(pid)).join(",")} private2=${existsSync(private2)}`,
  );
  check("parallel/shared-data-intact", dataIntact(layout), layout.dataDir);
  check("parallel/only-first-private-removed", !existsSync(private1) && existsSync(private2), `p1=${existsSync(private1)} p2=${existsSync(private2)}`);

  second.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping", params: {} })}\n`);
  const answered = await waitForSoft(() => second.io.out.includes('"id":99') && second.io.out.includes('"ok":true'), 2000);
  check("parallel/second-still-answers", answered, second.io.out.trim().slice(0, 160));
  second.proc.stdin.end();
  await waitForSoft(() => !alive(second.proc.pid), 2000);
  check("parallel/second-private-removed-on-own-exit", !existsSync(private2), `private2=${existsSync(private2)}`);
}

// ---------------------------------------------------------------------------
// 4. A setsid grandchild outside the child's process group is still killed.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("setsid");
  const privateDir = join(layout.root, "private-setsid");
  mkdirSync(privateDir, { recursive: true });
  const pidFile = join(layout.root, "setsid-grandchild.pid");
  const goFile = join(layout.root, "child-exit.go");
  const grandchild = writeNodeScript(layout, "setsid-grandchild.mjs", `
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`);
  const childScript = writeNodeScript(layout, "setsid-child.mjs", `
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const gc = spawn(process.execPath, [${JSON.stringify(grandchild)}], {
  detached: true,
  // Inherit the child's stdout/stderr pipes: after the child exits those
  // pipes stay open in the grandchild, so the shim must use its 300ms
  // exit→close ref window rather than relying on a prompt close event.
  stdio: "inherit",
});
writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(goFile)})) process.exit(7);
}, 20);
`);
  const realBin = writeLauncher(layout, "fake-agy-setsid.sh", childScript);
  const shim = spawnShim(layout, {
    threadId: "plug446-setsid",
    nonce: "setsid",
    controlName: "ctl-setsid.ndjson",
    realBin,
    privateDir,
  });
  const shimExit = exitPromise(shim.proc);
  await waitFor(() => existsSync(pidFile), 5000, "setsid grandchild pid file");
  const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
  check("setsid/setup-grandchild-alive", alive(grandchildPid), `pid=${grandchildPid} pgrp=${procStat(grandchildPid)?.pgrp}`);
  await sleep(650); // one full 500ms snapshot tick while the child is alive
  writeFileSync(goFile, "go");
  const t0 = Date.now();
  const gone = await waitForSoft(() => !alive(shim.proc.pid) && !alive(grandchildPid), 2000);
  const elapsed = Date.now() - t0;
  const exit = await shimExit;
  check("setsid/grandchild-killed", gone, `elapsed=${elapsed}ms grandchildAlive=${alive(grandchildPid)}`);
  check("setsid/shim-exit-is-child-code", exit.code === 7, `code=${exit.code} signal=${exit.signal}`);
  check("setsid/private-dir-removed", !existsSync(privateDir), privateDir);
}

// ---------------------------------------------------------------------------
// 5. child-close with a same-group survivor: group proof after reap works.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("groupclose");
  const pidFile = join(layout.root, "group-worker.pid");
  const goFile = join(layout.root, "group-child-exit.go");
  const termCountFile = join(layout.root, "group-term-count");
  const worker = writeNodeScript(layout, "group-worker.mjs", `
import { appendFileSync } from "node:fs";
process.on("SIGTERM", () => {
  appendFileSync(${JSON.stringify(termCountFile)}, "x");
});
setInterval(() => {}, 1000);
`);
  const childScript = writeNodeScript(layout, "group-close-child.mjs", `
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const worker = spawn(process.execPath, [${JSON.stringify(worker)}], {
  // No detached flag: the worker stays in the child process group, so after
  // the child is reaped its confirmed snapshot entry is the safe proof that
  // kill(-child.pid) still names this shim's own group.
  stdio: "ignore",
});
writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid));
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(goFile)})) process.exit(6);
}, 20);
`);
  const realBin = writeLauncher(layout, "fake-agy-group-close.sh", childScript);
  const shim = spawnShim(layout, {
    threadId: "plug446-groupclose",
    nonce: "groupclose",
    controlName: "ctl-groupclose.ndjson",
    realBin,
  });
  const shimExit = exitPromise(shim.proc);
  await waitFor(() => existsSync(pidFile), 5000, "same-group worker pid file");
  const workerPid = Number(readFileSync(pidFile, "utf8").trim());
  await sleep(650); // snapshot the worker while the child is alive
  writeFileSync(goFile, "go");
  const gone = await waitForSoft(() => !alive(shim.proc.pid) && !alive(workerPid), 2000);
  const exit = await shimExit;
  const termCount = existsSync(termCountFile) ? readFileSync(termCountFile, "utf8").length : 0;
  check("groupclose/same-group-worker-killed-after-reap", gone, `worker=${workerPid} alive=${alive(workerPid)}`);
  check("groupclose/shim-exit-is-child-code", exit.code === 6, `code=${exit.code} signal=${exit.signal}`);
  check("groupclose/exactly-one-sigterm-to-worker", termCount === 1, `count=${termCount}`);
}

// ---------------------------------------------------------------------------
// 6. PID reuse: exported tracker refuses mismatched starttime and unsafe PGID.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("pidreuse");
  const shimModule = await import(pathToFileURL(layout.shimPath).href);
  const syntheticTail = ["S", "1", "456", ...Array(16).fill("0"), "789"].join(" ");
  const parsed = shimModule.parseProcStatText(`123 (name with ) parens) ${syntheticTail}\n`);
  check(
    "pidreuse/parse-proc-stat-last-paren",
    parsed?.starttime === "789" && parsed?.pgrp === 456,
    JSON.stringify(parsed),
  );

  const decoyScript = writeNodeScript(layout, "pidreuse-decoy.mjs", `
setInterval(() => {}, 1000);
`);
  const groupDecoy = spawn(process.execPath, [decoyScript], { detached: true, stdio: "ignore" });
  const bait = spawn(process.execPath, [decoyScript], { detached: true, stdio: "ignore" });
  await waitFor(() => alive(groupDecoy.pid) && alive(bait.pid), 5000, "pidreuse decoys alive");
  const childStat = procStat(groupDecoy.pid);
  const killCalls = [];
  const tracker = shimModule.createProcessTreeTracker({
    childPid: groupDecoy.pid,
    childStarttime: childStat?.starttime ?? null,
    killProcess: (pid, signal) => {
      killCalls.push([pid, signal]);
      return process.kill(pid, signal);
    },
    killChild: (signal) => {
      killCalls.push(["child-handle", signal]);
      return true;
    },
  });
  tracker.markChildReaped();
  tracker.snapshot.set(bait.pid, "0"); // live PID, deliberately wrong starttime
  tracker.signalTree("SIGTERM");
  await sleep(75);
  check(
    "pidreuse/starttime-mismatch-bait-alive",
    alive(bait.pid) && !tracker.snapshot.has(bait.pid),
    `bait=${bait.pid} alive=${alive(bait.pid)} inSnapshot=${tracker.snapshot.has(bait.pid)}`,
  );
  check(
    "pidreuse/no-group-or-child-signal-after-reap",
    alive(groupDecoy.pid) &&
      !killCalls.some(([pid]) => pid === -groupDecoy.pid || pid === bait.pid || pid === "child-handle"),
    `calls=${JSON.stringify(killCalls)} groupAlive=${alive(groupDecoy.pid)}`,
  );
  for (const proc of [groupDecoy, bait]) {
    try { proc.kill("SIGKILL"); } catch {}
  }
}

// ---------------------------------------------------------------------------
// 7. Early child death: close drains stderr, event/file keep it, exit code 3.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("early");
  const childScript = writeNodeScript(layout, "early-die.mjs", `
process.stderr.write("early failure line one\\nearly failure line two\\n");
process.exit(3);
`);
  const realBin = writeLauncher(layout, "fake-agy-early.sh", childScript);
  const shim = spawnShim(layout, {
    threadId: "plug446-early",
    nonce: "early",
    controlName: "ctl-early.ndjson",
    realBin,
  });
  const exit = await exitPromise(shim.proc);
  await waitForSoft(() => readEvents(layout).some((event) => event.t === "shim-shutdown"), 2000);
  const event = readEvents(layout).find((item) => item.t === "shim-shutdown");
  const stderrFile = join(layout.shimDir, "stderr-plug446-early-early.log");
  const fileText = existsSync(stderrFile) ? readFileSync(stderrFile, "utf8") : "";
  check("early/shim-exit-is-child-code", exit.code === 3, `code=${exit.code} signal=${exit.signal}`);
  check(
    "early/shutdown-event-has-full-stderr-tail",
    event?.reason === "child-close" && event?.exit === 3 &&
      typeof event?.stderr === "string" && event.stderr.includes("line one") && event.stderr.includes("line two"),
    JSON.stringify(event).slice(0, 220),
  );
  check(
    "early/stderr-postmortem-file-kept",
    fileText.includes("line one") && fileText.includes("line two"),
    stderrFile,
  );
}

// ---------------------------------------------------------------------------
// 8. Refusing an unsafe private dir: dataDir is never recursively removed.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("reject");
  writeFileSync(join(layout.dataDir, "sentinel"), "keep");
  const childScript = writeNodeScript(layout, "reject-child.mjs", `
process.exit(0);
`);
  const realBin = writeLauncher(layout, "fake-agy-reject.sh", childScript);
  const shim = spawnShim(layout, {
    threadId: "plug446-reject",
    nonce: "reject",
    controlName: "ctl-reject.ndjson",
    realBin,
    privateDir: layout.dataDir,
  });
  const exit = await exitPromise(shim.proc);
  await waitForSoft(() => !alive(shim.proc.pid), 2000);
  const stderrFile = join(layout.shimDir, "stderr-plug446-reject-reject.log");
  const stderrText = existsSync(stderrFile) ? readFileSync(stderrFile, "utf8") : "";
  check("reject/child-zero-exit-stays-zero", exit.code === 0, `code=${exit.code} signal=${exit.signal}`);
  check(
    "reject/shared-data-not-deleted",
    existsSync(layout.dataDir) && existsSync(join(layout.dataDir, "sentinel")) && dataIntact(layout),
    layout.dataDir,
  );
  check(
    "reject/diagnostic-written",
    stderrText.includes("private tmp cleanup refused") || shim.io.err.includes("private tmp cleanup refused"),
    (stderrText || shim.io.err).trim().split("\n").filter((line) => line.includes("private tmp")).join(" | ").slice(0, 220),
  );
}

// ---------------------------------------------------------------------------
// 8b. Refusing an unsafe private dir: <dataDir>/accounts is never removed.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("reject-accounts");
  writeFileSync(join(layout.accountsDir, "sentinel"), "keep");
  const childScript = writeNodeScript(layout, "reject-accounts-child.mjs", `
process.exit(0);
`);
  const realBin = writeLauncher(layout, "fake-agy-reject-accounts.sh", childScript);
  const shim = spawnShim(layout, {
    threadId: "plug446-reject-accounts",
    nonce: "reject-accounts",
    controlName: "ctl-reject-accounts.ndjson",
    realBin,
    privateDir: layout.accountsDir,
  });
  const exit = await exitPromise(shim.proc);
  await waitForSoft(() => !alive(shim.proc.pid), 2000);
  const stderrFile = join(layout.shimDir, "stderr-plug446-reject-accounts-reject-accounts.log");
  const stderrText = existsSync(stderrFile) ? readFileSync(stderrFile, "utf8") : "";
  check("reject-accounts/child-zero-exit-stays-zero", exit.code === 0, `code=${exit.code} signal=${exit.signal}`);
  check(
    "reject-accounts/accounts-dir-not-deleted",
    existsSync(layout.accountsDir) && existsSync(join(layout.accountsDir, "sentinel")) && dataIntact(layout),
    layout.accountsDir,
  );
  check(
    "reject-accounts/diagnostic-written",
    stderrText.includes("private tmp cleanup refused") || shim.io.err.includes("private tmp cleanup refused"),
    (stderrText || shim.io.err).trim().split("\n").filter((line) => line.includes("private tmp")).join(" | ").slice(0, 220),
  );
}

// ---------------------------------------------------------------------------
// 8c. Refusing an unsafe private dir: subdirectory of cwd is never removed.
// ---------------------------------------------------------------------------
{
  const layout = makeLayout("reject-cwd");
  const cwdSub = trackedMkdtemp(join(process.cwd(), ".test-plug446-cwd-"));
  writeFileSync(join(cwdSub, "sentinel"), "keep");
  try {
    const childScript = writeNodeScript(layout, "reject-cwd-child.mjs", `
process.exit(0);
`);
    const realBin = writeLauncher(layout, "fake-agy-reject-cwd.sh", childScript);
    const shim = spawnShim(layout, {
      threadId: "plug446-reject-cwd",
      nonce: "reject-cwd",
      controlName: "ctl-reject-cwd.ndjson",
      realBin,
      privateDir: cwdSub,
    });
    const exit = await exitPromise(shim.proc);
    await waitForSoft(() => !alive(shim.proc.pid), 2000);
    const stderrFile = join(layout.shimDir, "stderr-plug446-reject-cwd-reject-cwd.log");
    const stderrText = existsSync(stderrFile) ? readFileSync(stderrFile, "utf8") : "";
    check("reject-cwd/child-zero-exit-stays-zero", exit.code === 0, `code=${exit.code} signal=${exit.signal}`);
    check(
      "reject-cwd/subfolder-not-deleted",
      existsSync(cwdSub) && existsSync(join(cwdSub, "sentinel")),
      cwdSub,
    );
    check(
      "reject-cwd/diagnostic-written",
      stderrText.includes("private tmp cleanup refused") || shim.io.err.includes("private tmp cleanup refused"),
      (stderrText || shim.io.err).trim().split("\n").filter((line) => line.includes("private tmp")).join(" | ").slice(0, 220),
    );
  } finally {
    try {
      rmSync(cwdSub, { recursive: true, force: true });
    } catch {}
  }
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
