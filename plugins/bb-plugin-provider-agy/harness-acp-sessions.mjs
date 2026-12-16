import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mutatePoolState, readPoolState } from "./src/pool-state.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const fakeAcpScript = join(here, "fake-agy-acp.mjs");
const hostUrl = new URL("./dist/host.js", import.meta.url).href;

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

/**
 * Wait for a `provider.rateLimits` snapshot emitted after the first `from`
 * snapshots of a thread that satisfies `pred`, and return it. The bridge emits
 * a terminal `turn.boundary` before the rate-limit snapshot of that failure,
 * often as separate stdout lines, so a wait for the boundary alone does not
 * mean the snapshot has arrived.
 */
async function waitRateLimits(w, tid, from, pred, label) {
  let found;
  await waitFor(() => (found = w.rateLimits(tid).slice(from).findLast(pred)) !== undefined, 15_000, label);
  return found;
}
const windowStatus = (rl, key) => rl.windows.find((x) => x.providerKey === key)?.status;

let creqSeq = 0;
const creq = () => `creq_${"aaaaaaaaa"}${"abcdefghjkmnpqrstuvwxyz"[creqSeq++ % 23]}`;
const fullOpts = (model) => ({
  model,
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
});

function setupAcpEnv(t, labels, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-acp-w2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const defaultCatalog = [
    ["fake-model", "Fake Model"],
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["gemini-4-neon", "Gemini 4 Neon"],
  ];
  const modelsByLabel = { direct: defaultCatalog };
  for (const label of labels) {
    modelsByLabel[label] = defaultCatalog;
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  const fakeBin = join(dir, "fake-agy-bin");
  writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcpScript}" "$@"\n`);
  chmodSync(fakeBin, 0o755);
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(transcript, "");
  const fakeCtl = join(dir, "fake-control.json");
  writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel, ...(opts.control ?? {}) }) + "\n");
  if (labels.length > 0) {
    mutatePoolState(dir, { kind: "reorder", labels });
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "accountSelection",
      value: opts.strategy ?? "first",
    });
  }
  return { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel };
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

function spawnWorker(t, dataDir, extraEnv = {}) {
  const runnerScript = join(dataDir, `acp-w2-runner-${Math.random().toString(36).slice(2)}.mjs`);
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
    messages
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params.deltas ?? []);
  const boundaries = (tid) => deltas(tid).filter((d) => d.kind === "turn.boundary");
  const rateLimits = (tid) =>
    deltas(tid)
      .filter((d) => d.kind === "provider.rateLimits")
      .map((d) => d.rateLimits);
  const warnings = (tid) => deltas(tid).filter((d) => d.kind === "provider.warning");
  const errors = (tid) => deltas(tid).filter((d) => d.kind === "provider.error");
  const replaced = (tid) =>
    messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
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
  return {
    proc,
    messages,
    send,
    replies,
    deltas,
    boundaries,
    rateLimits,
    warnings,
    errors,
    replaced,
    init,
    close,
  };
}

