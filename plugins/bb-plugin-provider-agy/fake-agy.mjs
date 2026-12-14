#!/usr/bin/env node
/**
 * A stand-in for the agy binary, replaying the dialect confirmed against agy
 * 1.1.19. Point `AGY_PATH` at it to test the bridge's translation with no
 * network, no account, and no quota: it streams three ACTIVE `agent_response`
 * deltas before the DONE one, so a single-chunk real answer cannot hide a
 * bridge that only forwards the last piece.
 *
 * Three things it models on purpose, because the steer and rebuild paths
 * need them:
 *
 * - **One turn at a time.** Input lines are queued and answered strictly in
 *   order, the way agy's stream-json does; a line that arrives mid-turn is not
 *   started early.
 * - **A turn that stays active.** A prompt containing `[[hold]]` streams its
 *   first chunk and then hangs until `AGY_FAKE_RELEASE` exists on disk, so a
 *   harness can steer a turn that is provably still running instead of racing
 *   one that may already have settled.
 * - **A child that dies between turns.** A prompt containing `[[die]]` is
 *   answered in full and the process then exits, the way a crashed or
 *   timed-out agy leaves a live conversation behind — which is what makes the
 *   bridge's rebuild path reachable without killing anything by hand.
 *
 * Every stdin line is echoed to `AGY_FAKE_TRANSCRIPT` (when set) so a harness
 * can prove WHAT the bridge sent and, just as important, WHEN.
 *
 * `agy models` prints a catalog TSV ("id\tdisplayName" lines): per-label
 * entries come from `AGY_FAKE_MODELS_BY_LABEL` (JSON map keyed by the home
 * basename or the --gemini-dir parent's basename), a single TSV from
 * `AGY_FAKE_MODELS_OUT`, or the built-in default. `AGY_FAKE_MODE` set to
 * "unknown-model" or "tos-disabled" makes every turn settle as an ERROR
 * result with the matching refusal text.
 */
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

const conversationId =
  process.argv.includes("--conversation")
    ? process.argv[process.argv.indexOf("--conversation") + 1]
    : "fake-conv-0001";
const model = process.argv.includes("--model")
  ? process.argv[process.argv.indexOf("--model") + 1]
  : "fake-model";
const transcript = process.env.AGY_FAKE_TRANSCRIPT ?? null;
const releaseFile = process.env.AGY_FAKE_RELEASE ?? null;
/** A held turn cannot hang forever: a stuck harness must not leave a child. */
const HOLD_TIMEOUT_MS = 30_000;

const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `agy models`: the per-account catalog as TSV, keyed by the account home
// basename (the --gemini-dir parent when present, else HOME).
const geminiDirArg = process.argv.includes("--gemini-dir")
  ? process.argv[process.argv.indexOf("--gemini-dir") + 1]
  : null;
const homeLabel = geminiDirArg
  ? basename(dirname(geminiDirArg))
  : basename(process.env.HOME ?? "");
function modelsCatalog() {
  const byLabel = JSON.parse(process.env.AGY_FAKE_MODELS_BY_LABEL ?? "null");
  if (typeof byLabel === "object" && byLabel !== null && Array.isArray(byLabel[homeLabel])) {
    return byLabel[homeLabel].map((e) =>
      Array.isArray(e)
        ? { id: e[0], displayName: e[1] ?? e[0] }
        : { id: e.id, displayName: e.displayName ?? e.id });
  }
  const tsv = process.env.AGY_FAKE_MODELS_OUT;
  if (typeof tsv === "string" && tsv.length > 0) {
    return tsv.split("\n").filter((l) => l.includes("\t")).map((l) => {
      const [id, ...rest] = l.split("\t");
      return { id, displayName: rest.join("\t") || id };
    });
  }
  return [{ id: "fake-model", displayName: "Fake Model" }];
}
if (process.argv.includes("models")) {
  // Like real agy, --gemini-dir is only valid on `agy acp` — with `models`
  // it prints usage to stderr and exits 2.
  if (geminiDirArg !== null) {
    process.stderr.write(
      "usage: agy [-p <prompt>]\n" +
        "       agy models\n" +
        "       agy acp [--gemini-dir <dir>]\n" +
        "agy: --gemini-dir is only valid with the acp subcommand\n",
    );
    process.exit(2);
  }
  if (transcript !== null) {
    appendFileSync(transcript, `${JSON.stringify({ home: homeLabel, __models: true })}\n`);
  }
  for (const entry of modelsCatalog()) {
    process.stdout.write(`${entry.id}\t${entry.displayName}\n`);
  }
  process.exit(0);
}
if (
  process.argv.includes("-p") &&
  process.argv[process.argv.indexOf("-p") + 1] === "/usage"
) {
  let ctl = {};
  if (process.env.AGY_FAKE_CONTROL) {
    try {
      ctl = JSON.parse(readFileSync(process.env.AGY_FAKE_CONTROL, "utf8"));
    } catch {}
  }
  const usageMap =
    ctl.usageByLabel ?? JSON.parse(process.env.AGY_FAKE_USAGE_BY_LABEL ?? "null");
  if ((ctl.recordUsageProbe === true || process.env.AGY_FAKE_RECORD_USAGE_PROBE === "1") && transcript !== null) {
    appendFileSync(transcript, `${JSON.stringify({ home: homeLabel, __usage: true })}\n`);
  }
  const payload =
    usageMap !== null && typeof usageMap === "object" && usageMap[homeLabel] !== undefined
      ? usageMap[homeLabel]
      : {};
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}
// AGY_FAKE_MODE refusal shapes: every turn settles as an ERROR result with
// the fixture's text (spec §2.3 refusal classes).
const fakeModeError =
  process.env.AGY_FAKE_MODE === "unknown-model"
    ? `Unknown model ID: "${model}"`
    : process.env.AGY_FAKE_MODE === "tos-disabled"
      ? "This service has been disabled in this account for violation of Terms of Service."
      : null;

