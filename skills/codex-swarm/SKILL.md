---
name: codex-swarm
description: Run zero-DAG swarms in Antigravity with Codex, Google Gemini CLI, Claude Code, Pi, Oh My Pi (OMP), and DeepSeek Harness (DSH). Use Codex providers (Gemini, HF, local), board federation, worktree isolation, thread reset, compact reads and Telemetry v3.1.
---

# Codex Swarm v0.8.2 Coordinator Quick-Start

Coordinate local workers on a shared `#seq` board. Peers collaborate directly via `post_message`, `read_board` and scoped `swarm` tools.

> Load references as needed.
> - [Providers & Harnesses](references/providers.md) covers Gemini CLI, Gemini via Codex, HF (`HF_TOKEN`), local servers and Claude presets.
> - [Cross-Swarm Federation](references/cross-swarm.md) covers Antigravity `/swarm`, `link_native`, `sync_native`, `pull_native_outbox`, `ack_native_outbox` and `@codex:`/`@agy:`.
> - [Tools, Token Optimization & Telemetry](references/tools-and-telemetry.md) covers schemas, paging, routing, worktrees, custom rules and Telemetry v3.1.

## Tool Summary

| Tool | Primary Actions / Role |
| --- | --- |
| `codex_swarm` | `title` (defaults, `wakeupContext`, `maxPeerWakes`, guardrails), `status` (`compact`/`verbose`/`listAll`), `models`, `set_tier`, `set_concurrency` (1–64/reset), `delete` (explicit `swarmId`, optional `discard`) |
| `codex_worker_add` | Spawn 1–64 workers (`name`, `brief`, `harness`, `n`/`tasks`, `fork`, `channels`, `workspace`, `sandbox`, `model`, `modelProvider`, `effort`, `pure`, `wakeupContext`, `maxTurnTokens`, `maxTurnDurationMs`) |
| `codex_worker_control` | `model` (use `resetThread:true` on Codex provider switch), `reset_thread` (recover stale/`policy_blocked` keeping worktree/board), `interrupt`, `kill` (retains dirty/ahead worktrees unless `discard:true`) |
| `codex_swarm_ops` | `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `merge_check`, `integrate` (`patch`/`merge`, `dryRun`), `prune_worktrees` (`force`), `*_native*` federation ops |
| `codex_post_message` | Post to board (`text`, `channel`, optional `fromAgent`/`originSystem`). `[done] <summary>` (no `@`) closes swarm |
| `codex_read_board` | Read posts (`since`/`beforeSeq`/`seqs`/`limit`/`channel`) or `status:true`. Options include `compact`/`maxPostChars`/`maxTotalBytes`/`offsetBytes`/`maxBytes`/`summary`/`full` |
| `codex_swarm_wait` | Event-driven wait (`since`, `mentions_only`, `timeoutSec` <=145s MCP / <=3600s CLI) with optional `compact`/`maxPostChars`/`maxTotalBytes`/`summary` |
| `codex_telemetry` | `summary` (Telemetry v3.1 delta tokens, `cacheCreationTokens`, `failedOrPausedUsage`, `topTokenConsumers`), `compact` (gzip transcripts/events/aged `ops-*.jsonl`), `backfill` |
| `codex_rules` | `get`/`add`/`set`/`remove`/`reset` personal overrides in gitignored `rules/AGENTS.local.md` |
| `codex_swarm_dashboard` | Open/refresh live UI (Global Fleet, Current Swarm, Custom Rules, Telemetry) |

## Core Coordinator Loop

1. **Name the swarm** and reuse the same `contextId` in a chat.
```json
{ "action": "title", "title": "Feature X", "cwd": "/abs/repo", "contextId": "<chat-id>", "wakeupContext": "triggers" }
```
2. **Spawn workers with disjoint ownership** using `codex_worker_add` (`n` or `tasks` up to 64).
```json
{
  "name": "reviewer",
  "harness": "gemini",
  "model": "gemini-4-neon",
  "sandbox": "read-only",
  "brief": "Review src/foo.mjs for edge cases. Post findings with file and line numbers."
}
```
3. **Park on `codex_swarm_wait{since}`**. Never poll. For long runs use one background `node server/mcp-server.mjs --cli codex_swarm_wait '{"swarmId":"<id>","since":<N>,"timeoutSec":1800}'`.
4. **Integrate managed worktrees before `kill`**. Wait for `waiting`/`stopped`, run `merge_check` -> `integrate{dryRun:true}` -> `integrate`, verify in the integrated repo, then `kill`.
5. **Close out** with `[done] <summary>` and no `@mentions`. Delete obsolete swarms with explicit `codex_swarm{action:"delete", swarmId:"<id>"}`.

## Harness & Role Routing

| Harness / Tool | Best Fit | Key Defaults & Notes |
| --- | --- | --- |
| `invoke_subagent` | Web/doc research, specs, synthesis | Lowest overhead outside the swarm board |
| `omp` | Fast implementation, prototyping, audits | Defaults to `effort: "max"`, JSONL RPC + native board tools |
| `claude` | Verification, tests, audits, `claude-mem` | `claude-opus-5-6` (`low`..`max`). `read-only` disables `Bash` |
| `codex` | Shell inspection, debugging, model providers | `modelProvider` accepts `gemini`, `hf`, `ollama`, `lmstudio`, `local` |
| `gemini` | Google Gemini CLI sessions | Raw model ID, stdin, `--resume`, queued follow-ups (`supportsSteer: false`) |
| `pi` | Lightweight general-purpose RPC worker | Lean alternative to spread load |
| `dsh` | DeepSeek (`deepseek-flash`/`v4-flash`/`v4-pro`) | `--session-id` resume, `supportsSteer: false`, no fork |

For **native Gemini CLI**, check `codex_swarm{action:"models", harness:"gemini"}`. Set `CODEX_SWARM_GEMINI_BIN` to override the executable.

For **Gemini via Codex**, use `harness:"codex"` with `modelProvider:"gemini"` (alias `google`) or `model:"gemini/gemini-4-neon"`. Set `GEMINI_API_KEY` or `GOOGLE_API_KEY` in the environment. Verify Responses support at the endpoint or configure a compatible gateway via `CODEX_SWARM_GEMINI_BASE_URL`.

## Operational Invariants

- Set **concurrency** from 1–64 via `set_concurrency` or the UI. `.budget.lock` enforces the cap across processes (plus 4, pro100 12, pro200 20, pro500/unlimited 24).
- Concurrent Git writers auto-isolate (`autoWorktree: true`). Non-Git writers serialize. `kill`/`delete` **retain worktrees** with changes, unmerged commits or unknown status unless `discard: true`. Clean via `prune_worktrees`.
- **Recover** from `policy_blocked` (`cyberPolicy`) with `reset_thread` to keep the worktree, board and transcript. Hard quota gets zero retries. `pure: true` is one-shot.
- **Reduce token use** on large swarms with `wakeupContext: "triggers"` (trigger posts, intact briefs and a `#main` index up to 1.5 KB), `compact: true`, `maxTotalBytes`, `maxPostChars` or `summary: true`. Defaults are `wakeupContext: "full"` and full reads. Fetch UTF-8 windows with `read_board({ seqs:[N], full:true, offsetBytes, maxBytes })`.
