# Chat On Steroids × GemLatch 集成架构调查报告（P0）

- **调查日期**：2026-12-09
- **主仓库**：`d:\code\others\chat-on-steroids`（分支 `feature/gemini-bridge`，基于 `main` `9369126ab`，版本 `2.1.58`，协议 `MIT`）
- **上游参考**：`d:\code\others\gemlatch`（`https://github.com/DicSeek/gemlatch`，Tag `v0.5.2` / Commit `e04fbb2`，协议 `GPL-3.0-only`）

---

## 1. 本地 Chat On Steroids 仓库现状

### 1.1 Git 与版本状态

- **远端仓库**：
  - `origin`: `https://github.com/icenturyw/chat-on-steroids.git`
  - `upstream`: `https://github.com/totec448-spec/chat-on-steroids.git`
- **工作区既有改动（已完整保留，未执行任何重置/清理）**：
  - 已修改跟踪文件（11 个）：`.github/pull_request_template.md`、`.gitignore`、`AGENTS.md`、`CONTRIBUTING.md`、`scripts/dev-windows.bat`、`scripts/pr-check.mjs`、`scripts/prepare-packaging-native.mjs`、`scripts/smoke-packaged-runtime.mjs`、`src/main/codex/unified-exec.ts`、`test/mcp.test.ts`、`test/pr-check.test.ts`。
  - 未跟踪文件与目录：`docs/architecture/`、`.local/`、若干测试/精灵截图文件等。
  - **策略**：本次开发新建独立分支 `feature/gemini-bridge`，提交时仅精确暂存本次 Gemini Bridge 相关改动，不覆盖或混入上述既有工作区修改。

### 1.2 仓库中已有的 Gemini 能力及其与本次目标的关系

本地 `main` 分支最近合入了 `7a2e67597` / `a23dcecde` / `9369126ab`（`codex/gemini-web-mcp`），该实现用于**正向接入**：
- 当入站 MCP 客户端被识别为 Google（`inboundReportedMcpClient() === 'google'`）时，`src/main/mcp/server.ts` 将 Core 请求路由至 `buildGeminiCoreServer(ctx)`（`src/main/mcp/tools.ts`）。
- 它向 Gemini 网页端暴露 6 个本地工具（`read`、`view_image`、`find`、`apply_patch`、`exec_command`、`write_stdin`），使人可以在 Gemini 网页端直接操作本机文件与终端。

**本次任务书目标（反向编排与双模型协同）与其互补而非冲突**：
- 主工作台仍为 Chat On Steroids（ChatGPT 作为主智能体/规划与审查方）。
- 通过新增独立的 **Gemini Bridge**，在 CoS 中连接独立运行的 **GemLatch** 进程，向 ChatGPT（CoS Core Surface）提供统一的 `gemini_*` MCP 工具，实现由 GPT 委派 Gemini 执行开发任务、只读代码分析、独立代码审查和双模型并行协作。
- **防递归红线**：`buildGeminiCoreServer`（面向 Gemini 网页端直连）**严禁**暴露 `gemini_*` 工具，避免递归调用。

### 1.3 CoS 核心子系统审查结论

