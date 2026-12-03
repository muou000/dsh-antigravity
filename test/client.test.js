import { Context } from '@deepseek-ai/cordis'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import test from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setImmediate as turn } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import * as zod from 'zod'
import { TYPERT } from '../remote.js'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const provider = { provider: 'antigravity', settingsNs: 'custom-antigravity-entry', settingsPath: [] }
const ok = value => ({ ok: true, value })
const fail = code => ({ ok: false, error: { code } })
const view = (revision, disabledModels) => ({ ns: provider.settingsNs, revision, value: {
  cwd: '', model: 'gemini-4-neon-high', authMethod: '',
  requestTimeoutMs: 180000, shutdownGraceMs: 5000, disabledModels,
} })
const settingsView = (revision, disabled) => ok({ writable: true, namespaces: [view(revision, disabled)] })
const catalog = [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'Model B' }]
const authUrl = 'https://accounts.google.com/o/oauth2/auth?state=test'
const handle = (id, expiresAt = Date.now() + 300_000) => ok({ id, url: authUrl, expiresAt })
const v4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i

function elements(node, predicate) {
  if (!node || typeof node !== 'object') return []
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => elements(child, predicate))]
}
function one(tree, predicate) {
  const matches = elements(tree, predicate)
  assert.equal(matches.length, 1, 'expected one matching settings element')
  return matches[0]
}
const button = (tree, text) => one(tree, e => e.type === 'button' && e.children.includes(text))
const hasText = (tree, text) => elements(tree, e => e.children.includes(text)).length > 0
const switches = tree => elements(tree, e => e.props.role === 'switch' || e.props.type === 'checkbox')

// Exercise the shipped callbacks and effects, not DOM layout. Each component
// keeps its own hook slots; tests explicitly advance renders and async replies.
function hookFixture() {
  let frame
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useRef: value => (frame.slots[frame.index++] ??= { current: value }),
    useState(value) {
      const cell = frame.slots[frame.index++] ??= { value: typeof value === 'function' ? value() : value }
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useEffect(effect, deps) {
      const cell = frame.slots[frame.index++] ??= {}
      if (deps && cell.deps && deps.length === cell.deps.length && deps.every((v, i) => Object.is(v, cell.deps[i]))) return
      cell.deps = deps
      frame.effects.push(() => { cell.dispose?.(); cell.dispose = effect() })
    },
  }
  function component(fn, props) {
    const state = { slots: [], effects: [], index: 0 }
    function render() {
      frame = state
      state.index = 0
      let tree
      try { tree = fn(props) } finally { frame = undefined }
      for (const effect of state.effects.splice(0)) effect()
      return tree
    }
    return {
      render,
      async settle() { render(); await turn(); return render() },
      close() { for (const cell of state.slots.splice(0)) cell.dispose?.() },
    }
  }
  return { react, component }
}

async function loadPlugin(react) {
  let factory
  const globals = { URL, crypto: webcrypto, Date, setTimeout, clearTimeout }
  const window = { ...globals, __ModuleLoader__: { load(module) { factory = module.factory } } }
  runInNewContext(source, { window, ...globals })
  return await factory(name => {
    if (name === 'react') return react
    if (name === 'zod') return zod
    assert.fail(`unexpected browser module: ${name}`)
  })
}

