# Codex Swarm v0.8.1

Codex Swarm is an Antigravity plugin for orchestrating parallel local peer workers across **Codex (`codex`)**, **Claude Code (`claude`)**, **Pi (`pi`)**, **Oh My Pi (`omp`)**, and **DeepSeek Harness (`dsh`)** using a **Zero-DAG native-swarm architecture** — combining a shared `#seq` board & local Unix-socket / Windows named-pipe **Board Bridge**, **Codex Model Providers** (Hugging Face Inference Providers + opt-in local OpenAI-compatible servers), **Antigravity Native `/swarm` <-> Codex Swarm cross-swarm federation**, **Phase A token optimizations**, **safe Git worktree retention & atomic integration**, **`reset_thread` & `policy_blocked` recovery**, **Windows native launcher/teardown hardening**, **pure zero-memory mode**, **cross-process 1–64 concurrency control**, **Telemetry v3.1 + Telemetry UI**, and a **session-bound live dashboard**.

## Key Features

- **Phase A Token Optimizations (`v0.8.1`, backward-compatible defaults)**:
  - **Opt-in trigger-focused wakeups (`wakeupContext: "triggers"`)** deliver triggering posts and a `#main` index of up to 1.5 KB while preserving worker briefs. **Compact board reads** support `compact`, `summary`, `maxPostChars`, `maxTotalBytes`, and backward paging with `beforeSeq`. Fetch UTF-8 windows directly from `board.jsonl` with `offsetBytes` and `maxBytes`.
  - **Routing envelopes and Markdown-aware mention parsing** keep `@handles` and `@#main` inside inline code or fenced blocks from waking workers or blocking `[done]` closeouts.
  - **Single canonical worker tool manifest (`server/worker-tools-manifest.mjs`)** across Codex, Claude/DSH, and Pi/OMP for deterministic prompt-cache order, plus **slimmed always-on `rules/AGENTS.md`** (`~2 KB`) and **progressive-disclosure `SKILL.md` + `references/`** (`~6 KB` core).
  - **Waste & accuracy fixes**: late-start cancellation, bounded retry replay, custom-provider effort clamp ordering, spurious stall re-ping guard, driver `supportsSteer` accuracy (DSH never counted as steered), no-op `switchModel` short-circuit, opt-in `maxTurnTokens`/`maxTurnDurationMs` guardrails, and compact CLI-safe coordinator tool replies.
- **Multi-harness peer workers (`harness: "codex" | "claude" | "pi" | "omp" | "dsh"`)**:
  - `codex`: persistent `codex app-server` v2 with `dynamicTools`, custom `modelProvider` routing, and `codex exec` pure mode.
  - `claude`: `claude -p --input-format stream-json --output-format stream-json` with local MCP Board Bridge, **`claude-opus-5-6`** / `claude-sonnet-4-6` / `claude-opus-4-6` / `claude-haiku-4-5` + aliases, `ENABLE_TOOL_SEARCH=false`, foreign secret stripping, awaited stdin steering, `--resume`/`--fork-session`, and pure mode.
  - `pi` & `omp`: persistent JSONL RPC with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, session forking (`omp` defaults `effort: "max"`), and pure mode.
  - `dsh`: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model`), `--add-dir` worktree support, `--session-id` resume, `deepseek-flash`/`deepseek-v4-flash`/`deepseek-v4-pro`, and pure mode.
- **Codex Model Providers (Hugging Face & Opt-In Local Presets)**:
  - **Hugging Face (`hf`/`huggingface`)**: `https://router.huggingface.co/v1` (`HF_BASE_URL`), presets `hf/openai/gpt-oss-120b`, `hf/openai/gpt-oss-20b`, `:cerebras`, `:fireworks-ai`, `:together`, auth via `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, or `$HF_HOME/token` / `~/.cache/huggingface/token` (env-only, never logged or on argv).
  - **Local OpenAI-compatible presets**: `ollama`, `lmstudio`, and `local` (`OLLAMA_BASE_URL`, `LMSTUDIO_BASE_URL`, `LOCAL_LLM_BASE_URL`, optional `LOCAL_LLM_API_KEY`).
- **Antigravity Native `/swarm` <-> Codex Swarm Federation**:
  - Strictly **read-only** on Antigravity's `.system_generated/swarm/`; durable Codex-side `native-bridge.json` + `native-outbox.jsonl` (ack state survives `unlink_native` + re-`link_native`).
  - `codex_swarm_ops` actions `link_native`, `unlink_native`, `native_status`, `sync_native`, `pull_native_outbox`, `ack_native_outbox` with loop-proof `@codex:` / `@agy:` routing and Phase A `compact` / `includePosts` / `maxMirrorChars` payload caps.
- **Safe Worktree Retention, `reset_thread` & Windows Hardening**:
  - Concurrent Git writers auto-isolate via async Git spawns; `kill` and `delete` **safely retain** dirty/ahead worktrees unless `discard: true`, with `prune_worktrees` cleanup and explicit `swarmId` required on `delete`.
  - `policy_blocked` (`cyberPolicy`) fails fast and recovers cleanly via `codex_worker_control{action:"reset_thread"}` preserving worktree/board/transcript.
  - Windows native `.exe`/`.cmd` shim unwrapping (`windowsHide: true`), `taskkill /T /F` process-tree teardown, named-pipe Board Bridge, atomic `.bak` JSON persistence, and reserved device-name guards.
- **Telemetry v3.1 & Session-Bound Live Dashboard**:
  - Per-turn delta token accounting (`usageIsDelta: true`), terminal kill/abort ledger emission, `cacheCreationTokens`, `cacheHitRate`, `failedOrPausedUsage`, `avgPromptBytes`/`maxPromptBytes`, `topTokenConsumers`, `renderedBytes`/`rawBytes`, and gzip compaction of transcripts, events, and aged `ops-*.jsonl`.
  - Live Dashboard (`stateRev`/`ifNoneMatchRev` polling) with Global Fleet, Current Swarm, Custom Rules (`rules/AGENTS.local.md`), and **Telemetry** (`app_get_telemetry`) views, searchable multi-harness/HF model picker, safe Kill vs Kill & Discard, Reset Thread, and `AGY` federation cards.

## Documentation

- Always-on coordinator invariants: [rules/AGENTS.md](rules/AGENTS.md)
- Coordinator quick-start skill: [skills/codex-swarm/SKILL.md](skills/codex-swarm/SKILL.md)
- Progressive-disclosure references:
  - [skills/codex-swarm/references/providers.md](skills/codex-swarm/references/providers.md) — HF Inference Providers, local servers & multi-harness details
  - [skills/codex-swarm/references/cross-swarm.md](skills/codex-swarm/references/cross-swarm.md) — Antigravity Native `/swarm` <-> Codex Swarm federation protocol
  - [skills/codex-swarm/references/tools-and-telemetry.md](skills/codex-swarm/references/tools-and-telemetry.md) — Full tool schemas, Phase A token optimization & Telemetry v3.1

## Quick Verification

```bash
npm --prefix ui run build
node --experimental-vm-modules --test tests/v06.test.mjs tests/v07-multi-harness.test.mjs tests/v07-dsh.test.mjs tests/v07-rules.test.mjs tests/v08-providers.test.mjs tests/v08-telemetry.test.mjs tests/v08-cross-swarm.test.mjs tests/v08-upgrade.test.mjs tests/v081-token-opt.test.mjs
```

On POSIX shells (bash/zsh), you can run the v0.8 suites directly with `node --experimental-vm-modules --test tests/v08*.test.mjs`.
