import { resolve as resolvePath, isAbsolute, basename, dirname, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Buffer } from 'node:buffer'
import { startAcpClient } from './acp-client.js'
import { disabledModelIds } from './antigravity-agent.js'
import { agyProcessCwd } from './agy-cwd.js'
import { createHash, randomUUID } from 'node:crypto'
import manifest from './package.json' with { type: 'json' }
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createNativeImages } from './native-images.js'
import { imageRequest } from './image-request.js'
import { checkPromptSize, promptBlockBytes, promptBytes, promptTextBytes, REPLAY_TOO_LARGE } from './prompt-budget.js'
import { createImageOutput } from './image-output.js'
import { contextOf, createUsageReader, settleToolPrompt } from './usage.js'
import { toolInstructions } from './tool-bridge.js'
import { historyReader } from './history-handoff.js'
import { startChatSession } from './acp-session.js'
import { ConversationPool, checkpoint, continuationStart, conversationRoute } from './acp-reuse.js'
import { profileCursorStore } from './acp-persistence.js'
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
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

const clientInfo = { name: 'dsh-antigravity', version: manifest.version }
const PROVIDER = 'antigravity'
const DEFAULT_MODEL = 'gemini-4-neon-high'
const ACP_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])
// A reasoning-only ACP completion is a terminal provider failure, not a transient
// transport failure. DSH's normal default retries EMPTY_RESPONSE, which causes an
// Antigravity model that repeatedly emits only thoughts to loop through the same
// prompt five times. Keep retries for genuinely transient request failures.
const ANTIGRAVITY_RETRYABLE_CODES = Object.freeze([
  'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT',
])
const REQUEST_TIMEOUT_MS = 180_000
const SHUTDOWN_GRACE_MS = 5_000
const CLOSE_TIMEOUT_MS = 10_000

class AsyncQueue {
  items = []

  push(item) {
    if (!this.waiter) return this.items.push(item)
    const resolve = this.waiter
    this.waiter = undefined
    resolve(item)
  }

  shift() {
    if (this.items.length > 0) return Promise.resolve(this.items.shift())
    // A retained prompt has only one active stream consuming updates at a time.
    return new Promise(resolve => { this.waiter = resolve })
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
  // continuationStart already verified the assistant, one result per ID and
  // the trailing context. Results may have arrived out of call order.
  const toolBlocks = options.messages[start - 1].content.filter(block => block.type === 'tool-call')
  const sameCalls = toolBlocks.length === pending.calls.length && toolBlocks.every((block, index) =>
    block.name === pending.calls[index].name && block.arguments === pending.calls[index].arguments)
  if (!sameCalls) throw new LlmError('The DSH tool handoff no longer matches the pending Antigravity MCP call.', 'TOOL_HANDOFF_MISMATCH')

  const contextStart = start + toolBlocks.length
  const results = new Map(options.messages.slice(start, contextStart)
    .map(message => [message.toolCallId, message]))
  const messages = toolBlocks.map(block => results.get(block.id))

  const content = []
  for (let i = 0; i < messages.length; i++) {
    if (messages.length > 1) content.push({ type: 'text', text: `Result from ${toolBlocks[i].name}:` })
    content.push(...await mcpContentForToolResult(messages[i], attachments, readImage, options.signal))
  }
  for (const message of options.messages.slice(contextStart)) {
    content.push({ type: 'text', text: `Additional DSH context (${String(message.source?.kind ?? 'context')}):` })
    content.push(...await mcpContentForToolResult(message, attachments, readImage, options.signal))
  }
  options.signal?.throwIfAborted()
  checkPromptSize(content, options)
  if (pending.settled || !pending.bridge.respond({ content, ...(messages.some(message => message.isError === true) ? { isError: true } : {}) })) {
    throw new LlmError('The pending Antigravity MCP call is no longer available.', 'TOOL_HANDOFF_EXPIRED')
  }
  pending.calls = undefined
}

function encodePrompt(options, attachments, supportsImages, bridge, measureOnly = false, includeResponseInstruction = true) {
  const content = measureOnly ? undefined : []
  let measuredBytes = 0
  const addBlock = block => {
    if (measureOnly) measuredBytes += promptBlockBytes(block)
    else content.push(block)
  }
  const addText = text => {
    if (measureOnly) measuredBytes += promptTextBytes(text)
    else content.push(textBlock(text))
  }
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
        const resourceLink = fileResourceLink(text, attachments)
        if (resourceLink) addBlock(resourceLink)
        else addText(text)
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
        addBlock({ type: 'image', attachment: ref })
      } else if (block.type === 'file') {
        addBlock(resourceLinkForFile(block.attachment, attachments))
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

  if (bridge || (measureOnly && options.tools?.length)) addText(toolInstructions(options.tools, bridge))
  if (includeResponseInstruction) addText('Answer the latest user message. Role sections are history.')
  return measureOnly ? measuredBytes : content
}

export function measurePrompt(messages, attachments, tools) {
  return encodePrompt({ messages, tools }, attachments, true, undefined, true)
}

async function promptContent(options, attachments, supportsImages, imageTarget, bridge, includeResponseInstruction = true) {
  const content = encodePrompt(options, attachments, supportsImages, bridge, false, includeResponseInstruction)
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

async function runModels(subprocess, cwd, lifetime) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
  const executable = await subprocess.resolveExecutable('agy', undefined, signal)
  signal.throwIfAborted()
  const handle = subprocess.spawn({
    argv: [executable, 'models'],
    signal,
    cwd: agyProcessCwd(cwd),
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 4 * 1024 * 1024 },
      stderr: 'ignore',
    },
    graceMs: SHUTDOWN_GRACE_MS,
  })
  try {
    const result = await waitForCatalog(handle.done, signal)
    if (result.exitCode !== 0) throw new Error('agy models failed')
    const output = handle.collected.stdout ? await handle.collected.stdout.readFrom(0) : { text: '' }
    const models = parseModels(output.text)
    if (models.length === 0) throw new LlmError('agy models returned no recognizable model entries', 'DISCOVERY_FAILED')
    return models
  } finally {
    if (signal.aborted) {
      try { handle.terminate() } catch {}
    }
    try { await handle.waitForExit() } catch {}
  }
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

