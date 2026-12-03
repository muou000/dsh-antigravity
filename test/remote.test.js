import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import * as loader from '@deepseek-ai/dsh-typert-loader'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { AgyLoginError } from '../auth.js'
import { createLoginManager } from '../login-manager.js'
import { registerAntigravityRemote } from '../remote.js'

const url = 'https://accounts.google.com/o/oauth2/auth?state=test'
const catalog = [{ id: 'one', name: 'Model One' }]
const peer = (id, kind = 'owner', signal = new AbortController().signal) => ({ id, principal: { kind }, signal })

async function fixture(t, operations) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let dispatch
  ctx.provide('connection', { rpc: { intercept(_path, _claims, handler) { dispatch = handler } } })
  // Even a permissive policy must not grant non-owners access to OS-user credentials.
  ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService)
  const service = await registerAntigravityRemote(ctx, operations)
  const entry = { options: { name: '@muou000/dsh-antigravity' }, fiber: service }
  ctx.provide('loader', { entries: () => [entry] })
  const descriptors = await ctx.extend({ baseUrl: import.meta.url }).plugin(loader)
  assert.equal(typeof dispatch, 'function')
  return { ctx, descriptors, service, call: (method, args, who = peer('owner')) =>
    dispatch(`antigravity/${method}`, { args }, new AbortController().signal, who) }
}

function errorCode(result, expected) {
  assert.equal(result.ok, false)
  assert.equal(result.error.code, expected)
  return result.error
}

test('package descriptors load and dispatch through the Gateway, then unload independently of the service', async t => {
  const args = []
  const f = await fixture(t, { settingsNamespace: 'custom-antigravity-entry', models(refresh) { args.push(refresh); return catalog } })
  assert.deepEqual(await f.call('settingsNamespace', {}), { ok: true, value: 'custom-antigravity-entry' })
  errorCode(await f.call('settingsNamespace', {}, peer('guest', 'guest')), 'antigravity/forbidden')
  assert.deepEqual(await f.call('models', { refresh: false }), { ok: true, value: catalog })
  assert.deepEqual(args, [false])
  errorCode(await f.call('models', { refresh: true }, peer('guest', 'guest')), 'antigravity/forbidden')
  assert.deepEqual(args, [false])
  await f.service.dispose()
  assert.equal(f.ctx.get('antigravity'), undefined)
  errorCode(await f.call('models', { refresh: true }), 'gateway/service-unavailable')
  await f.descriptors.dispose()
  assert.equal(f.ctx.typert.local.get('antigravity/models'), undefined)
  errorCode(await f.call('models', { refresh: true }), 'gateway/definition-unavailable')
})

test('Gateway enforces the declared wire types and refuses peer identity in arguments', async t => {
  const f = await fixture(t, {})
  const id = randomUUID()
  errorCode(await f.call('models', { refresh: 'yes' }), 'gateway/input-invalid')
  errorCode(await f.call('status', { refresh: 'yes' }), 'gateway/input-invalid')
  errorCode(await f.call('status', { refresh: true }, peer('guest', 'guest')), 'antigravity/forbidden')
  errorCode(await f.call('beginLogin', {}), 'gateway/arguments-invalid')
  errorCode(await f.call('beginLogin', { id: 'not-a-uuid' }), 'gateway/input-invalid')
  errorCode(await f.call('submitLogin', { id, value: 'x'.repeat(16385) }), 'gateway/input-invalid')
  errorCode(await f.call('cancelLogin', { id, peer: 'owner' }), 'gateway/arguments-invalid')
  for (const [method, args] of [['beginLogin', { id }], ['submitLogin', { id, value: 'code' }], ['cancelLogin', { id }]]) {
    errorCode(await f.call(method, args, peer('guest', 'guest')), 'antigravity/forbidden')
  }
})

test('separate owner peers cannot submit or cancel each other\'s login; disconnect ends the attempt', async t => {
  let refreshes = 0
  const manager = createLoginManager({}, () => ({}), () => refreshes++, async (_subprocess, _config, { signal }) => {
    const done = Promise.withResolvers()
    signal.addEventListener('abort', () => done.reject(signal.reason), { once: true })
    return { url, done: done.promise, submit() { done.resolve(); return done.promise } }
  })
  t.after(() => manager.dispose())
  const f = await fixture(t, manager)
  const id = randomUUID()
  const connection = new AbortController()
  const a = peer('first', 'owner', connection.signal)
  const b = peer('second')
  const begin = await f.call('beginLogin', { id }, a)
  assert.equal(begin.ok, true)
  assert.equal(begin.value.url, url)
  assert.equal(begin.value.id, id)
  assert.ok(begin.value.expiresAt > Date.now())
  errorCode(await f.call('submitLogin', { id, value: 'code' }, b), 'antigravity/auth-expired')
  errorCode(await f.call('cancelLogin', { id }, b), 'antigravity/auth-expired')
  connection.abort()
  errorCode(await f.call('submitLogin', { id, value: 'code' }, a), 'gateway/peer-disposed')
  assert.equal(refreshes, 0)
  const next = randomUUID()
  assert.equal((await f.call('beginLogin', { id: next }, b)).ok, true)
  assert.deepEqual(await f.call('submitLogin', { id: next, value: 'code' }, b), { ok: true, value: true })
  assert.equal(refreshes, 1)
  assert.deepEqual(await f.call('cancelLogin', { id: randomUUID() }, b), { ok: true, value: true })
})

test('Remote failure envelopes contain neither raw subprocess diagnostics nor submitted credentials', async t => {
  const f = await fixture(t, {
    models() { throw new Error('sensitive diagnostic') },
    submitLogin(_peer, _id, value) { throw new AgyLoginError(value, 'AUTH_REJECTED') },
    beginLogin() { throw new AgyLoginError('sensitive diagnostic', 'UNKNOWN') },
  })
  const id = randomUUID()
  for (const [method, args, fault] of [
    ['models', { refresh: true }, 'models-failed'],
    ['submitLogin', { id, value: 'sensitive credential' }, 'auth-rejected'],
    ['beginLogin', { id }, 'login-failed'],
  ]) {
    const error = errorCode(await f.call(method, args), `antigravity/${fault}`)
    assert.doesNotMatch(JSON.stringify(error), /sensitive/)
    assert.deepEqual(error.details, {})
  }
})
