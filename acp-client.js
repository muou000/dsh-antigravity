import { Buffer } from 'node:buffer'
import { agyProcessCwd } from './agy-cwd.js'

const PROTOCOL_VERSION = 1
const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_GRACE_MS = 5_000
const MAX_FRAME_BYTES = 32 * 1024 * 1024
const MAX_PENDING = 64
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isId = value => typeof value === 'string' || Number.isSafeInteger(value)

export class AcpClientError extends Error {
  constructor(code, message, rpcCode) {
    super(message)
    this.name = code === 'ACP_ABORTED' ? 'AbortError' : 'AcpClientError'
    this.code = code
    if (Number.isSafeInteger(rpcCode)) this.rpcCode = rpcCode
  }
}

const aborted = () => new AcpClientError('ACP_ABORTED', 'Antigravity ACP request cancelled.')
const timedOut = rpcCode => new AcpClientError('ACP_TIMEOUT', 'Antigravity ACP request timed out.', rpcCode)
const disconnected = () => new AcpClientError('ACP_DISCONNECTED', 'Antigravity ACP connection closed.')
const invalidResponse = () => new AcpClientError('ACP_INVALID_RESPONSE', 'Antigravity sent invalid ACP data.')

async function* frames(stdout, maxFrameBytes) {
  let chunks = []
  let length = 0
  for await (const data of stdout) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
    let start = 0
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start)
      const end = newline === -1 ? bytes.length : newline
      if (end > start) {
        length += end - start
        // A CR can arrive in a separate chunk from the LF that completes it.
        if (length > maxFrameBytes && !(length === maxFrameBytes + 1 && bytes[end - 1] === 13)) throw invalidResponse()
        chunks.push(bytes.subarray(start, end))
      }
      if (newline === -1) break
      if (length) {
        const frame = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)
        if (frame[length - 1] === 13) length--
        if (length) yield frame.toString('utf8', 0, length)
      }
      chunks = []
      length = 0
      start = newline + 1
    }
  }
  if (length) throw invalidResponse()
}

async function waitAtMost(exit, ms) {
  let timer
  try {
    return await Promise.race([exit, new Promise(resolve => { timer = setTimeout(resolve, ms, false) })])
  } finally { clearTimeout(timer) }
}

class AcpClient {
  nextId = 1
  pending = new Map()
  disconnected = false
  closing = undefined

  constructor(handle, { signal, graceMs, timeoutMs, maxFrameBytes, onUpdate, onPermission }) {
    this.handle = handle
    this.graceMs = graceMs
    this.timeoutMs = timeoutMs
    this.maxFrameBytes = maxFrameBytes
    this.onUpdate = onUpdate
    this.onPermission = onPermission
    this.signal = signal
    this.onAbort = () => {
      this.fail(aborted(), true)
      void this.close()
    }
    signal?.addEventListener('abort', this.onAbort, { once: true })
    // stdin failure can arrive after write() returns. stdout EOF owns regular exits.
    handle.stdin?.on?.('error', () => this.fail(disconnected()))
    void Promise.resolve(handle.done).catch(() => this.fail(disconnected()))
    void this.read()
    if (signal?.aborted) this.onAbort()
  }

