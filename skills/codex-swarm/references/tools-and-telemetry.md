# Codex Swarm — Full Tool Schemas, Token Optimization & Telemetry v3.1

Back to [SKILL.md](../SKILL.md).

**v0.8.4** · [Storage](#storage-before-startup) · [Switch swarms](#switch-swarms) · [Account changes](#codex-account-changes) · [Launch a wave](#launch-a-wave) · [Wave barriers](#wait-for-a-wave) · [Preview and apply](#preview-and-apply) · [Batch federation](#batch-federation)

## Complete MCP Tool Reference

| Tool | Actions & Exact Parameters |
| --- | --- |
| `codex_swarm` | **Required:** `action`: `"title" \| "status" \| "storage" \| "set_storage" \| "switch" \| "models" \| "set_tier" \| "set_concurrency" \| "delete"`<br>**Params:** `swarmId`, `contextId`, `title`, `cwd`, `newSwarm`, `drive`, `dataDir`, `worktreesDir`, `allowSystemDrive`, `defaultHarness`, `harness`, `defaultModel`, `defaultModelProvider`, `modelProvider`, `defaultEffort`, `defaultPure`, `defaultAllowInternet`, `defaultFileAccess`, `defaultExtraDirs`, `maxPeerWakes` (`1..50`), `wakeupContext` (`"full" \| "triggers"`), `maxTurnTokens`, `maxTurnDurationMs`, `tier` (`plus`/`pro100`/`pro200`/`pro500`/`unlimited`), `maxConcurrent` (`1..64`), `reset`, `discard` (on `delete`), `listAll`, `all`, `compact`, `verbose`. `switch` and `delete` require an explicit `swarmId`. |
| `codex_worker_add` | **Required:** `name`, `brief`<br>**Params:** `swarmId`, `contextId`, `role`, `cwd`, `harness` (`codex`/`grok`/`gemini`/`claude`/`pi`/`omp`/`dsh`), `n` (`1..64`), `tasks` (newline-delimited or JSON array string), `fork`, `channels` (comma/space-delimited or JSON array string), `workspace` (`inherit`/`worktree`/`share`), `sandbox` (`read-only`/`workspace-write`/`danger-full-access`), `allowInternet`, `fileAccess`, `allowFileAccess`, `extraDirs`, `writableRoots`, `model`, `modelProvider` (`xai`/`grok`, `gemini`/`google`, `hf`, `ollama`, `lmstudio`, `local` for Codex), `effort`, `pure`, `allowSharedCheckout`, `wakeupContext` (`"full" \| "triggers"`), `maxTurnTokens`, `maxTurnDurationMs`. |
| `codex_worker_control` | **Required:** `action`: `"model" \| "interrupt" \| "kill" \| "reset_thread"`, `name` (worker, group prefix, or `"all"`)<br>**Params:** `swarmId`, `contextId`, `model`, `modelProvider`, `effort`, `reason`, `resetThread` (required when changing Codex provider with a thread or pending fork via `model`), `discard` (on `kill`; default `false` safely retains dirty/ahead worktrees). |
| `codex_swarm_ops` | **Required:** `action`: `"channel" \| "launch_wave" \| "merge_check" \| "preflight_integrate" \| "integrate" \| "prune_worktrees" \| "link_native" \| "unlink_native" \| "sync_native" \| "native_status" \| "pull_native_outbox" \| "batch_pull_outbox" \| "ack_native_outbox"`<br>**Params:** `swarmId`, `contextId`, `op` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `channel`, `name`, `topic`, `fromSeq` (`>=0`), `workers` (name list for worktrees, assignment array for waves), [wave fields](#launch-a-wave) (`requestId`, `title`, `cwd`, `briefRef`, `brief`, `defaults`, `requiredRoles`), `previewId`, `dryRun`, `includeUntracked`, `strategy` (`patch`/`merge`), `force` (on `prune_worktrees`), `conversationId`, `nativeSwarmDir`, `appDataDir`, `mirrorAll`, `useCoordinatorAgent`, `afterId` (`>=0`), `includeAcked`, `limit` (`1..500`), `upToId` (`>=0`), `ids` (`integer[] >=1`), `compact`, `full` (full outbox refetch by `ids`), `includePosts`, `maxPostChars`, `maxTotalBytes`, `maxMirrorChars`. |
| `codex_post_message` | **Required:** `text`<br>**Params:** `swarmId`, `contextId`, `channel`, `fromAgent`, `originSystem`. |
| `codex_read_board` | **Params:** `swarmId`, `contextId`, `since` (`>=0`), `beforeSeq` (`>=1`, exclusive upper seq bound for backward paging), `seqs` (`integer[] >=1`), `limit` (`1..200`), `channel`, `status`, plus Phase A opt-in `compact`, `full`, `maxPostChars`, `maxTotalBytes`, `offsetBytes` (`>=0`), `maxBytes`, `summary`. |
| `codex_swarm_wait` | **Required:** `since` (`>=0`)<br>**Params:** `swarmId`, `contextId`, `waveId`, `until` (`settled`/`quorum`/`decision`), `quorumCount`, `requiredRoles`, `mentions_only` (default `true`), `timeoutSec` (`1..145` over MCP; up to `3600` via `--cli`), plus Phase A opt-in `compact`, `full`, `maxPostChars`, `maxTotalBytes`, `offsetBytes` (`>=0`), `maxBytes`, `summary`. |
| `codex_telemetry` | **Params:** `action`: `"summary" \| "compact" \| "backfill"` (default `"summary"`), `days` (`0..365`, default `7`, `0` = all), `dryRun`, `minBytes` (`>=1024`), `format` (`"text" \| "json"`). |
| `codex_rules` | **Required:** `action`: `"get" \| "add" \| "set" \| "remove" \| "reset"`<br>**Params:** `rule`, `title`, `scope` (`"coordinator" \| "worker"`), `content`, `index` (`1..500`), `match`. |
| `codex_swarm_dashboard` | **Params:** `swarmId`, `contextId`, `swarmLimit` (`1..200`). |

**App-only Dashboard tools:** `app_get_state` (`ifNoneMatchRev` / `stateRev` conditional polling), `app_get_storage_config`, `app_set_storage_config`, `app_read_worker`, `app_post_message`, `app_worker_action` (`kill`, `model`, `interrupt`, `reset_thread`, `access`), `app_set_access_defaults`, `app_set_tier`, `app_set_concurrency`, `app_delete_swarm` (`discard`), `app_get_telemetry` (`summary` / `compact`), `app_get_rules`, `app_save_rules`.

**Canonical worker tools (`server/worker-tools-manifest.mjs`):** shared identically across Codex `dynamicTools`, `bridge-mcp.mjs` (Claude/DSH/Gemini/Grok), and `pi-board-ext.mjs` (Pi/OMP) for deterministic prompt-cache order and zero schema drift:
- `post_message` (`text`, `channel`)
- `read_board` (`since`, `beforeSeq`, `seqs`, `limit`, `channel`, `status`, plus opt-in `compact`, `full`, `maxPostChars`, `maxTotalBytes`, `offsetBytes`, `maxBytes`, `summary`)
- `swarm` (`status`, `models`, `add`, `model`, `channel`, `kill`, `reset_thread`; supports `compact`, `verbose`, `resetThread`, `modelProvider`, `discard`, `harness`, `fork`, `workspace`, `sandbox`, `allowInternet`, `fileAccess`, `allowFileAccess`, `extraDirs`, `writableRoots`, `effort`, `n`, `tasks`, `channels`)

## Storage before startup

On Windows, call `codex_swarm` with `{"action":"storage"}` before creating a swarm. Inspect `effective.dataDir`, `effective.source`, `worktreesDir`, `config`, `drives`, `driveSelectionRequired` and `gate`. Each drive reports its letter and root, free and total space in bytes and GB, `isSystemDrive`, `recommended`, `suggestedDataDir` and `suggestedWorktreesDir`. The recommendation favors the non-system drive with the most free space.

When the default `.data` is on the system drive (usually `C:`) and another drive has space, creating a new swarm without a storage choice can return `STORAGE_DRIVE_SELECTION_REQUIRED`. Inspect `gate.recommendedDrive` and choose a listed drive. Existing swarms, explicit data roots, a saved choice, non-Windows hosts and systems without an alternative drive bypass this prompt.

Choose **Storage Drive** in the Dashboard or send the following request to `codex_swarm`. Replace `F:` with an available drive.

```json
{ "action": "set_storage", "drive": "F:" }
```

| Field | Meaning on `set_storage` |
| --- | --- |
| `drive` | Windows letter such as `F:`. Defaults to `F:\codex-swarm-data` with a `worktrees` subdirectory. |
| `dataDir` | Absolute board, session, slot and telemetry root. Overrides the drive-derived data path. |
| `worktreesDir` | Absolute directory for new managed Git worktrees. Overrides the default `<dataDir>/worktrees`. |
| `allowSystemDrive` | Use `{"action":"set_storage","allowSystemDrive":true}` to accept the default on the system drive. `CODEX_SWARM_ALLOW_SYSTEM_DRIVE=1` also bypasses the prompt. |

To store board data and worktrees on separate drives, send both paths. The drive roots must exist. The server creates missing directories and rejects relative paths and `..` components. A save replaces the configuration in the plugin's gitignored `storage-config.json`. `CODEX_SWARM_STORAGE_CONFIG` overrides that file's location.

```json
{
  "action": "set_storage",
  "dataDir": "F:\\swarm-data",
  "worktreesDir": "G:\\swarm-worktrees"
}
```

To configure storage through the environment, set these variables in the process that launches the server. For example, in PowerShell you can set both paths before starting the host.

```powershell
$env:CODEX_SWARM_DATA_DIR = 'F:\swarm-data'
$env:CODEX_SWARM_WORKTREES_DIR = 'G:\swarm-worktrees'
```

| Location | Priority, highest first |
| --- | --- |
| Board data | `--data-dir`, `CODEX_SWARM_DATA_DIR`, saved `dataDir`, `<plugin>/.data` |
| New Git worktrees | `CODEX_SWARM_WORKTREES_DIR`, saved `worktreesDir`, `<dataDir>/worktrees` |

**Existing files stay in place.** New worktrees use the effective path immediately. If `restartRequired` is true, the running board still uses `activeDataDir`. Stop the server when idle, migrate any history you need to `nextDataDir` and restart before creating swarms in the new location. Check both roots again with `storage`.

The Dashboard reads `app_get_storage_config` and saves a selected `drive` through `app_set_storage_config`. **New worktrees only** sets `worktreesOnly: true` to leave the board where it is. A system drive selection includes `allowSystemDrive: true`.

## Switch swarms

Use `codex_swarm` with `{"action":"status","listAll":true}` to find IDs. Pass an existing ID to `switch` to set the global default and get the selected summary. An unknown ID returns `SWARM_NOT_FOUND`.

```json
{ "action": "switch", "swarmId": "<swarm-id>" }
```

An explicit `swarmId` selects the target for a call. A `contextId` selects its chat binding. Switching the global default leaves those bindings intact. Keep the intended ID on operations that modify workers, files or relays.

In the **Dashboard**, use the topbar on any tab to pin a view. Search by title, ID, folder or `#head` under **Running**, **Idle** and **Done**. Use the previous/next arrows or the **Active only** / **All** strip. Choose **Load all swarms** if the list is truncated. **Follow Current Chat** clears the pin.

**Agents**, **Overview** and **Global Fleet** hide killed workers by default. **Show killed** reveals them without changing their state. **Status** sorts working, waiting, error or policy-blocked, stopped, then killed workers. **Errors First** prioritizes issues. **Recent Activity** puts the newest activity first. **Name A-Z** orders by worker name.

## Codex account changes

After an account swap, the persistent Codex client checks `auth.json` under the configured Codex home (`CODEX_HOME` or the user's `.codex` directory) before starting a thread or reading live models or quota. It compares modification time and file size without reading or logging credentials. An idle client restarts the Codex app-server child and clears cached results. Active turns defer the refresh until a later check.

A `401 Unauthorized` on an idle model or rate-limit read triggers one forced refresh and retry, even if the metadata matches. This recovery leaves worker turns alone. To check the new account once idle, call `codex_swarm` with `{"action":"models","harness":"codex"}`. Hard quota failures still receive zero retries.

## Launch a wave

A wave groups one assignment per worker under one `waveId`. Send `launch_wave` to `codex_swarm_ops` with a shared brief and short worker tasks. Replace the example ID and `#42` with your swarm and an existing board post. Use a fresh `requestId` for a new assignment.

```json
{
  "action": "launch_wave",
  "swarmId": "<swarm-id>",
  "requestId": "release-review-1",
  "title": "Release review",
  "briefRef": "#42",
  "brief": "Report findings with file and line numbers.",
  "defaults": { "harness": "codex", "fileAccess": "read-only" },
  "workers": [
    { "name": "api", "role": "reviewer", "taskId": "api-1", "files": ["src/api.js"], "task": "Check request validation." },
    { "name": "ui", "role": "verifier", "taskId": "ui-1", "files": ["src/ui.js"], "task": "Check error messages." }
  ],
  "requiredRoles": ["verifier"]
}
```

| Field | Contract |
| --- | --- |
| `swarmId`, `contextId`, `cwd`, `title` | Select the swarm, base directory and wave label. `cwd` defaults to the swarm workspace when available. |
| `requestId` | Stable, nonempty string scoped to this swarm. Reuse it on retry to receive the original wave, `deduplicated: true` and its current digest without spawning workers again. |
| `briefRef` | One existing `#<seq>` in this swarm or a workspace-relative UTF-8 file such as `docs/review.md`. Files must be regular, at most 65,536 bytes (64 KiB), and resolve strictly inside `cwd`. Absolute paths, `..` and links escaping the root are rejected. |
| `brief`, `defaults` | Shared instructions and an object of worker defaults. Worker fields override defaults. The server resolves `briefRef` once, then combines its contents, shared `brief`, worker `brief` and worker `task` in order. Each worker needs a nonempty assignment. |
| `workers` | Nonempty array. Give each worker a unique `name`. Optional fields include `role`, `taskId` (nonempty string or nonnegative integer), `files` (array of paths), `brief`, `task` and individual `codex_worker_add` settings. Use one entry per worker. Omit `n` and `tasks`. Overlapping declared files are rejected before launch. File declarations describe ownership. Use `fileAccess` for permissions. |
| `requiredRoles` | Array of role names represented in this wave. For clarity, give each required worker an explicit `role`. |

Keep `swarmId`, `waveId` and the starting `cursor` from the result. It also includes `workers`, `deduplicated` and `digest`. Workers receive the resolved brief. Board notices and the launch response avoid repeating it. The swarm persists the roster, cursor and receipts in `waves.json`. If a launch fails partway through, retry with the same `requestId` to inspect the registered wave and check for `WAVE_LAUNCH_FAILED` receipts.

## Wait for a wave

Call `codex_swarm_wait` with the returned `waveId`. Use the launch `cursor` as `since`. Replace `42` with the returned cursor even when the shared brief refers to an older post.

```json
{
  "swarmId": "<swarm-id>",
  "waveId": "<wave-id>",
  "since": 42,
  "until": "quorum",
  "quorumCount": 1,
  "requiredRoles": ["verifier"],
  "timeoutSec": 120,
  "compact": true
}
```

| `until` | When the barrier succeeds |
| --- | --- |
| `settled` (default) | No pending assignments remain and every required role has passed. |
| `quorum` | At least `quorumCount` distinct workers have passed and every required role has a successful worker. The count ranges from 1 to the number of workers and defaults to a strict majority. |
| `decision` | A `[decision]` signal or receipt verdict arrives, all named roles in a nonempty required set pass, or the wave finishes successfully. |

`requiredRoles` defaults to the launch list. Supply an array on the wait to override it. In the example a success from `api` alone cannot satisfy the quorum because `verifier` is required. Ordinary mentions can contribute evidence without releasing a barrier. Workers can signal `[decision]`, `[blocked]` or `[failed]` at the start of a post after any leading mentions.

Check `barrierMet` and `reason` first. A failure, blocker or kill can return early with `barrierMet: false` and `reason` set to `failed`, `blocked`, `killed` or `required_role_failed`. A timeout returns `reason: "timeout"` and `timedOut: true`. Inspect `digest` and `messages` before deciding whether to wait again. The response also carries `swarmId`, `waveId` and `head`. Omit `waveId` for an ordinary board wait.

The compact digest reports `waveId`, `title`, `total`, `settled`, `passed`, `failed`, `blocked`, `pending`, `status`, `cursor`, `receipts` and a `digestLine`. Receipts include `workerName`, `taskId`, `status` and `seq`. They can also include `errorCode`, `verdict` and `summary`. `passed` and `done` count as success, `failed` and `killed` as failure, and `blocked` is separate. Pending or working tasks remain unsettled. The default digest budget is 1,500 UTF-8 bytes. The barrier checks the full registry even if receipts are abbreviated or omitted from the response. Use `codex_read_board` with specific `seqs` for full evidence.

## Batch federation

With `codex_swarm_ops`, `batch_pull_outbox` fetches one pending page. Defaults are `afterId: 0`, `limit: 50`, `maxPostChars: 2000` and `maxTotalBytes: 8000`. Relay complete `entries` using native `post_message`, refetch `refetchIds` with `pull_native_outbox` and `full: true`, and call `ack_native_outbox` only for IDs confirmed by the destination. [Batch paging, `confirmAckIds` and partial delivery](cross-swarm.md#batch-outbound-relays)

## Internet and file access

Set defaults for **new workers** with `codex_swarm`. The following swarm starts with read-only file access, no extra directories and an explicit request to disable internet tools.

```json
{
  "action": "title",
  "title": "Release review",
  "defaultAllowInternet": false,
  "defaultFileAccess": "read-only",
  "defaultExtraDirs": []
}
```

Use `codex_worker_add` to override individual settings. This worker inherits the internet setting, can edit its workspace and receives an additional directory. Replace the example path with one appropriate for your project.

```json
{
  "name": "report-writer",
  "harness": "codex",
  "fileAccess": "workspace-write",
  "extraDirs": ["../review reports"],
  "brief": "Write a test summary to the review reports directory."
}
```

| Swarm field on `title` | Worker field on add | Meaning |
| --- | --- | --- |
| `defaultAllowInternet` | `allowInternet` | `true` requests internet access, `false` requests restrictions. Omit both to keep the harness default. |
| `defaultFileAccess` | `fileAccess` | `read-only`, `workspace-write` and `full` map to the legacy `sandbox` values `read-only`, `workspace-write` and `danger-full-access` respectively. |
| `defaultExtraDirs` | `extraDirs` | An array of directory paths. A worker list replaces the default list. `[]` explicitly clears it. `writableRoots` is an alias for `extraDirs`. |

**File access precedence.** An explicit `fileAccess` wins, followed by `allowFileAccess` (`true` means `workspace-write`, `false` means `read-only`), an explicit `sandbox`, then `defaultFileAccess`. Without any of these, the existing workspace rules apply. A requested worktree defaults to `workspace-write` and an inherited workspace defaults to `read-only`. Adding directories does not change the file access mode.

**Directory paths.** Pass a JSON array even for a single directory. Use `extraDirs` when both directory fields are present. The runtime resolves relative paths against the swarm or worker base directory, removes duplicates and stores absolute paths. Use absolute paths when workers run in different checkouts.

**Persistence and updates.** Swarm defaults live in `meta.json`. Each worker's resolved `allowInternet`, `fileAccess`, `sandbox` and `extraDirs` live in `members.json`. Changing defaults leaves existing workers unchanged. Earlier records keep their sandbox and use the harness's default internet behavior with no extra directories.

**Dashboard controls.** Choose **Edit access** on **Overview** to change defaults for the selected swarm. Editing a pinned swarm keeps the active swarm and chat binding intact. To change an existing worker, open **Edit access** in the worker inspector after queued work and cleanup finish. Only the coordinator can edit an idle worker's settings. A changed policy resets the session before the next turn. An unchanged policy keeps the session.

The app-only tools are `app_set_access_defaults` for the swarm and `app_worker_action` with `action: "access"` for a worker. Omitted fields keep their values. A `null` worker field restores the current default. For example, `extraDirs: null` restores the swarm's directories while `extraDirs: []` clears them.

Workers can request access for helpers with `swarm` action `add`. The runtime checks that a helper stays within the parent's file permissions, cannot enable internet unless granted to its parent and cannot add directories outside the parent's list.

### What each harness receives

These settings control tools and launch options. They do not provide a universal network firewall. For example, blocking a web tool still leaves any permitted shell subject to the host's network policy. Model API calls use the provider's own connection. Use host-level isolation if the task requires a hard network boundary.

| Harness | Internet and directory handling |
| --- | --- |
| Codex | On persistent threads, `config.sandbox_workspace_write.network_access` and `config.web_search` (`live` or `disabled`) carry explicit internet choices. `sandbox_workspace_write.writable_roots` carries extra paths. Turn policy uses `networkAccess` for restricted modes and `writableRoots` for workspace writes. Pure exec uses corresponding `-c` TOML flags. `danger-full-access` removes sandbox restrictions. |
| Claude Code | Each path becomes `--add-dir`. Explicit `false` adds `WebFetch` and `WebSearch` to `--disallowedTools`, preserving read-only denials. Explicit `true` allows those web tools. |
| Gemini CLI | Each path becomes `--include-directories`. The child receives `CODEX_SWARM_ALLOW_INTERNET`. With `false` the temporary bridge settings also exclude `web_fetch` and `google_web_search`, preserving prior exclusions. |
| Grok Build | See the [sandbox mapping](#grok-sandbox-mapping). For `strict` and `workspace`, extra paths use a derived `sandbox.toml` profile in the temporary Grok home. Check [Grok CLI compatibility](providers.md#native-grok-build-cli) before using this route. |
| Pi and OMP | The RPC child receives the internet flag and directory list in the environment. Enforcement depends on the CLI and its extensions. |
| DSH | The driver forwards the same environment values and passes additional directories through `--add-dir`. |

For harnesses receiving access settings through the environment, `CODEX_SWARM_ALLOW_INTERNET` is `1`, `0` or absent. `CODEX_SWARM_EXTRA_DIRS` is a JSON array of absolute paths.

### Grok sandbox mapping

| `fileAccess` | `allowInternet` | Base sandbox and permission mode |
| --- | --- | --- |
| `read-only` | Any | `--sandbox read-only --permission-mode plan` |
| `workspace-write` | `true` | `--sandbox workspace --permission-mode acceptEdits` |
| `workspace-write` | `false` or unset | `--sandbox strict --permission-mode acceptEdits` |
| `full` | `false` | `--sandbox strict --permission-mode acceptEdits` |
| `full` | `true` or unset | `--sandbox off --permission-mode bypassPermissions` |

With `allowInternet: false` the driver also requests `--disable-web-search`. An unrestricted file sandbox can allow network access, so the explicit offline preference takes precedence over `full` on this harness.

## Phase A Token Optimization Options (v0.8.1)

Phase A defaults to `wakeupContext: "full"` and full board messages. The following controls are optional.

1. **Trigger-focused wakeup (`wakeupContext: "triggers"`)**:
   - Set per swarm (`codex_swarm{action:"title", wakeupContext:"triggers"}`) or per worker (`codex_worker_add{..., wakeupContext:"triggers"}`).
   - Delivers only the triggering post(s) plus a `<= 1.5 KB` 1-line index of skipped unread `#main` posts — never truncating a worker's own initial `brief` and committing `deliveredSeq` only upon turn acceptance.
2. **Byte-budgeted compact board reads & lossless UTF-8 windows (no physical spill files)**:
   - Full posts always remain losslessly inside `board.jsonl` (zero physical `artifacts/` files, so sandboxed/worktree workers can always fetch full content via `read_board`).
   - Use `compact`, `summary`, `maxPostChars`, or `maxTotalBytes` with `codex_read_board`, `codex_swarm_wait`, or worker `read_board`. The byte budget covers the projected messages **after JSON escaping**, including array brackets and separators. Increase the cap if even one post and its continuation cannot fit.
   - To page forward, pass `since` and reuse `nextSince` for the next page. To page backward on `codex_read_board` or worker `read_board`, omit `since`. The newest matching posts are selected first and shown in chronological order. When `limit` or the byte budget cuts a page, pass the returned `beforeSeq` unchanged. For example, `beforeSeq: 42` selects only posts numbered below 42. History and targeted `seqs` reads leave the read cursor unchanged.
   - For a truncated post, use its `nextOffsetBytes` as `offsetBytes` and keep the original `maxBytes`. A positive window smaller than the next UTF-8 code point returns that whole code point so the offset always advances. To resume at byte 2048, send this to `codex_read_board` or worker `read_board`.
```json
{ "seqs": [42], "full": true, "offsetBytes": 2048, "maxBytes": 8192 }
```
   - Worker `swarm{action:"status", compact:true}` returns projected `{ name, state, read, post }` entries instead of full metadata blobs.
3. **Unified routing envelopes & CRLF-safe Markdown code masking**:
   - Auto-posts, monitor `[stall]`/`[warn]` alerts, `[done]` closeouts (`isCloseoutPost`), and federated mirrors use explicit `routing: { kind, wakeTargets, all, suppressProseMentions: true }` so quoted prose `@handles` or `@#main` never trigger broadcast amplification or block `doneAt`.
   - Normal prose mention parsing masks CRLF/LF backtick (```` ``` ````) and tilde (`~~~`) fenced blocks plus inline backtick spans (`maskMarkdownCodeSpans`).
   - A closeout begins with `[done]` followed by whitespace or the end of the message. A post beginning with `[done]suffix` stays open.
4. **Waste & runaway guardrails**:
   - Startup-interrupt leak guard (checks cancel/kill/generation after every `await` and immediately interrupts late `turnId`s), bounded retry replay, spurious stall re-ping exclusion (skips hard-quota/`policyBlocked`/terminal/breaker-suppressed posts), accurate driver `supportsSteer` accounting (DSH never counted in `steered`), and no-op `switchModel` short-circuit.
   - Optional `maxTurnTokens` / `maxTurnDurationMs` guardrails (off by default; warnings stay off-board so worker threads keep their prompt cache intact).
   - Concise MCP `content[0].text` replies on `codex_rules` (`formatRulesSummary`), `codex_swarm_dashboard`, `models` (1-line quota), and `merge_check`/`integrate`/`prune_worktrees` (preserving full `structuredContent`, and printing full structured JSON in `--cli` mode for automation).

## Safe Worktree Retention, `prune_worktrees` & Atomic Integration

- **Auto write isolation**: 2+ concurrent write-capable workers (`workspace-write` / `danger-full-access`) in a Git repo with `HEAD` auto-isolate into managed worktrees (`autoWorktree: true`, branch `swarm/<shortId>/<name>`) using non-blocking async Git spawns (`CODEX_SWARM_GIT_PROBE_TIMEOUT_MS`, default `15000` ms). Outside Git, writers serialize via `.budget.lock`. Override only with `allowSharedCheckout: true`.
- **Safe retention by default**:
  - `codex_worker_control{action:"kill"}` and `codex_swarm{action:"delete"}` inspect every worktree (`inspectWorktreeRetentionAsync`) before removal.
  - Clean worktrees (0 commits ahead of `baseCommit`) and worktrees integrated cleanly with `includeUntracked !== false` (and no subsequent turn) move to a `.trash` directory for background deletion and Git cleanup.
  - Dirty, commits-ahead, or status-unknown worktrees are **safely retained** on disk and returned in `retainedWorktrees`. Pass `discard: true` only to intentionally wipe unintegrated worktrees (on `delete` with `discard: true`, retained Git metadata and branches are pruned cleanly).
  - `codex_swarm{action:"delete", swarmId}` **strictly requires an explicit `swarmId`** and checks `contextId`.
- **`prune_worktrees`**: `codex_swarm_ops{action:"prune_worktrees", swarmId?, force?}` (pass `swarmId` or `contextId` to scope to one swarm, or omit both to sweep all swarms) cleans worktree trash and clean retained worktrees while skipping active workers' worktrees (`force: false` protects dirty/ahead worktrees; `force: true` discards all non-active retained worktrees and prunes Git refs).
- **Separate checks for older clients**
  1. Wait until authors are `waiting` or `stopped`.
  2. `codex_swarm_ops{action:"merge_check"}` (read-only pairwise overlap check).
  3. `codex_swarm_ops{action:"integrate", dryRun:true}`, then `codex_swarm_ops{action:"integrate"}` (`strategy: "patch"` copies tracked binary diffs + untracked files with permissions; `strategy: "merge"` merges pinned commit SHAs via `git merge --no-ff` with target `HEAD` verification and automatic rollback on failure).

### Preview and apply

For authors with managed worktrees, use `codex_swarm_ops` to combine the overlap check and integration dry run. Keep authors idle (`waiting` or `stopped`) through the apply step. The example selects two authors named `backend` and `frontend`.

```json
{
  "action": "preflight_integrate",
  "swarmId": "<swarm-id>",
  "workers": "backend,frontend",
  "strategy": "patch",
  "includeUntracked": true
}
```

- `workers` selects managed worktrees by name as a comma- or space-delimited string or a JSON array string. Omit it to select all live worktree authors in the swarm. `strategy` defaults to `patch`, which can include uncommitted changes. `includeUntracked` defaults to `true`. Use `merge` for clean, committed worktrees.
- Inspect `ok`, `status`, `targetHead`, `workerCount`, `overlapCount` (worker pairs), `conflictCount`, `dirtyCount`, `retainedCount`, `manualReviewCount` and `exceptions` (up to eight). Resolve conflicts and repeat the preview if it fails.
- Only a successful preview issues a `previewId`. The server retains the fingerprints and rechecks the target HEAD, worker state, patches and included untracked files on apply. It also checks for live writers in the target checkout. The preview holds no checkout lock.

After reviewing the result, pass its opaque ID to `integrate` on the same server and swarm. The server can reuse the cached selection and options. If you repeat `workers`, `strategy` or `includeUntracked`, preserve the values and worker order.

```json
{
  "action": "integrate",
  "swarmId": "<swarm-id>",
  "workers": "backend,frontend",
  "strategy": "patch",
  "includeUntracked": true,
  "previewId": "<returned-preview-id>"
}
```

The server caches up to 50 successful previews in memory. Independent CLI calls cannot share the cache. On `STALE_MERGE_PREVIEW`, check for changed inputs, active authors, a restart or eviction. Run `preflight_integrate` again and review the new result. Verify the integrated checkout before `kill`.

## Thread Reset, Watchdog & Personal Custom Rules

- To reset a `policy_blocked` worker, send the `reset_thread` action to `codex_worker_control`.
```json
{
  "action": "reset_thread",
  "name": "auditor",
  "model": "hf/openai/gpt-oss-120b",
  "effort": "high",
  "reason": "Recover from cyberPolicy refusal on fresh thread"
}
```
  Preserves worktree, board history, transcript, and channels while clearing `policyBlocked`, `lastError`, `retryCount`, and `peerWakeStreak`.
- **Circuit breaker & watchdog**: per-swarm `maxPeerWakes` (`1..50`, default `6` / `CODEX_SWARM_MAX_PEER_WAKES`) caps consecutive idle peer wakeups (coordinator post resets streak). Non-destructive hung-worker watchdog emits `@coordinator [warn]` on unclosed interactive commands (`CODEX_SWARM_INTERACTIVE_WARN_MS`, default `60000` ms) or extended silence (`CODEX_SWARM_SILENCE_WARN_MS`, default `900000` ms).
- **Personal custom rules (`rules/AGENTS.local.md`)**: gitignored, `trigger: always_on`, preserved across updates. Distill reusable preferences via `codex_rules{action:"add", rule, title?, scope?}` or edit in the Dashboard's Custom Rules tab (`## Worker Rules` injects into non-pure workers only).

## Telemetry v3.1 & `app_get_telemetry`

Daily JSONL ledgers under `<dataDir>/telemetry/` (`turns-YYYY-MM-DD.jsonl` and `ops-YYYY-MM-DD.jsonl`):

- **Per-turn delta accounting (`usageIsDelta: true`)**: eliminates multi-turn double-counting (with backward-compatible delta reconstruction for legacy records) and always emits terminal records on kills, aborts, interrupts, hard-quota, policy-blocked, paused, and error turns.
- A live dispatch supersedes an ID-less backfill for the same swarm, worker, and turn. Distinct live `dispatchId` values on that turn each contribute their own usage.
- **v3.1 turn & op fields**: `dispatchId`, `attempt`, `attempts`, `terminalReason`, `cacheCreationTokens`, `requestedEffort` / `sentEffort` / `observedEffort`, `renderedPromptBytes` / `rawPromptBytes`, plus op `renderedBytes` / `rawBytes` / `wireBytes` and secret-redacted `errorMessage`.
- **Summary metrics (`codex_telemetry{action:"summary", days:7, format:"text"|"json"}`)**:
  - `totals.cacheCreationTokens`, `totals.cacheHitRate`, `totals.avgPromptBytes`, `totals.maxPromptBytes`
  - `failedOrPausedUsage` (`turns`, `inputTokens`, `cachedInputTokens`, `cacheCreationTokens`, `uncachedInputTokens`, `outputTokens`, `reasoningTokens`)
  - `topTokenConsumers` (top 5 workers by `uncachedInputTokens + outputTokens`)
  - Per-harness (`adoption.harnesses`), per-provider (`providers`, `providerTokens`), `policyBlocked`, latency percentiles (`durationP50`/`P90`/`P95`, `coldStartP50`, `queueDelayP50`), `hygiene`, `ops.errorMessages`, `disk`, and `anomalies`.
- **Compaction**: `codex_telemetry{action:"compact", dryRun?, minBytes?}` gzips inactive worker transcripts, event logs, and aged `ops-YYYY-MM-DD.jsonl` (older than today UTC; threshold `CODEX_SWARM_COMPRESS_MIN_BYTES`, default `262144` B). CLI shortcuts: `node server/mcp-server.mjs --cli telemetry '{"days":7}'` and `--cli compact_logs '{"dryRun":true}'`.
- **Dashboard Telemetry view (`app_get_telemetry`)**: top-level **Telemetry** tab (`24h` / `7d` / `30d` / `All`) calls `app_get_telemetry{action:"summary"|"compact", days?, dryRun?, minBytes?}` to render KPIs, cache/waste metrics, `topTokenConsumers`, harness/provider/error breakdowns, anomalies, and one-click **Compact Logs**.
