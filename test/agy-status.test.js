import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgyStatus, parseAgyQuota } from '../agy-status.js'

const now = 1_796_300_000_000
const reset = '2026-12-04T04:00:00Z'

function usage(groups) {
  return JSON.stringify({
    status: 'SUCCESS', response: 'person@example.test', conversation_id: 'private',
    command: { name: 'usage', data: { groups } },
  })
}

const stdout = usage([{
  name: 'Gemini', description: 'account data', buckets: [
    { window: '5h', id: 'internal', remaining_fraction: 0, reset_time: reset },
    { window: 'weekly', remaining_fraction: 0.52 },
    { window: 'daily', remaining_fraction: 1 },
  ],
}])

const available = {
  state: 'available', updatedAt: now, groups: [{ name: 'Gemini', windows: [
    { label: '5-hour', remainingPercent: 0, resetAt: Date.parse(reset) },
    { label: 'weekly', remainingPercent: 52 },
  ] }],
}

test('reads only official usage groups and omits unknown windows and account fields', () => {
  assert.deepEqual(parseAgyQuota({ code: 0, stdout }, now), available)
  assert.deepEqual(parseAgyQuota({ code: 0, stdout: usage([
    { name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: -1 }, { window: 'weekly', remaining_fraction: '0' }] },
  ]) }, now).groups[0].windows, [{ label: '5-hour' }, { label: 'weekly' }])
})

test('classifies CLI errors without returning diagnostic text or guessing quota', () => {
  for (const [result, state] of [
    [{ code: 0, stdout: '{' }, 'unavailable'],
    [{ code: 0, stdout: usage([]) }, 'unavailable'],
    [{ code: 1, stdout: 'secret', stderr: 'unknown subcommand: usage' }, 'unsupported'],
    [{ code: 1, stdout: JSON.stringify({ error: 'Not signed in (private)' }) }, 'auth'],
    [{ code: 1, stdout }, 'unavailable'],
  ]) assert.deepEqual(parseAgyQuota(result, now), { state, groups: [] })
})

function processFor(output, done = Promise.resolve({ exitCode: 0 })) {
  return { done, collected: { stdout: { readFrom: async () => ({ text: output }) } } }
}

test('shares concurrent read-only requests and honors cache expiry and explicit refresh', async () => {
  const calls = []
  let clock = now
  const status = createAgyStatus({
    async resolveExecutable(name) { assert.equal(name, 'agy'); return '/official/agy' },
    spawn({ argv, stdio }) {
      assert.equal(stdio.stdin, 'ignore')
      assert.equal(argv[0], '/official/agy')
      calls.push(argv.slice(1))
      return processFor(argv[1] === '--version' ? '1.5.23\n' : stdout)
    },
  }, '/host', { now: () => clock })
  assert.strictEqual(status.get(false), status.get(true))
  assert.deepEqual(await status.get(false), { cli: 'ready', version: '1.5.23', quota: available })
  clock += 59_000
  assert.equal((await status.get(false)).quota.updatedAt, now)
  clock += 1_000
  assert.equal((await status.get(false)).quota.updatedAt, clock)
  await status.get(true)
  assert.deepEqual(calls, Array.from({ length: 3 }, () => [['--version'], ['usage', '--json']]).flat())
  status.dispose()
})

test('does not return an in-flight account result after a credential change', async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let requestCount = 0
  let terminated = 0
  const status = createAgyStatus({
    async resolveExecutable() { return 'agy' },
    spawn({ argv }) {
      if (argv[1] === '--version') return processFor('1.5.23')
      if (++requestCount !== 1) return processFor(stdout)
      started.resolve()
      return { ...processFor(stdout, pending.promise), terminate() { terminated++ } }
    },
  }, '/host', { now: () => now })
  const original = status.get(false)
  await started.promise
  status.invalidate()
  assert.equal((await original).quota.state, 'unavailable')
  assert.equal(terminated, 1)
  pending.resolve({ exitCode: 0 })
  assert.equal((await status.get(false)).quota.state, 'available')
  status.dispose()
})
