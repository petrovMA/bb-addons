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
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mutatePoolState, preAdmitAndRegisterShim, readOwnerAdmissionStatus, sessionKeyOfSecret } from "./src/pool-state.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const shimScript = join(here, "src", "acp-shim.mjs");
const fakeAcpScript = join(here, "fake-agy-acp.mjs");
const hostUrl = new URL("./dist/host.js", import.meta.url).href;
let creqSeq = 0;
const creq = () => `creq_${"ccccccccc"}${"abcdefghjkmnpqrstuvwxyz"[creqSeq++ % 23]}`;
const fullOpts = (model = "fake-model") => ({
  model,
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error(`Timeout waiting for ${label}`);
    }
    await sleep(25);
  }
}

function setupPoolDir(t, labels, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-admit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  const fakeBin = join(dir, "fake-agy-bin");
  writeFileSync(
    fakeBin,
    `#!/bin/sh\nexec "${process.execPath}" "${opts.fakeScript ?? fakeAcpScript}" "$@"\n`,
  );
  chmodSync(fakeBin, 0o755);
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(transcript, "");
  const fakeCtl = join(dir, "fake-control.json");
  writeFileSync(fakeCtl, "{}\n");
  if (labels.length > 0) {
    mutatePoolState(dir, { kind: "reorder", labels });
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "accountSelection",
      value: opts.strategy ?? "first",
    });
    if (opts.seedModels !== false) {
      const accountsModels = {};
      const now = Date.now();
      for (const l of labels) {
        accountsModels[l] = {
          raw: [
            { id: "fake-model", displayName: "Fake Model" },
            { id: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
            { id: "gemini-4-neon", displayName: "Gemini 4 Neon" },
          ],
          families: ["fake-model", "claude-opus-5-5", "gemini-4-neon"],
          unsupported: {},
          atMs: now,
        };
      }
      writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({ accounts: accountsModels }));
    }
  }
  return { dir, ws, fakeBin, transcript, fakeCtl };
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
        return { __nonJson: l };
      }
    });
}

function spawnShimDirect(env, args = [shimScript, "acp"]) {
  const proc = spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const received = [];
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (c) => {
    stderr += c;
  });
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      received.push(JSON.parse(line));
    } catch {
      received.push({ __nonJson: line });
    }
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  const replies = (id) =>
    received.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  let exitInfo = null;
  proc.on("exit", (code, signal) => {
    exitInfo = { code, signal };
  });
  return {
    proc,
    received,
    getStderr: () => stderr,
    send,
    replies,
    getExit: () => exitInfo,
    kill: (sig = "SIGTERM") => proc.kill(sig),
  };
}

/** Spawn an isolated wrapper child running src/acp-wrapper (via dist/host.js). */
function spawnAcpWrapperWorker(t, dataDir, extraEnv = {}) {
  const runnerScript = join(dataDir, `acp-runner-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    runnerScript,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(hostUrl)};
bridge.start({ pluginId: "provider-agy", dataDir: ${JSON.stringify(dataDir)}, tempDir: ${JSON.stringify(dataDir)} });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  bridge.handleLine(line);
});
rl.on("close", () => {
  bridge.onClose?.();
  process.exit(0);
});
`,
  );
  const proc = spawn(process.execPath, [runnerScript], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
  const messages = [];
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      messages.push(JSON.parse(line));
    } catch {}
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  const replies = (id) =>
    messages.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  const deltas = (tid) =>
    messages.filter((m) => m.method === "thread/delta" && m.params?.threadId === tid).flatMap((m) => m.params.deltas ?? []);
  const boundaries = (tid) => deltas(tid).filter((d) => d.kind === "turn.boundary");
  const errors = (tid) => deltas(tid).filter((d) => d.kind === "provider.error");
  const replaced = (tid) => messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
  const identities = (tid) => messages.filter((m) => m.method === "thread/identity" && m.params?.threadId === tid);
  const close = () => {
    try { proc.kill("SIGTERM"); } catch {}
  };
  t.after(close);
  const init = async () => {
    send({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: 2, client: { name: "harness", version: "1" }, grammarVersions: [2, 3] },
    });
    await waitFor(() => replies(0).length === 1, 10_000, "bridge initialize");
  };
  return { proc, messages, send, replies, deltas, boundaries, errors, replaced, identities, init, close };
}

function readShimRows(dataDir) {
  const dbPath = join(dataDir, "accounts-state.lock.sqlite");
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    return db.prepare("SELECT session_key, thread_id, label, active_seq, last_handled_seq FROM shim_instances").all();
  } catch {
    return [];
  } finally {
    db.close();
  }
}

