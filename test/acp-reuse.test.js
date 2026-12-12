import assert from 'node:assert/strict'
import test from 'node:test'
import { checkpoint, ConversationPool } from '../acp-reuse.js'

const route = 'same-route'
const request = { provider: 'antigravity', model: 'test-model', messages: [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hello' }] },
] }
const answer = [{ type: 'text', text: 'Hi' }]

function settleFirst(pool, key) {
  const call = pool.begin(key, route, request)
  call.resource.client = { disconnected: false }
  const cursor = checkpoint(request.messages, answer)
  pool.end(call, cursor)
  const assistant = { id: 'a1', role: 'assistant', content: answer, source: { kind: 'model', provider: request.provider,
    model: request.model, replayState: { response: { antigravityTurn: cursor.receipt } } } }
  const next = { ...request, messages: [...request.messages, assistant,
    { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Continue' }] }] }
  return { resource: call.resource, next }
}

test('idle TTL starts at each settlement and cannot expire an active continuation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const closed = []
  const pool = new ConversationPool(async resource => { closed.push(resource) }, { idleMs: 100, limit: 2 })
  t.after(() => pool.dispose())
  const { resource, next } = settleFirst(pool, 'chat')
  t.mock.timers.tick(99)
  assert.deepEqual(closed, [])
  const continuation = pool.begin('chat', route, next)
  assert.equal(continuation.resource, resource)
  t.mock.timers.tick(1000)
  assert.deepEqual(closed, [])
  pool.end(continuation, checkpoint(next.messages, answer))
  t.mock.timers.tick(99)
  assert.deepEqual(closed, [])
  t.mock.timers.tick(1)
  assert.deepEqual(closed, [resource])
  const fresh = pool.begin('chat', route, next)
  assert.notEqual(fresh.resource, resource)
  await pool.end(fresh)
})

test('tool handoff continuation reuses only the exact DSH calls and results', async t => {
  const closed = []
  const pool = new ConversationPool(async resource => { closed.push(resource) })
  t.after(() => pool.dispose())
  const handoff = key => {
    const call = pool.begin(key, route, request)
    call.resource.client = { disconnected: false }
    const toolCall = { type: 'tool-call', id: `call-${key}`, name: 'lookup', arguments: '{"key":"x"}' }
    const cursor = checkpoint(request.messages, [toolCall], 'handoff')
    pool.end(call, cursor)
    const assistant = { id: `assistant-${key}`, role: 'assistant', content: [toolCall], source: {
      kind: 'model', provider: request.provider, model: request.model,
      replayState: { response: { antigravityTurn: cursor.receipt } },
    } }
    const result = { role: 'tool', toolCallId: toolCall.id, content: [{ type: 'text', text: 'Found it.' }] }
    const context = { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Workspace context.' }] }
    return { call, cursor, resource: call.resource, assistant, result, context,
      messages: [...structuredClone(request.messages), assistant, result, context] }
  }

  const valid = handoff('valid')
  const continuation = pool.begin('valid', route, { ...request, messages: valid.messages })
  assert.equal(continuation.resource, valid.resource)
  assert.equal(continuation.start, 2)
  await pool.end(continuation)

  const invalid = [
    ['edited prefix', state => { state.messages[0].content[0].text = 'Edited.' }],
    ['edited assistant tool call', state => { state.messages[1].content[0].arguments = '{"key":"changed"}' }],
    ['missing tool result', state => { state.messages.splice(2, 1) }],
    ['wrong tool result id', state => { state.messages[2].toolCallId = 'other-call' }],
    ['new human input', state => { state.messages.push({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'New request' }] }) }],
    ['duplicate tool call ID', state => { state.messages[1].content.push({ ...state.messages[1].content[0] }) }],
    ['missing handoff receipt', state => { delete state.messages[1].source.replayState }],
  ]
  for (const [label, change] of invalid) {
    const state = handoff(label)
    change(state)
    const rebuilt = pool.begin(label, route, { ...request, messages: state.messages })
    assert.notEqual(rebuilt.resource, state.resource, label)
    assert.equal(rebuilt.start, 0, label)
    await pool.end(rebuilt)
  }
  assert.ok(closed.length >= invalid.length + 1)
})

test('capacity evicts the least recently settled resource and cancels its expiry timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const closed = []
  const pool = new ConversationPool(async resource => { closed.push(resource) }, { idleMs: 100, limit: 2 })
  t.after(() => pool.dispose())
  const first = settleFirst(pool, 'one')
  const second = settleFirst(pool, 'two')
  t.mock.timers.tick(10)
  const resumed = pool.begin('one', route, first.next)
  assert.equal(resumed.resource, first.resource)
  pool.end(resumed, checkpoint(first.next.messages, answer))
  const third = settleFirst(pool, 'three')
  assert.deepEqual(closed, [second.resource])
  t.mock.timers.tick(90)
  assert.deepEqual(closed, [second.resource], 'the evicted entry’s original deadline is harmless')
  await pool.dispose()
  assert.equal(closed.length, 3)
  assert.deepEqual(new Set(closed), new Set([first.resource, second.resource, third.resource]))
  t.mock.timers.tick(1000)
  assert.equal(closed.length, 3, 'disposing a pool cancels all remaining timers')
})
