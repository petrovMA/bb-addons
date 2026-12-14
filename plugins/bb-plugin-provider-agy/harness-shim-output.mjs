// Run the shim against a fake Node child. fd 3 carries observations from the
// shim independently of its ACP stdout, which the bridge can leave unread.
import childProcess from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, watch, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

const here = fileURLToPath(import.meta.url);
const largeSize = 512 * 1024; // Cyrillic characters: 1 MiB of UTF-8 before framing.
const shutdownBudget = 1500;
const schedulerSlack = 75; // Measured inside the shim; excludes startup and parent scheduling.

function finalFrame(size) {
  return Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "я".repeat(size) } }) + "\n");
}

function fakeAgent() {
  process.stdin.once("data", () => {
    const frame = finalFrame(Number(process.env.OUTPUT_TEST_SIZE));
    let offset = 0;
    while (offset < frame.length) {
      const written = writeSync(1, frame, offset, frame.length - offset);
      if (written === 0) throw new Error("Short write with no progress on fake stdout");
      offset += written;
    }
    if (process.env.OUTPUT_TEST_HOLD === "1") process.stdin.resume();
    else process.exit(0);
  });
}

// Preloaded only in the shim. The fake is spawned without fd 3 or --import.
function observeShim() {
  const name = process.env.OUTPUT_TEST_CASE;
  const report = (event, value) => writeSync(3, JSON.stringify({ event, value }) + "\n");
  // Observe the triggering event in this process immediately before the shim's handler.
  let started;
  const start = () => { started = performance.now(); };
  if (name === "unread-eof") process.stdin.once("end", start);
  else if (name === "unread-sigterm") process.once("SIGTERM", start);
  else {
    const spawn = childProcess.spawn;
    childProcess.spawn = (...args) => {
      const child = spawn(...args);
      child.once("close", start);
      if (name !== "child-pipe-after-exit") return child;
      const resume = child.stdout.resume;
      child.stdout.resume = () => child.stdout;
      child.once("exit", () => setImmediate(() => {
        // Release in the next turn, leaving headroom in the shim's 300 ms close window.
        report("childExited", true);
        child.stdout.resume = resume;
        child.stdout.resume();
      }));
      return child;
    };
    syncBuiltinESMExports();
  }

  const stdout = process.stdout;
  const write = stdout.write;
  stdout.write = function (chunk, ...args) {
    const accepted = write.call(this, chunk, ...args);
    stdout.write = write;
    report("queued", this.writableLength);
    if (name === "backpressured-final") {
      // finishShutdown unlinks this shim's control file. Its watcher only runs
      // if the shim returns to the event loop with the final reply still queued.
      const control = process.env.AGY_SHIM_CONTROL;
      const watcher = watch(control, { persistent: false }, () => {
        if (existsSync(control)) return;
        watcher.close();
        report("readyToRead", stdout.writableLength);
      });
    }
    return accepted;
  };

  process.once("exit", () => {
    if (started !== undefined) report("shutdownMs", performance.now() - started);
  });
}

async function runHarness() {
  installTeardown();
  const root = trackedMkdtemp(join(tmpdir(), "agy-shim-output-"));
  const shim = process.argv[2] ?? fileURLToPath(new URL("./src/acp-shim.mjs", import.meta.url));
  let passed = 0, total = 0;
  function check(name, ok, detail = "") {
    total++;
    if (ok) passed++;
    console.log(`${ok ? "pass" : "FAIL"} ${name} ${detail}`);
  }
  async function runCase(name, size, reason = "child-close") {
    const triggerShutdown = reason !== "child-close";
    const unread = name.startsWith("unread-");
    const paused = unread || name === "backpressured-final";
    const events = join(root, name + ".ndjson");
    const shimProcess = childProcess.spawn(process.execPath, ["--import", import.meta.url, shim, here, "--fake"], {
      env: {
        ...process.env, AGY_SHIM_ADMISSION_MODE: "direct", AGY_SHIM_REAL_BIN: process.execPath, AGY_SHIM_EVENTS: events,
        AGY_SHIM_CONTROL: join(root, name + ".ctl"), OUTPUT_TEST_CASE: name,
        OUTPUT_TEST_SIZE: String(size), OUTPUT_TEST_HOLD: triggerShutdown ? "1" : "0",
      },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const chunks = [];
    let stderr = "";
    shimProcess.stdout.on("data", chunk => chunks.push(chunk));
    if (paused) shimProcess.stdout.pause();
    shimProcess.stderr.on("data", chunk => { stderr += chunk; });
    shimProcess.stdin.on("error", () => {});
    const observed = {};
    const signals = createInterface({ input: shimProcess.stdio[3] });
    signals.on("line", line => {
      const { event, value } = JSON.parse(line);
      observed[event] = value;
      if (event === "queued" && reason === "stdin-eof") shimProcess.stdin.end();
      if (event === "queued" && reason === "sig-sigterm") shimProcess.kill("SIGTERM");
      if (event === "readyToRead" && value > 0) shimProcess.stdout.resume();
    });
    // After exit, collect even a truncated frame and let all four pipes close.
    shimProcess.once("exit", () => shimProcess.stdout.resume());
    const closed = once(shimProcess, "close");
    const watchdog = setTimeout(() => shimProcess.kill("SIGKILL"), 15_000);
    try {
      shimProcess.stdin.write('{"jsonrpc":"2.0","id":1,"method":"test/final-reply"}\n');
      const [code, signal] = await closed;
      check(name + "/exit", code === 0, `code=${code} signal=${signal} ${stderr.trim()}`);
      const records = existsSync(events) ? readFileSync(events, "utf8").trim().split("\n").map(JSON.parse) : [];
      check(name + "/reason", records.some(row => row.t === "shim-shutdown" && row.reason === reason));
      if (paused) check(name + "/queued", observed.queued > 0, `writableLength=${observed.queued}`);
      if (name === "child-pipe-after-exit") check(name + "/child-exited", observed.childExited === true);
      if (name === "backpressured-final") check(name + "/queue-before-resume", observed.readyToRead > 0);
      if (!unread) {
        const actual = Buffer.concat(chunks), expected = finalFrame(size);
        check(name + "/delivered", actual.equals(expected), `bytes=${actual.length}/${expected.length}`);
      }
      const ms = observed.shutdownMs;
      const waitedForReader = !unread || ms >= shutdownBudget - schedulerSlack;
      check(name + "/deadline", waitedForReader && ms <= shutdownBudget + schedulerSlack,
        `ms=${ms?.toFixed(1)} budget=${shutdownBudget} slack=${schedulerSlack}`);
    } finally {
      clearTimeout(watchdog);
      shimProcess.stdin.destroy();
    }
  }
  try {
    await runCase("small-final", 32);
    await runCase("child-pipe-after-exit", 32);
    await runCase("backpressured-final", largeSize);
    await runCase("unread-child-close", largeSize);
    await runCase("unread-eof", largeSize, "stdin-eof");
    await runCase("unread-sigterm", largeSize, "sig-sigterm");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log(`${passed}/${total} passed`);
  process.exitCode = passed === total ? 0 : 1;
}

if (process.argv[2] === "--fake") fakeAgent();
else if (process.argv[2] === here && process.argv[3] === "--fake") observeShim();
else await runHarness();