out({
  event: "init",
  conversation_id: conversationId,
  init: { model, cwd: process.cwd(), tools: ["view_file"], permission_mode: "always-proceed" },
});

let step = 0;
let turns = 0;
let total = 0;
const chunks = ["alpha ", "beta ", "gamma ", "delta"];

/** Wait for the harness to let a `[[hold]]` turn finish. */
async function awaitRelease() {
  const deadline = Date.now() + HOLD_TIMEOUT_MS;
  for (;;) {
    if (releaseFile !== null && existsSync(releaseFile)) return;
    if (Date.now() > deadline) return;
    await sleep(20);
  }
}

/** How a real agy leaves: the answer lands, then the process is gone. */
async function dieAfterFlush() {
  await sleep(50);
  process.exit(0);
}

async function runTurn(text) {
  turns += 1;
  const scope = { conversation_id: conversationId };
  out({ event: "step_update", step_update: { ...scope, step_index: step++, state: "DONE", step_type: "user_input" } });
  if (fakeModeError !== null) {
    out({
      event: "result",
      result: {
        ...scope,
        status: "ERROR",
        response: "",
        error: fakeModeError,
        num_turns: turns,
        usage: {
          input_tokens: total,
          output_tokens: 4 * turns,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: total + 4 * turns,
        },
      },
    });
    return;
  }
  out({ event: "step_update", step_update: { ...scope, step_index: step++, state: "DONE", step_type: "checkpoint" } });
  const messageStep = step++;
  const hold = text.includes("[[hold]]");
  for (let i = 0; i < chunks.length; i += 1) {
    const last = i === chunks.length - 1;
    total += 10;
    out({
      event: "step_update",
      step_update: {
        ...scope,
        step_index: messageStep,
        state: last ? "DONE" : "ACTIVE",
        step_type: "agent_response",
        text_delta: chunks[i],
        ...(last
          ? {
              usage: {
                input_tokens: total,
                output_tokens: 4,
                thinking_tokens: 0,
                cache_read_tokens: 0,
                total_tokens: total + 4,
              },
            }
          : {}),
      },
    });
    if (hold && i === 0) {
      // The turn is unmistakably live now: it has streamed text and has not
      // settled. Everything a harness steers here is steering a running turn.
      await awaitRelease();
    }
  }
  out({
    event: "result",
    result: {
      ...scope,
      status: "SUCCESS",
      response: chunks.join(""),
      num_turns: turns,
      usage: {
        input_tokens: total,
        output_tokens: 4 * turns,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: total + 4 * turns,
      },
    },
  });
  if (text.includes("[[die]]")) {
    await dieAfterFlush();
  }
}

// One turn at a time, in arrival order: a line that lands mid-turn waits.
const queue = [];
let draining = false;

async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length > 0) {
    await runTurn(queue.shift());
  }
  draining = false;
}

// Lifecycle (spec §12.4): die with the owner — stdin EOF, a signal, or a
// reparented ppid (owner died, init/systemd adopted us) all end the fake.
const ownerPpid = process.ppid;
setInterval(() => {
  if (process.ppid !== ownerPpid) process.exit(0);
}, 1_500).unref();
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => process.exit(0));
}
const rlFake = createInterface({ input: process.stdin, crlfDelay: Infinity });
rlFake.on("close", () => process.exit(0));
rlFake.on("line", (line) => {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (parsed?.event !== "user") {
    process.stderr.write('warning: ignoring unsupported stream input message event\n');
    return;
  }
  if (transcript !== null) {
    appendFileSync(transcript, `${line}\n`);
  }
  queue.push(String(parsed.message?.content ?? ""));
  void drain();
});
