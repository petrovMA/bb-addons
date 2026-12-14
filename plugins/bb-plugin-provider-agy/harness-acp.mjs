/**
 * ACP transport harness: drives the built dist/host.js wrapper in-process
 * against fake-agy-acp.mjs. Covers spec §11: pool+sticky, quota rotation
 * with handoff, whole-pool cooldown → rateLimits+retry, resume on a cooled
 * owner, turn/start on a cooled session, compact fallback (2 stages),
 * artifact guardrail+nudge, hanging interaction resolution, two parallel
 * threads on one account.
 *
 * Usage: node harness-acp.mjs
 */
import { mkdirSync, readdirSync, writeFileSync, chmodSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";
import { mutatePoolState } from "./src/pool-state.ts";
installTeardown();

const root = trackedMkdtemp(join(tmpdir(), "agy-acp-"));
const workspace = join(root, "ws");
mkdirSync(workspace, { recursive: true });
const shim = join(root, "agy-bin");
const fake = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(shim, 0o755);
process.env.AGY_PATH = shim;
process.env.AGY_CLIPROXY = "0";
process.env.AGY_FAKE_TRANSCRIPT = join(root, "transcript.ndjson");
process.env.AGY_FAKE_RECORD_ENV = "HTTPS_PROXY,AGY_DISABLE_SUBAGENTS,AGY_DISABLE_MEMORY";
process.env.AGY_FAKE_QUOTA_MSG = "Quota exhausted; retry later. Resets in 0h0m3s.";
process.env.AGY_FAKE_CONTROL = join(root, "control.json");
writeFileSync(process.env.AGY_FAKE_CONTROL, "{}\n");
const setControl = (obj) => { const c = JSON.parse(readFileSync(process.env.AGY_FAKE_CONTROL, "utf8")); Object.assign(c, obj); writeFileSync(process.env.AGY_FAKE_CONTROL, JSON.stringify(c)); };
process.env.AGY_AUTO_RETRY_MAX = "2";
process.env.AGY_AUTO_RETRY_MAX_WAIT_MS = "900000";
// Legacy scenarios 1..9 below exercise immediate cross-account rotation using
// short 3s/60s test cooldowns; dedicated preserve-context wait scenarios at the
// end unset this override to test the real 15-minute production default.
process.env.AGY_PRESERVE_CONTEXT_MAX_WAIT_MS = "0";
delete process.env.AGY_DISABLE_SUBAGENTS;
delete process.env.AGY_DISABLE_MEMORY;

// Pool accounts a1..a4 (a2 has a proxy).
for (const label of ["a1", "a2", "a3", "a4"]) {
  const cli = join(root, "accounts", label, ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
}
writeFileSync(join(root, "accounts", "a2", "proxy"), "http://proxy-a2:9\n");
mutatePoolState(root, { kind: "reorder", labels: ["a1", "a2", "a3", "a4"] });
mutatePoolState(root, { kind: "setPoolConfig", key: "accountSelection", value: "first" });

const transcriptLines = () =>
  existsSync(join(root, "transcript.ndjson"))
    ? readFileSync(join(root, "transcript.ndjson"), "utf8").split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return {}; } })
    : [];
const prompts = (home) => transcriptLines().filter((l) => l.method === "session/prompt" && l.home === home);
const ptxt0 = (p) => (p?.params?.prompt ?? []).map((b) => b.text ?? "").join("\n");
const news = (home) => transcriptLines().filter((l) => l.method === "session/new" && l.home === home);
const loads = (home) => transcriptLines().filter((l) => l.method === "session/load" && l.home === home);
const setModes = (home) => transcriptLines().filter((l) => l.method === "session/set_mode" && l.home === home);
const ledger = () => {
  const shared = JSON.parse(readFileSync(join(root, "accounts-state.json"), "utf8"));
  let local = {};
  try {
    local = JSON.parse(readFileSync(join(root, "conversations-state.json"), "utf8")).conversations ?? {};
  } catch { /* no local file yet */ }
  return { ...shared, conversations: { ...(shared.conversations ?? {}), ...local } };
};
// Operator-side write: also drop the instance-local files so the shared file is
// the whole truth for the scenario (shadow semantics live in harness-local-state).
const writeShared = (l) => {
  writeFileSync(join(root, "accounts-state.json"), JSON.stringify(l));
  try { unlinkSync(join(root, "accounts-overlay.json")); } catch { /* absent */ }
  try { unlinkSync(join(root, "conversations-state.json")); } catch { /* absent */ }
};
const cool = (label, untilIn) => {
  const l = ledger();
  const until = Date.now() + untilIn;
  const prev = l.accounts[label] ?? {};
  l.accounts[label] = {
    ...prev,
    cooldownUntilMs: until,
    quotaCooldowns: { ...(prev.quotaCooldowns ?? {}), gemini: until, "3p": until },
    cooldownUpdatedAtMs: Date.now(),
    lastError: "test",
  };
  writeShared(l);
};
const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);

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
    try { messages.push(JSON.parse(line)); } catch { messages.push({ __nonJson: line }); }
  }
  return true;
};

const {
  experimental_providerBridge: bridge,
  contextRecoveryHint,
  HANDOFF_FILES_HINT,
} = await import(new URL("./dist/host.js", import.meta.url).href);
bridge.start?.({ pluginId: "provider-agy", dataDir: root, tempDir: root });
const send = (m) => bridge.handleLine(JSON.stringify(m));
const options = { model: "fake-model", permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
let creqN = 0;
const creq = () => `creq_${"aaaaaaaaaa".slice(0, 9)}${"abcdefghjkmnpqrstuvwxyz"[creqN++ % 24]}`;

const deltas = (tid) => messages.filter((m) => m.method === "thread/delta" && m.params.threadId === tid).flatMap((m) => m.params.deltas);
const boundaries = (tid) => deltas(tid).filter((d) => d.kind === "turn.boundary");
const opens = (tid) => deltas(tid).filter((d) => d.kind === "turn.open");
const perrors = (tid) => deltas(tid).filter((d) => d.kind === "provider.error");
const warnings = (tid) => deltas(tid).filter((d) => d.kind === "provider.warning");
const resetsInOpenTurn = (tid) => {
  let open = false;
  let leaked = 0;
  for (const d of deltas(tid)) {
    if (d.kind === "turn.open") open = true;
    else if (d.kind === "turn.boundary") open = false;
    else if (d.kind === "session.reset" && open) leaked += 1;
  }
  return leaked;
};
const rateLimits = (tid) => deltas(tid).filter((d) => d.kind === "provider.rateLimits");
const usages = (tid) => deltas(tid).filter((d) => d.kind === "usage");
const cws = (tid) => deltas(tid).filter((d) => d.kind === "contextWindow");
const replaced = (tid) => messages.filter((m) => m.method === "session/replaced" && m.params.threadId === tid);
const replies = (id) => messages.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
const errors = (tid) => messages.filter((m) => m.method === "error" && m.params?.threadId === tid);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (pred()) return;
    if (Date.now() > deadline) {
      say(`!!! timeout: ${label}`);
      for (const m of messages.slice(-40)) say(JSON.stringify(m).slice(0, 300));
      say("--- transcript ---");
      for (const l of transcriptLines().slice(-40)) say(JSON.stringify(l).slice(0, 300));
      process.exit(2);
    }
    await sleep(40);
  }
}
const threadReqIds = { t1: 1, t2: 10, t3: 50, t4: 51 };
const ptidOf = (tid) => replies(threadReqIds[tid] ?? -1)[0]?.result?.providerThreadId
  ?? messages.filter((m) => m.method === "thread/identity" && m.params.threadId === tid).at(-1)?.params.providerThreadId
  ?? "?";
