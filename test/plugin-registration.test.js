import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate as nextTick } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { apply, Config, inject, name } from '../index.js'
import { createMainAdapter } from '../main-provider.js'
import { TEXT_BUDGET, promptBytes } from '../prompt-budget.js'

const defaultModel = 'gemini-4-neon'
const otherModel = 'claude-4-opus'
const modelOptions = [
  { value: defaultModel, name: 'Gemini 4 Neon' },
  { value: otherModel, name: 'Claude 4 Opus' },
]
const expectedCatalog = modelOptions.map(({ value, name }) => ({ id: value, name }))
const workspace = resolve('delegated-workspace')
const text = value => ({ type: 'text', text: value })
const endTurn = { stopReason: 'end_turn' }
const authError = { code: -32000, message: 'Authentication required. Synthetic private marker.', data: { token: 'synthetic-secret' } }
const normalizedAgyArgs = argv => argv.filter((arg, index) => arg !== '--include-default-customizations=false' &&
  (argv[index - 1] !== '--gemini-dir')).filter((arg, index, args) => arg !== '--gemini-dir' &&
  args[index - 1] !== '--gemini-dir')

// Run the actual ACP client over a fake, newline-delimited stdio process. Each
// spawn gets an independent peer, so session and process reuse are observable.
function fakeAgy({ onPrompt, onSessionNew, supportsImages = true, fallback } = {}) {
  const processes = []
  const launches = []
  const failures = []
  const subprocess = {
    async resolveExecutable(command) {
      assert.equal(command, 'agy')
      return command
    },
    spawn(options) {
      const { argv } = options
      launches.push(options)
      if (argv[1] === 'models' && fallback) return fallback()
      assert.equal(argv[1], 'acp')
      const stdout = new PassThrough()
      const exit = Promise.withResolvers()
      const outstanding = new Map()
      const proc = { options, sessionId: randomUUID(), messages: [], done: exit.promise, exited: false }
      processes.push(proc)
      let nextId = 0

      function send(message) {
        if (!proc.exited) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      }
      const peer = {
        update(update, sessionId = proc.sessionId) {
          send({ method: 'session/update', params: { sessionId, update } })
        },
        content(content, sessionId) {
          peer.update({ sessionUpdate: 'agent_message_chunk', content }, sessionId)
        },
        request(method, params) {
          const id = `peer-${++nextId}`
          const reply = Promise.withResolvers()
          outstanding.set(id, reply.resolve)
          send({ id, method, params })
          return reply.promise
        },
        done: proc.done,
      }
      const configOptions = currentValue => [{ id: 'model', category: 'model', type: 'select', currentValue, options: modelOptions }]
      async function respond({ id, method, params, result, error }) {
        if (!method) {
          outstanding.get(id)?.({ result, error })
          outstanding.delete(id)
          return
        }
        switch (method) {
          case 'initialize':
            send({ id, result: { protocolVersion: 1, agentCapabilities: {
              sessionCapabilities: { close: true }, promptCapabilities: { image: supportsImages },
            } } })
            break
          case 'session/new': {
            const failure = await onSessionNew?.(proc, params)
            if (failure) send({ id, error: failure })
            else send({ id, result: { sessionId: proc.sessionId, configOptions: configOptions(defaultModel) } })
            break
          }
          case 'session/set_config_option':
            send({ id, result: { configOptions: configOptions(params.value) } })
            break
          case 'session/prompt': {
            const response = await onPrompt?.(proc, params, peer)
            if (!onPrompt) peer.content(text('OK'))
            send({ id, result: response ?? endTurn })
            break
          }
          case 'session/cancel':
            break
          case 'session/close':
            send({ id, result: {} })
            break
          default:
            assert.fail(`Unexpected ACP method ${method}`)
        }
      }
      function finish() {
        if (proc.exited) return
        proc.exited = true
        stdout.end()
        exit.resolve({ exitCode: 0 })
        for (const resolveReply of outstanding.values()) resolveReply({ error: { message: 'Fixture closed.' } })
        outstanding.clear()
      }
      return {
        stdin: {
          write(frame) {
            const message = JSON.parse(frame)
            proc.messages.push(message)
            queueMicrotask(() => respond(message).catch(error => {
              failures.push(error)
              send({ id: message.id, error: { code: -32603, message: 'Fixture assertion failed.' } })
            }))
            return true
          },
          end: finish,
        },
        stdout, done: proc.done, waitForExit: () => proc.done, terminate: finish,
      }
    },
  }
  return {
    subprocess, launches, processes, failures,
    get runs() { return processes.filter(({ options }) => options.argv.includes('--sandbox')) },
  }
}

