# Codex Swarm v0.8.2 · Multi-Harness Zero-DAG Swarm

Load the `codex-swarm` skill for multi-worker runs. Use `codex_swarm`, `codex_worker_add`, `codex_worker_control`, `codex_swarm_ops`, `codex_post_message`, `codex_read_board`, `codex_swarm_wait`, `codex_telemetry`, `codex_rules` and `codex_swarm_dashboard`.

## Delegation, Routing & Providers
- Delegate edits, builds, tests and audits to workers. Reuse one `contextId` per chat. `.budget.lock` caps slots at 1–64 via `set_concurrency` (plus 4, pro100 12, pro200 20, pro500/unlimited 24).
- Use `invoke_subagent` for web/specs, `omp` for implementation, `claude` for verification (`claude-opus-5-6`), `codex` for shell debugging, `pi` for lean RPC and `dsh` for DeepSeek. Effort defaults to `max` for OMP and `medium` elsewhere.
- For Google Gemini CLI use `harness:"gemini"` with a raw model ID. Busy workers queue mentions. Override the executable via `CODEX_SWARM_GEMINI_BIN`.
- For Codex use `harness:"codex"` with `modelProvider:"gemini"` (alias `google`) or `gemini/gemini-4-neon`. Supply `GEMINI_API_KEY` or `GOOGLE_API_KEY` via env only. Codex requires a Responses endpoint (`CODEX_SWARM_GEMINI_BASE_URL`).
- Other Codex providers include `hf`, `ollama`, `lmstudio`, `local`. HF checks `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, then `~/.cache/huggingface/token`. Custom providers clamp effort to `low`/`medium`/`high`. Switching needs `resetThread:true` or `reset_thread`.

## Safety, Recovery & Worktrees
- Concurrent Git writers auto-isolate. Run `merge_check` -> `integrate{dryRun:true}` -> `integrate` before `kill`. `kill`/`delete` retain dirty/ahead worktrees unless `discard:true`. Clean with `prune_worktrees`. `delete` requires explicit `swarmId`.
- On `policy_blocked` (`cyberPolicy`), call `reset_thread` to keep the worktree, board and transcript. Hard quota gets zero retries. `pure:true` is one-shot.

## Board, Federation, Tokens & Rules
- `@mentions` outside code wake peers. Cite `#seq`, park on `codex_swarm_wait{since}`, close with `[done] <summary>` (no `@`). Use `compact:true`, `maxTotalBytes` or `wakeupContext:"triggers"` on large swarms.
- Keep Antigravity's `.system_generated/swarm/` read-only. Use `link_native`/`sync_native` for `@codex:` and `pull_native_outbox` -> native `post_message` -> `ack_native_outbox` for `@agy:`.
- Save user rules in `rules/AGENTS.local.md` via `codex_rules{action:"add"}`. `## Worker Rules` applies to non-pure workers only.
