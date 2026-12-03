import z from '@deepseek-ai/schemastery'
import { createAgyStatus } from './agy-status.js'
import { createLoginManager } from './login-manager.js'
import { registerAntigravityRemote } from './remote.js'
import { createAgyCatalog, createAntigravityAgent } from './antigravity-agent.js'

// Keep the bundle entry id so upgrades preserve existing model switches.
export const name = 'antigravity-agent'
export const inject = ['subagents', 'subprocess', 'attachments']

export const Config = z.object({
  disabledModels: z.array(z.string()).default([]).volatile(),
}).i18n({
  en: { disabledModels: 'Model IDs disabled for the Antigravity subagent.' },
  zh: { disabledModels: 'Antigravity 子代理无法使用的模型 ID。' },
})

export function apply(ctx, config) {
  const lifetime = new AbortController()
  const cwd = process.cwd()
  const catalog = createAgyCatalog(ctx.subprocess, cwd)
  const status = createAgyStatus(ctx.subprocess, cwd)
  const agent = createAntigravityAgent(ctx.subprocess, ctx.attachments, config, lifetime.signal)
  const logins = createLoginManager(ctx.subprocess, () => ({}), () => {
    status.invalidate()
    void catalog.get(true).catch(() => {})
  })
  let unregister
  const dispose = () => {
    lifetime.abort()
    status.dispose()
    catalog.dispose()
    logins.dispose()
    unregister?.()
    return agent.drain()
  }
  try {
    unregister = ctx.subagents.registerProvider(agent)
    registerAntigravityRemote(ctx, {
      ...logins,
      settingsNamespace: ctx.fiber.entry?.options.id,
      models(refresh) { return catalog.get(refresh) },
      async status(refresh) {
        const value = await status.get(refresh)
        return { ...value, catalog: catalog.source }
      },
    })
    void catalog.get().catch(() => {})
    return dispose
  } catch (error) {
    void dispose()
    throw error
  }
}