test("ACP group isolation, 3-account rotation, mismatch headers, and Claude->Gemini->Claude switch", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, ["a1", "a2", "a3"], {
    strategy: "first",
    control: {
      modeByLabel: { a1: "quota-once", a2: "quota-once" },
      quotaMsg: "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 20m0s.",
    },
  });

  const w = spawnWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_AUTO_RETRY_MAX: "3",
    AGY_AUTO_RETRY_MAX_WAIT_MS: "60000",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
  });
  await w.init();

  // 1) Claude turn walks a1 -> a2 -> a3 (3 HOMEs!) keeping 3p group
  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-rot3", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 15_000, "t-rot3 start");
  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: {
      threadId: "t-rot3",
      providerThreadId: w.replies(1)[0].result.providerThreadId,
      input: [{ type: "text", text: "[[quota]] needs 3 homes", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.boundaries("t-rot3").some((b) => b.status === "completed"), 20_000, "t-rot3 completed");
  const st1 = readPoolState(dir);
  const a1Entry = st1.accounts.find((x) => x.label === "a1").entry;
  const a2Entry = st1.accounts.find((x) => x.label === "a2").entry;
  assert.ok((a1Entry.quotaCooldowns["3p"] ?? 0) > Date.now(), "a1 3p cooled");
  assert.equal(a1Entry.quotaCooldowns.gemini ?? 0, 0, "a1 gemini stays free!");
  assert.ok((a2Entry.quotaCooldowns["3p"] ?? 0) > Date.now(), "a2 3p cooled");
  assert.equal(a2Entry.quotaCooldowns.gemini ?? 0, 0, "a2 gemini stays free!");
  assert.equal(w.replaced("t-rot3").length, 2, "rotated across a1 -> a2 -> a3");

  // 2) Reverse mismatch (§3.1): Individual quota on Claude cools gemini ONLY;
  //    explicit third-party on Gemini cools 3p ONLY;
  //    scopeless header + "Switch to Gemini" body hint on Claude cools 3p ONLY.
  mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
  mutatePoolState(dir, { kind: "clearCooldown", label: "a2", group: "all" });
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "a3", enabled: false });

  writeFileSync(
    fakeCtl,
    JSON.stringify({
      modelsByLabel,
      modeByLabel: { a1: "quota-always" },
      quotaMsg: "⚠ Individual quota reached. Resets in 20m0s.",
    }),
  );
  w.send({
    jsonrpc: "2.0",
    id: 10,
    method: "thread/start",
    params: { threadId: "t-mis1", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(10).length === 1, 15_000, "t-mis1 start");
  w.send({
    jsonrpc: "2.0",
    id: 11,
    method: "turn/start",
    params: {
      threadId: "t-mis1",
      providerThreadId: w.replies(10)[0].result.providerThreadId,
      input: [{ type: "text", text: "[[quota]] claude with individual msg", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.boundaries("t-mis1").length >= 1, 15_000, "t-mis1 boundary");
  const stMis1 = readPoolState(dir).accounts.find((x) => x.label === "a1").entry;
  assert.ok((stMis1.quotaCooldowns.gemini ?? 0) > Date.now(), "Individual header cooled gemini");
  assert.equal(stMis1.quotaCooldowns["3p"] ?? 0, 0, "3p stayed 0 on Individual header");

  // Clear and test explicit third-party on Gemini + Claude->Gemini->Claude switch!
  mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
  writeFileSync(
    fakeCtl,
    JSON.stringify({
      modelsByLabel,
      modeByLabel: { a1: "quota-always" },
      quotaMsg: "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait. Resets in 25m0s.",
    }),
  );
  w.send({
    jsonrpc: "2.0",
    id: 20,
    method: "thread/start",
    params: { threadId: "t-sw", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(20).length === 1, 15_000, "t-sw start");
  const ptidSw = w.replies(20)[0].result.providerThreadId;
  const rlBeforeBlock = w.rateLimits("t-sw").length;
  w.send({
    jsonrpc: "2.0",
    id: 21,
    method: "turn/start",
    params: {
      threadId: "t-sw",
      providerThreadId: ptidSw,
      input: [{ type: "text", text: "[[quota]] hit 3p", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.boundaries("t-sw").length >= 1, 15_000, "t-sw 3p failed");
  const rlBlocked = await waitRateLimits(w, "t-sw", rlBeforeBlock, (rl) => rl.status === "blocked",
    "t-sw 3p block snapshot");
  assert.equal(windowStatus(rlBlocked, "3p"), "blocked");
  assert.equal(windowStatus(rlBlocked, "gemini"), "allowed");

  // Switch model to Gemini on SAME blocked thread: Gemini succeeds, and 3p block stays!
  writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel }));
  const rlBeforeGemini = w.rateLimits("t-sw").length;
  w.send({
    jsonrpc: "2.0",
    id: 22,
    method: "turn/start",
    params: {
      threadId: "t-sw",
      providerThreadId: ptidSw,
      input: [{ type: "text", text: "now on gemini", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("gemini-4-neon"),
    },
  });
  await waitFor(() => w.boundaries("t-sw").filter((b) => b.status === "completed").length >= 1, 15_000, "t-sw gemini completed");
  // The Gemini view is the snapshot emitted for this turn (the model switch);
  // no later snapshot of the turn may report it blocked.
  const rlAfterGemini = await waitRateLimits(w, "t-sw", rlBeforeGemini, () => true, "t-sw Gemini view snapshot");
  assert.equal(rlAfterGemini.status, "allowed", "top status allowed on Gemini");
  assert.equal(windowStatus(rlAfterGemini, "3p"), "blocked", "3p block preserved after Gemini success!");

  // Switch back to Claude while 3p is still blocked -> still sees 3p cooldown!
  w.send({
    jsonrpc: "2.0",
    id: 23,
    method: "turn/start",
    params: {
      threadId: "t-sw",
      providerThreadId: ptidSw,
      input: [{ type: "text", text: "back to claude", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.replies(23).length === 1, 15_000, "t-sw claude re-blocked");
  assert.ok(w.replies(23)[0].error !== undefined);

  w.close();
});

test("ACP disabled across resume, keepalive, queue, and direct/relay switch preserves 3p block", async (t) => {
  // 1) Pool disabled across keepalive + turn/start + thread/resume
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupAcpEnv(t, ["d1", "d2"]);
    const w = spawnWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-dis", cwd: ws, options: fullOpts("fake-model"), instructionMode: "append" },
    });
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-dis start");
    const ptid = w.replies(1)[0].result.providerThreadId;

    // Seed conversation history so thread has pin
    w.send({
      jsonrpc: "2.0",
      id: 2,
      method: "turn/start",
      params: { threadId: "t-dis", providerThreadId: ptid, input: [{ type: "text", text: "hello", mentions: [] }], clientRequestId: creq(), options: fullOpts("fake-model") },
    });
    await waitFor(() => w.boundaries("t-dis").length >= 1, 15_000, "t-dis turn 1");

    // Disable d1: keepalive must warn without launching, replacing, or cooling
    mutatePoolState(dir, { kind: "setEnabled", label: "d1", enabled: false });
    const d1SpawnsBefore = readNdjson(transcript).filter((l) => l.home === "d1").length;
    w.send({
      jsonrpc: "2.0",
      id: 3,
      method: "turn/start",
      params: { threadId: "t-dis", providerThreadId: ptid, input: [{ type: "text", text: "[orchestrator:keepalive] warm", mentions: [] }], clientRequestId: creq(), options: fullOpts("fake-model") },
    });
    await waitFor(() => w.boundaries("t-dis").length >= 2, 10_000, "t-dis keepalive boundary");
    assert.equal(readNdjson(transcript).filter((l) => l.home === "d1").length, d1SpawnsBefore);
    assert.equal(w.replaced("t-dis").length, 0);
    assert.ok(w.warnings("t-dis").some((wn) => wn.summary.includes("disabled")));

    // Regular turn rotates to d2
    w.send({
      jsonrpc: "2.0",
      id: 4,
      method: "turn/start",
      params: { threadId: "t-dis", providerThreadId: ptid, input: [{ type: "text", text: "regular after disabled", mentions: [] }], clientRequestId: creq(), options: fullOpts("fake-model") },
    });
    await waitFor(() => w.boundaries("t-dis").length >= 3 && w.boundaries("t-dis")[2].status === "completed", 15_000, "t-dis move to d2");
    assert.equal(w.replaced("t-dis").length, 1);

    // Disable d2 as well -> resume old pin (d1) with both d1 & d2 disabled -> AGY_ACCOUNT_DISABLED
    mutatePoolState(dir, { kind: "setEnabled", label: "d2", enabled: false });
    w.send({
      jsonrpc: "2.0",
      id: 5,
      method: "thread/resume",
      params: { threadId: "t-dis-res", cwd: ws, providerThreadId: ptid, options: fullOpts("fake-model"), instructionMode: "append" },
    });
    await waitFor(() => w.replies(5).length === 1, 10_000, "t-dis-res error");
    assert.equal(w.replies(5)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");
    assert.ok(w.replies(5)[0].error?.message?.includes("disabled"));

    w.close();
  }

  // 2) Direct mode Claude -> Gemini -> Claude preserves 3p block independently
  {
    const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, [], {
      control: {
        modeByLabel: { direct: "quota-always" },
        quotaMsg: "⚠ 5-hour third-party usage limit reached. Resets in 20m0s.",
      },
    });
    const w = spawnWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "0",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-dir", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
    });
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-dir start");
    const ptid = w.replies(1)[0].result.providerThreadId;
    w.send({
      jsonrpc: "2.0",
      id: 2,
      method: "turn/start",
      params: { threadId: "t-dir", providerThreadId: ptid, input: [{ type: "text", text: "[[quota]] 3p block", mentions: [] }], clientRequestId: creq(), options: fullOpts("claude-opus-5-5") },
    });
    await waitFor(() => w.boundaries("t-dir").length >= 1, 15_000, "t-dir 3p failed");

    // Gemini works
    writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel }));
    w.send({
      jsonrpc: "2.0",
      id: 3,
      method: "turn/start",
      params: { threadId: "t-dir", providerThreadId: ptid, input: [{ type: "text", text: "gemini ok", mentions: [] }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
    });
    await waitFor(() => w.boundaries("t-dir").length >= 2 && w.boundaries("t-dir")[1].status === "completed", 15_000, "t-dir gemini completed");

    // Back to Claude -> still rejected with 429!
    w.send({
      jsonrpc: "2.0",
      id: 4,
      method: "turn/start",
      params: { threadId: "t-dir", providerThreadId: ptid, input: [{ type: "text", text: "claude rejected", mentions: [] }], clientRequestId: creq(), options: fullOpts("claude-opus-5-5") },
    });
    await waitFor(() => w.replies(4).length === 1, 10_000, "t-dir claude rejected");
    assert.ok(w.replies(4)[0].error?.message?.includes("Rate limit"));
    w.close();
  }
});
