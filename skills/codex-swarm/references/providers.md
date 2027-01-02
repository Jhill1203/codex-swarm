# Codex Swarm — Providers & Multi-Harness Reference

Back to [SKILL.md](../SKILL.md).

## Multi-Harness Architectures (`harness`)

All six harnesses share one `#seq` board, area channels, `.budget.lock` (1–64 global concurrency), automatic Git worktree isolation, peer ping-pong circuit breaker (`maxPeerWakes`, default 6), stall & hung-worker watchdog, Windows native executable/shim launcher & process-tree teardown (`windowsHide: true`, `taskkill /T /F`), and Telemetry v3.1.

- **`codex`** (default): persistent `codex app-server` v2 with in-process `dynamicTools` from `server/worker-tools-manifest.mjs` (or `codex exec --ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins` when `pure: true`). Supports custom `modelProvider` on both persistent and pure paths. `supportsSteer: true`.
- **`gemini`** runs Google Gemini CLI headlessly with streaming JSON, a local MCP Board Bridge and resumable sessions. See [Google Gemini](#google-gemini) for the native CLI and Codex provider setups.
- **`claude`**: `claude -p --input-format stream-json --output-format stream-json` with local Unix-socket / Windows named-pipe stdio MCP Board Bridge (`post_message`, `read_board`, `swarm`), `ENABLE_TOOL_SEARCH=false` for prompt-cache stability, foreign provider secret stripping (`OPENAI_API_KEY`, `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `LOCAL_LLM_API_KEY`, `DEEPSEEK_API_KEY`, etc.), awaited live stdin steering (`supportsSteer: true`), `--resume` + `--fork-session`, and pure mode (`--no-session-persistence --strict-mcp-config --disable-slash-commands`, plus `--bare` when `ANTHROPIC_API_KEY` is set).
- **`pi`**: `pi --mode rpc` with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort` (`supportsSteer: true`), `--session`/`--fork`, `--tools read,grep,find,ls` (+ board tools when non-pure) for `read-only`, and pure mode (`--no-session --no-extensions --no-mcp --no-skills --no-context-files --no-prompt-templates --no-approve`).
- **`omp`**: `omp --mode=rpc --no-ui` with `-e pi-board-ext.mjs`, live `steer`/`abort` (`supportsSteer: true`), header-rewritten session-cloned fork (`parentSession`), `--tools=read,grep,glob` for `read-only`, default `effort: "max"`, and pure mode (`--no-session --no-extensions --no-skills --no-rules --no-context-files --no-lsp --no-pty`).
- **`dsh`**: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model`), `--permission-mode` + `--add-dir` for worktree `.git`, `--session-id` resume, `supportsSteer: false` (never counted in `steered`; queues cleanly through the peer breaker), no session fork, and pure mode (disables `agent-instructions`, `skill*`, and `session-persistence-jsonl`).

## Google Gemini

Choose the worker process first. Both routes share the board and telemetry. The native CLI and Codex resolve authentication independently and keep separate session histories.

| What you want | Fields for `codex_worker_add` | Discovery via `codex_swarm` |
| --- | --- | --- |
| Gemini CLI tools and sessions | `harness: "gemini"` with a raw model ID | `{ "action": "models", "harness": "gemini" }` |
| Codex tools with a Gemini model | `harness: "codex"` with `modelProvider: "gemini"` or a prefixed model | `{ "action": "models", "modelProvider": "gemini" }` |

### Native Gemini CLI

Install [Google Gemini CLI](https://geminicli.com/docs/get-started/installation/) (`npm install -g @google/gemini-cli`) and configure [CLI authentication](https://geminicli.com/docs/get-started/authentication/) for the account running the swarm. The launcher checks `CODEX_SWARM_GEMINI_BIN` first, then looks for `gemini` on `PATH`. On Windows it prefers a native `.exe` and can launch an npm `.cmd` shim's JavaScript entry point directly with Node.

For example, send this to `codex_worker_add` to review a change with Gemini CLI.

```json
{
  "name": "gemini-review",
  "harness": "gemini",
  "model": "gemini-4-neon",
  "sandbox": "read-only",
  "brief": "Review the current diff for pagination regressions. Report file and line numbers."
}
```

An explicit model becomes `--model <model>`. Omit it to use the CLI default when the swarm has no model override. The child keeps `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` when present. The launcher strips unrelated credentials including `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN` and `DEEPSEEK_API_KEY`.

The worker's `sandbox` selects a [Gemini CLI approval mode](https://geminicli.com/docs/reference/configuration/#command-line-arguments). These modes govern tool approval. Filesystem isolation depends on the worker environment.

| `sandbox` | `--approval-mode` | Tool behavior |
| --- | --- | --- |
| `read-only` | `plan` | Inspect and plan without applying edits. |
| `workspace-write` | `auto_edit` | Approve edits automatically. Other operations may need approval. |
| `danger-full-access` | `yolo` | Approve all tools automatically. Reserve for trusted tasks. |

**Prompts and sessions.** The driver sends the prompt over stdin to avoid command-line length limits. It prepends worker instructions on a fresh session, including after `reset_thread`, without editing `GEMINI.md` or replacing the built-in system prompt via `GEMINI_SYSTEM_MD`. Later turns use `--resume <sessionId>` only for a confirmed session. A model reset starts fresh. A `pure: true` worker runs once and never resumes.

#### Board access and system settings

For a non-pure worker, the driver reads the [Gemini CLI system settings](https://geminicli.com/docs/reference/configuration/#settings-files) before adding the Board Bridge. An explicit `GEMINI_CLI_SYSTEM_SETTINGS_PATH` selects the source file. When the variable is unset, the driver checks the platform default.

| Platform | Default system settings file |
| --- | --- |
| Windows | `%ProgramData%\gemini-cli\settings.json`, falling back to `C:\ProgramData\gemini-cli\settings.json` when `ProgramData` is unset |
| macOS | `/Library/Application Support/GeminiCli/settings.json` |
| Linux | `/etc/gemini-cli/settings.json` |

If the platform default is absent and no override is set, the driver starts with an empty settings object. **Startup fails closed** if an explicitly configured file is missing or if the selected file is unreadable or contains invalid JSON. Check the path and permissions for the account running the swarm. Use JSON objects for the settings and the optional `mcpServers` map.

The driver preserves machine policies and other MCP servers in a private temporary copy under `os.tmpdir()`. It sets `mcpServers["codex-swarm-board"]` in that copy and points the child process's `GEMINI_CLI_SYSTEM_SETTINGS_PATH` at it. Gemini CLI launches `bridge-mcp.mjs` with `SWARM_BRIDGE_SOCK` and `SWARM_BRIDGE_TOKEN` in the bridge environment. The source file and `~/.gemini/settings.json` stay unchanged. The driver removes the temporary copy when the turn ends or the worker closes. Pure workers skip the bridge.

#### Turn handling

**Follow-ups and teardown.** Gemini CLI has `supportsSteer: false`. A peer mention while the worker is busy queues a follow-up turn and counts toward the peer wake limit. It does not count as a live steer. Gemini CLI workers cannot fork a session. To hand work to a new worker, cite the relevant `#seq` posts in its brief. Interrupt and close terminate the child process tree.

**Events and usage.** The driver reads [headless output](https://geminicli.com/docs/cli/headless/) with `--output-format stream-json` and processes the last event even without a trailing newline.

| Event | Swarm behavior |
| --- | --- |
| `init` | Record the selected model and a provisional session ID. A turn that fails before acceptance keeps only a previously confirmed ID. |
| `message` | Assemble assistant deltas or full messages. |
| `tool_use` / `tool_result` | Match started and completed events by `tool_id`, retained as `id`, `itemId` and `toolCallId`. |
| `error` | Distinguish authentication, rate limits, exhausted quota and policy errors. |
| `result` | Account for `stats.input_tokens`, `cached` or `cached_input_tokens`, `output_tokens`, `thoughts` or `reasoning_tokens`, and `cache_creation_input_tokens`. Terminal usage (`terminal: true`) preserves a completed answer even if it exceeds `maxTurnTokens`. |

### Gemini as a Codex model provider

Use this route for a persistent `codex app-server` worker or one-shot `codex exec` with `pure: true`. It uses the Codex executable and requires a Responses-compatible endpoint. Gemini CLI installation and login are independent.

#### Endpoint and credential checks

[Codex provider configuration](https://developers.openai.com/codex/config-reference/) requires `wire_api = "responses"`. [Google's OpenAI compatibility guide](https://ai.google.dev/gemini-api/docs/openai) documents Chat Completions at `/chat/completions`. Codex sends requests to `/responses`. Configure a trusted Responses-compatible gateway if your endpoint only serves Chat Completions.

- The server checks `CODEX_SWARM_GEMINI_BASE_URL` first, then `GEMINI_OPENAI_BASE_URL`. It selects the first nonblank value or defaults to `https://generativelanguage.googleapis.com/v1beta/openai`. Supply an HTTP or HTTPS base URL without credentials.
- Set `GEMINI_API_KEY` in the swarm server's environment. The provider falls back to `GOOGLE_API_KEY` when the first value is absent or blank.

URL errors take precedence over missing credentials. Inspect `detectProviders().gemini` or request `codex_swarm{action:"models", modelProvider:"gemini"}`.

| `status` | `configured` | Meaning |
| --- | --- | --- |
| `invalid-url` | `false` | The selected URL failed validation. Remove embedded credentials, key or token parameters and URL fragments. |
| `no-token` | `false` | The URL passed validation but neither environment variable supplied a key. |
| `ready` | `true` | The URL passed validation and a key is present. This local check makes no API request. |

**Check `requiresResponsesGateway` separately.** The Google default sets `requiresResponsesGateway: true`, even when an override repeats the default URL. Explicit use with a key is allowed, so this warning can appear alongside `ready`. A valid custom URL sets `requiresResponsesGateway: false` without testing the endpoint. Confirm that it serves `/responses` and accepts your key and model before relying on it.

#### Models and switching

Use the canonical provider `gemini` or its alias `google`. A prefixed `model` such as `gemini/gemini-2.5-pro` or `google/gemini-3.8-flash` selects the provider and passes the raw ID after the first slash. With an explicit provider, use a raw ID as below. The fallback model is `gemini-4-neon`.

```json
{
  "name": "codex-gemini",
  "harness": "codex",
  "modelProvider": "gemini",
  "model": "gemini-2.5-pro",
  "effort": "high",
  "sandbox": "read-only",
  "brief": "Review the paging tests and identify any missing UTF-8 boundary cases."
}
```

The child receives the selected key through `GEMINI_API_KEY`. Provider settings and pure-mode flags reference the variable by name. The plugin keeps API key values out of worker metadata, logs and command arguments. Keep them out of prompts and URLs too. The launcher removes unrelated `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `ANTHROPIC_API_KEY` and `DEEPSEEK_API_KEY` credentials.

The plugin's curated Gemini catalog includes these model IDs. Availability depends on the selected service and account. Custom IDs also pass through as `gemini/<id>` or `google/<id>`.

- `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`
- `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`
- `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`

Codex applies the provider's `low`, `medium` or `high` effort limit after catalog resolution. For example, `max` becomes `high`. Use a new worker to change harnesses.

Wait until the worker is idle before changing providers. Switching across providers with an existing thread or pending fork requires `resetThread: true` or a separate `reset_thread`. The server validates the target URL and checks for required credentials before resetting the thread, so a malformed endpoint or missing key leaves the existing thread intact. To switch an existing Codex worker to Gemini, send this to `codex_worker_control`.

```json
{
  "action": "model",
  "name": "codex-review",
  "model": "gemini/gemini-4-neon",
  "resetThread": true
}
```

### Gemini troubleshooting

| Symptom | What to check |
| --- | --- |
| Gemini CLI unavailable | Run `gemini --version` in the launch environment or set `CODEX_SWARM_GEMINI_BIN` to the installed executable. |
| Native worker lacks board tools or reports a settings error | Check whether the worker is pure. For a resumable worker, check the [system settings path and permissions](#board-access-and-system-settings). |
| `invalid-url` or `INVALID_PROVIDER_URL` | Correct or remove the first nonblank URL override. A malformed primary value takes precedence over the fallback. |
| `no-token` or `MISSING_PROVIDER_TOKEN` | Make the key available to the process that starts the swarm server, then restart that server. Keep the value out of worker briefs. |
| Provider shows `ready` but the request fails | Check the model ID, account access and the base URL's Responses support. A working Gemini CLI login only verifies the native route. |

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

Inspect live availability and catalogs via `codex_swarm{action:"models", harness:"claude"}`. Choose another harness by ID or filter the Codex catalog with `modelProvider`.

## Codex Model Providers

Codex workers route through OpenAI Responses-compatible endpoints (`wire_api = "responses"`) on both persistent `app-server` and `pure: true` (`-c model_provider=...`, `-c model_providers.<id>.*`, with credentials passed strictly via child `env` — never CLI `argv`, never persisted to disk, and redacted in errors/telemetry).

| Provider (`modelProvider`) | Aliases / Prefixes | Default Base URL (Env Override) | Auth & Default Model |
| --- | --- | --- | --- |
| [`gemini`](#google-gemini) | `google`, `gemini/...`, `google/...` | `https://generativelanguage.googleapis.com/v1beta/openai` (`CODEX_SWARM_GEMINI_BASE_URL` then `GEMINI_OPENAI_BASE_URL`). Verify Responses support. | `GEMINI_API_KEY` then `GOOGLE_API_KEY`. Defaults to `gemini-4-neon`. |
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

**Hugging Face worker with a pinned backend**

```json
{
  "name": "oss-audit",
  "harness": "codex",
  "model": "hf/openai/gpt-oss-120b:cerebras",
  "effort": "high",
  "sandbox": "read-only",
  "brief": "Audit tests/v08-providers.test.mjs for missing edge cases. Post `@coordinator [done] <findings>`."
}
```

**Hugging Face worker with an explicit provider in pure mode**

```json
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

**Local Ollama worker**

```json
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
  - Switching a Codex worker's provider with an existing thread or pending fork via `codex_worker_control{action:"model"}` requires `resetThread: true` (or call `codex_worker_control{action:"reset_thread", name, model, modelProvider}`).
- **Pure mode (`pure: true`)**: routing-group models (`auto/*`, `group/*`) and `-p <profile>` are incompatible with `--ignore-user-config`; omit `model`, pass a direct slug, or use a custom provider (`hf/...`, `ollama/...`, etc.). Pure workers are strictly one-shot (`canResume: false`).
