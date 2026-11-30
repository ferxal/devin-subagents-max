# 交接文档 · 已知问题与待决事项

按优先级排列。动手前先读 `HANDOVER.md`（架构）和 `OPERATIONS.md`（运维）。

## P0 — 递归守卫的部署缺口（最紧急）

0.6.3 修复已写完、测试通过（119/119）、全局安装已更新，但：

- **运行中的宿主还是旧代码**。Devin Desktop 和 Codex 里已连接的桥接进程内存里是 0.6.2——它们 spawn 的 acp 子进程**不带** `DEVIN_SUBAGENTS_DEPTH` 标记，新 subagent 会话仍会拉起无守卫的嵌套桥接。**必须重启 Devin Desktop 窗口和 Codex 会话**才完全生效。
- npm registry 只有 0.6.0。`npm publish` 0.6.3 需要 OTP（2FA），发布后 `npx -y ferx-devin-subagents` 用户才拿到修复版。
- 清理脚本判定逻辑在 `OPERATIONS.md` §7——用户已手动杀过一轮，重启宿主后应保持 node.exe(ferx-devin) ≈ 宿主数（个位数），acp 进程 ≈ 活跃 subagent 数。

## P1 — 待决策

### 1. `command` 用独立 `devin` CLI 还是 desktop 自带 exe？

现状：钉死 desktop 自带 `devin.exe` 绝对路径。上游默认 `"devin"`（PATH 上的独立 CLI v3000.15.14）。

- 独立 CLI 当前 `devin auth status` = **Not logged in**——切换后 `main` 账号（依赖 credentials.toml）会挂，需用户跑一次 `devin auth login`；`acc1`–`acc5` 走 env token 不受影响。
- 两个 binary 在 Windows 上**读同一个** `%APPDATA%\devin\mcp_config.json`——切换**不解决递归**（已被 0.6.3 env 守卫解决）。
- 切换的潜在收益：与上游语义一致、desktop 应用升级不影响桥接、CLI 版本可独立更新。风险：独立 CLI 兼容性未验证（`acp`/`authenticate`/`set_config_option` 行为可能与 desktop 版有差异，fake-acp 测试覆盖不到）。
- **建议**：先维持现状（desktop exe 工作正常），把独立 CLI 兼容性当独立任务验证后再切。

### 2. sessions.db `hidden=0` 残留

失控期 ~84 条会话未被隐藏（并发写 sessions.db 导致 markHidden 追不上）。这些会话在 `devin list`/desktop 里可见。需要人工过一遍 session id 确认是失控产物后 UPDATE `hidden=1`，或直接不管（无功能影响，纯列表噪音）。

### 3. 失控期产生的云端 session

递归 spawn 在用户账号上创建了大量真实 Devin session（云端计费/配额可能有消耗）。桥接没有 delete session 的能力；可在 Devin 网页端批量清理，或忽略（hidden=1 后本地不可见）。

## P2 — 已知设计边界（有意为之，勿当 bug 修）

- **auto-commit 黑盒**：`git add -A` 会扫入 worktree 内所有脏文件（半成品/构建产物除非 gitignore）。已通过 `checkResult` 文件清单 + `integrate` 的 `preMergeAutoCommit` 计数缓解——审核者可见，不可自动区分。
- **shared 模式无 OS 级隔离**：`workspaceMode:"shared"` 只是调度层约定，agent 仍可写项目目录。
- **stale-base merge**：worktree 基线过期语义安全（三方合并），但无"base 自 dispatch 前进量"的显式展示；语义漂移靠合并后 build/test 兜底。
- **postTurnCheck 中途崩溃** → 整体重派（agent 重复 prompt 一次），浪费但安全。
- **检查失败 + 同时 cancel** → 落 `failed` 而非 `cancelled`（保留真实失败原因）。
- **worktree 任务的 agent 会话名 = task name**，全局唯一（registry 冲突会拒绝）。

## P3 — 可能的增强方向

- `inspect_integration` 加 base 分支偏移量（merge-base diff），帮审核者判断基线漂移风险。
- auto-commit 改为只提交 agent 报告的文件集 / 或 diff 预览进 review。
- 嵌套守卫目前一刀切（深度≥1 全禁）。若未来需要"subagent 可再派生"，可改成深度计数 + 每层容量配额，而不是全禁。
- 桥接健康自检：`get_scheduler_status` 可加"最近 N 分钟 spawn/exit 计数"，失控时一眼可见。
- Windows 进程清理可做成 `scripts/` 下的独立工具（判定树见 OPERATIONS §7），但注意 CIM 枚举的性能问题。

## P4 — 测试缺口

- 递归守卫只有 env 注入的单测（fake-acp dump env 断言 `DEVIN_SUBAGENTS_DEPTH=1`）+ 手工握手验证；**没有**端到端"acp 子进程内 boot 桥接→tools 为空"的集成测试（需要真 devin acp，可在 smoke 层补）。
- 多账号凭据解析（credentials.toml 重定向 profile）主要靠人工验证，测试覆盖薄。
- orchestrator 的 git 集成测试依赖本机 git/文件系统，CI（如有）需 Windows runner 或跳过。
