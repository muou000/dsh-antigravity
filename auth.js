import { resolve } from 'node:path'
import { agyProcessCwd } from './agy-cwd.js'

const MAX_VALUE_LENGTH = 16 * 1024
const OAUTH_PATHS = new Set(['/o/oauth2/auth', '/o/oauth2/v2/auth'])
const AUTH_ORIGIN = 'https://accounts.google.com'
const CALLBACK_ORIGIN = 'https://antigravity.google'

export class AgyLoginError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'AgyLoginError'
    this.code = code
  }
}

function validLoginUrl(word) {
  if (!word.startsWith(AUTH_ORIGIN + '/') || word.length > MAX_VALUE_LENGTH) return undefined
  try {
    const url = new URL(word)
    if (url.origin === AUTH_ORIGIN && OAUTH_PATHS.has(url.pathname) && url.search && !url.hash) return url.href
  } catch {}
}

export function extractAuthorizationCode(value, expectedState) {
  const invalid = () => new AgyLoginError('Enter a valid authorization code or Antigravity callback URL.', 'AUTH_CODE_INVALID')
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) throw invalid()
  let code = value.trim()
  if (!code) throw new AgyLoginError('Enter an authorization code or callback URL.', 'AUTH_CODE_REQUIRED')
  if (/\s/.test(code)) throw invalid()
  if (/^[a-z][a-z\d+.-]*:/i.test(code)) {
    let url
    try { url = new URL(code) } catch { throw invalid() }
    if (url.origin !== CALLBACK_ORIGIN || url.username || url.password || url.hash || !/^\/oauth-callback\/?$/.test(url.pathname)) throw invalid()
    const states = url.searchParams.getAll('state')
    const codes = url.searchParams.getAll('code')
    if (codes.length !== 1 || states.length > 1 || (expectedState && states.length && states[0] !== expectedState)) throw invalid()
    code = codes[0]
  }
  // OAuth codes are opaque. Accept printable URL-safe tokens including Google's `4/…` codes.
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(code)) throw invalid()
  return code
}

export function browserLaunchSpec(url, platform = process.platform) {
  if (!validLoginUrl(url)) throw new AgyLoginError('Invalid Google sign-in URL.', 'AUTH_URL_INVALID')
  if (platform === 'win32') return { executable: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] }
  return { executable: platform === 'darwin' ? 'open' : 'xdg-open', args: [url] }
}

async function openBrowserUrl(subprocess, url, { cwd, graceMs, signal, checkActive }) {
  const spec = browserLaunchSpec(url)
  const executable = await subprocess.resolveExecutable(spec.executable, undefined, signal)
  // Platform lookup can finish after cancellation, expiry or manual fallback.
  signal.throwIfAborted()
  checkActive()
  const handle = subprocess.spawn({
    argv: [executable, ...spec.args], cwd, graceMs, signal,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1 }, stderr: { maxBytes: 1 } },
  })
  if ((await handle.done).exitCode !== 0) throw new AgyLoginError('Could not open the system browser.', 'BROWSER_FAILED')
}

/** Scan each pipe independently, retaining only one bounded, unterminated word. */
async function scanOutput(stream, onUrl, active) {
  if (!stream) return
  let partial = ''
  let oversized = false
  stream.setEncoding('utf8')
  for await (const chunk of stream) {
    if (!active()) continue // Keep draining both pipes until `agy` exits.
    const parts = chunk.split(/\s+/)
    for (let i = 0; i < parts.length; i++) {
      oversized ||= partial.length + parts[i].length > MAX_VALUE_LENGTH
      if (!oversized) partial += parts[i]
      if (i === parts.length - 1) break
      if (!oversized && onUrl(partial)) break
      partial = ''
      oversized = false
    }
  }
  if (active() && !oversized) onUrl(partial)
}

