/**
 * Integration tests for Wave 4 (§8.1):
 * - Client bundle / source isolation (no node:*, spawn, fs, sqlite, or credentials)
 * - Host entry (`dist/host.js`) + Server RPC (`dist/server.js`) with 2 fixture roots
 * - Host selection, offline/disconnected, satellite read-only & incomplete inventory
 * - First `status` before `bridge-data` exists, privacy/zero-leak, expectedRevision/STALE_REVISION
 * - Refresh job worker retention lease, dedup/BUSY, survival across worker stop, 15m TTL, crash recovery
 * - CLI `bb provider-agy-pool` exit codes (0/1/2), JSON shapes, `--`, `config [get]`, coexistence
 * - Settings UI (`dist/app.js`) mounting, interactions, STALE_REVISION retry, stale quotas,
 *   client-side timer tick, and live UI -> host -> bridge routing without restart
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { basename } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

after(() => {
  process.stdin.pause();
  process.stdin.unref?.();
  process.stdin.destroy();
  setImmediate(() => process.exit(process.exitCode || 0));
});
import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { registerPoolCli } from "./src/cli.ts";
import { createPoolDispatcher, registerPoolRpc } from "./src/rpc.ts";
import { markAccountIneligible, markAccountQuotaCooldown, saveLedger } from "./src/accounts.ts";
import { readPoolState, mutatePoolState, loadPoolLedger } from "./src/pool-state.ts";
import { startRefreshJob } from "./src/pool-usage.ts";

const require = createRequire(import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`Timeout waiting for ${label}`);
    await sleep(20);
  }
}

function usagePayload(geminiRem = 0.8, claudeRem = 0.6) {
  const future5h = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const future7d = new Date(Date.now() + 5 * 86_400_000).toISOString();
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
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: geminiRem,
                reset_time: future5h,
              },
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: geminiRem,
                reset_time: future7d,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: claudeRem,
                reset_time: future5h,
              },
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: claudeRem,
                reset_time: future7d,
              },
            ],
          },
        ],
      },
    },
  };
}

function makeFakeProbeBin(dir) {
  const script = join(dir, "fake-probe.mjs");
  const wrapper = join(dir, "fake-agy-probe");
  const ctlFile = join(dir, "probe-ctl.json");
  const logFile = join(dir, "probe-log.ndjson");
  writeFileSync(ctlFile, JSON.stringify({}));
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
const ctl = (() => { try { return JSON.parse(readFileSync(${JSON.stringify(ctlFile)}, "utf8")); } catch { return {}; } })();
const label = basename(process.env.HOME || "");
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ label, argv: process.argv.slice(2) }) + "\\n");
if (ctl.delayMs) await new Promise((r) => setTimeout(r, ctl.delayMs));
if (ctl.failLabels?.includes(label)) { process.stderr.write("probe failed\\n"); process.exit(1); }
const payload = ctl.payloadByLabel?.[label] ?? ctl.defaultPayload;
if (!payload) process.exit(1);
process.stdout.write(JSON.stringify(payload) + "\\n");
`,
  );
  writeFileSync(wrapper, `#!/usr/bin/env bash\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return { wrapper, ctlFile, logFile };
}

function createBridgeAccounts(bridgeDataDir, labels) {
  for (const label of labels) {
    const tokenDir = join(bridgeDataDir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, "antigravity-oauth-token"), JSON.stringify({ access_token: `tok-${label}` }));
  }
}

async function importBuiltHostAndServer() {
  const hostMod = await import(pathToFileURL(join(process.cwd(), "dist", "host.js")).href);
  const serverMod = await import(pathToFileURL(join(process.cwd(), "dist", "server.js")).href);
  return {
    hostEntry: hostMod.default,
    providerBridge: hostMod.experimental_providerBridge,
    serverPlugin: serverMod.default,
  };
}

function makeHostResponse(overrides = {}) {
  return {
    id: "host-1",
    name: "Host 1",
    status: "connected",
    type: "persistent",
    maxPermissionMode: "full",
    createdAt: 0,
    updatedAt: 0,
    lastSeenAt: null,
    lastRejectedProtocolVersion: null,
    machineProviderId: null,
    lifecycle: { phase: "active", message: null, pendingLog: "", suspendedAt: null, teardown: null },
    ...overrides,
  };
}

async function validateStandardSchema(schema, value, phase) {
  const res = await schema["~standard"].validate(value);
  if (res.issues !== undefined) {
    throw new experimental_PluginRpcCallError({
      code: phase === "input" ? "invalid_input" : "invalid_output",
      message: `rpc ${phase} validation failed`,
    });
  }
  return res.value;
}

function createServerHarness({ sdk, experimental_callHostRpc }) {
  const rpcMethods = new Map();
  const registrations = {
    settingsDescriptors: null,
    providerRegistrations: [],
    cli: null,
  };
  const bb = {
    pluginId: "provider-agy",
    settings: {
      define: (d) => { registrations.settingsDescriptors = d; },
    },
    providers: {
      register: (p) => { registrations.providerRegistrations.push(p); },
    },
    rpc: {
      register: (contract, handlers) => {
        for (const [name, methodContract] of Object.entries(contract)) {
          rpcMethods.set(name, { contract: methodContract, handler: handlers[name] });
        }
      },
    },
    cli: {
      register: (cli) => { registrations.cli = cli; },
    },
    hosts: {
      experimental_client: ({ contract }) => ({
        call: async (method, input, opts) => {
          const entry = contract[method];
          if (!entry) throw new Error(`Unknown host method: ${method}`);
          const validIn = await validateStandardSchema(entry.input, input, "input");
          const rawOut = await experimental_callHostRpc({ method, input: validIn, hostId: opts.hostId });
          return await validateStandardSchema(entry.output, rawOut, "output");
        },
      }),
    },
    sdk,
  };
  const harness = {
    registrations,
    callRpc: async (method, input) => {
      const reg = rpcMethods.get(method);
      if (!reg) throw new Error(`Unknown RPC method: ${method}`);
      const validIn = await validateStandardSchema(reg.contract.input, input, "input");
      const rawOut = await reg.handler(validIn);
      return await validateStandardSchema(reg.contract.output, rawOut, "output");
    },
    runCli: async (argv, ctx = {}) => {
      if (!registrations.cli) throw new Error("CLI not registered");
      return await registrations.cli.run(argv, ctx);
    },
  };
  return { bb, harness };
}

function wireServerWithHostEntries(options) {
  const hostHarnesses = new Map();
  for (const [hostId, cfg] of Object.entries(options.hosts)) {
    const harness = experimental_createHostEntryHarness(options.hostEntry, {
      experimental_paths: {
        dataDir: cfg.hostDataDir,
        tempDir: cfg.tempDir,
      },
    });
    hostHarnesses.set(hostId, harness);
  }

  const fake = createServerHarness({
    sdk: {
      hosts: {
        list: async () => options.hostList(),
      },
    },
    experimental_callHostRpc: async ({ method, input, hostId }) => {
      const target = hostHarnesses.get(hostId);
      if (!target) throw new Error(`No fake host harness for ${hostId}`);
      return await target.experimental_call(method, input);
    },
  });

  if (options.fastCliPoll) {
    const dispatch = registerPoolRpc(fake.bb);
    registerPoolCli(fake.bb, dispatch, {
      refreshPollIntervalMs: 25,
      refreshPollDeadlineMs: 1_000,
    });
  } else {
    options.serverPlugin(fake.bb);
  }

  return { fake, hostHarnesses };
}

// ---------------------------------------------------------------------------
// 1. Client isolation & bundle check
// ---------------------------------------------------------------------------

test("Client source and dist/app.js bundle have zero server/fs/spawn/credential imports", () => {
  const appMeta = JSON.parse(readFileSync(join(process.cwd(), "dist", "app.meta.json"), "utf8"));
  assert.ok(appMeta.runtimeSlots.includes("react"), "app.meta.json includes react runtime slot");
  assert.ok(appMeta.runtimeSlots.includes("jsxRuntime"));
  assert.ok(appMeta.runtimeSlots.includes("pluginSdkApp"));

  const clientFiles = [
    "app.tsx",
    "src/AgyAccountPoolSection.tsx",
    "src/pool-contracts.ts",
    "dist/app.js",
  ];
  const forbiddenPatterns = [
    /node:fs/u,
    /node:child_process/u,
    /node:sqlite/u,
    /node:path/u,
    /node:os/u,
    /accounts-state\.json/u,
    /accounts-overlay\.json/u,
    /DatabaseSync/u,
    /pool-state/u,
    /pool-usage/u,
    /pool-files/u,
    /acp-wrapper/u,
    /provider-bridge/u,
  ];
  for (const rel of clientFiles) {
    const body = readFileSync(join(process.cwd(), rel), "utf8");
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(body), false, `${rel} must not match ${pat}`);
    }
  }
  for (const rel of ["app.tsx", "src/AgyAccountPoolSection.tsx", "src/pool-contracts.ts"]) {
    const body = readFileSync(join(process.cwd(), rel), "utf8");
    assert.equal(/antigravity-oauth-token/u.test(body), false, `${rel} must not mention token file`);
  }
});

// ---------------------------------------------------------------------------
// 2. Host entry, RPC routing, two fixture roots, satellite & privacy
// ---------------------------------------------------------------------------

test("Host entry + RPC: first status before bridge-data, host selection, satellite read-only, privacy & STALE_REVISION", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-rpc-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ownerRoot = join(root, "owner");
  const satRoot = join(root, "satellite");
  mkdirSync(join(ownerRoot, "host-data"), { recursive: true });
  mkdirSync(join(satRoot, "host-data"), { recursive: true });

  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();

  let hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner Machine", status: "connected" }),
  ];

  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry,
    serverPlugin,
    hostList: () => hosts,
    hosts: {
      "host-owner": {
        hostDataDir: join(ownerRoot, "host-data"),
        tempDir: join(ownerRoot, "tmp"),
      },
      "host-sat": {
        hostDataDir: join(satRoot, "host-data"),
        tempDir: join(satRoot, "tmp"),
      },
    },
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });

  // First status BEFORE bridge-data exists creates sibling bridge-data (0700) and does NOT create accounts-state.json
  const ownerBridgeDir = join(ownerRoot, "bridge-data");
  assert.equal(existsSync(ownerBridgeDir), false);

  const firstStatus = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(firstStatus.ok, true);
  assert.equal(firstStatus.value.hostId, "host-owner");
  assert.equal(firstStatus.value.role, "owner");
  assert.equal(firstStatus.value.routingRevision, 0);
  assert.deepEqual(firstStatus.value.config, { accountSelection: "stay", switchThreshold: 0.98 });
  assert.deepEqual(firstStatus.value.accounts, []);
  assert.equal(existsSync(ownerBridgeDir), true);
  assert.equal(statSync(ownerBridgeDir).mode & 0o777, 0o700);
  assert.equal(existsSync(join(ownerBridgeDir, "accounts-state.json")), false);

  // Host selection rules: 2 connected -> HOST_REQUIRED (without leaking other host ids/names)
  hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner Secret Name", status: "connected" }),
    makeHostResponse({ id: "host-sat", name: "Sat Secret Name", status: "connected" }),
  ];
  const reqErr = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(reqErr.ok, false);
  assert.equal(reqErr.error.code, "HOST_REQUIRED");
  assert.equal(reqErr.error.message.includes("Owner Secret Name"), false);
  assert.equal(reqErr.error.message.includes("Sat Secret Name"), false);

  // 1 connected + 1 disconnected -> auto-selects the single connected host
  hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner Secret Name", status: "connected" }),
    makeHostResponse({ id: "host-sat", name: "Sat Secret Name", status: "disconnected" }),
  ];
  const autoSingle = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(autoSingle.ok, true);
  assert.equal(autoSingle.value.hostId, "host-owner");

  // Explicit disconnected hostId -> HOST_UNAVAILABLE
  const disconnErr = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "host-sat" });
  assert.equal(disconnErr.ok, false);
  assert.equal(disconnErr.error.code, "HOST_UNAVAILABLE");

  // 0 connected hosts -> HOST_UNAVAILABLE
  hosts = [makeHostResponse({ id: "host-owner", name: "Owner", status: "disconnected" })];
  const noHostErr = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(noHostErr.ok, false);
  assert.equal(noHostErr.error.code, "HOST_UNAVAILABLE");

  // Restore both connected for owner + satellite fixture test
  hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner", status: "connected" }),
    makeHostResponse({ id: "host-sat", name: "Satellite", status: "connected" }),
  ];

  // RPC schema errors normalize to INVALID_ARGUMENT (never throw)
  const badKey = await fake.harness.callRpc("agy-pool.v1.config.set", {
    hostId: "host-owner",
    key: "accountSelection",
    value: 0.5,
  });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.error.code, "INVALID_ARGUMENT");

  const extraField = await fake.harness.callRpc("agy-pool.v1.account.setPriority", {
    hostId: "host-owner",
    label: "a1",
    priority: 1,
    extraBadKey: true,
  });
  assert.equal(extraField.ok, false);
  assert.equal(extraField.error.code, "INVALID_ARGUMENT");

  // Seed owner accounts with sensitive lastError, custom parkedReason, and group cooldown
  createBridgeAccounts(ownerBridgeDir, ["a1", "a2", "a3"]);
  mutatePoolState(ownerBridgeDir, { kind: "setPoolConfig", key: "accountSelection", value: "stay" });
  const ledger = loadPoolLedger(ownerBridgeDir);
  const now = Date.now();
  markAccountIneligible(ledger, "a1", {
    lastError: "RAW_SECRET_ERROR /home/secret/path token=abc123",
    parkedReason: "custom-internal-reason",
  });
  markAccountIneligible(ledger, "a2", {
    parkedReason: "tos-disabled",
    cooldownUntilMs: 9999999999999,
  });
  markAccountQuotaCooldown(ledger, "a3", now + 600_000, "quota reached", "claude-opus-5-5");
  saveLedger(ownerBridgeDir, ledger);

  const ownerStatus = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "host-owner" });
  assert.equal(ownerStatus.ok, true);
  const jsonStr = JSON.stringify(ownerStatus);
  assert.equal(jsonStr.includes("RAW_SECRET_ERROR"), false);
  assert.equal(jsonStr.includes("custom-internal-reason"), false);
  assert.equal(jsonStr.includes("tok-a1"), false);
  const a1View = ownerStatus.value.accounts.find((a) => a.label === "a1");
  assert.equal(a1View.parkedReason, "other");
  assert.equal(ownerStatus.value.accounts.find((a) => a.label === "a2").parkedReason, "tos-disabled");

  // Unpark & clear-cooldown + expectedRevision / STALE_REVISION
  const unparked = await fake.harness.callRpc("agy-pool.v1.account.unpark", {
    hostId: "host-owner",
    label: "a1",
  });
  assert.equal(unparked.ok, true);
  assert.equal(unparked.value.accounts.find((a) => a.label === "a1").parkedReason, null);

  const cleared = await fake.harness.callRpc("agy-pool.v1.account.clearCooldown", {
    hostId: "host-owner",
    label: "a3",
    group: "3p",
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.value.accounts.find((a) => a.label === "a3").cooldownUntilMs["3p"], 0);

  const rev = cleared.value.routingRevision;
  const reordered = await fake.harness.callRpc("agy-pool.v1.account.reorder", {
    hostId: "host-owner",
    labels: ["a3", "a1", "a2"],
    expectedRevision: rev,
  });
  assert.equal(reordered.ok, true);
  assert.deepEqual(
    reordered.value.accounts.map((a) => [a.label, a.priority]),
    [["a3", 1], ["a1", 2], ["a2", 3]],
  );

  // Stale expectedRevision rejected cleanly
  const staleRes = await fake.harness.callRpc("agy-pool.v1.account.setEnabled", {
    hostId: "host-owner",
    label: "a1",
    enabled: false,
    expectedRevision: rev,
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.error.code, "STALE_REVISION");

  // Copy owner accounts-state.json to satellite with incomplete local inventory (only a1 and a3)
  const satBridgeDir = join(satRoot, "bridge-data");
  mkdirSync(satBridgeDir, { recursive: true });
  writeFileSync(join(satBridgeDir, "pool-satellite"), "1\n");
  writeFileSync(
    join(satBridgeDir, "accounts-state.json"),
    readFileSync(join(ownerBridgeDir, "accounts-state.json"), "utf8"),
  );
  createBridgeAccounts(satBridgeDir, ["a1", "a3"]);

  const satStatus = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "host-sat" });
  assert.equal(satStatus.ok, true);
  assert.equal(satStatus.value.role, "satellite");
  assert.deepEqual(
    satStatus.value.accounts.map((a) => ({
      label: a.label,
      priority: a.priority,
      locallyAvailable: a.locallyAvailable,
    })),
    [
      { label: "a3", priority: 1, locallyAvailable: true },
      { label: "a1", priority: 2, locallyAvailable: true },
      { label: "a2", priority: 3, locallyAvailable: false },
    ],
  );
  assert.deepEqual(satStatus.value.accounts[2].activeGroups, []);

  // Satellite rejects shared mutations with READ_ONLY
  const satMut = await fake.harness.callRpc("agy-pool.v1.account.setEnabled", {
    hostId: "host-sat",
    label: "a1",
    enabled: false,
  });
  assert.equal(satMut.ok, false);
  assert.equal(satMut.error.code, "READ_ONLY");
  assert.match(satMut.error.message, /owner/i);
});

// ---------------------------------------------------------------------------
// 3. Refresh job lifecycle via Host Worker (retain lease, worker stop, 15m TTL, crash recovery)
// ---------------------------------------------------------------------------

test("Host refresh job: worker retention lease, dedup/BUSY, survives worker stop, 15m JOB_NOT_FOUND, crash recovery", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-refresh-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hostDataDir = join(root, "host-data");
  const bridgeDataDir = join(root, "bridge-data");
  mkdirSync(hostDataDir, { recursive: true });
  createBridgeAccounts(bridgeDataDir, ["a1", "a2"]);
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });

  const { wrapper, ctlFile } = makeFakeProbeBin(root);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  writeFileSync(
    ctlFile,
    JSON.stringify({
      delayMs: 180,
      defaultPayload: usagePayload(0.75, 0.45),
    }),
  );

  const { hostEntry } = await importBuiltHostAndServer();
  const worker1 = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(root, "tmp1") },
  });

  const started = await worker1.experimental_call("agy-pool.v1.refresh", {
    hostId: "h1",
    label: "a1",
  });
  assert.equal(started.ok, true);
  assert.equal(started.value.status, "running");
  assert.equal(worker1.experimental_getRetainedWorkerLeaseCount(), 1);

  // Deduplication for same label, BUSY for different label
  const deduped = await worker1.experimental_call("agy-pool.v1.refresh", {
    hostId: "h1",
    label: "a1",
  });
  assert.equal(deduped.ok, true);
  assert.equal(deduped.value.jobId, started.value.jobId);

  const busyRes = await worker1.experimental_call("agy-pool.v1.refresh", {
    hostId: "h1",
    label: "a2",
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.error.code, "BUSY");

  // Wait for completion and lease release
  await waitFor(async () => {
    const st = await worker1.experimental_call("agy-pool.v1.refresh.status", {
      hostId: "h1",
      jobId: started.value.jobId,
    });
    return st.ok && st.value.status === "completed";
  }, 5_000, "refresh job completion");
  // Poll loop is async, also wait briefly until lease count drops to 0
  await waitFor(() => worker1.experimental_getRetainedWorkerLeaseCount() === 0, 2_000, "lease release");

  // Simulate idle worker shutdown (dispose worker1), then start worker2 (e.g. minute 5)
  await worker1.experimental_dispose();
  const worker2 = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(root, "tmp2") },
  });
  t.after(() => worker2.experimental_dispose());

  const persisted = await worker2.experimental_call("agy-pool.v1.refresh.status", {
    hostId: "h1",
    jobId: started.value.jobId,
  });
  assert.equal(persisted.ok, true);
  assert.equal(persisted.value.accounts[0].status, "updated");

  // 15-minute boundary expiration -> JOB_NOT_FOUND
  const jobsPath = join(bridgeDataDir, "accounts-refresh-jobs.json");
  const jobsJson = JSON.parse(readFileSync(jobsPath, "utf8"));
  jobsJson.jobs[started.value.jobId].completedAtMs = Date.now() - 15 * 60_000 - 1;
  writeFileSync(jobsPath, JSON.stringify(jobsJson));

  const expired = await worker2.experimental_call("agy-pool.v1.refresh.status", {
    hostId: "h1",
    jobId: started.value.jobId,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, "JOB_NOT_FOUND");

  // Crash recovery: spawn child process that starts refresh job and gets SIGKILLed
  writeFileSync(ctlFile, JSON.stringify({ delayMs: 2_000, defaultPayload: usagePayload(0.8, 0.8) }));
  const crashScript = join(root, "crash-worker.mjs");
  writeFileSync(
    crashScript,
    `import { startRefreshJob } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
startRefreshJob(${JSON.stringify(bridgeDataDir)}, "h1", "a2");
await new Promise(() => {});
`,
  );
  const child = spawn(process.execPath, [crashScript], { stdio: "ignore" });
  await waitFor(() => {
    try {
      const j = JSON.parse(readFileSync(jobsPath, "utf8"));
      return Object.values(j.jobs).some((r) => r.job.status === "running");
    } catch {
      return false;
    }
  }, 4_000, "crash job started");
  const runningId = Object.entries(JSON.parse(readFileSync(jobsPath, "utf8")).jobs).find(
    ([, r]) => r.job.status === "running",
  )[0];
  child.kill("SIGKILL");
  await new Promise((r) => child.once("close", r));

  const recovered = await worker2.experimental_call("agy-pool.v1.refresh.status", {
    hostId: "h1",
    jobId: runningId,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.value.status, "completed");
  assert.equal(recovered.value.accounts[0].status, "failed");
  assert.equal(recovered.value.accounts[0].reason, "PROBE_FAILED");
});

// ---------------------------------------------------------------------------
// 4. CLI `bb provider-agy-pool`: exit codes (0/1/2), JSON shapes, `--`, coexistence
// ---------------------------------------------------------------------------

test("CLI bb provider-agy-pool: all subcommands, exit codes 0/1/2, --, config [get], refresh failure exit 1, coexistence", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hostDataDir = join(root, "host-data");
  const bridgeDataDir = join(root, "bridge-data");
  mkdirSync(hostDataDir, { recursive: true });
  createBridgeAccounts(bridgeDataDir, ["-dash", "acc1", "acc2"]);

  const { wrapper, ctlFile } = makeFakeProbeBin(root);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();
  const hostList = () => [
    makeHostResponse({ id: "h-main", name: "Main", status: "connected" }),
  ];

  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry,
    serverPlugin,
    hostList,
    fastCliPoll: true,
    hosts: {
      "h-main": { hostDataDir, tempDir: join(root, "tmp") },
    },
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });

  assert.equal(fake.harness.registrations.cli?.name, "provider-agy-pool");

  // Coexistence with built-in `pool` CLI command name
  assert.notEqual(fake.harness.registrations.cli?.name, "pool");
  assert.equal(fake.harness.registrations.cli?.name, "provider-agy-pool");

  // SDK parse error (`unknown_option`) -> exit 2 with { ok: false, error: { code: "unknown_option" } }
  const badOpt = await fake.harness.runCli(["status", "--json", "--bad"]);
  assert.equal(badOpt.exitCode, 2);
  const badOptJson = JSON.parse(badOpt.stdout);
  assert.equal(badOptJson.ok, false);
  assert.equal(badOptJson.error.code, "unknown_option");

  // Handler domain validation -> exit 2 with INVALID_ARGUMENT
  const badPriority = await fake.harness.runCli(["account", "priority", "acc1", "0", "--json"]);
  assert.equal(badPriority.exitCode, 2);
  assert.equal(JSON.parse(badPriority.stdout).error.code, "INVALID_ARGUMENT");

  const badThreshold = await fake.harness.runCli([
    "config",
    "set",
    "switchThreshold",
    "98%",
    "--json",
  ]);
  assert.equal(badThreshold.exitCode, 2);
  assert.equal(JSON.parse(badThreshold.stdout).error.code, "INVALID_ARGUMENT");

  const badThresholdNaN = await fake.harness.runCli([
    "config",
    "set",
    "switchThreshold",
    "NaN",
    "--json",
  ]);
  assert.equal(badThresholdNaN.exitCode, 2);
  assert.equal(JSON.parse(badThresholdNaN.stdout).error.code, "INVALID_ARGUMENT");

  // Domain error ACCOUNT_NOT_FOUND -> exit 1
  const missingAcc = await fake.harness.runCli(["account", "enable", "no-such", "--json"]);
  assert.equal(missingAcc.exitCode, 1);
  assert.equal(JSON.parse(missingAcc.stdout).error.code, "ACCOUNT_NOT_FOUND");

  // `config` without verb == `config get`
  const cfgNoVerb = await fake.harness.runCli(["config", "--json"]);
  assert.equal(cfgNoVerb.exitCode, 0);
  assert.equal(JSON.parse(cfgNoVerb.stdout).value.config.accountSelection, "stay");

  const cfgSet = await fake.harness.runCli([
    "config",
    "set",
    "accountSelection",
    "spread",
    "--json",
  ]);
  assert.equal(cfgSet.exitCode, 0);
  assert.equal(JSON.parse(cfgSet.stdout).value.config.accountSelection, "spread");

  // Reorder with `--` for `-dash` label
  const reorderRes = await fake.harness.runCli([
    "account",
    "reorder",
    "--json",
    "--",
    "-dash",
    "acc2",
    "acc1",
  ]);
  assert.equal(reorderRes.exitCode, 0);
  assert.deepEqual(
    JSON.parse(reorderRes.stdout).value.accounts.map((a) => a.label),
    ["-dash", "acc2", "acc1"],
  );

  const prioRes = await fake.harness.runCli(["account", "priority", "acc1", "1", "--json"]);
  assert.equal(prioRes.exitCode, 0);
  assert.equal(JSON.parse(prioRes.stdout).value.accounts[0].label, "acc1");

  const disRes = await fake.harness.runCli(["account", "disable", "acc2", "--json"]);
  assert.equal(disRes.exitCode, 0);
  assert.equal(
    JSON.parse(disRes.stdout).value.accounts.find((a) => a.label === "acc2").enabled,
    false,
  );

  // Refresh where all attempted accounts fail (no useful update + failed > 0) -> ok: true, exit 1
  writeFileSync(ctlFile, JSON.stringify({ failLabels: ["acc1", "-dash"] }));
  const refFail = await fake.harness.runCli(["refresh", "--json"]);
  assert.equal(refFail.exitCode, 1);
  const refFailJson = JSON.parse(refFail.stdout);
  assert.equal(refFailJson.ok, true);
  assert.equal(refFailJson.value.status, "completed");
  assert.ok(refFailJson.value.accounts.some((a) => a.status === "failed"));

  // Clear 5s throttle window in usage cache, then refresh success -> ok: true, exit 0
  const usagePath = join(bridgeDataDir, "accounts-usage.json");
  const uJson = JSON.parse(readFileSync(usagePath, "utf8"));
  uJson.accounts.acc1.lastAttemptAtMs = Date.now() - 10_000;
  writeFileSync(usagePath, JSON.stringify(uJson));
  writeFileSync(ctlFile, JSON.stringify({ defaultPayload: usagePayload(0.85, 0.7) }));
  const refOk = await fake.harness.runCli(["refresh", "acc1", "--json"]);
  assert.equal(refOk.exitCode, 0);
  assert.equal(JSON.parse(refOk.stdout).value.accounts[0].status, "updated");

  // Human status output check
  const humanStatus = await fake.harness.runCli(["status"]);
  assert.equal(humanStatus.exitCode, 0);
  assert.match(humanStatus.stdout, /Host: h-main \(owner\)/);
  assert.match(humanStatus.stdout, /acc1/);
});

// ---------------------------------------------------------------------------
// 5. Minimal DOM harness for built `dist/app.js` UI + live UI -> host -> bridge test
// ---------------------------------------------------------------------------

function createMinimalDom() {
  class FakeEvent {
    constructor(type, target) {
      this.type = type;
      this.target = target;
      this.currentTarget = target;
      this.defaultPrevented = false;
      this.bubbles = true;
      this._stopped = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this._stopped = true;
    }
    stopImmediatePropagation() {
      this._stopped = true;
    }
  }

  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.childNodes = [];
      this.parentNode = null;
      this.ownerDocument = null;
      this._listeners = new Map();
    }
    addEventListener(type, fn, opts) {
      const capture = opts === true || (typeof opts === "object" && opts !== null && Boolean(opts.capture));
      let arr = this._listeners.get(type);
      if (!arr) this._listeners.set(type, (arr = []));
      arr.push({ fn, capture });
    }
    removeEventListener(type, fn, opts) {
      const capture = opts === true || (typeof opts === "object" && opts !== null && Boolean(opts.capture));
      const arr = this._listeners.get(type);
      if (!arr) return;
      const idx = arr.findIndex((item) => item.fn === fn && item.capture === capture);
      if (idx !== -1) arr.splice(idx, 1);
    }
    dispatchEvent(event) {
      const path = [];
      let cur = this;
      while (cur) {
        path.push(cur);
        cur = cur.parentNode;
      }
      // Capture phase (root -> target)
      for (let i = path.length - 1; i >= 0; i--) {
        if (event._stopped) break;
        const node = path[i];
        event.currentTarget = node;
        for (const entry of [...(node._listeners?.get(event.type) ?? [])]) {
          if (entry.capture) entry.fn.call(node, event);
        }
      }
      // Bubble phase (target -> root)
      if (event.bubbles) {
        for (let i = 0; i < path.length; i++) {
          if (event._stopped) break;
          const node = path[i];
          event.currentTarget = node;
          for (const entry of [...(node._listeners?.get(event.type) ?? [])]) {
            if (!entry.capture) entry.fn.call(node, event);
          }
        }
      }
      return !event.defaultPrevented;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== "" && v !== null && v !== undefined) {
        const t = new FakeText(String(v));
        t.ownerDocument = this.ownerDocument;
        this.appendChild(t);
      }
    }
  }

  class FakeText extends FakeNode {
    constructor(text) {
      super(3, "#text");
      this._text = String(text);
    }
    get nodeValue() {
      return this._text;
    }
    set nodeValue(v) {
      this._text = String(v);
    }
    get textContent() {
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument) {
      super(1, tagName.toUpperCase());
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.attributes = {};
      this.style = {};
      this.disabled = false;
      this.type = "";
      this._value = "";
      this._checked = false;
      this._selected = false;
    }
    get selected() {
      return this._selected;
    }
    set selected(v) {
      const next = Boolean(v);
      this._selected = next;
      if (next && this.tagName === "OPTION" && this.parentNode?.tagName === "SELECT") {
        for (const o of this.parentNode.options) {
          if (o !== this) o._selected = false;
        }
      }
    }
    get value() {
      if (this.tagName === "SELECT") {
        const sel = this.options.find((o) => o.selected);
        return sel ? sel.value : (this.options[0]?.value ?? "");
      }
      return this._value;
    }
    set value(v) {
      const s = v === undefined || v === null ? "" : String(v);
      this._value = s;
      if (this.tagName === "SELECT") {
        for (const o of this.options) {
          o.selected = o.value === s;
        }
      }
    }
    get checked() {
      return this._checked;
    }
    set checked(v) {
      this._checked = Boolean(v);
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attributes[k] = s;
      if (k === "disabled") this.disabled = true;
      if (k === "checked") this._checked = true;
      if (k === "value") this._value = s;
      if (k === "type") this.type = s;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === "disabled") this.disabled = false;
      if (k === "checked") this._checked = false;
    }
    getAttribute(k) {
      return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null;
    }
    hasAttribute(k) {
      return Object.hasOwn(this.attributes, k);
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    get options() {
      return this.childNodes.filter((c) => c.tagName === "OPTION");
    }
    get selectedOptions() {
      return this.options.filter((o) => o.selected);
    }
  }

  const docListeners = new Map();
  const doc = {
    nodeType: 9,
    activeElement: null,
    oninput: null,
    onchange: null,
    addEventListener(type, fn) {
      let arr = docListeners.get(type);
      if (!arr) docListeners.set(type, (arr = []));
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(event) {
      const list = docListeners.get(event.type);
      if (list) {
        for (const fn of [...list]) fn.call(doc, event);
      }
      return !event.defaultPrevented;
    },
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag, doc);
    },
    createTextNode(text) {
      const t = new FakeText(text);
      t.ownerDocument = doc;
      return t;
    },
    createComment() {
      return new FakeNode(8, "#comment");
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  return { doc, FakeNode, FakeElement, FakeEvent };
}

function findAll(root, pred, out = []) {
  if (pred(root)) out.push(root);
  for (const child of root.childNodes ?? []) {
    findAll(child, pred, out);
  }
  return out;
}

function findByAriaLabel(root, label) {
  return findAll(root, (n) => n.nodeType === 1 && n.getAttribute("aria-label") === label)[0];
}

function setInputValue(el, value, FakeEvent, ReactDOM) {
  const protoDesc = Object.getOwnPropertyDescriptor(el.constructor.prototype, "value");
  if (protoDesc?.set) {
    protoDesc.set.call(el, value);
  } else {
    el.value = value;
  }
  ReactDOM.flushSync(() => {
    el.dispatchEvent(new FakeEvent("input", el));
    el.dispatchEvent(new FakeEvent("change", el));
  });
}

function clickElement(el, FakeEvent, ReactDOM) {
  if (el.disabled) return;
  if (el.tagName === "INPUT" && el.type === "checkbox") {
    const protoDesc = Object.getOwnPropertyDescriptor(el.constructor.prototype, "checked");
    if (protoDesc?.set) protoDesc.set.call(el, !el.checked);
    else el.checked = !el.checked;
  }
  ReactDOM.flushSync(() => {
    el.dispatchEvent(new FakeEvent("click", el));
    if (el.tagName === "INPUT" && el.type === "checkbox") {
      el.dispatchEvent(new FakeEvent("change", el));
    }
  });
}

test("UI dist/app.js: renders settings tree, handles controls/keyboard/STALE_REVISION/stale quotas, and routes live bridge without restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-ui-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hostDataDir = join(root, "host-data");
  const bridgeDataDir = join(root, "bridge-data");
  mkdirSync(hostDataDir, { recursive: true });
  createBridgeAccounts(bridgeDataDir, ["acc1", "acc2"]);

  // Seed one stale window + one unknown utilization window + one Other window + one cooling account
  const nowMs = Date.now();
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "stay" });
  const ledger = loadPoolLedger(bridgeDataDir);
  markAccountQuotaCooldown(ledger, "acc2", nowMs + 120_000, "quota reached", "claude-opus-5-5");
  saveLedger(bridgeDataDir, ledger);

  writeFileSync(
    join(bridgeDataDir, "accounts-usage.json"),
    JSON.stringify({
      schemaVersion: 1,
      accounts: {
        acc1: {
          lastAttemptAtMs: nowMs - 20 * 60_000,
          lastSuccessAtMs: nowMs - 20 * 60_000,
          lastResult: "partial",
          failureCount: 0,
          errorCode: null,
          groups: {
            gemini: [
              {
                bucketId: "duration:18000000",
                durationMs: 18_000_000,
                utilization: 0.42,
                resetAtMs: nowMs + 3_600_000,
                exhausted: false,
                observedAtMs: nowMs - 20 * 60_000, // stale (>15m)
              },
              {
                bucketId: "hash:abc123",
                durationMs: null,
                utilization: null, // Unknown -> "Unavailable"
                resetAtMs: null,
                exhausted: false,
                observedAtMs: nowMs - 60_000,
              },
            ],
          },
        },
      },
    }),
  );

  const { hostEntry, providerBridge, serverPlugin } = await importBuiltHostAndServer();
  const hostList = () => [makeHostResponse({ id: "h1", name: "Host One", status: "connected" })];
  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry,
    serverPlugin,
    hostList,
    hosts: { "h1": { hostDataDir, tempDir: join(root, "tmp") } },
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });

  // Track every RPC call from UI -> server -> host
  const rpcCalls = [];
  const slots = { providerIcons: [], settingsSections: [] };

  const { doc, FakeNode, FakeElement, FakeEvent } = createMinimalDom();
  const savedWindow = globalThis.window;
  const savedDocument = globalThis.document;
  const savedRuntime = globalThis.__bbPluginRuntime;
  const fakeWin = {
    document: doc,
    navigator: { userAgent: "node" },
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    Event: FakeEvent,
    event: undefined,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = fakeWin;
  globalThis.window = fakeWin;
  globalThis.document = doc;

  const React = require("react");
  const jsxRuntime = require("react/jsx-runtime");
  globalThis.__bbPluginRuntime = {
    react: React,
    jsxRuntime,
    pluginSdkApp: {
      definePluginApp: (setup) => setup,
      useRpc: () => ({
        call: async (method, input) => {
          rpcCalls.push({ method, input });
          return await fake.harness.callRpc(method, input);
        },
      }),
    },
  };
  const OrigMessageChannel = globalThis.MessageChannel;
  if (typeof OrigMessageChannel === "function") {
    globalThis.MessageChannel = class UnreffedMessageChannel extends OrigMessageChannel {
      constructor() {
        super();
        this.port1?.unref?.();
        this.port2?.unref?.();
      }
    };
    t.after(() => {
      globalThis.MessageChannel = OrigMessageChannel;
    });
  }

  const ReactDOM = require("react-dom");
  const { createRoot } = require("react-dom/client");

  let quietPollCallback = null;
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === 15_000) quietPollCallback = fn;
    return origSetInterval(fn, ms, ...args);
  };
  t.after(() => {
    globalThis.setInterval = origSetInterval;
  });

  const appMod = await import(`${pathToFileURL(join(process.cwd(), "dist", "app.js")).href}?t=${Date.now()}`);
  appMod.default({
    slots: {
      experimental_providerIcon: (reg) => slots.providerIcons.push(reg),
      settingsSection: (reg) => slots.settingsSections.push(reg),
    },
  });

  assert.equal(slots.providerIcons.length, 1);
  assert.deepEqual(
    slots.settingsSections.map((s) => s.id),
    ["agy-safety", "agy-account-pool"],
  );
  const poolSection = slots.settingsSections.find((s) => s.id === "agy-account-pool");
  assert.equal(poolSection.title, "Antigravity Account Pool");

  const container = new FakeElement("div", doc);
  doc.body.appendChild(container);
  const reactRoot = createRoot(container);
  let unmounted = false;
  t.after(async () => {
    if (!unmounted) {
      unmounted = true;
      ReactDOM.flushSync(() => {
        reactRoot.unmount();
      });
      await sleep(30);
    }
    globalThis.window = savedWindow;
    globalThis.document = savedDocument;
    globalThis.__bbPluginRuntime = savedRuntime;
  });

  ReactDOM.flushSync(() => {
    reactRoot.render(React.createElement(poolSection.component));
  });

  await waitFor(
    () => findByAriaLabel(container, "Account selection strategy") && container.textContent.includes("acc1"),
    4_000,
    "UI initial load",
  );

  // Verify status badges, stale quota, Other window, Unavailable, Cooling (Claude)
  assert.match(container.textContent, /Other window/);
  assert.match(container.textContent, /Unavailable/);
  assert.match(container.textContent, /Stale/);
  assert.match(container.textContent, /Cooling \(Claude\)/);
  assert.match(container.textContent, /Active \(Gemini, Claude\)/);

  // Save threshold 0.985 (more precise than 0.01 step)
  const thresholdInput = findByAriaLabel(container, "Switch threshold");
  const saveThresholdBtn = findByAriaLabel(container, "Save switch threshold");
  assert.equal(thresholdInput.getAttribute("step"), "0.01");
  setInputValue(thresholdInput, "0.985", FakeEvent, ReactDOM);
  clickElement(saveThresholdBtn, FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.some((c) => c.method === "agy-pool.v1.config.set" && c.input.value === 0.985) &&
      !findByAriaLabel(container, "Save switch threshold").disabled,
    3_000,
    "threshold saved",
  );

  // Keyboard Enter on priority input moves acc2 -> position 1
  const prioAcc2 = findByAriaLabel(container, "Priority for acc2");
  setInputValue(prioAcc2, "1", FakeEvent, ReactDOM);
  ReactDOM.flushSync(() => {
    const ev = new FakeEvent("keydown", prioAcc2);
    ev.key = "Enter";
    prioAcc2.dispatchEvent(ev);
  });
  await waitFor(
    () =>
      rpcCalls.some((c) => c.method === "agy-pool.v1.account.setPriority" && c.input.label === "acc2") &&
      !findByAriaLabel(container, "Move acc1 up").disabled,
    3_000,
    "priority updated",
  );

  // Verify STALE_REVISION handling: mutate externally, then click Move acc1 up -> reloads & prompts retry
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });
  const moveAcc1Up = findByAriaLabel(container, "Move acc1 up");
  clickElement(moveAcc1Up, FakeEvent, ReactDOM);
  await waitFor(
    () =>
      container.textContent.includes("Pool state changed elsewhere; reloaded latest state") &&
      !findByAriaLabel(container, "Move acc1 up").disabled,
    3_000,
    "STALE_REVISION message displayed",
  );
  // Strategy select should reflect external change ("first") and retry succeeds
  assert.equal(findByAriaLabel(container, "Account selection strategy").value, "first");
  clickElement(findByAriaLabel(container, "Move acc1 up"), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.filter((c) => c.method === "agy-pool.v1.account.reorder").length >= 2 &&
      !findByAriaLabel(container, "Save switch threshold").disabled,
    3_000,
    "reorder retry succeeded",
  );

  // Verify 1s client tick updates countdown without issuing RPC calls
  const callsBeforeTick = rpcCalls.length;
  const coolingTextBefore = container.textContent.match(/Cooling \(Claude\) · [^·]+/)?.[0];
  await sleep(1_150);
  const coolingTextAfter = container.textContent.match(/Cooling \(Claude\) · [^·]+/)?.[0];
  assert.equal(rpcCalls.length, callsBeforeTick, "1s client tick does not call RPC");
  assert.notEqual(coolingTextBefore, coolingTextAfter, "1s client tick advances countdown");

  // Clear cooldown on acc2
  const groupSelect = findByAriaLabel(container, "Cooldown group for acc2");
  setInputValue(groupSelect, "3p", FakeEvent, ReactDOM);
  clickElement(findByAriaLabel(container, "Clear cooldown for acc2"), FakeEvent, ReactDOM);
  await waitFor(
    () => !container.textContent.includes("Cooling (Claude)"),
    3_000,
    "cooldown cleared in UI",
  );

  // Verify 15s quiet background poll preserves dirty user drafts while updating server state
  assert.equal(typeof quietPollCallback, "function", "15s quiet poll interval registered");
  setInputValue(findByAriaLabel(container, "Switch threshold"), "0.77", FakeEvent, ReactDOM);
  setInputValue(findByAriaLabel(container, "Priority for acc1"), "2", FakeEvent, ReactDOM);
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.55 });
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "spread" });
  quietPollCallback();
  await waitFor(
    () => findByAriaLabel(container, "Account selection strategy").value === "spread",
    3_000,
    "quiet background poll applied server strategy",
  );
  assert.equal(findByAriaLabel(container, "Switch threshold").value, "0.77", "dirty threshold draft preserved on quiet poll");
  assert.equal(findByAriaLabel(container, "Priority for acc1").value, "2", "dirty priority draft preserved on quiet poll");
  // Untouched acc2 priority stays synced, and explicit Save + strategy restore syncs cleanly
  assert.equal(findByAriaLabel(container, "Priority for acc2").value, "2");
  clickElement(findByAriaLabel(container, "Save switch threshold"), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.some((c) => c.method === "agy-pool.v1.config.set" && c.input.value === 0.77) &&
      !findByAriaLabel(container, "Save switch threshold").disabled,
    3_000,
    "dirty threshold saved explicitly",
  );
  setInputValue(findByAriaLabel(container, "Account selection strategy"), "first", FakeEvent, ReactDOM);
  await waitFor(
    () =>
      findByAriaLabel(container, "Account selection strategy").value === "first" &&
      !findByAriaLabel(container, "Account selection strategy").disabled,
    3_000,
    "strategy restored to first",
  );

  // Now verify UI -> host -> live bridge WITHOUT restarting bridge!
  const fakeAgyScript = join(process.cwd(), "fake-agy.mjs");
  const bridgeInvocations = join(root, "bridge-invocations.ndjson");
  const fakeAgyExec = join(root, "fake-agy");
  writeFileSync(
    fakeAgyExec,
    `#!/usr/bin/env bash
if [[ "$*" == *"--input-format"* ]]; then
  printf '%s\\n' "$HOME" >> ${JSON.stringify(bridgeInvocations)}
fi
exec "${process.execPath}" "${fakeAgyScript}" "$@"
`,
  );
  chmodSync(fakeAgyExec, 0o755);

  // Spawn real bridge worker (`provider-bridge-worker-entry.mjs` + `dist/host.js`) on same bridgeDataDir
  const workerEntry = join(
    process.cwd(),
    "node_modules",
    "@get-bb",
    "plugin-sdk",
    "dist",
    "provider-bridge-worker-entry.mjs",
  );
  const worker = spawn(
    process.execPath,
    [workerEntry, join(process.cwd(), "dist", "host.js"), "provider-agy", bridgeDataDir],
    {
      env: {
        ...process.env,
        AGY_TRANSPORT: "stream-json",
        AGY_PATH: fakeAgyExec,
        AGY_FAKE_TRANSCRIPT: bridgeInvocations,
        AGY_FAKE_RECORD_ENV: "HOME",
        AGY_FAKE_MODELS_OUT: "gemini-4-neon\tGemini 4 Neon\nclaude-opus-5-5\tClaude Opus 5.5\n",
        AGY_QUOTA_PROBE: "0",
        AGY_CLIPROXY: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  t.after(async () => {
    try { worker.stdin.end(); } catch {}
    try { worker.stdout.destroy(); } catch {}
    try { worker.stderr.destroy(); } catch {}
    if (worker.pid !== undefined && process.platform !== "win32") {
      try { process.kill(-worker.pid, "SIGTERM"); } catch {}
    }
    try { worker.kill("SIGTERM"); } catch {}
    await Promise.race([
      new Promise((resolve) => worker.once("close", resolve)),
      sleep(400).then(() => {
        if (worker.pid !== undefined && process.platform !== "win32") {
          try { process.kill(-worker.pid, "SIGKILL"); } catch {}
        }
        try { worker.kill("SIGKILL"); } catch {}
      }),
    ]);
  });

  const outLines = [];
  let stdoutBuf = "";
  worker.stdout.setEncoding("utf8");
  worker.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line.startsWith("{")) outLines.push(JSON.parse(line));
    }
  });
  let workerStderr = "";
  worker.stderr?.setEncoding("utf8");
  worker.stderr?.on("data", (chunk) => {
    workerStderr += chunk;
  });

  const sendBridge = (msg) => {
    worker.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const hasBoundary = (threadId) =>
    outLines.some(
      (m) =>
        m.method === "thread/delta" &&
        m.params?.threadId === threadId &&
        Array.isArray(m.params.deltas) &&
        m.params.deltas.some((d) => d.kind === "turn.boundary" && d.status === "completed"),
    );

  const bridgeOptions = {
    model: "gemini-4-neon",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };

  sendBridge({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: 2, grammarVersions: [3, 3], client: { name: "test", version: "1" } },
  });
  await waitFor(() => outLines.some((m) => m.id === 0), 4_000, "bridge initialize");

  // Currently acc1 is priority 1 (first); start thread 1 -> picks acc1
  sendBridge({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-ui-1", cwd: root, options: bridgeOptions, instructionMode: "append" },
  });
  try {
    await waitFor(() => outLines.some((m) => m.id === 1), 3_000, "thread/start 1 response");
  } catch (err) {
    throw new Error(`${err.message}\noutLines=${JSON.stringify(outLines)}\nstderr=${workerStderr}`);
  }
  const t1Res = outLines.find((m) => m.id === 1);
  sendBridge({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: {
      threadId: "t-ui-1",
      providerThreadId: t1Res.result?.providerThreadId ?? "conv-1",
      input: [{ type: "text", text: "hi", mentions: [] }],
      clientRequestId: "creq_zyxwvutsra",
      options: bridgeOptions,
    },
  });
  try {
    await waitFor(() => hasBoundary("t-ui-1"), 4_000, "turn-1 boundary");
  } catch (err) {
    throw new Error(`${err.message}\noutLines=${JSON.stringify(outLines)}\nstderr=${workerStderr}`);
  }

  // Now disable acc1 in the UI WITHOUT restarting the bridge worker
  const toggleAcc1 = findByAriaLabel(container, "Enable acc1");
  clickElement(toggleAcc1, FakeEvent, ReactDOM);
  await waitFor(
    () => readPoolState(bridgeDataDir).accounts.find((a) => a.label === "acc1")?.entry.enabled === false,
    3_000,
    "acc1 disabled via UI",
  );

  // Start thread 2 on the SAME already-running bridge worker -> must pick acc2 (0 new launches on acc1)
  sendBridge({
    jsonrpc: "2.0",
    id: 3,
    method: "thread/start",
    params: { threadId: "t-ui-2", cwd: root, options: bridgeOptions, instructionMode: "append" },
  });
  await waitFor(() => outLines.some((m) => m.id === 3), 3_000, "thread/start 2 response");
  const t2Res = outLines.find((m) => m.id === 3);
  sendBridge({
    jsonrpc: "2.0",
    id: 4,
    method: "turn/start",
    params: {
      threadId: "t-ui-2",
      providerThreadId: t2Res.result?.providerThreadId ?? "conv-2",
      input: [{ type: "text", text: "hi2", mentions: [] }],
      clientRequestId: "creq_zyxwvutsrb",
      options: bridgeOptions,
    },
  });
  await waitFor(() => hasBoundary("t-ui-2"), 4_000, "turn-2 boundary");

  const invs = readFileSync(bridgeInvocations, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.length > 0 && !l.startsWith("{"));
  assert.deepEqual(
    invs.map((homePath) => basename(homePath)),
    ["acc1", "acc2"],
    "Bridge picked acc1 first, then immediately picked acc2 after UI disabled acc1 without restart",
  );
});