async function mount(t, { api = {}, settings = {}, providers = [provider], inspectMount } = {}) {
  const { react, component } = hookFixture()
  let entry, telemetryEntry, dictionary, dynamicInject
  const locales = new Map()
  const plugin = await loadPlugin(react)
  const events = []
  const context = {
    remote: {
      llm: { listConfigurableProviders: async () => ok([{ provider: 'unrelated' }, ...providers]) },
      settings,
      async $mount(contribution) {
        assert.ok(contribution.descriptors.length > 0, 'mount a nonempty remote contribution')
        inspectMount?.(contribution)
        await turn()
        events.push('mount')
        return () => {}
      },
      get antigravity() {
        events.push('bind')
        return api
      },
      $on(event) { assert.equal(event, 'settings/document-updated'); return () => {} },
    },
    effect: setup => setup(),
    inject(dependencies, callback) {
      dynamicInject = dependencies
      let task
      return {
        async await() {
          task ??= Promise.resolve().then(() => callback(context))
          return task
        },
        async dispose() {},
      }
    },
    locale: {
      register(ns, dict) { locales.set(ns, dict); if (ns === 'antigravity.settings') dictionary = dict.en },
      bind: ns => key => locales.get(ns).en[key],
    },
    slots: {
      inject: (_slot, register) => register(),
      register(options, fn) {
        if (options.name === 'conversation.composer.dock') telemetryEntry = { options, fn }
        else { events.push('register'); entry = { options, fn } }
      },
    },
  }
  await plugin.apply(context)
  assert.equal(entry.options.name, 'settings.plugins.tab')
  assert.equal(entry.options.id, 'antigravity')
  const parent = component(entry.fn, { ...entry.options.inject(), t: context.locale.bind(entry.options.locale) })
  t.after(() => parent.close())
  return { events, inject: plugin.inject, dynamicInject, text: dictionary,
    telemetry(stats, pressure, lang = 'en') {
      assert.equal(telemetryEntry.options.id, 'antigravity-telemetry')
      const values = { antigravityTelemetry: stats, contextPressure: pressure }
      return telemetryEntry.fn({ t: key => locales.get(telemetryEntry.options.locale)[lang][key], useProjection: key => values[key] })
    }, section(name) {
    const el = one(parent.render(), n => typeof n.type === 'function' && n.type.name === name)
    const child = component(el.type, el.props)
    t.after(() => child.close())
    return child
  } }
}

test('renders and saves Antigravity runtime settings in its standalone tab using the Host namespace', async t => {
  let revision = 1
  const writes = []
  const settings = {
    describe: async () => settingsView(revision, []),
    mutate: async (_namespace, operations, expectedRevision) => {
      assert.equal(_namespace, provider.settingsNs)
      writes.push({ operations, expectedRevision })
      revision += 1
      return ok(view(revision, []))
    },
  }
  const { section, text } = await mount(t, { settings, api: { models: async () => [] } })
  const editor = section('ConfigEditor')
  let tree = await editor.settle()
  assert.equal(elements(tree, e => e.props.name === 'executable').length, 0)
  for (const name of ['cwd', 'model', 'authMethod', 'requestTimeoutMs', 'shutdownGraceMs']) {
    one(tree, element => element.type === 'input' && element.props.name === name)
  }
  for (const [name, value] of Object.entries({
    cwd: 'C:\\workspace', model: 'gemini-4-neon-low',
    authMethod: 'oauth', requestTimeoutMs: '60000', shutdownGraceMs: '2000',
  })) {
    one(tree, element => element.type === 'input' && element.props.name === name).props.onChange({ target: { value } })
  }
  tree = editor.render()
  await button(tree, text.saveConfig).props.onClick()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].expectedRevision, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0].operations)), [
    { op: 'set', path: ['cwd'], value: 'C:\\workspace' },
    { op: 'set', path: ['model'], value: 'gemini-4-neon-low' },
    { op: 'set', path: ['authMethod'], value: 'oauth' },
    { op: 'set', path: ['requestTimeoutMs'], value: 60000 },
    { op: 'set', path: ['shutdownGraceMs'], value: 2000 },
  ])
})


test('reads and writes runtime fields and model switches at the Host settings path', async t => {
  const address = { ...provider, settingsPath: ['profiles', 'work'] }
  const profile = { executable: 'legacy-agy', cwd: 'work', disabledModels: ['b'] }
  const saved = { ns: address.settingsNs, revision: 7, value: { profiles: { work: profile } } }
  const writes = []
  const { section, text } = await mount(t, {
    providers: [address], api: { models: async () => ok(catalog) },
    settings: {
      describe: async () => ok({ writable: true, namespaces: [saved] }),
      async mutate(ns, [op], revision) {
        writes.push({ ns, path: Array.from(op.path), revision })
        profile[op.path.at(-1)] = op.value
        return ok({ ...saved, revision: ++saved.revision })
      },
    },
  })
  const editor = section('ConfigEditor')
  const tree = await editor.settle()
  assert.equal(elements(tree, e => e.props.name === 'executable').length, 0)
  const field = one(tree, e => e.props.name === 'cwd')
  assert.equal(field.props.value, 'work')
  field.props.onChange({ target: { value: 'new-work' } })
  await button(editor.render(), text.saveConfig).props.onClick()
  const models = section('Models')
  const rows = switches(await models.settle())
  assert.deepEqual(rows.map(e => e.props.checked), [true, false])
  rows[1].props.onChange({ target: { checked: true } })
  await models.settle()
  assert.deepEqual(writes, [
    { ns: address.settingsNs, path: ['profiles', 'work', 'cwd'], revision: 7 },
    { ns: address.settingsNs, path: ['profiles', 'work', 'disabledModels'], revision: 8 },
  ])
})

