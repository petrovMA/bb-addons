/**
 * Browser-safe RPC contracts, Zod schemas, and public types for `agy-pool.v1.*`.
 * Must never import `node:*`, child_process, fs, sqlite, or credential modules.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const POOL_GROUPS = ["gemini", "3p"] as const;
export const POOL_SELECTIONS = ["lru", "stay", "first", "spread", "expiring-first"] as const;

export const poolGroupSchema = z.enum(POOL_GROUPS);
export type PoolGroup = z.infer<typeof poolGroupSchema>;

export const poolSelectionSchema = z.enum(POOL_SELECTIONS);
export type PoolSelection = z.infer<typeof poolSelectionSchema>;

export const poolConfigSchema = z
  .object({
    accountSelection: poolSelectionSchema,
    switchThreshold: z.number().finite().min(0).max(1),
  })
  .strict();
export type PoolConfig = z.infer<typeof poolConfigSchema>;

export const parkedReasonPublicSchema = z.enum([
  "auth-dead",
  "tos-disabled",
  "validation-required",
  "ineligible",
  "other",
]);
export type ParkedReasonPublic = z.infer<typeof parkedReasonPublicSchema>;

export const usageErrorCodeSchema = z.enum(["TIMEOUT", "PROBE_FAILED", "INVALID_USAGE"]);
export type UsageErrorCode = z.infer<typeof usageErrorCodeSchema>;

export const accountUsageWindowViewSchema = z
  .object({
    bucketId: z.string().min(1),
    durationMs: z.number().int().positive().nullable(),
    utilization: z.number().finite().min(0).max(1).nullable(),
    resetAtMs: z.number().int().nonnegative().nullable(),
    exhausted: z.boolean(),
    observedAtMs: z.number().int().nonnegative(),
    stale: z.boolean(),
  })
  .strict();
export type AccountUsageWindowView = z.infer<typeof accountUsageWindowViewSchema>;

export const accountUsageViewSchema = z
  .object({
    lastAttemptAtMs: z.number().int().nonnegative(),
    lastSuccessAtMs: z.number().int().nonnegative().nullable(),
    lastResult: z.enum(["success", "partial", "error"]),
    errorCode: usageErrorCodeSchema.nullable(),
    groups: z
      .object({
        gemini: z.array(accountUsageWindowViewSchema).optional(),
        "3p": z.array(accountUsageWindowViewSchema).optional(),
      })
      .strict(),
  })
  .strict();
export type AccountUsageView = z.infer<typeof accountUsageViewSchema>;

export const accountLabelSchema = z
  .string()
  .refine(
    (s) => s.length > 0 && s !== "." && s !== ".." && !/[\x00/\\]/u.test(s),
    "Invalid account label",
  );

export const accountViewSchema = z
  .object({
    label: accountLabelSchema,
    position: z.number().int().min(1),
    tier: z.number().int().min(1),
    enabled: z.boolean(),
    locallyAvailable: z.boolean(),
    /** Satellite local HOME outside the owner's canonical list (§3.1); always false on the owner. */
    localOnly: z.boolean(),
    activeGroups: z.array(poolGroupSchema),
    parkedReason: parkedReasonPublicSchema.nullable(),
    cooldownUntilMs: z
      .object({
        gemini: z.number().int().nonnegative(),
        "3p": z.number().int().nonnegative(),
      })
      .strict(),
    wholeAccountCooldownUntilMs: z.number().int().nonnegative(),
    lastUsedMs: z.number().int().nonnegative(),
    usage: accountUsageViewSchema.nullable(),
  })
  .strict();
export type AccountView = z.infer<typeof accountViewSchema>;

export const poolStatusSchema = z
  .object({
    hostId: z.string().min(1),
    role: z.enum(["owner", "satellite"]),
    asOfMs: z.number().int().nonnegative(),
    routingRevision: z.number().int().nonnegative(),
    config: poolConfigSchema,
    accounts: z.array(accountViewSchema),
  })
  .strict();
export type PoolStatus = z.infer<typeof poolStatusSchema>;

export const accountListValueSchema = z
  .object({
    hostId: z.string().min(1),
    routingRevision: z.number().int().nonnegative(),
    accounts: z.array(accountViewSchema),
  })
  .strict();
