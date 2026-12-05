import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import manifest from './package.json' with { type: 'json' }
import { startAcpClient } from './acp-client.js'
import { imageRequest } from './image-request.js'
import { createImageOutput } from './image-output.js'
import { createNativeImages } from './native-images.js'
import { findModelOption, optionValues } from './model-catalog.js'

const ACP_CLIENT_INFO = { name: 'dsh-antigravity', version: manifest.version }
const SETUP_MS = 30_000
const PROMPT_MS = 180_000
const CLOSE_MS = 3_000
const MAX_TASK_BYTES = 1024 * 1024
const MAX_RESULT_TEXT = 128 * 1024
const MAX_RECORDED_UPDATES = 256

export const AGENT_NAME = 'antigravity'

function isAuthError(error) {
  return ['AUTH', 'ACP_AUTH_REQUIRED'].includes(error?.code)
    || /authentication required|not signed in/i.test(error?.message ?? '')
}

function publicError(code, message) {
  return Object.assign(new Error(message), { code })
}

async function newSession(client, cwd, signal, onOpen) {
  try {
    const session = await client.request('session/new', { cwd, mcpServers: [] }, { signal, timeoutMs: SETUP_MS })
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('Missing ACP session id')
    onOpen?.(session.sessionId)
    return session
  } catch (error) {
    signal.throwIfAborted()
    if (isAuthError(error)) {
      throw publicError('AUTH', 'Antigravity requires sign-in in Settings → Built-in plugins → Antigravity.')
    }
    throw publicError('ACP_SESSION_FAILED', 'Could not open an Antigravity ACP session. Check the CLI and sign-in status.')
  }
}

async function closeSession(client, initialized, sessionId) {
  if (!client) return
  if (sessionId && initialized?.agentCapabilities?.sessionCapabilities?.close) {
    try { await client.request('session/close', { sessionId }, { timeoutMs: CLOSE_MS }) } catch {}
  }
  await client.close()
}

async function readModelFallback(subprocess, cwd, signal) {
  const executable = await subprocess.resolveExecutable('agy', undefined, signal)
  const handle = subprocess.spawn({ argv: [executable, 'models'], cwd, signal, graceMs: 1_000, stdio: {
    stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 8 * 1024 },
  } })
  try {
    const exit = await handle.done
    if (exit.exitCode !== 0) throw new Error('agy models unavailable')
    const { text } = await handle.collected.stdout.readFrom(0)
    const models = new Map()
    for (const line of text.split(/\r?\n/)) {
      const [id, ...labels] = line.trim().split(/\t+/)
      if (/^[a-z\d][a-z\d._:-]*$/i.test(id) && !models.has(id)) {
        models.set(id, { id, name: labels.join('\t').trim() || id })
      }
    }
    if (!models.size) throw new Error('No models returned')
    return [...models.values()]
  } finally {
    await handle.waitForExit()
  }
}

export function createAgyCatalog(subprocess, cwd) {
  let entry
  let disposed = false

  async function inspect(signal) {
    let client, initialized, sessionId
    try {
      ({ client, initialized } = await startAcpClient(subprocess, { cwd, signal, clientInfo: ACP_CLIENT_INFO, timeoutMs: SETUP_MS }))
      const session = await newSession(client, cwd, signal, id => { sessionId = id })
      const rows = optionValues(findModelOption(session.configOptions))
      if (!rows.length) throw new Error('ACP returned no models')
      return { source: 'acp', models: rows.map(({ value, name }) => ({ id: value, name })) }
    } finally {
      await closeSession(client, initialized, sessionId)
    }
  }

  function get(refresh = false) {
    if (disposed) throw new Error('Antigravity plugin has unloaded.')
    if (entry && !refresh && Date.now() < entry.retryAt) return entry.promise
    if (refresh) entry?.controller.abort()
    const current = { controller: new AbortController(), retryAt: Infinity, source: 'unknown' }
    const signal = AbortSignal.any([current.controller.signal, AbortSignal.timeout(60_000)])
    current.promise = (async () => {
      try {
        const result = await inspect(signal)
        current.source = result.source
        return result.models
      } catch (error) {
        if (current.controller.signal.aborted) throw error
        try {
          const models = await readModelFallback(subprocess, cwd, signal)
          current.source = 'cli'
          return models
        } catch {
          current.source = isAuthError(error) ? 'auth' : 'unavailable'
          current.retryAt = Date.now() + 1_000
          throw publicError(current.source === 'auth' ? 'AUTH' : 'DISCOVERY_FAILED',
            current.source === 'auth' ? 'Antigravity requires sign-in.' : 'Could not discover Antigravity models.')
        }
      }
    })()
    void current.promise.catch(() => {})
    entry = current
    return current.promise
  }

  return {
    get,
    get source() { return entry?.source ?? 'unknown' },
    dispose() { disposed = true; entry?.controller.abort() },
  }
}