test('retries a runtime settings save once after a revision conflict', async t => {
  let reads = 0
  const writes = []
  const settings = {
    describe: async () => settingsView(++reads, []),
    mutate: async (_namespace, operations, expectedRevision) => {
      assert.equal(_namespace, provider.settingsNs)
      writes.push({ operations, expectedRevision })
      return writes.length === 1 ? fail('settings/conflict') : ok(view(3, []))
    },
  }
  const { section, text } = await mount(t, { settings, api: { models: async () => [] } })
  const editor = section('ConfigEditor')
  let tree = await editor.settle()
  one(tree, element => element.type === 'input' && element.props.name === 'model').props.onChange({ target: { value: 'gemini-4-neon-low' } })
  tree = editor.render()
  await button(tree, text.saveConfig).props.onClick()
  assert.deepEqual(writes.map(write => write.expectedRevision), [1, 2])
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0].operations)), JSON.parse(JSON.stringify(writes[1].operations)))
  assert.ok(hasText(editor.render(), text.configSaved))
})

test('saving again after a merge preserves other windows\' edits without another write', async t => {
  let current = view(1, [])
  const writes = []
  const settings = {
    describe: async () => ok({ writable: true, namespaces: [current] }),
    async mutate(_ns, operations, revision) {
      writes.push(Array.from(operations, op => op.path.at(-1)))
      if (revision !== current.revision) return fail('settings/conflict')
      const value = { ...current.value }
      for (const op of operations) value[op.path.at(-1)] = op.value
      current = { ...current, revision: revision + 1, value }
      return ok(current)
    },
  }
  const { section, text } = await mount(t, { settings })
  const editor = section('ConfigEditor')
  const tree = await editor.settle()
  one(tree, el => el.props.name === 'model').props.onChange({ target: { value: ' model-b ' } })
  current = { ...current, revision: 2, value: { ...current.value, cwd: 'external-dir' } }
  await button(editor.render(), text.saveConfig).props.onClick()
  const saved = editor.render()
  assert.equal(one(saved, el => el.props.name === 'cwd').props.value, 'external-dir')
  assert.equal(one(saved, el => el.props.name === 'model').props.value, 'model-b')
  await button(saved, text.saveConfig).props.onClick()
  assert.deepEqual(writes, [['model'], ['model']])
  assert.equal(current.value.cwd, 'external-dir')
})

test('asks before overwriting a runtime field changed elsewhere', async t => {
  let reads = 0
  const writes = []
  const settings = {
    describe: async () => {
      const snapshot = view(++reads, [])
      if (reads > 1) snapshot.value.model = 'external-model'
      return ok({ writable: true, namespaces: [snapshot] })
    },
    mutate: async (_namespace, operations, expectedRevision) => {
      assert.equal(_namespace, provider.settingsNs)
      writes.push({ operations, expectedRevision })
      return writes.length === 1 ? fail('settings/conflict') : ok(view(3, []))
    },
  }
  const { section, text } = await mount(t, { settings, api: { models: async () => [] } })
  const editor = section('ConfigEditor')
  let tree = await editor.settle()
  one(tree, element => element.type === 'input' && element.props.name === 'model').props.onChange({ target: { value: 'gemini-4-neon-low' } })
  tree = editor.render()
  await button(tree, text.saveConfig).props.onClick()
  assert.equal(writes.length, 1)
  assert.ok(hasText(editor.render(), text.configConflict))
  tree = editor.render()
  await button(tree, text.saveConfig).props.onClick()
  assert.deepEqual(writes.map(write => write.expectedRevision), [1, 2])
  assert.ok(hasText(editor.render(), text.configSaved))
})

