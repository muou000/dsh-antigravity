import z from '@deepseek-ai/schemastery'
import { createAgyStatus } from './agy-status.js'
import { createLoginManager } from './login-manager.js'
import { registerAntigravityRemote } from './remote.js'
import { createAntigravityAgent } from './antigravity-agent.js'
import { createMainAdapter, measurePrompt } from './main-provider.js'
import { registerNativeCompaction } from './native-compaction.js'

// Keep the existing bundle row so users retain their saved model switches.
export const name = 'llm-antigravity'
export const inject = ['llm', 'subagents', 'subprocess', 'attachments', 'sessions']

export const Config = z.object({
  subagentEnabled: z.boolean().default(true).volatile(),
  disabledModels: z.array(z.string()).default([]).volatile(),
}).i18n({
  en: {
    subagentEnabled: 'Allow Antigravity subagent delegations.',
    disabledModels: 'Model IDs disabled for Antigravity in chats and subagent tasks.',
  },
  zh: {
    subagentEnabled: '允许使用 Antigravity 子代理委派任务。',
    disabledModels: '在 Antigravity 对话和子代理任务中停用的模型 ID。',
  },
})

function subagentEnabled(config) {
  const setting = config.subagentEnabled
  const value = typeof setting?.get === 'function' ? setting.get() : setting
  return value !== false
}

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
    unregisterRoutingCapabilities = ctx.provide?.('antigravityRoutingCapabilities', Object.freeze({ tools: true }))
    if (ctx.on) unregisterCompaction = registerNativeCompaction(ctx, messages => measurePrompt(messages, ctx.attachments))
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
