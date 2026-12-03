import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

// Exercise real discovery through the CLI fallback, controlling its exit and the retry clock.
function fixture(t, nextExit) {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const launches = []
  const subprocess = {
    async resolveExecutable() { return 'agy' },
    spawn({ argv }) {
      launches.push(argv[1])
      if (argv[1] === 'acp') throw new Error('ACP unavailable')
      assert.equal(argv[1], 'models')
      return {
        done: Promise.resolve(nextExit()).then(exitCode => ({ exitCode })),
        collected: { stdout: { readFrom: async () => ({ text: 'sample\tSample' }) } },
        async waitForExit() {},
      }
    },
  }
  let adapter
  t.after(apply({ subprocess, plugin() {}, inject() {}, fiber: {}, llm: {
    registerAdapter(_, value) { adapter = value; return () => {} },
    registerConfigurableProviders() { return () => {} },
  } }, {}))
  return { adapter, launches, advance(ms) { now += ms } }
}

const discovered = [{ id: 'sample', name: 'Sample' }]
const discoveryFailed = { code: 'DISCOVERY_FAILED' }

test('concurrent catalog readers share one retry after the one-second failure backoff', async t => {
  let exit = 1
  const { adapter, launches, advance } = fixture(t, () => exit)
  await assert.rejects(adapter.settingsModels(), discoveryFailed)
  exit = 0
  advance(999)
  await assert.rejects(adapter.settingsModels(), discoveryFailed)
  assert.deepEqual(launches, ['acp', 'models'])
  advance(1)
  const results = await Promise.all([adapter.settingsModels(), adapter.settingsModels()])
  assert.deepEqual(results, [discovered, discovered])
  advance(60_000)
  assert.deepEqual(await adapter.settingsModels(), discovered)
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('manual catalog refresh immediately retries during the failure backoff', async t => {
  let exit = 1
  const { adapter, launches } = fixture(t, () => exit)
  await assert.rejects(adapter.settingsModels(), discoveryFailed)
  exit = 0
  adapter.refreshCatalog()
  assert.deepEqual(await adapter.settingsModels(), discovered)
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('a superseded catalog rejection cannot expire a refreshed success with the same key', async t => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let first = true
  const { adapter, launches, advance } = fixture(t, () => {
    if (!first) return 0
    first = false
    started.resolve()
    return pending.promise
  })
  const original = adapter.settingsModels()
  await started.promise
  adapter.refreshCatalog()
  assert.deepEqual(await adapter.settingsModels(), discovered)
  pending.resolve(1)
  await assert.rejects(original, discoveryFailed)
  advance(1000)
  assert.deepEqual(await adapter.settingsModels(), discovered)
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})