export type AccountListValue = z.infer<typeof accountListValueSchema>;

export const configGetValueSchema = z
  .object({
    hostId: z.string().min(1),
    routingRevision: z.number().int().nonnegative(),
    config: poolConfigSchema,
  })
  .strict();
export type ConfigGetValue = z.infer<typeof configGetValueSchema>;

export const hostInfoSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    connected: z.boolean(),
  })
  .strict();
export type HostInfo = z.infer<typeof hostInfoSchema>;

export const hostsValueSchema = z
  .object({
    hosts: z.array(hostInfoSchema),
  })
  .strict();
export type HostsValue = z.infer<typeof hostsValueSchema>;

export const refreshAccountReasonSchema = z.enum([
  "DISABLED",
  "PARKED",
  "UNAVAILABLE",
  "PROBE_DISABLED",
  "COOLING",
  "THROTTLED",
  "TIMEOUT",
  "PROBE_FAILED",
  "INVALID_USAGE",
]);
export type RefreshAccountReason = z.infer<typeof refreshAccountReasonSchema>;

export const refreshJobAccountSchema = z
  .object({
    label: accountLabelSchema,
    status: z.enum(["pending", "updated", "partial", "skipped", "failed"]),
    reason: refreshAccountReasonSchema.nullable(),
  })
  .strict();
export type RefreshJobAccount = z.infer<typeof refreshJobAccountSchema>;

export const refreshJobSchema = z
  .object({
    hostId: z.string().min(1),
    jobId: z.string().min(1),
    status: z.enum(["running", "completed"]),
    accounts: z.array(refreshJobAccountSchema),
  })
  .strict();
export type RefreshJob = z.infer<typeof refreshJobSchema>;

export const poolErrorCodeSchema = z.enum([
  "INVALID_ARGUMENT",
  "ACCOUNT_NOT_FOUND",
  "READ_ONLY",
  "HOST_REQUIRED",
  "HOST_UNAVAILABLE",
  "INVALID_STATE",
  "STALE_REVISION",
  "BUSY",
  "IO_ERROR",
  "JOB_NOT_FOUND",
]);
export type PoolErrorCode = z.infer<typeof poolErrorCodeSchema>;

export const poolErrorSchema = z
  .object({
    code: poolErrorCodeSchema,
    message: z.string().min(1),
  })
  .strict();
export type PoolError = z.infer<typeof poolErrorSchema>;

export type PoolResult<T> = { ok: true; value: T } | { ok: false; error: PoolError };

export function resultSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: valueSchema }).strict(),
    z.object({ ok: z.literal(false), error: poolErrorSchema }).strict(),
  ]);
}

const hostIdSchema = z.string().min(1).optional();
const expectedRevisionSchema = z
  .number()
  .int()
  .nonnegative()
  .refine((n) => Number.isSafeInteger(n), "Expected a safe integer revision")
  .optional();

export const hostsInputSchema = z.object({}).strict();
export const hostOnlyInputSchema = z.object({ hostId: hostIdSchema }).strict();

export const setEnabledInputSchema = z
  .object({
    hostId: hostIdSchema,
    label: accountLabelSchema,
    enabled: z.boolean(),
    expectedRevision: expectedRevisionSchema,
  })
  .strict();

export const moveInputSchema = z
  .object({
    hostId: hostIdSchema,
    label: accountLabelSchema,
    position: z.number().int().min(1).refine((n) => Number.isSafeInteger(n)),
    expectedRevision: expectedRevisionSchema,
  })
  .strict();

export const setTierInputSchema = z
  .object({
    hostId: hostIdSchema,
    label: accountLabelSchema,
    tier: z.number().int().min(1).refine((n) => Number.isSafeInteger(n)),
    expectedRevision: expectedRevisionSchema,
  })
  .strict();

export const reorderInputSchema = z
  .object({
    hostId: hostIdSchema,
    labels: z.array(accountLabelSchema),
    expectedRevision: expectedRevisionSchema,
  })
  .strict();

export const unparkInputSchema = z
  .object({
    hostId: hostIdSchema,
    label: accountLabelSchema,
  })
  .strict();