const start = (id, tid) => send({ jsonrpc: "2.0", id, method: "thread/start", params: { threadId: tid, cwd: workspace, options, instructionMode: "append" } });
const turn = (id, tid, text) => send({ jsonrpc: "2.0", id, method: "turn/start", params: { threadId: tid, providerThreadId: ptidOf(tid), input: [{ type: "text", text, mentions: [] }], clientRequestId: creq(), options } });
const resume = (id, tid, ptid) => send({ jsonrpc: "2.0", id, method: "thread/resume", params: { threadId: tid, cwd: workspace, providerThreadId: ptid, options, instructionMode: "append" } });
const stop = (id, tid, intent = "release") => send({ jsonrpc: "2.0", id, method: "thread/stop", params: { threadId: tid, providerThreadId: ptidOf(tid), intent, activeTurnId: null } });

send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 2, client: { name: "harness", version: "1" }, grammarVersions: [2, 3] } });

const checks = [];
const check = (name, ok, detail = "") => { checks.push([name, ok, detail]); say(`${ok ? "pass" : "FAIL"} ${name} ${detail}`); };

// --- scenario 1: pool + sticky -------------------------------------------
start(1, "t1");
await waitFor(() => replies(1).length === 1 && replies(1)[0].result?.providerThreadId, 20000, "t1 start");
const t1Ptid = replies(1)[0].result.providerThreadId;
turn(2, "t1", "hello");
await waitFor(() => boundaries("t1").length === 1, 20000, "t1 turn");
check("pool/first-spawn-account", news("a1").length === 1 && prompts("a1").length === 1, `a1 new=${news("a1").length} prompt=${prompts("a1").length}`);
check("pool/args-gemini-dir", transcriptLines().some((l) => l.method === "session/new"), "");
check("pool/sticky-ledger", ledger().conversations[t1Ptid] === "a1", JSON.stringify(ledger().conversations));
check("pool/usage-delta", usages("t1").length === 1 && usages("t1")[0].last.totalTokens > 0, JSON.stringify(usages("t1").map((u) => u.last.totalTokens)));
check("pool/context-window-delta", cws("t1").length === 1 && cws("t1")[0].used === 155 && cws("t1")[0].estimated === true, JSON.stringify(cws("t1")));

// --- scenario 2: quota rotation with handoff ------------------------------
turn(3, "t1", "[[quota]] continue the work");
await waitFor(() => boundaries("t1").length === 2 && boundaries("t1")[1].status === "completed", 30000, "rotation completes");
const handoffPrompt = (prompts("a2")[0]?.params?.prompt ?? []).map((b) => b.text ?? "").join("\n");
check("rotation/suppressed-error", perrors("t1").length === 0 && errors("t1").length === 0, `perr=${perrors("t1").length} err=${errors("t1").length}`);
check("rotation/one-open-two-boundaries", opens("t1").length === 2 && boundaries("t1").length === 2, `open=${opens("t1").length} b=${boundaries("t1").length}`);
check("rotation/no-session-reset-inside-open-turn", resetsInOpenTurn("t1") === 0, `leaked=${resetsInOpenTurn("t1")}`);
check("rotation/session-replaced", replaced("t1").some((m) => m.params.contextLost === true), "");
check("rotation/handoff-prompt", handoffPrompt.includes("[quota-rotation-handoff]") && handoffPrompt.includes("continue the work"), handoffPrompt.slice(0, 90));
check("PLUG-534 (H1) dist-host/exports",
  typeof contextRecoveryHint === "function" &&
  typeof HANDOFF_FILES_HINT === "string" &&
  HANDOFF_FILES_HINT.includes("$BB_THREAD_STORAGE/HANDOFF.md") &&
  HANDOFF_FILES_HINT.length <= 600 &&
  contextRecoveryHint(null).includes("bb thread messages $BB_THREAD_ID --limit 15") &&
  contextRecoveryHint("  ").includes("bb thread messages $BB_THREAD_ID --limit 15") &&
  contextRecoveryHint("thr_x").includes("bb thread messages thr_x --limit 15") &&
  contextRecoveryHint(null).length <= 600 &&
  contextRecoveryHint("thr_x").length <= 600,
  `len=${contextRecoveryHint?.("thr_x")?.length}/${HANDOFF_FILES_HINT?.length}`);
check("PLUG-534 (H1) acp/rotation-context-recovery",
  handoffPrompt.includes("CONTEXT RECOVERY") &&
  handoffPrompt.includes("$BB_THREAD_STORAGE/HANDOFF.md") &&
  handoffPrompt.includes("$BB_THREAD_STORAGE") &&
  handoffPrompt.includes("bb thread messages t1 --limit 15") &&
  handoffPrompt.indexOf("WORKING-TREE STATE") !== -1 &&
  handoffPrompt.indexOf("WORKING-TREE STATE") < handoffPrompt.indexOf("CONTEXT RECOVERY") &&
  handoffPrompt.indexOf("CONTEXT RECOVERY") < handoffPrompt.indexOf("NEXT STEP"),
  handoffPrompt.slice(Math.max(0, handoffPrompt.indexOf("WORKING-TREE STATE")), handoffPrompt.indexOf("NEXT STEP") + 20));
check("rotation/cooldown-recorded", (ledger().accounts.a1?.cooldownUntilMs ?? 0) > Date.now(), "");
check("rotation/new-conv-a2", loads("a2").length === 0 && prompts("a2").length >= 1, `a2 loads=${loads("a2").length}`);

// --- scenario 3: whole pool cooled → rateLimits + provider-retry path -----
cool("a2", 60_000); cool("a3", 60_000); cool("a4", 60_000);
setControl({ modeByLabel: { a2: "quota-always" } });
turn(4, "t1", "another turn");
await waitFor(() => perrors("t1").length >= 1, 20000, "whole-pool error");
await sleep(300);
const errDelta = perrors("t1")[0];
check("cool/errorInfo-injected", errDelta.errorInfo?.category === "rate-limit" && errDelta.errorInfo?.httpStatusCode === 429, JSON.stringify(errDelta.errorInfo));
check("cool/rateLimits-blocked", rateLimits("t1").some((d) => d.rateLimits.status === "blocked" && d.rateLimits.windows[0].resetsAtMs > 0), "");
setControl({ modeByLabel: {} });

// --- scenario 4: turn/start on cooled session → rotates then runs ---------
// a2 just failed → cooled by the automaton itself. Ledger cooldowns for a1 already set.
const l4 = ledger(); // make sure a1 cooled too
if ((l4.accounts.a1?.cooldownUntilMs ?? 0) < Date.now()) cool("a1", 60_000);
cool("a3", 200); cool("a4", 200);
await sleep(400); // a3,a4 revive
turn(5, "t1", "after provider retry");
await waitFor(() => boundaries("t1").length >= 3 && boundaries("t1").at(-1).status === "completed", 40000, "post-cooldown turn");
check("cool/retry-rotates-to-revived", news("a3").length + news("a4").length >= 1, `a3=${news("a3").length} a4=${news("a4").length}`);

// --- scenario 5: resume on cooled owner → sibling + handoff on first turn --
const t1bPtid = "fake-old-conv";
cool("a1", 60_000); cool("a2", 60_000); cool("a3", 60_000);
// a4 free
{
  const l = ledger();
  l.conversations[t1bPtid] = "a1";
  writeShared(l);
}
resume(10, "t2", t1bPtid);
await waitFor(() => replies(10).length === 1, 20000, "t2 resume");
check("resume/sibling-start", news("a4").length >= 1 && loads("a1").length === 0, `a4new=${news("a4").length} a1load=${loads("a1").length}`);
check("resume/replaced-announced", replaced("t2").some((m) => m.params.contextLost === true), "");
turn(11, "t2", "first prompt after resume");
await waitFor(() => boundaries("t2").length === 1, 20000, "t2 first turn");
const resumeHandoffPrompt = ptxt0(prompts("a4")[0]);
check("resume/handoff-first-turn", resumeHandoffPrompt.includes("[quota-rotation-handoff]"), "");
check("PLUG-534 (H1) acp/resume-handoff-context-recovery",
  resumeHandoffPrompt.includes("CONTEXT RECOVERY") &&
  resumeHandoffPrompt.includes("bb thread messages t2 --limit 15") &&
  resumeHandoffPrompt.indexOf("WORKING-TREE STATE") < resumeHandoffPrompt.indexOf("CONTEXT RECOVERY") &&
  resumeHandoffPrompt.indexOf("CONTEXT RECOVERY") < resumeHandoffPrompt.indexOf("NEXT STEP"),
  resumeHandoffPrompt.slice(Math.max(0, resumeHandoffPrompt.indexOf("WORKING-TREE STATE")), resumeHandoffPrompt.indexOf("NEXT STEP") + 20));

