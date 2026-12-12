import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { startAcpClient } from '../acp-client.js'

function fixture(handler, { failToExit = false } = {}) {
  const messages = []
  const stdout = new PassThrough()
  const exited = Promise.withResolvers()
  let spec, terminations = 0
  const writeResponse = value => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`)
  function exit() {
    stdout.end()
    exited.resolve({ exitCode: 0 })
  }
  const stdin = new Writable({
    write(bytes, _encoding, callback) {
      try {
        const message = JSON.parse(String(bytes))
        messages.push(message)
        if (message.method === 'initialize' && handler?.(message, writeResponse, stdout) !== true) {
          writeResponse({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (message.method !== 'initialize') handler?.(message, writeResponse, stdout)
        callback()
      } catch (error) { callback(error) }
    },
    final(callback) {
      if (!failToExit) exit()
      callback()
    },
  })
  const subprocess = {
    async resolveExecutable(name) {
      assert.equal(name, 'agy')
      return 'C:/Host/agy.exe'
    },
    spawn(request) {
      spec = request
      return { stdin, stdout, done: exited.promise, waitForExit: () => exited.promise,
        terminate() { terminations++; exit() } }
    },
  }
  return { subprocess, messages, stdin, stdout, writeResponse, get spec() { return spec }, get terminations() { return terminations } }
}

const cwd = 'C:/synthetic-workspace'

function update(id, text) {
  return { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }
}

test('initializes without claiming optional abilities and matches concurrent RPC responses', async t => {
  const updates = []
  const runner = fixture()
  const { client, initialized } = await startAcpClient(runner.subprocess, { cwd, args: ['--process-per-session'], onUpdate: u => updates.push(u) })
  t.after(() => client.close())
  assert.deepEqual(initialized, { protocolVersion: 1, agentCapabilities: {} })
  assert.deepEqual(runner.spec.argv, ['C:/Host/agy.exe', 'acp', '--process-per-session'])
  assert.equal(runner.spec.cwd, cwd)
  assert.deepEqual(runner.messages[0].params, { protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false } } })

  const first = client.request('session/new', { cwd, mcpServers: [] })
  const second = client.request('session/new', { cwd, mcpServers: [] })
  const [a, b] = runner.messages.slice(1)
  runner.writeResponse({ id: b.id, result: { sessionId: 'second' } })
  runner.writeResponse({ id: 'unknown-request', result: { sessionId: 'unrelated' } })
  const params = update('first', '工具回执 🌱')
  const raw = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params })}\r\n`)
  const split = raw.indexOf(Buffer.from('🌱')) + 2
  runner.stdout.write(raw.subarray(0, split))
  runner.stdout.write(raw.subarray(split))
  runner.writeResponse({ id: a.id, result: { sessionId: 'first' } })
  assert.deepEqual(await Promise.all([first, second]), [{ sessionId: 'first' }, { sessionId: 'second' }])
  assert.deepEqual(updates, [params])
})

test('ignores blank CRLF lines and excludes split delimiters from the frame budget', async t => {
  const runner = fixture()
  const maxFrameBytes = 256
  const { client } = await startAcpClient(runner.subprocess, { cwd, maxFrameBytes })
  t.after(() => client.close())
  const req = client.request('session/new', { cwd })
  const result = { sessionId: 'new' }
  const frame = JSON.stringify({ jsonrpc: '2.0', id: runner.messages.at(-1).id, result })
  runner.stdout.write(`\r\n${frame.padEnd(maxFrameBytes)}\r`)
  setImmediate(() => runner.stdout.write('\n'))
  assert.deepEqual(await req, result)
})

test('denies ACP permissions by default and only returns an option from the request', async t => {
  const runner = fixture()
  const { client } = await startAcpClient(runner.subprocess, { cwd })
  t.after(() => client.close())
  const permission = { method: 'session/request_permission', params: { options: [{ optionId: 'once', kind: 'allow_once' }] } }
  runner.writeResponse({ ...permission, id: 10 })
  await nextTick()
  client.onPermission = () => ({ outcome: 'selected', optionId: 'unoffered' })
  runner.writeResponse({ ...permission, id: 11 })
  await nextTick()
  client.onPermission = () => ({ outcome: 'selected', optionId: 'once' })
  runner.writeResponse({ ...permission, id: 12 })
  runner.writeResponse({ id: 13, method: 'fs/read_text_file', params: { path: 'secret' } })
  await nextTick()
  assert.deepEqual(runner.messages.slice(1), [
    { jsonrpc: '2.0', id: 10, result: { outcome: { outcome: 'cancelled' } } },
    { jsonrpc: '2.0', id: 11, result: { outcome: { outcome: 'cancelled' } } },
    { jsonrpc: '2.0', id: 12, result: { outcome: { outcome: 'selected', optionId: 'once' } } },
    { jsonrpc: '2.0', id: 13, error: { code: -32601, message: 'ACP client method is unavailable.' } },
  ])
})