| 子系统 | 关键实现位置 | 架构约束与集成落点 |
| --- | --- | --- |
| **MCP Surface 与注册机制** | `src/main/mcp/surfaces.ts`、`tools.ts`、`tools-core.ts`、`tools-desktop.ts`、`tools-plugins.ts`、`server.ts`、`kernel.ts` | 三大独立 Surface：`core`、`desktop`、`plugins`。`tools.ts` 会校验所有注册工具名必须已在 `SURFACES[surface].tools` 中声明；`buildServer` 为每次连接构造独立 `McpServer`，handler 执行时实时重新读取配置与权限（`liveContext()`）。新增 `gemini_*` 工具应挂在 `core` Surface，并由 `config.geminiBridge.enabled` 控制条件注册（默认关闭，对现有 Core 零影响）。 |
| **配置与凭据存储** | `src/main/config.ts`、`src/main/secrets.ts`、`src/shared/types.ts` | 非敏感配置存于 `<userData>/config.json`，每次读写均经 `zod` 强校验；敏感凭据存于加密的 `secrets.bin`（主进程独享，不落盘到普通配置和报告）。新增 `geminiBridge` 配置块放入 `Config`（默认 `enabled: false`），并在 `config.ts` 增加完整 `zod` 校验与默认值迁移，绝不覆盖现有用户配置。 |
| **多电脑 / Profile 管理** | `src/main/setup-profiles.ts`、`src/shared/connector-names.ts`、`config.ts` (`connectorSuffix`, `setupProfiles`) | 每台电脑（如 4070 与 Lenovo）拥有独立本地 `config.json`、`roots`、`connectorSuffix` 和多组 `setupProfiles`（独立 `tunnelId` / `desktopTunnelId` / `pluginsTunnelId`）。P6 第一版仅在 4070 本机启用 Gemini Bridge 并绑定本机已授权工作区，Lenovo 保持默认关闭与原有 CoS 能力不受影响。 |
| **路径沙箱与安全校验** | `src/main/sandbox.ts`、`src/main/rawfs.ts`、`src/shared/command-allowlist.ts` | `sandbox.ts` 通过 `rawRealpathNative` / `fs.realpath` 校验 NTFS Junction、符号链接及 `..` 目录穿越，阻断 Windows 保留设备名、ADS (`:`) 与越界路径。Gemini Bridge 必须复用 CoS 的 `roots` 白名单与 `sandbox.ts` 路径规范化规则作为前置门禁，绝不绕过或降低既有安全策略。 |
| **Worker / Goal / Loop** | `src/main/agents.ts`、`src/main/worktrees/`、`src/main/goal.ts`、`src/main/session/` | Worker 基于 ChatGPT 浏览器标签页，使用独立 Git worktree 隔离并行写入；Goal/Loop 由 `goal.ts` 与 outbox 驱动。Gemini Bridge 作为独立模块与任务管理器运行，不侵入 `agents.ts` / `goal.ts` 的状态机，并可复用 Git worktree 隔离机制防止 GPT 与 Gemini 同时写入同一工作区。 |
| **日志与脱敏系统** | `src/main/logger.ts`、`src/main/redaction.ts` | `logger.ts` 维护 500 条内存环形缓冲与 4 MiB 轮转文件；`redaction.ts` 提供 `redactCredentialText` 与 `redactSecretText`（覆盖 `sk-*`、JWT、Bearer、URL 密码、私钥、`/mcp/<surface>/<secret>` 等）。需补充对 GemLatch `/mcp/<43-char-key>`、Cookie 与环境变量密钥的脱敏覆盖，确保 Gemini Bridge 日志与报告零泄密。 |
| **IPC 与桌面界面** | `src/main/ipc.ts`、`src/preload/index.ts`、`src/renderer/main.ts`、`src/renderer/locales/*.json` | Renderer 仅能通过 `preload/index.ts` 白名单调用受校验的 IPC，无直接 Node/FS 权限；图标统一使用 Phosphor 字体。 |

---

## 2. GemLatch（v0.5.2）源码与能力审计

### 2.1 基本信息与许可隔离

- **实现语言与架构**：纯 Rust 单二进制（`rmcp 3.12.0` + `axum 0.8.9` + `tokio 1.54` + `tokio-tungstenite` + `ignore` + `similar`），Cargo Edition 2024（源码编译需 `Rust 1.96+`）。
- **许可证**：`GPL-3.0-only`（自 `44c0e3e` 由 MIT 变更）。
- **合规隔离边界**：Chat On Steroids（MIT）**绝不复制、链接或内嵌**任何 GemLatch Rust/JS 源码；仅通过独立部署的官方发布二进制进程，经由其公开的本机回环 HTTP API 与 CLI 子命令进行进程间通信（IPC/HTTP/Subprocess）。
- **官方 Windows 预编译包**：GitHub Release `v0.5.2`（2026-12-09）提供 `gemlatch-v0.5.2-windows-x86_64.zip`（6,204,901 字节）及 `SHA256SUMS.txt`。

### 2.2 真实接口与 Transport 审查（以源码为准）

GemLatch 实际存在**两套不同用途的接口**，必须严格区分：