function disabledModels(config) {
  const setting = config.disabledModels
  return new Set((typeof setting?.get === 'function' ? setting.get() : setting) ?? [])
}

async function selectModel(client, session, config, signal) {
  const option = findModelOption(session.configOptions)
  const disabled = disabledModels(config)
  const values = optionValues(option).filter(entry => !disabled.has(entry.value))
  if (!option || !values.length) throw publicError('NO_MODEL', 'Enable a model in Antigravity settings and try again.')
  const current = option.currentValue ?? option.value
  if (values.some(entry => entry.value === current)) return current
  const { value } = values[0]
  await client.request('session/set_config_option', { sessionId: session.sessionId, configId: option.id, value }, { signal, timeoutMs: SETUP_MS })
  return value
}

async function taskContent(blocks, initialized, attachments, signal) {
  const result = []
  let textBytes = 0
  for (const block of blocks) {
    signal.throwIfAborted()
    if (block.type === 'text') {
      textBytes += Buffer.byteLength(block.text)
      if (textBytes > MAX_TASK_BYTES) throw publicError('TASK_TOO_LARGE', 'The Antigravity task is too large. Send a shorter task or attach a file.')
      if (block.text) result.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      if (!initialized?.agentCapabilities?.promptCapabilities?.image || !attachments?.readImageRequest) {
        throw publicError('IMAGE_UNAVAILABLE', 'This Antigravity ACP session cannot read image attachments.')
      }
      const ref = block.attachment
      const { mediaType, data } = await attachments.readImageRequest(ref, {
        width: ref.width, height: ref.height, maxBytes: Math.min(ref.bytes, 12 * 1024 * 1024),
      }, signal)
      if (!(data instanceof Uint8Array) || !data.byteLength || typeof mediaType !== 'string') {
        throw publicError('IMAGE_UNAVAILABLE', 'Could not read the Antigravity image attachment.')
      }
      result.push({ type: 'image', mimeType: mediaType, data: Buffer.from(data).toString('base64') })
    } else if (block.type === 'file') {
      const { attachment } = block
      const path = attachments?.fileHostPath?.(attachment)
      if (typeof path !== 'string' || !isAbsolute(path)) throw publicError('FILE_UNAVAILABLE', 'This Antigravity session cannot read the attached file.')
      result.push({ type: 'resource_link', uri: pathToFileURL(path).href, name: attachment.name, size: attachment.bytes })
    } else {
      throw publicError('UNSUPPORTED_INPUT', 'Antigravity tasks can contain text and supported attachments.')
    }
  }
  if (!result.length) throw publicError('EMPTY_TASK', 'Enter a self-contained task for Antigravity.')
  return result
}

const stopReasons = new Map([
  ['end_turn', 'completed'], ['max_tokens', 'max-tokens'], ['refusal', 'refusal'], ['cancelled', 'aborted'],
])

function imagePrompt(blocks) {
  if (blocks.some(block => block.type !== 'text')) return undefined
  return imageRequest({ messages: [{ role: 'user', content: blocks }] })
}

function subagentEnabled(config) {
  const setting = config.subagentEnabled
  const value = typeof setting?.get === 'function' ? setting.get() : setting
  return value !== false
}

