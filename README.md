# Codex Swarm v0.8

Codex Swarm is an Antigravity plugin for orchestrating parallel local peer workers across **Codex (`codex`)**, **Claude Code (`claude`)**, **Pi (`pi`)**, **Oh My Pi (`omp`)**, and **DeepSeek Harness (`dsh`)** using a **Zero-DAG native-swarm architecture** — combining a shared `#seq` board & local Unix-socket / Windows named-pipe **Board Bridge**, **Codex Model Providers** (Hugging Face Inference Providers + opt-in local OpenAI-compatible servers), **Antigravity Native `/swarm` <-> Codex Swarm cross-swarm federation**, **safe Git worktree retention & atomic integration**, **`reset_thread` & `policy_blocked` recovery**, **Windows native launcher/teardown hardening**, **pure zero-memory mode**, **cross-process 1–64 concurrency control**, **accurate per-turn delta telemetry + Telemetry UI**, and a **session-bound live dashboard**.

## Key Features

- **Multi-harness peer workers (`harness: "codex" | "claude" | "pi" | "omp" | "dsh"`)**:
  - `codex`: persistent `codex app-server` v2 with in-process `dynamicTools`, custom `modelProvider` routing, and `codex exec` pure mode.
  - `claude`: `claude -p --input-format stream-json --output-format stream-json` with local stdio MCP Board Bridge (`post_message`, `read_board`, `swarm`), preset support for **`claude-opus-5-6`**, `claude-sonnet-4-6`, `claude-opus-4-6`, `claude-haiku-4-5`, and aliases (`opus`, `sonnet`, `haiku`), `ENABLE_TOOL_SEARCH=false` cache stability, foreign provider secret stripping, live stdin steering, `--resume`/`--fork-session`, and pure mode.
  - `pi` & `omp`: persistent JSONL RPC (`pi --mode rpc` / `omp --mode=rpc --no-ui`) with shared `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, session forking (header-rewritten session cloning for `omp`), `omp` default `effort: "max"`, and pure mode.
  - `dsh`: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model`), `--permission-mode` / `--add-dir` worktree support, `--session-id` resume, `deepseek-flash` / `deepseek-v4-flash` / `deepseek-v4-pro` (+ custom headless profile models), and pure mode.
- **Codex Model Providers — Hugging Face Inference Providers & Opt-In Local Presets**:
  - **Hugging Face (`hf`, alias `huggingface`)**: routes Codex workers (both persistent `app-server` and `pure: true` via `-c model_provider=...`) through `https://router.huggingface.co/v1` (`HF_BASE_URL` override, `wire_api = "responses"`). Curated presets include `hf/openai/gpt-oss-120b` (default for `modelProvider: "hf"`), `hf/openai/gpt-oss-20b`, `hf/openai/gpt-oss-120b:cerebras`, `hf/openai/gpt-oss-120b:fireworks-ai`, and `hf/openai/gpt-oss-120b:together`, plus any `hf/<org>/<model>[:<backend>]` slug. Auth resolves lazily from `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, or `$HF_HOME/token` / `~/.cache/huggingface/token` — injected strictly via child `env`, never logged, persisted, or passed on CLI `argv`.
  - **Opt-in local OpenAI-compatible presets**: `ollama` (`http://127.0.0.1:11434/v1`, `OLLAMA_BASE_URL`), `lmstudio` (`http://127.0.0.1:1234/v1`, `LMSTUDIO_BASE_URL`), and `local` (`http://127.0.0.1:8000/v1`, `LOCAL_LLM_BASE_URL`, optional `LOCAL_LLM_API_KEY`) via `ollama/<model>`, `lmstudio/<model>`, `local/<model>`, or `modelProvider` + `model`.
- **Antigravity Native `/swarm` <-> Codex Swarm Cross-Swarm Federation**:
  - Strictly **read-only** on Antigravity's `.system_generated/swarm/` (`board.jsonl`, `members.json`, `swarm.json`, `plan.json`); all federation state lives in the Codex swarm session directory (`native-bridge.json` + `native-outbox.jsonl`).
  - Controlled via `codex_swarm_ops` actions `link_native`, `unlink_native`, `native_status`, `sync_native`, `pull_native_outbox`, and `ack_native_outbox` (plus optional `fromAgent`/`originSystem` on `codex_post_message`).
  - Loop-proof cross-swarm routing: native posts mentioning `@codex:<worker>`, `@cs:<worker>`, `@codex:#<channel>`, `@codex:all` (or `[handoff]` / `[codex-sync]`) mirror to Codex with `[agy:#<seq> @agy:<agent>]` provenance; Codex posts mentioning `@agy:<worker>`, `@native:<worker>`, or `@agy:all` enqueue formatted `[codex-relay:#<seq> from @<worker>]` entries in the durable outbox and wake `codex_swarm_wait` for sanctioned relay via Antigravity's `post_message`.