const messages = (proc, method) => proc.messages.filter(message => message.method === method)
const prompt = proc => messages(proc, 'session/prompt').map(message => message.params)
const catalogProcess = fixture => fixture.processes.find(proc => !proc.options.argv.includes('--sandbox'))

function host({ subprocess, attachments, failRemoteRegistration = false }) {
  const registrations = new Map()
  const listeners = new Map()
  const provided = new Map()
  const events = []
  const ctx = {
    subprocess, attachments,
    on(name, listener) {
      const callbacks = listeners.get(name) ?? []
      callbacks.push(listener)
      listeners.set(name, callbacks)
      return () => listeners.set(name, callbacks.filter(callback => callback !== listener))
    },
    provide(name, value) {
      provided.set(name, value)
      return () => { if (provided.get(name) === value) provided.delete(name) }
    },
    fiber: { entry: { options: { id: 'llm-antigravity' } } },
    plugin(service) {
      events.push('remote')
      assert.equal(typeof service.prototype.models, 'function')
      assert.equal(typeof service.prototype.status, 'function')
      if (failRemoteRegistration) throw new Error('registration rejected')
    },
    subagents: {
      registerProvider(provider) {
        events.push(`register:${provider.name}`)
        assert.equal(registrations.has(provider.name), false)
        registrations.set(provider.name, provider)
        return () => { events.push(`unregister:${provider.name}`); registrations.delete(provider.name) }
      },
    },
    llm: {
      registerAdapter(routes, adapter) {
        assert.deepEqual(routes, ['antigravity'])
        assert.equal(typeof adapter.listModels, 'function')
        events.push('register:llm')
        return () => { events.push('unregister:llm') }
      },
    },
  }
  return { ctx, events, registrations, provided, emit(name) { for (const listener of listeners.get(name) ?? []) listener() } }
}

function mounted(t, options = {}) {
  const agy = fakeAgy(options)
  const registration = host({ subprocess: agy.subprocess, attachments: options.attachments })
  const unload = apply(registration.ctx, options.config ?? {})
  const agent = registration.registrations.get('antigravity')
  assert.ok(agent)
  const handles = []
  t.after(async () => {
    await Promise.all(handles.map(handle => handle.dispose()))
    if (registration.registrations.size) await unload()
    assert.deepEqual(agy.failures, [])
  })
  async function start(task, options = {}) {
    const handle = await agent.start({
      cwd: workspace, signal: new AbortController().signal,
      prompt: typeof task === 'string' ? [text(task)] : task,
      ...options,
    })
    handles.push(handle)
    return handle
  }
  async function run(task, options) {
    const handle = await start(task, options)
    try { return await handle.result } finally { await handle.dispose() }
  }
  return { ...registration, agent, agy, start, run, unload }
}

