import { createHash, randomUUID } from 'node:crypto'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Keep only digests in idle sessions. DSH can rewrite old messages under the
// same ids (compaction, instructions, image offload), so ids alone cannot match.
function historyDigest(messages, end) {
  const hash = createHash('sha256')
  for (let i = 0; i < end; i++) {
    const { id, role, content, toolCallId, isError } = messages[i]
    hash.update(JSON.stringify([id, role, content, toolCallId, isError])).update('\n')
  }
  return hash.digest('hex')
}

export function conversationRoute(options, cwd, model) {
  return digest([cwd, options.provider, options.model, model, options.reasoningEffort,
    options.system, options.tools ?? [], options.temperature, options.maxTokens, options.stop])
}

export function checkpoint(messages, answer, kind = 'answer') {
  return { count: messages.length, prefix: historyDigest(messages, messages.length), answer: digest(answer), receipt: randomUUID(), kind }
}

function validToolHandoff(messages, start, assistant) {
  const ids = assistant.content.filter(block => block.type === 'tool-call').map(block => block.id)
  if (!ids.length || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) return false
  const expected = new Set(ids), received = new Set()
  let inputsStarted = false
  for (const message of messages.slice(start)) {
    if (message.role === 'tool') {
      if (inputsStarted || !expected.has(message.toolCallId) || received.has(message.toolCallId)) return false
      received.add(message.toolCallId)
    } else if (message.role === 'user') {
      if (message.source?.kind === 'user') return false
      inputsStarted = true
    } else {
      return false
    }
  }
  return received.size === expected.size
}

export function continuationStart(prior, options) {
  if (!prior || !Number.isSafeInteger(prior.count) || prior.count < 1 || typeof prior.receipt !== 'string' || !prior.receipt) return 0
  const { messages } = options
  const assistant = messages[prior.count]
  if (assistant?.role !== 'assistant' || !assistant.source || assistant.source.provider !== options.provider || assistant.source.model !== options.model ||
      assistant.source.replayState?.response?.antigravityTurn !== prior.receipt || digest(assistant.content) !== prior.answer) return 0
  const start = prior.count + 1
  if (start >= messages.length) return 0
  if (prior.kind === 'handoff') {
    if (!validToolHandoff(messages, start, assistant)) return 0
  } else if (!messages.slice(start).every(message => message.role === 'user')) {
    return 0
  }
  return historyDigest(messages, prior.count) === prior.prefix ? start : 0
}

// Only settled transports can move into the idle map. Overlapping calls get
// separate processes; an older call cannot install its cursor over a newer one.
export class ConversationPool {
  idle = new Map()
  active = new Set()
  closing = new Set()
  disposed = false

  releasing = new Map()

  constructor(close, { idleMs = 5 * 60_000, limit = 4, publish } = {}) {
    this.close = close
    this.publish = publish
    this.idleMs = idleMs
    this.limit = limit
  }

  begin(key, route, options) {
    if (this.disposed) throw new Error('Antigravity adapter is closed')
    let resource, start = 0
    if (key) {
      for (const active of this.active) if (active.key === key) active.retain = false
      const prior = this.take(key)
      if (prior) {
        if (prior.route === route && !prior.resource.dirty && !prior.resource.client.disconnected) {
          start = continuationStart(prior.cursor, options)
        }
        if (start) resource = prior.resource
        else this.retire(prior.resource)
      }
    }
    const call = { key, route, start, retain: Boolean(key), resource: resource ?? { controller: new AbortController() } }
    this.active.add(call)
    return call
  }

  take(key) {
    const idle = this.idle.get(key)
    if (idle) {
      clearTimeout(idle.timer)
      this.idle.delete(key)
    }
    return idle
  }

  retire(resource, idle) {
    const done = this.close(resource).then(clean => {
      if (clean && idle?.owner && !resource.dirty) this.publish?.(idle)
    })
    this.closing.add(done)
    if (idle) this.releasing.set(idle.key, done)
    const settled = () => {
      this.closing.delete(done)
      if (idle && this.releasing.get(idle.key) === done) this.releasing.delete(idle.key)
    }
    void done.then(settled, settled)
    return done
  }

  release(key, preserve, expectedResource) {
    if (expectedResource && this.idle.get(key)?.resource !== expectedResource) return
    const idle = this.take(key)
    if (idle) this.retire(idle.resource, preserve ? idle : undefined)
  }

  end(call, cursor) {
    this.active.delete(call)
    const { key, route, retain, resource } = call
    if (!cursor || !retain || resource.controller.signal.aborted || resource.dirty || resource.client?.disconnected) return this.retire(resource)
    if (this.idle.size >= this.limit) this.release(this.idle.keys().next().value, true)
    const timer = setTimeout(() => this.release(key, true), this.idleMs)
    timer.unref()
    this.idle.set(key, { key, owner: call.owner, route, resource, cursor, timer })
  }

  clear(preserve = false) {
    for (const key of this.idle.keys()) this.release(key, preserve)
    for (const call of this.active) call.retain = false
  }

  dispose() {
    this.disposed = true
    this.clear(true)
    for (const call of this.active) call.resource.controller.abort()
    return Promise.allSettled(this.closing)
  }
}