async function withCatalogSession(subprocess, cwd, signal, inspect, onCapabilities) {
  let client
  let sessionId
  let closeSupported = false
  let updatedConfigOptions
  const geminiDir = await mkdtemp(resolvePath(tmpdir(), 'dsh-agy-gemini-'))
  try {
    const spawned = await startAcpClient(subprocess, {
      cwd, signal, clientInfo, args: ['--include-default-customizations=false', '--gemini-dir', geminiDir],
    })
    client = spawned.client
    const { initialized } = spawned
    client.onUpdate = params => {
      if (sessionId && params?.sessionId !== sessionId) return
      const update = params?.update
      if (update?.sessionUpdate !== 'config_option_update') return
      const options = update.configOptions ?? update.config_options
      if (Array.isArray(options)) updatedConfigOptions = options
    }

    const promptCapabilities = initialized?.agentCapabilities?.promptCapabilities ?? initialized?.agent_capabilities?.prompt_capabilities
    onCapabilities?.(promptCapabilities?.image === true)
    const created = await client.request('session/new', { cwd, mcpServers: [] })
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
      try { await client.request('session/close', { sessionId }, { timeoutMs: CLOSE_TIMEOUT_MS }) } catch {}
    }
    await client?.close()
    await rm(geminiDir, { recursive: true, force: true })
  }
}

async function discoverModels(subprocess, cwd, signal) {
  let supportsImages
  try {
    const catalog = await withCatalogSession(subprocess, cwd, signal, ({ models, currentId, initialOptions }) => ({
      models: models.map(model => modelFromOption(model, model.value === currentId ? initialOptions : undefined)),
      defaultModelId: models.some(model => model.value === currentId) ? currentId : undefined,
      reasoningProbes: new Map(),
    }), image => { supportsImages = image })
    return { ...catalog, supportsImages, source: 'acp' }
  } catch (acpError) {
    signal.throwIfAborted()
    try {
      return { models: await runModels(subprocess, cwd, signal), supportsImages, source: 'cli' }
    } catch {
      signal.throwIfAborted()
      const failure = asLlmError(acpError)
      if (failure.code === 'AUTH') throw failure
      throw new LlmError('Could not discover Antigravity models via ACP or agy models. Check diagnostics under Plugins → Antigravity models and subagent.', 'DISCOVERY_FAILED')
    }
  }
}

function modelModalities(supportsImages) {
  return supportsImages === undefined ? {} : { inputModalities: supportsImages ? ['text', 'image'] : ['text'] }
}