/** Start `agy acp --login`. The caller owns the returned session until it exits or is cancelled. */
export async function beginBrowserLogin(subprocess, config = {}, options = {}) {
  const cwd = agyProcessCwd(resolve(config.cwd?.trim() || process.cwd()))
  const graceMs = config.shutdownGraceMs ?? 5000
  const timeoutMs = options.timeoutMs ?? config.requestTimeoutMs ?? 180000
  const cancellation = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal
  const cancelled = () => new AgyLoginError('Antigravity login was cancelled.', 'AUTH_CANCELLED')
  const timeout = new AgyLoginError('Timed out waiting for the Google sign-in URL.', 'AUTH_TIMEOUT')
  const ioError = () => new AgyLoginError('Could not communicate with agy login.', 'LOGIN_IO_UNAVAILABLE')
  function abortReason() {
    if (signal.reason === timeout) return timeout
    if (signal.reason instanceof AgyLoginError && signal.reason.code === 'AUTH_EXPIRED') return signal.reason
    return cancelled()
  }
  const checkActive = () => {
    options.checkActive?.()
    if (signal.aborted) throw abortReason()
  }
  let handle
  let timer = setTimeout(() => cancellation.abort(timeout), timeoutMs)
  try {
    checkActive()
    const program = await subprocess.resolveExecutable('agy', undefined, signal)
    checkActive()
    handle = subprocess.spawn({
      argv: [program, 'acp', '--login'], cwd, graceMs, signal,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    })
    options.onProcess?.(handle.done)
  } catch {
    clearTimeout(timer)
    if (signal.aborted) throw abortReason()
    throw new AgyLoginError('Could not start agy. Check that agy is on the DSH Host PATH and the working directory exists.', 'AGY_UNAVAILABLE')
  }

  let foundUrl
  let submitted = false
  let settled = false
  const ready = Promise.withResolvers()
  const interrupted = Promise.withResolvers()
  const onAbort = () => {
    interrupted.reject(abortReason())
    try { handle.terminate() } catch {}
  }
  const onStreamError = () => {
    if (settled || signal.aborted) return
    interrupted.reject(ioError())
    try { handle.terminate() } catch {}
  }
  signal.addEventListener('abort', onAbort, { once: true })
  handle.stdin?.on?.('error', onStreamError)
  const processDone = Promise.resolve(handle.done).then(outcome => {
    if (!submitted || !Number.isInteger(outcome?.exitCode) || outcome.signal) {
      throw new AgyLoginError('agy exited before sign-in completed. Start login again.', 'LOGIN_FAILED')
    }
    if (outcome.exitCode !== 0) throw new AgyLoginError('agy could not complete authorization. Start a new sign-in.', 'AUTH_REJECTED')
    return outcome
  }, error => {
    if (error?.code === 'ENOENT' || error?.code === 'EACCES') throw new AgyLoginError('Could not start agy.', 'AGY_UNAVAILABLE')
    throw new AgyLoginError('The agy login process failed.', 'LOGIN_FAILED')
  })
  const done = Promise.race([processDone, interrupted.promise]).finally(() => {
    settled = true
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  })
  // The user may never submit a code. Immediately observe cold exits and late pipe failures.
  void done.catch(() => {})
  if (signal.aborted) onAbort()
  if (!handle.stdin || !handle.stdout) onStreamError()
  const onWord = word => {
    const url = validLoginUrl(word)
    if (!url || foundUrl || settled) return false
    foundUrl = url
    ready.resolve(url)
    return true
  }
  for (const stream of [handle.stdout, handle.stderr]) {
    void scanOutput(stream, onWord, () => !foundUrl && !settled).catch(onStreamError)
  }
  try {
    const url = await Promise.race([ready.promise, done])
    clearTimeout(timer)
    // A missing or stalled desktop opener is recoverable. The UI receives the same validated URL.
    const opener = new AbortController()
    const openSignal = AbortSignal.any([signal, opener.signal])
    const openOptions = { cwd, graceMs, signal: openSignal, checkActive }
    const launch = options.openBrowser ?? ((link, opts) => openBrowserUrl(subprocess, link, opts))
    const openResult = Promise.resolve().then(() => {
      checkActive()
      openSignal.throwIfAborted()
      if (settled) return false
      return launch(url, openOptions)
    }).then(value => value !== false, () => false)
    const browserOpened = await Promise.race([openResult, done, new Promise(resolveResult => {
      timer = setTimeout(() => { opener.abort(); resolveResult(false) }, 3000)
    })]).finally(() => clearTimeout(timer))
    checkActive()
    return {
      url, browserOpened, done,
      submit(value) {
        checkActive()
        if (settled) throw new AgyLoginError('This login has ended. Start login again.', 'LOGIN_FAILED')
        if (submitted) throw new AgyLoginError('An authorization code has already been submitted.', 'AUTH_CODE_ALREADY_SUBMITTED')
        const code = extractAuthorizationCode(value, new URL(url).searchParams.get('state'))
        submitted = true
        try { handle.stdin.write(`${code}\n`) } catch { onStreamError() }
        return done
      },
      cancel() { cancellation.abort() },
    }
  } catch (error) {
    cancellation.abort()
    throw error
  }
}
