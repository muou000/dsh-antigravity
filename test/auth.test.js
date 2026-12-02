import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { beginBrowserLogin, browserLaunchSpec, extractAuthorizationCode } from '../auth.js'

const url = 'https://accounts.google.com/o/oauth2/auth?state=abc&code_challenge=xyz'
const callback = 'https://antigravity.google/oauth-callback?code=4%2Fcode&state=abc'

function setup({ submitExit = 0 } = {}) {
  const result = Promise.withResolvers()
  const writes = []
  const commands = []
  let terminations = 0
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  function finish(exitCode) {
    stdout.end()
    stderr.end()
    result.resolve({ exitCode, signal: null })
  }
  const stdin = new Writable({ write(data, _encoding, cb) { writes.push(String(data)); cb(); finish(submitExit) } })
  const subprocess = {
    async resolveExecutable(name) { return name },
    spawn(spec) {
      commands.push(spec.argv)
      if (spec.argv[1] !== 'acp') {
        assert.deepEqual(spec.stdio.stdout, { maxBytes: 1 })
        return { done: Promise.resolve({ exitCode: 0 }) }
      }
      return { stdin, stdout, stderr, done: result.promise, terminate() { terminations++; finish(1) } }
    },
  }
  return { subprocess, stdout, stderr, stdin, commands, writes, finish, get terminations() { return terminations } }
}

function errorCode(code) {
  return error => error?.code === code
}

test('only opens complete Google OAuth URLs with the direct system launcher', () => {
  for (const invalid of ['https://accounts.google.com.evil.test/o/oauth2/auth?q=1', 'http://accounts.google.com/o/oauth2/auth?q=1', 'https://accounts.google.com/other?q=1', 'file:///test']) {
    assert.throws(() => browserLaunchSpec(invalid), errorCode('AUTH_URL_INVALID'))
  }
  assert.deepEqual(browserLaunchSpec(url, 'win32'), { executable: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] })
  assert.deepEqual(browserLaunchSpec(url, 'darwin'), { executable: 'open', args: [url] })
  assert.deepEqual(browserLaunchSpec(url, 'linux'), { executable: 'xdg-open', args: [url] })
})

test('accepts raw codes and validates callback host, path, code and returned state', () => {
  assert.equal(extractAuthorizationCode('4/raw-code'), '4/raw-code')
  assert.equal(extractAuthorizationCode(callback, 'abc'), '4/code')
  for (const invalid of [callback.replace('antigravity.google', 'evil.test'), callback.replace('oauth-callback', 'other'), callback.replace('state=abc', 'state=wrong'), callback.replace('code=4%2Fcode', 'code=%0A'), 'raw\nsecond']) {
    assert.throws(() => extractAuthorizationCode(invalid, 'abc'), errorCode('AUTH_CODE_INVALID'))
  }
  assert.throws(() => extractAuthorizationCode(' '), errorCode('AUTH_CODE_REQUIRED'))
})

test('assembles a URL split across stderr chunks and starts the launcher once', async () => {
  const fake = setup()
  const pending = beginBrowserLogin(fake.subprocess, { executable: 'legacy-override' })
  fake.stderr.write(`Sign in ${url.slice(0, -9)}`)
  await tick()
  assert.equal(fake.commands.length, 1)
  fake.stderr.write(`${url.slice(-9)} paste code: `) // the prompt has no newline
  const session = await pending
  assert.deepEqual(fake.commands, [['agy', 'acp', '--login'], [browserLaunchSpec(url).executable, ...browserLaunchSpec(url).args]])
  assert.equal(session.url, url)
  assert.equal(session.browserOpened, true)
  assert.deepEqual(await session.submit(callback), { exitCode: 0, signal: null })
  assert.deepEqual(fake.writes, ['4/code\n'])
})

test('returns the validated manual link after opener failure and allows validation retry', async () => {
  const fake = setup()
  const pending = beginBrowserLogin(fake.subprocess, {}, { openBrowser: async () => { throw Error('opener unavailable') } })
  fake.stdout.write(url + '\n')
  const session = await pending
  assert.equal(session.browserOpened, false)
  assert.equal(session.url, url)
  assert.throws(() => session.submit(''), errorCode('AUTH_CODE_REQUIRED'))
  assert.deepEqual(fake.writes, [])
  await session.submit('retry-code')
  assert.deepEqual(fake.writes, ['retry-code\n'])
})

