# devin-subagents

简体中文: [README_zh.md](README_zh.md)

> **Fork of [Duro02/devin-subagents](https://github.com/Duro02/devin-subagents)** (`devin-subagents-max`).
> Added on top of upstream:
>
> - **Multi-account pool** — `accounts` config maps names to per-account `devin acp` processes; `spawn` auto-assigns the least-busy account round-robin under `maxConcurrentPerAccount` (default 4). Credentials via `apiKey`/`apiKeyEnv`, `WINDSURF_API_KEY`, or per-account `APPDATA`/`XDG_DATA_HOME` profile dirs.
> - **Explicit ACP `authenticate` handshake** — newer `devin acp` builds ignore local CLI credentials in ACP mode; the bridge now resolves each account's API key (`credentials.toml` included) and authenticates per process.
> - **Turn stall watchdog** — `turnIdleTimeoutMs` (default 10 min) detects turns gone silent (e.g. hung model streams), sends `session/cancel`, then force-closes the turn so sessions and account slots are reclaimed.
> - **Observability & steering tools** — `list` carries a per-subagent `activity` summary; `watch` long-polls the event stream across all subagents; `steer` cancels a running turn and continues with new instructions in-context; `spawn_many` fans out up to 32 sessions per call.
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

### Standard Setup

1. **Register MCP Server**:
   Add to your MCP host configuration:
   ```json
   {
     "mcpServers": {
       "devin": {
         "command": "npx",
         "args": ["-y", "devin-subagents"]
       }
     }
   }
   ```
   > **Note**: The server's `cwd` determines the resolution path for `.devin-subagents.json` (state persistence) and optional `devin-subagents.config.json`. If your host cannot pin `cwd`, pass `--config /path/to/config.json` in `args` and specify an absolute `statePath` in your config.

2. **Install Skill**:
   ```bash
   npx skills add Duro02/devin-subagents -g -a <harness>
   ```
   Or manually copy or symlink `skills/devin-subagents/` to your host's skills directory.

### Agent Self-Installation (Recommended)

Paste this prompt directly to your host agent:

```text
Install devin-subagents into this harness—both the stdio MCP server and the skill. Source: https://github.com/Duro02/devin-subagents (use an existing local clone if available).

1. Register a stdio MCP server named `devin` following this harness's conventions: `npx -y devin-subagents`.
2. Install the skill: `npx skills add Duro02/devin-subagents -g -a <this_harness>`; if that fails, copy or symlink `skills/devin-subagents/` into its user-level skill directory.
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
| `spawn_many(tasks)` | Spawn up to 32 subagents in parallel; per-item failures don't abort the batch. Resolves once all sessions launch. |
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

## Development

```bash
npm test         # Deterministic unit tests with built-in mock ACP agent (no external services needed)
npm run smoke    # Smoke handshake test against a real agent
npm run e2e      # End-to-end integration test (requires Devin credentials)
```
