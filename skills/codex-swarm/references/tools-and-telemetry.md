# Codex Swarm — Full Tool Schemas, Token Optimization & Telemetry v3.1

Back to [SKILL.md](../SKILL.md).

## Complete MCP Tool Reference

| Tool | Actions & Exact Parameters |
| --- | --- |
| `codex_swarm` | **Required:** `action`: `"title" \| "status" \| "models" \| "set_tier" \| "set_concurrency" \| "delete"`<br>**Params:** `swarmId`, `contextId`, `title`, `cwd`, `newSwarm`, `defaultHarness`, `harness`, `defaultModel`, `defaultModelProvider`, `modelProvider`, `defaultEffort`, `defaultPure`, `maxPeerWakes` (`1..50`), `wakeupContext` (`"full" \| "triggers"`), `maxTurnTokens`, `maxTurnDurationMs`, `tier` (`plus`/`pro100`/`pro200`/`pro500`/`unlimited`), `maxConcurrent` (`1..64`), `reset`, `discard` (on `delete`), `listAll`, `all`, `compact`, `verbose`. **Note:** `delete` strictly requires explicit `swarmId`. |
| `codex_worker_add` | **Required:** `name`, `brief`<br>**Params:** `swarmId`, `contextId`, `role`, `cwd`, `harness` (`codex`/`claude`/`pi`/`omp`/`dsh`), `n` (`1..64`), `tasks` (newline-delimited or JSON array string), `fork`, `channels` (comma/space-delimited or JSON array string), `workspace` (`inherit`/`worktree`/`share`), `sandbox` (`read-only`/`workspace-write`/`danger-full-access`), `model`, `modelProvider` (`hf`/`ollama`/`lmstudio`/`local`), `effort`, `pure`, `allowSharedCheckout`, `wakeupContext` (`"full" \| "triggers"`), `maxTurnTokens`, `maxTurnDurationMs`. |
| `codex_worker_control` | **Required:** `action`: `"model" \| "interrupt" \| "kill" \| "reset_thread"`, `name` (worker, group prefix, or `"all"`)<br>**Params:** `swarmId`, `contextId`, `model`, `modelProvider`, `effort`, `reason`, `resetThread` (required when changing Codex provider on an existing thread via `model`), `discard` (on `kill`; default `false` safely retains dirty/ahead worktrees). |
| `codex_swarm_ops` | **Required:** `action`: `"channel" \| "merge_check" \| "integrate" \| "prune_worktrees" \| "link_native" \| "unlink_native" \| "sync_native" \| "native_status" \| "pull_native_outbox" \| "ack_native_outbox"`<br>**Params:** `swarmId`, `contextId`, `op` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `channel`, `name`, `topic`, `fromSeq` (`>=0`), `workers` (comma/space-delimited or JSON array string), `dryRun`, `includeUntracked`, `strategy` (`patch`/`merge`), `force` (on `prune_worktrees`), `conversationId`, `nativeSwarmDir`, `appDataDir`, `mirrorAll`, `useCoordinatorAgent`, `afterId` (`>=0`), `includeAcked`, `limit` (`1..500`), `upToId` (`>=0`), `ids` (`integer[] >=1`), `compact`, `full` (full outbox refetch by `ids`), `includePosts`, `maxPostChars`, `maxTotalBytes`, `maxMirrorChars`. |
| `codex_post_message` | **Required:** `text`<br>**Params:** `swarmId`, `contextId`, `channel`, `fromAgent`, `originSystem`. |
| `codex_read_board` | **Params:** `swarmId`, `contextId`, `since` (`>=0`), `beforeSeq` (`>=1`, exclusive upper seq bound for backward paging), `seqs` (`integer[] >=1`), `limit` (`1..200`), `channel`, `status`, plus Phase A opt-in `compact`, `full`, `maxPostChars`, `maxTotalBytes`, `offsetBytes` (`>=0`), `maxBytes`, `summary`. |
| `codex_swarm_wait` | **Required:** `since` (`>=0`)<br>**Params:** `swarmId`, `contextId`, `mentions_only` (default `true`), `timeoutSec` (`1..145` over MCP; up to `3600` via `--cli`), plus Phase A opt-in `compact`, `full`, `maxPostChars`, `maxTotalBytes`, `offsetBytes` (`>=0`), `maxBytes`, `summary`. |
| `codex_telemetry` | **Params:** `action`: `"summary" \| "compact" \| "backfill"` (default `"summary"`), `days` (`0..365`, default `7`, `0` = all), `dryRun`, `minBytes` (`>=1024`), `format` (`"text" \| "json"`). |
| `codex_rules` | **Required:** `action`: `"get" \| "add" \| "set" \| "remove" \| "reset"`<br>**Params:** `rule`, `title`, `scope` (`"coordinator" \| "worker"`), `content`, `index` (`1..500`), `match`. |
| `codex_swarm_dashboard` | **Params:** `swarmId`, `contextId`, `swarmLimit` (`1..200`). |

