# bb-plugin-provider-agy

`agy` — the Antigravity CLI — as a native bb provider: a provider declaration
plus a provider bridge, the same shape `provider-claude-code` and
`provider-codex` use.

Since 2026-11-10 the default transport is **`agy acp`** through the SDK's
`experimental_acpProviderBridge` wrapped by `src/acp-wrapper.ts` (account pool,
quota rotation, session persistence, usage side-channel via `src/acp-shim.mjs`,
which also drops the `session/load` history replay before the live prompt's
user-message echo).
ACP delivers live reasoning, tool-call args/output and per-turn usage; bb
plugin tools reach the agent through the generic bridge's MCP proxy
(`mcp/bb-bridge/*.json` under the account's gemini dir). Declared permission
modes are `["full", "accept-edits"]` — `auto`/`plan`/`default` are not
deliverable on the generic ACP dialect (thread.start is gated on adapter
capabilities). The legacy stream-json bridge stays available behind
`AGY_TRANSPORT=stream-json` for one release as a no-deploy rollback.

Built and verified against **bb 0.40.0** (`@get-bb/plugin-sdk` 0.4.21), which
speaks **provider bridge protocol version 2** and thread-delta grammar v3.

## Setup

Installing the plugin does not install the CLI, and bb cannot sign in for you:
the credential belongs to the machine that runs the turn. Both steps happen
**on that machine**, not in bb.

1. **Install agy.**

   ```
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```

   The script's own `TARGET_DIR` is `$HOME/.local/bin`, which is the first
   place this bridge looks; after that it walks `PATH`, and `AGY_PATH`
   overrides both (`resolveAgyCommand` in `src/agy-cli.ts`). Windows:

   ```
   irm https://antigravity.google/cli/install.ps1 | iex
   ```

   which installs to `%LOCALAPPDATA%\agy\bin` instead.

2. **Sign in.** Run `agy` once. There is no `login` subcommand — the first run
   opens a browser. Where it cannot, it falls back to printing the link: the
   CLI's own prompts are *"Please visit the following URL to authorize the
   application"* and *"Enter the authorization code:"*, which is the flow an
   SSH session gets. It needs a Google account with Antigravity access.

   The credential stays on that machine; bb never handles it. agy stores it in
   the OS keyring when one is reachable and **falls back to a file when one is
   not**: `~/.gemini/antigravity-cli/antigravity-oauth-token`, JSON, mode 600.
   A headless Linux host with no Secret Service gets the file — that is what
   this plugin was developed against — so treat that path as a credential when
   you back the machine up or share it.

   **Pool accounts never use the keyring.** The keyring is one slot per
   machine user, so on macOS (Keychain) or a Linux desktop every pool account
   would run as whoever signed in last. Each agy launch on a pool account —
   sessions, `agy models` probes, `scripts/add-account.mjs` sign-in — therefore
   carries `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` plus `SSH_CONNECTION` (the
   host's own, or the placeholder `127.0.0.1 0 127.0.0.1 0`). The explicit
   flag is what matters: `agy acp` (the session server) ignores the SSH signal
   and reads the keyring, so without the flag every pool session on macOS ran
   as the Keychain owner while rotation believed it had switched accounts.
   Check the account's `acp-server-*.log`: it must say "Using file-based token
   storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set" and "authenticated
   successfully as <that account>". A direct launch on your own `HOME` (no
   pool) is left alone.
   `AGY_KEYRING=1` turns this off. Accounts added on macOS before this change
   may have their token only in Keychain — re-add them with `add-account`.

   A host with no browser at all can skip the account entirely: set
   `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and
   export `GEMINI_API_KEY`. agy then talks to the Gemini API directly, and says
   so — "you are using the Gemini API directly with `GEMINI_API_KEY`, so there
   is no session to log out of".

3. **Check.** `agy models` lists the models on that machine, and the same list
   is what the provider offers in bb's picker. An empty picker means step 1 or
   2 has not happened on the machine bb is asking — the bridge reports the
   failure rather than hiding it, and `bb provider models agy` shows the same
   answer the picker gets.

The same three steps are rendered in bb under Settings, in this provider's own
section, so the plugin explains itself where it is configured. `server.ts`
also declares the `signInHint` / `expiredHint` / `installUrl` strings bb shows
on its own surfaces when a host has no working agy.

## Before you install it

**Threads on this provider run without approval prompts.** agy's stream-json
has no approval back channel — there is no message the bridge could answer a
permission request with — so the bridge declares a single permission mode,
`full`, and starts agy with `--dangerously-skip-permissions`. A thread on agy
reads, writes and runs commands in its workspace directory without asking
first. Give it a directory you would let an unattended process edit. This is a
property of the CLI's dialect, not a default this plugin could flip; if agy
grows a `control_request`/`control_response` channel, the bridge can declare
the narrower modes and this paragraph goes away.

**What the bridge writes down.** `bridge.log`, in the plugin's data directory,
records the agy command line, `HOME`, `PATH` and agy's stderr — the daemon
captures a bridge's stderr nowhere, and without that log "agy did not report a
conversation id" is an unfalsifiable claim. The **values** of environment
variables passed to a thread are never written to it: only argv is logged, and
the passthrough travels in the child's environment. The log stays on the
machine that ran the turn; this plugin sends nothing anywhere.

Both paragraphs are rendered in bb under Settings too, below the setup steps
(`app.tsx` → `src/AgySafetySection.tsx`), so they are visible where the
provider is configured and not only here.

## Layout

| file | what it is |
| --- | --- |
| `server.ts` | the provider declaration (`bb.providers.register`) |
| `host.ts` | the `bb.host` artifact; exports `experimental_providerBridge` |
| `src/provider-bridge.ts` | the bridge: JSON-RPC handlers, session/turn state, agy → `thread/delta` translation |
| `src/agy-cli.ts` | everything that knows agy's argv and its NDJSON dialect |
| `app.tsx` | the `bb.app` frontend; registers the provider mark inline and the settings notice |
| `src/AgySafetySection.tsx` | that section: the setup steps, then what a turn may do without asking and what gets logged |
| `icons/agy.svg` | the same mark as a file, served to clients as the provider `logoUrl` |
| `harness.mjs` | protocol suite against the real agy (see below) |
| `harness-fake.mjs`, `harness-steer.mjs`, `harness-rebuild.mjs`, `harness-artifact.mjs` | the quota-free suites, driven by `fake-agy.mjs` / `fake-agy-artifact.mjs` |
| `harness-shim-env.mjs` | regression suite for shim environment and unknown-session restore (reproduces steer without `AGY_SHIM_*` exiting code 2, proves option rewriting, fallback shim check, and `threads-state.json` restore on unknown threadId) |
| `harness-errors.mjs`, `fake-agy-errors.mjs` | the error-surfacing suite: failed tool steps, stderr banners, turn-less rejects, the stale quota-residue replay, the immediate reject whose exit 1 must not add a raw banner, the native `provider/rateLimits/updated` blocked→allowed snapshot, and live named `tool` items with settle progress |
| `harness-installs.mjs`, `harness-installs-commands.mjs` | the parallel-installs suites: strict per-install binary routing, live registry edits, `--rebind` under a running pool; the commands suite drives add-account/import staging, refusals and binding-write retries through `AGY_FAKE_CHECKPOINT_DIR` stop points |
| `harness-quota-reconcile.mjs` | regression suite for live `agy -p /usage` quota cooldown reconciliation after subscription upgrade/renewal, sticky-owner preservation on `thread/resume`, and independent Gemini vs 3P (`claude-*`/`gpt-*`) bucket cooldowns |
| `src/pool-files.ts` | pool file primitives: canonical `bridge-data`, the SQLite lock (`accounts-state.lock.sqlite`), atomic JSON writes, label validation |
| `src/pool-state.ts` | the v2 store: v1 → v2 migration, tier/position/enable, overlay field versions, administrative mutations, spawn and send admission gates |
| `src/pool-routing.ts` | quota groups, `effectiveGroup` of a refusal, selection (`lru` default and the optional strategies, tiers, threshold layers), `accounts-routing.json` cursors and stats |
| `src/pool-usage.ts` | `/usage` parser, lazy and manual quota probes, `accounts-usage.json` snapshot and refresh jobs |
| `src/pool-contracts.ts`, `src/pool-ops.ts`, `src/rpc.ts`, `src/cli.ts` | `agy-pool.v1.*` RPC contracts, host-side operations, server RPC dispatcher and the `bb provider-agy-pool` CLI |
| `src/AgyAccountPoolSection.tsx` | the **Antigravity Account Pool** settings section |
| `harness-state-v2.mjs`, `harness-state-v2-locks.mjs` | v2 store: migration, tier/position independence, cooldown fields, administration, cross-process locking |
| `harness-pool-routing.mjs` | selection: `lru` against the old `pickAccount`, tiers and reserve, threshold layers, the optional strategies |
| `harness-usage-parser.mjs`, `harness-usage-probe.mjs` | `/usage` parsing, probe reservation, snapshot bindings and refresh |
| `harness-admission.mjs` | launch and send admission on a disabled account: ACP shim barriers, stream-json, `agy models` and `/usage` gates |
| `harness-acp-sessions.mjs`, `harness-stream-json-sessions.mjs` | session behaviour of both transports: per-group rate-limit blocks, rotation, disabled owners, FIFO preservation |
| `harness-rpc-cli-ui.mjs` | RPC host entry, the CLI and the settings section against fixture hosts |

## agy's stream-json dialect (confirmed against agy 1.1.19)

The discriminator is **`event`**, in both directions. This is agy's own
dialect, not the Claude Code SDK shape it resembles.

Output:

```
{"event":"init","conversation_id":"…","init":{"model":…,"cwd":…,"tools":[…],"permission_mode":…}}
{"event":"step_update","step_update":{"conversation_id":…,"step_index":N,"state":"ACTIVE"|"DONE"|"ERROR",
   "step_type":"user_input"|"checkpoint"|"agent_response"|"tool","text_delta":"…","usage":{…},"duration_seconds":…,
   "tool_name":"…","tool_info":{"name":"…","error":{"message":"…"}}}}
{"event":"result","result":{"conversation_id":…,"status":"SUCCESS"|"ERROR","response":"…","error":"…",
   "num_turns":N,"usage":{"input_tokens":…,"output_tokens":…,"thinking_tokens":…,
   "cache_read_tokens":…,"total_tokens":…}}}
```

Input — **the schema this plugin's first task was to establish**:

```
{"event":"user","message":{"role":"user","content":"say hi"}}
{"event":"user","message":{"role":"user","content":[{"type":"text","text":"say hi"}]}}
```

Both `content` forms work. The errors agy returns for the near misses are what
pinned it down:

| line sent | agy's answer |
| --- | --- |
| `{"type":"user",…}` | `stream input message is missing the "event" field` |
| `{"event":"user_message"}` | `warning: ignoring unsupported stream input message event "user_message"` |
| `{"event":"user"}` | `stream input "user" message is missing the "message" field` |
| `{"event":"user","message":{"role":"user"}}` | `stream input "user" message has no content` |

Facts that shape the bridge:

- **One turn per stdin line**, run strictly in order; the session stays alive
  between them, keeps one `conversation_id`, and survives being idle (checked:
  25 s idle then a prompt still runs).
- `text_delta` is **incremental** — append, never a cumulative snapshot.
- `result.usage` is **cumulative for the conversation**; a step's `usage` is
  that turn's. The bridge forwards the cumulative value as `total` and the
  difference as `last`.
- `--print` **requires a value**: `agy --print --output-format stream-json`
  eats the next flag as the prompt. Use `--print=`.
- **`--model <id>` and `--effort` are mutually exclusive** when the model id
  already names an effort (all of them do: `gemini-3.7-flash-high`, …). Passing
  both is `invalid model selection …`, exit 1, with the explanation on
  **stdout** as an `ERROR` result — nothing on stderr. This bridge only sends
  `--effort` when no model was named, and reports a turn-less `ERROR` result as
  a session failure so the cause reaches the thread instead of vanishing.
- `agy models`/`agents` have no `--output-format json` in 1.1.19 (the changelog
  promises one; the binary answers `flags provided but not defined`), so
  `model/list` parses the `id<TAB>Display Name` text.
- There is no back channel in stream-json for tool approvals (no
  `control_request`/`control_response` in the binary), so phase one runs
  `--dangerously-skip-permissions` and declares `permissionModes: ["full"]`.

## Steering: one queue, owned by the bridge

agy's stream-json is one turn per stdin line, so there is no way to reach the
model inside a running turn. The bridge therefore declares
`steerMode: "queue"` and honours it literally: a `turn/steer` that names a live
turn is **accepted** and becomes the next turn of the session. Refusing it (what
this bridge did before) loses the request — the runtime drops a rejected steer
on the bridge's own `staleTurn` hint, and the text the user typed goes nowhere.

The queue is the bridge's, not the child's stdin buffer:

- only the **head** of the queue is written to agy, so a queued turn cannot
  race the turn ahead of it however agy buffers its input;
- a queued turn is announced (`turn.open`, then `input.accepted` carrying its
  own `providerTurnId`) at the moment it reaches the head, so no delta ever
  names a turn agy has not been asked to run;
- the same holds for a second `turn/start` arriving mid-turn, and it is what
  lets an artifact-refusal re-drive stay safe with work queued behind it.

Only a steer whose turn is already gone is refused, and then with the typed hint
the runtime keys on rather than error text:

```
{"code":-32001,"message":"turn … is not live on thread …",
 "data":{"recovery":{"kind":"staleTurn","message":"…","retryable":false}}}
```

What a steer still cannot do is change the turn it was aimed at: that turn runs
to its own answer first. `harness-steer.mjs` is the proof for all of it.

## When agy dies and the conversation does not

agy is a child process with its own timeouts, and it can be gone while the
conversation it was running is still on disk. The next turn rebuilds a child
against that same `conversation_id` rather than failing the thread — and the
rebuild is a **new provider session**, even though its id is the old one:

- `session/replaced` goes out **before** the spawn, so nothing the replacement
  says can arrive ahead of the news that it exists (`contextLost: false`: the
  conversation survived, only the process did not);
- the replacement's `init` re-announces `thread/identity` and emits
  `session.reset`, because the runtime's assembler keeps item and turn maps,
  settled ids and open streams until a reset says to drop them — an unchanged
  conversation id is not a reason to assemble a new process's items into the
  old id space;
- the turn that triggered the rebuild waits in the bridge's `pending` queue
  until that announcement, so no `turn.open` is ever emitted into an id space
  the runtime is about to drop;
- the usage baseline restarts with the child: agy counts tokens cumulatively
  per process, so carrying the old reading over would clamp every later turn's
  `last` to zero.

`harness-rebuild.mjs` is the proof: a first turn whose fake agy exits the
moment it has answered, then a second turn that can only run on a rebuilt
child.

## The workspace (`--add-dir`) and agy's recovered tool errors

Two things about agy 1.1.19 that the bridge has to carry, both confirmed by
driving the binary directly:

**agy takes its workspace from `--add-dir`, never from the process cwd.**
Spawned in a directory it was not given, it still answers and still writes
files — into `~/.gemini/antigravity-cli/scratch/<name>/` — and any
`write_to_file` aimed at a real project path fails the turn with

```
declaring permissions: cortex tool write_to_file: convert tool call for
permissions: model output error: invalid tool call error (invalid_args)
<path> is not a valid artifact path; artifacts must be in
/home/<user>/.gemini/antigravity-cli/brain/<conversation-id>/
```

The same prompt ("создай файл hello.txt") writes to
`~/.gemini/antigravity-cli/scratch/hello/hello.txt` without the flag and to the
thread's directory with it. So the bridge passes `--add-dir <thread cwd>` on
every spawn; `cwd` on `spawn()` alone is not enough. Being a git repo makes no
difference either way.

**agy reports a turn's last tool error as the turn's own error, even when the
model retried and the work landed.** The common case is `write_to_file`: the
first call comes back with the artifact-path error above, the second call — same
tool, same `TargetFile` — settles `DONE` and the file appears, the response is
complete, and `result.status` is still `ERROR` carrying the first call's message
verbatim. Failing the turn on that ends a bb thread on work that succeeded, so
`handleResult` settles it as completed when the result error is verbatim a tool
error this turn recovered from (a later tool step reached `DONE`); anything else
still fails. The tool error is not hidden: it travels as the `provider/raw`
step that carried it, it is surfaced to the thread as a scoped `provider.error`
(see below), and the bridge log names every turn it let through.

Editing existing files never hits this: `view_file` + `replace_file_content`
comes back `SUCCESS`.

## Errors reach the thread

agy reports a real failure (quota, auth, an overloaded backend) through several
channels at once, and each used to be handled only for its own bookkeeping —
a failed tool step was remembered for the recovered-turn judgement, stderr was
logged, and a turn-less `ERROR` result with a null status was dropped as noise.
None of that put the words in front of the reader.

A single path (`reportError`) now turns error text from ANY of those channels
into a thread-visible `provider.error`:

- a `tool` step that settles `ERROR` is surfaced even when the turn itself
  recovers and completes; every tool step also streams live as its own `tool`
  item — `item.open` names the tool on first sight, `item.progress` says
  `running <tool>` on `ACTIVE` and `<tool> finished|failed` on settle, and
  `item.close` carries the name, the error and `durationMs` from
  `duration_seconds`. agy sends no args and no call output, so those fields
  stay absent rather than invented; a step that starts but never settles is
  closed with the turn;
- agy's **stderr** is line-reassembled (data chunks do not respect line
  boundaries) then surfaced; its `warning:`-prefixed protocol chatter is logged
  but not surfaced; ANSI paint is stripped;
- a stdout line that is not JSON at all and reads like an error is surfaced;
- a turn-less `ERROR` result before identity fails the session and the
  `thread/start` / `thread/resume` reply names the message — nothing may be
  emitted before the child announced itself, so this is the one path that
  reports through the start reply rather than a thread delta.

The `⚠ Individual quota reached. … Resets in 8m11s.` notice arrives with its
`rate-limit` category, so bb treats it as the rate-limit error it is. The same
message reaching the thread on two channels within one turn is reported once
(per-turn dedup); the next turn is free to report it again.

On the ACP transport agy reports the same exhausted window as ordinary agent
text and closes the turn cleanly — no error ever reaches the bridge. The
wrapper recognises that exact one-line message, hides it, cools the account
until the stated reset and re-runs the turn on a free sibling (or fails with
the `rate-limit` error when none is free) — spec `provider-agy-acp.md` §2.3
п. 13.

A period of blocked quota is reported to bb natively, not just as error
text. When the classified message carries the reset window — `Resets in
1h13m29s.`, `Resets in 47m42s.`, `Resets in 8m11s.` — the bridge opens the
`provider/rateLimits/updated` snapshot on the thread: `blocked`,
`subscription-window`, `windows[0].resetsAtMs` set to the clock time the
window reopens, and the quota text as `reachedReason`. The same failure's
`provider.error` then carries `errorInfo: { category: "rate-limit",
providerCode: null, httpStatusCode: 429 }`. When a later turn settles
completed after that block (the window reopened, the child rebuilt, the
account is plainly working again), the snapshot clears to `allowed` — a stale
blocked state would otherwise stick to the thread forever.

### The quota auto-retry

Visibility alone still left the thread dead until a human typed again after
the window opened. The bridge now re-runs the turn itself: when a turn fails
on a rate-limit whose reset is parsed and near enough, the failure settles
honestly (the reader keeps the quota text and the blocked snapshot), and a
retry turn carrying the SAME prompt is queued behind a timer set to the reset
plus a 5s grace. When the window reopens, the child is rebuilt against the
same conversation — the standard rebuild path, `session/replaced` +
`thread/identity` + `session.reset` — and the retry turn re-runs on it as an
ordinary first-turn-shaped turn (no `input/accepted`: the original input was
accepted once, on the turn that failed). From there everything is normal:
the retry streams, settles, and its completion clears the blocked snapshot.

Bounds, so a burnt window cannot hold a thread hostage:

- **Wait cap** — a reset further out than 55 minutes (`AGY_AUTO_RETRY_MAX_WAIT_MS`)
  just fails, the old way.
- **Budget** — 2 retries per session (`AGY_AUTO_RETRY_MAX`); `0` disables the
  feature entirely. The budget resets when a turn plainly completes.
- Turns already queued behind the failed one ride the same closed window:
  they move behind the retry and run, in order, on the rebuilt child. A turn
  sent while the timer sleeps queues the same way — no child is ever spawned
  into a window that is still shut.
- Stopping the thread cancels the pending retry; a session failure
  (unparseable child death, spawn error) beats the retry and settles
  everything failed; a stale wake whose session was replaced in the meantime
  owns nothing.

`harness-errors.mjs` covers both directions: `quota-retry` (a 2s-window
reject whose queued re-run completes on the rebuilt child: one error row,
`session/replaced` before the spawn, blocked-then-allowed, no raw exit
banner) and `quota-retry-always` (every child refuses, so the budget runs
out and the second attempt fails honestly, with exactly one retry run).

### The quota-residue replay (agy 1.1.27)

Once a conversation has been rejected for quota, agy re-attaches THAT verbatim
error — frozen `Resets in X` and all — to the result of every later turn in
that conversation, even when the model just answered normally. Reproduced live
on real conversation `44069b14-fdd2-4404-bf99-08a1825cbceb`: its genuine
`Resets in 1h13m29s.` text from 18:36 kept showing up verbatim at 21:56 and
22:18, after the window had long since opened — and `bb.db` shows that even the
conversation's very first reject (18:32) landed only after several completed
assistant items had streamed.

The discriminator is the reply, not the text: a turn whose `agent_response`
step ran to `DONE` with text streamed real content, so an `ERROR` result on top
of it is agy talking about the conversation's history, not about this turn.
Such a result settles **completed** on the content that streamed, and the stale
banner is not shown again. A turn whose reply never completed still fails
honestly, new countdown or not — proving them apart uses only what this turn
streamed, so the rule is stable across sessions, plugins reloads and reboots:
there is no first-turn-replays-once edge case, and recovery is unconditional
and immediate.

`node harness-errors.mjs` drives all five shapes against `fake-agy-errors.mjs`,
no account, no network, no quota.

### The account pool: many accounts, each a native agy install

Direct mode ties every turn to the ONE credential in the machine's
`~/.gemini/antigravity-cli/`. The pool removes that ceiling while keeping
agy itself the client Google sees — no proxy in the middle, no impersonation
beyond what the CLI already is. The pool is a directory of complete agy
homes under the plugin's data dir:

```
accounts/<label>/.gemini/antigravity-cli/antigravity-oauth-token   the credential
accounts/<label>/proxy                                             optional egress proxy
```

Every parallel thread session gets pinned to its own account (the least
recently used healthy account in the highest available priority tier —
see "Account priority and pool tiers" below), so its requests, token
refreshes and installation identity all live in that home — nothing
shared, nothing to race on (agy REWRITES its token file on refresh, which
is exactly why the pool is homes and not one swapped file). A `proxy` file next to the home
(one URL per line worth: `socks5://user:pass@host:port`) gives that account
its own egress IP via the standard proxy envs.

When a turn fails on a quota whose reset agy names, the burnt quota group
(`gemini` for native Gemini/Orchestrator models vs `3p` for `claude-*`/`gpt-*`)
is cooled down until the window reopens (`quotaCooldowns` + aggregate
`cooldownUntilMs` in `accounts-state.json` and `accounts-overlay.json`;
conversations live in `conversations-state.json`) so exhausting Claude does
not block Gemini on the same account and vice versa, and:

- **live `/usage` reconciliation on cooled accounts** — before rotating away
  from a sticky conversation owner on `thread/resume`, picking among all-cooled
  carriers on `thread/start`, or failing a `turn/start` with `account in quota
  cooldown`, the ACP wrapper probes native `agy --output-format json -p /usage`
  on that account's own `HOME` (singleflight, throttled by
  `AGY_QUOTA_PROBE_TTL_MS`, default 30s; `AGY_QUOTA_PROBE=0` disables). When
  `remaining_fraction >= 0.01` (`>= 1%`) for the requested model's group (for
  example right after a subscription renewal or tier upgrade), the stale
  cooldown is cleared in both `accounts-state.json` and `accounts-overlay.json`
  via `cooldownReconciledAtMs`, live `session.rateLimitsBlocked` state is lifted
  immediately, and the turn runs without losing conversation context; manual
  lowering or zeroing of `cooldownUntilMs` in `accounts-state.json` likewise
  clamps `quotaCooldowns` automatically;

