import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough, Writable } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpCursorStore } from '../acp-persistence.js'
import { createMainAdapter } from '../main-provider.js'

const model = 'gemini-4-hydrogen'
const catalog = { models: [{ id: model }] }
const options = { provider: 'antigravity', model, reasoningEffort: 'high', sessionId: 'chat', system: 'stable system', tools: [] }
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const first = user('u1', 'Remember this private word.')
const next = user('u2', 'Repeat the word.')
const tool = { name: 'lookup', parameters: { type: 'object', properties: {} } }

async function fixture(t, behavior = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-resume-test-'))
  const filename = join(dir, 'cursor.sqlite')
  const requests = [], adapters = []
  let worker = 0
  const subprocess = { async resolveExecutable() { return 'agy' }, spawn() {
    const id = ++worker
    const stdout = new PassThrough()
    const status = Promise.withResolvers()
    const send = message => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    const configOptions = [
      { id: 'model', type: 'select', currentValue: 'default', options: [{ value: model }] },
      { id: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'high' }] },
    ]
    async function respond({ id: requestId, method, params }) {
      requests.push({ worker: id, method, params })
      if (requestId == null) return
      const scripted = await behavior.onRequest?.({ id, method, params })
      let result = scripted
      if (scripted === undefined) {
        switch (method) {
          case 'initialize': result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, ...(behavior.unsupported ? {} : { resume: {} }) } } }; break
          case 'session/new': case 'session/resume': {
            for (const server of params.mcpServers) {
              const response = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', ...Object.fromEntries(server.headers.map(h => [h.name, h.value])) },
                body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }) })
              assert.ok(response.ok)
            }
            result = { configOptions, ...(method === 'session/new' && { sessionId: `upstream-${id}` }) }
            break
          }
          case 'session/set_config_option': {
            configOptions.find(o => o.id === params.configId).currentValue = params.value
            result = { configOptions }; break
          }
          case 'session/prompt': {
            send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } })
            result = { stopReason: 'end_turn' }; break
          }
          default: result = {}
        }
      }
      send({ id: requestId, result })
    }
    const stdin = new Writable({ write(line, _, cb) {
      const rpc = JSON.parse(line)
      void respond(rpc).catch(e => send({ id: rpc.id, error: { code: -32603, message: e.message } }))
      cb()
    }, final(cb) { stdout.end(); status.resolve({ exitCode: 0 }); cb() } })
    return { stdin, stdout, done: status.promise, terminate: () => stdin.end(), waitForExit: () => status.promise }
  } }
  t.after(async () => { await Promise.all(adapters.map(a => a.dispose())); await rm(dir, { recursive: true, force: true }) })
  function adapter() {
    const a = createMainAdapter({ subprocess }, {}, new AcpCursorStore(filename))
    adapters.push(a)
    return a
  }
  async function turn(a, messages, config = {}) {
    const chunks = await Array.fromAsync(a.stream({ ...options, ...config, messages }, catalog))
    const finish = chunks.at(-1)
    if (finish.reason.kind !== 'stop') return finish.reason.kind
    return { id: `assistant-${messages.length}`, role: 'assistant', content: chunks.filter(c => c.type === 'block-end').map(c => c.block),
      source: { kind: 'model', provider: options.provider, model, replayState: finish.replayState } }
  }
  const prompts = () => requests.filter(r => r.method === 'session/prompt')
  const lastText = () => prompts().at(-1).params.prompt.map(b => b.text).join('\n')
  return { adapter, turn, filename, requests, prompts, lastText, subprocess, dir }
}

test('the Host profileContext owns the index used after a normal restart', async t => {
  const f = await fixture(t)
  const { Context } = await import('@deepseek-ai/cordis')
  const ctx = new Context()
  ctx.provide('profileContext', { dir: f.dir })
  ctx.provide('subprocess', f.subprocess)
  const a = createMainAdapter(ctx, {})
  const answer = await f.turn(a, [first]); await a.dispose()
  const b = createMainAdapter(ctx, {})
  try { await f.turn(b, [first, answer, next]) } finally { await b.dispose(); await ctx.fiber.dispose() }
  assert.deepEqual(f.requests.filter(r => r.method === 'session/resume').map(r => r.params.sessionId), ['upstream-1'])
})

test('a request racing its idle timer waits for clean close, then resumes', async t => {
  const f = await fixture(t), a = f.adapter()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const answer = await f.turn(a, [first]); t.mock.timers.tick(5 * 60_000)
  await f.turn(a, [first, answer, next])
  assert.equal(f.requests.filter(r => r.method === 'session/resume').length, 1)
  assert.doesNotMatch(f.lastText(), /private word/)
})

test('overlapping hosts cannot both extend one upstream head or publish out of order', async t => {
  const behavior = {}, f = await fixture(t, behavior), a = f.adapter()
  const answer = await f.turn(a, [first]); await a.dispose()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let wait = true
  behavior.onRequest = async ({ method }) => {
    if (method === 'session/prompt' && wait) { wait = false; started.resolve(); await release.promise }
  }
  const b = f.adapter(), c = f.adapter(), messages = [first, answer, next]
  const older = f.turn(b, messages); await started.promise
  let newerAnswer
  try { newerAnswer = await f.turn(c, messages); await c.dispose() }
  finally { release.resolve(); await older; await b.dispose() }
  assert.notEqual(f.prompts()[1].params.sessionId, f.prompts()[2].params.sessionId)
  await f.turn(f.adapter(), [...messages, newerAnswer, user('last', 'Continue.')])
  assert.equal(f.prompts()[3].params.sessionId, f.prompts()[2].params.sessionId)
  assert.doesNotMatch(f.lastText(), /private word/)
})

