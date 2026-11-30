import test from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setImmediate as turn } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import * as zod from 'zod'
import { TYPERT } from '../remote.js'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const provider = { provider: 'antigravity', settingsNs: 'llm-antigravity', settingsPath: [] }
const ok = value => ({ ok: true, value })
const fail = code => ({ ok: false, error: { code } })
const view = (revision, disabledModels) => ({ ns: provider.settingsNs, revision, value: { disabledModels } })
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
  assert.equal(matches.length, 1, 'expected one matching card element')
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

async function mount(t, { api = {}, settings = {}, inspectMount } = {}) {
  const { react, component } = hookFixture()
  let factory, entry, dictionary
  const globals = { URL, crypto: webcrypto, Date, setTimeout, clearTimeout }
  const window = { ...globals, __ModuleLoader__: { load(module) { factory = module.factory } } }
  runInNewContext(source, { window, ...globals })
  const plugin = await factory(name => {
    if (name === 'react') return react
    if (name === 'zod') return zod
    assert.fail(`unexpected browser module: ${name}`)
  })
  const events = []
  await plugin.apply({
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
        return api
      },
      $on(event) { assert.equal(event, 'settings/document-updated'); return () => {} },
    },
    effect: setup => setup(),
    locale: { register(_ns, dict) { dictionary = dict.en }, bind: () => key => dictionary[key] },
    slots: {
      inject: (_slot, register) => register(),
      register(options, fn) { events.push('register'); entry = { options, fn } },
    },
  })
  assert.equal(entry.options.name, 'settings.models.provider-card')
  assert.equal(entry.options.key, provider.settingsNs)
  const parent = component(entry.fn, { ...entry.options.inject(), provider })
  t.after(() => parent.close())
  return { events, inject: plugin.inject, text: dictionary, section(name) {
    const el = one(parent.render(), n => typeof n.type === 'function' && n.type.name === name)
    const child = component(el.type, el.props)
    t.after(() => child.close())
    return child
  } }
}

test('awaits remote mount before binding or registering the card', async t => {
  const { events } = await mount(t)
  assert.equal(events[0], 'mount', 'await $mount before binding the remote or exposing the card')
  assert.ok(events.includes('bind') && events.includes('register'))
})

test('declares every remote namespace used by the client plugin', async t => {
  const { inject } = await mount(t)
  assert.ok(inject.includes('remote.antigravity'))
  assert.ok(inject.includes('remote.settings'))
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
      return calls.length === 1 ? fail('antigravity/auth-code-invalid') : ok(true)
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
  let tree = await submit(await login.settle(), 'not valid')
  assert.ok(hasText(tree, text.invalidCode))
  const callback = 'https://antigravity.google/oauth-callback?code=synthetic&state=test'
  tree = await submit(tree, callback)
  assert.deepEqual(calls, [[id, 'not valid'], [id, callback]])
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
