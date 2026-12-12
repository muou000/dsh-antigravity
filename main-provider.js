import { resolve as resolvePath, isAbsolute, basename, dirname, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Buffer } from 'node:buffer'
import { createInterface } from 'node:readline'
import { agyProcessCwd } from './agy-cwd.js'
import { createHash, randomUUID } from 'node:crypto'
import manifest from './package.json' with { type: 'json' }
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createNativeImages } from './native-images.js'
import { imageRequest } from './image-request.js'
import { checkPromptSize, promptBytes, TEXT_BUDGET } from './prompt-budget.js'
import { createImageOutput } from './image-output.js'
import { contextOf, createUsageReader, settleToolPrompt } from './usage.js'
import { openToolBridge } from './tool-bridge.js'
import { ConversationPool, checkpoint, continuationStart, conversationRoute } from './acp-reuse.js'
import { profileCursorStore } from './acp-persistence.js'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import {
  findModelOption,
  findReasoningOption,
  knownModelLimits,
  modelFromOption,
  optionValues,
  reasoningInfo,
  resolveCatalogModel,
  resolveDefaultAlias,
} from './model-catalog.js'

const PLUGIN_VERSION = manifest.version
const PROVIDER = 'antigravity'
const DEFAULT_MODEL = 'gemini-4-neon-high'
const ACP_PROTOCOL_VERSION = 1
const ACP_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])
const MAX_DIAGNOSTIC_CHARS = 2048
const REQUEST_TIMEOUT_MS = 180_000
const SHUTDOWN_GRACE_MS = 5_000
const CLOSE_TIMEOUT_MS = 10_000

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

async function mcpContentForToolResult(message, attachments, readImage, signal) {
  const content = []
  for (const block of message.content ?? []) {
    if (block?.type === 'text') {
      content.push({ type: 'text', text: String(block.text ?? '') })
    } else if (block?.type === 'image' && typeof attachments?.readImageRequest === 'function') {
      try {
        const image = await attachments.readImageRequest(block.attachment, readImage(block.attachment), signal)
        if (image?.data instanceof Uint8Array && typeof image.mediaType === 'string') {
          content.push({ type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType })
        } else {
          content.push({ type: 'text', text: `[Image ${String(block.attachment?.name ?? '')} is unavailable.]` })
        }
      } catch {
        content.push({ type: 'text', text: `[Image ${String(block.attachment?.name ?? '')} is unavailable.]` })
      }
    } else if (block?.type === 'file') {
      content.push(resourceLinkForFile(block.attachment, attachments))
    } else if (block?.type === 'image') {
      content.push({ type: 'text', text: `[Image ${String(block.attachment?.name ?? '')} is unavailable.]` })
    } else {
      let text
      try { text = JSON.stringify(block) } catch { text = '[unserializable tool result]' }
      content.push({ type: 'text', text: text ?? '[empty tool result]' })
    }
  }
  return content.length ? content : [{ type: 'text', text: '(no content)' }]
}

