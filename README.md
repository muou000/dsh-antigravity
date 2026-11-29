# DSH Antigravity Provider

把 Google Antigravity 的模型接入 DeepSeek Harness（DSH）。插件在本机启动 `agy acp`，通过 ACP 与 Antigravity CLI 通信。

- npm 包名：`@muou000/dsh-antigravity`
- npm 链接：https://www.npmjs.com/package/@muou000/dsh-antigravity

## 快速开始

1. 在运行 DSH Host 的机器上完成 agy 登录（按提示完成 Google 授权）：

   ```bash
   agy acp --login
   ```

2. 确认账号可以列出模型：

   ```bash
   agy models
   ```

3. 在 DSH 中打开 **插件（Plugins）** → **添加插件（Add plugin）**，输入 `@muou000/dsh-antigravity`，安装后启用 **Antigravity 模型供应商**。

4. 在 DSH 的模型选择器中选择供应商 `antigravity`，选择模型和推理级别，然后发送消息。

## 环境要求

- 在运行 DSH Host 的机器上安装 Antigravity CLI（`agy`），版本需支持 ACP 协议版本 1。
- DSH Host 能通过 `PATH` 找到 `agy`；否则在插件设置中把 **executable** 指向可执行文件完整路径。
- 使用与 DSH Host 相同的系统用户执行 `agy acp --login`，并具备 Antigravity 访问权限。
- 如果模型列表为空，先在终端执行 `agy models` 确认账号可用。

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
- 流式返回文本和思考内容。
- 支持中断生成、token 用量上报；插件加载时发现一次模型目录并在插件生命周期内复用。
- ACP 目录不可用时回退到 `agy models`，保留原生模型 ID。

## 目前限制

- 只发送文本提示；图片和文件会以 `[image attachment]`、`[file attachment]` 占位文字处理，不会上传附件。
- 工具名称和参数只作为文本写入提示；ACP 工具执行没有桥接到 DSH，因此不会运行原生 DSH 工具。
- 只有 ACP 返回 token 用量时才上报；上下文窗口更新不等同于用量。
- 模型出现在 `agy models` 或 ACP 目录中，不保证每个 ACP 会话都能选择。
- 每轮生成都会启动新的 `agy acp` 进程和 ACP 会话，多轮上下文由 DSH 重新拼入提示，不复用 agy 原生会话。
- 插件不处理登录；认证失败需要在 DSH 外重新执行 `agy acp --login`。
