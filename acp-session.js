import { planHandoff, sessionInstructions } from './history-handoff.js'
import { openToolBridge } from './tool-bridge.js'

// Since agy 1.5.26 client MCP tools are lazy unless the session names the
// server explicitly. Older and unrecognized agents keep the standard setup.
function canPreload(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')
  if (!match) return false
  const [, major, minor, patch] = match.map(Number)
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 26)))
}

// Session setup may negotiate extensions, but never submits a model prompt.
// A resumed session already owns its instructions and history. Only a fresh
// conversation gets a new projection; the caller checkpoints the originals.
export async function startChatSession({ resource, initialized, options, cwd, resumeId, withTools, image, measure }) {
  const capabilities = initialized.agentCapabilities?.sessionCapabilities ?? initialized.agent_capabilities?.session_capabilities
  resource.canResume = Boolean(capabilities?.resume)
  resource.closeSupported = Boolean(capabilities?.close)
  if (resumeId && !resource.canResume) throw new Error('Antigravity ACP does not advertise session/resume')
  const fresh = !resumeId && !image
  const instructions = fresh && sessionInstructions(options, initialized)
  const eager = withTools && canPreload(initialized.agentInfo?.version)
  async function start(extensions) {
    const system = extensions && instructions
    const skip = system?.skip ?? 0
    let prepared = system ? { ...options, system: undefined, messages: options.messages?.slice(skip) ?? [] } : options
    if (fresh && withTools) {
      const plan = planHandoff(prepared, messages => measure({ ...prepared, messages }), skip)
      resource.historyRefs = plan?.refs
      if (plan) prepared = { ...prepared, messages: plan.messages }
    }
    if (withTools) resource.bridge = await openToolBridge(options.tools, undefined, Boolean(resource.historyRefs))
    const server = resource.bridge?.server
    const antigravity = {
      ...(system && { systemPrompt: { append: system.append } }),
      ...(extensions && eager && { eagerMcpServers: [server.name] }),
    }
    const created = await resource.client.request(resumeId ? 'session/resume' : 'session/new', {
      ...(resumeId && { sessionId: resumeId }), cwd, mcpServers: server ? [server] : [],
      ...(Object.keys(antigravity).length && { _meta: { antigravity } }),
    })
    return { created, prepared }
  }
  try {
    return await start(true)
  } catch (error) {
    // Never retry an ambiguous transport failure, or a submitted prompt.
    if (!(instructions || eager) || error?.rpcCode !== -32602 || resource.controller.signal.aborted) throw error
    await resource.bridge?.close()
    return start(false)
  }
}