async function resolveMcpHandoff(pending, options, attachments, readImage) {
  const start = pending.start
  const assistant = options.messages?.[start - 1]
  const toolBlocks = assistant?.role === 'assistant'
    ? assistant.content.filter(block => block.type === 'tool-call') : []
  const sameCalls = toolBlocks.length === pending.calls.length && toolBlocks.every((block, index) =>
    block.name === pending.calls[index].name && block.arguments === pending.calls[index].arguments)
  if (!sameCalls) throw new LlmError('The DSH tool handoff no longer matches the pending Antigravity MCP call.', 'TOOL_HANDOFF_MISMATCH')

  const results = new Map(options.messages.slice(start).filter(message => message.role === 'tool')
    .map(message => [message.toolCallId, message]))
  const messages = toolBlocks.map(block => results.get(block.id))
  if (messages.some(message => !message) || new Set(toolBlocks.map(block => block.id)).size !== toolBlocks.length) {
    throw new LlmError('The DSH tool results are incomplete for the pending Antigravity MCP call.', 'TOOL_HANDOFF_MISMATCH')
  }
  const toolMessages = options.messages.slice(start).filter(message => message.role === 'tool')
  if (toolMessages.length !== messages.length || new Set(toolMessages.map(message => message.toolCallId)).size !== toolMessages.length) {
    throw new LlmError('The DSH tool results contain duplicate or unexpected call IDs.', 'TOOL_HANDOFF_MISMATCH')
  }

  const content = []
  for (let i = 0; i < messages.length; i++) {
    if (messages.length > 1) content.push({ type: 'text', text: `Result from ${toolBlocks[i].name}:` })
    content.push(...await mcpContentForToolResult(messages[i], attachments, readImage, options.signal))
  }
  const lastResult = Math.max(...messages.map(message => options.messages.indexOf(message)))
  const handoffText = content.map(block => block.type === 'text' ? block.text : '').join('\n')
  if (Buffer.byteLength(handoffText, 'utf8') > TEXT_BUDGET) {
    throw new LlmError(`Antigravity tool result handoff exceeds its safe replay budget (${Buffer.byteLength(handoffText, 'utf8')} / ${TEXT_BUDGET} UTF-8 bytes).`, 'ANTIGRAVITY_REPLAY_TOO_LARGE')
  }
  for (const message of options.messages.slice(lastResult + 1).filter(message => message.role === 'user')) {
    content.push({ type: 'text', text: `Additional DSH context (${String(message.source?.kind ?? 'context')}):` })
    content.push(...await mcpContentForToolResult(message, attachments, readImage, options.signal))
  }
  if (!pending.bridge.respond({ content, ...(messages.some(message => message.isError === true) ? { isError: true } : {}) })) {
    throw new LlmError('The pending Antigravity MCP call is no longer available.', 'TOOL_HANDOFF_EXPIRED')
  }
  pending.calls = undefined
}

function encodePrompt(options, attachments, supportsImages, bridge) {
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
        content.push({ type: 'image', attachment: ref })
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

  const instructions = []
  if (bridge) {
    instructions.push(textBlock(`Use the tools from the ${bridge.server.name} MCP server for tool actions in this conversation. Make one MCP request per step: call a single tool directly, or use ${bridge.batchName} for 2–8 independent calls with known arguments. Use the original unqualified tool names inside the batch. DSH will provide each result on the next step. Wait for a result before making any call that depends on it. Treat earlier tool calls and results as history.`))
  }
  instructions.push(textBlock('Respond to the latest user message. The surrounding role sections are conversation history.'))
  content.push(...instructions)
  return content
}

export function measurePrompt(messages, attachments) {
  return promptBytes(encodePrompt({ messages }, attachments, true))
}

async function promptContent(options, attachments, supportsImages, imageTarget, bridge) {
  const content = encodePrompt(options, attachments, supportsImages, bridge)
  checkPromptSize(content, options)
  for (const [i, block] of content.entries()) {
    if (block.type !== 'image') continue
    if (!supportsImages) throw new LlmError('The Antigravity ACP agent does not advertise image prompt support.', 'IMAGE_NOT_SUPPORTED')
    if (typeof attachments?.readImageRequest !== 'function') {
      throw new LlmError('The DSH attachment service cannot read image request bytes.', 'ATTACHMENT_UNAVAILABLE')
    }
    const ref = block.attachment
    const image = await attachments.readImageRequest(ref, imageTarget(ref), options.signal)
    if (!(image?.data instanceof Uint8Array) || typeof image.mediaType !== 'string') {
      throw new LlmError('The DSH attachment service returned an invalid image request.', 'ATTACHMENT_READ_FAILED')
    }
    content[i] = { type: 'image', mimeType: image.mediaType, data: Buffer.from(image.data).toString('base64') }
  }
  return content
}