**App-only Dashboard tools:** `app_get_state` (`ifNoneMatchRev` / `stateRev` conditional polling), `app_read_worker`, `app_post_message`, `app_worker_action` (`kill`, `model`, `interrupt`, `reset_thread`, `discard`, `modelProvider`, `resetThread`), `app_set_tier`, `app_set_concurrency`, `app_delete_swarm` (`discard`), `app_get_telemetry` (`summary` / `compact`), `app_get_rules`, `app_save_rules`.

**Canonical worker tools (`server/worker-tools-manifest.mjs`):** shared identically across Codex `dynamicTools`, `bridge-mcp.mjs` (Claude/DSH), and `pi-board-ext.mjs` (Pi/OMP) for deterministic prompt-cache order and zero schema drift:
- `post_message` (`text`, `channel`)
- `read_board` (`since`, `beforeSeq`, `seqs`, `limit`, `channel`, `status`, plus opt-in `compact`, `full`, `maxPostChars`, `maxTotalBytes`, `offsetBytes`, `maxBytes`, `summary`)
- `swarm` (`status`, `models`, `add`, `model`, `channel`, `kill`, `reset_thread`; supports `compact`, `verbose`, `resetThread`, `modelProvider`, `discard`, `harness`, `fork`, `workspace`, `sandbox`, `effort`, `n`, `tasks`, `channels`)

## Phase A Token Optimization Options (v0.8.1)

Phase A defaults to `wakeupContext: "full"` and full board messages. The following controls are optional.

1. **Trigger-focused wakeup (`wakeupContext: "triggers"`)**:
   - Set per swarm (`codex_swarm{action:"title", wakeupContext:"triggers"}`) or per worker (`codex_worker_add{..., wakeupContext:"triggers"}`).
   - Delivers only the triggering post(s) plus a `<= 1.5 KB` 1-line index of skipped unread `#main` posts — never truncating a worker's own initial `brief` and committing `deliveredSeq` only upon turn acceptance.
2. **Byte-budgeted compact board reads & lossless UTF-8 windows (no physical spill files)**:
   - Full posts always remain losslessly inside `board.jsonl` (zero physical `artifacts/` files, so sandboxed/worktree workers can always fetch full content via `read_board`).
   - Use `compact`, `summary`, `maxPostChars`, or `maxTotalBytes` with `codex_read_board`, `codex_swarm_wait`, or worker `read_board`. The byte budget covers the projected messages **after JSON escaping**, including array brackets and separators. Increase the cap if even one post and its continuation cannot fit.
   - To page forward, pass `since` and reuse `nextSince` for the next page. To page backward on `codex_read_board` or worker `read_board`, omit `since`. The newest matching posts are selected first and shown in chronological order. When `limit` or the byte budget cuts a page, pass the returned `beforeSeq` unchanged. For example, `beforeSeq: 42` selects only posts numbered below 42. History and targeted `seqs` reads leave the read cursor unchanged.
   - For a truncated post, use its `nextOffsetBytes` as `offsetBytes` and keep the original `maxBytes`. A positive window smaller than the next UTF-8 code point returns that whole code point so the offset always advances. For example, to resume at byte 2048, send
```json
// codex_read_board (or worker read_board)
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
  - Clean worktrees (0 commits ahead of `baseCommit`) and worktrees integrated cleanly with `includeUntracked !== false` (and no subsequent turn) remove instantly via rename-aside to `.data/worktrees/.trash/` + background delete + `git worktree prune` + `git branch -D swarm/...`.
  - Dirty, commits-ahead, or status-unknown worktrees are **safely retained** on disk and returned in `retainedWorktrees`. Pass `discard: true` only to intentionally wipe unintegrated worktrees (on `delete` with `discard: true`, retained Git metadata and branches are pruned cleanly).
  - `codex_swarm{action:"delete", swarmId}` **strictly requires an explicit `swarmId`** and checks `contextId`.
- **`prune_worktrees`**: `codex_swarm_ops{action:"prune_worktrees", swarmId?, force?}` (pass `swarmId` or `contextId` to scope to one swarm, or omit both to sweep all swarms) cleans `.data/worktrees/.trash` and clean retained worktrees while skipping active workers' worktrees (`force: false` protects dirty/ahead worktrees; `force: true` discards all non-active retained worktrees and prunes Git refs).
- **Atomic integration**:
  1. Wait until authors are `waiting` or `stopped`.
  2. `codex_swarm_ops{action:"merge_check"}` (read-only pairwise overlap check).
  3. `codex_swarm_ops{action:"integrate", dryRun:true}`, then `codex_swarm_ops{action:"integrate"}` (`strategy: "patch"` copies tracked binary diffs + untracked files with permissions; `strategy: "merge"` merges pinned commit SHAs via `git merge --no-ff` with target `HEAD` verification and automatic rollback on failure).

## Thread Reset, Watchdog & Personal Custom Rules

- **`reset_thread` on `policy_blocked` (`cyberPolicy`)**:
```json
// codex_worker_control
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

Daily JSONL ledgers under `.data/telemetry/` (`turns-YYYY-MM-DD.jsonl` and `ops-YYYY-MM-DD.jsonl`):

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
