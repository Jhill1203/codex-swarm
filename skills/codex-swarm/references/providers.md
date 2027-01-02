# Codex Swarm — Providers & Multi-Harness Reference

Back to [SKILL.md](../SKILL.md).

## Multi-Harness Architectures (`harness`)

All 5 harnesses share one `#seq` board, area channels, `.budget.lock` (1–64 global concurrency), automatic Git worktree isolation, peer ping-pong circuit breaker (`maxPeerWakes`, default 6), stall & hung-worker watchdog, Windows native executable/shim launcher & process-tree teardown (`windowsHide: true`, `taskkill /T /F`), and Telemetry v3.1.

- **`codex`** (default): persistent `codex app-server` v2 with in-process `dynamicTools` from `server/worker-tools-manifest.mjs` (or `codex exec --ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins` when `pure: true`). Supports custom `modelProvider` on both persistent and pure paths. `supportsSteer: true`.
- **`claude`**: `claude -p --input-format stream-json --output-format stream-json` with local Unix-socket / Windows named-pipe stdio MCP Board Bridge (`post_message`, `read_board`, `swarm`), `ENABLE_TOOL_SEARCH=false` for prompt-cache stability, foreign provider secret stripping (`OPENAI_API_KEY`, `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `LOCAL_LLM_API_KEY`, `DEEPSEEK_API_KEY`, etc.), awaited live stdin steering (`supportsSteer: true`), `--resume` + `--fork-session`, and pure mode (`--no-session-persistence --strict-mcp-config --disable-slash-commands`, plus `--bare` when `ANTHROPIC_API_KEY` is set).
- **`pi`**: `pi --mode rpc` with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort` (`supportsSteer: true`), `--session`/`--fork`, `--tools read,grep,find,ls` (+ board tools when non-pure) for `read-only`, and pure mode (`--no-session --no-extensions --no-mcp --no-skills --no-context-files --no-prompt-templates --no-approve`).
- **`omp`**: `omp --mode=rpc --no-ui` with `-e pi-board-ext.mjs`, live `steer`/`abort` (`supportsSteer: true`), header-rewritten session-cloned fork (`parentSession`), `--tools=read,grep,glob` for `read-only`, default `effort: "max"`, and pure mode (`--no-session --no-extensions --no-skills --no-rules --no-context-files --no-lsp --no-pty`).
- **`dsh`**: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model`), `--permission-mode` + `--add-dir` for worktree `.git`, `--session-id` resume, `supportsSteer: false` (never counted in `steered`; queues cleanly through the peer breaker), no session fork, and pure mode (disables `agent-instructions`, `skill*`, and `session-persistence-jsonl`).

## Claude `claude-opus-5-6` & Model Presets

`claude` exposes presets `claude-opus-5-6` ("Claude Opus 5.6"), `claude-sonnet-4-6`, `claude-opus-4-6`, `claude-haiku-4-5`, plus aliases `opus`, `sonnet`, and `haiku` (alongside options from `~/.claude/settings.json`). `claude-opus-5-6`, `claude-sonnet-4-6`, `claude-opus-4-6`, `opus`, and `sonnet` support `effort` in `low | medium | high | xhigh | max`; `claude-haiku-4-5` / `haiku` support `low | medium | high`. Omit `model` to inherit the local Claude CLI/settings default.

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

Inspect live harness availability and catalogs via `codex_swarm{action:"models", harness:"claude"}` (or `"codex"`, `"pi"`, `"omp"`, `"dsh"`, with optional `modelProvider` filtering).

## Codex Model Providers (Hugging Face & Local OpenAI-Compatible Servers)

Codex workers route through OpenAI Responses-compatible endpoints (`wire_api = "responses"`) on both persistent `app-server` and `pure: true` (`-c model_provider=...`, `-c model_providers.<id>.*`, with credentials passed strictly via child `env` — never CLI `argv`, never persisted to disk, and redacted in errors/telemetry).

| Provider (`modelProvider`) | Aliases / Prefixes | Default Base URL (Env Override) | Auth & Default Model |
| --- | --- | --- | --- |
| `hf` | `huggingface`, `hf/...`, `hf:...`, `huggingface/...`, `huggingface:...` | `https://router.huggingface.co/v1` (`HF_BASE_URL`) | Required remote token, resolved lazily: `HF_TOKEN` -> `HUGGINGFACE_HUB_TOKEN` -> `$HF_HOME/token` or `~/.cache/huggingface/token`. Default model when omitted: `openai/gpt-oss-120b`. |
| `ollama` | `ollama/...` | `http://127.0.0.1:11434/v1` (`OLLAMA_BASE_URL`) | Local opt-in; no token required; explicit `model` required. |
| `lmstudio` | `lmstudio/...` | `http://127.0.0.1:1234/v1` (`LMSTUDIO_BASE_URL`) | Local opt-in; no token required; explicit `model` required. |
| `local` | `local/...` | `http://127.0.0.1:8000/v1` (`LOCAL_LLM_BASE_URL`) | Local opt-in (vLLM, llama.cpp, SGLang, etc.); optional `LOCAL_LLM_API_KEY`; explicit `model` required. |
| *(built-in)* | `openai`, `default`, or omitted | Codex built-in OpenAI provider | Standard Codex catalog. |

### Curated Hugging Face Presets (`codex_swarm{action:"models", modelProvider:"hf"}`)

- `hf/openai/gpt-oss-120b` — auto-routed (default when `modelProvider: "hf"` is passed without `model`)
- `hf/openai/gpt-oss-20b` — auto-routed
- `hf/openai/gpt-oss-120b:cerebras` — pinned to Cerebras
- `hf/openai/gpt-oss-120b:fireworks-ai` — pinned to Fireworks AI
- `hf/openai/gpt-oss-120b:together` — pinned to Together AI

Any arbitrary Hugging Face model or backend pin works via `hf/<org>/<model>[:<backend>]` or `modelProvider: "hf"` + `model: "<org>/<model>[:<backend>]"`.

### Provider Usage Examples

```json
// 1) Hugging Face worker via prefixed slug with backend pin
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
// 3) Opt-in local Ollama / LM Studio / OpenAI-compatible server
{
  "name": "local-proto",
  "harness": "codex",
  "model": "ollama/qwen2.5-coder:32b",
  "sandbox": "workspace-write",
  "brief": "Implement helper in src/util.mjs and run `node --test`. Post `@coordinator [done] <summary>`."
}
```

### Provider Rules & Invariants

- **Effort clamping (ordered last)**: custom Codex providers clamp reasoning effort to `low | medium | high` (`xhigh`/`max` clamp to `high`), applied **after** catalog resolution so local slug collisions never revert `high` back to `max`. Telemetry logs `requestedEffort`, `sentEffort`, and `observedEffort` separately.
- **No-op swap short-circuit**: calling `codex_worker_control{action:"model"}` with an unchanged effective `(model, modelProvider, effort)` (when not recovering/resetting) short-circuits without forcing a cold Codex `thread/resume` or Pi/OMP restart.
- **Conflicts & cross-provider rules**:
  - Conflicting prefix and explicit `modelProvider` (e.g. `model: "hf/..."` with `modelProvider: "ollama"`) fails fast with `PROVIDER_CONFLICT`.
  - Cross-provider `fork` is disallowed on Codex; spawn a fresh worker instead.
  - Switching a Codex worker's provider on an existing thread via `codex_worker_control{action:"model"}` requires `resetThread: true` (or call `codex_worker_control{action:"reset_thread", name, model, modelProvider}`).
- **Pure mode (`pure: true`)**: routing-group models (`auto/*`, `group/*`) and `-p <profile>` are incompatible with `--ignore-user-config`; omit `model`, pass a direct slug, or use a custom provider (`hf/...`, `ollama/...`, etc.). Pure workers are strictly one-shot (`canResume: false`).
