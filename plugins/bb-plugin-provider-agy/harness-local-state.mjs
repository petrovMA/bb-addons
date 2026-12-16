/**
 * Instance-local state harness — spec §2.1 test block in §11 п.2.
 *
 * Part A drives src/accounts.ts directly: pin migration and union,
 * overlay merge/drop rules, dirtyLabels discipline, merge-on-save between
 * two writers of the same instance.
 *
 * Part B drives the built dist/host.js once per transport (ACP default,
 * then AGY_TRANSPORT=stream-json — the bundle re-evaluates the transport
 * pick on a fresh import URL): a conversation pin survives a keeper-style
 * rewrite of accounts-state.json, and a locally-set cooldown keeps a
 * pinned resume off the dead HOME until it expires.
 *
 * Usage: node --experimental-strip-types harness-local-state.mjs
 */
import {
  mkdirSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";
installTeardown();

const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, ok]);
  say(`${ok ? "pass" : "FAIL"} ${name} ${detail}`);
};

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
const writeJson = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`);

// ===========================================================================
// Part A — ledger mechanics on the source module.
// ===========================================================================
const acct = await import(new URL("./src/accounts.ts", import.meta.url).href);
const {
  loadLedger,
  saveLedger,
  rememberConversation,
  conversationAccount,
  markAccountUse,
  markAccountCooldown,
  markAccountIneligible,
  pickAccount,
} = acct;

const rootA = trackedMkdtemp(join(tmpdir(), "agy-localstate-"));
// Real pool labels always have accounts/<label>/ homes — overlay records
// for labels absent from BOTH the shared file and accounts/ are ghosts
// and get cleaned on save.
for (const label of ["a1", "a2", "a3"]) {
  mkdirSync(join(rootA, "accounts", label), { recursive: true });
}
const sharedPath = join(rootA, "accounts-state.json");
const convPath = join(rootA, "conversations-state.json");
const overlayPath = join(rootA, "accounts-overlay.json");
writeJson(sharedPath, {
  accounts: {
    a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
  },
  conversations: { "legacy-pin": "a1" },
});

// A1: legacy shared pins migrate eagerly — the local file appears on load,
// before this instance ever saved.
const l1 = loadLedger(rootA);
check(
  "localstate/legacy-pin-eager-migration",
  existsSync(convPath) &&
    readJson(convPath)?.conversations?.["legacy-pin"] === "a1" &&
    l1.conversations["legacy-pin"] === "a1",
  JSON.stringify(readJson(convPath)),
);

// A2: save persists pins locally and the shared file loses the field.
saveLedger(rootA, l1);
check(
  "localstate/save-drops-shared-conversations",
  readJson(sharedPath)?.conversations === undefined &&
    readJson(convPath)?.conversations?.["legacy-pin"] === "a1",
  JSON.stringify(Object.keys(readJson(sharedPath) ?? {})),
);

// A3: a keeper-style rewrite of the shared file (no conversations, no
// marks) cannot erase the pin.
writeJson(sharedPath, { accounts: {} });
check(
  "localstate/pin-survives-keeper-rewrite",
  conversationAccount(loadLedger(rootA), "legacy-pin") === "a1",
  "",
);

// A4: helper-set marks land in the overlay with writtenMs, and survive the
// next shared rewrite — quota cooldown, use stamp and a parking alike.
const l2 = loadLedger(rootA);
markAccountCooldown(l2, "a1", Date.now() + 3_600_000, "quota 429");
markAccountUse(l2, "a2");
markAccountIneligible(l2, "a3", { parkedReason: "auth-dead" });
saveLedger(rootA, l2);
const overlay1 = readJson(overlayPath);
check(
  "localstate/helper-marks-reach-overlay",
  (overlay1?.accounts?.a1?.cooldownUntilMs ?? 0) > Date.now() &&
    typeof overlay1?.accounts?.a1?.writtenMs === "number" &&
    (overlay1?.accounts?.a2?.lastUsedMs ?? 0) > 0 &&
    (overlay1?.accounts?.a3?.ineligibleAtMs ?? 0) > 0 &&
    overlay1?.accounts?.a3?.parkedReason === "auth-dead",
  JSON.stringify(overlay1),
);
writeJson(sharedPath, { accounts: {} }); // keeper wipes every mark
const l3 = loadLedger(rootA);
check(
  "localstate/overlay-survives-keeper-rewrite",
  (l3.accounts.a1?.cooldownUntilMs ?? 0) > Date.now() &&
    (l3.accounts.a2?.lastUsedMs ?? 0) > 0 &&
    (l3.accounts.a3?.ineligibleAtMs ?? 0) > 0 &&
    l3.accounts.a3?.parkedReason === "auth-dead",
  JSON.stringify(l3.accounts),
);

// A5: shared side fresher than the shadow lifts it whole — numbers merge
// by max only while the shadow applies.
const freshMs = Date.now() + 60_000;
writeJson(sharedPath, {
  accounts: {
    a1: { cooldownUntilMs: 0, lastUsedMs: freshMs, lastError: null },
    a2: { cooldownUntilMs: 0, lastUsedMs: freshMs, lastError: null },
    a3: { cooldownUntilMs: 0, lastUsedMs: freshMs, lastError: null },
  },
});
const l4 = loadLedger(rootA);
check(
  "localstate/fresh-shared-lastused-drops-shadow",
  l4.accounts.a1?.cooldownUntilMs === 0 &&
    (l4.accounts.a3?.ineligibleAtMs ?? undefined) === undefined &&
    l4.accounts.a3?.parkedReason === undefined &&
    l4.accounts.a2?.lastUsedMs === freshMs,
  JSON.stringify(l4.accounts),
);

// A6: while the shadow applies, numeric fields take the max of both sides —
// a fresher shared cooldown is not masked by an older overlay one.
{
  const sh = readJson(sharedPath);
  sh.accounts.a1 = {
    cooldownUntilMs: Date.now() + 7_200_000,
    lastUsedMs: 0, // older than the shadow's writtenMs
    lastError: null,
  };
  writeJson(sharedPath, sh);
  const merged = loadLedger(rootA).accounts.a1;
  check(
    "localstate/numeric-fields-merge-max",
    (merged?.cooldownUntilMs ?? 0) > Date.now() + 7_190_000 &&
      merged?.lastError === "quota 429",
    JSON.stringify(merged),
  );
}

// A7: dirtyLabels discipline — a direct field write never reaches the
// overlay, so the next keeper wipe erases it (why helpers are mandatory).
{
  const l = loadLedger(rootA);
  l.accounts.a1.cooldownUntilMs = Date.now() + 9_999_000;
  saveLedger(rootA, l);
  const ov = readJson(overlayPath)?.accounts?.a1;
  check(
    "localstate/direct-write-skips-overlay",
    (ov?.cooldownUntilMs ?? 0) < Date.now() + 7_300_000,
    `overlay a1 cooldown=${ov?.cooldownUntilMs}`,
  );
}

// A8: a save carrying only a conversation pin does not bump overlay
// writtenMs (no idle writes on the shadow file).
{
  const before = readJson(overlayPath)?.accounts?.a1?.writtenMs ?? null;
  const l = loadLedger(rootA);
  rememberConversation(l, "pin-only", "a1");
  await new Promise((r) => setTimeout(r, 15));
  saveLedger(rootA, l);
  const after = readJson(overlayPath)?.accounts?.a1?.writtenMs ?? null;
  check(
    "localstate/pin-only-save-keeps-writtenms",
    before === after && readJson(convPath)?.conversations?.["pin-only"] === "a1",
    `writtenMs ${before} -> ${after}`,
  );
}

// A9: two parallel writers of one instance merge on save — pins union,
// overlay records merge per label.
{
  const w1 = loadLedger(rootA);
  const w2 = loadLedger(rootA);
  rememberConversation(w1, "conv-w1", "a1");
  markAccountCooldown(w1, "a1", Date.now() + 5_000, "w1 mark");
  saveLedger(rootA, w1);
  rememberConversation(w2, "conv-w2", "a2");
  markAccountCooldown(w2, "a2", Date.now() + 5_000, "w2 mark");
  saveLedger(rootA, w2); // stale view, must not lose w1's work
  const conv = readJson(convPath)?.conversations ?? {};
  const ov = readJson(overlayPath)?.accounts ?? {};
  const merged = loadLedger(rootA);
  check(
    "localstate/two-writers-merge-on-save",
    conv["conv-w1"] === "a1" &&
      conv["conv-w2"] === "a2" &&
      ov.a1 !== undefined &&
      ov.a2 !== undefined &&
      merged.conversations["conv-w1"] === "a1" &&
      merged.conversations["conv-w2"] === "a2",
    JSON.stringify({ conv, ov: Object.keys(ov) }),
  );
}

// A10: same-label overlay race — two parallel ledgers dirty the SAME
// label; the per-field disk merge keeps each side's fields: w1's cooldown
// survives w2's stale snapshot, and w2's fresher strings win (its null
// lastError is a value, not an absence).
{
  const race = trackedMkdtemp(join(tmpdir(), "agy-localstate-race-"));
  writeJson(join(race, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  const w1 = loadLedger(race);
  const w2 = loadLedger(race); // stale snapshot from the same load point
  const cooldownUntil = Date.now() + 5_000;
  markAccountCooldown(w1, "a1", cooldownUntil, "w1 429");
  saveLedger(race, w1);
  markAccountIneligible(w2, "a1", { parkedReason: "auth-dead" });
  saveLedger(race, w2); // carries neither w1's cooldown nor its error
  const a1 = readJson(join(race, "accounts-overlay.json"))?.accounts?.a1;
  check(
    "localstate/same-label-overlay-race-field-merge",
    (a1?.cooldownUntilMs ?? 0) >= cooldownUntil &&
      (a1?.ineligibleAtMs ?? 0) > 0 &&
      a1?.parkedReason === "auth-dead" &&
      a1?.lastError === null,
    JSON.stringify(a1),
  );
}

// A11: re-pin race — a stale ledger must not write a neighbour's re-pin
// back: save pushes only dirtyPins keys over the disk map.
{
  const repin = trackedMkdtemp(join(tmpdir(), "agy-localstate-repin-"));
  writeJson(join(repin, "accounts-state.json"), { accounts: {} });
  const w1 = loadLedger(repin);
  rememberConversation(w1, "conv", "a1");
  saveLedger(repin, w1); // disk: conv -> a1
  const w3 = loadLedger(repin);
  const w4 = loadLedger(repin); // both snapshots see conv -> a1
  rememberConversation(w3, "conv", "a2");
  saveLedger(repin, w3); // disk: conv -> a2
  rememberConversation(w4, "other", "a1");
  saveLedger(repin, w4); // w4's stale conv -> a1 must not come back
  const conv =
    readJson(join(repin, "conversations-state.json"))?.conversations ?? {};
  check(
    "localstate/stale-ledger-keeps-neighbour-repin",
    conv["conv"] === "a2" && conv["other"] === "a1",
    JSON.stringify(conv),
  );
}

// A12: broken JSON in each of the three files — load treats each as empty
// instead of throwing.
{
  const broken = trackedMkdtemp(join(tmpdir(), "agy-localstate-broken-"));
  writeFileSync(join(broken, "accounts-state.json"), "{ nope");
  writeFileSync(join(broken, "conversations-state.json"), "%%%");
  writeFileSync(join(broken, "accounts-overlay.json"), "not json");
  let brokenLoad = null;
  try {
    brokenLoad = loadLedger(broken);
  } catch (e) {
    brokenLoad = e;
  }
  check(
    "localstate/broken-json-files-load-empty",
    !(brokenLoad instanceof Error) &&
      Object.keys(brokenLoad?.accounts ?? { x: 1 }).length === 0 &&
      Object.keys(brokenLoad?.conversations ?? { x: 1 }).length === 0,
    brokenLoad instanceof Error ? String(brokenLoad) : "ok",
  );
}

// A13: the shadow dies by untilMs too — an expired overlay cooldown stops
// masking the account; expiry is decided against `now` at use.
{
  const exp = trackedMkdtemp(join(tmpdir(), "agy-localstate-exp-"));
  writeJson(join(exp, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(exp, "accounts-overlay.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: Date.now() - 1_000,
        lastUsedMs: 0,
        lastError: "old 429",
        writtenMs: Date.now(),
      },
    },
  });
  const l = loadLedger(exp);
  const pick = pickAccount(l, [{ label: "a1", home: "/x", proxy: null }]);
  check(
    "localstate/expired-shadow-cools-off",
    (l.accounts.a1?.cooldownUntilMs ?? Infinity) <= Date.now() &&
      pick?.label === "a1",
    JSON.stringify(l.accounts.a1),
  );
}

// A14: ghost cleanup — an overlay record for a label absent from both the
// shared file and accounts/ is dropped on the next dirty save and does
// not leak into the shared write; a label with an accounts/ dir survives.
{
  const ghost = trackedMkdtemp(join(tmpdir(), "agy-localstate-ghost-"));
  mkdirSync(join(ghost, "accounts", "a1"), { recursive: true });
  mkdirSync(join(ghost, "accounts", "dirkept"), { recursive: true });
  writeJson(join(ghost, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(ghost, "accounts-overlay.json"), {
    accounts: {
      ghost: {
        cooldownUntilMs: 0, lastUsedMs: 1, lastError: null, writtenMs: 1,
      },
      dirkept: {
        cooldownUntilMs: 0, lastUsedMs: 1, lastError: null, writtenMs: 1,
      },
    },
  });
  const l = loadLedger(ghost);
  markAccountCooldown(l, "a1", Date.now() + 5_000, "touch");
  saveLedger(ghost, l);
  const ov = readJson(join(ghost, "accounts-overlay.json"))?.accounts ?? {};
  const sh = readJson(join(ghost, "accounts-state.json"))?.accounts ?? {};
  check(
    "localstate/ghost-records-cleaned-on-save",
    ov.ghost === undefined &&
      ov.dirkept !== undefined &&
      ov.a1 !== undefined &&
      sh.ghost === undefined,
    JSON.stringify({ ov: Object.keys(ov), sh: Object.keys(sh) }),
  );
}

// A15: eager migration fires on a broken local file — legacy shared pins
// are rewritten locally even though conversations-state.json exists.
{
  const em = trackedMkdtemp(join(tmpdir(), "agy-localstate-eager-"));
  writeJson(join(em, "accounts-state.json"), {
    accounts: {},
    conversations: { "leg-1": "a1" },
  });
  writeFileSync(join(em, "conversations-state.json"), "%%%broken");
  const l = loadLedger(em);
  check(
    "localstate/eager-migration-on-broken-local",
    l.conversations["leg-1"] === "a1" &&
      readJson(join(em, "conversations-state.json"))?.conversations?.[
        "leg-1"
      ] === "a1",
    JSON.stringify(readJson(join(em, "conversations-state.json"))),
  );
}

// A16: writtenMs == shared.lastUsedMs boundary — the shadow still applies
// (equal stamps are deliberate: only strictly fresher shared lifts it);
// ineligibleAtMs merges by max, here won by the shared side.
{
  const bnd = trackedMkdtemp(join(tmpdir(), "agy-localstate-bound-"));
  const T = Date.now();
  writeJson(join(bnd, "accounts-state.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: 0, lastUsedMs: T, lastError: "shared",
        ineligibleAtMs: 200,
      },
    },
  });
  writeJson(join(bnd, "accounts-overlay.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: T + 5_000, lastUsedMs: 0,
        lastError: null, parkedReason: "auth-dead",
        ineligibleAtMs: 123, writtenMs: T,
      },
    },
  });
  const a1 = loadLedger(bnd).accounts.a1;
  check(
    "localstate/shadow-boundary-writtenms-eq-lastused",
    a1?.cooldownUntilMs === T + 5_000 &&
      a1?.lastUsedMs === T &&
      a1?.ineligibleAtMs === 200 &&
      a1?.parkedReason === "auth-dead" &&
      a1?.lastError === null,
    JSON.stringify(a1),
  );
}

// A17: reverse same-label race — the stale writer did NOT touch the
// string fields (markAccountUse bumps only lastUsedMs), so its save must
// yield parkedReason/lastError to the neighbour's fresher overlay record
// instead of erasing them with the load-time snapshot.
{
  const rr = trackedMkdtemp(join(tmpdir(), "agy-localstate-revrace-"));
  writeJson(join(rr, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  const w1 = loadLedger(rr);
  const w2 = loadLedger(rr); // stale snapshot from the same load point
  markAccountIneligible(w1, "a1", { parkedReason: "auth-dead" });
  markAccountCooldown(w1, "a1", Date.now() + 5_000, "w1 429");
  saveLedger(rr, w1);
  markAccountUse(w2, "a1"); // numeric only — strings are load-stale
  saveLedger(rr, w2);
  const a1 = readJson(join(rr, "accounts-overlay.json"))?.accounts?.a1;
  check(
    "localstate/stale-writer-keeps-neighbour-strings",
    a1?.parkedReason === "auth-dead" &&
      a1?.lastError === "w1 429" &&
      (a1?.lastUsedMs ?? 0) > 0 &&
      (a1?.ineligibleAtMs ?? 0) > 0,
    JSON.stringify(a1),
  );
}

// A18: a pin-only save (empty dirtyLabels) must not carry a ghost into
// the shared file — the label exists only as an overlay shadow, absent
// from both the shared accounts and the accounts/ directory.
{
  const gs = trackedMkdtemp(join(tmpdir(), "agy-localstate-ghostpin-"));
  writeJson(join(gs, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(gs, "accounts-overlay.json"), {
    accounts: {
      ghost: {
        cooldownUntilMs: 0, lastUsedMs: 1, lastError: null,
        writtenMs: Date.now(),
      },
    },
  });
  const l = loadLedger(gs); // ghost shadow applies into l.accounts
  rememberConversation(l, "pin-g", "a1");
  saveLedger(gs, l);
  const sh = readJson(join(gs, "accounts-state.json"))?.accounts ?? {};
  const ov = readJson(join(gs, "accounts-overlay.json"))?.accounts ?? {};
  check(
    "localstate/pin-only-save-drops-ghost",
    l.accounts.ghost !== undefined &&
      sh.ghost === undefined &&
      sh.a1 !== undefined &&
      ov.ghost !== undefined, // pin-only save leaves the overlay file be
    JSON.stringify({ sh: Object.keys(sh), ov: Object.keys(ov) }),
  );
}

// A19: two loadLedger calls racing the eager migration both write the
// union — whoever persists second still lands the same pin set, no loss.
{
  const mig = trackedMkdtemp(join(tmpdir(), "agy-localstate-mig-"));
  writeJson(join(mig, "accounts-state.json"), {
    accounts: {},
    conversations: { "mig-1": "a1", "mig-2": "a2" },
  });
  const la = loadLedger(mig); // migrates and writes the union
  unlinkSync(join(mig, "conversations-state.json")); // interleave: the
  // second loader still saw no local file and writes its union too
  const lb = loadLedger(mig);
  const onDisk =
    readJson(join(mig, "conversations-state.json"))?.conversations ?? {};
  check(
    "localstate/eager-migration-two-loaders-union",
    la.conversations["mig-1"] === "a1" &&
      la.conversations["mig-2"] === "a2" &&
      lb.conversations["mig-1"] === "a1" &&
      lb.conversations["mig-2"] === "a2" &&
      onDisk["mig-1"] === "a1" &&
      onDisk["mig-2"] === "a2",
    JSON.stringify(onDisk),
  );
}

// A20: the blocker case — a save after the shadow was lifted must not
// resurrect the label: the dead disk record (writtenMs behind the shared
// lastUsedMs) contributes nothing to max(), freshSide or writtenMs.
{
  const res = trackedMkdtemp(join(tmpdir(), "agy-localstate-resurr-"));
  mkdirSync(join(res, "accounts", "a1"), { recursive: true });
  const T = Date.now();
  writeJson(join(res, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: T, lastError: null },
    },
  });
  writeJson(join(res, "accounts-overlay.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: T + 3_600_000, lastUsedMs: 0,
        lastError: "dead 429", parkedReason: "auth-dead",
        ineligibleAtMs: 555, writtenMs: T - 1_000, // shadow lifted
      },
    },
  });
  const l = loadLedger(res); // dead shadow does not apply
  markAccountUse(l, "a1"); // dirties the label -> overlay rewrite
  saveLedger(res, l);
  const ov = readJson(join(res, "accounts-overlay.json"))?.accounts?.a1;
  const after = loadLedger(res).accounts.a1;
  check(
    "localstate/save-after-shadow-lift-no-resurrect",
    (ov?.cooldownUntilMs ?? Infinity) <= T &&
      (ov?.ineligibleAtMs ?? undefined) === undefined &&
      ov?.parkedReason === undefined &&
      ov?.lastError === null &&
      (after?.cooldownUntilMs ?? Infinity) <= T &&
      (after?.ineligibleAtMs ?? undefined) === undefined &&
      after?.parkedReason === undefined,
    JSON.stringify({ ov, after }),
  );
}

// A21: shadowed-vs-stamp for strings — a neighbour overlay record with
// writtenMs > our stamp but still < shared.lastUsedMs is dead: it must
// not win parkedReason/lastError through freshSide. markAccountUse does
// not re-stamp, so stamp stays behind the neighbour's writtenMs.
{
  const sv = trackedMkdtemp(join(tmpdir(), "agy-localstate-shadowstamp-"));
  mkdirSync(join(sv, "accounts", "a1"), { recursive: true });
  const T = Date.now();
  writeJson(join(sv, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: T, lastError: "shared" },
    },
  });
  writeJson(join(sv, "accounts-overlay.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: 0, lastUsedMs: 0,
        lastError: "old-shadow", writtenMs: T - 500, // dead at load
      },
    },
  });
  const l = loadLedger(sv); // stamp = T-500; a1 resolves to the shared row
  // A neighbour writes a fresher record — still dead against shared.
  writeJson(join(sv, "accounts-overlay.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: T + 9_000, lastUsedMs: 0,
        lastError: "neighbour", parkedReason: "auth-dead",
        writtenMs: T - 300, // > our stamp, still < shared.lastUsedMs
      },
    },
  });
  markAccountUse(l, "a1"); // numeric only — stamp stays T-500
  saveLedger(sv, l);
  const a1 = readJson(join(sv, "accounts-overlay.json"))?.accounts?.a1;
  check(
    "localstate/dead-shadow-yields-no-strings",
    a1?.lastError === "shared" &&
      a1?.parkedReason === undefined &&
      (a1?.cooldownUntilMs ?? Infinity) <= T &&
      (a1?.ineligibleAtMs ?? undefined) === undefined,
    JSON.stringify(a1),
  );
}

// A22: markAccountIneligible without parkedReason mutates only numbers —
// it must NOT bump stampStrings, so a neighbour's fresher overlay record
// still wins the string fields on save.
{
  const st = trackedMkdtemp(join(tmpdir(), "agy-localstate-stamp-"));
  mkdirSync(join(st, "accounts", "a1"), { recursive: true });
  writeJson(join(st, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(st, "accounts-overlay.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: 0, lastUsedMs: 0,
        lastError: "v0", writtenMs: 100,
      },
    },
  });
  const l = loadLedger(st); // stamp = 100
  writeJson(join(st, "accounts-overlay.json"), {
    accounts: {
      a1: {
        cooldownUntilMs: 0, lastUsedMs: 0,
        lastError: "neighbour", parkedReason: "auth-dead",
        writtenMs: Date.now(), // live, and fresher than our stamp
      },
    },
  });
  markAccountIneligible(l, "a1"); // numbers only — stamp must stay 100
  saveLedger(st, l);
  const a1 = readJson(join(st, "accounts-overlay.json"))?.accounts?.a1;
  check(
    "localstate/ineligible-no-reason-keeps-stamp",
    a1?.lastError === "neighbour" &&
      a1?.parkedReason === "auth-dead" &&
      (a1?.ineligibleAtMs ?? 0) > 0,
    JSON.stringify(a1),
  );
}

// A23: prototype-named and traversal labels are ghosts — "constructor"
// passes an `in` check via the prototype chain, and "../evil" resolves
// outside accounts/ so existsSync alone would bless it; both must be
// dropped from the overlay and kept out of the shared write.
{
  const gh = trackedMkdtemp(join(tmpdir(), "agy-localstate-ghostname-"));
  mkdirSync(join(gh, "accounts", "a1"), { recursive: true });
  mkdirSync(join(gh, "evil"), { recursive: true }); // ../evil target exists
  writeJson(join(gh, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(gh, "accounts-overlay.json"), {
    accounts: {
      constructor: {
        cooldownUntilMs: 5, lastUsedMs: 0,
        lastError: "proto", writtenMs: Date.now(),
      },
      "../evil": {
        cooldownUntilMs: 5, lastUsedMs: 0,
        lastError: "trav", writtenMs: Date.now(),
      },
    },
  });
  const l = loadLedger(gh);
  markAccountCooldown(l, "a1", Date.now() + 5_000, "touch");
  saveLedger(gh, l);
  const ov = readJson(join(gh, "accounts-overlay.json"))?.accounts ?? {};
  const sh = readJson(join(gh, "accounts-state.json"))?.accounts ?? {};
  check(
    "localstate/proto-and-traversal-labels-are-ghosts",
    !Object.hasOwn(ov, "constructor") &&
      !Object.hasOwn(ov, "../evil") &&
      !Object.hasOwn(sh, "constructor") &&
      !Object.hasOwn(sh, "../evil") &&
      ov.a1 !== undefined,
    JSON.stringify({ ov: Object.keys(ov), sh: Object.keys(sh) }),
  );
}

// A24: label containing dots (e.g. "x..y") is valid and not a ghost when
// its accounts/ directory exists; only literal ".." is a ghost.
{
  const xy = trackedMkdtemp(join(tmpdir(), "agy-localstate-dots-"));
  mkdirSync(join(xy, "accounts", "a1"), { recursive: true });
  mkdirSync(join(xy, "accounts", "x..y"), { recursive: true });
  writeJson(join(xy, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(xy, "accounts-overlay.json"), {
    accounts: {
      "x..y": {
        cooldownUntilMs: 5_000, lastUsedMs: 0,
        lastError: "xy", writtenMs: Date.now(),
      },
      "..": {
        cooldownUntilMs: 5_000, lastUsedMs: 0,
        lastError: "dotdot", writtenMs: Date.now(),
      },
    },
  });
  const l = loadLedger(xy);
  markAccountCooldown(l, "a1", Date.now() + 5_000, "touch");
  saveLedger(xy, l);
  const ov = readJson(join(xy, "accounts-overlay.json"))?.accounts ?? {};
  const sh = readJson(join(xy, "accounts-state.json"))?.accounts ?? {};
  check(
    "localstate/dotted-label-persists-not-ghost",
    Object.hasOwn(ov, "x..y") &&
      Object.hasOwn(sh, "x..y") &&
      !Object.hasOwn(ov, "..") &&
      !Object.hasOwn(sh, ".."),
    JSON.stringify({ ov: Object.keys(ov), sh: Object.keys(sh) }),
  );
}

// A25: conversation pin with prototype name (e.g. "constructor", "toString")
// is detected as absent from disk and written to conversations-state.json.
{
  const cp = trackedMkdtemp(join(tmpdir(), "agy-localstate-protoconv-"));
  writeJson(join(cp, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(cp, "conversations-state.json"), {
    conversations: {},
  });
  const l = loadLedger(cp);
  l.conversations.constructor = "a1";
  l.conversations.toString = "a1";
  saveLedger(cp, l);
  const conv =
    readJson(join(cp, "conversations-state.json"))?.conversations ?? {};
  check(
    "localstate/proto-named-conversation-persists",
    Object.hasOwn(conv, "constructor") &&
      conv.constructor === "a1" &&
      Object.hasOwn(conv, "toString") &&
      conv.toString === "a1",
    JSON.stringify(conv),
  );
}

// A26: empty label "" is a ghost even though existsSync(join(accountsDir, ""))
// resolves to accountsDir and returns true.
{
  const eg = trackedMkdtemp(join(tmpdir(), "agy-localstate-emptyghost-"));
  mkdirSync(join(eg, "accounts", "a1"), { recursive: true });
  writeJson(join(eg, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(eg, "accounts-overlay.json"), {
    accounts: {
      "": {
        cooldownUntilMs: 5_000, lastUsedMs: 0,
        lastError: "empty", writtenMs: Date.now(),
      },
    },
  });
  const l = loadLedger(eg);
  markAccountCooldown(l, "a1", Date.now() + 5_000, "touch");
  saveLedger(eg, l);
  const ov = readJson(join(eg, "accounts-overlay.json"))?.accounts ?? {};
  const sh = readJson(join(eg, "accounts-state.json"))?.accounts ?? {};
  check(
    "localstate/empty-label-is-ghost",
    !Object.hasOwn(ov, "") &&
      !Object.hasOwn(sh, "") &&
      ov.a1 !== undefined,
    JSON.stringify({ ov: Object.keys(ov), sh: Object.keys(sh) }),
  );
}

// A27: label "constructor" cools down honestly — own property in shared and
// overlay, not polluting Object.prototype; cooldown is visible to pickAccount.
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-localstate-protocool-"));
  mkdirSync(join(dir, "accounts", "constructor"), { recursive: true });
  mkdirSync(join(dir, "accounts", "a2"), { recursive: true });
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      a2: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  const l = loadLedger(dir);
  const cooldownUntil = Date.now() + 60_000;
  markAccountCooldown(l, "constructor", cooldownUntil, "rate-limit-429");
  saveLedger(dir, l);
  const ov = readJson(join(dir, "accounts-overlay.json"))?.accounts ?? {};
  const sh = readJson(join(dir, "accounts-state.json"))?.accounts ?? {};
  const homes = [
    { label: "constructor", home: join(dir, "accounts", "constructor"), proxy: null },
    { label: "a2", home: join(dir, "accounts", "a2"), proxy: null },
  ];
  const picked = pickAccount(l, homes);
  check(
    "localstate/proto-constructor-cooldown-honest",
    Object.hasOwn(l.accounts, "constructor") &&
      l.accounts.constructor.cooldownUntilMs === cooldownUntil &&
      l.accounts.constructor.lastError === "rate-limit-429" &&
      Object.hasOwn(ov, "constructor") &&
      ov.constructor.cooldownUntilMs === cooldownUntil &&
      ov.constructor.lastError === "rate-limit-429" &&
      Object.hasOwn(sh, "constructor") &&
      sh.constructor.cooldownUntilMs === cooldownUntil &&
      sh.constructor.lastError === "rate-limit-429" &&
      picked?.label === "a2" &&
      !Object.prototype.hasOwnProperty("cooldownUntilMs"),
    JSON.stringify({
      ov: ov.constructor,
      sh: sh.constructor,
      picked: picked?.label,
      protoPolluted: Object.prototype.hasOwnProperty("cooldownUntilMs"),
    }),
  );
}

// A28: label "toString" in shared does not get a phantom shadow from overlay
// (which lacks "toString" as an own key); lastError from shared is preserved.
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-localstate-protoshadow-"));
  mkdirSync(join(dir, "accounts", "toString"), { recursive: true });
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      toString: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: "shared-auth-error" },
    },
  });
  writeJson(join(dir, "accounts-overlay.json"), {
    accounts: {},
  });
  const l = loadLedger(dir);
  check(
    "localstate/proto-tostring-no-phantom-shadow",
    Object.hasOwn(l.accounts, "toString") &&
      l.accounts.toString.lastError === "shared-auth-error",
    JSON.stringify(l.accounts.toString),
  );
}

// A29: label "__proto__" cools down honestly — own property in shared and
// overlay, not polluting Object.prototype; neighbors without entries do not see
// phantom cooldowns; cooldown is visible to pickAccount.
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-localstate-protowrite-"));
  mkdirSync(join(dir, "accounts", "__proto__"), { recursive: true });
  mkdirSync(join(dir, "accounts", "sibling"), { recursive: true });
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      sibling: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  const l = loadLedger(dir);
  const cooldownUntil = Date.now() + 60_000;
  markAccountCooldown(l, "__proto__", cooldownUntil, "rate-limit-429");
  saveLedger(dir, l);
  const ov = readJson(join(dir, "accounts-overlay.json"))?.accounts ?? {};
  const sh = readJson(join(dir, "accounts-state.json"))?.accounts ?? {};
  const homes = [
    { label: "__proto__", home: join(dir, "accounts", "__proto__"), proxy: null },
    { label: "sibling", home: join(dir, "accounts", "sibling"), proxy: null },
  ];
  const picked = pickAccount(l, homes);
  const l2 = loadLedger(dir);
  const picked2 = pickAccount(l2, homes);
  check(
    "localstate/proto-cooldown-honest-no-phantom-neighbor",
    Object.hasOwn(l.accounts, "__proto__") &&
      l.accounts["__proto__"].cooldownUntilMs === cooldownUntil &&
      l.accounts["__proto__"].lastError === "rate-limit-429" &&
      l.accounts.sibling?.cooldownUntilMs === 0 &&
      l.accounts.other?.cooldownUntilMs === undefined &&
      Object.hasOwn(ov, "__proto__") &&
      ov["__proto__"].cooldownUntilMs === cooldownUntil &&
      ov["__proto__"].lastError === "rate-limit-429" &&
      ov.other?.cooldownUntilMs === undefined &&
      Object.hasOwn(sh, "__proto__") &&
      sh["__proto__"].cooldownUntilMs === cooldownUntil &&
      sh["__proto__"].lastError === "rate-limit-429" &&
      sh.other?.cooldownUntilMs === undefined &&
      Object.hasOwn(l2.accounts, "__proto__") &&
      l2.accounts["__proto__"].cooldownUntilMs === cooldownUntil &&
      l2.accounts.sibling?.cooldownUntilMs === 0 &&
      l2.accounts.other?.cooldownUntilMs === undefined &&
      picked?.label === "sibling" &&
      picked2?.label === "sibling" &&
      !Object.prototype.hasOwnProperty("cooldownUntilMs") &&
      !Object.prototype.hasOwnProperty("lastError"),
    JSON.stringify({
      ov: ov["__proto__"],
      sh: sh["__proto__"],
      picked: picked?.label,
      picked2: picked2?.label,
      protoPolluted: Object.prototype.hasOwnProperty("cooldownUntilMs"),
      otherCool: l.accounts.other?.cooldownUntilMs,
    }),
  );
}

// A30: conversation pin with prototype name "__proto__" is saved as an own
// property in conversations-state.json and survives loadLedger.
{
  const cp = trackedMkdtemp(join(tmpdir(), "agy-localstate-protoconv-proto-"));
  writeJson(join(cp, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });
  writeJson(join(cp, "conversations-state.json"), {
    conversations: {},
  });
  const l = loadLedger(cp);
  rememberConversation(l, "__proto__", "a1");
  saveLedger(cp, l);
  const conv =
    readJson(join(cp, "conversations-state.json"))?.conversations ?? {};
  const l2 = loadLedger(cp);
  check(
    "localstate/proto-pin-conversation-persists",
    Object.hasOwn(l.conversations, "__proto__") &&
      l.conversations["__proto__"] === "a1" &&
      conversationAccount(l, "__proto__") === "a1" &&
      Object.hasOwn(conv, "__proto__") &&
      conv["__proto__"] === "a1" &&
      conv.other === undefined &&
      Object.hasOwn(l2.conversations, "__proto__") &&
      l2.conversations["__proto__"] === "a1" &&
      conversationAccount(l2, "__proto__") === "a1" &&
      !Object.prototype.hasOwnProperty("a1"),
    JSON.stringify(conv),
  );
}

// ===========================================================================
// Part A.2 — Account pool priority (§2.2).
// ===========================================================================

// Every tier scenario also runs through the v2 selector (pickPoolAccount)
// under the default strategy `lru`, which must pick the same label as the old
// pickAccount (account pool spec §3.4, §5). The fixture files are copied into
// a fresh directory that has real homes for exactly `labels`; a v1 file is
// migrated in memory only.
const { pickPoolAccount } = await import(new URL("./src/pool-routing.ts", import.meta.url).href);
const lruPick = (fromDir, labels) => {
  const d = trackedMkdtemp(join(tmpdir(), "agy-priority-lru-v2-"));
  for (const file of ["accounts-state.json", "accounts-overlay.json"]) {
    if (existsSync(join(fromDir, file))) writeFileSync(join(d, file), readFileSync(join(fromDir, file)));
  }
  for (const label of labels) {
    const cli = join(d, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), "fake");
  }
  const res = pickPoolAccount(d);
  if (res.config.accountSelection !== "lru") return `strategy:${res.config.accountSelection}`;
  return res.picked?.label ?? res.waitCandidate?.label ?? null;
};

// A31: highest priority tier is picked first among available accounts
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-highest-"));
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      low: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null, priority: 10 },
      high: { cooldownUntilMs: 0, lastUsedMs: 200, lastError: null, priority: 20 },
    },
  });
  const l = loadLedger(dir);
  const homes = [
    { label: "low", home: join(dir, "accounts", "low"), proxy: null },
    { label: "high", home: join(dir, "accounts", "high"), proxy: null },
  ];
  const picked = pickAccount(l, homes);
  const lru = lruPick(dir, ["low", "high"]);
  check(
    "priority/highest-tier-picked-first",
    picked?.label === "high" && lru === "high",
    `picked: ${picked?.label}, lru: ${lru}`,
  );
}

// A32: equal priorities follow LRU by lastUsedMs, with label tie-break
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-lru-"));
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 500, lastError: null, priority: 20 },
      a2: { cooldownUntilMs: 0, lastUsedMs: 200, lastError: null, priority: 20 },
      a3: { cooldownUntilMs: 0, lastUsedMs: 500, lastError: null, priority: 20 },
    },
  });
  const l = loadLedger(dir);
  const homes = [
    { label: "a1", home: join(dir, "accounts", "a1"), proxy: null },
    { label: "a2", home: join(dir, "accounts", "a2"), proxy: null },
    { label: "a3", home: join(dir, "accounts", "a3"), proxy: null },
  ];
  const picked1 = pickAccount(l, homes);
  const lru1 = lruPick(dir, ["a1", "a2", "a3"]);
  // a2 has lowest lastUsedMs (200 vs 500)
  markAccountUse(l, "a2");
  // now a1 and a3 both have 500, label tie-break chooses a1
  const picked2 = pickAccount(l, homes);
  saveLedger(dir, l);
  const lru2 = lruPick(dir, ["a1", "a2", "a3"]);
  check(
    "priority/equal-priority-lru-and-tiebreak",
    picked1?.label === "a2" && picked2?.label === "a1" && lru1 === "a2" && lru2 === "a1",
    `picked1: ${picked1?.label}, picked2: ${picked2?.label}, lru1: ${lru1}, lru2: ${lru2}`,
  );
}

// A33: cooled-down higher tier yields to available lower tier
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-cooldown-fallback-"));
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      high: { cooldownUntilMs: Date.now() + 60_000, lastUsedMs: 100, lastError: "quota 429", priority: 20 },
      low: { cooldownUntilMs: 0, lastUsedMs: 500, lastError: null, priority: 10 },
    },
  });
  const l = loadLedger(dir);
  const homes = [
    { label: "high", home: join(dir, "accounts", "high"), proxy: null },
    { label: "low", home: join(dir, "accounts", "low"), proxy: null },
  ];
  const picked = pickAccount(l, homes);
  const lru = lruPick(dir, ["high", "low"]);
  check(
    "priority/cooled-higher-tier-yields-to-lower",
    picked?.label === "low" && lru === "low",
    `picked: ${picked?.label}, lru: ${lru}`,
  );
}

// A34: priority 0 is NEVER picked, even if only free account, and excluded from "whole pool cooling" fallback
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-zero-never-"));
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      p0: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 0 },
      coolingHigh: { cooldownUntilMs: Date.now() + 60_000, lastUsedMs: 100, lastError: "quota", priority: 20 },
    },
  });
  const l = loadLedger(dir);
  const homes = [
    { label: "p0", home: join(dir, "accounts", "p0"), proxy: null },
    { label: "coolingHigh", home: join(dir, "accounts", "coolingHigh"), proxy: null },
  ];
  // p0 is free, but priority 0 is NEVER picked; fallback picks coolingHigh whose window opens in tier 20
  const picked1 = pickAccount(l, homes);
  const lru1 = lruPick(dir, ["p0", "coolingHigh"]);

  // If only priority 0 accounts exist, pickAccount returns null honestly
  const pickedNull = pickAccount(l, [{ label: "p0", home: join(dir, "accounts", "p0"), proxy: null }]);
  const lruNull = lruPick(dir, ["p0"]);

  // Even when all accounts are cooling down, priority 0 is not picked in fallback
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      p0: { cooldownUntilMs: Date.now() + 10_000, lastUsedMs: 0, lastError: null, priority: 0 },
      coolingLow: { cooldownUntilMs: Date.now() + 30_000, lastUsedMs: 0, lastError: null, priority: 10 },
    },
  });
  const l2 = loadLedger(dir);
  const pickedFallback = pickAccount(l2, [
    { label: "p0", home: join(dir, "accounts", "p0"), proxy: null },
    { label: "coolingLow", home: join(dir, "accounts", "coolingLow"), proxy: null },
  ]);
  const lruFallback = lruPick(dir, ["p0", "coolingLow"]);

  check(
    "priority/zero-never-picked-and-not-in-fallback",
    picked1?.label === "coolingHigh" && pickedNull === null && pickedFallback?.label === "coolingLow" &&
      lru1 === "coolingHigh" && lruNull === null && lruFallback === "coolingLow",
    `picked1: ${picked1?.label}, pickedNull: ${pickedNull}, fallback: ${pickedFallback?.label}, ` +
      `lru: ${lru1}/${lruNull}/${lruFallback}`,
  );
}

// A35: missing or invalid priority defaults to 10
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-default-"));
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      missing: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      negative: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null, priority: -5 },
      nonInt: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null, priority: 15.5 },
      str: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null, priority: "99" },
      high: { cooldownUntilMs: 0, lastUsedMs: 200, lastError: null, priority: 15 },
    },
  });
  const l = loadLedger(dir);
  const homes = [
    { label: "missing", home: join(dir, "accounts", "missing"), proxy: null },
    { label: "negative", home: join(dir, "accounts", "negative"), proxy: null },
    { label: "nonInt", home: join(dir, "accounts", "nonInt"), proxy: null },
    { label: "str", home: join(dir, "accounts", "str"), proxy: null },
    { label: "high", home: join(dir, "accounts", "high"), proxy: null },
  ];
  // high has priority 15, beats defaults (10)
  const picked1 = pickAccount(l, homes);
  // among the defaults (10), LRU applies
  const defaultsOnly = homes.filter((h) => h.label !== "high");
  const picked2 = pickAccount(l, defaultsOnly);
  const lru1 = lruPick(dir, homes.map((h) => h.label));
  const lru2 = lruPick(dir, defaultsOnly.map((h) => h.label));
  check(
    "priority/invalid-or-missing-defaults-to-10",
    picked1?.label === "high" && ["missing", "negative", "nonInt", "str"].includes(picked2?.label ?? "") &&
      lru1 === "high" && lru2 === picked2?.label,
    `picked1: ${picked1?.label}, picked2: ${picked2?.label}, lru1: ${lru1}, lru2: ${lru2}`,
  );
}

// A36: lower tier writes markAccountUse and participates in LRU within its tier
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-lower-lru-"));
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      high: { cooldownUntilMs: Date.now() + 60_000, lastUsedMs: 100, lastError: "quota", priority: 20 },
      low1: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null, priority: 10 },
      low2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null, priority: 10 },
    },
  });
  const l = loadLedger(dir);
  const homes = [
    { label: "high", home: join(dir, "accounts", "high"), proxy: null },
    { label: "low1", home: join(dir, "accounts", "low1"), proxy: null },
    { label: "low2", home: join(dir, "accounts", "low2"), proxy: null },
  ];
  // low1 picked by tie-break
  const picked1 = pickAccount(l, homes);
  markAccountUse(l, picked1.label);
  // next pick must be low2 because low1 now has higher lastUsedMs
  const picked2 = pickAccount(l, homes);
  check(
    "priority/lower-tier-writes-use-and-participates-in-tier-lru",
    picked1?.label === "low1" && picked2?.label === "low2" && l.accounts.low1.lastUsedMs > 100,
    `picked1: ${picked1?.label}, picked2: ${picked2?.label}, low1 used: ${l.accounts.low1?.lastUsedMs}`,
  );
}

// A37: shared-owned: overlay does not carry priority, merge leaves priority intact, helpers do not touch priority
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-shared-owned-"));
  mkdirSync(join(dir, "accounts", "a1"), { recursive: true });
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 25 },
    },
  });
  const l = loadLedger(dir);
  markAccountCooldown(l, "a1", Date.now() + 3_600_000, "quota 429");
  markAccountUse(l, "a1");
  markAccountIneligible(l, "a1", { parkedReason: "auth-dead" });
  saveLedger(dir, l);

  const ov = readJson(join(dir, "accounts-overlay.json"))?.accounts ?? {};
  const sh = readJson(join(dir, "accounts-state.json"))?.accounts ?? {};
  const l2 = loadLedger(dir);

  check(
    "priority/shared-owned-overlay-discipline",
    ov.a1?.priority === undefined &&
      sh.a1?.priority === 25 &&
      l2.accounts.a1?.priority === 25,
    JSON.stringify({ ovPriority: ov.a1?.priority, shPriority: sh.a1?.priority, l2Priority: l2.accounts.a1?.priority }),
  );
}

// A38: fallback when all candidates cooling down operates strictly within the highest present tier
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-fallback-highest-tier-"));
  const now = Date.now();
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      // Tier 20: windows open later (2000 and 3000 ms)
      high1: { cooldownUntilMs: now + 3000, lastUsedMs: 100, lastError: "quota", priority: 20 },
      high2: { cooldownUntilMs: now + 2000, lastUsedMs: 100, lastError: "quota", priority: 20 },
      // Tier 10: window opens earlier (1000 ms)
      low: { cooldownUntilMs: now + 1000, lastUsedMs: 100, lastError: "quota", priority: 10 },
    },
  });
  const l = loadLedger(dir);
  const homes = [
    { label: "high1", home: join(dir, "accounts", "high1"), proxy: null },
    { label: "high2", home: join(dir, "accounts", "high2"), proxy: null },
    { label: "low", home: join(dir, "accounts", "low"), proxy: null },
  ];
  // Fallback must pick high2 (earliest window within tier 20), NOT low (even though low opens sooner)
  const picked = pickAccount(l, homes);
  check(
    "priority/all-cooling-fallback-within-highest-tier",
    picked?.label === "high2",
    `picked: ${picked?.label}`,
  );
}

// A39: operator deletes priority from disk -> next saveLedger does not resurrect it
{
  const dir = trackedMkdtemp(join(tmpdir(), "agy-priority-operator-deleted-"));
  mkdirSync(join(dir, "accounts", "a1"), { recursive: true });
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 25 },
    },
  });
  const l = loadLedger(dir);
  check(
    "priority/loaded-initial-priority",
    l.accounts.a1?.priority === 25,
    `initial: ${l.accounts.a1?.priority}`,
  );

  // Operator deletes priority on disk
  writeJson(join(dir, "accounts-state.json"), {
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
    },
  });

  // Next saveLedger must not resurrect priority from in-memory stale record
  markAccountUse(l, "a1");
  saveLedger(dir, l);

  const sh = readJson(join(dir, "accounts-state.json"))?.accounts ?? {};
  check(
    "priority/operator-deleted-not-resurrected",
    Object.hasOwn(sh, "a1") && !Object.hasOwn(sh.a1, "priority"),
    JSON.stringify(sh.a1),
  );

  // Subsequent saveLedger also does not resurrect priority
  saveLedger(dir, l);
  const sh2 = readJson(join(dir, "accounts-state.json"))?.accounts ?? {};
  check(
    "priority/operator-deleted-stays-absent-subsequent-save",
    Object.hasOwn(sh2, "a1") && !Object.hasOwn(sh2.a1, "priority"),
    JSON.stringify(sh2.a1),
  );
}

// ===========================================================================
// Part B — end-to-end on the built bridge, once per transport.
// ===========================================================================
const workspace = join(rootA, "ws");
mkdirSync(workspace, { recursive: true });
const options = {
  model: "fake-model",
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
};

async function bridgeRun(transport) {
  const root = trackedMkdtemp(join(tmpdir(), `agy-localstate-${transport}-`));
  const transcriptPath = join(root, "transcript.ndjson");
  const shim = join(root, "agy-bin");
  if (transport === "acp") {
    const fake = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    process.env.AGY_FAKE_CONTROL = join(root, "control.json");
    writeFileSync(process.env.AGY_FAKE_CONTROL, "{}\n");
    process.env.AGY_IDLE_KILL_MS = "0";
  } else {
    const fake = new URL("./fake-agy-errors.mjs", import.meta.url).pathname;
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    process.env.AGY_TRANSPORT = "stream-json";
    process.env.AGY_FAKE_ERROR_MODE = "succeed";
    process.env.AGY_IDLE_KILL_MS = "1200"; // children die between phases
  }
  chmodSync(shim, 0o755);
  process.env.AGY_PATH = shim;
  process.env.AGY_CLIPROXY = "0";
  process.env.AGY_FAKE_TRANSCRIPT = transcriptPath;
  process.env.AGY_FAKE_RECORD_ENV = "HOME";
  process.env.AGY_AUTO_RETRY_MAX = "0";
  process.env.AGY_AUTO_RETRY_MAX_WAIT_MS = "1";

  for (const label of ["a1", "a2", "a3"]) {
    const cli = join(root, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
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
    new URL(`./dist/host.js?localstate-${transport}`, import.meta.url).href
  );
  bridge.start?.({ pluginId: "provider-agy", dataDir: root, tempDir: root });
  const send = (m) => bridge.handleLine(JSON.stringify(m));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const replies = (id) =>
    messages.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  const boundaries = (tid) =>
    messages
      .filter((m) => m.method === "thread/delta" && m.params.threadId === tid)
      .flatMap((m) => m.params.deltas)
      .filter((d) => d.kind === "turn.boundary");
  async function waitFor(pred, ms, label) {
    const deadline = Date.now() + ms;
    for (;;) {
      if (pred()) return;
      if (Date.now() > deadline) {
        process.stdout.write = originalWrite;
        say(`!!! timeout: ${label}`);
        for (const m of messages.slice(-30)) say(JSON.stringify(m).slice(0, 260));
        process.exit(2);
      }
      await sleep(40);
    }
  }
  const transcriptLines = () =>
    existsSync(transcriptPath)
      ? readFileSync(transcriptPath, "utf8")
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return {};
            }
          })
      : [];
  // Labels, not paths: ACP transcript `home` is the label; stream-json
  // spawn lines carry the full HOME path.
  const homeLabelOf = (l) =>
    transport === "acp" ? l.home : (l.__env?.HOME ?? "").split("/").pop();
  const loadLabels = () =>
    transport === "acp"
      ? transcriptLines().filter((l) => l.method === "session/load").map(homeLabelOf)
      : transcriptLines()
          .filter((l) => l.__env !== undefined && l.__argv?.includes("--conversation"))
          .map(homeLabelOf);
  const freshLabels = () =>
    transport === "acp"
      ? transcriptLines().filter((l) => l.method === "session/new").map(homeLabelOf)
      : transcriptLines()
          .filter((l) => l.__env !== undefined && !l.__argv?.includes("--conversation"))
          .map(homeLabelOf);

  send({ jsonrpc: "2.0", id: 0, method: "initialize",
    params: { protocolVersion: 2, client: { name: "harness", version: "1" }, grammarVersions: [2, 3] } });

  // B1: a thread lands on a pool account; its pin goes to the local file.
  send({ jsonrpc: "2.0", id: 1, method: "thread/start",
    params: { threadId: "t1", cwd: workspace, options, instructionMode: "append" } });
  await waitFor(() => replies(1).length === 1 && replies(1)[0].result?.providerThreadId, 20000, `${transport}: t1 start`);
  const ptid = replies(1)[0].result.providerThreadId;
  const ownerLabel = readJson(join(root, "conversations-state.json"))?.conversations?.[ptid];
  check(
    `${transport}/pin-in-local-file`,
    typeof ownerLabel === "string" &&
      (readJson(join(root, "accounts-state.json"))?.conversations?.[ptid] ?? null) === null,
    `owner=${ownerLabel} ptid=${ptid}`,
  );

  // B2: keeper-style rewrite (shared now carries only plain marks — no
  // conversations). Resume still finds the owner and loads on its HOME.
  const wipedAccounts = {};
  for (const l of ["a1", "a2", "a3"]) {
    wipedAccounts[l] = { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null };
  }
  writeJson(join(root, "accounts-state.json"), { accounts: wipedAccounts });
  const loadsBefore = loadLabels().length;
  send({ jsonrpc: "2.0", id: 2, method: "thread/resume",
    params: { threadId: "t2", cwd: workspace, providerThreadId: ptid, options, instructionMode: "append" } });
  await waitFor(() => replies(2).length === 1, 25000, `${transport}: t2 resume`);
  await waitFor(
    () => loadLabels().length > loadsBefore || replies(2)[0].error !== undefined,
    25000,
    `${transport}: t2 loads on owner`,
  );
  check(
    `${transport}/resume-finds-owner-after-keeper-rewrite`,
    replies(2)[0].error === undefined && loadLabels().includes(ownerLabel),
    `loads=${JSON.stringify(loadLabels())} owner=${ownerLabel} err=${JSON.stringify(replies(2)[0].error)}`,
  );

  // B3: park the owner through a real refusal on this instance, wipe the
  // shared file again, and a pinned resume must rotate to a sibling —
  // the overlay shadow carries the parking across the keeper sync.
  if (transport === "acp") {
    // The live a1 session refuses its next prompt; the wrapper parks it
    // and replays the turn on a sibling.
    const c = JSON.parse(readFileSync(process.env.AGY_FAKE_CONTROL, "utf8"));
    c.modeByLabel = { [ownerLabel]: "ineligible" };
    writeFileSync(process.env.AGY_FAKE_CONTROL, JSON.stringify(c));
    send({ jsonrpc: "2.0", id: 3, method: "turn/start",
      params: { threadId: "t2", providerThreadId: ptid,
        input: [{ type: "text", text: "park me", mentions: [] }],
        clientRequestId: "creq_abcdehjkmn", options } });
    await waitFor(
      () => boundaries("t2").length >= 1 && boundaries("t2").at(-1).status === "completed",
      40000,
      "acp: parked turn replays on sibling",
    );
    const c2 = JSON.parse(readFileSync(process.env.AGY_FAKE_CONTROL, "utf8"));
    c2.modeByLabel = {};
    writeFileSync(process.env.AGY_FAKE_CONTROL, JSON.stringify(c2));
  } else {
    // The a1 child is idle-killed (1.2s); the resume respawns it, and the
    // fake now exits with the eligibility refusal before init.
    process.env.AGY_FAKE_MODE_BY_LABEL = JSON.stringify({ [ownerLabel]: "ineligible" });
    await sleep(2000);
    send({ jsonrpc: "2.0", id: 3, method: "thread/resume",
      params: { threadId: "t3", cwd: workspace, providerThreadId: ptid, options, instructionMode: "append" } });
    await waitFor(
      () => replies(3).length === 1 && replies(3)[0].error !== undefined,
      25000,
      "stream-json: resume parks and fails",
    );
    check(
      `${transport}/resume-parks-then-fails`,
      `${replies(3)[0].error?.message ?? ""}`.includes("accounts.google.com"),
      JSON.stringify(replies(3)[0].error),
    );
    delete process.env.AGY_FAKE_MODE_BY_LABEL;
  }
  await sleep(300);
  const overlay = readJson(join(root, "accounts-overlay.json"));
  check(
    `${transport}/ineligible-mark-in-overlay`,
    (overlay?.accounts?.[ownerLabel]?.ineligibleAtMs ?? 0) > 0 &&
      overlay?.accounts?.[ownerLabel]?.parkedReason === "validation-required" &&
      !((overlay?.accounts?.[ownerLabel]?.cooldownUntilMs ?? 0) > Date.now()),
    JSON.stringify(overlay?.accounts?.[ownerLabel] ?? null),
  );
  writeJson(join(root, "accounts-state.json"), { accounts: wipedAccounts });
  // A second conversation pinned to the owner: the rotation below repins
  // ptid onto the sibling (same conversation id answer on every HOME), so
  // the parked-owner + shadow-lift resumes ride this stable pin instead.
  const ghostPtid = "fake-ghost-conv";
  const convFile = readJson(join(root, "conversations-state.json")) ?? { conversations: {} };
  convFile.conversations[ghostPtid] = ownerLabel;
  writeJson(join(root, "conversations-state.json"), convFile);
  const loadsBefore4 = loadLabels().length;
  const freshBefore4 = freshLabels().length;
  send({ jsonrpc: "2.0", id: 4, method: "thread/resume",
    params: { threadId: "t4", cwd: workspace, providerThreadId: ghostPtid, options, instructionMode: "append" } });
  await waitFor(() => replies(4).length === 1, 25000, `${transport}: t4 resume`);
  await sleep(300);
  const newOwnerLoads = loadLabels().slice(loadsBefore4).filter((h) => h === ownerLabel);
  const newFresh = freshLabels().slice(freshBefore4);
  check(
    `${transport}/parked-owner-rotates-not-reloads`,
    newOwnerLoads.length === 0 && newFresh.some((h) => h && h !== ownerLabel),
    `ownerLoads=${newOwnerLoads.length} fresh=${JSON.stringify(newFresh)} err=${JSON.stringify(replies(4)[0]?.error)}`,
  );

  // B4: a fresh shared lastUsedMs lifts the shadow — the next resume lands
  // back on the owner (the unpark protocol from the README).
  const revived = { accounts: {} };
  for (const l of ["a1", "a2", "a3"]) {
    revived.accounts[l] = { cooldownUntilMs: 0, lastUsedMs: Date.now(), lastError: null };
  }
  writeJson(join(root, "accounts-state.json"), revived);
  const loadsBefore5 = loadLabels().length;
  send({ jsonrpc: "2.0", id: 5, method: "thread/resume",
    params: { threadId: "t5", cwd: workspace, providerThreadId: ghostPtid, options, instructionMode: "append" } });
  await waitFor(() => replies(5).length === 1, 25000, `${transport}: t5 resume`);
  await waitFor(
    () => loadLabels().slice(loadsBefore5).includes(ownerLabel) ||
      replies(5)[0].error !== undefined,
    25000,
    `${transport}: t5 loads on revived owner`,
  );
  check(
    `${transport}/fresh-shared-lifts-shadow`,
    replies(5)[0].error === undefined &&
      loadLabels().slice(loadsBefore5).includes(ownerLabel),
    `loads=${JSON.stringify(loadLabels().slice(loadsBefore5))} err=${JSON.stringify(replies(5)[0]?.error)}`,
  );

  process.stdout.write = originalWrite;
  if (transport === "acp") delete process.env.AGY_FAKE_CONTROL;
  delete process.env.AGY_FAKE_MODE_BY_LABEL;
  delete process.env.AGY_TRANSPORT;

}

const only = process.env.HARNESS_TRANSPORT ?? "both";
if (only === "acp" || only === "both") await bridgeRun("acp");
if (only === "stream-json" || only === "both") await bridgeRun("stream-json");

say(`\n${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