- **Safe Worktree Retention, Async Git Isolation & Atomic Integration**:
  - Concurrent Git writers auto-isolate into managed Git worktrees (`autoWorktree: true`) using non-blocking async Git spawns; non-Git writers serialize automatically via `.budget.lock`.
  - **Safe worktree retention by default**: `codex_worker_control{action:"kill"}` and `codex_swarm{action:"delete"}` retain any dirty, commits-ahead, or status-unknown managed worktree (reported in `retainedWorktrees`) instead of silently destroying unintegrated work. Pass `discard: true` to explicitly wipe unintegrated worktrees, or run `codex_swarm_ops{action:"prune_worktrees", force?: true}` to clean `.trash` and retained worktrees.
  - `codex_swarm{action:"delete"}` strictly requires an explicit `swarmId` (refusing to guess the active swarm) and enforces `contextId` matching.
  - Pre-flight `merge_check` + atomic `integrate` (`patch` / `merge`, `dryRun`) with pinned commit SHAs, target `HEAD` stability checks, and automatic rollback on conflict.
- **Thread Reset, `policy_blocked` Recovery & Watchdog**:
  - Safety/policy refusals (`cyberPolicy`) are classified as `policy_blocked` (non-retryable), pause peer wakeups and auto-reping, and notify `@coordinator [policy]`.
  - `codex_worker_control{action:"reset_thread"}` drops a stale or policy-blocked thread (optionally changing `model`, `modelProvider`, or `effort`) while keeping the worker's worktree, board history, transcript, and channels intact.
  - Hard-quota (`usageLimitExceeded` / `credit balance is too low`) 0-retry fail-fast, per-swarm configurable `maxPeerWakes` (1–50, default 6) peer ping-pong circuit breaker, and a non-destructive hung-command / silence watchdog (`CODEX_SWARM_INTERACTIVE_WARN_MS`, `CODEX_SWARM_SILENCE_WARN_MS`).
- **Windows Native Launcher, Teardown & Persistence Hardening**:
  - Resolves real Windows executables (`.exe`/`.com`/`.cmd`/`.bat`; never executes extensionless npm shims), locates vendored native `codex.exe`, unwraps npm `.cmd` shims directly to `node <entry.js>` to avoid `cmd.exe` argv mangling, hides child consoles (`windowsHide: true`), spills long prompts to private `0600` temp files, tears down full process trees (`taskkill /PID <pid> /T /F` on Windows; `SIGINT` -> `SIGKILL` on POSIX), uses Windows named pipes (`\\.\pipe\codex-swarm-bridge-...`) for Board Bridge, and hardens JSON state with atomic tmp+rename retry + `.bak` backups and reserved device-name guards.
- **Clean zero-memory `pure: true` mode & Personal custom rules (`rules/AGENTS.local.md`)**:
  - Zero-memory one-shot sessions across all 5 harnesses (including Codex provider `-c` overrides with secret-free argv).
  - Gitignored machine-local overrides (`trigger: always_on`, preserved across plugin updates), managed via `codex_rules` or the Dashboard's Custom Rules view, with optional `## Worker Rules` injected into non-pure workers only.
- **Accurate Delta Telemetry & Session-Bound Dashboard v0.8**:
  - Schema v3 per-turn **delta** token accounting (`usageIsDelta: true`) preventing multi-turn double-counting, with per-harness and per-provider breakdowns, `policyBlocked` counts, queue/cold-start latency, wire-byte tracking, secret-redacted top MCP error messages, and gzip compaction of aged `ops-*.jsonl` files alongside transcripts/events (`codex_telemetry` & `app_get_telemetry`).
  - Live Dashboard with `stateRev`/`ifNoneMatchRev` conditional polling, top-level **Telemetry** view (`24h`/`7d`/`30d`/`All` KPIs, breakdowns, anomalies, one-click Compact Logs), Harness & Provider readiness strip, searchable per-harness Model Picker (`hf/...`, `claude-opus-5-6`, custom slugs), Reset Thread / Safe Kill / Kill & Discard controls, and Antigravity `AGY` federation overview card & badges.

## Quick Verification

```bash
npm --prefix ui run build
node --experimental-vm-modules --test tests/v06.test.mjs tests/v07-multi-harness.test.mjs tests/v07-dsh.test.mjs tests/v07-rules.test.mjs tests/v08-providers.test.mjs tests/v08-telemetry.test.mjs tests/v08-cross-swarm.test.mjs tests/v08-upgrade.test.mjs
```

On POSIX shells (bash/zsh), you can also run the v0.8 suite directly with `node --experimental-vm-modules --test tests/v08-*.test.mjs`.
