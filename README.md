# DSH Antigravity

通过 Google 官方 Antigravity CLI 的 `agy acp` 在 DeepSeek Harness（DSH）中直接对话或委派任务。

- npm 包名 `@muou000/dsh-antigravity`
- [npm 发布页](https://www.npmjs.com/package/@muou000/dsh-antigravity)
- [Google ACP 文档](https://antigravity.google/docs/ide/extensions/acp/) · [Antigravity 服务条款](https://antigravity.google/terms/)

## 安装和使用

1. 在运行 DSH Host 的机器上安装 [Antigravity CLI](https://antigravity.google/docs/install?tab=cli)，确保 Host 的 `PATH` 可找到 `agy`。本版面向 DSH `0.4.x`（从 `0.4.0-rc.2` 起），已用 `agy 1.5.25` 验证 ACP 模型发现。
2. 在 DSH 的 **插件 → 添加插件** 中输入 `@muou000/dsh-antigravity`，安装并启用 **Antigravity 模型与子代理**。也可运行 `dsh plugin add @muou000/dsh-antigravity`，非默认 profile 可使用 `dsh plugin --profile <profile> add`。桌面端更新后请完整退出并重启 DSH。
3. 打开 **插件 → Antigravity 模型与子代理**，在详情页选择 **使用 Google 登录**，完成浏览器授权后粘贴授权码或回调链接。已经在 CLI 登录的用户可直接使用同一凭据。
4. 在 DSH 对话的模型选择器中选择 **Antigravity** 及所需模型。对话可使用当前 DSH 会话提供的 MCP 工具和允许加载的 Skill。
5. 需要单独委派任务时，可以让 DSH 调用 `antigravity_agent`，例如「用 Antigravity 子代理检查这个项目的测试结构」。

模型请求由官方 `agy acp` 处理。插件通过本机 MCP 桥把工具请求交回 DSH。DSH 按当前会话的工具范围和权限执行，下一步把结果交回模型。模型可用性由 ACP 会话和账号权限决定。

主对话空闲 5 分钟后会释放 `agy` 进程。支持 `session/resume` 的 CLI 可以在下次调用时恢复已正常关闭的会话。插件会校验 DSH 中的历史、模型和工具设置，重新连接工具服务并恢复模型和推理档位，然后只发送新增消息。DSH 交接 MCP 工具时，ACP prompt 保持等待；工具结果由 DSH 执行后返回同一 MCP 请求，随后继续同一 ACP 会话。旧版本留下的对话、已编辑或压缩的历史，以及找不到对应 ACP 记录的会话，会从 DSH 记录重建。

当 CLI 声明支持时，主对话在新建会话时通过 `systemPrompt.append` 注入开头的纯文本系统指令，不再把它们重复放入本轮正文。只有在建连明确拒绝扩展参数时，才退回兼容模式，不会重发已提交的模型请求。

需要重建时，启用了工具的主对话会优先保留当前输入、附件、最近回答和成组的工具调用。可精简的旧历史按本轮剩余字节数交接，最多 64,000 字节。超大的结果可保留末尾片段和引用编号。仅在本次交接有引用时，工具桥提供 `dsh_history_read`，每页最多 4,000 个 UTF-16 代码单元。它只能读取本次请求里带引用的文本或调用参数，不能切换会话、读取文件、读取思考块或触发 DSH 操作。原始 DSH 记录不因这种交接而改变。

如果工具不可用、无法安全配对，或精简后仍超过 180,000 字节的单次正文预算，插件保留原有的保护机制：需要时由 DSH 裁剪过长的工具结果、摘要较早的完整消息组。摘要使用 DSH 配置的摘要模型，可能产生额外模型请求。单条输入过大时仍需缩短。插件能识别 ACP 原生压缩通知，不会擅自发送 `/compact`。

子代理接收一条独立任务描述，使用父会话当前工作目录，按照 Antigravity 自己的权限规则执行任务。插件请求 Antigravity 的终端沙箱，拒绝普通任务中需要额外授权的 ACP 请求。沙箱的可用性和实际边界由 Antigravity CLI 与操作系统决定。[Google 沙箱文档](https://antigravity.google/docs/sandbox/)

Windows 上的 WSL 共享工作区由 Windows 版 `agy` 提供模型服务。插件从 Windows 本地目录启动 `agy` 以复用主机登录，并将 WSL 共享路径作为 ACP 会话的工作目录。

## 设置

从 3.1.0 起，登录、共享额度、连接诊断、子代理开关和模型列表都在 **插件 → Antigravity 模型与子代理** 的详情页中。全局设置不再单列 Antigravity，已有配置继续生效。

- **原生会话缓存**：插件配置 `persistNativeSessions` 默认为 `true`。可恢复的 `agy` 会话在当前 DSH 配置目录的 `data/dsh-antigravity/native` 下分目录保存，可能包含对话和工具结果。SQLite 游标只记录校验信息和引用索引。最多保留 32 个已正常关闭的快照，访问缓存时清理空闲超过 7 天的快照。关闭此选项后，新请求只使用内存复用和临时目录。
- **连接诊断**显示 `agy` 是否可用、CLI 版本和模型目录来源。目录优先使用 ACP 会话宣布的模型，回退列表仅用于管理显示，运行时仍检查 ACP 实际给出的模型。
- **共享额度**读取本机 `agy usage --json`，展示 CLI 返回的 5 小时和每周额度、重置时间以及查询时间。额度刷新是独立操作。
- **子代理开关**控制 DSH 是否允许通过 `antigravity_agent` 委派独立任务。关闭后，provider 会注销，`antigravity_agent` 不会提供给模型，已经运行的任务按原有生命周期完成或取消。
- **模型列表**显示模型名称、ID 和启停开关。子代理优先使用其 ACP 会话的默认模型。该模型已关闭时，使用 ACP 目录中首个启用的模型。子代理的思考档位遵循 ACP 会话的默认值。
- **路由价格倍率**可在插件配置中设置 `priceMultiplier`，用于向路由器声明所有 Antigravity 模型的供应商级价格倍率。默认值为 `1`，允许 `0` 到 `1000`、最多 6 位小数；它只影响路由器的价格估算/任务成本，不改变 Antigravity CLI 的账户额度。配置热更新后，路由能力会读取最新倍率。

## 图片

例如在 DSH 对话中请求「使用 Antigravity 子代理生成一张猫咪图片。给子代理的完整任务是：`生图：一只坐在窗边的橘猫。`」。子代理也可以接收 `/image a ginger cat by a window`。明确的生图任务使用隔离临时工作目录运行官方生图 Agent，生成结果保存为 DSH 附件。实际能力和额度取决于当前 CLI 和账号。

## 3.0.0 升级说明

已在 DSH `0.4.0-rc.2` 和 `0.4.1-alpha.1` 上验证模型与子代理注册、Typert 远程调用和 Router 集成。子代理不再声明已移除的 `outputSchema` 能力。仍使用 DSH `0.3.x` 的用户请安装 `@muou000/dsh-antigravity@2.3.0`。

## 2.3.0 升级说明

- 优先续接经校验的原生会话，重启后重用独立的 `agy` 数据目录，重新连接当前 DSH 工具。旧版没有对应目录的游标会安全回退到历史交接。
- 引入按预算选择的历史引用与按需补读，支持新 CLI 的系统指令注入和工具预加载。普通工具仍由 DSH 授权、执行并记录。

## 2.2.22 升级说明

- 修复首轮系统提示重复计入预算、工具结果裁剪后仍超限却跳过摘要的问题。重试前会计入 MCP 工具指令，达到预算即停止摘要。
- 按 ACP 工具调用编号识别仅更新状态的通知，避免在多步任务中反复发送完整历史。摘要请求不再开启 DSH 工具桥。

## 2.2.7 升级说明

更新后请完全退出并重启 DSH。原有模型开关和 CLI 登录可继续使用。

- 工具执行期间若 ACP 请求已超时，下一步会从 DSH 已记录的工具结果重建对话。工具结果和追加上下文一起计入请求预算。
- 主对话和子代理都会在启动生图前检查完整描述（含生成指令）的 180,000 字节 UTF-8 预算。超限时请缩短描述。
- 重新登录时清除上一账号的模型列表和额度显示。若设置读取失败，可点击刷新模型，同时重试模型和子代理开关。

## 2.2.20 升级说明

兼容新版 `agy` 使用的 `server/tool` 形式 MCP 权限名称，同时保留旧版 `mcp_server_tool` 形式。两种名称都会经过同一精确白名单和会话复用规范化，避免 DSH 工具在权限检查前被误拒绝。

## 2.2.21 升级说明

兼容 `agy 1.6.1` 将 MCP 权限请求和 `tool_call` 更新包装为 `call_mcp_tool`、并把服务名与工具名放在参数中的格式。仅允许当前会话登记的本机 MCP 服务及其工具通过权限；恢复思考-only 结束时不再额外付费发送重复提示。

## 2.2.19 升级说明

当 ACP 只返回思考块并以 `end_turn` 结束时，插件会在同一 ACP 会话中追加一次可见答复提示，要求模型继续返回最终文本；如果仍没有文本才报告 `EMPTY_RESPONSE`。这避免模型因一次短暂的 reasoning-only 结束而无法完成任务。

## 2.2.18 升级说明

reasoning-only 的 ACP 响应仍会明确报告 `EMPTY_RESPONSE`，但不再被 DSH 默认重试策略重复提交，避免模型只输出思考时连续重试、无法进入实际任务执行。真正的瞬态错误仍保留自动重试。

## 2.2.17 升级说明

为每个 ACP 会话提供独立的绝对 `--gemini-dir` 临时目录，避免 CLI 将相对 `.gemini` 回退到用户全局配置并重新加载冲突的 MCP。会话关闭时会清理该目录。

## 2.2.16 升级说明

工具启用时关闭 Antigravity CLI 的默认 customizations，让模型只使用 DSH 提供的 MCP bridge。这样可以避免内置 MCP 工具命名冲突和无关的终端权限请求导致模型只输出 reasoning 后连续重试。

## 2.2.15 升级说明

修复 ACP 只返回 `agent_thought_chunk` 时被当作正常答复的问题。思考内容仍会保留在流式记录中，但 `end_turn` 或 `max_turn_requests` 只有在收到可见文本或图片时才会成功；思考-only 响应返回 `EMPTY_RESPONSE`，由 DSH 的重试策略处理。

## 2.2.14 升级说明

修复 ACP 返回非 `text` 类型的短思考块时被误判为空响应并使可复用会话失效的问题。现在会保留 reasoning 文本，并忽略迟到的思考更新对会话复用的误伤。

## 2.2.13 升级说明

支持供应商级 `priceMultiplier` 配置，并通过 `antigravityRoutingCapabilities` 动态提供给路由器；该倍率只影响路由价格/每任务成本估算，不改变 Antigravity 账户额度。

## 2.2.12 升级说明

同一内存 ACP 会话续接时省略历史中已有的结尾提示；新会话和磁盘恢复仍发送完整提示。

## 2.2.11 升级说明

精简 ACP 请求中重复发送的 MCP 工具使用说明和对话结尾提示，保留批次调用、依赖等待和历史语义。

## 2.2.10 升级说明

优化大段会话历史的原生压缩预算测量，保持 Antigravity 提示词字节统计与实际编码一致。

## 2.2.9 升级说明

适配 DSH 0.3 的 LLM 与 Typert Remote/Gateway 接口。更新后请完整退出并重启 DSH；原有模型开关和 CLI 登录可继续使用。

- 安装或更新插件时会启用 DSH 原生摘要压缩和工具结果裁剪服务。旧会话重建超过 Antigravity 的 180,000 UTF-8 字节安全预算时，插件会先裁剪过大的工具结果，再压缩可安全替换的旧历史并自动重试。

## 开发验证

使用 Node.js 22 的最新补丁版或 Node.js 24 和 pnpm 10，依次运行 `pnpm install --frozen-lockfile`、`pnpm test` 和 `pnpm exec node scripts/check-package.mjs`。最后一项在临时目录中解包并检查 Host、Client、插件资源和远程接口。可将 `DSH_ROUTER_TEST_DIR` 设为已安装的 `@muou000/dsh-router` 包目录，以额外运行 Router 集成测试。
