// Orchestrator tests: project store, worktrees (real git), scheduler
// queueing against fake-acp, and the integration merge flow. Git repos
// are real but throwaway temp dirs; agents are fake-acp.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Controller } from "../dist/controller.js";
import { Orchestrator } from "../dist/orchestrator.js";
import { ProjectStore } from "../dist/projectstore.js";
import { WorktreeManager, gitRoot } from "../dist/worktrees.js";

const FAKE = fileURLToPath(new URL("./fake-acp.mjs", import.meta.url));

function tmp(t, prefix = "orch-test-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  );
  return dir;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** init a repo on branch `main` with one commit; returns root */
function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
  } catch {
    execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
    git(["checkout", "-b", "main"], dir);
  }
  writeFileSync(path.join(dir, "README.md"), "# test\n");
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"], dir);
  return dir;
}

/**
 * Controller + Orchestrator wired exactly like index.ts main(): the
 * hooks are fields on the live config object the controller reads.
 */
function makeStack(t, opts = {}) {
  // cleanup order matters on Windows: t.after runs in registration order,
  // so rmSync must be registered AFTER ctl.close() or the child's cwd
  // lock fails with EPERM
  const dir = mkdtempSync(path.join(tmpdir(), "orch-ctl-"));
  const cfg = {
    command: process.execPath,
    args: [FAKE],
    cwd: dir,
    statePath: path.join(dir, "state.json"),
    permission: "auto",
    hideFromSessionList: false,
    rpcTimeoutMs: 5000,
    ...opts,
  };
  const ctl = new Controller(cfg);
  t.after(() => ctl.close());
  t.after(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  );
  const orch = new Orchestrator(ctl, {
    storePath: path.join(dir, "projects.json"),
    bridgeCwd: dir,
  });
  ctl.orchestrator = orch;
  cfg.onTurnEnd = (n, s) => orch.onTurnEnd(n, s);
  cfg.onCapacityChange = () => orch.scheduler.pump();
  orch.reconcileOnLoad();
  return { ctl, orch, dir, cfg };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(50);
  }
}

const taskStatus = (orch, id) => orch.store.getTask(id)?.status;

// ------------------------------------------------------------------
// ProjectStore unit tests (no controller needed)
// ------------------------------------------------------------------

test("store: deps gate, completion unblocks, failure blocks, persists", async (t) => {
  const dir = tmp(t);
  const store = new ProjectStore(path.join(dir, "p.json"));
  const base = {
    agentName: "x",
    prompt: "do",
    priority: 0,
    status: "pending",
    dependsOn: [],
    workspaceMode: "shared",
    createdAt: new Date().toISOString(),
  };
  store.putTask({ ...base, id: "a" });
  store.putTask({ ...base, id: "b", dependsOn: ["a"] });
  store.reconcile();
  assert.equal(store.getTask("a").status, "queued"); // no deps -> queueable
  assert.equal(store.getTask("b").status, "pending"); // waits on a
  const a = store.getTask("a");
  a.status = "completed";
  store.putTask(a);
  store.reconcile();
  assert.equal(store.getTask("b").status, "queued");
  store.putTask({ ...base, id: "c", dependsOn: ["b"] });
  const b = store.getTask("b");
  b.status = "failed";
  store.putTask(b);
  store.reconcile();
  assert.equal(store.getTask("c").status, "blocked");
  const store2 = new ProjectStore(path.join(dir, "p.json"));
  assert.equal(store2.getTask("c").status, "blocked");
});

// ------------------------------------------------------------------
// WorktreeManager on a real repo
// ------------------------------------------------------------------

