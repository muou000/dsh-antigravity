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

async function fixture(t, onCalls = () => assert.fail('unexpected tool handoff'), tools = [tool]) {
  const bridge = await openToolBridge(tools, onCalls)
  t.after(() => bridge.close())
  return bridge
}

test('advertises the supplied tool and a bounded batch wrapper over loopback', async t => {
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
  assert.equal(bridge.batchName, 'dsh_batch')
  assert.deepEqual(list.result.tools.map(item => item.name).sort(), [bridge.batchName, tool.name].sort())
  assert.deepEqual(list.result.tools.find(item => item.name === tool.name), {
    name: tool.name, description: tool.description, inputSchema: tool.parameters,
  })
  const schema = list.result.tools.find(item => item.name === bridge.batchName).inputSchema
  assert.equal(schema.properties.calls.type, 'array')
  assert.equal(schema.properties.calls.minItems, 2)
  assert.equal(schema.properties.calls.maxItems, 8)
  assert.equal(bridge.listed, true)
  assert.deepEqual(await (await post(bridge, rpc('ping', {}, 'ping'))).json(), { id: 'ping', jsonrpc: '2.0', result: {} })
  assert.equal((await fetch(bridge.server.url, { headers: auth(bridge) })).status, 405)
})

test('history is a read-only, non-batchable page available only while armed', async t => {
  const bridge = await openToolBridge([tool], undefined, true)
  t.after(() => bridge.close())
  const history = 'dsh_history_read'
  const list = (await (await post(bridge, rpc('tools/list', {}))).json()).result.tools
  assert.ok(list.some(t => t.name === history))
  assert.deepEqual(list.find(t => t.name === bridge.batchName).inputSchema.properties.calls.items.properties.name.enum, [tool.name])
  const request = (name, args) => post(bridge, rpc('tools/call', { name, arguments: args })).then(r => r.json())
  const item = { itemId: 'H3' }
  assert.ok((await request(history, item)).error)
  bridge.arm(() => assert.fail('history must not dispatch DSH calls'), args => args.itemId === 'H3' ? { text: 'page' } : undefined)
  assert.ok((await request(history, { itemId: 'H99' })).error)
  assert.ok((await request(bridge.batchName, { calls: Array(2).fill({ name: history, arguments: item }) })).error)
  const page = await request(history, item)
  assert.deepEqual(JSON.parse(page.result.content[0].text), { text: 'page' })
  bridge.disarm()
  assert.ok((await request(history, item)).error)
  const other = await fixture(t)
  other.arm()
  assert.ok((await (await post(other, rpc('tools/call', { name: history, arguments: item }))).json()).error)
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

test('accepts both ACP qualified tool-name spellings without widening the allowlist', async t => {
  const bridge = await fixture(t)
  const canonical = `mcp_${bridge.server.name}_${tool.name}`
  assert.equal(bridge.ownsToolName(canonical), true)
  assert.equal(bridge.ownsToolName(`${bridge.server.name}/${tool.name}`), true)
  assert.equal(bridge.canonicalToolName(canonical), canonical)
  assert.equal(bridge.canonicalToolName(`${bridge.server.name}/${tool.name}`), canonical)
  assert.equal(bridge.ownsToolName(`${bridge.server.name}/missing`), false)
  assert.equal(bridge.canonicalToolName(`${bridge.server.name}/missing`), undefined)
  assert.equal(bridge.canonicalAcpToolCall({ name: 'call_mcp_tool', args: { ServerName: bridge.server.name, ToolName: tool.name } }), canonical)
  assert.equal(bridge.canonicalAcpToolCall({ name: 'call_mcp_tool', rawInput: { ServerName: bridge.server.name, ToolName: bridge.batchName } }), `mcp_${bridge.server.name}_${bridge.batchName}`)
  assert.equal(bridge.canonicalAcpToolCall({ name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: tool.name } }), undefined)
  assert.equal(bridge.canonicalAcpToolCall({ name: 'call_mcp_tool', args: { ServerName: bridge.server.name, ToolName: 'shell' } }), undefined)
  assert.equal(bridge.canonicalAcpToolCall({ name: 'shell', args: { ServerName: bridge.server.name, ToolName: tool.name } }), undefined)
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
  assert.deepEqual(received, [[{ name: 'lookup', arguments: JSON.stringify(valid.params.arguments) }]])
  await bridge.close()
  await pending
  await bridge.close()
})

test('rejects invalid batches atomically, then accepts eight calls including repeats and a real dsh_batch', { timeout: 8000 }, async t => {
  const handoffs = []
  const observed = Promise.withResolvers()
  const collidingTool = { ...tool, name: 'dsh_batch' }
  const bridge = await fixture(t, calls => { handoffs.push(calls); observed.resolve() }, [tool, collidingTool])
  assert.notEqual(bridge.batchName, collidingTool.name)
  const { result } = await (await post(bridge, rpc('tools/list', {}))).json()
  assert.deepEqual(result.tools.map(t => t.name).sort(), [tool.name, collidingTool.name, bridge.batchName].sort())
  bridge.arm()
  const batch = calls => rpc('tools/call', { name: bridge.batchName, arguments: { calls } })
  const a = { name: tool.name, arguments: { key: 'first' } }
  for (const malformed of [undefined, 'invalid', [], [a], Array(9).fill(a),
    [a, null], [a, { name: tool.name, arguments: [] }], [a, { name: 'unlisted', arguments: {} }],
    [a, { name: bridge.batchName, arguments: { calls: [a, a] } }],
  ]) {
    const response = await (await post(bridge, batch(malformed))).json()
    assert.ok(response.error, `expected rejection for ${JSON.stringify(malformed)}`)
  }
  assert.deepEqual(handoffs, [])

  const calls = Array.from({ length: 8 }, (_, index) => ({
    name: index === 0 ? collidingTool.name : tool.name, arguments: { key: `item ${index}` },
  }))
  const pending = assert.rejects(post(bridge, batch(calls)))
  await observed.promise
  assert.deepEqual(handoffs, [calls.map(({ name, arguments: args }) => ({ name, arguments: JSON.stringify(args) }))])
  assert.ok((await (await post(bridge, batch(calls))).json()).error)
  await bridge.close()
  await pending
})

test('rejects oversized requests while subsequent discovery still works', async t => {
  const bridge = await fixture(t)
  const tooLarge = rpc('tools/call', { name: 'lookup', arguments: { key: 'x'.repeat(4 * 1024 * 1024) } })
  assert.equal((await post(bridge, tooLarge)).status, 413)
  assert.ok((await (await post(bridge, rpc('tools/list'))).json()).result.tools)
})
