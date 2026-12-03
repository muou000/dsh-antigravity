// Live, opt-in benchmark. Each invocation submits two billable Gemini requests.
// Run once per arm: node scripts/benchmark-reuse.mjs --live cold|reuse
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { BlockAssembler, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { apply } from '../index.js'

const [flag, arm] = process.argv.slice(2)
if (flag !== '--live' || !['cold', 'reuse', 'diagnose'].includes(arm) || process.argv.length !== 4) {
  console.error('Usage: node scripts/benchmark-reuse.mjs --live cold|reuse|diagnose (two billable requests, one for diagnose)')
  process.exit(2)
}

const provider = 'antigravity'
const model = 'gemini-4-hydrogen'
const effort = 'low'
const tools = [{ name: 'benchmark_ping', description: 'Returns the fixed word pong.', parameters: { type: 'object', properties: {}, additionalProperties: false } }]
const marker = `iris-${randomBytes(8).toString('hex')}`
const sessionId = `session-${randomUUID()}`
const systemText = [
  'This is a synthetic conversation-memory check. Follow the explicit reply format. Answer directly, using conversation memory only.',
  'The following sample catalog is irrelevant to the questions.',
  ...Array.from({ length: 64 }, (_, i) => `Catalog entry ${i + 1}: sample blue paper label for drawer ${i + 101}.`),
].join('\n')
const text = value => [{ type: 'text', text: value }]
const userMessage = value => createUserMessage({ source: { kind: 'user' }, content: text(value) })
const history = [
  createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: text(systemText) }),
  userMessage(`Remember this marker for my next question: ${marker}. Reply with exactly READY. Do not call any tools.`),
]
const children = new Map()
const prompts = []
const generationProcs = new Set()
let processes = 0
let newSessions = 0
let currentTurn

// Minimal DSH subprocess interface backed by actual agy pipes. Observe outgoing RPCs
// in memory to measure JSON byte sizes; never record prompts, credentials or stderr.
const subprocess = {
  resolveExecutable: async name => name,
  spawn({ argv, cwd, signal, stdio }) {
    const child = spawn(argv[0], argv.slice(1), { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal })
    const processNumber = ++processes
    // Record protocol metadata only for opt-in diagnostics, with special handling
    // for exact echo comparison to our synthetic text. Never print content.
    let diagnosticPrompt, diagnosticRpc
    if (arm === 'diagnose' && argv.includes('acp')) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
        let rpc
        try { rpc = JSON.parse(line) } catch { return }
        const config = rpc.result?.configOptions ?? rpc.params?.update?.configOptions
        if (config) console.log(JSON.stringify({ configAt: diagnosticPrompt ? 'prompt' : 'setup', processNumber,
          selections: config.filter(o => ['model', 'thought_level', 'mode'].includes(o.id)).map(({ id, currentValue }) => ({ id, currentValue })),
        }))
        if (!diagnosticPrompt || arm !== 'diagnose') return
        if (rpc.id === diagnosticRpc && rpc.result?.stopReason) console.log(JSON.stringify({ stopReason: rpc.result.stopReason }))
        const u = rpc.params?.update
        if (!u) return
        const kind = u.sessionUpdate
        const event = { kind, keys: Object.keys(u), contentType: u.content?.type }
        if (kind === 'config_option_update') event.selections = (u.configOptions ?? []).map(o => ({ id: o.id, knownValue: [model, effort].includes(o.currentValue) ? o.currentValue : 'other' }))
        if (kind === 'user_message_chunk') {
          const value = u.content?.text ?? ''
          const parts = diagnosticPrompt.map(block => block.text ?? '')
          event.echo = { bytes: Buffer.byteLength(value), index: parts.indexOf(value), joined: ['', ' ', '\n', '\n\n'].map(joiner => value === parts.join(joiner)) }
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') event.status = u.status
        console.log(JSON.stringify(event))
      })
    }
    const done = new Promise(resolve => {
      child.once('error', () => resolve({ exitCode: 1 }))
      child.once('close', code => resolve({ exitCode: code ?? 1 }))
    })
    children.set(child, done)
    void done.then(() => children.delete(child))
    const captured = {}
    for (const name of ['stdout', 'stderr']) {
      if (typeof stdio[name] !== 'object') continue
      let data = Buffer.alloc(0)
      child[name].on('data', chunk => { data = Buffer.concat([data, chunk]).subarray(0, stdio[name].maxBytes) })
      captured[name] = { readFrom: async () => ({ text: data.toString('utf8') }) }
    }
    child.stdin.on('error', () => {})
    if (stdio.stdin === 'ignore') child.stdin.end()
    return {
      stdin: {
        write(line) {
          const rpc = JSON.parse(line)
          if (rpc.method === 'session/new') newSessions++
          if (rpc.method === 'session/prompt') {
            if (!currentTurn || prompts.length >= 2) throw new Error('Exceeded benchmark prompt budget')
            diagnosticPrompt = rpc.params.prompt
            diagnosticRpc = rpc.id
            const payload = JSON.stringify(rpc.params.prompt)
            prompts.push({ session: rpc.params.sessionId, bytes: Buffer.byteLength(payload), rpcBytes: Buffer.byteLength(line), includesMarker: payload.includes(marker) })
            generationProcs.add(processNumber)
          }
          return child.stdin.write(line)
        },
        end: () => child.stdin.end(),
      },
      stdout: child.stdout, stderr: child.stderr, collected: captured, done,
      terminate: () => child.kill(), waitForExit: () => done,
    }
  },
}

