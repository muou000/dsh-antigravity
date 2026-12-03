# DSH Antigravity Provider

把 Google Antigravity 的模型接入 DeepSeek Harness（DSH）。插件在本机启动 `agy acp`，通过 ACP 与 Antigravity CLI 通信。

- npm 包名：`@muou000/dsh-antigravity`
- npm 链接：https://www.npmjs.com/package/@muou000/dsh-antigravity

## 快速开始

1. 在运行 DSH Host 的机器上安装 Antigravity CLI（`agy`）。
2. 在 DSH 的 **插件 → 添加插件** 中输入 `@muou000/dsh-antigravity`，安装并启用 **Antigravity 模型供应商**。
3. 打开 **设置 → 内置插件 → Antigravity**，点击 **使用 Google 登录**。完成浏览器授权后，返回设置页，粘贴授权码或完整回调链接并提交。如果浏览器没有自动打开，可以使用页面上的授权链接。已经登录过 `agy` 的用户可以直接管理模型。
4. 在同一页勾选要启用的模型。开关自动保存，并同步到对话的模型选择器。即使停用了所有模型，也可以随时回到此页重新启用。
5. 在对话的模型选择器中选择 Antigravity 模型和推理级别，然后发送消息。

## 环境要求

- 在运行 DSH Host 的机器上安装 Antigravity CLI（`agy`），版本需支持 ACP 协议版本 1。
- 插件固定调用 `agy`。DSH Host 必须能通过 `PATH` 找到它。若旧版配置了 `executable` 的完整路径，请将 `agy` 所在目录加入 Host 的 `PATH`，然后重启 Host 以加载新的环境变量。
- 账号需具备 Antigravity 访问权限。浏览器授权成功后，凭据由 Host 系统用户下的 `agy` 管理。
- 如果模型列表为空，请检查模型开关、`agy` 路径和账号权限。登录成功后，插件会重新获取模型目录。

## 安装方法

npm 包名：`@muou000/dsh-antigravity`

npm 链接：https://www.npmjs.com/package/@muou000/dsh-antigravity

在 DSH 中打开 **插件（Plugins）** → **添加插件（Add plugin）**，输入上面的包名并安装；安装完成后启用 **Antigravity 模型供应商**。

也可以使用 DSH CLI：

```bash
dsh plugin add @muou000/dsh-antigravity
```

如果使用非默认 profile：

```bash
dsh plugin --profile <profile> add @muou000/dsh-antigravity
```

## 在对话中生成图片

选择 Antigravity 模型后，发送一条以 `生图：` 开头的消息，例如：

```text
生图：纯白正方形背景，中央一个红色实心圆，无文字、无阴影。
```

也可输入 `/image a red circle on white` 或 `/生图 白底红圆`。每条指令请求一张图，只使用这条消息里的文字描述。生成成功后，点击回复中的图片即可放大，重新打开会话也可以查看。生图使用当前 Antigravity 账号的额度，需要本机 `agy` 和账号支持原生生图。

如果只收到错误提示，请先检查登录状态、可用额度和所选模型。若提示 `session/prompt` 超时，可在 Antigravity 设置中调高请求超时时间后重试。

## 功能介绍

- 注册 `antigravity` 模型供应商，模型通过本机 `agy acp` 的 ACP 接口访问。
- 模型 ID、名称和顺序由 ACP 提供。首次加载目录时，插件同时读取当前模型的 `thought_level`。选择其他模型时才读取并缓存该模型的推理级别；若这次读取失败，仍可使用基础目录和已确认的图片能力，下次选择时会重试。
- 支持文本、思考内容和附件输入。图片按模型请求目标读取 DSH 附件服务中的规范字节，并以 ACP image block 发送；只有 ACP server 宣告 image prompt capability 时才公布图片输入能力。
- 文件附件以 ACP `resource_link` 传递，指向 DSH 提供的只读本机副本；`agy acp` 必须能访问该路径。插件传递的是文件引用，不会把文件字节内联到 ACP prompt。
- 支持中断生成和 token 用量上报。插件加载、登录成功或点击「刷新模型」时获取模型目录。修改工作目录、认证方式或超时设置后，下次查询会自动重新获取目录。切换模型开关不需要重新发现目录。
- ACP 目录不可用时回退到 `agy models`，保留原生模型 ID 和已经确认的图片能力。两种方式都失败时，一秒后的下次查询会重新尝试，也可以点击「刷新模型」立即重试。
- 支持 DSH 原生工具。插件通过本机临时 MCP 服务向 `agy` 提供当前步骤可用的工具。模型可以直接调用一个工具，也可以用 `dsh_batch` 一次提交 2–8 个相互独立的调用。DSH 按当前会话的权限和并发策略逐项执行，在下一步按调用顺序把每项结果或错误交给模型。

## 目前限制

- 每个生成步骤接收一次 MCP 工具请求。比较两个路径已知的文件时，模型可以在同一批中提交两次读取。若要先搜索文件再读取命中的路径，模型须等 DSH 返回搜索结果，下一步才能发起读取。
- 有工具的请求需要 `agy` 支持通过 HTTP 连接本机 MCP 服务（已验证 `agy` 1.5.20）。如果 CLI 未读取工具目录，插件会报告错误。请检查 CLI 版本及本机回环连接。
- 只有 ACP 返回 token 用量时才上报；上下文窗口更新不等同于用量。
- 模型出现在 `agy models` 或 ACP 目录中，不保证每个 ACP 会话都能选择。
- 每轮生成都会启动新的 `agy acp` 进程和 ACP 会话，多轮上下文由 DSH 重新拼入提示，不复用 agy 原生会话。
- 授权码只在当前登录尝试中使用。关闭设置卡片、取消或超时后，如需继续，请重新开始登录。
