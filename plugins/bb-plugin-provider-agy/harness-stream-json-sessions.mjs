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
import { fileURLToPath } from "node:url";
import { mutatePoolState, readPoolState } from "./src/pool-state.ts";
import { readAccountsRouting } from "./src/pool-routing.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const bridgeUrl = new URL("./dist/host.js", import.meta.url).href;
let creqSeq = 0;
const creq = () => `creq_${"bbbbbbbbb"}${"abcdefghjkmnpqrstuvwxyz"[creqSeq++ % 23]}`;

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

function makeFakeStreamJsonBin(dir) {
  const script = join(dir, "fake-sj-bin.mjs");
  const wrapper = join(dir, "fake-sj-agy");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const txFile = process.env.SJ_FAKE_TRANSCRIPT;
const ctlFile = process.env.SJ_FAKE_CONTROL;
const homeLabel = basename(process.env.HOME || "") || "direct";
const convArgIdx = process.argv.indexOf("--conversation");
const convId = convArgIdx !== -1 ? process.argv[convArgIdx + 1] : "conv-" + homeLabel + "-" + process.pid;
const tx = (obj) => {
  if (txFile) appendFileSync(txFile, JSON.stringify({ home: homeLabel, argv: process.argv.slice(2), env: { HOME: process.env.HOME, HTTPS_PROXY: process.env.HTTPS_PROXY ?? null }, ...obj }) + "\\n");
};
const ctl = () => {
  if (!ctlFile || !existsSync(ctlFile)) return {};
  try { return JSON.parse(readFileSync(ctlFile, "utf8")); } catch { return {}; }
};

if (process.argv.includes("-p") && process.argv[process.argv.indexOf("-p") + 1] === "/usage") {
  const usageMap = ctl().usageByLabel ?? {};
  const payload = usageMap[homeLabel] !== undefined ? usageMap[homeLabel] : {};
  process.stdout.write(JSON.stringify(payload) + "\\n");
  process.exit(0);
}

tx({ event: "spawn", convId });
process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId, init: { model: "fake-model", cwd: process.cwd(), tools: [], permission_mode: "full" } }) + "\\n");

let stepIdx = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let parsed;
  try { parsed = JSON.parse(line); } catch { return; }
  const text = parsed?.message?.content ?? "";
  tx({ event: "user", content: text });
  if (text.includes("[[hold]]")) {
    const rel = ctl().releaseFile;
    while (rel && !existsSync(rel)) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const errText = ctl().errorOnce?.[homeLabel];
  if (errText) {
    process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: convId, status: "ERROR", response: null, num_turns: 1, error: errText } }) + "\\n");
    return;
  }
  const replyText = "ok:" + homeLabel + ":" + text.slice(0, 40);
  process.stdout.write(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: ++stepIdx,
      state: "DONE",
      step_type: "agent_response",
      text_delta: replyText,
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: convId,
      status: "SUCCESS",
      response: replyText,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  }) + "\\n");
});
`,
  );
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function setupSjEnv(t, labels, strategy = "first") {
  const dir = mkdtempSync(join(tmpdir(), "agy-sj-w2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  const fakeBin = makeFakeStreamJsonBin(dir);
  const transcript = join(dir, "sj-transcript.ndjson");
  writeFileSync(transcript, "");
  const ctlFile = join(dir, "sj-control.json");
  writeFileSync(ctlFile, "{}\n");
  if (labels.length > 0) {
    mutatePoolState(dir, { kind: "reorder", labels });
    mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: strategy });
  }
  return { dir, ws, fakeBin, transcript, ctlFile };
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

const fullOpts = (model = "gemini-4-neon") => ({
  model,
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
});

function spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, extraEnv = {}) {
  const runner = join(dir, `sj-worker-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    runner,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(bridgeUrl)};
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
      SJ_FAKE_TRANSCRIPT: transcript,
      SJ_FAKE_CONTROL: ctlFile,
      ...extraEnv,
    },
  });
  t.after(() => { try { proc.kill("SIGKILL"); } catch {} });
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
    messages
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params.deltas ?? []);
  const boundaries = (tid) => deltas(tid).filter((d) => d.kind === "turn.boundary");
  const errors = (tid) => deltas(tid).filter((d) => d.kind === "provider.error");
  const rateLimits = (tid) =>
    deltas(tid)
      .filter((d) => d.kind === "provider.rateLimits")
      .map((d) => d.rateLimits);
  const replaced = (tid) =>
    messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
  const identities = (tid) =>
    messages.filter((m) => m.method === "thread/identity" && m.params?.threadId === tid);
  return {
    proc,
    messages,
    send,
    replies,
    deltas,
    boundaries,
    errors,
    rateLimits,
    replaced,
    identities,
    close: () => proc.kill("SIGTERM"),
  };
}

