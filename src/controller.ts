import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient, type Json, type PermissionRequest } from "./acp.js";
import type { AccountSpec } from "./config.js";
import {
  apiKeyFromEnv,
  readApiKeyFromCredentials,
} from "./credentials.js";
import { projectEvents } from "./project.js";
import { buildSnapshot } from "./observe.js";
import { Registry, type SubSession } from "./registry.js";
import { SessionDb } from "./sessiondb.js";
import { NotifyHub, type MailEntry } from "./notify.js";

/**
 * Env marker injected into every spawned `devin acp` child. devin CLI
 * loads the user-scope mcp_config.json inside those sessions too, so a
 * bridge booted there would re-expose the spawn tools and recurse
 * without bound — index.ts detects the marker and serves an empty
 * toolset instead.
 */
export const NESTED_DEPTH_ENV = "DEVIN_SUBAGENTS_DEPTH";

export interface ControllerConfig {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** named Devin accounts; each is backed by its own `devin acp` process */
  accounts?: Record<string, AccountSpec>;
  /** account for sessions persisted before `accounts` existed */
  defaultAccount?: string;
  /** per-account cap on sessions with a turn in flight (default 4) */
  maxConcurrentPerAccount?: number;
  statePath: string;
  /** auto = pick allow_once; always = pick allow_always; operator = queue for permission */
  permission: "auto" | "always" | "operator";
  /** default mode applied at session/new (e.g. "smart") */
  mode?: string;
  /** default model confirmed at session/new (e.g. "swe-2-max") */
  model?: string;
  /** API key for the implicit default account's ACP authenticate */
  apiKey?: string;
  /**
   * When `mode` comes from a config file it is deliberate: an
   * unadvertised value then rejects the spawn (per-call params are always
   * strict). Built-in defaults degrade to *_skipped events. Models are
   * always strict at spawn — a session must never silently run an ambient
   * model the caller didn't choose.
   */
  modeStrict?: boolean;
  /** timeout for non-prompt agent RPCs (session/prompt is unbounded) */
  rpcTimeoutMs?: number;
  /**
   * turn idle timeout: a turn with no session/update or permission
   * activity this long is cancelled, then force-closed if it still does
   * not settle (default 600000; 0 disables)
   */
  turnIdleTimeoutMs?: number;
  /** per-session event ring buffer size */
  bufferCap?: number;
  /**
   * mark managed sessions hidden=1 in devin's session DB so they stay out
   * of user-facing session lists (/resume, `devin list`, agent-side
   * session/list). The flag is flipped directly in
   * `<data-dir>/devin/cli/sessions.db` — `session/new` has no switch for
   * it. Hidden sessions still `session/load` fine, so bridge resume is
   * unaffected; the interactive `devin -r <id>` lookup no longer resolves
   * them. Best-effort: a missing/old-schema DB disables the feature
   * silently (one log line), never a tool call.
   */
  hideFromSessionList: boolean;
  /** devin session DB override; default = platform data dir path */
  sessionDbPath?: string;
  /** inject the `report` MCP tool into subagent sessions (default true) */
  reportTool?: boolean;
  /** bridge-side notices on turn_end / permission_request (default true) */
  autoNotify?: boolean;
  /** append a report-tool usage hint to the spawn task (default true) */
  reportHint?: boolean;
  /** fired once per settled turn (after activeTurn clears) — orchestrator hook */
  onTurnEnd?: (name: string, stopReason: string) => void;
  /** fired whenever a session may have freed an account slot — scheduler pump */
  onCapacityChange?: () => void;
  onLog?: (line: string) => void;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ID_RE = /^[^\s\\]{1,128}$/;
const MAX_TEXT = 256_000;
const QUEUE_CAP = 32;
/** wait() hard ceiling — bounds a single blocking call; hosts may time out earlier */
const WAIT_MAX_MS = 3_600_000;
export const WAIT_DEFAULT_MS = 600_000;
/** Sentinels accepted for mode/model: "use the agent's own default". */
const NO_SET = new Set(["default", "none"]);
/** sibling of controller.js in dist/ — the per-session report MCP server */
const CHILD_PATH = fileURLToPath(new URL("child.js", import.meta.url));
const REPORT_HINT =
  "\n\n[orchestration] This session exposes a `report` tool: call " +
  "report(message) to send a progress checkpoint, question, or final " +
  "summary to the agent that spawned you. It is fire-and-forget — do " +
  "not wait for a reply.";

function vName(name: string): void {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new Error(
      `invalid subagent name "${name}" — use 1-64 chars from [A-Za-z0-9._-], starting with a letter or digit`,
    );
  }
}

function vText(text: unknown, what: string): asserts text is string {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error(`${what} must be a non-empty string`);
  }
  if (text.length > MAX_TEXT) {
    throw new Error(`${what} exceeds ${MAX_TEXT} chars`);
  }
}

function vCwd(cwd: string): string {
  if (!path.isAbsolute(cwd)) {
    throw new Error(`cwd must be an absolute path, got "${cwd}"`);
  }
  let st;
  try {
    st = statSync(cwd);
  } catch {
    throw new Error(`cwd "${cwd}" does not exist`);
  }
  if (!st.isDirectory()) throw new Error(`cwd "${cwd}" is not a directory`);
  return cwd;
}

function vId(id: string, what: string): void {
  if (typeof id !== "string" || !ID_RE.test(id)) {
    throw new Error(`invalid ${what} "${id}" (1-128 chars, no whitespace)`);
  }
}

/** resolved per-account launch spec (defaults already applied) */
interface AccountLaunch {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** ACP authenticate api_key; undefined = agent handles auth itself */
  apiKey?: string;
  sessionDbPath?: string;
  maxConcurrent: number;
  /** per-account default mode/model for new sessions (override globals) */
  mode?: string;
  model?: string;
}

interface AccountRuntime {
  launch: AccountLaunch;
  client: AcpClient;
  /** lazily opened session DB for this account's data dir */
  sessionDb?: SessionDb;
  /** last-advertised agent-level caps seen on this account's sessions */
  modes?: string[];
  models?: string[];
  mode?: string;
  model?: string;
}

export class Controller {
  /** account runtimes keyed by account name (insertion order = spawn order) */
  private accounts = new Map<string, AccountRuntime>();
  /** account used for persisted sessions recorded without one */
  private defaultAccount: string;
  /** round-robin cursor for tie-breaking account picks */
  private rrOffset = 0;
  /** sweeper that detects turns gone silent (hung agent streams) */
  private stallTimer?: NodeJS.Timeout;
  /** blocked watch() callers woken by any appended event */
  private watchWaiters = new Set<() => void>();
  readonly registry: Registry;
  /** account -> session ids offered to sessionDb but not yet confirmed hidden */
  private hiddenPending = new Map<string, Set<string>>();
  /** session ids confirmed hidden (by us or already flagged) */
  private hiddenDone = new Set<string>();
  /** subagent-originated notices → parent session (inbox piggyback) */
  private hub: NotifyHub;

