/**
 * Integration tests for the pool RPC, CLI and settings section (account pool spec §7, §8):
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
import { after, afterEach, test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";

// The root hook below exits forcibly (live handles would keep the process up),
// before node:test can set its own failure exit code. Count failures here:
// a failed test or subtest body (afterEach sees `passed === false`) and a
// throwing per-test `t.after` cleanup, which afterEach does not see.
let failedChecks = 0;
afterEach((t) => {
  if (!t.passed) failedChecks++;
});
function test(name, fn) {
  return nodeTest(name, (t) => {
    const register = t.after.bind(t);
    t.after = (hook) => register(async (...args) => {
      try {
        return await hook(...args);
      } catch (error) {
        failedChecks++;
        throw error;
      }
    });
    return fn(t);
  });
}

after(() => {
  process.stdin.pause();
  process.stdin.unref?.();
  process.stdin.destroy();
  setImmediate(() => process.exit(failedChecks > 0 ? 1 : process.exitCode || 0));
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
  assert.deepEqual(firstStatus.value.config, { accountSelection: "lru", switchThreshold: 0.98 });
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

  const extraField = await fake.harness.callRpc("agy-pool.v1.account.move", {
    hostId: "host-owner",
    label: "a1",
    position: 1,
    extraBadKey: true,
  });
  assert.equal(extraField.ok, false);
  assert.equal(extraField.error.code, "INVALID_ARGUMENT");
  const extraTierField = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
    hostId: "host-owner",
    label: "a1",
    tier: 2,
    priority: 2,
  });
  assert.equal(extraTierField.ok, false);
  assert.equal(extraTierField.error.code, "INVALID_ARGUMENT");
  const removedMethod = await fake.harness.callRpc("agy-pool.v1.account.setPriority", {
    hostId: "host-owner",
    label: "a1",
    priority: 1,
  }).catch((error) => ({ thrown: error }));
  assert.notEqual(removedMethod?.ok, true);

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
    reordered.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a3", 1, 10], ["a1", 2, 10], ["a2", 3, 10]],
  );
  // AccountView carries position and tier, never the stored `priority` name.
  for (const view of reordered.value.accounts) assert.equal(Object.hasOwn(view, "priority"), false);

  // Stale expectedRevision rejected cleanly
  const staleRes = await fake.harness.callRpc("agy-pool.v1.account.setEnabled", {
    hostId: "host-owner",
    label: "a1",
    enabled: false,
    expectedRevision: rev,
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.error.code, "STALE_REVISION");

  // Tier and position are separate RPCs: setTier changes only the tier, move only positions.
  const tierRev = reordered.value.routingRevision;
  const tiered = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
    hostId: "host-owner",
    label: "a2",
    tier: 3,
    expectedRevision: tierRev,
  });
  assert.equal(tiered.ok, true);
  assert.equal(tiered.value.routingRevision, tierRev + 1);
  assert.deepEqual(
    tiered.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a3", 1, 10], ["a1", 2, 10], ["a2", 3, 3]],
  );
  const staleTier = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
    hostId: "host-owner",
    label: "a2",
    tier: 4,
    expectedRevision: tierRev,
  });
  assert.equal(staleTier.ok, false);
  assert.equal(staleTier.error.code, "STALE_REVISION");
  for (const tier of [0, -1, 1.5, "2"]) {
    const bad = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
      hostId: "host-owner",
      label: "a2",
      tier,
    });
    assert.equal(bad.ok, false, `tier ${tier}`);
    assert.equal(bad.error.code, "INVALID_ARGUMENT");
    assert.match(bad.error.message, /account disable/u);
  }
  const moved = await fake.harness.callRpc("agy-pool.v1.account.move", {
    hostId: "host-owner",
    label: "a2",
    position: 1,
    expectedRevision: tiered.value.routingRevision,
  });
  assert.equal(moved.ok, true);
  assert.deepEqual(
    moved.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a2", 1, 3], ["a3", 2, 10], ["a1", 3, 10]],
  );
  for (const position of [0, 4, 1.5]) {
    const bad = await fake.harness.callRpc("agy-pool.v1.account.move", {
      hostId: "host-owner",
      label: "a2",
      position,
    });
    assert.equal(bad.ok, false, `position ${position}`);
    assert.equal(bad.error.code, "INVALID_ARGUMENT");
  }
  const restored = await fake.harness.callRpc("agy-pool.v1.account.reorder", {
    hostId: "host-owner",
    labels: ["a3", "a1", "a2"],
  });
  assert.deepEqual(
    restored.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a3", 1, 10], ["a1", 2, 10], ["a2", 3, 3]],
  );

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
      position: a.position,
      tier: a.tier,
      locallyAvailable: a.locallyAvailable,
    })),
    [
      { label: "a3", position: 1, tier: 10, locallyAvailable: true },
      { label: "a1", position: 2, tier: 10, locallyAvailable: true },
      { label: "a2", position: 3, tier: 3, locallyAvailable: false },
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
  for (const [method, input] of [
    ["agy-pool.v1.account.move", { label: "a1", position: 1 }],
    ["agy-pool.v1.account.setTier", { label: "a1", tier: 7 }],
  ]) {
    const res = await fake.harness.callRpc(method, { hostId: "host-sat", ...input });
    assert.equal(res.ok, false, method);
    assert.equal(res.error.code, "READ_ONLY", method);
  }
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
  const badPosition = await fake.harness.runCli(["account", "move", "acc1", "0", "--json"]);
  assert.equal(badPosition.exitCode, 2);
  assert.equal(JSON.parse(badPosition.stdout).error.code, "INVALID_ARGUMENT");
  const outOfRange = await fake.harness.runCli(["account", "move", "acc1", "9", "--json"]);
  assert.equal(outOfRange.exitCode, 2);
  assert.equal(JSON.parse(outOfRange.stdout).error.code, "INVALID_ARGUMENT");
  // Tier 0 is rejected with a pointer to `account disable`; other bad tiers too, all with exit 2.
  const tierZero = await fake.harness.runCli(["account", "tier", "acc1", "0", "--json"]);
  assert.equal(tierZero.exitCode, 2);
  assert.equal(JSON.parse(tierZero.stdout).error.code, "INVALID_ARGUMENT");
  assert.match(JSON.parse(tierZero.stdout).error.message, /account disable/u);
  const tierZeroHuman = await fake.harness.runCli(["account", "tier", "acc1", "0"]);
  assert.equal(tierZeroHuman.exitCode, 2);
  assert.match(tierZeroHuman.stderr, /account disable/u);
  for (const bad of ["-1", "1.5", "2x", "1e2"]) {
    const res = await fake.harness.runCli(["account", "tier", "acc1", bad, "--json"]);
    assert.equal(res.exitCode, 2, `tier ${bad}`);
    assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  }
  // The pre-r3 position command is gone.
  const oldCommand = await fake.harness.runCli(["account", "priority", "acc1", "1", "--json"]);
  assert.equal(oldCommand.exitCode, 2);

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
  assert.equal(JSON.parse(cfgNoVerb.stdout).value.config.accountSelection, "lru");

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

  const moveRes = await fake.harness.runCli(["account", "move", "acc1", "1", "--json"]);
  assert.equal(moveRes.exitCode, 0);
  assert.deepEqual(
    JSON.parse(moveRes.stdout).value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["acc1", 1, 10], ["-dash", 2, 10], ["acc2", 3, 10]],
  );
  const tierRes = await fake.harness.runCli(["account", "tier", "acc2", "4", "--json"]);
  assert.equal(tierRes.exitCode, 0);
  const tierJson = JSON.parse(tierRes.stdout);
  assert.deepEqual(
    tierJson.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["acc1", 1, 10], ["-dash", 2, 10], ["acc2", 3, 4]],
  );
  assert.equal(tierJson.value.routingRevision, JSON.parse(moveRes.stdout).value.routingRevision + 1);
  const tierHuman = await fake.harness.runCli(["account", "tier", "acc2", "5"]);
  assert.equal(tierHuman.exitCode, 0);
  assert.match(tierHuman.stdout, /^#\tTier\tLabel/mu);
  assert.match(tierHuman.stdout, /^3\t5\tacc2\t/mu);
  // account list --json carries position and tier, no `priority`.
  const listJson = JSON.parse((await fake.harness.runCli(["account", "list", "--json"])).stdout);
  assert.deepEqual(listJson.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["acc1", 1, 10], ["-dash", 2, 10], ["acc2", 3, 5]]);
  assert.equal(listJson.value.accounts.some((a) => Object.hasOwn(a, "priority")), false);
  // Reorder keeps tiers.
  const reorderKeepsTier = JSON.parse((await fake.harness.runCli([
    "account", "reorder", "--json", "--", "acc2", "acc1", "-dash",
  ])).stdout);
  assert.deepEqual(reorderKeepsTier.value.accounts.map((a) => [a.label, a.tier]),
    [["acc2", 5], ["acc1", 10], ["-dash", 10]]);
  await fake.harness.runCli(["account", "reorder", "--json", "--", "acc1", "-dash", "acc2"]);
  await fake.harness.runCli(["account", "tier", "acc2", "10", "--json"]);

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

  // Keyboard Enter on the position input moves acc2 -> position 1 via account.move
  const prioAcc2 = findByAriaLabel(container, "Position for acc2");
  setInputValue(prioAcc2, "1", FakeEvent, ReactDOM);
  ReactDOM.flushSync(() => {
    const ev = new FakeEvent("keydown", prioAcc2);
    ev.key = "Enter";
    prioAcc2.dispatchEvent(ev);
  });
  await waitFor(
    () =>
      rpcCalls.some((c) => c.method === "agy-pool.v1.account.move" && c.input.label === "acc2" && c.input.position === 1) &&
      !findByAriaLabel(container, "Move acc1 up").disabled,
    3_000,
    "position updated",
  );
  assert.equal(rpcCalls.some((c) => c.method === "agy-pool.v1.account.setTier"), false, "position change never calls setTier");
  assert.equal(findByAriaLabel(container, "Tier for acc2").value, "10", "position change keeps the tier");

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

  // Tier is a separate control with an explicit Save and its own RPC; positions never change.
  const positionsBeforeTier = ["acc1", "acc2"].map((l) => findByAriaLabel(container, `Position for ${l}`).value);
  const tierInput = () => findByAriaLabel(container, "Tier for acc1");
  const saveTier = () => findByAriaLabel(container, "Save tier for acc1");
  assert.equal(tierInput().value, "10");
  assert.equal(saveTier().disabled, true, "Save tier disabled while the draft is unchanged");
  assert.match(tierInput().getAttribute("aria-description") ?? "", /reserve/u);
  // Tier 0 is rejected client-side with a pointer to the Enabled switch.
  setInputValue(tierInput(), "0", FakeEvent, ReactDOM);
  clickElement(saveTier(), FakeEvent, ReactDOM);
  await waitFor(() => container.textContent.includes("use the Enabled switch"), 3_000, "tier 0 rejected");
  assert.equal(rpcCalls.some((c) => c.method === "agy-pool.v1.account.setTier"), false);
  assert.equal(tierInput().value, "10");
  // STALE_REVISION on tier: external change, reload, then retry succeeds.
  setInputValue(tierInput(), "3", FakeEvent, ReactDOM);
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 });
  clickElement(saveTier(), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      container.textContent.includes("Pool state changed elsewhere; reloaded latest state") &&
      !findByAriaLabel(container, "Save switch threshold").disabled,
    3_000,
    "tier STALE_REVISION reloaded",
  );
  assert.equal(tierInput().value, "10", "stale reload shows the current tier");
  setInputValue(tierInput(), "3", FakeEvent, ReactDOM);
  clickElement(saveTier(), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.filter((c) => c.method === "agy-pool.v1.account.setTier" && c.input.label === "acc1" && c.input.tier === 3).length >= 2 &&
      tierInput().value === "3" &&
      !findByAriaLabel(container, "Save switch threshold").disabled,
    3_000,
    "tier saved on retry",
  );
  assert.deepEqual(["acc1", "acc2"].map((l) => findByAriaLabel(container, `Position for ${l}`).value), positionsBeforeTier);
  assert.equal(JSON.parse(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8")).accounts.acc1.priority, 3);
  assert.equal(findByAriaLabel(container, "Tier for acc2").value, "10");
  // Restore the default tier outside the UI; the quiet poll below must pick it up.
  mutatePoolState(bridgeDataDir, { kind: "setTier", label: "acc1", tier: 10 });

  // Verify 15s quiet background poll preserves dirty user drafts while updating server state
  assert.equal(typeof quietPollCallback, "function", "15s quiet poll interval registered");
  setInputValue(findByAriaLabel(container, "Switch threshold"), "0.77", FakeEvent, ReactDOM);
  setInputValue(findByAriaLabel(container, "Position for acc1"), "2", FakeEvent, ReactDOM);
  setInputValue(findByAriaLabel(container, "Tier for acc2"), "7", FakeEvent, ReactDOM);
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.55 });
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "spread" });
  quietPollCallback();
  await waitFor(
    () => findByAriaLabel(container, "Account selection strategy").value === "spread",
    3_000,
    "quiet background poll applied server strategy",
  );
  assert.equal(findByAriaLabel(container, "Switch threshold").value, "0.77", "dirty threshold draft preserved on quiet poll");
  assert.equal(findByAriaLabel(container, "Position for acc1").value, "2", "dirty position draft preserved on quiet poll");
  assert.equal(findByAriaLabel(container, "Tier for acc2").value, "7", "dirty tier draft preserved on quiet poll");
  // Untouched acc2 position and acc1 tier stay synced, and explicit Save + strategy restore syncs cleanly
  assert.equal(findByAriaLabel(container, "Position for acc2").value, "2");
  assert.equal(findByAriaLabel(container, "Tier for acc1").value, "10");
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

  // Currently acc1 is at position 1 (first), both in tier 10; start thread 1 -> picks acc1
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

// ---------------------------------------------------------------------------
// E6 H8 (§3.1 «Локальные аккаунты спутника», §7, §8): on a satellite the
// owner's canonical positions come first unchanged, then its own local HOMEs
// with `localOnly: true`; administrative commands on such a label are
// READ_ONLY with a hint to add the account on the owner. The owner never
// reports localOnly.
// ---------------------------------------------------------------------------

test("E6 H8: satellite-local accounts in status, account list, CLI and settings; administrative commands are READ_ONLY", async (t) => {
  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();
  const row = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });
  const ownerV2 = (accounts, homes) => {
    const dir = mkdtempSync(join(tmpdir(), "agy-h8-owner-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    createBridgeAccounts(dir, homes);
    writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts }));
    mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
    return readFileSync(join(dir, "accounts-state.json"), "utf8");
  };
  const setup = (sharedText, homes, { satellite = true } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "agy-h8-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const hostDataDir = join(root, "host-data");
    const bridgeDataDir = join(root, "bridge-data");
    mkdirSync(hostDataDir, { recursive: true });
    createBridgeAccounts(bridgeDataDir, homes);
    if (satellite) writeFileSync(join(bridgeDataDir, "pool-satellite"), "1\n");
    writeFileSync(join(bridgeDataDir, "accounts-state.json"), sharedText);
    const { fake, hostHarnesses } = wireServerWithHostEntries({
      hostEntry, serverPlugin, fastCliPoll: true,
      hostList: () => [makeHostResponse({ id: "h", name: "H", status: "connected" })],
      hosts: { h: { hostDataDir, tempDir: join(root, "tmp") } },
    });
    t.after(async () => {
      for (const h of hostHarnesses.values()) await h.experimental_dispose();
    });
    return { fake, bridgeDataDir };
  };
  const rows = (value) => value.accounts.map((a) => [a.label, a.position, a.tier, a.enabled, a.localOnly]);
  const files = (dir) => ["accounts-state.json", "accounts-overlay.json", "conversations-state.json"]
    .map((f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null));
  const assertReadOnly = async (fake, dir, label, labels) => {
    const before = files(dir);
    for (const [method, input] of [
      ["agy-pool.v1.account.setEnabled", { label, enabled: true }],
      ["agy-pool.v1.account.setEnabled", { label, enabled: false }],
      ["agy-pool.v1.account.move", { label, position: 1 }],
      ["agy-pool.v1.account.setTier", { label, tier: 7 }],
      ["agy-pool.v1.account.unpark", { label }],
      ["agy-pool.v1.account.clearCooldown", { label, group: "all" }],
      ["agy-pool.v1.account.reorder", { labels }],
    ]) {
      const res = await fake.harness.callRpc(method, { hostId: "h", ...input });
      assert.equal(res.ok, false, `${method} ${label}`);
      assert.equal(res.error.code, "READ_ONLY", `${method} ${label}`);
      assert.match(res.error.message, /add it on the owner/u, `${method} ${label}: hint`);
    }
    for (const argv of [
      ["account", "enable", label], ["account", "disable", label], ["account", "move", label, "1"],
      ["account", "tier", label, "7"], ["account", "unpark", label], ["account", "clear-cooldown", label],
      ["account", "reorder", "--json", "--", ...labels],
    ]) {
      const res = await fake.harness.runCli(argv.includes("--json") ? argv : [...argv, "--json"]);
      assert.equal(res.exitCode, 1, `${argv.join(" ")}: exit 1`);
      assert.equal(JSON.parse(res.stdout).error.code, "READ_ONLY", argv.join(" "));
      assert.match(JSON.parse(res.stdout).error.message, /add it on the owner/u);
    }
    assert.deepEqual(files(dir), before, `${label}: files unchanged`);
  };

  // v1 and v2: a local HOME without a shared record after the canonical positions.
  for (const format of ["v1", "v2"]) {
    const accounts = { c1: row({ priority: 20 }), c2: row({ priority: 5 }) };
    const sharedText = format === "v1" ? JSON.stringify({ accounts }) : ownerV2(accounts, ["c1", "c2"]);
    const { fake, bridgeDataDir } = setup(sharedText, ["c1", "loc"]);
    const status = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
    assert.equal(status.ok, true);
    assert.deepEqual(rows(status.value), [
      ["c1", 1, 20, true, false], ["c2", 2, 5, true, false], ["loc", 3, 10, true, true],
    ], `${format}: status`);
    const list = await fake.harness.callRpc("agy-pool.v1.account.list", { hostId: "h" });
    assert.deepEqual(rows(list.value), rows(status.value), `${format}: account list`);
    const human = await fake.harness.runCli(["account", "list"]);
    assert.equal(human.exitCode, 0);
    assert.match(human.stdout, /loc \(local only\)/u, `${format}: human output marks local only`);
    assert.doesNotMatch(human.stdout, /c1 \(local only\)/u);
    const statusHuman = await fake.harness.runCli(["status"]);
    assert.match(statusHuman.stdout, /loc \(local only\)/u);
    await assertReadOnly(fake, bridgeDataDir, "loc", ["c1", "c2", "loc"]);
  }

  // v2: archived owner records (no owner HOME) with the satellite's local HOME.
  {
    const sharedText = ownerV2({ c1: row(), arc: row({ priority: 30 }), arcOff: row({ priority: 0 }) }, ["c1"]);
    const { fake, bridgeDataDir } = setup(sharedText, ["c1", "arc", "arcOff"]);
    const status = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
    assert.deepEqual(rows(status.value), [
      ["c1", 1, 10, true, false], ["arc", 2, 30, true, true], ["arcOff", 3, 10, false, true],
    ], "archived rows after the canonical one, tier and enabled from the record");
    await assertReadOnly(fake, bridgeDataDir, "arcOff", ["c1", "arc", "arcOff"]);
  }

  // The owner never reports localOnly.
  {
    const { fake } = setup(JSON.stringify({ accounts: { c1: row() } }), ["c1", "loc"], { satellite: false });
    const status = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
    assert.deepEqual(rows(status.value).map((r) => r[4]), [false, false]);
  }

  // The settings section marks the row "Local only" without management actions.
  {
    const { fake } = setup(JSON.stringify({ accounts: { c1: row() } }), ["c1", "loc"]);
    const { doc, FakeNode, FakeElement, FakeEvent } = createMinimalDom();
    const saved = [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime];
    const fakeWin = {
      document: doc, navigator: { userAgent: "node" }, HTMLIFrameElement: class HTMLIFrameElement {},
      Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement, Event: FakeEvent, event: undefined,
      addEventListener() {}, removeEventListener() {},
    };
    doc.defaultView = fakeWin;
    globalThis.window = fakeWin;
    globalThis.document = doc;
    const React = require("react");
    globalThis.__bbPluginRuntime = {
      react: React,
      jsxRuntime: require("react/jsx-runtime"),
      pluginSdkApp: {
        definePluginApp: (setupFn) => setupFn,
        useRpc: () => ({ call: async (method, input) => await fake.harness.callRpc(method, input) }),
      },
    };
    const ReactDOM = require("react-dom");
    const { createRoot } = require("react-dom/client");
    const sections = [];
    const appMod = await import(`${pathToFileURL(join(process.cwd(), "dist", "app.js")).href}?h8=${Date.now()}`);
    appMod.default({ slots: { experimental_providerIcon: () => {}, settingsSection: (reg) => sections.push(reg) } });
    const container = new FakeElement("div", doc);
    doc.body.appendChild(container);
    const reactRoot = createRoot(container);
    try {
      ReactDOM.flushSync(() => {
        reactRoot.render(React.createElement(sections.find((x) => x.id === "agy-account-pool").component));
      });
      await waitFor(() => container.textContent.includes("loc"), 4_000, "satellite UI load");
      assert.match(container.textContent, /Local only/u);
      for (const label of ["Enable loc", "Position for loc", "Tier for loc", "Clear cooldown for loc", "Unpark loc"]) {
        const el = findByAriaLabel(container, label);
        if (el) assert.equal(el.disabled, true, `${label} is disabled`);
      }
      assert.ok(findByAriaLabel(container, "Enable loc"), "the row renders its (disabled) toggle");
    } finally {
      ReactDOM.flushSync(() => reactRoot.unmount());
      await sleep(30);
      [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime] = saved;
    }
  }
});