export function createAntigravityAgent(subprocess, attachments, config, lifetime) {
  const active = new Set()
  return {
    name: AGENT_NAME,
    inheritsParentContext: false,
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: true },
    async start(request) {
      const parentDepth = Math.max(request.parent?.options?.subagentDepth ?? 0, request.parent?.session?.header?.delegationDepth ?? 0)
      if (request.maxDepth !== undefined && parentDepth >= request.maxDepth) {
        throw publicError('DEPTH_LIMIT', 'This Antigravity delegation would exceed the allowed subagent depth.')
      }
      const controller = new AbortController()
      const signal = AbortSignal.any([request.signal, lifetime, controller.signal])
      signal.throwIfAborted()
      if (!subagentEnabled(config)) {
        throw publicError('DISABLED', 'Antigravity subagent is disabled in Settings → Built-in plugins → Antigravity.')
      }
      const finished = Promise.withResolvers()
      active.add(finished.promise)
      let client, initialized, sessionId, scratch, nativeImages, closing
      let textSize = 0
      let imageSize = 0
      let outputTruncated = false
      const imageLimit = Math.min(32 * 1024 * 1024, attachments?.imageLimits?.maxMessageImageBytes ?? Infinity)
      const output = []
      const imageWriter = createImageOutput(attachments, signal)
      const record = content => {
        if (content.type === 'text') {
          if (typeof content.text !== 'string') return
          const delta = content.text.slice(0, MAX_RESULT_TEXT - textSize)
          textSize += delta.length
          outputTruncated ||= delta.length < content.text.length
          if (!delta) return
          if (output.at(-1)?.type === 'text') {
            output.at(-1).text += delta
            return
          }
          content = { type: 'text', text: delta }
        } else {
          const encoded = content.type === 'image' ? content.data : content.resource?.blob
          if (typeof encoded !== 'string') return
          const bytes = Math.ceil(encoded.length * 3 / 4)
          if (imageSize + bytes > imageLimit) {
            outputTruncated = true
            return
          }
          imageSize += bytes
        }
        if (output.length < MAX_RECORDED_UPDATES) output.push(content)
        else outputTruncated = true
      }
      const onUpdate = ({ sessionId: updatedId, update } = {}) => {
        if (updatedId !== sessionId || !update || signal.aborted) return
        nativeImages?.observe(update)
        if (update.sessionUpdate !== 'agent_message_chunk') return
        const { content } = update
        if (content?.type === 'text' || content?.type === 'image' || content?.type === 'resource' &&
          typeof content.resource?.mimeType === 'string' && content.resource.mimeType.startsWith('image/')) {
          record(content)
        }
      }
      const cleanup = () => closing ??= (async () => {
        try { await closeSession(client, initialized, sessionId) } finally {
          try { if (scratch) await rm(scratch, { force: true, recursive: true }) } finally {
            active.delete(finished.promise)
            finished.resolve()
          }
        }
      })()
      try {
        const description = imagePrompt(request.prompt)
        const args = ['--sandbox']
        if (description) {
          scratch = await mkdtemp(join(tmpdir(), 'dsh-agy-image-'))
          args.push('--agent', 'image-generator', '--include-default-customizations=false')
        }
        const cwd = scratch ?? request.cwd
        const opened = await startAcpClient(subprocess, { cwd, signal, args, onUpdate, clientInfo: ACP_CLIENT_INFO, timeoutMs: SETUP_MS,
          onPermission: params => !signal.aborted ? nativeImages?.permission(params) : undefined,
        })
        client = opened.client
        initialized = opened.initialized
        const session = await newSession(client, cwd, signal, id => { sessionId = id })
        await selectModel(client, session, config, signal)
        const prompt = description
          ? [{ type: 'text', text: `Generate one image using your image generation tool. The client displays the result.\n\n${description}` }]
          : await taskContent(request.prompt, initialized, attachments, signal)
        if (description) nativeImages = await createNativeImages({ sessionId, signal, maxBytes: attachments?.imageLimits?.maxImageBytes })
        const result = (async () => {
          let stopReason = 'error'
          let diagnostic
          try {
            const response = await client.request('session/prompt', { sessionId, prompt }, { signal, timeoutMs: PROMPT_MS })
            stopReason = stopReasons.get(response?.stopReason) ?? 'error'
            if (stopReason === 'error') diagnostic = 'Antigravity stopped before completing the task.'
          } catch {
            if (signal.aborted) return { output: [], stopReason: 'aborted' }
            diagnostic = 'The Antigravity ACP request failed or timed out. Check the connection before trying again.'
          }
          if (signal.aborted) return { output: [], stopReason: 'aborted' }
          const blocks = []
          try {
            for (const block of output) {
              if (block.type === 'text') blocks.push(block)
              else blocks.push({ type: 'image', attachment: await imageWriter.saveInline(block) })
            }
            if (nativeImages && stopReason === 'completed' && !blocks.some(block => block.type === 'image')) {
              for (const image of await nativeImages.collect()) {
                blocks.push({ type: 'image', attachment: await imageWriter.saveBytes(image.bytes, image.mimeType) })
              }
            }
          } catch {
            if (signal.aborted) return { output: [], stopReason: 'aborted' }
            stopReason = 'error'
            diagnostic = 'Could not save a returned Antigravity attachment.'
          }
          if (outputTruncated) blocks.push({ type: 'text', text: '[Antigravity output truncated by DSH.]' })
          if (stopReason === 'completed' && (description ? !blocks.some(block => block.type === 'image') : !blocks.length)) {
            stopReason = 'error'
            diagnostic = description ? 'Antigravity returned no image.' : 'Antigravity returned no answer.'
          }
          return { output: blocks, stopReason, ...(diagnostic && { diagnostic }) }
        })().finally(cleanup)
        return {
          id: randomUUID(), result,
          async dispose() { controller.abort(); await cleanup() },
        }
      } catch (error) {
        await cleanup()
        signal.throwIfAborted()
        if (['AUTH', 'ACP_SESSION_FAILED', 'NO_MODEL', 'EMPTY_TASK', 'TASK_TOO_LARGE', 'IMAGE_UNAVAILABLE', 'FILE_UNAVAILABLE', 'UNSUPPORTED_INPUT'].includes(error?.code)) throw error
        throw publicError('ACP_START_FAILED', 'Could not start Antigravity ACP. Check agy and the Antigravity settings.')
      }
    },
    async drain() { await Promise.allSettled(active) },
  }
}