- **short-reset context preservation (`preserveContextWaitMinutes`, default `15` min / `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS`)** — when a thread **already holds conversation history** (completed at least one turn on its `providerThreadId` or resumed on its sticky owner) and hits a quota window resetting within **15 minutes** (default; set `preserveContextWaitMinutes: 0` or `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS=0` to disable), the ACP wrapper does **not** rotate to a sibling (which would wipe the server-side conversation history with `contextLost: true`). Instead it emits a `provider.warning` (`"Quota resets in <Xm Ys> — waiting on <account> to preserve conversation context."`), waits out the countdown, reloads the **same** `providerThreadId` via `session/load`, and replays the user's original prompt verbatim. Stopping the thread during the wait immediately settles the turn as `interrupted`;
- **cache-warming `[orchestrator:keepalive]` pings never rotate** — background keepalive pings exist solely to keep an existing session's prompt cache warm; if the sticky account hits a quota refusal or is already in quota cooldown, the wrapper records the cooldown (when in-flight), emits a `provider.warning`, and settles the keepalive turn as `completed` in-place without spawning a sibling or replacing `providerThreadId`;
- **another healthy account exists (fresh thread's first turn, or reset `> 15` minutes)** — the turn re-runs on a free sibling immediately,
  on a FRESH conversation (a conversation belongs to the account that made
  it; `session/replaced` goes out with `contextLost: true`, while internal
  `session.reset` deltas during an already-open daemon turn are suppressed so
  the host-daemon turn assembler keeps the open turn attached through the
  handoff boundary and preserves partial streamed output inside
  `[quota-rotation-handoff]`), and the session stays on the new account;
- **the whole pool is burnt** — the turn re-runs when the earliest window
  within the highest priority tier present reopens (or the burnt
  account's own window, if that is sooner); disabled accounts are
  ignored — see "Account priority and pool tiers" (the quota auto-retry
  bounds below apply); the conversation resumes.

#### Account priority and pool tiers

Account selection order in the pool is governed by a numeric priority tier — layered on top of LRU. This is the default strategy `lru` of the pool (see "Account pool v2" below), and it picks exactly what the pool picked before the v2 store:

- **`accounts[label].priority` in `accounts-state.json`** is the account's **tier**: an integer `≥ 1`, higher first. In an old (v1) file a missing, non-number, fractional, or `< 0` value means `10`; the v2 migration stores that default explicitly. The field is **shared-owned**: it lives only in `accounts-state.json`, is changed on the owner instance, and syncs to satellites via the keeper sync; `accounts-overlay.json` never carries it and local merges do not touch it. After the migration change it with `bb provider-agy-pool account tier <label> <tier>` (or the tier field in the settings section) instead of editing the JSON.
- **`priority: 0` now means `enabled: false`.** A v1 account with `priority: 0` migrates once to `enabled: false` and gets the default tier `10`; it is still never picked, but status and settings show it as **Disabled** instead of losing it silently. Turn it back on with `account enable <label>` — it returns to its old position and tier. In v2 a tier of `0` is rejected (`account tier` answers `INVALID_ARGUMENT` and points to `account disable`): disabling is `enabled` only. A conversation pinned to a disabled account moves to a free enabled sibling on its next turn (`contextLost: true`) or ends with `AGY_ACCOUNT_DISABLED` when there is none; an open turn finishes.
- **Tier selection**: enabled, unparked candidates (`≠ excludeLabel`) are grouped into tiers. The pool selects the LRU account (least recently used by the account-wide `lastUsedMs`) from the **highest available tier** (free for the quota group of the model). Ties go to the lower position, then the binary label order. Lower tiers act as reserve classes: they only take turns when all accounts in higher tiers are cooling down for that group. The same tier rule applies to every strategy, and the `switchThreshold` layers never move a pick into a lower tier.
- **Whole pool cooling fallback**: when all candidates across all tiers are cooling down, the fallback ("window opens earliest") is evaluated strictly within the **highest present tier** (not across the entire pool); disabled accounts are excluded.
- **Pool-less fallback**: if every pool account is disabled (or the pool is empty), no account is picked and an unpinned session runs like an empty pool: through the cliproxy relay if configured, or in direct mode on the machine's default credential.
- **Backward compatibility**: a pool with no `priority` fields defaults every account to tier 10, preserving pure LRU selection.

#### Model-aware account selection (`accounts-models.json`)

Selecting an account before knowing the model pinned threads to accounts
that could never serve them (`Unknown model ID` at session build), so the
pool keeps a per-account catalog and the model family participates in every
pick (spec §2.3, ADR-0030; ACP transport only).

- **Per-account catalog**: the bridge polls `agy models` inside each account
  home (at most two probe children at a time, each bounded and reaped like a
  session child) and writes `accounts-models.json` next to
  `accounts-state.json`:
  `accounts[label] = { raw, families, unsupported, atMs }`. Records are
  refreshed lazily — when a pick or `model/list` sees an entry older than six
  hours — but a stale record stays valid for selection until a successful
  poll replaces it; a failed or empty poll never erases it and re-polls a
  label at most once every 30 minutes (`agy models` does not respawn on
  every turn). Never polled: disabled accounts (formerly `priority: 0`), parked accounts (any
  `parkedReason`), and accounts cooling down past the record's TTL.
- **Selection rule**: for a specialized family the pick is restricted to
  accounts whose catalog advertises it. Common models take the ordinary
  §2.2 order (priority tier → LRU) — so an expensive senior-tier account
  gets a **lower** `priority` number than the regular ones (for example
  5 against their 10): it then serves a common model only once every
  regular account is cooling, while for its exclusive models it is the
  only candidate and priority does not matter. Accounts with no catalog
  record count as candidates of last resort: they fill in only when no
  known supporter is free, so a cold pool behaves exactly like before
  revision 10.
- **Merged discovery**: `model/list` answers the union of all enabled,
  non-parked catalogs, each raw entry expanded into effort
  variants as before.
- **Honest refusal**: asking for a family no account offers fails the
  `thread/start` with `model <id> is not offered by any pool account` —
  nothing is launched. If a catalog record lies (agy refuses the model at
  session build or mid-turn), that family is stamped into the record's
  `unsupported` map and the turn retries on the next suitable sibling; the
  refused account takes no cooldown.
- **tos-disabled**: a refusal reading `disabled … violation of Terms of
  Service` parks the account permanently (`parkedReason: "tos-disabled"` and
  an effectively infinite cooldown in `accounts-state.json`): like every
  parked account it is never polled, never picked, left out of the merged
  catalog, and only a manual edit brings it back — and a tos parking
  neither counts toward the eligibility breaker nor is held back by it.
  When every account is parked, even a model-less `thread/start` fails
  honestly instead of silently falling back to direct mode.
- **Same-account waits**: when the only suitable carriers are cooling, a
  quota turn waits out the earliest suitable window and may land back on the
  session's own account; `rateLimits` reports the nearest resetsAt among
  accounts that could serve the model.
- **Cold start waits on catalogs**: when no eligible account's catalog names
  the requested family and at least one account still has no usable record
  (absent, or `raw: []` — an empty record means "unknown", e.g. refusal marks
  on a virgin account), `thread/start` waits for the `agy models` probe round
  before picking (at most two probes in parallel, 30 seconds overall; the
  polling exclusions and the 30-minute throttle above still apply). The pick
  then lands straight on the account that actually serves the model instead
  of spraying sessions across guesses.
- **One move per model refusal**: when a turn is refused on the model
  in-flight, the thread moves at most once — and only onto an account whose
  *fresh* catalog names the family. A stale or missing record no longer
  counts as a candidate (those are the guesses that chained the live
  incident). If no fresh catalog offers the model, or the move's session
  refuses the same model again, the refused account's catalog is re-polled
  when the throttle allows and the turn fails honestly with
  `model <id> is not offered by any pool account` (or `rateLimits` blocked
  until the nearest carrier's resetsAt when every carrier is cooling).
- **validation-required**: a Google `VALIDATION_REQUIRED` refusal —
  including agy's `⚠ Verification Required` agent text — parks the account
  permanently (`parkedReason: "validation-required"`, effectively infinite
  cooldown, outside the eligibility breaker, the merged catalog, and every
  poll). The warning text never reaches the user as a model answer; the
  thread moves to a free sibling or fails honestly with
  `account <label> needs Google account verification…`, and only a manual
  edit of `accounts-state.json` (clear `parkedReason` and the cooldown)
  brings the account back.
- **Move journal**: every pool pick, move, and parking writes one line to
  `acp-wrapper.log` next to the pool files —
  `thread <id>: move <from> → <to> (<reason>)` — so a rotation trail can be
  audited without instrumenting agy.
- **Merged-list cache**: `model/list` answers are also cached in
  `acp-models-cache.json` for six hours, so after an upgrade (or after
  parking/unparking accounts) the merged model list may keep its old shape
  until that file's TTL expires — delete `acp-models-cache.json` to refresh
  it immediately.
- **Recorded thread state (`threads-state.json`)**: maps each `threadId` to
  `{ cwd, providerThreadId }` in the plugin data directory. The file is
  instance-local (keeper never syncs it), allowing the wrapper to restore an
  unknown thread's session after a wrapper restart.

The shim always receives its own environment: every request carrying options
(`thread/start|resume`, `turn/start`, `turn/steer`, internal starts) passes
through `rewriteOptions`, ensuring `acpLaunchSpec` contains the environment
configured for the session's account; unknown threads are restored via
`threads-state.json` (spec §12.6). In desktop bb (Electron), the shim starts
with `ELECTRON_RUN_AS_NODE=1` so the executable acts as a Node runtime rather
than an app process (§12.5).

The same rules drive turn-level model changes (`turn/start` with a new
`options.model` rotates off an unfit account), `thread/resume` (an owner
that does not offer the requested model is replaced by a fresh start on a
suitable sibling — the account is never spawned), and maintenance queries,
which always read the session's pinned account.

#### Account not eligible

If Google refuses an account during eligibility checks, behavior depends on the refusal type:
- A refusal requiring manual verification (`VALIDATION_REQUIRED` / `verify your account to continue` / agent text `⚠ Verification Required`) triggers permanent parking (`validation-required`, `cooldownUntilMs` in the far future, no automatic unpark or expiry, manual unpark only — see `validation-required` above).
- An eligibility refusal that carries a verification request or link — `verify your account` (even without `to continue`) or an `accounts.google.com` URL — is treated the same way: it needs the owner in a browser, so the account parks permanently as `validation-required` (`parkedReason` + `ineligibleAtMs` + `lastError`, **no `cooldownUntilMs`** — the parked mark alone removes it from selection), the verification link is journaled for the owner without tokens, and only a manual unpark after browser verification brings the account back. The eligibility breaker is still checked before the mark — a mass refusal must not park the pool for good.
- Any other eligibility refusal — a location refusal (`not currently available in your location`) or a generic `not eligible for Antigravity` / `Eligibility check failed` with no verification request and no verification URL — uses a 2-hour cooldown (`AGY_LOCATION_COOLDOWN_MS`) and is logged with reason `location`.

The failed turn re-runs on a free sibling after about one second. The daily eligibility cooldown is gone: what used to be a 24-hour `AGY_INELIGIBLE_COOLDOWN_MS` park now becomes permanent `validation-required` parking (older 24-hour marks are not migrated — they expire on their own and re-park permanently on the next refusal). Refusals without a verification request never take the old 24-hour cooldown either — they cool for 2 hours and still count toward the ineligible breaker.

| Environment variable | Default | Behaviour |
| --- | ---: | --- |
| `AGY_INELIGIBLE_COOLDOWN_MS` | `86400000` (24 hours) | Cooldown for `auth-dead` parking only — eligibility refusals no longer use it; `0` shortens the mark's lifetime to zero but does not cancel `auth-dead` parking. |
| `AGY_LOCATION_COOLDOWN_MS` | `7200000` (2 hours) | Cooldown for any eligibility refusal without a verification request/link (location or generic); `0` disables parking and rotation for this kind only. |
| `AGY_INELIGIBLE_BREAKER_WINDOW_MS` | `600000` (10 minutes) | Positive time window for counting distinct accounts parked after either kind of eligibility refusal. |
| `AGY_INELIGIBLE_BREAKER_MAX` | `3` | Positive integer threshold: after this many distinct accounts were parked within the window, the next refusal fails without parking or rotation. |

All four variables are read for each failure. Eligibility retries do not spend the quota retry budget or wait for a quota window. The breaker reads each account's `ineligibleAtMs` from `accounts-state.json`, so the count survives bridge restarts; repeated parking of one label counts as one account. Marks with a `parkedReason` of `tos-disabled`/`validation-required` never count — like every permanent parking they sit outside the breaker. Events outside the window do not count. An open breaker logs `ineligible breaker open: N accounts parked in the last Xm — suspect egress/network, not parking <label>` and preserves the original diagnostic in the thread.

If the old account already had a conversation, the retry uses a fresh conversation with a compact handoff and announces `session/replaced` with `contextLost: true`. Before the first `init`, the retry keeps the original prompt. If no sibling is free, the account is still parked and the log says `parked for …h; no free sibling, failing` (a verification refusal logs `parked permanently (validation-required; manual unpark required)` instead). When the pool is disabled/unavailable, a cooldown is disabled, or the breaker is open, the session fails with the original diagnostic, including any verification URL.

Close handling uses only the current child generation's stderr. Only the eligibility diagnostic block is stored as the account's `lastError`; earlier 429 messages and later shutdown chatter are excluded. A SOCKS/network failure during the check and a tool error containing `verify your account` do not trigger eligibility parking or rotation.

#### Account lost Google sign-in (auth-dead)

When agy answers `auth_required` / `Authentication required` (its own log adds
`Silent sign-in failed`, `not logged into Antigravity`, or
`error getting token source`), the account's OAuth session is dead — not
quota, not eligibility, not a tool error. The bridge parks it through the same
mechanism as an eligibility refusal (long cooldown + `ineligibleAtMs`, shared
breaker) and additionally stamps `parkedReason: "auth-dead"` in
`accounts-state.json`. The interrupted turn is replayed on a free sibling with
`session/replaced` (`contextLost: true`) and the reason
`the session's account lost its Google sign-in (auth_required)`; `turn/start`
and `thread/resume` pinned to a parked account take the same path. If no
sibling is free the thread fails honestly — `every pool account lost its
Google sign-in; re-authenticate one and retry` — instead of spamming
rotations. Quota fields and `rateLimits` are untouched.

> [!TIP] Restore a logged-out account
> Re-login the account (`HOME=accounts/<label> agy` login flow). The unpark
> edit differs by side. **On the owner instance**: in
> `bridge-data/accounts-state.json` set the account's `cooldownUntilMs` to
> `0` **and** `lastUsedMs` to the current time — or just run one turn, its
> `markAccountUse` lifts every satellite's `accounts-overlay.json` shadow
> via the next sync. **On a satellite**: remove the label's record from
> `bridge-data/accounts-overlay.json` (or delete the file) — editing the
> shared file there is useless, the keeper restores the owner's version
> within ~30 s. Alternatively remove the label from `accounts-parked/`
> bookkeeping the same way as any parked account.

> [!TIP] Restore a verified account
> For verification failures, open the verification link from `bridge.log` (or `acp-wrapper.log`) in your browser and verify the account. Since `validation-required` is permanent parking without auto-expiration, unpark by hand after verification: clear `parkedReason` and set `cooldownUntilMs` to `0` (and `lastUsedMs` to the current time on the owner instance, or remove the label's record from `bridge-data/accounts-overlay.json` on a satellite). When present, the verification URL is also logged on its own line. Verification-request refusals parked before this change on the daily cooldown expire on their own — manual unpark is optional there; on the next refusal they park permanently like any verification request.

#### Native agy subagents are disabled

Every subagent must be a bb thread, so agy's own invisible agents are turned
off — by the central provider setting, same as codex/claude-code:
`bb plugin config provider-agy set subagentsDisabled false` re-enables them
(default **on**, i.e. native subagents are disabled; the server derives it
into `options.providerOptions.providerSubagentsEnabled` on every
thread/start and resume). Resolution order: `AGY_DISABLE_SUBAGENTS` env
override (`0` allows, anything else forbids) > the derived provider option >
default disabled. Two enforcement layers: the wrapper passes the decision to
the shim as `AGY_DISABLE_SUBAGENTS` and the shim injects
`disableBuiltInTools` (`invoke_subagent`, `manage_subagents`,
`define_subagent`, `browser_subagent`, `native_swarm`, `manage_swarm`,
`boost`) into every `session/new` and `session/load`; the wrapper also
additively merges `antigravityConfig.subagentsConfig.enabled=<resolved>`
(plus the snake_case twin) and `boostCommandDisabled` into the account
home's `.gemini/settings.json` on each launch — so a re-enable actually
takes effect.

#### Native agy memory is disabled

The same class of hidden state: agy's own memory tools persist notes about
the work inside the account home, invisible to bb. The central setting
`memoryEnabled` (default **off**;
`bb plugin config provider-agy set memoryEnabled true` re-enables it) is
derived as `options.providerOptions.providerMemoryEnabled` — same contract
as codex/claude-code. Resolution order: `AGY_DISABLE_MEMORY` env override
(`0` allows) > the derived option > default disabled. Two enforcement
layers, same as subagents: the shim adds `memory`, `retrieve_memory`,
`disable_memory` (plus a few speculative names — agy filters unknowns) to
`disableBuiltInTools` on `session/new`/`session/load`, and the wrapper
stamps `antigravityConfig.memoryConfig.enabled=<resolved>` (plus the
snake_case twin) into the account's `.gemini/settings.json` on each launch.

Accounts come in through `scripts/import-accounts.mjs` (from the opencode
antigravity plugin's accounts file, a CLIProxyAPI auth dir, or a single
token file) or by logging in directly into a home:
`HOME=accounts/<label> agy`. New accounts are picked up on the next spawn.

**Adding an account — the recommended way.** Sign in with the native CLI
into the account's own home, nothing else touches the credential:

1. `mkdir -p accounts/<label>` and run `HOME=accounts/<label> agy` from
   inside it (an interactive terminal; there is no `login` subcommand and
   `--gemini-dir` belongs to `agy acp` only). Pick *Google OAuth*, open the
   link, paste the code back. Quit `agy` right after the sign-in screen —
   do not send a prompt from there.
2. Google often asks a freshly signed-in account to confirm it is you. The
   pool sees that as `403 VALIDATION_REQUIRED` and parks the account
   (`validation-required`, see above). Prefer to clear it up front: sign in
   to the same Google account in a browser and pass the check before the
   account takes traffic. After a check, unpark by hand: delete
   `parkedReason` (and the far-future `cooldownUntilMs`) from its entry in
   `accounts-state.json`.
3. A higher plan (more models, scarcer quota) gets a tier **below** the
   default 10 — e.g. `bb provider-agy-pool account tier <label> 5` — so shared models stay on the regular
   accounts and only its own models (Argon, Carbon, …) go to it. Its
   catalog is picked up by the next `agy models` probe; until then the
   merged model list may still be the old cached one (see the
   `acp-models-cache.json` note above).

Importing tokens from third-party tools (`scripts/import-accounts.mjs`)
keeps working, but a native sign-in is the safer path: the credential is
then only ever used by Google's own binary.

#### Account pool v2: position, enable, strategies, threshold, CLI and settings

The pool keeps its tiers (above) and adds an explicit position, an enable
switch, selectable strategies, a proactive `switchThreshold` and a CLI plus a
settings section. The normative text is
[the account pool spec](../../docs/specs/provider-agy-account-pool.md); this is
the operator view.

**What changes on upgrade.**

- **Selection stays the same.** The default strategy is `lru`: the highest
  free tier, inside it the account used least recently. Existing pools pick
  the same accounts as before.
- **The v1 → v2 migration is automatic** and happens on the owner machine on
  the first change of the pool settings — the `bb provider-agy-pool` CLI, the
  `agy-pool.v1.*` RPC or the settings section (enable, disable, move, tier,
  reorder, config set, unpark, clear-cooldown). Until then
  `accounts-state.json` stays in the previous format: bridge saves after a
  turn and the account scripts keep writing v1, readers migrate it in memory,
  and rolling back to the previous version needs no copy. Legacy shared
  `conversations` stay in the shared copy across the transition. Nothing has
  to be run.
- **Tiers are kept** as they are; a missing or invalid value means `10`.
  `priority: 0` becomes `enabled: false` with tier `10` (see above).
- **A position `1..N` appears.** The initial order repeats the old queue:
  tier descending, then least recently used, then label. Under `lru` the
  position only affects display and full ties.
- Install bindings, conversation pins, per-group cooldowns, parking and use
  stamps are kept. Strategy and threshold get their defaults (`lru`, `0.98`).
- **Rollback**: before the first settings change the file is still v1, so the
  previous version runs on it as is. After it, an older plugin cannot write v2
  and drops the new fields: keep a copy of the v1 `accounts-state.json` taken
  before the first settings change; to roll back, stop the writers and restore
  the copy.
- A **satellite** (`pool-satellite`) receives v2 from the owner through the
  keeper sync and never migrates on its own.

**Tier, position, enable.**

- **Tier** (`priority`, integer `≥ 1`, higher first): lower tiers are reserve
  and get a new thread only when every account of a higher tier is cooling
  for the model's quota group. The rule is the same for every strategy.
- **Position** `1..N` (`1` is first): the order for `stay`, `first`,
  `expiring-first`, the row order and the final tie-break. Tier and position
  are independent: moving never changes a tier, changing a tier never moves.
- **Enable** is independent of both: a disabled account keeps its position
  and tier and comes back to the same place.
- **Quota groups**: selection runs separately for `gemini` (Gemini and other
  native models) and `3p` (Claude and GPT). An exhausted Claude quota does not
  keep the same account from serving Gemini.

**Strategies** work inside the selected tier:

| strategy | picks | good for |
| --- | --- | --- |
| `lru` (default) | the account used least recently (account-wide stamp); with `/usage` data, accounts below the threshold first | the pre-v2 behaviour, even rotation |
| `stay` | keeps the group's current account while it is free and in the best quota layer, else the next by position (wrapping) | warm prompt cache, spending accounts one by one |
| `first` | always the first free account by position | an explicit preference queue inside a tier |
| `spread` | fewest turns of the group in the last 60 minutes, then most remaining quota per hour to reset, then least recent use of the group | spreading quota by actual load |
| `expiring-first` | the account whose longest window resets soonest | not losing weekly leftovers before a reset |

**`switchThreshold`.** The bridge lazily (only when it picks an account, at
most once every 15 minutes per account) runs `agy --output-format json -p
/usage` and keeps the 5h/7d window percentages per group in
`accounts-usage.json`. When a new thread is routed, the accounts of the
highest free tier are layered: below the threshold → unknown → at or above
it. An account above the threshold yields a new thread to a same-tier
sibling with headroom before any 429. If every free account of the tier is
above the threshold, they keep working and the lower tier stays reserve. The
threshold is a fraction `0..1` (default `0.98`); `1` triggers only at 100 %
and explicit exhaustion. `AGY_QUOTA_PROBE=0` stops all `/usage` polling, and
selection becomes plain LRU by tier. Cooldowns after a 429 stay hard limits
and are shortened by `/usage` only when every held window is confirmed.

**CLI** — `bb provider-agy-pool` (the built-in Account Pooler owns `bb pool`):

```sh
bb provider-agy-pool status [--host <id>] [--json]
bb provider-agy-pool account list [--host <id>] [--json]
bb provider-agy-pool account enable <label>
bb provider-agy-pool account disable <label>
bb provider-agy-pool account move <label> <position>
bb provider-agy-pool account tier <label> <tier>
bb provider-agy-pool account reorder <label1> <label2> ...
bb provider-agy-pool account unpark <label>
bb provider-agy-pool account clear-cooldown <label> [--group gemini|3p|all]
bb provider-agy-pool refresh [label]
bb provider-agy-pool config [get]
bb provider-agy-pool config set <accountSelection|switchThreshold> <value>
```

- `--host <id>` is needed when several machines are connected; `--json`
  prints one `Result<T>` object (`{ok: true, value}` or `{ok: false, error}`).
- `move` and `reorder` change positions only, `tier` changes the tier only.
  Tier `0` is rejected: use `disable`.
- `reorder` takes the full permutation of the visible accounts, disabled
  ones included. Pass a label that starts with `-` after `--`.
- `refresh` polls `/usage` for one or all labels, waits up to 25 seconds and
  prints progress; the job keeps running after the command exits.
- Exit codes: `0` success, `1` runtime error or a `refresh` without any useful
  update, `2` invalid arguments.
- `status` shows the machine role, strategy, threshold, accounts by position
  with their tiers, and the last quota windows.

Typical recipes: make an expensive account a reserve —
`account tier <label> 5` while the others stay at `10`; put an account first in
the queue — `account move <label> 1` with strategy `first` or `stay`;
temporarily switch an account off — `account disable <label>`; return to the
pre-v2 behaviour — `config set accountSelection lru`.

**Settings section** — Settings → **Antigravity Account Pool**
(`agy-account-pool`): machine selector, strategy, threshold with Save and
`Refresh usage` on top; each row has the label, an Enabled switch, the
position with ↑/↓, a tier field with Save, statuses (Disabled, Parked,
Unavailable, Active, `Cooling (Gemini)` and `Cooling (Claude)` with the
deadline), both groups' quota windows and `Refresh`, `Clear cooldown`,
`Unpark`. The section re-reads the cached status every 15 seconds, so CLI
edits show up without a reload; on a concurrent edit (`STALE_REVISION`) it
shows the current value and lets you retry.

**Owner and satellite.** Position, tier, enable, strategy, threshold,
`unpark` and `clear-cooldown` change only on the pool owner; on a
`pool-satellite` they answer `READ_ONLY`. A satellite shows the owner's
positions and tiers (accounts without a local HOME are marked Unavailable)
and can refresh its locally available accounts. An account that exists only
on the satellite keeps working there as before: it takes part in selection
with the default tier and is listed after the owner's accounts, marked
`local only` in the CLI and `Local only` in the settings section. The same
applies to an account whose directory is left only on the satellite while
the owner dropped it (an archived record): its enable switch and tier come
from the shared file. To manage such an account (tier, position, enable),
add it on the owner with `add-account` or `import-accounts`; on the
satellite these commands answer `READ_ONLY` with that hint.

**Runtime requirement.** Pool writes are serialized by a SQLite lock
(`accounts-state.lock.sqlite` in `bridge-data`, built-in `node:sqlite`). The
bridge runtime, the ACP shim and `scripts/*.mjs` need a Node with
`node:sqlite` available without a flag — `engines.node` is `>=22.13.0`.
Without it pool operations fail; there is no unlocked fallback. `bridge-data`
must be on a local filesystem with working locks.

**Adding an account** works as before — `scripts/add-account.mjs --label
<label> [--install <name>]` or `scripts/import-accounts.mjs`. A new account is
enabled, gets tier `10` and the last position; then `account move` or
`account tier` place it. The scripts write under the same lock, so they can
run while the bridge is up.

**External readers** of `accounts-state.json` (quota indicators of other
plugins) still see the `accounts` object by label and the numeric
`cooldownUntilMs`, `lastUsedMs` and `priority` (the tier). Until the first
change of the pool settings the file stays in the old format, `priority: 0`
included. From that change on `priority: 0` no longer appears — disabling
lives in `enabled`, which such readers ignore, so their queue is
informational and may list disabled accounts.

#### Parallel installs: several agy binaries, one pool

A pool can run more than one agy binary — separate installs in separate
directories, so process load, self-updates and local CLI state do not
share a single binary (spec `docs/specs/provider-agy-installs.md`,
ADR-0033). The pool's own logic does not change: the same priority/LRU
order picks the account, and the install only decides **which binary
runs it**. Every account is bound to exactly one install, and its
sessions, `agy models` probes and usage polls always spawn THAT
install's binary — never a substitute.

Two files carry the feature:

- `<dataDir>/agy-installs.json` — the installs registry. It is
  **instance-local**: binary paths differ per host, so the keeper never
  syncs it, and every machine of the pool (satellites included) gets its
  own registry with the same install names — on a satellite both names
  may point at the same binary.

  ```json
  {
    "installs": {
      "main":      { "bin": "<install-dir>/bin/agy" },
      "secondary": { "bin": "<alt-install-dir>/bin/agy",
                     "env": { "XDG_CACHE_HOME": "<cache-dir>/agy-alt" } }
    },
    "default": "main"
  }
  ```

  Install names match `^[a-z0-9-]{1,32}$`; `default` names the main
  install. An optional `env` adds variables to that install's child
  processes as the layer UNDER the plugin's own keys — `HOME`,
  `ELECTRON_RUN_AS_NODE`, `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, the
  proxy vars and the whole `AGY_*` prefix are managed by the plugin and
  forbidden there; a single forbidden key makes the whole registry
  invalid. The file is re-read on every mtime change, so edits apply
  without a plugin reload. A registry that does not parse, fails the
  schema or names a `default` absent from `installs` is a **loud error**:
  no account is pickable and `thread/start`, `direct` and `relay` fail
  with the cause — there is no silent fallback. With no registry at all
  the plugin behaves exactly as before: one implicit binary resolved by
  `AGY_PATH` → `~/.local/bin/agy` → `PATH`.

- `accounts[label].install` in `accounts-state.json` — the binding.
  Shared-owned like `priority`: written on the owner instance only,
  synced to satellites, and never copied into `accounts-overlay.json`.
  Absent means the `default` install. An account bound to a name the
  local registry does not declare (or whose binary is missing or not
  executable — checked on every pick, so a reappearing binary returns
  the account to service) is **locally unavailable**: skipped by
  `pickAccount`, by the model probes and by the merged `model/list`,
  logged to `acp-wrapper.log` at most once per 5 minutes — and never run
  on another install's binary.

Operator commands (run them **on the owner instance** — each refuses
when `<dataDir>/pool-satellite` exists, the marker an operator creates
on every satellite, because a satellite's writes to the shared file are
wiped by the keeper sync within ~30 s and the account would silently
land back on the main install):

```bash
node scripts/add-account.mjs --label <label>                        # main install
node scripts/add-account.mjs --label <label> --install secondary    # a named install
node scripts/import-accounts.mjs --cliproxy [dir] --install secondary
node scripts/import-accounts.mjs --rebind --label <label> --install secondary
```

`add-account.mjs` is the scripted form of "Adding an account" above and
the recommended way once a registry exists: it stages the home OUTSIDE
`accounts/` (`<dataDir>/.add-account-<label>`), runs the native `agy`
sign-in there with the bound install's binary, writes `install`
atomically while the pool still cannot see the account, and only then
renames the home into `accounts/` — so the pool never sees an account
whose binding is not yet on disk. It re-verifies the field from disk
after the rename and rewrites it up to three times against a concurrent
`saveLedger` before rolling the account back out. Without `--install`
(and without a registry) it is exactly the manual flow, just atomic;
`--bin` overrides the resolved binary and `--data-dir` the plugin data
dir.

`import-accounts.mjs --install` binds imported accounts the same way,
and `--rebind --label <l> --install <n>` flips an existing account to
another install atomically (temp + rename); naming `default` or the
default install's own name clears the field. Rebinding affects the next
launch only — a running session keeps the binary it was started with. A
quota or auth rotation can still land a thread on a different install;
the pool pick/move log lines just gain an `install=<name>` suffix in
`acp-wrapper.log`, and the registry itself is announced at startup as
`installs registry loaded: …` there and in `bridge.log`.

Mode precedence, each level falling back to the next: **pool** (non-empty;
`AGY_ACCOUNTS=0` skips) → **cliproxy relay** (below; `AGY_CLIPROXY=0`
skips) → the real HOME, exactly as before the pool existed. Old
conversations from before the pool still resume: `thread/resume` looks the
account up in the ledger and falls back when unknown.

`node harness-pool.mjs` proves the whole ride without a network: three
accounts that each refuse their first request, the rotation across homes
with the proxy following its account, cooldowns in the ledger, and a sticky
second turn that reuses the live child.

### Running through the agent-proxy core (many accounts, many IPs)

Direct mode ties every turn to the ONE credential in the machine's
`~/.gemini/antigravity-cli/`. When an [agent-proxy](https://github.com/smsunarto/bb-plugins)
core (CLIProxyAPI) is installed, the bridge instead runs agy in its Gemini-API
mode pointed at the local core, and the core owns everything multi-account:

- **token storage** — the antigravity OAuth credentials live in the core's
  `auth/` directory; adding accounts is the core's `-antigravity-login` flow
  (or dropping credential JSONs there), not another `agy` login;
- **rotation and quota** — the core picks the credential per request
  (`routing.strategy`), cools a credential that hit its quota and moves on,
  and answers from the next account; a 429 from one account no longer ends
  a turn;
- **different IPs** — each credential JSON takes a `"proxy_url"` field
  (`"proxy_url": "socks5://user:pass@host:port"`), and that account's traffic
  egresses through it.

Detection is automatic: the bridge reads the core's local API key from the
agent-proxy plugin's managed config (`~/.bb/plugins/agent-proxy/core/config.yaml`,
first `api-keys:` entry), defaults the endpoint to `http://127.0.0.1:8317`,
and lays `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL` over every child it
spawns, with `HOME` moved to the plugin data dir's `cliproxy-home/` — a home
that carries only the settings file flipping agy into Gemini-API mode. The
env is re-resolved per spawn, so adding the key or killing the switch applies
to new children without a reload. Overrides: `AGY_CLIPROXY_URL`,
`AGY_CLIPROXY_API_KEY`, and `AGY_CLIPROXY=0` for direct mode.

One config line makes the model names line up — agy speaks bare ids and
`-preview` utility names, the core registers the ids its credentials actually
serve. In the core's `config.yaml`:

```yaml
oauth-model-alias:
  antigravity:
    - name: gemini-3.6-flash-high
      alias: gemini-3.6-flash
    - name: gemini-3.8-flash-high
      alias: gemini-3.8-flash
    - name: gemini-3.7-flash-high
      alias: gemini-3.7-flash
    - name: gemini-3.1-flash-lite
      alias: gemini-3.1-flash-lite-preview
    - name: gemini-3.1-pro-low
      alias: gemini-3.1-pro-preview
```

Migration note: a conversation created in direct mode lives under the old
HOME and will not resume inside the relay home — threads from before the
switch should start fresh (the same is true in reverse when turning the
relay off). The quota auto-retry above still applies in relay mode when an
error carries a parseable reset; most quota handling, though, happens inside
the core before agy ever sees a failure.

`node harness-relay.mjs` proves the wiring with no network: the relay env
reaches the child, the relay home's settings flip agy's provider, and
`AGY_CLIPROXY=0` leaves the child env exactly as it was.


### Google server errors are retried by bb (`internal` + 5xx)

A Google-side failure in agy's own framing — `API error (attempt N): INTERNAL
(code 500): …`, `UNAVAILABLE (code 503)`, 502, 504, also inside agy's
`AGY_ERROR` JSON — reaches bb as `errorInfo { category: "internal",
httpStatusCode: 50x }`. That is what bb's builtin `provider-retry` re-runs by
itself (about 1 minute, doubling, at most 4 attempts; see
`bb provider-retry status|explain <thread>`), so a thread no longer stands
still until someone types after a transient 500. agy's own
`"retryable": false` is deliberately overridden: these 500s are one-off.

Not tagged, on purpose: a tool step's error (a command's `504 Gateway
Timeout` re-run as a whole turn would repeat its commands), bare phrases
such as `deadline exceeded` without agy's framing, and 5xx texts that also
name eligibility, auth or billing (those stay unclassified/`unauthorized`/
`billing`) or `overloaded` (stays `overloaded`, retried faster).
## The icon

`icon` on the declaration takes the same two shapes as `bb.branding.icon`: a
named host glyph (`"Zap"`) or a plugin-relative `.svg` path. **A glyph name
carries no bytes, so it produces no `logoUrl` at all** — which is why `agy`
first appeared in the picker as a letter tile. A path becomes
`/api/v1/system/providers/agy/logo`, drawn through `<img>`.

Both routes are wired, because bb resolves a provider icon in this order:
a plugin-registered `app.slots.experimental_providerIcon` component, then its
vendored brand maps, then the server `logoUrl`. So `app.tsx` renders the mark
inline (crisp, no fetch) and `icons/agy.svg` stays as the fallback for when the
frontend has not booted, is disabled, or fails. The registered component must
declare intrinsic size (`width`/`height` on the `<svg>`): the host wraps the
icon in a `min-w/h-max` container, and a dimensionless SVG reports 300×150,
blowing the slot out of its row. Intrinsic 14px keeps the mark compact in
14px slots while `size-full` still stretches it wherever the slot is bigger. The palette is explicit rather
than `currentColor`: an `<img>` SVG is a separate document where `currentColor`
is black, and a four-colour mark has no single tint to inherit anyway.

The mark is original artwork — a double chevron for the upward pull the name
claims, in four mid-tone hues that carry on both themes.

## Verification

`node harness.mjs [model]` drives the **built** `dist/host.js` in-process and
checks the public protocol-v2/thread-delta rules plus the agy-specific ones:

```
rpc/unknown-method, rpc/invalid-params, rpc/non-json-ignored,
rpc/response-not-request, handshake/initialize, model/list,
session/start-identity, ordering/identity-precedes-deltas, session/reset-first, turn/lifecycle,
item/opens-before-delta, stream/deltas-arrive, item/settles-with-text,
usage/reported, deltas/schema-valid, steer/queued-while-active,
steer/runs-after-the-turn-it-steered, steer/stale-turn-refused,
stop/release-not-interrupted, session/resume
```

Pass a model agy currently lists (`agy models`); the argument is not optional
in practice, because agy retires model ids between releases.

20/20 pass on agy 1.1.23 with `gemini-3.7-flash-low`. The two steer rules that
need a live turn report **skip** rather than fail if agy settles the steered
turn before the steer goes out — a real CLI cannot be made slow on demand, and
`harness-steer.mjs` proves the same rules deterministically.

`node harness-fake.mjs` replays the dialect from
`fake-agy.mjs` — **no account, no network, no quota** — with four streamed
chunks per turn, so a real one-token answer cannot hide a bridge that forwards
only the last piece. 9/9 pass: every chunk forwarded as its own
`item/agentMessage/delta`, one item per turn, the item settling with the full
text, two turns down one session with distinct turn ids, usage where
`total` is cumulative and `last` is the turn's own slice, and the context
meter: a Gemini-model thread carries an estimated 1M `modelContextWindow`
with a `contextWindow` snapshot (`used` = the turn's own slice, which is the
honest window occupancy since agy re-sends the full history as input every
turn — never the lifetime cumulative total), while an
unknown model reports usage with a null window rather than an invented one.

`node harness-rebuild.mjs` proves the rebuild path, which needs a child that
dies on cue: a prompt containing `[[die]]` makes `fake-agy.mjs` answer in full
and then exit, the way a crashed or timed-out agy leaves a live conversation
behind. 12/12 pass — the crash settles nothing it should not, the next turn
announces `session/replaced` before the spawn, the replacement re-announces
`thread/identity` and `session.reset`, every delta of the rebuilt turn lands
after that reset, the same conversation gets the turn's text, and usage is
counted from the new child's own zero.

`node harness-steer.mjs` proves the steer path with the same fake, and it is
the one suite that can: a prompt containing `[[hold]]` makes `fake-agy.mjs`
stream its first chunk and then stop until the harness releases it, so the two
steers it sends are provably aimed at a turn that is still running. 13/13
pass — both steers accepted (never `NO_ACTIVE_TURN`), neither announced nor
written to agy's stdin while the held turn owns it, then three turns settling
in order with each `input.accepted` naming its own turn, and a steer for the
settled turn refused with the typed `staleTurn` hint.

End to end in bb itself:

```
bb thread spawn --project <id> --provider agy --model gemini-3.8-flash-low \
  --permission-mode full --prompt "count from 1 to 20, one number per line"
bb thread output <thread>
```

## Not done yet

- **Tool approvals.** Needs a back channel agy's stream-json does not have; until
  then only `permissionModes: ["full"]`.
- **Tool-call rows.** Done for what agy sends: `tool` steps stream live as
  named `tool` items with `ACTIVE`/settle progress, error and `durationMs`.
  What is still missing is on agy's side — no args and no call output travel
  in `step_update`, so those fields stay absent rather than invented.
- **Mid-turn injection.** `turn/steer` is honoured as `steerMode: "queue"` —
  accepted while a turn is live and run as the next turn (see below) — but agy
  has no channel for reaching the model *inside* a running turn, so the steer
  cannot change what the current turn does. That needs agy support.
- **Fork, archive, rename** are declared off. Manual compaction is on: bb's
  `/compact` reaches agy verbatim and agy runs it as its own compaction (the
  model summarizes the conversation; agy logs `expanded slash command
  "compact"`). A failed `/compact` is never tagged for bb's provider-retry —
  its re-run would be "Please continue.", a normal agent turn, not another
  compaction — including when it is the turn that respawns an idle-released
  child and dies before `init`. When an account rotation re-runs it, it is
  re-sent as `/compact`, never wrapped in a work handoff.

- **Reasoning levels** are folded into agy's `low|medium|high`, and because
  every model id already names one, the picker's level is effectively ignored
  when a model is selected.

## When agy cannot compact: the compaction fallback

Google sometimes refuses the compaction request for one large conversation
(500/503) night after night, until the thread happens to move to another
conversation. The bridge then compacts by hand:

1. `/compact` fails (an ERROR result, agy exiting without a result, or a
   stall kill). The turn shows the failure. A `/compact` refused for billing
   or auth is not this case and just stays failed; quota and eligibility
   refusals ride the ordinary account rotation.
2. **Summary.** A second later the bridge restarts agy on the SAME
   conversation (`session/replaced`, context kept) and sends one turn,
   `[compaction-fallback] …`, asking the agent to write its own summary —
   goal, standing instructions and their files, what is done (paths,
   branches, commits, PR numbers), decisions, next steps — without tools.
   Ordinary turns on that conversation still work; only compaction fails.
3. **Seed.** It then opens a FRESH conversation (`session/replaced`,
   `contextLost: true`) whose first turn is `[compaction-handoff] …` + that
   summary; the agent replies "OK". Turns queued meanwhile run after it, on
   the new conversation.
4. If the summary turn fails or is empty — or hits quota and has to move to
   another account, where there is nothing to summarize — the seed carries
   the bridge's memo instead (the last streamed assistant text and
   `git diff --stat`) and tells the agent to restore its context in that
   same turn by reading this bb thread's own history (`timeout 60 bb thread
   messages <thread> --limit 30`, newest first, at most `--limit 100`, never
   `--all` — megabytes on a long thread would refill the fresh conversation),
   then its instruction files. That turn is read-only: no git, ssh, deploys,
   network actions, file changes or messages to other threads, and the
   history is reference, not a to-do list. The thread id is written into the
   prompt; `bb` is on the bridge's PATH (and the thread's env normally
   carries `BB_CLI`). The summary seed asks for "OK" only and names the same
   command for later, when a detail the summary left out is needed.
5. A seed that fails is tried once more on a fresh conversation (a quota
   retry of a seed, even on the same account, always opens a fresh one); if
   that fails too, the thread goes BACK to its previous, uncompacted
   conversation on the account that owns it, so queued turns never land in
   an empty one. If that owner is itself still in quota cooldown, the first
   queued turn rides the ordinary account rotation from there (a fresh
   conversation with the usual work handoff) — never an empty one, but not
   the full old history either.

No step is tagged for bb's provider-retry (`internal`, `overloaded`,
`stream-disconnected` are dropped while a compaction step is in flight), and
an account rotation re-sends each step verbatim with its mark.
`AGY_COMPACT_FALLBACK=0` turns it off (the failed compaction just stays
failed, as before).

## `write_to_file` and `ArtifactMetadata` (agy 1.1.19)

`write_to_file` is two tools behind one name. Called with
`TargetFile`/`CodeContent` it writes into the workspace. The moment the model
*also* emits an `ArtifactMetadata` field, agy validates `TargetFile` against the
conversation's artifact directory and the turn dies before the tool runs:

```
declaring permissions: cortex tool write_to_file: convert tool call for
permissions: model output error: invalid tool call error (invalid_args)
<project path> is not a valid artifact path; artifacts must be in
~/.gemini/antigravity-cli/brain/<conversation>/
```

What it is **not** about, all four ruled out by measurement:

* `--add-dir` — the refused turn was spawned with `--add-dir` on the project
  root (pid 463863: `--add-dir <workspace>`) and the target was
  `<workspace>/bb-addons/.../QuickFavoritesAction.tsx`, inside it;
* the process cwd — it was the project root too (`/proc/463863/cwd`);
* worktrees — the thread ran in `Working locally`, not in a worktree;
* the file being new — the refused call had `Overwrite: true` on a file that
  existed, and a fresh conversation creates
  `deep/nested/src/Foo.tsx` happily.

The refused args and a successful one differ by exactly one field
(conversation 693cd8c3 step 109 versus 14cd35c2 step 3):

```
refused:  {"ArtifactMetadata":{…}, "CodeContent":…, "Overwrite":true, "TargetFile":"<workspace>/…/QuickFavoritesAction.tsx", …}
accepted: {                        "CodeContent":…, "Overwrite":true, "TargetFile":"<workspace2>/deep/nested/src/Foo.tsx",   …}
```

`--mode accept-edits` does not help; seven of the conversations on this host
have hit it, always on `.tsx` files. The model does not learn from the refusal:
One production thread produced the identical refusal on three consecutive user turns.

Twice measured, the refused call was a **duplicate**: the model wrote the file
correctly and then emitted the artifact-shaped call that killed the turn, so the
work was already on disk. That is what the bridge leans on:

1. one re-drive per refused turn, telling the model to look at the named file
   and to say so if it is already right (`writeRetryNudge`);
2. a turn that streamed an answer settles as **completed** — agy is reporting
   one rejected tool call as the turn's status, and failing it would kill a live
   thread over finished work;
3. a turn that answered nothing still fails, with the cause spelled out;
4. every later turn of that session carries a one-line rule against
   `ArtifactMetadata` (`WRITE_GUARDRAIL`).

`node harness-artifact.mjs` drives all three shapes against a fake agy, for free.
An existing thread keeps the bridge build its own worker process was started
with, so the fix reaches a running thread only after that session restarts.

`node harness-errors.mjs` proves the error paths with no account and no quota —
47/47: a failed tool step inside a turn that then completes reaches the thread
exactly once per turn with its `rate-limit` category, and the same steps stream
live as named `tool` items with `ACTIVE`/settle progress and `durationMs`, the ⚠ banner on stderr
reaches the thread while a `warning:` line beside it does not, a turn-less
`ERROR` result — with either an explicit or a missing `status` — fails the
session with the message named, the quota-residue replay settles answering
turns completed on the reply that streamed while a no-reply turn with a fresh
countdown still fails and surfaces, and a genuine immediate reject whose child
then exits 1 surfaces only the parsed quota text — the raw `agy exited`
banner is suppressed because the ERROR result already explained the exit. It
ends with the native rate-limit shape: the reject's `provider.error` carries
`errorInfo` `httpStatusCode 429`, a `provider/rateLimits/updated` snapshot
opens `blocked` with `resetsAtMs` set from the `Resets in 8m11s.` countdown,
and a follow-up turn on a rebuilt child clears it to `allowed`. Finally the
two stall shapes: a turn whose child goes permanently silent **after one live
tool item** survives the model budget while the tool stays open, then is
failed by the tool budget — `agy stalled: no output for … in flight` — with
the next turn rebuilding the same conversation; and a turn the child never
answers at all (**no tool**) is failed by the model budget on its own.

### Stall kill (`AGY_STALL_KILL_MS` / `AGY_TOOL_STALL_MS`)

The idle sweep releases quiet children **between** turns; the stall sweep
covers silence **during** one — under two budgets, because agy never streams
tool output: a tool step opens and the child says nothing until it settles,
so a working quiet tool and a blocked one (a password prompt under
`systemctl`, a lock nobody will ever release) wear the same face.

- **Model tier** — no tool in flight: the model itself stopped answering.
  `AGY_STALL_KILL_MS`, default `900000` (15 minutes); `0` disables.
- **Tool tier** — a tool call open in some turn. `AGY_TOOL_STALL_MS`,
  default `7200000` (2 hours); `0` disables. Mid-work kills are what the
  split exists to prevent: the model's budget must never end a long quiet
  tool.

Past the budget the bridge fails the turn with `agy stalled: no output for …`
naming which case fired, and kills the child — the conversation stays on disk
and the next turn rebuilds it. With both budgets off, `--print-timeout 24h`
remains the absolute backstop.

The stall clock starts when a turn is handed to agy (or at agy's last output
during that turn), never at output from before the turn: a child kept alive
between turns (`AGY_IDLE_KILL_MS`, 30 min) used to be killed the moment a new
turn arrived after a 15–30 min pause.

After a model-tier kill (nothing streamed, no tool open) of the only turn in
flight, one bb already holds as accepted input, the thread error carries
`errorInfo { category: "stream-disconnected" }`: bb's builtin
`provider-retry` then continues it by itself ("Please continue." on the same
conversation; first retry after about 1-2 minutes, then doubling, up to 4
retries after the original attempt) instead of the thread standing still
until someone types. Deliberately not tagged: a tool-tier kill (a re-run would
repeat the commands; a blocked tool would block again), a kill with turns or
steers queued behind the frozen one (the re-run would drop that text), and the
thread's first turn (bb would re-send the whole task into a conversation whose
steps may already have run).