function reasoningFor(subprocess, cwd, catalog, model, lifetime) {
  if (!model || !catalog.reasoningProbes || model.id === catalog.defaultModelId) return model?.reasoning
  const probes = catalog.reasoningProbes
  if (!probes.has(model.id)) {
    const probe = withCatalogSession(subprocess, cwd, lifetime, async ({ optionsFor }) => reasoningInfo(await optionsFor(model.id)))
      .then(reasoning => {
        if (reasoning) model.reasoning = reasoning
        return reasoning
      })
      .catch(() => {
        lifetime.throwIfAborted()
        // A transient failure leaves this model eligible for the next lookup.
        probes.delete(model.id)
        return undefined
      })
    probes.set(model.id, probe)
  }
  return probes.get(model.id)
}

function failureCode(error) {
  switch (error?.code) {
    case 'ACP_AUTH_REQUIRED': return 'AUTH'
    case 'ACP_TIMEOUT': return 'TIMEOUT'
    case 'ACP_ABORTED': return 'ABORTED'
    case 'ACP_INVALID_RESPONSE': case 'ACP_PROTOCOL_MISMATCH': return 'INVALID_RESPONSE'
    case 'ACP_DISCONNECTED': case 'ACP_START_FAILED': case 'AGY_UNAVAILABLE': return 'TRANSPORT'
    case 'ACP_REQUEST_TOO_LARGE': return 'PROMPT_TOO_LARGE'
  }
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
  if (error?.code === 'ACP_AUTH_REQUIRED') {
    return new LlmError('Antigravity requires sign-in. Open Plugins → Antigravity models and subagent, then retry.', 'AUTH')
  }
  const message = `${prefix}: ${String(error?.message ?? error)}`
  return new LlmError(message, failureCode(error))
}

function finishFor(stopReason, cancelled, hasVisibleContent = false) {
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
  if (['end_turn', 'max_turn_requests'].includes(stopReason) && !hasVisibleContent) {
    return { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'Antigravity ended the turn without returning content.' } }
  }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  return { kind: 'stop' }
}

function updateText(update) {
  return typeof update?.content?.text === 'string' ? update.content.text : ''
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

// ACP reports tool status as deltas. Associate them only with an identified
// call in this prompt, not every prior invocation of the same tool. The HTTP
// bridge is still the only source of executable DSH calls.
function observeTool(pending, update, delta = false) {
  if (!pending?.bridge) return false
  const { bridge, toolsById } = pending
  const call = update.toolCall ?? update
  const id = call.toolCallId ?? update.toolCallId
  const name = bridge.canonicalToolName(call.name) ?? bridge.canonicalAcpToolCall(call)
  const known = toolsById.get(id)
  if (!name) {
    // Never let a cached ID override contradictory input or grant permission.
    return delta && Boolean(known) && (call.name == null || call.name === known.wireName) && call.args == null &&
      call.rawInput == null && call.structuredInput == null && call.structured_input == null
  }
  if (known) return known.name === name
  if (typeof id === 'string' && id) toolsById.set(id, { name, wireName: call.name })
  if (name === bridge.historyName) return true
  if (delta && !id && pending.lastTool === name) return true
  if (pending.announcedTool && pending.announcedTool !== name) return false
  pending.announcedTool = name
  return true
}

function changesSession(resource, update, idle = false) {
  const kind = update?.sessionUpdate
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    return !observeTool(resource.pendingPrompt, update, kind === 'tool_call_update')
  }
  if (kind === 'config_option_update') {
    // agy 1.5.23 broadcasts the current model, effort and mode at prompt start.
    const selection = configSelection(update.configOptions ?? update.config_options)
    return !selection || selection !== resource.selection
  }
  if (kind === 'agent_thought_chunk') {
    // Thought chunks can arrive just after session/prompt resolves. They are
    // informational transcript content, not evidence that the reusable session changed.
    return typeof update.content?.text !== 'string'
  }
  if (kind === 'agent_message_chunk') return idle || typeof update.content?.text !== 'string'
  // Native auto-compaction is internal to the ACP session. It is not a new
  // assistant message, nor a DSH checkpoint to replay or expose to the user.
  if (kind === 'compaction_update' || kind === 'compaction_summary_chunk') return false
  return !['usage_update', 'available_commands_update', 'session_info_update'].includes(kind)
}

// Do not keep the previous stream closure (messages, chunks, attachments) in the pool.
function watchIdle(resource) {
  resource.client.onPermission = undefined
  resource.client.onUpdate = params => {
    if (params?.sessionId === resource.sessionId && changesSession(resource, params.update, true)) resource.dirty = true
  }
}