test("worktrees: create/list/remove lifecycle on a real repo", async (t) => {
  const dir = tmp(t);
  const repo = initRepo(path.join(dir, "repo"));
  const wm = new WorktreeManager();
  const wt = await wm.create(repo, "task1");
  assert.ok(existsSync(wt.path));
  assert.equal(wt.branch, "agent/task1");
  // the worktree is registered on the main repo's worktree list
  // (porcelain prints forward-slash paths; normalize before comparing)
  const list = git(["worktree", "list", "--porcelain"], repo);
  const norm = (p) => p.replace(/\\/g, "/");
  assert.ok(norm(list).includes(norm(wt.path)));
  await assert.rejects(() => wm.create(repo, "task1"), /already exists/);
  writeFileSync(path.join(wt.path, "dirty.txt"), "x");
  await assert.rejects(() => wm.remove(repo, wt.path), /uncommitted/);
  await wm.remove(repo, wt.path, true);
  assert.ok(!existsSync(wt.path));
});

test("worktrees: branch conflict and non-repo errors", async (t) => {
  const dir = tmp(t);
  const repo = initRepo(path.join(dir, "repo"));
  const wm = new WorktreeManager();
  git(["branch", "agent/clash"], repo);
  await assert.rejects(() => wm.create(repo, "clash"), /already exists/);
  await assert.rejects(
    () => wm.create(path.join(dir, "not-a-repo"), "x"),
    /not a git repository/,
  );
});

// ------------------------------------------------------------------
// Orchestrator + scheduler against fake-acp
// ------------------------------------------------------------------

test("orchestrator: shared tasks dispatch, run, complete", async (t) => {
  const { orch } = makeStack(t);
  const res = orch.createTasks([
    { name: "t-a", task: "say hi", workspaceMode: "shared" },
    { name: "t-b", task: "say hi", workspaceMode: "shared" },
  ]);
  assert.equal(res.count, 2);
  await until(
    () =>
      taskStatus(orch, "t-a") === "completed" &&
      taskStatus(orch, "t-b") === "completed",
    "both tasks completed",
  );
});

test("orchestrator: dependencies gate dispatch until dep completes", async (t) => {
  const { orch } = makeStack(t);
  orch.createTasks([
    { name: "dep", task: "first", workspaceMode: "shared" },
    { name: "child", task: "second", workspaceMode: "shared", dependsOn: ["dep"] },
  ]);
  // child must not dispatch while dep runs
  await until(() => taskStatus(orch, "dep") === "completed", "dep completed");
  await until(() => taskStatus(orch, "child") === "completed", "child completed");
  const child = orch.store.getTask("child");
  assert.ok(child.startedAt && child.completedAt);
  assert.ok(child.startedAt >= child.createdAt);
});

test("orchestrator: dependency cycle and unknown dep rejected atomically", async (t) => {
  const { orch } = makeStack(t);
  assert.throws(
    () =>
      orch.createTasks([
        { name: "x", task: "t", workspaceMode: "shared", dependsOn: ["y"] },
        { name: "y", task: "t", workspaceMode: "shared", dependsOn: ["x"] },
      ]),
    /cycle/,
  );
  assert.throws(
    () =>
      orch.createTasks([
        { name: "z", task: "t", workspaceMode: "shared", dependsOn: ["nope"] },
      ]),
    /unknown dependency/,
  );
  // nothing was created
  assert.equal(orch.store.getTask("x"), undefined);
  assert.equal(orch.store.getTask("z"), undefined);
});

test("orchestrator: worktree task gets isolated dir and reaches review", async (t) => {
  const { orch } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  await orch.createProject("p1", repo);
  orch.createTasks([
    {
      name: "wt-task",
      task: "do work",
      projectId: "p1",
      workspaceMode: "worktree",
    },
  ]);
  await until(() => taskStatus(orch, "wt-task") === "review", "task review");
  const task = orch.store.getTask("wt-task");
  assert.equal(task.branch, "agent/wt-task");
  assert.ok(task.worktreePath.includes("wt-task"));
  assert.ok(existsSync(task.worktreePath));
  assert.equal(task.checkResult, "no checks configured");
});

