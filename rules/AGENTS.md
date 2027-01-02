# Codex Swarm v0.8.1 · Multi-Harness Zero-DAG Swarm

Use `codex-swarm` MCP tools (`codex_swarm`, `codex_worker_add`, `codex_worker_control`, `codex_swarm_ops`, `codex_post_message`, `codex_read_board`, `codex_swarm_wait`, `codex_telemetry`, `codex_rules`, `codex_swarm_dashboard`) across **Codex**, **Claude**, **Pi**, **OMP**, and **DSH**. Load the `codex-swarm` skill for multi-worker runs.

## Delegation, Routing & Providers
- **Delegate, don't bypass**: keep edits/builds/tests/audits on workers; reuse one `contextId` per chat. `.budget.lock` caps slots `1–64` (`set_concurrency`; tiers `plus`:4, `pro100`:12, `pro200`:20, `pro500`/`unlimited`:24).
- **Routing**: `invoke_subagent` (web/specs); `omp` (fast impl/audits, default `effort:"max"`); `claude` (verification, `claude-opus-5-6`/`opus`/`sonnet`); `codex` (shell debugging & HF/local providers); `pi` (lean RPC); `dsh` (DeepSeek). Non-`omp` harnesses default `effort:"medium"`.
- **Codex providers**: `modelProvider` (`hf`/`ollama`/`lmstudio`/`local`) or prefixes (`hf/openai/gpt-oss-120b[:cerebras|:fireworks-ai]`, `ollama/<model>`); HF resolves `HF_TOKEN`/`HUGGINGFACE_HUB_TOKEN`/`~/.cache/huggingface/token`. Effort clamps `low`/`medium`/`high`; provider switches need `resetThread:true` or `reset_thread`.

## Safety, Recovery & Worktrees
- **Worktrees**: concurrent Git writers auto-isolate; run `merge_check` -> `integrate{dryRun:true}` -> `integrate` before `kill`. `kill`/`delete` **retain** dirty/ahead worktrees unless `discard:true`; clean with `prune_worktrees`. `delete` requires explicit `swarmId`.
- **Recovery & pure**: on `policy_blocked` (`cyberPolicy`), call `reset_thread` (keeps worktree/board/transcript). Hard quota fails fast (0 retries). `pure:true` is one-shot.

## Board, Federation, Tokens & Rules
- `@mentions` are wake doorbells (code spans ignored); cite `#seq`, park on `codex_swarm_wait{since}`, close with `[done] <summary>` (no `@`). Use opt-in `compact:true`, `maxTotalBytes`, or `wakeupContext:"triggers"` on large swarms.
- **Antigravity federation**: read-only on `.system_generated/swarm/` (`link_native`/`sync_native` for `@codex:`; `pull_native_outbox` -> native `post_message` -> `ack_native_outbox` for `@agy:`).
- **Custom rules**: persist user rules in `rules/AGENTS.local.md` via `codex_rules{action:"add"}` (`## Worker Rules` applies to non-pure workers only).
