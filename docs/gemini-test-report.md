# Gemini Bridge 测试与验收报告

- **测试日期**：2026-12-09
- **代码分支**：`feature/gemini-bridge`（基于 `main` `9369126ab`，CoS `2.1.58`）
- **GemLatch 版本**：官方 Release `v0.5.2`（Commit `e04fbb2`，`gemlatch-v0.5.2-windows-x86_64.zip`，SHA-256 `fddf8cc223761f27d18463f615f2694c22d9111f74999892b3166283f938b409`）
- **主机环境**：Windows（Node.js `v22.17.0`，npm `11.4.2`，Git `2.45.1.windows.1`）

---

## 1. 实际执行的验证命令与结果总览

| 序号 | 验证项 | 执行命令 | 实测结果 |
| --- | --- | --- | --- |
| 1 | GemLatch v0.5.2 下载与 SHA-256 校验 | `gh release download v0.5.2 ...` + `Get-FileHash -Algorithm SHA256` | **PASS**（哈希完全一致，`gemlatch --version` = `0.5.2`） |
| 2 | 独立测试仓库初始 Bug 复现 | `node --test`（于 `d:\code\others\gemlatch-runtime\test-workspace`） | **PASS**（1 通过 / 2 失败，退出码 `1`，准确复现折扣计算 Bug） |
| 3 | 真实 GemLatch 本地 MCP 与任务总线烟雾测试（14 项） | `node scripts/verify-gemlatch-local.mjs` | **PASS**（14/14：健康检查、10 工具发现、`batch_read`、`code_search`、路径穿越拦截、修改前测试失败、`409` 并发冲突、`get_pending_task`、`safe_patch`、修改后 `node_test` 3/3 通过、`report_task_done` 服务端验收通过、`rollback_last` 原子回滚、`X-Forwarded-For` 返回 `403`） |
| 4 | 全仓 TypeScript 类型检查 | `npm run typecheck` | **PASS**（0 错误） |
| 5 | Electron 生产构建（Main + Preload + Renderer） | `npm run build` | **PASS**（全部 bundle 编译通过） |
| 6 | 原有 Core MCP 回归测试 | `npx vitest run test/mcp.test.ts` | **PASS**（247 通过，6 跳过，0 失败） |
| 7 | 图标字体、配置校验、插件刷新、渲染状态与 Gemini Bridge 全量测试 | `npx vitest run test/icon-font.test.ts test/config.test.ts test/gemini-bridge.test.ts test/plugin-refresh-dom.test.ts test/renderer-state.part2.test.ts` | **PASS**（5 文件 **292/292 通过**，0 失败，0 未捕获错误） |

---

## 2. 任务书测试清单覆盖矩阵