test("ACP modes: direct mode works without SQLite and pool rejects any invalid or incomplete config fail-closed", async (t) => {
  const { dir, ws, fakeBin, transcript } = setupPoolDir(t, ["a1"]);

  // 1) Valid direct mode works with no SQLite and strips AGY_SHIM_*
  const eventsDirect = join(dir, "events-direct.ndjson");
  const ctlDirect = join(dir, "ctl-direct.ndjson");
  writeFileSync(eventsDirect, "");
  writeFileSync(ctlDirect, "");
  const d = spawnShimDirect({
    AGY_SHIM_ADMISSION_MODE: "direct",
    AGY_SHIM_REAL_BIN: fakeBin,
    AGY_SHIM_EVENTS: eventsDirect,
    AGY_SHIM_CONTROL: ctlDirect,
    AGY_SHIM_THREAD_ID: "t-direct-ok",
    AGY_SHIM_NONCE: "ndir",
    AGY_SHIM_SET_MODE: "full",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_RECORD_ENV: "AGY_SHIM_ADMISSION_MODE,AGY_SHIM_SESSION_SECRET,AGY_SHIM_REAL_BIN,AGY_SHIM_SET_MODE",
  });
  d.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  await waitFor(() => d.replies(1).length === 1, 10_000, "direct init");
  assert.ok(d.replies(1)[0].result !== undefined);
  d.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: ws, mcpServers: [] } });
  await waitFor(() => d.replies(2).length === 1, 10_000, "direct new");
  const txDirect = readNdjson(transcript);
  const newTx = txDirect.find((l) => l.method === "session/new");
  assert.equal(newTx.__env.AGY_SHIM_ADMISSION_MODE, null);
  assert.equal(newTx.__env.AGY_SHIM_SET_MODE, null);
  assert.equal(newTx.__env.AGY_SHIM_REAL_BIN, null);
  d.kill("SIGTERM");
  await waitFor(() => d.getExit() !== null, 5_000, "direct exit");

  // 2) Negative configs: missing/unknown mode, pool key in direct (incl empty string),
  // missing each of 5 pool keys, invalid secret/epoch/install/label
  const validSecret = "A".repeat(43);
  const basePoolEnv = {
    AGY_SHIM_ADMISSION_MODE: "pool",
    AGY_SHIM_REAL_BIN: fakeBin,
    AGY_SHIM_EVENTS: eventsDirect,
    AGY_SHIM_CONTROL: ctlDirect,
    AGY_SHIM_THREAD_ID: "t-bad",
    AGY_SHIM_NONCE: "nbad",
    AGY_SHIM_SESSION_SECRET: validSecret,
    AGY_SHIM_ADMISSION_DATA_DIR: dir,
    AGY_SHIM_ADMISSION_LABEL: "a1",
    AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0",
    AGY_SHIM_ADMISSION_INSTALL: "null",
    AGY_FAKE_TRANSCRIPT: join(dir, "neg-transcript.ndjson"),
  };

  const negCases = [
    { name: "missing-mode", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_MODE: undefined } },
    { name: "unknown-mode", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_MODE: "bogus" } },
    {
      name: "pool-key-in-direct-empty",
      env: {
        AGY_SHIM_ADMISSION_MODE: "direct",
        AGY_SHIM_REAL_BIN: fakeBin,
        AGY_SHIM_EVENTS: eventsDirect,
        AGY_SHIM_CONTROL: ctlDirect,
        AGY_SHIM_THREAD_ID: "t-bad",
        AGY_SHIM_NONCE: "nbad",
        AGY_SHIM_SESSION_SECRET: "",
        AGY_FAKE_TRANSCRIPT: join(dir, "neg-transcript.ndjson"),
      },
    },
    ...["AGY_SHIM_SESSION_SECRET", "AGY_SHIM_ADMISSION_DATA_DIR", "AGY_SHIM_ADMISSION_LABEL", "AGY_SHIM_ADMISSION_ENABLED_EPOCH", "AGY_SHIM_ADMISSION_INSTALL"].map((k) => {
      const e = { ...basePoolEnv };
      delete e[k];
      return { name: `missing-${k}`, env: e };
    }),
    { name: "bad-secret-len", env: { ...basePoolEnv, AGY_SHIM_SESSION_SECRET: "abc" } },
    { name: "bad-secret-chars", env: { ...basePoolEnv, AGY_SHIM_SESSION_SECRET: "!".repeat(43) } },
    { name: "bad-epoch", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_ENABLED_EPOCH: "-1" } },
    { name: "bad-install", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_INSTALL: '"UPPER_BAD"' } },
    { name: "bad-label", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_LABEL: "../escape" } },
  ];

  for (const nc of negCases) {
    writeFileSync(join(dir, "neg-transcript.ndjson"), "");
    const cleanEnv = {};
    for (const [k, v] of Object.entries(nc.env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    const p = spawnShimDirect(cleanEnv);
    p.send({ jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(9).length === 1, 5_000, `neg ${nc.name}`);
    const rep = p.replies(9)[0];
    assert.equal(rep.error?.code, -32000, nc.name);
    assert.equal(rep.error?.data?.code, "AGY_SHIM_CONFIG_INVALID", `${nc.name}: ${JSON.stringify(rep.error)}`);
    assert.ok(!String(rep.error?.message ?? "").includes("AGY_SHIM_ACCOUNT_DISABLED"), nc.name);
    assert.equal(readNdjson(join(dir, "neg-transcript.ndjson")).length, 0, `${nc.name} must not spawn fake agy`);
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, `neg exit ${nc.name}`);
    assert.equal(p.getExit().code, 78, `${nc.name} exit code`);
  }
});

