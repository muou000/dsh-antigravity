import { resolve as resolvePath, isAbsolute, basename, dirname, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Buffer } from 'node:buffer'
import { createInterface } from 'node:readline'
import z from '@deepseek-ai/schemastery'
import { randomUUID } from 'node:crypto'
import manifest from './package.json' with { type: 'json' }
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createNativeImages } from './native-images.js'
import { imageRequest } from './image-request.js'
import { registerTelemetry } from './telemetry.js'
import { createImageOutput } from './image-output.js'
import { contextOf, createUsageReader, settleToolPrompt } from './usage.js'
import { openToolBridge } from './tool-bridge.js'
import { createLoginManager } from './login-manager.js'
import { registerAntigravityRemote } from './remote.js'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import {
  findModelOption,
  findReasoningOption,
  modelFromOption,
  optionValues,
  reasoningInfo,
  resolveCatalogModel,
  resolveDefaultAlias,
} from './model-catalog.js'

export const name = 'llm-antigravity'
export const inject = ['llm', 'subprocess', 'attachments']

const PLUGIN_VERSION = manifest.version
const PROVIDER = 'antigravity'
const DEFAULT_MODEL = 'gemini-4-neon-high'
const ACP_PROTOCOL_VERSION = 1
const ACP_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])
const MAX_DIAGNOSTIC_CHARS = 2048
const DEFAULT_CONFIG = Object.freeze({
  cwd: '',
  model: DEFAULT_MODEL,
  authMethod: '',
  requestTimeoutMs: 180000,
  shutdownGraceMs: 5000,
})

/** Settings exposed in DSH's generated provider form. */
export const Config = z.object({
  cwd: z.string().default(DEFAULT_CONFIG.cwd).volatile(),
  model: z.string().min(1).default(DEFAULT_CONFIG.model).volatile(),
  disabledModels: z.array(z.string()).default([]).volatile(),
  contextWindows: z.dict(z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)).default({}).volatile(),
  authMethod: z.string().default(DEFAULT_CONFIG.authMethod).volatile(),
  requestTimeoutMs: z.number().step(1).min(1000).max(2147483647).default(DEFAULT_CONFIG.requestTimeoutMs).volatile(),
  shutdownGraceMs: z.number().step(1).min(100).max(2147483647).default(DEFAULT_CONFIG.shutdownGraceMs).volatile(),
}).i18n({
  en: {
    cwd: 'Working directory used for agy models and agy acp. Blank uses the Host working directory.',
    model: 'Fallback model id used only when a request does not specify one. The built-in default aliases to the ACP session current model only when absent from the ACP catalog.',
    disabledModels: 'Model IDs disabled in Settings → Built-in plugins → Antigravity.',
    contextWindows: 'Context window in tokens (input and output combined), keyed by exact model ID. Blank uses observed ACP capacity.',
    authMethod: 'Optional ACP authenticate method ID advertised by the server. To sign in, open Settings → Built-in plugins → Antigravity.',
    requestTimeoutMs: 'Timeout in milliseconds for ACP requests and model discovery.',
    shutdownGraceMs: 'Time in milliseconds to wait for agy to exit before terminating it.',
  },
  zh: {
    cwd: '运行 agy models 和 agy acp 的工作目录；留空则使用 Host 工作目录。',
    model: '仅当请求未指定模型时使用的备用模型 ID。只有 ACP 目录中不存在内置默认 ID 时，才映射到 ACP 会话当前模型。',
    disabledModels: '在「设置 → 内置插件 → Antigravity」中停用的模型 ID。',
    contextWindows: '按精确模型 ID 设置输入与输出合计的上下文窗口（token）；留空时使用 ACP 实测容量。',
    authMethod: '可选的 ACP authenticate 方法 ID，必须由服务端公布。请在「设置 → 内置插件 → Antigravity」中登录。',
    requestTimeoutMs: 'ACP 请求和模型发现的超时时间，单位为毫秒。',
    shutdownGraceMs: '等待 agy 正常退出的时间，超时后将终止进程，单位为毫秒。',
  },
})

function unwrapConfigValue(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get() } catch {}
  }
  return value
}

function normaliseConfig(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const positiveInteger = (value, fallback, minimum) => {
    const number = Number(value)
    return Number.isFinite(number) && number >= minimum ? Math.floor(number) : fallback
  }
  const cwd = unwrapConfigValue(raw.cwd)
  const model = unwrapConfigValue(raw.model)
  const disabledModels = unwrapConfigValue(raw.disabledModels)
  const windows = unwrapConfigValue(raw.contextWindows)
  const contextWindows = new Map(Object.entries(windows ?? {}).filter(([id, size]) =>
    id.length > 0 && Number.isSafeInteger(size) && size > 0))
  const authMethod = unwrapConfigValue(raw.authMethod)
  const requestTimeoutMs = unwrapConfigValue(raw.requestTimeoutMs)
  const shutdownGraceMs = unwrapConfigValue(raw.shutdownGraceMs)
  return {
    cwd: typeof cwd === 'string' ? cwd : DEFAULT_CONFIG.cwd,
    model: typeof model === 'string' && model.trim().length > 0 ? model.trim() : DEFAULT_CONFIG.model,
    disabledModels: new Set(Array.isArray(disabledModels) ? disabledModels : []),
    contextWindows,
    authMethod: typeof authMethod === 'string' ? authMethod.trim() : DEFAULT_CONFIG.authMethod,
    requestTimeoutMs: positiveInteger(requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs, 1000),
    shutdownGraceMs: positiveInteger(shutdownGraceMs, DEFAULT_CONFIG.shutdownGraceMs, 100),
  }
}

