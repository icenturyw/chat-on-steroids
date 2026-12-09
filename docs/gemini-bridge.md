# Chat On Steroids — Gemini Bridge（GemLatch 集成）使用与运维手册

## 1. 架构概览与许可隔离

Gemini Bridge 允许 **Chat On Steroids（主工作台 / ChatGPT 主智能体）** 通过独立部署、独立进程运行的 **GemLatch（v0.5.2，GPL-3.0-only）** 调用 Gemini 网页端执行只读分析、代码开发、单元测试编写和独立代码审查。

- **零源码复制**：Chat On Steroids（MIT）不包含任何 GemLatch 源码，仅通过本机回环 HTTP（`127.0.0.1` / `localhost`）和公开 CLI 子命令（`gemlatch delegate` / `gemlatch doctor`）与外部 `gemlatch.exe` 进程通信。
- **默认关闭、独立可关**：`config.geminiBridge.enabled` 默认为 `false`；关闭时不暴露任何 `gemini_*` MCP 工具，对现有 Core、Desktop、Worker、Goal、Loop、上下文恢复与多电脑配置零影响。
- **防递归边界**：CoS 面向 Gemini 网页端直连的 `buildGeminiCoreServer` 绝不暴露 `gemini_*` 工具。

### 模块组成

| 模块 | 路径 | 职责 |
| --- | --- | --- |
| 共享协议与配置 | `src/shared/gemini-bridge.ts`、`src/main/config.ts` | 8 态任务模型、配置默认值、回环地址约束与上游单并发钳位（`maxConcurrentTasks = 1`）。 |
| 安全与权限守卫 | `src/main/gemini/permission-guard.ts` | 复用 CoS `roots` 白名单、realpath/NTFS Junction/符号链接逃逸拦截、敏感文件屏蔽、只读策略校验、高风险命令人工授权门、任务级写入锁。 |
| Worktree 与本地验收 | `src/main/gemini/worktree.ts` | 独立 Git worktree 隔离、真实 `git diff` 采集、剥离敏感环境变量的本地真实测试执行。 |
| GemLatch 客户端 | `src/main/gemini/client.ts` | 托管进程启停与异常退出监控、回环 HTTP API、CLI `delegate` / `doctor` 封装、脱敏日志写入。 |
| 结果解析与报告 | `src/main/gemini/result-parser.ts` | 退出码映射、审查结论解析、脱敏并落盘完整 `report.json` / `report.md`、生成紧凑上下文摘要。 |
| 生命周期与队列 | `src/main/gemini/task-manager.ts` | 唯一任务 ID、持久化 `tasks.json`、防重复提交、FIFO 单并发队列、只读瞬态重试（写任务严禁自动重提）、重启中断恢复、诚实取消。 |
| MCP 工具与桌面 UI | `src/main/gemini/tools.ts`、`src/main/gemini-ipc.ts`、`src/renderer/gemini-bridge.ts` | 在 Core Surface 条件注册 6 个工具；在 Settings → General 提供统一设置、状态监控、服务启停、连接诊断、任务取消与日志/报告查看。 |

---

## 2. CoS MCP 工具契约（6 个工具）

启用 `geminiBridge.enabled = true` 后，ChatGPT Core Surface 自动暴露以下工具：

1. **`gemini_status`**：查询本机 GemLatch 服务状态、版本、当前工作区、活跃任务与排队数、能力矩阵；传入 `run_doctor: true` 时执行真实 `gemlatch doctor` 探活并返回 Gemini 网页连接状态（未探测或无法可靠判断时返回 `null`）。
2. **`gemini_delegate`**：向 Gemini 委派任务。
   - 参数：`task`、`workspace`（默认配置的授权工作区）、`mode`（默认 `readonly`，可选 `write`）、`collaboration_mode`、`acceptance_criteria`、`test_commands`、`timeout_seconds`（30–3600）、`context_files`、`auto_review`、`use_worktree`、`approved_high_risk`、`idempotency_key`。
   - 返回：`task_id`、状态、模式与是否命中幂等去重。