// --- scenario 6: compact fallback 2 stages ---------------------------------
setControl({ compactMode: "fail" });
send({ jsonrpc: "2.0", id: 20, method: "turn/start", params: { threadId: "t2", providerThreadId: ptidOf("t2"), input: [{ type: "text", text: "/compact", mentions: [{ start: 0, end: 8, resource: { kind: "command", trigger: "/", name: "compact", source: "command", origin: "builtin", label: "/compact", argumentHint: null } }] }], clientRequestId: creq(), options } });
const ptxt = (p) => (p.params.prompt ?? []).map((b) => b.text ?? "").join("\n");
await waitFor(() => prompts("a4").filter((p) => ptxt(p).includes("[compaction-fallback]")).length >= 1, 30000, "summary prompt");
await waitFor(() => prompts("a4").filter((p) => ptxt(p).includes("[compaction-handoff]")).length >= 1, 30000, "seed prompt");
await waitFor(() => boundaries("t2").length >= 3, 30000, "compact boundaries");
const seedText = ptxt(prompts("a4").filter((p) => ptxt(p).includes("[compaction-handoff]"))[0]);
check("compact/summary-then-seed", seedText?.includes("answer to"), seedText?.slice(0, 80));
check("PLUG-534 (H1) acp/compact-seed-handoff-files",
  seedText?.includes("[compaction-handoff]") &&
  seedText.includes("$BB_THREAD_STORAGE/HANDOFF.md") &&
  seedText.includes("$BB_THREAD_STORAGE") &&
  seedText.includes(HANDOFF_FILES_HINT) &&
  seedText.includes("timeout 60 bb thread messages t2 --limit 30"),
  seedText?.slice(0, 420));
check("compact/fresh-conversation", news("a4").length >= 2, `a4new=${news("a4").length}`);
setControl({ compactMode: "ok" });

// --- scenario 7: artifact guardrail + nudge --------------------------------
turn(30, "t2", "[[artifact]] write the file");
await waitFor(() => prompts("a4").filter((p) => ptxt(p).includes("ArtifactMetadata")).length >= 1, 30000, "nudge turn");
check("artifact/nudge-turn", true, "");
// The artifact turn ran a tool call → the meter must be step-normalized, not
// the raw aggregate (regression: a busy turn read "3m / 1m"). t2's usage
// deltas are [handoff, summary, seed, artifact, nudge] — the artifact turn
// is .at(-2). The nudge turn's own delta traffic drains the two last shim
// events, so wait for all five before indexing.
await waitFor(() => cws("t2").length >= 5, 20000, "artifact+nudge cw deltas");
{
  const l = usages("t2").at(-2)?.last;
  const cw = cws("t2").at(-2);
  const want = l ? Math.round((l.inputTokens + l.cachedInputTokens) / 2 + l.outputTokens + l.reasoningOutputTokens) : -1;
  check("pool/context-window-steps", cw?.used === want && cw?.used < (l?.inputTokens ?? 0) + (l?.cachedInputTokens ?? 0),
    `used=${cw?.used} want=${want} us=${JSON.stringify(usages("t2").map((u) => u.last?.inputTokens))} cws=${JSON.stringify(cws("t2").map((c) => c.used))}`);
}
{
  const nudgesBeforeFp = prompts("a4").filter((p) => ptxt(p).includes("ArtifactMetadata")).length;
  const boundsBeforeFp = boundaries("t2").length;
  turn(31, "t2", "[[artifact-read-fp]] inspect source comments");
  await waitFor(() => boundaries("t2").length >= boundsBeforeFp + 1, 20000, "artifact-read-fp turn");
  await sleep(250);
  const nudgesAfterFp = prompts("a4").filter((p) => ptxt(p).includes("ArtifactMetadata")).length;
  check("artifact/no-false-positive-on-read-or-exec", nudgesAfterFp === nudgesBeforeFp, `before=${nudgesBeforeFp} after=${nudgesAfterFp}`);

  turn(32, "t2", "[[artifact-loop]] write loop.txt");
  await waitFor(() => prompts("a4").filter((p) => ptxt(p).includes("/loop.txt on disk now")).length >= 1, 20000, "artifact-loop first nudge");
  await sleep(400);
  const loopNudges = prompts("a4").filter((p) => ptxt(p).includes("/loop.txt on disk now")).length;
  check("artifact/long-prefix-path-and-single-retry-cap", loopNudges === 1, `loopNudges=${loopNudges}`);
}

// --- scenario 8: hanging interaction resolved on release -------------------
// Under "full" the bridge auto-allows; a runtime request needs accept-edits.
const editOptions = { ...options, permissionMode: "accept-edits", permissionScope: "workspace", approvalReviewer: "user", permissionEscalation: "ask" };
threadReqIds.t5 = 40;
send({ jsonrpc: "2.0", id: 40, method: "thread/start", params: { threadId: "t5", cwd: workspace, options: editOptions, instructionMode: "append" } });
await waitFor(() => replies(40).length === 1, 20000, "t5 start");
send({ jsonrpc: "2.0", id: 41, method: "turn/start", params: { threadId: "t5", providerThreadId: ptidOf("t5"), input: [{ type: "text", text: "[[askperm]] do the thing", mentions: [] }], clientRequestId: creq(), options: editOptions } });
const sawInteraction = () => messages.some((m) => m.method === "interaction/request" && m.params?.threadId === "t5");
await waitFor(sawInteraction, 20000, "interaction request");
stop(42, "t5", "release");
await sleep(500);
const lifecycle = messages.find((m) =>
  m.method === "provider/raw" &&
  m.params?.raw?.method === "system/interaction/lifecycle" &&
  m.params?.raw?.params?.threadId === "t5" &&
  m.params?.raw?.params?.interaction?.status === "cancelled");
check("interaction/resolved-on-release", lifecycle !== undefined,
  JSON.stringify(messages.slice(-15).map((m) => (m.method ?? `id:${m.id}`))));

// --- scenario 8b (PLUG-513): resume in accept-edits reapplies set_mode -----
{
  const t5Ptid = ptidOf("t5");
  const t5Acct = ledger().conversations[t5Ptid];
  const txMark = transcriptLines().length;
  threadReqIds.t5r = 45;
  send({
    jsonrpc: "2.0",
    id: 45,
    method: "thread/resume",
    params: { threadId: "t5r", cwd: workspace, providerThreadId: t5Ptid, options: editOptions, instructionMode: "append" },
  });
  await waitFor(() => replies(45).length === 1, 20000, "t5r accept-edits resume");
  send({
    jsonrpc: "2.0",
    id: 46,
    method: "turn/start",
    params: { threadId: "t5r", providerThreadId: ptidOf("t5r"), input: [{ type: "text", text: "post-resume accept-edits", mentions: [] }], clientRequestId: creq(), options: editOptions },
  });
  await waitFor(() => boundaries("t5r").length >= 1 && boundaries("t5r").at(-1).status === "completed", 20000, "t5r accept-edits turn");
  const slice = transcriptLines().slice(txMark);
  const loadIdx = slice.findIndex((l) => l.method === "session/load" && l.params?.sessionId === t5Ptid);
  const modeIdx = slice.findIndex((l, i) => i > loadIdx && l.method === "session/set_mode" && l.params?.sessionId === t5Ptid && l.params?.modeId === "accept-edits");
  const modeDoneIdx = slice.findIndex((l, i) => i > modeIdx && l.__setModeDone === true && l.modeId === "accept-edits" && l.ok === true);
  const promptIdx = slice.findIndex((l, i) => i > loadIdx && l.method === "session/prompt");
  const anyLegacy = slice.some((l) => l.method === "session/set_mode" && (l.params?.modeId === "auto_edit" || l.params?.modeId === "yolo"));
  check(
    "modes/resume-reapplies-accept-edits",
    loadIdx >= 0 && modeIdx > loadIdx && modeDoneIdx > modeIdx && promptIdx > modeDoneIdx && !anyLegacy,
    `acct=${t5Acct} load=${loadIdx} setMode=${modeIdx} done=${modeDoneIdx} prompt=${promptIdx} legacy=${anyLegacy}`,
  );
  stop(47, "t5r", "release");
  await waitFor(() => replies(47).length === 1, 10000, "t5r release");
}

