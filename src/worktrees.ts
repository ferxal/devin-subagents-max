// Git worktree management for orchestrated tasks.
//
// Each coding task gets an isolated `git worktree` on branch `agent/<id>`
// under `<repo>/.agent-worktrees/<id>` (or the project's configured
// worktreeDir). All git invocations go through execFile with an argv
// array — no shell — so Windows paths/spaces are handled by the OS.
//
// The manager never deletes worktrees implicitly: a finished task keeps
// its worktree until cleanup_worktree (or integrate success + explicit
// cleanup) removes it. Failed/conflicted work is always preserved.
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run git with an argv array; never throws on non-zero exit. */
export async function git(args: string[], cwd?: string): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileP("git", args, {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? "git failed"),
    };
  }
}

/** Absolute git toplevel for `dir`, or undefined when not a repo. */
export async function gitRoot(dir: string): Promise<string | undefined> {
  const r = await git(["rev-parse", "--show-toplevel"], dir);
  if (r.code !== 0) return undefined;
  const p = r.stdout.trim().split(/\r?\n/)[0]?.trim();
  return p || undefined;
}

/** Current branch name of `dir`'s checkout ("HEAD" when detached). */
export async function currentBranch(dir: string): Promise<string> {
  const r = await git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
  return r.code === 0 ? r.stdout.trim() || "HEAD" : "HEAD";
}

/** True when `ref` (e.g. refs/heads/agent/x) exists. */
export async function refExists(repoDir: string, ref: string): Promise<boolean> {
  const r = await git(["show-ref", "--verify", "--quiet", ref], repoDir);
  return r.code === 0;
}

export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
}

/** `git worktree list --porcelain` parsed into records. */
export async function listWorktrees(repoDir: string): Promise<WorktreeInfo[]> {
  const r = await git(["worktree", "list", "--porcelain"], repoDir);
  if (r.code !== 0) return [];
  const out: WorktreeInfo[] = [];
  let cur: WorktreeInfo | undefined;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice("worktree ".length).trim() };
      out.push(cur);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (cur && line.startsWith("HEAD ")) {
      cur.head = line.slice("HEAD ".length).trim();
    }
  }
  return out;
}

/** Files with uncommitted changes under `dir` (porcelain, NUL-safe enough). */
export async function dirtyFiles(dir: string): Promise<string[]> {
  const r = await git(["status", "--porcelain"], dir);
  if (r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
}

export interface WorktreeManagerOptions {
  onLog?: (line: string) => void;
}

export class WorktreeManager {
  constructor(private opts: WorktreeManagerOptions = {}) {}

  private log(line: string): void {
    this.opts.onLog?.(line);
  }

  /**
   * Create `<worktreeDir>/<name>` on new branch `agent/<name>`.
   * Fails (without side effects beyond a possible stray dir cleanup) when
   * the repo is invalid, the branch already exists, or the path is taken.
   */
  async create(
    repoDir: string,
    name: string,
    worktreeDir?: string,
  ): Promise<{ path: string; branch: string }> {
    const root = await gitRoot(repoDir);
    if (!root) throw new Error(`"${repoDir}" is not a git repository`);
    const branch = `agent/${name}`;
    if (await refExists(root, `refs/heads/${branch}`)) {
      throw new Error(`branch "${branch}" already exists`);
    }
    const base = worktreeDir ?? path.join(root, ".agent-worktrees");
    const wtPath = path.join(base, name);
    if (existsSync(wtPath)) {
      throw new Error(`worktree path "${wtPath}" already exists`);
    }
    // A worktree dir inside the repo would otherwise show up as an
    // untracked path in `git status` (blocking integrate's clean-root
    // check). Exclude it via .git/info/exclude — local-only, never
    // touches the user's .gitignore.
    this.excludeFromStatus(root, base);
    const r = await git(
      ["worktree", "add", wtPath, "-b", branch],
      root,
    );
    if (r.code !== 0) {
      throw new Error(
        `git worktree add failed: ${(r.stderr || r.stdout).trim()}`,
      );
    }
    this.log(`worktree: ${name} -> ${wtPath} (${branch})`);
    return { path: wtPath, branch };
  }

  /**
   * Add `dir` (when inside `root`) to .git/info/exclude so worktrees
   * don't dirty the main checkout's status. Best-effort: failures are
   * logged, never fatal — a missing exclude only causes noise, not
   * incorrect merges.
   */
  private excludeFromStatus(root: string, dir: string): void {
    const rel = path.relative(root, dir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
    const pattern = rel.split(path.sep).join("/") + "/";
    try {
      const gitDir = path.join(root, ".git");
      const infoDir = path.join(gitDir, "info");
      mkdirSync(infoDir, { recursive: true });
      const file = path.join(infoDir, "exclude");
      const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (existing.split(/\r?\n/).includes(pattern)) return;
      appendFileSync(file, `${pattern}\n`);
      this.log(`worktree: excluded ${pattern} via .git/info/exclude`);
    } catch (e) {
      this.log(
        `worktree: cannot update .git/info/exclude: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  /**
   * Remove a worktree. Refuses a dirty tree unless `force` — never
   * silently discards agent work. `prune` also clears stale admin entries.
   */
  async remove(repoDir: string, wtPath: string, force = false): Promise<void> {
    const root = await gitRoot(repoDir) ?? repoDir;
    const dirty = await dirtyFiles(wtPath);
    if (dirty.length > 0 && !force) {
      throw new Error(
        `worktree "${wtPath}" has ${dirty.length} uncommitted change(s); pass force or commit first`,
      );
    }
    const args = ["worktree", "remove", wtPath];
    if (force) args.push("--force");
    const r = await git(args, root);
    if (r.code !== 0) {
      // worktree may already be gone from disk — prune and move on
      await git(["worktree", "prune"], root);
      if (existsSync(wtPath)) {
        throw new Error(
          `git worktree remove failed: ${(r.stderr || r.stdout).trim()}`,
        );
      }
    }
    this.log(`worktree removed: ${wtPath}`);
  }

  /** Delete a branch (only when fully merged into `into` unless force). */
  async deleteBranch(
    repoDir: string,
    branch: string,
    into?: string,
    force = false,
  ): Promise<void> {
    const root = await gitRoot(repoDir) ?? repoDir;
    const target = into ?? (await currentBranch(root));
    if (!force) {
      const merged = await git(["merge-base", "--is-ancestor", branch, target], root);
      // exit 0 = ancestor (merged); 1 = not merged; >1 = error
      if (merged.code === 1) {
        throw new Error(`branch "${branch}" is not merged into "${target}"`);
      }
      if (merged.code > 1) {
        throw new Error(
          `cannot verify merge state of "${branch}": ${merged.stderr.trim()}`,
        );
      }
    }
    const r = await git(["branch", "-D", branch], root);
    if (r.code !== 0) {
      throw new Error(`git branch -D ${branch} failed: ${r.stderr.trim()}`);
    }
  }
}
