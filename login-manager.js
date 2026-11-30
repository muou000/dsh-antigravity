import { AgyLoginError, beginBrowserLogin } from './auth.js'

const LOGIN_TTL_MS = 5 * 60_000
const MAX_RECEIPTS = 128
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
// agy credentials belong to the OS user, not a browser peer or provider card.
let hostAttempt

const expired = () => new AgyLoginError('This sign-in has ended. Start a new Google sign-in.', 'AUTH_EXPIRED')
const cancelled = () => new AgyLoginError('Sign-in cancelled.', 'AUTH_CANCELLED')
const busy = () => new AgyLoginError('Another Google sign-in is in progress. Try again later.', 'AUTH_BUSY')
function checkId(id) {
  if (typeof id !== 'string' || id.length !== 36 || !UUID_V4.test(id)) {
    throw new AgyLoginError('Invalid sign-in attempt identifier.', 'AUTH_ATTEMPT_INVALID')
  }
}

export function createLoginManager(subprocess, getConfig, onLogin, start = beginBrowserLogin) {
  let active
  let disposed = false
  // Only identity, deadline and a public error code survive an attempt. A cancel
  // can arrive before begin; never evict an acknowledged cancellation early.
  const receipts = new Map()
  function receiptKey(peer, id) { return `${peer}:${id}` }
  function prune() {
    const now = Date.now()
    for (const [key, receipt] of receipts) if (receipt.until <= now) receipts.delete(key)
  }
  function reserve(key) {
    prune()
    if (receipts.size >= MAX_RECEIPTS) throw busy()
    const receipt = { until: Date.now() + LOGIN_TTL_MS, code: 'AUTH_CANCELLED' }
    receipts.set(key, receipt)
    return receipt
  }
  function ended(receipt) {
    if (!receipt || receipt.code === 'AUTH_EXPIRED') return expired()
    if (receipt.code === 'AUTH_CANCELLED') return cancelled()
    return new AgyLoginError('The previous agy sign-in did not complete. Start a new sign-in.', receipt.code)
  }
  function end(attempt, code) {
    if (active !== attempt) return
    active = undefined
    if (hostAttempt === attempt && !attempt.processRunning) hostAttempt = undefined
    attempt.receipt.code = code
    attempt.receipt.until = Date.now() + LOGIN_TTL_MS
    clearTimeout(attempt.timer)
    attempt.peerSignal?.removeEventListener('abort', attempt.disconnect)
    attempt.session = undefined
  }
  function processFailure(error) {
    return error instanceof AgyLoginError ? error : new AgyLoginError('The agy login process failed.', 'LOGIN_FAILED')
  }

  return {
    async beginLogin(peer, id, peerSignal) {
      checkId(id)
      if (disposed || peerSignal?.aborted) throw cancelled()
      hostAttempt?.expireIfDue()
      if (active?.id === id && active.peer === peer) throw busy()
      const key = receiptKey(peer, id)
      prune()
      if (receipts.has(key)) throw ended(receipts.get(key))
      if (hostAttempt) throw busy()
      const receipt = reserve(key)
      const controller = new AbortController()
      const stopped = Promise.withResolvers()
      void stopped.promise.catch(() => {})
      const attempt = { id, peer, peerSignal, receipt, expiresAt: receipt.until, stopped, controller }
      active = hostAttempt = attempt
      attempt.stop = reason => {
        if (active !== attempt) return
        end(attempt, reason.code)
        controller.abort(reason)
        stopped.reject(reason)
      }
      attempt.disconnect = () => attempt.stop(cancelled())
      attempt.expireIfDue = () => { if (Date.now() >= attempt.expiresAt) attempt.stop(expired()) }
      attempt.checkActive = () => { attempt.expireIfDue(); controller.signal.throwIfAborted() }
      attempt.timer = setTimeout(() => attempt.stop(expired()), LOGIN_TTL_MS)
      attempt.timer.unref?.()
      peerSignal?.addEventListener('abort', attempt.disconnect, { once: true })
      // Cancellation is immediately observable, but a terminating agy must keep
      // the Host lock until the subprocess provider reports its exit.
      function onProcess(done) {
        attempt.processRunning = true
        const exited = () => {
          attempt.processRunning = false
          if (active !== attempt && hostAttempt === attempt) hostAttempt = undefined
        }
        void Promise.resolve(done).then(exited, exited)
      }
      try {
        const starting = start(subprocess, getConfig(), { signal: controller.signal, checkActive: attempt.checkActive, onProcess })
        const ready = Promise.resolve(starting).then(session => {
          void session.done.then(() => end(attempt, 'AUTH_EXPIRED'), error => end(attempt, processFailure(error).code))
          attempt.expireIfDue()
          if (controller.signal.aborted) { session.cancel?.(); throw controller.signal.reason }
          attempt.session = session
          return { id, url: session.url, expiresAt: attempt.expiresAt }
        })
        return await Promise.race([ready, stopped.promise])
      } catch (error) {
        const failure = controller.signal.aborted ? controller.signal.reason : processFailure(error)
        end(attempt, failure.code)
        throw failure
      }
    },

    async submitLogin(peer, id, value) {
      checkId(id)
      const attempt = active
      if (!attempt || attempt.id !== id || attempt.peer !== peer) {
        prune()
        throw ended(receipts.get(receiptKey(peer, id)))
      }
      attempt.checkActive()
      if (!attempt.session) throw busy()
      if (attempt.submitting) throw new AgyLoginError('A code has already been submitted.', 'AUTH_CODE_ALREADY_SUBMITTED')
      attempt.submitting = true
      try {
        const result = attempt.session.submit(value)
        await Promise.race([result, attempt.stopped.promise])
        attempt.controller.signal.throwIfAborted()
        if (Date.now() >= attempt.expiresAt) throw expired()
        if (!disposed) onLogin()
        return true
      } finally { attempt.submitting = false }
    },

    cancelLogin(peer, id) {
      checkId(id)
      if (disposed) throw cancelled()
      if (active?.id === id) {
        if (active.peer !== peer) throw expired()
        active.checkActive()
        active.stop(cancelled())
      } else {
        const key = receiptKey(peer, id)
        prune()
        if (!receipts.has(key)) reserve(key)
      }
      return true
    },

    dispose() {
      disposed = true
      active?.stop(cancelled())
      receipts.clear()
    },
  }
}