// --- scenario 9: two parallel threads on one account -----------------------
{
  const l = ledger();
  for (const a of ["a1", "a2", "a3", "a4"]) {
    l.accounts[a] = {
      ...(l.accounts[a] ?? {}),
      enabled: true,
      cooldownUntilMs: 0,
      quotaCooldowns: {},
      wholeAccountCooldownUntilMs: 0,
      parkedUntilMs: 0,
      lastError: null,
    };
  }
  writeShared(l);
}
start(50, "t3");
await waitFor(() => replies(50).length === 1, 20000, "t3 start");
start(51, "t4");
await waitFor(() => replies(51).length === 1, 20000, "t4 start");
setControl({ modeByLabel: { a3: "quota-once", a4: "quota-once" } });
const t3acct = Object.entries(ledger().conversations).find(([, v]) => replies(50)[0].result.providerThreadId === undefined) ? null : ledger().conversations[replies(50)[0].result.providerThreadId];
turn(52, "t3", "[[quota]] fails once");
turn(53, "t4", "regular work");
await waitFor(() => boundaries("t4").length >= 1 && boundaries("t4")[0].status === "completed", 30000, "t4 unaffected");
await waitFor(() => boundaries("t3").length >= 1, 30000, "t3 settles");
check("parallel/t4-unbroken", boundaries("t4")[0].status === "completed", `t3acct=${t3acct}`);
setControl({ modeByLabel: {} });

// --- scenario: auth-dead — live turn parks + rotates -----------------------
// a) live turn hits auth_required → account parked, turn replayed on sibling.
setControl({ modeByLabel: {}, compactMode: "ok" });
threadReqIds.t6 = 150;
start(150, "t6");
await waitFor(() => replies(150).length === 1 && replies(150)[0].result?.providerThreadId, 20000, "t6 start");
const t6ptid = replies(150)[0].result.providerThreadId;
const t6acct = ledger().conversations[t6ptid];
setControl({ modeByLabel: { [t6acct]: "auth-dead" } });
turn(151, "t6", "still here?");
await waitFor(() => boundaries("t6").length >= 1 && boundaries("t6").at(-1).status === "completed", 40000, "t6 rotated turn");
check("authdead/parked", ledger().accounts[t6acct]?.parkedReason === "auth-dead" && (ledger().accounts[t6acct]?.cooldownUntilMs ?? 0) > Date.now() + 3_600_000, `acct=${t6acct} pr=${ledger().accounts[t6acct]?.parkedReason}`);
check("authdead/turn-replayed", boundaries("t6").at(-1).status === "completed", "");
check("authdead/replaced-contextLost", replaced("t6").some((m) => m.params.contextLost === true), "");
check("authdead/no-rateLimits-no-perr", rateLimits("t6").length === 0 && perrors("t6").length === 0, `rl=${rateLimits("t6").length} perr=${perrors("t6").length}`);

// b) resume pinned to the parked account → same rotation.
const deadPtid = "fake-dead-conv";
{
  const l = ledger();
  l.conversations[deadPtid] = t6acct;
  writeShared(l);
}
const newsBefore = Object.fromEntries(["a1", "a2", "a3", "a4"].map((h) => [h, news(h).length]));
threadReqIds.t7 = 160;
resume(160, "t7", deadPtid);
await waitFor(() => replies(160).length === 1, 20000, "t7 resume");
await waitFor(() => ["a1", "a2", "a3", "a4"].some((h) => h !== t6acct && news(h).length > newsBefore[h]), 20000, "t7 sibling start");
check("authdead/resume-sibling", true, "");

// d2) resume on a LIVE owner → generic bridge issues a real session/load
// (makes subagents/session-load-injected a non-vacuous check).
const liveT1Ptid = messages
  .filter((m) => m.method === "thread/identity" && m.params?.threadId === "t1")
  .at(-1)?.params?.providerThreadId ?? ptidOf("t1");
threadReqIds.t1r = 165;
resume(165, "t1r", liveT1Ptid);
await waitFor(() => replies(165).length === 1, 20000, "t1r live resume");
await waitFor(() => transcriptLines().some((l) => l.method === "session/load"), 20000, "session/load reaches fake");

// d3) resume replay suppression: the fake streams stored history AFTER the
// session/load response — none of it may reach the new turn's deltas.
turn(166, "t1r", "post-resume prompt");
await waitFor(() => boundaries("t1r").length >= 1 && boundaries("t1r").at(-1).status === "completed", 30000, "t1r post-resume turn");
const t1rText = deltas("t1r").map((d) => (typeof d.text === "string" ? d.text : "")).join("");
check("replay/suppressed", !t1rText.includes("hello") && t1rText.includes("post-resume prompt"), t1rText.slice(0, 120));

// e) central bb setting re-enable: providerOptions.providerSubagentsEnabled=true
// must flip the shim env and the stamped settings.json for that session only.
threadReqIds.t9 = 180;
send({ jsonrpc: "2.0", id: 180, method: "thread/start", params: { threadId: "t9", cwd: workspace, options: { ...options, providerOptions: { providerSubagentsEnabled: true, providerMemoryEnabled: true } }, instructionMode: "append" } });
await waitFor(() => replies(180).length === 1, 20000, "t9 start");
const t9acct = ledger().conversations[ptidOf("t9")];
// Read the stamp now — the all-dead phase re-stamps every account as disabled.
const t9Settings = (() => { try { return JSON.parse(readFileSync(join(root, "accounts", t9acct, ".gemini", "settings.json"), "utf8")); } catch { return {}; } })();
const t9news = transcriptLines().filter((l) => l.method === "session/new" && l.home === t9acct);
const t9envOn = t9news.some((l) => l.__env?.AGY_DISABLE_SUBAGENTS === "0");
const t9envMemOn = t9news.some((l) => l.__env?.AGY_DISABLE_MEMORY === "0");

// c) every account dead → honest pool-exhausted fail, no rotation spam.
setControl({ modeByLabel: { a1: "auth-dead", a2: "auth-dead", a3: "auth-dead", a4: "auth-dead" } });
threadReqIds.t8 = 170;
start(170, "t8");
await waitFor(() => replies(170).length === 1, 20000, "t8 start");
turn(171, "t8", "everyone is dead");
await waitFor(() => boundaries("t8").length >= 1 && boundaries("t8").at(-1).status === "failed", 60000, "t8 pool fail");
const t8last = boundaries("t8").at(-1);
const t8err = t8last?.error?.message ?? perrors("t8").at(-1)?.message ?? "";
check("authdead/pool-exhausted-honest", t8last?.status === "failed" && /re-authenticate|lost its google sign-in/iu.test(t8err), t8err.slice(0, 120));
check("authdead/all-parked", ["a1", "a2", "a3", "a4"].filter((h) => ledger().accounts[h]?.parkedReason === "auth-dead").length >= 3, JSON.stringify(Object.fromEntries(Object.entries(ledger().accounts).map(([k, v]) => [k, v.parkedReason ?? null]))));
check("authdead/no-rateLimits-on-fail", rateLimits("t8").length === 0, "");
setControl({ modeByLabel: {} });

// --- shim materialization ---------------------------------------------------
check("shim/materialized", existsSync(join(root, "acp-shim.mjs")) && readFileSync(join(root, "acp-shim.mjs"), "utf8").includes("NDJSON relay"), "");
check("shim/argv-embedded-path", !transcriptLines().some((l) => JSON.stringify(l).includes("/src/acp-shim.mjs")), "");