test('reports agy availability and authorization failures distinctly', async () => {
  await assert.rejects(beginBrowserLogin({ resolveExecutable() { throw Object.assign(Error('private detail'), { code: 'ENOENT' }) } }), errorCode('AGY_UNAVAILABLE'))
  const fake = setup({ submitExit: 1 })
  const pending = beginBrowserLogin(fake.subprocess, {}, { openBrowser: async () => false })
  fake.stdout.write(url + '\n')
  const session = await pending
  await assert.rejects(session.submit('synthetic-code'), errorCode('AUTH_REJECTED'))
  await assert.rejects(session.done, errorCode('AUTH_REJECTED'))
})

test('a delayed browser executable lookup cannot launch after cancellation', async () => {
  const fake = setup()
  const lookup = Promise.withResolvers()
  const resolved = Promise.withResolvers()
  fake.subprocess.resolveExecutable = async name => {
    if (name === 'agy') return name
    resolved.resolve()
    return lookup.promise
  }
  const controller = new AbortController()
  const pending = beginBrowserLogin(fake.subprocess, {}, { signal: controller.signal })
  fake.stdout.write(url + '\n')
  await resolved.promise
  controller.abort()
  lookup.resolve('xdg-open')
  await assert.rejects(pending, errorCode('AUTH_CANCELLED'))
  assert.deepEqual(fake.commands, [['agy', 'acp', '--login']])
  assert.equal(fake.terminations, 1)
})

test('sanitizes rejected credentials and output from agy', async () => {
  const fake = setup({ submitExit: 1 })
  const pending = beginBrowserLogin(fake.subprocess, {}, { openBrowser: async () => {} })
  fake.stdout.write(url + '\n')
  const session = await pending
  fake.stderr.write('secret-token-from-process\n')
  await assert.rejects(session.submit('secret-submitted-code'), error => error.code === 'AUTH_REJECTED' && !/secret|accounts\.google/.test(error.message))
})

test('surfaces cold process exits, spawn failures, and process exit while waiting for a code', async () => {
  for (const code of [0, 1]) {
    const fake = setup()
    const pending = beginBrowserLogin(fake.subprocess)
    fake.finish(code)
    await assert.rejects(pending, errorCode('LOGIN_FAILED'))
  }
  await assert.rejects(beginBrowserLogin({ resolveExecutable() { throw Error('secret') } }), error => error.code === 'AGY_UNAVAILABLE' && !error.message.includes('secret'))
  const fake = setup()
  const pending = beginBrowserLogin(fake.subprocess)
  fake.stdout.write(url + '\n')
  const session = await pending
  fake.finish(1)
  await tick() // consumers may first attach a rejection handler after the process already exited
  await assert.rejects(session.done, errorCode('LOGIN_FAILED'))
  assert.throws(() => session.submit('code'), errorCode('LOGIN_FAILED'))
})

test('times out and terminates agy without opening a partial URL', async () => {
  const fake = setup()
  const pending = beginBrowserLogin(fake.subprocess, {}, { timeoutMs: 20 })
  fake.stdout.write(url.slice(0, -4))
  await assert.rejects(pending, errorCode('AUTH_TIMEOUT'))
  assert.equal(fake.terminations, 1)
  assert.deepEqual(fake.commands, [['agy', 'acp', '--login']])
})

test('supports caller cancellation before URL and session cancellation after URL', async () => {
  const fake = setup()
  const controller = new AbortController()
  const pending = beginBrowserLogin(fake.subprocess, {}, { signal: controller.signal })
  await tick()
  controller.abort()
  await assert.rejects(pending, errorCode('AUTH_CANCELLED'))
  assert.equal(fake.terminations, 1)
  const another = setup()
  const next = beginBrowserLogin(another.subprocess)
  another.stdout.write(url + '\n')
  const session = await next
  session.cancel()
  session.cancel()
  await assert.rejects(session.done, errorCode('AUTH_CANCELLED'))
  assert.equal(another.terminations, 1)
})
