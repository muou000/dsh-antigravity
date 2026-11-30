import test from 'node:test'
import assert from 'node:assert/strict'
import { createLoginManager } from '../login-manager.js'

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function sessionFixture() {
  const cancelled = []
  const signalState = []
  const start = async (_subprocess, _config, { signal }) => {
    const done = Promise.withResolvers()
    signalState.push(signal)
    signal.addEventListener('abort', () => done.reject(signal.reason), { once: true })
    return {
      url: 'https://accounts.google.com/o/oauth2/auth?state=test', done: done.promise,
      submit(value) {
        if (!value) throw new Error('invalid code')
        done.resolve()
        return done.promise
      },
      cancel() { cancelled.push(true) },
    }
  }
  let refreshes = 0
  const manager = createLoginManager({}, () => ({}), () => refreshes++, start)
  return { manager, cancelled, signalState, get refreshes() { return refreshes } }
}

test('only the starting peer can finish login, and success refreshes the catalog once', async () => {
  const fixture = sessionFixture()
  const { manager } = fixture
  const { id: attempt } = await manager.beginLogin('peer-a', id(1))
  assert.match(attempt, /^[\da-f-]{36}$/i)
  await assert.rejects(manager.beginLogin('peer-b', id(2)), { code: 'AUTH_BUSY' })
  await assert.rejects(manager.submitLogin('peer-b', attempt, 'synthetic-code'), { code: 'AUTH_EXPIRED' })
  assert.throws(() => manager.cancelLogin('peer-b', attempt), { code: 'AUTH_EXPIRED' })
  await assert.rejects(manager.submitLogin('peer-a', attempt, ''), /invalid code/)
  assert.equal(fixture.refreshes, 0)
  assert.equal(await manager.submitLogin('peer-a', attempt, 'synthetic-code'), true)
  assert.equal(fixture.refreshes, 1)
  await assert.rejects(manager.submitLogin('peer-a', attempt, 'synthetic-again'), { code: 'AUTH_EXPIRED' })
  manager.dispose()
})

test('a client-generated id can be cancelled before begin resolves and stale sessions are terminated', async () => {
  const start = Promise.withResolvers()
  const signals = []
  const terminated = []
  const manager = createLoginManager({}, () => ({}), () => {}, async (_subprocess, _config, { signal }) => {
    signals.push(signal)
    return start.promise
  })
  const pending = manager.beginLogin('peer-a', id(3))
  await Promise.resolve()
  assert.equal(manager.cancelLogin('peer-a', id(3)), true)
  await assert.rejects(pending, { code: 'AUTH_CANCELLED' })
  assert.equal(signals[0].aborted, true)
  start.resolve({
    url: 'https://accounts.google.com/o/oauth2/auth?state=late',
    done: new Promise(() => {}), cancel() { terminated.push(true) },
  })
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(terminated, [true])
  const next = await manager.beginLogin('peer-b', id(4))
  assert.equal(next.id, id(4))
  manager.cancelLogin('peer-b', id(4))
  manager.dispose()
})

test('pre-begin cancellation is peer-scoped, idempotent, and cannot block another peer', async () => {
  const fixture = sessionFixture()
  assert.equal(fixture.manager.cancelLogin('peer-a', id(5)), true)
  assert.equal(fixture.manager.cancelLogin('peer-a', id(5)), true)
  await assert.rejects(fixture.manager.beginLogin('peer-a', id(5)), { code: 'AUTH_CANCELLED' })
  const { id: owned } = await fixture.manager.beginLogin('peer-b', id(5))
  assert.equal(owned, id(5))
  fixture.manager.cancelLogin('peer-b', id(5))
  fixture.manager.dispose()
})

test('only one manager can modify agy credentials for the Host OS user', async () => {
  const first = sessionFixture()
  const second = sessionFixture()
  await first.manager.beginLogin('peer-a', id(6))
  await assert.rejects(second.manager.beginLogin('peer-b', id(7)), { code: 'AUTH_BUSY' })
  first.manager.dispose()
  const { id: next } = await second.manager.beginLogin('peer-b', id(7))
  assert.equal(next, id(7))
  second.manager.cancelLogin('peer-b', next)
  second.manager.dispose()
})

