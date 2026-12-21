import test from 'node:test'
import assert from 'node:assert/strict'
import { HISTORY_LIMIT, HISTORY_TOOL, historyReader, planHandoff, sessionInstructions } from '../history-handoff.js'
import { measurePrompt } from '../main-provider.js'
import { TEXT_BUDGET } from '../prompt-budget.js'

const tools = [{ name: 'run_code' }]
const measure = messages => measurePrompt(messages, undefined, tools)
const text = text => ({ type: 'text', text })
const user = value => ({ role: 'user', source: { kind: 'user' }, content: [text(value)] })
const call = (...ids) => ({ role: 'assistant', content: ids.map(id => ({ type: 'tool-call', name: 'run_code', id, arguments: '{}' })) })
const result = (toolCallId, value) => ({ role: 'tool', toolCallId, content: [text(value)] })
const plan = (messages, overrides = {}) => planHandoff({ sessionId: 'chat', messages, tools, ...overrides }, measure)
const large = '数据🧪'.repeat(10_000)

test('bounded cold handoff keeps steering, current attachments and the newest complete result', () => {
  const head = { role: 'system', content: [text('s'.repeat(112_000))] }
  const question = user('look up the report')
  const steer = user('use this table')
  steer.content.unshift({ type: 'image', attachment: { name: 'input.png' } })
  const last = result('c', 'latest result')
  const messages = [head, question, call('a', 'b'), result('b', large), result('a', large), steer, call('c'), last]
  const saved = structuredClone(messages)
  const { messages: out, refs } = plan(messages)
  assert.deepEqual(messages, saved)
  assert.ok(measure(out) <= TEXT_BUDGET)
  assert.ok(measure(out) - measure([head, question, steer]) <= HISTORY_LIMIT)
  for (const required of [head, question, steer, last]) assert.ok(out.includes(required))
  assert.deepEqual(refs, [3, 4])
  assert.deepEqual(out.filter(row => row.role === 'tool').map(row => row.toolCallId), ['b', 'a', 'c'])
  assert.match(JSON.stringify(out), /showing end only/)
  const read = historyReader(messages, refs)
  assert.equal(read({ itemId: 'H4' }).toolCallId, 'b')
  assert.equal(read({ itemId: 'H1' }), undefined)
  assert.equal(read({ itemId: 'H8' }), undefined)
})

test('uses wire headroom below 64 KB; missing readers and incomplete tool groups never silently lose history', () => {
  const question = user('q'.repeat(163_000))
  const rows = [question, call('x'), result('x', 'r'.repeat(26_000))]
  assert.ok(measure(plan(rows).messages) <= TEXT_BUDGET)
  for (const options of [{ sessionId: undefined }, { purpose: 'compaction' }, { tools: [] }, { tools: [{ name: HISTORY_TOOL }] }]) {
    assert.equal(plan(rows, options), undefined)
  }
  assert.equal(plan([user(large + large), ...rows.slice(1)]), undefined)
  assert.equal(plan([user('q'), call('x', 'y'), result('x', large)]), undefined)
  assert.equal(plan([user('q'), call('x'), result('y', large)]), undefined)
  assert.equal(plan([user('q'), call('x'), result('x', 'short')]), undefined)
})

test('oversized calls collapse with all matching results; paging excludes private blocks and respects UTF-16 boundaries', () => {
  const request = call('first', 'second')
  request.content[0].arguments = large
  request.content.unshift({ type: 'reasoning', text: 'not visible' })
  const value = 'a'.repeat(3999) + '🧪end'
  const messages = [user('current'), request, result('second', value), result('first', 'ok')]
  const selected = plan(messages)
  assert.deepEqual(selected.refs, [1, 2, 3])
  assert.equal(selected.messages.some(m => m.role === 'tool'), false)
  const read = historyReader(messages, selected.refs)
  assert.doesNotMatch(read({ itemId: 'H2' }).text, /not visible/)
  const first = read({ itemId: 'H3' })
  assert.equal(first.nextOffset, 3999)
  const next = read({ itemId: 'H3', offset: first.nextOffset })
  assert.equal(first.text + next.text, value)
  assert.equal(next.nextOffset, null)
  for (const args of [{ offset: 4000 }, { offset: -1 }, { offset: 1.5 }, { offset: 8888 }, { itemId: 'H0' }, { sessionId: 'elsewhere' }, { path: 'file' }]) {
    assert.equal(read({ itemId: 'H3', ...args }), undefined)
  }
})

test('only trusted plain text at the head can move into native session metadata', () => {
  const init = { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
  const head = { role: 'system', content: [text('trusted')] }
  const input = { sessionId: 's', messages: [head, user('not trusted')], system: 'base' }
  assert.deepEqual(sessionInstructions(input, init), { append: 'base\ntrusted', skip: 1 })
  assert.equal(sessionInstructions(input, {}), undefined)
  assert.equal(sessionInstructions({ ...input, purpose: 'compaction' }, init), undefined)
  head.content.push({ type: 'file', attachment: {} })
  assert.deepEqual(sessionInstructions(input, init), { append: 'base', skip: 0 })
})