test('apply registers the main model and isolated ACP subagent, and discovers models without a prompt', async t => {
  const f = mounted(t)
  const discovery = await new Promise(resolve => setImmediate(() => resolve(catalogProcess(f.agy))))
  assert.ok(discovery)
  await discovery.done
  assert.equal(name, 'llm-antigravity')
  assert.deepEqual(inject, ['llm', 'subagents', 'subprocess', 'attachments', 'sessions'])
  assert.deepEqual(Object.keys(Config.dict), ['subagentEnabled', 'disabledModels', 'persistNativeSessions', 'priceMultiplier'])
  assert.equal(Config({}).persistNativeSessions, true)
  assert.equal(Config({ persistNativeSessions: false }).persistNativeSessions, false)
  assert.deepEqual(f.events, ['register:llm', 'register:antigravity', 'remote'])
  assert.equal(f.agent.inheritsParentContext, false)
  assert.deepEqual(f.agent.capabilities, { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: true })
  assert.deepEqual(f.agy.launches.map(({ argv }) => normalizedAgyArgs(argv)), [['agy', 'acp']])
  assert.deepEqual(messages(discovery, 'session/new').map(message => message.params), [{ cwd: process.cwd(), mcpServers: [] }])
  assert.equal(prompt(discovery).length, 0)
  await f.unload()
  assert.equal(f.registrations.size, 0)
  assert.deepEqual(f.events, ['register:llm', 'register:antigravity', 'remote', 'unregister:antigravity', 'unregister:llm'])
})

test('publishes a live provider price multiplier capability with a safe default', async t => {
  let multiplier = 2.5
  const agy = fakeAgy()
  const registration = host({ subprocess: agy.subprocess })
  const unload = apply(registration.ctx, { priceMultiplier: { get: () => multiplier } })
  t.after(async () => { if (registration.provided.has('antigravityRoutingCapabilities')) await unload() })
  const capability = registration.provided.get('antigravityRoutingCapabilities')
  assert.deepEqual({ ...capability }, { tools: true, priceMultiplier: 2.5 })
  multiplier = 0.125001
  registration.emit('loader/volatile-update')
  assert.equal(capability.priceMultiplier, 0.125001)
  multiplier = -1
  assert.equal(capability.priceMultiplier, 1)
  await unload()
  assert.equal(registration.provided.has('antigravityRoutingCapabilities'), false)
})

test('validates the configured multiplier range and precision', () => {
  const valueOf = config => config.priceMultiplier.get()
  assert.equal(valueOf(Config({})), 1)
  assert.equal(valueOf(Config({ priceMultiplier: 0 })), 0)
  assert.equal(valueOf(Config({ priceMultiplier: 1000 })), 1000)
  assert.equal(valueOf(Config({ priceMultiplier: 1.000001 })), 1.000001)
  for (const value of [-0.000001, 1000.000001, 1.0000001, Infinity, NaN]) {
    assert.throws(() => Config({ priceMultiplier: value }))
  }
})

test('apply unregisters the subagent if Remote installation fails', () => {
  const agy = fakeAgy()
  const f = host({ subprocess: agy.subprocess, failRemoteRegistration: true })
  assert.throws(() => apply(f.ctx, {}), /registration rejected/)
  assert.deepEqual(f.events, ['register:llm', 'register:antigravity', 'remote', 'unregister:antigravity', 'unregister:llm'])
  assert.equal(f.registrations.size, 0)
  assert.deepEqual(agy.launches, [])
})

test('disabled subagent setting removes the provider until the setting is enabled', async t => {
  let enabled = false
  const agy = fakeAgy()
  const registration = host({ subprocess: agy.subprocess })
  const unload = apply(registration.ctx, { subagentEnabled: { get: () => enabled } })
  t.after(async () => {
    await unload()
    assert.deepEqual(agy.failures, [])
  })
  assert.equal(registration.registrations.has('antigravity'), false)
  enabled = true
  registration.emit('loader/volatile-update')
  assert.equal(registration.registrations.has('antigravity'), true)
  enabled = false
  registration.emit('loader/volatile-update')
  assert.equal(registration.registrations.has('antigravity'), false)
})

test('live disabled subagent setting rejects delegation before opening an ACP session', async t => {
  let enabled = true
  const f = mounted(t, { config: { subagentEnabled: { get: () => enabled } } })
  enabled = false
  await assert.rejects(f.start('This task must stay disabled.'), { code: 'DISABLED' })
  assert.equal(f.agy.runs.length, 0)
})