export const clearCooldownInputSchema = z
  .object({
    hostId: hostIdSchema,
    label: accountLabelSchema,
    group: z.enum(["gemini", "3p", "all"]).optional(),
  })
  .strict();

export const configSetInputSchema = z.discriminatedUnion("key", [
  z
    .object({
      hostId: hostIdSchema,
      key: z.literal("accountSelection"),
      value: poolSelectionSchema,
      expectedRevision: expectedRevisionSchema,
    })
    .strict(),
  z
    .object({
      hostId: hostIdSchema,
      key: z.literal("switchThreshold"),
      value: z.number().finite().min(0).max(1),
      expectedRevision: expectedRevisionSchema,
    })
    .strict(),
]);

export const refreshInputSchema = z
  .object({
    hostId: hostIdSchema,
    label: accountLabelSchema.optional(),
  })
  .strict();

export const refreshStatusInputSchema = z
  .object({
    hostId: hostIdSchema,
    jobId: z.string().min(1),
  })
  .strict();

export const agyPoolRpcInputSchemas = {
  "agy-pool.v1.hosts": hostsInputSchema,
  "agy-pool.v1.status": hostOnlyInputSchema,
  "agy-pool.v1.account.list": hostOnlyInputSchema,
  "agy-pool.v1.account.setEnabled": setEnabledInputSchema,
  "agy-pool.v1.account.move": moveInputSchema,
  "agy-pool.v1.account.setTier": setTierInputSchema,
  "agy-pool.v1.account.reorder": reorderInputSchema,
  "agy-pool.v1.account.unpark": unparkInputSchema,
  "agy-pool.v1.account.clearCooldown": clearCooldownInputSchema,
  "agy-pool.v1.config.get": hostOnlyInputSchema,
  "agy-pool.v1.config.set": configSetInputSchema,
  "agy-pool.v1.refresh": refreshInputSchema,
  "agy-pool.v1.refresh.status": refreshStatusInputSchema,
} as const;

export const agyPoolRpcContract = defineRpcContract({
  "agy-pool.v1.hosts": {
    input: hostsInputSchema,
    output: resultSchema(hostsValueSchema),
  },
  "agy-pool.v1.status": {
    input: hostOnlyInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.list": {
    input: hostOnlyInputSchema,
    output: resultSchema(accountListValueSchema),
  },
  "agy-pool.v1.account.setEnabled": {
    input: setEnabledInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.move": {
    input: moveInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.setTier": {
    input: setTierInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.reorder": {
    input: reorderInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.unpark": {
    input: unparkInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.clearCooldown": {
    input: clearCooldownInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.config.get": {
    input: hostOnlyInputSchema,
    output: resultSchema(configGetValueSchema),
  },
  "agy-pool.v1.config.set": {
    input: configSetInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.refresh": {
    input: refreshInputSchema,
    output: resultSchema(refreshJobSchema),
  },
  "agy-pool.v1.refresh.status": {
    input: refreshStatusInputSchema,
    output: resultSchema(refreshJobSchema),
  },
});

export type AgyPoolRpcContract = typeof agyPoolRpcContract;

export const hostAgyPoolContract = defineRpcContract({
  "agy-pool.v1.status": {
    input: hostOnlyInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.list": {
    input: hostOnlyInputSchema,
    output: resultSchema(accountListValueSchema),
  },
  "agy-pool.v1.account.setEnabled": {
    input: setEnabledInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.move": {
    input: moveInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.setTier": {
    input: setTierInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.reorder": {
    input: reorderInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.unpark": {
    input: unparkInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.account.clearCooldown": {
    input: clearCooldownInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.config.get": {
    input: hostOnlyInputSchema,
    output: resultSchema(configGetValueSchema),
  },
  "agy-pool.v1.config.set": {
    input: configSetInputSchema,
    output: resultSchema(poolStatusSchema),
  },
  "agy-pool.v1.refresh": {
    input: refreshInputSchema,
    output: resultSchema(refreshJobSchema),
  },
  "agy-pool.v1.refresh.status": {
    input: refreshStatusInputSchema,
    output: resultSchema(refreshJobSchema),
  },
});

export type HostAgyPoolContract = typeof hostAgyPoolContract;
