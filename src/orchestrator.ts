// Project Orchestrator: ties ProjectStore + Scheduler + WorktreeManager
// + IntegrationManager onto the existing Controller. It owns NO agent
// lifecycle logic — dispatch goes through Controller.spawn/resume/send,
// turn completion arrives via the controller's onTurnEnd hook, and
// capacity via onCapacityChange. All state lives in
// `<statePath>.projects.json`.
import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Controller } from "./controller.js";
import type { Json } from "./acp.js";
import {
  ProjectStore,
  type ProjectRec,
  type TaskRec,
  type TaskStatus,
  type WorkspaceMode,
} from "./projectstore.js";
import { Scheduler } from "./scheduler.js";
import {
  WorktreeManager,
  currentBranch,
  dirtyFiles,
  git,
  gitRoot,
} from "./worktrees.js";

const execP = promisify(exec);

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TERMINAL_TASK: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export interface OrchestratorOptions {
  /** `<statePath>.projects.json` */
  storePath: string;
  /** bridge working directory — fallback cwd for shared tasks */
  bridgeCwd: string;
  onLog?: (line: string) => void;
}

export interface CreateTaskInput {
  name: string;
  task: string;
  title?: string;
  projectId?: string;
  cwd?: string;
  dependsOn?: string[];
  priority?: number;
  workspaceMode?: WorkspaceMode;
  mode?: string;
  model?: string;
}

export class Orchestrator {
  readonly store: ProjectStore;
  readonly scheduler: Scheduler;
  private worktrees = new WorktreeManager();
  /** tasks whose agent turn ended but post-checks are still running */
  private checking = new Set<string>();

  constructor(
    private ctl: Controller,
    private opts: OrchestratorOptions,
  ) {
    this.store = new ProjectStore(opts.storePath, opts.onLog);
    this.scheduler = new Scheduler(
      this.store,
      {
        activeTotal: () => this.ctl.activeTotal(),
        totalCapacity: () => this.ctl.totalCapacity(),
      },
      (id) => this.dispatch(id),
      { onLog: opts.onLog },
    );
  }

  private log(line: string): void {
    this.opts.onLog?.(line);
  }

  // ------------------------------------------------------------------
  // projects
  // ------------------------------------------------------------------

  async createProject(
    id: string,
    dir: string,
    opts: {
      testCommand?: string;
      buildCommand?: string;
      worktreeDir?: string;
    } = {},
  ): Promise<Json> {
    if (!NAME_RE.test(id)) {
      throw new Error(
        `invalid project id "${id}" — use 1-64 chars from [A-Za-z0-9._-], starting with a letter or digit`,
      );
    }
    if (this.store.getProject(id)) {
      throw new Error(`project "${id}" already exists`);
    }
    if (!path.isAbsolute(dir)) {
      throw new Error(`project dir must be an absolute path, got "${dir}"`);
    }
    const root = await gitRoot(dir);
    if (!root) throw new Error(`"${dir}" is not inside a git repository`);
    const baseBranch = await currentBranch(root);
    const p: ProjectRec = {
      id,
      root: path.resolve(dir),
      gitRoot: root,
      baseBranch,
      ...(opts.testCommand ? { testCommand: opts.testCommand } : {}),
      ...(opts.buildCommand ? { buildCommand: opts.buildCommand } : {}),
      ...(opts.worktreeDir ? { worktreeDir: opts.worktreeDir } : {}),
      createdAt: new Date().toISOString(),
    };
    this.store.putProject(p);
    return { project: p };
  }

  getProject(id: string): Json {
    const p = this.store.getProject(id);
    if (!p) throw new Error(`unknown project "${id}"`);
    const tasks = this.store
      .listTasks({ projectId: id })
      .map((t) => ({ id: t.id, status: t.status, priority: t.priority }));
    return { project: p, tasks };
  }

  // ------------------------------------------------------------------
  // tasks
  // ------------------------------------------------------------------

