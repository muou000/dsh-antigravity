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
const settingsNs = 'custom-antigravity-entry'
const ok = value => ({ ok: true, value })
const fail = code => ({ ok: false, error: { code } })
const view = (revision, disabledModels) => ({ ns: settingsNs, revision, value: { disabledModels } })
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
const timestamps = tree => elements(tree, e => e.type === 'time').map(e => e.props.dateTime)
const accountStatus = (quota = { state: 'available', groups: [] }, diagnostics = {}) => ({
  cli: 'ready', version: '1.5.23', catalog: 'acp', quota, ...diagnostics,
})

// Exercise the shipped callbacks and effects, not DOM layout. Each component
// keeps its own hook slots; tests explicitly advance renders and async replies.
function hookFixture() {
  let frame, nextId = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useId() { return (frame.slots[frame.index++] ??= { id: `fixture-${++nextId}` }).id },
    useRef: value => (frame.slots[frame.index++] ??= { current: value }),
    useState(value) {
      const cell = frame.slots[frame.index++] ??= { value: typeof value === 'function' ? value() : value }
      cell.set ??= next => { cell.value = typeof next === 'function' ? next(cell.value) : next }
      return [cell.value, cell.set]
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
      const currentProps = typeof props === 'function' ? props() : props
      frame = state
      state.index = 0
      let tree
      try { tree = fn(currentProps) } finally { frame = undefined }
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

async function mount(t, { api = {}, settings = {}, inspectMount, watchSettings, language = 'en' } = {}) {
  const { react, component } = hookFixture()
  let entry, dictionary, dynamicInject
  const locales = new Map()
  const plugin = await loadPlugin(react)
  const events = []
  const context = {
    remote: {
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
        return { settingsNamespace: async () => ok(settingsNs), ...api }
      },
      $on(event, fn) { assert.equal(event, 'settings/document-updated'); return watchSettings?.(fn) ?? (() => {}) },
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
      register(ns, dict) { locales.set(ns, dict); dictionary = dict[language] },
      bind: ns => key => locales.get(ns)[language][key],
    },
    slots: {
      inject(slot, register) {
        assert.equal(slot, 'plugins.bundle.config')
        register()
      },
      register(options, fn) {
        assert.equal(options.name, 'plugins.bundle.config')
        assert.equal(options.key, '@muou000/dsh-antigravity')
        events.push('register')
        entry = { options, fn }
      },
    },
  }
  await plugin.apply(context)
  const parent = component(entry.fn, { view: 'page', ...entry.options.inject(), t: context.locale.bind(entry.options.locale) })
  t.after(() => parent.close())
  return { events, inject: plugin.inject, dynamicInject, text: dictionary, page: parent.render,
    sections: () => elements(parent.render(), e => typeof e.type === 'function').map(e => e.type.name),
    section(name) {
      const entry = () => one(parent.render(), n => typeof n.type === 'function' && n.type.name === name)
      const child = component(entry().type, () => entry().props)
      t.after(() => child.close())
      return child
    },
  }
}

test('shows login, quota and model switches without per-model capacity on the Antigravity plugin page', async t => {
  const legacy = {
    executable: 'legacy-agy', cwd: 'legacy-workspace', model: 'legacy-model', authMethod: 'legacy-auth',
    requestTimeoutMs: 123456, shutdownGraceMs: 1234, contextWindows: { a: 123, c: 456, 'legacy-override-only': 789 },
  }
  const snapshot = view(1, ['retired'])
  Object.assign(snapshot.value, legacy)
  const { sections, section, text } = await mount(t, {
    api: { models: async () => ok(catalog) },
    settings: {
      describe: async () => ok({ writable: true, namespaces: [snapshot] }),
      mutate: async () => assert.fail('rendering models should not write settings'),
    },
  })
  assert.deepEqual(sections(), ['Subagent', 'Login', 'Quota', 'Models'])
  button(section('Login').render(), text.login)
  const tree = await section('Models').settle()
  const row = id => one(tree, e => e.type === 'li' && e.props.key === id)
  assert.equal(elements(tree, e => e.type === 'dl').length, 0)
  assert.ok(!Object.hasOwn(text, 'contextWindow') && !Object.hasOwn(text, 'maxOutputTokens'))
  assert.equal(switches(row('a'))[0].props['aria-label'], 'Model A')
  const header = one(tree, e => e.type === 'header')
  button(header, text.refresh)
  assert.ok(hasText(header, '2 of 2 enabled'))
  assert.ok(hasText(row('retired'), text.unavailable))
  assert.equal(elements(tree, e => e.props.key === 'legacy-override-only').length, 0)
  assert.ok(hasText(row('a'), 'Model A'))
  one(row('a'), e => e.type === 'code' && e.children.includes('a'))
  assert.deepEqual(elements(tree, e => e.type === 'input'), switches(tree))
  assert.deepEqual(elements(tree, e => e.type === 'button'), [button(tree, text.refresh)])
  assert.equal(elements(tree, e => e.type === 'form').length, 0)
})

test('explains the Antigravity main model and subagent in both settings languages', async t => {
  for (const [language, example, heading] of [
    ['en', 'Use the Antigravity subagent to summarize the attached notes in three bullets.', 'Antigravity models'],
    ['zh', '用 Antigravity 子代理把附件中的笔记总结成三条要点。', 'Antigravity 模型'],
  ]) {
    const { page, section, text } = await mount(t, {
      language,
      api: { models: async () => ok(catalog) },
      settings: { describe: async () => settingsView(1, catalog.map(model => model.id)) },
    })
    const tip = one(page(), e => e.type === 'p' && e.props.className === 'agy-tip agy-note')
    assert.ok(tip.children.some(child => typeof child === 'string' && child.includes(example)))
    one(tip, e => e.type === 'code' && e.children.includes('antigravity_agent'))
    const models = await section('Models').settle()
    assert.ok(hasText(models, heading))
    assert.ok(hasText(models, text.changes))
    assert.match(text.changes, language === 'en' ? /ACP session default.*first enabled model/ : /默认模型.*第一个已启用的模型/)
    assert.ok(hasText(models, text.allOff))
    assert.match(text.agentTipBefore, /model picker|模型选择器/i)
  }
})

test('writes only model switches in the Host-provided settings namespace', async t => {
  const profile = { cwd: 'legacy-workspace', contextWindows: { a: 123 }, disabledModels: ['b'] }
  const saved = { ns: settingsNs, revision: 7, value: profile }
  const other = { ns: 'llm-antigravity', revision: 100, value: { disabledModels: ['a'] } }
  const writes = []
  const { section } = await mount(t, {
    api: { models: async () => ok(catalog) },
    settings: {
      describe: async () => ok({ writable: true, namespaces: [other, saved] }),
      async mutate(ns, operations, revision) {
        writes.push({ ns, operations: JSON.parse(JSON.stringify(operations)), revision })
        for (const op of operations) profile[op.path.at(-1)] = Array.from(op.value)
        return ok({ ...saved, revision: ++saved.revision })
      },
    },
  })
  const models = section('Models')
  const rows = switches(await models.settle())
  assert.deepEqual(rows.map(e => e.props.checked), [true, false])
  rows[1].props.onChange({ target: { checked: true } })
  assert.deepEqual(switches(await models.settle()).map(e => e.props.checked), [true, true])
  assert.deepEqual(writes, [{ ns: settingsNs, revision: 7, operations: [
    { op: 'set', path: ['disabledModels'], value: [] },
  ] }])
  assert.deepEqual(profile, { cwd: 'legacy-workspace', contextWindows: { a: 123 }, disabledModels: [] })
})

test('persists the Antigravity subagent switch in the Host-provided settings namespace', async t => {
  const profile = { subagentEnabled: true, disabledModels: ['b'] }
  const saved = { ns: settingsNs, revision: 3, value: profile }
  const writes = []
  const { section, text } = await mount(t, {
    settings: {
      describe: async () => ok({ writable: true, namespaces: [saved] }),
      async mutate(ns, operations, revision) {
        writes.push({ ns, operations: JSON.parse(JSON.stringify(operations)), revision })
        for (const op of operations) profile[op.path.at(-1)] = op.value
        return ok({ ...saved, revision: ++saved.revision })
      },
    },
  })
  const subagent = section('Subagent')
  let tree = await subagent.settle()
  let toggle = one(tree, e => e.props.role === 'switch')
  assert.equal(toggle.props.checked, true)
  assert.equal(toggle.props['aria-label'], text.subagent)
  toggle.props.onChange({ target: { checked: false } })
  assert.ok(hasText(subagent.render(), text.saving))
  tree = await subagent.settle()
  assert.ok(!hasText(tree, text.saving))
  toggle = one(tree, e => e.props.role === 'switch')
  assert.equal(toggle.props.checked, false)
  assert.deepEqual(writes, [{ ns: settingsNs, revision: 3, operations: [
    { op: 'set', path: ['subagentEnabled'], value: false },
  ] }])
  assert.equal(profile.subagentEnabled, false)
})

test('awaits remote mount before binding or registering the plugin configuration', async t => {
  const { events } = await mount(t)
  assert.equal(events[0], 'mount', 'await $mount before binding the remote or exposing the page')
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
  ctx.provide('connection', { interactions: 'none', rpc: { open() {} } })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(gateway)

  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal(ctx.get('remote.antigravity'), undefined)
    const fiber = await ctx.plugin(plugin)
    assert.deepEqual(registrations.slice(attempt - 1).map(item => [item.name, item.key]), [
      ['plugins.bundle.config', '@muou000/dsh-antigravity'],
    ])
    assert.equal(typeof ctx.get('remote.antigravity').models, 'function')
    assert.equal(typeof ctx.get('remote.antigravity').status, 'function')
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
  const descriptor = method => mounted.descriptors.find(d => d.method === method)
  const models = descriptor('models').result.create()
  assert.ok(models.safeParse(catalog).success)
  for (const field of ['contextWindow', 'maxOutputTokens']) {
    assert.ok(!models.safeParse([{ ...catalog[0], [field]: 1 }]).success)
  }
  const status = descriptor('status')
  const force = status.parameters[0].strictCodec.create()
  assert.ok(force.safeParse(true).success)
  assert.ok(!force.safeParse('true').success)
  const reply = status.result.create()
  const window = { label: '5-hour', remainingPercent: 0, resetAt: 1 }
  const quota = { state: 'available', updatedAt: 1, groups: [{ name: 'Gemini', windows: [window] }] }
  const withWindow = fields => accountStatus({ ...quota, groups: [{ name: 'Gemini', windows: [{ ...window, ...fields }] }] })
  assert.ok(reply.safeParse(accountStatus(quota)).success)
  assert.ok(reply.safeParse(withWindow({ remainingPercent: 100, resetAt: undefined })).success)
  for (const fields of [{ remainingPercent: 101 }, { remainingPercent: -1 }, { resetAt: 0 }, { resetAt: 1.5 }, { unrecognized: true }]) {
    assert.ok(!reply.safeParse(withWindow(fields)).success)
  }
  assert.ok(!reply.safeParse(accountStatus({ ...quota, extra: true })).success)
  assert.ok(!reply.safeParse({ ...accountStatus(quota), extra: true }).success)
})

test('login and catalog work during a settings read failure; refresh restores both switch sections', async t => {
  let reads = 0
  const forces = []
  const { section, text } = await mount(t, {
    api: {
      models: async force => { forces.push(force); return ok(catalog) },
      beginLogin: async id => handle(id), cancelLogin: async () => ok(true),
    },
    settings: { describe: async () => ++reads === 1 ? fail('settings/unavailable') : settingsView(4, ['b']) },
  })
  const subagent = section('Subagent')
  const models = section('Models')
  let tree = await models.settle()
  assert.ok(hasText(tree, text.settingsFailed))
  assert.ok(hasText(subagent.render(), text.settingsFailed))
  assert.ok(hasText(tree, 'Model A'))
  assert.equal(switches(tree).length, 0, 'unknown settings do not imply enabled models')
  const login = section('Login')
  await button(login.render(), text.login).props.onClick()
  assert.equal(one(login.render(), e => e.type === 'a').props.href, authUrl)
  const refresh = button(tree, text.refresh)
  assert.ok(!refresh.props.disabled)
  refresh.props.onClick()
  tree = await models.settle()
  assert.deepEqual(forces, [false, true])
  assert.equal(reads, 2)
  assert.ok(!hasText(tree, text.settingsFailed))
  assert.ok(!hasText(subagent.render(), text.settingsFailed))
  assert.equal(switches(subagent.render()).length, 1)
  assert.deepEqual(switches(tree).map(e => e.props.checked), [true, false])
})

test('both switch sections share one settings subscription and ignore a superseded failure', async t => {
  const initial = Promise.withResolvers()
  const listeners = new Set()
  let reads = 0
  const { section, text } = await mount(t, {
    api: { models: async () => ok(catalog) },
    settings: { describe: async () => ++reads === 1 ? initial.promise : settingsView(2, ['b']) },
    watchSettings(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  })
  const subagent = section('Subagent')
  const models = section('Models')
  t.after(() => assert.equal(listeners.size, 0))
  subagent.render()
  await models.settle()
  assert.equal(listeners.size, 1)
  assert.equal(reads, 1)
  const [refresh] = listeners
  await refresh()
  initial.resolve(fail('settings/unavailable'))
  const tree = await subagent.settle()
  assert.equal(reads, 2)
  assert.ok(!hasText(tree, text.settingsFailed))
  assert.ok(!switches(tree)[0].props['aria-disabled'])
  assert.deepEqual(switches(models.render()).map(e => e.props.checked), [true, false])
})

test('read-only profiles disable model switches and still show the catalog', async t => {
  const { section, text } = await mount(t, {
    api: { models: async () => ok(catalog.slice(0, 1)) },
    settings: { describe: async () => ok({ writable: false, namespaces: [view(2, [])] }) },
  })
  const tree = await section('Models').settle()
  assert.ok(one(tree, e => e.props.role === 'switch').props.disabled)
  assert.ok(hasText(tree, text.readOnly))
  assert.ok(!hasText(tree, text.changes))
  assert.ok(hasText(tree, 'Model A'))
})

test('a failed catalog refresh keeps the previous rows and offers a retry', async t => {
  const requests = []
  const { section, text } = await mount(t, {
    api: { async models(force) {
      requests.push(force)
      return requests.length === 2 ? fail('antigravity/catalog-unavailable') : ok(catalog)
    } },
    settings: { describe: async () => settingsView(4, ['b']) },
  })
  const models = section('Models')
  button(await models.settle(), text.refresh).props.onClick()
  const failed = await models.settle()
  assert.ok(hasText(failed, text.refreshFailed))
  assert.deepEqual(switches(failed).map(e => e.props.checked), [true, false])
  assert.ok(!button(failed, text.refresh).props['aria-disabled'])
  button(failed, text.refresh).props.onClick()
  const recovered = await models.settle()
  assert.deepEqual(requests, [false, true, true])
  assert.ok(!hasText(recovered, text.refreshFailed))
  assert.ok(hasText(recovered, '1 of 2 enabled'))
})

test('an empty catalog stays empty even with a saved model switch', async t => {
  const { section, text } = await mount(t, {
    api: { models: async () => ok([]) },
    settings: { describe: async () => settingsView(2, ['retired']) },
  })
  const tree = await section('Models').settle()
  assert.ok(hasText(tree, text.empty))
  assert.ok(hasText(tree, text.unavailable))
  assert.equal(switches(tree).length, 1)
})

test('disabling the last model retries a revision conflict and keeps a switch for recovery', async t => {
  let saved = view(1, ['b'])
  const writes = []
  const { section, text } = await mount(t, { api: { models: async () => ok(catalog) }, settings: {
    describe: async () => ok({ writable: true, namespaces: [saved] }),
    async mutate(ns, [op], revision) {
      assert.equal(ns, settingsNs)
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
  const modelA = tree => one(tree, e => e.props.role === 'switch' && e.props['aria-label'] === 'Model A')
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

test('localizes shared quota windows and renders zero, missing values, resets and the last update', async t => {
  const resetAt = Date.UTC(2030, 0, 2, 3, 4)
  const updatedAt = Date.UTC(2030, 0, 1, 3, 4)
  const { section, text } = await mount(t, { language: 'zh', api: {
    status: async () => ok(accountStatus({ state: 'available', updatedAt, groups: [
      { name: 'Gemini', windows: [{ label: '5-hour', remainingPercent: 0, resetAt }, { label: 'weekly' }] },
      { name: 'Claude', windows: [{ label: 'Monthly', remainingPercent: 62.5 }] },
    ] })),
  } })
  const tree = await section('Quota').settle()
  for (const value of [text.quota, 'Gemini', 'Claude', '5 小时额度', '每周额度', 'Monthly', '剩余 0%', '剩余 62.5%',
    text.quotaRemainingUnknown, text.quotaReset, text.quotaResetUnknown, text.quotaUpdated,
    text.diagnostics, text.cliReady, ' · 1.5.23', text.catalogAcp]) {
    assert.ok(hasText(tree, value), `missing ${value}`)
  }
  assert.deepEqual(timestamps(tree), [resetAt, updatedAt].map(value => new Date(value).toISOString()))
})

test('refreshes quota independently of the catalog and model switches, exposing status errors and retries', async t => {
  const quotaRequests = [], modelRequests = [], writes = []
  const responses = [
    fail('antigravity/status-failed'),
    ok(accountStatus({ state: 'unavailable', updatedAt: 1, groups: [] }, { cli: 'missing', version: undefined, catalog: 'unknown' })),
    ok(accountStatus({ state: 'unsupported', groups: [] }, { cli: 'failed', version: undefined, catalog: 'unavailable' })),
    ok(accountStatus({ state: 'available', groups: [] }, { catalog: 'cli' })),
  ]
  let snapshot = view(1, [])
  const { section, text } = await mount(t, { api: {
    async status(force) {
      quotaRequests.push(force)
      return force ? responses.shift() : ok(accountStatus({ state: 'auth', groups: [] }, { catalog: 'auth' }))
    },
    async models(force) { modelRequests.push(force); return ok(catalog) },
  }, settings: {
    describe: async () => ok({ writable: true, namespaces: [snapshot] }),
    async mutate(_namespace, [operation], revision) {
      writes.push(Array.from(operation.value))
      return ok(snapshot = view(revision + 1, Array.from(operation.value)))
    },
  } })
  const quota = section('Quota')
  const models = section('Models')
  const login = section('Login')
  await models.settle()
  let tree = await quota.settle()
  assert.ok(hasText(tree, text.quotaAuth) && hasText(tree, text.catalogAuth))
  const refresh = async () => {
    button(tree, text.quotaRefresh).props.onClick()
    tree = await quota.settle()
  }
  await refresh()
  assert.equal(one(tree, e => e.props.role === 'alert').children[0], text.statusFailed)
  assert.ok(!hasText(tree, text.quotaAuth))
  button(login.render(), text.login)
  switches(models.render())[0].props.onChange({ target: { checked: false } })
  assert.equal(switches(await models.settle())[0].props.checked, false)
  assert.deepEqual(writes, [['a']])
  await refresh()
  assert.ok(hasText(tree, text.quotaUnavailable) && hasText(tree, text.cliMissing) && hasText(tree, text.statusUnknown))
  assert.ok(hasText(tree, text.quotaUpdated))
  await refresh()
  assert.ok(hasText(tree, text.quotaUnsupported) && hasText(tree, text.cliFailed) && hasText(tree, text.catalogUnavailable))
  await refresh()
  assert.ok(hasText(tree, text.quotaEmpty) && hasText(tree, text.catalogCli))
  assert.deepEqual(quotaRequests, [false, false, true, true, true, true])
  assert.deepEqual(modelRequests, [false])
  button(models.render(), text.refresh).props.onClick()
  await models.settle()
  assert.deepEqual(modelRequests, [false, true])
  await quota.settle()
  assert.deepEqual(quotaRequests, [false, false, true, true, true, true, false])
})

test('catalog settlement updates diagnostics and either ACP or quota evidence marks the account authorized', async t => {
  const requests = []
  let catalogState = 'unknown'
  const { section, text } = await mount(t, { api: {
    async models(force) {
      catalogState = force ? 'unavailable' : 'acp'
      return force ? fail('antigravity/catalog-unavailable') : ok(catalog)
    },
    async status(force) {
      requests.push(force)
      const windows = [{ label: 'weekly', remainingPercent: 40 }]
      const quota = force ? { state: 'available', groups: [{ name: 'Gemini', windows }] }
        : { state: 'unsupported', groups: [] }
      return ok(accountStatus(quota, { catalog: catalogState }))
    },
  }, settings: { describe: async () => settingsView(1, []) } })
  const quota = section('Quota')
  const models = section('Models')
  const login = section('Login')
  assert.ok(hasText(await quota.settle(), text.statusUnknown))
  button(login.render(), text.login)

  await models.settle()
  let tree = await quota.settle()
  assert.ok(hasText(tree, text.catalogAcp) && hasText(tree, text.quotaUnsupported))
  assert.ok(hasText(login.render(), text.signedIn))
  button(login.render(), text.signInAgain)

  button(tree, text.quotaRefresh).props.onClick()
  assert.ok(hasText(await quota.settle(), '40% remaining'))
  button(models.render(), text.refresh).props.onClick()
  assert.ok(hasText(await models.settle(), text.refreshFailed))
  tree = await quota.settle()
  assert.ok(hasText(tree, text.catalogUnavailable) && hasText(tree, '40% remaining'))
  assert.ok(hasText(login.render(), text.signedIn))
  button(login.render(), text.signInAgain)
  assert.deepEqual(requests, [false, false, true, false])
})

test('successful login refreshes quota and ignores the status reply from before sign-in', async t => {
  const waiting = Promise.withResolvers()
  const requests = []
  const { section, text } = await mount(t, { api: {
    async status(force) {
      requests.push(force)
      return force ? ok(accountStatus({ state: 'available', groups: [{ name: 'Gemini', windows: [{ label: 'weekly', remainingPercent: 25 }] }] })) : waiting.promise
    },
    beginLogin: async id => handle(id), submitLogin: async () => ok(true), cancelLogin: async () => ok(true),
  } })
  const quota = section('Quota')
  const login = section('Login')
  let tree = await quota.settle()
  assert.ok(hasText(tree, text.quotaLoading))
  assert.equal(button(tree, text.quotaRefresh).props['aria-disabled'], true)
  button(tree, text.quotaRefresh).props.onClick()
  await button(login.render(), text.login).props.onClick()
  const form = await login.settle()
  one(form, e => e.type === 'input').props.ref.current = { value: 'synthetic-code' }
  await one(form, e => e.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.ok(hasText(await login.settle(), text.signedIn))
  tree = await quota.settle()
  assert.deepEqual(requests, [false, true])
  assert.ok(hasText(tree, '25% remaining'))
  waiting.resolve(ok(accountStatus({ state: 'auth', groups: [] }, { catalog: 'auth' })))
  tree = await quota.settle()
  assert.ok(hasText(tree, '25% remaining') && !hasText(tree, text.quotaAuth))
})

test('signing in again does not show the previous account quota or fall back to its models', async t => {
  const pending = Promise.withResolvers()
  let signedInAgain = false
  const { section, text } = await mount(t, { api: {
    status: async () => signedInAgain ? pending.promise : ok(accountStatus({ state: 'available', updatedAt: 1,
      groups: [{ name: 'Gemini', windows: [{ label: 'weekly', remainingPercent: 75 }] }],
    })),
    models: async () => signedInAgain ? fail('antigravity/models-failed') : ok(catalog),
    beginLogin: async id => handle(id),
    submitLogin: async () => { signedInAgain = true; return ok(true) },
  }, settings: { describe: async () => settingsView(1, []) } })
  const models = section('Models')
  const quota = section('Quota')
  const login = section('Login')
  assert.ok(hasText(await models.settle(), 'Model A'))
  assert.ok(hasText(await quota.settle(), '75% remaining'))
  await button(login.render(), text.signInAgain).props.onClick()
  const form = await login.settle()
  one(form, e => e.type === 'input').props.ref.current = { value: 'synthetic-code' }
  await one(form, e => e.type === 'form').props.onSubmit({ preventDefault() {} })
  const checking = await quota.settle()
  assert.ok(hasText(checking, text.quotaLoading))
  assert.ok(!hasText(checking, '75% remaining') && !hasText(checking, text.quotaUpdated))
  assert.ok(!hasText(checking, text.catalogAcp))
  const failed = await models.settle()
  assert.ok(hasText(failed, text.loadFailed) && !hasText(failed, 'Model A'))
  pending.resolve(ok(accountStatus({ state: 'unavailable', groups: [] }, { catalog: 'unavailable' })))
  assert.ok(hasText(await quota.settle(), text.quotaUnavailable))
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

test('leaving the plugin page clears an unfinished login and returning starts a fresh attempt', async t => {
  for (const language of ['en', 'zh']) {
    const begin = Promise.withResolvers()
    const ids = [], cancelled = []
    const { section, text } = await mount(t, { language, api: {
      beginLogin(id) { ids.push(id); return ids.length === 1 ? begin.promise : Promise.resolve(handle(id)) },
      async cancelLogin(id) { cancelled.push(id); return ok(true) },
    } })
    const login = section('Login')
    assert.ok(!hasText(login.render(), text.loginStay))
    const pending = button(login.render(), text.login).props.onClick()
    assert.ok(hasText(login.render(), text.loginStay))
    begin.resolve(handle(ids[0]))
    await pending
    const tree = await login.settle()
    assert.ok(hasText(tree, text.loginStay))
    const secret = { value: 'synthetic-code' }
    one(tree, e => e.type === 'input').props.ref.current = secret
    login.close()
    assert.equal(secret.value, '')
    assert.deepEqual(cancelled, [ids[0]])

    const reopened = section('Login')
    assert.equal(elements(reopened.render(), e => e.type === 'a' || e.type === 'input').length, 0)
    await button(reopened.render(), text.login).props.onClick()
    assert.notEqual(ids[0], ids[1])
    one(await reopened.settle(), e => e.type === 'a' && e.props.href === authUrl)
    assert.deepEqual(cancelled, [ids[0]])
  }
})

test('leaving during login submission ignores its late result without refreshing the departed page', async t => {
  const submitted = Promise.withResolvers()
  const cancelled = []
  const { page, section, text } = await mount(t, { api: {
    beginLogin: async id => handle(id),
    submitLogin: () => submitted.promise,
    async cancelLogin(id) { cancelled.push(id); return ok(true) },
  } })
  const login = section('Login')
  await button(login.render(), text.login).props.onClick()
  const tree = await login.settle()
  one(tree, e => e.type === 'input').props.ref.current = { value: 'synthetic-code' }
  const pending = one(tree, e => e.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.ok(hasText(login.render(), text.loginStay))
  login.close()
  assert.equal(cancelled.length, 1)
  submitted.resolve(ok(true))
  await pending
  const models = () => one(page(), e => typeof e.type === 'function' && e.type.name === 'Models')
  assert.equal(models().props.refreshKey, 0)
  button(section('Login').render(), text.login)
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
