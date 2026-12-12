import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { createMainAdapter } from '../main-provider.js'

// Use the actual catalog for discovery, retry and fallback. The fake subprocess
// controls CLI exit order, while the test clock handles the retry window.
function fixture(t, nextExit, { auth = false } = {}) {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const launches = []
  const failures = []
  const subprocess = {
    async resolveExecutable(command) { assert.equal(command, 'agy'); return command },
    spawn({ argv }) {
      launches.push(argv[1])
      if (argv[1] === 'acp') {
        if (!auth) throw new Error('ACP unavailable')
        const stdout = new PassThrough()
        const exit = Promise.withResolvers()
        let ended = false
        const close = () => {
          if (ended) return
          ended = true
          stdout.end()
          exit.resolve({ exitCode: 0 })
        }
        return { stdout, done: exit.promise, waitForExit: () => exit.promise, terminate: close, stdin: {
          write(frame) {
            const { id, method } = JSON.parse(frame)
            const payload = method === 'initialize' ? { result: { protocolVersion: 1 } }
              : { error: { code: -32000, message: 'Authentication required. Private fixture diagnostic.' } }
            if (!['initialize', 'session/new'].includes(method)) failures.push(`Unexpected method ${method}`)
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...payload })}\n`)
            return true
          },
          end: close,
        } }
      }
      assert.equal(argv[1], 'models')
      const done = Promise.resolve(nextExit()).then(exitCode => ({ exitCode }))
      return {
        done, waitForExit: () => done,
        collected: { stdout: { readFrom: async () => ({ text: 'sample\tSample' }) } },
      }
    },
  }
  const adapter = createMainAdapter({ subprocess }, {})
  t.after(async () => { await adapter.dispose(); assert.deepEqual(failures, []) })
  return { adapter, launches, advance(ms) { now += ms } }
}

const discovered = [{ id: 'sample', name: 'Sample' }]
const discoveryFailed = { code: 'DISCOVERY_FAILED' }

for (const phase of ['acp', 'models']) test(`unloading stops ${phase} discovery without starting a fallback`, { timeout: 3000 }, async () => {
  const started = Promise.withResolvers()
  const exit = Promise.withResolvers()
  const stdout = new PassThrough()
  const launches = []
  const finish = () => { stdout.end(); exit.resolve({ exitCode: 1 }) }
  const adapter = createMainAdapter({ subprocess: {
    async resolveExecutable(name) { return name },
    spawn({ argv }) {
      launches.push(argv[1])
      if (argv[1] !== phase) throw new Error('ACP unavailable')
      started.resolve()
      return { stdout, stdin: { write() {}, end: finish }, terminate: finish, done: exit.promise,
        waitForExit: () => exit.promise, collected: {} }
    },
  } }, {})
  const result = assert.rejects(adapter.catalogFor(), { code: 'ABORTED' })
  await started.promise
  try {
    await adapter.dispose()
    assert.ok(stdout.writableEnded)
    await assert.rejects(adapter.catalogFor(), { code: 'ABORTED' })
  } finally {
    finish()
    await result
  }
  assert.deepEqual(launches, phase === 'acp' ? ['acp'] : ['acp', 'models'])
})

test('concurrent catalog readers share one retry after the one-second failure backoff', async t => {
  let exit = 1
  const { adapter, launches, advance } = fixture(t, () => exit)
  await assert.rejects(adapter.catalogFor(), discoveryFailed)
  assert.equal(adapter.catalogSource, 'unavailable')
  exit = 0
  advance(999)
  await assert.rejects(adapter.catalogFor(), discoveryFailed)
  assert.deepEqual(launches, ['acp', 'models'])
  advance(1)
  const first = adapter.catalogFor()
  const second = adapter.catalogFor()
  assert.equal(first, second)
  assert.deepEqual((await first).models, discovered)
  assert.equal(adapter.catalogSource, 'cli')
  advance(60_000)
  assert.deepEqual(await adapter.settingsModels(), discovered)
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('manual catalog refresh immediately retries during the failure backoff', async t => {
  let exit = 1
  const { adapter, launches } = fixture(t, () => exit)
  await assert.rejects(adapter.catalogFor(), discoveryFailed)
  exit = 0
  adapter.refreshCatalog()
  assert.deepEqual(await adapter.settingsModels(), discovered)
  assert.equal(adapter.catalogSource, 'cli')
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('a superseded catalog rejection cannot replace or expire a refreshed catalog', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let first = true
  const { adapter, launches, advance } = fixture(t, () => {
    if (!first) return 0
    first = false
    started.resolve()
    return pending.promise
  })
  const original = adapter.catalogFor()
  try {
    await started.promise
    adapter.refreshCatalog()
    assert.deepEqual(await adapter.settingsModels(), discovered)
  } finally { pending.resolve(1) }
  await assert.rejects(original, discoveryFailed)
  advance(1000)
  assert.equal(adapter.catalogSource, 'cli')
  assert.deepEqual(await adapter.settingsModels(), discovered)
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('catalog preserves the sanitized sign-in state if ACP requires auth and CLI fallback fails', async t => {
  const { adapter, launches } = fixture(t, () => 1, { auth: true })
  await assert.rejects(adapter.catalogFor(), error => {
    assert.equal(error.code, 'AUTH')
    assert.match(error.message, /sign-in/i)
    assert.doesNotMatch(error.message, /Private fixture diagnostic/)
    return true
  })
  assert.equal(adapter.catalogSource, 'auth')
  assert.deepEqual(launches, ['acp', 'models'])
})
