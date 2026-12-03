// Context windows measured with `agy acp` 1.5.23, after selecting each ACP
// model. Plain IDs are ACP routes, suffixed IDs are from `agy models`.
// Reference output limits: oh-my-pi's agy 1.5.12 catalog and Claude Platform
// specs. Orchestrator uses a preset reference value. ACP exposes no generation
// control for setting max output tokens.
const MODEL_LIMITS = new Map()
function registerLimits(id, efforts, contextWindow, maxOutputTokens) {
  const limits = Object.freeze({ contextWindow, ...(maxOutputTokens && { maxOutputTokens }) })
  MODEL_LIMITS.set(id, limits)
  for (const effort of efforts) MODEL_LIMITS.set(`${id}-${effort}`, limits)
}

const standardEfforts = ['low', 'medium', 'high']
const extraEfforts = [...standardEfforts, 'xhigh']
registerLimits('gemini-4-neon', extraEfforts, 1_048_576, 262_144)
registerLimits('gemini-4-carbon', standardEfforts, 1_048_576, 262_144)
registerLimits('gemini-4-hydrogen', extraEfforts, 1_048_576, 262_144)
registerLimits('gemini-pro-orchestrator-neon', [], 1_048_576, 262_144)
registerLimits('gemini-pro-orchestrator', [], 1_048_576, 262_144)
registerLimits('gemini-pro-orchestrator-argon', [], 1_048_576, 262_144)
registerLimits('claude-opus-5-5', standardEfforts, 1_000_000, 128_000)
registerLimits('claude-sonnet-5-5', standardEfforts, 1_000_000, 128_000)

export function knownModelLimits(id) {
  return MODEL_LIMITS.get(id)
}

const EFFORT_RANK = new Map([
  ['minimal', 0],
  ['extralow', 1],
  ['low', 2],
  ['medium', 3],
  ['high', 4],
  ['extrahigh', 5],
  ['xhigh', 5],
  ['max', 6],
])

function normalizedToken(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function optionValues(option) {
  if (!Array.isArray(option?.options)) return []
  const values = []
  const seen = new Set()
  const visit = entries => {
    for (const entry of entries) {
      if (Array.isArray(entry?.options)) {
        visit(entry.options)
        continue
      }
      const value = String(entry?.value ?? '').trim()
      if (!value || seen.has(value)) continue
      seen.add(value)
      values.push({ value, name: String(entry?.name ?? value).trim() || value })
    }
  }
  visit(option.options)
  return values
}

export function findModelOption(configOptions) {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find(option => option?.type === 'select' && (
    normalizedToken(option.id) === 'model' || normalizedToken(option.category) === 'model'
  ))
}

export function findReasoningOption(configOptions) {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find(option => option?.type === 'select' && (
    normalizedToken(option.category) === 'thoughtlevel' || normalizedToken(option.id) === 'thoughtlevel'
  ))
}

export function reasoningInfo(configOptions) {
  const option = findReasoningOption(configOptions)
  if (!option) return undefined

  const seen = new Set()
  const efforts = optionValues(option).filter(effort => {
    if (seen.has(effort.value)) return false
    seen.add(effort.value)
    return true
  })
  if (efforts.length === 0) return undefined

  const withIndex = efforts.map((effort, index) => ({
    ...effort,
    index,
    rank: EFFORT_RANK.get(normalizedToken(effort.value)),
  }))
  withIndex.sort((left, right) => {
    if (left.rank === undefined && right.rank === undefined) return left.index - right.index
    if (left.rank === undefined) return 1
    if (right.rank === undefined) return -1
    return left.rank - right.rank || left.index - right.index
  })

  const currentValue = String(option.currentValue ?? option.value ?? '')
  const defaultEffort = efforts.find(effort => effort.value === currentValue)?.value
  return {
    efforts: withIndex.map(({ value, name }) => ({ id: value, name })),
    ...(defaultEffort ? { defaultEffort } : {}),
  }
}

export function modelFromOption(entry, configOptions) {
  const id = String(entry?.value ?? '').trim()
  if (!id) return undefined
  const model = { id, name: String(entry?.name ?? id).trim() || id }
  const reasoning = reasoningInfo(configOptions)
  return reasoning ? { ...model, reasoning } : model
}

export function resolveCatalogModel(models, requestedId) {
  if (!Array.isArray(models)) return undefined
  const model = models.find(entry => entry.id === requestedId)
  return model ? { model } : undefined
}

export function resolveDefaultAlias(models, requestedId, aliasId, targetId) {
  if (!Array.isArray(models) || requestedId !== aliasId || !targetId) return undefined
  return models.find(entry => entry.id === targetId)
}