// --- native subagents disabled ----------------------------------------------
const sessionReqs = (m) => transcriptLines().filter((l) => l.method === m);
const hasDisabled = (l) => Array.isArray(l.params?.disableBuiltInTools) && l.params.disableBuiltInTools.includes("invoke_subagent");
// Injection happens iff the session resolved subagents OFF (env !== "0"):
// coupling the env record to the injected field is the real invariant.
const envOnLine = (l) => l.__env?.AGY_DISABLE_SUBAGENTS === "0";
check("subagents/session-new-injected", sessionReqs("session/new").length > 0 && sessionReqs("session/new").every((l) => hasDisabled(l) === !envOnLine(l)), `news=${sessionReqs("session/new").length}`);
check("subagents/session-load-injected", sessionReqs("session/load").length > 0 && sessionReqs("session/load").every(hasDisabled), `loads=${sessionReqs("session/load").length}`);
const a1Settings = (() => { try { return JSON.parse(readFileSync(join(root, "accounts", "a1", ".gemini", "settings.json"), "utf8")); } catch { return {}; } })();
check("subagents/settings-stamped", a1Settings.antigravityConfig?.subagentsConfig?.enabled === false && a1Settings.antigravity_config?.subagents_config?.enabled === false, JSON.stringify(a1Settings).slice(0, 200));
check("subagents/disabled-env-default", sessionReqs("session/new").length > 0 && sessionReqs("session/new").every((l) => (l.__env?.AGY_DISABLE_SUBAGENTS ?? "1") === "1" || l.home === t9acct), "");
check("subagents/reenabled-env", t9envOn, `t9acct=${t9acct} t9news=${t9news.length}`);
check("subagents/reenabled-settings", t9Settings.antigravityConfig?.subagentsConfig?.enabled === true && t9Settings.antigravityConfig?.boostCommandDisabled === false, JSON.stringify(t9Settings.antigravityConfig));

// --- native memory disabled -------------------------------------------------
const hasMemDisabled = (l) => Array.isArray(l.params?.disableBuiltInTools) && l.params.disableBuiltInTools.includes("retrieve_memory");
const envMemOnLine = (l) => l.__env?.AGY_DISABLE_MEMORY === "0";
check("memory/session-injected", sessionReqs("session/new").length > 0 && [...sessionReqs("session/new"), ...sessionReqs("session/load")].every((l) => hasMemDisabled(l) === !envMemOnLine(l)), `news=${sessionReqs("session/new").length}`);
check("memory/settings-stamped", a1Settings.antigravityConfig?.memoryConfig?.enabled === false && a1Settings.antigravity_config?.memory_config?.enabled === false, JSON.stringify(a1Settings).slice(0, 200));
check("memory/disabled-env-default", sessionReqs("session/new").every((l) => (l.__env?.AGY_DISABLE_MEMORY ?? "1") === "1" || l.home === t9acct), "");
check("memory/reenabled-env", t9envMemOn, `t9acct=${t9acct} t9news=${t9news.length}`);
check("memory/reenabled-settings", t9Settings.antigravityConfig?.memoryConfig?.enabled === true && t9Settings.antigravity_config?.memory_config?.enabled === true, JSON.stringify(t9Settings.antigravityConfig));

// --- model/list ------------------------------------------------------------
process.env.AGY_FAKE_MODELS_OUT = "";
send({ jsonrpc: "2.0", id: 90, method: "model/list", params: {} });
await waitFor(() => replies(90).length === 1, 20000, "model list");
check("models/answered", replies(90)[0].result?.models?.length >= 1, JSON.stringify(replies(90)[0].result?.models?.map((m) => m.id)));
const ladderModel = (replies(90)[0].result?.models ?? []).find((m) => m.id === "fake-model") ?? replies(90)[0].result?.models?.[0];
const ladderEfforts = (ladderModel?.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort);
check("models/effort-ladder", ladderEfforts.includes("low") && ladderEfforts.includes("medium") && ladderEfforts.includes("high"), JSON.stringify(ladderEfforts));

// --- lifecycle: the §12.3 reaper kills planted orphans and spares the live --
if (existsSync("/proc")) {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const childrenOf = (pid) => {
    const out = [];
    try {
      for (const e of readdirSync("/proc")) {
        if (!/^\d+$/.test(e)) continue;
        try {
          const stat = readFileSync(`/proc/${e}/stat`, "utf8");
          const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).trim().split(" ")[1]);
          if (ppid === pid) out.push(Number(e));
        } catch { /* raced exit */ }
      }
    } catch { /* no /proc */ }
    return out;
  };
  const ppidOf = (pid) => {
    try {
      const m = readFileSync(`/proc/${pid}/status`, "utf8").match(/^PPid:\s*(\d+)$/m);
      return m ? Number(m[1]) : null;
    } catch { return null; }
  };
  const commOf = (pid) => {
    try { return readFileSync(`/proc/${pid}/comm`, "utf8").trim(); } catch { return null; }
  };
  const planted = join(root, "planted");
  mkdirSync(planted, { recursive: true });
  // A stubborn "old" shim: correct basename for the candidate filter, SIGTERM
  // ignored, one detached child — the ladder must reach BOTH (spec §12.3).
  const orphanScript = join(planted, "acp-shim.mjs");
  writeFileSync(orphanScript, `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore", detached: true });
setInterval(() => {}, 1000);
`);
  const planterScript = join(planted, "planter.mjs");
  writeFileSync(planterScript, `
import { spawn } from "node:child_process";
const kid = spawn(process.execPath, [${JSON.stringify(orphanScript)}], { stdio: "ignore" });
process.stdout.write(String(kid.pid));
setInterval(() => {}, 1000);
`);
  const planter = spawn(process.execPath, [planterScript], { stdio: ["ignore", "pipe", "inherit"] });
  let pidText = "";
  planter.stdout.on("data", (d) => { pidText += d.toString(); });
  await waitFor(() => pidText.trim().length > 0, 10000, "planter reports orphan pid");
  const orphanPid = Number(pidText.trim());
  planter.kill("SIGKILL");
  // The planted shim counts as an orphan only once init/systemd adopts it.
  await waitFor(() => {
    const pp = ppidOf(orphanPid);
    return pp !== null && (pp === 1 || commOf(pp) === "systemd");
  }, 10000, "planted shim reparented");
  // The orphan's node bootstrap may lag the reparent; wait for its detached
  // child so the tree check below cannot degenerate into an empty every().
  await waitFor(() => childrenOf(orphanPid).length >= 1, 10000, "planted orphan spawned its child");
  const orphanKids = childrenOf(orphanPid);
  check("lifecycle/planted-orphan", alive(orphanPid) && orphanKids.length >= 1, `pid=${orphanPid} kids=${orphanKids}`);

  // Live probe: a REAL materialized shim owned by this harness — the reaper
  // must leave it alone (its ppid is a live node, not init/systemd).
  const liveShim = spawn(process.execPath, [join(root, "acp-shim.mjs"), "acp"], {
    stdio: ["pipe", "ignore", "inherit"],
    env: { ...process.env, AGY_SHIM_ADMISSION_MODE: "direct", AGY_SHIM_REAL_BIN: shim, AGY_SHIM_THREAD_ID: "live-probe", AGY_DISABLE_SUBAGENTS: "0" },
  });
  // A fresh bridge instance re-runs start() — the reaper inside it must reap
  // the planted orphan tree and ignore every live shim.
  const probe = (await import(new URL("./dist/host.js?reaper-check", import.meta.url).href)).experimental_providerBridge;
  probe.start?.({ pluginId: "provider-agy", dataDir: root, tempDir: root });
  await waitFor(
    () => !alive(orphanPid) && orphanKids.every((p) => !alive(p)),
    30000,
    "reaper kills the planted orphan tree",
  );
  check("lifecycle/reaper-kills-orphan-tree", !alive(orphanPid) && orphanKids.every((p) => !alive(p)), `pid=${orphanPid} kids=${orphanKids.filter(alive)}`);
  check("lifecycle/reaper-spares-live", alive(liveShim.pid), `pid=${liveShim.pid}`);
  liveShim.kill("SIGTERM");
}

