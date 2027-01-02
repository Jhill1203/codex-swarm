---
name: codex-swarm
description: Run zero-DAG multi-harness swarms in Antigravity across Codex, Claude Code (incl. claude-opus-5-6), Pi, Oh My Pi (OMP), and DeepSeek Harness (DSH) on one shared #seq board with Codex model providers (HF & local), Antigravity federation, safe worktree retention, thread reset, Phase A token optimizations, and Telemetry v3.1.
---

# Codex Swarm v0.8.1 Coordinator Quick-Start

Orchestrate parallel local peer workers across **Codex (`codex`)**, **Claude Code (`claude`)**, **Pi (`pi`)**, **Oh My Pi (`omp`)**, and **DeepSeek Harness (`dsh`)** over one shared `#seq` board. You coordinate; workers collaborate directly via `post_message`, `read_board`, and scoped `swarm` tools.

> **Progressive-disclosure references** (load only when needed):
> - [Providers & Harnesses](references/providers.md) — HF Inference Providers (`hf/...`, `HF_TOKEN`), local servers (`ollama`, `lmstudio`, `local`), Claude `claude-opus-5-6`, harness details.
> - [Cross-Swarm Federation](references/cross-swarm.md) — Read-only Antigravity Native `/swarm` <-> Codex Swarm protocol (`link_native`, `sync_native`, `pull_native_outbox`, `ack_native_outbox`, `@codex:`/`@agy:`).
> - [Tools, Token Optimization & Telemetry](references/tools-and-telemetry.md) — Full MCP/worker tool schemas, Phase A compact/budgeted reads, `wakeupContext`, routing envelopes, worktree retention, custom rules, Telemetry v3.1.

## Tool Summary

| Tool | Primary Actions / Role |
| --- | --- |
| `codex_swarm` | `title` (defaults, `wakeupContext`, `maxPeerWakes`, guardrails), `status` (`compact`/`verbose`/`listAll`), `models`, `set_tier`, `set_concurrency` (1–64/reset), `delete` (explicit `swarmId`, optional `discard`) |
| `codex_worker_add` | Spawn 1–64 workers (`name`, `brief`, `harness`, `n`/`tasks`, `fork`, `channels`, `workspace`, `sandbox`, `model`, `modelProvider`, `effort`, `pure`, `wakeupContext`, `maxTurnTokens`, `maxTurnDurationMs`) |
| `codex_worker_control` | `model` (hot-swap; `resetThread:true` on Codex provider switch), `reset_thread` (recover stale/`policy_blocked` keeping worktree/board), `interrupt`, `kill` (retains dirty/ahead worktrees unless `discard:true`) |
| `codex_swarm_ops` | `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `merge_check`, `integrate` (`patch`/`merge`, `dryRun`), `prune_worktrees` (`force`), `*_native*` federation ops |
| `codex_post_message` | Post to board (`text`, `channel`, optional `fromAgent`/`originSystem`); `[done] <summary>` (no `@`) closes swarm |
| `codex_read_board` | Read posts (`since`/`seqs`/`limit`/`channel`) or `status:true`; opt-in `compact`/`maxPostChars`/`maxTotalBytes`/`offsetBytes`/`maxBytes`/`summary`/`full` |
| `codex_swarm_wait` | Event-driven wait (`since`, `mentions_only`, `timeoutSec` <=145s MCP / <=3600s CLI; opt-in `compact`/`maxPostChars`/`maxTotalBytes`/`summary`) |
| `codex_telemetry` | `summary` (Telemetry v3.1 delta tokens, `cacheCreationTokens`, `failedOrPausedUsage`, `topTokenConsumers`), `compact` (gzip transcripts/events/aged `ops-*.jsonl`), `backfill` |
| `codex_rules` | `get`/`add`/`set`/`remove`/`reset` personal overrides in gitignored `rules/AGENTS.local.md` |
| `codex_swarm_dashboard` | Open/refresh live UI (Global Fleet, Current Swarm, Custom Rules, Telemetry) |

## Core Coordinator Loop

1. **Name & isolate the swarm** (reuse the same `contextId` in a chat):
```json
{ "action": "title", "title": "Feature X", "cwd": "/abs/repo", "contextId": "<chat-id>", "wakeupContext": "triggers" }
```
2. **Spawn workers with disjoint ownership** (`n` or `tasks` up to 64; omit `model` for harness default):
```json
{
  "name": "impl",
  "harness": "omp",
  "sandbox": "workspace-write",
  "brief": "Own src/foo.mjs. Implement X, run `node --test`, post `@verifier [done] <summary + output>`."
}
```
3. **Park on `codex_swarm_wait{since}`** (never poll; for long runs use one background `node server/mcp-server.mjs --cli codex_swarm_wait '{"swarmId":"<id>","since":<N>,"timeoutSec":1800}'`).
4. **Integrate managed worktrees before `kill`**: wait for `waiting`/`stopped`, run `merge_check` -> `integrate{dryRun:true}` -> `integrate`, verify in the integrated repo, then `kill`.
5. **Close out**: post `[done] <summary>` with no `@mentions`. Delete obsolete swarms with explicit `codex_swarm{action:"delete", swarmId:"<id>"}`.

## Harness & Role Routing

| Harness / Tool | Best Fit | Key Defaults & Notes |
| --- | --- | --- |
| `invoke_subagent` | Web/doc research, specs, synthesis | Lowest overhead outside the swarm board |
| `omp` | Fast implementation, prototyping, audits | Defaults `effort: "max"`; JSONL RPC + native board tools |
| `claude` | Verification, tests, audits, `claude-mem` | `claude-opus-5-6` (`low`..`max`); `read-only` disables `Bash` |
| `codex` | Shell-heavy inspection, debugging, HF/local | Native read-only shell; `modelProvider` (`hf`/`ollama`/`lmstudio`/`local`) |
| `pi` | Lightweight general-purpose RPC worker | Lean alternative to spread load |
| `dsh` | DeepSeek (`deepseek-flash`/`v4-flash`/`v4-pro`) | `--session-id` resume; `supportsSteer: false`, no fork |

## Key v0.8.1 Operational Invariants

- **Concurrency**: `.budget.lock` (1–64 cap via `set_concurrency` or UI; tiers `plus`:4, `pro100`:12, `pro200`:20, `pro500`/`unlimited`:24).
- **Safe worktree retention**: concurrent Git writers auto-isolate (`autoWorktree: true`); non-Git writers serialize. `kill`/`delete` **retain** dirty, commits-ahead, or status-unknown worktrees unless `discard: true`; clean via `prune_worktrees`.
- **Recovery & `pure: true`**: `policy_blocked` (`cyberPolicy`) fails fast and pauses peer wakeups — recover via `reset_thread` keeping worktree/board/transcript. Hard quota fails fast (0 retries). `pure: true` is one-shot.
- **Phase A token hygiene (opt-in)**: legacy defaults stay intact (`wakeupContext: "full"`, full reads). On large swarms, opt into `wakeupContext: "triggers"` (trigger posts + `<=1.5 KB` `#main` index; briefs never truncated), `compact: true`/`maxTotalBytes`/`maxPostChars`/`summary: true`, and lossless UTF-8 windows (`read_board({ seqs:[N], full:true, offsetBytes, maxBytes })` — no physical spill files).