  constructor(private cfg: ControllerConfig) {
    this.hub = new NotifyHub({
      mailboxPath: `${cfg.statePath}.mailbox.jsonl`,
      // a child report() also lands in the session event log: it wakes
      // wait() and stays readable via poll(logs) — same record, three views
      onEntry: (e) => {
        if (this.registry.get(e.name)) {
          this.registry.append(e.name, "report", { text: e.text });
        }
      },
      onLog: cfg.onLog,
    });
    this.registry = new Registry(cfg.statePath, {
      bufferCap: cfg.bufferCap,
      onLog: cfg.onLog,
      onEvent: () => {
        for (const w of this.watchWaiters) w();
      },
    });
    for (const [name, launch] of this.accountLaunches()) {
      const client = new AcpClient({
        command: launch.command,
        args: launch.args,
        cwd: cfg.cwd,
        env: launch.env,
        apiKey: launch.apiKey,
        rpcTimeoutMs: cfg.rpcTimeoutMs,
      });
      client.onSessionUpdate = ({ sessionId, update }) =>
        this.handleSessionUpdate(sessionId, update);
      client.onPermissionRequest = (req) => this.handlePermission(client, req);
      // only this account's sessions die with its process — other
      // accounts' agents are independent children
      client.onAgentExit = (code) => {
        this.registry.markAllDead(code, name);
        this.cfg.onCapacityChange?.();
      };
      client.onLog =
        cfg.onLog ?? ((line) => process.stderr.write(`[devin] ${line}\n`));
      this.accounts.set(name, { launch, client });
    }
    this.defaultAccount =
      cfg.defaultAccount ??
      (cfg.accounts && Object.keys(cfg.accounts).length
        ? Object.keys(cfg.accounts)[0]
        : "default");
    const stallTimeout = cfg.turnIdleTimeoutMs ?? 0;
    if (stallTimeout > 0) {
      // ~4 sweeps per timeout window, capped at 30s for the default 10min
      const every = Math.min(30_000, Math.max(50, Math.floor(stallTimeout / 4)));
      this.stallTimer = setInterval(() => this.checkTurnStalls(), every);
      this.stallTimer.unref();
    }
  }

  /**
   * Single-account view kept for callers/tests that predate the pool:
   * the default account's client. Prefer clientFor(session).
   */
  get acp(): AcpClient {
    return this.clientForAccount(this.defaultAccount);
  }

  /** All account runtimes (name -> client/spec), in spawn order. */
  get accountClients(): ReadonlyMap<string, AccountRuntime> {
    return this.accounts;
  }

  /**
   * Resolve the launch spec for every configured account. With no
   * `accounts` block this is a single implicit "default" account built
   * from the top-level command/args/env/sessionDbPath — identical to the
   * pre-multi-account behavior.
   */
  private accountLaunches(): Map<string, AccountLaunch> {
    const out = new Map<string, AccountLaunch>();
    const cap = this.cfg.maxConcurrentPerAccount ?? 4;
    const named = this.cfg.accounts ?? {};
    if (Object.keys(named).length === 0) {
      out.set("default", {
        command: this.cfg.command,
        args: this.cfg.args,
        env: { ...this.cfg.env, [NESTED_DEPTH_ENV]: "1" },
        // precedence: explicit apiKey > env keys > credentials.toml under
        // the effective data dir (the normal `devin auth login` profile)
        apiKey:
          this.cfg.apiKey ??
          apiKeyFromEnv(this.cfg.env) ??
          readApiKeyFromCredentials(
            this.cfg.env ? { ...process.env, ...this.cfg.env } : process.env,
          ),
        sessionDbPath: this.cfg.sessionDbPath,
        maxConcurrent: cap,
      });
      return out;
    }
    for (const [name, a] of Object.entries(named)) {
      // cfg.env is the shared base; account env overrides it. The global
      // sessionDbPath describes the *default* data dir — named accounts
      // resolve their own unless they set sessionDbPath explicitly.
      const env =
        this.cfg.env || a.env
          ? { ...this.cfg.env, ...a.env, [NESTED_DEPTH_ENV]: "1" }
          : { [NESTED_DEPTH_ENV]: "1" };
      out.set(name, {
        command: a.command ?? this.cfg.command,
        args: a.args ?? this.cfg.args,
        env,
        // explicit apiKey > env keys > credentials.toml under the
        // effective data dir (env-redirected profiles resolve their own
        // file; an unspec'd account shares the default login's)
        apiKey:
          a.apiKey ??
          apiKeyFromEnv(env) ??
          readApiKeyFromCredentials(
            env ? { ...process.env, ...env } : process.env,
          ),
        sessionDbPath: a.sessionDbPath,
        maxConcurrent: a.maxConcurrent ?? cap,
        mode: a.mode,
        model: a.model,
      });
    }
    return out;
  }

  private clientForAccount(account: string): AcpClient {
    const rt = this.accounts.get(account);
    if (!rt) {
      throw new Error(`account "${account}" is not configured`);
    }
    return rt.client;
  }

  private clientFor(s: SubSession): AcpClient {
    return this.clientForAccount(s.account);
  }

  /** Sessions on `account` with a turn in flight or being created. */
  private activeCount(account: string): number {
    let n = 0;
    for (const name of this.registry.names()) {
      const s = this.registry.get(name);
      if (
        s &&
        s.account === account &&
        (s.status === "starting" || s.status === "running")
      ) {
        n++;
      }
    }
    return n;
  }

  /** Public capacity view for the orchestrator's scheduler. */
  accountUsage(): { account: string; used: number; cap: number }[] {
    return [...this.accounts.entries()].map(([account, rt]) => ({
      account,
      used: this.activeCount(account),
      cap: rt.launch.maxConcurrent,
    }));
  }

  /** Sessions in starting/running across every account. */
  activeTotal(): number {
    let n = 0;
    for (const account of this.accounts.keys()) n += this.activeCount(account);
    return n;
  }

  /** Sum of every account's effective concurrency cap. */
  totalCapacity(): number {
    let n = 0;
    for (const rt of this.accounts.values()) n += rt.launch.maxConcurrent;
    return n;
  }

  /** Dynamic spawn_many ceiling: total pool capacity. */
  maxBatchSize(): number {
    return Math.max(1, this.totalCapacity());
  }

  /**
   * Pick the account for a new session: fewest active sessions wins,
   * ties rotate round-robin; accounts at their concurrency cap are
   * ineligible. Throws when every account is saturated.
   */
  private pickAccount(): string {
    const names = [...this.accounts.keys()];
    const eligible = names
      .map((n, i) => ({ n, i, active: this.activeCount(n) }))
      .filter((e) => e.active < this.accounts.get(e.n)!.launch.maxConcurrent);
    if (eligible.length === 0) {
      const detail = names
        .map(
          (n) =>
            `${n}=${this.activeCount(n)}/${this.accounts.get(n)!.launch.maxConcurrent}`,
        )
        .join(", ");
      throw new Error(`all accounts at concurrency limit (${detail})`);
    }
    const dist = (i: number) => (i - this.rrOffset + names.length) % names.length;
    eligible.sort((a, b) => a.active - b.active || dist(a.i) - dist(b.i));
    const picked = eligible[0];
    this.rrOffset = (picked.i + 1) % names.length;
    return picked.n;
  }

  private handleSessionUpdate(sessionId: string, update: Json): void {
    const s = this.bySessionId(sessionId);
    if (!s) return;
    s.lastTurnActivity = Date.now();
    const kind =
      typeof update.sessionUpdate === "string" ? update.sessionUpdate : "update";
    if (kind === "current_mode_update" && update.currentModeId !== undefined) {
      s.currentMode = String(update.currentModeId);
    }
    if (kind === "config_option_update") {
      this.applyConfigOptions(s, update);
    }
    this.registry.append(s.name, kind, update);
  }