  /**
   * Create a batch of tasks. Dependencies may reference any existing
   * task id (including siblings created in the same call). Tasks with
   * unmet dependencies start "pending"; the rest start "queued" and are
   * dispatched by the scheduler as capacity allows.
   */
  createTasks(inputs: CreateTaskInput[]): Json {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new Error("tasks must be a non-empty array");
    }
    const created: TaskRec[] = [];
    // first pass: shape + uniqueness (no store writes yet — all-or-nothing
    // on validation errors so a bad batch can't half-register)
    const staged = new Map<string, TaskRec>();
    for (const [i, inp] of inputs.entries()) {
      const label = inp?.name ?? `#${i}`;
      if (!inp || typeof inp.name !== "string" || !NAME_RE.test(inp.name)) {
        throw new Error(
          `tasks[${i}] "${label}": invalid name — use 1-64 chars from [A-Za-z0-9._-], starting with a letter or digit`,
        );
      }
      if (typeof inp.task !== "string" || !inp.task.trim()) {
        throw new Error(`tasks[${i}] "${inp.name}": task must be a non-empty string`);
      }
      if (this.store.getTask(inp.name) || staged.has(inp.name)) {
        throw new Error(`task "${inp.name}" already exists`);
      }
      if (inp.projectId !== undefined && !this.store.getProject(inp.projectId)) {
        throw new Error(`task "${inp.name}": unknown project "${inp.projectId}"`);
      }
      const ws: WorkspaceMode = inp.workspaceMode ?? "worktree";
      if (ws !== "worktree" && ws !== "shared") {
        throw new Error(`task "${inp.name}": workspaceMode must be "worktree" or "shared"`);
      }
      if (ws === "worktree" && !inp.projectId) {
        throw new Error(
          `task "${inp.name}": workspaceMode "worktree" requires projectId`,
        );
      }
      const t: TaskRec = {
        id: inp.name,
        agentName: inp.name,
        prompt: inp.task,
        ...(inp.title ? { title: inp.title } : {}),
        ...(inp.projectId ? { projectId: inp.projectId } : {}),
        ...(inp.cwd ? { cwd: inp.cwd } : {}),
        dependsOn: [...(inp.dependsOn ?? [])],
        priority: Number.isFinite(inp.priority) ? Math.floor(inp.priority!) : 0,
        status: "pending",
        workspaceMode: ws,
        ...(inp.mode ? { mode: inp.mode } : {}),
        ...(inp.model ? { model: inp.model } : {}),
        createdAt: new Date().toISOString(),
      };
      staged.set(t.id, t);
    }
    // dependency validation across staged + existing tasks (cycle check)
    for (const t of staged.values()) {
      for (const d of t.dependsOn) {
        if (d === t.id) throw new Error(`task "${t.id}" cannot depend on itself`);
        if (!this.store.getTask(d) && !staged.has(d)) {
          throw new Error(`task "${t.id}": unknown dependency "${d}"`);
        }
      }
    }
    // cycle detection over the merged graph
    const all = new Map<string, string[]>([
      ...[...this.store.listTasks()].map((t) => [t.id, t.dependsOn] as const),
      ...[...staged.values()].map((t) => [t.id, t.dependsOn] as const),
    ]);
    const state = new Map<string, number>(); // 0=unvisited 1=in-stack 2=done
    const dfs = (id: string, chain: string[]): void => {
      const s = state.get(id) ?? 0;
      if (s === 2) return;
      if (s === 1) throw new Error(`dependency cycle: ${[...chain, id].join(" -> ")}`);
      state.set(id, 1);
      for (const d of all.get(id) ?? []) dfs(d, [...chain, id]);
      state.set(id, 2);
    };
    for (const id of staged.keys()) dfs(id, []);
    // commit
    for (const t of staged.values()) {
      this.store.putTask(t);
      created.push(t);
    }
    const moved = this.store.reconcile();
    void moved;
    this.scheduler.pump();
    return {
      created: created.map((t) => ({
        id: t.id,
        status: t.status,
        workspaceMode: t.workspaceMode,
        dependsOn: t.dependsOn,
        priority: t.priority,
      })),
      count: created.length,
    };
  }

  getTask(id: string): Json {
    const t = this.requireTask(id);
    const project = t.projectId ? this.store.getProject(t.projectId) : undefined;
    const wt = this.store.getWorktree(id);
    return {
      task: t,
      ...(project ? { project: { id: project.id, gitRoot: project.gitRoot, baseBranch: project.baseBranch } } : {}),
      ...(wt ? { worktree: wt } : {}),
    };
  }

  listTasks(filter?: { projectId?: string; status?: TaskStatus }): Json {
    const counts: Record<string, number> = {};
    for (const t of this.store.listTasks()) {
      counts[t.status] = (counts[t.status] ?? 0) + 1;
    }
    return {
      counts,
      tasks: this.store.listTasks(filter).map((t) => ({
        id: t.id,
        projectId: t.projectId,
        status: t.status,
        priority: t.priority,
        workspaceMode: t.workspaceMode,
        dependsOn: t.dependsOn,
        agentName: t.agentName,
        branch: t.branch,
        worktreePath: t.worktreePath,
        error: t.error,
        createdAt: t.createdAt,
        startedAt: t.startedAt,
        completedAt: t.completedAt,
      })),
    };
  }

  /**
   * Cancel a task. Queued/pending tasks cancel immediately; a running
   * task's agent is stopped (its worktree is preserved); review /
   * integrating tasks cancel the integration request. Dependents become
   * "blocked" via reconcile.
   */
  cancelTask(id: string, reason?: string): Json {
    const t = this.requireTask(id);
    if (TERMINAL_TASK.has(t.status) || t.status === "blocked") {
      throw new Error(`task "${id}" is already ${t.status}`);
    }
    if (t.status === "running") {
      t.cancelRequested = true;
      this.store.putTask(t);
      try {
        this.ctl.stop(t.agentName);
      } catch {
        // agent may already be gone — endTurn/death path still cancels
      }
      return { id, status: "cancelling", note: "stop sent to the agent" };
    }
    if (t.status === "integrating") {
      throw new Error(`task "${id}" is mid-merge; wait for it to settle`);
    }
    // pending / queued / review
    t.status = "cancelled";
    t.completedAt = new Date().toISOString();
    if (reason) t.error = reason;
    this.store.putTask(t);
    this.scheduler.remove(id);
    this.store.reconcile();
    this.scheduler.pump();
    return { id, status: "cancelled" };
  }

  // ------------------------------------------------------------------
  // scheduler / worktree views
  // ------------------------------------------------------------------

  schedulerStatus(): Json {
    const cap = this.scheduler.capacity();
    const perAccount = this.ctl.accountUsage().map((a) => ({
      account: a.account,
      used: a.used,
      cap: a.cap,
    }));
    return {
      capacity: { ...cap, perAccount },
      queue: this.scheduler.queueView(),
    };
  }

  async listWorktrees(): Promise<Json> {
    const rows = [];
    for (const w of this.store.listWorktrees()) {
      const t = this.store.getTask(w.taskId);
      rows.push({
        taskId: w.taskId,
        path: w.path,
        branch: w.branch,
        status: t?.status ?? "unknown",
        removed: !!w.removedAt,
        exists: existsSync(w.path),
      });
    }
    return { worktrees: rows };
  }

  /**
   * Explicitly remove a task's worktree. Refuses dirty trees unless
   * force=true; optionally deletes the agent branch (merged-check unless
   * force). Only terminal/rejected tasks may be cleaned by default.
   */
  async cleanupWorktree(
    taskId: string,
    opts: { force?: boolean; deleteBranch?: boolean } = {},
  ): Promise<Json> {
    const t = this.requireTask(taskId);
    const w = this.store.getWorktree(taskId);
    if (!w) throw new Error(`task "${taskId}" has no worktree`);
    if (w.removedAt) return { taskId, removed: true, note: "already removed" };
    if (!TERMINAL_TASK.has(t.status) && t.status !== "review" && t.status !== "blocked") {
      throw new Error(
        `task "${taskId}" is ${t.status}; cleanup requires a finished/rejected task (or force semantics via cancel first)`,
      );
    }
    const project = t.projectId ? this.store.getProject(t.projectId) : undefined;
    const repoDir = project?.gitRoot ?? this.opts.bridgeCwd;
    await this.worktrees.remove(repoDir, w.path, opts.force === true);
    w.removedAt = new Date().toISOString();
    this.store.putWorktree(w);
    let branchDeleted = false;
    if (opts.deleteBranch && t.branch) {
      try {
        await this.worktrees.deleteBranch(repoDir, t.branch, undefined, opts.force === true);
        branchDeleted = true;
      } catch (e) {
        return {
          taskId,
          removed: true,
          branchDeleted: false,
          branchError: e instanceof Error ? e.message : String(e),
        };
      }
    }
    return { taskId, removed: true, branchDeleted };
  }

  // ------------------------------------------------------------------
  // dispatch (called by Scheduler)
  // ------------------------------------------------------------------

  private requireTask(id: string): TaskRec {
    const t = this.store.getTask(id);
    if (!t) throw new Error(`unknown task "${id}"`);
    return t;
  }

  /**
   * Turn a queued task into a running agent session. Worktree tasks get
   * a fresh `agent/<id>` worktree; shared tasks reuse the project root
   * (or an explicit cwd). A persisted subagent session is resumed rather
   * than duplicated after a bridge restart.
   */
  private async dispatch(taskId: string): Promise<void> {
    const t = this.requireTask(taskId);
    if (t.status !== "queued") return; // cancelled/reconciled meanwhile
    const project = t.projectId ? this.store.getProject(t.projectId) : undefined;

    // resolve cwd + worktree
    let cwd: string;
    let createdWt: { path: string; branch: string } | undefined;
    if (t.workspaceMode === "worktree") {
      if (!project) throw new Error(`task "${taskId}": project missing`);
      const existing = this.store.getWorktree(taskId);
      if (existing && !existing.removedAt && existsSync(existing.path)) {
        cwd = existing.path;
        t.branch = existing.branch;
        t.worktreePath = existing.path;
      } else {
        const wt = await this.worktrees.create(
          project.gitRoot,
          taskId,
          project.worktreeDir,
        );
        cwd = wt.path;
        t.branch = wt.branch;
        t.worktreePath = wt.path;
        createdWt = wt;
        this.store.putWorktree({
          taskId,
          path: wt.path,
          branch: wt.branch,
          createdAt: new Date().toISOString(),
        });
      }
    } else {
      cwd = project?.gitRoot ?? t.cwd ?? this.opts.bridgeCwd;
      if (!path.isAbsolute(cwd)) {
        throw new Error(`task "${taskId}": cwd must be absolute, got "${cwd}"`);
      }
    }

    // cancel_task may have landed during the worktree await — the store
    // hands out shared records, so re-check before claiming the task
    if (t.status !== "queued") {
      // drop the worktree we just created for a task that will never run
      if (createdWt && project) {
        const w = this.store.getWorktree(taskId);
        if (w) {
          w.removedAt = new Date().toISOString();
          this.store.putWorktree(w);
        }
        try {
          await this.worktrees.remove(project.gitRoot, createdWt.path, true);
          await this.worktrees.deleteBranch(
            project.gitRoot,
            createdWt.branch,
            undefined,
            true,
          );
        } catch (e) {
          this.log(
            `dispatch "${taskId}": orphan worktree cleanup failed: ${e instanceof Error ? e.message : e}`,
          );
        }
      }
      return;
    }

    t.status = "running";
    t.startedAt = new Date().toISOString();
    t.cwd = cwd;
    this.store.putTask(t);

    try {
      const persisted = this.ctl.registry.persisted()[taskId];
      const live = this.ctl.registry.get(taskId);
      if (live && live.status !== "dead") {
        // session already alive (shouldn't normally happen) — just prompt
        await this.ctl.send(taskId, t.prompt);
      } else if (persisted || live) {
        // bridge restarted mid-task: reload the session, then continue
        await this.ctl.resume(taskId);
        await this.ctl.send(
          taskId,
          `[orchestration] resume task "${taskId}". Original instruction: ${t.prompt}`,
        );
      } else {
        await this.ctl.spawn(taskId, t.prompt, cwd, t.mode, t.model);
      }
      const s = this.ctl.registry.get(taskId);
      t.sessionId = s?.sessionId || persisted?.sessionId;
      t.account = s?.account ?? persisted?.account;
      this.store.putTask(t);
      // cancelled while spawn was in flight: the stop above raced the
      // session creation, so stop it again now that it exists
      if (t.cancelRequested) {
        try {
          this.ctl.stop(taskId);
        } catch {
          /* session may already be gone */
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // a cancel that landed mid-dispatch wins over the failure record
      if (t.cancelRequested) {
        t.status = "cancelled";
        t.completedAt = new Date().toISOString();
        this.store.putTask(t);
        this.store.reconcile();
        return;
      }
      // concurrency-limit races requeue; everything else fails the task
      if (/concurrency limit/.test(msg)) {
        t.status = "queued";
        t.startedAt = undefined;
        this.store.putTask(t);
        return;
      }
      t.status = "failed";
      t.error = msg;
      t.completedAt = new Date().toISOString();
      this.store.putTask(t);
      this.store.reconcile();
      throw e;
    }
  }

  // ------------------------------------------------------------------
  // turn completion -> task state machine
  // ------------------------------------------------------------------

  /**
   * Controller hook: a subagent turn ended. Advances the owning task:
   * shared tasks complete immediately; worktree tasks run git checks
   * (auto-commit dirty tree, optional build/test) then enter "review".
   */
  onTurnEnd(agentName: string, stopReason: string): void {
    const t = this.store.getTask(agentName);
    if (!t || t.status !== "running" || this.checking.has(t.id)) return;
    if (t.cancelRequested) {
      t.status = "cancelled";
      t.completedAt = new Date().toISOString();
      this.finishTask(t);
      return;
    }
    if (stopReason !== "end_turn" && stopReason !== "cancelled" && stopReason !== "stalled") {
      // "error" and anything unexpected: the turn failed
      t.status = "failed";
      t.error = `turn ended with stopReason "${stopReason}"`;
      t.completedAt = new Date().toISOString();
      this.finishTask(t);
      return;
    }
    if (stopReason === "cancelled" || stopReason === "stalled") {
      // external interrupt/steer or stall-force: not a clean finish —
      // keep the task resumable rather than silently completing it
      t.status = "failed";
      t.error = `turn ${stopReason}`;
      t.completedAt = new Date().toISOString();
      this.finishTask(t);
      return;
    }
    if (t.workspaceMode === "shared") {
      t.status = "completed";
      t.completedAt = new Date().toISOString();
      void this.captureResult(t);
      this.finishTask(t);
      return;
    }
    // worktree task: async post-turn checks, then -> review
    this.checking.add(t.id);
    void this.postTurnCheck(t)
      .catch((e) => {
        t.status = "failed";
        t.error = e instanceof Error ? e.message : String(e);
        t.completedAt = new Date().toISOString();
        this.store.putTask(t);
      })
      .finally(() => {
        this.checking.delete(t.id);
        this.store.reconcile();
        this.scheduler.pump();
      });
  }

  private finishTask(t: TaskRec): void {
    this.store.putTask(t);
    this.store.reconcile();
    this.scheduler.pump();
  }

  /** Pull the finished turn's text into task.result (best-effort). */
  private async captureResult(t: TaskRec): Promise<void> {
    try {
      const p = (await this.ctl.poll(t.agentName)) as {
        snapshot?: { latestText?: { text?: string } | null };
      };
      const txt = p.snapshot?.latestText?.text;
      if (txt) {
        t.result = txt.length > 8000 ? txt.slice(-8000) : txt;
        this.store.putTask(t);
      }
    } catch {
      /* result capture is best-effort */
    }
  }

  /**
   * Post-turn checks for a worktree task: ensure the agent's changes are
   * committed on its branch, then run the project's build/test commands
   * inside the worktree. Outcome lands in checkResult; non-zero exits
   * fail the task (the worktree is preserved for inspection).
   */
  private async postTurnCheck(t: TaskRec): Promise<void> {
    const project = t.projectId ? this.store.getProject(t.projectId) : undefined;
    const wtPath = t.worktreePath;
    if (!project || !wtPath || !existsSync(wtPath)) {
      t.status = "failed";
      t.error = "worktree missing after turn end";
      t.completedAt = new Date().toISOString();
      this.store.putTask(t);
      return;
    }
    const checks: string[] = [];
    const dirty = await dirtyFiles(wtPath);
    if (dirty.length > 0) {
      await git(["add", "-A"], wtPath);
      const c = await git(
        ["commit", "-m", `agent(${t.id}): ${t.title ?? t.prompt.slice(0, 60)}`, "--no-verify"],
        wtPath,
      );
      if (c.code !== 0) {
        t.status = "failed";
        t.error = `auto-commit failed: ${c.stderr.trim() || c.stdout.trim()}`;
        t.completedAt = new Date().toISOString();
        this.store.putTask(t);
        return;
      }
      // surface exactly what the fallback commit swept in, so the reviewer
      // can tell agent-committed work from leftover/uncommitted changes
      const shown = dirty.slice(0, 10).join(", ");
      checks.push(
        `auto-commit: ${dirty.length} file(s)${dirty.length > 10 ? ", …" : ""} — ${shown}`,
      );
      this.log(`task "${t.id}": auto-committed ${dirty.length} file(s)`);
    }
    for (const [label, cmd] of [
      ["build", project.buildCommand],
      ["test", project.testCommand],
    ] as const) {
      if (!cmd) continue;
      const r = await runShell(cmd, wtPath);
      checks.push(`${label}: ${r.code === 0 ? "ok" : `FAIL(${r.code})`}`);
      if (r.code !== 0) {
        t.status = "failed";
        t.error = `${label}Command failed in worktree (exit ${r.code})`;
        t.checkResult = [...checks, tail(r.output, 2000)].join("\n");
        t.completedAt = new Date().toISOString();
        this.store.putTask(t);
        return;
      }
    }
    t.checkResult = checks.length ? checks.join("; ") : "no checks configured";
    if (t.cancelRequested) {
      // cancel_task landed while the async checks ran — honour it instead
      // of parking the task in review
      t.status = "cancelled";
      t.completedAt = new Date().toISOString();
      this.store.putTask(t);
      return;
    }
    t.status = "review";
    this.store.putTask(t);
  }

  // ------------------------------------------------------------------
  // integration (semi-auto merge into the project base branch)
  // ------------------------------------------------------------------

  listIntegrations(): Json {
    const tasks = this.store
      .listTasks({ status: "review" })
      .concat(this.store.listTasks({ status: "integrating" }));
    return {
      integrations: tasks.map((t) => ({
        id: t.id,
        projectId: t.projectId,
        branch: t.branch,
        worktreePath: t.worktreePath,
        approved: !!t.approved,
        rejected: t.rejected?.reason,
        checkResult: t.checkResult,
        createdAt: t.createdAt,
      })),
    };
  }

  /** Git state + diffs + stored check results for one review task. */
  async inspectIntegration(id: string): Promise<Json> {
    const t = this.requireTask(id);
    if (t.status !== "review" && t.status !== "integrating") {
      throw new Error(`task "${id}" is ${t.status}, not awaiting integration`);
    }
    const project = t.projectId ? this.store.getProject(t.projectId) : undefined;
    if (!project || !t.branch) {
      throw new Error(`task "${id}" has no project/branch to inspect`);
    }
    const root = project.gitRoot;
    const out: Json = { task: t };
    if (t.worktreePath && existsSync(t.worktreePath)) {
      out.worktree = {
        path: t.worktreePath,
        dirty: await dirtyFiles(t.worktreePath),
      };
    }
    const log = await git(
      ["log", "--oneline", `${project.baseBranch}..${t.branch}`],
      root,
    );
    out.commits = log.stdout.trim().split(/\r?\n/).filter(Boolean);
    const stat = await git(
      ["diff", "--stat", `${project.baseBranch}...${t.branch}`],
      root,
    );
    out.diffStat = stat.stdout.trim();
    const names = await git(
      ["diff", "--name-only", `${project.baseBranch}...${t.branch}`],
      root,
    );
    out.files = names.stdout.trim().split(/\r?\n/).filter(Boolean);
    out.rootDirty = await dirtyFiles(root);
    out.rootBranch = await currentBranch(root);
    return out;
  }

  approveIntegration(id: string, note?: string): Json {
    const t = this.requireTask(id);
    if (t.status !== "review") {
      throw new Error(`task "${id}" is ${t.status}, not in review`);
    }
    t.approved = { at: new Date().toISOString(), ...(note ? { note } : {}) };
    this.store.putTask(t);
    return { id, approved: true };
  }

  rejectIntegration(id: string, reason: string): Json {
    const t = this.requireTask(id);
    if (t.status !== "review") {
      throw new Error(`task "${id}" is ${t.status}, not in review`);
    }
    if (!reason?.trim()) throw new Error("reject_integration requires a reason");
    t.rejected = { at: new Date().toISOString(), reason };
    t.status = "cancelled";
    t.error = `integration rejected: ${reason}`;
    t.completedAt = new Date().toISOString();
    this.store.putTask(t);
    this.store.reconcile();
    this.scheduler.pump();
    return { id, status: "cancelled", reason };
  }

  /**
   * Execute an approved integration: verify state, commit any leftover
   * worktree changes, merge `agent/<id>` into the project base branch
   * with `git merge --no-ff`, run post-merge checks, then clean up the
   * worktree+branch on success. Conflicts abort the merge and return to
   * review with the conflicting file list — nothing is force-resolved.
   */
  async integrate(id: string): Promise<Json> {
    const t = this.requireTask(id);
    if (t.status !== "review") {
      throw new Error(`task "${id}" is ${t.status}, not in review`);
    }
    if (!t.approved) {
      throw new Error(`task "${id}" has not been approved (approve_integration first)`);
    }
    const project = t.projectId ? this.store.getProject(t.projectId) : undefined;
    if (!project || !t.branch || !t.worktreePath) {
      throw new Error(`task "${id}" has no branch/worktree to integrate`);
    }
    const root = project.gitRoot;
    const branch = t.branch;

    // preconditions: worktree committed, root clean, on base branch
    let preMergeAutoCommit = 0;
    const wtDirty = await dirtyFiles(t.worktreePath);
    if (wtDirty.length > 0) {
      await git(["add", "-A"], t.worktreePath);
      const c = await git(
        ["commit", "-m", `agent(${t.id}): pre-merge commit`, "--no-verify"],
        t.worktreePath,
      );
      if (c.code !== 0) {
        throw new Error(`cannot commit worktree changes: ${c.stderr.trim()}`);
      }
      preMergeAutoCommit = wtDirty.length;
      this.log(
        `integrate "${t.id}": auto-committed ${wtDirty.length} leftover file(s) before merge`,
      );
    }
    const rootDirty = await dirtyFiles(root);
    if (rootDirty.length > 0) {
      throw new Error(
        `project root has ${rootDirty.length} uncommitted change(s); commit or stash before integrating`,
      );
    }
    const cur = await currentBranch(root);
    if (cur !== project.baseBranch) {
      throw new Error(
        `project root is on "${cur}", expected base branch "${project.baseBranch}"`,
      );
    }

    t.status = "integrating";
    this.store.putTask(t);
    try {
      const m = await git(
        ["merge", "--no-ff", branch, "-m", `merge ${branch} (task ${t.id})`],
        root,
      );
      if (m.code !== 0) {
        await git(["merge", "--abort"], root);
        const conflicts = await this.conflictFiles(root, project.baseBranch, branch);
        t.status = "review";
        t.error = `merge conflict${conflicts.length ? ` in: ${conflicts.join(", ")}` : ""}`;
        this.store.putTask(t);
        return {
          id,
          merged: false,
          conflict: true,
          conflicts,
          preMergeAutoCommit,
          note: "merge aborted; worktree and branch preserved — fix and re-approve",
        };
      }
      const head = await git(["rev-parse", "HEAD"], root);
      t.mergeCommit = head.stdout.trim();

      // post-merge verification in the repo root
      const post: string[] = [];
      for (const [label, cmd] of [
        ["build", project.buildCommand],
        ["test", project.testCommand],
      ] as const) {
        if (!cmd) continue;
        const r = await runShell(cmd, root);
        post.push(`${label}: ${r.code === 0 ? "ok" : `FAIL(${r.code})`}`);
        if (r.code !== 0) {
          t.status = "failed";
          t.error = `post-merge ${label}Command failed (exit ${r.code}); merge commit ${t.mergeCommit} kept`;
          t.postMergeResult = [...post, tail(r.output, 2000)].join("\n");
          t.completedAt = new Date().toISOString();
          this.store.putTask(t);
          return {
            id,
            merged: true,
            verified: false,
            error: t.error,
            preMergeAutoCommit,
          };
        }
      }
      t.postMergeResult = post.length ? post.join("; ") : "no checks configured";
      t.status = "completed";
      t.completedAt = new Date().toISOString();
      this.store.putTask(t);

      // success: worktree+branch are merged — safe to clean (best-effort)
      const wt = this.store.getWorktree(id);
      let cleaned = false;
      if (wt && !wt.removedAt) {
        try {
          await this.worktrees.remove(root, wt.path, true);
          wt.removedAt = new Date().toISOString();
          this.store.putWorktree(wt);
          cleaned = true;
        } catch (e) {
          this.log(`integrate "${id}": worktree cleanup failed: ${e instanceof Error ? e.message : e}`);
        }
      }
      try {
        await this.worktrees.deleteBranch(root, branch);
      } catch {
        /* branch kept — harmless once merged */
      }
      this.store.reconcile();
      this.scheduler.pump();
      return {
        id,
        merged: true,
        mergeCommit: t.mergeCommit,
        verified: true,
        worktreeCleaned: cleaned,
        preMergeAutoCommit,
      };
    } catch (e) {
      t.status = "review";
      t.error = e instanceof Error ? e.message : String(e);
      this.store.putTask(t);
      throw e;
    }
  }

  /** Best-effort conflict file list via `git merge-tree` (git >= 2.38). */
  private async conflictFiles(
    root: string,
    base: string,
    branch: string,
  ): Promise<string[]> {
    const r = await git(
      ["merge-tree", "--write-tree", "--name-only", base, branch],
      root,
    );
    if (r.code === 0) return [];
    // output: tree OID line, then conflicted paths, then messages
    const lines = r.stdout.split(/\r?\n/).slice(1).filter(Boolean);
    return lines.filter((l) => !l.startsWith(" "));
  }

  // ------------------------------------------------------------------
  // lifecycle / restart reconciliation
  // ------------------------------------------------------------------

  /**
   * Called once after construction: tasks interrupted mid-flight by a
   * bridge restart go back to "pending" for redispatch (their worktrees
   * and agent sessions persist); "integrating" tasks return to "review"
   * with a note — a crashed merge may have left the repo mid-merge, which
   * inspect_integration surfaces via rootDirty/branch state.
   */
  reconcileOnLoad(): void {
    let changed = false;
    for (const t of this.store.listTasks()) {
      if (t.status === "running" || t.status === "queued") {
        if (t.status === "running") {
          if (t.cancelRequested) {
            // a cancel was in flight when the bridge died — don't resurrect it
            t.status = "cancelled";
            t.completedAt = new Date().toISOString();
          } else {
            t.status = "pending";
            t.error = "bridge restarted mid-task; re-queued";
            delete t.startedAt;
          }
        }
        changed = true;
      } else if (t.status === "integrating") {
        t.status = "review";
        t.error = "interrupted during integrate; verify repo state before re-approving";
        changed = true;
      }
      if (changed) this.store.putTask(t);
    }
    this.store.reconcile();
    this.scheduler.pump();
  }

  /** spawn_many compatibility: items become shared-mode tasks. */
  async spawnMany(
    tasks: {
      name: string;
      task: string;
      cwd?: string;
      mode?: string;
      model?: string;
      priority?: number;
      dependsOn?: string[];
      workspaceMode?: WorkspaceMode;
      projectId?: string;
    }[],
  ): Promise<Json> {
    const res = this.createTasks(
      tasks.map((t) => ({
        name: t.name,
        task: t.task,
        cwd: t.cwd,
        mode: t.mode,
        model: t.model,
        priority: t.priority,
        dependsOn: t.dependsOn,
        // legacy spawn_many semantics: shared cwd unless the caller opts in
        workspaceMode: t.workspaceMode ?? "shared",
        projectId: t.projectId,
      })),
    );
    const rows = (res.created as { id: string; status: string }[]).map((c) => ({
      name: c.id,
      ok: true,
      taskId: c.id,
      status: c.status,
    }));
    return { total: tasks.length, ok: rows.length, failed: 0, results: rows };
  }
}

/** Run a shell command line, capturing combined output (tail-truncated). */
async function runShell(cmd: string, cwd: string): Promise<{ code: number; output: string }> {
  try {
    const { stdout, stderr } = await execP(cmd, {
      cwd,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10 * 60_000,
    });
    return { code: 0, output: String(stdout) + String(stderr) };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      output: String(err.stdout ?? "") + String(err.stderr ?? err.message ?? ""),
    };
  }
}

function tail(s: string, n: number): string {
  return s.length > n ? s.slice(-n) : s;
}
