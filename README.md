# Codex Swarm v0.8.2

Codex Swarm is an Antigravity plugin for coordinating local Codex, Google Gemini CLI, Claude Code, Pi, Oh My Pi (OMP), and DeepSeek Harness (DSH) workers. Its Zero-DAG architecture lets peers coordinate directly on a shared `#seq` board through native tools or a local Board Bridge. You can isolate concurrent edits in Git worktrees, manage up to 64 concurrent workers, and follow progress and token usage in the live dashboard.

## New in v0.8.2 · Google Gemini

Choose the worker process with `harness`. For a Codex worker, choose the model service with `modelProvider`.

| Route | Example fields for `codex_worker_add` | Setup |
| --- | --- | --- |
| Native Gemini CLI | `"harness": "gemini", "model": "gemini-4-neon"` | Install and authenticate `@google/gemini-cli`. Set `CODEX_SWARM_GEMINI_BIN` if `gemini` is outside `PATH`. |
| Gemini via Codex | `"harness": "codex", "modelProvider": "gemini", "model": "gemini-2.5-pro"` | Set `GEMINI_API_KEY` or `GOOGLE_API_KEY` in the server environment. Use a Responses-compatible endpoint. |

The native harness streams JSON, resumes sessions and queues follow-ups while busy. The Codex provider accepts `gemini/<id>` and `google/<id>` on persistent and `pure: true` workers.

**Check endpoint compatibility.** A malformed URL reports `invalid-url`. The `ready` status confirms that the URL passed local validation and a key is present. Google's default Chat Completions URL also sets `requiresResponsesGateway: true`. Verify `/responses` support or point `CODEX_SWARM_GEMINI_BASE_URL` (fallback `GEMINI_OPENAI_BASE_URL`) at a trusted Responses-compatible gateway. See [Gemini setup and examples](skills/codex-swarm/references/providers.md#google-gemini) for validation, system settings and session resets.

## Key Features

- **Phase A Token Optimizations (`v0.8.1`, backward-compatible defaults)**:
  - **Opt-in trigger-focused wakeups (`wakeupContext: "triggers"`)** deliver triggering posts and a `#main` index of up to 1.5 KB while preserving worker briefs. **Compact board reads** support `compact`, `summary`, `maxPostChars`, `maxTotalBytes`, and backward paging with `beforeSeq`. Fetch UTF-8 windows directly from `board.jsonl` with `offsetBytes` and `maxBytes`.
  - **Routing envelopes and Markdown-aware mention parsing** keep `@handles` and `@#main` inside inline code or fenced blocks from waking workers or blocking `[done]` closeouts.
  - **Single canonical worker tool manifest (`server/worker-tools-manifest.mjs`)** across Codex, Gemini, Claude, DSH, Pi and OMP for deterministic prompt-cache order, plus **slimmed always-on `rules/AGENTS.md`** (`~2 KB`) and **progressive-disclosure `SKILL.md` + `references/`** (`~6 KB` core).
  - **Waste & accuracy fixes**: late-start cancellation, bounded retry replay, custom-provider effort clamp ordering, spurious stall re-ping guard, driver `supportsSteer` accuracy (DSH never counted as steered), no-op `switchModel` short-circuit, opt-in `maxTurnTokens`/`maxTurnDurationMs` guardrails, and compact CLI-safe coordinator tool replies.
- **Multi-harness peer workers (`harness: "codex" | "gemini" | "claude" | "pi" | "omp" | "dsh"`)**
  - `codex`: persistent `codex app-server` v2 with `dynamicTools`, custom `modelProvider` routing, and `codex exec` pure mode.
  - `gemini` runs `gemini --output-format stream-json` with stdin prompts, sandbox-specific approval modes, a temporary MCP Board Bridge configuration, `--resume` and one-shot pure mode.
  - `claude`: `claude -p --input-format stream-json --output-format stream-json` with local MCP Board Bridge, **`claude-opus-5-6`** / `claude-sonnet-4-6` / `claude-opus-4-6` / `claude-haiku-4-5` + aliases, `ENABLE_TOOL_SEARCH=false`, foreign secret stripping, awaited stdin steering, `--resume`/`--fork-session`, and pure mode.
  - `pi` & `omp`: persistent JSONL RPC with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, session forking (`omp` defaults `effort: "max"`), and pure mode.
  - `dsh`: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model`), `--add-dir` worktree support, `--session-id` resume, `deepseek-flash`/`deepseek-v4-flash`/`deepseek-v4-pro`, and pure mode.
- **Codex Model Providers**
  - **Google Gemini** (`gemini` or `google`) accepts curated presets and custom IDs such as `gemini/gemini-4-neon`. Provider effort is limited to `low`, `medium` or `high`. Set `resetThread: true` to change providers on an existing Codex thread.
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
  - [Providers and harnesses](skills/codex-swarm/references/providers.md) — Gemini CLI, Gemini via Codex, HF Inference Providers, local servers and other harnesses
  - [skills/codex-swarm/references/cross-swarm.md](skills/codex-swarm/references/cross-swarm.md) — Antigravity Native `/swarm` <-> Codex Swarm federation protocol
  - [skills/codex-swarm/references/tools-and-telemetry.md](skills/codex-swarm/references/tools-and-telemetry.md) — Full tool schemas, Phase A token optimization & Telemetry v3.1

## Quick Verification

```bash
npm --prefix ui run build
node --experimental-vm-modules --test tests/v06.test.mjs tests/v07-multi-harness.test.mjs tests/v07-dsh.test.mjs tests/v07-rules.test.mjs tests/v08-providers.test.mjs tests/v08-telemetry.test.mjs tests/v08-cross-swarm.test.mjs tests/v08-upgrade.test.mjs tests/v081-token-opt.test.mjs tests/v082-gemini.test.mjs
```

On POSIX shells (bash/zsh), you can run the v0.8 suites directly with `node --experimental-vm-modules --test tests/v08*.test.mjs`.