  /**
   * Offer a session id for hiding on its account's session DB; rows
   * persist lazily (first prompt), so unconfirmed ids stay pending and
   * every flushHidden() call retries.
   */
  private trackHidden(sessionId: string, account: string): void {
    if (this.hiddenDone.has(sessionId) || !this.cfg.hideFromSessionList) {
      return;
    }
    let set = this.hiddenPending.get(account);
    if (!set) this.hiddenPending.set(account, (set = new Set()));
    set.add(sessionId);
    this.flushHidden();
  }

  private sessionDbFor(account: string): SessionDb | undefined {
    if (!this.cfg.hideFromSessionList) return undefined;
    const rt = this.accounts.get(account);
    if (!rt) return undefined;
    if (!rt.sessionDb) {
      // effective env mirrors what the child sees (AcpClient merges
      // process.env underneath) so a redirected APPDATA/XDG_DATA_HOME
      // resolves this account's own sessions.db
      const env = rt.launch.env
        ? { ...process.env, ...rt.launch.env }
        : process.env;
      rt.sessionDb = new SessionDb(
        rt.launch.sessionDbPath ?? SessionDb.defaultPath(env),
        this.cfg.onLog,
      );
    }
    return rt.sessionDb;
  }

  private flushHidden(): void {
    for (const [account, ids] of this.hiddenPending) {
      const db = this.sessionDbFor(account);
      if (!db || ids.size === 0) continue;
      for (const id of db.markHidden([...ids])) {
        ids.delete(id);
        this.hiddenDone.add(id);
      }
      if (ids.size === 0) this.hiddenPending.delete(account);
    }
  }

  /**
   * MCP server spec injected into every subagent session: the `report`
   * tool that lets the subagent push notices to the parent agent.
   * Verified shape for devin acp (stdio variant).
   */
  private childMcpSpec(name: string): Json[] {
    if (this.cfg.reportTool === false) return [];
    return [
      {
        type: "stdio",
        name: "devin-subagents",
        command: process.execPath,
        args: [
          CHILD_PATH,
          "--name",
          name,
          "--mailbox",
          this.hub.mailboxPath,
        ],
        env: [],
      },
    ];
  }

  /** Undelivered notices, consumed to piggyback on tool results. */
  notifyInbox(): MailEntry[] {
    return this.hub.drainInbox();
  }

  /** Release the mailbox watcher and every account's agent process. */
  close(): void {
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.hub.close();
    for (const rt of this.accounts.values()) {
      rt.client.kill();
      rt.sessionDb?.close();
    }
  }

  private bySessionId(sessionId: string) {
    if (!sessionId) return undefined;
    for (const name of this.registry.names()) {
      const s = this.registry.get(name);
      if (s?.sessionId === sessionId) return s;
    }
    return undefined;
  }

  private require(name: string) {
    const s = this.registry.get(name);
    if (!s) {
      const persisted = this.registry.persisted()[name];
      const hint = persisted
        ? ` A persisted session "${name}" exists — call resume first.`
        : "";
      throw new Error(`unknown subagent "${name}".${hint}`);
    }
    return s;
  }

  private handlePermission(client: AcpClient, req: PermissionRequest): void {
    const s = this.bySessionId(req.sessionId);
    if (s) s.lastTurnActivity = Date.now();
    const pick = (kinds: string[]) =>
      req.options.find((o) => kinds.includes(o.kind))?.optionId;

    if (this.cfg.permission === "operator") {
      if (!s) {
        // Can't surface it to the operator — deny rather than auto-allow.
        client.cancelPermission(req.requestId);
        return;
      }
      if (s.pendingPermission) {
        // A session can only have one meaningful pending request; the older
        // one is stale — cancel it so the agent is never left hanging.
        client.cancelPermission(s.pendingPermission.requestId);
        this.registry.append(s.name, "permission_superseded", {
          requestId: s.pendingPermission.requestId,
        });
      }
      this.registry.setPermission(s.name, req);
      this.registry.append(s.name, "permission_request", {
        requestId: req.requestId,
        toolCall: req.toolCall,
        options: req.options,
      });
      if (this.cfg.autoNotify !== false) {
        const tool = String(
          req.toolCall.title ?? req.toolCall.toolCallId ?? "tool call",
        );
        this.hub.deliver({
          name: s.name,
          at: Date.now(),
          text: `requests permission: ${tool} — approve/deny via the permission tool`,
        });
      }
      return;
    }
    const optionId =
      this.cfg.permission === "always"
        ? (pick(["allow_always"]) ?? pick(["allow_once"]) ?? pick(["allow"]))
        : (pick(["allow_once"]) ?? pick(["allow_always"]) ?? pick(["allow"]));
    if (optionId !== undefined) {
      if (s)
        this.registry.append(s.name, "permission_auto", {
          requestId: req.requestId,
          toolCall: req.toolCall,
          optionId,
        });
      client.answerPermission(req.requestId, optionId);
    } else {
      client.cancelPermission(req.requestId);
    }
  }

  /**
   * Serialized turn runner: at most one session/prompt is in flight per
   * session. `send` during a turn enqueues; when the active turn resolves we
   * pop the next text and start it as a new turn. Completions are guarded by
   * the turn id so a stale/overtaken result can never flip status.
   */
  private runTurn(s: SubSession, text: string): void {
    const turn = ++s.turnSeq;
    s.activeTurn = turn;
    s.lastTurnActivity = Date.now();
    s.stallCancelAt = 0;
    this.registry.mark(s.name, "running");
    this.registry.append(s.name, "turn_start", { text, turn });
    this.clientFor(s).prompt(s.sessionId, text).then(
      (result) =>
        this.endTurn(s, turn, String(result.stopReason ?? "end_turn"), {
          result,
        }),
      (err: Error) => this.endTurn(s, turn, "error", { error: err.message }),
    );
  }

  private endTurn(
    s: SubSession,
    turn: number,
    stopReason: string,
    extra: Json,
  ): void {
    if (this.registry.get(s.name) !== s) return; // session released/respawned
    this.registry.append(s.name, "turn_end", { turn, stopReason, ...extra });
    if (s.activeTurn !== turn) return; // superseded; another path owns status
    s.activeTurn = 0;
    s.stallCancelAt = 0;
    this.cfg.onTurnEnd?.(s.name, stopReason);
    this.cfg.onCapacityChange?.();
    if (s.status === "stopped" || s.status === "dead") {
      s.queue = []; // a late settle never runs queued prompts
      return;
    }
    if (s.queue.length > 0) {
      if (!s.configuring) {
        this.runTurn(s, s.queue.shift()!);
      }
      // else a set_mode/set_model RPC is in flight: it drains the queue
      // when it resolves; status stays "running" until then.
      return;
    }
    // records lastStopReason even when already idle (e.g. resumed while the
    // cancelled prompt was still settling)
    this.registry.mark(s.name, "idle", stopReason);
    // The session went quiet: queue empty, nothing running. A "cancelled"
    // settle is the bridge's own interrupt/stop — the caller already knows.
    if (this.cfg.autoNotify !== false && stopReason !== "cancelled") {
      const tail = s.obs.latestText?.text.slice(-400);
      this.hub.deliver({
        name: s.name,
        at: Date.now(),
        text: `turn ${turn} ended (${stopReason})${tail ? ` — ${tail}` : ""}`,
      });
    }
  }