test('each delegation opens a fresh session and sends its full task once without parent context', async t => {
  const f = mounted(t)
  const parent = {
    options: { subagentDepth: 1 },
    session: { header: { cwd: resolve('parent-workspace'), delegationDepth: 1 },
      messages: [{ role: 'user', content: [text('private parent history')] }] },
    tools: [{ name: 'parent_tool' }],
  }
  const tasks = [
    [text('任务一，请统计说明文的段落。\n保留换行。'), text('输出一段摘要。')],
    [text('任务二，复盘标点。')],
  ]
  for (const task of tasks) {
    assert.deepEqual(await f.run(task, { parent }), { stopReason: 'completed', output: [text('OK')] })
  }
  assert.equal(f.agy.runs.length, 2)
  assert.notEqual(f.agy.runs[0].sessionId, f.agy.runs[1].sessionId)
  for (const [index, proc] of f.agy.runs.entries()) {
    assert.equal(proc.options.cwd, workspace)
    assert.deepEqual(proc.options.argv, ['agy', 'acp', '--sandbox'])
    assert.deepEqual(messages(proc, 'initialize')[0].params.clientCapabilities, {
      fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false },
    })
    assert.deepEqual(messages(proc, 'session/new').map(message => message.params), [{ cwd: workspace, mcpServers: [] }])
    assert.deepEqual(prompt(proc), [{ sessionId: proc.sessionId, prompt: tasks[index] }])
    assert.equal(proc.exited, true)
  }
  await assert.rejects(f.start('Blocked by depth', { parent, maxDepth: 1 }), { code: 'DEPTH_LIMIT' })
  assert.equal(f.agy.runs.length, 2)
})

test('Windows delegation starts agy locally and sends the WSL workspace to ACP', { skip: process.platform !== 'win32' }, async t => {
  const cwd = String.raw`\\wsl.localhost\Ubuntu\home\user\project`
  const f = mounted(t, {
    onSessionNew(proc) {
      if (proc.options.cwd === cwd) return authError
    },
  })
  assert.deepEqual(await f.run('Inspect the project structure.', { cwd }), {
    stopReason: 'completed', output: [text('OK')],
  })
  const [proc] = f.agy.runs
  assert.equal(proc.options.cwd, process.cwd())
  assert.deepEqual(messages(proc, 'session/new')[0].params, { cwd, mcpServers: [] })
})

test('multiple native tool updates stay within one prompt and ACP permission defaults to denial', async t => {
  const decisions = []
  const f = mounted(t, {
    async onPrompt({ sessionId }, _request, peer) {
      const options = [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }]
      for (const [index, name] of ['read_outline', 'count_sections'].entries()) {
        const toolCall = { sessionUpdate: 'tool_call', toolCallId: `native-${index}`, name, status: 'pending' }
        peer.update(toolCall)
        const decision = await peer.request('session/request_permission', { sessionId, toolCall, options })
        decisions.push(decision.result)
        peer.update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'failed' })
        peer.content(text(index === 0 ? '第一步完成。' : '第二步完成。'))
      }
      peer.update({ sessionUpdate: 'agent_thought_chunk', content: text('Hidden reasoning') })
      peer.content(text('Wrong session'), 'different-session')
    },
  })
  assert.deepEqual(await f.run('先整理提纲，再统计章节。'), {
    stopReason: 'completed', output: [text('第一步完成。第二步完成。')],
  })
  assert.deepEqual(decisions, [{ outcome: { outcome: 'cancelled' } }, { outcome: { outcome: 'cancelled' } }])
  const [proc] = f.agy.runs
  assert.equal(f.agy.runs.length, 1)
  assert.equal(prompt(proc).length, 1)
  assert.deepEqual(messages(proc, 'session/new')[0].params.mcpServers, [])
})