// --- PLUG-306 (ревизия 14): compaction internals read their errors --------
// A VALIDATION_REQUIRED/ToS answer to the fallback's internal thread/start
// or thread/resume parks the account and moves the thread to a free
// sibling — never a silent stay on the dead session.
const resetAcpPool = () => {
  for (const a of ["a1", "a2", "a3", "a4"]) {
    mutatePoolState(root, { kind: "unpark", label: a });
    mutatePoolState(root, { kind: "clearCooldown", label: a, group: "all" });
    mutatePoolState(root, { kind: "setEnabled", label: a, enabled: true });
  }
  mutatePoolState(root, { kind: "reorder", labels: ["a1", "a2", "a3", "a4"] });
  mutatePoolState(root, { kind: "setPoolConfig", key: "accountSelection", value: "first" });
  try { unlinkSync(join(root, "accounts-overlay.json")); } catch { /* absent */ }
  try { unlinkSync(join(root, "conversations-state.json")); } catch { /* absent */ }
};
const handoffHomes = () => transcriptLines()
  .filter((l) => l.method === "session/prompt" &&
    (l.params?.prompt ?? []).map((b) => b.text ?? "").join("\n").includes("[compaction-handoff]"))
  .map((l) => l.home);
const compactMention = { start: 0, end: 8, resource: { kind: "command",
  trigger: "/", name: "compact", source: "command", origin: "builtin",
  label: "/compact", argumentHint: null } };
const compactTurn = (id, tid) =>
  send({ jsonrpc: "2.0", id, method: "turn/start", params: { threadId: tid,
    providerThreadId: ptidOf(tid), clientRequestId: creq(), options,
    input: [{ type: "text", text: "/compact", mentions: [compactMention] }] } });

// C1: the seed stage's internal thread/start is refused VALIDATION_REQUIRED
// on the owner — the owner parks and the seed lands on a free sibling.
resetAcpPool();
threadReqIds.t306a = 300;
start(300, "t306a");
await waitFor(() => replies(300).length === 1, 20000, "t306a start");
const t306aBase = news("a1").length;
setControl({ compactMode: "fail", startFailByLabel: { a1: "validation" } });
compactTurn(301, "t306a");
await waitFor(() => ledger().accounts.a1?.parkedReason === "validation-required", 30000, "t306a owner parks");
await waitFor(() => handoffHomes().some((h) => h !== "a1"), 30000, "t306a seed on sibling");
const c1Entry = ledger().accounts.a1 ?? {};
const c1Home = handoffHomes().at(-1);
check("compact/seed-parked-owner", c1Entry.parkedReason === "validation-required" &&
  (c1Entry.cooldownUntilMs ?? 0) > Date.now() + 365 * 24 * 3_600_000 &&
  news("a1").length === t306aBase + 1 && c1Home !== "a1",
  `home=${c1Home} entry=${JSON.stringify(c1Entry).slice(0, 160)} newsA1=${news("a1").length - t306aBase}`);
setControl({ compactMode: "ok", startFailByLabel: {} });

// C2: the seed start fails with a plain error, then the restore's internal
// thread/resume is refused ToS — the owner parks and the fallback moves.
resetAcpPool();
threadReqIds.t306b = 310;
start(310, "t306b");
await waitFor(() => replies(310).length === 1, 20000, "t306b start");
setControl({ compactMode: "fail",
  // seed's session/new takes "generic"; the restore's session/load fails
  // (bridge swallows it) and its session/new fallback answers ToS.
  startFailByLabel: { a1: ["generic", "tos"] }, loadFailByLabel: { a1: "generic" } });
compactTurn(311, "t306b");
await waitFor(() => ledger().accounts.a1?.parkedReason === "tos-disabled", 30000, "t306b owner parks");
await waitFor(() => handoffHomes().some((h) => h !== "a1"), 30000, "t306b seed on sibling");
const c2Entry = ledger().accounts.a1 ?? {};
check("compact/restore-parked-owner", c2Entry.parkedReason === "tos-disabled" &&
  (c2Entry.cooldownUntilMs ?? 0) > Date.now() + 365 * 24 * 3_600_000 &&
  handoffHomes().at(-1) !== "a1",
  `entry=${JSON.stringify(c2Entry).slice(0, 160)} home=${handoffHomes().at(-1)}`);
setControl({ compactMode: "ok", startFailByLabel: {}, loadFailByLabel: {} });

// C3: parked cause and no free sibling — the queued turns fail honestly
// with the reason named.
resetAcpPool();
{
  const l = ledger();
  for (const a of ["a2", "a3", "a4"]) {
    l.accounts[a] = { ...(l.accounts[a] ?? {}), cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000,
      lastError: "x", ineligibleAtMs: 1, parkedReason: "tos-disabled" };
  }
  writeShared(l);
}
threadReqIds.t306c = 320;
start(320, "t306c");
await waitFor(() => replies(320).length === 1, 20000, "t306c start");
setControl({ compactMode: "fail", startFailByLabel: { a1: "validation" } });
compactTurn(321, "t306c");
await waitFor(() => perrors("t306c").some((e) =>
  typeof e.message === "string" && e.message.includes("no free pool account can take over the compaction fallback")), 30000, "t306c honest fail");
check("compact/parked-no-sibling-fails",
  ledger().accounts.a1?.parkedReason === "validation-required" &&
  perrors("t306c").at(-1)?.message.includes("needs Google account verification"),
  perrors("t306c").at(-1)?.message?.slice(0, 140) ?? "none");
setControl({ compactMode: "ok", startFailByLabel: {} });
resetAcpPool();

// C4: §2.3 п.11 — the session/new inside the model-catalog probe reads its
// error too: VALIDATION_REQUIRED parks the maintenance pick and the probe
// answers [] (the honest default list covers the reply).
{
  const probeDir = join(root, "probe-park");
  for (const label of ["p1", "p2"]) {
    const cli = join(probeDir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
  }
  writeFileSync(join(probeDir, "accounts-state.json"), JSON.stringify({ accounts: {
    p1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    p2: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000, lastError: null },
  } }));
  setControl({ modelsFailByLabel: { p1: "injected catalog failure", p2: "injected catalog failure" },
    startFailByLabel: { p1: "validation" } });
  const probeBridge = (await import(new URL("./dist/host.js?plug306-probe", import.meta.url).href)).experimental_providerBridge;
  probeBridge.start?.({ pluginId: "provider-agy", dataDir: probeDir, tempDir: probeDir });
  probeBridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 990, method: "model/list", params: {} }));
  await waitFor(() => messages.some((m) => m.id === 990), 30000, "probe model/list");
  const probeLedger = JSON.parse(readFileSync(join(probeDir, "accounts-state.json"), "utf8")).accounts;
  const probeReply = messages.find((m) => m.id === 990);
  const probeLog = existsSync(join(probeDir, "acp-wrapper.log"))
    ? readFileSync(join(probeDir, "acp-wrapper.log"), "utf8") : "";
  check("models/probe-parks-account", probeLedger.p1?.parkedReason === "validation-required" &&
    probeLedger.p2?.parkedReason === undefined &&
    probeReply?.result?.models?.length === 1 &&
    probeLog.includes("models probe: account p1 parked (validation-required)"),
    `p1=${probeLedger.p1?.parkedReason} p2=${probeLedger.p2?.parkedReason} models=${probeReply?.result?.models?.length}`);
  setControl({ modelsFailByLabel: {}, startFailByLabel: {} });
}

