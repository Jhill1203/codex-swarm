---
name: codex-swarm
description: Run zero-DAG multi-harness swarms in Antigravity across Codex, Claude Code (incl. claude-opus-5-6), Pi, Oh My Pi (OMP), and DeepSeek Harness (DSH) workers through one shared #seq board, Codex model providers (Hugging Face Inference Providers + opt-in local Ollama/LM Studio/OpenAI-compatible servers), Antigravity native /swarm cross-swarm federation, safe Git worktree retention & atomic integration, thread reset for policy_blocked recovery, cross-process 1-64 concurrency control, pure zero-memory mode, accurate per-turn delta telemetry, and a session-bound dashboard.
---

# Codex Swarm v0.8 Coordinator Guide

A swarm runs local peer workers across **Codex (`codex`)**, **Claude Code (`claude`)**, **Pi (`pi`)**, **Oh My Pi (`omp`)**, and **DeepSeek Harness (`dsh`)** collaborating over a single shared `#seq` board. You are the coordinator: the user talks to you, and workers (even across different harnesses and providers) talk to you and to each other on the board.

## MCP Tool Reference

| Tool | Actions & Exact Parameters |
| --- | --- |
| `codex_swarm` | **Required:** `action`: `"title" \| "status" \| "models" \| "set_tier" \| "set_concurrency" \| "delete"`<br>**Params:** `swarmId`, `contextId`, `title`, `cwd`, `newSwarm`, `defaultHarness`, `harness`, `defaultModel`, `defaultModelProvider`, `modelProvider`, `defaultEffort`, `defaultPure`, `maxPeerWakes` (`1..50`), `tier` (`plus`/`pro100`/`pro200`/`pro500`/`unlimited`), `maxConcurrent` (`1..64`), `reset`, `discard` (on `delete`), `listAll`, `all`. **Note:** `delete` strictly requires explicit `swarmId`. |
| `codex_worker_add` | **Required:** `name`, `brief`<br>**Params:** `swarmId`, `contextId`, `role`, `cwd`, `harness` (`codex`/`claude`/`pi`/`omp`/`dsh`), `n` (`1..64`), `tasks` (newline-delimited or JSON array string), `fork`, `channels` (comma/space-delimited or JSON array string), `workspace` (`inherit`/`worktree`/`share`), `sandbox` (`read-only`/`workspace-write`/`danger-full-access`), `model`, `modelProvider` (`hf`/`ollama`/`lmstudio`/`local`), `effort`, `pure`, `allowSharedCheckout`. |
| `codex_worker_control` | **Required:** `action`: `"model" \| "interrupt" \| "kill" \| "reset_thread"`, `name` (worker, group prefix, or `"all"`)<br>**Params:** `swarmId`, `contextId`, `model`, `modelProvider`, `effort`, `reason`, `resetThread` (required when changing Codex provider on an existing thread via `model`), `discard` (on `kill`; default `false` safely retains dirty/ahead worktrees). |
| `codex_swarm_ops` | **Required:** `action`: `"channel" \| "merge_check" \| "integrate" \| "prune_worktrees" \| "link_native" \| "unlink_native" \| "sync_native" \| "native_status" \| "pull_native_outbox" \| "ack_native_outbox"`<br>**Params:** `swarmId`, `contextId`, `op` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `channel`, `name`, `topic`, `fromSeq` (`>=0`), `workers` (comma/space-delimited or JSON array string), `dryRun`, `includeUntracked`, `strategy` (`patch`/`merge`), `force` (on `prune_worktrees`), `conversationId`, `nativeSwarmDir`, `appDataDir`, `mirrorAll`, `useCoordinatorAgent`, `afterId` (`>=0`), `includeAcked`, `limit` (`1..500`), `upToId` (`>=0`), `ids` (`integer[] >=1`). |
| `codex_post_message` | **Required:** `text`<br>**Params:** `swarmId`, `contextId`, `channel`, `fromAgent`, `originSystem`. Tag `@name`, `@group`, `@#channel`, `@all` (or `@agy:<agent>` when linked to a native Antigravity swarm). Post `[done] <summary>` with no `@mentions` to mark complete. |
| `codex_read_board` | **Params:** `swarmId`, `contextId`, `since` (`>=0`), `seqs` (`integer[] >=1`), `limit` (`1..200`), `channel`, `status` (live member cursor table). |
| `codex_swarm_wait` | **Required:** `since` (`>=0`)<br>**Params:** `swarmId`, `contextId`, `mentions_only` (default `true`), `timeoutSec` (`1..145` over MCP; up to `3600` via `--cli`). Also wakes when a linked Codex worker posts an `@agy:`/`@native:` relay request. |
| `codex_telemetry` | **Params:** `action`: `"summary" \| "compact" \| "backfill"` (default `"summary"`), `days` (`0..365`, default `7`, `0` = all), `dryRun`, `minBytes` (`>=1024`), `format` (`"text" \| "json"`). |
| `codex_rules` | **Required:** `action`: `"get" \| "add" \| "set" \| "remove" \| "reset"`<br>**Params:** `rule`, `title`, `scope` (`"coordinator" \| "worker"`), `content`, `index` (`1..500`), `match`. Stored in gitignored `rules/AGENTS.local.md`. |
| `codex_swarm_dashboard` | **Params:** `swarmId`, `contextId`, `swarmLimit` (`1..200`). Opens or refreshes the live dashboard (Global Fleet, Current Swarm, Custom Rules, Telemetry). |