test('live switches select the remaining model and block a task when both models are disabled', async t => {
  let disabled = []
  const f = mounted(t, { config: { disabledModels: { get: () => disabled } } })
  await f.run('Use the default model.')
  disabled = [defaultModel]
  await f.run('Use the alternate model.')
  disabled = [defaultModel, otherModel]
  await assert.rejects(f.start('Both are disabled.'), { code: 'NO_MODEL' })
  disabled = [otherModel]
  await f.run('Use the default model again.')
  assert.deepEqual(f.agy.runs.map(proc => messages(proc, 'session/set_config_option').map(message => message.params)), [
    [], [{ sessionId: f.agy.runs[1].sessionId, configId: 'model', value: otherModel }], [], [],
  ])
  assert.deepEqual(f.agy.runs.map(proc => prompt(proc).length), [1, 1, 0, 1])
  assert.ok(f.agy.runs.every(proc => proc.exited))
})

test('parallel delegations are isolated and cancellation reaches only its own ACP session', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers()
  const controller = new AbortController()
  let started = 0
  const f = mounted(t, {
    async onPrompt(proc, { prompt }, peer) {
      if (++started === 2) entered.resolve()
      await entered.promise
      if (prompt[0].text === 'cancel this') {
        peer.content(text('discard this partial answer'))
        await proc.done
      } else {
        peer.content(text('surviving answer'))
      }
    },
  })
  const [cancelled, survivor] = await Promise.all([
    f.start('cancel this', { signal: controller.signal }),
    f.start('keep this', { cwd: resolve('second-workspace') }),
  ])
  await entered.promise
  controller.abort()
  assert.deepEqual(await cancelled.result, { stopReason: 'aborted', output: [] })
  assert.deepEqual(await survivor.result, { stopReason: 'completed', output: [text('surviving answer')] })
  await Promise.all([cancelled.dispose(), survivor.dispose()])
  assert.equal(f.agy.runs.length, 2)
  const [a, b] = ['cancel this', 'keep this'].map(task => f.agy.runs.find(proc => prompt(proc)[0]?.prompt[0]?.text === task))
  assert.notEqual(a.sessionId, b.sessionId)
  assert.notEqual(a.options.cwd, b.options.cwd)
  const cancellations = messages(a, 'session/cancel')
  assert.ok(cancellations.length >= 1)
  assert.ok(cancellations.every(message => message.params.sessionId === a.sessionId))
  assert.equal(messages(b, 'session/cancel').length, 0)
  assert.ok(f.agy.runs.every(proc => proc.exited))
})

test('unloading with a pending subagent prompt cancels and drains its process', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers()
  const f = mounted(t, { async onPrompt(proc) { entered.resolve(proc); await proc.done } })
  const handle = await f.start('Pending task')
  const proc = await entered.promise
  const unloading = f.unload()
  try {
    assert.deepEqual(await handle.result, { stopReason: 'aborted', output: [] })
    await Promise.race([unloading, new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error('Unload did not drain the pending subagent.')), 1000)
      void unloading.then(() => clearTimeout(timeout), () => clearTimeout(timeout))
    })])
    assert.equal(f.registrations.size, 0)
    assert.equal(proc.exited, true)
    assert.ok(messages(proc, 'session/cancel').some(message => message.params.sessionId === proc.sessionId))
  } finally {
    await handle.dispose()
    await unloading
  }
})

