# 交接文档 · 项目总览与架构

> 读者：接手本项目的 AI 模型 / 开发者。本文档是入口，配套阅读 `OPERATIONS.md`（运维手册）与 `KNOWN-ISSUES.md`（已知问题与待决事项）。

## 1. 项目是什么

`ferx-devin-subagents`（仓库 `ferxal/devin-subagents-max`，fork 自 `Duro02/devin-subagents`）——一个 **MCP 桥接服务**，把 `devin acp` 会话包装成可编程管理的 subagent，对外暴露 spawn/wait/poll/send/steer/stop/resume/watch/list 等 MCP 工具，并在其上叠加了**项目编排层**（git worktree 隔离、依赖感知任务调度、半自动合并审核）。

- 语言：TypeScript（Node ≥ 22.5，`node:sqlite` 依赖），构建产物 `dist/` 由 `tsc` 生成，测试直接 import `dist/`。
- 运行形态：stdio MCP server，宿主（Devin Desktop / Codex CLI / 任何 MCP client）spawn `node dist/index.js`。
- npm 包名：`ferx-devin-subagents`（**不是** `devin-subagents`——那是上游包名）。

## 2. 仓库与发布状态（截至交接时）

| 项 | 状态 |
|---|---|
| Git | `origin/master` = `d1faa52` + 未提交的递归修复（见 §6） |
| npm registry | `0.6.0`（用户手动 publish 成功，可能经历 staged publishing）；`0.6.1`/`0.6.2`/`0.6.3` **仅本地+全局安装，未发布** |
| 全局安装 | `D:\Dev\Runtimes\nvm4w\nodejs\node_modules\ferx-devin-subagents` = **0.6.3**（含递归修复） |
| 宿主配置 | 见 `OPERATIONS.md` §3——user scope `%APPDATA%\devin\mcp_config.json` + Codex `~/.codex/config.toml` |

## 3. 架构分层

```
index.ts            MCP server：29 个工具注册、stdin 生命周期、嵌套实例守卫
  └─ Controller    账号池、会话生命周期、turn 队列、权限路由、容量统计
       ├─ AcpClient (acp.ts)      单个 `devin acp` 子进程的 JSON-RPC stdio 客户端
       ├─ Registry   (registry.ts) name→session 映射 + .devin-subagents.json 持久化
       ├─ NotifyHub  (notify.js→notify.ts) report/notice 邮箱，搭在每个工具结果上
       ├─ SessionDb  (sessiondb.ts) sessions.db hidden=1（藏起托管会话）
       └─ Orchestrator (orchestrator.ts) 项目/任务状态机
            ├─ ProjectStore (projectstore.ts) <statePath>.projects.json 原子 JSON 持久化
            ├─ Scheduler   (scheduler.ts)   全局优先级队列 × 账号容量门控
            └─ WorktreeMgr (worktrees.ts)   git worktree add/remove/list
```

**设计约束（勿破坏）**：ACP Client / Registry / NotifyHub / TaskStore 是稳定核心；Controller 只通过 `onTurnEnd` / `onCapacityChange` / `capacity()` 三个钩子与 Orchestrator 交互。改编排逻辑不要动 acp.ts 的 RPC 层（`session/prompt` 故意无超时）。

## 4. 关键机制

### 4.1 多账号池（fork 核心特性）

`devin-subagents.config.json` 的 `accounts` 块：每账号 = 一个独立 `devin acp` 子进程 + 独立凭据。

- 凭据解析顺序（`credentials.ts`）：显式 `apiKey` → `WINDSURF_API_KEY`/`DEVIN_API_KEY` env → `credentials.toml`（按账号 env 重定向的 data dir）。
- ACP `authenticate` 握手必须显式发 `meta.api_key`——新版 `devin acp` 在 ACP 模式下故意忽略本地 CLI 凭据。
- 容量：每账号 `maxConcurrent`（默认 4），`spawn` 选"turn 最少 + round-robin"的账号；`spawn_many` 上限 = Σ 各账号容量。
- 当前配置：`main`(cap 2，走 credentials.toml 登录态) + `acc1`–`acc5`(cap 4 各，走 `WINDSURF_API_KEY` session token) = **总容量 22**。

### 4.2 编排层（fork 第二特性）