test('cancel returns immediately but does not release the Host lock until agy exits', async t => {
  const processDone = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  const first = createLoginManager({}, () => ({}), () => {}, async (_process, _config, { signal, onProcess }) => {
    onProcess(processDone.promise)
    signal.addEventListener('abort', () => aborted.reject(signal.reason), { once: true })
    return aborted.promise
  })
  const second = sessionFixture()
  t.after(() => { processDone.resolve(); first.dispose(); second.manager.dispose() })
  const beginning = first.beginLogin('peer-a', id(20))
  assert.equal(first.cancelLogin('peer-a', id(20)), true)
  await assert.rejects(beginning, { code: 'AUTH_CANCELLED' })
  await assert.rejects(second.manager.beginLogin('peer-b', id(21)), { code: 'AUTH_BUSY' })
  processDone.resolve()
  await Promise.resolve()
  assert.equal((await second.manager.beginLogin('peer-b', id(21))).id, id(21))
})

test('a late submit result cannot refresh the catalog after cancellation', async t => {
  const done = Promise.withResolvers()
  let refreshes = 0
  const manager = createLoginManager({}, () => ({}), () => refreshes++, async () => ({
    done: done.promise, submit() { return done.promise }, url: 'https://accounts.google.com/o/oauth2/auth?state=test',
  }))
  t.after(() => manager.dispose())
  await manager.beginLogin('peer-a', id(22))
  const submission = manager.submitLogin('peer-a', id(22), 'synthetic-code')
  await assert.rejects(manager.submitLogin('peer-a', id(22), 'synthetic-second'), { code: 'AUTH_CODE_ALREADY_SUBMITTED' })
  manager.cancelLogin('peer-a', id(22))
  done.resolve()
  await assert.rejects(submission, { code: 'AUTH_CANCELLED' })
  assert.equal(refreshes, 0)
})

test('wall-clock expiry rejects submission before a suspended timer fires', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const fixture = sessionFixture()
  t.after(() => fixture.manager.dispose())
  const { expiresAt } = await fixture.manager.beginLogin('peer-a', id(23))
  t.mock.timers.setTime(expiresAt)
  assert.equal(fixture.signalState[0].aborted, false)
  await assert.rejects(fixture.manager.submitLogin('peer-a', id(23), 'synthetic-code'), { code: 'AUTH_EXPIRED' })
  assert.equal(fixture.signalState[0].aborted, true)
  assert.equal(fixture.refreshes, 0)
})

test('the five-minute timer stops a login and frees the Host for a new attempt', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const fixture = sessionFixture()
  const { id: attempt, expiresAt } = await fixture.manager.beginLogin('peer-a', id(8))
  assert.equal(expiresAt, Date.now() + 5 * 60_000)
  t.mock.timers.tick(5 * 60_000)
  await assert.rejects(fixture.manager.submitLogin('peer-a', attempt, 'synthetic-code'), { code: 'AUTH_EXPIRED' })
  assert.equal(fixture.signalState[0].aborted, true)
  const next = await fixture.manager.beginLogin('peer-b', id(9))
  assert.equal(next.id, id(9))
  fixture.manager.dispose()
})

test('disposing or disconnecting aborts pending sign-ins and error messages do not retain secrets', async () => {
  const fixture = sessionFixture()
  const peer = new AbortController()
  const { id: attempt } = await fixture.manager.beginLogin('peer-a', id(10), peer.signal)
  peer.abort()
  assert.equal(fixture.signalState[0].aborted, true)
  await assert.rejects(fixture.manager.submitLogin('peer-a', attempt, 'synthetic-code'), { code: 'AUTH_CANCELLED' })
  await fixture.manager.beginLogin('peer-b', id(11))
  fixture.manager.dispose()
  assert.equal(fixture.signalState[1].aborted, true)

  const rejected = createLoginManager({}, () => ({}), () => {}, async () => { throw Error('synthetic-secret-from-process') })
  await assert.rejects(rejected.beginLogin('peer-a', id(12)), error => error.code === 'LOGIN_FAILED' && !error.message.includes('synthetic-secret'))
  rejected.dispose()
})

test('rejects malformed attempt ids before changing login state', async () => {
  const fixture = sessionFixture()
  await assert.rejects(fixture.manager.beginLogin('peer-a', 'not-an-id'), { code: 'AUTH_ATTEMPT_INVALID' })
  assert.throws(() => fixture.manager.cancelLogin('peer-a', 'not-an-id'), { code: 'AUTH_ATTEMPT_INVALID' })
  const started = await fixture.manager.beginLogin('peer-a', id(13))
  fixture.manager.cancelLogin('peer-a', started.id)
  fixture.manager.dispose()
})