#### A. 面向 Gemini Web 云端的 MCP Transport（`src/main/server.rs`）
- **协议**：官方 Streamable HTTP MCP（`2025-11-25` / `2025-03-26`，无状态 JSON 响应模式），端点 `POST /mcp/{secret_key}`（43 位 URL-safe Base64 256-bit 密钥，恒定时间比对，请求体上限 `16 MiB`）。
- **Origin 限制**：强制校验 Origin，仅允许 `https://gemini.google.com:443`、`http://127.0.0.1:{port}`、`http://localhost:{port}`。
- **公网要求**：Google Gemini Developer Mode（Custom Connected Apps）不支持 `localhost` 与旧式 SSE，必须通过公网 HTTPS 隧道（`ngrok` 或 `cloudflared`）映射本地 `127.0.0.1:<port>`。
- **暴露给 Gemini Web 的工具（8 默认 + 4 可选）**：
  - 只读（`readOnlyHint: true`，Gemini Web 零弹窗）：`workspace_snapshot`、`code_outline`、`code_search`、`batch_read`、`git_diff`；开启 `--enable-delegate` 后增加 `get_pending_task`；开启 `--enable-read-image` 后增加 `read_image`。
  - 变更/执行（`destructiveHint: true`，触发 Gemini Web 原生 Allow/Deny 确认卡）：`safe_patch`、`scoped_exec`、`rollback_last`；开启 `--enable-shell-exec` 后增加 `shell_exec`。
  - 汇报（`idempotentHint: true`）：开启 `--enable-delegate` 后增加 `report_task_done`。

#### B. 面向本机宿主（CoS）的控制面与委派接口（`src/main/server.rs` + `src/main/cli.rs`）
GemLatch **不是**通过 MCP 接收宿主派单的，而是提供以下两类公开本机接口：

1. **本机回环 HTTP 控制 API**（默认 `127.0.0.1:3006`，由 `local_only` 中间件强制校验：拒绝非回环 IP、拒绝任何 `X-Forwarded-*` / `CF-Connecting-IP` / `Origin` 等代理或跨站头）：
   - `GET /health`：返回 `status`、`version`、`tools`、`shell_exec`、`delegate`、`read_image`、`extra_read_roots_count`、`root`、`fs_mode`、`unrestricted_fs`、`active_task_id`、`in_flight_calls`。
   - `GET /local/workspace` / `POST /local/workspace`：查询或热切换 `--root`（有活跃任务或飞行中 MCP 调用时返回 `409 Conflict`；安全模式下目标目录含 `allowlist.toml` 或 `secret.key` 返回 `400`）。
   - `POST /abort`：中止网关所有飞行中的 MCP 工具调用，返回 `{"cancelled": N}`。
   - `GET /local/tasks` / `POST /local/tasks`：查看当前/最新任务或提交任务（需 `--enable-delegate`，否则 `403`；已有活跃任务时返回 `409 Conflict`）。
   - `GET /local/tasks/{id}` & `GET /local/tasks/{id}/wait?timeout_ms=&after_seq=`：查询任务详情、MCP 心跳（`in_flight_calls`、`total_calls_for_task`、`last_tool_name`、`recent_tools`）与长轮询等待状态变更。
   - `POST /local/tasks/{id}/cancel`（请求体可选 `{"abort_inflight": true}`）：取消任务并可选中止飞行中工具调用。
   - `POST /local/tasks/{id}/finalize`：显式终结任务状态。

2. **CLI 闭环编排子命令**（`gemlatch.exe`）：
   - `gemlatch delegate`：完整执行“健康检查 → 可选热切工作区 → `POST /local/tasks` → 通过本机回环 Chrome CDP (`127.0.0.1:9222`) 定位/复用 Gemini 标签页并输入 `@<mention>` 唤醒任务 → 监控生成/审批卡/登录态/MCP 心跳 → 等待 `report_task_done` → 执行服务端 `--acceptance` 验收命令与自动返工 → 可选开启第二独立会话执行 `--cross-review` → 落盘完整报告至 `.mcp-trash/reports/<task_id>.json` 并在 stdout 输出 `<= 3 KiB` JSON 报告”，以精确退出码返回：
     - `0` (`completed`)、`1` (`local_error`)、`2` (`failed`)、`3` (`needs_input`)、`4` (`needs_human`：登录/CAPTCHA/Allow 卡片)、`5` (`timed_out`)、`6` (`cancelled`)、`7` (`completed_unreported`)、`10` (`gateway_unreachable`)、`11` (`workspace_conflict`)、`12` (`cdp_unavailable`)、`13` (`gate_mismatch`)、`14` (`review_rejected`)。
   - `gemlatch doctor --port <p> --cdp-port <c> --format json`（支持 `--skip-cdp`）：全链路诊断网关、隧道、delegate 模式、Chrome CDP、Gemini 标签页、账号语言（必须 English US）、登录态与输入框状态。
   - `gemlatch task probe-cdp` / `status` / `cancel`、`gemlatch workspace get` / `set`、`gemlatch delegate-batch`。