test('cancels one submitted prompt exactly once and ignores a late result', async t => {
  const runner = fixture()
  const lifetime = new AbortController()
  const turn = new AbortController()
  const { client } = await startAcpClient(runner.subprocess, { cwd, signal: lifetime.signal })
  t.after(() => client.close())
  const req = client.request('session/prompt', { sessionId: 'first', prompt: [] }, { signal: turn.signal })
  const expected = assert.rejects(req, { code: 'ACP_ABORTED', name: 'AbortError' })
  turn.abort(new Error('private cancellation reason'))
  await expected
  runner.writeResponse({ id: runner.messages[1].id, result: { stopReason: 'end_turn' } })
  lifetime.abort()
  await client.close()
  assert.deepEqual(runner.messages.filter(m => m.method === 'session/cancel'), [
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'first' } },
  ])
  await assert.rejects(client.request('session/prompt', { sessionId: 'first', prompt: [] }), { code: 'ACP_ABORTED' })
})

test('times out a prompt and closes an unresponsive managed range once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const runner = fixture(undefined, { failToExit: true })
  const { client } = await startAcpClient(runner.subprocess, { cwd, graceMs: 25 })
  const req = client.request('session/prompt', { sessionId: 'timeout', prompt: [] }, { timeoutMs: 10 })
  const expected = assert.rejects(req, { code: 'ACP_TIMEOUT' })
  t.mock.timers.tick(10)
  await expected
  const close = client.close()
  assert.equal(client.close(), close)
  await nextTick()
  t.mock.timers.tick(25)
  await close
  assert.equal(runner.terminations, 1)
  assert.deepEqual(runner.messages.map(m => m.method), ['initialize', 'session/prompt', 'session/cancel'])
})

test('reports protocol mismatch and sanitizes failed initialization without leaking server data', async () => {
  for (const [payload, code] of [
    [{ result: { protocolVersion: 2 } }, 'ACP_PROTOCOL_MISMATCH'],
    [{ error: { code: -32000, message: 'Authentication required (SENSITIVE_MARKER)' } }, 'ACP_AUTH_REQUIRED'],
    [{ error: { code: -32000, message: 'Timeout (SENSITIVE_MARKER)' } }, 'ACP_AUTH_REQUIRED'],
    [{ error: { code: -32603, message: 'Authentication required after timeout (SENSITIVE_MARKER)' } }, 'ACP_AUTH_REQUIRED'],
    [{ error: { code: -32603, message: 'Server timed out (SENSITIVE_MARKER)' } }, 'ACP_TIMEOUT'],
    [{ error: { code: -32603, message: 'Timeout (SENSITIVE_MARKER)' } }, 'ACP_TIMEOUT'],
    [{ error: { code: -32603, data: 'SENSITIVE_MARKER', message: 'SENSITIVE_MARKER' } }, 'ACP_RPC_FAILED'],
  ]) {
    const runner = fixture((message, respond) => { respond({ id: message.id, ...payload }); return true })
    await assert.rejects(startAcpClient(runner.subprocess, { cwd }), error => error.code === code && !error.message.includes('SENSITIVE_MARKER') && error.data === undefined)
    assert.equal(runner.stdin.writableEnded, true)
  }
})

test('rejects a frame that exceeds the byte limit before its terminator arrives', async t => {
  const runner = fixture()
  const { client } = await startAcpClient(runner.subprocess, { cwd, maxFrameBytes: 256 })
  t.after(() => client.close())
  const req = client.request('session/new', { cwd })
  const expected = assert.rejects(req, { code: 'ACP_INVALID_RESPONSE' })
  runner.stdout.write(Buffer.alloc(140, 32))
  runner.stdout.write(Buffer.alloc(140, 32))
  await expected
  await assert.rejects(client.request('session/new', { cwd }), { code: 'ACP_DISCONNECTED' })
})