  send(message) {
    if (this.disconnected || !this.handle.stdin) throw disconnected()
    const line = JSON.stringify(message)
    if (Buffer.byteLength(line) > this.maxFrameBytes) {
      throw new AcpClientError('ACP_REQUEST_TOO_LARGE', 'Antigravity ACP request exceeds the transport size limit.')
    }
    try { this.handle.stdin.write(`${line}\n`) } catch { throw disconnected() }
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  respond(id, result, error) {
    if (this.disconnected) return
    try { this.send({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) }
    catch { this.fail(disconnected()) }
  }

  cancel(sessionId) {
    if (typeof sessionId === 'string' && sessionId) {
      try { this.notify('session/cancel', { sessionId }) } catch {}
    }
  }

  async read() {
    try {
      for await (const frame of frames(this.handle.stdout, this.maxFrameBytes)) {
        if (this.disconnected) break
        let message
        try { message = JSON.parse(frame) } catch { throw invalidResponse() }
        if (!isObject(message) || message.jsonrpc !== '2.0') throw invalidResponse()
        if (typeof message.method === 'string') {
          if (isId(message.id)) {
            if (message.method === 'session/request_permission') {
              // Permission callbacks return immediately. Slow application work cannot stall cancellation.
              let outcome
              try { outcome = this.onPermission?.(message.params) } catch {}
              const selected = outcome?.outcome === 'selected' && typeof outcome.optionId === 'string' &&
                Array.isArray(message.params?.options) && message.params.options.some(option => option?.optionId === outcome.optionId)
              this.respond(message.id, { outcome: selected
                ? { outcome: 'selected', optionId: outcome.optionId } : { outcome: 'cancelled' } })
            } else {
              this.respond(message.id, undefined, { code: -32601, message: 'ACP client method is unavailable.' })
            }
          } else if (!Object.hasOwn(message, 'id') && message.method === 'session/update') {
            try { this.onUpdate?.(message.params) } catch {
              throw new AcpClientError('ACP_UPDATE_FAILED', 'Could not process an Antigravity session update.')
            }
          }
          continue
        }
        const hasResult = Object.hasOwn(message, 'result')
        const hasError = Object.hasOwn(message, 'error')
        if (!isId(message.id) || hasResult === hasError || (hasError && !isObject(message.error))) throw invalidResponse()
        const pending = this.pending.get(message.id)
        if (!pending) continue
        if (hasError) {
          // The remote message and data may contain prompt text, credentials, or paths.
          const { code, message: detail } = message.error
          if (code === -32000 || /\bauthentication required\b/i.test(detail)) {
            pending.reject(new AcpClientError('ACP_AUTH_REQUIRED', 'Sign in to Antigravity before running the agent.', code))
          } else if (/timeout|timed out/i.test(detail)) {
            pending.reject(timedOut(code))
          } else pending.reject(new AcpClientError('ACP_RPC_FAILED', 'Antigravity rejected an ACP request.', code))
        } else pending.resolve(message.result)
      }
    } catch (error) {
      this.fail(error instanceof AcpClientError ? error : disconnected(), true)
    } finally {
      this.fail(disconnected())
    }
  }

  fail(error, cancelPending = false) {
    if (this.disconnected) return
    if (cancelPending) for (const pending of this.pending.values()) this.cancel(pending.sessionId)
    this.disconnected = true
    for (const pending of this.pending.values()) pending.reject(error)
  }

  request(method, params, { signal, timeoutMs = this.timeoutMs } = {}) {
    if (signal?.aborted || this.signal?.aborted) return Promise.reject(aborted())
    if (this.disconnected) return Promise.reject(disconnected())
    if (this.pending.size >= MAX_PENDING) {
      return Promise.reject(new AcpClientError('ACP_BUSY', 'Too many outstanding Antigravity ACP requests.'))
    }
    const id = this.nextId++
    const sessionId = method === 'session/prompt' ? params?.sessionId : undefined
    return new Promise((resolve, reject) => {
      let timer
      const settle = () => {
        this.pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const pending = {
        sessionId,
        resolve(value) { settle(); resolve(value) },
        reject(error) { settle(); reject(error) },
      }
      const interrupt = error => {
        if (!this.pending.has(id)) return
        this.cancel(sessionId)
        pending.reject(error)
      }
      const onAbort = () => interrupt(aborted())
      this.pending.set(id, pending)
      timer = setTimeout(() => interrupt(timedOut()), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      try { this.send({ jsonrpc: '2.0', id, method, params }) }
      catch (error) { pending.reject(error) }
    })
  }

  close() {
    if (this.closing) return this.closing
    this.signal?.removeEventListener('abort', this.onAbort)
    this.fail(disconnected(), true)
    this.onUpdate = undefined
    this.onPermission = undefined
    this.closing = Promise.resolve().then(async () => {
      try { this.handle.stdin?.end() } catch {}
      const exit = Promise.resolve().then(() => this.handle.waitForExit()).then(() => true, () => false)
      if (await waitAtMost(exit, this.graceMs)) return
      try { this.handle.terminate() } catch {}
      await waitAtMost(exit, this.graceMs)
    })
    return this.closing
  }
}

export async function startAcpClient(subprocess, {
  cwd, signal, args = [], clientInfo, onUpdate, onPermission,
  sessionCompaction = false,
  timeoutMs = DEFAULT_TIMEOUT_MS, graceMs = DEFAULT_GRACE_MS, maxFrameBytes = MAX_FRAME_BYTES,
} = {}) {
  if (signal?.aborted) throw aborted()
  let handle
  try {
    const executable = await subprocess.resolveExecutable('agy', undefined, signal)
    if (signal?.aborted) throw aborted()
    handle = subprocess.spawn({
      argv: [executable, 'acp', ...args], cwd: agyProcessCwd(cwd), graceMs,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 2048 } },
    })
  } catch (error) {
    if (signal?.aborted) throw aborted()
    throw new AcpClientError(error?.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND' || error?.code === 'ENOENT'
      ? 'AGY_UNAVAILABLE' : 'ACP_START_FAILED', 'Could not start agy ACP. Check the Host PATH and workspace.')
  }
  const client = new AcpClient(handle, { signal, timeoutMs, graceMs, maxFrameBytes, onUpdate, onPermission })
  try {
    const initialized = await client.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false },
        ...(sessionCompaction && { session: { compaction: {} } }),
      },
      ...(clientInfo && { clientInfo }),
    })
    if (initialized?.protocolVersion !== PROTOCOL_VERSION) {
      throw new AcpClientError('ACP_PROTOCOL_MISMATCH', 'Antigravity uses an unsupported ACP protocol version.')
    }
    return { client, initialized }
  } catch (error) {
    await client.close()
    throw error
  }
}