  /** Start the next queued prompt if nothing is running/configuring. */
  private drainQueue(s: SubSession): void {
    if (
      s.activeTurn === 0 &&
      s.queue.length > 0 &&
      (s.status === "running" || s.status === "idle")
    ) {
      this.runTurn(s, s.queue.shift()!);
    }
  }

  /**
   * Stall sweeper: a turn that has produced no session/update or
   * permission activity for `turnIdleTimeoutMs` is almost certainly hung
   * (e.g. the agent's model stream died silently — session/prompt has no
   * RPC timeout by design). First sweep sends session/cancel; if the turn
   * still hasn't settled one timeout later it is force-closed locally so
   * the session and its account concurrency slot are released. A late
   * prompt resolution is discarded by the turn-id guard in endTurn.
   */
  private checkTurnStalls(): void {
    const timeout = this.cfg.turnIdleTimeoutMs ?? 0;
    if (timeout <= 0) return;
    const now = Date.now();
    for (const name of this.registry.names()) {
      const s = this.registry.get(name);
      if (!s || s.activeTurn === 0 || !s.sessionId) continue;
      const idleMs = now - (s.lastTurnActivity || now);
      if (idleMs < timeout) continue;
      if (s.stallCancelAt === 0) {
        s.stallCancelAt = now;
        this.registry.append(name, "turn_stalled", {
          turn: s.activeTurn,
          idleMs,
        });
        this.cfg.onLog?.(
          `subagent "${name}": turn ${s.activeTurn} silent for ${Math.round(idleMs / 1000)}s — sending session/cancel`,
        );
        try {
          this.clientFor(s).cancel(s.sessionId);
        } catch (e) {
          this.cfg.onLog?.(
            `subagent "${name}": stall cancel failed: ${e instanceof Error ? e.message : e}`,
          );
        }
        continue;
      }
      if (now - s.stallCancelAt >= timeout) {
        const turn = s.activeTurn;
        this.registry.append(name, "turn_stalled_force", { turn, idleMs });
        this.cfg.onLog?.(
          `subagent "${name}": turn ${turn} ignored cancel for ${Math.round(idleMs / 1000)}s — force-closing`,
        );
        this.endTurn(s, turn, "stalled", { forced: true });
      }
    }
  }

  /** Mode/model capabilities from session/new or session/load results. */
  private recordCaps(s: SubSession, res: Json): void {
    const modes = res.modes as
      | { availableModes?: ({ id?: string } | string)[]; currentModeId?: string }
      | undefined;
    if (modes?.availableModes) {
      s.availableModes = modes.availableModes
        .map((m) => (typeof m === "string" ? m : String(m.id ?? "")))
        .filter(Boolean);
    }
    if (modes?.currentModeId !== undefined) {
      s.currentMode = String(modes.currentModeId);
    }
    const models = res.models as
      | {
          availableModels?: ({ id?: string; modelId?: string } | string)[];
          currentModelId?: string;
        }
      | undefined;
    if (models?.availableModels) {
      s.availableModels = models.availableModels
        .map((m) =>
          typeof m === "string" ? m : String(m.modelId ?? m.id ?? ""),
        )
        .filter(Boolean);
    }
    if (models?.currentModelId !== undefined) {
      s.currentModel = String(models.currentModelId);
    }
    // devin additionally surfaces select-style configOptions (model picker
    // etc.); use them to fill any gaps the typed fields didn't cover.
    this.applyConfigOptions(s, res);
    this.mergeAgentCaps(s);
  }

  /** Keep the last-seen agent-level caps for the `models` tool. */
  private mergeAgentCaps(s: SubSession): void {
    const rt = this.accounts.get(s.account);
    if (!rt) return;
    if (s.availableModes) rt.modes = s.availableModes;
    if (s.availableModels) rt.models = s.availableModels;
    if (s.currentMode) rt.mode = s.currentMode;
    if (s.currentModel) rt.model = s.currentModel;
  }

  private applyConfigOptions(s: SubSession, carrier: Json): void {
    const list = carrier.configOptions;
    if (!Array.isArray(list)) return;
    for (const o of list as Json[]) {
      // token match on category/id/name — "model" contains "mode" as a
      // substring, so includes() would collide
      const tokens = `${o.category ?? ""} ${o.id ?? ""} ${o.name ?? ""}`
        .toLowerCase()
        .split(/[\s_-]+/);
      const opts = Array.isArray(o.options) ? (o.options as Json[]) : [];
      const values = opts
        .map((v) =>
          typeof v === "string"
            ? v
            : String(v.value ?? v.id ?? v.name ?? ""),
        )
        .filter(Boolean);
      // config_option_update echoes are authoritative — update
      // unconditionally (an async update may arrive after a set_*).
      if (tokens.includes("model")) {
        if (values.length) s.availableModels = values;
        if (o.currentValue !== undefined) {
          s.currentModel = String(o.currentValue);
        }
      } else if (tokens.includes("mode")) {
        if (values.length) s.availableModes = values;
        if (o.currentValue !== undefined) {
          s.currentMode = String(o.currentValue);
        }
      }
    }
    this.mergeAgentCaps(s);
  }

  /**
   * Extract the agent-confirmed value of a config option from a
   * set_config_option response's echoed configOptions (match = "model").
   * Returns undefined when the response carries no such option.
   */
  private confirmedConfigValue(res: Json, match: string): string | undefined {
    const list = res.configOptions;
    if (!Array.isArray(list)) return undefined;
    for (const o of list as Json[]) {
      // token match: "model" must not hit a "mode" lookup ("model" contains
      // "mode" as a substring — includes() would collide)
      const tokens = `${o.category ?? ""} ${o.id ?? ""} ${o.name ?? ""}`
        .toLowerCase()
        .split(/[\s_-]+/);
      if (tokens.includes(match)) {
        const v = o.currentValue ?? o.value;
        if (v !== undefined) return String(v);
      }
    }
    return undefined;
  }