test("orchestrator: capacity queues overflow instead of failing", async (t) => {
  // single default account => cap 4; fake-acp turns are fast, so use a
  // bigger batch and assert nothing fails and all eventually complete
  const { orch } = makeStack(t);
  const tasks = [];
  for (let i = 0; i < 6; i++) {
    tasks.push({ name: `q${i}`, task: "hi", workspaceMode: "shared" });
  }
  const res = orch.createTasks(tasks);
  assert.equal(res.count, 6);
  await until(
    () =>
      orch.store
        .listTasks({ status: "completed" })
        .filter((t) => t.id.startsWith("q"))
        .length === 6,
    "all 6 tasks completed",
    30000,
  );
});

test("orchestrator: cancel_task stops a queued task and blocks dependents", async (t) => {
  const { orch, ctl } = makeStack(t);
  // occupy all 4 slots with long-ish tasks is timing-sensitive; instead
  // test the deterministic path: cancel a pending-dep task and a running one
  orch.createTasks([
    { name: "run1", task: "hi", workspaceMode: "shared" },
    { name: "waiter", task: "hi", workspaceMode: "shared", dependsOn: ["run1"] },
    { name: "waiter2", task: "hi", workspaceMode: "shared", dependsOn: ["waiter"] },
  ]);
  // cancel the middle task while the chain is live
  orch.cancelTask("waiter", "test cancel");
  const w = orch.store.getTask("waiter");
  assert.ok(["cancelled", "pending", "queued"].includes(w.status));
  await until(() => taskStatus(orch, "run1") === "completed", "run1 done");
  // waiter2 depends on a cancelled task -> blocked
  await until(() => taskStatus(orch, "waiter2") === "blocked", "waiter2 blocked");
  void ctl;
});

test("orchestrator: spawn_many routes through scheduler as shared tasks", async (t) => {
  const { orch } = makeStack(t);
  const res = await orch.spawnMany([
    { name: "sm-1", task: "hi" },
    { name: "sm-2", task: "hi" },
  ]);
  assert.equal(res.ok, 2);
  assert.equal(res.results[0].taskId, "sm-1");
  await until(
    () =>
      taskStatus(orch, "sm-1") === "completed" &&
      taskStatus(orch, "sm-2") === "completed",
    "spawn_many tasks completed",
  );
});

// ------------------------------------------------------------------
// Integration flow on real git repos (agent bypassed — tasks are
// crafted directly into review state)
// ------------------------------------------------------------------

function reviewTask(orch, opts) {
  const t = {
    id: opts.id,
    agentName: opts.id,
    projectId: opts.projectId,
    prompt: "work",
    priority: 0,
    status: "review",
    dependsOn: [],
    workspaceMode: "worktree",
    branch: `agent/${opts.id}`,
    worktreePath: opts.worktreePath,
    approved: opts.approved ? { at: new Date().toISOString() } : undefined,
    createdAt: new Date().toISOString(),
  };
  orch.store.putTask(t);
  return t;
}

test("integrate: approved worktree branch merges into base and cleans up", async (t) => {
  const { orch } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  await orch.createProject("p1", repo);
  // simulate agent work: worktree + commit on agent branch
  const wm = new WorktreeManager();
  const wt = await wm.create(repo, "feat");
  writeFileSync(path.join(wt.path, "feature.txt"), "new feature\n");
  git(["add", "-A"], wt.path);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "feat"], wt.path);
  const task = reviewTask(orch, {
    id: "feat",
    projectId: "p1",
    worktreePath: wt.path,
    approved: true,
  });
  orch.store.putWorktree({
    taskId: "feat",
    path: wt.path,
    branch: "agent/feat",
    createdAt: new Date().toISOString(),
  });
  const res = await orch.integrate("feat");
  assert.equal(res.merged, true);
  assert.equal(res.verified, true);
  assert.equal(task.status, "completed");
  // merged content is on main
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], repo), "main");
  assert.ok(existsSync(path.join(repo, "feature.txt")));
  // worktree auto-cleaned
  assert.ok(!existsSync(wt.path));
});

