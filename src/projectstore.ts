// Project-level task persistence: projects, orchestrated tasks and their
// worktree mappings, stored as one JSON document next to the session
// state file (`<statePath>.projects.json`). Atomic tmp+rename writes,
// tolerant reads — same durability contract as Registry.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export type TaskStatus =
  | "pending" // created, waiting on dependencies
  | "queued" // dependencies met, waiting for a capacity slot
  | "running" // agent session dispatched, turn in flight
  | "review" // turn ended; awaiting integration review (worktree tasks)
  | "integrating" // merge in progress
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked"; // a dependency failed/cancelled — can never start

export type WorkspaceMode = "worktree" | "shared";

export interface ProjectRec {
  /** unique handle, also used in logs ([A-Za-z0-9._-]) */
  id: string;
  /** absolute path inside (or equal to) the git repo */
  root: string;
  /** git toplevel resolved at registration */
  gitRoot: string;
  /** branch merges target (current branch at registration) */
  baseBranch: string;
  /** shell command run inside the worktree before review, and in the repo after merge */
  testCommand?: string;
  buildCommand?: string;
  /** worktree parent dir; default <gitRoot>/.agent-worktrees */
  worktreeDir?: string;
  createdAt: string;
}

export interface TaskRec {
  /** unique handle — doubles as the subagent name ([A-Za-z0-9._-]) */
  id: string;
  projectId?: string;
  title?: string;
  /** the prompt sent to the agent on dispatch */
  prompt: string;
  /** higher runs first; ties break by createdAt (FIFO) */
  priority: number;
  status: TaskStatus;
  dependsOn: string[];
  workspaceMode: WorkspaceMode;
  /** subagent handle in the bridge registry (=== id) */
  agentName: string;
  branch?: string;
  worktreePath?: string;
  sessionId?: string;
  account?: string;
  /** resolved dispatch cwd (worktree path or shared root) */
  cwd?: string;
  /** per-task overrides passed to spawn */
  mode?: string;
  model?: string;
  /** integration review state */
  approved?: { at: string; note?: string };
  rejected?: { at: string; reason: string };
  mergeCommit?: string;
  /** last pre-merge test/build outcome summary */
  checkResult?: string;
  /** post-merge test/build outcome summary */
  postMergeResult?: string;
  /** set by cancel_task while a turn is in flight */
  cancelRequested?: boolean;
  /** agent's final turn text (shared mode) or integration notes */
  result?: string;
  error?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface WorktreeRec {
  taskId: string;
  path: string;
  branch: string;
  createdAt: string;
  removedAt?: string;
}

interface StoreFile {
  projects: Record<string, ProjectRec>;
  tasks: Record<string, TaskRec>;
  worktrees: Record<string, WorktreeRec>;
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export function isTerminalTask(t: TaskRec | undefined): boolean {
  return t !== undefined && TERMINAL.has(t.status);
}

export class ProjectStore {
  private data: StoreFile = { projects: {}, tasks: {}, worktrees: {} };

  constructor(private path: string, private onLog?: (line: string) => void) {
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.path)) return;
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<StoreFile>;
      this.data = {
        projects: raw.projects ?? {},
        tasks: raw.tasks ?? {},
        worktrees: raw.worktrees ?? {},
      };
    } catch (e) {
      this.onLog?.(
        `projects: cannot read ${this.path}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  /** Atomic write; failures are logged, never thrown into tool calls. */
  save(): void {
    const tmp = this.path + ".tmp";
    try {
      writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      renameSync(tmp, this.path);
    } catch (e) {
      this.onLog?.(
        `projects: cannot write ${this.path}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  // ---- projects ----

  putProject(p: ProjectRec): void {
    this.data.projects[p.id] = p;
    this.save();
  }

  getProject(id: string): ProjectRec | undefined {
    return this.data.projects[id];
  }

  listProjects(): ProjectRec[] {
    return Object.values(this.data.projects);
  }

  // ---- tasks ----

  putTask(t: TaskRec): void {
    this.data.tasks[t.id] = t;
    this.save();
  }

  getTask(id: string): TaskRec | undefined {
    return this.data.tasks[id];
  }

  listTasks(filter?: {
    projectId?: string;
    status?: TaskStatus;
  }): TaskRec[] {
    return Object.values(this.data.tasks).filter(
      (t) =>
        (filter?.projectId === undefined || t.projectId === filter.projectId) &&
        (filter?.status === undefined || t.status === filter.status),
    );
  }

  /** All dependency edges must reference existing tasks; cycles rejected. */
  validateDeps(task: Pick<TaskRec, "id" | "dependsOn">): void {
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (id: string, chain: string[]): void => {
      if (done.has(id)) return;
      if (visiting.has(id)) {
        throw new Error(
          `dependency cycle: ${[...chain, id].join(" -> ")}`,
        );
      }
      visiting.add(id);
      const t = this.data.tasks[id];
      for (const d of t?.dependsOn ?? []) {
        if (d === task.id || !this.data.tasks[d]) {
          if (d === task.id) {
            throw new Error(`dependency cycle: ${[...chain, id, d].join(" -> ")}`);
          }
          continue; // unknown deps are rejected at create time
        }
        visit(d, [...chain, id]);
      }
      visiting.delete(id);
      done.add(id);
    };
    for (const d of task.dependsOn) {
      if (d === task.id) {
        throw new Error(`task "${task.id}" cannot depend on itself`);
      }
      if (!this.data.tasks[d]) {
        throw new Error(`unknown dependency "${d}"`);
      }
      visit(d, [task.id]);
    }
  }

  /**
   * Recompute pending/queued/blocked states after tasks changed status.
   * A "pending" task whose dependencies all completed becomes "queued"
   * (waiting for a capacity slot); if any dependency failed or was
   * cancelled the task can never run -> "blocked". Cascades until stable.
   * Returns the ids whose status changed.
   */
  reconcile(): string[] {
    const changed: string[] = [];
    let moved = true;
    while (moved) {
      moved = false;
      for (const t of Object.values(this.data.tasks)) {
        if (t.status !== "pending") continue;
        let dead = false;
        let ready = true;
        for (const d of t.dependsOn) {
          const dep = this.data.tasks[d];
          if (!dep || dep.status === "failed" || dep.status === "cancelled") {
            dead = true;
            break;
          }
          if (dep.status !== "completed") ready = false;
        }
        if (dead) {
          t.status = "blocked";
          t.error = t.error ?? "a dependency failed or was cancelled";
          t.completedAt = new Date().toISOString();
        } else if (ready) {
          t.status = "queued";
        } else {
          continue;
        }
        changed.push(t.id);
        moved = true;
      }
    }
    if (changed.length) this.save();
    return changed;
  }

  // ---- worktrees ----

  putWorktree(w: WorktreeRec): void {
    this.data.worktrees[w.taskId] = w;
    this.save();
  }

  getWorktree(taskId: string): WorktreeRec | undefined {
    return this.data.worktrees[taskId];
  }

  listWorktrees(): WorktreeRec[] {
    return Object.values(this.data.worktrees);
  }

  /** Tasks still holding an un-removed worktree. */
  pendingWorktrees(): WorktreeRec[] {
    return this.listWorktrees().filter((w) => !w.removedAt);
  }
}
