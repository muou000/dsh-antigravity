import { agyProcessCwd } from './agy-cwd.js'

const VERSION = /^v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/
const TIMEOUT_MS = 10_000
const CACHE_MS = 60_000
const FAILURE_CACHE_MS = 10_000

function quotaState(state) {
  return { state, groups: [] }
}

// Use the same CLI and credentials as the ACP connection. Only structured,
// whitelisted fields leave this module; never return CLI output or paths.
async function query(subprocess, executable, cwd, args, signal) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
  requestSignal.throwIfAborted()
  const handle = subprocess.spawn({
    argv: [executable, ...args], cwd: agyProcessCwd(cwd), signal: requestSignal, graceMs: 1_000,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 16 * 1024 } },
  })
  let onAbort
  try {
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(requestSignal.reason)
      requestSignal.addEventListener('abort', onAbort, { once: true })
      if (requestSignal.aborted) onAbort()
    })
    const read = async () => {
      const result = await handle.done
      const [stdout, stderr] = await Promise.all([
        handle.collected.stdout?.readFrom(0), handle.collected.stderr?.readFrom(0),
      ])
      return { code: result.exitCode, stdout: stdout?.text ?? '', stderr: stderr?.text ?? '' }
    }
    return await Promise.race([read(), aborted])
  } finally {
    requestSignal.removeEventListener('abort', onAbort)
    if (requestSignal.aborted) {
      try { handle.terminate() } catch {}
    }
  }
}

export function parseAgyQuota({ code, stdout, stderr }, updatedAt) {
  let json
  try { json = JSON.parse(stdout) } catch {}
  if (code !== 0 || json?.status !== 'SUCCESS') {
    const error = [json?.error, stderr].filter(value => typeof value === 'string').join('\n')
    if (/authentication required|not (?:logged|signed) in|please (?:log|sign) in/i.test(error)) return quotaState('auth')
    if (/unknown (?:command|subcommand|flag)|flag provided but not defined|not available with a Gemini API key/i.test(error)) {
      return quotaState('unsupported')
    }
    return quotaState('unavailable')
  }
  if (json.command?.name !== 'usage' || !Array.isArray(json.command?.data?.groups)) return quotaState('unavailable')

  const groups = []
  for (const group of json.command.data.groups.slice(0, 32)) {
    if (typeof group?.name !== 'string' || !/^[\p{L}\p{N} .&+()/_-]{1,100}$/u.test(group.name) || !Array.isArray(group.buckets)) continue
    const windows = []
    for (const bucket of group.buckets.slice(0, 16)) {
      const label = bucket?.window === '5h' ? '5-hour' : bucket?.window === 'weekly' ? 'weekly' : undefined
      if (!label) continue
      const fraction = bucket.remaining_fraction
      const resetAt = typeof bucket.reset_time === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(bucket.reset_time)
        ? Date.parse(bucket.reset_time) : NaN
      const remainingPercent = typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1
        ? fraction * 100 : undefined
      windows.push({ label, ...(remainingPercent !== undefined && { remainingPercent }), ...(resetAt > 0 && { resetAt }) })
    }
    if (windows.length) groups.push({ name: group.name.trim(), windows })
  }
  if (!groups.length) return quotaState('unavailable')
  return { state: 'available', updatedAt, groups }
}

export function createAgyStatus(subprocess, cwd, { now = Date.now } = {}) {
  let current
  let disposed = false

  async function collect(signal) {
    let executable
    try {
      executable = await subprocess.resolveExecutable('agy', undefined, AbortSignal.any([signal, AbortSignal.timeout(2_000)]))
    } catch (error) {
      return { cli: ['ENOENT', 'SUBPROCESS_EXECUTABLE_NOT_FOUND'].includes(error?.code) ? 'missing' : 'failed', quota: quotaState('unavailable') }
    }
    if (!executable) return { cli: 'missing', quota: quotaState('unavailable') }
    let version
    try {
      const result = await query(subprocess, executable, cwd, ['--version'], signal)
      if (result.code !== 0) return { cli: 'failed', quota: quotaState('unavailable') }
      version = VERSION.exec(result.stdout.trim())?.[1]
    } catch (error) {
      return { cli: error?.code === 'ENOENT' ? 'missing' : 'failed', quota: quotaState('unavailable') }
    }
    let quota
    try {
      const { code, stdout, stderr } = await query(subprocess, executable, cwd, ['usage', '--json'], signal)
      quota = parseAgyQuota({ code, stdout, stderr }, now())
    } catch {
      quota = quotaState('unavailable')
    }
    return { cli: 'ready', ...(version && { version }), quota }
  }

  function invalidate() {
    current?.controller.abort()
    current = undefined
  }

  return {
    get(refresh) {
      if (disposed) return Promise.resolve({ cli: 'failed', quota: quotaState('unavailable') })
      if (current && (current.expires === undefined || (!refresh && now() < current.expires))) return current.promise
      const entry = { controller: new AbortController() }
      entry.promise = collect(entry.controller.signal).then(value => {
        entry.expires = now() + (value.quota.state === 'available' ? CACHE_MS : FAILURE_CACHE_MS)
        return value
      })
      current = entry
      return entry.promise
    },
    invalidate,
    dispose() { disposed = true; invalidate() },
  }
}
