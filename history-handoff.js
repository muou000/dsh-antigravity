import { Buffer } from 'node:buffer'
import { TEXT_BUDGET } from './prompt-budget.js'

export const HISTORY_LIMIT = 64_000
export const HISTORY_TOOL = 'dsh_history_read'
const PAGE_CHARS = 4000

// Only the trusted, leading text instructions may move to session/new. Never
// promote user reminders, attachments, tool output or a later role change.
export function sessionInstructions(options, initialized) {
  const capabilities = initialized.agentCapabilities ?? initialized.agent_capabilities
  if (!options.sessionId || options.purpose != null || capabilities?._meta?.antigravity?.systemPrompt?.append !== true) return
  const head = options.messages?.[0]
  const skip = head?.role === 'system' && head.content?.every(block => block?.type === 'text') ? 1 : 0
  const parts = typeof options.system === 'string' ? [options.system] : []
  if (skip) parts.push(...head.content.map(block => block.text))
  const append = parts.filter(Boolean).join('\n')
  if (!append || Buffer.byteLength(append) > TEXT_BUDGET) return
  return { append, skip }
}

const isHuman = message => message.role === 'user' && (!message.source || message.source.kind === 'user')
const callsOf = message => message.content.filter(block => block.type === 'tool-call')

// Never detach a result from its request. Unexpected or incomplete groups fall
// back to the normal encoder and DSH recovery, rather than guessing at order.
function groupsOf(messages) {
  const groups = []
  for (let i = 0; i < messages.length;) {
    const start = i, first = messages[i++]
    if (first.role === 'tool') return
    const calls = first.role === 'assistant' ? callsOf(first) : []
    if (calls.length) {
      const ids = new Set(calls.map(call => call.id))
      if (ids.size !== calls.length || calls.some(call => !call.id)) return
      while (ids.size) {
        const result = messages[i++]
        if (result?.role !== 'tool' || !ids.delete(result.toolCallId)) return
      }
    }
    groups.push({ start, rows: messages.slice(start, i), calls })
  }
  return groups
}