3. **`gemini_task_status`**：按 `task_id` 查询当前状态（`queued` / `running` / `verifying` / `completed` / `failed` / `cancelled` / `timeout` / `interrupted`）、阶段、耗时、重试次数与错误。
4. **`gemini_task_result`**：返回精简结构化摘要（真实修改文件、本地测试退出码与通过状态、审查结论、本地完整报告路径 `report_path`），避免大段日志挤占 ChatGPT 上下文。
5. **`gemini_cancel`**：取消指定任务。队列中任务可干净取消；已派发任务会中止本机等待、终止 `delegate` 进程并调用 GemLatch `/local/tasks/{id}/cancel` (`abort_inflight: true`)，同时如实返回 `remote_web_generation_stopped: false` 说明远端网页当前文本回复可能仍在收尾。
6. **`gemini_review`**：默认严格只读的独立代码审查工具，支持审查维度：`git_diff`、`files`、`security`、`performance`、`bugs`、`test_coverage`、`requirements`，返回 `APPROVE` / `CHANGES_REQUESTED` 与结构化 `BLOCKER` / `WARNING` / `NIT` 清单。

---

## 3. 四种双模型协作模式

| 模式 | `collaboration_mode` | 推荐工作流 |
| --- | --- | --- |
| **模式 A：GPT 主导，Gemini 执行** | `gpt_lead_gemini_exec` | GPT 拆解任务与验收条件 → `gemini_delegate(mode="write", test_commands=[...], use_worktree=true)` → CoS 在隔离 worktree 执行并跑本地真实 `git diff` 与测试 → GPT 审查差异并决定合入。 |
| **模式 B：GPT 开发，Gemini 审查** | `gpt_dev_gemini_review` | GPT 用 CoS Core 修改代码 → 调用 `gemini_review(focus=["git_diff","security","bugs","test_coverage","requirements"])` 独立只读审查 → GPT 核验问题清单并修复重测。 |
| **模式 C：双模型并行分析** | `dual_parallel_analysis` | GPT 与 `gemini_delegate(mode="readonly")` 对同一 Bug/架构/SQL/安全问题并行只读分析（Gemini 运行在独立只读 detached worktree），由主智能体综合结论。 |
| **模式 D：Gemini 独立子任务** | `gemini_subtask` | 适用于单元测试编写、文档生成、独立模块开发与批量重构；写任务自动加工作区写锁与 worktree 隔离，**严禁 GPT 与 Gemini 同时写入同一工作目录**。 |

---

## 4. Windows（RTX 4070）部署与启动指南

### 4.1 安装与校验官方 GemLatch Release（固定 v0.5.2）

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-gemlatch-windows.ps1 -Version v0.5.2 -RuntimeDir D:\code\others\gemlatch-runtime
```

脚本会自动下载 `gemlatch-v0.5.2-windows-x86_64.zip` 与 `SHA256SUMS.txt`，校验 SHA-256（`fddf8cc223761f27d18463f615f2694c22d9111f74999892b3166283f938b409`），解压至 `D:\code\others\gemlatch-runtime\bin\gemlatch.exe`，并在工作区外生成默认 `config\allowlist.toml`。

### 4.2 独立启动与本地验证

```powershell
# 启动独立回环网关（可选加 -LaunchDebugChrome 启动独立 CDP profile）
powershell -ExecutionPolicy Bypass -File .\scripts\start-gemlatch-windows.ps1 -RuntimeDir D:\code\others\gemlatch-runtime -Workspace D:\code\others\gemlatch-runtime\test-workspace -Port 3006