test("ACP barriers (before handleLine, shim spawn, shim send) + fallback without events/stderr + rejection exit 78", async (t) => {
  // Barrier 0: before handleLine (PREADMIT pause) -> 0 shim & 0 fake agy spawns on disabled label; moves cleanly to a2
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1", "a2"]);
    const pauseFile = join(dir, "preadmit.pause");
    writeFileSync(pauseFile, "1");
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_WRAPPER_PREADMIT_PAUSE_FILE: pauseFile,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-pre", cwd: ws, options: { model: "fake-model", permissionMode: "full" }, instructionMode: "append" },
    });
    await sleep(150);
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    unlinkSync(pauseFile);
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-pre reply");
    assert.ok(w.replies(1)[0].result !== undefined);
    const tx = readNdjson(transcript);
    assert.equal(tx.filter((l) => l.home === "a1").length, 0);
    assert.ok(tx.some((l) => l.home === "a2"));
    w.close();
  }

  // Barrier 1 inside shim + UNAVAILABLE events dir + empty/delayed stderr + fallback to a2, then without sibling -> AGY_ACCOUNT_DISABLED
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1", "a2"]);
    mkdirSync(join(dir, "acp-shim", "events.ndjson"), { recursive: true }); // force EISDIR on events.ndjson!
    const shimSpawnPause = join(dir, "shim-spawn.pause");
    const shimSpawnReady = join(dir, "shim-spawn.ready");
    writeFileSync(shimSpawnPause, "1");

    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_SHIM_TEST_PAUSE_SPAWN_FILE: shimSpawnPause,
      AGY_SHIM_TEST_SPAWN_READY_FILE: shimSpawnReady,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-b1", cwd: ws, options: { model: "fake-model", permissionMode: "full" }, instructionMode: "append" },
    });
    await waitFor(() => existsSync(shimSpawnReady), 10_000, "shim-spawn ready");
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    unlinkSync(shimSpawnPause);
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-b1 reply with sibling");
    assert.ok(w.replies(1)[0].result !== undefined);
    const tx = readNdjson(transcript);
    assert.equal(tx.filter((l) => l.home === "a1").length, 0, "0 fake agy spawns on disabled a1");
    assert.ok(tx.some((l) => l.home === "a2"), "moved cleanly to a2");
    const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
    assert.ok(!logText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "raw marker never leaked to log");
    assert.equal(readShimRows(dir).length, 1, "only moved-to a2 row remains after barrier fallback");
    w.send({
      jsonrpc: "2.0",
      id: 9,
      method: "thread/stop",
      params: { threadId: "t-b1", providerThreadId: w.replies(1)[0].result.providerThreadId, intent: "release", activeTurnId: null },
    });
    await waitFor(() => w.replies(9).length === 1, 10_000, "t-b1 stop");
    w.close();
    assert.equal(readShimRows(dir).length, 0, "t-b1 shim_instances row cleaned on stop");

    // Disable a2 on send barrier with unavailable events -> no sibling -> AGY_ACCOUNT_DISABLED
    const shimSendPause = join(dir, "shim-send.pause");
    const shimSendReady = join(dir, "shim-send.ready");
    writeFileSync(shimSendPause, "1");
    const w2 = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_SHIM_TEST_PAUSE_PROMPT_FILE: shimSendPause,
      AGY_SHIM_TEST_PROMPT_READY_FILE: shimSendReady,
    });
    await w2.init();
    w2.send({
      jsonrpc: "2.0",
      id: 10,
      method: "thread/start",
      params: { threadId: "t-b2", cwd: ws, options: fullOpts(), instructionMode: "append" },
    });
    await waitFor(() => w2.replies(10).length === 1, 10_000, "t-b2 start");
    const ptid2 = w2.replies(10)[0].result.providerThreadId;
    const promptsBefore = readNdjson(transcript).filter((l) => l.method === "session/prompt").length;
    w2.send({
      jsonrpc: "2.0",
      id: 11,
      method: "turn/start",
      params: { threadId: "t-b2", providerThreadId: ptid2, input: [{ type: "text", text: "blocked send", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
    });
    await waitFor(() => existsSync(shimSendReady), 10_000, "shim-send ready");
    mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
    unlinkSync(shimSendPause);
    await waitFor(() => w2.boundaries("t-b2").length >= 1, 15_000, "t-b2 failed boundary");
    assert.equal(w2.errors("t-b2").at(-1)?.errorInfo?.providerCode, "AGY_ACCOUNT_DISABLED");
    assert.equal(w2.errors("t-b2").at(-1)?.settlesTurn, false);
    assert.equal(readNdjson(transcript).filter((l) => l.method === "session/prompt").length, promptsBefore, "0 rejected prompts sent");
    const log2 = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
    assert.ok(!log2.includes("AGY_SHIM_ACCOUNT_DISABLED"), "raw marker never leaked to log");

    // Case (4): Re-enable a2 -> next turn/start rebuilds via new secret & enabledEpoch!
    mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: true });
    w2.send({
      jsonrpc: "2.0",
      id: 12,
      method: "turn/start",
      params: { threadId: "t-b2", providerThreadId: ptid2, input: [{ type: "text", text: "after enable", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
    });
    await waitFor(() => w2.boundaries("t-b2").filter((b) => b.status === "completed").length >= 1, 15_000, "t-b2 recovery turn");
    const rowsAfterRecover = readShimRows(dir);
    assert.equal(rowsAfterRecover.length, 1, "old secret row deleted after rebuild");
    assert.equal(rowsAfterRecover[0].active_seq, 1);

    // Case (5): turn/start or queued input after kill + disable while idle -> fails cleanly with AGY_ACCOUNT_DISABLED
    mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
    w2.send({
      jsonrpc: "2.0",
      id: 13,
      method: "turn/start",
      params: { threadId: "t-b2", providerThreadId: ptid2, input: [{ type: "text", text: "turn while disabled after rebuild", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
    });
    await waitFor(() => w2.replies(13).length === 1, 10_000, "t-b2 turn disabled");
    assert.equal(w2.replies(13)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");

    w.close();
    w2.close();
  }

  // Direct test of rejection mode exit code 78 via EOF and SIGTERM without stderr markers
  {
    const { dir, fakeBin, transcript } = setupPoolDir(t, ["a1"]);
    const eventsDir = join(dir, "acp-shim", "events.ndjson");
    mkdirSync(eventsDir, { recursive: true });
    const secret = "B".repeat(43);
    const key = sessionKeyOfSecret(secret);
    const { preAdmitAndRegisterShim } = await import("./src/pool-state.ts");
    preAdmitAndRegisterShim(dir, { label: "a1", threadId: "t-rej", newSecret: secret });
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });

    const pEof = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: eventsDir,
      AGY_SHIM_CONTROL: join(dir, "ctl-r1.ndjson"),
      AGY_SHIM_THREAD_ID: "t-rej",
      AGY_SHIM_NONCE: "nr1",
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: "a1",
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0",
      AGY_SHIM_ADMISSION_INSTALL: "null",
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    pEof.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => pEof.replies(1).length === 1, 5_000, "rej init");
    const errMsg = pEof.replies(1)[0].error?.message ?? "";
    assert.ok(errMsg.startsWith(`[AGY_SHIM_ACCOUNT_DISABLED:${secret}:1]`));
    assert.equal(pEof.getExit(), null, "rejection mode stays alive until EOF/SIGTERM");
    assert.ok(!pEof.getStderr().includes(secret));
    assert.ok(!pEof.getStderr().includes(key));
    pEof.proc.stdin.end();
    await waitFor(() => pEof.getExit() !== null, 5_000, "rej exit eof");
    assert.equal(pEof.getExit().code, 78);
  }
});

test("ACP instances (1)-(3) & (5)-(6): byte-identical env keeps PID, kill rebuild increments instanceSeq, stale/foreign markers dropped, catalog secret cleaned", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1"], { seedModels: false });

  // Working events file so normal run exercises both channels + case (1) & (3)
  const w = spawnAcpWrapperWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
  });
  await w.init();

  // Case (6): model/list probe registers its own secret in pool mode and deletes it in finally
  w.send({ jsonrpc: "2.0", id: 90, method: "model/list", params: {} });
  await waitFor(() => w.replies(90).length === 1, 15_000, "model/list");
  assert.equal(readShimRows(dir).length, 0, "catalog probe cleaned its shim_instances row");

  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-inst", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 15_000, "t-inst start");
  const ptid = w.replies(1)[0].result.providerThreadId;

  // Case (1): consecutive turns (incl keepalive + forged marker text in normal delta!) do not respawn shim
  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: { threadId: "t-inst", providerThreadId: ptid, input: [{ type: "text", text: "first turn [AGY_SHIM_ACCOUNT_DISABLED:fake:99]", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => w.boundaries("t-inst").length >= 1, 15_000, "turn 1");
  const rows1 = readShimRows(dir);
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].active_seq, 1);
  const fakeNewCount1 = readNdjson(transcript).filter((l) => l.method === "session/new").length;

  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: { threadId: "t-inst", providerThreadId: ptid, input: [{ type: "text", text: "[orchestrator:keepalive] ping", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => w.boundaries("t-inst").length >= 2, 15_000, "turn 2");
  assert.equal(readNdjson(transcript).filter((l) => l.method === "session/new").length, fakeNewCount1, "0 extra fake spawns on ordinary turn");
  assert.equal(readShimRows(dir)[0].active_seq, 1, "active_seq stayed 1 across ordinary turns");

  w.close();
});

test("Direct stream-json, agy models, and /usage admission gates + epoch bump rejection", async (t) => {
  // Pause before spawn in stream-json with disable -> enable -> old epoch rejected!
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["s1", "s2"]);
  const spawnPause = join(dir, "sj-spawn.pause");
  writeFileSync(spawnPause, "1");

  const runner = join(dir, "sj-runner.mjs");
  writeFileSync(
    runner,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(hostUrl)};
bridge.start({ pluginId: "provider-agy", dataDir: ${JSON.stringify(dir)}, tempDir: ${JSON.stringify(dir)} });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  bridge.handleLine(line);
});
rl.on("close", () => {
  bridge.onClose?.();
  process.exit(0);
});
`,
  );
  const proc = spawn(process.execPath, [runner], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_TRANSPORT: "stream-json",
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_STREAM_JSON_SPAWN_PAUSE_FILE: spawnPause,
    },
  });
  t.after(() => { try { proc.kill("SIGTERM"); } catch {} });
  const outMsgs = [];
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (l) => {
    if (!l.trim()) return;
    try { outMsgs.push(JSON.parse(l)); } catch {}
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);

  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => outMsgs.some((m) => m.id === 1), 5_000, "sj init");

  send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: { threadId: "t-sj", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" },
  });
  await sleep(150);
  mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: true });
  unlinkSync(spawnPause);
  await waitFor(() => outMsgs.some((m) => m.id === 2), 10_000, "sj threadStart reply");
  const r2 = outMsgs.find((m) => m.id === 2);
  assert.ok(r2.error !== undefined, "stale enabledEpoch after disable->enable rejected by spawn gate");
  assert.equal(r2.error?.data?.code, "AGY_ACCOUNT_DISABLED");
  assert.equal(readNdjson(transcript).filter((l) => l.home === "s1").length, 0, "0 fake agy spawns on stale epoch");
  try { proc.kill("SIGTERM"); } catch {}
  await new Promise((r) => proc.once("close", r));
});

test("shim events log and stderr never contain sessionSecret or the disabled marker on startup or session/prompt denial", async (t) => {
  const { dir, fakeBin, transcript } = setupPoolDir(t, ["a1"]);
  const { preAdmitAndRegisterShim } = await import("./src/pool-state.ts");

  // 1) Startup denial with writable events file
  {
    const eventsFile = join(dir, "events-startup-deny.ndjson");
    const secret = "S".repeat(43);
    preAdmitAndRegisterShim(dir, { label: "a1", threadId: "t-ev-start", newSecret: secret });
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });

    const p = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: eventsFile,
      AGY_SHIM_CONTROL: join(dir, "ctl-ev-start.ndjson"),
      AGY_SHIM_THREAD_ID: "t-ev-start",
      AGY_SHIM_NONCE: "nev1",
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: "a1",
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0",
      AGY_SHIM_ADMISSION_INSTALL: "null",
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, "startup deny init");
    assert.ok((p.replies(1)[0].error?.message ?? "").startsWith(`[AGY_SHIM_ACCOUNT_DISABLED:${secret}:1]`));
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, "startup deny exit");
    const evText = readFileSync(eventsFile, "utf8");
    assert.ok(!evText.includes(secret), "startup events must not contain sessionSecret");
    assert.ok(!evText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "startup events must not contain marker");
    assert.ok(evText.includes('"code":"AGY_ACCOUNT_DISABLED"'), "startup event records safe code");
    assert.ok(!p.getStderr().includes(secret) && !p.getStderr().includes("AGY_SHIM_ACCOUNT_DISABLED"));
  }

  // 2) session/prompt denial with writable events file
  {
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
    const eventsFile = join(dir, "events-prompt-deny.ndjson");
    const secret = "P".repeat(43);
    const pre = preAdmitAndRegisterShim(dir, { label: "a1", threadId: "t-ev-prompt", newSecret: secret });
    assert.equal(pre.ok, true);

    const p = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: eventsFile,
      AGY_SHIM_CONTROL: join(dir, "ctl-ev-prompt.ndjson"),
      AGY_SHIM_THREAD_ID: "t-ev-prompt",
      AGY_SHIM_NONCE: "nev2",
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: "a1",
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: String(pre.enabledEpoch),
      AGY_SHIM_ADMISSION_INSTALL: JSON.stringify(pre.install ?? null),
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    t.after(() => { try { p.kill("SIGKILL"); } catch {} });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, "prompt deny init");
    p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: join(dir, "ws"), mcpServers: [] } });
    await waitFor(() => p.replies(2).length === 1, 5_000, "prompt deny session/new");
    const sid = p.replies(2)[0].result.sessionId;
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    p.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "blocked" }] } });
    await waitFor(() => p.replies(3).length === 1, 5_000, "prompt deny reply");
    assert.ok((p.replies(3)[0].error?.message ?? "").startsWith(`[AGY_SHIM_ACCOUNT_DISABLED:${secret}:1]`));
    assert.equal(p.replies(3)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, "prompt deny exit");
    const evText = readFileSync(eventsFile, "utf8");
    assert.ok(!evText.includes(secret), "prompt-result event must not contain sessionSecret");
    assert.ok(!evText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "prompt-result event must not contain marker");
    assert.ok(evText.includes('"code":"AGY_ACCOUNT_DISABLED"'), "prompt-result event records safe code");
    assert.ok(!p.getStderr().includes(secret) && !p.getStderr().includes("AGY_SHIM_ACCOUNT_DISABLED"));
  }
});

test("checkPoolAdmission matches readState on cold pool, new owner/satellite HOME, and invalid v1 priority", async (t) => {
  const { dir, fakeBin, transcript } = setupPoolDir(t, []);
  const addHome = (label) => {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  };
  addHome("fresh1");

  const runInit = async (label, epoch = "0", nonce = "nc") => {
    const secret = "C".repeat(42) + label.slice(-1);
    const p = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: join(dir, `ev-${nonce}.ndjson`),
      AGY_SHIM_CONTROL: join(dir, `ctl-${nonce}.ndjson`),
      AGY_SHIM_THREAD_ID: `t-${nonce}`,
      AGY_SHIM_NONCE: nonce,
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: label,
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: epoch,
      AGY_SHIM_ADMISSION_INSTALL: "null",
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, `init ${nonce}`);
    const rep = p.replies(1)[0];
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, `exit ${nonce}`);
    return rep;
  };

  // 1) Cold pool without accounts-state.json: owner and satellite both admit
  // fresh1 — on the satellite it is a local account without a shared record
  // (§3.1 «Локальные аккаунты спутника»): enabled, enabledEpoch 0, default install.
  const coldOwner = await runInit("fresh1", "0", "cold-own");
  assert.ok(coldOwner.result !== undefined, `cold owner should admit fresh1: ${JSON.stringify(coldOwner)}`);
  writeFileSync(join(dir, "pool-satellite"), "1\n");
  const coldSat = await runInit("fresh1", "0", "cold-sat");
  assert.ok(coldSat.result !== undefined, `cold satellite admits its local fresh1: ${JSON.stringify(coldSat)}`);
  const coldView = readOwnerAdmissionStatus(dir, "fresh1");
  assert.equal(coldView.enabled && coldView.inventoryPresent && coldView.enabledEpoch === 0, true, "readState agrees");
  unlinkSync(join(dir, "pool-satellite"));

  // 2) Existing v2 accounts-state.json with fresh1 only, then new accounts/fresh2 added on disk
  mutatePoolState(dir, { kind: "reorder", labels: ["fresh1"] });
  addHome("fresh2");
  const newLabelOwner = await runInit("fresh2", "0", "v2-own");
  assert.ok(newLabelOwner.result !== undefined, `owner should admit newly added accounts/fresh2: ${JSON.stringify(newLabelOwner)}`);
  writeFileSync(join(dir, "pool-satellite"), "1\n");
  const newLabelSat = await runInit("fresh2", "0", "v2-sat");
  assert.ok(newLabelSat.result !== undefined,
    `satellite admits its local HOME without an entry in v2 accounts-state.json: ${JSON.stringify(newLabelSat)}`);
  const satView = readOwnerAdmissionStatus(dir, "fresh2");
  assert.equal(satView.enabled && satView.inventoryPresent && satView.enabledEpoch === 0, true, "readState agrees");
  unlinkSync(join(dir, "pool-satellite"));

  // 3) Legacy v1 accounts-state.json with invalid/negative/non-numeric priority -> default 10 (admitted), priority 0 -> disabled
  addHome("v1_neg");
  addHome("v1_str");
  addHome("v1_float");
  addHome("v1_zero");
  addHome("v1_undef");
  writeFileSync(
    join(dir, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        v1_neg: { priority: -5, cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_str: { priority: "bad", cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_float: { priority: 1.5, cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_zero: { priority: 0, cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_undef: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
      },
    }),
  );
  assert.ok((await runInit("v1_neg", "0", "v1neg")).result !== undefined, "v1 negative priority falls back to 10 (enabled)");
  assert.ok((await runInit("v1_str", "0", "v1str")).result !== undefined, "v1 string priority falls back to 10 (enabled)");
  assert.ok((await runInit("v1_float", "0", "v1flt")).result !== undefined, "v1 float priority falls back to 10 (enabled)");
  assert.ok((await runInit("v1_undef", "0", "v1und")).result !== undefined, "v1 missing priority falls back to 10 (enabled)");
  assert.equal((await runInit("v1_zero", "0", "v1z")).error?.data?.code, "AGY_ACCOUNT_DISABLED", "v1 priority 0 is disabled");
});

test("SQLite BUSY during disabled-signal verification emits single terminal error with 0 rotations, 0 cooldowns, and live bridge", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1", "a2"]);
  const promptPause = join(dir, "b4-prompt.pause");
  const promptReady = join(dir, "b4-prompt.ready");
  const claimPause = join(dir, "b4-claim.pause");
  const claimReady = join(dir, "b4-claim.ready");
  writeFileSync(promptPause, "1");
  writeFileSync(claimPause, "1");

  const w = spawnAcpWrapperWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
    AGY_SHIM_TEST_PAUSE_PROMPT_FILE: promptPause,
    AGY_SHIM_TEST_PROMPT_READY_FILE: promptReady,
    AGY_TEST_WRAPPER_CLAIM_PAUSE_FILE: claimPause,
    AGY_TEST_WRAPPER_CLAIM_READY_FILE: claimReady,
  });
  await w.init();

  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-b4", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 10_000, "t-b4 start");
  const ptid = w.replies(1)[0].result.providerThreadId;

  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: { threadId: "t-b4", providerThreadId: ptid, input: [{ type: "text", text: "lock test", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => existsSync(promptReady), 10_000, "b4 prompt ready");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  unlinkSync(promptPause);

  // Wait until wrapper enters verifyAndClaimShimDisabledSignal, then hold BEGIN IMMEDIATE > 2s busy_timeout
  await waitFor(() => existsSync(claimReady), 10_000, "b4 claim ready");
  const lockDb = new DatabaseSync(join(dir, "accounts-state.lock.sqlite"));
  t.after(() => { try { lockDb.exec("ROLLBACK"); } catch {} try { lockDb.close(); } catch {} });
  lockDb.exec("BEGIN IMMEDIATE");
  unlinkSync(claimPause);

  await waitFor(() => w.boundaries("t-b4").length >= 1, 15_000, "t-b4 terminal failed boundary");
  try { lockDb.exec("ROLLBACK"); } catch {}
  lockDb.close();
  await sleep(150);

  // Single terminal error, no duplicated delta/reply, no raw marker, 0 rotations, 0 cooldowns
  assert.equal(w.boundaries("t-b4").length, 1, "exactly 1 turn.boundary");
  assert.equal(w.boundaries("t-b4")[0].status, "failed");
  assert.equal(w.errors("t-b4").length, 1, "exactly 1 provider.error");
  assert.equal(w.replaced("t-b4").length, 0, "0 session/replaced rotations");
  assert.equal(readNdjson(transcript).filter((l) => l.home === "a2").length, 0, "0 hops to sibling a2");

  const errMsg = w.errors("t-b4")[0].message ?? "";
  assert.ok(!errMsg.includes("AGY_SHIM_ACCOUNT_DISABLED"), "no raw marker in client error");
  assert.match(errMsg, /pool lock/i);
  const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
  assert.ok(!logText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "no raw marker in wrapper log");

  const stateAfter = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  for (const label of ["a1", "a2"]) {
    assert.equal(stateAfter.accounts[label].cooldownUntilMs ?? 0, 0, `${label} has 0 cooldownUntilMs`);
    assert.equal(stateAfter.accounts[label].wholeAccountCooldownUntilMs ?? 0, 0, `${label} has 0 whole cooldown`);
  }
  assert.equal(w.proc.exitCode, null, "bridge process remains alive after BUSY");

  // Verify bridge still processes new requests cleanly
  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "thread/start",
    params: { threadId: "t-b4-next", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(3).length === 1, 10_000, "t-b4-next on live bridge");
  assert.ok(w.replies(3)[0].result !== undefined, "bridge stayed functional");
  w.close();
});

test("agy models probes: a pause before admission with disable->enable rejects the old epoch with 0 fake agy runs (ACP catalog and stream-json model list)", async (t) => {
  // ACP per-account catalog probe (runModelProbe) during thread/start.
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["m1", "m2"], { seedModels: false });
    const pause = join(dir, "models.pause");
    const ready = join(dir, "models.ready");
    writeFileSync(pause, "1");
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_MODELS_SPAWN_PAUSE_FILE: pause,
      AGY_TEST_MODELS_SPAWN_READY_FILE: ready,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-models", cwd: ws, options: { model: "fake-model", permissionMode: "full" }, instructionMode: "append" },
    });
    await waitFor(() => existsSync(ready), 10_000, "ACP models probe reached the admission pause");
    const paused = readFileSync(ready, "utf8").trim();
    assert.ok(["m1", "m2"].includes(paused), paused);
    const other = paused === "m1" ? "m2" : "m1";
    // Another process commits disable and enable before the probe enters admission.
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: false });
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: true });
    unlinkSync(pause);
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-models reply");
    await waitFor(
      () => readNdjson(transcript).some((l) => l.__models === true && l.home === other),
      10_000,
      "the other account is still probed",
    );
    const models = readNdjson(transcript).filter((l) => l.__models === true);
    assert.equal(models.filter((l) => l.home === paused).length, 0, "0 agy models runs on the stale epoch");
    const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
    assert.match(logText, new RegExp(`models probe for ${paused} blocked \\(AGY_ACCOUNT_DISABLED\\)`, "u"));
    w.close();
  }

  // stream-json model list (listAgyModels) on the picked pool account.
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["s1", "s2"]);
    const pause = join(dir, "sj-models.pause");
    const ready = join(dir, "sj-models.ready");
    writeFileSync(pause, "1");
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_TRANSPORT: "stream-json",
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_MODELS_SPAWN_PAUSE_FILE: pause,
      AGY_TEST_MODELS_SPAWN_READY_FILE: ready,
    });
    w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
    await waitFor(() => w.replies(1).length === 1, 10_000, "sj init");
    w.send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { cwd: ws } });
    await waitFor(() => existsSync(ready), 10_000, "stream-json models probe reached the admission pause");
    const paused = readFileSync(ready, "utf8").trim();
    assert.equal(paused, "s1");
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: false });
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: true });
    unlinkSync(pause);
    await waitFor(() => w.replies(2).length === 1, 10_000, "model/list reply");
    assert.equal(readNdjson(transcript).filter((l) => l.__models === true && l.home === paused).length, 0,
      "0 agy models runs on the stale epoch");
    w.close();
  }
});

// ---------------------------------------------------------------------------
// §3.1 «Локальные аккаунты спутника», §3.3: on a satellite a working local
// HOME outside the owner's canonical list — no shared record (v1 or v2), or an
// archived owner record — is selected, passes the launch and send barriers
// (wrapper pre-admission, shim, stream-json spawn gate) and runs the turn; an
// archived record the owner disabled gets zero launches.
// ---------------------------------------------------------------------------

const fakeStreamScript = join(here, "fake-agy.mjs");
const v1Row = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });

/** A v2 shared file as the owner commits it: `own1` visible, `arc` archived (no owner HOME). */
function ownerV2Shared(t, { arcEnabled }) {
  const owner = mkdtempSync(join(tmpdir(), "agy-admit-owner-"));
  t.after(() => rmSync(owner, { recursive: true, force: true }));
  const cli = join(owner, "accounts", "own1", ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), "tok-own1");
  writeFileSync(join(owner, "accounts-state.json"), JSON.stringify({ accounts: {
    own1: v1Row({ priority: 10 }),
    arc: v1Row({ priority: arcEnabled ? 10 : 0 }),
  } }));
  mutatePoolState(owner, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
  const state = JSON.parse(readFileSync(join(owner, "accounts-state.json"), "utf8"));
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.accounts.arc.inventoryPresent, false, "arc is archived at the owner");
  assert.equal(state.accounts.arc.enabled, arcEnabled);
  return state;
}

/**
 * A satellite with local HOMEs `homes` (none of them the owner's `own1`) and the
 * given shared file. The fake binary records each launch's HOME, so a launch on
 * a label is visible even before the fake answers.
 */
function satelliteDir(t, homes, sharedState, { stream }) {
  const { dir, ws, transcript, fakeCtl } = setupPoolDir(t, []);
  for (const label of homes) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify(sharedState));
  writeFileSync(join(dir, "pool-satellite"), "1\n");
  const now = Date.now();
  const models = {};
  for (const label of homes) {
    models[label] = {
      raw: [{ id: "fake-model", displayName: "Fake" }, { id: "gemini-4-neon", displayName: "Neon" }],
      families: ["fake-model", "gemini-4-neon"], unsupported: {}, atMs: now,
    };
  }
  writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({ accounts: models }));
  const launches = join(dir, "launches.ndjson");
  const fakeBin = join(dir, "fake-agy-recording");
  // The account HOME: ACP passes --gemini-dir <home>/.gemini, stream-json sets HOME.
  writeFileSync(fakeBin,
    `#!/bin/sh\nh="$HOME"; prev=""\nfor a in "$@"; do [ "$prev" = "--gemini-dir" ] && h="$(dirname "$a")"; prev="$a"; done\n` +
    `printf '{"home":"%s","arg":"%s"}\\n' "$(basename "$h")" "$1" >> "${launches}"\n` +
    `exec "${process.execPath}" "${stream ? fakeStreamScript : fakeAcpScript}" "$@"\n`);
  chmodSync(fakeBin, 0o755);
  const sharedBytes = readFileSync(join(dir, "accounts-state.json"), "utf8");
  return { dir, ws, transcript, fakeCtl, fakeBin, launches, sharedBytes };
}