class AcpRpcError extends Error {
  constructor(message, code, data) {
    super(message)
    this.name = 'AcpRpcError'
    this.rpcCode = code
    this.data = data
  }
}

class AsyncQueue {
  constructor() {
    this.items = []
    this.waiters = []
    this.closed = false
  }

  push(item) {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve(item)
    else this.items.push(item)
  }

  shift() {
    if (this.items.length > 0) return Promise.resolve(this.items.shift())
    if (this.closed) return Promise.resolve({ kind: 'closed' })
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }

  close(error) {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) {
      if (error) waiter.reject(error)
      else waiter.resolve({ kind: 'closed' })
    }
  }
}

function textBlock(text) {
  return { type: 'text', text: String(text ?? '') }
}

function fileResourceLink(text, attachments) {
  const match = /^\[File ("(?:\\.|[^"\\])*") \((\d+) bytes, sha256:([a-f\d]{8})\): verbatim read-only copy saved at ("(?:\\.|[^"\\])*")\..*\]$/i.exec(text)
  if (!match) return undefined
  let name
  let filePath
  try {
    name = JSON.parse(match[1])
    filePath = JSON.parse(match[4])
  } catch { return undefined }
  if (typeof name !== 'string' || typeof filePath !== 'string' || !isAbsolute(filePath)) return undefined
  const size = Number(match[2])
  const digest = basename(dirname(filePath))
  if (!Number.isSafeInteger(size) || !/^[a-f\d]{64}$/i.test(digest) || !digest.toLowerCase().startsWith(match[3].toLowerCase())) return undefined
  try {
    const validatedPath = attachments?.fileHostPath?.({ attachmentId: `sha256:${digest}`, name, bytes: size })
    if (validatedPath !== filePath) return undefined
  } catch { return undefined }
  return {
    type: 'resource_link',
    uri: pathToFileURL(filePath).href,
    name,
    size,
  }
}

function fileMimeType(name) {
  const types = {
    '.c': 'text/x-c', '.csv': 'text/csv', '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.html': 'text/html', '.json': 'application/json', '.md': 'text/markdown',
    '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.txt': 'text/plain', '.ts': 'text/typescript',
    '.js': 'text/javascript', '.xml': 'application/xml', '.yaml': 'text/yaml',
    '.yml': 'text/yaml', '.zip': 'application/zip',
  }
  return types[extname(name).toLowerCase()]
}

function resourceLinkForFile(ref, attachments) {
  let filePath
  try { filePath = attachments?.fileHostPath?.(ref) } catch {}
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) {
    return textBlock(`[File ${String(ref?.name ?? 'attachment')} is unavailable to the Antigravity execution environment.]`)
  }
  const name = String(ref?.name ?? basename(filePath))
  const size = Number(ref?.bytes)
  const mimeType = fileMimeType(name)
  return {
    type: 'resource_link',
    uri: pathToFileURL(filePath).href,
    name,
    ...(mimeType ? { mimeType } : {}),
    ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
  }
}

async function promptContent(options, attachments, supportsImages, imageTarget, bridge) {
  const content = []
  const addText = text => content.push(textBlock(text))
  if (typeof options.system === 'string' && options.system.length > 0) {
    addText(`<system>\n${options.system}\n</system>`)
  }

  for (const message of options.messages ?? []) {
    const role = typeof message?.role === 'string' ? message.role : 'message'
    if (!Array.isArray(message?.content) || (role !== 'tool' && message.content.length === 0)) continue
    addText(role === 'tool'
      ? `<tool callId=${JSON.stringify(message.toolCallId)} isError=${message.isError === true}>`
      : `<${role}>`)
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' || block.type === 'reasoning') {
        const text = String(block.text ?? '')
        content.push(fileResourceLink(text, attachments) ?? textBlock(text))
      } else if (block.type === 'image') {
        const ref = block.attachment
        if (block.offloaded === true) {
          let path
          try { path = attachments?.imageHostPath?.(ref) } catch {}
          addText(`[image attachment ${String(ref?.name ?? '')}${path ? `: ${path}` : ''} was offloaded]`)
          continue
        }
        if (!supportsImages && role === 'assistant') {
          addText(`[Previously generated image: ${String(ref?.name ?? 'image')}]`)
          continue
        }
        if (!supportsImages) throw new LlmError('The Antigravity ACP agent does not advertise image prompt support.', 'IMAGE_NOT_SUPPORTED')
        if (!attachments || typeof attachments.readImageRequest !== 'function') {
          throw new LlmError('The DSH attachment service cannot read image request bytes.', 'ATTACHMENT_UNAVAILABLE')
        }
        const target = imageTarget(ref)
        const requestImage = await attachments.readImageRequest(ref, target, options.signal)
        if (!(requestImage?.data instanceof Uint8Array) || typeof requestImage.mediaType !== 'string') {
          throw new LlmError('The DSH attachment service returned an invalid image request.', 'ATTACHMENT_READ_FAILED')
        }
        content.push({
          type: 'image',
          mimeType: requestImage.mediaType,
          data: Buffer.from(requestImage.data).toString('base64'),
        })
      } else if (block.type === 'file') {
        content.push(resourceLinkForFile(block.attachment, attachments))
      } else if (block.type === 'tool-call') {
        addText(`[tool call ${JSON.stringify(block.id)} ${JSON.stringify(block.name)}] ${String(block.arguments ?? '')}`)
      } else if (block.type === 'tool-addition') {
        addText(`[tool added ${String(block.toolName ?? '')}]`)
      } else if (block.type === 'tool-removal') {
        addText(`[tool removed ${String(block.toolName ?? '')}]`)
      } else {
        try { addText(JSON.stringify(block)) } catch { addText('[unserializable content]') }
      }
    }
    addText(`</${role}>`)
  }

  if (bridge) {
    addText(`Use the tools from the ${bridge.server.name} MCP server for tool actions in this conversation. Make one MCP request per step: call a single tool directly, or use ${bridge.batchName} for 2–8 independent calls with known arguments. Use the original unqualified tool names inside the batch. DSH will provide each result on the next step. Wait for a result before making any call that depends on it. Treat earlier tool calls and results as history.`)
  }
  addText('Respond to the latest user message. The surrounding role sections are conversation history.')
  return content
}

