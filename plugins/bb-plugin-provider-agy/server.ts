/**
 * The `agy` provider declaration — metadata only. The implementation is the
 * bridge in src/provider-bridge.ts, shipped in this plugin's `bb.host`
 * artifact; a declaration without one is refused, because the picker entry
 * would exist and no turn on it could run.
 *
 * Every fact here is a pre-session one the picker and the routes need before
 * a bridge exists. Session behaviour (session restore, fork, where approval
 * is enforced) is reported by the bridge at `initialize`, where it cannot
 * drift from what the code does.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerPoolCli } from "./src/cli.ts";
import { registerPoolRpc } from "./src/rpc.ts";

export default function plugin(bb: BbPluginApi) {
  const dispatch = registerPoolRpc(bb);
  registerPoolCli(bb, dispatch);
  bb.settings.define({
    subagentsDisabled: {
      type: "boolean",
      label: "Disable provider subagents",
      description:
        "Prevent agy from starting native subagents (invoke_subagent, swarm, boost) so agents use bb for delegation.",
      default: true,
    },
    memoryEnabled: {
      type: "boolean",
      label: "Antigravity memory",
      description:
        "Allow agy to read and write its native memory (memory/retrieve_memory tools) for bb threads.",
      default: false,
    },
    preserveContextWaitMinutes: {
      type: "number",
      label: "Preserve-context quota wait (minutes)",
      description:
        "When a thread with existing conversation history hits a short quota window on its account, wait up to this many minutes on the same account instead of rotating to another account and losing context (0 rotates immediately).",
      default: 15,
    },
  });
  bb.providers.register({
    id: "agy",
    displayName: "Antigravity (agy)",
    // A plugin-relative .svg path, which bb serves to clients as
    // `/api/v1/system/providers/agy/logo`. A named host glyph ("Zap") carries
    // no bytes, so it produces no logoUrl at all and the picker falls back to
    // a letter tile — which is exactly what it was doing. app.tsx registers
    // the same mark inline for the theme-aware path.
    icon: "./icons/agy.svg",
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      // agy executes a standalone "/compact" user turn in stream-json as its
      // own compaction: the model summarizes the conversation and the stored
      // context shrinks — verified live against agy 1.2.8, where the turn
      // after "/compact" cost a 4k input slice against ~62k before it. The
      // bridge forwards turn prompts verbatim, so bb's built-in compact
      // command lands on agy as-is.
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      // The ACP dialect delivers full/accept-edits only: "auto" has no
      // permissionCli mapping in the generic bridge, and the daemon rejects
      // it at thread.start even when declared — so it is not offered here.
      permissionModes: ["full", "accept-edits"],
      // agy's own ladder; Gemini 4 Pro/Hydrogen also offer xhigh.
      reasoningLevels: ["low", "medium", "high", "xhigh"],
    },
    // What bb says when a host has no working agy. The CLI has no `login`
    // subcommand: running `agy` once is the sign-in, because that is what
    // opens the browser flow (over SSH it prints a URL and takes a pasted
    // code instead). Both hints name the machine on purpose — the credential
    // lives on the host that runs the turn, not in bb.
    strings: {
      signInHint:
        "Run `agy` once on the machine to sign in with a Google account that has Antigravity access.",
      expiredHint:
        "agy's sign-in is no longer valid. Run `agy` on the machine to sign in again.",
      installUrl: "https://antigravity.google/docs/cli/getting-started",
    },
    composerActions: [],
    // Central provider knob, same contract as codex/claude-code: bb's
    // "Disable provider subagents" setting reaches the bridge as
    // options.providerOptions.providerSubagentsEnabled; the wrapper resolves
    // it against the AGY_DISABLE_SUBAGENTS env override.
    // `=== false` on purpose: the SDK allows `undefined` settings values, and
    // our default is the inverted one (disabled) — native subagents turn on
    // only after an explicit opt-out, never on a missing/unloaded value.
    deriveProviderOptions: (ctx) => ({
      providerSubagentsEnabled: ctx.settings.subagentsDisabled === false,
      providerMemoryEnabled: ctx.settings.memoryEnabled === true,
      ...(typeof ctx.settings.preserveContextWaitMinutes === "number" &&
      Number.isFinite(ctx.settings.preserveContextWaitMinutes) &&
      ctx.settings.preserveContextWaitMinutes >= 0
        ? {
            preserveContextMaxWaitMs: Math.round(
              ctx.settings.preserveContextWaitMinutes * 60_000,
            ),
          }
        : {}),
    }),
    // The daemon hands this to the ACP wrapper on every thread-bound
    // request; the wrapper rewrites acpLaunchSpec per session (account
    // pool, shim, proxies) before delegating to the generic bridge.
    experimental_bridgeOptions: {
      acpLaunchSpec: {
        displayName: "Antigravity (agy)",
        command: "agy",
        args: ["acp"],
        env: {},
        permissionCli: {
          full: ["--dangerously-skip-permissions"],
          insertAfterArgs: 1,
        },
      },
      acpDialect: "generic",
    },
  });
}