function startPrompt(resource, prompt, updates, pool, key) {
  const { client, sessionId, bridge } = resource
  const pending = { updates, bridge, toolsById: new Map() }
  resource.pendingPrompt = pending
  const settle = item => {
    pending.settled = true
    bridge?.disarm()
    // An upstream timeout while DSH runs tools invalidates the waiting MCP
    // request. The next step must replay the committed results, not this error.
    if (pending.calls) {
      resource.dirty = true
      pool.release(key, false, resource)
    }
    updates.push(item)
    return item.result
  }
  pending.promptPromise = client.request('session/prompt', { sessionId, prompt }).then(
    result => settle({ kind: 'response', result }),
    error => settle({ kind: 'error', error }),
  )
  return pending
}

function parkHandoff(resource, signal, pool, key) {
  const pending = resource.pendingPrompt
  resource.bridge.disarm()
  watchIdle(resource)
  if (!signal) return
  const abort = () => {
    resource.controller.abort()
    pool.release(key, false, resource)
  }
  signal.addEventListener('abort', abort, { once: true })
  pending.detach = () => signal.removeEventListener('abort', abort)
}

async function closeConversation(resource, publish) {
  const { client, sessionId, closeSupported, bridge } = resource
  const geminiDir = resource.geminiDir
  resource.geminiDir = undefined
  const pendingPrompt = resource.pendingPrompt
  let clean = false
  if (pendingPrompt) {
    pendingPrompt.detach?.()
    if (!pendingPrompt.settled) resource.controller.abort()
  }
  if (bridge) {
    bridge.disarm()
    await bridge.close()
  }
  if (pendingPrompt) {
    await pendingPrompt.promptPromise
    resource.pendingPrompt = undefined
  }
  if (client) {
    // Observe any late transcript changes until the upstream session is closed.
    watchIdle(resource)
    if (sessionId && closeSupported && !client.disconnected) {
      try {
        await client.request('session/close', { sessionId }, { timeoutMs: CLOSE_TIMEOUT_MS })
        clean = true
      } catch {}
    }
    await client.close()
  }
  const saved = clean && !resource.dirty && publish?.()
  if (geminiDir && !saved) await rm(geminiDir, { recursive: true, force: true })
}

const CATALOG_RETRY_DELAY_MS = 1000

class AntigravityAdapter extends LlmAdapter {
  discovery = new AbortController()

  constructor(subprocess, attachments, sessions, config, cursorStore) {
    super()
    this.subprocess = subprocess
    this.attachments = attachments
    this.sessions = sessions
    this.config = config
    this.cursorStore = cursorStore
    this.conversations = new ConversationPool((resource, idle) => closeConversation(resource, () => {
      if (!idle?.owner || !resource.directoryId || !resource.canResume || !resource.selection || idle.cursor.kind === 'handoff') return false
      return this.cursorStore.publish(idle.key, idle.owner, {
        cursor: idle.cursor, route: idle.route, selection: resource.selection,
        sessionId: resource.sessionId, directoryId: resource.directoryId,
        historyRefs: resource.historyRefs,
      })
    }))
  }

  refreshCatalog() {
    if (this.discovery.signal.aborted) return
    this.cursorStore?.clear()
    this.conversations.clear()
    this.catalog = undefined
    this.catalogFor()
  }

  catalogFor(cwd = process.cwd()) {
    const { signal } = this.discovery
    if (signal.aborted) return Promise.reject(signal.reason)
    const cached = this.catalog
    if (cached?.cwd === cwd && performance.now() < cached.retryAt) return cached.promise

    const promise = discoverModels(this.subprocess, cwd, signal)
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
    this.discovery.abort(new LlmError('Antigravity adapter is closed.', 'ABORTED'))
    await Promise.allSettled([this.conversations.dispose(), this.catalog?.promise])
    await this.cursorStore?.close()
  }

  workspaceFor(sessionId) {
    const cwd = sessionId ? this.sessions?.get(sessionId)?.header.cwd : undefined
    return cwd ?? process.cwd()
  }

  providerInfo(provider) {
    return { id: provider, name: 'Antigravity' }
  }

  providerRetryPolicy() {
    return resolveRetryPolicy({
      mode: 'normal',
      retryableCodes: ANTIGRAVITY_RETRYABLE_CODES,
    }, 'llm: provider "antigravity" retryPolicy')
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
    const disabledModels = disabledModelIds(this.config)
    return models.filter(model => !disabledModels.has(model.id))
      .map(model => ({ provider, ...model, ...modelModalities(supportsImages) }))
  }

