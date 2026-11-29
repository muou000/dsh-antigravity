# DSH Antigravity Provider

一个 DeepSeek Harness（DSH）插件：在本机启动 Google Antigravity CLI（`agy`）的 ACP 服务，把 Antigravity 的模型接入 DSH。

- 包名：`@muou000/dsh-antigravity`（DSH bundle）
- 供应商 ID：`antigravity`
- 外部依赖：`agy`，需支持 ACP 协议版本 1
- 实现参考：[T3 Antigravity ACP support](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/acp/AntigravityAcpSupport.ts)、[T3 native model/default-alias handling](https://github.com/pingdotgg/t3code/blob/d7cf8aaa8d4fbcbdd523b4f4bc86fda5c47b4a70/apps/server/src/provider/Layers/AntigravityProvider.ts)

## 目录

- [这个项目做什么](#这个项目做什么)
- [功能特性](#功能特性)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [认证 agy](#认证-agy)
- [配置](#配置)
- [使用方法](#使用方法)
- [工作原理](#工作原理)
- [限制](#限制)
- [故障排查](#故障排查)
- [开发与测试](#开发与测试)
- [发布（维护者）](#发布维护者)
- [English](#english)

## 这个项目做什么

DSH 通过 `llm` 服务注册模型供应商。本插件实现一个 `LlmAdapter`，但它不直接调用 HTTP API，而是：

1. 为每次生成启动一个 `agy acp` 子进程；
2. 通过 stdin/stdout 上的 JSON-RPC 与 ACP 服务端通信；
3. 把 ACP 的会话更新（文本、思考过程、用量）转换成 DSH 的流式事件；
4. 把 DSH 的模型选择、推理级别选择映射到 ACP 的 `session/set_config_option`。

在 ACP 目录可用时，模型 ID、显示名和顺序归 ACP 所有，插件不做改写，也不会从模型 ID 后缀猜测推理级别。ACP 的 `thought_level` 选项会映射到 DSH 独立的推理级别选择器。ACP 目录不可用时，插件回退到 `agy models`，只保留原生模型 ID。

插件组成：

| 文件 | 作用 |
| --- | --- |
| `index.js` | 注册 `antigravity` 供应商，实现 ACP 客户端、流式适配和设置项 |
| `model-catalog.js` | 解析 ACP 模型选择器与 `thought_level` 选项，处理默认模型别名 |
| `locale/zh.json`、`locale/en.json` | 插件列表中的名称和描述 |
| `cordis.patch.yml` | DSH bundle 入口，插入 `llm-antigravity` 插件 |
| `test/` | `node:test` 单元测试 |

## 功能特性

- **本机 ACP 通信**：只与本机 `agy` 通信，不经过额外代理。
- **原生模型目录**：模型 ID、名称、排序来自 ACP；ACP 不可用时回退 `agy models`。
- **推理级别**：按模型读取 ACP `thought_level` 选项，填充 DSH 的推理级别选择器。
- **流式输出**：文本和思考内容分别以 `text-delta`、`reasoning-delta` 推送。
- **可取消**：中断生成时向 ACP 发送 `session/cancel`，并按配置的宽限期回收子进程。
- **用量上报**：ACP 返回 token 用量时同步给 DSH。
- **可配置**：可执行文件、工作目录、超时、缓存时长等均可在 DSH 设置中调整。

## 环境要求

- 在运行 DSH Host 的机器上安装 Antigravity CLI（`agy`），版本需支持 ACP 协议版本 1。安装后执行 `agy --help`，应能看到 `acp`、`models` 等子命令。
- DSH Host 进程能通过 `PATH` 找到 `agy`；否则在 **executable** 中填写可执行文件的完整路径。若终端里也找不到 `agy`，可先运行 `agy install` 配置环境路径。
- 使用与 DSH Host 相同的系统用户完成 agy 登录，并具备 Antigravity 访问权限。
- 若插件列表中的模型目录为空，先在终端执行 `agy models` 确认账号可用。

## 快速开始

1. 在 DSH Host 所在机器、以运行 DSH 的系统用户完成 agy 登录，并确认能列出模型（详见[认证 agy](#认证-agy)）：

   ```powershell
   agy acp --login
   agy models        # 输出为「模型 ID<TAB>显示名」
   ```

2. 在 DSH 中打开 **Plugins** > **Add plugin**，选择本目录（包含 `package.json` 的目录）。
3. 安装后如未自动启用，启用 **Antigravity 模型供应商** 插件行。
4. 在 DSH 的模型选择器中选择供应商 `antigravity`，再选择模型和推理级别。
5. 发送一条消息验证连通性。

> `agy acp --login` 必须直接在 DSH 之外的终端执行，DSH 聊天里无法完成登录流程。

## 认证 agy

插件本身不提供登录界面，也不会启动交互式终端。它在 ACP `initialize` 时声明 `clientCapabilities.auth.terminal = false`，只复用 `agy` 已保存的凭据。因此需要先在宿主机上完成一次外部认证：

```bash
agy acp --login
```

- 该命令让 `agy acp` 以交互方式完成 Google 登录，然后退出（帮助文本：*Log in with Google interactively, then exit (ACP terminal auth)*）。
- 登录凭据按系统用户保存，必须与运行 DSH Host 的用户一致；换用户或换机器后需要重新登录。
- 按终端提示在浏览器中完成授权即可，登录成功后命令自行结束。

登录后验证：

```bash
agy models
```

正常情况下会输出类似 `gemini-4-neon-high<TAB>Gemini 4 Neon (High)` 的模型列表。若命令成功且有输出，ACP 通常也能拿到同一账号的模型目录。

需要重新认证时（切换账号、凭据过期、权限变化）：

```bash
agy acp --login
agy models
```

然后让 DSH 的模型目录缓存失效：等待 **modelsCacheMs**（默认 5 分钟）过期，或临时设为 `0` 后重新打开模型选择器。认证状态不在缓存键中，只改账号不会自动刷新目录。

### 可选：authMethod

**authMethod** 一般留空。仅当 ACP 服务端要求显式认证方法时，才填写它通过 `initialize` 公布的精确方法 ID；插件会调用 ACP `authenticate`。当前观察到的 ID 有 `oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`，具体列表随 CLI 版本变化。填写了服务端未公布的方法会直接报 `AUTH` 错误。

### 升级 CLI

```bash
agy update
agy acp --help   # 确认仍支持 --login 和 ACP 相关参数
```

## 配置

安装后在 DSH 模型设置中选择 `antigravity`，编辑插件的 Antigravity 设置：

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| **executable** | `agy` | `agy` 命令或可执行文件完整路径，需对 DSH Host 可见。 |
| **cwd** | 空 | `agy acp` 与 `agy models` 的工作目录；留空使用 DSH Host 的工作目录，相对路径按 Host 工作目录解析。 |
| **model** | `gemini-4-neon-high` | 仅当请求未指定模型时使用的备用模型 ID。该 ID 不在 ACP 目录中时，会映射到 ACP 会话当前模型，但不会据此推断推理级别。 |
| **authMethod** | 空 | 可选的 ACP `authenticate` 方法 ID，见上文。 |
| **requestTimeoutMs** | `180000` | ACP 请求和模型发现的超时（毫秒，最小 1000）。 |
| **shutdownGraceMs** | `5000` | 等待 `agy` 正常退出后再强制终止的时间（毫秒，最小 100）。 |
| **modelsCacheMs** | `300000` | 模型目录缓存时长（毫秒）。设为 `0` 可禁用缓存。 |

这些设置标记为 volatile，保存后对后续请求生效，无需重启插件。缓存键由 **executable**、**cwd**、**authMethod** 组成，修改它们会让旧缓存失效；认证或账号变化不在缓存键中。

## 使用方法

1. 确认 `agy acp --login` 已完成，且 `agy models` 能列出模型。
2. 在 DSH 中把对话的模型供应商切换为 `antigravity`。
3. 在模型选择器中选择一个模型。列表直接来自 ACP；模型必须由当前 ACP 会话的模型选择器公开，否则请求会以 `MODEL_UNSUPPORTED` 失败，而不会静默改用服务端默认模型。
4. 需要时在 DSH 的推理级别选择器中选择级别（如 low / medium / high / xhigh）。可选值来自该模型的 ACP `thought_level` 选项；不选择时使用 ACP 的当前值。
5. 正常发起对话。插件会为这一轮生成启动独立的 `agy acp` 进程和 ACP 会话，把 system、历史消息和可用工具描述以文本形式写入提示，并流式回传文本与思考内容。
6. 中断生成会触发 ACP `session/cancel`；若子进程未在 **shutdownGraceMs** 内退出，会被强制终止。

因为每轮都是新 ACP 会话，多轮上下文由 DSH 重新拼进提示文本，而不是复用 agy 的原生会话。

## 工作原理

**模型发现**

1. 启动 `agy acp`，发送 `initialize`（协议版本 1）。
2. 如配置了 **authMethod**，校验并调用 `authenticate`。
3. 创建临时 ACP 会话，读取会话配置中的模型选择器。
4. 逐个切换模型，读取每个模型的 `thought_level` 选项，生成 DSH 推理级别。
5. 结果缓存 **modelsCacheMs**。ACP 任一步失败时回退 `agy models`；回退目录不包含推理级别。

**单次生成**

1. 启动 `agy acp` 并用同样的方式初始化、认证。
2. 调用 `session/new` 创建会话。
3. 通过 `session/set_config_option` 选择模型（及可选的推理级别）。
4. 发送 `session/prompt`，把 DSH 消息、system 和工具描述序列化为文本提示。
5. 消费 `session/update`（`agent_message_chunk`、`agent_thought_chunk`、`usage_update`），直至 `PromptResponse`。
6. 服务端声明支持时关闭 ACP 会话，然后回收子进程；`stopReason` 必须是 ACP 定义的合法值，否则报 `INVALID_RESPONSE`。

## 限制

- 只发送文本提示；图片和文件会被替换为 `[image attachment]`、`[file attachment]` 占位文字，不会上传附件。
- 工具名称和参数结构只作为文本写入提示。ACP 的工具执行没有桥接回 DSH，因此该供应商不会运行原生 DSH 工具。
- 只有 ACP `PromptResponse` 或 `usage_update` 包含输入/输出 token 数时才上报用量；ACP 的上下文窗口更新不等同于 token 用量。
- 模型出现在 `agy models` 或 ACP 目录中，不保证每个 ACP 会话都能选择它。
- 每轮生成启动一个新进程；高频对话会有额外的进程启动开销。
- 插件不处理登录，认证失败只能由外层用户重新执行 `agy acp --login`。

## 故障排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| `agy` 未找到 / 传输错误 | Host 的 `PATH` 中没有 `agy`，或 **cwd** 无效 | 将 **executable** 设为完整路径，确认 Host 进程能执行它，并检查 **cwd**。 |
| 需要认证 / `AUTH` | 未登录、凭据过期、用户不匹配 | 在 Host 机器上以同一用户执行 `agy acp --login`，再用 `agy models` 验证，然后清缓存或等待过期。 |
| 模型目录为空或过期 | ACP 认证失败、ACP 不可用、缓存未失效 | 先验证 `agy models`；必要时把 **modelsCacheMs** 设为 `0` 重新发现。 |
| `MODEL_UNSUPPORTED` | 所选模型未被当前 ACP 会话公开 | 从会话模型选择器中选择精确 ID；仅出现在 CLI 目录里不够。 |
| `UNSUPPORTED_REASONING_EFFORT` | 该模型没有这个 `thought_level` 选项 | 改选已公开的级别，或清除显式级别选择。 |
| `request timed out` | 模型发现或生成超时 | 调大 **requestTimeoutMs**，并确认网络与 `agy` 可用。 |
| `protocol version mismatch` | CLI 版本过旧 | 用 `agy update` 升级到支持 ACP v1 的版本。 |
| 响应校验错误 | `PromptResponse.stopReason` 非法或结构异常 | 升级 CLI 后重试。 |

## 开发与测试

项目是无构建步骤的纯 ESM 包：

```bash
pnpm install
pnpm test        # 等价于 node --test
```

测试覆盖 ACP 目录解析（模型/思考级别选项、去重、精确 ID 匹配、默认别名）以及插件注册与释放逻辑。

运行时依赖：`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`。插件通过 `cordis.patch.yml` 以 `llm-antigravity` 名称插入 DSH 的 `llm` 服务。

## 发布（维护者）

发布由 [`.github/workflows/publish.yml`](https://github.com/muou000/dsh-antigravity/blob/main/.github/workflows/publish.yml) 完成：

1. 更新版本号并提交，例如 `pnpm version patch`（会创建 commit 和 `v0.1.1` 标签），然后 `git push --follow-tags`。
2. 在 GitHub 上基于该标签创建 Release。
3. 工作流会安装依赖、运行测试、校验 Release 标签与 `package.json` 版本一致，然后执行 `npm publish --provenance`。

仓库需要配置 `NPM_TOKEN` secret：一个对 `@muou000` scope 有读写权限的 npm Granular Access Token（账号启用 2FA 时需允许 bypass 2FA）。首次发布成功后，推荐在 npm 包设置中配置 Trusted Publishing（GitHub Actions、仓库 `muou000/dsh-antigravity`、workflow `publish.yml`），然后删除 `NPM_TOKEN`；工作流检测不到该 secret 时会安装 npm ≥ 11.5.1 并改用 OIDC 发布。也可以先在 Actions 页手动运行该工作流并勾选 dry run 验证配置。

## English

A DeepSeek Harness (DSH) plugin that connects DSH to Google Antigravity through the local Antigravity CLI's ACP server (`agy acp`).

- Package: `@muou000/dsh-antigravity` (DSH bundle)
- Provider id: `antigravity`
- External requirement: `agy` with ACP protocol version 1
- References: [T3 Antigravity ACP support](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/acp/AntigravityAcpSupport.ts), [T3 native model/default-alias handling](https://github.com/pingdotgg/t3code/blob/d7cf8aaa8d4fbcbdd523b4f4bc86fda5c47b4a70/apps/server/src/provider/Layers/AntigravityProvider.ts)

### Overview

The plugin registers a configurable `antigravity` provider and implements a DSH `LlmAdapter`. Instead of calling an HTTP API, it spawns `agy acp` per generation and speaks JSON-RPC over stdio. ACP owns model ids, labels, and ordering. ACP `thought_level` options become DSH's separate reasoning-effort selector. If ACP discovery fails, the plugin falls back to `agy models`, preserving native ids without inferring reasoning levels.

| File | Purpose |
| --- | --- |
| `index.js` | Registers the provider, ACP client, streaming adapter, and settings |
| `model-catalog.js` | Parses ACP model/thought-level selectors and default alias resolution |
| `locale/*.json` | Plugin name and description |
| `cordis.patch.yml` | Bundle patch that inserts the `llm-antigravity` plugin |
| `test/` | `node:test` unit tests |

### Requirements

- Install the Antigravity CLI (`agy`) on the machine running the DSH Host; it must support ACP protocol version 1. `agy --help` should list `acp` and `models`.
- The Host must resolve `agy` from `PATH`, or set **executable** to the full path. Run `agy install` if the CLI is not on `PATH` yet.
- Authenticate as the same OS user that runs the DSH Host, with access to Antigravity.
- Verify with `agy models` if the model list is empty.

### Install and authenticate

```bash
agy acp --login   # interactive Google login, then exits (ACP terminal auth)
agy models        # should print "<model id><TAB><label>" lines
```

Then in DSH: **Plugins** > **Add plugin**, select this directory (the one containing `package.json`), and enable **Antigravity model provider** if needed. In the model picker, choose provider `antigravity`.

The plugin never opens a login flow: it initializes ACP with `clientCapabilities.auth.terminal = false` and only reuses credentials already saved by `agy`. Run `agy acp --login` in a normal terminal on the Host machine, under the same system user. After re-authenticating, expire the model cache by waiting for **modelsCacheMs** or setting it to `0`.

**authMethod** is usually blank. Set it only when the ACP server requires an explicit method that it advertises during `initialize` (`oauth-personal`, `oauth-business`, `gemini-api-key`, and `agent-platform` have been observed; the list varies by CLI version).

### Configure

| Setting | Default | Description |
| --- | --- | --- |
| **executable** | `agy` | `agy` command or full path visible to the DSH Host. |
| **cwd** | empty | Working directory for `agy acp` and `agy models`; empty uses the Host working directory. Relative paths resolve against it. |
| **model** | `gemini-4-neon-high` | Fallback id only when a request specifies none. If absent from the ACP catalog it aliases the ACP session's current model, without inferring an effort. |
| **authMethod** | empty | Optional ACP `authenticate` method id. |
| **requestTimeoutMs** | `180000` | ACP request and discovery timeout (ms, min 1000). |
| **shutdownGraceMs** | `5000` | Grace period before terminating `agy` (ms, min 100). |
| **modelsCacheMs** | `300000` | Model catalog cache duration (ms); `0` disables caching. |

Settings are volatile and apply to subsequent requests. The cache key is **executable** + **cwd** + **authMethod**; authentication changes are not part of it.

### Usage

1. Complete `agy acp --login` and confirm `agy models` works.
2. Select provider `antigravity` for the conversation.
3. Pick a model from the ACP-owned list. The model must be exposed by the current ACP session; otherwise the request fails with `MODEL_UNSUPPORTED` instead of silently using the server default.
4. Optionally pick a DSH reasoning effort exposed by that model's ACP `thought_level` options.
5. Send a message. Each generation starts a fresh `agy acp` process and ACP session; DSH history, system prompt, and tool descriptions are serialized into the prompt text, and text/reasoning stream back.
6. Aborting sends ACP `session/cancel`; the child is terminated after **shutdownGraceMs** if it does not exit.

### Limitations

- Text prompts only. Images and files become `[image attachment]` / `[file attachment]` placeholders.
- Tools are described in the prompt as text, but ACP tool execution is not bridged to DSH, so native DSH tools do not run.
- Token usage is reported only when ACP supplies input/output token counts; context-window updates are not usage.
- A model in `agy models` or the ACP catalog is not guaranteed to be selectable in every ACP session.
- Each turn starts a new process; no native agy session continuity across turns.

### Troubleshooting

- **`agy` not found / transport error**: set **executable** to the full path, verify **cwd**, and ensure the Host process can execute it.
- **Authentication required / `AUTH`**: run `agy acp --login` as the Host user, verify `agy models`, then clear or expire the model cache.
- **Empty or stale catalog**: verify `agy models`; set **modelsCacheMs** to `0` if needed.
- **`MODEL_UNSUPPORTED`**: choose an exact id exposed by the ACP session's model selector.
- **`UNSUPPORTED_REASONING_EFFORT`**: choose an exposed effort or clear the explicit selection.
- **Timeout**: increase **requestTimeoutMs** and check `agy` availability.
- **Protocol or response validation error**: update the CLI with `agy update` so it supports ACP v1 and returns a valid `PromptResponse.stopReason`.

### Development

Plain ESM, no build step:

```bash
pnpm install
pnpm test   # node --test
```

## Publishing

Maintainers bump the version (`pnpm version patch`), push the tag, and create a GitHub Release. The `Publish to npm` workflow runs tests, checks that the release tag matches `package.json`, and publishes with `npm publish --provenance`. Add an `NPM_TOKEN` repository secret containing an npm granular access token with read/write access to the `@muou000` scope (allow 2FA bypass if the account requires 2FA). After the first publish, configure npm Trusted Publishing for this repository and workflow, then delete `NPM_TOKEN`; without the secret the workflow installs npm >= 11.5.1 and publishes with OIDC. Use the manual workflow dispatch with the dry-run option to validate the setup first.
