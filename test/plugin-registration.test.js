import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import { apply } from '../index.js'

function contextFor({ failProviderRegistration = false, subprocess = {}, onAdapter } = {}) {
  const disposed = []
  const ctx = {
    subprocess,
    // The Remote contract is tested separately with a real Cordis scope.
    plugin() {},
    fiber: { entry: { options: { id: 'muou000/dsh-antigravity' } } },
    llm: {
      registerAdapter(providers, adapter) {
        assert.deepEqual(providers, ['antigravity'])
        assert.ok(adapter)
        onAdapter?.(adapter)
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

function acpSubprocess() {
  let spawnCount = 0
  let resolveExecutableCount = 0
  const modelValues = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'claude-4-opus', name: 'Claude 4 Opus' },
  ]
  const reasoningValues = [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ]
  const configOptions = currentValue => [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue,
      options: modelValues,
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'medium',
      options: reasoningValues,
    },
  ]

  return {
    counts: {
      get spawn() { return spawnCount },
      get resolveExecutable() { return resolveExecutableCount },
    },
    async resolveExecutable(executable) {
      resolveExecutableCount += 1
      return executable
    },
    spawn(options) {
      spawnCount += 1
      assert.deepEqual(options.argv, ['agy', 'acp'])
      const stdout = new PassThrough()
      const stderr = Readable.from([])
      let resolveDone
      let ended = false
      const done = new Promise(resolve => { resolveDone = resolve })
      const finish = () => {
        if (ended) return
        ended = true
        stdout.end()
        resolveDone({ exitCode: 0 })
      }
      const respond = message => {
        let result = {}
        if (message.method === 'initialize') {
          result = {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: true } },
            authMethods: [],
          }
        } else if (message.method === 'session/new') {
          result = { sessionId: 'discovery-session', configOptions: configOptions('gemini-4-neon') }
        } else if (message.method === 'session/set_config_option') {
          result = { configOptions: configOptions(message.params.value) }
        }
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
      }
      return {
        stdin: {
          write(data) {
            for (const line of String(data).split(/\r?\n/).filter(Boolean)) {
              queueMicrotask(() => respond(JSON.parse(line)))
            }
            return true
          },
          end: finish,
        },
        stdout,
        stderr,
        done,
        terminate: finish,
        waitForExit: async () => { await done },
      }
    },
  }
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

test('loads the model catalog once when the plugin is applied', async () => {
  const subprocess = acpSubprocess()
  let adapter
  const { ctx } = contextFor({ subprocess, onAdapter: value => { adapter = value } })
  const cleanup = apply(ctx, {})

  assert.deepEqual(await adapter.listModels('antigravity'), [
    {
      provider: 'antigravity',
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      inputModalities: ['text'],
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'medium',
      },
    },
    {
      provider: 'antigravity',
      id: 'claude-4-opus',
      name: 'Claude 4 Opus',
      inputModalities: ['text'],
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'medium',
      },
    },
  ])
  await adapter.listModels('antigravity')
  const resolved = await adapter.resolveModel('antigravity', 'gemini-4-neon-high')

  assert.equal(resolved.id, 'gemini-4-neon')
  assert.equal(subprocess.counts.spawn, 1)
  assert.equal(subprocess.counts.resolveExecutable, 1)
  cleanup()
})

test('model switches update without restarting and apply to stored requests and the default alias', async () => {
  let disabled = []
  const subprocess = acpSubprocess()
  let adapter
  const { ctx } = contextFor({ subprocess, onAdapter: value => { adapter = value } })
  const cleanup = apply(ctx, { disabledModels: { get: () => disabled } })
  try {
    const provider = 'antigravity'
    const ids = ['gemini-4-neon', 'claude-4-opus']
    disabled = [...ids, 'retired-model']
    assert.deepEqual(await adapter.listModels(provider), [])
    assert.deepEqual((await adapter.settingsModels()).map(model => model.id), ids)
    for (const model of ['gemini-4-neon', 'gemini-4-neon-high', 'retired-model']) {
      await assert.rejects(adapter.resolveModel(provider, model), { code: 'MODEL_DISABLED' })
      await assert.rejects(adapter.stream({ model }).next(), { code: 'MODEL_DISABLED' })
    }
    await assert.rejects(adapter.stream({}).next(), { code: 'MODEL_DISABLED' })
    assert.equal(subprocess.counts.spawn, 1)
    disabled = ['claude-4-opus']
    assert.deepEqual((await adapter.listModels(provider)).map(model => model.id), [ids[0]])
    assert.equal((await adapter.resolveModel(provider, 'gemini-4-neon-high')).id, ids[0])
  } finally { cleanup() }
})
