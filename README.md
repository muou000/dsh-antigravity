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
- DSH Host 能通过 `PATH` 找到 `agy`；否则打开 **设置 → 内置插件 → Antigravity**，在运行配置中填写 **executable** 的完整路径。工作目录、默认模型、认证方式、请求超时和退出宽限期也可在同一处设置。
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

## 功能介绍

- 注册 `antigravity` 模型供应商，模型通过本机 `agy acp` 的 ACP 接口访问。
- 模型 ID、名称和顺序由 ACP 提供；ACP 的 `thought_level` 选项映射为 DSH 独立的推理级别选择器。
- 支持文本、思考内容和附件输入。图片按模型请求目标读取 DSH 附件服务中的规范字节，并以 ACP image block 发送；只有 ACP server 宣告 image prompt capability 时才公布图片输入能力。
- 文件附件以 ACP `resource_link` 传递，指向 DSH 提供的只读本机副本；`agy acp` 必须能访问该路径。插件传递的是文件引用，不会把文件字节内联到 ACP prompt。
- 支持中断生成和 token 用量上报。插件加载、登录成功或点击「刷新模型」时获取模型目录。修改可执行文件、工作目录、认证方式或超时设置后，下次查询会自动重新获取目录。切换模型开关不需要重新发现目录。
- ACP 目录不可用时回退到 `agy models`，保留原生模型 ID。
- 支持 DSH 原生工具。插件通过本机临时 MCP 服务向 `agy` 提供本次生成可用的工具及参数定义。模型发起调用后，DSH 按当前会话的权限策略执行，并把结果或错误交给模型继续回答。

## 目前限制

- 每个生成步骤接收一个 DSH 工具调用。需要多个工具时，模型可以在收到上一步结果后继续调用。
- 有工具的请求需要 `agy` 支持通过 HTTP 连接本机 MCP 服务（已验证 `agy` 1.5.20）。如果 CLI 未读取工具目录，插件会报告错误。请检查 CLI 版本及本机回环连接。
- 只有 ACP 返回 token 用量时才上报；上下文窗口更新不等同于用量。
- 模型出现在 `agy models` 或 ACP 目录中，不保证每个 ACP 会话都能选择。
- 每轮生成都会启动新的 `agy acp` 进程和 ACP 会话，多轮上下文由 DSH 重新拼入提示，不复用 agy 原生会话。
- 授权码只在当前登录尝试中使用。关闭设置卡片、取消或超时后，如需继续，请重新开始登录。
