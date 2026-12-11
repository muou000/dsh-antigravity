import test from 'node:test'
import assert from 'node:assert/strict'
import { registerNativeCompaction } from '../native-compaction.js'
import { REPLAY_TOO_LARGE } from '../prompt-budget.js'

const user = (text, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] })
const big = '中文'.repeat(12_000) // 72,000 UTF-8 bytes
const measure = messages => 100 + messages.reduce((n, m) => n + 32 + m.content.reduce((n, b) => n + Buffer.byteLength(b.text ?? ''), 0), 0)

function fixture(messages, options = {}) {
  const rows = messages.map((message, seq) => ({ seq, message }))
  let seq = rows.length, handler, prunes = 0
  const surface = { get nodes() { return rows.map(r => r.seq) }, replaceGeneration: 0 }
  const session = { surface, deriveMessages: () => rows.map(r => r.message).filter(Boolean), requestHeader: () => ({ config: { provider: 'antigravity' } }) }
  const services = {
    agents: { turnBoundaryOf: () => ({ openTurnStartSeq: options.turnStart }) },
    tokenMeter: { measure: () => ({ nodes: rows.map(r => ({ seq: r.seq, heuristicTokens: r.message ? 1 : 0 })) }) },
    toolResultPruner: { pruneSession(s) { assert.equal(s, session); prunes++; options.prune?.(replace) } },
    compaction: { async compactRegion(start, end, agent, signal) {
      assert.equal(agent.session, session)
      calls.push([start, end]); if (options.compact) return options.compact({ start, end, replace, signal })
      replace(start, end)
    } },
  }
  const calls = []
  function replace(start, end, message = user('Native summary', 'compact-checkpoint')) {
    const a = rows.findIndex(r => r.seq === start), b = rows.findIndex(r => r.seq === end)
    assert.ok(a >= 0 && a <= b, 'compact only a live, ordered span')
    rows.splice(a, b - a + 1, { seq: ++seq, message }); surface.replaceGeneration++
  }
  const off = () => {}
  const ctx = { get: key => services[key], on(event, fn) { assert.equal(event, 'agent/request-error'); handler = fn; return off } }
  assert.equal(registerNativeCompaction(ctx, measure), off)
  const controller = new AbortController()
  const run = overrides => handler({ agent: { session }, provider: 'antigravity', failure: { code: REPLAY_TOO_LARGE }, signal: controller.signal,
    turn: 5, step: 1, ...overrides }, async () => 'next')
  return { run, calls, rows, services, session, controller, get prunes() { return prunes } }
}

test('native pruning alone makes the retry fit', async () => {
  const h = fixture([user('old'), assistant(big.repeat(3)), user('latest')], { prune: replace => replace(1, 1, assistant('native prune')) })
  assert.deepEqual(await h.run(), { kind: 'retry' }); assert.equal(h.prunes, 1); assert.deepEqual(h.calls, [])
})

test('summarizes measured balanced regions in surface order, keeping the open user turn and system head', async () => {
  const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'a' }, { type: 'tool-call', id: 'b' }] }
  const result = (id, text) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text }] })
  const current = [user('New context', 'runtime-context'), user('Check the attached image'), assistant('Interim reply'), user('Also check its caption'), user('time', 'time-context')]
  current[1].content.push({ type: 'image', attachment: { name: 'figure.png' } })
  const h = fixture([{ ...user('System'), role: 'system' }, null, user(big), assistant(big), call, result('a', big), result('b', big),
    user(big), assistant(big), ...current], { turnStart: 9 })
  assert.deepEqual(await h.run(), { kind: 'retry' }); assert.deepEqual(h.calls, [[2, 3], [4, 6]])
  assert.deepEqual(h.rows.slice(-current.length).map(r => r.message), current)
})

test('compacts completed tool groups from the active turn while preserving its human input', async () => {
  const call = id => ({ role: 'assistant', content: [{ type: 'tool-call', id, name: 'read_file', arguments: '{}' }] })
  const result = id => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: big }] })
  const question = user('Check whether the router decision model usage enters dsh-context.')
  const h = fixture([question, call('a'), result('a'), call('b'), result('b'), call('c'), result('c')], { turnStart: 0 })

  assert.deepEqual(await h.run(), { kind: 'retry' })
  assert.deepEqual(h.calls, [[1, 2]])
  assert.equal(h.rows[0].message, question, 'the current user input stays verbatim')
  assert.ok(h.rows.some(row => row.message?.source?.kind === 'compact-checkpoint'))
  assert.ok(measure(h.session.deriveMessages()) <= 180_000)
})

test('shrinks a rejected native summary range without splitting a tool group', async () => {
  const h = fixture([user(big), assistant(big), user(big), assistant(big), user(big), assistant(big), user('current')], {
    compact({ start, end, replace }) {
      if (end > start) throw Object.assign(new Error('size guard'), { code: 'PROMPT_TOO_LARGE' })
      replace(start, end)
    },
  })
  assert.deepEqual(await h.run(), { kind: 'retry' })
  assert.deepEqual(h.calls.slice(0, 4), [[0, 1], [0, 0], [1, 2], [1, 1]])
  assert.ok(h.calls.length <= 8)
  assert.equal(await h.run(), 'next', 'bounded recovery per failed step')
})

test('a small overflow selects only enough old history to fit, expanding only on native shrink rejection', async () => {
  const history = Array.from({ length: 24 }, (_, i) => i % 2 ? assistant('b'.repeat(7500)) : user('a'.repeat(7500)))
  const current = user('Keep this whole request.')
  for (const expand of [false, true]) {
    const h = fixture([...history, current], { compact({ start, end, replace }) {
      if (expand && end === 1) throw new Error('summary is not smaller than the shadowed content (100 >= 98)')
      replace(start, end)
    } })
    assert.deepEqual(await h.run(), { kind: 'retry' })
    assert.deepEqual(h.calls, expand ? [[0, 1], [0, 3]] : [[0, 1]])
    assert.deepEqual(h.rows.slice(1).map(r => r.message), [...history.slice(expand ? 4 : 2), current])
  }
})

test('passes through other routes, other failures, auxiliary calls and disabled automation', async () => {
  const h = fixture([user('old'), assistant(big), user('new')])
  for (const overrides of [{ provider: 'other' }, { purpose: 'compaction' }, { failure: { code: 'PROMPT_TOO_LARGE' } }, { signal: AbortSignal.abort() }]) {
    assert.equal(await h.run(overrides), 'next')
  }
  h.services.compaction.config = { auto: false }
  assert.equal(await h.run(), 'next')
  assert.equal(h.prunes, 0); assert.deepEqual(h.calls, [])
})

test('an oversized current turn cannot spend a summary request or trigger an empty retry', async () => {
  const h = fixture([user('old'), assistant(big), user(big.repeat(3)), user('notice', 'time-context')], { turnStart: 0 })
  assert.equal(await h.run(), 'next'); assert.deepEqual(h.calls, [])
})

test('a no-op, failed, or cancelled compaction cannot authorize a retry', async () => {
  for (const outcome of ['no change', 'failure', 'aborted']) {
    const h = fixture([user(big), assistant(big), user(big), assistant(big), user('current')], {
      compact({ start, end, replace }) {
        if (outcome === 'failure') throw new Error('summary failed')
        if (outcome === 'aborted') { replace(start, end); h.controller.abort() }
      },
    })
    assert.equal(await h.run(), 'next')
  }
})