### 2.3 关键能力与真实限制核实矩阵

| 能力项 | GemLatch v0.5.2 真实支持情况 | CoS Gemini Bridge 适配与补偿设计 |
| --- | --- | --- |
| **Windows 支持** | 原生支持（官方 `x86_64` 二进制、Windows Job Object 进程树清理、PowerShell 脚本与 Chrome 136+ CDP 启动脚本）。 | 直接调用独立部署的 `gemlatch.exe`，所有路径规范化兼容 Windows 大小写、UNC/Verbatim 前缀、NTFS Junction。 |
| **任务并发** | **仅支持单活跃任务**（`src/task_bus.rs` 强约束，重叠提交返回 `409 Conflict`，且共用单一 Chrome CDP 会话）。 | CoS `GeminiTaskManager` 将并发数硬上限钳位为 `1`，维护持久化 FIFO 任务队列与任务级工作区写入锁，顺序调度执行。 |
| **只读模式权限限制** | **关键缺口**：`TaskTemplate::Recon` / `Review` 仅在 `get_pending_task` 提示词中声明只读，**`src/tools/patch.rs` 与 `scoped_exec` 服务端处理器并未按任务模板硬拒绝写入**（实际靠 Gemini Web 对 `destructiveHint: true` 弹出 Allow/Deny 卡片 + GemLatch 遇卡片即退出码 `4` 阻断）。 | CoS `GeminiPermissionGuard` 补齐多层硬隔离：① 启动 GemLatch 默认禁止 `--enable-shell-exec` 与 `--unrestricted-fs`；② 生成并管理**纯只读 `allowlist.toml`**（仅允许只读预设，不含写命令）；③ 对 `readonly` / `gemini_review` 任务，在 Git 仓库优先使用**独立只读隔离工作树（或无写入权限副本）**并执行任务前后文件树/Git diff 零变更强校验，任何越权写企图直接判违规失败并绝不污染主工作区。 |
| **任务取消** | `POST /local/tasks/{id}/cancel`（`abort_inflight: true`）可立即标记任务取消并终止网关侧飞行中工具调用；可终止 `gemlatch delegate` 子进程。**但不保证点击停止 Gemini Web 远端正在进行的纯文本生成**。 | `gemini_cancel` 明确区分并返回：`gateway_cancelled`、`aborted_inflight`、`delegate_process_stopped`、`remote_web_generation_stopped: false`（以及“是否仅取消等待与本地执行，远端网页回答可能仍在收尾”的明确提示）。 |
| **任务超时** | `gemlatch delegate --timeout-sec` 支持总超时（退出码 `5`）；单工具 `scoped_exec` 硬上限 `18s`，`acceptance` 可配超时。 | CoS 双层超时看门狗：传递 `--timeout-sec` 给 GemLatch，同时在 CoS 侧设置宽限超时与取消清理，防止子进程僵死。 |
| **自动验收** | 原生支持 `--acceptance` / `--acceptance-cwd` / `--acceptance-timeout-sec` / `--max-acceptance-retries`（在 `report_task_done` 时由网关执行真实命令）。 | CoS 对 `test_commands` 先经 `GeminiPermissionGuard`（沿用/叠加命令策略与高风险命令拦截）校验；同时在 CoS 本地做**独立二次真实校验**（采集真实 `git diff`、本地运行经授权测试命令并检查退出码），绝不单凭模型声称通过而判验收成功。 |
| **自动交叉审查** | 原生支持 `--cross-review` / `--review-model` / `--fail-on-review-blocker`（独立第二只读会话审查 `git diff`）。 | `gemini_review` 使用 `--template review` 在独立只读会话审查 Git diff / 指定文件；写任务开启自动审查时可启用 `--cross-review` 或由 CoS 触发独立审查任务。 |
| **故障检测** | Chrome 关闭/CDP 断开返回退出码 `12`；登录失效/CAPTCHA/Allow 卡片返回退出码 `4`；网关不可达返回 `10`；进程异常退出可由子进程退出码捕获。 | CoS 结合 `/health` 探活、子进程状态事件与退出码映射为统一任务状态（`failed` / `timeout` / `cancelled` / `interrupted`）并记录完整诊断信息。 |

