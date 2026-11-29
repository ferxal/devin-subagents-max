# Agent notes

Fork of [Duro02/devin-subagents](https://github.com/Duro02/devin-subagents) (`devin-subagents-max`). Fork additions vs upstream: multi-account pool (`accounts` config → one `devin acp` process per account, auto round-robin under `maxConcurrentPerAccount`), per-account credential resolution + explicit ACP `authenticate` handshake (`src/credentials.ts`), turn stall watchdog (`turnIdleTimeoutMs` → `session/cancel` then force-close), extra tools `spawn_many` / `steer` / `watch` plus `activity` summaries in `list`, and a project orchestrator layer (git worktrees, dependency-aware task scheduler, semi-automatic merge review).

## Build & test

- `npm install` once (deps: `@modelcontextprotocol/sdk`, `zod`; dev: `typescript`).
- `npm run build` — `tsc` → `dist/` (tests import from `dist/`, always rebuild first).
- `npm test` — `node --test "test/*.test.mjs"` against `test/fake-acp.mjs`, a scripted fake ACP agent; no real Devin credentials needed.
- `npm run smoke` / `npm run e2e` — need a real authenticated `devin` CLI.

## Windows quirks

- `t.after` hooks in `test/bridge.test.mjs` run in **registration order**. Cleanup that deletes a temp dir must be registered *after* `ctl.close()`/`SessionDb.close()` hooks, or Windows file locking fails with `EPERM`. `rmSync` calls use `maxRetries`/`retryDelay` for slow child teardown.
- Do not run node with `--test-force-exit` + `--test-name-pattern` on this suite — pending waits report spurious "event loop already resolved" failures. Run the whole file instead.
- A stray `nul` file in the repo root is a Windows redirect artifact; safe to delete.

## Architecture pointers

- `src/index.ts` — MCP server, tool registration, `inbox` piggyback on every result.
- `src/controller.ts` — orchestration: account pool (`accounts` config → one `AcpClient`/`devin acp` process each), spawn account pick (fewest active turns, round-robin ties, `maxConcurrentPerAccount` cap, default 4), turn queueing, permission routing.
- `src/acp.ts` — single-child ACP JSON-RPC client; `session/prompt` intentionally has no RPC timeout.
- `src/registry.ts` — name→session registry + `.devin-subagents.json` persistence (records `account` per session); `onEvent` option feeds the global `watch` stream.
- `src/credentials.ts` — resolves each account's ACP api key (config `apiKey`/`apiKeyEnv` → env keys → `credentials.toml`).
- `src/controller.ts` extras: `steer` (queue-replace + cancel → next turn), `watch` (stateless `since`-based long-poll over all sessions' ring buffers), `spawnMany` (delegates to `orchestrator.spawnMany` when present; cap = pool total capacity = Σ per-account `maxConcurrent`), `activitySummary` for `list`, stall sweeper (`checkTurnStalls`), `maxBatchSize()`/`capacity()` hooks.
- `src/orchestrator.ts` — project orchestrator: project/task lifecycle, dispatch into worktrees, post-turn git checks → `review`, integration approve/reject/merge (`git merge --no-ff` + post-merge checks), restart reconciliation (`reconcileOnLoad`), `spawnMany` queue fallback.
- `src/projectstore.ts` — task/worktree persistence in `<statePath>.projects.json` (atomic JSON writes, same style as registry).
- `src/scheduler.ts` — global priority queue gated on account capacity; `pump()` on `onCapacityChange`/turn end.
- `src/worktrees.ts` — `git worktree add/remove/list` wrappers + mapping records; branch `agent/<task>` under `<repo>/.agent-worktrees/` (overridable per project).
- `src/sessiondb.ts` — flips `hidden=1` in each account's `sessions.db` (path resolved per account env).
- Config is strict-schema JSON only; resolution order `--config` → `DEVIN_SUBAGENTS_CONFIG` env → `./devin-subagents.config.json` → `~/.config/devin-subagents.config.json` → defaults. Only that one env var is read (file location, not settings). Tests redirect `HOME`/`USERPROFILE` to a temp dir so the user-level fallback never sees a real config.
