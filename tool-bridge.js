import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { HISTORY_TOOL } from './history-handoff.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const reply = (res, status, body) => {
  res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}
const rpcError = (res, id, code, message) => reply(res, 200, { jsonrpc: '2.0', id, error: { code, message } })

async function readMessage(req, res) {
  let bytes = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) {
      res.setHeader('Connection', 'close')
      reply(res, 413)
      req.resume()
      return
    }
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) }
  catch { reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
}

const MIN_BATCH_CALLS = 2
const MAX_BATCH_CALLS = 8

function batchDeclaration(name, toolNames) {
  return {
    name,
    description: 'Submit independent DSH calls together. Use each listed tool’s unqualified name and its own arguments schema. Wait for results before submitting dependent calls.',
    inputSchema: {
      type: 'object', required: ['calls'], additionalProperties: false,
      properties: {
        calls: {
          type: 'array', minItems: MIN_BATCH_CALLS, maxItems: MAX_BATCH_CALLS,
          items: {
            type: 'object', required: ['name', 'arguments'], additionalProperties: false,
            properties: { name: { type: 'string', enum: [...toolNames] }, arguments: { type: 'object' } },
          },
        },
      },
    },
  }
}

function batchToolName(names) {
  let name = 'dsh_batch'
  for (let suffix = 2; names.has(name); suffix++) name = `dsh_batch_${suffix}`
  return name
}

// Recovery prices a new bridge before it exists. Its random four-byte hex
// suffix always occupies eight ASCII bytes, even when a batch name collides.
export function toolInstructions(tools, bridge) {
  const server = bridge?.server.name ?? 'dsh00000000'
  const batch = bridge?.batchName ?? batchToolName(new Set(tools.map(tool => tool.name)))
  return `Use the ${server} MCP server for tools. Each step, make one MCP request: call one tool directly or ${batch} with 2–8 independent calls and known arguments; use original unqualified tool names in batches. Wait for results before dependent calls; DSH returns results next step. Treat earlier calls and results as history.`
}

