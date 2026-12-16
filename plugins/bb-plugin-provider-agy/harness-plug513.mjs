/**
 * Acceptance harness for PLUG-513 (spec docs/specs/provider-agy-acp.md r31
 * §7, §8, §11 п.11; docs/specs/acceptance/PLUG-513.md P1..P5).
 *
 * Covers:
 *  - P1: permission mode mapping + catalog resolution (modern, skip-flag no-op,
 *        unsupported-mode diagnostics, legacy auto_edit/yolo fallback + live ctl)
 *  - P2: rewriteOptions syncs launchEnv/launchSpec.env.AGY_SHIM_SET_MODE + reconcile
 *  - P3: session/load reapply from req.sessionId (including repeat loads),
 *        load error skips set_mode, skip when currentModeId matches target
 *  - P4: prompt waits for set_mode ACK (session/new, session/load, live ctl, cancel
 *        ordering), 1500ms timeout releases prompt & swallows late reply, RPC error
 *        logged to events.ndjson + shimDiag + acp-wrapper.log, shutdown clears timer
 *  - P5: fake-agy-acp default catalog (default/accept-edits/plan) rejects unknown modes,
 *        AGY_FAKE_LEGACY_MODES=1 advertises legacy catalog (default/auto_edit/yolo/plan)
 *
 * Usage: node harness-plug513.mjs
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";
import { resolveModeForCatalog } from "./src/acp-shim.mjs";

installTeardown();

const here = dirname(fileURLToPath(import.meta.url));
const shimScript = join(here, "src", "acp-shim.mjs");
const fakeScript = join(here, "fake-agy-acp.mjs");
const hostUrl = new URL("./dist/host.js", import.meta.url).href;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);
const check = (name, ok, detail = "") => {
  checks.push([name, ok, detail]);
  say(`${ok ? "pass" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
};

async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (pred()) return true;
    if (Date.now() > deadline) {
      say(`!!! timeout: ${label}`);
      return false;
    }
    await sleep(25);
  }
}

function readNdjson(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return {};
      }
    });
}

function makeFakeBin(dir) {
  const bin = join(dir, "fake-agy-bin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function spawnJsonRpc(cmd, args, env) {
  const effectiveEnv =
    args?.[0] === shimScript && env?.AGY_SHIM_ADMISSION_MODE === undefined
      ? { AGY_SHIM_ADMISSION_MODE: "direct", ...env }
      : env;
  const proc = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: effectiveEnv,
  });
  const received = [];
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim().length === 0) return;
    try {
      received.push(JSON.parse(line));
    } catch {
      received.push({ __nonJson: line });
    }
  });
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  proc.on("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  const replies = (id) =>
    received.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  const close = async () => {
    try {
      proc.stdin.end();
    } catch {}
    const ok = await waitFor(() => exited, 3000, "process exit");
    if (!ok) {
      try {
        proc.kill("SIGTERM");
      } catch {}
      await waitFor(() => exited, 2000, "process term exit");
    }
    rl.close();
  };
  return {
    proc,
    received,
    get stderr() {
      return stderr;
    },
    get exited() {
      return exited;
    },
    get exitCode() {
      return exitCode;
    },
    get exitSignal() {
      return exitSignal;
    },
    send,
    replies,
    close,
  };
}

// ===========================================================================
// P5: fake-agy-acp.mjs catalog & validation
// ===========================================================================

// 1) fake/default-catalog-rejects-unknown-mode
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-fake-mod-"));
  const p = spawnJsonRpc(process.execPath, [fakeScript, "acp"], {
    ...process.env,
    AGY_FAKE_LEGACY_MODES: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "fake init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "fake session/new");
  const r2 = p.replies(2)[0].result;
  const availIds = (r2?.modes?.availableModes ?? []).map((m) => m.id);
  const modeOpt = (r2?.configOptions ?? []).find((c) => c.id === "mode");
  const optVals = (modeOpt?.options ?? []).map((o) => o.value);
  const sid = r2?.sessionId;

  p.send({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId: sid, modeId: "yolo" } });
  p.send({ jsonrpc: "2.0", id: 4, method: "session/set_mode", params: { sessionId: sid, modeId: "auto_edit" } });
  p.send({ jsonrpc: "2.0", id: 5, method: "session/set_mode", params: { sessionId: sid, modeId: "bogus" } });
  p.send({ jsonrpc: "2.0", id: 6, method: "session/set_mode", params: { sessionId: sid, modeId: "accept-edits" } });
  await waitFor(() => p.replies(6).length === 1, 5000, "fake set_mode replies");
  p.send({ jsonrpc: "2.0", id: 7, method: "session/load", params: { sessionId: sid, cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(7).length === 1, 5000, "fake session/load");
  const r7 = p.replies(7)[0].result;
  const r7ModeOpt = (r7?.configOptions ?? []).find((c) => c.id === "mode");

  const ok =
    JSON.stringify(availIds) === JSON.stringify(["default", "accept-edits", "plan"]) &&
    r2?.modes?.currentModeId === "default" &&
    JSON.stringify(optVals) === JSON.stringify(["default", "accept-edits", "plan"]) &&
    modeOpt?.currentValue === "default" &&
    p.replies(3)[0]?.error?.code === -32000 &&
    /Unknown mode/u.test(p.replies(3)[0]?.error?.message ?? "") &&
    p.replies(4)[0]?.error?.code === -32000 &&
    /Unknown mode/u.test(p.replies(4)[0]?.error?.message ?? "") &&
    p.replies(5)[0]?.error?.code === -32000 &&
    /Unknown mode/u.test(p.replies(5)[0]?.error?.message ?? "") &&
    p.replies(6)[0]?.error === undefined &&
    r7?.sessionId === undefined &&
    r7?.modes?.currentModeId === "accept-edits" &&
    r7ModeOpt?.currentValue === "accept-edits";
  check(
    "fake/default-catalog-rejects-unknown-mode",
    ok,
    `avail=${JSON.stringify(availIds)} opt=${JSON.stringify(optVals)} r3=${p.replies(3)[0]?.error?.message} r4=${p.replies(4)[0]?.error?.message} r7cur=${r7?.modes?.currentModeId}`,
  );
  await p.close();
}

// 2) fake/legacy-env-advertises-legacy-catalog
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-fake-leg-"));
  const p = spawnJsonRpc(process.execPath, [fakeScript, "acp"], {
    ...process.env,
    AGY_FAKE_LEGACY_MODES: "1",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "legacy init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "legacy new");
  const r2 = p.replies(2)[0].result;
  const availIds = (r2?.modes?.availableModes ?? []).map((m) => m.id);
  const modeOpt = (r2?.configOptions ?? []).find((c) => c.id === "mode");
  const optVals = (modeOpt?.options ?? []).map((o) => o.value);
  const sid = r2?.sessionId;

  p.send({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId: sid, modeId: "auto_edit" } });
  p.send({ jsonrpc: "2.0", id: 4, method: "session/set_mode", params: { sessionId: sid, modeId: "yolo" } });
  p.send({ jsonrpc: "2.0", id: 5, method: "session/set_mode", params: { sessionId: sid, modeId: "accept-edits" } });
  await waitFor(() => p.replies(5).length === 1, 5000, "legacy set_mode");

  const ok =
    JSON.stringify(availIds) === JSON.stringify(["default", "auto_edit", "yolo", "plan"]) &&
    JSON.stringify(optVals) === JSON.stringify(["default", "auto_edit", "yolo", "plan"]) &&
    p.replies(3)[0]?.error === undefined &&
    p.replies(4)[0]?.error === undefined &&
    p.replies(5)[0]?.error?.code === -32000 &&
    /Unknown mode/u.test(p.replies(5)[0]?.error?.message ?? "");
  check(
    "fake/legacy-env-advertises-legacy-catalog",
    ok,
    `avail=${JSON.stringify(availIds)} r5=${p.replies(5)[0]?.error?.message}`,
  );
  await p.close();
}

// ===========================================================================
// P3 & P4 (direct acp-shim.mjs scenarios)
// ===========================================================================

// 3) modes/load-reapplies-from-req-session-id (fresh load + repeat load in same shim)
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-load-"));
  const bin = makeFakeBin(dir);
  const eventsFile = join(dir, "events.ndjson");
  const transcript = join(dir, "transcript.ndjson");
  const ctlFile = join(dir, "control.json");
  writeFileSync(eventsFile, "");
  writeFileSync(ctlFile, JSON.stringify({ resetModeOnLoad: true }));

  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: eventsFile,
    AGY_SHIM_THREAD_ID: "t-load",
    AGY_SHIM_NONCE: "n-load",
    AGY_SHIM_SET_MODE: "accept-edits",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: ctlFile,
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "load init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "fake-loaded-1", cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "load 1");
  await waitFor(
    () => readNdjson(eventsFile).filter((e) => e.t === "set-mode-result").length >= 1,
    5000,
    "load 1 set-mode-result",
  );

  // Second session/load in the SAME shim with resetModeOnLoad=true must reapply (no one-shot latch)
  p.send({ jsonrpc: "2.0", id: 3, method: "session/load", params: { sessionId: "fake-loaded-1", cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(3).length === 1, 5000, "load 2");
  await waitFor(
    () => readNdjson(eventsFile).filter((e) => e.t === "set-mode-result").length >= 2,
    5000,
    "load 2 set-mode-result",
  );

  const tx = readNdjson(transcript);
  const setModes = tx.filter((l) => l.method === "session/set_mode");
  const evs = readNdjson(eventsFile).filter((e) => e.t === "set-mode-result");
  const ok =
    p.replies(2)[0]?.result?.sessionId === undefined &&
    setModes.length === 2 &&
    setModes.every((m) => m.params?.sessionId === "fake-loaded-1" && m.params?.modeId === "accept-edits") &&
    evs.length === 2 &&
    evs.every((e) => e.ok === true && e.mode === "accept-edits" && e.sessionId === "fake-loaded-1");
  check(
    "modes/load-reapplies-from-req-session-id",
    ok,
    `setModes=${setModes.length} evs=${JSON.stringify(evs.map((e) => ({ mode: e.mode, ok: e.ok, sid: e.sessionId })))}`,
  );
  await p.close();
}

// 4) modes/load-error-skips-set-mode
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-loaderr-"));
  const bin = makeFakeBin(dir);
  const eventsFile = join(dir, "events.ndjson");
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(eventsFile, "");

  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: eventsFile,
    AGY_SHIM_THREAD_ID: "t-loaderr",
    AGY_SHIM_NONCE: "n-loaderr",
    AGY_SHIM_SET_MODE: "accept-edits",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "loaderr init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "nonexistent-session", cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "loaderr reply");
  await sleep(250);

  const tx = readNdjson(transcript);
  const setModes = tx.filter((l) => l.method === "session/set_mode");
  const evs = readNdjson(eventsFile).filter((e) => e.t === "set-mode-result");
  const ok =
    p.replies(2)[0]?.error !== undefined &&
    setModes.length === 0 &&
    evs.length === 0;
  check(
    "modes/load-error-skips-set-mode",
    ok,
    `err=${p.replies(2)[0]?.error?.message} setModes=${setModes.length} evs=${evs.length}`,
  );
  await p.close();
}

// 5) modes/skip-when-current-matches
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-skipmatch-"));
  const bin = makeFakeBin(dir);
  const eventsFile = join(dir, "events.ndjson");
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(eventsFile, "");

  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: eventsFile,
    AGY_SHIM_THREAD_ID: "t-skipmatch",
    AGY_SHIM_NONCE: "n-skipmatch",
    AGY_SHIM_SET_MODE: "accept-edits",
    AGY_FAKE_INITIAL_MODE: "accept-edits",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "skipmatch init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "skipmatch new");
  const sid = p.replies(2)[0].result.sessionId;
  p.send({ jsonrpc: "2.0", id: 3, method: "session/load", params: { sessionId: sid, cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(3).length === 1, 5000, "skipmatch load");
  await sleep(250);

  const tx = readNdjson(transcript);
  const setModes = tx.filter((l) => l.method === "session/set_mode");
  const ok = setModes.length === 0;
  check("modes/skip-when-current-matches", ok, `setModes=${setModes.length}`);
  await p.close();
}

// 6) modes/prompt-waits-for-set-mode-ack (session/new, session/load, live ctl + cancel ordering)
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-ack-"));
  const bin = makeFakeBin(dir);
  const eventsFile = join(dir, "events.ndjson");
  const ctlFile = join(dir, "ctl.ndjson");
  const fakeCtl = join(dir, "fake-ctl.json");
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(eventsFile, "");
  writeFileSync(ctlFile, "");
  writeFileSync(fakeCtl, JSON.stringify({ setModeDelayMs: 260, resetModeOnLoad: true }));

  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: eventsFile,
    AGY_SHIM_CONTROL: ctlFile,
    AGY_SHIM_THREAD_ID: "t-ack",
    AGY_SHIM_NONCE: "n-ack",
    AGY_SHIM_SET_MODE: "accept-edits",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "ack init");

  // (a) session/new + immediate session/prompt
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "ack new");
  const sid = p.replies(2)[0].result.sessionId;
  p.send({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "first turn after new" }] },
  });
  await waitFor(() => p.replies(3).length === 1, 10000, "ack prompt 1");
  const tx1 = readNdjson(transcript);
  const done1 = tx1.findIndex((l) => l.__setModeDone === true && l.modeId === "accept-edits" && l.ok === true);
  const prompt1 = tx1.findIndex((l) => l.method === "session/prompt" && l.id === 3);

  // (b) session/load (resetModeOnLoad=true) + immediate session/prompt
  const mark2 = tx1.length;
  p.send({ jsonrpc: "2.0", id: 4, method: "session/load", params: { sessionId: sid, cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(4).length === 1, 5000, "ack load");
  p.send({
    jsonrpc: "2.0",
    id: 5,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "second turn after load" }] },
  });
  await waitFor(() => p.replies(5).length === 1, 10000, "ack prompt 2");
  const tx2 = readNdjson(transcript).slice(mark2);
  const done2 = tx2.findIndex((l) => l.__setModeDone === true && l.modeId === "accept-edits" && l.ok === true);
  const prompt2 = tx2.findIndex((l) => l.method === "session/prompt" && l.id === 5);

  // (c) live controlFile set_mode("plan") + immediate session/prompt + session/cancel
  const mark3 = readNdjson(transcript).length;
  appendFileSync(ctlFile, `${JSON.stringify({ cmd: "set_mode", mode: "plan" })}\n`);
  p.send({
    jsonrpc: "2.0",
    id: 6,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "third turn after live ctl" }] },
  });
  p.send({
    jsonrpc: "2.0",
    id: 7,
    method: "session/cancel",
    params: { sessionId: sid },
  });
  await waitFor(() => p.replies(6).length === 1 && p.replies(7).length === 1, 10000, "ack prompt 3 + cancel");
  const tx3 = readNdjson(transcript).slice(mark3);
  const done3 = tx3.findIndex((l) => l.__setModeDone === true && l.modeId === "plan" && l.ok === true);
  const prompt3 = tx3.findIndex((l) => l.method === "session/prompt" && l.id === 6);
  const cancel3 = tx3.findIndex((l) => l.method === "session/cancel" && l.id === 7);

  const leakedOwn = p.received.some((m) => typeof m.id === "number" && m.id >= 1_000_000_000);
  const ok =
    done1 >= 0 &&
    prompt1 > done1 &&
    done2 >= 0 &&
    prompt2 > done2 &&
    done3 >= 0 &&
    prompt3 > done3 &&
    cancel3 > prompt3 &&
    !leakedOwn;
  check(
    "modes/prompt-waits-for-set-mode-ack",
    ok,
    `new(${done1}<${prompt1}) load(${done2}<${prompt2}) ctl(${done3}<${prompt3}<${cancel3}) leaked=${leakedOwn}`,
  );
  await p.close();
}

// 7) modes/set-mode-ack-timeout-releases-prompt (timeout 1500ms + late reply does not leak)
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-timeout-"));
  const bin = makeFakeBin(dir);
  const eventsFile = join(dir, "events.ndjson");
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(eventsFile, "");

  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: eventsFile,
    AGY_SHIM_THREAD_ID: "t-timeout",
    AGY_SHIM_NONCE: "n-timeout",
    AGY_SHIM_SET_MODE: "accept-edits",
    AGY_FAKE_SET_MODE_DELAY_MS: "2100",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "timeout init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "timeout new");
  const sid = p.replies(2)[0].result.sessionId;
  const t0 = Date.now();
  p.send({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "prompt after hanging set_mode" }] },
  });
  await waitFor(() => p.replies(3).length === 1, 5000, "timeout prompt released");
  const elapsed = Date.now() - t0;

  // Wait past the 2100ms late reply from fake-agy-acp to prove it never leaks to stdout
  await waitFor(
    () => readNdjson(transcript).some((l) => l.__setModeDone === true),
    3000,
    "late set_mode reply written",
  );
  await sleep(150);

  const evs = readNdjson(eventsFile).filter((e) => e.t === "set-mode-result");
  const timeoutEv = evs.find((e) => e.ok === false && e.reason === "timeout");
  const leakedOwn = p.received.some((m) => typeof m.id === "number" && m.id >= 1_000_000_000);
  const ok =
    elapsed >= 1350 &&
    elapsed < 2050 &&
    timeoutEv !== undefined &&
    timeoutEv.mode === "accept-edits" &&
    p.stderr.includes("timed out") &&
    !leakedOwn;
  check(
    "modes/set-mode-ack-timeout-releases-prompt",
    ok,
    `elapsed=${elapsed}ms timeoutEv=${JSON.stringify(timeoutEv)} leaked=${leakedOwn}`,
  );
  await p.close();
}

// 8) modes/shutdown-clears-ack-timer
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-shutdown-"));
  const bin = makeFakeBin(dir);
  const eventsFile = join(dir, "events.ndjson");
  writeFileSync(eventsFile, "");

  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: eventsFile,
    AGY_SHIM_THREAD_ID: "t-shutdown",
    AGY_SHIM_NONCE: "n-shutdown",
    AGY_SHIM_SET_MODE: "accept-edits",
    AGY_FAKE_SET_MODE_HANG: "1",
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "shutdown init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "shutdown new");
  const sid = p.replies(2)[0].result.sessionId;
  // Send prompt so heldPrompts is non-empty and modeAckTimer (1500ms) is active
  p.send({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "held during shutdown" }] },
  });
  await sleep(60);
  const t0 = Date.now();
  p.proc.stdin.end();
  const exited = await waitFor(() => p.exited, 2500, "shutdown exit");
  const elapsed = Date.now() - t0;
  const evs = readNdjson(eventsFile);
  const hasTimeoutEv = evs.some((e) => e.t === "set-mode-result" && e.reason === "timeout");
  const hasShutdownEv = evs.some((e) => e.t === "shim-shutdown" && e.reason === "stdin-eof");
  const ok = exited && p.exitCode === 0 && elapsed < 1400 && !hasTimeoutEv && hasShutdownEv;
  check(
    "modes/shutdown-clears-ack-timer",
    ok,
    `exited=${exited} code=${p.exitCode} elapsed=${elapsed}ms timeoutEv=${hasTimeoutEv} shutdownEv=${hasShutdownEv}`,
  );
  await p.close();
}

// ===========================================================================
// Helper: full wrapper harness driver (dist/host.js + fake-agy-acp.mjs)
// ===========================================================================

async function createWrapperEnv(tag, extraEnv = {}) {
  const root = trackedMkdtemp(join(tmpdir(), `agy-plug513-${tag}-`));
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  const bin = makeFakeBin(root);
  const cli = join(root, "accounts", "a1", ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
  const transcript = join(root, "transcript.ndjson");
  const fakeControl = join(root, "fake-control.json");
  writeFileSync(fakeControl, "{}\n");

  const savedEnv = {};
  const envPatch = {
    AGY_PATH: bin,
    AGY_CLIPROXY: "0",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_RECORD_ENV: "AGY_SHIM_SET_MODE,AGY_SHIM_ADMISSION_MODE,AGY_SHIM_SESSION_SECRET,AGY_SHIM_REAL_BIN,AGY_SHIM_EVENTS,AGY_SHIM_CONTROL,AGY_SHIM_THREAD_ID,AGY_SHIM_NONCE,AGY_SHIM_ADMISSION_DATA_DIR,AGY_SHIM_ADMISSION_LABEL,AGY_SHIM_ADMISSION_ENABLED_EPOCH,AGY_SHIM_ADMISSION_INSTALL",
    AGY_FAKE_CONTROL: fakeControl,
    AGY_FAKE_LEGACY_MODES: "0",
    AGY_FAKE_OMIT_MODES: "0",
    AGY_FAKE_SET_MODE_ERROR: "",
    AGY_FAKE_SET_MODE_DELAY_MS: "",
    AGY_FAKE_SET_MODE_HANG: "0",
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(envPatch)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const messages = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  let tail = "";
  process.stdout.write = (chunk) => {
    tail += typeof chunk === "string" ? chunk : chunk.toString();
    for (;;) {
      const nl = tail.indexOf("\n");
      if (nl === -1) break;
      const line = tail.slice(0, nl);
      tail = tail.slice(nl + 1);
      if (line.trim().length === 0) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {
        messages.push({ __nonJson: line });
      }
    }
    return true;
  };

  const { experimental_providerBridge: bridge } = await import(
    `${hostUrl}?plug513=${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  bridge.start?.({ pluginId: "provider-agy", dataDir: root, tempDir: root });

  const send = (m) => bridge.handleLine(JSON.stringify(m));
  send({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: 2, client: { name: "harness-plug513", version: "1" }, grammarVersions: [2, 3] },
  });

  let creqN = 0;
  const creq = () =>
    `creq_${"aaaaaaaaaa".slice(0, 9)}${"abcdefghjkmnpqrstuvwxyz"[creqN++ % 24]}`;
  const replies = (id) =>
    messages.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  const deltas = (tid) =>
    messages
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params.deltas);
  const boundaries = (tid) => deltas(tid).filter((d) => d.kind === "turn.boundary");
  const setFakeControl = (obj) => {
    const cur = JSON.parse(readFileSync(fakeControl, "utf8"));
    Object.assign(cur, obj);
    writeFileSync(fakeControl, JSON.stringify(cur));
  };
  const events = () => readNdjson(join(root, "acp-shim", "events.ndjson"));
  const logText = () =>
    existsSync(join(root, "acp-wrapper.log"))
      ? readFileSync(join(root, "acp-wrapper.log"), "utf8")
      : "";
  const tx = () => readNdjson(transcript);

  const activeThreads = new Map(); // threadId -> providerThreadId
  const trackThread = (tid, ptid) => {
    if (typeof ptid === "string" && ptid.length > 0) activeThreads.set(tid, ptid);
  };
  let stopId = 9000;
  const cleanup = async () => {
    for (const [tid, ptid] of activeThreads.entries()) {
      const sid = ++stopId;
      send({
        jsonrpc: "2.0",
        id: sid,
        method: "thread/stop",
        params: { threadId: tid, providerThreadId: ptid, intent: "release", activeTurnId: null },
      });
      await waitFor(() => replies(sid).length === 1, 3000, `stop ${tid}`);
    }
    process.stdout.write = originalWrite;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  return {
    root,
    workspace,
    send,
    creq,
    replies,
    boundaries,
    setFakeControl,
    events,
    logText,
    tx,
    trackThread,
    cleanup,
  };
}

// ===========================================================================
// P1, P2, P4(RPC error): full wrapper + shim + fake-agy-acp scenarios
// ===========================================================================

// 9) modes/modern-accept-edits (accept-edits, workspace-write, plan, default)
{
  const w = await createWrapperEnv("modern-ae");
  const baseOpts = {
    model: "fake-model",
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
  };
  w.send({
    jsonrpc: "2.0",
    id: 10,
    method: "thread/start",
    params: { threadId: "t-ae", cwd: w.workspace, options: baseOpts, instructionMode: "append" },
  });
  await waitFor(() => w.replies(10).length === 1, 15000, "t-ae start");
  const ptidAe = w.replies(10)[0].result.providerThreadId;
  w.trackThread("t-ae", ptidAe);
  w.send({
    jsonrpc: "2.0",
    id: 11,
    method: "turn/start",
    params: {
      threadId: "t-ae",
      providerThreadId: ptidAe,
      input: [{ type: "text", text: "hello accept-edits", mentions: [] }],
      clientRequestId: w.creq(),
      options: baseOpts,
    },
  });
  await waitFor(() => w.boundaries("t-ae").length >= 1, 15000, "t-ae turn");

  // workspace-write -> accept-edits, plan -> plan, default -> default
  w.send({
    jsonrpc: "2.0",
    id: 12,
    method: "thread/start",
    params: {
      threadId: "t-ww",
      cwd: w.workspace,
      options: { ...baseOpts, permissionMode: "workspace-write" },
      instructionMode: "append",
    },
  });
  await waitFor(() => w.replies(12).length === 1, 15000, "t-ww start");
  w.trackThread("t-ww", w.replies(12)[0].result?.providerThreadId);
  w.send({
    jsonrpc: "2.0",
    id: 13,
    method: "thread/start",
    params: {
      threadId: "t-plan",
      cwd: w.workspace,
      options: { ...baseOpts, permissionMode: "plan" },
      instructionMode: "append",
    },
  });
  await waitFor(() => w.replies(13).length === 1, 15000, "t-plan start");
  w.trackThread("t-plan", w.replies(13)[0].result?.providerThreadId);
  w.send({
    jsonrpc: "2.0",
    id: 14,
    method: "thread/start",
    params: {
      threadId: "t-def",
      cwd: w.workspace,
      options: { ...baseOpts, permissionMode: "default" },
      instructionMode: "append",
    },
  });
  await waitFor(() => w.replies(14).length === 1, 15000, "t-def start");
  w.trackThread("t-def", w.replies(14)[0].result?.providerThreadId);
  await waitFor(
    () =>
      w.events().filter((e) => e.t === "set-mode-result" && e.ok === true && e.threadId === "t-ae").length >= 1 &&
      w.events().filter((e) => e.t === "set-mode-result" && e.ok === true && e.threadId === "t-ww").length >= 1 &&
      w.events().filter((e) => e.t === "set-mode-result" && e.ok === true && e.threadId === "t-plan").length >= 1,
    5000,
    "set-mode-results",
  );
  await sleep(150);

  const tx = w.tx();
  const sm = tx.filter((l) => l.method === "session/set_mode");
  const evs = w.events().filter((e) => e.t === "set-mode-result");
  const aeEv = evs.find((e) => e.threadId === "t-ae");
  const wwEv = evs.find((e) => e.threadId === "t-ww");
  const planEv = evs.find((e) => e.threadId === "t-plan");
  const defEvs = evs.filter((e) => e.threadId === "t-def");
  const noAutoEdit = sm.every((l) => l.params?.modeId !== "auto_edit");
  const ok =
    aeEv?.ok === true &&
    aeEv?.mode === "accept-edits" &&
    wwEv?.ok === true &&
    wwEv?.mode === "accept-edits" &&
    planEv?.ok === true &&
    planEv?.mode === "plan" &&
    defEvs.length === 0 &&
    noAutoEdit &&
    w.boundaries("t-ae").at(-1)?.status === "completed";
  check(
    "modes/modern-accept-edits",
    ok,
    `sm=${JSON.stringify(sm.map((l) => l.params?.modeId))} evs=${JSON.stringify(evs.map((e) => [e.threadId, e.mode, e.ok]))}`,
  );
  await w.cleanup();
}

// 10) modes/modern-full-skip-flag-noop
{
  const w = await createWrapperEnv("modern-full");
  const fullOpts = {
    model: "fake-model",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };
  w.send({
    jsonrpc: "2.0",
    id: 20,
    method: "thread/start",
    params: { threadId: "t-full", cwd: w.workspace, options: fullOpts, instructionMode: "append" },
  });
  await waitFor(() => w.replies(20).length === 1, 15000, "t-full start");
  const ptid = w.replies(20)[0].result.providerThreadId;
  w.trackThread("t-full", ptid);
  w.send({
    jsonrpc: "2.0",
    id: 21,
    method: "turn/start",
    params: {
      threadId: "t-full",
      providerThreadId: ptid,
      input: [{ type: "text", text: "full mode work", mentions: [] }],
      clientRequestId: w.creq(),
      options: fullOpts,
    },
  });
  await waitFor(() => w.boundaries("t-full").length >= 1, 15000, "t-full turn");
  await sleep(150);

  const tx = w.tx();
  const sm = tx.filter((l) => l.method === "session/set_mode");
  const evs = w.events().filter((e) => e.t === "set-mode-result");
  const newReq = tx.find((l) => l.method === "session/new");
  const hasAnyShimEnv = Object.entries(newReq?.__env ?? {}).some(
    ([k, v]) => k.startsWith("AGY_SHIM_") && v !== null && v !== undefined,
  );
  const ok =
    !hasAnyShimEnv &&
    Array.isArray(newReq?.__argv) &&
    newReq.__argv.includes("--dangerously-skip-permissions") &&
    newReq !== undefined &&
    sm.length === 0 &&
    evs.length === 0 &&
    !w.logText().includes("session/set_mode failed") &&
    w.boundaries("t-full").at(-1)?.status === "completed";
  check(
    "modes/modern-full-skip-flag-noop",
    ok,
    `hasAnyShimEnv=${hasAnyShimEnv} argv=${JSON.stringify(newReq?.__argv)} sm=${sm.length} evs=${evs.length}`,
  );
  await w.cleanup();
}

// 11) modes/modern-full-unsupported-diag
{
  // (a) Full wrapper: start thread in accept-edits (no --dangerously-skip-permissions),
  // then deliver a live controlFile set_mode("full") on modern catalog without "yolo".
  // Shim must NOT send session/set_mode("yolo"), must emit unsupported-mode + shimDiag,
  // and acp-wrapper.ts must log the refusal to acp-wrapper.log.
  const w = await createWrapperEnv("modern-unsup");
  const editOpts = {
    model: "fake-model",
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
  };
  w.send({
    jsonrpc: "2.0",
    id: 30,
    method: "thread/start",
    params: { threadId: "t-unsup", cwd: w.workspace, options: editOpts, instructionMode: "append" },
  });
  await waitFor(() => w.replies(30).length === 1, 15000, "t-unsup start");
  const ptid = w.replies(30)[0]?.result?.providerThreadId;
  w.trackThread("t-unsup", ptid);
  await waitFor(
    () => w.events().some((e) => e.t === "set-mode-result" && e.threadId === "t-unsup" && e.ok === true),
    5000,
    "t-unsup initial accept-edits",
  );
  const smCountBefore = w.tx().filter((l) => l.method === "session/set_mode").length;
  const ctlName = readdirSync(join(w.root, "acp-shim")).find((f) => f.startsWith("ctl-t-unsup-"));
  if (ctlName) {
    appendFileSync(join(w.root, "acp-shim", ctlName), `${JSON.stringify({ cmd: "set_mode", mode: "full" })}\n`);
  }
  w.send({
    jsonrpc: "2.0",
    id: 31,
    method: "turn/start",
    params: {
      threadId: "t-unsup",
      providerThreadId: ptid,
      input: [{ type: "text", text: "full without flag or yolo", mentions: [] }],
      clientRequestId: w.creq(),
      options: editOpts,
    },
  });
  await waitFor(() => w.boundaries("t-unsup").length >= 1, 15000, "t-unsup turn");
  await waitFor(
    () => w.logText().includes("reason=unsupported-mode"),
    3000,
    "wrapper log records unsupported-mode",
  );

  const smAfter = w.tx().filter((l) => l.method === "session/set_mode");
  const unsupEv = w.events().find(
    (e) => e.t === "set-mode-result" && e.threadId === "t-unsup" && e.ok === false,
  );
  const log = w.logText();

  // (b) Direct shim check on initial session/new with AGY_SHIM_SET_MODE=full and no skip flag
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-unsup-stderr-"));
  const bin = makeFakeBin(dir);
  const evFile = join(dir, "events.ndjson");
  const rawTx = join(dir, "tx.ndjson");
  writeFileSync(evFile, "");
  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: evFile,
    AGY_SHIM_THREAD_ID: "t-unsup-raw",
    AGY_SHIM_NONCE: "n-unsup",
    AGY_SHIM_SET_MODE: "full",
    AGY_FAKE_LEGACY_MODES: "0",
    AGY_FAKE_TRANSCRIPT: rawTx,
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "unsup raw init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "unsup raw new");
  await waitFor(() => readNdjson(evFile).some((e) => e.t === "set-mode-result"), 3000, "unsup raw ev");
  const rawSm = readNdjson(rawTx).filter((l) => l.method === "session/set_mode");
  const rawEv = readNdjson(evFile).find((e) => e.t === "set-mode-result");

  const ok =
    smAfter.length === smCountBefore &&
    rawSm.length === 0 &&
    unsupEv?.ok === false &&
    unsupEv?.reason === "unsupported-mode" &&
    unsupEv?.mode === "full" &&
    rawEv?.ok === false &&
    rawEv?.reason === "unsupported-mode" &&
    log.includes("session/set_mode failed on thread t-unsup (mode=full, reason=unsupported-mode)") &&
    p.stderr.includes('acp-shim: unsupported mode "full"');
  check(
    "modes/modern-full-unsupported-diag",
    ok,
    `smDelta=${smAfter.length - smCountBefore} rawSm=${rawSm.length} ev=${JSON.stringify(unsupEv)} stderrHasDiag=${p.stderr.includes("unsupported mode")}`,
  );
  await p.close();
  await w.cleanup();
}

// 12) modes/legacy-fallback-auto-edit (incl. catalog precedence + live ctl resolution)
{
  const w = await createWrapperEnv("legacy-ae", { AGY_FAKE_LEGACY_MODES: "1" });
  const editOpts = {
    model: "fake-model",
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
  };
  w.send({
    jsonrpc: "2.0",
    id: 40,
    method: "thread/start",
    params: { threadId: "t-leg-ae", cwd: w.workspace, options: editOpts, instructionMode: "append" },
  });
  await waitFor(() => w.replies(40).length === 1, 15000, "t-leg-ae start");
  const ptid = w.replies(40)[0].result.providerThreadId;
  w.trackThread("t-leg-ae", ptid);
  w.send({
    jsonrpc: "2.0",
    id: 41,
    method: "turn/start",
    params: {
      threadId: "t-leg-ae",
      providerThreadId: ptid,
      input: [{ type: "text", text: "legacy accept-edits", mentions: [] }],
      clientRequestId: w.creq(),
      options: editOpts,
    },
  });
  await waitFor(() => w.boundaries("t-leg-ae").length >= 1, 15000, "t-leg-ae turn");
  await waitFor(
    () => w.events().some((e) => e.t === "set-mode-result" && e.threadId === "t-leg-ae"),
    3000,
    "t-leg-ae event",
  );

  // Spec review note #1: live controlFile change to accept-edits on legacy catalog must also resolve to auto_edit
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-leg-ctl-"));
  const bin = makeFakeBin(dir);
  const evFile = join(dir, "events.ndjson");
  const ctlFile = join(dir, "ctl.ndjson");
  const txFile = join(dir, "tx.ndjson");
  writeFileSync(evFile, "");
  writeFileSync(ctlFile, "");
  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: evFile,
    AGY_SHIM_CONTROL: ctlFile,
    AGY_SHIM_THREAD_ID: "t-leg-ctl",
    AGY_SHIM_NONCE: "n-leg-ctl",
    AGY_SHIM_SET_MODE: "default",
    AGY_FAKE_LEGACY_MODES: "1",
    AGY_FAKE_TRANSCRIPT: txFile,
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "leg ctl init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "leg ctl new");
  appendFileSync(ctlFile, `${JSON.stringify({ cmd: "set_mode", mode: "accept-edits" })}\n`);
  await waitFor(() => readNdjson(evFile).some((e) => e.t === "set-mode-result"), 5000, "leg ctl set-mode-result");

  // Unit check: when BOTH accept-edits and auto_edit exist, prefer accept-edits
  const bothPref = resolveModeForCatalog("accept-edits", new Set(["default", "accept-edits", "auto_edit"]), false);

  const tx = w.tx();
  const sm = tx.filter((l) => l.method === "session/set_mode");
  const ev = w.events().find((e) => e.t === "set-mode-result" && e.threadId === "t-leg-ae");
  const ctlEv = readNdjson(evFile).find((e) => e.t === "set-mode-result");
  const ok =
    sm.length === 1 &&
    sm[0].params?.modeId === "auto_edit" &&
    ev?.ok === true &&
    ev?.mode === "auto_edit" &&
    ctlEv?.ok === true &&
    ctlEv?.mode === "auto_edit" &&
    bothPref.action === "send" &&
    bothPref.modeId === "accept-edits";
  check(
    "modes/legacy-fallback-auto-edit",
    ok,
    `sm=${JSON.stringify(sm.map((l) => l.params?.modeId))} ev=${JSON.stringify(ev)} ctlEv=${JSON.stringify(ctlEv)} both=${JSON.stringify(bothPref)}`,
  );
  await p.close();
  await w.cleanup();
}

// 13) modes/legacy-fallback-yolo
{
  const w = await createWrapperEnv("legacy-yolo", { AGY_FAKE_LEGACY_MODES: "1" });
  const fullOpts = {
    model: "fake-model",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };
  w.send({
    jsonrpc: "2.0",
    id: 50,
    method: "thread/start",
    params: { threadId: "t-leg-yolo", cwd: w.workspace, options: fullOpts, instructionMode: "append" },
  });
  await waitFor(() => w.replies(50).length === 1, 15000, "t-leg-yolo start");
  const ptid = w.replies(50)[0].result.providerThreadId;
  w.trackThread("t-leg-yolo", ptid);
  w.send({
    jsonrpc: "2.0",
    id: 51,
    method: "turn/start",
    params: {
      threadId: "t-leg-yolo",
      providerThreadId: ptid,
      input: [{ type: "text", text: "legacy yolo", mentions: [] }],
      clientRequestId: w.creq(),
      options: fullOpts,
    },
  });
  await waitFor(() => w.boundaries("t-leg-yolo").length >= 1, 15000, "t-leg-yolo turn");
  await waitFor(
    () => w.events().some((e) => e.t === "set-mode-result" && e.threadId === "t-leg-yolo"),
    3000,
    "t-leg-yolo ev",
  );

  const tx = w.tx();
  const sm = tx.filter((l) => l.method === "session/set_mode");
  const ev = w.events().find((e) => e.t === "set-mode-result" && e.threadId === "t-leg-yolo");
  const ok =
    sm.length === 1 &&
    sm[0].params?.modeId === "yolo" &&
    ev?.ok === true &&
    ev?.mode === "yolo";
  check(
    "modes/legacy-fallback-yolo",
    ok,
    `sm=${JSON.stringify(sm.map((l) => l.params?.modeId))} ev=${JSON.stringify(ev)}`,
  );
  await w.cleanup();
}

// 14) modes/rewrite-options-syncs-launch-env-and-reconcile (P2)
{
  const w = await createWrapperEnv("reconcile");
  const fullOpts = {
    model: "fake-model",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };
  const editOpts = {
    model: "fake-model",
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
  };
  w.send({
    jsonrpc: "2.0",
    id: 60,
    method: "thread/start",
    params: { threadId: "t-rec", cwd: w.workspace, options: fullOpts, instructionMode: "append" },
  });
  await waitFor(() => w.replies(60).length === 1, 15000, "t-rec start");
  const ptid = w.replies(60)[0].result.providerThreadId;
  w.trackThread("t-rec", ptid);

  // Turn 1 in full mode
  w.send({
    jsonrpc: "2.0",
    id: 61,
    method: "turn/start",
    params: {
      threadId: "t-rec",
      providerThreadId: ptid,
      input: [{ type: "text", text: "turn 1 in full", mentions: [] }],
      clientRequestId: w.creq(),
      options: fullOpts,
    },
  });
  await waitFor(() => w.boundaries("t-rec").length >= 1, 15000, "t-rec turn 1");

  // Turn 2 switches full -> accept-edits: bridge reconciles permissionCli and respawns shim.
  // The respawned shim must launch with AGY_SHIM_SET_MODE="accept-edits" and apply accept-edits.
  const txMark2 = w.tx().length;
  w.send({
    jsonrpc: "2.0",
    id: 62,
    method: "turn/start",
    params: {
      threadId: "t-rec",
      providerThreadId: ptid,
      input: [{ type: "text", text: "turn 2 in accept-edits", mentions: [] }],
      clientRequestId: w.creq(),
      options: editOpts,
    },
  });
  await waitFor(() => w.boundaries("t-rec").length >= 2, 20000, "t-rec turn 2");
  const txAfter2 = w.tx().slice(txMark2);
  const respawnReq2 = txAfter2.find((l) => l.method === "session/load" || l.method === "session/new");
  const setMode2 = txAfter2.find((l) => l.method === "session/set_mode" && l.params?.modeId === "accept-edits");
  const hasShim2 = Object.entries(respawnReq2?.__env ?? {}).some(
    ([k, v]) => k.startsWith("AGY_SHIM_") && v !== null && v !== undefined,
  );

  // Turn 3 switches accept-edits -> full: reconcile respawns shim with
  // --dangerously-skip-permissions, so no set_mode("yolo") is sent.
  const txMark3 = w.tx().length;
  w.send({
    jsonrpc: "2.0",
    id: 63,
    method: "turn/start",
    params: {
      threadId: "t-rec",
      providerThreadId: ptid,
      input: [{ type: "text", text: "turn 3 back to full", mentions: [] }],
      clientRequestId: w.creq(),
      options: fullOpts,
    },
  });
  await waitFor(() => w.boundaries("t-rec").length >= 3, 20000, "t-rec turn 3");
  const txAfter3 = w.tx().slice(txMark3);
  const respawnReq3 = txAfter3.find((l) => l.method === "session/load" || l.method === "session/new");
  const setMode3 = txAfter3.filter((l) => l.method === "session/set_mode");
  const hasShim3 = Object.entries(respawnReq3?.__env ?? {}).some(
    ([k, v]) => k.startsWith("AGY_SHIM_") && v !== null && v !== undefined,
  );

  // Turn 4 switches full -> accept-edits with non-empty envVars (real BB thread shape)
  const txMark4 = w.tx().length;
  w.send({
    jsonrpc: "2.0",
    id: 64,
    method: "turn/start",
    params: {
      threadId: "t-rec",
      providerThreadId: ptid,
      input: [{ type: "text", text: "turn 4 accept-edits with envVars", mentions: [] }],
      clientRequestId: w.creq(),
      options: { ...editOpts, envVars: { BB_TEST_MARKER: "1" } },
    },
  });
  await waitFor(() => w.boundaries("t-rec").length >= 4, 20000, "t-rec turn 4");
  const txAfter4 = w.tx().slice(txMark4);
  const respawnReq4 = txAfter4.find((l) => l.method === "session/load" || l.method === "session/new");
  const setMode4 = txAfter4.find((l) => l.method === "session/set_mode" && l.params?.modeId === "accept-edits");
  const hasShim4 = Object.entries(respawnReq4?.__env ?? {}).some(
    ([k, v]) => k.startsWith("AGY_SHIM_") && v !== null && v !== undefined,
  );

  const log = w.logText();
  const ok =
    !hasShim2 &&
    Array.isArray(respawnReq2?.__argv) &&
    !respawnReq2.__argv.includes("--dangerously-skip-permissions") &&
    setMode2 !== undefined &&
    !hasShim3 &&
    Array.isArray(respawnReq3?.__argv) &&
    respawnReq3.__argv.includes("--dangerously-skip-permissions") &&
    setMode3.length === 0 &&
    !hasShim4 &&
    Array.isArray(respawnReq4?.__argv) &&
    !respawnReq4.__argv.includes("--dangerously-skip-permissions") &&
    setMode4 !== undefined &&
    !log.includes("reason=rpc-error") &&
    !log.includes("Unknown mode");
  check(
    "modes/rewrite-options-syncs-launch-env-and-reconcile",
    ok,
    `hasShim=${hasShim2}/${hasShim3}/${hasShim4} argv=${JSON.stringify(respawnReq2?.__argv)}/${JSON.stringify(respawnReq3?.__argv)}/${JSON.stringify(respawnReq4?.__argv)} setMode2=${setMode2?.params?.modeId} sm3=${setMode3.length} setMode4=${setMode4?.params?.modeId}`,
  );
  await w.cleanup();
}

// 15) modes/set-mode-rpc-error-events-and-log (P4(3) + spec review note #2)
{
  // (a) Full wrapper + injected Unknown mode error on session/set_mode
  const w = await createWrapperEnv("rpc-err", {
    AGY_FAKE_SET_MODE_ERROR: "Unknown mode: accept-edits",
  });
  const editOpts = {
    model: "fake-model",
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
  };
  w.send({
    jsonrpc: "2.0",
    id: 70,
    method: "thread/start",
    params: { threadId: "t-rpcerr", cwd: w.workspace, options: editOpts, instructionMode: "append" },
  });
  await waitFor(() => w.replies(70).length === 1, 15000, "t-rpcerr start");
  const ptid = w.replies(70)[0].result.providerThreadId;
  w.trackThread("t-rpcerr", ptid);
  w.send({
    jsonrpc: "2.0",
    id: 71,
    method: "turn/start",
    params: {
      threadId: "t-rpcerr",
      providerThreadId: ptid,
      input: [{ type: "text", text: "prompt still runs after set_mode error", mentions: [] }],
      clientRequestId: w.creq(),
      options: editOpts,
    },
  });
  await waitFor(() => w.boundaries("t-rpcerr").length >= 1, 15000, "t-rpcerr turn");
  await waitFor(
    () => w.logText().includes("Unknown mode: accept-edits"),
    3000,
    "wrapper log records Unknown mode",
  );

  const errEv = w.events().find((e) => e.t === "set-mode-result" && e.threadId === "t-rpcerr");
  const log = w.logText();

  // (b) Raw shim with AGY_FAKE_OMIT_MODES=1 (real fake-agy-acp Unknown mode validation + shimDiag stderr)
  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug513-rpcerr-raw-"));
  const bin = makeFakeBin(dir);
  const evFile = join(dir, "events.ndjson");
  writeFileSync(evFile, "");
  const p = spawnJsonRpc(process.execPath, [shimScript, "acp"], {
    ...process.env,
    AGY_SHIM_REAL_BIN: bin,
    AGY_SHIM_EVENTS: evFile,
    AGY_SHIM_THREAD_ID: "t-rpcerr-raw",
    AGY_SHIM_NONCE: "n-rpcerr-raw",
    AGY_SHIM_SET_MODE: "bogus-mode",
    AGY_FAKE_OMIT_MODES: "1",
    AGY_FAKE_SET_MODE_ERROR: "",
    AGY_DISABLE_SUBAGENTS: "0",
  });
  p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitFor(() => p.replies(1).length === 1, 5000, "rpcerr raw init");
  p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  await waitFor(() => p.replies(2).length === 1, 5000, "rpcerr raw new");
  await waitFor(() => readNdjson(evFile).some((e) => e.t === "set-mode-result"), 3000, "rpcerr raw ev");
  const rawEv = readNdjson(evFile).find((e) => e.t === "set-mode-result");
  const leakedOwn = p.received.some((m) => typeof m.id === "number" && m.id >= 1_000_000_000);

  const ok =
    errEv?.ok === false &&
    errEv?.reason === "rpc-error" &&
    errEv?.error?.code === -32000 &&
    /Unknown mode/u.test(errEv?.error?.message ?? "") &&
    log.includes("session/set_mode failed on thread t-rpcerr (mode=accept-edits, reason=rpc-error): Unknown mode: accept-edits") &&
    w.boundaries("t-rpcerr").at(-1)?.status === "completed" &&
    rawEv?.ok === false &&
    rawEv?.reason === "rpc-error" &&
    /Unknown mode: bogus-mode/u.test(rawEv?.error?.message ?? "") &&
    p.stderr.includes("acp-shim: session/set_mode(bogus-mode) failed: Unknown mode: bogus-mode") &&
    !leakedOwn;
  check(
    "modes/set-mode-rpc-error-events-and-log",
    ok,
    `errEv=${JSON.stringify(errEv)} rawEv=${JSON.stringify(rawEv)} leaked=${leakedOwn}`,
  );
  await p.close();
  await w.cleanup();
}

say(`\n${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