test("integrate: unapproved and dirty-root are refused", async (t) => {
  const { orch } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  await orch.createProject("p1", repo);
  const wm = new WorktreeManager();
  const wt = await wm.create(repo, "feat2");
  writeFileSync(path.join(wt.path, "f.txt"), "x\n");
  git(["add", "-A"], wt.path);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "f"], wt.path);
  orch.store.putWorktree({
    taskId: "feat2",
    path: wt.path,
    branch: "agent/feat2",
    createdAt: new Date().toISOString(),
  });
  reviewTask(orch, { id: "feat2", projectId: "p1", worktreePath: wt.path });
  await assert.rejects(() => orch.integrate("feat2"), /not been approved/);
  // approve, then dirty the root -> refused
  orch.approveIntegration("feat2");
  writeFileSync(path.join(repo, "uncommitted.txt"), "dirty\n");
  await assert.rejects(() => orch.integrate("feat2"), /uncommitted/);
});

test("integrate: conflict aborts merge, returns to review with file list", async (t) => {
  const { orch } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  await orch.createProject("p1", repo);
  const wm = new WorktreeManager();
  const wt = await wm.create(repo, "conflict");
  // agent changes README; main also changes it -> conflict
  writeFileSync(path.join(wt.path, "README.md"), "agent version\n");
  git(["add", "-A"], wt.path);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "agent"], wt.path);
  writeFileSync(path.join(repo, "README.md"), "main version\n");
  git(["add", "-A"], repo);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "main change"], repo);
  orch.store.putWorktree({
    taskId: "conflict",
    path: wt.path,
    branch: "agent/conflict",
    createdAt: new Date().toISOString(),
  });
  reviewTask(orch, {
    id: "conflict",
    projectId: "p1",
    worktreePath: wt.path,
    approved: true,
  });
  const res = await orch.integrate("conflict");
  assert.equal(res.merged, false);
  assert.equal(res.conflict, true);
  assert.ok(res.conflicts.includes("README.md"));
  const task = orch.store.getTask("conflict");
  assert.equal(task.status, "review");
  // merge was aborted — repo is clean and still on main
  assert.equal(git(["status", "--porcelain"], repo), "");
  assert.ok(!existsSync(path.join(repo, ".git", "MERGE_HEAD")));
});

test("integrate: reject cancels task but keeps worktree", async (t) => {
  const { orch } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  await orch.createProject("p1", repo);
  const wm = new WorktreeManager();
  const wt = await wm.create(repo, "rej");
  writeFileSync(path.join(wt.path, "r.txt"), "x\n");
  git(["add", "-A"], wt.path);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "r"], wt.path);
  orch.store.putWorktree({
    taskId: "rej",
    path: wt.path,
    branch: "agent/rej",
    createdAt: new Date().toISOString(),
  });
  reviewTask(orch, { id: "rej", projectId: "p1", worktreePath: wt.path });
  const res = orch.rejectIntegration("rej", "not good enough");
  assert.equal(res.status, "cancelled");
  assert.ok(existsSync(wt.path)); // preserved
  // cleanup_worktree works on the cancelled task
  const c = await orch.cleanupWorktree("rej", { deleteBranch: true });
  assert.equal(c.removed, true);
});

test("orchestrator: auto-commit lists swept files in checkResult", async (t) => {
  const { orch } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  await orch.createProject("p1", repo);
  const wm = new WorktreeManager();
  const wt = await wm.create(repo, "sweep");
  // agent left uncommitted leftovers behind
  writeFileSync(path.join(wt.path, "leftover.txt"), "partial work\n");
  writeFileSync(path.join(wt.path, "notes.md"), "agent notes\n");
  orch.store.putTask({
    id: "sweep",
    agentName: "sweep",
    projectId: "p1",
    prompt: "work",
    priority: 0,
    status: "running",
    dependsOn: [],
    workspaceMode: "worktree",
    branch: "agent/sweep",
    worktreePath: wt.path,
    createdAt: new Date().toISOString(),
  });
  orch.onTurnEnd("sweep", "end_turn");
  await until(() => taskStatus(orch, "sweep") === "review", "sweep review");
  const task = orch.store.getTask("sweep");
  assert.match(task.checkResult, /auto-commit: 2 file\(s\)/);
  assert.match(task.checkResult, /leftover\.txt/);
  assert.match(task.checkResult, /notes\.md/);
});