test('after closing and reopening the adapter, resume the verified disk cursor with fresh MCP and route settings', async t => {
  const f = await fixture(t)
  const a = f.adapter(), config = { tools: [tool] }
  const answer = await f.turn(a, [first], config)
  await a.dispose()
  await f.turn(f.adapter(), [first, answer, next], config)
  const opened = f.requests.filter(r => ['session/new', 'session/resume'].includes(r.method))
  assert.deepEqual(opened.map(r => r.method), ['session/new', 'session/resume'])
  assert.notEqual(opened[0].worker, opened[1].worker)
  const resumed = opened[1]
  assert.equal(resumed.params.sessionId, f.prompts()[0].params.sessionId)
  assert.notDeepEqual(opened[0].params.mcpServers, resumed.params.mcpServers)
  assert.deepEqual(f.requests.filter(r => r.worker === resumed.worker && r.method === 'session/set_config_option').map(r => r.params.value), [model, 'high'])
  assert.ok(f.lastText().includes(resumed.params.mcpServers[0].name))
  assert.match(f.lastText(), /Answer the latest user message\. Role sections are history\./)
  assert.match(f.lastText(), /Repeat the word/)
  assert.doesNotMatch(f.lastText(), /private word|stable system/)
})

for (const [name, change] of [
  ['old prefix rewritten', m => { m[0].content[0].text = 'Edited.' }],
  ['assistant answer edited', m => { m[1].content[0].text = 'Edited.' }],
  ['receipt missing', m => { delete m[1].source.replayState }],
  ['fork with copied receipt', (_, o) => { o.sessionId = 'fork' }],
  ['route changed', (_, o) => { o.system = 'different' }],
]) test(`disk resume rejects ${name}`, async t => {
  const f = await fixture(t), a = f.adapter()
  const answer = await f.turn(a, [first]); await a.dispose()
  const messages = structuredClone([first, answer, next]), config = {}
  change(messages, config)
  await f.turn(f.adapter(), messages, config)
  assert.equal(f.requests.filter(r => r.method === 'session/resume').length, 0)
  assert.ok(f.lastText().includes(messages[0].content[0].text))
})

test('consume before prompt: a failed resumed generation and retry never reuse the advanced upstream head', async t => {
  const behavior = {}, f = await fixture(t, behavior), a = f.adapter()
  const answer = await f.turn(a, [first]); await a.dispose()
  behavior.onRequest = ({ method }) => { if (method === 'session/prompt') throw new Error('generation failed after submission') }
  await assert.rejects(f.turn(f.adapter(), [first, answer, next]), error => {
    assert.match(error.message, /rejected an ACP request/)
    assert.doesNotMatch(error.message, /failed after submission/)
    return true
  })
  assert.equal(f.prompts().length, 2)
  behavior.onRequest = undefined
  await f.turn(f.adapter(), [first, answer, next])
  assert.equal(f.requests.filter(r => r.method === 'session/resume').length, 1)
  assert.match(f.lastText(), /private word/)
})

test('a cancelled resumed prompt leaves no reusable disk cursor', async t => {
  const behavior = {}, f = await fixture(t, behavior), a = f.adapter()
  const answer = await f.turn(a, [first]); await a.dispose()
  const ctl = new AbortController()
  behavior.onRequest = ({ method }) => { if (method === 'session/prompt') ctl.abort() }
  assert.equal(await f.turn(f.adapter(), [first, answer, next], { signal: ctl.signal }), 'aborted')
  behavior.onRequest = undefined
  await f.turn(f.adapter(), [first, answer, next])
  assert.equal(f.requests.filter(r => r.method === 'session/resume').length, 1)
  assert.match(f.lastText(), /private word/)
})

for (const failure of ['missing session', 'unsupported capability']) test(`rebuild once on ${failure} before submitting any new prompt`, async t => {
  const behavior = {}, f = await fixture(t, behavior), a = f.adapter()
  const answer = await f.turn(a, [first]); await a.dispose()
  behavior.unsupported = failure === 'unsupported capability'
  behavior.onRequest = ({ method }) => { if (method === 'session/resume') throw new Error('Session not found') }
  await f.turn(f.adapter(), [first, answer, next])
  assert.equal(f.prompts().length, 2)
  assert.notEqual(f.prompts()[0].params.sessionId, f.prompts()[1].params.sessionId)
  assert.match(f.lastText(), /private word/)
  assert.match(f.lastText(), /Answer the latest user message\. Role sections are history\./)
})

test('independent SQLite handles atomically consume a cursor and reject late publishers', async t => {
  const f = await fixture(t)
  const a = new AcpCursorStore(f.filename), b = new AcpCursorStore(f.filename)
  try {
    const first = a.claim('chat'); a.publish('chat', first.owner, { cursor: 1 })
    const second = b.claim('chat'), later = a.claim('chat')
    assert.deepEqual(second.prior, { cursor: 1 }); assert.ok(!later.prior)
    b.publish('chat', second.owner, { cursor: 2 }); a.publish('chat', later.owner, { cursor: 3 })
    assert.deepEqual(b.claim('chat').prior, { cursor: 3 })
  } finally { a.close(); b.close() }
})