test('saves cleared optional runtime fields as empty values', async t => {
  const original = view(1, [])
  original.value.cwd = 'C:\\old-workspace'
  original.value.authMethod = 'oauth'
  const writes = []
  const settings = {
    describe: async () => ok({ writable: true, namespaces: [original] }),
    mutate: async (_namespace, operations) => { writes.push(operations); return ok(view(2, [])) },
  }
  const { section, text } = await mount(t, { settings, api: { models: async () => [] } })
  const editor = section('ConfigEditor')
  let tree = await editor.settle()
  for (const name of ['cwd', 'authMethod']) {
    one(tree, element => element.type === 'input' && element.props.name === name).props.onChange({ target: { value: '' } })
  }
  tree = editor.render()
  await button(tree, text.saveConfig).props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0])), [
    { op: 'set', path: ['cwd'], value: '' },
    { op: 'set', path: ['authMethod'], value: '' },
  ])
})

test('rejects an out-of-range request timeout without writing', async t => {
  let writes = 0
  const settings = {
    describe: async () => settingsView(1, []),
    mutate: async () => { writes += 1; return ok(view(2, [])) },
  }
  const { section, text } = await mount(t, { settings, api: { models: async () => [] } })
  const editor = section('ConfigEditor')
  let tree = await editor.settle()
  one(tree, element => element.type === 'input' && element.props.name === 'requestTimeoutMs').props.onChange({ target: { value: '999' } })
  tree = editor.render()
  await button(tree, text.saveConfig).props.onClick()
  assert.equal(writes, 0)
  assert.ok(hasText(editor.render(), text.configInvalidTimeout))
})

test('does not write runtime settings when nothing changed', async t => {
  let writes = 0
  const settings = {
    describe: async () => settingsView(1, []),
    mutate: async () => { writes += 1; return ok(view(2, [])) },
  }
  const { section, text } = await mount(t, { settings, api: { models: async () => [] } })
  const editor = section('ConfigEditor')
  const tree = await editor.settle()
  await button(tree, text.saveConfig).props.onClick()
  assert.equal(writes, 0)
  assert.ok(hasText(editor.render(), text.configSaved))
})

test('composer telemetry distinguishes partial billing, unknown capacity, and measured zero cache hits', async t => {
  const { telemetry } = await mount(t)
  assert.equal(telemetry(null, { projectedTokens: 9 }), null)
  const stats = { reported: 1, attempts: 5, detailed: 1, hits: 0, prompt: 56976, capacity: null, pressureAnchor: 56976 }
  const pressure = { projectedTokens: 57329, pressureTokens: 56976 }
  const partial = telemetry(stats, pressure, 'zh')
  assert.ok(hasText(partial, '本会话 Antigravity 请求 · 用量已上报 1/5 次请求'))
  const cache = one(partial, node => node.children.includes('缓存命中率 未知 (1/5 次有缓存明细)'))
  assert.match(cache.props.title, /本会话 Antigravity 请求中/)
  assert.equal(cache.props.title, cache.props['aria-description'])
  assert.ok(hasText(partial, `预计上下文 ${(57329).toLocaleString()} / 上限未知 token`))
  const full = { ...stats, reported: 5, detailed: 5, capacity: 100000 }
  for (const [hits, expected] of [[0, '0%'], [1, '<0.1%'], [10, '0.1%'], [9990, '99.9%'], [9999, '>99.9%'], [10000, '100%']]) {
    assert.ok(hasText(telemetry({ ...full, hits, prompt: 10000 }, pressure), `Cache hit ${expected}`))
  }
  assert.ok(hasText(telemetry({ ...full, prompt: 10, hits: 3 }, pressure), 'Cache hit 30%'))
  assert.ok(hasText(telemetry({ ...full, prompt: 0 }, pressure), 'Cache hit unknown'))
  assert.ok(hasText(telemetry(full, pressure), `Estimated context ${(57329).toLocaleString()} / ${(100000).toLocaleString()} tokens`))
})

