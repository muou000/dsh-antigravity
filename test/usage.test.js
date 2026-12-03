import assert from 'node:assert/strict'
import test from 'node:test'
import { contextOf, createUsageReader, settleToolPrompt, usageOf } from '../usage.js'

const counts = { inputTokens: 90, outputTokens: 20, cachedReadTokens: 31, cachedWriteTokens: 9, thoughtTokens: 2 }

test('normalize inclusive and disjoint ACP input only when the full-call total reconciles', () => {
  const optional = { outputTokens: 20, cacheReadTokens: 31, cacheWriteTokens: 9, reasoningTokens: 2 }
  assert.deepEqual(usageOf({ ...counts, totalTokens: 110 }), { ...optional, inputTokens: 50, totalTokens: 110 })
  assert.deepEqual(usageOf({ ...counts, totalTokens: 150 }), { ...optional, inputTokens: 90, totalTokens: 150 })
  assert.equal(usageOf({ ...counts, totalTokens: 111 }), undefined)
  assert.equal(usageOf({ ...counts, totalTokens: 110, cachedReadTokens: 99 }), undefined)
  assert.equal(usageOf(counts), undefined)
})

test('retain real zeroes and omit optional null or absent counts', () => {
  const basic = { inputTokens: 0, outputTokens: 0 }
  assert.deepEqual(usageOf({ ...basic, totalTokens: null, cachedReadTokens: null, cachedWriteTokens: null, thoughtTokens: null }), basic)
  assert.deepEqual(usageOf({ ...basic, cachedReadTokens: 0, totalTokens: 0, thoughtTokens: 0 }), {
    ...basic, totalTokens: 0, cacheReadTokens: 0, reasoningTokens: 0,
  })
  assert.deepEqual(usageOf({ inputTokens: 0, outputTokens: 5, totalTokens: 15, cachedReadTokens: 10 }), {
    inputTokens: 0, outputTokens: 5, totalTokens: 15, cacheReadTokens: 10,
  })
})

test('refuse impossible, coerced or unsafe counts without manufacturing zeroes', () => {
  for (const bad of [null, false, -1, 1.5, NaN, Infinity, 2 ** 53, '', '0']) {
    assert.equal(usageOf({ ...counts, inputTokens: bad }), undefined)
    assert.equal(usageOf({ ...counts, outputTokens: bad }), undefined)
    if (bad !== null) assert.equal(usageOf({ ...counts, cachedReadTokens: bad }), undefined)
  }
  assert.equal(usageOf({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }), undefined)
  assert.equal(usageOf({ ...counts, totalTokens: 110, thoughtTokens: 21 }), undefined)
  assert.equal(usageOf({ used: 20, size: 128_000 }), undefined)
})

test('restore missing detail only when full raw counters and shared buckets agree', () => {
  const read = createUsageReader()
  const first = { ...counts, totalTokens: 110 }
  const complete = read(first)
  assert.deepEqual(read({ inputTokens: 90, outputTokens: 20, totalTokens: 110, cachedWriteTokens: null }), complete)
  assert.deepEqual(read({ used: 70, size: 128_000 }), complete)
  assert.deepEqual(read({ ...first, cachedReadTokens: 100 }), complete)
  assert.deepEqual(read({ inputTokens: 90, outputTokens: 20, totalTokens: 110, cachedReadTokens: 1 }), {
    inputTokens: 89, outputTokens: 20, totalTokens: 110, cacheReadTokens: 1,
  })
  assert.deepEqual(read({ inputTokens: 90, outputTokens: 22, totalTokens: 112 }), {
    inputTokens: 90, outputTokens: 22, totalTokens: 112,
  })
})

test('accept only a complete, nonzero-size occupancy pair', () => {
  assert.deepEqual(contextOf({ used: 0, size: 100, cost: { amount: 12 } }), { used: 0, size: 100 })
  for (const bad of [{ used: 0, size: 0 }, { used: 101, size: 100 }, { used: null, size: 10 }, { used: 1 }, { size: 10 }, { used: '3', size: 4 }]) {
    assert.equal(contextOf(bad), undefined)
  }
})

test('end tool accounting promptly on a settled prompt, timeout or external abort', async () => {
  const done = { stopReason: 'cancelled', usage: counts }
  assert.equal(await settleToolPrompt(Promise.resolve(done), undefined, 60_000), done)
  const pending = new Promise(() => {})
  assert.equal(await settleToolPrompt(pending, undefined, 1), undefined)
  const controller = new AbortController()
  const waiting = settleToolPrompt(pending, controller.signal, 60_000)
  controller.abort()
  assert.equal(await waiting, undefined)
  assert.equal(await settleToolPrompt(pending, controller.signal, 60_000), undefined)
})