const originalCwd = process.cwd()
const cwd = await mkdtemp(join(tmpdir(), 'dsh-agy-benchmark-'))
process.chdir(cwd)
let dispose
try {
  let adapter
  dispose = apply({
    subprocess, attachments: {}, sessions: { get: id => ({ id, header: { id, cwd } }) },
    llm: { registerAdapter(_routes, value) { adapter = value; return () => {} } },
    fiber: { entry: { options: { id: 'llm-antigravity' } } }, plugin() {},
  }, {})
  const deadline = AbortSignal.timeout(140_000)
  const results = []
  // Prime adapter catalog/effort resolution for both arms. Discovery never sends a prompt.
  await adapter.prepareCall(provider, model, deadline)
  const turnCount = arm === 'diagnose' ? 1 : 2
  for (currentTurn = 1; currentTurn <= turnCount; currentTurn++) {
    if (currentTurn === 2) history.push(userMessage('What was my marker? Reply with only the exact marker. Do not call any tools.'))
    const options = {
      provider, model, reasoningEffort: effort, messages: structuredClone(history), tools,
      sessionId: arm === 'cold' && currentTurn === 2 ? `session-${randomUUID()}` : sessionId,
      signal: AbortSignal.any([deadline, AbortSignal.timeout(65_000)]),
    }
    const priorSessions = newSessions
    const started = performance.now()
    const assembler = new BlockAssembler()
    const prepared = await adapter.prepareCall(provider, model, options.signal)
    let ttftMs, visibleTtftMs
    for await (const chunk of prepared.stream(options)) {
      assembler.push(chunk)
      if (chunk.text && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')) ttftMs ??= Math.round(performance.now() - started)
      if (chunk.text && chunk.type === 'text-delta') visibleTtftMs ??= Math.round(performance.now() - started)
    }
    if (assembler.finish.kind !== 'stop') throw new Error(`Turn ${currentTurn} finished with ${assembler.finish.kind}`)
    const assistant = assembler.message({ provider, model, ...(assembler.replayState && { replayState: assembler.replayState }) })
    history.push(assistant)
    const visible = assistant.content.filter(block => block.type === 'text').map(block => block.text).join('').trim()
    const prompt = prompts[currentTurn - 1]
    if (!prompt) throw new Error(`Turn ${currentTurn} did not send session/prompt`)
    const result = {
      turn: currentTurn, expectedReply: visible === (currentTurn === 1 ? 'READY' : marker),
      newSessions: newSessions - priorSessions, promptBytes: prompt.bytes, promptRpcBytes: prompt.rpcBytes,
      wireIncludesMarker: prompt.includesMarker, hasReuseReceipt: !!assistant.source.replayState?.response?.antigravityTurn,
      ttftMs, visibleTtftMs, usage: assembler.usage ?? null,
      toolCalls: assistant.content.filter(block => block.type === 'tool-call').length,
    }
    results.push(result)
    console.log(JSON.stringify({ arm, ...result }))
  }
  const distinctPromptSessions = new Set(prompts.map(p => p.session)).size
  console.log(JSON.stringify({ arm, model, effort, catalogIncludedProcesses: processes, generationProcesses: generationProcs.size,
    distinctPromptSessions, systemUtf8Bytes: Buffer.byteLength(systemText) }))
  if (results.some(result => !result.expectedReply || result.toolCalls)) process.exitCode = 1
  if (arm === 'reuse' && (distinctPromptSessions !== 1 || generationProcs.size !== 1 || results[1].wireIncludesMarker || !results[0].hasReuseReceipt)) {
    console.error('Follow-up did not use the indicated ACP generation with a delta-only prompt')
    process.exitCode = 1
  }
} finally {
  try { await dispose?.() } finally {
    const remaining = [...children.entries()]
    for (const [child] of remaining) child.kill()
    await Promise.all(remaining.map(([, done]) => done))
    process.chdir(originalCwd)
    // This exact path was created by mkdtemp above for this run only.
    await rm(cwd, { recursive: true, force: true })
  }
}
