# Codex Swarm v0.8.4

Load the `codex-swarm` skill. Delegate edits, builds, tests and audits. Reuse one `contextId` per chat.

## Start and switch
- Before creating a swarm on Windows, check `codex_swarm{action:"storage"}`. Pick a listed drive via `codex_swarm{action:"set_storage",drive:"F:"}` or set `CODEX_SWARM_DATA_DIR` before launch. Keep `worktreesDir` off `C:`.
- `codex_swarm{action:"switch", swarmId}` sets the global default. The Dashboard topbar switcher (`codex_swarm_dashboard`) pins a view. Killed workers are hidden by default. Sort by status/errors/recent/name.
- Set 1-64 slots via `set_concurrency`. Use `defaultAllowInternet`, `defaultFileAccess`, `defaultExtraDirs` on `title`. Override via `allowInternet`, `fileAccess`, `extraDirs`. Enforcement varies by harness.

## Route workers
- Use `invoke_subagent` for specs, `omp` for edits, `claude` for verification, `codex` for debugging, `pi` for RPC and `dsh` for DeepSeek. Native `grok`/`gemini` take raw model IDs and queue follow-ups.
- Codex `modelProvider` supports `xai` (`grok`), `gemini` (`google`), `hf`, `ollama`, `lmstudio`, `local`. Keep keys in env. See `skills/codex-swarm/references/providers.md`. Change providers with `resetThread:true` or `reset_thread`.
- Idle Codex reloads automatically on `auth.json` account swaps and retries model/quota reads once on `401`. Hard quota gets no retries. `codex_worker_control` action `reset_thread` clears `policy_blocked` but keeps worktree, board and transcript. `pure:true` is one-shot.

## Coordinate
- Assign disjoint files via `codex_worker_add` or `launch_wave` with `briefRef` and a stable `requestId`. Park on `codex_swarm_wait{since}`. For waves add `waveId` and `until` (`settled`, `quorum`, `decision`). Check failures.
- Concurrent Git writers auto-isolate. With idle authors, run `codex_swarm_ops` action `preflight_integrate`, then `integrate` with `previewId`. Verify before `kill`. `kill`/`delete` retain dirty/ahead worktrees unless `discard:true`. `delete` needs `swarmId`. Clean up with `prune_worktrees`.
- `@mentions` outside code in `codex_post_message` wake peers. Cite `#seq`. Use `codex_read_board{compact:true}` or set `wakeupContext:"triggers"`. Close with `[done] <summary>` (no `@`).
- Keep Antigravity's `.system_generated/swarm/` read-only. `link_native`/`sync_native` pull `@codex:`. For `@agy:` use `batch_pull_outbox`, native `post_message`, then `ack_native_outbox` for confirmed IDs only.
- Check `codex_telemetry`. Save rules via `codex_rules{action:"add"}`. `## Worker Rules` applies to non-pure workers only.