  /**
   * Apply a wanted mode/model after session creation/load. Mode: when the
   * caller explicitly asked (`strict`), an unadvertised value or a set_*
   * failure rejects the call; configured defaults degrade to
   * *_skipped/*_failed events. Model additionally requires the agent to
   * echo the exact value — `requireModel` (spawn) makes any failure fatal
   * so a session never silently runs an ambient model; resume passes
   * false to degrade gracefully when re-asserting a saved selection.
   */
  private async applyCaps(
    s: SubSession,
    wantMode: string | undefined,
    wantModel: string | undefined,
    strictMode: boolean,
    requireModel: boolean,
  ): Promise<void> {
    const apply = async (
      what: "mode" | "model",
      want: string | undefined,
      available: string[] | undefined,
      strict: boolean,
    ): Promise<void> => {
      if (!want || NO_SET.has(want)) return;
      const current = what === "mode" ? s.currentMode : s.currentModel;
      if (current === want) return;
      const fatal = strict || (what === "model" && requireModel);
      if (!available?.includes(want)) {
        const detail = `${what} "${want}" not advertised by the agent (available: ${available?.join(", ") || "none"})`;
        if (fatal) throw new Error(`spawn "${s.name}": ${detail}`);
        this.registry.append(s.name, `${what}_skipped`, {
          wanted: want,
          available: available ?? [],
        });
        return;
      }
      try {
        if (what === "mode") {
          const res = await this.clientFor(s).setMode(s.sessionId, want);
          const confirmed = this.confirmedConfigValue(res, "mode");
          if (confirmed !== undefined && confirmed !== want) {
            throw new Error(
              `agent confirmed mode "${confirmed}", wanted "${want}"`,
            );
          }
          s.currentMode = confirmed ?? want;
        } else {
          // devin applies model selection via session/set_config_option
          // (session/set_model is not implemented) and echoes the new
          // currentValue in configOptions. No echo = no confirmation =
          // error; never claim a model the agent didn't confirm.
          const res = await this.clientFor(s).setConfigOption(
            s.sessionId,
            "model",
            want,
          );
          const confirmed = this.confirmedConfigValue(res, "model");
          if (confirmed !== want) {
            throw new Error(
              confirmed === undefined
                ? `agent did not confirm model "${want}"`
                : `agent confirmed model "${confirmed}", wanted "${want}"`,
            );
          }
          s.currentModel = confirmed;
          const rt = this.accounts.get(s.account);
          if (rt) rt.model = confirmed;
        }
      } catch (e) {
        if (fatal) throw e;
        this.registry.append(s.name, `${what}_failed`, {
          wanted: want,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    };
    await apply("mode", wantMode, s.availableModes, strictMode);
    await apply("model", wantModel, s.availableModels, requireModel);
  }

  async spawn(
    name: string,
    task: string,
    cwd?: string,
    mode?: string,
    model?: string,
  ): Promise<Json> {
    vName(name);
    vText(task, "task");
    const workdir = cwd !== undefined ? vCwd(cwd) : this.cfg.cwd;
    if (mode !== undefined) vId(mode, "mode");
    if (model !== undefined) vId(model, "model");
    // Account is chosen before the claim so the concurrency cap counts
    // this spawn; fewest-active wins, ties rotate round-robin.
    const account = this.pickAccount();
    // Synchronous claim before any await: concurrent spawns of the same
    // name can never both reach session/new.
    const s = this.registry.claim(name, account); // live dupe -> "already exists"
    if (this.registry.persisted()[name]) {
      this.registry.release(name);
      throw new Error(
        `subagent "${name}" is persisted from an earlier run — call resume instead (or pick a different name)`,
      );
    }
    s.cwd = workdir;
    const rt = this.accounts.get(account)!;
    const client = rt.client;
    try {
      await client.ensureStarted();
      const res = await client.newSession(
        workdir,
        this.childMcpSpec(name),
      );
      const sessionId = String(res.sessionId);
      // Keep status "starting" through capability setup: a racing send
      // must queue behind the initial prompt, not overtake it before the
      // model is applied.
      s.sessionId = sessionId;
      s.cwd = workdir;
      this.recordCaps(s, res);
      // priority: per-call arg > config-file value > built-in default.
      // Per-call and file-specified modes are strict; models always
      // require exact agent confirmation — an unconfirmed/unavailable
      // model fails the spawn rather than running an ambient one.
      await this.applyCaps(
        s,
        mode ?? rt.launch.mode ?? this.cfg.mode,
        model ?? rt.launch.model ?? this.cfg.model,
        mode !== undefined ||
          rt.launch.mode !== undefined ||
          this.cfg.modeStrict === true,
        /*requireModel*/ true,
      );
      this.registry.activate(name, sessionId, workdir);
      this.trackHidden(sessionId, s.account);
      const hint =
        this.cfg.reportTool !== false && this.cfg.reportHint !== false
          ? REPORT_HINT
          : "";
      this.runTurn(s, task + hint);
      return {
        name,
        sessionId,
        account: s.account,
        status: s.status,
        turn: s.turnSeq,
        mode: s.currentMode,
        model: s.currentModel,
      };
    } catch (e) {
      // Forget any half-created record so the name is immediately reusable;
      // the orphaned agent-side session is still visible via list.
      this.registry.release(name, true);
      throw e;
    }
  }

  async send(name: string, text: string): Promise<Json> {
    const s = this.require(name);
    vText(text, "text");
    if (s.status === "dead") {
      throw new Error(`"${name}" is dead; resume it first`);
    }
    if (s.status === "stopped") {
      throw new Error(`"${name}" is stopped; resume it first`);
    }
    if (s.status === "starting" || s.activeTurn !== 0 || s.configuring) {
      // A turn is in flight — including a just-cancelled prompt whose reply
      // hasn't landed yet — or a mode/model change is being applied.
      // Enqueue FIFO; it starts when the turn/config settles.
      if (s.queue.length >= QUEUE_CAP) {
        throw new Error(`"${name}" queue is full (${QUEUE_CAP} pending)`);
      }
      s.queue.push(text);
      this.registry.append(name, "queued", {
        text,
        position: s.queue.length,
      });
      return {
        name,
        status: s.status,
        queued: true,
        position: s.queue.length,
      };
    }
    this.runTurn(s, text);
    return { name, status: "running", queued: false, turn: s.turnSeq };
  }

  /**
   * detail: "inspect" (default) = persistent snapshot of what the agent is
   * doing — lifecycle fields plus turn timing, last output, active tool
   * calls, current plan step, latest text, latest error and activity ages.
   * It never reads or moves the log cursor and survives buffer eviction.
   * "logs" = chronological normalized event entries (seq + bridge receipt
   * `at`), paged by an implicit read cursor; `limit` bounds each page and
   * nextCursor/hasMore continue it — bounded pages never skip unconsumed
   * records. An explicit `since` replays without moving the cursor.
   *
   * wait_ms: inspect waits for events newer than `since` (a snapshot cursor
   * from an earlier inspect) or — when `since` is omitted — newer than the
   * head captured at call time, so unread logs never force a busy return.
   * logs waits only when nothing new sits past the effective read cursor.
   */
  async poll(
    name: string,
    waitMs = 0,
    since?: number,
    detail: "inspect" | "logs" = "inspect",
    limit?: number,
  ): Promise<Json> {
    const s = this.require(name);
    this.flushHidden();
    if (since !== undefined && (!Number.isInteger(since) || since < 0)) {
      throw new Error(`since must be a non-negative integer, got ${since}`);
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error(`limit must be a positive integer, got ${limit}`);
    }
    const wait = Math.max(0, Math.min(waitMs, 60_000));
    const canWait =
      s.status === "running" ||
      s.status === "starting" ||
      s.activeTurn !== 0; // a cancelled prompt may still be settling
    if (wait > 0 && canWait) {
      const baseline =
        detail === "logs" ? (since ?? s.readCursor) : (since ?? s.head);
      if (s.head <= baseline) {
        await this.registry.waitForEvent(name, wait);
      }
    }
    // the session may have been released while we waited (failed spawn)
    const cur = this.registry.get(name) ?? s;
    const base: Json = {
      name,
      account: cur.account,
      status: cur.status,
      lastStopReason: cur.lastStopReason,
      pendingPermission: cur.pendingPermission,
      turn: cur.turnSeq,
      activeTurn: cur.activeTurn,
      queued: cur.queue.length,
      mode: cur.currentMode,
      model: cur.currentModel,
    };
    if (detail === "logs") {
      const d = this.registry.drain(name, { since, limit });
      return {
        ...base,
        events: projectEvents(d?.events ?? []),
        nextCursor: d?.nextCursor ?? 0,
        hasMore: d?.hasMore ?? false,
        droppedEvents: d?.dropped ?? 0,
      };
    }
    const now = Date.now();
    return {
      ...base,
      cursor: cur.head, // snapshot version — pass back as `since` to wait on change
      capturedAt: new Date(now).toISOString(),
      snapshot: buildSnapshot(cur.obs, now),
    };
  }

  /**
   * Block until the subagent needs attention or `timeoutMs` elapses.
   *
   * Wake reasons (returned as `wake`):
   *  - "done":       turn drained to idle — `output` carries the finished
   *                  turn's full text (the deliverable; truncated>64k flags)
   *  - "permission": operator-mode request is pending approval
   *  - "report":     an unacknowledged report() checkpoint exists
   *  - "stopped"/"dead": terminal lifecycle states
   *  - "timeout":    still working; the snapshot shows what it's doing
   *  - "cancelled":  `signal` aborted — the waiter stopped; the Devin turn
   *                  behind it is untouched
   *
   * Report delivery is an unacknowledged queue, not a per-call baseline:
   * a report that arrived before this wait began is still returned once —
   * then `reportDeliveredSeq` advances so the same report never repeats in
   * later unrelated waits. Each blocked wait keeps its own delivery cursor,
   * so every waiter already parked when a report lands observes it (first
   * come, all served); a wait started afterwards does not see it again.
   *
   * A state already needing attention at call time returns immediately —
   * wait() on an idle subagent answers "is it done?" with no delay.
   */
  async wait(
    name: string,
    timeoutMs = WAIT_DEFAULT_MS,
    signal?: AbortSignal,
  ): Promise<Json> {
    const s = this.require(name);
    this.flushHidden();
    const started = Date.now();
    const deadline = started + Math.max(0, Math.min(timeoutMs, WAIT_MAX_MS));
    let delivered = s.reportDeliveredSeq; // per-call delivery cursor
    const attention = (cur: SubSession): Json | undefined => {
      if (cur.pendingPermission) {
        return { wake: "permission", permission: cur.pendingPermission };
      }
      const rep = cur.reportLog.find((r) => r.seq > delivered);
      if (rep) {
        delivered = rep.seq;
        if (rep.seq > cur.reportDeliveredSeq) cur.reportDeliveredSeq = rep.seq;
        return { wake: "report", report: rep.data };
      }
      if (cur.status === "dead") return { wake: "dead" };
      if (cur.status === "stopped") return { wake: "stopped" };
      if (cur.status === "idle" && cur.activeTurn === 0 && !cur.queue.length) {
        return {
          wake: "done",
          lastStopReason: cur.lastStopReason ?? null,
          // the finished turn's full text — the subagent's deliverable,
          // no follow-up poll needed just to read the result
          ...(cur.obs.turnText ? { output: cur.obs.turnText } : {}),
        };
      }
      return undefined;
    };
    let cur = this.registry.get(name) ?? s;
    // an already-aborted caller never even looks at attention state
    let hit = signal?.aborted ? undefined : attention(cur);
    while (!hit && !signal?.aborted && Date.now() < deadline) {
      await this.registry.waitForEvent(name, deadline - Date.now(), signal);
      cur = this.registry.get(name) ?? cur; // released mid-wait: last view
      hit = signal?.aborted ? undefined : attention(cur);
    }
    const now = Date.now();
    return {
      name,
      status: cur.status,
      ...(hit ?? { wake: signal?.aborted ? "cancelled" : "timeout" }),
      waitedMs: now - started,
      cursor: cur.head,
      snapshot: buildSnapshot(cur.obs, now),
    };
  }

  interrupt(name: string): Json {
    const s = this.require(name);
    if (s.status === "starting") {
      throw new Error(`"${name}" is still starting; wait for spawn to finish`);
    }
    if (s.status === "dead") {
      throw new Error(`"${name}" is dead; resume it first`);
    }
    const droppedQueue = s.queue.length;
    s.queue = [];
    this.cancelPending(s);
    this.clientFor(s).cancel(s.sessionId);
    this.registry.append(name, "interrupt", { droppedQueue });
    return {
      name,
      status: s.status,
      note: s.status === "running" ? "cancel sent" : "no active turn",
    };
  }

  /**
   * Redirect a busy subagent: cancel the in-flight turn, drop queued
   * messages, and run `text` as the next turn as soon as the cancelled
   * prompt settles. The agent keeps its session context, so it continues
   * with the new guidance instead of starting over. On an idle session
   * this is just a normal send.
   */
  steer(name: string, text: string): Json {
    const s = this.require(name);
    vText(text, "text");
    if (s.status === "dead") {
      throw new Error(`"${name}" is dead; resume it first`);
    }
    if (s.status === "stopped") {
      throw new Error(`"${name}" is stopped; resume it first`);
    }
    if (s.status === "starting") {
      throw new Error(`"${name}" is still starting; wait for spawn to finish`);
    }
    const busy =
      s.status === "running" || s.activeTurn !== 0 || s.configuring;
    if (!busy) {
      this.runTurn(s, text);
      return { name, status: "running", steered: false, turn: s.turnSeq };
    }
    const droppedQueue = s.queue.length;
    s.queue = [text];
    this.cancelPending(s);
    this.clientFor(s).cancel(s.sessionId);
    this.registry.append(name, "steer", { text, droppedQueue });
    return {
      name,
      status: s.status,
      steered: true,
      note: "cancel sent — the new instruction runs when the turn settles",
    };
  }

  async resume(name: string): Promise<Json> {
    const s = this.registry.get(name);
    if (s) {
      if (s.status === "starting") {
        return { name, status: "starting", note: "spawn/load still in flight" };
      }
      if (s.status === "running") {
        return {
          name,
          sessionId: s.sessionId,
          status: "running",
          note: "already running",
        };
      }
      if (
        (s.status === "idle" || s.status === "stopped") &&
        this.clientFor(s).isAlive()
      ) {
        // Session is still loaded in the live agent — a local state flip.
        // If a cancelled prompt is still settling (activeTurn pending) the
        // session is still busy: report running so poll/send reflect that
        // work remains until the reply lands and the queue drains.
        const busy = s.activeTurn !== 0;
        this.trackHidden(s.sessionId, s.account);
        this.registry.mark(name, busy ? "running" : "idle");
        this.registry.append(name, "resumed", {
          sessionId: s.sessionId,
          alreadyLoaded: true,
        });
        return {
          name,
          sessionId: s.sessionId,
          status: busy ? "running" : "idle",
        };
      }
      // dead (or the agent silently went away): reload via session/load.
      // Defaults apply to NEW sessions only — a resumed session keeps its
      // own selection, so capture it before recordCaps overwrites from the
      // load response and re-assert it if the agent forgot.
      const ownMode = s.currentMode;
      const ownModel = s.currentModel;
      const client = this.clientFor(s);
      await client.ensureStarted();
      const res = await client.loadSession(
        s.sessionId,
        s.cwd,
        this.childMcpSpec(name),
      );
      this.recordCaps(s, res);
      await this.applyCaps(s, ownMode, ownModel, false, false);
      this.trackHidden(s.sessionId, s.account);
      this.registry.mark(name, "idle");
      this.registry.append(name, "resumed", { sessionId: s.sessionId });
      return { name, sessionId: s.sessionId, status: "idle" };
    }
    const rec = this.registry.persisted()[name];
    if (!rec) throw new Error(`no session known for "${name}"`);
    vCwd(rec.cwd);
    // The sessionId lives in the account's own devin data dir — resuming
    // it through a different account's agent cannot find it.
    const account = rec.account ?? this.defaultAccount;
    if (!this.accounts.has(account)) {
      throw new Error(
        `subagent "${name}" is bound to account "${account}", which is not configured`,
      );
    }
    const claim = this.registry.claim(name, account);
    try {
      const client = this.clientFor(claim);
      await client.ensureStarted();
      const res = await client.loadSession(
        rec.sessionId,
        rec.cwd,
        this.childMcpSpec(name),
      );
      const s2 = this.registry.activate(name, rec.sessionId, rec.cwd);
      this.trackHidden(s2.sessionId, account);
      this.recordCaps(s2, res);
      // re-assert the session's persisted selection, not bridge defaults
      await this.applyCaps(s2, rec.mode, rec.model, false, false);
      this.registry.mark(name, "idle");
      this.registry.append(name, "resumed", { sessionId: s2.sessionId });
      return { name, sessionId: s2.sessionId, status: "idle" };
    } catch (e) {
      this.registry.release(name);
      throw e;
    }
  }

  /** Cancel a stale pending permission request, if any. */
  private cancelPending(s: SubSession): void {
    if (!s.pendingPermission) return;
    this.clientFor(s).cancelPermission(s.pendingPermission.requestId);
    this.registry.clearPermission(s.name);
  }

  stop(name: string): Json {
    const s = this.require(name);
    if (s.status === "starting") {
      throw new Error(`"${name}" is still starting; wait for spawn to finish`);
    }
    const droppedQueue = s.queue.length;
    s.queue = [];
    this.cancelPending(s);
    if (s.status === "running") this.clientFor(s).cancel(s.sessionId);
    this.registry.append(name, "stopped", { droppedQueue });
    this.registry.mark(name, "stopped");
    this.registry.persist();
    this.cfg.onCapacityChange?.();
    return { name, sessionId: s.sessionId, status: "stopped" };
  }

  permission(name: string, optionId?: string): Json {
    const s = this.require(name);
    const p = s.pendingPermission;
    if (!p) throw new Error(`no pending permission request on "${name}"`);
    const client = this.clientFor(s);
    if (!client.pendingPermission(p.requestId)) {
      this.registry.clearPermission(name);
      throw new Error(
        `permission request on "${name}" is stale (agent restarted or turn ended)`,
      );
    }
    if (optionId !== undefined) {
      const opt = p.options.find((o) => o.optionId === optionId);
      if (!opt) {
        throw new Error(
          `unknown optionId "${optionId}" for "${name}"; valid: ${
            p.options.map((o) => o.optionId).join(", ") || "(none)"
          }`,
        );
      }
      client.answerPermission(p.requestId, optionId);
      const kind = opt.kind ?? "";
      const ev = kind.startsWith("allow")
        ? "permission_granted"
        : kind.startsWith("deny") || kind.startsWith("reject")
          ? "permission_denied"
          : "permission_answered";
      this.registry.append(name, ev, {
        requestId: p.requestId,
        optionId,
        kind,
      });
    } else {
      client.cancelPermission(p.requestId);
      this.registry.append(name, "permission_denied", {
        requestId: p.requestId,
      });
    }
    this.registry.clearPermission(name);
    return { name, answered: optionId ?? "cancelled" };
  }

  async setMode(name: string, modeId: string): Promise<Json> {
    const s = this.require(name);
    vId(modeId, "mode");
    if (s.status === "starting") {
      throw new Error(`"${name}" is still starting; wait for spawn to finish`);
    }
    if (s.status === "dead") {
      throw new Error(`"${name}" is dead; resume it first`);
    }
    if (s.availableModes && !s.availableModes.includes(modeId)) {
      throw new Error(
        `unknown mode "${modeId}" for "${name}"; available: ${s.availableModes.join(", ")}`,
      );
    }
    if (s.configuring) {
      throw new Error(`"${name}" has a config change in flight; retry after it settles`);
    }
    s.configuring = true;
    try {
      const res = await this.clientFor(s).setMode(s.sessionId, modeId);
      const confirmed = this.confirmedConfigValue(res, "mode");
      s.currentMode = confirmed ?? modeId;
      const rt = this.accounts.get(s.account);
      if (rt) rt.mode = s.currentMode;
      this.registry.persist(); // keep the session's selection across restarts
    } finally {
      s.configuring = false;
      // prompts queued during the switch start now, on the new config
      this.drainQueue(s);
    }
    return { name, mode: s.currentMode };
  }

  /**
   * Switch an idle session's model via session/set_config_option and
   * confirm the echoed currentValue. Rejected on any non-idle status —
   * mutating a session mid-turn (or a stopped/dead one) is never implicit.
   */
  async setModel(name: string, modelId: string): Promise<Json> {
    const s = this.require(name);
    vId(modelId, "model");
    if (s.status !== "idle") {
      const why =
        s.status === "running"
          ? "has a turn in flight; wait for it to go idle"
          : s.status === "starting"
            ? "is still starting; wait for spawn to finish"
            : `is ${s.status}; resume it first`;
      throw new Error(`"${name}" ${why}`);
    }
    if (s.availableModels && !s.availableModels.includes(modelId)) {
      throw new Error(
        `unknown model "${modelId}" for "${name}"; available: ${s.availableModels.join(", ")}`,
      );
    }
    if (s.configuring) {
      throw new Error(`"${name}" has a config change in flight; retry after it settles`);
    }
    // Guard the switch: sends arriving while the RPC is in flight queue up
    // and start only after the new model is confirmed (or the call fails).
    s.configuring = true;
    try {
      const res = await this.clientFor(s).setConfigOption(s.sessionId, "model", modelId);
      const confirmed = this.confirmedConfigValue(res, "model");
      if (confirmed !== modelId) {
        throw new Error(
          confirmed === undefined
            ? `agent did not confirm model "${modelId}"`
            : `agent confirmed model "${confirmed}", not "${modelId}"`,
        );
      }
      s.currentModel = confirmed;
      const rt = this.accounts.get(s.account);
      if (rt) rt.model = confirmed;
      this.registry.append(name, "model", { model: confirmed });
      this.registry.persist(); // keep the session's selection across restarts
    } finally {
      s.configuring = false;
      this.drainQueue(s);
    }
    return { name, model: s.currentModel };
  }

  /**
   * Advertised agent/session capabilities. With `name`, reports that
   * session's current and available models/modes; without it, the bridge's
   * configured defaults plus whatever any session has advertised so far
   * (null until the first session/new|load response is seen).
   */
  models(name?: string): Json {
    if (name !== undefined) {
      const s = this.require(name);
      return {
        name,
        model: s.currentModel ?? null,
        availableModels: s.availableModels ?? null,
        mode: s.currentMode ?? null,
        availableModes: s.availableModes ?? null,
      };
    }
    // Top-level fields mirror the default account; `accounts` carries
    // every account's last-advertised caps (they can differ per account).
    const def = this.accounts.get(this.defaultAccount);
    const accounts: Record<string, Json> = {};
    let discovered = false;
    for (const [name, rt] of this.accounts) {
      const d =
        rt.models !== undefined || rt.modes !== undefined;
      discovered ||= d;
      accounts[name] = {
        currentModel: rt.model ?? null,
        currentMode: rt.mode ?? null,
        availableModels: rt.models ?? null,
        availableModes: rt.modes ?? null,
        discovered: d,
      };
    }
    return {
      defaultModel: this.cfg.model ?? null,
      defaultMode: this.cfg.mode ?? null,
      currentModel: def?.model ?? null,
      currentMode: def?.mode ?? null,
      availableModels: def?.models ?? null,
      availableModes: def?.modes ?? null,
      discovered,
      accounts,
    };
  }

  /**
   * Global event long-poll across every subagent. Returns buffered events
   * newer than `since` (epoch ms — pass back the previous newestAt) as
   * soon as any arrive, or an empty timedOut result after `timeoutMs`.
   * Stateless on the server: concurrent watchers don't interfere.
   */
  async watch(timeoutMs = 30_000, since?: number): Promise<Json> {
    const cap = Math.min(Math.max(timeoutMs, 0), 60_000);
    const cutoff = since ?? 0;
    const deadline = Date.now() + cap;
    for (;;) {
      const events = this.collectWatchEvents(cutoff);
      if (events.length > 0) {
        const newestAt = Math.max(
          ...events.map((e) => Date.parse(String(e.at))),
        );
        return { events, newestAt, timedOut: false };
      }
      const remain = deadline - Date.now();
      if (remain <= 0) {
        return { events: [], newestAt: cutoff || null, timedOut: true };
      }
      await this.waitForEvent(remain);
    }
  }

  private collectWatchEvents(cutoffMs: number): Json[] {
    const out: Json[] = [];
    for (const name of this.registry.names()) {
      const s = this.registry.get(name);
      if (!s) continue;
      for (const e of s.events) {
        if (Date.parse(e.at) <= cutoffMs) continue;
        out.push({
          name,
          seq: e.seq,
          at: e.at,
          kind: e.kind,
          data: this.watchEventData(e.data),
        });
      }
    }
    out.sort((a, b) => Date.parse(String(a.at)) - Date.parse(String(b.at)));
    return out.slice(0, 500);
  }

  /** Bound oversized payloads (tool outputs) in the watch stream. */
  private watchEventData(data: Json): Json {
    try {
      const s = JSON.stringify(data);
      if (s.length <= 4000) return data;
      return { truncated: true, preview: s.slice(0, 4000) };
    } catch {
      return data;
    }
  }

  private waitForEvent(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const cb = () => {
        this.watchWaiters.delete(cb);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.watchWaiters.delete(cb);
        resolve();
      }, ms);
      timer.unref();
      this.watchWaiters.add(cb);
    });
  }

