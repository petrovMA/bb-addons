#!/usr/bin/env node
/**
 * acp-shim — transparent NDJSON relay between bb's generic ACP bridge and a
 * real `agy acp` process. Spawned as:
 *
 *   node acp-shim.mjs <agy args...>   (e.g. "acp", "--gemini-dir", <dir>)
 *
 * IMPORTANT: this file rides inside the host bundle as base64
 * (src/acp-shim-source.ts) and is materialized to <dataDir>/acp-shim.mjs at
 * bridge start. After ANY edit, regenerate:
 *
 *   node scripts/gen-acp-shim-source.mjs
 *
 * It relays stdin → child stdin and child stdout → stdout untouched, and in
 * parallel sniffs the JSON-RPC traffic for things the generic bridge cannot
 * see (they never reach the daemon boundary):
 *
 *   - `session/prompt` responses: `result.usage` and the error text — appended
 *     to $AGY_SHIM_EVENTS as `{"t":"prompt-result",...}` BEFORE the line is
 *     relayed, so the wrapper always sees the event first;
 *   - `session/update` notifications whose `tool_call_update` carries a
 *     refusal text (the ArtifactMetadata "is not a valid artifact path"
 *     refusal) — appended as `{"t":"tool-refusal",...}`;
  *   - `session/new` / `session/load` requests: `disableBuiltInTools` is
 *     injected (bb owns all subagents — agy must not spawn its own ones);
 *   - `session/new` / `session/load` / `session/resume` responses: the session
 *     id, `availableModes` catalog and `currentModeId` are remembered; when
 *     $AGY_SHIM_SET_MODE names a target mode that resolves to a native mode
 *     differing from `currentModeId`, the shim immediately issues its own
 *     `session/set_mode` (ids from a private high range, holding inbound
 *     `session/prompt` until ACK or timeout) and reports `set-mode-result` to
 *     $AGY_SHIM_EVENTS;
 *   - $AGY_SHIM_CONTROL (NDJSON append file): each `{"cmd":"set_mode","mode":
 *     "<id>"}` line triggers another `session/set_mode` on the live session.
 *
 * Env: AGY_SHIM_REAL_BIN (required, the real agy binary), AGY_SHIM_EVENTS,
 * AGY_SHIM_CONTROL, AGY_SHIM_THREAD_ID, AGY_SHIM_NONCE, AGY_SHIM_SET_MODE,
 * AGY_SHIM_PRIVATE_TMP_DIR (optional strictly instance-private cleanup root).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";


// --- process identity and tree tracking (spec §12.8) -----------------------
// These helpers are exported for harness-plug446. The runtime below is behind
// a direct-run guard, so importing this file exercises the tracker without
// spawning a shim.
export function parseProcStatText(text) {
  const close = text.lastIndexOf(")");
  if (close === -1) return null;
  const tail = text.slice(close + 2).trim().split(/\s+/);
  // tail[0] is state (field 3). Therefore pgrp (field 5) is index 2 and
  // starttime (field 22) is index 19 — comm may contain spaces and parens.
  if (tail.length < 20) return null;
  const ppid = Number(tail[1]);
  const pgrp = Number(tail[2]);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp)) return null;
  return { state: tail[0], ppid, pgrp, starttime: tail[19] };
}

export function readProcStat(pid, platform = process.platform) {
  if (platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    return parseProcStatText(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

export function readProcChildren(pid, platform = process.platform) {
  if (platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
    return [];
  }
  let tids;
  try {
    tids = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const out = new Set();
  for (const tid of tids) {
    let text;
    try {
      text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
    } catch {
      continue;
    }
    for (const token of text.trim().split(/\s+/)) {
      const childPid = Number(token);
      if (Number.isInteger(childPid) && childPid > 0) out.add(childPid);
    }
  }
  return [...out];
}

export function createProcessTreeTracker({
  childPid = null,
  childStarttime = null,
  killProcess = (pid, signal) => process.kill(pid, signal),
  killChild = null,
  platform = process.platform,
  selfPid = process.pid,
} = {}) {
  const snapshot = new Map(); // descendant pid -> starttime string
  let childReaped = false;
  const childIdentity =
    Number.isInteger(childPid) && childPid > 0 && childStarttime !== null
      ? { pid: childPid, starttime: String(childStarttime) }
      : null;

  function confirm(record) {
    if (platform !== "linux" || record === null) return null;
    const stat = readProcStat(record.pid, platform);
    if (stat === null || stat.starttime !== String(record.starttime)) return null;
    return stat;
  }

  function validateSnapshot() {
    for (const [pid, starttime] of [...snapshot.entries()]) {
      if (confirm({ pid, starttime }) === null) snapshot.delete(pid);
    }
  }

  function updateSnapshot() {
    if (platform !== "linux") return new Map(snapshot);
    validateSnapshot();
    const roots = [];
    if (!childReaped && childIdentity !== null && confirm(childIdentity) !== null) {
      roots.push(childIdentity);
    }
    // Reparented descendants stay roots too: their own children must enter the
    // snapshot even after the original child is reaped.
    for (const [pid, starttime] of snapshot.entries()) {
      roots.push({ pid, starttime });
    }
    const seen = new Set();
    const queue = [];
    for (const root of roots) {
      if (seen.has(root.pid)) continue;
      seen.add(root.pid);
      queue.push(root);
    }
    while (queue.length > 0) {
      const root = queue.shift();
      if (confirm(root) === null) {
        snapshot.delete(root.pid);
        continue;
      }
      for (const pid of readProcChildren(root.pid, platform)) {
        if (pid === selfPid || pid === childPid || seen.has(pid)) continue;
        const stat = readProcStat(pid, platform);
        if (stat === null) continue;
        seen.add(pid);
        if (!snapshot.has(pid)) snapshot.set(pid, stat.starttime);
        queue.push({ pid, starttime: stat.starttime });
      }
    }
    return new Map(snapshot);
  }

  function canSignalGroup() {
    if (!Number.isInteger(childPid) || childPid <= 0) return false;
    if (platform !== "linux") {
      // Without /proc there is no starttime proof; before reap the PID cannot
      // have been reused, after reap there is no safe group proof at all.
      return !childReaped;
    }
    if (childIdentity === null) return false;
    if (!childReaped) return confirm(childIdentity) !== null;
    validateSnapshot();
    for (const [pid, starttime] of snapshot.entries()) {
      const stat = confirm({ pid, starttime });
      if (stat !== null && stat.pgrp === childPid) return true;
    }
    return false;
  }

  function childInProcessGroup() {
    if (!Number.isInteger(childPid) || childPid <= 0) return false;
    if (platform !== "linux") {
      // The shim spawns its child detached, so absent /proc the child starts
      // as the leader of the group targeted above.
      return true;
    }
    if (childIdentity === null) return false;
    const stat = confirm(childIdentity);
    return stat !== null && stat.pgrp === childPid;
  }

  function signalTree(signal) {
    const sent = [];
    let groupSent = false;
    if (canSignalGroup()) {
      try {
        killProcess(-childPid, signal);
        sent.push([-childPid, signal]);
        groupSent = true;
      } catch {}
    }
    // child.kill is PID-safe only while the child is unreaped; after the exit
    // event the same numeric PID may belong to somebody else. Do not send a
    // second copy when the successful group signal already covered the child.
    const childCoveredByGroup = !childReaped && groupSent && childInProcessGroup();
    if (!childReaped && typeof killChild === "function" && !childCoveredByGroup) {
      try {
        killChild(signal);
        sent.push([childPid, signal, "child-handle"]);
      } catch {}
    }
    validateSnapshot();
    for (const [pid, starttime] of [...snapshot.entries()]) {
      const stat = confirm({ pid, starttime });
      if (stat === null) {
        snapshot.delete(pid);
        continue;
      }
      // A confirmed member of the child's process group was already covered
      // by kill(-child.pid); individual signals are for members that escaped
      // the group (setsid/setpgid) or for rounds where no group signal was safe.
      if (groupSent && stat.pgrp === childPid) continue;
      try {
        killProcess(pid, signal);
        sent.push([pid, signal]);
      } catch {}
    }
    return sent;
  }

  return {
    snapshot,
    updateSnapshot,
    canSignalGroup,
    signalTree,
    markChildReaped: () => {
      childReaped = true;
    },
    isChildReaped: () => childReaped,
  };
}

export function resolveModeForCatalog(requestedMode, catalog, hasSkipPermissionsFlag) {
  if (typeof requestedMode !== "string" || requestedMode.length === 0) {
    return { action: "noop", modeId: null };
  }
  const hasCatalog = catalog instanceof Set && catalog.size > 0;
  if (requestedMode === "accept-edits" || requestedMode === "auto_edit") {
    if (!hasCatalog) {
      return { action: "send", modeId: "accept-edits" };
    }
    if (catalog.has("accept-edits")) {
      return { action: "send", modeId: "accept-edits" };
    }
    if (catalog.has("auto_edit")) {
      return { action: "send", modeId: "auto_edit" };
    }
    return { action: "unsupported", modeId: requestedMode };
  }
  if (requestedMode === "full" || requestedMode === "yolo") {
    if (hasCatalog && catalog.has("yolo")) {
      return { action: "send", modeId: "yolo" };
    }
    if (hasSkipPermissionsFlag) {
      return { action: "noop", modeId: null };
    }
    return { action: "unsupported", modeId: requestedMode };
  }
  if (!hasCatalog) {
    return { action: "send", modeId: requestedMode };
  }
  if (catalog.has(requestedMode)) {
    return { action: "send", modeId: requestedMode };
  }
  return { action: "unsupported", modeId: requestedMode };
}

function main() {
  const REAL_BIN = process.env.AGY_SHIM_REAL_BIN ?? "";
  // `|| null`, not `?? null`: an env var set but empty must behave as unset —
  // dirname("") is ".", so `AGY_SHIM_EVENTS=""` would otherwise scatter
  // stderr-<thread>- logs into the thread's own worktree.
  const EVENTS_FILE = process.env.AGY_SHIM_EVENTS || null;
  const CONTROL_FILE = process.env.AGY_SHIM_CONTROL || null;
  const THREAD_ID = process.env.AGY_SHIM_THREAD_ID ?? null;
  const NONCE = process.env.AGY_SHIM_NONCE ?? null;
  const INITIAL_MODE = process.env.AGY_SHIM_SET_MODE ?? "";
  const HAS_SKIP_PERMISSIONS_FLAG = process.argv.slice(2).includes("--dangerously-skip-permissions");
  const SHIM_ID_BASE = 1_000_000_000;
  const SET_MODE_ACK_TIMEOUT_MS = 1_500;
  // Built-in tools that let agy spawn its own agents invisibly to bb: every
  // subagent must be a bb thread, so these names are injected into
  // session/new|load params.disableBuiltInTools. Extra names are harmless —
  // the agent filters the list against its own tool registry.
  // AGY_DISABLE_SUBAGENTS=0 opts out (env relayed to the child as-is).
  const SUBAGENT_TOOLS_DISABLED = [
    "invoke_subagent",
    "manage_subagents",
    "define_subagent",
    "browser_subagent",
    "run_subagent",
    "native_swarm",
    "manage_swarm",
    "boost",
  ];
  const DISABLE_SUBAGENTS = process.env.AGY_DISABLE_SUBAGENTS !== "0";
  // agy's native memory (memory/retrieve_memory/disable_memory plus a few
  // speculative names — the agent filters unknown ones out of
  // disableBuiltInTools) is invisible to bb, so it rides the same injection.
  // AGY_DISABLE_MEMORY=0 opts back in.
  const MEMORY_TOOLS_DISABLED = [
    "memory",
    "retrieve_memory",
    "disable_memory",
    "update_memory",
    "save_memory",
    "write_memory",
  ];
  const DISABLE_MEMORY = process.env.AGY_DISABLE_MEMORY !== "0";

  function emitEvent(fields) {
    if (!EVENTS_FILE) return;
    try {
      appendFileSync(
        EVENTS_FILE,
        `${JSON.stringify({ nonce: NONCE, threadId: THREAD_ID, ...fields })}\n`,
      );
    } catch {
      // The side channel is best-effort; the relay itself must never die on it.
    }
  }

  // Per-spawn stderr capture (PLUG-373): the child's stderr used to ride
  // "inherit" — whoever spawned the shim (the generic bridge) kept at most a
  // tail for its own exit error, so an agy that died before session init left
  // no readable record. Every stderr byte now lands in a sibling file of the
  // events side channel, and the shutdown event carries the tail.
  const STDERR_FILE = EVENTS_FILE
    ? join(
        dirname(EVENTS_FILE),
        `stderr-${THREAD_ID ?? "unknown"}-${NONCE ?? "nononce"}.log`,
      )
    : null;
  const STDERR_FILE_CAP = 256 * 1024;
  const STDERR_TAIL_CAP = 4000;
  let stderrFileBytes = 0;
  let stderrFileCapped = false;
  // Set when an orderly shutdown deleted the file: the child can outlive the
  // unlink by seconds, and a late chunk must not recreate the file we just
  // removed.
  let stderrFileGone = false;
  let stderrTail = "";

  function appendStderrFile(chunk) {
    if (STDERR_FILE === null || stderrFileGone) return;
    try {
      if (stderrFileBytes >= STDERR_FILE_CAP) {
        if (!stderrFileCapped) {
          stderrFileCapped = true;
          appendFileSync(STDERR_FILE, "\n[acp-shim: stderr log capped]\n");
        }
        return;
      }
      appendFileSync(STDERR_FILE, chunk);
      stderrFileBytes += Buffer.byteLength(chunk);
    } catch {
      // Diagnostics never take the relay down.
    }
  }

  // The shim's own diagnostics go where the child's stderr goes: the per-spawn
  // file AND our real stderr (a spawning peer may still pipe it).
  function shimDiag(text) {
    const line = `acp-shim: ${text}\n`;
    appendStderrFile(line);
    stderrTail = (stderrTail + line).slice(-STDERR_TAIL_CAP);
    try {
      process.stderr.write(line);
    } catch {}
  }

  if (REAL_BIN.length === 0) {
    shimDiag("AGY_SHIM_REAL_BIN is not set");
    emitEvent({ t: "shim-shutdown", reason: "no-real-bin" });
    process.exit(2);
  }

  const PRIVATE_TMP_DIR = process.env.AGY_SHIM_PRIVATE_TMP_DIR || null;

  function realpathOrNull(path) {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  }

  function sameOrAncestor(candidate, target) {
    if (candidate === target) return true;
    const prefix = candidate === sep ? candidate : `${candidate}${sep}`;
    return target.startsWith(prefix);
  }

  function rejectPrivateTmp(reason) {
    return { action: "reject", reason };
  }

  // The only recursive deletion a shim may perform is its strictly private
  // directory. Validation is fail-closed: an unreadable realpath, a symlink, a
  // foreign owner, or overlap/ancestry with any shared path means "do nothing".
  function assessPrivateTmpDir() {
    if (PRIVATE_TMP_DIR === null) return { action: "none" };
    if (!isAbsolute(PRIVATE_TMP_DIR)) {
      return rejectPrivateTmp("not an absolute path");
    }
    let st;
    try {
      st = lstatSync(PRIVATE_TMP_DIR);
    } catch (err) {
      if (err?.code === "ENOENT") return { action: "none" };
      return rejectPrivateTmp(`lstat failed: ${err?.message ?? String(err)}`);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return rejectPrivateTmp("not a real directory");
    }
    if (typeof process.getuid !== "function" || st.uid !== process.getuid()) {
      return rejectPrivateTmp("owner is not the shim uid");
    }
    const candidate = realpathOrNull(PRIVATE_TMP_DIR);
    if (candidate === null) return rejectPrivateTmp("realpath failed");

    const bases = [
      ["filesystem root", sep],
      ["tmpdir", tmpdir()],
    ];
    if (typeof process.env.HOME === "string" && process.env.HOME.length > 0) {
      bases.push(["HOME", process.env.HOME]);
    }
    for (const [label, base] of bases) {
      const realBase = realpathOrNull(base);
      if (realBase === null) return rejectPrivateTmp(`${label} realpath failed`);
      if (sameOrAncestor(candidate, realBase)) {
        return rejectPrivateTmp(`is ${label} or its ancestor`);
      }
    }

    let cwd;
    try {
      cwd = process.cwd();
    } catch (err) {
      return rejectPrivateTmp(`cwd unavailable: ${err?.message ?? String(err)}`);
    }
    const shared = [
      ["shim script directory", dirname(process.argv[1] ?? "")],
      ["cwd", cwd],
      ["real agy binary", REAL_BIN],
    ];
    if (EVENTS_FILE !== null) shared.push(["events directory", dirname(EVENTS_FILE)]);
    if (CONTROL_FILE !== null) shared.push(["control directory", dirname(CONTROL_FILE)]);
    if (STDERR_FILE !== null) shared.push(["stderr directory", dirname(STDERR_FILE)]);
    for (const [label, sharedPath] of shared) {
      if (typeof sharedPath !== "string" || sharedPath.length === 0) {
        return rejectPrivateTmp(`${label} is empty`);
      }
      const realShared = realpathOrNull(sharedPath);
      if (realShared === null) return rejectPrivateTmp(`${label} realpath failed`);
      if (sameOrAncestor(candidate, realShared)) {
        return rejectPrivateTmp(`is ${label} or its ancestor`);
      }
      if (sameOrAncestor(realShared, candidate)) {
        return rejectPrivateTmp(`is inside ${label}`);
      }
    }
    return { action: "delete", path: PRIVATE_TMP_DIR };
  }

  function cleanupPrivateTmpDir() {
    const plan = assessPrivateTmpDir();
    if (plan.action === "none") return;
    if (plan.action === "reject") {
      shimDiag(`private tmp cleanup refused for ${PRIVATE_TMP_DIR}: ${plan.reason}`);
      return;
    }
    try {
      rmSync(plan.path, { recursive: true, force: true });
    } catch (err) {
      if (err?.code !== "ENOENT") {
        shimDiag(`private tmp cleanup failed for ${plan.path}: ${err?.message ?? String(err)}`);
      }
    }
  }

  // --- Admission & rejection mode (spec §2.3) --------------------------------

  const POOL_ENV_KEYS = [
    "AGY_SHIM_SESSION_SECRET",
    "AGY_SHIM_ADMISSION_DATA_DIR",
    "AGY_SHIM_ADMISSION_LABEL",
    "AGY_SHIM_ADMISSION_ENABLED_EPOCH",
    "AGY_SHIM_ADMISSION_INSTALL",
  ];
  const INSTALL_NAME_RE = /^[a-z0-9-]{1,32}$/u;
  const SECRET_RE = /^[A-Za-z0-9_-]{43}$/u;
  const EPOCH_RE = /^(?:0|[1-9]\d*)$/u;
  const SHIM_INSTANCES_TTL_MS = 7 * 86_400_000;
  const FORBIDDEN_INSTALL_ENV_EXACT = new Set([
    "HOME",
    "ELECTRON_RUN_AS_NODE",
    "GEMINI_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
  ]);
  const FORBIDDEN_INSTALL_ENV_PROXY = new Set([
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
  ]);

  function validLabel(label) {
    return typeof label === "string" && label.length > 0 &&
      label !== "." && label !== ".." && !/[\x00/\\]/u.test(label);
  }

  function validateAdmissionConfig() {
    const mode = process.env.AGY_SHIM_ADMISSION_MODE;
    if (mode !== "pool" && mode !== "direct") {
      return { ok: false, reason: "missing or unknown admission mode" };
    }
    if (mode === "direct") {
      for (const key of POOL_ENV_KEYS) {
        if (Object.hasOwn(process.env, key) && process.env[key] !== undefined) {
          return { ok: false, reason: "pool parameter present in direct mode" };
        }
      }
      return { ok: true, mode: "direct" };
    }
    for (const key of POOL_ENV_KEYS) {
      if (!Object.hasOwn(process.env, key) || typeof process.env[key] !== "string") {
        return { ok: false, reason: `missing pool parameter ${key}` };
      }
    }
    const sessionSecret = process.env.AGY_SHIM_SESSION_SECRET;
    if (!SECRET_RE.test(sessionSecret)) {
      return { ok: false, reason: "invalid session secret format" };
    }
    const rawDataDir = process.env.AGY_SHIM_ADMISSION_DATA_DIR;
    if (!isAbsolute(rawDataDir)) {
      return { ok: false, reason: "admission data dir must be absolute" };
    }
    let canonicalDir;
    try {
      canonicalDir = realpathSync(rawDataDir);
      if (!statSync(canonicalDir).isDirectory()) {
        return { ok: false, reason: "admission data dir is not a directory" };
      }
    } catch {
      return { ok: false, reason: "admission data dir is inaccessible" };
    }
    const label = process.env.AGY_SHIM_ADMISSION_LABEL;
    if (!validLabel(label)) {
      return { ok: false, reason: "invalid admission label" };
    }
    const rawEpoch = process.env.AGY_SHIM_ADMISSION_ENABLED_EPOCH;
    if (!EPOCH_RE.test(rawEpoch) || !Number.isSafeInteger(Number(rawEpoch))) {
      return { ok: false, reason: "invalid admission enabledEpoch" };
    }
    const enabledEpoch = Number(rawEpoch);
    let install = null;
    try {
      const parsedInstall = JSON.parse(process.env.AGY_SHIM_ADMISSION_INSTALL);
      if (parsedInstall !== null && (typeof parsedInstall !== "string" || !INSTALL_NAME_RE.test(parsedInstall))) {
        return { ok: false, reason: "invalid admission install" };
      }
      install = parsedInstall;
    } catch {
      return { ok: false, reason: "malformed admission install JSON" };
    }
    return {
      ok: true,
      mode: "pool",
      sessionSecret,
      sessionKey: createHash("sha256").update(sessionSecret, "utf8").digest("hex"),
      canonicalDir,
      label,
      enabledEpoch,
      install,
    };
  }

  function waitTestPause(pauseEnvKey, readyEnvKey) {
    const pauseFile = process.env[pauseEnvKey];
    if (!pauseFile) return;
    const readyFile = process.env[readyEnvKey];
    if (readyFile) {
      try { writeFileSync(readyFile, `${process.pid}\n`); } catch {}
    }
    const deadline = Date.now() + 15_000;
    const sab = new Int32Array(new SharedArrayBuffer(4));
    while (existsSync(pauseFile) && Date.now() < deadline) {
      Atomics.wait(sab, 0, 0, 15);
    }
  }

  function isShimInstallAvailable(canonicalDir, expectedInstall) {
    const installsPath = join(canonicalDir, "agy-installs.json");
    let rawText;
    try {
      rawText = readFileSync(installsPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        return expectedInstall === null;
      }
      return false;
    }
    let doc;
    try {
      doc = JSON.parse(rawText);
    } catch {
      return false;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc) ||
        !doc.installs || typeof doc.installs !== "object" || Array.isArray(doc.installs)) {
      return false;
    }
    for (const [name, rec] of Object.entries(doc.installs)) {
      if (!INSTALL_NAME_RE.test(name) || !rec || typeof rec !== "object" || Array.isArray(rec)) {
        return false;
      }
      if (typeof rec.bin !== "string" || !rec.bin.startsWith("/")) return false;
      if (rec.env !== undefined) {
        if (!rec.env || typeof rec.env !== "object" || Array.isArray(rec.env)) return false;
        for (const [k, v] of Object.entries(rec.env)) {
          if (typeof v !== "string") return false;
          if (
            FORBIDDEN_INSTALL_ENV_EXACT.has(k) ||
            FORBIDDEN_INSTALL_ENV_PROXY.has(k.toUpperCase()) ||
            k.startsWith("AGY_")
          ) {
            return false;
          }
        }
      }
    }
    if (typeof doc.default !== "string" || !Object.hasOwn(doc.installs, doc.default)) {
      return false;
    }
    const targetName = expectedInstall ?? doc.default;
    if (!Object.hasOwn(doc.installs, targetName)) return false;
    const bin = doc.installs[targetName].bin;
    try {
      accessSync(bin, constants.X_OK);
      return statSync(bin).isFile();
    } catch {
      return false;
    }
  }

  // A satellite's local HOME outside the owner's list (no shared record, or an
  // archived one) is admitted like readState builds it (§3.1, §3.3): no record
  // means enabled, enabledEpoch 0 and the default install; an archived record
  // supplies its own enabled, enabledEpoch and install.
  function checkPoolAdmission(canonicalDir, expectedLabel, expectedEpoch, expectedInstall) {
    const tokenPath = join(
      canonicalDir,
      "accounts",
      expectedLabel,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    let homeIsDir = false;
    try {
      homeIsDir = statSync(join(canonicalDir, "accounts", expectedLabel)).isDirectory();
    } catch {
      homeIsDir = false;
    }
    if (!homeIsDir || !existsSync(tokenPath)) {
      return false;
    }
    if (!isShimInstallAvailable(canonicalDir, expectedInstall)) {
      return false;
    }
    const statePath = join(canonicalDir, "accounts-state.json");
    let raw;
    try {
      raw = JSON.parse(readFileSync(statePath, "utf8"));
    } catch (err) {
      if (err?.code === "ENOENT") {
        return expectedEpoch === 0 && expectedInstall === null;
      }
      throw err;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Invalid accounts-state.json");
    }
    if (raw.schemaVersion === 2) {
      const accounts = raw.accounts;
      if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) {
        throw new Error("Invalid accounts-state.json");
      }
      const entry = Object.hasOwn(accounts, expectedLabel) ? accounts[expectedLabel] : undefined;
      if (entry === undefined) {
        return expectedEpoch === 0 && expectedInstall === null;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Invalid accounts-state.json");
      }
      return (
        entry.enabled === true &&
        (entry.enabledEpoch ?? 0) === expectedEpoch &&
        (entry.install ?? null) === expectedInstall
      );
    }
    if (raw.schemaVersion === undefined || raw.schemaVersion === 1) {
      const accounts = raw.accounts === undefined ? {} : raw.accounts;
      if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) {
        throw new Error("Invalid accounts-state.json");
      }
      const entry = Object.hasOwn(accounts, expectedLabel) ? accounts[expectedLabel] : undefined;
      if (entry === undefined) {
        return expectedEpoch === 0 && expectedInstall === null;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Invalid accounts-state.json");
      }
      if (entry.install !== undefined && typeof entry.install !== "string") {
        throw new Error("Invalid legacy install binding");
      }
      const p = entry.priority;
      const legacyPriority = typeof p === "number" && Number.isInteger(p) && p >= 0 ? p : 10;
      return (
        legacyPriority !== 0 &&
        expectedEpoch === 0 &&
        (entry.install ?? null) === expectedInstall
      );
    }
    throw new Error("Unsupported accounts-state schemaVersion");
  }

  function withShimLock(canonicalDir, fn) {
    const sqlite = process.getBuiltinModule("node:sqlite");
    const db = new sqlite.DatabaseSync(join(canonicalDir, "accounts-state.lock.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      db.exec("BEGIN IMMEDIATE");
      const res = fn(db);
      db.exec("COMMIT");
      return res;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    } finally {
      db.close();
    }
  }

  function ensureShimInstancesTable(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS shim_instances (
      session_key TEXT PRIMARY KEY,
      thread_id TEXT,
      label TEXT,
      active_seq INTEGER NOT NULL,
      last_handled_seq INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL
    )`);
  }

  function enterRejectionMode(errorPayload, exitCode = 78, orderlyDiagReason = null) {
    if (CONTROL_FILE) {
      try { unlinkSync(CONTROL_FILE); } catch {}
    }
    const writeQueue = [];
    let writing = false;
    let exiting = false;
    let rejectReason = orderlyDiagReason;

    const finalizeExit = () => {
      cleanupPrivateTmpDir();
      if (
        STDERR_FILE !== null &&
        (rejectReason === "stdin-eof" || rejectReason?.startsWith("sig-"))
      ) {
        stderrFileGone = true;
        try { unlinkSync(STDERR_FILE); } catch {}
      }
      if (
        process.stdout.destroyed ||
        process.stdout.writableEnded ||
        process.stdout.writableLength === 0
      ) {
        process.exit(exitCode);
      }
      process.stdout.write("", () => process.exit(exitCode));
    };

    const pumpWrites = () => {
      if (writing) return;
      if (writeQueue.length === 0) {
        if (exiting) finalizeExit();
        return;
      }
      writing = true;
      const nextLine = writeQueue.shift();
      try {
        process.stdout.write(`${nextLine}\n`, () => {
          writing = false;
          pumpWrites();
        });
      } catch {
        writing = false;
        if (exiting) finalizeExit();
      }
    };

    const enqueueWrite = (obj) => {
      writeQueue.push(JSON.stringify(obj));
      pumpWrites();
    };

    const rlReject = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const triggerExit = (reason) => {
      if (exiting) return;
      exiting = true;
      rejectReason = reason;
      clearInterval(ppidWatch);
      clearTimeout(safetyTimer);
      try { rlReject.close(); } catch {}
      pumpWrites();
    };

    rlReject.on("line", (line) => {
      if (exiting || line.trim().length === 0) return;
      let msg = null;
      try { msg = JSON.parse(line); } catch {}
      if (
        msg &&
        typeof msg === "object" &&
        !Array.isArray(msg) &&
        msg.id !== undefined &&
        typeof msg.method === "string"
      ) {
        enqueueWrite({
          jsonrpc: "2.0",
          id: msg.id,
          error: errorPayload,
        });
      }
    });
    rlReject.on("close", () => triggerExit("stdin-eof"));
    process.stdin.on("error", () => {});
    process.stdout.on("error", (err) => {
      if (err?.code === "EPIPE") triggerExit("epipe");
    });

    const ownerPpid = process.ppid;
    const ppidWatch = setInterval(() => {
      if (process.ppid !== ownerPpid) {
        triggerExit("parent-death");
      }
    }, 50);
    ppidWatch.unref?.();

    const parsedTimeout = Number(process.env.AGY_SHIM_REJECT_TIMEOUT_MS);
    const safetyMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? Math.min(120_000, Math.floor(parsedTimeout))
        : 115_000;
    const safetyTimer = setTimeout(() => {
      triggerExit("reject-timeout");
    }, safetyMs);
    safetyTimer.unref?.();

    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => triggerExit(`sig-${signal.toLowerCase()}`));
    }
  }

  const admission = validateAdmissionConfig();
  if (!admission.ok) {
    shimDiag(`invalid admission configuration (${admission.reason})`);
    emitEvent({ t: "shim-shutdown", reason: "config-invalid", code: "AGY_SHIM_CONFIG_INVALID" });
    enterRejectionMode({
      code: -32000,
      data: { code: "AGY_SHIM_CONFIG_INVALID" },
      message: "Antigravity shim admission configuration is invalid",
    });
    return;
  }

  // Desktop bb runs this shim on its Electron binary with ELECTRON_RUN_AS_NODE=1
  // (spec §12.5); agy and its node children must not inherit that mode.
  // Spec §2.3: strip all AGY_SHIM_* variables from child env in both modes.
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("AGY_SHIM_")) {
      delete childEnv[key];
    }
  }

  let instanceSeq = 0;
  let child = null;
  if (admission.mode === "pool") {
    waitTestPause("AGY_SHIM_TEST_PAUSE_SPAWN_FILE", "AGY_SHIM_TEST_SPAWN_READY_FILE");
    let startupOutcome;
    try {
      startupOutcome = withShimLock(admission.canonicalDir, (db) => {
        ensureShimInstancesTable(db);
        const nowMs = Date.now();
        db.prepare("DELETE FROM shim_instances WHERE updated_ms < ?").run(
          nowMs - SHIM_INSTANCES_TTL_MS,
        );
        const existing = db
          .prepare("SELECT active_seq FROM shim_instances WHERE session_key = ?")
          .get(admission.sessionKey);
        if (existing !== undefined) {
          instanceSeq = Number(existing.active_seq) + 1;
          db.prepare(
            `UPDATE shim_instances
             SET active_seq = ?, updated_ms = ?, thread_id = COALESCE(thread_id, ?), label = COALESCE(label, ?)
             WHERE session_key = ?`,
          ).run(instanceSeq, nowMs, THREAD_ID, admission.label, admission.sessionKey);
        } else {
          instanceSeq = 1;
          db.prepare(
            `INSERT INTO shim_instances (session_key, thread_id, label, active_seq, last_handled_seq, updated_ms)
             VALUES (?, ?, ?, 1, 0, ?)`,
          ).run(admission.sessionKey, THREAD_ID, admission.label, nowMs);
        }
        const allowed = checkPoolAdmission(
          admission.canonicalDir,
          admission.label,
          admission.enabledEpoch,
          admission.install,
        );
        if (!allowed) {
          return { allowed: false, instanceSeq };
        }
        const spawned = spawn(REAL_BIN, process.argv.slice(2), {
          stdio: ["pipe", "pipe", "pipe"],
          env: childEnv,
          detached: true,
        });
        return { allowed: true, instanceSeq, child: spawned };
      });
    } catch {
      shimDiag("account admission lock failed at startup");
      enterRejectionMode({
        code: -32000,
        data: { code: "AGY_SHIM_ADMISSION_ERROR" },
        message: "Antigravity account admission check failed",
      });
      return;
    }
    if (!startupOutcome.allowed) {
      emitEvent({
        t: "shim-shutdown",
        reason: "account-disabled",
        code: "AGY_ACCOUNT_DISABLED",
        sessionKey: admission.sessionKey,
        instanceSeq: startupOutcome.instanceSeq,
      });
      shimDiag("account admission denied at startup");
      enterRejectionMode({
        code: -32000,
        data: { code: "AGY_ACCOUNT_DISABLED" },
        message: `[AGY_SHIM_ACCOUNT_DISABLED:${admission.sessionSecret}:${startupOutcome.instanceSeq}] Antigravity account is disabled`,
      });
      return;
    }
    child = startupOutcome.child;
  } else {
    child = spawn(REAL_BIN, process.argv.slice(2), {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      // Own process group: shutdown kills the whole agy tree with kill(-pid)
      // instead of orphaning agy's node grandchildren on the init system
      // (incident 16.11: 432 shim orphans, 6.1 GB RSS — spec §12.2.2).
      detached: true,
    });
  }

  // PID identity is captured immediately: after the child is reaped the numeric
  // PID may be reused, so every later /proc access must prove (pid, starttime).
  const childStarttime = child.pid ? (readProcStat(child.pid)?.starttime ?? null) : null;
  const treeTracker = createProcessTreeTracker({
    childPid: child.pid ?? null,
    childStarttime,
    killChild: (signal) => child.kill(signal),
  });
  treeTracker.updateSnapshot();
  const treeSnapshotTimer = setInterval(() => {
    treeTracker.updateSnapshot();
  }, 500);
  treeSnapshotTimer.unref?.();

  // Child stderr: per-spawn file + bounded tail for the shutdown event +
  // passthrough to our own stderr (what "inherit" used to give the spawner).
  let spawnErrorMessage = null;
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CAP);
    appendStderrFile(chunk);
    try {
      process.stderr.write(chunk);
    } catch {}
  });

  let sessionId = null;
  let shimId = SHIM_ID_BASE;

  // --- session/load replay suppression --------------------------------------
  // agy answers session/load in the middle of its conversation replay: the
  // whole history (user/agent/thought chunks, tool calls) keeps streaming after
  // the response, through the idle window and into the next prompt — past the
  // generic bridge's session.loading gate, so replayed items render as the new
  // turn's output (old answers glued ahead of live text, stale thinking after).
  // The replay ends exactly when the conversation stream reaches the live edge:
  // the user-message echo of the current session/prompt. Until that echo, every
  // replayable update is dropped here, before the bridge can translate it.
  const REPLAYABLE_KINDS = new Set([
    "agent_message_chunk",
    "agent_thought_chunk",
    "user_message_chunk",
    "tool_call",
    "tool_call_update",
    "plan",
  ]);
  let suppressReplay = false;
  let promptTailNorm = null; // normalized tail of the pending prompt's user text
  let boundaryArmed = false;
  let droppedReplay = 0;
  let echoBuf = ""; // normalized user-echo text accumulated while awaiting the boundary
  let userEchoSeen = false; // positional boundary mode: a user chunk has arrived since the prompt
  let shortTailMode = false; // prompt tail too short for content matching (<16 chars)
  let replayFallbackTimer = null; // bounds the damage if no user echo ever arrives
  let replayDeadline = 0; // hard ceiling: a live turn's chunks are drops too, so
  // Live tool_call counts per in-flight prompt — agy's result.usage aggregates
  // every model call of the turn, so the wrapper needs the step count to
  // estimate the real context size (each call re-reads ~the whole cached
  // prefix). Keyed by request id, NOT a single counter: a queued follow-up
  // prompt (artifact nudge) can reach the wire before the previous result, and
  // a naive reset would zero the previous turn's count mid-flight.
  const promptToolCalls = new Map();
  let activePromptId = null;
  // activity alone must not keep the gate shut forever.
  // A missed boundary must not eat a live turn: if the echo never comes, stop
  // suppressing once the stream goes quiet, and never past REPLAY_DEADLINE_MS.
  const REPLAY_BOUNDARY_TIMEOUT_MS = 20_000;
  const REPLAY_DEADLINE_MS = 90_000;

  function clearReplayTimer() {
    if (replayFallbackTimer !== null) {
      clearTimeout(replayFallbackTimer);
      replayFallbackTimer = null;
    }
  }

  // The fallback is a QUIET-stream detector, not a fixed deadline: every dropped
  // replay update re-arms it, so a long replay stays suppressed to its end, but
  // 20s of silence without the boundary echo means "no echo is coming" and the
  // live turn must be let through.
  function armReplayFallback() {
    clearReplayTimer();
    replayFallbackTimer = setTimeout(() => {
      replayFallbackTimer = null;
      if (suppressReplay) {
        suppressReplay = false;
        emitEvent({ t: "replay-abort", dropped: droppedReplay, reason: "boundary-quiet" });
      }
    }, REPLAY_BOUNDARY_TIMEOUT_MS);
    replayFallbackTimer.unref?.();
  }

  function normalizeText(t) {
    return String(t).replace(/\s+/g, " ").trim();
  }
  function promptTextTail(params) {
    const items = Array.isArray(params?.prompt) ? params.prompt : [];
    const joined = items
      .filter((i) => i && i.type === "text" && typeof i.text === "string")
      .map((i) => i.text)
      .join("\n");
    const n = normalizeText(joined);
    return n.length === 0 ? null : n.slice(-160);
  }
  let desiredMode = INITIAL_MODE.length > 0 ? INITIAL_MODE : null;
  let availableModes = null;
  let currentModeId = null;
  let inFlightSetModeId = null;
  let modeAckTimer = null;
  const heldPrompts = [];
  const ownRequests = new Map();
  /** client request id → {method, sessionId} for sniffing prompt responses. */
  const pendingClientRequests = new Map();
  /** toolCallId → {kind, title} for active prompts so read/exec never emit tool-refusal. */
  const toolCallMeta = new Map();
  let acceptingClientInput = true;

  function writeChild(line) {
    try {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.write(`${line}\n`);
      }
    } catch {}
  }

  function clearModeAckTimer() {
    if (modeAckTimer !== null) {
      clearTimeout(modeAckTimer);
      modeAckTimer = null;
    }
  }

  function updateModeCatalogFromResult(result) {
    const modes = new Set();
    let current = null;
    if (result && typeof result === "object") {
      const m = result.modes;
      if (m && typeof m === "object") {
        if (Array.isArray(m.availableModes)) {
          for (const entry of m.availableModes) {
            if (entry && typeof entry.id === "string" && entry.id.length > 0) {
              modes.add(entry.id);
            }
          }
        }
        if (typeof m.currentModeId === "string" && m.currentModeId.length > 0) {
          current = m.currentModeId;
        }
      }
      if (Array.isArray(result.configOptions)) {
        for (const opt of result.configOptions) {
          if (!opt || typeof opt !== "object") continue;
          if (opt.id !== "mode" && opt.category !== "mode") continue;
          if (Array.isArray(opt.options)) {
            for (const item of opt.options) {
              if (item && typeof item.value === "string" && item.value.length > 0) {
                modes.add(item.value);
              }
            }
          }
          if (
            current === null &&
            typeof opt.currentValue === "string" &&
            opt.currentValue.length > 0
          ) {
            current = opt.currentValue;
          }
        }
      }
    }
    availableModes = modes.size > 0 ? modes : null;
    currentModeId = current;
  }

  function flushHeldPrompts() {
    if (heldPrompts.length === 0) return;
    const queued = heldPrompts.splice(0);
    for (const entry of queued) {
      if (!acceptingClientInput) break;
      dispatchClientMessage(entry.line, entry.msg);
    }
  }

  function sendSetMode(requestedMode) {
    if (sessionId === null || typeof requestedMode !== "string" || requestedMode.length === 0) {
      return;
    }
    const resolved = resolveModeForCatalog(
      requestedMode,
      availableModes,
      HAS_SKIP_PERMISSIONS_FLAG,
    );
    if (resolved.action === "noop") {
      return;
    }
    if (resolved.action === "unsupported") {
      const availList = availableModes ? [...availableModes].join(",") : "none";
      const errMsg = `unsupported mode "${requestedMode}" (availableModes=[${availList}], skipPermissionsFlag=${HAS_SKIP_PERMISSIONS_FLAG})`;
      shimDiag(errMsg);
      emitEvent({
        t: "set-mode-result",
        sessionId,
        mode: requestedMode,
        ok: false,
        reason: "unsupported-mode",
        error: { code: null, message: errMsg },
      });
      return;
    }
    const modeId = resolved.modeId;
    const effectiveMode =
      inFlightSetModeId !== null
        ? (ownRequests.get(inFlightSetModeId)?.mode ?? currentModeId)
        : currentModeId;
    if (modeId === effectiveMode) {
      return;
    }
    const id = ++shimId;
    const targetSessionId = sessionId;
    ownRequests.set(id, {
      method: "session/set_mode",
      sessionId: targetSessionId,
      mode: modeId,
      timedOut: false,
    });
    inFlightSetModeId = id;
    clearModeAckTimer();
    modeAckTimer = setTimeout(() => {
      modeAckTimer = null;
      if (inFlightSetModeId !== id) return;
      inFlightSetModeId = null;
      const meta = ownRequests.get(id);
      if (meta) meta.timedOut = true;
      const errMsg = `session/set_mode(${modeId}) timed out after ${SET_MODE_ACK_TIMEOUT_MS}ms`;
      shimDiag(errMsg);
      emitEvent({
        t: "set-mode-result",
        sessionId: targetSessionId,
        mode: modeId,
        ok: false,
        reason: "timeout",
        error: { code: null, message: errMsg },
      });
      flushHeldPrompts();
    }, SET_MODE_ACK_TIMEOUT_MS);
    modeAckTimer.unref?.();
    writeChild(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "session/set_mode",
        params: { sessionId: targetSessionId, modeId },
      }),
    );
  }

  function maybeApplyInitialMode(newSessionId, result) {
    if (typeof newSessionId !== "string" || newSessionId.length === 0) return;
    sessionId = newSessionId;
    updateModeCatalogFromResult(result);
    if (inFlightSetModeId !== null) {
      inFlightSetModeId = null;
      clearModeAckTimer();
    }
    if (desiredMode !== null && desiredMode.length > 0) {
      sendSetMode(desiredMode);
    }
    if (inFlightSetModeId === null) {
      flushHeldPrompts();
    }
  }

  // --- control file: appended lines drive live session/set_mode -------------
  // The whole file is re-read on every watch tick and skipped by line count;
  // it stays a handful of lines for the life of a session.
  let controlSeenLines = 0;
  function drainControlFile() {
    if (!CONTROL_FILE) return;
    let text;
    try {
      text = readFileSync(CONTROL_FILE, "utf8");
    } catch {
      return;
    }
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length <= controlSeenLines) return;
    for (const line of lines.slice(controlSeenLines)) {
      try {
        const cmd = JSON.parse(line);
        if (cmd && cmd.cmd === "set_mode" && typeof cmd.mode === "string") {
          desiredMode = cmd.mode.length > 0 ? cmd.mode : null;
          if (sessionId !== null && desiredMode !== null) {
            sendSetMode(desiredMode);
          }
        }
      } catch {}
    }
    controlSeenLines = lines.length;
  }
  let controlWatcher = null;
  if (CONTROL_FILE) {
    try {
      // fs.watch throws ENOENT synchronously on a missing file and the catch
      // would swallow it — the file must exist before the watch registers.
      if (!existsSync(CONTROL_FILE)) appendFileSync(CONTROL_FILE, "");
      controlWatcher = watch(CONTROL_FILE, () => {
        try { drainControlFile(); } catch {}
      });
    } catch {}
  }

  // --- stdin → child ---------------------------------------------------------

  function dispatchClientMessage(line, msg) {
    if (msg && msg.method !== undefined && msg.id !== undefined) {
      if (msg.method === "session/prompt" && admission.mode === "pool") {
        waitTestPause("AGY_SHIM_TEST_PAUSE_PROMPT_FILE", "AGY_SHIM_TEST_PROMPT_READY_FILE");
        let promptOutcome;
        try {
          promptOutcome = withShimLock(admission.canonicalDir, (db) => {
            ensureShimInstancesTable(db);
            const row = db
              .prepare("SELECT active_seq FROM shim_instances WHERE session_key = ?")
              .get(admission.sessionKey);
            const seqOk = row !== undefined && Number(row.active_seq) === instanceSeq;
            const admitted =
              seqOk &&
              !shuttingDown &&
              !child.stdin.destroyed &&
              !child.stdin.writableEnded &&
              checkPoolAdmission(
                admission.canonicalDir,
                admission.label,
                admission.enabledEpoch,
                admission.install,
              );
            if (!admitted) {
              return { allowed: false };
            }
            pendingClientRequests.set(msg.id, {
              method: msg.method,
              sessionId: msg.params?.sessionId ?? null,
            });
            if (suppressReplay && boundaryArmed) {
              suppressReplay = false;
              emitEvent({ t: "replay-abort", dropped: droppedReplay, reason: "reprompt" });
            }
            promptTailNorm = promptTextTail(msg.params);
            boundaryArmed = true;
            echoBuf = "";
            promptToolCalls.set(msg.id, 0);
            activePromptId = msg.id;
            userEchoSeen = false;
            shortTailMode = promptTailNorm === null || promptTailNorm.length < 16;
            replayDeadline = Date.now() + REPLAY_DEADLINE_MS;
            if (suppressReplay) armReplayFallback();
            writeChild(line);
            emitEvent({ t: "prompt-dispatched", requestId: msg.id });
            return { allowed: true };
          });
        } catch {
          try {
            process.stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: {
                  code: -32000,
                  data: { code: "AGY_SHIM_ADMISSION_ERROR" },
                  message: "Antigravity account admission check failed",
                },
              })}\n`,
            );
          } catch {}
          return;
        }
        if (!promptOutcome.allowed) {
          const disabledMsg = `[AGY_SHIM_ACCOUNT_DISABLED:${admission.sessionSecret}:${instanceSeq}] Antigravity account is disabled`;
          emitEvent({
            t: "prompt-result",
            sessionId: msg.params?.sessionId ?? sessionId,
            requestId: msg.id,
            code: "AGY_ACCOUNT_DISABLED",
            sessionKey: admission.sessionKey,
            instanceSeq,
            toolCalls: 0,
            usage: null,
            error: { code: -32000, message: "Antigravity account is disabled" },
          });
          shimDiag("session/prompt denied: account disabled or epoch mismatch");
          try {
            process.stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: {
                  code: -32000,
                  data: { code: "AGY_ACCOUNT_DISABLED" },
                  message: disabledMsg,
                },
              })}\n`,
            );
          } catch {}
        }
        return;
      }
      pendingClientRequests.set(msg.id, {
        method: msg.method,
        sessionId: msg.params?.sessionId ?? null,
      });
      if (
        (DISABLE_SUBAGENTS || DISABLE_MEMORY) &&
        (msg.method === "session/new" || msg.method === "session/load") &&
        msg.params !== null &&
        typeof msg.params === "object"
      ) {
        const disabled = [];
        if (DISABLE_SUBAGENTS) disabled.push(...SUBAGENT_TOOLS_DISABLED);
        if (DISABLE_MEMORY) disabled.push(...MEMORY_TOOLS_DISABLED);
        msg.params.disableBuiltInTools = disabled;
        line = JSON.stringify(msg);
      }
      if (msg.method === "session/load" || msg.method === "session/fork") {
        suppressReplay = true;
        promptTailNorm = null;
        boundaryArmed = false;
        droppedReplay = 0;
        echoBuf = "";
        userEchoSeen = false;
      } else if (msg.method === "session/prompt") {
        // A second prompt before the boundary echo means it was missed —
        // better to leak leftover replay than to drop a live turn.
        if (suppressReplay && boundaryArmed) {
          suppressReplay = false;
          emitEvent({ t: "replay-abort", dropped: droppedReplay, reason: "reprompt" });
        }
        promptTailNorm = promptTextTail(msg.params);
        boundaryArmed = true;
        echoBuf = "";
        promptToolCalls.set(msg.id, 0);
        activePromptId = msg.id;
        userEchoSeen = false;
        // A tiny prompt ("ok", "yes") can never satisfy the content match —
        // any same word in old history would also match. Fall back to the
        // positional boundary instead of eating the live turn to deadline.
        shortTailMode = promptTailNorm === null || promptTailNorm.length < 16;
        replayDeadline = Date.now() + REPLAY_DEADLINE_MS;
        if (suppressReplay) armReplayFallback();
      } else if (msg.method === "session/new") {
        suppressReplay = false;
        clearReplayTimer();
      }
    }
    writeChild(line);
  }

  const rlIn = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rlIn.on("line", (line) => {
    drainControlFile();
    if (!acceptingClientInput) return;
    let msg = null;
    if (line.trim().length > 0) {
      try {
        msg = JSON.parse(line);
      } catch {}
    }
    if (msg && typeof msg === "object" && inFlightSetModeId !== null) {
      if (msg.method === "session/prompt") {
        heldPrompts.push({ line, msg });
        return;
      }
      if (
        msg.method === "session/cancel" &&
        heldPrompts.length > 0 &&
        (msg.params?.sessionId === undefined ||
          msg.params?.sessionId === null ||
          msg.params?.sessionId === sessionId)
      ) {
        heldPrompts.push({ line, msg });
        return;
      }
    }
    dispatchClientMessage(line, msg);
  });
  rlIn.on("close", () => shutdown("stdin-eof"));

  // --- child → stdout --------------------------------------------------------

  const rlOut = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rlOut.on("line", (line) => {
    let handled = null;
    if (line.trim().length > 0) {
      try {
        const msg = JSON.parse(line);
        if (msg && typeof msg === "object") {
          if (ownRequests.has(msg.id)) {
            const meta = ownRequests.get(msg.id);
            ownRequests.delete(msg.id);
            if (meta.method === "session/set_mode") {
              if (msg.error) {
                const code = msg.error.code ?? null;
                const message = msg.error.message ?? String(msg.error);
                if (!meta.timedOut) {
                  shimDiag(`session/set_mode(${meta.mode}) failed: ${message}`);
                  emitEvent({
                    t: "set-mode-result",
                    sessionId: meta.sessionId,
                    mode: meta.mode,
                    ok: false,
                    reason: "rpc-error",
                    error: { code, message },
                  });
                }
              } else {
                currentModeId = meta.mode;
                if (!meta.timedOut) {
                  emitEvent({
                    t: "set-mode-result",
                    sessionId: meta.sessionId,
                    mode: meta.mode,
                    ok: true,
                    error: null,
                  });
                }
              }
              if (inFlightSetModeId === msg.id) {
                inFlightSetModeId = null;
                clearModeAckTimer();
                flushHeldPrompts();
              }
            }
            return; // swallowed: shim-private request
          }
          const isResponse =
            msg.method === undefined &&
            ("result" in msg || "error" in msg) &&
            pendingClientRequests.has(msg.id);
          if (isResponse) {
            const req = pendingClientRequests.get(msg.id);
            pendingClientRequests.delete(msg.id);
            if (req.method === "session/prompt") {
              emitEvent({
                t: "prompt-result",
                sessionId: req.sessionId ?? sessionId,
                toolCalls: promptToolCalls.get(msg.id) ?? 0,
                usage: msg.result?.usage ?? null,
                error: msg.error ? { code: msg.error.code ?? null, message: msg.error.message ?? String(msg.error) } : null,
              });
              promptToolCalls.delete(msg.id);
              if (promptToolCalls.size === 0) {
                toolCallMeta.clear();
              }
              if (activePromptId === msg.id) {
                const keys = [...promptToolCalls.keys()];
                activePromptId = keys.length === 0 ? null : keys[keys.length - 1];
              }
            } else if (
              req.method === "session/new" ||
              req.method === "session/load" ||
              req.method === "session/resume"
            ) {
              if (req.method === "session/load" && msg.error && suppressReplay) {
                // A failed load starts no replay; holding the gate would eat the
                // next live turn if the bridge retries with session/new late.
                suppressReplay = false;
                clearReplayTimer();
                emitEvent({ t: "replay-abort", dropped: droppedReplay, reason: "load-error" });
              }
              if (!msg.error) {
                maybeApplyInitialMode(msg.result?.sessionId ?? req.sessionId, msg.result);
              }
            }
          } else if (msg.method === "session/update") {
            const update = msg.params?.update;
            const kind = update?.sessionUpdate;
            if (kind === "current_mode_update") {
              const nextMode =
                typeof update.currentModeId === "string" && update.currentModeId.length > 0
                  ? update.currentModeId
                  : typeof update.modeId === "string" && update.modeId.length > 0
                    ? update.modeId
                    : null;
              if (nextMode !== null) currentModeId = nextMode;
            }
            if (suppressReplay && REPLAYABLE_KINDS.has(kind)) {
              const ct = update?.content;
              const text = typeof ct?.text === "string" ? normalizeText(ct.text) : "";
              let isBoundary = false;
              if (kind === "user_message_chunk" && boundaryArmed) {
                if (shortTailMode) {
                  userEchoSeen = true;
                } else if (promptTailNorm !== null && text.length > 0) {
                  // The echo may arrive chunked; accumulate it and compare tails.
                  // The shorter side must carry 16+ real chars so a stray "yes"
                  // or "ok" in old history cannot pose as the boundary.
                  echoBuf = echoBuf.length === 0 ? text : `${echoBuf} ${text}`;
                  const shorter = echoBuf.length <= promptTailNorm.length ? echoBuf : promptTailNorm;
                  isBoundary =
                    shorter.length >= 16 &&
                    (echoBuf.endsWith(promptTailNorm) || promptTailNorm.endsWith(echoBuf));
                }
              } else if (boundaryArmed && shortTailMode && userEchoSeen) {
                // Conversation order guarantees everything after the user-echo
                // run is live: replayed items all precede the new echo.
                isBoundary = true;
              }
              if (isBoundary) {
                suppressReplay = false;
                clearReplayTimer();
                emitEvent({ t: "replay-end", dropped: droppedReplay });
              } else if (boundaryArmed && Date.now() > replayDeadline) {
                // Suppression has outlived any plausible replay: what is flowing
                // now is the live turn — stop dropping it.
                suppressReplay = false;
                clearReplayTimer();
                emitEvent({ t: "replay-abort", dropped: droppedReplay, reason: "boundary-deadline" });
              } else {
                droppedReplay += 1;
                if (boundaryArmed) armReplayFallback(); // still replaying: keep the gate shut
                return; // replayed history: swallowed, never reaches the bridge
              }
            }
            if (kind === "tool_call") {
              if (activePromptId !== null && promptToolCalls.has(activePromptId)) {
                promptToolCalls.set(activePromptId, promptToolCalls.get(activePromptId) + 1);
              }
              if (typeof update.toolCallId === "string") {
                if (toolCallMeta.size >= 512) {
                  toolCallMeta.delete(toolCallMeta.keys().next().value);
                }
                toolCallMeta.set(update.toolCallId, {
                  kind: typeof update.kind === "string" ? update.kind : null,
                  title: typeof update.title === "string" ? update.title : null,
                });
              }
            }
            if (update?.sessionUpdate === "tool_call_update" && update.status === "failed") {
              const meta =
                typeof update.toolCallId === "string"
                  ? toolCallMeta.get(update.toolCallId)
                  : undefined;
              const effKind =
                typeof update.kind === "string" ? update.kind : (meta?.kind ?? null);
              const effTitle =
                typeof update.title === "string" ? update.title : (meta?.title ?? null);
              const nonWriteKind =
                effKind !== null &&
                effKind !== "edit" &&
                effKind !== "write" &&
                effKind !== "other";
              const nonWriteTitle =
                effTitle !== null &&
                /\b(?:read_file|run_command|grep|search|bash|zsh|sh)\b/iu.test(effTitle);
              if (!nonWriteKind && !nonWriteTitle) {
                const texts = [];
                if (typeof update.title === "string") texts.push(update.title);
                for (const c of update.content ?? []) {
                  if (c?.type === "content" && typeof c?.content?.text === "string") {
                    texts.push(c.content.text);
                  }
                }
                if (typeof update.rawOutput === "string") texts.push(update.rawOutput);
                const refusalRe = /is not a valid artifact path;\s*artifacts must be in\b/u;
                for (const t of texts) {
                  const m = refusalRe.exec(t);
                  if (m !== null) {
                    const start = Math.max(0, m.index - 500);
                    emitEvent({
                      t: "tool-refusal",
                      sessionId: msg.params?.sessionId ?? sessionId,
                      text: t.slice(start, start + 2000),
                    });
                    break;
                  }
                }
              }
            }
          }
        }
      } catch {
        // Unparseable lines are relayed as-is; JSON-RPC peers ignore junk.
      }
    }
    // The event (if any) is already on disk: the wrapper reads it before this
    // line can produce the corresponding boundary traffic.
    process.stdout.write(`${line}\n`);
  });

  child.stdin.on("error", () => { acceptingClientInput = false; });
  child.stdout.on("error", () => {});
  process.stdin.on("error", () => {});
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") shutdown("epipe");
  });

  child.on("error", (err) => {
    acceptingClientInput = false;
    spawnErrorMessage = `failed to spawn ${REAL_BIN}: ${err.message}`;
    shimDiag(spawnErrorMessage);
  });
  child.on("exit", (code, signal) => {
    // Node has reaped the child by the time this event fires. This flag — not
    // the later close of stdio pipes — is the PID-reuse boundary (spec §12.8).
    treeTracker.markChildReaped();
    if (childCloseExitCode === null) {
      childCloseExitCode = code ?? (signal ? 128 : 1);
    }
    // Do not shut down synchronously: close may still be draining the child's
    // stderr. Wait for close for a short referenced window; if a detached
    // grandchild holds the pipes open, the window bounds the hang.
    if (!shuttingDown && closeWaitTimer === null) {
      closeWaitTimer = setTimeout(() => {
        closeWaitTimer = null;
        shutdown("child-close");
      }, SHUTDOWN_CLOSE_WAIT_MS);
    }
  });
  child.on("close", (code, signal) => {
    if (childCloseExitCode === null) {
      childCloseExitCode = code ?? (signal ? 128 : 1);
    }
    if (closeWaitTimer !== null) {
      clearTimeout(closeWaitTimer);
      closeWaitTimer = null;
    }
    shutdown("child-close");
  });

  // --- lifecycle: die with the owner (spec §12.1–12.2, §12.8) ----------------
  // Every trigger below means the bridge side is gone or ordered us down. The
  // shutdown ladder is deliberately referenced (no unref): an empty event loop
  // must never let the process exit 0 before the SIGKILL/control pass has run.
  const SHUTDOWN_STDIN_GRACE_MS = 100;
  const SHUTDOWN_TERM_GRACE_MS = 400;
  const SHUTDOWN_CHILD_CLOSE_TERM_GRACE_MS = 150;
  const SHUTDOWN_KILL_CONTROL_MS = 100;
  const SHUTDOWN_CLOSE_WAIT_MS = 300;
  const SHUTDOWN_DEADLINE_MS = 1_500;
  let shuttingDown = false;
  let shutdownFinished = false;
  let childCloseExitCode = null;
  let closeWaitTimer = null;
  let activeShutdownReason = null;

  function finishShutdown(code) {
    if (shutdownFinished) return;
    shutdownFinished = true;
    // The control file is private to this shim (including ctl-models.ndjson of
    // the maintenance shim). The shared data dir itself is never removed here.
    if (CONTROL_FILE) {
      try {
        unlinkSync(CONTROL_FILE);
      } catch {}
    }
    cleanupPrivateTmpDir();
    // Orderly lifecycle exits produce hundreds of stderr files a day — delete
    // this shim's own file only at the end, after private-dir validation had a
    // chance to write its diagnostic. stderrFileGone goes first so a late child
    // chunk cannot recreate the file through appendFileSync.
    if (
      STDERR_FILE !== null &&
      (activeShutdownReason === "stdin-eof" || activeShutdownReason?.startsWith("sig-"))
    ) {
      stderrFileGone = true;
      try {
        unlinkSync(STDERR_FILE);
      } catch {}
    }
    // Queue the callback behind the final reply. A stalled reader gets only
    // the time remaining on the shutdown deadline.
    if (
      process.stdout.destroyed ||
      process.stdout.writableEnded ||
      process.stdout.writableLength === 0
    ) {
      process.exit(code);
    }
    process.stdout.write("", () => process.exit(code));
  }

  function shutdown(reason) {
    if (shuttingDown) return;
    const deadline = performance.now() + SHUTDOWN_DEADLINE_MS;
    shuttingDown = true;
    activeShutdownReason = reason;
    acceptingClientInput = false;
    if (closeWaitTimer !== null) {
      clearTimeout(closeWaitTimer);
      closeWaitTimer = null;
    }
    try {
      rlIn.close();
    } catch {}
    if (controlWatcher !== null) {
      try {
        controlWatcher.close();
      } catch {}
      controlWatcher = null;
    }
    clearReplayTimer();
    clearModeAckTimer();
    inFlightSetModeId = null;
    heldPrompts.length = 0;
    clearInterval(ppidWatch);
    clearInterval(treeSnapshotTimer);

    emitEvent({
      t: "shim-shutdown",
      reason,
      exit: reason === "child-close" ? childCloseExitCode : null,
      sessionId,
      spawnError: spawnErrorMessage,
      stderr: stderrTail.trim() !== "" ? stderrTail.slice(-1500) : null,
    });

    const exitCode = reason === "child-close" ? (childCloseExitCode ?? 1) : 0;
    // First snapshot update happens before the first signal; later updates catch
    // descendants born between the ladder steps, including below reparented
    // members. Dead or PID-reused entries are dropped fail-closed inside.
    treeTracker.updateSnapshot();
    try {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch {}

    const termDelay = reason === "stdin-eof" ? SHUTDOWN_STDIN_GRACE_MS : 0;
    const killAfterTerm =
      reason === "child-close" ? SHUTDOWN_CHILD_CLOSE_TERM_GRACE_MS : SHUTDOWN_TERM_GRACE_MS;
    const killAt = termDelay + killAfterTerm;
    const finishAt = killAt + SHUTDOWN_KILL_CONTROL_MS;
    const sendTerm = () => {
      treeTracker.updateSnapshot();
      treeTracker.signalTree("SIGTERM");
    };
    if (termDelay === 0) {
      sendTerm();
    } else {
      setTimeout(sendTerm, termDelay);
    }
    setTimeout(() => {
      treeTracker.updateSnapshot();
      treeTracker.signalTree("SIGKILL");
    }, killAt);
    setTimeout(() => {
      treeTracker.updateSnapshot();
      treeTracker.signalTree("SIGKILL");
      finishShutdown(exitCode);
    }, finishAt);
    // The control pass may already have cleaned up and be waiting on stdout.
    // Enforce the same deadline even when finishShutdown is a no-op.
    setTimeout(() => {
      treeTracker.updateSnapshot();
      treeTracker.signalTree("SIGKILL");
      finishShutdown(exitCode);
      process.exit(exitCode);
    }, Math.max(0, deadline - performance.now()));
  }

  // Parent-death watchdog: a reparented ppid means the bridge worker is gone.
  const ownerPpid = process.ppid;
  const ppidWatch = setInterval(() => {
    if (process.ppid !== ownerPpid) {
      clearInterval(ppidWatch);
      shutdown("parent-death");
    }
  }, 50);
  ppidWatch.unref?.();

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => shutdown(`sig-${signal.toLowerCase()}`));
  }

}

function isDirectRun() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(argv1) === realpathSync(modulePath);
  } catch {
    return resolve(argv1) === resolve(modulePath);
  }
}

if (isDirectRun()) {
  main();
}