test('long mixed Chinese and English text preserves block order and image and file attachments', async t => {
  const image = { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'diagram.png', bytes: 3, width: 1, height: 1, mediaType: 'image/png' }
  const file = { attachmentId: `sha256:${'b'.repeat(64)}`, name: '图纸 draft #2.pdf', bytes: 129 }
  const filePath = resolve('file-fixture', file.name)
  const reads = []
  const f = mounted(t, { attachments: {
    async readImageRequest(ref, target, signal) {
      assert.equal(signal.aborted, false)
      reads.push({ ref, target })
      return { data: Uint8Array.of(0, 1, 255), mediaType: 'image/png' }
    },
    fileHostPath(ref) { assert.equal(ref, file); return filePath },
  } })
  const longText = '比较这两个小节，保留所有字符。 Compare both sections.\n'.repeat(4000)
  assert.ok(Buffer.byteLength(longText) > 192_000)
  const task = [text(longText), { type: 'image', attachment: image }, text('图片之后\nfollow-up'),
    { type: 'file', attachment: file }, text('保留末尾 ✅')]
  assert.equal((await f.run(task)).stopReason, 'completed')
  assert.deepEqual(reads, [{ ref: image, target: { width: 1, height: 1, maxBytes: 3 } }])
  const [proc] = f.agy.runs
  const [request] = prompt(proc)
  assert.equal(prompt(proc).length, 1)
  assert.equal(request.prompt.length, 5)
  assert.ok(request.prompt[0].type === 'text' && request.prompt[0].text === longText, 'full long task must survive the ACP wire')
  assert.deepEqual(request.prompt.slice(1), [
    { type: 'image', mimeType: 'image/png', data: 'AAH/' }, text('图片之后\nfollow-up'),
    { type: 'resource_link', uri: pathToFileURL(filePath).href, name: file.name, size: file.bytes }, text('保留末尾 ✅'),
  ])
})

const pngData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOmcAAAAASUVORK5CYII='

test('invalid explicit image commands never fall through to ordinary delegation', async t => {
  const f = mounted(t)
  await assert.rejects(f.start('/image'), { code: 'INVALID_IMAGE_PROMPT' })
  await assert.rejects(f.start([text('生图：白底红圆'), { type: 'image' }]), { code: 'INVALID_IMAGE_PROMPT' })
  assert.equal(f.agy.runs.length, 0)
})

test('image delegation budgets the full instruction before launch and removes scratch on setup failure', async t => {
  const prefix = 'Generate one image using your image generation tool. The client displays the result.\n\n'
  const description = '圆'.repeat(1_000) + 'x'.repeat(TEXT_BUDGET - promptBytes([text(prefix)]) - 3_000)
  const f = mounted(t, {
    onSessionNew(proc, { cwd }) {
      if (!proc.options.argv.includes('--sandbox')) return
      assert.ok(proc.options.argv.includes('image-generator'))
      assert.equal(cwd, proc.options.cwd)
      assert.notEqual(cwd, workspace)
      assert.ok(existsSync(cwd))
      return authError
    },
  })
  await assert.rejects(f.start(`/image ${description}x`), { code: 'TASK_TOO_LARGE' })
  assert.equal(f.agy.runs.length, 0)
  await assert.rejects(f.start(`/image ${description}`), { code: 'AUTH' })
  const [proc] = f.agy.runs
  assert.equal(proc.exited, true)
  assert.equal(existsSync(proc.options.cwd), false)
})

for (const kind of ['image', 'resource']) test(`ACP inline ${kind} becomes a durable image reference in output order`, async t => {
  const data = Buffer.from(pngData, 'base64')
  const attachment = {
    attachmentId: `sha256:${'c'.repeat(64)}`, name: 'image.png', bytes: data.length,
    width: 1, height: 1, mediaType: 'image/png',
  }
  const saved = new Map()
  const inline = kind === 'image' ? { type: 'image', mimeType: 'image/png', data: pngData }
    : { type: 'resource', resource: { mimeType: 'image/png', blob: pngData } }
  const f = mounted(t, {
    supportsImages: false,
    attachments: { imageLimits: { maxMessageImageBytes: data.length }, async saveImage({ data, mediaType }) {
      assert.equal(mediaType, 'image/png')
      saved.set(attachment.attachmentId, Buffer.from(data))
      return attachment
    } },
    onPrompt(_proc, _request, peer) {
      for (const content of [text('before'), inline, text('after')]) peer.content(content)
    },
  })
  const result = await f.run('Return the illustration for the report.')
  assert.deepEqual(result, { stopReason: 'completed', output: [text('before'), { type: 'image', attachment }, text('after')] })
  assert.equal(saved.size, 1)
  assert.deepEqual(saved.get(result.output[1].attachment.attachmentId), data)
  assert.ok(!JSON.stringify(result).includes(pngData))
})

