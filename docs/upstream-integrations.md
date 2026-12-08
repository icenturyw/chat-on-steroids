# 融合来源与上游更新流程

收到“更新项目”“查上游”或“拉取合并”请求时，从这里开始。下表的“上次核查”是下次比较的起点；“本地落点”说明哪些行为已经进入本仓库。两者分别维护，避免把看过的上游版本误当成已经完整移植的版本。

## 每次更新都检查的来源

以下核查位置记录于 2026-12-08。

| 来源 | 跟踪什么 | 上次核查 | 本地落点与采用结果 |
| --- | --- | --- | --- |
| Chat On Steroids 官方主线 | Git 远端 `upstream/main`，检查自上次合并以来的完整提交范围 | [`ddf582a6d`](https://github.com/totec448-spec/chat-on-steroids/commit/ddf582a6d844ae68f065a819ae0b51f977a363f3) | 本地合并 `1fcd8926a`，包括 Goal 保存、关闭和恢复的竞态修复。 |
| 本项目的 GitHub fork | Git 远端 `origin/main`，检查其他工作区已推送的提交 | [`fb94bff7d`](https://github.com/icenturyw/chat-on-steroids/commit/fb94bff7d92cd039b124b39a84b186737369ca86) | 承接已同步的 Windows 编辑值核验和局部截图功能；本轮另将功能分支 `codex/gemini-web-mcp`（`0c6051c9d`）合入 `a23dcecde`，沿用适配 2.1.58 的实现 `7a2e67597`。 |
| Cua Driver（Antigravity 可使用的桌面控制驱动） | `trycua/cua` 的 `libs/cua-driver/` 和 `cua-driver-rs-v*` 标签，重点看 Windows UI Automation、浏览器截图和动作结果核验 | [主线 `521fd29ab`](https://github.com/trycua/cua/commit/521fd29aba0223741e193e36ee610316fda0d6f1) · [驱动 0.73.7](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.73.7) | 本项目自行实现窗口与控件绑定（`b64604b38`）、编辑值读回及裁剪图内点击（`c89e9c663`）。0.73.7 的跨窗口令牌复用保留在上游，本地仍要求令牌属于当前观察窗口。[桌面设计依据](computer-use-overhaul-plan.md#cua-driver) · [上游修复 #9277](https://github.com/trycua/cua/pull/9277) |
| OpenAI Codex | `openai/codex` 中与本地 [Codex 工具实现](../src/main/codex/) 对应的终端、补丁、文件操作，以及计划工具和编码指令 | [主线 `1ba03545a`](https://github.com/openai/codex/commit/1ba03545ac700b0fd79cef72ab60746caf3e71af) | 本地 `4f483a2c8` 移植终端写入后立即收集输出的行为。本轮新增模型级技能路径压缩配置，适用 Codex 的模型元数据协议，跳过。既有移植的来源和许可见[归属说明](licenses/codex/README.md)。[上游改动](https://github.com/openai/codex/commit/c09b45049748b499096a042e1e2f84ce4a59e3e8) |
| MCP Bundles（MCPB） | `modelcontextprotocol/mcpb` 的 manifest schema 和启动配置解析。检查发布标签及主线中涉及这两处的修复 | [主线 `70fe3b34c`](https://github.com/modelcontextprotocol/mcpb/commit/70fe3b34cd6dff1b3bba046638edc72a6467a4fb) | [本地解析器](../src/main/plugins/mcpb-manifest.ts) 的 schema 来源是 2.1.2。本地 `4f483a2c8` 吸收平台环境变量按键覆盖的行为。 |

## 设计参考

每次更新也查看下列项目与既有功能对应的变化。采用某项设计时，把具体上游提交、本地实现和验证补入融合表。

| 来源 | 上次查看的主线 | 对照范围 |
| --- | --- | --- |
| OpenClaw | [`dbaff41e3`](https://github.com/openclaw/openclaw/commit/dbaff41e3324762f2058fa82099b86f52eb07456) | 技能、记忆、自动化和工作代理调度。本轮增量修复 Android 通道设置和 TUI 会话恢复，未移植。 |
| Hermes Agent | [`9dcc0aec4`](https://github.com/NousResearch/hermes-agent/commit/9dcc0aec470f261d7f37eef53428b0532c01d0e4) | 上下文、技能、子代理和定时任务。 |

两项能力审计的原始版本保存在[来源记录](parity/UPSTREAM_SOURCES.md)，各项能力的实现状态见[对照矩阵](parity/FEATURE_PARITY_MATRIX.md)。专项桌面调研还包括 Microsoft UFO2 和 desktop-touch-mcp，见[桌面设计的研究来源](computer-use-overhaul-plan.md#research-sources)。可选插件的发行包、完整性和许可由[插件清单](licenses/plugins/inventory.json)记录。

## 从核查到合并

1. **拉取两条主线。** 查看 `git status --short --branch` 和 `git remote -v`，分别运行 `git fetch upstream`、`git fetch origin`。用 `git log --oneline HEAD..upstream/main` 和 `git log --oneline HEAD..origin/main` 找出实际尚未合入的提交，用 `git diff --stat <上次核查提交>..<本次远端提交>` 查看变化范围。
2. **逐项比较外部仓库。** 从表内链接打开对应仓库，用 GitHub 的 `compare/<上次核查提交>...<本次提交>` 或在该仓库用 `git log <旧提交>..<新提交> -- <相关目录>` 核查增量。Cua Driver 同时检查驱动标签与主线。遇到历史改写或比较范围不完整时，先核对共同祖先，并保留尚未审完的起点。
3. **按来源融合。** 两条 Git 主线在本项目中合并；其他仓库按相关提交移植到表中对应的本地实现。先确认本地是否已有等效修复，核对平台、窗口和控件身份、权限及许可。共享工作区存在重叠改动时，在独立工作树预演，保留原有未提交内容。
4. **验证并合回本地目标分支。** 对修复运行对应的回归测试，再按 [AGENTS.md §19](../AGENTS.md#19-debugging-tests-and-working-here) 运行相邻测试、类型检查和构建。用 `git merge-base --is-ancestor <已合入的主线提交> HEAD` 验证两条主线的合并结果，并核对工作区和暂存区。远端推送按当次请求执行。
5. **更新本表。** 对每个已核查来源记录日期、确切提交或标签、采用或跳过的原因；采用时记录本地提交及实际验证。仍待处理的提交单独保留，方便下次接续。新增融合来源时，在引入它的改动中补齐同样的信息。

**2026-12-08 验证记录。** 本地主线合并至 `4f483a2c8` 后，类型检查、生产构建和 148 项针对性测试通过。Codex 与 MCPB 两项移植均先复现失败再验证修复。独立工作树的 Windows 辅助功能测试单独重跑通过。全量 `npm run verify` 在历史邮箱隐私检查处停止，涉及合并前已有的 `9e27c0faf` 与 `03acfbaad`。

**同日 Gemini 分支合并验证。** 合并提交 `a23dcecde` 包含远端功能分支的两笔提交。合并后的类型检查和生产构建通过。补齐 Windows 工具清单中的 `verify_state` 后，桌面、浏览器、Gemini 和工具清单专项复测共 110 项通过。另有 5 项 Windows 交互终端测试未收到预期的子进程输出，在合并前的 `4f483a2c8` 上独立复现。
