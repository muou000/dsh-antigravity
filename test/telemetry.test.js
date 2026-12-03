import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { registerTelemetry, telemetryProjection as unit } from '../telemetry.js'

const ev = (type, data) => ({ type, data })
const route = (model = 'm', capacity, provider = 'antigravity') => ev('request/context', { provider, model, contextWindow: capacity })
const source = { provider: 'antigravity', model: 'm' }
const msg = (step, usage, extra = {}) => ev('assistant/message', { turn: 1, step, usage, message: { source }, ...extra })
const chunk = chunk => ({ type: 'chunk', time: 0, chunk })
const stream = (used, size) => [chunk({ type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { antigravityContext: { used, size } } } })]
const fold = (...events) => events.reduce(unit.apply, unit.init())
const sample = { inputTokens: 20, outputTokens: 2, totalTokens: 32, cacheReadTokens: 8, cacheWriteTokens: 2 }

test('historical partial settlements count billing and cache coverage independently; checkpoint replay is stable', () => {
  const baseline = fold(route(), ...[1, 2, 3, 4].map(step => msg(step)))
  const suffix = msg(5, { inputTokens: 56976, outputTokens: 2058, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const full = unit.apply(baseline, suffix)
  const restored = unit.stateSchema.parse(JSON.parse(JSON.stringify(baseline)))
  assert.deepEqual(unit.apply(restored, suffix), full)
  assert.deepEqual(unit.wire.viewSchema.parse(unit.wire.view(full)), {
    model: 'm', attempts: 5, reported: 1, detailed: 1, hits: 0, prompt: 56976, pressureAnchor: 56976, capacity: null, snapshot: null,
  })
  assert.equal(unit.apply(full, ev('tool/result', {})), full)
  assert.equal(unit.wire.summary, false)
})

test('only complete and consistent cache buckets contribute to the weighted hit rate', () => {
  const state = fold(route(), msg(1, sample), msg(2, { inputTokens: 5, outputTokens: 3 }),
    msg(3, { ...sample, cacheReadTokens: null }), msg(4, { ...sample, totalTokens: 3000 }),
    msg(5, { ...sample, cacheWriteTokens: undefined }), msg(6, { inputTokens: null, outputTokens: 1 }))
  assert.deepEqual([state.view.attempts, state.view.reported, state.view.detailed, state.view.hits, state.view.prompt], [6, 5, 1, 8, 30])
})

test('an attempt replacement settles once while an actual retry counts separately', () => {
  const attempt = ev('assistant/attempt', { turn: 1, step: 1, stream: [chunk({ type: 'usage', usage: sample })] })
  let state = fold(route(), attempt, msg(1, sample))
  assert.deepEqual([state.view.attempts, state.view.reported, state.view.hits], [1, 1, 8])
  const retry = unit.apply(state, ev('llm/retry-started', { turn: 1, step: 1 }))
  assert.equal(unit.wire.view(state), unit.wire.view(retry))
  state = unit.apply(retry, msg(1, sample))
  assert.deepEqual([state.view.attempts, state.view.reported, state.view.hits], [2, 2, 16])
})

test('ACP context pairs use a single latest valid sample; only the active model owns its occupancy', () => {
  const seen = fold(route('m', 256), msg(1, undefined, { stream: stream(35, 100) }), msg(2, sample, { stream: stream(30, 60) }),
    msg(3, undefined, { stream: stream(4, 0) }), msg(4, undefined, { stream: stream(11, 10) }))
  assert.deepEqual(seen.view.snapshot, { used: 30, size: 60, turn: 1, step: 2 })
  assert.equal(seen.view.pressureAnchor, 30)
  const other = unit.apply(seen, route('m', 512, 'other'))
  assert.equal(unit.wire.view(other), null)
  assert.equal(unit.apply(other, msg(5, sample)), other)
  const next = unit.apply(other, route('m2', 128))
  assert.deepEqual([next.view.model, next.view.capacity, next.view.pressureAnchor, next.view.snapshot, next.view.attempts], ['m2', 128, null, null, 4])
  assert.equal(unit.apply(next, msg(6, sample)), next)
  const sourceOnly = { ...source, model: 'm2', replayState: { response: { antigravityContext: { used: 0, size: 128 } } } }
  assert.deepEqual(unit.apply(next, msg(7, undefined, { message: { source: sourceOnly } })).view.snapshot, { used: 0, size: 128, turn: 1, step: 7 })
})

test('Host can activate without the projection service and registers when the service is present', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin({ apply: registerTelemetry })
  const registered = []
  ctx.provide('sessionProjections', { async register(definition) { registered.push(definition) } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(registered, [unit])
})