test('composer telemetry keeps each ACP pair and its origin together across route changes', async t => {
  const { telemetry } = await mount(t)
  const stats = { reported: 0, attempts: 1, detailed: 0, hits: 0, prompt: 0, capacity: 256, pressureAnchor: null }
  const prior = { projectedTokens: 20, pressureTokens: 12, contextWindow: 900 }
  assert.ok(hasText(telemetry(stats, prior), 'Estimated context unknown / 256 tokens'))
  const snapshot = { used: 50, size: 100, turn: 2, step: 1 }
  const sampleText = 'ACP context at turn/step 2/1 · 50 / 100 tokens'
  const manualLimit = telemetry({ ...stats, snapshot }, prior)
  assert.ok(hasText(manualLimit, 'Estimated context unknown / 256 tokens'))
  assert.ok(hasText(manualLimit, sampleText))
  const onlyEstimate = telemetry({ ...stats, capacity: null, pressureAnchor: 12, snapshot }, prior)
  assert.ok(hasText(onlyEstimate, 'Estimated context 20 / limit unknown tokens'))
  assert.ok(hasText(onlyEstimate, sampleText))
  const empty = 'Estimated context unknown / limit unknown tokens'
  const onlySnapshot = telemetry({ ...stats, capacity: null, snapshot }, undefined)
  assert.ok(hasText(onlySnapshot, sampleText))
  assert.ok(!hasText(onlySnapshot, empty))
  assert.ok(hasText(telemetry({ ...stats, capacity: null }, undefined), empty))
  assert.ok(!hasText(telemetry({ ...stats, pressureAnchor: 12, snapshot }, prior), sampleText))
})

test('awaits remote mount before binding or registering the tab', async t => {
  const { events } = await mount(t)
  assert.equal(events[0], 'mount', 'await $mount before binding the remote or exposing the tab')
  assert.ok(events.includes('bind') && events.includes('register'))
})

test('declares the mounted remote namespace before binding it', async t => {
  const { inject, dynamicInject, events } = await mount(t)
  assert.ok(inject.includes('remote.settings'))
  assert.ok(!inject.includes('remote.antigravity'))
  assert.equal(dynamicInject.length, 1)
  assert.equal(dynamicInject[0], 'remote.antigravity')
  assert.ok(events.indexOf('mount') < events.indexOf('bind'))
})

test('activates, unloads and remounts its own namespace through the Client Gateway', async t => {
  const plugin = await loadPlugin(hookFixture().react)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const registrations = []
  ctx.provide('slots', {
    inject(_slot, register) { register() },
    register(options) { registrations.push(options) },
  })
  ctx.provide('locale', { register() {}, bind: () => key => key })
  ctx.provide('remote.settings', {})
  ctx.provide('remote.llm', {})
  ctx.provide('connection', { interactions: 'none', rpc: { open() {} } })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(gateway)

  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal(ctx.get('remote.antigravity'), undefined)
    const fiber = await ctx.plugin(plugin)
    assert.deepEqual(registrations.slice((attempt - 1) * 2).map(item => [item.name, item.id]), [
      ['conversation.composer.dock', 'antigravity-telemetry'], ['settings.plugins.tab', 'antigravity'],
    ])
    assert.equal(typeof ctx.get('remote.antigravity').models, 'function')
    await fiber.dispose()
    assert.equal(ctx.get('remote.antigravity'), undefined)
  }
})

test('the browser mounts the same wire types and method signatures as the Host', async t => {
  let mounted
  await mount(t, { inspectMount(contribution) { mounted = contribution } })
  assert.equal(mounted.package, TYPERT.package)
  const codec = c => ({ mode: c.mode, symbol: c.typeSymbol, schema: zod.toJSONSchema(c.create()) })
  const describe = descriptors => Array.from(descriptors, d => ({
    id: d.id, service: d.service, namespace: d.namespace, method: d.method, kind: d.invocation.kind,
    parameters: Array.from(d.parameters, p => ({ name: p.name, wire: p.wire, source: p.source, codec: codec(p.codec), strict: codec(p.strictCodec) })),
    result: codec(d.result),
  }))
  assert.deepEqual(describe(mounted.descriptors), describe(TYPERT.invocations))
})