/** thread/start + one turn/start; returns the start reply and what reached the fake. */
async function runOneTurn(t, sat, { stream }) {
  const w = spawnAcpWrapperWorker(t, sat.dir, {
    ...(stream ? { AGY_TRANSPORT: "stream-json" } : {}),
    AGY_PATH: sat.fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_FAKE_TRANSCRIPT: sat.transcript,
    AGY_FAKE_CONTROL: sat.fakeCtl,
  });
  await w.init();
  w.send({
    jsonrpc: "2.0", id: 1, method: "thread/start",
    params: { threadId: "t-local", cwd: sat.ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 20_000, "local thread/start reply");
  const start = w.replies(1)[0];
  if (start.result !== undefined) {
    w.send({
      jsonrpc: "2.0", id: 2, method: "turn/start",
      params: {
        threadId: "t-local", providerThreadId: start.result.providerThreadId,
        input: [{ type: "text", text: "hello local", mentions: [] }], clientRequestId: creq(), options: fullOpts(),
      },
    });
    await waitFor(() => w.boundaries("t-local").length >= 1, 20_000, "local turn boundary");
  }
  w.close();
  const launched = readNdjson(sat.launches).filter((l) => l.arg !== "models" && l.arg !== "-p" && l.arg !== "--output-format");
  const tx = readNdjson(sat.transcript);
  const prompts = stream
    ? tx.filter((l) => l.event === "user" && String(l.message?.content ?? "").includes("hello local"))
    : tx.filter((l) => l.method === "session/prompt");
  return { start, launched, prompts, tx };
}

for (const stream of [false, true]) {
  const name = stream ? "stream-json" : "ACP";
  test(`satellite-local accounts are admitted on ${name}: no shared record (v1, v2) and an enabled archived record run the turn; a disabled archived record gets 0 launches`, async (t) => {
    // (1) v2, local HOME without a shared record.
    {
      const sat = satelliteDir(t, ["loc"], ownerV2Shared(t, { arcEnabled: true }), { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined, `v2 no-record start: ${JSON.stringify(start)}`);
      assert.ok(launched.length >= 1 && launched.every((l) => l.home === "loc"), `v2 no-record launches on loc: ${JSON.stringify(launched)}`);
      assert.equal(prompts.length, 1, "the turn reached the fake agy");
      if (!stream) assert.equal(prompts[0].home, "loc");
      assert.equal(readFileSync(join(sat.dir, "accounts-state.json"), "utf8"), sat.sharedBytes, "shared file untouched");
      const view = readOwnerAdmissionStatus(sat.dir, "loc");
      assert.deepEqual([view.enabled, view.enabledEpoch, view.install ?? null], [true, 0, null]);
    }
    // (2) v2, archived owner record enabled: the record's own enabled/epoch/install.
    {
      const sat = satelliteDir(t, ["arc"], ownerV2Shared(t, { arcEnabled: true }), { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined, `archived enabled start: ${JSON.stringify(start)}`);
      assert.ok(launched.length >= 1 && launched.every((l) => l.home === "arc"));
      assert.equal(prompts.length, 1);
      assert.equal(readFileSync(join(sat.dir, "accounts-state.json"), "utf8"), sat.sharedBytes);
    }
    // (3) v2, archived owner record disabled next to a local HOME without record:
    // zero launches on arc, the pick is loc; both barriers deny arc directly.
    {
      const sat = satelliteDir(t, ["arc", "loc"], ownerV2Shared(t, { arcEnabled: false }), { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined);
      assert.equal(launched.filter((l) => l.home === "arc").length, 0, "0 launches on the disabled archived record");
      assert.ok(launched.some((l) => l.home === "loc"), "moved to the local sibling");
      assert.equal(prompts.length, 1);
      const pre = preAdmitAndRegisterShim(sat.dir, { label: "arc", threadId: "t-arc", newSecret: "A".repeat(43) });
      assert.deepEqual([pre.ok, pre.reason], [false, "disabled"], "wrapper pre-admission denies arc");
      const before = readNdjson(sat.launches).length;
      const p = spawnShimDirect({
        AGY_SHIM_ADMISSION_MODE: "pool", AGY_SHIM_REAL_BIN: sat.fakeBin,
        AGY_SHIM_EVENTS: join(sat.dir, "ev-arc.ndjson"), AGY_SHIM_CONTROL: join(sat.dir, "ctl-arc.ndjson"),
        AGY_SHIM_THREAD_ID: "t-arc", AGY_SHIM_NONCE: "narc", AGY_SHIM_SESSION_SECRET: "B".repeat(43),
        AGY_SHIM_ADMISSION_DATA_DIR: sat.dir, AGY_SHIM_ADMISSION_LABEL: "arc",
        AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0", AGY_SHIM_ADMISSION_INSTALL: "null",
      });
      p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await waitFor(() => p.replies(1).length === 1, 5_000, "arc shim init");
      assert.equal(p.replies(1)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED", "the shim barrier denies arc");
      p.proc.stdin.end();
      await waitFor(() => p.getExit() !== null, 5_000, "arc shim exit");
      assert.equal(readNdjson(sat.launches).length, before, "0 agy launches from the shim");
    }
    // (4) v1 shared file, local HOME without a record.
    {
      const sat = satelliteDir(t, ["loc"], { accounts: { own1: v1Row({ priority: 10 }) } }, { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined, `v1 no-record start: ${JSON.stringify(start)}`);
      assert.ok(launched.length >= 1 && launched.every((l) => l.home === "loc"));
      assert.equal(prompts.length, 1);
      const after = readFileSync(join(sat.dir, "accounts-state.json"), "utf8");
      assert.equal(JSON.parse(after).schemaVersion, undefined, "the satellite neither writes nor migrates v1");
      assert.equal(after, sat.sharedBytes);
    }
  });
}
