# devin-subagents

简体中文: [README_zh.md](README_zh.md)

> **Fork of [Duro02/devin-subagents](https://github.com/Duro02/devin-subagents)** (`devin-subagents-max`).
> Added on top of upstream:
>
> - **Multi-account pool** — `accounts` config maps names to per-account `devin acp` processes; `spawn` auto-assigns the least-busy account round-robin under `maxConcurrentPerAccount` (default 4). Credentials via `apiKey`/`apiKeyEnv`, `WINDSURF_API_KEY`, or per-account `APPDATA`/`XDG_DATA_HOME` profile dirs.
> - **Explicit ACP `authenticate` handshake** — newer `devin acp` builds ignore local CLI credentials in ACP mode; the bridge now resolves each account's API key (`credentials.toml` included) and authenticates per process.
> - **Turn stall watchdog** — `turnIdleTimeoutMs` (default 10 min) detects turns gone silent (e.g. hung model streams), sends `session/cancel`, then force-closes the turn so sessions and account slots are reclaimed.
> - **Observability & steering tools** — `list` carries a per-subagent `activity` summary; `watch` long-polls the event stream across all subagents; `steer` cancels a running turn and continues with new instructions in-context; `spawn_many` fans out per call up to the pool's total capacity.
> - **Project orchestrator** — register git repos as projects, dispatch dependent task batches through a capacity-aware scheduler into isolated `git worktree`s (branch `agent/<task>`), then review, approve and merge each branch through a semi-automatic integration flow. State survives restarts.
> - Windows test-suite fixes (cleanup ordering, EPERM retries).

Expose `devin acp` sessions as lifecycle-managed subagents over MCP: parallel dispatch, blocking coordination, mid-flight steering, permission adjudication, and crash-resilient session persistence.

```
MCP Host ──stdio/MCP──▶ devin-subagents ──stdio/ACP──▶ devin acp
```

- **Async dispatch**: `spawn` starts a background Devin session and returns immediately (`{status: "running"}`).
- **Blocking coordination**: `wait` blocks until the subagent completes, reports progress, requests permissions, or times out.
- **Direct delivery**: `wake="done"` delivers the complete turn output directly in `output.text`—no secondary query needed.
- **Inbox piggybacking**: Unread completion notices and `report()` checkpoints automatically ride along in the `inbox` field of subsequent MCP tool responses.
- **Hidden sessions**: Subagent sessions are marked hidden by default to keep host session lists clutter-free.

---

## Requirements

- **Node.js ≥ 20** (Session hiding requires `node:sqlite` in Node ≥ 22.5; older versions gracefully degrade without breaking core functionality).
- **Authenticated `devin` CLI** (The bridge manages a background `devin acp` process).

---

## Installation

### Standard Setup (npm — recommended)

1. **Register MCP Server**:
   Add to your MCP host configuration:
   ```json
   {
     "mcpServers": {
       "devin": {
         "command": "npx",
         "args": ["-y", "ferx-devin-subagents"]
       }
     }
   }
   ```
   > **Note**: Config resolution order is `--config PATH` → `$DEVIN_SUBAGENTS_CONFIG` → `./devin-subagents.config.json` → `~/.config/devin-subagents.config.json` → built-in defaults. Place `devin-subagents.config.json` in your project root (see `devin-subagents.config.example.json`), pass `--config /path/to/config.json` in `args`, or set `DEVIN_SUBAGENTS_CONFIG`.
   >
   > **Windows hosts that cannot spawn `npx`** (it's a `.cmd` shim): install globally and call node directly — `npm i -g ferx-devin-subagents`, then `"command": "node", "args": ["<npm root -g>/ferx-devin-subagents/dist/index.js", ...]`.

2. **Install Skill**:
   ```bash
   npx skills add ferxal/devin-subagents-max -g -a <harness>
   ```
   Or manually copy or symlink `skills/devin-subagents/` to your host's skills directory.

### From Source

```bash
git clone https://github.com/ferxal/devin-subagents-max.git
cd devin-subagents-max
npm install && npm run build
```

Then register `node <clone>/dist/index.js` as the `devin` MCP server instead of the `npx` command above.

### Agent Self-Installation (Recommended)

Paste this prompt directly to your host agent:

```text
Install devin-subagents-max into this harness—both the stdio MCP server and the skill. Source: https://github.com/ferxal/devin-subagents-max (npm package: ferx-devin-subagents; use an existing local clone if available).

1. Register a stdio MCP server named `devin` following this harness's conventions: `npx -y ferx-devin-subagents`.
2. Install the skill: `npx skills add ferxal/devin-subagents-max -g -a <this_harness>`; if that fails, copy or symlink `skills/devin-subagents/` into its user-level skill directory.
3. Verify the MCP server is registered and the skill is visible, then prompt me to restart or reload the harness.
```

---

## Usage

```
spawn("coder-auth", "Implement JWT middleware in src/auth and add unit tests", cwd="/path/to/project")
  → returns immediately: {status: "running"}    # devin acp runs in the background

wait("coder-auth", 240000)                      # blocks until attention is needed
  → wake="done"        output.text = full turn output (deliverables here, no extra query)
  → wake="report"      subagent called report(message) checkpoint
  → wake="permission"  permission request pending → adjudicate with permission("coder-auth", optionId)
  → wake="timeout"     still running, returns live snapshot; call wait again to continue
  → wake="stopped"|"dead" subagent stopped or exited; revive with resume("coder-auth")
  → wake="cancelled"   wait aborted by cancellation signal; underlying turn continues
```

### Coordination Patterns

- **Work remains**: If the host supports background tasks, run `wait` in the background, or continue with other tasks—completion notices and `report()` updates will automatically arrive via the `inbox` field of subsequent tool results.
- **No work remains**: Call `wait` directly to block until an event wakes it.
- **Timeout safety**: Keep `timeout_ms` below your host's tool execution deadline (a host-level hard cutoff yields an unhandled error instead of a structured `timeout` snapshot).
- **Mid-flight steering**: Use `send` to append instructions (queued in FIFO order during active turns, strictly serialized per session), `interrupt` to cancel the in-flight turn and clear the queue (retains the session), or `stop` / `resume` for lifecycle transitions.
- **Inspection over polling**: Always use `wait` to wait—never poll in a loop with `poll`. Use `poll` solely for diagnostics: `detail="inspect"` provides a live snapshot with `activeTools[].elapsedMs` to spot stalled tools; `detail="logs"` retrieves the chronological event stream.
- **Session visibility**: Subagents are marked hidden by default to avoid cluttering `/resume`, `devin list`, and ACP `session/list` (set `hideFromSessionList: false` to disable).

---

## Tools

| Tool | Description |
| --- | --- |
| `spawn(name, task, cwd?, mode?, model?)` | Launch a Devin subagent asynchronously; returns `{status: "running"}` immediately plus the assigned `account`. |
| `spawn_many(tasks)` | Spawn a batch of subagents in parallel; per-item failures don't abort the batch. The call cap is the account pool's total concurrency (Σ per-account `maxConcurrent`); with the [orchestrator](#project-orchestration) attached, larger batches queue instead of failing. |
| `wait(name, timeout_ms?)` | Block until attention is needed (`done`, `report`, `permission`, `timeout`, `stopped`, `dead`, `cancelled`). On `done`, carries full `output` text. |
| `send(name, text)` | Append follow-up instructions. Queued FIFO during an active turn; strictly serialized per session. |
| `steer(name, text)` | Redirect a busy subagent: cancel the in-flight turn and queued messages, then run the new instruction next — the agent keeps its context and continues with the added guidance. Idle sessions get a normal send. |
| `poll(name, wait_ms?, since?, detail?, limit?)` | Inspect state: `detail="inspect"` (default) for persistent live snapshot; `detail="logs"` for paged chronological event stream. |
| `permission(name, optionId?)` | Adjudicate a pending permission request (provide `optionId` to approve, omit to deny). |
| `interrupt(name)` | Cancel the in-flight turn (`session/cancel`) and clear the pending FIFO queue; keeps session intact. |
| `stop(name)` | Interrupt running turn, clear queue, and mark the session stopped. |
| `resume(name)` | Re-activate a stopped, dead, or persisted session (survives bridge restarts). |
| `list()` | List all live, persisted, and agent-side sessions with status; live subagents include an `activity` summary (current turn, active tools, latest text). |
| `watch(timeout_ms?, since?)` | Long-poll the event stream across ALL subagents; returns new events as they arrive (`since` = previous `newestAt`). The live-monitoring counterpart to per-session `poll`. |
| `set_mode(name, mode)` | Switch session permission mode (e.g. `smart`, `bypass`). |
| `models(name?)` | Query advertised models and modes (session-specific or bridge defaults). |
| `set_model(name, model)` | Switch the model for an idle session (e.g. `swe-2-max`, `swe-2-high`). |

---

## Configuration

Optional. Config file resolution order: `--config PATH` → `$DEVIN_SUBAGENTS_CONFIG` → `./devin-subagents.config.json` → `~/.config/devin-subagents.config.json` → built-in defaults. The configuration schema is strict: unknown keys will cause an error on startup. No other environment variables are read.

| Key | Default | Description |
| --- | --- | --- |
| `command` | `"devin"` | Agent executable command (resolved via PATH or relative to config file). |
| `args` | `["acp"]` | Command-line arguments passed to the agent process. |
| `statePath` | `".devin-subagents.json"` | Path for name→sessionId persistence map (survives bridge restarts). |
| `permission` | `"operator"` | Permission policy: `"auto"`/`"always"` to auto-approve, or `"operator"` to hold for host decision. |
| `mode` | `"smart"` | Default permission mode for new sessions. |
| `model` | `"swe-2-max"` | Default model confirmed for new sessions. |
| `rpcTimeoutMs` | `30000` | Timeout in milliseconds for non-prompt ACP RPC calls. |
| `turnIdleTimeoutMs` | `600000` | A turn silent this long is cancelled, then force-closed if it still won't settle (`0` disables). Guards against hung agent streams. |
| `bufferCap` | `500` | Maximum capacity of each session's event ring buffer. |
| `hideFromSessionList` | `true` | Mark sessions with `hidden=1` in Devin session database to hide from session lists. |
| `sessionDbPath` | platform data dir | Override path to Devin's `sessions.db` (used for hiding). |
| `apiKey` | — | API key for the implicit `default` account's ACP `authenticate` handshake. |
| `reportTool` | `true` | Inject `report(message)` checkpoint tool into subagents. |
| `autoNotify` | `true` | Automatically enqueue completion and permission events into the `inbox` field. |
| `reportHint` | `true` | Append a hint to the spawn prompt informing the subagent of the `report` tool. |
| `accounts` | — | Named Devin accounts; each gets its own `devin acp` process. See [Multi-account](#multi-account). |
| `defaultAccount` | first `accounts` key / `"default"` | Account for sessions persisted before `accounts` existed. |
| `maxConcurrentPerAccount` | `4` | Cap on sessions with a turn in flight per account. |

### Multi-account

Each entry in `accounts` is an isolated `devin acp` child process — one Devin login per account. `spawn` assigns sessions automatically: the account with the fewest in-flight turns wins, ties rotate round-robin, and accounts at their cap are skipped. The chosen account is returned in the spawn result and shown by `list`/`poll`.

```json
{
  "accounts": {
    "work":     { "env": { "WINDSURF_API_KEY": "..." } },
    "personal": { "env": { "APPDATA": "C:/devin-profiles/personal" } }
  }
}
```

Credentials per account, either style (or both):

- **`env`** — injected into that account's agent process only. `WINDSURF_API_KEY` (or `DEVIN_API_KEY`) works directly; redirecting `APPDATA` (Windows) / `XDG_DATA_HOME` (Linux/macOS) to a per-account directory gives it an isolated `devin auth login` profile — credentials, session DB and MCP config all stay separate.
- **`apiKey`** — sent via the ACP `authenticate` handshake directly; falls back to `WINDSURF_API_KEY`/`DEVIN_API_KEY` in `env`, then the account's own `credentials.toml`.
- Per-account overrides: `command`, `args`, `sessionDbPath`, `maxConcurrent`, `mode`, `model`, `apiKey`, `env`; anything omitted falls back to the top-level values (`sessionDbPath` falls back to the account's own data dir, not the global one).

Without `accounts`, the bridge behaves exactly as before: a single implicit `default` account from the top-level `command`/`args`. Persisted sessions keep their account across bridge restarts; resuming a session whose account is no longer configured fails with a clear error.

Full example: `devin-subagents.config.example.json`.

---

## Project orchestration

Beyond ad-hoc `spawn`, the bridge can run a **project-level orchestrator**: register a git repository, create batches of tasks with dependencies, let a capacity-aware scheduler dispatch them into isolated `git worktree`s as account slots free up, and merge each finished branch through a semi-automatic review flow. Subagents never touch the base branch — every merge goes through `approve_integration` + `integrate`.

### Concepts

- **Project** — a registered git repo (`create_project`), optionally with `testCommand`/`buildCommand` executed in each task worktree before review and again in the repo after merge.
- **Task** — one unit of work: `name` (unique, also the subagent handle), `task` prompt, `projectId`, optional `dependsOn`, `priority`, `workspaceMode`, `mode`/`model`. Statuses: `pending → queued → running → review → integrating → completed`, plus `failed` / `cancelled` / `blocked` (a dependency was cancelled).
- **Worktree** — `workspaceMode: "worktree"` (default for code) creates `.agent-worktrees/<task>` on branch `agent/<task>`; `"shared"` runs directly in the project dir (research/read-only tasks). Dirty worktree trees are auto-committed before review; worktrees are kept until integration or explicit `cleanup_worktree`.
- **Scheduler** — a global priority queue gated on live account capacity (Σ free `maxConcurrent` slots). Turn ends and capacity changes pump the queue; dependencies gate dispatch, priorities order it, and `cancel_task` removes queued entries.
- **Integration** — a finished worktree task lands in `review` with stored check results. `inspect_integration` shows git state/diff/checks; `approve_integration` + `integrate` run `git merge --no-ff` into the base branch then post-merge checks. Conflicts abort the merge and return the task to `review` with the conflicting file list — nothing is force-resolved. `reject_integration` cancels the task but preserves branch and worktree.

All orchestration state persists to `<statePath>.projects.json`; on restart, interrupted tasks are re-queued and worktree mappings are recovered — in-flight turns are never marked complete by a crash.

### Orchestration tools

| Tool | Description |
| --- | --- |
| `create_project(id, path, testCommand?, buildCommand?, worktreeDir?)` | Register a git repo as an orchestrated project. |
| `get_project(id)` | Project git info + task status counts. |
| `create_tasks(tasks)` | Batch-create tasks with `dependsOn`/`priority`/`workspaceMode`; all-or-nothing validation (duplicate names, unknown deps, cycles rejected). Dependency-free tasks dispatch immediately while capacity lasts. |
| `get_task(id)` / `list_tasks(projectId?, status?)` | Task detail / filtered task list. |
| `cancel_task(id, reason?)` | Cancel queued or running tasks; dependents become `blocked`; worktree and partial work are preserved. |
| `get_scheduler_status()` | Per-account capacity, free slots, and the waiting queue. |
| `list_worktrees()` / `cleanup_worktree(id, force?, deleteBranch?)` | Inspect or explicitly remove task worktrees (dirty trees and unmerged branches need `force`). |
| `list_integrations()` / `inspect_integration(id)` | Tasks awaiting merge review, with git/diff/check details. |
| `approve_integration(id, note?)` / `reject_integration(id, reason)` | Approve or reject a pending merge. |
| `integrate(id)` | Merge an approved `agent/<task>` branch into the base branch, run post-merge checks, clean up on success. |

### Example: three dependent tasks

```jsonc
// 1. register the repo once
create_project({ id: "app", path: "E:/code/my-app", testCommand: "npm test" })

// 2. create a dependency chain — api waits for db-schema, e2e waits for api
create_tasks({ tasks: [
  { name: "db-schema",  title: "DB schema",  projectId: "app", priority: 10,
    task: "Design and implement the database schema migrations." },
  { name: "api",        title: "API layer",  projectId: "app", dependsOn: ["db-schema"],
    task: "Implement the REST API on top of the new schema." },
  { name: "docs-review", projectId: "app", workspaceMode: "shared",
    task: "Review the public API surface and update docs/ (read-only analysis + doc edits)." },
]})

// 3. watch progress
get_scheduler_status()          // capacity + queue
watch()                         // live event stream
list_integrations()             // tasks finished and awaiting review
inspect_integration({ id: "db-schema" })
approve_integration({ id: "db-schema" })
integrate({ id: "db-schema" }) // merge --no-ff + post-merge npm test
```

---

## Development

```bash
npm test         # Deterministic unit tests with built-in mock ACP agent (no external services needed)
npm run smoke    # Smoke handshake test against a real agent
npm run e2e      # End-to-end integration test (requires Devin credentials)
```