test('can start login and retry runtime settings after a failed read', async t => {
  let reads = 0
  const { section, text } = await mount(t, {
    api: { beginLogin: async id => handle(id), cancelLogin: async () => ok(true) },
    settings: { describe: async () => ++reads === 1 ? fail('settings/unavailable') : settingsView(1, []) },
  })
  const editor = section('ConfigEditor')
  const failed = await editor.settle()
  assert.ok(hasText(failed, text.configLoadFailed))
  const login = section('Login')
  await button(login.render(), text.login).props.onClick()
  assert.equal(one(login.render(), e => e.type === 'a').props.href, authUrl)
  button(failed, text.configRetry).props.onClick()
  assert.equal(one(await editor.settle(), e => e.props.name === 'cwd').props.value, '')
  assert.equal(reads, 2)
})

test('first settings read failure hides switches; refresh reveals the saved values', async t => {
  let reads = 0
  const forces = []
  const { section, text } = await mount(t, {
    api: { models: async force => { forces.push(force); return ok(catalog) } },
    settings: { describe: async () => ++reads === 1 ? fail('settings/unavailable') : settingsView(4, ['b']) },
  })
  const models = section('Models')
  let tree = await models.settle()
  assert.ok(hasText(tree, text.settingsFailed))
  assert.equal(switches(tree).length, 0, 'unknown settings do not imply enabled models')
  const refresh = button(tree, text.refresh)
  assert.ok(!refresh.props.disabled)
  refresh.props.onClick()
  tree = await models.settle()
  assert.deepEqual(forces, [false, true])
  assert.equal(reads, 2)
  assert.ok(!hasText(tree, text.settingsFailed))
  assert.deepEqual(switches(tree).map(e => e.props.checked), [true, false])
})

const windowInput = (tree, text, id) => one(tree, e => e.props['aria-label'] === `${text.contextWindow} (${id})`)
const submitWindow = (tree, text, id) => one(tree, e => e.type === 'form' &&
  elements(e, child => child.props['aria-label'] === `${text.contextWindow} (${id})`).length > 0).props.onSubmit({ preventDefault() {} })

test('saves and clears an exact model window at the Host settings path, merging concurrent changes', async t => {
  const address = { ...provider, settingsPath: ['profiles', 'work'] }
  let revision = 1
  const profile = { cwd: 'keep', disabledModels: ['b'], contextWindows: { 'a-other': 111 } }
  const current = () => ({ ns: address.settingsNs, revision, value: { profiles: { work: structuredClone(profile) } } })
  const writes = []
  const { section, text } = await mount(t, { providers: [address], api: { models: async () => ok(catalog) }, settings: {
    describe: async () => ok({ writable: true, namespaces: [current()] }),
    async mutate(ns, [op], expectedRevision) {
      assert.equal(ns, address.settingsNs)
      assert.deepEqual(Array.from(op.path), ['profiles', 'work', 'contextWindows'])
      writes.push(expectedRevision)
      if (expectedRevision !== revision) return fail('settings/conflict')
      profile.contextWindows = { ...op.value }
      revision++
      return ok(current())
    },
  } })
  const models = section('Models')
  let tree = await models.settle()
  assert.ok(hasText(tree, 'Model A'))
  assert.ok(one(tree, e => e.type === 'code' && e.children.includes('a')))
  assert.equal(elements(tree, e => e.type === 'code' && e.children.includes('a-other')).length, 0)
  assert.equal(windowInput(tree, text, 'a-other').props.value, '111')
  assert.equal(windowInput(tree, text, 'a').props.value, '')
  windowInput(tree, text, 'a').props.onChange({ target: { value: '131072' } })
  profile.contextWindows['a-other'] = 222
  revision++
  await submitWindow(models.render(), text, 'a')
  tree = models.render()
  assert.equal(windowInput(tree, text, 'a').props.value, '131072')
  assert.equal(windowInput(tree, text, 'a-other').props.value, '222')
  const savedText = `a · ${text.windowSaved}`
  assert.ok(hasText(tree, savedText))
  windowInput(tree, text, 'a').props.onChange({ target: { value: '' } })
  assert.ok(!hasText(models.render(), savedText))
  await submitWindow(models.render(), text, 'a')
  assert.ok(hasText(models.render(), savedText))
  assert.deepEqual(profile, { cwd: 'keep', disabledModels: ['b'], contextWindows: { 'a-other': 222 } })
  assert.deepEqual(writes, [1, 2, 3])
})

