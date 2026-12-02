import assert from 'node:assert/strict'
import test from 'node:test'
import { openToolBridge } from '../tool-bridge.js'

const tool = { name: 'lookup', description: 'Look up a record.', parameters: {
  type: 'object', properties: { key: { type: 'string' } }, additionalProperties: false,
} }
const auth = bridge => Object.fromEntries(bridge.server.headers.map(({ name, value }) => [name, value]))
function post(bridge, message, extraHeaders = {}) {
  return fetch(bridge.server.url, {
    method: 'POST', headers: { ...auth(bridge), 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(message),
  })
}
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params })

async function fixture(t, onCall = () => assert.fail('unexpected tool handoff')) {
  const bridge = await openToolBridge([tool], onCall)
  t.after(() => bridge.close())
  return bridge
}

test('advertises only the supplied declarations and negotiates MCP over loopback', async t => {
  const bridge = await fixture(t)
  const url = new URL(bridge.server.url)
  assert.equal(url.hostname, '127.0.0.1')
  assert.ok(Number(url.port) >= 49152 && Number(url.port) <= 65535)
  assert.equal(bridge.server.type, 'http')
  assert.match(bridge.server.name, /^dsh[0-9a-f]{8}$/)
  assert.equal(bridge.listed, false)
  const { result } = await (await post(bridge, rpc('initialize', { protocolVersion: '2025-03-26' }))).json()
  assert.deepEqual(result.capabilities, { tools: {} })
  assert.equal(result.protocolVersion, '2025-03-26')
  assert.equal(result.serverInfo.name, bridge.server.name)
  assert.equal((await post(bridge, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  const list = await (await post(bridge, rpc('tools/list', {}))).json()
  assert.deepEqual(list.result.tools, [{ name: tool.name, description: tool.description, inputSchema: tool.parameters }])
  assert.equal(bridge.listed, true)
  assert.deepEqual(await (await post(bridge, rpc('ping', {}, 'ping'))).json(), { id: 'ping', jsonrpc: '2.0', result: {} })
  assert.equal((await fetch(bridge.server.url, { headers: auth(bridge) })).status, 405)
})

test('isolates requests by token and refuses cross-origin access', async t => {
  const a = await fixture(t)
  const b = await fixture(t)
  assert.notEqual(a.server.name, b.server.name)
  assert.notEqual(a.server.url, b.server.url)
  assert.notDeepEqual(a.server.headers, b.server.headers)
  const list = rpc('tools/list', {})
  assert.equal((await post(b, list, auth(a))).status, 401)
  assert.equal((await post(a, list, { authorization: '' })).status, 401)
  assert.equal((await post(a, list, { Origin: 'https://other.example' })).status, 403)
  assert.equal(a.listed || b.listed, false)
})

test('only the first armed, allowlisted call with object arguments reaches DSH', { timeout: 5000 }, async t => {
  const received = []
  let signalCall
  const observed = new Promise(resolve => { signalCall = resolve })
  const bridge = await fixture(t, call => { received.push(call); signalCall() })
  const call = (name, args, id) => rpc('tools/call', { name, arguments: args }, id)
  const valid = call('lookup', { key: 'λ\n"' }, 10)
  assert.ok((await (await post(bridge, valid)).json()).error)
  bridge.arm()
  assert.ok((await (await post(bridge, call('unlisted', {}, 2))).json()).error)
  for (const args of [null, [], 'text']) assert.ok((await (await post(bridge, call('lookup', args, 3))).json()).error)
  const notification = { ...valid }
  delete notification.id
  assert.equal((await post(bridge, notification)).status, 202)
  assert.deepEqual(received, [])

  // A real MCP client waits for a result. Its request ends only when ACP closes.
  const pending = assert.rejects(post(bridge, valid))
  await observed
  const repeated = await Promise.all([post(bridge, valid), post(bridge, valid)])
  for (const response of repeated) assert.ok((await response.json()).error)
  assert.deepEqual(received, [{ name: 'lookup', arguments: JSON.stringify(valid.params.arguments) }])
  await bridge.close()
  await pending
  await bridge.close()
})

test('rejects oversized requests while subsequent discovery still works', async t => {
  const bridge = await fixture(t)
  const tooLarge = rpc('tools/call', { name: 'lookup', arguments: { key: 'x'.repeat(4 * 1024 * 1024) } })
  assert.equal((await post(bridge, tooLarge)).status, 413)
  assert.ok((await (await post(bridge, rpc('tools/list'))).json()).result.tools)
})
