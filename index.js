import z from '@deepseek-ai/schemastery'
import { createAgyStatus } from './agy-status.js'
import { createLoginManager } from './login-manager.js'
import { registerAntigravityRemote } from './remote.js'
import { createAntigravityAgent, subagentEnabled } from './antigravity-agent.js'
import { createMainAdapter, measurePrompt } from './main-provider.js'
import { registerNativeCompaction } from './native-compaction.js'

// Keep the existing bundle row so users retain their saved model switches.
export const name = 'llm-antigravity'
export const inject = ['llm', 'subagents', 'subprocess', 'attachments', 'sessions']

export const DEFAULT_PRICE_MULTIPLIER = 1
const MAX_PRICE_MULTIPLIER = 1000
const PRICE_MULTIPLIER_STEP = 0.000001

function settingValue(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

function validPriceMultiplier(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_MULTIPLIER &&
    Number.isInteger(value / PRICE_MULTIPLIER_STEP)
}

export function priceMultiplierOf(config) {
  const value = settingValue(config?.priceMultiplier)
  return validPriceMultiplier(value) ? value : DEFAULT_PRICE_MULTIPLIER
}

// Keep the multiplier live because volatile settings can update the same config
// object while the Host keeps this provided capability registered. dsh-router reads
// the capability at preparation time, so no stale snapshot is retained here.
export function routingCapabilities(config) {
  const capabilities = { tools: true }
  Object.defineProperty(capabilities, 'priceMultiplier', {
    enumerable: true,
    get: () => priceMultiplierOf(config),
  })
  return Object.freeze(capabilities)
}

export const Config = z.object({
  subagentEnabled: z.boolean().default(true).volatile(),
  disabledModels: z.array(z.string()).default([]).volatile(),
  persistNativeSessions: z.boolean().default(true),
  priceMultiplier: z.number().min(0).max(MAX_PRICE_MULTIPLIER).step(PRICE_MULTIPLIER_STEP).default(DEFAULT_PRICE_MULTIPLIER).volatile(),
}).i18n({
  en: {
    subagentEnabled: 'Allow Antigravity subagent delegations.',
    disabledModels: 'Model IDs disabled for Antigravity in chats and subagent tasks.',
    persistNativeSessions: 'Cache isolated agy session data to resume after idle or restart (up to 7 days).',
    priceMultiplier: 'Price multiplier applied by routing to all Antigravity models (0–1000, up to 6 decimals).',
  },
  zh: {
    subagentEnabled: '允许使用 Antigravity 子代理委派任务。',
    disabledModels: '在 Antigravity 对话和子代理任务中停用的模型 ID。',
    persistNativeSessions: '在本机缓存独立的 agy 会话数据，支持空闲或重启后恢复（闲置 7 天后回收）。',
    priceMultiplier: '路由器应用于所有 Antigravity 模型的价格倍率（0–1000，最多 6 位小数）。',
  },
})

export function apply(ctx, config) {
  const lifetime = new AbortController()
  const status = createAgyStatus(ctx.subprocess, process.cwd())
  const adapter = createMainAdapter(ctx, config)
  const agent = createAntigravityAgent(ctx.subprocess, ctx.attachments, config, lifetime.signal)
  const refresh = () => {
    adapter.refreshCatalog()
    ctx.emit?.('llm/models-updated', 'antigravity')
  }
  const logins = createLoginManager(ctx.subprocess, () => ({}), () => {
    status.invalidate()
    refresh()
  })
  let unregisterModel, unregisterSubagent, unregisterCompaction, unregisterRoutingCapabilities
  const syncSubagentRegistration = () => {
    if (subagentEnabled(config)) {
      if (!unregisterSubagent) unregisterSubagent = ctx.subagents.registerProvider(agent)
      return
    }
    if (unregisterSubagent) {
      const dispose = unregisterSubagent
      unregisterSubagent = undefined
      dispose()
    }
  }
  const dispose = () => {
    lifetime.abort()
    status.dispose()
    logins.dispose()
    unregisterCompaction?.()
    unregisterSubagent?.()
    unregisterRoutingCapabilities?.()
    unregisterModel?.()
    return Promise.all([agent.drain(), adapter.dispose()])
  }
  try {
    unregisterModel = ctx.llm.registerAdapter(['antigravity'], adapter)
    // rc.5 does not carry tool support in its detached model metadata. Router
    // can read this Host-only declaration after preparing an exact route.
    unregisterRoutingCapabilities = ctx.provide?.('antigravityRoutingCapabilities', routingCapabilities(config))
    if (ctx.on) unregisterCompaction = registerNativeCompaction(ctx, (messages, tools) => measurePrompt(messages, ctx.attachments, tools))
    ctx.on?.('loader/volatile-update', syncSubagentRegistration)
    syncSubagentRegistration()
    registerAntigravityRemote(ctx, {
      ...logins,
      settingsNamespace: ctx.fiber.entry?.options.id,
      models(forceRefresh) {
        if (forceRefresh) refresh()
        return adapter.settingsModels()
      },
      async status(forceRefresh) {
        const value = await status.get(forceRefresh)
        return { ...value, catalog: adapter.catalogSource }
      },
    })
    void adapter.catalogFor().catch(() => {})
    return dispose
  } catch (error) {
    void dispose()
    throw error
  }
}
