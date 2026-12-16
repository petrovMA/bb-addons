#!/usr/bin/env node
/**
 * Imports Google (Antigravity) refresh grants into the provider's account
 * pool — one agy HOME per account, ready for the bridge to pick up.
 *
 * Sources:
 *   --opencode                       every account from the opencode
 *                                    antigravity plugin's accounts file
 *   --cliproxy [dir]                 every antigravity-*.json from a
 *                                    CLIProxyAPI auth dir (default: the
 *                                    agent-proxy plugin's auth dir)
 *   --file <path> --label <label>    one token file (agy format, or any
 *                                    JSON with a refresh_token field)
 *
 * Install binding (provider-agy-installs §4.3):
 *   --install <name>                 bind every imported account to the
 *                                    registry install <name> ("default"
 *                                    or the registry's default name leave
 *                                    no field — the main install)
 *   --rebind --label <l> --install <n>
 *                                    re-point an existing account at the
 *                                    install <n>; affects future launches
 *                                    only, never running sessions
 *
 * Labels default to the account email (cliproxy/opencode) or the file stem.
 * An existing account home is left untouched unless --overwrite is given.
 * After importing, drop a `proxy` file into accounts/<label>/ (one proxy
 * URL) to give that account its own egress IP.
 *
 * Usage: node scripts/import-accounts.mjs [--opencode | --cliproxy [dir] |
 *         --file <path> --label <label>] [--install <name>] [--overwrite]
 *         [--data-dir <dir>]
 *        node scripts/import-accounts.mjs --rebind --label <l> --install <n>
 *         [--data-dir <dir>]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  checkpoint,
  isSatellite,
  readAccountsState,
  readInstallsRegistry,
  resolveInstallArg,
  updateAccountInstall,
  withAccountsLock,
} from "./install-lib.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const next = args[i + 1];
  return next !== undefined && !next.startsWith("--") ? next : undefined;
};

const dataDir =
  value("--data-dir") ??
  join(homedir(), ".bb", "plugins", "provider-agy", "bridge-data");
const overwrite = flag("--overwrite");
const installArg = value("--install");
const rebind = flag("--rebind");

const fail = (message) => {
  console.error(`import-accounts: ${message}`);
  process.exit(1);
};

// §4.3: imports and rebinds touch the shared accounts-state.json — that is
// owner-only; on a satellite the keeper sync would wipe the binding.
if (isSatellite(dataDir)) {
  fail(
    `this host is a pool satellite (${join(dataDir, "pool-satellite")} exists); ` +
      `run the import on the pool owner — a local binding would be wiped by the keeper sync`,
  );
}

const registry = readInstallsRegistry(dataDir);
if (registry.state === "broken") {
  fail(`installs registry is invalid: ${registry.reason}`);
}
const binding = resolveInstallArg(registry, installArg);
if (!binding.ok) {
  fail(binding.reason);
}

const writeBinding = (label, field, options) => updateAccountInstall(dataDir, label, field, options);

// §4.3 rebind: atomic temp+rename rewrite of the shared file; "default"
// removes the property. New launches only — running sessions keep the
// binary they started on.
if (rebind) {
  const label = value("--label");
  if (
    typeof label !== "string" ||
    !/^[A-Za-z0-9._@+-]+$/u.test(label) ||
    label === "." ||
    label === ".."
  ) {
    fail("--rebind requires --label <label> matching ^[A-Za-z0-9._@+-]+$");
  }
  if (installArg === undefined) {
    fail("--rebind requires --install <name>");
  }
  const state = readAccountsState(dataDir);
  if (
    !Object.hasOwn(state.accounts, label) &&
    !existsSync(join(dataDir, "accounts", label))
  ) {
    fail(`label ${label} is not a pool account`);
  }
  try {
    writeBinding(label, binding.field, { requireExisting: true });
  } catch (error) {
    fail(error.message);
  }
  checkpoint("rebound");
  const onDisk = readAccountsState(dataDir).accounts[label]?.install;
  const recorded = onDisk ?? "default";
  if ((onDisk ?? null) !== binding.field) {
    fail(`rebind did not survive the write to accounts-state.json (read back ${JSON.stringify(onDisk)})`);
  }
  console.log(`OK   ${label} -> install ${installArg} (recorded: ${recorded})`);
  console.log("running sessions keep their current binary; the next launch uses the new install");
  process.exit(0);
}

function refreshTokenOf(record) {
  if (typeof record === "string") {
    const parsed = JSON.parse(record);
    return parsed?.token?.refresh_token ?? parsed?.refresh_token ?? null;
  }
  return record?.token?.refresh_token ?? record?.refresh_token ?? null;
}

/** The agy credential shape; the access token is left stale on purpose —
 * agy refreshes it from the refresh token on first use. `home` is the
 * staging dir when a binding must land before the account is visible. */
