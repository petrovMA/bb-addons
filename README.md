# bb-addons

Independently usable plugins and themes for [bb](https://getbb.app).

Install any of them straight from this repository:

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin ru
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin favorite-models
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-agy
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-web-gemini
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin pi-gateways
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin speak
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin compact-ui
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin tasks-pro
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin remote-pills
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin housekeeping
```

Or from a local clone — handy while developing, since bb reloads a `path:`
install in place:

```bash
bb plugin install ./plugins/bb-plugin-ru
```

## Plugins

### `ru` — Русификатор

Translates the bb interface into Russian: a 2337-entry dictionary, exact-match
only, so conversations, code, diffs and anything you type are left alone. A
globe button in the sidebar footer switches the language in place.

Coverage measurement and the procedure for extending the dictionary are in
[plugins/bb-plugin-ru/README.md](plugins/bb-plugin-ru/README.md).

### `favorite-models` ⭐

Star any provider's model and it gets pinned to the top of the picker.
Favourites are grouped per provider, and the store is normalised on read —
provider ids are canonicalised so entries cannot end up filed under a provider
that does not exist.

Details in
[plugins/bb-plugin-favorite-models/README.md](plugins/bb-plugin-favorite-models/README.md).

### `provider-agy` — Antigravity

Runs bb threads on `agy`, the Antigravity CLI, as a **native provider** rather
than through ACP: a provider declaration plus a provider bridge, the same shape
the built-in `provider-claude-code` and `provider-codex` use. Requires `agy` on
PATH and an authenticated `~/.gemini`.

What it handles on its own (details in the plugin README):

- **Account pool.** Several Google accounts, one agy HOME each; a thread is
  pinned to the least-used free account of the highest free priority tier
  (lower tiers are reserve), and on a quota limit the turn moves to a free
  sibling with a compact handoff. Accounts are enabled or disabled, ordered,
  tiered and given an optional selection strategy and quota threshold from
  the **Antigravity Account Pool** settings section or
  `bb provider-agy-pool` ([spec](docs/specs/provider-agy-account-pool.md)).
- **Accounts Google refuses.** Google account verification (`VALIDATION_REQUIRED`
  / "Verify your account to continue") and Terms of Service bans
  (`tos-disabled`) park the account permanently until manual unpark; location
  refusals park for 2 h; generic eligibility refusals park for 24 h; the turn
  re-runs on a free sibling; a breaker stops parking after 3 accounts in 10
  minutes, so a network fault cannot park the whole pool.
- **Model-aware account selection.** Each account has its own model catalog
  (`accounts-models.json`) polled via `agy models`; turns pick only among
  accounts supporting the model family; senior-tier plans enter via a lower
  tier (`bb provider-agy-pool account tier`) to serve exclusive models directly
  and common models only as reserve.
- **Transient failures are retried by bb itself.** Google's own 5xx errors
  and a frozen agy (stall-kill with no tool running) reach bb tagged so its
  builtin `provider-retry` re-runs the turn (about 1 minute, doubling, up to
  4 retries) instead of the thread standing still until someone types.
- **Stall watchdog.** 15 minutes of silence during a turn with no tool
  running, 2 hours with a tool in flight (`AGY_STALL_KILL_MS` /
  `AGY_TOOL_STALL_MS`); the clock starts when the turn is handed to agy.
- **Compaction.** bb's `/compact` runs as agy's own compaction. When Google
  refuses it, the bridge compacts by hand: the agent summarizes the old
  conversation and the thread continues on a fresh one that starts from that
  summary (or, without one, from a read-only look at the thread's own recent
  history); failing that, it goes back to the old conversation.
- **Parallel installs.** One pool can span several agy binaries: each account
  binds to a named install, a per-machine `agy-installs.json` registry maps
  names to binary paths, and an account whose install is locally unavailable
  is skipped rather than run on a substitute binary
  ([spec](docs/specs/provider-agy-installs.md)).

Behaviour contract and decisions:
[spec](docs/specs/provider-agy-recovery.md),
[ADR 0002](docs/adr/0002-provider-agy-failure-recovery.md),
[ADR 0003](docs/adr/0003-provider-agy-compaction-fallback.md).

The README also documents a real trap worth reading before writing any provider
bridge: how a refused `write_to_file` argument silently costs you a whole run —
[plugins/bb-plugin-provider-agy/README.md](plugins/bb-plugin-provider-agy/README.md).

### `provider-devin` — Devin

Runs bb threads through the native `acp-devin` provider. Its ACP bridge and
hooks restore bb thread rules after compaction, hide executor threads and
link them to the coordinator. Requires the `devin` CLI and its hook set.
PLUG-438 specifies SWE-2.1 with `max` reasoning for Devin subagents.

Details in
[plugins/bb-plugin-provider-devin/README.md](plugins/bb-plugin-provider-devin/README.md).

### `provider-web-gemini` — Gemini Web (`acp-web-gemini`, legacy: `acp-argon`)

Runs bb threads on Google Gemini's web interface (`gemini.google.com`) without
API keys as an `acp-web-gemini` (or `acp-argon`) ACP provider over Chrome DevTools Protocol
(`playwright` or `playwright-core`). Used by orchestrator presets (`web-gemini-review`, `web-gemini-research`, legacy: `argon-review`, `argon-research`).

- **Account pool and state.** Multiple Google accounts in `pool.json` with
  exclusive per-turn leases (`accounts-state.json`), quotas, and automatic
  rotation on rate-limits for new chats.
- **Reasoning levels.** Maps `thought_level` (`low`, `medium`, `high`) to
  Gemini thinking modes (`fast`, `thinking`, `pro`), with strict checks on
  disabled/quota-limited levels and reset-time parsing.
- **Resource hygiene.** Multi-turn streaming with DOM isolation
  (`findTurnTarget`), prompt paste safety for large context (>500 chars),
  stop-button cancel handling, and automatic idle tab parking to `about:blank`
  for 0% background CPU usage.

Requirements: Google Chrome, `playwright` or `playwright-core` (the driver tries `playwright` first, then `playwright-core`), and an account pool (`pool.json`) with authenticated profiles.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-web-gemini
```

Architecture and design contract:
[spec](docs/specs/provider-argon.md),
[ADR 0027](docs/adr/0027-provider-argon-acp.md),
[plugins/bb-plugin-provider-web-gemini/README.md](plugins/bb-plugin-provider-web-gemini/README.md).

### `pi-gateways`

Offers the free models of **OpenCode Zen** and the **Kilo Code gateway** to the
`pi` provider over their HTTP APIs, so neither CLI has to run — on our machine
that took two 650 MB bridge processes out of the picture. Credentials are read
from the stores those CLIs already keep and are never copied into config;
`models.json` holds only a reader command. Selection is by price, so paid models
are never offered.

```bash
bb pi-gateways status
bb pi-gateways refresh
```

Design notes, including the two traps it exists to avoid, are in
[plugins/bb-plugin-pi-gateways/README.md](plugins/bb-plugin-pi-gateways/README.md).

### `speak` 🔊

A speech button under every chat message that reads it aloud using **Gemini TTS**
(`gemini-3.1-flash-tts-preview`) with one of thirty prebuilt voices — Kore by
default. The Markdown is stripped to prose first, so code blocks are skipped,
links read as their label, and table pipes and emoji are dropped.

The browser's own voice takes over whenever Gemini will not answer: no key, a
rejected key, a spent rate limit, an unreachable endpoint. Every hand-off is
announced, because it decides whether the text leaves the machine.

Each model has its own daily free-tier allowance, so a second model can be named
to move to when the first runs dry — and pointed at a CLIProxyAPI, the reading
spreads across a pool of keys instead of leaning on one.

A floating player gives Play/Pause and speed (`0.75×`–`2.0×`, pitch preserved).
Long messages are cut into chunks and fetched ahead, so the reading starts
before the whole message has been synthesised.

```bash
bb speak status
```

Details in [plugins/bb-plugin-speak/README.md](plugins/bb-plugin-speak/README.md).

### `live-call` 📞 — live voice calls (beta)

A live voice call with the bb coordinator over the Gemini Live API: talk, interrupt,
and let it read threads, message agents, and start them — the last only after you
say «запускай». The call is relayed by the bb server, so Google sees the bb host,
never your device. One `gemini-4-live` session with tools (Extended is off, ADR-0006
rev. 2). Three kinds of call: to the coordinator, about a thread, and about a project
with its MCP connectors from an owner-approved registry. Every write is confirmed by a
server-side gate (voice «да» / buttons); confirmation rules and accepted residual risks
are in ADR-0012.

```bash
bb call status
bb call connectors --project <id>   # start a project's MCP connectors without a call and list their tools
```

Two Gemini API keys go into the plugin's secret setting at install; nothing else is needed.

[Spec](docs/specs/live-call.md),
[contract](docs/specs/live-call-contract.md),
ADRs [0005](docs/adr/0005-live-call-server-relay.md)–[0012](docs/adr/0012-live-call-voice-confirmation-rules.md), [0017](docs/adr/0017-live-call-project-brain.md), [0020](docs/adr/0020-live-call-fast-confirmation.md), [0026](docs/adr/0026-live-call-message-call.md), [0054](docs/adr/0054-live-call-worklet-playback-and-bridge-hardening.md),
[plugin README](plugins/bb-plugin-live-call/README.md).

### `voice-stt` 🎙️ — Gemini STT Live Voice (voice input)

Voice input for bb in two modes:

- **Native mic** in the composer. bb hands the recording to the plugin's
  `ai.voice.transcribe` service: Gemini Live, then Codex, then Groq as fallbacks.
- **Live dictation**: a floating mic button you can drag anywhere. Tap to start and
  tap again to stop, hold to talk, or drag to move it. Speech streams to Gemini Live
  while you talk, and the text lands in the composer draft 1–2 s after you stop.
  Tapping the recording card also stops it. `Ctrl/Cmd+Shift+V` toggles dictation and
  Esc cancels. Nothing is ever sent automatically.
- **Microphone**: Auto picks a sensible input. On a Mac it skips the Continuity
  iPhone mic and virtual devices. You can also pick a device per device under the
  plugin's settings, with a level check. The mic stays warm for 30 s after a
  dictation (`micWarmSeconds`), so the next one starts instantly and includes
  ~0.5 s before the tap. If iOS Web Audio goes silent, capture switches to
  `MediaRecorder`. The audio is decoded on the fly and streamed to the same Gemini
  Live session, so live text keeps coming (verified in Chromium emulation; not yet
  on a real iPhone). If on-the-fly decoding fails, the whole file is transcribed when you stop.

```bash
bb voice-stt status
bb voice-stt transcribe <file>
```

Gemini keys go into the plugin's secret setting. Codex uses the host's Codex login,
and a Groq key is optional.

[Spec (file pipeline)](docs/specs/voice-stt.md),
[spec (live dictation)](docs/specs/voice-stt-live.md),
ADRs [0014](docs/adr/0014-voice-stt-live-floating-button.md),
[0016](docs/adr/0016-voice-stt-mic-capture.md).

### `privacy-blur`

One click blurs sensitive data across the bb interface for screenshots and
screen sharing: emails, bb ids, paths, URLs, domains, IPs, tokens, project
and host names, and your own words. Toggle with the eye button in the
sidebar footer or `Alt+Shift+P`. Text is masked with the CSS Custom
Highlight API, so bb's DOM is never rewritten.

Details in
[plugins/bb-plugin-privacy-blur/README.md](plugins/bb-plugin-privacy-blur/README.md).

### `compact-ui`

The sidebar keeps the first five chats of every project and folds the rest
behind **Ещё N**. Expanding reaches the next decade, then adds ten roots
at a time; **Меньше** removes one batch. Both buttons share a row with the
visible/total root count. Pinned chats, the chat you are in, and
anything waiting on you are never folded away, so the limit only ever hides
chats you are done with.

It replaces bb's thread list through the exclusive
`experimental_threadList` slot, so it also rebuilds what a row does: open,
open in split, pin, read/unread, inline rename, archive, delete, the status
indicator and bb's keyboard-shortcut DOM contract. What it does not rebuild —
list virtualization, project sections, pull-request badges — is listed in the
plugin README, along with the Settings switch that brings bb's own list back.

The plugin also carries bb's screen-space fixes: it caps the whole message
composer (text + attachments + toolbar) at one third of the working area on
desktop and mobile, with overflow absorbed by the editor's own scroll —
[spec](docs/specs/composer-viewport-cap.md),
[ADR 0019](docs/adr/0019-composer-viewport-cap.md).

```bash
bb plugin config compact-ui set visibleThreads 10
```

Details in
[plugins/bb-plugin-compact-ui/README.md](plugins/bb-plugin-compact-ui/README.md).

### `thread-timestamps`

Always-visible date and time above every user and assistant message, in the
browser's local time zone: `13.10.2026 20:11`. Covers new messages, history,
and split panes without opening a menu or hovering over action buttons.

An independently maintained fork of bighitbiker3's Message Timestamps, with
bounded history requests, caching and cleanup on disable.

Details in
[plugins/bb-plugin-thread-timestamps/README.md](plugins/bb-plugin-thread-timestamps/README.md).

### `tasks-pro`

A read-only power view over bb's builtin task tracker, in its own sidebar
panel: a sortable table and a status kanban fed by the same data. Twelve
composable filters (projects, folders, statuses, priorities, labels, due /
created / updated / completed ranges, threads, attachments, depth),
multi-column sorting, grouping, token search across title/key/description/
project/labels, and saved views. Completion dates and status-change
timestamps are enriched from a read-only SQLite read; comments and
attachments come from the tasks plugin's own RPC.

It never mutates tasks — no mutation RPC calls, SQLite opened read-only,
no kanban drag. Details in
[plugins/bb-plugin-tasks-pro/README.md](plugins/bb-plugin-tasks-pro/README.md).

### `orchestrator`

Policy-driven delegation of `bb tasks` to executor threads: one `delegate`
call dispatches the task under a routing policy, wires the executor as a
hidden child with parent notifications, and a watchdog tracks the first
response, quota holds and auto-reissue down the level's route chain.

Key capabilities:
- **Work Graphs & Task Queue (§27–§34):** Deterministic execution state machine (`task_queue`, `task_transitions`) with background `run-queue` pipeline, TDD acceptance contracts before code, machine verification nodes (`checks`), and automated branch lifecycle.
- **Hierarchical Project Modes (`workGraphProjects`, PLUG-361):** Per-project mode overrides (`off` / `shadow` / `strict`). Strict isolation ensures projects in `strict` never block operations in other projects, while `off` projects enjoy absolute observer silence.
- **Unified Role & Approval Menu (PLUG-359):** Single compact composer action menu combining role selection (`orchestrator`, `executor`, `auditor`, `researcher`, `architect`) and interactive approval mode (`✅` Auto / `👤` Manual).
- **Settings Protection (PLUG-360, §32.3):** Audits all changes to critical settings (`workGraph`, `workGraphProjects`, `approvalMode`) in `events` and `command_runs`, raises owner interaction cards (`PluginInteractionRequest`) with `[ Keep ]` and `[ Revert ]` buttons for outside-menu changes, and rejects direct modification attempts from agent threads (`permission-denied: owner-only`).
- **Zero-Leak Sandbox (§33, ADR-0035):** Disposable Snapshot Sandbox using bubblewrap and RFC ASCII DLP masking for safe execution with public/free models.

Details in
[plugins/bb-plugin-orchestrator/README.md](plugins/bb-plugin-orchestrator/README.md).

### `housekeeping`

Scheduled cleanup of archived threads, working copies/worktrees, disk artifacts, and temporary directories, with fail-closed protection checks for active orchestrator tasks and rescue work.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin housekeeping
```

[Spec](docs/specs/housekeeping.md), [ADR 0046](docs/adr/0046-housekeeping-policy-layer-over-native-retention.md), [plugin README](plugins/bb-plugin-housekeeping/README.md).

## Themes

### `arctic-ledger`

A high-contrast blue light theme with a matching dark appearance.

```bash
cp -r themes/arctic-ledger "$(bb theme dir)/"
bb theme set arctic-ledger
```

## Layout

```
.bb/plugins.json   manifest bb reads when installing from a git URL
plugins/           one directory per plugin, each with its own README
themes/            one directory per theme
```

### `server-switcher` — Compact server selector

A monochrome footer icon opens the current server and all switch targets in one click. Closed by default; no avatar rings or nested dropdown. Offline servers are disabled. MIT-licensed maintained fork.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin server-switcher --yes
```

Details and upstream attribution: [Server Switcher](plugins/bb-plugin-server-switcher/README.md).

### `remote-pills` — Native pills for cross-instance thread links

Styles links to threads on other bb servers (`https://<handle>.getbb.app/projects/<projectId>/threads/thr_<id>` as well as private VPN/tunnel origins) identically to bb's native `.prompt-mention-pill` chips: rounded capsule, `UserRound` glyph, active theme pill tokens (`--pill-surface`, `--pill-surface-border`, `--pill-foreground`, `--pill-icon`), true alphabetic baseline alignment, and one-click navigation. Bare pasted URLs fold into `<host> · thr_<id>` without mutating React-owned child nodes.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin remote-pills --yes
```

[Spec](docs/specs/remote-pills.md), [ADR 0045](docs/adr/0045-remote-thread-pills.md), [plugin README](plugins/bb-plugin-remote-pills/README.md).

## Development

`scripts/check-changed-plugins.sh [base-ref]` — release gate: runs `npm test`
and `tsc --noEmit` only in the `plugins/` directories changed vs the base ref
(default `origin/main`); exits non-zero on any failure, exits 0 when no plugin
is affected. Changing `scripts/check-changed-plugins.sh` itself also selects
`bb-plugin-orchestrator` (when present) so the script's lock tests run.
Requires a clean working tree (untracked files are ignored) — only committed
changes are checked. A plugin's `node_modules` must be a real directory
carrying every `devDependencies` binary under `.bin`: a symlink (shared store)
is unlinked with `rm -f` first, and a missing binary (e.g. `tsc`) also makes
`npm ci` run again. `npm ci` run by this script holds an exclusive `flock` on
`.deps-install.lock` in the repository root, so concurrent runs of the script
cannot race installs or wipe `node_modules/.bin` mid-check.

To prevent CPU starvation across concurrent worktrees on smaller hosts:
- `npm test` and `tsc --noEmit` for each plugin hold an exclusive `flock` on
  `check-changed-plugins-run.lock` inside the shared Git common directory
  (`--git-common-dir`), serializing full check runs across all worktrees of the
  same repository. Wait time is bounded across the invocation by
  `BB_CHECK_LOCK_TIMEOUT_SEC` (default `1800`, range `0..7200`; under
  `release`, set to half of `checksMinutes`, capped at `7200`). Nested calls in
  the same repository skip re-locking via `BB_CHECK_LOCK_HELD=<canonical lock
  path>`; `BB_CHECK_NO_LOCK=1` disables the run lock for one manual run with a
  warning, and hosts without `flock` fall back to running without the lock with
  a warning.
- `bb-plugin-orchestrator` runs `node --test` with `--test-concurrency=2`, and
  its step-3 release checks run at niceness 19 (and, on Linux cgroup v2 when
  the host runs the server in a `…/server` cgroup with a writable sibling
  `../agents/cgroup.procs`, best-effort move check processes into `../agents`).

On failure the tail of the output lists the failed test names per plugin — TAP
`not ok` and vitest `FAIL`/`×` lines — because the release journal keeps only
the tail.