test("orchestrator: cancel during post-turn checks lands cancelled, not review", async (t) => {
  const { orch } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  // slow test command keeps postTurnCheck busy so the cancel lands inside it
  const slow = `"${process.execPath}" -e "setTimeout(()=>{},1200)"`;
  await orch.createProject("p1", repo, { testCommand: slow });
  const wm = new WorktreeManager();
  const wt = await wm.create(repo, "slowcheck");
  writeFileSync(path.join(wt.path, "a.txt"), "x\n");
  git(["add", "-A"], wt.path);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "a"], wt.path);
  orch.store.putTask({
    id: "slowcheck",
    agentName: "slowcheck",
    projectId: "p1",
    prompt: "work",
    priority: 0,
    status: "running",
    dependsOn: [],
    workspaceMode: "worktree",
    branch: "agent/slowcheck",
    worktreePath: wt.path,
    createdAt: new Date().toISOString(),
  });
  orch.onTurnEnd("slowcheck", "end_turn");
  await sleep(300); // inside dirtyFiles / testCommand window
  orch.cancelTask("slowcheck", "user cancel");
  await until(
    () => ["cancelled", "review", "failed"].includes(taskStatus(orch, "slowcheck")),
    "slowcheck settles",
    30000,
  );
  assert.equal(taskStatus(orch, "slowcheck"), "cancelled");
});

test("orchestrator: cancel during dispatch aborts before spawn, cleans worktree", async (t) => {
  const { orch, ctl } = makeStack(t);
  const repo = initRepo(tmp(t, "orch-repo-"));
  await orch.createProject("p1", repo);
  orch.createTasks([
    { name: "racy", task: "work", projectId: "p1", workspaceMode: "worktree" },
  ]);
  // dispatch() is suspended inside `git worktree add` — the cancel lands
  // while the task is still "queued" but its worktree is half-created
  orch.cancelTask("racy", "cancelled during dispatch");
  await until(() => taskStatus(orch, "racy") === "cancelled", "racy cancelled");
  await sleep(400); // let the orphan-cleanup await settle
  assert.equal(ctl.registry.get("racy"), undefined); // never spawned
  const wt = orch.store.getWorktree("racy");
  assert.ok(wt?.removedAt, "worktree record marked removed");
});

test("orchestrator: restart keeps an in-flight cancel cancelled", async (t) => {
  const { orch, dir, ctl } = makeStack(t);
  orch.store.putTask({
    id: "doomed",
    agentName: "doomed",
    prompt: "work",
    priority: 0,
    status: "running",
    cancelRequested: true,
    startedAt: new Date().toISOString(),
    dependsOn: [],
    workspaceMode: "shared",
    createdAt: new Date().toISOString(),
  });
  const orch2 = new Orchestrator(ctl, {
    storePath: path.join(dir, "projects.json"),
    bridgeCwd: dir,
  });
  orch2.reconcileOnLoad();
  assert.equal(orch2.store.getTask("doomed").status, "cancelled");
});

test("orchestrator: restart reconciliation re-queues interrupted tasks", async (t) => {
  const { orch, dir, ctl } = makeStack(t);
  // simulate a task that was running when the bridge died
  orch.store.putTask({
    id: "crashed",
    agentName: "crashed",
    prompt: "work",
    priority: 0,
    status: "running",
    startedAt: new Date().toISOString(),
    dependsOn: [],
    workspaceMode: "shared",
    createdAt: new Date().toISOString(),
  });
  // a fresh orchestrator on the same store file = bridge restart
  const orch2 = new Orchestrator(ctl, {
    storePath: path.join(dir, "projects.json"),
    bridgeCwd: dir,
  });
  orch2.reconcileOnLoad();
  const t2 = orch2.store.getTask("crashed");
  assert.ok(["pending", "queued", "running"].includes(t2.status));
  assert.match(t2.error ?? "", /restarted|re-queued/);
});
