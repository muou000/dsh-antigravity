import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const packageName = '@muou000/dsh-antigravity'
const script = fileURLToPath(import.meta.url)
const scriptDir = dirname(script)

function checkPack() {
  const launcher = process.env.npm_execpath
  const pnpm = launcher && /^pnpm(?:\.(?:cjs|mjs|js|exe))?$/i.test(basename(launcher)) ? launcher : undefined
  const root = dirname(scriptDir)
  const scratch = mkdtempSync(resolve(tmpdir(), 'dsh-antigravity-pack-'))
  try {
    const options = { cwd: root, env: { ...process.env, npm_config_offline: 'true' }, stdio: 'inherit' }
    const args = ['pack', '--pack-destination', scratch]
    if (pnpm && /\.(?:cjs|mjs|js)$/i.test(pnpm)) {
      execFileSync(process.execPath, [pnpm, ...args], options)
    } else if (!pnpm && process.platform === 'win32') {
      // Some pnpm 10 launchers omit npm_execpath. Resolve the Windows cmd shim
      // with cmd.exe and pass the destination through a quoted variable.
      options.env.DSH_ANTIGRAVITY_PACK_DEST = scratch
      execFileSync(process.env.ComSpec || 'cmd.exe',
        ['/d', '/v:off', '/s', '/c', 'pnpm pack --pack-destination "%DSH_ANTIGRAVITY_PACK_DEST%"'],
        { ...options, windowsVerbatimArguments: true })
    } else {
      execFileSync(pnpm || 'pnpm', args, options)
    }
    const archives = readdirSync(scratch).filter(name => name.endsWith('.tgz'))
    assert.equal(archives.length, 1, 'pnpm pack must create one tarball')
    const tar = process.platform === 'win32' ? 'tar.exe' : 'tar'
    execFileSync(tar, ['-xzf', join(scratch, archives[0]), '-C', scratch], { stdio: 'inherit' })

    // Keep the unpacked plugin outside the checkout, allowing imports of the
    // existing pinned dependencies through an adjacent node_modules junction.
    symlinkSync(join(root, 'node_modules'), join(scratch, 'node_modules'), 'junction')
    const packedDir = join(scratch, 'package')
    const probe = join(packedDir, '.check-package.mjs')
    copyFileSync(script, probe)
    execFileSync(process.execPath, [probe, '--check-extracted'], { cwd: packedDir, stdio: 'inherit', timeout: 30_000 })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function packedFile(path) {
  const within = relative(scriptDir, path)
  assert.ok(within && within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within),
    `Expected an entry inside the packed package: ${path}`)
  assert.ok(statSync(path).isFile(), `Expected a packed file: ${path}`)
  return path
}

function packedExport(subpath = '') {
  const url = import.meta.resolve(`${packageName}${subpath}`)
  packedFile(fileURLToPath(url))
  return url
}

async function checkExtracted() {
  const { default: manifest } = await import(packedExport('/package.json'), { with: { type: 'json' } })
  assert.equal(manifest.name, packageName)
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.2 || ^0.4.1-alpha.1')
  assert.equal(manifest.dsh.client.platform, 'web')
  for (const dependency of ['@deepseek-ai/dsh-api-remotes', '@deepseek-ai/dsh-client-ui-settings']) {
    assert.ok(manifest.dsh.client.inject.includes(dependency), `Missing Client dependency: ${dependency}`)
  }
  assert.ok(!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-plugins'),
    'The independent settings page must not depend on the built-in plugins section')
  const patch = readFileSync(packedFile(resolve(scriptDir, manifest.dsh.bundle.patch)), 'utf8')
  assert.match(patch, /^\s*-\s+insert:[ \t]*$/m)
  const bundleRows = patch.split(/^[ \t]*-[ \t]+id:[ \t]*/m).slice(1)
  const rowName = row => /^[ \t]+name:[ \t]*(['"]?)([^'"\s]+)\1[ \t]*$/m.exec(row)?.[2]
  const hostRow = bundleRows.find(row => rowName(row) === packageName)
  assert.ok(hostRow, 'Expected Antigravity Host plugin in the bundle patch')
  const entryId = /^([\w-]+)[ \t]*(?:\r?\n|$)/.exec(hostRow)?.[1]
  assert.ok(entryId, 'Expected an id in the Antigravity Host bundle entry')
  const toolRow = bundleRows.find(row => rowName(row) === '@deepseek-ai/dsh-tool-subagent')
  assert.ok(toolRow, 'Expected the standard subagent tool in the bundle patch')
  const toolConfig = /^([ \t]+)config:[ \t]*\r?\n((?:\1[ \t]+[^\r\n]*(?:\r?\n|$))*)/m.exec(toolRow)?.[2]
  assert.ok(toolConfig, 'Expected subagent tool config in its bundle entry')
  assert.match(toolConfig, /^[ \t]+provider:[ \t]*(['"]?)antigravity\1[ \t]*$/m)
  assert.match(toolConfig, /^[ \t]+toolName:[ \t]*(['"]?)antigravity_agent\1[ \t]*$/m)
  const compactionRow = bundleRows.find(row => rowName(row) === '@deepseek-ai/dsh-compaction-basic')
  assert.ok(compactionRow, 'Expected native compaction backend override in the bundle patch')
  assert.match(compactionRow, /^[ \t]+disabled:[ \t]*false[ \t]*$/m)
  assert.match(compactionRow, /^[ \t]+auto:[ \t]*true[ \t]*$/m)
  const prunerRow = bundleRows.find(row => rowName(row) === '@deepseek-ai/dsh-compaction-tool-result-pruner')
  assert.ok(prunerRow, 'Expected tool-result pruner override in the bundle patch')
  assert.match(prunerRow, /^[ \t]+disabled:[ \t]*false[ \t]*$/m)
  assert.match(readFileSync(new URL(packedExport('/icon')), 'utf8'), /<svg[\s>]/)
  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(readFileSync(new URL(packedExport(`/locale/${locale}.json`)), 'utf8')).meta
    assert.ok(meta.title.trim() && meta.description.trim(), `Missing plugin metadata for ${locale}`)
  }

  for (const module of ['main-provider.js', 'antigravity-agent.js', 'acp-client.js', 'acp-reuse.js', 'tool-bridge.js', 'usage.js']) {
    packedFile(resolve(scriptDir, module))
  }
  const host = await import(packedExport())
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
  const { TYPERT } = await import(packedExport('/typert'))
  assert.equal(TYPERT.package, packageName)
  assert.equal(TYPERT.face, 'host')
  const { Context } = await import('@deepseek-ai/cordis')
  const { TypertRegistry } = await import('@deepseek-ai/dsh-typert-registry')
  const { TypertGatewayService } = await import('@deepseek-ai/dsh-api-gateway')
  const loader = await import('@deepseek-ai/dsh-typert-loader')
  const clientGateway = await import('@deepseek-ai/dsh-api-gateway/client')
  const zod = await import('zod')

  const registrations = []
  const clientUrl = new URL(packedExport('/client'))
  runInNewContext(readFileSync(clientUrl, 'utf8'), {
    window: { __ModuleLoader__: { load(entry) { registrations.push(entry) } } },
  }, { filename: fileURLToPath(clientUrl) })
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, packageName)
  const client = await registrations[0].factory(name => {
    if (name === 'react') return {} // The settings page registers without rendering React.
    if (name === 'zod') return zod
    assert.fail(`Unexpected browser module: ${name}`)
  })

  const hostCtx = new Context()
  const clientCtx = new Context()
  const llm = new LlmRuntime(hostCtx)
  const entry = { options: { id: entryId, name: packageName } }
  const model = { id: 'smoke-test-model', name: 'Packed model' }
  const resetTime = '2030-01-01T00:00:00Z'
  const cliResponses = new Map([
    ['models', `${model.id}\t${model.name}\n`],
    ['--version', '1.5.23\n'],
    ['usage --json', JSON.stringify({
      status: 'SUCCESS',
      command: { name: 'usage', data: { groups: [{
        name: 'Gemini', buckets: [{ window: 'weekly', remaining_fraction: 0.75, reset_time: resetTime }],
      }] } },
    })],
  ])
  let disposeProvider
  let provider
  let page
  let dispatch
  try {
    hostCtx.provide('connection', { rpc: { intercept(_path, _claims, handler) { dispatch = handler } } })
    hostCtx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
    await hostCtx.plugin(TypertRegistry)
    await hostCtx.plugin(TypertGatewayService)
    disposeProvider = host.apply({
      fiber: { entry },
      plugin(definition) { return entry.fiber = hostCtx.plugin(definition) },
      llm,
      attachments: {},
      sessions: new Map(),
      emit: hostCtx.emit.bind(hostCtx),
      subagents: {
        registerProvider(value) {
          assert.equal(provider, undefined, 'Expected one subagent provider registration')
          assert.equal(value.name, 'antigravity')
          provider = value
          return () => { provider = undefined }
        },
      },
      subprocess: {
        async resolveExecutable(name) {
          assert.equal(name, 'agy')
          return name
        },
        spawn({ argv: [executable, ...args] }) {
          assert.equal(executable, 'agy')
          const command = args.join(' ')
          if (command === 'acp') throw new Error('Use the CLI fallback in the package smoke test')
          const text = cliResponses.get(command)
          assert.notEqual(text, undefined, `Unexpected agy command: ${command}`)
          return {
            done: Promise.resolve({ exitCode: 0 }),
            collected: { stdout: { readFrom: async () => ({ text }) } },
            async waitForExit() {},
          }
        },
      },
    }, host.Config({}))
    await entry.fiber
    hostCtx.provide('loader', { entries: () => [entry] })
    await hostCtx.extend({ baseUrl: import.meta.url }).plugin(loader)
    assert.deepEqual(llm.listProviders().map(({ id }) => id), ['antigravity'])
    assert.deepEqual(await llm.listModels('antigravity'), [{ provider: 'antigravity', ...model }])
    assert.equal(provider?.inheritsParentContext, false)
    assert.equal(provider.capabilities.depthLimit, true)
    await assert.rejects(provider.start({ parent: { options: { subagentDepth: 1 } }, maxDepth: 1 }), { code: 'DEPTH_LIMIT' })

    const owner = { id: 'smoke-owner', principal: { kind: 'owner' }, signal: new AbortController().signal }
    clientCtx.provide('connection', {
      interactions: 'none',
      rpc: {
        open() {},
        call(_path, endpoint, payload, signal) { return dispatch(endpoint, payload, signal, owner) },
      },
    })
    clientCtx.provide('remote.settings', {})
    clientCtx.provide('locale', { register() {}, bind: () => key => key })
    clientCtx.provide('slots', {
      inject(slot, register) {
        assert.equal(slot, 'settings.section')
        register()
      },
      register(options) { page = options },
    })
    await clientCtx.plugin(TypertRegistry)
    await clientCtx.plugin(clientGateway)
    const clientFiber = await clientCtx.plugin(client)
    assert.deepEqual([page?.name, page?.id], ['settings.section', 'antigravity'])
    for (const { namespace, method } of TYPERT.invocations) {
      assert.equal(typeof clientCtx.get(`remote.${namespace}`)?.[method], 'function',
        `Client did not mount ${namespace}/${method}`)
    }
    const remote = clientCtx.get('remote.antigravity')
    assert.deepEqual(await remote.settingsNamespace(), { ok: true, value: entryId })
    assert.deepEqual(await remote.models(false), { ok: true, value: [model] })
    const status = await remote.status(false)
    assert.equal(status.ok, true)
    const { quota: { updatedAt } } = status.value
    assert.ok(Number.isSafeInteger(updatedAt) && updatedAt > 0)
    assert.deepEqual(status.value, {
      cli: 'ready', version: '1.5.23', catalog: 'cli',
      quota: { state: 'available', updatedAt, groups: [{
        name: 'Gemini', windows: [{ label: 'weekly', remainingPercent: 75, resetAt: Date.parse(resetTime) }],
      }] },
    })
    const guest = { ...owner, principal: { kind: 'guest' } }
    for (const name of ['models', 'status']) {
      const denied = await dispatch(`antigravity/${name}`, { args: { refresh: false } }, owner.signal, guest)
      assert.equal(denied.error?.code, 'antigravity/forbidden')
    }
    await clientFiber.dispose()
    assert.equal(clientCtx.get('remote.antigravity'), undefined)
    await disposeProvider()
    disposeProvider = undefined
    assert.equal(provider, undefined)
    assert.deepEqual(llm.listProviders(), [])
  } finally {
    await clientCtx.fiber.dispose()
    await disposeProvider?.()
    await hostCtx.fiber.dispose()
  }
}

if (process.argv[2] === '--check-extracted') {
  await checkExtracted()
  console.log('Packed Host, Client, bundle metadata, and Typert Remote passed.')
} else {
  checkPack()
}