  async resolveModel(provider, model, signal, cwd = process.cwd(), catalog = this.catalogFor(cwd)) {
    const state = await waitForCatalog(catalog, signal)
    const selected = this.routeModel(model, state)
    const reasoning = await waitForCatalog(reasoningFor(this.subprocess, cwd, state, selected, this.discovery.signal), signal)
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
    const disabledModels = disabledModelIds(this.config)
    if (disabledModels.has(model) || disabledModels.has(info?.id)) {
      throw new LlmError(`Antigravity model ${info?.id ?? model} is disabled. Enable it under Plugins → Antigravity models and subagent.`, 'MODEL_DISABLED')
    }
    return info
  }

  async openConversation(resource, options, cwd, model, catalogModel, description, onUpdate, resumeId) {
    // DSH supplies the tool surface through its MCP bridge. Disable agy's default
    // customizations for tool-enabled chats so bundled MCP/terminal tools cannot
    // conflict with the bridge or trigger an unrelated permission request.
    const geminiDir = resource.geminiDir ??= await mkdtemp(resolvePath(tmpdir(), 'dsh-agy-gemini-'))
    // DSH includes the original tool catalog for cache locality on summaries.
    // A checkpoint must be text only, never a new tool request.
    const summary = options.purpose === 'compaction'
    const enableTools = !summary && options.tools?.length
    const args = description ? ['--agent', 'image-generator', '--include-default-customizations=false']
      : ['--sandbox', ...(enableTools ? ['--process-per-session'] : []),
        ...(enableTools || summary ? ['--include-default-customizations=false'] : [])]
    args.push('--gemini-dir', geminiDir)
    const { client, initialized } = await startAcpClient(this.subprocess, {
      cwd, signal: resource.controller.signal, args, clientInfo,
      sessionCompaction: !description && options.purpose == null,
    })
    resource.client = client
    let latestConfigOptions
    client.onUpdate = params => {
      if (params?.sessionId === resource.sessionId && params.update?.sessionUpdate === 'config_option_update') {
        const values = params.update.configOptions ?? params.update.config_options
        if (Array.isArray(values)) latestConfigOptions = values
      }
      onUpdate(params)
    }
    const promptCapabilities = initialized?.agentCapabilities?.promptCapabilities ?? initialized?.agent_capabilities?.prompt_capabilities
    resource.supportsImages = promptCapabilities?.image === true

    const { created, prepared } = await startChatSession({
      resource, initialized, options, cwd, resumeId, withTools: !description && enableTools, image: Boolean(description),
      measure: input => encodePrompt(input, this.attachments, resource.supportsImages, undefined, true),
    })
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
    return prepared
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
      const imagePrompt = description && [textBlock(
        `Generate exactly one image from the description below, without reference images. If generate_image is available, use it directly. If image generation is provided by a subagent, call invoke_subagent once with TypeName "image-generator" and Role "Image Generator" and pass it the description. Wait for that image to finish. Use only one generation route. The client will display the result. Do not copy the file or include paths or Markdown image links in your reply.\n\n${description}`,
      )]
      // This standalone request has no replayable history to compact.
      if (imagePrompt) checkPromptSize(imagePrompt, {})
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
      pendingPrompt?.detach?.()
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
      const prior = claim?.prior
      let coldOptions
      if (call.start && prior) this.cursorStore.discard(prior.directoryId)
      if (!call.start) {
        const start = prior?.route === call.route && typeof prior?.sessionId === 'string' && prior.sessionId.length > 0
          ? continuationStart(prior.cursor, options) : 0
        if (prior && !start) this.cursorStore.discard(prior.directoryId)
        if (start) {
          try {
            resource.geminiDir = await this.cursorStore.acquireDirectory(prior.directoryId, true)
            if (!resource.geminiDir) throw new Error('Native session cache no longer available')
            resource.directoryId = prior.directoryId
            if (prior.historyRefs) {
              if (!Array.isArray(prior.historyRefs) || !prior.historyRefs.every(i => Number.isSafeInteger(i) && i >= 0 && i < prior.cursor.count)) {
                throw new Error('Invalid ACP history index')
              }
              resource.historyRefs = prior.historyRefs
            }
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
        if (!call.start) {
          if (call.owner) {
            resource.geminiDir = await this.cursorStore.acquireDirectory(call.owner, false)
            if (resource.geminiDir) resource.directoryId = call.owner
          }
          coldOptions = await this.openConversation(resource, options, cwd, model, catalogModel, description, onUpdate)
        }
      }
      const { client, sessionId, bridge, supportsImages, selectedModel } = resource
      client.onUpdate = onUpdate
      resource.controller.signal.throwIfAborted()
      // A pending prompt is still waiting for its MCP result. Its next DSH
      // model step resolves that request instead of submitting duplicate history.
      let promptBlocks
      if (!pendingPrompt) {
        // Retained sessions already have the system prompt, tool guidance and
        // committed prior turns. Encode only messages after the verified cursor.
        const promptOptions = call.start ? { ...options, system: undefined, messages: options.messages.slice(call.start) } : coldOptions
        const continuedInMemory = Boolean(call.start && !call.resumed)
        promptBlocks = imagePrompt ?? await promptContent(
          promptOptions,
          this.attachments,
          supportsImages,
          ref => this.imageRequestTarget(PROVIDER, selectedModel, ref),
          continuedInMemory ? undefined : bridge,
          !continuedInMemory,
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
        client.onPermission = params => {
          if (cancelled || options.signal?.aborted || params?.sessionId !== sessionId ||
              !(bridge.ownsToolName(params.toolCall?.name) || bridge.canonicalAcpToolCall?.(params.toolCall)) || !Array.isArray(params.options)) return
          const once = params.options.find(option => option?.kind === 'allow_once' && typeof option.optionId === 'string')
          if (once) {
            // A permission request may precede the first tool notification.
            if (!observeTool(resource.pendingPrompt, params.toolCall)) resource.dirty = true
            return { outcome: 'selected', optionId: once.optionId }
          }
        }
        bridge.arm(
          (calls, toolName) => updates.push({ kind: 'tool', calls, toolName }),
          resource.historyRefs && historyReader(options.messages, resource.historyRefs),
        )
      } else if (description) {
        nativeImages = await createNativeImages({
          sessionId, signal: options.signal, maxBytes: this.attachments?.imageLimits?.maxImageBytes,
        })
        client.onPermission = params => {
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
        } catch (error) {
          resource.dirty = true
          if (error?.code === REPLAY_TOO_LARGE || options.signal?.aborted) throw error
          await closeConversation(resource)
          yield* this.stream(options, catalog)
          return
        }
        options.signal?.throwIfAborted()
      } else {
        inPrompt = true
        pendingPrompt = startPrompt(resource, promptBlocks, updates, this.conversations, key)
      }

      const imageOutput = createImageOutput(this.attachments, options.signal)
      let nextIndex = 0
      let activeText
      const answer = []
      // Thought blocks are useful transcript content, but they do not answer the user.
      let hasVisibleContent = false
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
        hasVisibleContent = true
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
          if (pendingPrompt.announcedTool && pendingPrompt.announcedTool !== expectedName) resource.dirty = true
          pendingPrompt.lastTool = expectedName
          pendingPrompt.announcedTool = undefined
          if (!retainHandoff) {
            client.onPermission = undefined
            try { client.notify('session/cancel', { sessionId }) } catch {}
            bridge.disarm()
            void bridge.close()
            response = await settleToolPrompt(pendingPrompt.promptPromise, options.signal)
            if (resource.pendingPrompt === pendingPrompt) resource.pendingPrompt = undefined
            pendingPrompt = undefined
          }
          break
        }
        if (item.kind === 'error') throw item.error
        if (item.kind === 'response') {
          const stopReason = item.result?.stopReason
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
            if (type === 'text') hasVisibleContent = true
            yield { type: `${type}-delta`, index: activeText.index, text: delta }
          }
        }
      }

      inPrompt = false
      if (!toolCalls) {
        if (pendingPrompt?.announcedTool) resource.dirty = true
        bridge?.disarm()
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
        : toolCalls ? { kind: 'tool-calls' } : finishFor(response?.stopReason, false, hasVisibleContent)
      if (description && finish.kind !== 'aborted' && response?.stopReason === 'end_turn' && !imageCount) {
        yield { type: 'finish', reason: { kind: 'error', failure: {
          code: 'IMAGE_NOT_GENERATED', message: 'Antigravity 没有返回可用图片。请检查所选模型和账号是否支持生图，然后重试。 No image was returned. Check model access and quota.',
        } } }
      } else {
        if (retainHandoff && call.retain && !resource.dirty && !imageCount && finish.kind === 'tool-calls' && pendingPrompt?.calls && !pendingPrompt.settled) {
          parkHandoff(resource, options.signal, this.conversations, key)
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
  return new AntigravityAdapter(ctx.subprocess, ctx.attachments, ctx.sessions, config,
    config?.persistNativeSessions === false ? undefined : cursorStore)
}
