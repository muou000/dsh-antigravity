import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm/assistant-stream'
import { z } from 'zod'

const count = z.int().nonnegative()
const isCount = value => Number.isSafeInteger(value) && value >= 0
const buckets = z.strictObject({ reported: count, detailed: count, hits: count, prompt: count })
const empty = () => ({ reported: 0, detailed: 0, hits: 0, prompt: 0 })
const snapshot = z.strictObject({ used: count, size: z.int().positive(), turn: count, step: count })
const viewSchema = buckets.extend({
  attempts: count, model: z.string().nullable(), capacity: z.int().positive().nullable(),
  pressureAnchor: count.nullable(), snapshot: snapshot.nullable(),
})
const stateSchema = z.strictObject({
  view: viewSchema,
  last: buckets.extend({ turn: count, step: count }).nullable(),
})

function billingSample(usage) {
  if (!isCount(usage?.inputTokens) || !isCount(usage?.outputTokens)) return empty()
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens } = usage
  const sample = { ...empty(), reported: 1 }
  if (!isCount(cacheReadTokens) || !isCount(cacheWriteTokens)) return sample
  const prompt = inputTokens + cacheReadTokens + cacheWriteTokens
  if (!isCount(prompt) || (totalTokens !== undefined && totalTokens !== prompt + outputTokens)) return sample
  return { ...sample, detailed: 1, hits: cacheReadTokens, prompt }
}

function acpSnapshot(data) {
  const finish = lastAssistantStreamChunk(data.stream ?? [], 'finish')
  const raw = finish?.replayState?.response?.antigravityContext
    ?? data.message?.source?.replayState?.response?.antigravityContext
  if (!isCount(raw?.used) || !isCount(raw?.size) || raw.size === 0 || raw.used > raw.size) return null
  return { used: raw.used, size: raw.size, turn: data.turn, step: data.step }
}

// Session-wide coverage includes only settled Antigravity attempts. Both
// context samples belong to the current uninterrupted model route.
export const telemetryProjection = {
  key: 'antigravityTelemetry', stateVersion: 1, stateSchema,
  init: () => ({ view: { ...empty(), attempts: 0, model: null, capacity: null, pressureAnchor: null, snapshot: null }, last: null }),
  apply(state, event) {
    const { type, data } = event
    const view = state.view
    if (type === 'request/context') {
      const model = data.provider === 'antigravity' ? data.model : null
      const capacity = model && isCount(data.contextWindow) && data.contextWindow > 0 ? data.contextWindow : null
      if (view.model === model && view.capacity === capacity) return state
      const changed = view.model !== model
      return { view: { ...view, model, capacity, ...(changed ? { pressureAnchor: null, snapshot: null } : {}) }, last: changed ? null : state.last }
    }
    if (type === 'llm/retry-started' && state.last?.turn === data.turn && state.last.step === data.step) {
      return { view, last: null }
    }
    if (view.model === null || (type !== 'assistant/message' && type !== 'assistant/attempt')) return state
    const source = data.message?.source
    if (source && (source.provider !== 'antigravity' || source.model !== view.model)) return state
    const usage = data.usage ?? lastAssistantStreamChunk(data.stream ?? [], 'usage')?.usage
    const sample = billingSample(usage)
    const previous = state.last?.turn === data.turn && state.last.step === data.step ? state.last : null
    const updated = { ...view, attempts: view.attempts + (previous ? 0 : 1) }
    for (const key of Object.keys(sample)) updated[key] += sample[key] - (previous?.[key] ?? 0)
    if (usage) {
      const pressure = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      updated.pressureAnchor = isCount(pressure) ? pressure : null
    }
    const acp = acpSnapshot(data)
    if (acp) updated.snapshot = acp
    return { view: updated, last: { turn: data.turn, step: data.step, ...sample } }
  },
  wire: { viewSchema: viewSchema.nullable(), view: state => state.view.model === null ? null : state.view, summary: false },
}

export function registerTelemetry(ctx) {
  ctx.inject(['sessionProjections'], async child => {
    await child.sessionProjections.register(telemetryProjection)
  })
}
