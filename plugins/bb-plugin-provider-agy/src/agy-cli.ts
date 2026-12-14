/**
 * Everything that knows the `agy` command line and its NDJSON dialect.
 *
 * The dialect was confirmed against agy 1.1.19 by driving the binary
 * directly (see README):
 *
 *   OUT  {"event":"init","conversation_id":"…","init":{model,cwd,tools,permission_mode}}
 *   OUT  {"event":"step_update","step_update":{conversation_id,step_index,state,
 *          step_type,text_delta?,usage?,duration_seconds?}}
 *   OUT  {"event":"result","result":{conversation_id,status,response,num_turns,
 *          usage,duration_seconds,error?}}
 *   IN   {"event":"user","message":{"role":"user","content":"…"}}
 *
 * The discriminator is `event` in BOTH directions — this is agy's own
 * dialect, not the Claude Code SDK shape it superficially resembles. `state`
 * is `ACTIVE` while a step streams and `DONE` when it settles; `text_delta`
 * is incremental (append, never a cumulative snapshot). `result.usage` is
 * cumulative for the whole conversation, while a step's `usage` is that
 * turn's.
 */
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type {
  AgyUsageQuotaSnapshot,
  QuotaGroup,
  UsageGroupObservation,
  UsageWindowObservation,
} from "./accounts.ts";

/** Reasoning levels bb may send, mapped onto agy's `--effort` ladder. */
export function agyEffort(reasoningLevel: string | undefined): string | null {
  switch (reasoningLevel) {
    case "none":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
    case "ultra":
    case "ultracode":
      return "xhigh";
    case "max":
      return "max";
    default:
      return null;
  }
}

/**
 * §2.3 п.14: the value planted in SSH_CONNECTION when the host is not in a
 * real SSH session — a loopback placeholder, never a real peer.
 */
export const FILE_TOKEN_STORAGE_MARKER = "127.0.0.1 0 127.0.0.1 0";

/**
 * §2.3 п.14: env that makes agy keep the OAuth token in the file under the
 * account's own `.gemini` instead of the OS keyring. The keyring (macOS
 * Keychain, Secret Service, Windows Credential Manager) is ONE slot per
 * machine user, so every pool account launched there would run as whoever
 * signed in last — the pool needs the per-account file. agy picks the file
 * store by itself when it detects an SSH session ("Using file-based token
 * storage because SSH session detected"), and SSH_CONNECTION is the signal
 * it reads. A real SSH_CONNECTION is kept as is. `AGY_KEYRING=1` opts out.
 * Only pool-account launches get this: a direct launch on the user's own
 * HOME keeps the keyring it signed in with.
 *
 * The SSH signal alone is NOT enough: `agy acp` (the session server, agy
 * 1.5.x) ignores it and reads the keyring, so on macOS every pool session
 * ran as the Keychain owner while the wrapper believed it had rotated — a
 * quota refusal on the "new" account was really the old one's, and the new
 * account got cooled for nothing. `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is
 * the explicit switch both `agy acp` and `agy -p` honour ("Using file-based
 * token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set").
 */
export const FORCE_FILE_TOKEN_STORAGE_ENV = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";

export function fileTokenStorageEnv(
  base: NodeJS.ProcessEnv,
): Record<string, string> {
  if (base.AGY_KEYRING === "1") {
    return {};
  }
  const existing = base.SSH_CONNECTION;
  return {
    SSH_CONNECTION:
      existing !== undefined && existing.length > 0
        ? existing
        : FILE_TOKEN_STORAGE_MARKER,
    [FORCE_FILE_TOKEN_STORAGE_ENV]: "1",
  };
}

/**
 * Where the agy binary lives. `AGY_PATH` wins (a host can pin a build), then
 * the installer's own location, then PATH. Returning a bare "agy" as the last
 * resort keeps the failure legible: the spawn error names the command.
 */