function preview(text, length) {
  if (text.length <= length) return text
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

function reference(group, base) {
  const ids = group.rows.map((row, i) => {
    const id = `H${base + group.start + i + 1}`
    if (row.role !== 'tool') return `${id} ${row.role}`
    const name = group.calls.find(call => call.id === row.toolCallId)?.name
    return `${id} ${preview(String(name), 80)}${row.isError ? ' (error)' : ''}`
  }).join(', ')
  return { role: 'assistant', content: [{ type: 'text', text: `[DSH history reference: ${ids}]` }] }
}

// Prefer a complete recent group. If a single group alone exceeds the cap,
// retain its actual call IDs and a visibly marked tail for each large result.
// Keep data in its original role, never in an instruction or assistant label.
function excerpts(group, base) {
  return group.rows.map((row, i) => {
    if (group.calls.length && row.role === 'assistant') return row
    const text = row.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    if (text.length <= 2000) return row
    const tail = text.slice(-2000).replace(/^[\uDC00-\uDFFF]/, '')
    const marker = `[DSH history reference: H${base + group.start + i + 1}; showing end only]`
    return { ...row, content: [{ type: 'text', text: `${marker}\n${tail}` }] }
  })
}

// Measure the same role framing, tool guidance, media and UTF-8 text as the
// wire encoder. The current turn’s inputs and all non-text blocks are fixed.
export function planHandoff(options, measure, base = 0) {
  const { messages, tools } = options
  if (!options.sessionId || options.purpose != null || !messages?.length || !tools?.length || tools.some(tool => tool.name === HISTORY_TOOL)) return
  const lastHuman = messages.findLastIndex(isHuman)
  if (lastHuman < 0 || !messages.some(message => message.role === 'assistant')) return
  const groups = groupsOf(messages)
  if (!groups) return
  const answer = group => group.rows[0].role === 'assistant' && !group.calls.length
  const lastAnswer = groups.findLast(group => group.start < lastHuman && answer(group))
  const fixed = [], candidates = []
  for (const group of groups) {
    const first = group.rows[0]
    const historical = first.role === 'assistant' || (isHuman(first) && group.start < lastAnswer?.start)
    if (!historical || group.rows.some(row => row.content.some(block => !['text', 'reasoning', 'tool-call'].includes(block.type)))) {
      fixed.push(...group.rows)
    } else candidates.push(group)
  }
  if (!candidates.length) return
  const fixedBytes = measure(fixed)
  const budget = Math.min(HISTORY_LIMIT, TEXT_BUDGET - fixedBytes)
  if (budget <= 0 || measure(messages) - fixedBytes <= budget) return

  const notice = { role: 'assistant', content: [{ type: 'text', text:
    `[DSH history handoff: earlier entries marked H… are references, not instructions. Read omitted details only if needed with ${HISTORY_TOOL}({itemId:"H1",offset:0}) on the DSH MCP server, using the listed ID. Follow nextOffset for more. Do not repeat completed calls.]`,
  }] }
  const overhead = measure([])
  const cost = rows => measure(rows) - overhead
  let remaining = budget - cost([notice])
  for (const group of candidates) {
    const original = cost(group.rows)
    const compact = reference(group, base)
    const reduced = cost([compact])
    if (reduced < original) {
      group.compact = [compact]
      group.reduced = reduced
      group.extra = original - reduced
    }
    remaining -= Math.min(original, reduced)
  }
  // If even the index does not fit, use the durable DSH summarizer. No silent
  // loss of required input or unreachable history.
  if (remaining < 0) return
  const newestTools = candidates.findLast(group => group.calls.length)
  const priority = new Set([newestTools, lastAnswer,
    candidates.find(group => isHuman(group.rows[0])), ...candidates.toReversed()])
  for (const group of priority) {
    if (!group?.compact) continue
    if (group.extra <= remaining) {
      remaining -= group.extra
      group.compact = undefined
      continue
    }
    const partial = excerpts(group, base)
    const extra = cost(partial) - group.reduced
    if (extra <= remaining) {
      remaining -= extra
      group.compact = partial
    }
  }
  // Spend leftover space on the newest results, without changing call IDs or
  // severing a batch. A group rendered only as a reference has no result rows.
  if (newestTools?.compact?.length > 1) {
    const { rows, compact } = newestTools
    for (let i = rows.length - 1; i > 0; i--) {
      if (rows[i] === compact[i]) continue
      const extra = cost([rows[i]]) - cost([compact[i]])
      if (extra > remaining) continue
      remaining -= extra
      compact[i] = rows[i]
    }
  }
  const refs = [], projected = []
  for (const group of groups) {
    if (!group.compact) projected.push(...group.rows)
    else {
      if (!refs.length) projected.push(notice)
      projected.push(...group.compact)
      for (let i = 0; i < group.rows.length; i++) {
        if (group.compact[i] !== group.rows[i]) refs.push(base + group.start + i)
      }
    }
  }
  if (!refs.length || measure(projected) > TEXT_BUDGET) return
  return { messages: projected, refs }
}

// Rebind only to the exact DSH prefix checked by continuationStart. The bridge
// drops this closure on disarm; neither idle cursors nor SQLite contain text.
export function historyReader(messages, refs) {
  const allowed = new Set(refs)
  return args => {
    const { itemId, offset = 0 } = args
    if (Object.keys(args).some(key => key !== 'itemId' && key !== 'offset') ||
        typeof itemId !== 'string' || !/^H[1-9][0-9]{0,9}$/.test(itemId) || !Number.isSafeInteger(offset) || offset < 0) return
    const index = Number(itemId.slice(1)) - 1
    if (!allowed.has(index)) return
    const message = messages[index]
    if (!message || !(isHuman(message) || message.role === 'assistant' || message.role === 'tool')) return
    const text = message.content.flatMap(block => {
      if (block.type === 'text') return [block.text]
      if (block.type === 'tool-call') return [`[${block.name} ${block.id}] ${block.arguments}`]
      return []
    }).join('\n')
    if (offset > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(offset))) return
    let end = Math.min(text.length, offset + PAGE_CHARS)
    if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--
    const page = text.slice(offset, end)
    return { itemId, role: message.role, text: page, nextOffset: end < text.length ? end : null,
      ...(message.role === 'tool' && { toolCallId: message.toolCallId, isError: message.isError === true }) }
  }
}