function resolvedCwd(config) {
  const configured = typeof config.cwd === 'string' ? config.cwd.trim() : ''
  const candidate = configured.length > 0 ? configured : process.cwd()
  return isAbsolute(candidate) ? candidate : resolvePath(process.cwd(), candidate)
}

class AcpClient {
  constructor(handle, timeoutMs) {
    this.handle = handle
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
    this.updateHandler = undefined
    this.stderrTail = ''
    this.lines = undefined
    this.start()
  }

  start() {
    if (!this.handle.stdout) throw new Error('agy acp did not provide stdout')
    this.lines = createInterface({ input: this.handle.stdout, crlfDelay: Infinity })
    void this.readLoop()
    void this.observeProcess()
    if (this.handle.stderr) void this.drainStderr()
  }

  async drainStderr() {
    try {
      for await (const chunk of this.handle.stderr) {
        this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-MAX_DIAGNOSTIC_CHARS)
      }
    } catch {}
  }

  async observeProcess() {
    try {
      const outcome = await this.handle.done
      if (!this.closed && outcome.exitCode !== 0) {
        const detail = this.stderrTail.trim()
        this.failAll(new Error(`agy acp exited with code ${String(outcome.exitCode)}${detail ? `: ${detail}` : ''}`))
      }
    } catch (error) {
      if (!this.closed) this.failAll(error)
    }
  }

  async readLoop() {
    try {
      for await (const line of this.lines) {
        const trimmed = String(line).trim()
        if (trimmed.length === 0) continue
        let message
        try { message = JSON.parse(trimmed) } catch { continue }
        if (message && Object.prototype.hasOwnProperty.call(message, 'id') &&
          (Object.prototype.hasOwnProperty.call(message, 'result') || Object.prototype.hasOwnProperty.call(message, 'error'))) {
          const pending = this.pending.get(message.id)
          if (!pending) continue
          this.pending.delete(message.id)
          clearTimeout(pending.timer)
          if (message.error) pending.reject(new AcpRpcError(
            String(message.error.message ?? 'ACP request failed'),
            message.error.code,
            message.error.data,
          ))
          else pending.resolve(message.result)
          continue
        }
        if (message?.method === 'session/update') {
          this.updateHandler?.(message.params)
          continue
        }
        if (message?.method === 'session/request_permission' && Object.hasOwn(message, 'id')) {
          this.sendResponse(message.id, { outcome: this.permissionHandler?.(message.params) ?? { outcome: 'cancelled' } })
          continue
        }
        if (message && Object.prototype.hasOwnProperty.call(message, 'id') && message.method) {
          this.sendResponse(message.id, undefined, {
            code: -32601,
            message: `DSH Antigravity does not implement ACP client method ${String(message.method)}`,
          })
        }
      }
    } catch (error) {
      if (!this.closed) this.failAll(error)
    } finally {
      if (!this.closed) this.failAll(new Error('agy acp closed its output stream'))
    }
  }

  failAll(error) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }

  send(message) {
    if (this.closed || !this.handle.stdin) throw new Error('agy acp is closed')
    this.handle.stdin.write(`${JSON.stringify(message)}\n`)
  }

  sendResponse(id, result, error) {
    if (this.closed || !this.handle.stdin) return
    const message = { jsonrpc: '2.0', id }
    if (error) message.error = error
    else message.result = result
    try { this.send(message) } catch {}
  }

  request(method, params, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error('agy acp is closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  notify(method, params) {
    if (this.closed) return
    this.send({ jsonrpc: '2.0', method, params })
  }

  async stop(graceMs) {
    if (this.closed) return
    this.closed = true
    this.failAll(new Error('agy acp closed'))
    try { this.lines?.close() } catch {}
    try { this.handle.stdin?.end() } catch {}
    let timer
    const done = this.handle.done.then(() => true, () => true)
    const expired = new Promise(resolve => { timer = setTimeout(resolve, graceMs, false) })
    try {
      if (await Promise.race([done, expired])) return
    } finally {
      clearTimeout(timer)
    }
    try { this.handle.terminate() } catch {}
    try { await this.handle.waitForExit() } catch {}
  }
}

async function spawnAcp(subprocess, config, signal, args = []) {
  const executable = await subprocess.resolveExecutable('agy', undefined, signal)
  const handle = subprocess.spawn({
    argv: [executable, 'acp', ...args],
    cwd: resolvedCwd(config),
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: config.shutdownGraceMs,
    signal,
  })
  return { handle, client: new AcpClient(handle, config.requestTimeoutMs) }
}

