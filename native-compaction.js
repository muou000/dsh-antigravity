import { REPLAY_TOO_LARGE, TEXT_BUDGET } from './prompt-budget.js'

const SUMMARY_RESERVE = 4096 // native summary instruction and ACP tool directions
const MAX_SUMMARY_CALLS = 8

// Keep all human input admitted to the current turn, including steering and
// producer messages after it. Use surface order: a pruned node's seq is newer
// than the original node even though its position in the conversation is old.
function balancedRegions(messages, nodes, start, end, measure, protectInputs) {
  const regions = []
  const overhead = measure([])
  let units = [], groupStart = start
  const open = new Set()
  const flush = () => {
    if (units.length) regions.push(units)
    units = []
  }

  for (let i = start; i < end; i++) {
    const message = messages[i]
    if (protectInputs && ['user', 'system', 'developer'].includes(message.role)) {
      // Do not compact a range across current-turn input. An incomplete tool
      // group that reaches an input boundary stays intact as well.
      flush()
      open.clear()
      groupStart = i + 1
      continue
    }
    if (message.role === 'assistant') {
      for (const block of message.content) if (block.type === 'tool-call') open.add(block.id)
    }
    if (message.role === 'tool' && !open.delete(message.toolCallId)) {
      flush()
      groupStart = i + 1
      break
    }
    if (open.size) continue
    units.push({
      start: nodes[groupStart],
      end: nodes[i],
      bytes: measure(messages.slice(groupStart, i + 1)) - overhead,
    })
    groupStart = i + 1
  }
  flush()
  return regions
}

function oldUnits(ctx, session, measure, turnStart) {
  const messages = session.deriveMessages()
  let nodes = session.surface.nodes
  if (nodes.length !== messages.length) {
    // Empty system/developer/assistant events occupy positions but derive no
    // message. DSH's fixed heuristic assigns exactly those nodes zero tokens.
    nodes = ctx.get('tokenMeter')?.measure(session).nodes.filter(n => n.heuristicTokens > 0).map(n => n.seq)
    if (nodes?.length !== messages.length) return []
  }
  let keep = 0, replied = true
  for (const [i, message] of messages.entries()) {
    if (message.role === 'user' && message.source?.kind === 'user') {
      if (replied) keep = i
      replied = false
    }
    if (message.role === 'assistant' || message.role === 'tool') replied = true
  }
  const systemIndex = messages[0]?.role === 'system' ? 0 : -1
  const system = systemIndex === 0 ? [messages[0]] : []
  const compactStart = systemIndex === 0 ? 1 : 0

  if (turnStart == null) {
    if (measure([...system, ...messages.slice(keep)]) > TEXT_BUDGET) return []
    return balancedRegions(messages, nodes, compactStart, keep, measure, false)
  }

  // Find the current turn's surface suffix. Older compacted checkpoints can
  // have newer sequence numbers while still appearing earlier in the surface.
  let turnStartIndex = nodes.length
  while (turnStartIndex && nodes[turnStartIndex - 1] >= turnStart) turnStartIndex--
  const prefixEnd = Math.min(keep, turnStartIndex)
  const protectedInputs = [
    ...messages.slice(prefixEnd, turnStartIndex).filter((_, i) => prefixEnd + i !== systemIndex),
    ...messages.slice(turnStartIndex).filter(message => ['user', 'system', 'developer'].includes(message.role)),
  ]
  if (measure([...system, ...protectedInputs]) > TEXT_BUDGET) return []

  return [
    ...balancedRegions(messages, nodes, compactStart, prefixEnd, measure, false),
    ...balancedRegions(messages, nodes, turnStartIndex, messages.length, measure, true),
  ]
}

export function registerNativeCompaction(ctx, measure) {
  const attempted = new WeakMap()
  return ctx.on('agent/request-error', async ({ agent, turn, step, provider, purpose, failure, signal }, next) => {
    if (provider !== 'antigravity' || purpose != null || failure.code !== REPLAY_TOO_LARGE || signal.aborted) return next()
    const session = agent.session
    const config = session.requestHeader()?.config
    if (config?.provider !== provider || config.purpose != null) return next()
    const engine = ctx.get('compaction')
    if (engine?.config?.auto === false) return next()
    const key = `${turn}/${step}`
    if (attempted.get(session) === key) return next()
    attempted.set(session, key)

    const generation = session.surface.replaceGeneration
    const before = measure(session.deriveMessages())
    const target = TEXT_BUDGET - SUMMARY_RESERVE
    try {
      ctx.get('toolResultPruner')?.pruneSession(session)
      const messages = session.deriveMessages()
      const afterPrune = measure(messages)
      const pruned = session.surface.replaceGeneration > generation && afterPrune < before
      if (engine && !(pruned && afterPrune <= target) && !signal.aborted) {
        const boundary = ctx.get('agents')?.turnBoundaryOf(session)
        const regions = oldUnits(ctx, session, measure, boundary?.openTurnStartSeq)
        const system = messages[0]?.role === 'system' ? [messages[0]] : []
        const available = target - measure(system)
        // The native backend also prices its own summary and enforces paired
        // boundaries. Re-evaluate the final request after each committed span.
        let calls = 0, current = afterPrune, stalled = false
        for (const units of regions) {
          let i = 0
          while (i < units.length && calls < MAX_SUMMARY_CALLS && !signal.aborted) {
            // Cover just the excess plus room for the resulting checkpoint. A
            // whole balanced unit is the smallest range the backend can replace.
            const needed = current - target + SUMMARY_RESERVE
            let lo = i + 1, hi = i + 1, j = i + 1, size = units[i].bytes
            while (hi < units.length && size + units[hi].bytes <= available) {
              if (size < needed) j = hi + 1
              size += units[hi++].bytes
            }
            const previousGeneration = session.surface.replaceGeneration
            for (;;) {
              calls++
              try {
                await engine.compactRegion(units[i].start, units[j - 1].end, agent, signal)
                break
              } catch (error) {
                if (calls >= MAX_SUMMARY_CALLS || signal.aborted) throw error
                if (error?.code === 'PROMPT_TOO_LARGE' && j > lo) {
                  hi = j - 1
                  j = Math.max(lo, i + Math.ceil((j - i) / 2))
                } else if (/^summary is not smaller than the shadowed content/.test(error?.message) && j < hi) {
                  lo = j + 1
                  j = Math.min(hi, i + 2 * (j - i))
                } else throw error
              }
            }
            if (session.surface.replaceGeneration === previousGeneration) {
              stalled = true
              break
            }
            current = measure(session.deriveMessages())
            if (current <= target) break
            i = j
          }
          if (stalled || current <= target || calls >= MAX_SUMMARY_CALLS || signal.aborted) break
        }
      }
    } catch (error) {
      if (!signal.aborted) ctx.logger?.warn(`Antigravity replay compaction failed: ${error?.code ?? error?.name ?? 'unknown'}`)
    }
    // Only committed native replacements that reduce the actual serialized
    // history justify a new model attempt. The adapter checks the final wire.
    if (!signal.aborted && session.surface.replaceGeneration > generation && measure(session.deriveMessages()) < before) {
      return { kind: 'retry' }
    }
    return next()
  })
}