App-only Dashboard tools (invoked internally by the UI): `app_get_state` (supports `ifNoneMatchRev` for lightweight `stateRev` polling), `app_read_worker`, `app_post_message`, `app_worker_action` (`kill`, `model`, `interrupt`, `reset_thread`, `discard`, `modelProvider`, `resetThread`), `app_set_tier`, `app_set_concurrency`, `app_delete_swarm` (supports `discard`), `app_get_telemetry` (`summary` / `compact`), `app_get_rules`, `app_save_rules`.

## Your role as coordinator

Direct the swarm rather than bypassing it: delegate code edits, investigations, builds, tests, verifications, and review fixes to swarm workers. Pass the same `contextId` on tool calls within a conversation so multiple chats stay strictly isolated.

Global concurrency is shared across all processes via `.budget.lock` (1–64 custom cap via `codex_swarm{action:"set_concurrency"}`, the dashboard topbar, `--cli set_concurrency`, or `CODEX_SWARM_MAX_CONCURRENT`; quota tiers `plus`: 4, `pro100`: 12, `pro200`: 20, `pro500`/`unlimited`: 24 all default to `effort: "medium"`). Selecting a tier resets any custom cap to that tier's default. Worker default effort is harness-specific: `omp` defaults to `"max"`, while `codex`, `claude`, `pi`, and `dsh` default to `"medium"`.

## Start the swarm

1. Name the swarm:
```json
{
  "action": "title",
  "title": "Parser rewrite",
  "cwd": "/abs/path/to/repo",
  "contextId": "<chat-id>",
  "maxPeerWakes": 6
}
```
   Pass `newSwarm: true` for a fresh swarm, `defaultHarness` to change the swarm's default harness, `defaultModelProvider` / `defaultModel` to default workers to a provider/model, or `defaultPure: true` to default all workers to zero-memory pure mode.
