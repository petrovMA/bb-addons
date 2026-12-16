/**
 * CLI command `bb provider-agy-pool` (§6.2).
 * Shares the operation dispatcher (`src/rpc.ts`) with RPC and UI.
 */
import { cliCommand, defineCli, type BbPluginApi, type PluginCliResult } from "@get-bb/plugin-sdk";
import { setTimeout as wait } from "node:timers/promises";
import {
  POOL_SELECTIONS,
  type AccountListValue,
  type AccountUsageWindowView,
  type AccountView,
  type ConfigGetValue,
  type PoolResult,
  type PoolStatus,
  type RefreshJob,
} from "./pool-contracts.ts";
import type { PoolOperationDispatcher } from "./rpc.ts";

export interface PoolCliOptions {
  refreshPollIntervalMs?: number;
  refreshPollDeadlineMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_POLL_DEADLINE_MS = 25_000;

const HOST_OPTION = {
  type: "string",
  placeholder: "id",
  description: "Target BB host ID (required when multiple hosts are connected)",
} as const;

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

const GROUP_OPTION = {
  type: "enum",
  values: ["gemini", "3p", "all"] as const,
  default: "all",
  description: "Quota group to clear (gemini, 3p, or all)",
} as const;

function jsonOut(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function errorExitCode(code: string): number {
  return code === "INVALID_ARGUMENT" ? 2 : 1;
}

function emitError<T>(result: Extract<PoolResult<T>, { ok: false }>, asJson: boolean): PluginCliResult {
  const code = errorExitCode(result.error.code);
  if (asJson) {
    return { exitCode: code, stdout: jsonOut(result) };
  }
  return { exitCode: code, stderr: `${result.error.code}: ${result.error.message}\n` };
}

function emitResult<T>(
  result: PoolResult<T>,
  asJson: boolean,
  formatHuman: (value: T) => string,
  successExitCode = 0,
): PluginCliResult {
  if (!result.ok) {
    return emitError(result, asJson);
  }
  if (asJson) {
    return { exitCode: successExitCode, stdout: jsonOut(result) };
  }
  return { exitCode: successExitCode, stdout: `${formatHuman(result.value)}\n` };
}

function formatDurationWindow(durationMs: number | null): string {
  if (durationMs === null) return "other";
  if (durationMs === 18_000_000) return "5h";
  if (durationMs === 604_800_000) return "7d";
  if (durationMs % 86_400_000 === 0) return `${durationMs / 86_400_000}d`;
  if (durationMs % 3_600_000 === 0) return `${durationMs / 3_600_000}h`;
  if (durationMs % 60_000 === 0) return `${durationMs / 60_000}m`;
  return `${Math.round(durationMs / 1_000)}s`;
}

function formatWindowsSummary(windows: readonly AccountUsageWindowView[] | undefined): string {
  if (!windows || windows.length === 0) return "-";
  return windows
    .map((w) => {
      const name = formatDurationWindow(w.durationMs);
      const pct = w.utilization === null ? "unavail" : `${Math.round(w.utilization * 100)}%`;
      const stale = w.stale ? "(stale)" : "";
      const reset = w.resetAtMs !== null ? `@${new Date(w.resetAtMs).toISOString()}` : "";
      return `${name}=${pct}${stale}${reset}`;
    })
    .join(",");
}

function formatCooldowns(a: AccountView, nowMs: number): string {
  const parts: string[] = [];
  if (a.wholeAccountCooldownUntilMs > nowMs) {
    parts.push(`whole:${new Date(a.wholeAccountCooldownUntilMs).toISOString()}`);
  }
  if (a.cooldownUntilMs.gemini > nowMs) {
    parts.push(`gemini:${new Date(a.cooldownUntilMs.gemini).toISOString()}`);
  }
  if (a.cooldownUntilMs["3p"] > nowMs) {
    parts.push(`3p:${new Date(a.cooldownUntilMs["3p"]).toISOString()}`);
  }
  return parts.length > 0 ? parts.join(",") : "-";
}

function formatAccountsLines(accounts: readonly AccountView[], asOfMs: number): string[] {
  if (accounts.length === 0) return ["No accounts in pool."];
  return [
    ["#", "Tier", "Label", "Enabled", "Local", "Active", "Parked", "Cooldowns", "Gemini", "Claude(3P)"].join(
      "\t",
    ),
    ...accounts.map((a) =>
      [
        String(a.position),
        String(a.tier),
        a.localOnly ? `${a.label} (local only)` : a.label,
        a.enabled ? "yes" : "no",
        a.locallyAvailable ? "yes" : "no",
        a.activeGroups.length > 0 ? a.activeGroups.join(",") : "-",
        a.parkedReason ?? "-",
        formatCooldowns(a, asOfMs),
        formatWindowsSummary(a.usage?.groups.gemini),
        formatWindowsSummary(a.usage?.groups["3p"]),
      ].join("\t"),
    ),
  ];
}

function formatStatusHuman(status: PoolStatus): string {
  return [
    `Host: ${status.hostId} (${status.role})`,
    `Revision: ${status.routingRevision}`,
    `Config: accountSelection=${status.config.accountSelection} switchThreshold=${status.config.switchThreshold}`,
    "",
    ...formatAccountsLines(status.accounts, status.asOfMs),
  ].join("\n");
}

function formatAccountListHuman(list: AccountListValue): string {
  return [
    `Host: ${list.hostId} (rev ${list.routingRevision})`,
    ...formatAccountsLines(list.accounts, Date.now()),
  ].join("\n");
}

function formatConfigHuman(cfg: ConfigGetValue): string {
  return [
    `Host: ${cfg.hostId} (rev ${cfg.routingRevision})`,
    `accountSelection: ${cfg.config.accountSelection}`,
    `switchThreshold: ${cfg.config.switchThreshold}`,
  ].join("\n");
}

function formatRefreshHuman(job: RefreshJob, timedOut: boolean): string {
  const lines = [
    `Job: ${job.jobId} (host ${job.hostId}) status=${job.status}${timedOut ? " (still running in background)" : ""}`,
  ];
  if (job.accounts.length === 0) {
    lines.push("No accounts in pool.");
  } else {
    for (const a of job.accounts) {
      lines.push(`${a.label}\t${a.status}${a.reason ? `\t${a.reason}` : ""}`);
    }
  }
  return lines.join("\n");
}

function parsePositiveIntStrict(raw: string): number | null {
  if (!/^-?\d+$/u.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n;
}

function parseThresholdStrict(raw: string): number | null {
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return n;
}

function invalidArg(message: string): Extract<PoolResult<never>, { ok: false }> {
  return { ok: false, error: { code: "INVALID_ARGUMENT", message } };
}

export function registerPoolCli(
  bb: Pick<BbPluginApi, "cli">,
  dispatch: PoolOperationDispatcher,
  options: PoolCliOptions = {},
): void {
  const pollIntervalMs = options.refreshPollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollDeadlineMs = options.refreshPollDeadlineMs ?? DEFAULT_POLL_DEADLINE_MS;

  bb.cli.register(
    defineCli({
      name: "provider-agy-pool",
      summary: "Manage Antigravity (agy) account pool routing, positions, tiers, and quotas",
      usageErrorExitCode: 2,
      commands: {
        status: cliCommand({
          summary: "Show pool role, config, accounts, cooldowns, and cached quotas",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.status", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        "account list": cliCommand({
          summary: "List pool accounts in canonical position order with tiers",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.account.list", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
            });
            return emitResult(res, input.options.json, formatAccountListHuman);
          },
        }),

        "account enable": cliCommand({
          summary: "Enable an account in the pool",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [{ name: "label", description: "Account label", required: true }],
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.account.setEnabled", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              label: input.positionals.label,
              enabled: true,
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        "account disable": cliCommand({
          summary: "Disable an account in the pool",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [{ name: "label", description: "Account label", required: true }],
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.account.setEnabled", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              label: input.positionals.label,
              enabled: false,
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        "account move": cliCommand({
          summary: "Move an account to a 1-based position (1 = first); tiers are unchanged",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [
            { name: "label", description: "Account label", required: true },
            { name: "position", description: "1-based position (1 = first)", required: true },
          ],
          run: async (input) => {
            const position = parsePositiveIntStrict(input.positionals.position);
            if (position === null) {
              return emitError(
                invalidArg("Position must be a positive decimal integer (>= 1)."),
                input.options.json,
              );
            }
            const res = await dispatch("agy-pool.v1.account.move", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              label: input.positionals.label,
              position,
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        "account tier": cliCommand({
          summary: "Set an account's tier (integer >= 1, higher first); positions are unchanged",
          description:
            "Lower tiers are reserve: they get a new thread only when every account of a higher tier is cooling down. " +
            "Tier 0 is rejected; use `account disable` to turn an account off.",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [
            { name: "label", description: "Account label", required: true },
            { name: "tier", description: "Tier, integer >= 1 (higher first)", required: true },
          ],
          run: async (input) => {
            const tier = parsePositiveIntStrict(input.positionals.tier);
            if (tier === null) {
              return emitError(
                invalidArg(
                  /^-?0+$/u.test(input.positionals.tier)
                    ? "Tier must be an integer >= 1. To turn an account off, use `account disable <label>`."
                    : "Tier must be a positive decimal integer (>= 1).",
                ),
                input.options.json,
              );
            }
            const res = await dispatch("agy-pool.v1.account.setTier", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              label: input.positionals.label,
              tier,
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        "account reorder": cliCommand({
          summary: "Set the full position order of all visible accounts; tiers are unchanged",
          description: "Pass every visible label in order. Use `--` before labels starting with `-`.",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [
            {
              name: "labels",
              description: "Visible account labels in desired order",
              required: true,
              variadic: true,
            },
          ],
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.account.reorder", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              labels: input.positionals.labels,
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        "account unpark": cliCommand({
          summary: "Clear parked state for an account on the owner host",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [{ name: "label", description: "Account label", required: true }],
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.account.unpark", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              label: input.positionals.label,
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        "account clear-cooldown": cliCommand({
          summary: "Clear quota or whole-account cooldowns for an account",
          options: {
            group: GROUP_OPTION,
            host: HOST_OPTION,
            json: JSON_OPTION,
          },
          positionals: [{ name: "label", description: "Account label", required: true }],
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.account.clearCooldown", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              label: input.positionals.label,
              group: input.options.group,
            });
            return emitResult(res, input.options.json, formatStatusHuman);
          },
        }),

        refresh: cliCommand({
          summary: "Trigger a manual /usage refresh for one or all visible accounts",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [{ name: "label", description: "Optional account label", required: false }],
          run: async (input, ctx) => {
            const startRes = await dispatch("agy-pool.v1.refresh", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
              ...(input.positionals.label !== undefined ? { label: input.positionals.label } : {}),
            });
            if (!startRes.ok) {
              return emitError(startRes, input.options.json);
            }

            let job = startRes.value;
            const deadline = Date.now() + pollDeadlineMs;
            while (job.status === "running" && Date.now() < deadline && !ctx.signal?.aborted) {
              const remaining = deadline - Date.now();
              if (remaining <= 0) break;
              try {
                await wait(Math.min(pollIntervalMs, remaining), undefined, {
                  signal: ctx.signal,
                });
              } catch {
                break;
              }
              const pollRes = await dispatch("agy-pool.v1.refresh.status", {
                hostId: job.hostId,
                jobId: job.jobId,
              });
              if (!pollRes.ok) {
                return emitError(pollRes, input.options.json);
              }
              job = pollRes.value;
            }

            const timedOut = job.status === "running";
            const hasUsefulUpdate = job.accounts.some(
              (a) => a.status === "updated" || a.status === "partial",
            );
            const hasFailed = job.accounts.some((a) => a.status === "failed");
            const exitCode = job.status === "completed" && !hasUsefulUpdate && hasFailed ? 1 : 0;

            return emitResult(
              { ok: true, value: job },
              input.options.json,
              (val) => formatRefreshHuman(val, timedOut),
              exitCode,
            );
          },
        }),

        "config get": cliCommand({
          summary: "Show current pool routing config",
          aliases: ["config"],
          options: { host: HOST_OPTION, json: JSON_OPTION },
          run: async (input) => {
            const res = await dispatch("agy-pool.v1.config.get", {
              ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
            });
            return emitResult(res, input.options.json, formatConfigHuman);
          },
        }),

        "config set": cliCommand({
          summary: "Update pool routing strategy or switch threshold",
          options: { host: HOST_OPTION, json: JSON_OPTION },
          positionals: [
            {
              name: "key",
              description: "accountSelection or switchThreshold",
              required: true,
            },
            {
              name: "value",
              description: "stay|first|spread|expiring-first or number in [0, 1]",
              required: true,
            },
          ],
          run: async (input) => {
            const key = input.positionals.key;
            const rawValue = input.positionals.value;
            if (key === "accountSelection") {
              if (!POOL_SELECTIONS.includes(rawValue as (typeof POOL_SELECTIONS)[number])) {
                return emitError(
                  invalidArg(
                    `Invalid accountSelection value. Expected one of: ${POOL_SELECTIONS.join(", ")}.`,
                  ),
                  input.options.json,
                );
              }
              const res = await dispatch("agy-pool.v1.config.set", {
                ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
                key: "accountSelection",
                value: rawValue,
              });
              return emitResult(res, input.options.json, formatStatusHuman);
            }
            if (key === "switchThreshold") {
              const num = parseThresholdStrict(rawValue);
              if (num === null) {
                return emitError(
                  invalidArg("switchThreshold must be a decimal number in [0, 1]."),
                  input.options.json,
                );
              }
              const res = await dispatch("agy-pool.v1.config.set", {
                ...(input.options.host !== undefined ? { hostId: input.options.host } : {}),
                key: "switchThreshold",
                value: num,
              });
              return emitResult(res, input.options.json, formatStatusHuman);
            }
            return emitError(
              invalidArg("Config key must be accountSelection or switchThreshold."),
              input.options.json,
            );
          },
        }),
      },
    }),
  );
}