export function resolveAgyCommand(env: NodeJS.ProcessEnv): string {
  const pinned = env.AGY_PATH;
  if (pinned !== undefined && pinned.length > 0) {
    if (!isExecutable(pinned)) {
      throw new Error(`AGY_PATH=${pinned} is not executable`);
    }
    return pinned;
  }
  const home = env.HOME;
  if (home !== undefined && home.length > 0) {
    const installed = join(home, ".local", "bin", "agy");
    if (isExecutable(installed)) {
      return installed;
    }
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = join(dir, "agy");
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return "agy";
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface AgySpawnArgsInput {
  model: string | undefined;
  reasoningLevel: string | undefined;
  /** Resume an existing agy conversation instead of starting a new one. */
  conversationId: string | undefined;
  /**
   * Absolute directories agy may edit. The thread's cwd belongs here: agy
   * does NOT infer its workspace from the process cwd (see agySpawnArgs).
   */
  addDirs?: readonly string[] | undefined;
}

/**
 * The session argv.
 *
 * `--print` REQUIRES a value: `agy --print --output-format stream-json` eats
 * the next flag as the prompt. `--print=` (explicitly empty) plus
 * `--input-format stream-json` is what opens a session that waits for NDJSON
 * lines on stdin and runs one turn per line.
 *
 * Phase one is `--dangerously-skip-permissions`: agy's stream-json has no
 * back channel for tool approvals (no control_request/control_response in the
 * binary), so the only honest permission mode this bridge can offer is
 * "full".
 *
 * `--add-dir` is what makes the thread's directory writable, and it is NOT
 * optional. agy takes its workspace from the flag, never from the process
 * cwd: spawned in a directory it was not given, it still answers and still
 * writes files, but into
 * `~/.gemini/antigravity-cli/{scratch,brain}/…` instead of the project — and
 * a write_to_file aimed at a real path fails the turn with
 * `<path> is not a valid artifact path; artifacts must be in
 * ~/.gemini/antigravity-cli/brain/<conversation>/`. Confirmed against agy
 * 1.1.19: the same prompt writes to `~/.gemini/…/scratch/hello/hello.txt`
 * without the flag and to the cwd with it.
 */
export function agySpawnArgs(input: AgySpawnArgsInput): string[] {
  const args = [
    "--print=",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    // A session lives as long as the thread does; the 5m default would kill
    // it while the user is reading.
    "--print-timeout",
    "24h",
  ];
  if (input.model !== undefined && input.model.length > 0) {
    args.push("--model", input.model);
  }
  // agy's model ids already carry the effort ("gemini-3.7-flash-high"), and
  // passing both is a hard error: `invalid model selection (--model … --effort
  // …)`, exit 1 before any output. So `--effort` is only for a session that
  // named no model at all.
  const effort = agyEffort(input.reasoningLevel);
  if (effort !== null && !modelCarriesEffort(input.model)) {
    args.push("--effort", effort);
  }
  if (input.conversationId !== undefined && input.conversationId.length > 0) {
    args.push("--conversation", input.conversationId);
  }
  for (const dir of dedupe(input.addDirs)) {
    args.push("--add-dir", dir);
  }
  return args;
}

/** Non-empty directories, each named once, in the order given. */
function dedupe(dirs: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs ?? []) {
    if (dir.length === 0 || seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

/** True when the model id already names an effort, making `--effort` illegal. */
export function modelCarriesEffort(model: string | undefined): boolean {
  if (model === undefined) {
    return false;
  }
  return /-(?:none|low|medium|high|xhigh|ultra|ultracode|max)$/u.test(model);
}

/** One NDJSON line agy sends us, narrowed just enough to act on. */
export type AgyEvent =
  | { event: "init"; conversationId: string | null; model: string | null }
  | {
      event: "step_update";
      conversationId: string | null;
      stepIndex: number | null;
      stepType: string | null;
      state: string | null;
      textDelta: string | null;
      usage: AgyUsage | null;
      /** `duration_seconds` on the step, as whole milliseconds. */
      durationMs: number | null;
      /** `tool_info.name` on a `tool` step. */
      toolName: string | null;
      /** `tool_info.error.message` on a `tool` step that failed. */
      toolError: string | null;
    }
  | {
      event: "result";
      conversationId: string | null;
      status: string | null;
      response: string | null;
      error: string | null;
      usage: AgyUsage | null;
    }
  | { event: "unknown"; payload: unknown };

export interface AgyUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function usage(value: unknown): AgyUsage | null {
  const bag = record(value);
  if (bag === null) {
    return null;
  }
  return {
    inputTokens: num(bag.input_tokens),
    outputTokens: num(bag.output_tokens),
    thinkingTokens: num(bag.thinking_tokens),
    cacheReadTokens: num(bag.cache_read_tokens),
    totalTokens: num(bag.total_tokens),
  };
}

/**
 * Lenient at the edge: an unparseable or unrecognized line becomes
 * `unknown` and travels as a droppable `provider/raw` diagnostic rather than
 * poisoning the stream.
 */
export function parseAgyLine(line: string): AgyEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { event: "unknown", payload: line };
  }
  const message = record(parsed);
  if (message === null) {
    return { event: "unknown", payload: parsed };
  }
  const kind = str(message.event);
  if (kind === "init") {
    const init = record(message.init) ?? {};
    return {
      event: "init",
      conversationId: str(message.conversation_id) ?? str(init.conversation_id),
      model: str(init.model),
    };
  }
  if (kind === "step_update") {
    const step = record(message.step_update);
    if (step === null) {
      return { event: "unknown", payload: parsed };
    }
    const toolInfo = record(step.tool_info) ?? {};
    const toolError = record(toolInfo.error) ?? {};
    return {
      event: "step_update",
      conversationId: str(step.conversation_id),
      stepIndex:
        typeof step.step_index === "number" ? step.step_index : null,
      stepType: str(step.step_type),
      state: str(step.state),
      textDelta: typeof step.text_delta === "string" ? step.text_delta : null,
      usage: usage(step.usage),
      durationMs:
        typeof step.duration_seconds === "number" &&
        Number.isFinite(step.duration_seconds) &&
        step.duration_seconds >= 0
          ? Math.round(step.duration_seconds * 1000)
          : null,
      toolName: str(step.tool_name) ?? str(toolInfo.name),
      toolError: str(toolError.message),
    };
  }
  if (kind === "result") {
    const result = record(message.result);
    if (result === null) {
      return { event: "unknown", payload: parsed };
    }
    return {
      event: "result",
      conversationId: str(result.conversation_id),
      status: str(result.status),
      response: typeof result.response === "string" ? result.response : null,
      error: str(result.error),
      usage: usage(result.usage),
    };
  }
  return { event: "unknown", payload: parsed };
}

/** The one input line shape agy accepts (see the module comment). */
export function agyUserMessageLine(text: string): string {
  return `${JSON.stringify({
    event: "user",
    message: { role: "user", content: text },
  })}\n`;
}

/**
 * Step types that are bookkeeping, not content. Everything else that is not
 * `agent_response` is reported as an unknown-coverage diagnostic, so a new
 * agy step type shows up in debug UI instead of vanishing.
 */
export const AGY_NOISE_STEP_TYPES = new Set(["user_input", "checkpoint"]);

/** `agy models` prints "id<TAB>Display Name" lines after a status line. */
export function parseAgyModelsOutput(
  stdout: string,
): { id: string; displayName: string }[] {
  const models: { id: string; displayName: string }[] = [];
  for (const raw of stdout.split("\n")) {
    const tab = raw.indexOf("\t");
    if (tab <= 0) {
      continue;
    }
    const id = raw.slice(0, tab).trim();
    const displayName = raw.slice(tab + 1).trim();
    if (id.length === 0 || displayName.length === 0 || id.includes(" ")) {
      continue;
    }
    models.push({ id, displayName });
  }
  return models;
}

/**
 * Minimum remaining fraction required for a `/usage` bucket to count as usable.
 * Verified against live agy 1.5.25: a bucket displaying `0%` in `/usage` can
 * carry a tiny sub-1% residual (e.g. `remaining_fraction: 0.0004288`) that
 * still fails every prompt pre-flight with `429 Individual quota reached`.
 */
const MIN_USABLE_BUCKET_FRACTION = 0.01;
const ISO_8601_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/u;
const STANDARD_BUCKET_ID_RE =
  /^(?:(?:gemini|3p|claude|gpt|third[-_]party|orchestrator)[-_])?(weekly|[1-9]\d*[mhd])$/u;
const SUFFIX_WINDOW_RE = /(?:^|[-_])(weekly|[1-9]\d*[mhd])$/u;

function parseWindowDurationMs(token: string): number | null {
  const norm = token.trim().toLowerCase();
  if (norm === "weekly" || norm === "7d") return 604_800_000;
  if (norm === "5h") return 18_000_000;
  const m = /^([1-9]\d*)(m|h|d)$/u.exec(norm);
  if (m === null) return null;
  const count = Number(m[1]);
  const unit = m[2];
  const mult = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  const ms = count * mult;
  return Number.isSafeInteger(count) && Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function resolveGroupFromName(rawName: string): QuotaGroup | null {
  const normalized = rawName.trim().replace(/\s+/gu, " ");
  if (normalized.length === 0) return null;
  const is3p = /\b(?:claude|gpt|3p|third[- ]?party)\b/iu.test(normalized);
  const isGemini = /\b(?:gemini|orchestrator)\b/iu.test(normalized);
  if (is3p && !isGemini) return "3p";
  if (isGemini && !is3p) return "gemini";
  return null;
}

function canonicalBucketId(normId: string, durationMs: number | null): string {
  if (durationMs !== null) {
    if (normId.length === 0) {
      return `duration:${durationMs}`;
    }
    const std = STANDARD_BUCKET_ID_RE.exec(normId.toLowerCase());
    if (std !== null && parseWindowDurationMs(std[1]) === durationMs) {
      return `duration:${durationMs}`;
    }
  }
  const digest = createHash("sha256")
    .update(JSON.stringify([normId, durationMs]), "utf8")
    .digest("hex");
  return `hash:${digest}`;
}

function compareUsageWindows(a: UsageWindowObservation, b: UsageWindowObservation): number {
  if (a.durationMs !== null && b.durationMs !== null) {
    if (a.durationMs !== b.durationMs) return a.durationMs - b.durationMs;
  } else if (a.durationMs !== null) {
    return -1;
  } else if (b.durationMs !== null) {
    return 1;
  }
  return a.bucketId < b.bucketId ? -1 : a.bucketId > b.bucketId ? 1 : 0;
}

/**
 * Parse `agy --output-format json -p /usage` stdout into per-group exhaustion
 * reset timestamps and full window observations (§3.1). Returns `null` when
 * the output is not a valid `/usage` command payload or contains no useful
 * recognized buckets, leaving existing ledger cooldowns untouched.
 */
export function parseAgyUsageQuota(
  stdout: string,
  nowMs = Date.now(),
  fallbackCooldownMs = 30 * 60_000,
): AgyUsageQuotaSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const root = record(parsed);
  if (root === null || str(root.status) !== "SUCCESS") {
    return null;
  }
  const cmd = record(root.command);
  const data = cmd === null ? null : record(cmd.data);
  if (data === null || !Array.isArray(data.groups)) {
    return null;
  }

  interface MutableBucket {
    window: UsageWindowObservation;
    allRowsConfirmed: boolean;
  }
  const groupAcc: Record<
    QuotaGroup,
    {
      touched: boolean;
      hasIncompleteRows: boolean;
      buckets: Map<string, MutableBucket>;
      unconfirmedIds: Set<string>;
    }
  > = {
    gemini: {
      touched: false,
      hasIncompleteRows: false,
      buckets: new Map(),
      unconfirmedIds: new Set(),
    },
    "3p": {
      touched: false,
      hasIncompleteRows: false,
      buckets: new Map(),
      unconfirmedIds: new Set(),
    },
  };

  let sawAnyBucket = false;
  for (const rawGroup of data.groups) {
    const grp = record(rawGroup);
    if (grp === null || !Array.isArray(grp.buckets)) {
      continue;
    }
    const groupFromName = resolveGroupFromName(
      typeof grp.name === "string" ? grp.name : "",
    );
    for (const rawBucket of grp.buckets) {
      const bucket = record(rawBucket);
      if (bucket === null) {
        if (groupFromName !== null) {
          groupAcc[groupFromName].touched = true;
          groupAcc[groupFromName].hasIncompleteRows = true;
        }
        continue;
      }
      const normId = typeof bucket.id === "string" ? bucket.id.trim().normalize("NFC") : "";
      const lowerId = normId.toLowerCase();
      let bucketGroup: QuotaGroup | null;
      if (
        lowerId.startsWith("3p-") ||
        lowerId.startsWith("claude-") ||
        lowerId.startsWith("gpt-")
      ) {
        bucketGroup = "3p";
      } else if (lowerId.startsWith("gemini-")) {
        bucketGroup = "gemini";
      } else {
        bucketGroup = groupFromName;
      }
      if (bucketGroup === null) {
        continue;
      }

      const acc = groupAcc[bucketGroup];
      acc.touched = true;

      let durationMs: number | null = null;
      const rawWindow = bucket.window;
      if (rawWindow !== undefined && rawWindow !== null) {
        if (typeof rawWindow === "string" && rawWindow.trim().length > 0) {
          durationMs = parseWindowDurationMs(rawWindow);
        } else if (typeof rawWindow === "string") {
          const suffix = SUFFIX_WINDOW_RE.exec(lowerId);
          durationMs = suffix ? parseWindowDurationMs(suffix[1]) : null;
        } else {
          durationMs = null;
        }
      } else {
        const suffix = SUFFIX_WINDOW_RE.exec(lowerId);
        durationMs = suffix ? parseWindowDurationMs(suffix[1]) : null;
      }

      if (normId.length === 0 && durationMs === null) {
        acc.hasIncompleteRows = true;
        continue;
      }

      const bucketId = canonicalBucketId(normId, durationMs);
      const resetStr =
        typeof bucket.reset_time === "string" ? bucket.reset_time.trim() : "";
      const parsedReset =
        resetStr.length > 0 && ISO_8601_WITH_TZ_RE.test(resetStr)
          ? Date.parse(resetStr)
          : Number.NaN;
      const hasFutureReset = Number.isFinite(parsedReset) && parsedReset > nowMs;
      const resetAtMs = hasFutureReset ? parsedReset : null;

      const fractionPresent =
        Object.hasOwn(bucket, "remaining_fraction") &&
        bucket.remaining_fraction !== undefined;
      const amountPresent =
        Object.hasOwn(bucket, "remaining_amount") &&
        bucket.remaining_amount !== undefined;
      const fractionValid =
        fractionPresent &&
        typeof bucket.remaining_fraction === "number" &&
        Number.isFinite(bucket.remaining_fraction) &&
        bucket.remaining_fraction >= 0 &&
        bucket.remaining_fraction <= 1;
      const amountValid =
        amountPresent &&
        typeof bucket.remaining_amount === "number" &&
        Number.isFinite(bucket.remaining_amount);
      const invalidNumeric =
        (fractionPresent && !fractionValid) || (amountPresent && !amountValid);
      const disabled = bucket.disabled === true;
      const hasWindowOrId =
        normId.length > 0 || (typeof rawWindow === "string" && rawWindow.trim().length > 0);
      const isOmitemptyExhausted =
        !fractionPresent && !amountPresent && hasWindowOrId && hasFutureReset;

      const isExhausted =
        disabled ||
        (fractionValid && (bucket.remaining_fraction as number) < MIN_USABLE_BUCKET_FRACTION) ||
        (amountValid && (bucket.remaining_amount as number) <= 0) ||
        isOmitemptyExhausted;
      const isUsable =
        !isExhausted &&
        !invalidNumeric &&
        ((fractionValid && (bucket.remaining_fraction as number) >= MIN_USABLE_BUCKET_FRACTION) ||
          (!fractionPresent && amountValid && (bucket.remaining_amount as number) > 0));

      if (!isExhausted && !isUsable) {
        acc.hasIncompleteRows = true;
        acc.unconfirmedIds.add(bucketId);
        continue;
      }

      sawAnyBucket = true;
      let utilization: number | null;
      if (fractionValid) {
        utilization = 1 - (bucket.remaining_fraction as number);
      } else if (isOmitemptyExhausted || (amountValid && (bucket.remaining_amount as number) <= 0)) {
        utilization = 1;
      } else {
        utilization = null;
      }

      const rowConfirmed = isUsable || (isExhausted && resetAtMs !== null);
      const existing = acc.buckets.get(bucketId);
      if (existing === undefined) {
        acc.buckets.set(bucketId, {
          window: {
            bucketId,
            durationMs,
            utilization,
            resetAtMs,
            exhausted: isExhausted,
            observedAtMs: nowMs,
          },
          allRowsConfirmed: rowConfirmed && !acc.unconfirmedIds.has(bucketId),
        });
      } else {
        const w = existing.window;
        if (w.durationMs === null && durationMs !== null) {
          w.durationMs = durationMs;
        }
        if (utilization !== null) {
          w.utilization =
            w.utilization === null ? utilization : Math.max(w.utilization, utilization);
        }
        if (resetAtMs !== null) {
          w.resetAtMs =
            w.resetAtMs === null ? resetAtMs : Math.max(w.resetAtMs, resetAtMs);
        }
        w.exhausted = w.exhausted || isExhausted;
        existing.allRowsConfirmed =
          existing.allRowsConfirmed && rowConfirmed && !acc.unconfirmedIds.has(bucketId);
      }
    }
  }

  if (!sawAnyBucket) {
    return null;
  }

  const groups: Partial<Record<QuotaGroup, UsageGroupObservation>> = {};
  for (const g of ["gemini", "3p"] as const) {
    const acc = groupAcc[g];
    if (!acc.touched) continue;
    const entries = [...acc.buckets.values()].sort((a, b) =>
      compareUsageWindows(a.window, b.window),
    );
    const windows = entries.map((e) => e.window);
    const exhaustedWindows = windows.filter((w) => w.exhausted);
    let state: UsageGroupObservation["state"];
    let exhaustedUntilMs: number | null = null;
    if (exhaustedWindows.length > 0) {
      state = "exhausted";
      exhaustedUntilMs = Math.max(
        ...exhaustedWindows.map((w) => w.resetAtMs ?? nowMs + fallbackCooldownMs),
      );
    } else if (windows.length > 0 && !acc.hasIncompleteRows) {
      state = "usable";
    } else {
      state = "partial";
    }
    const confirmedBucketIds = entries
      .filter((e) => e.allRowsConfirmed && !acc.unconfirmedIds.has(e.window.bucketId))
      .map((e) => e.window.bucketId);
    groups[g] = {
      state,
      windows,
      exhaustedUntilMs,
      confirmedBucketIds,
      hasIncompleteRows: acc.hasIncompleteRows,
    };
  }

  return {
    geminiResetAtMs: groups.gemini?.exhaustedUntilMs ?? 0,
    threePartyResetAtMs: groups["3p"]?.exhaustedUntilMs ?? 0,
    groups,
  };
}