// C5: §2.3 п.12 — a thread/start refused without an account pick is
// journaled: thread id, model, reason. "Not offered" and "all parked"
// variants.
{
  const fresh = { raw: [{ id: "fake-model", displayName: "Fake Model" }],
    families: ["fake-model"], unsupported: {}, atMs: Date.now() };
  writeFileSync(join(root, "accounts-models.json"), JSON.stringify({
    accounts: { a1: fresh, a2: fresh, a3: fresh, a4: fresh } }));
  resetAcpPool();
  const refusedId = 991;
  send({ jsonrpc: "2.0", id: refusedId, method: "thread/start", params: {
    threadId: "t-ref-model", cwd: workspace,
    options: { ...options, model: "ghost-model" }, instructionMode: "append" } });
  await waitFor(() => replies(refusedId).length === 1, 20000, "t-ref-model refused");
  {
    const l = ledger();
    for (const a of ["a1", "a2", "a3", "a4"]) {
      l.accounts[a] = { ...(l.accounts[a] ?? {}), cooldownUntilMs: 0, lastUsedMs: 0, lastError: "x",
        ineligibleAtMs: 1, parkedReason: "tos-disabled" };
    }
    writeShared(l);
  }
  const parkedRefuseId = 992;
  send({ jsonrpc: "2.0", id: parkedRefuseId, method: "thread/start", params: {
    threadId: "t-ref-parked", cwd: workspace, options, instructionMode: "append" } });
  await waitFor(() => replies(parkedRefuseId).length === 1, 20000, "t-ref-parked refused");
  const refuseLog = readFileSync(join(root, "acp-wrapper.log"), "utf8");
  check("journal/unoffered-refused-logged",
    replies(refusedId)[0]?.error?.message === "model ghost-model is not offered by any pool account" &&
    refuseLog.includes("thread t-ref-model: thread/start refused (model ghost-model): model ghost-model is not offered"),
    replies(refusedId)[0]?.error?.message ?? "no error");
  check("journal/parked-refused-logged",
    replies(parkedRefuseId)[0]?.error?.message === "every pool account is parked; clear a parkedReason in accounts-state.json and retry" &&
    refuseLog.includes("thread t-ref-parked: thread/start refused (model fake-model): every pool account is parked"),
    replies(parkedRefuseId)[0]?.error?.message ?? "no error");
  resetAcpPool();
}

