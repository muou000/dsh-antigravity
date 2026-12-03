import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { createAgyCatalog } from '../antigravity-agent.js'

// Use the actual catalog for discovery, retry and fallback. The fake subprocess
// controls CLI exit order, while the test clock handles the retry window.
function fixture(t, nextExit, { auth = false } = {}) {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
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
  const catalog = createAgyCatalog(subprocess, process.cwd())
  t.after(() => { catalog.dispose(); assert.deepEqual(failures, []) })
  return { catalog, launches, advance(ms) { now += ms } }
}

const discovered = [{ id: 'sample', name: 'Sample' }]
const discoveryFailed = { code: 'DISCOVERY_FAILED' }

test('concurrent catalog readers share one retry after the one-second failure backoff', async t => {
  let exit = 1
  const { catalog, launches, advance } = fixture(t, () => exit)
  await assert.rejects(catalog.get(), discoveryFailed)
  assert.equal(catalog.source, 'unavailable')
  exit = 0
  advance(999)
  await assert.rejects(catalog.get(), discoveryFailed)
  assert.deepEqual(launches, ['acp', 'models'])
  advance(1)
  const first = catalog.get()
  const second = catalog.get()
  assert.equal(first, second)
  assert.deepEqual(await first, discovered)
  assert.equal(catalog.source, 'cli')
  advance(60_000)
  assert.deepEqual(await catalog.get(), discovered)
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('manual catalog refresh immediately retries during the failure backoff', async t => {
  let exit = 1
  const { catalog, launches } = fixture(t, () => exit)
  await assert.rejects(catalog.get(), discoveryFailed)
  exit = 0
  assert.deepEqual(await catalog.get(true), discovered)
  assert.equal(catalog.source, 'cli')
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('a superseded catalog rejection cannot replace or expire a refreshed catalog', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let first = true
  const { catalog, launches, advance } = fixture(t, () => {
    if (!first) return 0
    first = false
    started.resolve()
    return pending.promise
  })
  const original = catalog.get()
  try {
    await started.promise
    assert.deepEqual(await catalog.get(true), discovered)
  } finally { pending.resolve(1) }
  await assert.rejects(original, discoveryFailed)
  advance(1000)
  assert.equal(catalog.source, 'cli')
  assert.deepEqual(await catalog.get(), discovered)
  assert.deepEqual(launches, ['acp', 'models', 'acp', 'models'])
})

test('catalog preserves the sanitized sign-in state if ACP requires auth and CLI fallback fails', async t => {
  const { catalog, launches } = fixture(t, () => 1, { auth: true })
  await assert.rejects(catalog.get(), error => {
    assert.equal(error.code, 'AUTH')
    assert.match(error.message, /sign-in/i)
    assert.doesNotMatch(error.message, /Private fixture diagnostic/)
    return true
  })
  assert.equal(catalog.source, 'auth')
  assert.deepEqual(launches, ['acp', 'models'])
})
