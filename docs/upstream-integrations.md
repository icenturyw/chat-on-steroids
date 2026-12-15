# 融合来源与上游更新流程

收到“更新项目”“查上游”或“拉取合并”请求时，从这里开始。下表的“上次核查”是下次比较的起点；“本地落点”说明哪些行为已经进入本仓库。两者分别维护，避免把看过的上游版本误当成已经完整移植的版本。

## 每次更新都检查的来源

官方主线和本项目 fork 核查于 2026-12-15，其余来源保留 2026-12-10 的核查位置。

| 来源 | 跟踪什么 | 上次核查 | 本地落点与采用结果 |
| --- | --- | --- | --- |
| Chat On Steroids 官方主线 | Git 远端 `upstream/main`，检查自上次合并以来的完整提交范围 | [`585729543`](https://github.com/totec448-spec/chat-on-steroids/commit/585729543e6f5efe936bc7ccebd8040108507369) | `feature/gemini-bridge` 合并 `c6ef1b706`，包含 2.1.60 及后续四项修复。保留多浏览器并行查询和裁剪截图，加入实例校验。`3fbca6c1c` 精简工具说明，保留原有发现响应大小上限。 |
| 本项目的 GitHub fork | Git 远端 `origin/main`，检查其他工作区已推送的提交 | [`9369126ab`](https://github.com/icenturyw/chat-on-steroids/commit/9369126ab4f9cc1881f66bbc72ac88c3f6a0e0a8) | 增量已在同步前的本地 `main`，包括 Gemini Web MCP 合并 `a23dcecde` 和 Windows 工具发现验证 `9369126ab`。 |
| Cua Driver（Antigravity 可使用的桌面控制驱动） | `trycua/cua` 的 `libs/cua-driver/` 和 `cua-driver-rs-v*` 标签，重点看 Windows UI Automation、浏览器截图和动作结果核验 | [主线 `7e9c031ab`](https://github.com/trycua/cua/commit/7e9c031abb47f67e11844e32c46c4ccd46f6afc9) · [驱动 0.74.6](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.74.6) | 已有窗口与控件绑定（`b64604b38`）、编辑值读回及裁剪图内点击（`c89e9c663`）。新版选择区写入、滚动及组合键修复针对 Cua 的 Windows 后台输入路由。本地的 `type_text` 和坐标滚动走前台输入，按现有路径处理。窗口令牌绑定仍按[本地设计](computer-use-overhaul-plan.md#cua-driver)执行。 |
| OpenAI Codex | `openai/codex` 中与本地 [Codex 工具实现](../src/main/codex/) 对应的终端、补丁、文件操作，以及计划工具和编码指令 | [主线 `b47747ab4`](https://github.com/openai/codex/commit/b47747ab4c08969e66dfbdb6ba31efb91cd54dfe) | 本地已校验拦截补丁的工作目录，PowerShell 可通过显式 `shell` 指定。进程输出与文件句柄的改动对应 Codex 的 exec-server 协议，计划整理改动位于 TUI。本地终端写入时机仍沿用 `4f483a2c8`，见[归属说明](licenses/codex/README.md)。 |
| MCP Bundles（MCPB） | `modelcontextprotocol/mcpb` 的 manifest schema 和启动配置解析。检查发布标签及主线中涉及这两处的修复 | [主线 `70fe3b34c`](https://github.com/modelcontextprotocol/mcpb/commit/70fe3b34cd6dff1b3bba046638edc72a6467a4fb) · [v2.1.2](https://github.com/modelcontextprotocol/mcpb/releases/tag/v2.1.2) | 主线和最新发布与上次一致。[本地解析器](../src/main/plugins/mcpb-manifest.ts) 的 schema 来源是 2.1.2，`4f483a2c8` 吸收了平台环境变量按键覆盖行为。 |

## 设计参考

每次更新也查看下列项目与既有功能对应的变化。采用某项设计时，把具体上游提交、本地实现和验证补入融合表。

| 来源 | 上次查看的主线 | 对照范围 |
| --- | --- | --- |
| OpenClaw | [`0f3b9d53d`](https://github.com/openclaw/openclaw/commit/0f3b9d53d6b93fa60d006792813df4db7262fda0) | 技能、记忆、自动化和工作代理调度。增量里的锁恢复及子代理结果恢复依赖其 Gateway、数据库和插件等待机制。 |
| Hermes Agent | [`d820744df`](https://github.com/NousResearch/hermes-agent/commit/d820744dfd6c786d77dd9dafc44abdb67166f0e1) | 上下文、技能、子代理和定时任务。增量里的上下文引用隔离与定时任务失败分类依赖其配置档案、消息网关及脚本调度器。 |

两项能力审计的原始版本保存在[来源记录](parity/UPSTREAM_SOURCES.md)，各项能力的实现状态见[对照矩阵](parity/FEATURE_PARITY_MATRIX.md)。专项桌面调研还包括 Microsoft UFO2 和 desktop-touch-mcp，见[桌面设计的研究来源](computer-use-overhaul-plan.md#research-sources)。可选插件的发行包、完整性和许可由[插件清单](licenses/plugins/inventory.json)记录。

**待核对的专项。** Cua Driver [#9336](https://github.com/trycua/cua/pull/9336) 为 Windows 原生编辑框增加消息级写入。若本地 `ValuePattern.SetValue` 在同类控件上可复现失败，先确认控件和 HWND 的绑定与读回证据，再决定是否移植。

## 从核查到合并

1. **拉取两条主线。** 查看 `git status --short --branch` 和 `git remote -v`，分别运行 `git fetch upstream`、`git fetch origin`。用 `git log --oneline HEAD..upstream/main` 和 `git log --oneline HEAD..origin/main` 找出实际尚未合入的提交，用 `git diff --stat <上次核查提交>..<本次远端提交>` 查看变化范围。
2. **逐项比较外部仓库。** 从表内链接打开对应仓库，用 GitHub 的 `compare/<上次核查提交>...<本次提交>` 或在该仓库用 `git log <旧提交>..<新提交> -- <相关目录>` 核查增量。Cua Driver 同时检查驱动标签与主线。遇到历史改写或比较范围不完整时，先核对共同祖先，并保留尚未审完的起点。
3. **按来源融合。** 两条 Git 主线在本项目中合并；其他仓库按相关提交移植到表中对应的本地实现。先确认本地是否已有等效修复，核对平台、窗口和控件身份、权限及许可。共享工作区存在重叠改动时，在独立工作树预演，保留原有未提交内容。
4. **验证并合回本地目标分支。** 对修复运行对应的回归测试，再按 [AGENTS.md §19](../AGENTS.md#19-debugging-tests-and-working-here) 运行相邻测试、类型检查和构建。用 `git merge-base --is-ancestor <已合入的主线提交> HEAD` 验证两条主线的合并结果，并核对工作区和暂存区。远端推送按当次请求执行。
5. **更新本表。** 对每个已核查来源记录日期、确切提交或标签、采用或跳过的原因；采用时记录本地提交及实际验证。仍待处理的提交单独保留，方便下次接续。新增融合来源时，在引入它的改动中补齐同样的信息。

**2026-12-08 验证记录。** 本地主线合并至 `4f483a2c8` 后，类型检查、生产构建和 148 项针对性测试通过。Codex 与 MCPB 两项移植均先复现失败再验证修复。独立工作树的 Windows 辅助功能测试单独重跑通过。全量 `npm run verify` 在历史邮箱隐私检查处停止，涉及合并前已有的 `9e27c0faf` 与 `03acfbaad`。

**同日 Gemini 分支合并验证。** 合并提交 `a23dcecde` 包含远端功能分支的两笔提交。合并后的类型检查和生产构建通过。补齐 Windows 工具清单中的 `verify_state` 后，桌面、浏览器、Gemini 和工具清单专项复测共 110 项通过。另有 5 项 Windows 交互终端测试未收到预期的子进程输出，在合并前的 `4f483a2c8` 上独立复现。

**2026-12-10 验证记录。** 在独立工作树合并官方主线新增的 17 笔提交。类型检查、生产构建、第三方声明校验、724 项专项测试及新版说明的 Electron 检查通过。全量 `npm run verify` 仍在历史作者邮箱检查处停止，命中上次已记录的 `9e27c0faf` 和 `03acfbaad`。

**2026-12-15 验证记录。** 在独立工作树合并官方主线新增的 247 笔提交，确认 `origin/main` 无待合入提交。恢复工具中心未提交改动后，按新版日志扫描接口传入会话日志路径，此适配随工具中心保留在工作区。使用锁定依赖及 Electron 45.7.0 完成类型检查、生产构建和第三方声明校验。30 个测试文件首次运行有 3 项失败，修复工具清单大小和工具记录读取后，复测覆盖失败项的 5 个文件通过。另有 11 个浏览器和时间线等测试文件通过。合计 2,497 项通过，6 项跳过。历史邮箱检查仍命中上述两笔提交。主工作区运行中的 Electron 占用文件，未完成该目录的依赖同步。