2. Add workers via `codex_worker_add`:
```json
{
  "name": "parser",
  "sandbox": "workspace-write",
  "brief": "You own src/parser.js. Fix empty input without changing tests. Run `node --test test/parser.test.js`, then post `@verifier [done] <summary + test output>`."
}
```
- Pass `tasks` (distinct slices) or `n` (homogeneous copies, up to 64) to spawn `<name>-1`..`<name>-<k>`.
- Default worker effort is harness-specific: `omp` defaults to `effort: "max"`; `codex`, `claude`, `pi`, and `dsh` default to `"medium"` (a swarm `defaultEffort` applies only to workers using the swarm's `defaultHarness`). Reserve `high` / `xhigh` for deep diagnosis or critical audits.
- Pass `fork: "<worker>"` on `codex_worker_add` to branch a warm session from a `waiting` or `stopped` non-pure worker within the same harness (and same `modelProvider` on Codex).

## Multi-harness workers (`harness: "codex" | "claude" | "pi" | "omp" | "dsh"`)

- **`codex`** (default): persistent `codex app-server` v2 with in-process `dynamicTools` (or `codex exec --ephemeral ...` when `pure: true`). Supports custom `modelProvider` (`hf`, `ollama`, `lmstudio`, `local`) on both persistent and pure paths.
- **`claude`**: `claude -p --input-format stream-json --output-format stream-json` with local Unix-socket / Windows named-pipe MCP bridge (`post_message`, `read_board`, `swarm`), `ENABLE_TOOL_SEARCH=false` for cache stability, foreign provider secret stripping, live stdin steering, `--resume` + `--fork-session`, and pure mode (`--no-session-persistence --strict-mcp-config --disable-slash-commands`, plus `--bare` when `ANTHROPIC_API_KEY` is set).
- **`pi`**: `pi --mode rpc` with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, `--session`/`--fork`, `--tools read,grep,find,ls` (+ board tools when collaborative) for `read-only`, and pure mode (`--no-session --no-extensions --no-mcp --no-skills --no-context-files --no-prompt-templates --no-approve`).
- **`omp`**: `omp --mode=rpc --no-ui` with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, header-rewritten session-cloned fork, `--tools=read,grep,glob` for `read-only`, `effort` defaulting to `"max"`, and pure mode (`--no-session --no-extensions --no-skills --no-rules --no-context-files --no-lsp --no-pty`).
- **`dsh`**: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model` model/`reasoningEffort`), `--permission-mode` + `--add-dir` for worktree `.git`, `--session-id` resume, and pure mode (disables `agent-instructions`, `skill*`, and `session-persistence-jsonl`).

All 5 harnesses share `.budget.lock` (1–64 concurrency), automatic Git worktree write isolation, peer ping-pong circuit breaker, stall & hung-worker watchdog, Windows native executable/shim launcher & process-tree teardown (`windowsHide: true`, `taskkill /T /F`), and delta telemetry (`adoption.harnesses`).

### Claude `claude-opus-5-6` usage

`claude` exposes preset slugs `claude-opus-5-6` ("Claude Opus 5.6"), `claude-sonnet-4-6`, `claude-opus-4-6`, `claude-haiku-4-5`, plus aliases `opus`, `sonnet`, and `haiku` (alongside options from `~/.claude/settings.json`). `claude-opus-5-6`, `claude-sonnet-4-6`, `claude-opus-4-6`, `opus`, and `sonnet` support `effort` in `low | medium | high | xhigh | max`; `claude-haiku-4-5` / `haiku` support `low | medium | high`. Omit `model` to inherit the local Claude CLI/settings default.

```json
{
  "name": "spec-verifier",
  "harness": "claude",
  "model": "claude-opus-5-6",
  "effort": "high",
  "sandbox": "read-only",
  "brief": "Audit server/worktree.mjs and server/runtime.mjs for retention edge cases. Post `@coordinator [done] <findings with file:line>`."
}
```

Inspect live Claude model availability via `codex_swarm{action:"models", harness:"claude"}`.

### Recommended role routing (general)

| Agent / Harness | Best-fit tasks | Notes |
| --- | --- | --- |
| **Built-in subagent** (`invoke_subagent`) | Fast web & doc research, frontier/design exploration, spec drafting, cross-checking & synthesis | Fastest turnaround and lowest token overhead for research/design. |
| **`omp`** | General coding, rapid prototyping, data extraction/ETL, focused codebase reading & reviews | Best speed-to-token ratio among swarm harnesses for parallel implementation and read-only audits (`effort` defaults to `max`). |
| **`claude`** | Rigorous verification, test/ablation writing, evidence archiving, spec compliance & `claude-mem`-aware work | Supports `claude-opus-5-6`; `read-only` disables `Bash` (uses `Read`/`Glob`/`Grep` + `claude-mem` read tools); `workspace-write` allows `Bash` + edits. |
| **`codex`** | Shell-heavy multi-directory scanning, deep iterative debugging, complex build/test/fix loops, HF/local open-weight workers | Native read-only shell sandbox + Hugging Face / local OpenAI-compatible `modelProvider` support. |
| **`pi`** | Lightweight general-purpose RPC worker | Lean alternative when spreading load across harnesses. |
| **`dsh`** | DeepSeek-native coding, analysis, and parallel audits | Native harness for `deepseek-flash` / `deepseek-v4-flash` / `deepseek-v4-pro` (+ custom headless profile models); `--session-id` resume, no live steer or session fork. |

## Codex Model Providers (Hugging Face & Local Servers)

Codex workers support custom OpenAI Responses-compatible providers (`wire_api = "responses"`) on both persistent `app-server` and `pure: true` (`-c model_provider=...` overrides, with secrets injected strictly through child `env` and never placed on CLI `argv` or persisted to disk):

| Provider (`modelProvider`) | Aliases / Prefixes | Default Base URL (Env Override) | Auth & Notes |
| --- | --- | --- | --- |
| `hf` | `huggingface`, `hf/...`, `hf:...`, `huggingface/...`, `huggingface:...` | `https://router.huggingface.co/v1` (`HF_BASE_URL`) | Remote (required token): resolves lazily from `HF_TOKEN` -> `HUGGINGFACE_HUB_TOKEN` -> `$HF_HOME/token` or `~/.cache/huggingface/token`. Default model when omitted: `openai/gpt-oss-120b`. |
| `ollama` | `ollama/...` | `http://127.0.0.1:11434/v1` (`OLLAMA_BASE_URL`) | Local opt-in; no token required; explicit `model` required. |
| `lmstudio` | `lmstudio/...` | `http://127.0.0.1:1234/v1` (`LMSTUDIO_BASE_URL`) | Local opt-in; no token required; explicit `model` required. |
| `local` | `local/...` | `http://127.0.0.1:8000/v1` (`LOCAL_LLM_BASE_URL`) | Local opt-in (e.g. vLLM, llama.cpp, SGLang); optional `LOCAL_LLM_API_KEY`; explicit `model` required. |
| *(default)* | `openai`, `default`, or omitted | Codex built-in OpenAI provider | Standard Codex catalog. |

Curated Hugging Face presets (`codex_swarm{action:"models", modelProvider:"hf"}`):
- `hf/openai/gpt-oss-120b` (auto-routed; default when `modelProvider: "hf"` is given without `model`)
- `hf/openai/gpt-oss-20b` (auto-routed)
- `hf/openai/gpt-oss-120b:cerebras` (pinned to Cerebras)
- `hf/openai/gpt-oss-120b:fireworks-ai` (pinned to Fireworks AI)
- `hf/openai/gpt-oss-120b:together` (pinned to Together AI)

**Examples:**

```json
// 1) Hugging Face worker via prefixed slug (with backend pin)
{
  "name": "oss-audit",
  "harness": "codex",
  "model": "hf/openai/gpt-oss-120b:cerebras",
  "effort": "high",
  "sandbox": "read-only",
  "brief": "Audit tests/v08-providers.test.mjs for missing edge cases. Post `@coordinator [done] <findings>`."
}
```

```json
// 2) Hugging Face worker via explicit modelProvider + pure zero-memory mode
{
  "name": "oss-pure",
  "harness": "codex",
  "modelProvider": "hf",
  "model": "openai/gpt-oss-20b",
  "pure": true,
  "sandbox": "read-only",
  "brief": "Review uncommitted git diff and report bugs with file:line citations."
}
```

```json
// 3) Opt-in local Ollama or OpenAI-compatible worker
{
  "name": "local-proto",
  "harness": "codex",
  "model": "ollama/qwen2.5-coder:32b",
  "sandbox": "workspace-write",
  "brief": "Implement helper in src/util.mjs and run `node --test`. Post `@coordinator [done] <summary>`."
}
```

**Provider rules:**
- Effort for custom Codex providers clamps to `low` / `medium` / `high` (`xhigh`/`max` clamp to `high`).
- Passing a conflicting prefix and `modelProvider` (e.g. `model: "hf/..."` with `modelProvider: "ollama"`) fails fast with `PROVIDER_CONFLICT`.
- Cross-provider `fork` is not allowed on Codex; spawn a fresh worker instead.
- Switching an existing Codex worker to a different `modelProvider` via `codex_worker_control{action:"model"}` requires `resetThread: true` (or use `codex_worker_control{action:"reset_thread", name, model, modelProvider}`).

### Pure zero-memory workers (`pure: true`)

Pass `pure: true` on `codex_worker_add` — or `defaultPure: true` on `codex_swarm{action:"title"}` (or `CODEX_SWARM_PURE=1`) — to launch a clean, zero-memory session (e.g. for Codex: `codex exec --ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins`).

- Zero `claude-mem` memories, zero hooks, zero plugins, zero user `config.toml` / `.rules` injection, and no `## Worker Rules` injection.
- Routing-group models (`auto/*`, `group/*`) and `-p <profile>` are incompatible with `--ignore-user-config`: omit `model`, pass a direct model slug, or use a custom provider (`hf/...`, `ollama/...`, etc.).
- Pure workers are strictly one-shot (`canResume: false`, cannot be forked, model-swapped, or thread-reset).

### Custom rules & distillation

Personal overrides live in gitignored `rules/AGENTS.local.md` (`trigger: always_on`) and take precedence over generic routing/orchestration defaults while surviving plugin updates. Proactively distill reusable user preferences via `codex_rules{action:"add", rule:"...", title:"...", scope:"coordinator"|"worker"}` (concise, deduplicated). Users can also edit directly in `rules/AGENTS.local.md` or the Dashboard's "Custom Rules" view. An optional `## Worker Rules` section is injected into non-pure workers only.

## Workspaces, safe worktree retention, and integration

- `workspace: "inherit"` (default) defaults `sandbox` to `"read-only"`.
- **Automatic write isolation**: when 2+ write-capable workers (`workspace-write` / `danger-full-access`) target the same Git repository (with `HEAD`), they automatically isolate into managed Git worktrees (`autoWorktree: true`, branch `swarm/<shortId>/<name>`) using non-blocking async Git spawns. Outside Git (or unborn `HEAD`), concurrent writers serialize automatically via `.budget.lock`. Pass `allowSharedCheckout: true` only when shared editing is intentional and safe.
- **Safe worktree retention by default**:
  - `codex_worker_control{action:"kill"}` and `codex_swarm{action:"delete"}` inspect every managed worktree before removal (`inspectWorktreeRetentionAsync`).
  - Clean worktrees (0 commits ahead of `baseCommit`) and worktrees already integrated cleanly (with no turns since) are removed instantly via rename-aside to `.data/worktrees/.trash/` + background delete + `git worktree prune` + `git branch -D swarm/...`.
  - Worktrees with **uncommitted/untracked edits (`dirty`)**, **unintegrated commits ahead (`commitsAhead > 0`)**, or **unknown status** (fail-closed) are **safely retained** on disk and returned in `retainedWorktrees`!
  - Pass **`discard: true`** on `codex_worker_control{action:"kill", name, discard:true}` or `codex_swarm{action:"delete", swarmId, discard:true}` only when you intentionally want to wipe unintegrated worktrees.
  - **`codex_swarm{action:"delete", swarmId}` strictly requires an explicit `swarmId`** (refuses to guess the active swarm and rejects mismatched `contextId`).
- **Cleaning retained worktrees & trash (`prune_worktrees`)**:
  - `codex_swarm_ops{action:"prune_worktrees"}` (pass `swarmId` or `contextId` to scope to one swarm, or omit both to sweep all swarms) cleans `.data/worktrees/.trash` and safe/clean retained worktrees while skipping active workers' worktrees and protecting dirty/commits-ahead worktrees (`force: false` default).
  - Pass `codex_swarm_ops{action:"prune_worktrees", swarmId:"<id>", force:true}` to forcefully discard all non-active retained worktrees and prune Git refs.
- **Atomic integration workflow**:
  1. Wait until authors are `waiting` or `stopped`.
  2. Run `codex_swarm_ops{action:"merge_check"}` (read-only pairwise overlap check).
  3. Preview with `codex_swarm_ops{action:"integrate", dryRun: true}`, then apply with `codex_swarm_ops{action:"integrate"}` (`strategy: "patch"` copies tracked binary diffs + untracked files with permissions; `strategy: "merge"` merges pinned commit SHAs via `git merge --no-ff` with target `HEAD` stability verification and automatic rollback on failure).
  4. Verify the combined result via a worker before killing worktree authors.

## Thread reset, `policy_blocked`, `maxPeerWakes`, and reliability

- **`policy_blocked` (`cyberPolicy`) & `reset_thread`**:
  - Safety/cyber policy refusals are classified as `policy_blocked` (`retryable: false`). The worker is marked `policyBlocked: true`, peer wakeups and auto-reping pause automatically, and `monitor` posts `@coordinator [policy] ...`.
  - Recover an idle (`waiting`/`stopped`) non-pure worker without losing its worktree, board history, transcript, or channels:
```json
{
  "action": "reset_thread",
  "name": "auditor",
  "model": "hf/openai/gpt-oss-120b",
  "effort": "high",
  "reason": "Recover from cyberPolicy refusal on fresh thread"
}
```
  - You can also reset a thread while switching Codex providers via `codex_worker_control{action:"model", name:"auditor", model:"hf/openai/gpt-oss-120b", resetThread:true}`.
  - Workers can likewise call dynamic `swarm{action:"reset_thread", name:"<helper>"}` for helpers they added.
- **Board routing & `maxPeerWakes`**:
  - `@name`, `@group`, `@#channel`, `@all` wake recipients (live steer if working, fresh turn if idle). Cite posts by `#seq`.
  - Use area channels (`codex_swarm_ops{action:"channel", op:"create"}`) for 8+ workers or 2+ independent areas.
  - **Peer ping-pong circuit breaker**: consecutive idle peer-to-peer wakeups per worker are capped (default `6`, configurable per swarm via `codex_swarm{action:"title", maxPeerWakes: 1..50}` or globally via `CODEX_SWARM_MAX_PEER_WAKES`; live steers do not increment the streak). When tripped, `monitor` escalates to `@coordinator [stall]`; any coordinator post resets the streak.
- **Retries, quota, and watchdog**:
  - Transient `429`/5xx/routing/disconnect errors auto-retry with jitter backoff. **Hard quota (`usageLimitExceeded`, `usage cap reached`, `insufficient_quota`, `credit balance is too low`) fails fast with 0 short retries** — hot-swap the model/provider with `codex_worker_control{action:"model"}`.
  - **Non-destructive hung-worker watchdog**: warns `@coordinator [warn]` without killing workers if an unclosed interactive-looking command (`python -i`, `sys.stdin`, `stty -echo`) lingers past `CODEX_SWARM_INTERACTIVE_WARN_MS` (default `60000` ms) or a working worker is silent past `CODEX_SWARM_SILENCE_WARN_MS` (default `900000` ms / 15m).
- **Waiting**: park with `codex_swarm_wait{since}` (up to 145s over MCP) or one background CLI watcher (`node server/mcp-server.mjs --cli codex_swarm_wait '{"swarmId":"<id>","since":<N>,"timeoutSec":1800}'`).

## Telemetry & `app_get_telemetry`

Codex Swarm v0.8 writes Schema v3 daily ledgers under `.data/telemetry/` (`turns-YYYY-MM-DD.jsonl` and `ops-YYYY-MM-DD.jsonl`):

- **Accurate per-turn delta accounting (`usageIsDelta: true`)**: multi-turn workers record exact per-turn token deltas (with backward-compatible delta reconstruction for legacy cumulative records), eliminating multi-turn double-counting.
- **Rich breakdowns**: tracks `adoption.harnesses`, `providers` & `providerTokens`, `policyBlocked`, `latencyMs` (`durationP50`/`P90`/`P95`, `coldStartP50`/`P90`, `queueDelayP50`/`P90`), `tokens` (`inputTokens`, `cachedTokens`, `uncachedInputTokens`, `outputTokens`, `reasoningTokens`, `cacheHitRate`), `hygiene`, `ops.wireBytes`, secret-redacted `ops.errorMessages`, and `anomalies`.
- **Log compaction**: `codex_telemetry{action:"compact", dryRun?, minBytes?}` compresses inactive worker transcripts, event logs, and aged `ops-YYYY-MM-DD.jsonl` files (older than today UTC) to `.jsonl.gz` (default threshold 256 KiB / `CODEX_SWARM_COMPRESS_MIN_BYTES`).
- **MCP & CLI usage**:
  - `codex_telemetry{action:"summary", days:7, format:"text"|"json"}` (`days: 0` for all history)
  - `codex_telemetry{action:"compact", dryRun:true}` / `codex_telemetry{action:"backfill"}`
  - CLI shortcuts: `node server/mcp-server.mjs --cli telemetry '{"days":7}'` and `--cli compact_logs '{"dryRun":true}'`
- **Dashboard Telemetry view (`app_get_telemetry`)**:
  - The Dashboard's top-level **Telemetry** tab calls the app-only tool `app_get_telemetry{action:"summary"|"compact", days?, dryRun?, minBytes?}` to render `24h` / `7d` / `30d` / `All` KPI cards (Turns, Success Rate, Cache Hit Rate, Tokens In/Out & Reasoning, Latency p50/p90, Disk Footprint), bar breakdowns (Outcomes, Error Breakdown, Harnesses, Providers, Top MCP Error Messages), Anomalies, and one-click **Compact Logs**.

## Cross-Swarm Federation (Antigravity Native `/swarm` <-> Codex Swarm)

Coordinate a native Antigravity `/swarm` and a Codex Swarm together safely with zero writes to Antigravity's internal files and strict anti-loop guarantees.

### Architecture & Security Invariants

- **Strictly READ-ONLY on Antigravity**: `server/cross-swarm.mjs` only reads `<appDataDir>/brain/<conversationId>/.system_generated/swarm/` (`board.jsonl`, `members.json`, `swarm.json`, `plan.json`; `appDataDir` defaults to `AGY_APP_DATA_DIR` or `~/.gemini/antigravity`). It **never** writes, creates, or modifies any file in Antigravity's directory.
- **Durable Codex-side state**: link state and cursors live in `<sessionDir>/native-bridge.json` (atomic with `.bak`); outbound relay entries live in `<sessionDir>/native-outbox.jsonl`.
- **Loop-proof protocol**:
  - Inbound (`sync_native`) skips posts with `originSystem: "codex-swarm"`, `[codex-relay:` markers, or existing `[agy:#<seq> @agy:<agent>]` provenance prefixes, and deduplicates via `mirroredNativeSeqs`.
  - Outbound (`enqueueOutbound`) skips `kind: "federated"`, `origin.system === "antigravity"`, `agy:`/`native:` senders, `[agy:#...` provenance prefixes, `[codex-relay:` markers, and duplicate `codexSeq`.

### Cross-Swarm Mention Routing

| Direction | Syntax in Message | Resulting Delivery |
| --- | --- | --- |
| **Antigravity -> Codex** (pulled by `sync_native`) | `@codex:<worker>`, `@cs:<worker>`, `@codex:#<channel>`, `@codex:all`, `@codex:#main`, `[handoff]`, `[codex-sync]` (or all posts when `mirrorAll: true`) | Mirrored onto the Codex board as `agent: "agy:<agent>"` (or `"coordinator"` with `useCoordinatorAgent: true`), `kind: "federated"`, text `[agy:#<seq> @agy:<agent>] <rewritten>` (`@codex:<w>` -> `@<w>`, `@codex:#<ch>` -> `@#<ch>`, `@codex:all` -> `@all`), waking targeted Codex workers. |
| **Codex -> Antigravity** (auto-enqueued to `native-outbox.jsonl`) | `@agy:<worker>`, `@native:<worker>`, `@agy:all`, `@native:all` | Automatically queued in `native-outbox.jsonl` with ready-to-post `relayText`: `@<target> [codex-relay:#<seq> from @<worker>] <message>`. Also immediately wakes `codex_swarm_wait` so the coordinator can relay without polling. |

### Coordinator Federation Workflow

1. **Link the Codex swarm** to the active Antigravity conversation's native `/swarm` (cursor initializes to current native `head` unless `fromSeq` is passed, preventing replay of old history):
```json
// codex_swarm_ops
{
  "action": "link_native",
  "swarmId": "<codex-swarm-id>",
  "conversationId": "<antigravity-conversation-id>",
  "channel": "main",
  "mirrorAll": false
}
```
   *(Pass `nativeSwarmDir` instead of `conversationId` if using a custom path, or `fromSeq: 0` to inspect from post `#1`.)*
2. **Sync inbound messages** from Antigravity to Codex (run whenever native peers post `@codex:` / `[handoff]` asks):
```json
// codex_swarm_ops
{
  "action": "sync_native",
  "swarmId": "<codex-swarm-id>"
}
```
   *(Optional: `limit`, `mirrorAll`, `channel`, `useCoordinatorAgent: true`.)*
3. **Wait & monitor**:
   - Park on `codex_swarm_wait{since}` — it wakes on `@coordinator` posts **and** whenever any Codex worker posts `@agy:<target>` or `@native:<target>`.
   - Inspect live native swarm roster, head, cursor, and pending outbox count anytime with `codex_swarm_ops{action:"native_status", swarmId:"<codex-swarm-id>"}`.
4. **Relay outbound messages** from Codex to Antigravity using Antigravity's sanctioned `post_message` tool:
   - Pull pending entries:
```json
// codex_swarm_ops
{
  "action": "pull_native_outbox",
  "swarmId": "<codex-swarm-id>",
  "limit": 50
}
```
   - For each returned `entry`, call Antigravity's native `post_message` tool with `text: entry.relayText`.
   - Acknowledge relayed entries so they are never duplicated:
```json
// codex_swarm_ops
{
  "action": "ack_native_outbox",
  "swarmId": "<codex-swarm-id>",
  "upToId": 3
}
```
   *(Pass `ids: [1, 2]` to acknowledge non-contiguous entries.)*
5. **Direct federated injection** (optional): `codex_post_message` accepts optional `fromAgent` and `originSystem` (e.g. `fromAgent: "auditor-neon"`, `originSystem: "antigravity"`) to attribute an explicit federated post on the Codex board.
6. **Unlink when done**: `codex_swarm_ops{action:"unlink_native", swarmId:"<codex-swarm-id>"}` removes `native-bridge.json` while preserving `native-outbox.jsonl` audit history.
7. **Dashboard visibility**: linked swarms display an `AGY` badge (with pending outbox count), a read-only Antigravity Native Swarm card on Overview (members, head/cursor, outbox), native `plan.json` fallback when no local plan exists, and `AGY` badges on federated board posts.

## Completion & Cleanup

1. Verify integrated changes and post `[done] <summary>` with no `@mentions` via `codex_post_message`.
2. Delete obsolete swarms with explicit `codex_swarm{action:"delete", swarmId:"<id>"}` (add `discard: true` only if intentionally discarding unintegrated worktrees).
3. Periodically reclaim space with `codex_swarm_ops{action:"prune_worktrees"}` and `codex_telemetry{action:"compact"}`.