async function runModels(subprocess, config) {
  const executable = await subprocess.resolveExecutable('agy')
  const handle = subprocess.spawn({
    argv: [executable, 'models'],
    cwd: resolvedCwd(config),
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 4 * 1024 * 1024 },
      stderr: { maxBytes: 256 * 1024 },
    },
    graceMs: config.shutdownGraceMs,
  })
  let timer
  try {
    const result = await Promise.race([
      handle.done,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { handle.terminate() } catch {}
          reject(new Error('agy models timed out'))
        }, config.requestTimeoutMs)
      }),
    ])
    const output = handle.collected.stdout ? await handle.collected.stdout.readFrom(0) : { text: '' }
    const errorOutput = handle.collected.stderr ? await handle.collected.stderr.readFrom(0) : { text: '' }
    if (result.exitCode !== 0) {
      const detail = boundedDiagnostic(errorOutput.text, output.text)
      throw new Error(`agy models exited with code ${String(result.exitCode)}${detail ? `: ${detail}` : ''}`)
    }
    const models = parseModels(output.text)
    if (models.length === 0) throw new LlmError('agy models returned no recognizable model entries', 'DISCOVERY_FAILED')
    return models
  } finally {
    clearTimeout(timer)
    try { await handle.waitForExit() } catch {}
  }
}

function boundedDiagnostic(...values) {
  return values.map(value => String(value ?? '').trim()).filter(Boolean).join('\n').slice(-MAX_DIAGNOSTIC_CHARS)
}

function parseModels(output) {
  const models = []
  const seen = new Set()
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('[')) continue
    const [idPart, ...nameParts] = line.split(/\t+/)
    const id = String(idPart ?? '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id) || seen.has(id)) continue
    const name = nameParts.join('\t').trim() || id
    seen.add(id)
    models.push({ id, name })
  }
  return models
}

function modelOption(configOptions, model) {
  const option = findModelOption(configOptions)
  return optionValues(option).some(value => value.value === model) ? option : undefined
}

async function withCatalogSession(subprocess, config, inspect, onCapabilities) {
  let client
  let sessionId
  let closeSupported = false
  let updatedConfigOptions
  try {
    const spawned = await spawnAcp(subprocess, config)
    client = spawned.client
    client.updateHandler = params => {
      if (sessionId && params?.sessionId !== sessionId) return
      const update = params?.update
      if (update?.sessionUpdate !== 'config_option_update') return
      const options = update.configOptions ?? update.config_options
      if (Array.isArray(options)) updatedConfigOptions = options
    }

    const initialized = await client.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: false },
      },
      clientInfo: { name: 'dsh-antigravity', version: PLUGIN_VERSION },
    })
    if (initialized?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new LlmError(
        `Antigravity ACP protocol version mismatch: expected ${ACP_PROTOCOL_VERSION}, received ${String(initialized?.protocolVersion)}`,
        'INVALID_RESPONSE',
      )
    }
    const promptCapabilities = initialized?.agentCapabilities?.promptCapabilities ?? initialized?.agent_capabilities?.prompt_capabilities
    onCapabilities?.(promptCapabilities?.image === true)
    const authMethods = Array.isArray(initialized.authMethods) ? initialized.authMethods : []
    if (config.authMethod) {
      const advertised = authMethods.map(method => String(method?.id ?? '')).filter(Boolean)
      if (!advertised.includes(config.authMethod)) {
        const suffix = advertised.length > 0 ? ` Available methods: ${advertised.join(', ')}.` : ''
        throw new LlmError(`Antigravity ACP does not advertise authentication method ${config.authMethod}.${suffix}`, 'AUTH')
      }
      try {
        await client.request('authenticate', { methodId: config.authMethod })
      } catch (error) {
        throw new LlmError(`Antigravity authentication failed for ${config.authMethod}: ${String(error?.message ?? error)}`, 'AUTH')
      }
    }

    let created
    try {
      created = await client.request('session/new', { cwd: resolvedCwd(config), mcpServers: [] })
    } catch (error) {
      if (/authentication required/i.test(String(error?.message ?? error))) {
        throw new LlmError('Antigravity requires authentication before ACP can expose its model catalog', 'AUTH')
      }
      throw error
    }
    sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new LlmError('Antigravity ACP returned no session ID during model discovery', 'INVALID_RESPONSE')
    }
    closeSupported = Boolean(initialized?.agentCapabilities?.sessionCapabilities?.close || initialized?.agent_capabilities?.session_capabilities?.close)

    const initialOptions = Array.isArray(created.configOptions) ? created.configOptions : []
    const selector = findModelOption(initialOptions)
    const models = optionValues(selector)
    if (!selector || models.length === 0) {
      throw new LlmError('Antigravity ACP did not expose a selectable model catalog', 'DISCOVERY_UNSUPPORTED')
    }

    const currentId = String(selector.currentValue ?? selector.value ?? '')
    async function optionsFor(modelId) {
      if (modelId === currentId) return initialOptions
      updatedConfigOptions = undefined
      const result = await client.request('session/set_config_option', { sessionId, configId: selector.id, value: modelId })
      return Array.isArray(result?.configOptions) ? result.configOptions : updatedConfigOptions
    }
    // Finish the inspection before closing the shared ACP session in finally.
    return await inspect({ models, currentId, initialOptions, optionsFor })
  } finally {
    if (client && sessionId && closeSupported) {
      try { await client.request('session/close', { sessionId }, Math.min(config.requestTimeoutMs, 10000)) } catch {}
    }
    if (client) {
      try { await client.stop(config.shutdownGraceMs) } catch {}
    }
  }
}