test("stream-json: ACK->stdin.write disabled barrier with sibling preserves FIFO without false handoff & updates routing stats once", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["s1", "s2"], "first");
  const releaseFile = join(dir, "release");
  writeFileSync(ctlFile, JSON.stringify({ releaseFile }));

  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, { AGY_ACCOUNTS: "1" });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");

  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: { threadId: "t-fifo", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  const oldPtid = w.replies(2)[0].result.providerThreadId;

  // Turn 1 runs and holds on releaseFile
  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: oldPtid, input: [{ type: "text", text: "[[hold]] turn 1" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => readNdjson(transcript).some((l) => l.event === "user" && l.content.includes("[[hold]]")), 10_000, "turn 1 reached s1");

  // Turn 2 and Turn 3 arrive and get early ACK while turn 1 is still active on s1
  w.send({
    jsonrpc: "2.0",
    id: 4,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: oldPtid, input: [{ type: "text", text: "queued second exact" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  w.send({
    jsonrpc: "2.0",
    id: 5,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: oldPtid, input: [{ type: "text", text: "queued third exact" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => w.replies(4).length === 1 && w.replies(5).length === 1, 5_000, "early ACKs");

  // Disable s1 BEFORE releasing turn 1!
  mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: false });
  writeFileSync(releaseFile, "go");

  // Turn 1 settles on s1, then queued turns 2 & 3 move cleanly onto s2 WITHOUT writing to old s1 child
  await waitFor(() => w.boundaries("t-fifo").length >= 3, 15_000, "all 3 turns settled");

  const s1Users = readNdjson(transcript).filter((l) => l.home === "s1" && l.event === "user").map((l) => l.content);
  const s2Users = readNdjson(transcript).filter((l) => l.home === "s2" && l.event === "user").map((l) => l.content);
  assert.equal(s1Users.length, 1, "disabled s1 never received queued turn 2 or 3");
  assert.deepEqual(s2Users, ["queued second exact", "queued third exact"], "FIFO preserved & NO false handoff on unsent turns");

  const rep = w.replaced("t-fifo");
  assert.equal(rep.length, 1);
  assert.equal(rep[0].params.contextLost, true);

  const ids = w.identities("t-fifo");
  assert.equal(ids.length, 2, "old + new identity emitted");
  const newPtid = ids[1].params.providerThreadId;
  assert.notEqual(newPtid, oldPtid);
  const pins = JSON.parse(readFileSync(join(dir, "conversations-state.json"), "utf8")).conversations;
  assert.equal(pins[oldPtid], "s1", "old pin stays on s1");
  assert.equal(pins[newPtid], "s2", "new pin recorded on new identity");

  // Routing minuteCounts for s2 increased once per actual dispatch (2 dispatches on s2)
  const routing = readAccountsRouting(dir);
  const s2GeminiCounts = Object.values(routing.activity.s2?.gemini?.minuteCounts ?? {}).reduce((a, b) => a + b, 0);
  assert.equal(s2GeminiCounts, 2);

  // Without sibling: disable s2 too while idle -> next turn fails cleanly with AGY_ACCOUNT_DISABLED,
  // 1 failed boundary, settlesTurn: false, NO rateLimits, NO fallback, resume fails with data.code!
  mutatePoolState(dir, { kind: "setEnabled", label: "s2", enabled: false });
  w.send({
    jsonrpc: "2.0",
    id: 6,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: newPtid, input: [{ type: "text", text: "turn 4 no sibling" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => w.boundaries("t-fifo").length >= 4, 10_000, "turn 4 failed");
  const lastErr = w.errors("t-fifo").at(-1);
  assert.equal(lastErr.errorInfo?.providerCode, "AGY_ACCOUNT_DISABLED");
  assert.equal(lastErr.settlesTurn, false);
  assert.equal(w.rateLimits("t-fifo").length, 0, "no rateLimits snapshot on disabled");

  const pinsAfterFail = JSON.parse(readFileSync(join(dir, "conversations-state.json"), "utf8")).conversations;
  assert.equal(pinsAfterFail[newPtid], "s2", "pin preserved after disabled failure");

  w.send({
    jsonrpc: "2.0",
    id: 7,
    method: "thread/resume",
    params: { threadId: "t-res-disabled", cwd: ws, providerThreadId: newPtid, options: fullOpts("gemini-4-neon"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(7).length === 1, 10_000, "resume error");
  assert.equal(w.replies(7)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");
  w.close();
});

test("stream-json: direct/relay empty pool + Claude->Gemini->Claude preserves 3p block", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, []);
  const directHome = join(dir, "direct-home");
  mkdirSync(directHome, { recursive: true });
  writeFileSync(
    ctlFile,
    JSON.stringify({
      errorOnce: {
        "direct-home": "⚠ 5-hour third-party usage limit reached. Resets in 20m0s.",
      },
    }),
  );
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
    HOME: directHome,
    AGY_ACCOUNTS: "1", // empty pool -> direct fallback
    AGY_AUTO_RETRY_MAX: "0",
  });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");

  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: { threadId: "t-sj-dir", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  const ptidDir = w.replies(2)[0].result.providerThreadId;

  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: { threadId: "t-sj-dir", providerThreadId: ptidDir, input: [{ type: "text", text: "hit 3p" }], clientRequestId: creq(), options: fullOpts("claude-opus-5-5") },
  });
  await waitFor(() => w.boundaries("t-sj-dir").length >= 1, 10_000, "3p fail");
  const rl1 = w.rateLimits("t-sj-dir").at(-1);
  assert.equal(rl1.status, "blocked");
  assert.equal(rl1.windows.find((x) => x.providerKey === "3p").status, "blocked");

  // Clear fake control error and run Gemini turn -> succeeds and leaves 3p window blocked
  writeFileSync(ctlFile, "{}");
  w.send({
    jsonrpc: "2.0",
    id: 4,
    method: "turn/start",
    params: { threadId: "t-sj-dir", providerThreadId: ptidDir, input: [{ type: "text", text: "switch to gemini" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => w.boundaries("t-sj-dir").length >= 2, 10_000, "gemini completed");
  assert.equal(w.boundaries("t-sj-dir").at(-1).status, "completed");
  const rl2 = w.rateLimits("t-sj-dir").at(-1);
  assert.equal(rl2.status, "allowed");
  assert.equal(rl2.windows.find((x) => x.providerKey === "3p").status, "blocked");
  w.close();
});

test("stream-json r5 §3.4 п. 5: thread/start applies the model catalog layer; thread/resume with a pin checks the owner by the session model's group", async (t) => {
  const { markAccountQuotaCooldown, loadLedger, saveLedger } = await import("./src/accounts.ts");
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["s1", "s2"], "first");
  const now = Date.now();
  // s1 is first by position but its catalog confirms it lacks pro-x; s2 offers it.
  writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({
    accounts: {
      s1: { raw: [{ id: "claude-opus-5-5", displayName: "Opus" }], families: ["claude-opus-5-5"], unsupported: {}, atMs: now },
      s2: { raw: [{ id: "claude-opus-5-5", displayName: "Opus" }, { id: "pro-x", displayName: "Pro X" }],
        families: ["claude-opus-5-5", "pro-x"], unsupported: {}, atMs: now },
    },
  }));
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, { AGY_ACCOUNTS: "1", AGY_QUOTA_PROBE: "0" });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");
  const homeOfTurn = (text) => readNdjson(transcript).find((l) => l.event === "user" && l.content === text)?.home;
  const turn = async (id, tid, ptid, text, model) => {
    w.send({
      jsonrpc: "2.0", id, method: "turn/start",
      params: { threadId: tid, providerThreadId: ptid, input: [{ type: "text", text }], clientRequestId: creq(), options: fullOpts(model) },
    });
    await waitFor(() => homeOfTurn(text) !== undefined, 10_000, `turn ${text}`);
    return homeOfTurn(text);
  };

  // (1) thread/start picks through the catalog layer: s2, not the first-by-position s1.
  w.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "t-cat", cwd: ws, options: fullOpts("pro-x"), instructionMode: "append" } });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start pro-x");
  assert.equal(await turn(3, "t-cat", w.replies(2)[0].result.providerThreadId, "catalog turn", "pro-x"), "s2",
    "the catalog layer excludes s1 for pro-x");

  // (2) a Claude conversation pinned to s1; s1 then cools for Gemini only.
  w.send({ jsonrpc: "2.0", id: 4, method: "thread/start", params: { threadId: "t-pin", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" } });
  await waitFor(() => w.replies(4).length === 1, 10_000, "start claude");
  const pinned = w.replies(4)[0].result.providerThreadId;
  assert.equal(await turn(5, "t-pin", pinned, "pin turn", "claude-opus-5-5"), "s1");
  await waitFor(() => JSON.parse(readFileSync(join(dir, "conversations-state.json"), "utf8")).conversations?.[pinned] === "s1",
    5_000, "pin on s1");
  await waitFor(() => w.boundaries("t-pin").length >= 1, 10_000, "pin turn settled");
  const ledger = loadLedger(dir);
  markAccountQuotaCooldown(ledger, "s1", Date.now() + 3_600_000, "⚠ Individual quota reached. Resets in 1h.", "gemini-4-neon");
  saveLedger(dir, ledger);
  assert.ok((loadLedger(dir).accounts.s1.quotaCooldowns?.gemini ?? 0) > Date.now(), "s1 cools for Gemini");
  assert.equal(loadLedger(dir).accounts.s1.quotaCooldowns?.["3p"] ?? 0, 0, "3P stays free");
  // Resume with the Claude model: the owner is free for 3P, so the conversation stays on s1
  // (main checked the owner before the session model was set — by the default group — and moved it).
  w.send({ jsonrpc: "2.0", id: 6, method: "thread/resume",
    params: { threadId: "t-pin-res", cwd: ws, providerThreadId: pinned, options: fullOpts("claude-opus-5-5"), instructionMode: "append" } });
  await waitFor(() => w.replies(6).length === 1, 10_000, "resume");
  assert.equal(w.replies(6)[0].error, undefined);
  assert.equal(w.replaced("t-pin-res").length, 0, "no move on resume");
  const resumed = w.replies(6)[0].result.providerThreadId ?? pinned;
  assert.equal(await turn(7, "t-pin-res", resumed, "resumed turn", "claude-opus-5-5"), "s1", "the resumed Claude turn runs on the owner");
  w.close();
});