| 测试类别 | 覆盖情况与证据 |
| --- | --- |
| 原有 MCP 工具回归测试 | **已通过**（`test/mcp.test.ts` 247 项 + `test/plugin-refresh-dom.test.ts` 85 项 + `test/config.test.ts` 116 项 + `test/renderer-state.part2.test.ts` 79 项 + `test/icon-font.test.ts` 4 项） |
| Gemini Bridge 禁用状态测试 | **已通过**（`test/gemini-bridge.test.ts`：关闭时隐藏全部 6 个 `gemini_*` 工具；`buildGeminiCoreServer` 永不暴露防递归） |
| 服务连接与断开测试 | **已通过**（`test/gemini-bridge.test.ts` 真实拉起 `gemlatch.exe` v0.5.2 验证 `/health`、版本/能力与停止后不可达状态） |
| 只读代码分析测试 | **已通过**（`test/gemini-bridge.test.ts` Mode C：独立只读 worktree 隔离、瞬态失败有限重试、意外写文件触发 `readonly_violation` 且主工作区 0 污染） |
| 代码修改与测试执行测试 | **已通过**（`scripts/verify-gemlatch-local.mjs` 真实 GemLatch 改码跑测回滚 + `test/gemini-bridge.test.ts` Mode A 隔离 worktree 真实修复与 `node --test` exit=0 验收） |
| 独立代码审查测试 | **已通过**（`test/gemini-bridge.test.ts` Mode B `gemini_review`：解析 `BLOCKER`/`WARNING`/`CHANGES_REQUESTED` 且工作区 0 变更） |
| 自动验收失败测试 | **已通过**（`test/gemini-bridge.test.ts`：模型自称 `completed` 但本地真实 `node --test` 失败时，强制判 `failed` / `verification_failed`） |
| 超时与取消测试 | **已通过**（`test/gemini-bridge.test.ts`：退出码 `5` 映射 `timeout`；队列取消 `queue_cancelled: true` vs 运行中取消 `delegate_process_stopped: true` & `remote_web_generation_stopped: false`） |
| 网络断开测试 | **已通过**（`test/gemini-bridge.test.ts`：只读任务瞬态断网有限重试；写任务遇到断网/结果不明时仅执行 1 次 `attempts === 1`，绝不自动重提） |
| Chrome 关闭测试 | **已通过**（`test/gemini-bridge.test.ts`：CDP 断开退出码 `12` 正确报告 `interrupted`） |
| GemLatch 异常退出测试 | **已通过**（`test/gemini-bridge.test.ts`：进程意外退出事件触发活跃任务标记 `interrupted` 并释放写锁） |
| 非授权工作区拒绝测试 | **已通过**（`test/gemini-bridge.test.ts`：越界目录、远程 SSH 目录、Windows NTFS Junction/符号链接逃逸、敏感文件全部拒绝） |
| 并发写入冲突测试 | **已通过**（`test/gemini-bridge.test.ts`：任务级写入锁拦截双写 + 单并发 FIFO 队列 + `scripts/verify-gemlatch-local.mjs` 实测 GemLatch `409 Conflict`） |
| 日志敏感信息脱敏测试 | **已通过**（`test/gemini-bridge.test.ts`：验证 OpenAI Key、JWT、Cookie、`__Secure-1PSID`、`SAPISID`、`/mcp/<key>`、环境变量密码在日志、摘要与落盘 `report.json` 中全部脱敏） |
| 服务重启后的任务状态测试 | **已通过**（`test/gemini-bridge.test.ts`：重建 `GeminiTaskManager` 从 `tasks.json` 恢复历史任务，未终结任务自动标记 `interrupted`） |
| 双电脑连接回归测试 | **已通过**（配置隔离验证：默认 `geminiBridge.enabled = false`，`setupProfiles` / `connectorSuffix` 与既有 `config.test.ts` 116 项零回归，硬拒绝远程 SSH 工作区） |

---

## 3. 待用户手动完成的前置认证与最终在线回归

以下两项涉及 Google 账号认证与浏览器手动配置，遵循安全红线未由自动化代办：

1. **公网 HTTPS 隧道与 Gemini Developer Mode 绑定**：在 4070 本机启动 `ngrok http 127.0.0.1:3006`（或 `cloudflared tunnel --url http://127.0.0.1:3006`），由您本人手动将 `https://<domain>/mcp/<key>` 注册到英文界面的 Gemini Web Developer Mode（`Streamable HTTP`），确认发现 10 个工具。
2. **专用调试 Chrome 登录**：以独立 `--user-data-dir` 启动调试 Chrome（当前 `9222` 端口的 Chrome 实例未暴露标准 `/json/list` 调试接口，返回 `HTTP 404`；可重启专用 profile 或改用 `9223` 端口），手动登录您的 Google AI Pro 账号并打开 `https://gemini.google.com/app`。

完成上述手动绑定后，可在 CoS **Settings → General → Gemini Bridge** 点击 **Test connection**（确认 `gemlatch doctor` 全项 `PASS`），并在独立测试工作区 `d:\code\others\gemlatch-runtime\test-workspace` 执行一次真实的线上 Gemini 委派修复 `src/calculator.js` 闭环回归，即完成全部在线真机验收。