function writeAccountHome(label, refreshToken, home = null) {
  if (
    !/^[A-Za-z0-9._@+-]+$/u.test(label) ||
    label === "." ||
    label === ".."
  ) {
    throw new Error(`unsafe account label: ${label}`);
  }
  const cliDir = join(home ?? join(dataDir, "accounts", label), ".gemini", "antigravity-cli");
  mkdirSync(cliDir, { recursive: true });
  const token = {
    auth_method: "consumer",
    token: {
      access_token: "",
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry: "2000-01-01T00:00:00Z",
    },
  };
  writeFileSync(join(cliDir, "antigravity-oauth-token"), `${JSON.stringify(token)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

const jobs = [];
if (flag("--opencode")) {
  const path = join(homedir(), ".config", "opencode", "antigravity-accounts.json");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  for (const a of parsed.accounts ?? []) {
    jobs.push([a.email, a.refreshToken]);
  }
} else if (flag("--cliproxy")) {
  const dir =
    value("--cliproxy") ??
    join(homedir(), ".bb", "plugins", "agent-proxy", "core", "auth");
  for (const f of readdirSync(dir).filter(
    (f) => f.startsWith("antigravity-") && f.endsWith(".json"),
  )) {
    const record = JSON.parse(readFileSync(join(dir, f), "utf8"));
    jobs.push([record.email ?? basename(f, ".json"), record.refresh_token, record.proxy_url]);
  }
} else if (flag("--file")) {
  const path = value("--file");
  if (!path) {
    console.log("--file requires a path");
    process.exit(1);
  }
  const label = value("--label") ?? basename(path).replace(/\.[a-z]+$/iu, "");
  const raw = readFileSync(path, "utf8");
  jobs.push([label, refreshTokenOf(raw), undefined]);
} else {
  console.log(
    "nothing to do: pass --opencode, --cliproxy [dir], or --file <path> --label <label>",
  );
  process.exit(1);
}

/**
 * §4.3 staged import for a bound account: token files land in a staging
 * dir outside accounts/, the binding is written atomically, the rename
 * makes the account visible, and the binding is re-verified from disk —
 * rewritten up to 3 times when a concurrent save wipes it, then rolled
 * back (a bound account left unbound would run the wrong binary).
 */
function importAccount(label, refreshToken) {
  const stagingDir = join(dataDir, `.import-${label}`);
  const accountDir = join(dataDir, "accounts", label);
  const destToken = join(
    accountDir,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  // `keptHome` — accounts/<label> already existed: the import merges only
  // the token file in, so rollback removes only that token and keeps the
  // operator's files, exactly like the unbound path treats an existing
  // home. A home the import itself created rolls back whole (§4.1 step 5).
  let keptHome = false;
  let visible = false;
  const priorTokenBytes = existsSync(destToken)
    ? readFileSync(destToken)
    : null;
  const previousInstall = readAccountsState(dataDir).accounts[label]?.install ?? null;
  const rollback = () => {
    const rolledBack = withAccountsLock(dataDir, (dir) => {
      if (Object.hasOwn(readAccountsState(dir).accounts, label)) return false;
      if (!keptHome) rmSync(accountDir, { recursive: true, force: true });
      else if (priorTokenBytes !== null) writeFileSync(destToken, priorTokenBytes, { mode: 0o600 });
      else rmSync(destToken, { force: true });
      return true;
    });
    if (rolledBack) checkpoint("rolled-back");
    return rolledBack;
  };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(stagingDir, { mode: 0o700 });
  try {
    writeAccountHome(label, refreshToken, stagingDir);
    checkpoint("staged");
    const install = binding.field ?? previousInstall;
    if (binding.field !== null) {
      writeBinding(label, install, { expectedInstall: previousInstall });
      checkpoint("bound");
      if (readAccountsState(dataDir).accounts[label]?.install !== install) {
        return "binding write did not survive (pre-rename)";
      }
    }
    checkpoint("pre-rename");
    writeBinding(label, install, {
      expectedInstall: install,
      skipMissingDefault: true,
      publish: () => {
        if (existsSync(destToken) && !overwrite) throw new Error("account already imported");
        if (existsSync(accountDir)) {
          keptHome = true;
          mkdirSync(dirname(destToken), { recursive: true, mode: 0o700 });
          renameSync(join(stagingDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"), destToken);
        } else {
          mkdirSync(join(dataDir, "accounts"), { recursive: true, mode: 0o700 });
          renameSync(stagingDir, accountDir);
        }
        visible = true;
      },
    });
    checkpoint("post-rename");
    let bound = (readAccountsState(dataDir).accounts[label]?.install ?? null) === install;
    for (let attempt = 0; !bound && attempt < 3; attempt += 1) {
      writeBinding(label, install, { repairMissing: true });
      checkpoint(`rewrite-${attempt + 1}`);
      bound = (readAccountsState(dataDir).accounts[label]?.install ?? null) === install;
    }
    if (!bound) {
      const rolledBack = rollback();
      return rolledBack ? "binding lost to concurrent accounts-state.json writes; account rolled back" :
        "install binding changed during verification";
    }
    checkpoint("done");
    return null;
  } catch (e) {
    if (visible) {
      // §11 п.10в: the command's exit states are exactly "bound and
      // verified" or "rolled back" — an io error mid-verification may not
      // leave a visible account without its binding either.
      const rolledBack = rollback();
      return `binding verification failed (${e.message})${rolledBack ? "; account rolled back" : ""}`;
    }
    return e.message;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

let done = 0;
for (const [label, refreshToken, proxy] of jobs) {
  if (!refreshToken) {
    console.log(`FAIL ${label}: no refresh token in the record`);
    continue;
  }
  try {
    const tokenPath = join(
      dataDir,
      "accounts",
      label,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    if (existsSync(tokenPath) && !overwrite) {
      console.log(`     ${label} -> skip (exists)`);
      if (proxy) {
        writeFileSync(join(dataDir, "accounts", label, "proxy"), `${proxy.trim()}\n`, { encoding: "utf8", mode: 0o600 });
      }
      continue;
    }
    const error = importAccount(label, refreshToken);
    if (error !== null) {
      console.log(`FAIL ${label}: ${error}`);
      continue;
    }
    if (proxy) {
      writeFileSync(join(dataDir, "accounts", label, "proxy"), `${proxy.trim()}\n`, { encoding: "utf8", mode: 0o600 });
    }
    console.log(`OK   ${label} -> accounts/${label}${binding.field !== null ? ` (install=${binding.field})` : ""}`);
    done += 1;
  } catch (e) {
    console.log(`FAIL ${label}: ${e.message}`);
  }
}
console.log(`\n${done} imported into ${join(dataDir, "accounts")}`);
console.log(
  "give an account its own egress IP:  echo 'socks5://user:pass@host:port' > accounts/<label>/proxy",
);