# 本地协议与沙箱烟雾测试（14 项实测）
node .\scripts\verify-gemlatch-local.mjs
```

### 4.3 手动完成 Gemini Web Developer Mode 绑定（必须由用户本人完成）

> 安全红线：绝不提取、读取或上传用户 Cookie、密码或会话凭据。账号登录与自定义 MCP App 注册必须由用户本人手动操作。

1. 将 Google 账号语言设为 **English (United States)**，确保个人账号具备 Gemini Developer Mode（`gemini.google.com/devmode`）并开启 Gemini Apps Activity。
2. 启动公网 HTTPS 隧道将本机 `127.0.0.1:3006` 暴露为 HTTPS（推荐使用 `ngrok http 127.0.0.1:3006` 固定域名，或 `cloudflared tunnel --url http://127.0.0.1:3006`）。
3. 从 `D:\code\others\gemlatch-runtime\runtime\secret.key` 读取 43 位密钥（勿外泄），组合为 `https://<your-domain>/mcp/<key>`。
4. 打开 Gemini Web 左侧 **Preferences → Developer Mode**，新增 Custom MCP App（Transport 选 `Streamable HTTP`），保存并确认发现 **10 个工具**（8 默认 + `get_pending_task` + `report_task_done`）。
5. 启动独立调试 Chrome Profile（`chrome.exe --remote-debugging-port=9222 --user-data-dir="%LOCALAPPDATA%\gemlatch-chrome-profile"`，若 `9222` 已被占用可改为 `9223` 并在 CoS 设置同步修改 CDP 端口），在该浏览器窗口中手动登录 Gemini。
6. 在 CoS **Settings → General → Gemini Bridge (GemLatch)** 中填写路径、勾选启用、保存并点击 **Test connection** 验证所有 doctor 检查项为 `PASS`。

---

## 5. 双电脑配置说明（P6：4070 + Lenovo）

参见配置模板 [docs/templates/gemini-bridge.config.example.json](templates/gemini-bridge.config.example.json)：

- **RTX 4070 主机（第一版主执行节点）**：
  - 保留原有 CoS Core/Desktop 配置与独立 `connectorSuffix`（例如 `4070`）。
  - 仅在本机部署并启用 GemLatch（`host: 127.0.0.1`, `port: 3006`），仅处理 4070 本机 CoS `roots` 白名单内的本地工作区。
- **Lenovo 电脑（第一版）**：
  - 保持 `geminiBridge.enabled = false`（默认关闭）与独立 `connectorSuffix`（例如 `Lenovo`）。
  - 所有原有 CoS Core、Desktop、Worker、Goal、Loop 与多电脑连接能力完全不变。
  - 严禁未授权跨电脑读取或修改文件（`GeminiPermissionGuard` 硬拒绝 `root.remote` 远程目录及非回环 GemLatch 地址）。
- **后续演进**：若未来需要 Lenovo 也使用 Gemini Bridge，优先在 Lenovo 独立部署本地 GemLatch 实例；如改走远程桥接，必须先经独立双向 TLS/Token 认证与远程工作区白名单评审后再开放。

---

## 6. 版本变更记录

- **v1.0（分支 `feature/gemini-bridge`，基于 CoS `2.1.58` / GemLatch `v0.5.2`）**：
  - 新增 P0 架构调查文档 `docs/gemini-integration-audit.md`。
  - 新增独立 `src/main/gemini/` Bridge 模块、安全守卫、Worktree 隔离、本地真实测试验收器、任务队列与持久化存储。
  - 在 Core Surface 条件新增 6 个 MCP 工具：`gemini_status`、`gemini_delegate`、`gemini_task_status`、`gemini_task_result`、`gemini_cancel`、`gemini_review`。
  - 新增桌面端 Settings → Gemini Bridge 配置与状态面板及安全 IPC/Preload 白名单。
  - 新增 `test/gemini-bridge.test.ts`、安装/启动/验证脚本及全套文档与配置模板。

---

## 7. 卸载与回滚说明

1. **即时关闭（保留代码）**：在 CoS **Settings → Gemini Bridge** 取消勾选 **Enable Gemini Bridge** 并点击 **Save**（自动停止托管 GemLatch 进程并隐藏全部 `gemini_*` 工具）。
2. **清理独立运行时**：停止 `gemlatch.exe` 与隧道进程后，直接删除独立目录 `D:\code\others\gemlatch-runtime` 及 `<userData>\gemini-bridge\` 即可完全清除任务历史、日志、报告与临时 worktree，不影响正式业务代码。
3. **代码回滚**：切换回 `main` 分支（`git switch main`），或对 `feature/gemini-bridge` 分支执行 `git revert` 即可完整回滚全部源码变更；无需修改既有用户 `config.json`（旧版本会忽略未知的 `geminiBridge` 键或安全忽略）。
