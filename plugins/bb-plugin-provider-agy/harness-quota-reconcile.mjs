/**
 * Quota reconciliation & per-group cooldown harness:
 * 1. Subscription renewal/upgrade lifts a 57h stale quota cooldown via live
 *    `agy --output-format json -p /usage` on `turn/start` (solo Ultra carrier),
 *    clearing both `accounts-state.json` and `accounts-overlay.json`.
 * 2. `thread/resume` on a quota-cooled sticky owner whose live `/usage` now has
 *    capacity keeps the conversation on the owner (no sibling hop / context loss).
 * 3. Per-group quota isolation: exhausting Claude (`claude-opus-5-5`) marks
 *    `quotaCooldowns["3p"]` without blocking Gemini (`gemini-4-carbon`) on the
 *    same account, while subsequent Claude turns still see the 3P cooldown.
 * 4. Genuinely exhausted `/usage` (`remaining_fraction: 0`) preserves/reconciles
 *    the cooldown and emits honest 429 `rate-limit` + `provider.rateLimits` blocked.
 * 5. Stale historical `ineligibleAtMs` with a quota `lastError` still classifies
 *    as `"quota"` (429 `rate-limit`), never `"ineligible"`.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";
installTeardown();

const root = trackedMkdtemp(join(tmpdir(), "agy-quota-reconcile-"));
const workspace = join(root, "ws");
mkdirSync(workspace, { recursive: true });

const shim = join(root, "agy-bin");
const fake = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(shim, 0o755);

process.env.AGY_PATH = shim;
process.env.AGY_CLIPROXY = "0";
process.env.AGY_QUOTA_PROBE_TTL_MS = "0";
process.env.AGY_AUTO_RETRY_MAX = "0";
process.env.AGY_FAKE_TRANSCRIPT = join(root, "transcript.ndjson");
process.env.AGY_FAKE_CONTROL = join(root, "control.json");
process.env.AGY_FAKE_QUOTA_MSG =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 48h0m0s.";

const ultraCatalog = [
  ["gemini-4-carbon", "Gemini 4 Carbon"],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
  ["claude-opus-5-5", "Claude Opus 5.5"],
];
const freeCatalog = [
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
];

writeFileSync(
  process.env.AGY_FAKE_CONTROL,
  JSON.stringify({
    modelsByLabel: {
      u1: ultraCatalog,
      u2: freeCatalog,
    },
  }) + "\n",
);

const setControl = (patch) => {
  const cur = JSON.parse(readFileSync(process.env.AGY_FAKE_CONTROL, "utf8"));
  Object.assign(cur, patch);
  writeFileSync(process.env.AGY_FAKE_CONTROL, JSON.stringify(cur) + "\n");
};

for (const label of ["u1", "u2"]) {
  const cli = join(root, "accounts", label, ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
}

writeFileSync(
  join(root, "accounts-models.json"),
  JSON.stringify({
    accounts: {
      u1: {
        raw: ultraCatalog.map(([id, displayName]) => ({ id, displayName })),
        families: ["gemini-4-carbon", "gemini-4-hydrogen", "claude-opus-5-5"],
        unsupported: {},
        atMs: Date.now(),
      },
      u2: {
        raw: freeCatalog.map(([id, displayName]) => ({ id, displayName })),
        families: ["gemini-4-hydrogen"],
        unsupported: {},
        atMs: Date.now(),
      },
    },
  }) + "\n",
);

const makeUsagePayload = ({
  geminiRemaining,
  geminiResetIso,
  gemini5hRemaining,
  gemini5hResetIso,
  claudeRemaining = 1,
  claudeResetIso = "1970-01-01T00:00:00Z",
}) => ({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            ...(gemini5hRemaining !== undefined
              ? [
                  {
                    id: "gemini-5h",
                    name: "5-Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: gemini5hRemaining,
                    ...(gemini5hResetIso !== undefined ? { reset_time: gemini5hResetIso } : {}),
                  },
                ]
              : []),
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: geminiRemaining,
              reset_time: geminiResetIso,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: claudeRemaining,
              reset_time: claudeResetIso,
            },
          ],
        },
      ],
    },
  },
});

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
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      messages.push({ __nonJson: line });
    }
  }
  return true;
};

const { experimental_providerBridge: bridge } = await import(
  new URL("./dist/host.js", import.meta.url).href
);
bridge.start?.({ pluginId: "provider-agy", dataDir: root, tempDir: root });

const send = (m) => bridge.handleLine(JSON.stringify(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let reqSeq = 1;
const nextId = () => reqSeq++;
let creqSeq = 0;
const nextCreq = () => `creq_qr${"abcdefghjkmnpqrstuvwxyz23456789"[creqSeq++ % 31].repeat(8)}`;

async function waitFor(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(40);
  }
  process.stdout.write = originalWrite;
  console.error(`TIMEOUT: ${label}`);
  for (const m of messages.slice(-20)) {
    console.error(JSON.stringify(m).slice(0, 300));
  }
  process.exit(2);
}

const pol = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
};

const replies = (id) => messages.filter((m) => m.id === id);
const deltasFor = (tid) =>
  messages
    .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
    .flatMap((m) => m.params?.deltas ?? []);
const boundaries = (tid) => deltasFor(tid).filter((d) => d.kind === "turn.boundary");
const perrors = (tid) => deltasFor(tid).filter((d) => d.kind === "provider.error");
const rateLimits = (tid) => deltasFor(tid).filter((d) => d.kind === "provider.rateLimits");
const replaced = (tid) =>
  messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
const transcriptLines = () =>
  existsSync(join(root, "transcript.ndjson"))
    ? readFileSync(join(root, "transcript.ndjson"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

const readShared = () => JSON.parse(readFileSync(join(root, "accounts-state.json"), "utf8"));
const readOverlay = () =>
  existsSync(join(root, "accounts-overlay.json"))
    ? JSON.parse(readFileSync(join(root, "accounts-overlay.json"), "utf8"))
    : { accounts: {} };

const results = [];
const check = (id, ok, detail = "") => {
  results.push({ id, ok, detail });
};

// Initialize bridge
const initId = nextId();
send({
  jsonrpc: "2.0",
  id: initId,
  method: "initialize",
  params: {
    protocolVersion: 2,
    client: { name: "harness-quota-reconcile", version: "1" },
    grammarVersions: [2, 3],
  },
});
await waitFor(() => replies(initId).length === 1, 10_000, "initialize");

// --- Case 1: Subscription upgrade lifts 57h stale cooldown on solo carrier ---
{
  const staleCooldown = Date.now() + 57 * 3_600_000;
  const oldUsed = Date.now() - 3_600_000;
  writeFileSync(
    join(root, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        u1: {
          cooldownUntilMs: staleCooldown,
          lastUsedMs: oldUsed,
          lastError: "⚠ Individual quota reached. Resets in 57h8m2s.",
          priority: 2,
        },
        u2: {
          cooldownUntilMs: 0,
          lastUsedMs: 0,
          lastError: null,
          priority: 10,
        },
      },
    }) + "\n",
  );
  writeFileSync(
    join(root, "accounts-overlay.json"),
    JSON.stringify({
      accounts: {
        u1: {
          cooldownUntilMs: staleCooldown,
          lastUsedMs: oldUsed,
          lastError: "⚠ Individual quota reached. Resets in 57h8m2s.",
          writtenMs: oldUsed + 5_000,
        },
      },
    }) + "\n",
  );
  setControl({
    usageByLabel: {
      u1: makeUsagePayload({
        geminiRemaining: 0.96,
        geminiResetIso: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      }),
    },
  });

  const sId = nextId();
  send({
    jsonrpc: "2.0",
    id: sId,
    method: "thread/start",
    params: {
      threadId: "t-upgraded",
      cwd: workspace,
      options: { model: "gemini-4-carbon", reasoningLevel: "high", ...pol },
      instructionMode: "append",
    },
  });
  await waitFor(() => replies(sId).length === 1, 15_000, "t-upgraded start");
  const ptid = replies(sId)[0]?.result?.providerThreadId;

  const tId = nextId();
  send({
    jsonrpc: "2.0",
    id: tId,
    method: "turn/start",
    params: {
      threadId: "t-upgraded",
      providerThreadId: ptid,
      input: [{ type: "text", text: "continue after subscription upgrade", mentions: [] }],
      clientRequestId: nextCreq(),
      options: { model: "gemini-4-carbon", reasoningLevel: "high", ...pol },
    },
  });
  await waitFor(
    () => boundaries("t-upgraded").length >= 1,
    15_000,
    "t-upgraded turn completes",
  );

  const sharedAfter = readShared();
  const overlayAfter = readOverlay();
  check(
    "reconcile/upgraded-turn-succeeds",
    boundaries("t-upgraded").at(-1)?.status === "completed" &&
      perrors("t-upgraded").length === 0,
    `status=${boundaries("t-upgraded").at(-1)?.status} errs=${perrors("t-upgraded").length}`,
  );
  check(
    "reconcile/clears-shared-and-overlay-cooldown",
    (sharedAfter.accounts.u1?.cooldownUntilMs ?? -1) === 0 &&
      sharedAfter.accounts.u1?.lastError === null &&
      (overlayAfter.accounts.u1?.cooldownUntilMs ?? 0) === 0,
    `shared=${JSON.stringify(sharedAfter.accounts.u1)} overlay=${JSON.stringify(overlayAfter.accounts.u1)}`,
  );
}

// --- Case 2: thread/resume on sticky owner with lifted quota keeps context ---
{
  const staleCooldown = Date.now() + 24 * 3_600_000;
  const now = Date.now();
  const convId = "conv-sticky-u1";
  writeFileSync(
    join(root, "conversations-state.json"),
    JSON.stringify({ conversations: { [convId]: "u1" } }) + "\n",
  );
  writeFileSync(
    join(root, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        u1: {
          cooldownUntilMs: staleCooldown,
          lastUsedMs: now - 10_000,
          lastError: "⚠ Individual quota reached. Resets in 24h0m0s.",
          priority: 2,
        },
        u2: {
          cooldownUntilMs: 0,
          lastUsedMs: 0,
          lastError: null,
          priority: 10,
        },
      },
    }) + "\n",
  );
  try {
    unlinkSync(join(root, "accounts-overlay.json"));
  } catch {}

  const loadsBefore = transcriptLines().filter(
    (l) => l.method === "session/load" && l.home === "u1",
  ).length;
  const rId = nextId();
  send({
    jsonrpc: "2.0",
    id: rId,
    method: "thread/resume",
    params: {
      threadId: "t-resume-lifted",
      cwd: workspace,
      providerThreadId: convId,
      options: { model: "gemini-4-hydrogen", reasoningLevel: "high", ...pol },
      instructionMode: "append",
    },
  });
  await waitFor(() => replies(rId).length === 1, 15_000, "t-resume-lifted resume");
  const loadsAfter = transcriptLines().filter(
    (l) => l.method === "session/load" && l.home === "u1",
  ).length;
  check(
    "reconcile/resume-keeps-owner-without-context-loss",
    loadsAfter === loadsBefore + 1 && replaced("t-resume-lifted").length === 0,
    `loads=${loadsAfter - loadsBefore} replaced=${replaced("t-resume-lifted").length}`,
  );
}

// --- Case 3: Per-group quota isolation (3P Claude cooldown != Gemini cooldown)
{
  setControl({
    usageByLabel: null,
    modeByLabel: { u1: "quota-once" },
    quotaMsg:
      "⚠ 5-hour third-party usage limit reached. Please upgrade your subscription to increase your limits. Resets in 48h0m0s.",
  });
  const sClaude = nextId();
  send({
    jsonrpc: "2.0",
    id: sClaude,
    method: "thread/start",
    params: {
      threadId: "t-claude-quota",
      cwd: workspace,
      options: { model: "claude-opus-5-5", reasoningLevel: "high", ...pol },
      instructionMode: "append",
    },
  });
  await waitFor(() => replies(sClaude).length === 1, 15_000, "t-claude-quota start");
  const claudePtid = replies(sClaude)[0]?.result?.providerThreadId;

  const tClaude = nextId();
  send({
    jsonrpc: "2.0",
    id: tClaude,
    method: "turn/start",
    params: {
      threadId: "t-claude-quota",
      providerThreadId: claudePtid,
      input: [{ type: "text", text: "hit claude quota", mentions: [] }],
      clientRequestId: nextCreq(),
      options: { model: "claude-opus-5-5", reasoningLevel: "high", ...pol },
    },
  });
  await waitFor(
    () => boundaries("t-claude-quota").length >= 1,
    15_000,
    "t-claude-quota boundary",
  );
  setControl({ modeByLabel: {}, quotaMsg: undefined });

  const afterClaudeHit = readShared();
  check(
    "group-quota/claude-marks-3p-bucket",
    (afterClaudeHit.accounts.u1?.quotaCooldowns?.["3p"] ?? 0) > Date.now() &&
      afterClaudeHit.accounts.u1?.quotaCooldowns?.gemini === undefined,
    JSON.stringify(afterClaudeHit.accounts.u1),
  );

  // Immediately run Gemini 4 Carbon on u1 — must NOT be blocked by 3P cooldown!
  const sGemini = nextId();
  send({
    jsonrpc: "2.0",
    id: sGemini,
    method: "thread/start",
    params: {
      threadId: "t-gemini-free",
      cwd: workspace,
      options: { model: "gemini-4-carbon", reasoningLevel: "high", ...pol },
      instructionMode: "append",
    },
  });
  await waitFor(() => replies(sGemini).length === 1, 15_000, "t-gemini-free start");
  const geminiPtid = replies(sGemini)[0]?.result?.providerThreadId;

  const tGemini = nextId();
  send({
    jsonrpc: "2.0",
    id: tGemini,
    method: "turn/start",
    params: {
      threadId: "t-gemini-free",
      providerThreadId: geminiPtid,
      input: [{ type: "text", text: "gemini works while claude is cooled", mentions: [] }],
      clientRequestId: nextCreq(),
      options: { model: "gemini-4-carbon", reasoningLevel: "high", ...pol },
    },
  });
  await waitFor(
    () => boundaries("t-gemini-free").length >= 1,
    15_000,
    "t-gemini-free completes",
  );
  check(
    "group-quota/gemini-unaffected-by-3p-cooldown",
    boundaries("t-gemini-free").at(-1)?.status === "completed" &&
      perrors("t-gemini-free").length === 0,
    `status=${boundaries("t-gemini-free").at(-1)?.status}`,
  );

  // Meanwhile a second Claude turn (with empty /usage fixture so ledger stands) still sees 3P cooldown!
  const tClaude2 = nextId();
  send({
    jsonrpc: "2.0",
    id: tClaude2,
    method: "turn/start",
    params: {
      threadId: "t-claude-quota",
      providerThreadId: claudePtid,
      input: [{ type: "text", text: "claude still cooled", mentions: [] }],
      clientRequestId: nextCreq(),
      options: { model: "claude-opus-5-5", reasoningLevel: "high", ...pol },
    },
  });
  await waitFor(() => replies(tClaude2).length === 1, 15_000, "t-claude-quota second turn reply");
  check(
    "group-quota/claude-remains-cooled",
    replies(tClaude2)[0]?.error?.message === "account in quota cooldown",
    JSON.stringify(replies(tClaude2)[0]),
  );
}

// --- Case 4: Genuinely exhausted /usage + historical ineligibleAtMs -> 429 ---
{
  const realResetMs = Date.now() + 2 * 3_600_000;
  const tenHoursMs = Date.now() + 10 * 3_600_000;
  writeFileSync(
    join(root, "accounts-state.json"),
    JSON.stringify({
      schemaVersion: 2,
      pool: { accountSelection: "lru", switchThreshold: 0.98 },
      routingRevision: 0,
      accounts: {
        u1: {
          enabled: true,
          order: 1,
          inventoryPresent: true,
          priority: 2,
          cooldownUntilMs: tenHoursMs,
          wholeAccountCooldownUntilMs: 0,
          quotaCooldowns: { gemini: tenHoursMs },
          quotaCooldownWindows: {
            gemini: {
              source: "unknown",
              required: [{ durationMs: 18_000_000 }, { durationMs: 604_800_000 }],
              held: [],
            },
          },
          lastUsedMs: Date.now() - 5_000,
          lastError: "⚠ Individual quota reached. Resets in 10h0m0s.",
          ineligibleAtMs: Date.now() - 7 * 86_400_000, // historical location glitch 7 days ago
        },
        u2: {
          enabled: true,
          order: 2,
          inventoryPresent: true,
          priority: 10,
          cooldownUntilMs: 0,
          lastUsedMs: 0,
          lastError: null,
        },
      },
    }) + "\n",
  );
  try {
    unlinkSync(join(root, "accounts-overlay.json"));
  } catch {}
  setControl({
    usageByLabel: {
      u1: makeUsagePayload({
        gemini5hRemaining: 0.8,
        gemini5hResetIso: new Date(Date.now() + 5 * 3_600_000).toISOString(),
        geminiRemaining: 0,
        geminiResetIso: new Date(realResetMs).toISOString(),
      }),
    },
  });

  const sExhausted = nextId();
  send({
    jsonrpc: "2.0",
    id: sExhausted,
    method: "thread/start",
    params: {
      threadId: "t-still-exhausted",
      cwd: workspace,
      options: { model: "gemini-4-carbon", reasoningLevel: "high", ...pol },
      instructionMode: "append",
    },
  });
  await waitFor(() => replies(sExhausted).length === 1, 15_000, "t-still-exhausted start");
  const exPtid = replies(sExhausted)[0]?.result?.providerThreadId;

  const tExhausted = nextId();
  send({
    jsonrpc: "2.0",
    id: tExhausted,
    method: "turn/start",
    params: {
      threadId: "t-still-exhausted",
      providerThreadId: exPtid,
      input: [{ type: "text", text: "try when genuinely exhausted", mentions: [] }],
      clientRequestId: nextCreq(),
      options: { model: "gemini-4-carbon", reasoningLevel: "high", ...pol },
    },
  });
  await waitFor(() => replies(tExhausted).length === 1, 15_000, "t-still-exhausted turn reply");
  const exErr = perrors("t-still-exhausted").at(-1);
  const exRl = rateLimits("t-still-exhausted").at(-1)?.rateLimits?.windows?.[0];
  check(
    "reconcile/exhausted-stays-429-not-ineligible",
    replies(tExhausted)[0]?.error?.message === "account in quota cooldown" &&
      exErr?.errorInfo?.category === "rate-limit" &&
      exErr?.errorInfo?.httpStatusCode === 429 &&
      typeof exRl?.resetsAtMs === "number" &&
      Math.abs(exRl.resetsAtMs - realResetMs) < 15_000,
    `reply=${JSON.stringify(replies(tExhausted)[0])} err=${JSON.stringify(exErr)} rl=${JSON.stringify(exRl)}`,
  );

  // --- Case 5: Same live session unblocks immediately once cooldown clears ---
  // Previously `session.rateLimitsBlocked` kept stale `blockedResetsAtMs` in
  // memory even after `cooldownUntilMs` became 0 on disk, causing `drainQueue`
  // to stall the next `turn/start` for 5 minutes (`provider_turn_start_deadline`).
  writeFileSync(
    join(root, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        u1: {
          cooldownUntilMs: 0,
          lastUsedMs: Date.now() + 1_000,
          lastError: null,
          priority: 2,
        },
        u2: {
          cooldownUntilMs: 0,
          lastUsedMs: 0,
          lastError: null,
          priority: 10,
        },
      },
    }) + "\n",
  );
  try {
    unlinkSync(join(root, "accounts-overlay.json"));
  } catch {}
  setControl({ usageByLabel: null });

  const tUnblocked = nextId();
  send({
    jsonrpc: "2.0",
    id: tUnblocked,
    method: "turn/start",
    params: {
      threadId: "t-still-exhausted",
      providerThreadId: exPtid,
      input: [{ type: "text", text: "runs immediately without stalling", mentions: [] }],
      clientRequestId: nextCreq(),
      options: { model: "gemini-4-carbon", reasoningLevel: "high", ...pol },
    },
  });
  await waitFor(
    () =>
      boundaries("t-still-exhausted").some((b) => b.status === "completed"),
    10_000,
    "t-still-exhausted unblocked turn completes",
  );
  check(
    "reconcile/live-session-rateLimitsBlocked-clears-when-ledger-uncooled",
    boundaries("t-still-exhausted").at(-1)?.status === "completed" &&
      rateLimits("t-still-exhausted").at(-1)?.rateLimits?.status === "allowed",
    `lastBoundary=${JSON.stringify(boundaries("t-still-exhausted").at(-1))} lastRl=${JSON.stringify(rateLimits("t-still-exhausted").at(-1))}`,
  );
}

// --- Case 6: Audit regression suite (unit + integration) ---------------------
{
  const accountsMod = await import(new URL("./src/accounts.ts", import.meta.url).href);
  const cliMod = await import(new URL("./src/agy-cli.ts", import.meta.url).href);
  const installsMod = await import(new URL("./src/installs.ts", import.meta.url).href);

  const now = Date.now();
  const resetIso = new Date(now + 10 * 3_600_000).toISOString();
  const resetMs = Date.parse(resetIso);

  // 6a: Sub-1% residual (0.0004288 from live nik80525 /usage) & omitempty/amount/disabled
  const subOnePct = cliMod.parseAgyUsageQuota(
    JSON.stringify(
      makeUsagePayload({
        geminiRemaining: 0.0004288000054657459,
        geminiResetIso: resetIso,
        claudeRemaining: 0.76,
      }),
    ),
    now,
  );
  check(
    "audit/usage-sub-1pct-treated-as-exhausted",
    subOnePct !== null &&
      subOnePct.geminiResetAtMs === resetMs &&
      subOnePct.threePartyResetAtMs === 0,
    JSON.stringify(subOnePct),
  );

  const omittedAndDisabled = cliMod.parseAgyUsageQuota(
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [{ id: "gemini-weekly", window: "weekly", reset_time: resetIso }],
            },
            {
              name: "Claude and GPT models",
              buckets: [{ id: "3p-weekly", window: "weekly", remaining_amount: 0, disabled: true, reset_time: resetIso }],
            },
          ],
        },
      },
    }),
    now,
  );
  check(
    "audit/usage-omitempty-and-disabled-buckets",
    omittedAndDisabled !== null &&
      omittedAndDisabled.geminiResetAtMs === resetMs &&
      omittedAndDisabled.threePartyResetAtMs === resetMs,
    JSON.stringify(omittedAndDisabled),
  );

  // 6b: Manual cooldownUntilMs=0 on disk clamps orphaned quotaCooldowns
  const manualZeroDir = trackedMkdtemp(join(tmpdir(), "agy-audit-zero-"));
  writeFileSync(
    join(manualZeroDir, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        a1: {
          cooldownUntilMs: 0,
          lastUsedMs: 100,
          lastError: null,
          quotaCooldowns: { gemini: now + 50_000_000 },
        },
        a2: {
          install: "secondary",
        },
      },
    }) + "\n",
  );
  const loadedZero = accountsMod.loadLedger(manualZeroDir);
  accountsMod.markAccountCooldown(loadedZero, "a2", now + 60_000, "test");
  check(
    "audit/manual-zero-cooldown-clamps-quotaCooldowns-and-no-nan",
    accountsMod.effectiveCooldownUntilMs(loadedZero.accounts.a1, "gemini-4-neon") === 0 &&
      loadedZero.accounts.a1.quotaCooldowns === undefined &&
      Number.isFinite(loadedZero.accounts.a2.cooldownUntilMs) &&
      loadedZero.accounts.a2.cooldownUntilMs === now + 60_000,
    JSON.stringify(loadedZero.accounts),
  );

  // 6c: Short whole-account crash cooldown + 48h 3P quota does NOT block Gemini for 48h;
  //     2h whole-account cooldown on top of 57h Gemini quota DOES block 3P for 2h.
  const mixLedger = { accounts: {}, conversations: {} };
  accountsMod.markAccountCooldown(mixLedger, "m1", now + 60_000, "session start failed");
  accountsMod.markAccountQuotaCooldown(
    mixLedger,
    "m1",
    now + 48 * 3_600_000,
    "Resets in 48h0m0s",
    "claude-opus-5-5",
  );
  const gemAfterCrashAnd3p = accountsMod.effectiveCooldownUntilMs(
    mixLedger.accounts.m1,
    "gemini-4-neon",
  );
  const claudeAfterCrashAnd3p = accountsMod.effectiveCooldownUntilMs(
    mixLedger.accounts.m1,
    "claude-opus-5-5",
  );
  accountsMod.markAccountQuotaCooldown(
    mixLedger,
    "m2",
    now + 57 * 3_600_000,
    "Resets in 57h0m0s",
    "gemini-4-neon",
  );
  accountsMod.markAccountCooldown(
    mixLedger,
    "m2",
    now + 2 * 3_600_000,
    "location refusal",
  );
  const claudeAfterLocation = accountsMod.effectiveCooldownUntilMs(
    mixLedger.accounts.m2,
    "claude-opus-5-5",
  );
  check(
    "audit/whole-vs-group-cooldown-composition",
    gemAfterCrashAnd3p === now + 60_000 &&
      claudeAfterCrashAnd3p === now + 48 * 3_600_000 &&
      claudeAfterLocation === now + 2 * 3_600_000,
    `gem=${gemAfterCrashAnd3p - now} claude3p=${claudeAfterCrashAnd3p - now} claudeLoc=${claudeAfterLocation - now}`,
  );

  // 6d: isQuotaCooldownOnly protects 2h eligibility window even if lastError overwritten
  const locLedger = { accounts: {}, conversations: {} };
  accountsMod.markAccountCooldown(locLedger, "loc", now + 7_200_000, "session start failed");
  accountsMod.markAccountIneligible(locLedger, "loc");
  check(
    "audit/eligibility-window-protected-against-usage-wipe",
    accountsMod.isQuotaCooldownOnly(locLedger.accounts.loc, now + 1_000) === false,
    JSON.stringify(locLedger.accounts.loc),
  );

  // 6e: Concurrent wrapper saveLedger preserves sibling's fresher reconciliation
  const raceDir = trackedMkdtemp(join(tmpdir(), "agy-audit-race-"));
  mkdirSync(join(raceDir, "accounts", "r1", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(
    join(raceDir, "accounts", "r1", ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    '{"auth_method":"consumer"}\n',
  );
  writeFileSync(
    join(raceDir, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        r1: { cooldownUntilMs: now + 3_600_000, lastUsedMs: 100, lastError: "429" },
      },
    }) + "\n",
  );
  const w1 = accountsMod.loadLedger(raceDir);
  const w2 = accountsMod.loadLedger(raceDir);
  await sleep(5);
  accountsMod.reconcileAccountQuotaCooldown(
    w1,
    "r1",
    { geminiResetAtMs: 0, threePartyResetAtMs: 0 },
    0,
    Date.now(),
  );
  accountsMod.saveLedger(raceDir, w1);
  await sleep(5);
  accountsMod.markAccountUse(w2, "r1");
  accountsMod.saveLedger(raceDir, w2);
  const afterRace = accountsMod.loadLedger(raceDir);
  check(
    "audit/concurrent-wrapper-use-preserves-reconciled-zero",
    afterRace.accounts.r1?.cooldownUntilMs === 0 &&
      afterRace.accounts.r1?.lastError === null,
    JSON.stringify(afterRace.accounts.r1),
  );

  // 6f: installs directory rejection + emoji FE0F + end-to-end "Resets in 2 hours." parser
  const dirInstallRoot = trackedMkdtemp(join(tmpdir(), "agy-audit-inst-"));
  const subDir = join(dirInstallRoot, "not-a-file");
  mkdirSync(subDir, { recursive: true, mode: 0o755 });
  writeFileSync(
    join(dirInstallRoot, "agy-installs.json"),
    JSON.stringify({ installs: { main: { bin: subDir } }, default: "main" }) + "\n",
  );
  const dirRes = installsMod.resolveInstall(dirInstallRoot, undefined);

  // End-to-end check on bridge: "⚠️ Individual quota reached. Resets in 2 hours."
  // (both FE0F variation selector AND natural-language "2 hours" unit!)
  setControl({
    modeByLabel: { u1: "quota-always" },
    quotaMsg:
      "⚠️ Individual quota reached. Please upgrade your subscription. Resets in 2 hours.",
    usageByLabel: null,
  });
  const t0 = Date.now();
  const claudeBefore2h = readShared().accounts.u1?.quotaCooldowns?.["3p"] ?? 0;
  const sHours = nextId();
  send({
    jsonrpc: "2.0",
    id: sHours,
    method: "thread/start",
    params: {
      threadId: "t-two-hours",
      cwd: workspace,
      options: { model: "claude-opus-5-5", reasoningLevel: "xhigh", ...pol },
      instructionMode: "append",
    },
  });
  await waitFor(() => replies(sHours).length === 1, 15_000, "t-two-hours start");
  const ptidHours = replies(sHours)[0]?.result?.providerThreadId;
  const tHours = nextId();
  send({
    jsonrpc: "2.0",
    id: tHours,
    method: "turn/start",
    params: {
      threadId: "t-two-hours",
      providerThreadId: ptidHours,
      input: [{ type: "text", text: "[[quota]] test 2 hours reset", mentions: [] }],
      clientRequestId: nextCreq(),
      options: { model: "claude-opus-5-5", reasoningLevel: "xhigh", ...pol },
    },
  });
  await waitFor(
    () => boundaries("t-two-hours").some((b) => b.status === "failed"),
    15_000,
    "t-two-hours quota boundary",
  );
  const u1After2h = readShared().accounts.u1;
  const gemini2hCool = u1After2h?.quotaCooldowns?.gemini ?? 0;
  const claude2hCool = u1After2h?.quotaCooldowns?.["3p"] ?? 0;
  setControl({ modeByLabel: {}, quotaMsg: undefined });
  check(
    "audit/reset-parser-2hours-fe0f-and-installs-dir",
    gemini2hCool >= t0 + 7_200_000 &&
      gemini2hCool <= t0 + 7_220_000 &&
      claude2hCool === claudeBefore2h &&
      dirRes.kind === "unavailable" &&
      accountsMod.isAgentQuotaMessage("⚠️ Individual quota reached. Resets in 2h.") &&
      accountsMod.isAgentValidationMessage("⚠️ Verification Required") &&
      accountsMod.isAgentMarkerCandidate("   ⚠️ Individual quota"),
    JSON.stringify({ gemini2hDeltaMs: gemini2hCool - t0, claude2hCool, claudeBefore2h, dirRes }),
  );
}

process.stdout.write = originalWrite;
let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"} ${r.id}${r.detail ? ` — ${r.detail}` : ""}`);
  if (!r.ok) failed += 1;
}
if (failed > 0) {
  process.exit(1);
}
process.exit(0);