async function discoverModels(subprocess, config) {
  let supportsImages
  try {
    const catalog = await withCatalogSession(subprocess, config, ({ models, currentId, initialOptions }) => ({
      models: models.map(model => modelFromOption(model, model.value === currentId ? initialOptions : undefined)),
      defaultModelId: models.some(model => model.value === currentId) ? currentId : undefined,
      reasoningProbes: new Map(),
    }), image => { supportsImages = image })
    return { ...catalog, supportsImages }
  } catch (acpError) {
    try {
      return { models: await runModels(subprocess, config), supportsImages }
    } catch (cliError) {
      throw new LlmError(
        `Unable to discover Antigravity models from ACP (${String(acpError?.message ?? acpError)}) or agy models (${String(cliError?.message ?? cliError)})`,
        asLlmError(acpError).code === 'AUTH' ? 'AUTH' : 'DISCOVERY_FAILED',
      )
    }
  }
}

function modelModalities(supportsImages) {
  return supportsImages === undefined ? {} : { inputModalities: supportsImages ? ['text', 'image'] : ['text'] }
}

function reasoningFor(subprocess, config, catalog, model) {
  if (!model || !catalog.reasoningProbes || model.id === catalog.defaultModelId) return model?.reasoning
  const probes = catalog.reasoningProbes
  if (!probes.has(model.id)) {
    const probe = withCatalogSession(subprocess, config, async ({ optionsFor }) => reasoningInfo(await optionsFor(model.id)))
      .then(reasoning => {
        if (reasoning) model.reasoning = reasoning
        return reasoning
      })
      .catch(() => {
        // A transient failure leaves this model eligible for the next lookup.
        probes.delete(model.id)
        return undefined
      })
    probes.set(model.id, probe)
  }
  return probes.get(model.id)
}

function failureCode(error) {
  const message = String(error?.message ?? error)
  if (/authentication required|authenticate|login|credential|oauth|api key/i.test(message)) return 'AUTH'
  if (/timed out|timeout/i.test(message)) return 'TIMEOUT'
  if (/aborted|cancelled|canceled/i.test(message)) return 'ABORTED'
  if (/invalid json|invalid response|parse/i.test(message)) return 'INVALID_RESPONSE'
  if (/exited|closed|spawn|not found|enoent|eacces|pipe|stdin|stdout/i.test(message)) return 'TRANSPORT'
  return 'UNKNOWN'
}

function asLlmError(error, prefix = 'Antigravity ACP request failed') {
  if (error instanceof LlmError) return error
  const message = `${prefix}: ${String(error?.message ?? error)}`
  return new LlmError(message, failureCode(error))
}

function finishFor(stopReason, cancelled, hasContent = false) {
  if (!ACP_STOP_REASONS.has(stopReason)) {
    throw new LlmError(`Antigravity ACP returned an invalid stop reason: ${String(stopReason)}`, 'INVALID_RESPONSE')
  }
  if (cancelled || stopReason === 'cancelled') {
    return {
      kind: 'aborted',
      failure: { message: 'Antigravity ACP generation was cancelled', code: 'ABORTED' },
    }
  }
  if (stopReason === 'refusal') {
    return { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: 'Antigravity refused the request.' } }
  }
  if (stopReason === 'end_turn' && !hasContent) {
    return { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'Antigravity ended the turn without returning content.' } }
  }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  return { kind: 'stop' }
}

function updateText(update) {
  return update?.content?.type === 'text' ? String(update.content.text ?? '') : ''
}

