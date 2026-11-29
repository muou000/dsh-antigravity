import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function contextFor({ failProviderRegistration = false } = {}) {
  const disposed = []
  const ctx = {
    subprocess: {},
    fiber: { entry: { options: { id: 'muou000/dsh-antigravity' } } },
    llm: {
      registerAdapter(providers, adapter) {
        assert.deepEqual(providers, ['antigravity'])
        assert.ok(adapter)
        return () => disposed.push('adapter')
      },
      registerConfigurableProviders(entries) {
        assert.equal(entries[0].provider, 'antigravity')
        if (failProviderRegistration) throw new Error('registration rejected')
        return () => disposed.push('providers')
      },
    },
  }
  return { ctx, disposed }
}

test('apply disposes the adapter and configurable-provider registrations', () => {
  const { ctx, disposed } = contextFor()
  const cleanup = apply(ctx, {})

  assert.equal(typeof cleanup, 'function')
  cleanup()
  assert.deepEqual(disposed, ['providers', 'adapter'])
})

test('apply releases the adapter if configurable-provider registration fails', () => {
  const { ctx, disposed } = contextFor({ failProviderRegistration: true })

  assert.throws(() => apply(ctx, {}), /registration rejected/)
  assert.deepEqual(disposed, ['adapter'])
})
