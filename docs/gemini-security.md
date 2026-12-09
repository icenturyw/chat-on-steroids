# Gemini Bridge 安全设计说明

## 1. 安全边界与诚实声明

- **明确声明**：Chat On Steroids 的路径白名单、敏感文件规则与 GemLatch 的 `allowlist.toml` 属于**应用层安全边界与纵深防御**，**不是**完整的操作系统内核沙箱（OS sandbox / 容器隔离）。
- **绝不降低现有 CoS 安全设置**：所有既有的 `roots` 审批、全局 `readOnly` 模式、`capabilities` 权限开关、`commandAllowlist` 规则和加密凭据存储（`secrets.bin`）均在 Gemini Bridge 前置强制生效。
- **许可与代码边界**：不复制、不内嵌 GemLatch 的 `GPL-3.0-only` 源码；不逆向 Gemini 私有接口；不提取、不存储、不上传任何 Google Cookie、密码或浏览器会话凭据。

---

## 2. 纵深防御措施清单

| 防护面 | 实现位置 | 强制机制 |
| --- | --- | --- |
| **仅回环通信** | `src/main/config.ts`、`src/main/gemini/permission-guard.ts`、`src/main/gemini/client.ts` | 仅允许 `127.0.0.1` 或 `localhost`，拒绝任意非回环 IP/域名；GemLatch 网关自身 `local_only` 中间件同步拒绝 `X-Forwarded-*`、`CF-Connecting-IP`、`Origin` 等代理头（返回 `403`）。 |
| **工作区路径白名单** | `src/main/gemini/permission-guard.ts` | 复用 CoS `roots` 白名单，工作区必须落在本机已授权文件夹内；**显式拒绝远程 SSH 文件夹**（`REMOTE_WORKSPACE_FORBIDDEN`），防止未授权跨电脑读写。 |
| **规范化、越界与 Junction/符号链接逃逸检查** | `src/main/gemini/permission-guard.ts`、`src/main/sandbox.ts` | 阻断空字节、`..` 穿越、Windows ADS (`:`) 与保留设备名；使用 `rawRealpathNative` / `fs.realpath` 追踪符号链接与 Windows NTFS Junction，最终真实路径必须严格位于规范化后的授权根内。 |
| **敏感文件访问限制** | `src/main/gemini/permission-guard.ts` | 拦截 `.env*`、`secret.key`、`secrets.bin`、`allowlist*.toml`、`current-mcp-url.txt`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`id_rsa*`、`id_ed25519*`、`.npmrc`、`.netrc`、`credentials.json`、`service-account*.json`、`.git/config`、`.aws/credentials`、`.ssh/*`。 |
| **只读模式的实际权限限制（非仅靠提示词）** | `src/main/gemini/client.ts`、`src/main/gemini/task-manager.ts`、`src/main/gemini/worktree.ts` | ① 启动 GemLatch 时默认**严禁** `--enable-shell-exec` 与 `--unrestricted-fs`；② `readonly` 模式拦截所有非只读命令；③ Git 仓库上的只读分析自动创建**独立临时 detached worktree**（任务结束立即清理），主工作区 0 接触；④ 任务前后执行真实文件系统/Git 基线对比，一旦发现任何越权修改直接判定 `readonly_violation` 失败。 |
| **Shell 命令权限与高风险人工确认** | `src/main/gemini/permission-guard.ts` | 叠加执行 CoS 既有 `commandAllowlist`；自动拦截数据库破坏（`DROP`/`TRUNCATE`/`psql`/`mysql`/`mongosh`/`redis-cli flush`）、生产部署/远端操作（`kubectl`/`terraform apply|destroy`/`helm`/`docker push`/`ssh`/`scp`/`rsync`）、递归删除（`rm -rf`/`del /s`/`Remove-Item -Recurse`）、Git 强推/重置（`git push`/`git reset --hard`/`git clean -f`）及提权管道。除非调用方在获得用户明确单独授权后传入 `approved_high_risk: true`，一律返回 `HIGH_RISK_APPROVAL_REQUIRED`。 |
| **任务级写入锁与并发隔离** | `src/main/gemini/permission-guard.ts`、`src/main/gemini/worktree.ts`、`src/main/gemini/task-manager.ts` | ① 受 GemLatch 单活跃任务总线约束，并发上限硬钳位为 `1`，FIFO 顺序执行；② 写任务按规范化路径持有独占写入锁，拒绝双写同一工作区；③ 写任务默认在独立 Git worktree（`gemini/<task_id>`）执行，彻底避免 GPT 与 Gemini 同时改写同一工作树。 |
| **真实差异与本地测试验收** | `src/main/gemini/task-manager.ts`、`src/main/gemini/worktree.ts` | 绝不以模型自称“已完成/测试通过”作为验收依据；写任务完成后本地强制采集真实 `git diff`，在剥离密钥环境变量的子进程中运行经授权的测试命令，任意命令非 0 退出码一律判 `failed` (`verification_failed`)。 |
| **写任务防重复提交** | `src/main/gemini/task-manager.ts` | 仅对只读任务在瞬态网关/网络错误时做最多 2 次有限重试；写任务在超时、断网或服务异常退出等结果不明确场景**严禁自动重提**，防止重复修改代码。 |
| **日志与报告全面脱敏** | `src/main/redaction.ts`、`src/main/gemini/result-parser.ts`、`src/main/gemini/client.ts` | 在写入日志、持久化任务元数据、落盘 `report.json`/`report.md` 及返回 MCP 摘要前，统一脱敏 OpenAI/Google/GitHub/AWS/Stripe/JWT/Bearer/Basic 凭据、私钥、URL 密码、GemLatch `/mcp/<key>`、HTTP `Cookie`/`Set-Cookie`、Google 会话 Cookie（`__Secure-1PSID`/`SAPISID` 等）以及 `*_API_KEY`/`*_TOKEN`/`*_SECRET`/`*_PASSWORD`/`*_COOKIE` 环境变量赋值。 |
| **诚实取消语义** | `src/main/gemini/task-manager.ts` | 队列未派发任务取消返回 `remote_web_generation_stopped: true`；运行中任务取消中止本地等待、子进程与 GemLatch 飞行中工具调用，同时明确返回 `remote_web_generation_stopped: false`，不虚报远端网页停止。 |
