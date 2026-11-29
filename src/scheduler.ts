// Global dispatch scheduler for orchestrated tasks.
//
// The queue holds task ids whose dependencies are met (status "queued").
// Ordering: priority desc, then createdAt asc (FIFO within a priority —
// low-priority work still progresses, just later). Capacity is enforced
// twice: once here as a cheap gate, and again inside Controller.spawn's
// per-account pickAccount, which stays the authoritative slot owner.
//
// "used" slots = live sessions in starting/running PLUS dispatches
// currently between queue-pop and spawn-claim (worktree creation etc.),
// so a pump can never overshoot the pool.
import type { ProjectStore, TaskRec } from "./projectstore.js";

export interface CapacityProvider {
  /** sessions in starting/running across all accounts */
  activeTotal(): number;
  /** sum of every account's effective maxConcurrent */
  totalCapacity(): number;
}

export interface SchedulerOptions {
  onLog?: (line: string) => void;
}

export class Scheduler {
  /** task ids currently between dequeue and spawn-claim */
  private dispatching = new Set<string>();

  constructor(
    private store: ProjectStore,
    private caps: CapacityProvider,
    private dispatch: (taskId: string) => Promise<void>,
    private opts: SchedulerOptions = {},
  ) {}

  private log(line: string): void {
    this.opts.onLog?.(line);
  }

  /** Insert a queued task into the priority ordering. */
  enqueue(taskId: string): void {
    // ordering is computed lazily in next() — nothing to maintain here
    void taskId;
  }

  /** Drop a task from consideration (cancelled/failed elsewhere). */
  remove(taskId: string): void {
    this.dispatching.delete(taskId);
  }

  /** Capacity view for get_scheduler_status. */
  capacity(): {
    total: number;
    used: number;
    dispatching: number;
    free: number;
  } {
    const used = this.caps.activeTotal() + this.dispatching.size;
    const total = this.caps.totalCapacity();
    return { total, used, dispatching: this.dispatching.size, free: Math.max(0, total - used) };
  }

  /** Highest-priority queued task whose turn has come. */
  private next(): TaskRec | undefined {
    const queued = this.store
      .listTasks({ status: "queued" })
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      );
    return queued[0];
  }

  /**
   * Dispatch queued tasks while capacity remains. Idempotent and safe to
   * call from any state-change hook; dispatch failures are handled by the
   * dispatch callback (task -> failed/queued), never thrown here.
   */
  pump(): void {
    for (;;) {
      const cap = this.capacity();
      if (cap.free <= 0) return;
      const t = this.next();
      if (!t) return;
      if (this.dispatching.has(t.id)) return; // already in flight
      this.dispatching.add(t.id);
      this.log(`scheduler: dispatching "${t.id}" (priority ${t.priority})`);
      void this.dispatch(t.id)
        .catch((e) => {
          this.log(
            `scheduler: dispatch "${t.id}" failed: ${e instanceof Error ? e.message : e}`,
          );
        })
        .finally(() => {
          this.dispatching.delete(t.id);
          // a freed/failed dispatch may unblock the next task
          this.pump();
        });
    }
  }

  /** Queue snapshot for status reporting (highest priority first). */
  queueView(): { id: string; priority: number; createdAt: string }[] {
    return this.store
      .listTasks({ status: "queued" })
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      )
      .map((t) => ({ id: t.id, priority: t.priority, createdAt: t.createdAt }));
  }
}
