---
name: codex-swarm
description: Run Antigravity swarms with Codex, Grok Build, Gemini CLI, Claude Code, Pi, OMP and DSH. Configure providers, storage, worktrees, access, waves, federation, compact reads and telemetry.
---

# Codex Swarm v0.8.4 Coordinator Quick-Start

Peers share a `#seq` board via `post_message`, `read_board` and `swarm`. See [providers](references/providers.md), [tools and telemetry](references/tools-and-telemetry.md) and [cross-swarm federation](references/cross-swarm.md) for details.

## Core Coordinator Loop

1. **Choose storage first on Windows.** Inspect drives with `codex_swarm{action:"storage"}`. Select a listed drive with `codex_swarm{action:"set_storage",drive:"F:"}` or set `CODEX_SWARM_DATA_DIR` before startup. Keep `worktreesDir` off `C:`. New worktrees follow the setting immediately. To keep history, migrate data while idle before restarting on a new root. [Storage options](references/tools-and-telemetry.md#storage-before-startup)
2. **Name the swarm** via `codex_swarm` and reuse one `contextId` per chat.

   ```json
   { "action": "title", "title": "Release review", "cwd": "/abs/repo", "contextId": "review-1", "defaultAllowInternet": false, "defaultFileAccess": "read-only" }
   ```

3. **Assign disjoint files.** Use `codex_worker_add` for one brief. For a group, use `codex_swarm_ops` action [`launch_wave`](references/tools-and-telemetry.md#launch-a-wave) with a stable `requestId`, `workers` and a shared `briefRef` (workspace file or `#seq`). Reuse the request ID on retry.
4. **Wait without polling.** Use `codex_swarm_wait{since}`. For a wave, pass its `cursor` as `since`, plus `waveId` and `until` (`settled`, `quorum` or `decision`). Check `barrierMet`, `reason` and `digest` for failures or blockers. Read specific `seqs` for evidence.
5. **Integrate idle authors.** Run `codex_swarm_ops` action `preflight_integrate` for overlap and dry-run checks. Review, then `integrate` with the `previewId`. Repeat preflight if stale. Verify the integrated repo before `kill`.
6. **Close** with `[done] <summary>` and no `@mentions`. Use an explicit `swarmId` for `delete`.

## Switch swarms

Find IDs with `codex_swarm{action:"status",listAll:true}`. `codex_swarm{action:"switch", swarmId}` changes the global default. The Dashboard topbar switcher pins a view. **Follow Current Chat** clears the pin. Killed workers are hidden by default. Use **Show killed** to reveal them. Sort by status, errors, recent activity or name.

## Tool Summary

| Tool | Actions and options |
| --- | --- |
| `codex_swarm` | `storage`, `set_storage`, `title` (defaults, `maxPeerWakes`), `status`, `switch`, `models`, `set_tier`, `set_concurrency`, `delete` |
| `codex_worker_add` | `name`, `brief`, `harness`, `n`/`tasks` (1-64), `fork`, `channels`, `workspace`, `sandbox`, `model`, `modelProvider`, `effort`, `pure`, `wakeupContext`, `maxTurnTokens`, `maxTurnDurationMs` |
| `codex_worker_control` | `model` (`resetThread:true` to switch Codex providers), `reset_thread`, `interrupt`, `kill` |
| `codex_swarm_ops` | `channel`, `launch_wave`, `merge_check`, `preflight_integrate`, `integrate` (`patch`/`merge`, `dryRun`), `prune_worktrees`, `batch_pull_outbox` and other federation actions |
| `codex_post_message` | `text`, `channel`, optional `fromAgent`/`originSystem` |
| `codex_read_board` | `since`/`beforeSeq`/`seqs`/`limit`/`channel` or `status:true` |
| `codex_swarm_wait` | `since`, `mentions_only`, `timeoutSec` (MCP 145s, CLI 3600s max), wave barriers |
| `codex_telemetry` | `summary` (v3.1 delta tokens, `failedOrPausedUsage`, `topTokenConsumers`), `compact`, `backfill` |
| `codex_rules` | `get`/`add`/`set`/`remove`/`reset` in gitignored `rules/AGENTS.local.md` |
| `codex_swarm_dashboard` | Fleet, swarm, storage, access, rules and telemetry |

## Harness & Role Routing

| Harness / Tool | Best Fit | Key Defaults & Notes |
| --- | --- | --- |
| `invoke_subagent` | Web research, specs | Outside the board |
| `omp` | Edits, audits | JSONL RPC, `effort: "max"` |
| `claude` | Verification, tests, audits, `claude-mem` | `claude-opus-5-6` (`low`..`max`). `read-only` disables `Bash` |
| `codex` | Debugging, model providers | `modelProvider` accepts `xai`, `gemini`, `hf`, `ollama`, `lmstudio`, `local` |
| `grok` / `gemini` | Grok Build / Google Gemini CLI | Raw model IDs, `--resume`, queued follow-ups (`supportsSteer: false`) |
| `pi` | General tasks | JSONL RPC |
| `dsh` | DeepSeek (`deepseek-flash`/`v4-flash`/`v4-pro`) | `--session-id` resume, `supportsSteer: false`, no fork |

Override native CLIs with `CODEX_SWARM_GROK_BIN` or `CODEX_SWARM_GEMINI_BIN`.

For Codex, `xai` (alias `grok`) uses `XAI_API_KEY` or `GROK_API_KEY`. `gemini` (alias `google`) uses `GEMINI_API_KEY` or `GOOGLE_API_KEY`. Verify Responses support or set `CODEX_SWARM_GEMINI_BASE_URL`. Supply keys via env only.

## Operational Invariants

- Override defaults with `allowInternet`, `fileAccess` (`read-only`, `workspace-write`, `full`) and `extraDirs` (`[]` clears). See [harness limits](references/tools-and-telemetry.md#internet-and-file-access).
- Set **concurrency** from 1–64 via `set_concurrency` or the UI. `.budget.lock` enforces the cap across processes (plus 4, pro100 12, pro200 20, pro500/unlimited 24).
- Concurrent Git writers auto-isolate (`autoWorktree: true`). Non-Git writers serialize. `kill`/`delete` **retain worktrees** with changes, unmerged commits or unknown status unless `discard: true`. Clean via `prune_worktrees`.
- **Codex account swaps** are automatic. An idle app-server reloads when `auth.json` metadata changes and retries model/quota reads once on `401`.
- **Recover** from `policy_blocked` (`cyberPolicy`) with `reset_thread` to keep the worktree, board and transcript. Hard quota gets zero retries. `pure: true` is one-shot.
- **Save tokens** with `wakeupContext: "triggers"` (trigger posts, intact briefs and a `#main` index up to 1.5 KB), `compact: true`, `maxTotalBytes`, `maxPostChars` or `summary: true`. Fetch UTF-8 windows with `read_board({ seqs:[N], full:true, offsetBytes, maxBytes })`.
- Keep Antigravity files read-only. Use `link_native`/`sync_native` for `@codex:`. For `@agy:`, use [`batch_pull_outbox`](references/cross-swarm.md#batch-outbound-relays), relay complete entries via native `post_message`, then call `ack_native_outbox` for confirmed IDs only.