  /**
   * Spawn a batch of subagents in parallel. Each entry goes through the
   * normal spawn path (account pick, caps, validation); per-item failures
   * don't abort the batch. Resolves once every session is launched —
   * turns themselves keep running in the background.
   *
   * When an Orchestrator is attached the batch becomes scheduler tasks
   * (dynamic cap = total account capacity; overflow queues instead of
   * failing). Without one, the ceiling is maxBatchSize() and items beyond
   * instant capacity fail per-item as before.
   */
  orchestrator?: {
    spawnMany(
      tasks: {
        name: string;
        task: string;
        cwd?: string;
        mode?: string;
        model?: string;
        priority?: number;
        dependsOn?: string[];
        workspaceMode?: "worktree" | "shared";
        projectId?: string;
      }[],
    ): Promise<Json>;
  };

  async spawnMany(
    tasks: {
      name: string;
      task: string;
      cwd?: string;
      mode?: string;
      model?: string;
      priority?: number;
      dependsOn?: string[];
      workspaceMode?: "worktree" | "shared";
      projectId?: string;
    }[],
  ): Promise<Json> {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new Error("tasks must be a non-empty array");
    }
    if (this.orchestrator) {
      return this.orchestrator.spawnMany(tasks);
    }
    const cap = this.maxBatchSize();
    if (tasks.length > cap) {
      throw new Error(
        `tasks is capped at ${cap} per call (total account capacity)`,
      );
    }
    const results = await Promise.allSettled(
      tasks.map((t) => this.spawn(t.name, t.task, t.cwd, t.mode, t.model)),
    );
    const rows = results.map((r, i) => {
      const name = tasks[i]?.name ?? `#${i}`;
      return r.status === "fulfilled"
        ? { name, ok: true, ...(r.value as Record<string, unknown>) }
        : {
            name,
            ok: false,
            error:
              r.reason instanceof Error ? r.reason.message : String(r.reason),
          };
    });
    return {
      total: tasks.length,
      ok: rows.filter((r) => r.ok).length,
      failed: rows.filter((r) => !r.ok).length,
      results: rows,
    };
  }

  /** Compact "what is it doing" row for list() — snapshot without payloads. */
  private activitySummary(s: SubSession, now: number): Json {
    const snap = buildSnapshot(s.obs, now) as {
      turn?: { n?: number; durationMs?: number | null; stopReason?: string | null } | null;
      activeTools?: { title?: string; elapsedMs?: number }[];
      latestText?: { text?: string } | null;
      currentPlanStep?: { index?: number; total?: number; content?: string } | null;
      lastActivity?: { elapsedMs?: number } | null;
    };
    return {
      turn: snap.turn
        ? {
            n: snap.turn.n,
            durationMs: snap.turn.durationMs,
            stopReason: snap.turn.stopReason,
          }
        : null,
      activeTools: (snap.activeTools ?? []).map((t) => ({
        title: t.title,
        elapsedMs: t.elapsedMs,
      })),
      latestText: snap.latestText?.text?.slice(-200) ?? null,
      planStep: snap.currentPlanStep
        ? `${snap.currentPlanStep.index}/${snap.currentPlanStep.total}: ${snap.currentPlanStep.content}`
        : null,
      pendingPermission: s.pendingPermission !== undefined,
      lastActivityAgoMs: snap.lastActivity?.elapsedMs ?? null,
    };
  }

  async list(): Promise<Json> {
    this.flushHidden();
    const now = Date.now();
    const live = this.registry.names().map((n) => {
      const s = this.registry.get(n)!;
      return {
        name: n,
        account: s.account,
        sessionId: s.sessionId,
        cwd: s.cwd,
        status: s.status,
        lastStopReason: s.lastStopReason,
        mode: s.currentMode,
        model: s.currentModel,
        turn: s.turnSeq,
        queued: s.queue.length,
        activity: this.activitySummary(s, now),
        ...(this.cfg.hideFromSessionList
          ? { hidden: this.hiddenDone.has(s.sessionId) }
          : {}),
      };
    });
    const persisted = Object.entries(this.registry.persisted())
      .filter(([n]) => !this.registry.get(n))
      .map(([n, v]) => ({ name: n, ...v, status: "persisted" }));
    // Each account is an independent agent process with its own session
    // list — query every live one.
    const accounts: Json[] = [];
    let agentAlive = false;
    let remoteErr: string | undefined;
    for (const [account, rt] of this.accounts) {
      const info: Json = { account, alive: rt.client.isAlive() };
      agentAlive ||= info.alive as boolean;
      if (info.alive) {
        try {
          info.sessions = await rt.client.listSessions();
        } catch (e) {
          info.error = e instanceof Error ? e.message : String(e);
          remoteErr ??= info.error as string;
        }
      }
      accounts.push(info);
    }
    return {
      agentAlive,
      subagents: [...live, ...persisted],
      accounts,
      ...(remoteErr ? { agentSessionsError: remoteErr } : {}),
    };
  }
}
