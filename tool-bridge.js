import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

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

/** Advertise this DSH request's schemas to ACP and hand its first call back to the provider. */
export async function openToolBridge(tools, onCall) {
  const declarations = tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }))
  const names = new Set(declarations.map(tool => tool.name))
  const serverName = `dsh${randomBytes(4).toString('hex')}`
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`
  let armed = false
  let accepted = false
  let listed = false
  let closing
  let url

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
        if (!armed || accepted || closing) return rpcError(res, id, -32000, 'Tool handoff unavailable')
        if (!isObject(params) || !names.has(params.name)) return rpcError(res, id, -32602, 'Unknown tool')
        const args = params.arguments === undefined ? {} : params.arguments
        if (!isObject(args)) return rpcError(res, id, -32602, 'Expected an arguments object')
        const call = { name: params.name, arguments: JSON.stringify(args) }
        accepted = true
        await onCall(call)
        // DSH will run the tool and supply the result on the next model step.
        // Leave this request pending until the provider closes the transport.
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
    get listed() { return listed },
    arm() { armed = true },
    close() {
      if (!closing) {
        closing = new Promise(resolve => listener.close(resolve))
        listener.closeAllConnections()
      }
      return closing
    },
  }
}
