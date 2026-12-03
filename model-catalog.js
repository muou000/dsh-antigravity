const normalizedToken = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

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