test('validates context window drafts and respects read-only settings', async t => {
  const { section, text } = await mount(t, { api: { models: async () => ok(catalog) }, settings: {
    describe: async () => settingsView(1, []), mutate: async () => assert.fail('invalid value was submitted'),
  } })
  const models = section('Models')
  let tree = await models.settle()
  for (const value of ['0', '-2', '0.5', '1e4', '9007199254740992', 'abc']) {
    windowInput(tree, text, 'a').props.onChange({ target: { value } })
    tree = models.render()
    assert.ok(windowInput(tree, text, 'a').props['aria-invalid'])
    assert.ok(button(tree, text.saveWindow).props.disabled)
    await submitWindow(tree, text, 'a')
    assert.ok(hasText(tree, text.windowInvalid))
  }
  const readOnly = await mount(t, { api: { models: async () => ok(catalog) }, settings: {
    describe: async () => ok({ writable: false, namespaces: [view(2, [])] }),
  } })
  assert.ok(windowInput(await readOnly.section('Models').settle(), readOnly.text, 'a').props.disabled)
})

test('disabling the last model retries a revision conflict and keeps a switch for recovery', async t => {
  let saved = view(1, ['b'])
  const writes = []
  const { section, text } = await mount(t, { api: { models: async () => ok(catalog) }, settings: {
    describe: async () => ok({ writable: true, namespaces: [saved] }),
    async mutate(ns, [op], revision) {
      assert.equal(ns, provider.settingsNs)
      assert.deepEqual(Array.from(op.path), ['disabledModels'])
      assert.equal(op.op, 'set')
      writes.push([revision, Array.from(op.value)])
      if (revision === 1) { saved = view(2, ['b', 'concurrent']); return fail('settings/conflict') }
      assert.equal(revision, saved.revision)
      saved = view(revision + 1, Array.from(op.value))
      return ok(saved)
    },
  } })
  const models = section('Models')
  let tree = await models.settle()
  const modelA = tree => switches(one(tree, e => e.type === 'label' && e.children.includes('Model A')))[0]
  assert.equal(modelA(tree).props.checked, true)
  modelA(tree).props.onChange({ target: { checked: false } })
  tree = await models.settle()
  assert.ok(hasText(tree, text.allOff))
  assert.ok(switches(tree).every(e => !e.props.checked && !e.props.disabled))
  modelA(tree).props.onChange({ target: { checked: true } })
  tree = await models.settle()
  assert.equal(modelA(tree).props.checked, true)
  assert.ok(!hasText(tree, text.allOff))
  assert.deepEqual(writes, [[1, ['b', 'a']], [2, ['b', 'concurrent', 'a']], [3, ['b', 'concurrent']]])
})

test('closing before begin settles immediately cancels the client-generated attempt id', async t => {
  const begin = Promise.withResolvers()
  const calls = []
  const { section, text } = await mount(t, { api: {
    beginLogin(id) { calls.push(['begin', id]); return begin.promise },
    async cancelLogin(id) { calls.push(['cancel', id]); return ok(true) },
  } })
  const login = section('Login')
  const pending = button(login.render(), text.login).props.onClick()
  const id = calls[0][1]
  assert.match(id, v4)
  login.close()
  assert.deepEqual(calls, [['begin', id], ['cancel', id]], 'cancel before a URL or acknowledgement arrives')
  begin.resolve(handle(id))
  await pending
})