---

## 3. 本机运行环境实测（4070 Windows 主机）

- **Node.js / npm**：`v22.17.0` / `11.4.2`
- **Git / GitHub CLI**：`git 2.45.1.windows.1` / `gh` 已安装
- **Rust 工具链**：本机未安装 `cargo`/`rustc`，因此 P1 采用**官方 GitHub Release `v0.5.2` Windows 预编译包 + `SHA256SUMS.txt` 校验**（无需在本机安装额外编译器）。
- **公网 HTTPS 隧道工具**：`ngrok`（`C:\Users\16496\AppData\Local\Microsoft\WindowsApps\ngrok.exe`）与 `cloudflared`（`C:\Program Files (x86)\cloudflared\cloudflared.exe`）均已安装。
- **Chrome 与端口**：
  - `C:\Program Files\Google\Chrome\Application\chrome.exe` 已安装；
  - `127.0.0.1:9222` 当前已有 Chrome 进程（PID `26568`）监听，可直接用于 CDP 连通性检测；
  - `127.0.0.1:3006` 空闲，可作为 GemLatch 默认回环端口（同时支持在配置中自定义端口避免任何冲突）。

---

## 4. 最终适配架构方案（P1–P6 路线图）

1. **进程与协议隔离**：
   - GemLatch 独立部署在外部目录（例如 `d:\code\others\gemlatch-runtime\`，与 CoS 源码目录和正式业务仓库隔离），使用独立配置文件、独立密钥与独立日志目录。
   - CoS 在 `src/main/gemini/` 中实现纯 TypeScript 的独立 Bridge 子系统（MIT 许可，不拷贝任何 GemLatch 源码）：
     - `config.ts` / `shared/gemini-bridge.ts`：配置结构、默认值与 `zod` 校验（默认关闭）。
     - `permission-guard.ts`：工作区白名单（复用 CoS `roots` + `sandbox.ts` realpath/Junction 逃逸检查）、敏感文件阻断、只读硬隔离策略、Shell/测试命令校验、高风险命令确认闸门、任务级写入锁。
     - `client.ts`：`GeminiBridgeClient`，负责 GemLatch 进程启停/重启/探活、本机回环 HTTP API（`/health`、`/local/workspace`、`/local/tasks/*`、`/abort`）与 `gemlatch delegate` / `doctor` 子进程调用（严格校验仅限回环地址）。
     - `result-parser.ts`：解析与规范化 GemLatch 紧凑 JSON 报告、完整报告、`git diff` 与本地验收测试结果，执行密钥/凭据/Cookie 脱敏，将完整输出与日志写入 `<userData>/gemini-bridge/reports/<task_id>/` 并仅向 ChatGPT 返回精简结构化摘要。
     - `task-manager.ts`：统一 8 态任务生命周期（`queued` / `running` / `verifying` / `completed` / `failed` / `cancelled` / `timeout` / `interrupted`）、持久化任务元数据（`<userData>/gemini-bridge/tasks.json`）、幂等防重复提交、FIFO 单并发队列、只读/网络错误有限重试（写任务结果不明时严禁自动重提）、超时与中断恢复。
     - `tools.ts`：在 CoS Core Surface 条件注册 6 个工具：`gemini_status`、`gemini_delegate`、`gemini_task_status`、`gemini_task_result`、`gemini_cancel`、`gemini_review`（仅 `geminiBridge.enabled === true` 且非 Gemini 直连客户端时注册）。
2. **双模型协作（P4）**：
   - 支持模式 A（GPT 主导 + Gemini 执行 + 本地真实差异/测试验收）、模式 B（GPT 开发 + `gemini_review` 独立只读审查）、模式 C（双模型并行只读分析）、模式 D（Gemini 独立子任务）；
   - 当 GPT 与 Gemini 需要同时修改同一仓库时，强制使用独立 Git worktree 隔离，任务级写入锁禁止双写同一工作区。
3. **桌面集成与双电脑（P5–P6）**：
   - 遵循 CoS 现有 Settings/IPC/Preload 风格增加 Gemini Bridge 配置、状态面板与操作按钮；
   - 保持 4070（主部署节点）与 Lenovo（默认关闭、无跨机未授权读写）独立配置。