- `create_project` 注册 git 仓库 → `create_tasks` 建任务（`dependsOn`/`priority`/`workspaceMode`）→ worktree 任务在 `<repo>/.agent-worktrees/<task>` + 分支 `agent/<task>` 上跑 → turn 结束自动 `git add -A` 兜底提交 + 跑 `buildCommand`/`testCommand` → 状态 `review`。
- `inspect_integration` → `approve_integration` → `integrate`（`git merge --no-ff` + 合并后检查 + worktree/分支清理）。冲突中止回 review 附冲突文件列表，不强解。
- **四态分离**：turn 结束 ≠ 任务完成 ≠ 审核通过 ≠ 已集成。agent 永不直接碰主分支。
- 重启恢复：`reconcileOnLoad` 把 running→pending 重排（`cancelRequested` 的落 cancelled）、integrating→review；dispatch 发现持久化 sessionId 时走 `ctl.resume` + 补发提示，agent 带完整上下文回来。

### 4.3 递归守卫（0.6.3 新增，重点）

**问题**：`devin acp` 子进程会加载用户级 `%APPDATA%\devin\mcp_config.json`，里面注册了本桥接 → 每个 subagent 会话内又启动一份桥接 → 可再 spawn → 无限递归（实测 ~139 node + ~168 acp 进程失控）。

**修复**：`controller.ts` 的 `accountLaunches()` 给每个 acp 子进程 env 注入 `DEVIN_SUBAGENTS_DEPTH=1`（导出常量 `NESTED_DEPTH_ENV`）；`index.ts` `main()` 开头检测到该变量 → 用**低层 `Server`**（不是 `McpServer`——后者零工具时不装 tools/list handler，会回 -32601）+ `capabilities:{tools:{}}` + `ListToolsRequestSchema` handler 返回 `{tools:[]}`，即"合法空 MCP server"。宿主连接正常、agent 看不到 `devin.*` 工具、递归在深度 1 截断。

## 5. 会话可见性

- `sessiondb.ts` 把托管会话在 `sessions.db` 里翻 `hidden=1` → `devin list`/`/resume`/agent `session/list` 过滤 `hidden=0`。
- **失控期间的教训**：并发嵌套桥接抢写 sessions.db，`markHidden` 追不上 → 84 条 `hidden=0` 残留（交接时可酌情 UPDATE 清理，见 `OPERATIONS.md` §7）。
- Devin Desktop 的会话列表按**登录账号**展示——subagent 跑在哪个账号，desktop 就显示哪个账号的 session。`acc1`–`acc5` 是独立 session token，与 desktop 登录账号隔离；`main` 共用 desktop 登录态。

## 6. 两个 devin CLI（重要区分）

| | 独立 CLI | Desktop 自带 |
|---|---|---|
| 路径 | `C:\Users\chenh\AppData\Local\devin\cli\bin\devin.exe`（PATH 上的 `devin`，v3000.15.14） | `C:\Users\chenh\AppData\Local\Programs\Devin\resources\app\extensions\windsurf\devin\bin\devin.exe` |
| 当前桥接用 | ❌ 配置里钉的是 desktop 版 | ✅ `command` 绝对路径指向它 |
| 登录态 | `devin auth status` = **Not logged in** | credentials.toml 有效（`main` 账号依赖它） |
| MCP 配置根 | **相同**：Windows 上都读 `%APPDATA%\devin\mcp_config.json` | 同左 |

上游默认 `command: "devin"`（走 PATH 独立 CLI）。是否切换是 `KNOWN-ISSUES.md` 的待决项——切了 `main` 账号要重新 `devin auth login`，且**不解决递归**（两个 binary 读同一个 mcp_config）。

## 7. 模块速查

| 文件 | 职责 | 改动注意 |
|---|---|---|
| `src/index.ts` | 工具注册 + 嵌套守卫 + stdin 生命周期 | `stdin 'end'` 的 exit 必须延迟 ~500ms（0.6.2 修复，见 OPERATIONS §6） |
| `src/controller.ts` | 账号池/会话/turn 队列/权限/容量 | `NESTED_DEPTH_ENV` 注入点在 `accountLaunches()`；dispatch 中取消竞态已修（复查 status + spawn 后补 stop） |
| `src/acp.ts` | JSON-RPC stdio 客户端 | `session/prompt` 无超时是有意的；child env = `{...process.env, ...opts.env}` |
| `src/orchestrator.ts` | 项目/任务状态机、postTurnCheck、integrate | auto-commit 文件清单写进 `checkResult`；cancelRequested 全路径已修 |
| `src/projectstore.ts` / `scheduler.ts` / `worktrees.ts` | 持久化 / 队列 / git worktree | 原子 JSON 写，风格同 registry |
| `src/sessiondb.ts` | hidden=1 | 失败静默降级（`broken`），绝不阻塞主流程 |
| `test/` | `bridge.test.mjs`（99）+ `orchestrator.test.mjs`（19）+ `fake-acp.mjs` + `tasks.test.mjs` | 共 **119** 个，全 fake 无真实凭据 |
