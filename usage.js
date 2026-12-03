const isCount = value => Number.isSafeInteger(value) && value >= 0

// ACP implementations can include cache traffic in inputTokens or report it separately.
// Only the full-call total can distinguish the two when any cache bucket is positive.
export function usageOf(raw) {
  if (!raw || !isCount(raw.inputTokens) || !isCount(raw.outputTokens)) return
  const { inputTokens, outputTokens, totalTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens } = raw
  const optional = [totalTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens]
  if (optional.some(value => value != null && !isCount(value)) || thoughtTokens > outputTokens) return
  const cached = (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
  if (!isCount(cached) || !isCount(inputTokens + outputTokens)) return
  let uncached = inputTokens
  if (totalTokens != null) {
    const prompt = totalTokens - outputTokens
    if (prompt === inputTokens) uncached -= cached
    else if (prompt - cached !== inputTokens) return
  } else if (cached > 0) return
  if (!isCount(uncached)) return
  return {
    inputTokens: uncached, outputTokens,
    ...(totalTokens != null && { totalTokens }),
    ...(cachedReadTokens != null && { cacheReadTokens: cachedReadTokens }),
    ...(cachedWriteTokens != null && { cacheWriteTokens: cachedWriteTokens }),
    ...(thoughtTokens != null && { reasoningTokens: thoughtTokens }),
  }
}

// Some agents repeat a sample in the final response but omit optional details.
// Carry buckets forward only across identical raw counters and consistent shared fields.
const detailFields = ['cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens']
export function createUsageReader() {
  let previous
  let lastUsage
  return raw => {
    if (!raw) return lastUsage
    let candidate = raw
    if (previous && isCount(raw.totalTokens) && previous.totalTokens === raw.totalTokens
      && previous.inputTokens === raw.inputTokens && previous.outputTokens === raw.outputTokens
      && detailFields.every(key => raw[key] == null || previous[key] == null || raw[key] === previous[key])) {
      candidate = { ...raw }
      for (const key of detailFields) candidate[key] ??= previous[key]
    }
    let usage = usageOf(candidate)
    if (!usage && candidate !== raw) {
      candidate = raw
      usage = usageOf(raw)
    }
    if (usage) {
      previous = candidate
      lastUsage = usage
    }
    return lastUsage
  }
}

export function contextOf(update) {
  const { used, size } = update ?? {}
  if (isCount(used) && isCount(size) && size > 0 && used <= size) return { used, size }
}

// An accepted MCP call belongs to DSH even when ACP never acknowledges cancellation.
// Take any prompt settlement that arrives during this grace period, then hand off.
export async function settleToolPrompt(prompt, signal, graceMs = 300) {
  if (signal?.aborted) return
  let timer
  let stop
  const deadline = new Promise(resolve => {
    stop = () => resolve(undefined)
    timer = setTimeout(stop, graceMs)
    signal?.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([prompt, deadline])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}