test('updates after prompt completion cannot change output during an attachment save', async t => {
  let peer
  const attachment = { attachmentId: 'saved' }
  const f = mounted(t, {
    onPrompt(_proc, _request, remote) {
      peer = remote
      peer.content({ type: 'image', mimeType: 'image/png', data: pngData })
      peer.content(text('final'))
    },
    attachments: { async saveImage() {
      peer.content(text('late'))
      await nextTick()
      return attachment
    } },
  })
  assert.deepEqual(await f.run('Return the illustration.'), {
    stopReason: 'completed', output: [{ type: 'image', attachment }, text('final')],
  })
})

test('dispose and drain wait for an in-flight attachment save without publishing its result', { timeout: 5000 }, async t => {
  const saving = Promise.withResolvers()
  const saved = Promise.withResolvers()
  const f = mounted(t, {
    onPrompt(_proc, _request, peer) { peer.content({ type: 'image', mimeType: 'image/png', data: pngData }) },
    attachments: { saveImage() { saving.resolve(); return saved.promise } },
  })
  const handle = await f.start('Return the illustration.')
  await saving.promise
  let disposed = false, drained = false
  const disposing = handle.dispose().then(() => { disposed = true })
  const draining = f.agent.drain().then(() => { drained = true })
  try {
    await f.agy.runs[0].done
    await nextTick()
    assert.equal(disposed, false)
    assert.equal(drained, false)
  } finally {
    saved.resolve({ attachmentId: 'cancelled' })
    await Promise.all([disposing, draining])
  }
  assert.deepEqual(await handle.result, { stopReason: 'aborted', output: [] })
})

test('session auth failure returns a sanitized sign-in error without prompting or auto-authentication', async t => {
  const f = mounted(t, { onSessionNew: proc => proc.options.argv.includes('--sandbox') ? authError : undefined })
  await assert.rejects(f.start('Read the attached outline.'), error => {
    assert.equal(error.code, 'AUTH')
    assert.match(error.message, /sign-in/i)
    assert.doesNotMatch(error.message, /Synthetic private marker|synthetic-secret/)
    return true
  })
  const [proc] = f.agy.runs
  assert.deepEqual(proc.messages.map(message => message.method), ['initialize', 'session/new'])
  assert.equal(proc.exited, true)
})

test('model discovery prefers ACP and falls back to CLI after ACP auth fails', async t => {
  let signedIn = false
  const f = fakeAgy({
    onSessionNew: () => signedIn ? undefined : authError,
    fallback: () => ({
      done: Promise.resolve({ exitCode: 0 }),
      collected: { stdout: { readFrom: async () => ({ text: 'fallback-model\tFallback Model\nfallback-model\tDuplicate\n' }) } },
      async waitForExit() {},
    }),
  })
  const adapter = createMainAdapter({ subprocess: f.subprocess }, {})
  t.after(async () => { await adapter.dispose(); assert.deepEqual(f.failures, []) })
  assert.deepEqual(await adapter.settingsModels(), [{ id: 'fallback-model', name: 'Fallback Model' }])
  assert.equal(adapter.catalogSource, 'cli')
  signedIn = true
  adapter.refreshCatalog()
  assert.deepEqual(await adapter.settingsModels(), expectedCatalog)
  assert.equal(adapter.catalogSource, 'acp')
  assert.deepEqual(f.launches.map(({ argv }) => normalizedAgyArgs(argv)), [['agy', 'acp'], ['agy', 'models'], ['agy', 'acp']])
  assert.ok(f.processes.every(proc => proc.exited && prompt(proc).length === 0))
})
