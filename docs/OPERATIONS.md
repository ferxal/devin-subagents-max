# 交接文档 · 运维手册

## 1. 开发循环

```bash
npm install          # 依赖：@modelcontextprotocol/sdk、zod；dev: typescript
npm run build        # tsc → dist/（测试 import dist，改 src 必须先 build）
npm test             # node --test "test/*.test.mjs"，119 个用例，全 fake-agent
npm run smoke|e2e    # 需要真实 devin 凭据，一般不跑
```

**Windows 坑（详见 AGENTS.md）**：
- `t.after` 按注册顺序执行——删临时目录的 hook 必须注册在 `ctl.close()` **之后**，否则 EPERM。
- 不要 `node --test --test-force-exit --test-name-pattern=...`，会产生假失败；整文件跑。
- 仓库根可能有游离 `nul` 文件（Windows 重定向产物），可删。
- `Get-CimInstance Win32_Process` 全量枚举在高负载下会卡——清理进程脚本要限量/加超时，别在失控现场跑。

## 2. 发布 npm

包名 `ferx-devin-subagents`，`files` 只含 `dist/`、`skills/`、README×2、LICENSE、config example（不含 `.mcp.json`/测试/状态文件）。

```bash
npm version patch    # 或手动改 package.json
npm run build
npm publish --registry=https://registry.npmjs.org   # 需要 OTP（2FA）
```

- npm login 凭证在 `~/.npmrc`；registry 需要代理 `HTTPS_PROXY=http://127.0.0.1:7890`（npmjs.org 直连不通）。
- **新包首次 publish 走 staged publishing**，registry 上可能显示 `0.0.0-stage` 占位，数小时~24h 转正。
- 发新版后记得同步全局安装：`npm install -g .`（在仓库目录）。

## 3. 宿主配置（谁在哪用这座桥）

| 宿主 | 配置文件 | 当前内容 |
|---|---|---|
| Devin Desktop | `%APPDATA%\devin\mcp_config.json`（user scope，**所有** devin 会话生效） | `node D:/Dev/Runtimes/nvm4w/nodejs/node_modules/ferx-devin-subagents/dist/index.js --config E:/Projects/FORK/devin-subagents-max/devin-subagents.config.json` |
| Codex CLI | `~/.codex/config.toml` | 同上（`codex mcp list` 可查） |
| 仓库内 devin 会话 | `.mcp.json`（project scope，cwd 向上查找） | `node ./dist/index.js`（源码版，无 --config） |

**关键认知**：user scope 的 `mcp_config.json` 对**每一个** `devin` 会话生效——包括桥接自己 spawn 的 `devin acp` 子代理。这就是 0.6.3 递归守卫存在的原因；**不要**在 `mcp_config.json` 里做"按需启用"的花样。

Windows 上 `npx`/`cmd /c npx` 作为 MCP command 在 GUI 宿主下不稳定（PATH/env 差异）——**一律用 `node` + 绝对路径**。`nvm4w` 的 `nodejs` 目录是活动版本软链，Node 升级路径不变。

## 4. 桥接配置

`devin-subagents.config.json`（仓库根，`--config` 指定）：

- `command`：目前钉死 desktop 自带 `devin.exe` 绝对路径（上游默认 `"devin"` = PATH 独立 CLI，见 KNOWN-ISSUES 待决项）。
- `accounts`：6 账号池（见 HANDOVER §4.1）。**注意：文件里有明文 session token，别外泄/别进公开仓库历史**（当前仓库可见性自负）。
- `statePath: ".devin-subagents.json"` → 实际两个状态文件：`.devin-subagents.json`（会话注册表）+ `.devin-subagents.json.projects.json`（编排层）。都在仓库根，已 gitignore。
- `permission: "auto"`、`model: "swe-2-flash-medium"`、`turnIdleTimeoutMs: 300000`。

## 5. 日常验证

```bash
# MCP 握手（从任意目录，验证全局安装版）
node -e "spawn node <global>/dist/index.js, send initialize+tools/list"
# 期望: serverInfo.version=0.6.3, tools=29 个

# 嵌套守卫自检
DEVIN_SUBAGENTS_DEPTH=1 node dist/index.js
# 期望 stderr: "nested instance detected — serving empty toolset"
#          tools/list -> {"tools":[]}

# 宿主侧
codex mcp list          # codex 视角
devin mcp list          # 独立 CLI 视角（注意它读的是同一份 mcp_config.json）
```

## 6. 已踩过的坑（勿重犯）

1. **stdin 半关闭竞态**（0.6.2 修复）：宿主探测用短连接写 `server/discover` 后立刻关 stdin——`process.stdin.on("end")` 里同步 `exit(0)` 会丢在途响应。现为延迟 500ms（unref）。改这块代码保持这个模式。
2. **MCP tools/list 空列表**：`McpServer` 零工具时不装 handler → -32601。空工具集必须用低层 `Server` + 手动 `setRequestHandler(ListToolsRequestSchema)`（见 index.ts 嵌套守卫）。
3. **dispatch 取消竞态**（c015022 修复）：`ProjectStore.getTask` 返回共享引用，dispatch 的 `await worktrees.create()` 窗口内 cancel 会被覆盖回 running。现每个 await 后复查 `status==="queued"`。
4. **postTurnCheck 取消丢失**：turn 结束后异步跑 build/test 的窗口内 cancel → 必须落 `cancelled` 而非 `review`。
5. **重启复活已取消任务**：`reconcileOnLoad` 必须检查持久化的 `cancelRequested`。

## 7. 失控进程清理（ incident 复盘用 ）

**症状**：`devin desktop`/`codex` 调 `spawn_many` 后 node.exe（ferx-devin）暴涨至 ~139、`devin.exe acp` ~168，机器卡死。

**判定树**（Windows，`Get-CimInstance Win32_Process`）：

```
bridge = node.exe 且 CommandLine 含 ferx-devin-subagents
runaway bridge ⇔ parent 是 devin acp 且 grandparent 也是 bridge
              （或 parent 已死 = 孤儿）
legit bridge   ⇔ parent 是 codex.exe / Devin.exe（可经一层 acp）
runaway acp    ⇔ devin acp 且 parent 是 runaway bridge
```

注意 Devin Desktop 的 agent 会话本身就是 `devin.exe acp`——它 spawn 的桥接 parent 也是 acp，**不能**简单按"parent 是 acp"判嵌套，要看 grandparent。合法桥接的 acp 子进程是真实 subagent 会话，**不要杀**（有进行中的 turn）；只杀 runaway 桥及其 acp 子进程。0.6.3 起新桥接自带守卫，重启宿主后不再产生 runaway。

**sessions.db 残留清理**（可选）：失控期 `hidden=0` 残留 ~84 条。sqlite3 或 node:sqlite 执行：
`UPDATE sessions SET hidden=1 WHERE hidden=0 AND id IN (<失控期 session ids>)`——先人工确认哪些是失控会话再动，别把用户正常会话藏了。

## 8. 常用排查

| 症状 | 查 |
|---|---|
| 宿主报 "connection closed: initialize" | stdin 竞态回归？查 index.ts shutdown；确认跑的是 ≥0.6.2 |
| 子代理里又出现 devin.* 工具/进程暴涨 | 跑的桥接 <0.6.3（宿主还挂着旧进程，重启宿主） |
| spawn 报账号错/无凭据 | `credentials.ts` 解析链；acc* 走 env token，main 走 credentials.toml |
| 编排任务卡住 | `get_scheduler_status` + `list_tasks` + `<statePath>.projects.json` |
| 会话不见了 | sessions.db `hidden` 标志；`.devin-subagents.json` 注册表 |