// --- Preserve-context short wait (15m default), keepalive skip, session.reset
{
  delete process.env.AGY_PRESERVE_CONTEXT_MAX_WAIT_MS;
  try { unlinkSync(join(root, "accounts-models.json")); } catch {}
  const clearOnceSentinel = (label, name = "q") => {
    try { unlinkSync(join(root, "accounts", label, ".gemini", `.fake-acp-${name}`)); } catch {}
  };

  // P1: >15m quota hit on thread with history rotates immediately, emits 0
  // session.reset deltas while daemonTurnOpen, and preserves partial streamed
  // assistant output inside [quota-rotation-handoff].
  resetAcpPool();
  setControl({ modeByLabel: {}, quotaMsg: "Quota exhausted; retry later. Resets in 20m0s." });
  threadReqIds.tsr = 1010;
  start(1010, "tsr");
  await waitFor(() => replies(1010).length === 1, 20000, "tsr start");
  turn(1011, "tsr", "seed turn");
  await waitFor(() => boundaries("tsr").length === 1, 20000, "tsr turn 1");
  const a2PromptsBeforeSr = prompts("a2").length;
  turn(1012, "tsr", "[[stream-then-quota]] finish the feature");
  await waitFor(() => boundaries("tsr").length === 2 && boundaries("tsr")[1].status === "completed", 30000, "tsr rotated turn 2");
  const srHandoff = ptxt0(prompts("a2")[a2PromptsBeforeSr]);
  check("rotation/gt15m-rotates-immediately", replaced("tsr").length === 1 && resetsInOpenTurn("tsr") === 0,
    `replaced=${replaced("tsr").length} leakedResets=${resetsInOpenTurn("tsr")}`);
  check("rotation/partial-stream-preserved-in-handoff",
    srHandoff.includes("[quota-rotation-handoff]") && srHandoff.includes("partial work before quota"),
    srHandoff.slice(0, 180));

  // P2: [orchestrator:keepalive] NEVER rotates (neither in-flight quota refusal
  // nor pre-cooled sticky account), even when siblings are free and reset > 15m.
  resetAcpPool();
  clearOnceSentinel("a1", "q");
  setControl({ modeByLabel: {}, quotaMsg: "Quota exhausted; retry later. Resets in 48h0m0s." });
  threadReqIds.tka = 1020;
  start(1020, "tka");
  await waitFor(() => replies(1020).length === 1, 20000, "tka start");
  const tkaPtid = ptidOf("tka");
  turn(1021, "tka", "initial work");
  await waitFor(() => boundaries("tka").length === 1, 20000, "tka turn 1");
  const siblingNewsBeforeKa = news("a2").length + news("a3").length + news("a4").length;
  setControl({ modeByLabel: { a1: "quota-once" } });
  turn(1022, "tka", "[orchestrator:keepalive] Проверка кэша. Изменений нет.");
  await waitFor(() => boundaries("tka").length === 2, 20000, "tka keepalive in-flight");
  setControl({ modeByLabel: {} });
  check("keepalive/in-flight-quota-never-rotates",
    replaced("tka").length === 0 &&
    news("a2").length + news("a3").length + news("a4").length === siblingNewsBeforeKa &&
    boundaries("tka")[1].status === "completed" &&
    warnings("tka").length === 1 &&
    (ledger().accounts.a1?.cooldownUntilMs ?? 0) > Date.now() &&
    ledger().conversations[tkaPtid] === "a1",
    `replaced=${replaced("tka").length} warn=${warnings("tka")[0]?.summary ?? "none"}`);

  // a1 is now pre-cooled for 48h while a2..a4 are free: a second keepalive ping
  // skips before hitting the bridge and still keeps tka pinned to tkaPtid on a1.
  const allPromptsBeforeKa2 = transcriptLines().filter((l) => l.method === "session/prompt").length;
  turn(1023, "tka", "  [orchestrator:keepalive] Повторная проверка кэша.");
  await waitFor(() => boundaries("tka").length === 3, 20000, "tka keepalive pre-cooled");
  const allPromptsAfterKa2 = transcriptLines().filter((l) => l.method === "session/prompt").length;
  check("keepalive/pre-cooled-never-rotates",
    replaced("tka").length === 0 &&
    allPromptsAfterKa2 === allPromptsBeforeKa2 &&
    boundaries("tka")[2].status === "completed" &&
    warnings("tka").length === 2,
    `promptsDelta=${allPromptsAfterKa2 - allPromptsBeforeKa2} warnings=${warnings("tka").length}`);

  // P3: In-flight short quota reset (<= 15m) on a thread WITH history waits on
  // the sticky account, resumes the SAME providerThreadId, and replays the
  // original prompt verbatim (no session/replaced, no sibling spawn, no handoff).
  resetAcpPool();
  clearOnceSentinel("a1", "q");
  setControl({ modeByLabel: {}, quotaMsg: "Quota exhausted; retry later. Resets in 0h0m1s." });
  threadReqIds.tpw1 = 1030;
  start(1030, "tpw1");
  await waitFor(() => replies(1030).length === 1, 20000, "tpw1 start");
  const tpw1Ptid = ptidOf("tpw1");
  turn(1031, "tpw1", "establish 20MB context");
  await waitFor(() => boundaries("tpw1").length === 1, 20000, "tpw1 turn 1");
  const a1LoadsBeforePw1 = loads("a1").length;
  const sibNewsBeforePw1 = news("a2").length + news("a3").length + news("a4").length;
  setControl({ modeByLabel: { a1: "quota-once" } });
  turn(1032, "tpw1", "continue with full context preserved");
  await waitFor(() => boundaries("tpw1").length === 2 && boundaries("tpw1")[1].status === "completed", 25000, "tpw1 turn 2 after short wait");
  setControl({ modeByLabel: {} });
  const tpw1ReplayPrompt = ptxt0(prompts("a1").at(-1));
  check("preserve-wait/in-flight-keeps-same-session",
    replaced("tpw1").length === 0 &&
    news("a2").length + news("a3").length + news("a4").length === sibNewsBeforePw1 &&
    loads("a1").length === a1LoadsBeforePw1 + 1 &&
    loads("a1").at(-1)?.params?.sessionId === tpw1Ptid &&
    warnings("tpw1").some((w) => w.summary?.includes("to preserve conversation context")) &&
    tpw1ReplayPrompt === "continue with full context preserved" &&
    !tpw1ReplayPrompt.includes("[quota-rotation-handoff]") &&
    resetsInOpenTurn("tpw1") === 0,
    `loads=${loads("a1").length - a1LoadsBeforePw1} prompt=${JSON.stringify(tpw1ReplayPrompt)} resets=${resetsInOpenTurn("tpw1")}`);

  // P4: thread/resume + turn/start when sticky owner has a short remaining
  // quota cooldown (<= 15m) stays on the sticky owner and waits out the reset
  // instead of calling resumeOnSibling.
  resetAcpPool();
  {
    const l = ledger();
    l.conversations[tpw1Ptid] = "a1";
    const until = Date.now() + 1_500;
    l.accounts.a1 = {
      ...(l.accounts.a1 ?? {}),
      enabled: true,
      order: 1,
      priority: 1,
      cooldownUntilMs: until,
      quotaCooldowns: { gemini: until },
      wholeAccountCooldownUntilMs: 0,
      parkedUntilMs: 0,
      cooldownUpdatedAtMs: Date.now(),
      lastUsedMs: Date.now(),
      lastError: "Individual quota reached. Resets in 2s.",
    };
    writeShared(l);
  }
  const sibNewsBeforePw2 = news("a2").length + news("a3").length + news("a4").length;
  threadReqIds.tpw2 = 1040;
  resume(1040, "tpw2", tpw1Ptid);
  await waitFor(() => replies(1040).length === 1, 20000, "tpw2 resume on short-cooled owner");
  turn(1041, "tpw2", "post-resume message after short wait");
  await waitFor(() => boundaries("tpw2").length === 1 && boundaries("tpw2")[0].status === "completed", 25000, "tpw2 turn 1");
  const tpw2Prompt = ptxt0(prompts("a1").at(-1));
  check("preserve-wait/resume-short-cooldown-keeps-owner",
    replaced("tpw2").length === 0 &&
    news("a2").length + news("a3").length + news("a4").length === sibNewsBeforePw2 &&
    warnings("tpw2").some((w) => w.summary?.includes("to preserve conversation context")) &&
    tpw2Prompt === "post-resume message after short wait" &&
    !tpw2Prompt.includes("[quota-rotation-handoff]") &&
    resetsInOpenTurn("tpw2") === 0,
    `replaced=${replaced("tpw2").length} prompt=${JSON.stringify(tpw2Prompt)}`);

  // P5: Turn 1 of a brand-new thread (no prior history!) still rotates
  // immediately onto a free sibling even when reset <= 15m.
  resetAcpPool();
  clearOnceSentinel("a1", "q");
  setControl({ modeByLabel: { a1: "quota-once" }, quotaMsg: "Quota exhausted; retry later. Resets in 0h0m2s." });
  threadReqIds.tpwFresh = 1050;
  start(1050, "tpwFresh");
  await waitFor(() => replies(1050).length === 1, 20000, "tpwFresh start");
  turn(1051, "tpwFresh", "first turn on fresh thread");
  await waitFor(() => boundaries("tpwFresh").length === 1 && boundaries("tpwFresh")[0].status === "completed", 20000, "tpwFresh turn 1");
  setControl({ modeByLabel: {} });
  check("preserve-wait/fresh-thread-turn1-rotates-immediately",
    replaced("tpwFresh").length === 1 && warnings("tpwFresh").length === 0,
    `replaced=${replaced("tpwFresh").length} warnings=${warnings("tpwFresh").length}`);

  // P6: thread/stop during a preserve-context wait settles the open daemon
  // turn immediately with status="interrupted".
  resetAcpPool();
  setControl({ modeByLabel: {}, quotaMsg: "Quota exhausted; retry later. Resets in 10m0s." });
  threadReqIds.tpwStop = 1060;
  start(1060, "tpwStop");
  await waitFor(() => replies(1060).length === 1, 20000, "tpwStop start");
  turn(1061, "tpwStop", "seed before wait-stop");
  await waitFor(() => boundaries("tpwStop").length === 1, 20000, "tpwStop turn 1");
  turn(1062, "tpwStop", "[[quota]] hits 10m wait");
  await waitFor(() => warnings("tpwStop").length === 1, 10000, "tpwStop enters wait");
  stop(1063, "tpwStop", "interrupt");
  await waitFor(() => boundaries("tpwStop").length === 2, 10000, "tpwStop interrupted boundary");
  check("preserve-wait/stop-settles-interrupted",
    boundaries("tpwStop")[1]?.status === "interrupted" && replaced("tpwStop").length === 0,
    `status=${boundaries("tpwStop")[1]?.status}`);
  resetAcpPool();

  // PLUG-534 (H1): ACP compact memo (summary fails with quota -> sibling memo) + cascaded rotation single HANDOFF_TAG
  setControl({ compactMode: "fail", summaryMode: "quota", modeByLabel: {}, quotaMsg: "Quota exhausted; retry later. Resets in 48h0m0s." });
  const a2MemoOffset = prompts("a2").length;
  threadReqIds.t534memo = 1070;
  start(1070, "t534memo");
  await waitFor(() => replies(1070).length === 1, 20000, "t534memo start");
  turn(1071, "t534memo", "seed before compact memo");
  await waitFor(() => boundaries("t534memo").length === 1, 20000, "t534memo turn 1");
  compactTurn(1072, "t534memo");
  await waitFor(
    () => prompts("a2").slice(a2MemoOffset).some((p) => ptxt0(p).includes("[compaction-handoff]") && ptxt0(p).includes("could not summarize")),
    30000,
    "t534memo compaction memo",
  );
  await waitFor(() => boundaries("t534memo").length >= 3, 30000, "t534memo compact boundary");
  const acpMemoText = ptxt0(prompts("a2").slice(a2MemoOffset).find((p) => ptxt0(p).includes("[compaction-handoff]")));
  check("PLUG-534 (H1) acp/compact-memo-handoff-files",
    acpMemoText.includes("[compaction-handoff]") &&
    acpMemoText.includes("could not summarize") &&
    acpMemoText.includes("$BB_THREAD_STORAGE/HANDOFF.md") &&
    acpMemoText.includes("$BB_THREAD_STORAGE") &&
    acpMemoText.includes(HANDOFF_FILES_HINT) &&
    acpMemoText.includes("timeout 60 bb thread messages t534memo --limit 30") &&
    acpMemoText.includes("READ-ONLY"),
    acpMemoText.slice(0, 450));
  setControl({ compactMode: "ok", summaryMode: "ok" });

  // Cascaded rotation on ACP: a1 quota -> a2 quota -> a3 succeeds with single HANDOFF_TAG
  resetAcpPool();
  clearOnceSentinel("a1", "q");
  clearOnceSentinel("a2", "q");
  const a3CascOffset = prompts("a3").length;
  setControl({
    modeByLabel: { a1: "quota-once", a2: "quota-once" },
    quotaMsg: "Quota exhausted; retry later. Resets in 48h0m0s.",
  });
  threadReqIds.t534casc = 1080;
  start(1080, "t534casc");
  await waitFor(() => replies(1080).length === 1, 20000, "t534casc start");
  turn(1081, "t534casc", "cascaded rotation goal");
  await waitFor(
    () => boundaries("t534casc").length >= 1 && boundaries("t534casc").at(-1).status === "completed",
    30000,
    "t534casc completes on a3",
  );
  setControl({ modeByLabel: {} });
  const acpCascadePrompt = ptxt0(prompts("a3").slice(a3CascOffset).find((p) => ptxt0(p).includes("[quota-rotation-handoff]")));
  check("PLUG-534 (H1) acp/cascaded-rotation-single-tag",
    acpCascadePrompt.includes("[quota-rotation-handoff]") &&
    acpCascadePrompt.split("[quota-rotation-handoff]").length === 2 &&
    acpCascadePrompt.includes("CONTEXT RECOVERY") &&
    acpCascadePrompt.includes("bb thread messages t534casc --limit 15") &&
    acpCascadePrompt.indexOf("WORKING-TREE STATE") < acpCascadePrompt.indexOf("CONTEXT RECOVERY") &&
    acpCascadePrompt.indexOf("CONTEXT RECOVERY") < acpCascadePrompt.indexOf("NEXT STEP"),
    acpCascadePrompt.slice(0, 260));
  resetAcpPool();
}

process.stdout.write = originalWrite;
say(`\n${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