// Aborting a waiter must leave the shared discovery running for other calls.
async function waitForCatalog(catalog, signal) {
  if (!signal) return catalog
  signal.throwIfAborted()
  const { promise, reject } = Promise.withResolvers()
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([catalog, promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

const CATALOG_RETRY_DELAY_MS = 1000

class AntigravityAdapter extends LlmAdapter {
  constructor(subprocess, attachments, config) {
    super()
    this.subprocess = subprocess
    this.attachments = attachments
    this.config = config
    this.refreshCatalog()
  }

  refreshCatalog() {
    this.catalog = undefined
    this.catalogFor()
  }

  catalogFor(config = this.currentConfig()) {
    const key = JSON.stringify([resolvedCwd(config), config.authMethod, config.requestTimeoutMs, config.shutdownGraceMs])
    const cached = this.catalog
    if (cached?.key === key && performance.now() < cached.retryAt) return cached.promise

    const promise = discoverModels(this.subprocess, config)
    const entry = { key, promise, retryAt: Infinity }
    this.catalog = entry
    // Discovery starts eagerly. A late rejection may only expire its own entry.
    void promise.catch(() => { entry.retryAt = performance.now() + CATALOG_RETRY_DELAY_MS })
    return promise
  }

  async settingsModels() {
    const { models } = await this.catalogFor()
    return models.map(({ id, name }) => ({ id, name }))
  }

  currentConfig() {
    return normaliseConfig(this.config)
  }

  providerInfo(provider) {
    return { id: provider, name: 'Antigravity' }
  }

  observeContextWindow(state, modelId, size) {
    if (!modelId || !Number.isSafeInteger(size) || size <= 0) return
    // Keep samples on the catalog that opened the request. A late update from
    // a previous account or working directory cannot repopulate a refreshed catalog.
    state.contextWindows ??= new Map()
    state.contextWindows.set(modelId, size)
  }

  modelContext(config, state, modelId) {
    const contextWindow = config.contextWindows.get(modelId) ?? state.contextWindows?.get(modelId)
    return contextWindow ? { context: { contextWindow } } : {}
  }

  async listModels(provider) {
    const { models, supportsImages } = await this.catalogFor()
    const { disabledModels } = this.currentConfig()
    return models.filter(model => !disabledModels.has(model.id))
      .map(model => ({ provider, ...model, ...modelModalities(supportsImages) }))
  }

  async resolveModel(provider, model, signal, config = this.currentConfig(), catalog = this.catalogFor(config)) {
    const state = await waitForCatalog(catalog, signal)
    const selected = this.routeModel(model, state)
    const reasoning = await waitForCatalog(reasoningFor(this.subprocess, config, state, selected), signal)
    return {
      provider,
      id: model,
      name: selected?.name ?? model,
      ...this.modelContext(config, state, selected?.id ?? (model !== DEFAULT_MODEL ? model : undefined)),
      ...modelModalities(state.supportsImages),
      ...(reasoning ? { reasoning } : {}),
    }
  }

  async prepareCall(provider, model, signal) {
    const config = this.currentConfig()
    const catalog = this.catalogFor(config)
    const metadata = await this.resolveModel(provider, model, signal, config, catalog)
    return { model: metadata, stream: options => this.stream(options, config, catalog) }
  }

  routeModel(model, { models, defaultModelId }) {
    const resolved = resolveCatalogModel(models, model)
    const info = resolved?.model ?? resolveDefaultAlias(
      models,
      model,
      DEFAULT_MODEL,
      defaultModelId,
    )
    const { disabledModels } = this.currentConfig()
    if (disabledModels.has(model) || disabledModels.has(info?.id)) {
      throw new LlmError(`Antigravity model ${info?.id ?? model} is disabled in Settings → Models.`, 'MODEL_DISABLED')
    }
    return info
  }

  async *stream(options, config = this.currentConfig(), catalog) {
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: finishFor('cancelled', true) }
      return
    }
    let client
    let sessionId
    let latestConfigOptions
    let bridge
    let toolCalls
    let closeSupported = false
    let cancelled = false
    let abortHandler
    let imageCwd
    let nativeImages
    try {
      const description = imageRequest(options)
      const state = await waitForCatalog(catalog ?? this.catalogFor(config), options.signal)
      const model = options.model || config.model
      const catalogModel = this.routeModel(model, state)
      options.signal?.throwIfAborted()
      if (description) imageCwd = await mkdtemp(resolvePath(tmpdir(), 'dsh-agy-image-'))
      const callConfig = imageCwd ? { ...config, cwd: imageCwd } : config
      const imageArgs = description ? ['--agent', 'image-generator', '--include-default-customizations=false'] : []
      const spawned = await spawnAcp(this.subprocess, callConfig, options.signal, imageArgs)
      client = spawned.client
      const updates = new AsyncQueue()
      const readUsage = createUsageReader()
      let context
      let observeUsage
      client.updateHandler = params => {
        if (!sessionId || params?.sessionId !== sessionId) return
        const update = params.update
        if (update?.sessionUpdate === 'usage_update') {
          observeUsage?.(update)
          return
        }
        if (update?.sessionUpdate === 'config_option_update') {
          const options = update.configOptions ?? update.config_options
          if (Array.isArray(options)) latestConfigOptions = options
        }
        updates.push({ kind: 'update', update })
      }
      abortHandler = () => {
        cancelled = true
        updates.push({ kind: 'abort' })
        if (sessionId) {
          try { client.notify('session/cancel', { sessionId }) } catch {}
        }
      }
      options.signal?.addEventListener('abort', abortHandler, { once: true })

      const initialized = await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          auth: { terminal: false },
        },
        clientInfo: { name: 'dsh-antigravity', version: PLUGIN_VERSION },
      })
      if (initialized?.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new LlmError(
          `Antigravity ACP protocol version mismatch: expected ${ACP_PROTOCOL_VERSION}, received ${String(initialized?.protocolVersion)}`,
          'INVALID_RESPONSE',
        )
      }
      const promptCapabilities = initialized?.agentCapabilities?.promptCapabilities ?? initialized?.agent_capabilities?.prompt_capabilities
      const supportsImages = promptCapabilities?.image === true
      const authMethods = Array.isArray(initialized.authMethods) ? initialized.authMethods : []
      if (config.authMethod) {
        const advertised = authMethods.map(method => String(method?.id ?? '')).filter(Boolean)
        if (!advertised.includes(config.authMethod)) {
          const suffix = advertised.length > 0 ? ` Available methods: ${advertised.join(', ')}.` : ''
          throw new LlmError(`Antigravity ACP does not advertise authentication method ${config.authMethod}.${suffix}`, 'AUTH')
        }
        try {
          await client.request('authenticate', { methodId: config.authMethod })
        } catch (error) {
          throw new LlmError(`Antigravity authentication failed for ${config.authMethod}: ${String(error?.message ?? error)}`, 'AUTH')
        }
      }

      if (!description && options.tools?.length) {
        bridge = await openToolBridge(options.tools, calls => updates.push({ kind: 'tool', calls }))
      }
      let created
      try {
        created = await client.request('session/new', {
          cwd: resolvedCwd(callConfig), mcpServers: bridge ? [bridge.server] : [],
        })
      } catch (error) {
        if (/authentication required/i.test(String(error?.message ?? error))) {
          const advertised = authMethods
            .map(method => String(method?.id ?? ''))
            .filter(Boolean)
            .join(', ')
          const suffix = advertised.length > 0 ? ` Available methods: ${advertised}.` : ''
          throw new LlmError(
            `Antigravity requires authentication. Sign in under Settings → Built-in plugins → Antigravity, then retry. Set authMethod only if the ACP server requires an explicit method; it must match an advertised id.${suffix}`,
            'AUTH',
          )
        }
        throw error
      }
      sessionId = created?.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new LlmError('Antigravity ACP returned no session ID', 'INVALID_RESPONSE')
      }
      closeSupported = Boolean(initialized?.agentCapabilities?.sessionCapabilities?.close || initialized?.agent_capabilities?.session_capabilities?.close)

      const selectedEffort = options.reasoningEffort
      let selectedModel = catalogModel?.id ?? model
      if (!catalogModel && model === DEFAULT_MODEL) {
        // CLI discovery lists IDs but cannot identify the session's current model.
        const selector = findModelOption(created?.configOptions)
        const liveModel = this.routeModel(model, {
          models: optionValues(selector).map(entry => modelFromOption(entry)),
          defaultModelId: selector?.currentValue ?? selector?.value,
        })
        selectedModel = liveModel?.id ?? model
      }
      const selectedOption = modelOption(created?.configOptions, selectedModel)
      if (!selectedOption) {
        throw new LlmError(
          `Antigravity ACP does not expose a model selector for the requested model ${selectedModel}`,
          'MODEL_UNSUPPORTED',
        )
      }
      latestConfigOptions = undefined
      const modelResult = await client.request('session/set_config_option', {
        sessionId,
        configId: selectedOption.id,
        value: selectedModel,
      })
      // ACP may announce the session's default window during creation or model selection.
      // Attribute only notifications received after the exact model was acknowledged.
      observeUsage = update => {
        readUsage(update.usage)
        const snapshot = !description && contextOf(update)
        if (snapshot) {
          context = snapshot
          this.observeContextWindow?.(state, selectedModel, snapshot.size)
        }
      }
      const activeConfigOptions = Array.isArray(modelResult?.configOptions)
        ? modelResult.configOptions
        : Array.isArray(latestConfigOptions) ? latestConfigOptions : created?.configOptions

      if (selectedEffort !== undefined) {
        const effortOption = findReasoningOption(activeConfigOptions)
        const effortValue = String(selectedEffort)
        const supportedEffort = optionValues(effortOption).some(value => value.value === effortValue)
        if (!effortOption || !supportedEffort) {
          throw new LlmError(
            `Antigravity ACP does not expose reasoning effort ${effortValue} for model ${selectedModel}`,
            'UNSUPPORTED_REASONING_EFFORT',
          )
        }
        await client.request('session/set_config_option', {
          sessionId,
          configId: effortOption.id,
          value: effortValue,
        })
      }

      if (cancelled) {
        yield { type: 'finish', reason: finishFor('cancelled', true) }
        return
      }

      const promptBlocks = description ? [textBlock(
        `Generate exactly one image from the description below, without reference images. If generate_image is available, use it directly. If image generation is provided by a subagent, call invoke_subagent once with TypeName "image-generator" and Role "Image Generator" and pass it the description. Wait for that image to finish. Use only one generation route. The client will display the result. Do not copy the file or include paths or Markdown image links in your reply.\n\n${description}`,
      )] : await promptContent(
        options,
        this.attachments,
        supportsImages,
        ref => this.imageRequestTarget(PROVIDER, selectedModel, ref),
        bridge,
      )
      if (cancelled || options.signal?.aborted) {
        yield { type: 'finish', reason: finishFor('cancelled', true) }
        return
      }
      if (bridge && !bridge.listed) {
        throw new LlmError('Antigravity ACP did not load the DSH tool catalog. Check that agy supports HTTP MCP servers on loopback.', 'TOOL_BRIDGE_UNAVAILABLE')
      }
      if (bridge) {
        // agy 1.5.x qualifies MCP tool names in ACP permission requests. This
        // grant allows contact with our endpoint; DSH authorizes execution.
        const names = new Set(options.tools.map(tool => `mcp_${bridge.server.name}_${tool.name}`))
        names.add(`mcp_${bridge.server.name}_${bridge.batchName}`)
        client.permissionHandler = params => {
          if (cancelled || options.signal?.aborted || params?.sessionId !== sessionId ||
              !names.has(params.toolCall?.name) || !Array.isArray(params.options)) return
          const once = params.options.find(option => option?.kind === 'allow_once' && typeof option.optionId === 'string')
          if (once) return { outcome: 'selected', optionId: once.optionId }
        }
        bridge.arm()
      } else if (description) {
        nativeImages = await createNativeImages({
          sessionId, signal: options.signal, maxBytes: this.attachments?.imageLimits?.maxImageBytes,
        })
        client.permissionHandler = params => {
          if (!cancelled && !options.signal?.aborted && params?.sessionId === sessionId) return nativeImages.permission(params)
        }
      }
      const promptPromise = client.request('session/prompt', {
        sessionId,
        prompt: promptBlocks,
      }).then(result => {
        updates.push({ kind: 'response', result })
        return result
      }).catch(error => {
        updates.push({ kind: 'error', error })
      })

      const imageOutput = createImageOutput(this.attachments, options.signal)
      let nextIndex = 0
      let activeText
      let hasContent = false
      let imageCount = 0
      let response
      function endText() {
        const { index, type, text } = activeText
        activeText = undefined
        return { type: 'block-end', index, block: { type, text } }
      }
      function imageBlock(attachment) {
        imageCount++
        hasContent = true
        // No partial image exists: publish only the durable, completed block.
        return { type: 'block-end', index: nextIndex++, block: { type: 'image', attachment } }
      }
      while (!response) {
        const item = await updates.shift()
        if (cancelled || options.signal?.aborted || item.kind === 'abort') {
          yield { type: 'finish', reason: finishFor('cancelled', true) }
          return
        }
        if (item.kind === 'tool') {
          toolCalls = item.calls
          client.permissionHandler = undefined
          try { client.notify('session/cancel', { sessionId }) } catch {}
          // Release the outstanding MCP request so agy can settle its prompt.
          void bridge.close()
          response = await settleToolPrompt(promptPromise, options.signal)
          break
        }
        if (item.kind === 'error') throw item.error
        if (item.kind === 'closed') throw new Error('Antigravity ACP update stream closed before prompt completion')
        if (item.kind === 'response') {
          response = item.result
          break
        }
        const update = item.update
        nativeImages?.observe(update)
        const content = update?.content
        const inlineImage = content?.type === 'image' || (content?.type === 'resource' &&
          typeof content.resource?.blob === 'string' && /^image\//i.test(content.resource.mimeType))
        if (update?.sessionUpdate === 'agent_message_chunk' && inlineImage) {
          if (activeText) yield endText()
          yield imageBlock(await imageOutput.saveInline(update.content))
        } else if (update?.sessionUpdate === 'agent_message_chunk' || update?.sessionUpdate === 'agent_thought_chunk') {
          const delta = updateText(update)
          if (delta.length > 0) {
            const type = update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning'
            if (activeText?.type !== type) {
              if (activeText) yield endText()
              activeText = { index: nextIndex++, type, text: '' }
              yield { type: 'block-start', index: activeText.index, blockType: type }
            }
            activeText.text += delta
            hasContent = true
            yield { type: `${type}-delta`, index: activeText.index, text: delta }
          }
        }
      }

      observeUsage = undefined
      client.permissionHandler = undefined
      if (activeText) yield endText()
      if (nativeImages && response?.stopReason === 'end_turn' && !imageCount) {
        for (const { bytes, mimeType } of await nativeImages.collect()) {
          yield imageBlock(await imageOutput.saveBytes(bytes, mimeType))
        }
      }
      const usage = readUsage(response?.usage)
      if (usage) yield { type: 'usage', usage }
      for (const call of toolCalls ?? []) {
        if (cancelled || options.signal?.aborted) break
        const index = nextIndex++
        const block = { type: 'tool-call', id: randomUUID(), ...call }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        if (cancelled || options.signal?.aborted) break
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
        if (cancelled || options.signal?.aborted) break
        yield { type: 'block-end', index, block }
      }
      const finish = cancelled || options.signal?.aborted ? finishFor('cancelled', true)
        : toolCalls ? { kind: 'tool-calls' } : finishFor(response?.stopReason, false, hasContent)
      if (description && finish.kind !== 'aborted' && response?.stopReason === 'end_turn' && !imageCount) {
        yield { type: 'finish', reason: { kind: 'error', failure: {
          code: 'IMAGE_NOT_GENERATED', message: 'Antigravity 没有返回可用图片。请检查所选模型和账号是否支持生图，然后重试。 No image was returned. Check model access and quota.',
        } } }
      } else {
        const replayState = context && finish.kind !== 'aborted' && finish.kind !== 'error'
          ? { response: { antigravityContext: context } } : undefined
        yield { type: 'finish', reason: finish, ...(replayState && { replayState }) }
      }
      return
    } catch (error) {
      if (cancelled || options.signal?.aborted) {
        yield { type: 'finish', reason: finishFor('cancelled', true) }
        return
      }
      const failure = asLlmError(error)
      // A request already submitted to agy may still have consumed image quota.
      if (nativeImages && ['TIMEOUT', 'TRANSPORT'].includes(failure.code)) {
        throw new LlmError(`${failure.message}. The image request may already have run. Retry manually.`, 'IMAGE_GENERATION_INTERRUPTED')
      }
      throw failure
    } finally {
      if (options.signal && abortHandler) options.signal.removeEventListener('abort', abortHandler)
      if (bridge) await bridge.close()
      if (client && sessionId && closeSupported) {
        try { await client.request('session/close', { sessionId }, Math.min(config.requestTimeoutMs, 10000)) } catch {}
      }
      if (client) {
        try { await client.stop(config.shutdownGraceMs) } catch {}
      }
      if (imageCwd) await rm(imageCwd, { recursive: true, force: true })
    }
  }
}

export function apply(ctx, config) {
  const adapter = new AntigravityAdapter(ctx.subprocess, ctx.attachments, config)
  const refresh = () => {
    adapter.refreshCatalog()
    ctx.emit('llm/models-updated', PROVIDER)
  }
  const logins = createLoginManager(ctx.subprocess, () => adapter.currentConfig(), refresh)
  const disposeAdapter = ctx.llm.registerAdapter([PROVIDER], adapter)
  let disposeProviders
  try {
    disposeProviders = ctx.llm.registerConfigurableProviders([{
      provider: PROVIDER,
      displayName: 'Antigravity',
      settingsNs: ctx.fiber.entry?.options.id ?? name,
      settingsPath: [],
    }])
    registerTelemetry(ctx)
    registerAntigravityRemote(ctx, {
      ...logins,
      models(forceRefresh) {
        if (forceRefresh) refresh()
        return adapter.settingsModels()
      },
    })
    return () => {
      logins.dispose()
      disposeProviders()
      disposeAdapter()
    }
  } catch (error) {
    logins.dispose()
    disposeProviders?.()
    disposeAdapter()
    throw error
  }
}