test('early Cancel allows a fresh attempt and ignores an old login reply', async t => {
  const first = Promise.withResolvers()
  const ids = [], cancelled = []
  const { section, text } = await mount(t, { api: {
    beginLogin(id) { ids.push(id); return ids.length === 1 ? first.promise : Promise.resolve(handle(id)) },
    async cancelLogin(id) { cancelled.push(id); return ok(true) },
  } })
  const login = section('Login')
  const pending = button(login.render(), text.login).props.onClick()
  await button(login.render(), text.cancel).props.onClick()
  assert.deepEqual(cancelled, [ids[0]])
  await button(await login.settle(), text.login).props.onClick()
  assert.match(ids[1], v4)
  assert.notEqual(ids[1], ids[0])
  first.resolve(fail('antigravity/auth-cancelled'))
  await pending
  const tree = await login.settle()
  assert.equal(one(tree, e => e.type === 'a').props.href, authUrl)
  assert.ok(!hasText(tree, text.beginFailed))
  assert.ok(!cancelled.includes(ids[1]))
})

test('cancel on an already-ended host attempt clears the field without claiming cancellation failed', async t => {
  const cancelled = []
  const { section, text } = await mount(t, { api: {
    beginLogin: async id => handle(id),
    async cancelLogin(id) { cancelled.push(id); return fail('antigravity/auth-expired') },
  } })
  const login = section('Login')
  await button(login.render(), text.login).props.onClick()
  let tree = await login.settle()
  const secret = { value: 'synthetic-code' }
  one(tree, e => e.type === 'input' && e.props.type === 'password').props.ref.current = secret
  await button(tree, text.cancel).props.onClick()
  tree = await login.settle()
  assert.equal(cancelled.length, 1)
  assert.equal(secret.value, '')
  assert.ok(!hasText(tree, text.cancelFailed))
  assert.ok(!button(tree, text.login).props.disabled)
})

test('an invalid submission clears the input and lets the user correct it in the same attempt', async t => {
  let id
  const calls = []
  const { section, text } = await mount(t, { api: {
    beginLogin: async value => { id = value ?? webcrypto.randomUUID(); return handle(id) },
    async submitLogin(attempt, value) {
      calls.push([attempt, value])
      if (calls.length === 1) return fail('gateway/input-invalid')
      if (calls.length === 2) return fail('antigravity/auth-code-invalid')
      return ok(true)
    },
    cancelLogin: async () => ok(true),
  } })
  const login = section('Login')
  await button(login.render(), text.login).props.onClick()
  async function submit(tree, value) {
    const input = { value }
    one(tree, e => e.type === 'input' && e.props.type === 'password').props.ref.current = input
    const pending = one(tree, e => e.type === 'form').props.onSubmit({ preventDefault() {} })
    assert.equal(input.value, '', 'do not retain the typed secret during the RPC')
    await pending
    return login.settle()
  }
  const atLimit = 'x'.repeat(16 * 1024)
  let tree = await submit(await login.settle(), atLimit + 'x')
  assert.ok(hasText(tree, text.invalidCode))
  assert.equal(calls.length, 0, 'oversized input must stay local')
  tree = await submit(tree, atLimit)
  assert.ok(hasText(tree, text.invalidCode))
  assert.equal(one(tree, e => e.type === 'a').props.href, authUrl)
  tree = await submit(tree, 'not valid')
  assert.ok(hasText(tree, text.invalidCode))
  const callback = 'https://antigravity.google/oauth-callback?code=synthetic&state=test'
  tree = await submit(tree, callback)
  assert.deepEqual(calls, [[id, atLimit], [id, 'not valid'], [id, callback]])
  assert.ok(hasText(tree, text.signedIn))
})

test('host deadline clears the typed secret and link, and offers a new sign-in', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const { section, text } = await mount(t, { api: {
    beginLogin: async id => handle(id, Date.now() + 1_200), cancelLogin: async () => ok(true),
  } })
  const login = section('Login')
  await button(login.render(), text.login).props.onClick()
  let tree = await login.settle()
  const secret = { value: 'synthetic-code' }
  one(tree, e => e.type === 'input' && e.props.type === 'password').props.ref.current = secret
  t.mock.timers.tick(1_199)
  assert.equal(one(login.render(), e => e.type === 'a').props.href, authUrl)
  t.mock.timers.tick(1)
  tree = await login.settle()
  assert.equal(secret.value, '')
  assert.equal(elements(tree, e => e.type === 'a' || e.type === 'input').length, 0)
  assert.ok(hasText(tree, text.expired))
  assert.ok(!button(tree, text.login).props.disabled)
})