class AcpClient {
  constructor(handle, timeoutMs) {
    this.handle = handle
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
    this.disconnected = false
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
    this.disconnected = true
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
    if (this.closed || this.disconnected) return Promise.reject(new Error('agy acp is closed'))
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

async function spawnAcp(subprocess, cwd, signal, args = []) {
  const executable = await subprocess.resolveExecutable('agy', undefined, signal)
  const handle = subprocess.spawn({
    argv: [executable, 'acp', ...args],
    cwd: agyProcessCwd(cwd),
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: SHUTDOWN_GRACE_MS,
    signal,
  })
  return { handle, client: new AcpClient(handle, REQUEST_TIMEOUT_MS) }
}

async function runModels(subprocess, cwd) {
  const executable = await subprocess.resolveExecutable('agy')
  const handle = subprocess.spawn({
    argv: [executable, 'models'],
    cwd: agyProcessCwd(cwd),
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 4 * 1024 * 1024 },
      stderr: { maxBytes: 256 * 1024 },
    },
    graceMs: SHUTDOWN_GRACE_MS,
  })
  let timer
  try {
    const result = await Promise.race([
      handle.done,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { handle.terminate() } catch {}
          reject(new Error('agy models timed out'))
        }, REQUEST_TIMEOUT_MS)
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

async function withCatalogSession(subprocess, cwd, inspect, onCapabilities) {
  let client
  let sessionId
  let closeSupported = false
  let updatedConfigOptions
  try {
    const spawned = await spawnAcp(subprocess, cwd)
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
    let created
    try {
      created = await client.request('session/new', { cwd, mcpServers: [] })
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
      try { await client.request('session/close', { sessionId }, CLOSE_TIMEOUT_MS) } catch {}
    }
    if (client) {
      try { await client.stop(SHUTDOWN_GRACE_MS) } catch {}
    }
  }
}

async function discoverModels(subprocess, cwd) {
  let supportsImages
  try {
    const catalog = await withCatalogSession(subprocess, cwd, ({ models, currentId, initialOptions }) => ({
      models: models.map(model => modelFromOption(model, model.value === currentId ? initialOptions : undefined)),
      defaultModelId: models.some(model => model.value === currentId) ? currentId : undefined,
      reasoningProbes: new Map(),
    }), image => { supportsImages = image })
    return { ...catalog, supportsImages, source: 'acp' }
  } catch (acpError) {
    try {
      return { models: await runModels(subprocess, cwd), supportsImages, source: 'cli' }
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

function reasoningFor(subprocess, cwd, catalog, model) {
  if (!model || !catalog.reasoningProbes || model.id === catalog.defaultModelId) return model?.reasoning
  const probes = catalog.reasoningProbes
  if (!probes.has(model.id)) {
    const probe = withCatalogSession(subprocess, cwd, async ({ optionsFor }) => reasoningInfo(await optionsFor(model.id)))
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

// A clean end_turn can be continued only when the upstream transcript contains
// exactly the conversation represented by DSH. Ignore informational events.
function configSelection(options, overrides = {}) {
  if (!Array.isArray(options) || !options.length) return undefined
  const selection = []
  for (const option of options) {
    const id = option?.id
    const value = Object.hasOwn(overrides, id) ? overrides[id] : option?.currentValue ?? option?.value
    if (typeof id !== 'string' || value == null) return undefined
    selection.push([id, value])
  }
  selection.sort(([a], [b]) => a.localeCompare(b))
  return createHash('sha256').update(JSON.stringify(selection)).digest('hex')
}

function changesSession(resource, update, idle = false) {
  const kind = update?.sessionUpdate
  if (kind === 'tool_call_update') {
    const name = update.name ?? update.toolCall?.name
    if (resource.bridge?.ownsToolName?.(name)) {
      if (!resource.completedToolNames?.has(name)) {
        resource.pendingToolNames ??= new Set()
        resource.pendingToolNames.add(name)
      }
      return false
    }
    return true
  }
  if (kind === 'config_option_update') {
    // agy 1.5.23 broadcasts the current model, effort and mode at prompt start.
    const selection = configSelection(update.configOptions ?? update.config_options)
    return !selection || selection !== resource.selection
  }
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') return idle || update.content?.type !== 'text'
  return !['usage_update', 'available_commands_update', 'session_info_update'].includes(kind)
}

// Do not keep the previous stream closure (messages, chunks, attachments) in the pool.
function watchIdle(resource) {
  resource.client.permissionHandler = undefined
  resource.client.updateHandler = params => {
    if (params?.sessionId === resource.sessionId && changesSession(resource, params.update, true)) resource.dirty = true
  }
}

async function closeConversation(resource) {
  const { client, sessionId, closeSupported, bridge } = resource
  const pendingPrompt = resource.pendingPrompt
  let clean = false
  if (pendingPrompt) {
    pendingPrompt.signal?.removeEventListener('abort', pendingPrompt.abortListener)
    if (!pendingPrompt.cancelSent) {
      try { client?.notify('session/cancel', { sessionId }) } catch {}
    }
  }
  if (bridge) {
    bridge.disarm()
    await bridge.close()
  }
  if (pendingPrompt) {
    await settleToolPrompt(pendingPrompt.promptPromise, undefined, SHUTDOWN_GRACE_MS)
    resource.pendingPrompt = undefined
  }
  if (client) {
    // Observe any late transcript changes until the upstream session is closed.
    watchIdle(resource)
    if (sessionId && closeSupported && !client.disconnected) {
      try {
        await client.request('session/close', { sessionId }, CLOSE_TIMEOUT_MS)
        clean = true
      } catch {}
    }
    try { await client.stop(SHUTDOWN_GRACE_MS) } catch { clean = false }
    client.updateHandler = undefined
  }
  return clean
}

const CATALOG_RETRY_DELAY_MS = 1000

class AntigravityAdapter extends LlmAdapter {
  constructor(subprocess, attachments, sessions, config, cursorStore) {
    super()
    this.subprocess = subprocess
    this.attachments = attachments
    this.sessions = sessions
    this.config = config
    this.cursorStore = cursorStore
    this.conversations = new ConversationPool(closeConversation, { publish: idle => {
      const { resource, key, owner, cursor, route } = idle
      if (resource.canResume && resource.selection && cursor.kind !== 'handoff') this.cursorStore?.publish(key, owner, {
        cursor, route, selection: resource.selection, sessionId: resource.sessionId,
      })
    } })
  }

  refreshCatalog() {
    this.cursorStore?.clear()
    this.conversations.clear()
    this.catalog = undefined
    this.catalogFor()
  }

  catalogFor(cwd = process.cwd()) {
    const cached = this.catalog
    if (cached?.cwd === cwd && performance.now() < cached.retryAt) return cached.promise

    const promise = discoverModels(this.subprocess, cwd)
    const entry = { cwd, promise, retryAt: Infinity }
    this.catalog = entry
    // Discovery starts eagerly. A late rejection may only expire its own entry.
    void promise.then(state => { entry.source = state.source }, error => {
      entry.source = error?.code === 'AUTH' ? 'auth' : 'unavailable'
      entry.retryAt = performance.now() + CATALOG_RETRY_DELAY_MS
    })
    return promise
  }

  get catalogSource() {
    return this.catalog?.source ?? 'unknown'
  }

  async settingsModels() {
    const state = await this.catalogFor()
    return state.models.map(({ id, name }) => ({ id, name }))
  }

  async dispose() {
    await this.conversations.dispose()
    this.cursorStore?.close()
  }

  disabledModelIds() {
    const setting = this.config?.disabledModels
    const ids = typeof setting?.get === 'function' ? setting.get() : setting
    return new Set(Array.isArray(ids) ? ids : [])
  }

  workspaceFor(sessionId) {
    const cwd = sessionId ? this.sessions?.get(sessionId)?.header.cwd : undefined
    return cwd ?? process.cwd()
  }

  providerInfo(provider) {
    return { id: provider, name: 'Antigravity' }
  }

  observeContextWindow(state, modelId, size) {
    if (!modelId || knownModelLimits(modelId) || !Number.isSafeInteger(size) || size <= 0) return
    // Keep samples on the catalog that opened the request. A late update from
    // a previous account cannot repopulate a refreshed catalog.
    state.contextWindows ??= new Map()
    state.contextWindows.set(modelId, size)
  }

  modelContext(state, modelId) {
    const contextWindow = knownModelLimits(modelId)?.contextWindow ?? state.contextWindows?.get(modelId)
    return contextWindow ? { context: { contextWindow } } : {}
  }

  async listModels(provider) {
    const { models, supportsImages } = await this.catalogFor()
    const disabledModels = this.disabledModelIds()
    return models.filter(model => !disabledModels.has(model.id))
      .map(model => ({ provider, ...model, ...modelModalities(supportsImages) }))
  }

  async resolveModel(provider, model, signal, cwd = process.cwd(), catalog = this.catalogFor(cwd)) {
    const state = await waitForCatalog(catalog, signal)
    const selected = this.routeModel(model, state)
    const reasoning = await waitForCatalog(reasoningFor(this.subprocess, cwd, state, selected), signal)
    return {
      provider,
      id: model,
      name: selected?.name ?? model,
      ...this.modelContext(state, selected?.id ?? (model !== DEFAULT_MODEL ? model : undefined)),
      ...modelModalities(state.supportsImages),
      ...(reasoning ? { reasoning } : {}),
    }
  }

  async prepareCall(provider, model, signal) {
    const cwd = process.cwd()
    const catalog = this.catalogFor(cwd)
    const metadata = await this.resolveModel(provider, model, signal, cwd, catalog)
    return { model: metadata, stream: options => this.stream(options, catalog) }
  }

  routeModel(model, { models, defaultModelId }) {
    const resolved = resolveCatalogModel(models, model)
    const info = resolved?.model ?? resolveDefaultAlias(
      models,
      model,
      DEFAULT_MODEL,
      defaultModelId,
    )
    const disabledModels = this.disabledModelIds()
    if (disabledModels.has(model) || disabledModels.has(info?.id)) {
      throw new LlmError(`Antigravity model ${info?.id ?? model} is disabled in Settings → Built-in plugins → Antigravity.`, 'MODEL_DISABLED')
    }
    return info
  }

  async openConversation(resource, options, cwd, model, catalogModel, description, onUpdate, resumeId) {
    const args = description ? ['--agent', 'image-generator', '--include-default-customizations=false']
      : ['--sandbox', ...(options.tools?.length ? ['--process-per-session'] : [])]
    const { client } = await spawnAcp(this.subprocess, cwd, resource.controller.signal, args)
    resource.client = client
    let latestConfigOptions
    client.updateHandler = params => {
      if (params?.sessionId === resource.sessionId && params.update?.sessionUpdate === 'config_option_update') {
        const values = params.update.configOptions ?? params.update.config_options
        if (Array.isArray(values)) latestConfigOptions = values
      }
      onUpdate(params)
    }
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
    resource.supportsImages = promptCapabilities?.image === true

    if (!description && options.tools?.length) {
      resource.bridge = await openToolBridge(options.tools)
    }
    const capabilities = initialized.agentCapabilities?.sessionCapabilities ?? initialized.agent_capabilities?.session_capabilities
    resource.canResume = Boolean(capabilities?.resume)
    resource.closeSupported = Boolean(capabilities?.close)
    if (resumeId && !resource.canResume) throw new Error('Antigravity ACP does not advertise session/resume')
    let created
    try {
      created = await client.request(resumeId ? 'session/resume' : 'session/new', {
        ...(resumeId && { sessionId: resumeId }), cwd, mcpServers: resource.bridge ? [resource.bridge.server] : [],
      })
    } catch (error) {
      if (/authentication required/i.test(String(error?.message ?? error))) {
        throw new LlmError(
          'Antigravity requires authentication. Sign in under Settings → Built-in plugins → Antigravity, then retry.',
          'AUTH',
        )
      }
      throw error
    }
    const sessionId = resumeId ?? created?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0 || (resumeId && created?.sessionId && created.sessionId !== resumeId)) {
      throw new LlmError('Antigravity ACP returned an invalid session ID', 'INVALID_RESPONSE')
    }
    resource.sessionId = sessionId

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
    resource.selectedModel = selectedModel
    resource.modelReady = true
    const activeConfigOptions = Array.isArray(modelResult?.configOptions)
      ? modelResult.configOptions
      : Array.isArray(latestConfigOptions) ? latestConfigOptions : created?.configOptions

    const selected = { [selectedOption.id]: selectedModel }
    let effectiveOptions = activeConfigOptions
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
      latestConfigOptions = undefined
      const effortResult = await client.request('session/set_config_option', {
        sessionId,
        configId: effortOption.id,
        value: effortValue,
      })
      selected[effortOption.id] = effortValue
      effectiveOptions = effortResult?.configOptions ?? latestConfigOptions ?? activeConfigOptions
    }
    resource.selection = configSelection(effectiveOptions, selected)
  }

  async *stream(options, catalog) {
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: finishFor('cancelled', true) }
      return
    }
    let call, cursor, detachAbort, imageCwd, nativeImages
    let cancelled = false
    let toolCalls
    let pendingPrompt
    let updates
    try {
      const description = imageRequest(options)
      const state = await waitForCatalog(catalog ?? this.catalogFor(), options.signal)
      const model = options.model || DEFAULT_MODEL
      const catalogModel = this.routeModel(model, state)
      options.signal?.throwIfAborted()
      if (description) imageCwd = await mkdtemp(resolvePath(tmpdir(), 'dsh-agy-image-'))
      const cwd = imageCwd ?? this.workspaceFor(options.sessionId)
      const reusable = !description && options.purpose == null && catalogModel && options.messages?.length
      const key = reusable ? options.sessionId : undefined
      call = this.conversations.begin(key, key && conversationRoute(options, cwd, catalogModel.id), options)
      const resource = call.resource
      const retainHandoff = Boolean(key && call.retain && !description)
      pendingPrompt = call.start ? resource.pendingPrompt : undefined
      updates = pendingPrompt?.updates ?? new AsyncQueue()
      const readUsage = createUsageReader()
      let usageUpdateSeen = false
      let context
      let inPrompt = false
      const onUpdate = params => {
        if (!resource.sessionId || params?.sessionId !== resource.sessionId) return
        const update = params.update
        if (update?.sessionUpdate === 'usage_update') {
          if (resource.modelReady) {
            if (readUsage(update.usage)) usageUpdateSeen = true
            const snapshot = !description && contextOf(update)
            if (snapshot) {
              context = snapshot
              this.observeContextWindow(state, resource.selectedModel, snapshot.size)
            }
          }
          return
        }
        // Only the active session/prompt can contribute output to this DSH response.
        if (!inPrompt && !call.start && !resource.pendingPrompt) return
        if (changesSession(resource, update, !inPrompt)) resource.dirty = true
        if (inPrompt) updates.push({ kind: 'update', update })
      }
      const onAbort = () => {
        cancelled = true
        if (resource.sessionId) {
          try { resource.client.notify('session/cancel', { sessionId: resource.sessionId }) } catch {}
        }
        resource.bridge?.disarm()
        updates.push({ kind: 'abort' })
      }
      const abortRequest = () => resource.controller.abort()
      resource.controller.signal.addEventListener('abort', onAbort, { once: true })
      options.signal?.addEventListener('abort', abortRequest, { once: true })
      detachAbort = () => {
        options.signal?.removeEventListener('abort', abortRequest)
        resource.controller.signal.removeEventListener('abort', onAbort)
      }
      options.signal?.throwIfAborted()
      // Wait for a TTL eviction that is still closing its worker, then consume
      // the disk cursor before ever opening that ACP session for mutation.
      const releasing = key && this.conversations.releasing.get(key)
      if (releasing) await releasing
      resource.controller.signal.throwIfAborted()
      const claim = key && call.retain && this.cursorStore?.claim(key)
      call.owner = claim?.owner
      if (!call.start) {
        const prior = claim?.prior
        const start = prior?.route === call.route && typeof prior?.sessionId === 'string' && prior.sessionId.length > 0
          ? continuationStart(prior.cursor, options) : 0
        if (start) {
          try {
            await this.openConversation(resource, options, cwd, model, catalogModel, description, onUpdate, prior.sessionId)
            if (!prior.selection || resource.selection !== prior.selection) throw new Error('ACP session configuration changed')
            if (resource.bridge && !resource.bridge.listed) throw new Error('MCP bridge not loaded on resume')
            call.start = start
            call.resumed = true
          } catch {
            // No model prompt has been submitted. Retire this worker and use
            // the committed DSH history on a new one. Never retry a sent prompt.
            await closeConversation(resource)
            resource.controller.signal.throwIfAborted()
            for (const name of Object.keys(resource)) if (name !== 'controller') delete resource[name]
          }
        }
        if (!call.start) await this.openConversation(resource, options, cwd, model, catalogModel, description, onUpdate)
      }
      const { client, sessionId, bridge, supportsImages, selectedModel } = resource
      client.updateHandler = onUpdate
      const startPrompt = prompt => {
        const promptUpdates = updates
        const state = { updates: promptUpdates, bridge, sessionId, signal: options.signal, calls: undefined }
        resource.pendingPrompt = state
        state.promptPromise = client.request('session/prompt', { sessionId, prompt }).then(result => {
          bridge?.disarm()
          promptUpdates.push({ kind: 'response', result })
          return result
        }).catch(error => {
          promptUpdates.push({ kind: 'error', error })
        })
        state.abortListener = () => {
          if (resource.pendingPrompt !== state) return
          resource.dirty = true
          resource.controller.abort()
          try { client.notify('session/cancel', { sessionId }) } catch {}
          bridge?.disarm()
          void bridge?.close()
          promptUpdates.push({ kind: 'abort' })
          if (key) this.conversations.release(key, false, resource)
        }
        options.signal?.addEventListener('abort', state.abortListener, { once: true })
        return state
      }
      resource.controller.signal.throwIfAborted()
      // A pending prompt is still waiting for its MCP result. Its next DSH
      // model step resolves that request instead of submitting duplicate history.
      let promptBlocks
      if (!pendingPrompt) {
        // Retained sessions already have the system prompt, tool guidance and
        // committed prior turns. Encode only messages after the verified cursor.
        const promptOptions = call.start ? { ...options, system: undefined, messages: options.messages.slice(call.start) } : options
        promptBlocks = description ? [textBlock(
          `Generate exactly one image from the description below, without reference images. If generate_image is available, use it directly. If image generation is provided by a subagent, call invoke_subagent once with TypeName "image-generator" and Role "Image Generator" and pass it the description. Wait for that image to finish. Use only one generation route. The client will display the result. Do not copy the file or include paths or Markdown image links in your reply.\n\n${description}`,
        )] : await promptContent(
          promptOptions,
          this.attachments,
          supportsImages,
          ref => this.imageRequestTarget(PROVIDER, selectedModel, ref),
          call.start && !call.resumed ? undefined : bridge,
        )
      }
      if (cancelled || options.signal?.aborted) {
        yield { type: 'finish', reason: finishFor('cancelled', true) }
        return
      }
      if (call.start && (resource.dirty || client.disconnected)) {
        // The verified cursor no longer describes the upstream state. Cancel
        // that session before rebuilding from the committed DSH history.
        resource.dirty = true
        await closeConversation(resource)
        yield* this.stream(options, catalog)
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
        bridge.arm((calls, toolName) => updates.push({ kind: 'tool', calls, toolName }))
      } else if (description) {
        nativeImages = await createNativeImages({
          sessionId, signal: options.signal, maxBytes: this.attachments?.imageLimits?.maxImageBytes,
        })
        client.permissionHandler = params => {
          if (!cancelled && !options.signal?.aborted && params?.sessionId === sessionId) return nativeImages.permission(params)
        }
      }
      if (pendingPrompt) {
        try {
          if (!pendingPrompt.calls?.length || pendingPrompt.bridge !== bridge) throw new Error('pending MCP call missing')
          pendingPrompt.start = call.start
          inPrompt = true
          await resolveMcpHandoff(
            pendingPrompt,
            options,
            this.attachments,
            ref => this.imageRequestTarget(PROVIDER, selectedModel, ref),
          )
        } catch {
          resource.dirty = true
          await closeConversation(resource)
          yield* this.stream(options, catalog)
          return
        }
        options.signal?.throwIfAborted()
      } else {
        inPrompt = true
        pendingPrompt = startPrompt(promptBlocks)
      }

      const imageOutput = createImageOutput(this.attachments, options.signal)
      let nextIndex = 0
      let activeText
      const answer = []
      let hasContent = false
      let imageCount = 0
      let response
      function endText() {
        const { index, type, text } = activeText
        activeText = undefined
        const block = { type, text }
        if (call.retain) answer.push(block)
        return { type: 'block-end', index, block }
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
          pendingPrompt.calls = item.calls
          const expectedName = `mcp_${bridge.server.name}_${item.toolName}`
          const observedNames = resource.pendingToolNames ?? new Set()
          if ([...observedNames].some(name => name !== expectedName)) resource.dirty = true
          resource.completedToolNames ??= new Set()
          resource.completedToolNames.add(expectedName)
          resource.pendingToolNames?.clear()
          if (!retainHandoff) {
            client.permissionHandler = undefined
            pendingPrompt.cancelSent = true
            try { client.notify('session/cancel', { sessionId }) } catch {}
            bridge.disarm()
            void bridge.close()
            response = await settleToolPrompt(pendingPrompt.promptPromise, options.signal)
            pendingPrompt.signal?.removeEventListener('abort', pendingPrompt.abortListener)
            if (resource.pendingPrompt === pendingPrompt) resource.pendingPrompt = undefined
            pendingPrompt = undefined
          }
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

      inPrompt = false
      if (!toolCalls) {
        if (resource.pendingToolNames?.size) resource.dirty = true
        bridge?.disarm()
        pendingPrompt?.signal?.removeEventListener('abort', pendingPrompt.abortListener)
        if (resource.pendingPrompt === pendingPrompt) resource.pendingPrompt = undefined
        watchIdle(resource)
      }
      if (activeText) yield endText()
      if (nativeImages && response?.stopReason === 'end_turn' && !imageCount) {
        for (const { bytes, mimeType } of await nativeImages.collect()) {
          yield imageBlock(await imageOutput.saveBytes(bytes, mimeType))
        }
      }
      // A retained ACP prompt can span multiple DSH tool steps. Prefer this
      // stream's usage_update sample over a prompt-level aggregate response.
      const usage = usageUpdateSeen ? readUsage() : readUsage(response?.usage)
      if (usage) yield { type: 'usage', usage }
      for (const toolCall of toolCalls ?? []) {
        if (cancelled || options.signal?.aborted) break
        const index = nextIndex++
        const block = { type: 'tool-call', id: randomUUID(), ...toolCall }
        if (call.retain) answer.push(block)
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
        if (retainHandoff && call.retain && !resource.dirty && !imageCount && finish.kind === 'tool-calls' && resource.pendingPrompt?.calls) {
          cursor = checkpoint(options.messages, answer, 'handoff')
        } else if (call.retain && !resource.dirty && !imageCount && !toolCalls && response?.stopReason === 'end_turn' && finish.kind === 'stop') {
          cursor = checkpoint(options.messages, answer)
        }
        const metadata = { ...(context && { antigravityContext: context }), ...(cursor && { antigravityTurn: cursor.receipt }) }
        const replayState = (context || cursor) && finish.kind !== 'aborted' && finish.kind !== 'error'
          ? { response: metadata } : undefined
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
      detachAbort?.()
      if (call) await this.conversations.end(call, cursor)
      if (imageCwd) await rm(imageCwd, { recursive: true, force: true })
    }
  }
}

export function createMainAdapter(ctx, config, cursorStore = profileCursorStore(ctx.get?.('profileContext')?.dir)) {
  return new AntigravityAdapter(ctx.subprocess, ctx.attachments, ctx.sessions, config, cursorStore)
}