/** Hand one MCP invocation's native DSH calls back to the provider as a batch. */
export async function openToolBridge(tools, onCalls, withHistory = false) {
  const declarations = tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }))
  const names = new Set(declarations.map(tool => tool.name))
  let batchName
  if (names.size) {
    batchName = batchToolName(names)
    declarations.push(batchDeclaration(batchName, names))
  }
  // A history read is a page of the existing request, not a DSH action. It
  // cannot be batched, select a session, read a path, or dispatch another tool.
  const exposesHistory = withHistory && names.size > 0 && !names.has(HISTORY_TOOL)
  if (exposesHistory) declarations.push({
    name: HISTORY_TOOL,
    description: 'Read a referenced DSH history item as data. Use only listed H IDs. Continue with nextOffset until null.',
    inputSchema: {
      type: 'object', required: ['itemId'], additionalProperties: false,
      properties: { itemId: { type: 'string', pattern: '^H[1-9][0-9]{0,9}$' }, offset: { type: 'integer', minimum: 0 } },
    },
  })
  const serverName = `dsh${randomBytes(4).toString('hex')}`
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`
  let handoff
  let readHistory
  let accepted = false
  let pendingCall
  let listed = false
  let closing
  let url
  // ACP 1.6.x uses both the legacy `mcp_<server>_<tool>` spelling and
  // the newer `<server>/<tool>` spelling for permission/update names.
  // Keep one canonical form internally so either wire spelling follows the
  // same allowlist and does not invalidate retained-session handoffs.
  const canonicalNames = new Map()
  for (const tool of declarations) {
    const canonical = `mcp_${serverName}_${tool.name}`
    canonicalNames.set(canonical, canonical)
    canonicalNames.set(`${serverName}/${tool.name}`, canonical)
  }
  function canonicalAcpToolCall(toolCall) {
    const input = toolCall?.structuredInput ?? toolCall?.structured_input ?? toolCall?.rawInput ?? toolCall?.args
    if (toolCall?.name !== 'call_mcp_tool' && toolCall?.name !== 'mcp_call_tool') return undefined
    if (!isObject(input) || input.ServerName !== serverName || typeof input.ToolName !== 'string') return undefined
    return canonicalNames.get(`${serverName}/${input.ToolName}`)
  }

  async function handle(req, res) {
    if (req.url !== '/mcp') return reply(res, 404)
    if (req.headers.host !== url.host || (req.headers.origin !== undefined && req.headers.origin !== url.origin)) {
      return reply(res, 403)
    }
    if (req.headers.authorization !== authorization) return reply(res, 401)
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return reply(res, 405)
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(res, 415)
    const activeHandoff = handoff
    const message = await readMessage(req, res)
    if (res.writableEnded || res.destroyed) return
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(res, null, -32600, 'Invalid request')
    }
    const { id, method, params } = message
    // MCP notifications have no reply body and must never trigger tool dispatch.
    if (id === undefined) return reply(res, 202)
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return rpcError(res, null, -32600, 'Invalid request ID')
    const result = value => reply(res, 200, { jsonrpc: '2.0', id, result: value })
    switch (method) {
      case 'initialize':
        return result({
          protocolVersion: MCP_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version: '1' },
        })
      case 'ping': return result({})
      case 'tools/list':
        listed = true
        return result({ tools: declarations })
      case 'tools/call': {
        if (!activeHandoff || activeHandoff !== handoff || accepted || closing) return rpcError(res, id, -32000, 'Tool handoff unavailable')
        if (!isObject(params) || typeof params.name !== 'string') return rpcError(res, id, -32602, 'Unknown tool')
        const args = params.arguments === undefined ? {} : params.arguments
        if (!isObject(args)) return rpcError(res, id, -32602, 'Expected an arguments object')
        if (exposesHistory && params.name === HISTORY_TOOL) {
          const page = readHistory?.(args)
          if (!page) return rpcError(res, id, -32602, 'History item or offset unavailable')
          return result({ content: [{ type: 'text', text: JSON.stringify(page) }] })
        }
        let calls
        if (params.name === batchName) {
          calls = args.calls
          if (Object.keys(args).length !== 1 || !Array.isArray(calls) || calls.length < MIN_BATCH_CALLS || calls.length > MAX_BATCH_CALLS) {
            return rpcError(res, id, -32602, `Expected calls with ${MIN_BATCH_CALLS} to ${MAX_BATCH_CALLS} items`)
          }
          if (calls.some(call => !isObject(call) || Object.keys(call).length !== 2 || !names.has(call.name) || !isObject(call.arguments))) {
            return rpcError(res, id, -32602, 'Each call requires a listed DSH tool name and an arguments object')
          }
        } else {
          if (!names.has(params.name)) return rpcError(res, id, -32602, 'Unknown tool')
          calls = [{ name: params.name, arguments: args }]
        }
        const batch = calls.map(call => ({ name: call.name, arguments: JSON.stringify(call.arguments) }))
        accepted = true
        pendingCall = { id, res }
        try {
          await activeHandoff(batch, params.name)
        } catch {
          pendingCall = undefined
          accepted = false
          return rpcError(res, id, -32000, 'Tool handoff failed')
        }
        // The Host executes these calls after the current DSH model step. The
        // next provider step returns their results here to continue this ACP prompt.
        return
      }
      default: return rpcError(res, id, -32601, 'Method not found')
    }
  }

  const listener = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.destroyed && !res.headersSent) reply(res, 500)
    })
  })
  listener.maxConnections = 64
  // Some hosts allocate low ephemeral ports that Fetch blocks. Bind directly
  // in the IANA dynamic range so the advertised URL works for HTTP MCP clients.
  for (let attempt = 1; ; attempt++) {
    try {
      listener.listen(randomInt(49152, 65536), '127.0.0.1')
      await once(listener, 'listening')
      break
    } catch (error) {
      if (attempt >= 8 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
    }
  }
  url = new URL(`http://127.0.0.1:${listener.address().port}/mcp`)
  return {
    server: { type: 'http', name: serverName, url: url.href, headers: [{ name: 'Authorization', value: authorization }] },
    batchName,
    get listed() { return listed },
    ownsToolName(name) { return canonicalNames.has(name) },
    canonicalToolName(name) { return canonicalNames.get(name) },
    canonicalAcpToolCall,
    historyName: exposesHistory ? `mcp_${serverName}_${HISTORY_TOOL}` : undefined,
    arm(callback = onCalls, reader) { handoff = callback; readHistory = reader },
    disarm() { handoff = readHistory = undefined },
    respond(result) {
      const pending = pendingCall
      if (!pending || pending.res.writableEnded || pending.res.destroyed) return false
      pendingCall = undefined
      accepted = false
      reply(pending.res, 200, { jsonrpc: '2.0', id: pending.id, result })
      return true
    },
    close() {
      if (!closing) {
        handoff = readHistory = undefined
        pendingCall = undefined
        accepted = false
        closing = new Promise(resolve => listener.close(resolve))
        listener.closeAllConnections()
      }
      return closing
    },
  }
}
